"""Match every ZET route shape to the streets and tram tracks of OpenStreetMap.

    python -m analytics.streets [--version FEED] [--force]

ZET draws the same street a little differently for different lines. Matching each
shape to one saved copy of the OpenStreetMap network tells which lines share a
street. pieces.py cuts the matched streets into the pieces that process_day times.

Writes to streets/<map_date>/ in the store:
  osm.json.gz            the saved map (see analytics.osm, whose --new-map replaces it)
  match-<feed>.parquet   per shape, every SAMPLE_STEP_M: the way, direction and offset matched
  misses-<feed>.geojson  the stretches that don't fit, with the lines that use them
  match-<feed>.json      how much fits, per mode and per line
  and the files described in pieces.py, pieces-<feed>.json last

The match is a shortest-path search over candidate ways (a hidden Markov model):
each sample should lie near its way, and the distance driven along the network
between samples should equal the distance along the shape.

Some shapes are partly drawn as straight hops from stop to stop, across blocks. A
hop's own line says nothing about the street, so only its two ends are matched and
the shortest way between them is taken.

Data (c) OpenStreetMap contributors, ODbL.
"""

import argparse
import heapq
import json
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import shapely

from . import osm
from . import pieces
from . import store as stores
from .geo import to_wgs84

SAMPLE_STEP_M = 20.0
SEARCH_M = 30.0           # farthest a way may be from the shape to be considered at all
FIT_M = 15.0              # and the farthest at which the match counts as fitting
MAX_ANGLE_DEG = 60.0      # largest angle between shape and way (corners are cut, so generous)
HEADING_M = 8.0           # the shape's direction is taken over this far either side of a sample
MAX_CANDIDATES = 8
OFFSET_SIGMA_M = 6.0      # typical offset between a shape and its street
ANGLE_SIGMA_DEG = 20.0
DETOUR_M = 6.0            # typical difference between network and shape distance per step
MAX_DETOUR_M = 80.0       # a longer difference means the two samples aren't connected
NETWORK_REACH_M = 300.0   # how far to search the network between two samples
AGAINST_COST = 6.0        # cost of driving against a one-way street or on the left-hand track
TWIN_TRACK_M = (2.0, 8.0) # the track of the other direction lies this far to the side
HOP_M = 100.0             # a straight line at least this long
HOP_FIT = 0.7             # of which less than this share fits is a hop
HOP_DETOUR = 0.15         # typical extra distance by street, as a share of the hop
HOP_WAYS_M = 300.0        # load streets this far from the shapes, to have those around the blocks a hop crosses
MIN_MISS_SAMPLES = 2      # report misses from this many samples in a row
CELL_M = 20.0             # shapes in one cell heading the same way should be on the same street
SAME_STREET_M = 6.0


# --- The network -----------------------------------------------------------

class Network:
    """The ways one kind of vehicle can use, with the distances between their nodes."""

    def __init__(self, ways, vehicle):
        self.ways, self.vehicle = ways, vehicle
        self.usable = np.array([self._usable(t) for t in ways.tags], dtype=bool)
        self.first = np.searchsorted(ways.owner, np.arange(len(ways.tags)))  # each way's first piece
        self.piece_len = np.hypot(*(ways.b - ways.a).T)
        before = np.concatenate([[0.0], np.cumsum(self.piece_len)[:-1]])
        self.piece_pos = before - before[self.first][ways.owner] if len(ways.owner) else before
        self.against = [(self._against(t, True), self._against(t, False)) for t in ways.tags]
        self.next = defaultdict(list)
        for k, i in enumerate(ways.owner):
            if self.usable[i]:
                j = k - self.first[i]
                p, q = ways.nodes[i][j], ways.nodes[i][j + 1]
                # Counting wrong-way stretches as longer keeps the search on the right side.
                self.next[p].append((q, self.piece_len[k] * (3 if self.against[i][0] else 1), k, True))
                self.next[q].append((p, self.piece_len[k] * (3 if self.against[i][1] else 1), k, False))
        self._reach, self._route = {}, {}

    def _usable(self, tags):
        if self.vehicle == "tram":
            return tags.get("railway") == "tram"
        return tags.get("highway") in osm.CAR_ROADS | osm.CAR_FREE

    def _against(self, tags, forward):
        if self.vehicle == "bus" and "no" in (tags.get("oneway:bus"), tags.get("oneway:psv")):
            return False
        return not osm.drivable(tags, forward)

    def ends(self, piece, forward):
        """The nodes at which a vehicle enters and leaves a piece."""
        i = self.ways.owner[piece]
        j = piece - self.first[i]
        p, q = self.ways.nodes[i][j], self.ways.nodes[i][j + 1]
        return (p, q) if forward else (q, p)

    def position(self, piece, forward, at):
        """Coordinates `at` metres into a piece in the direction of travel."""
        a, b = (self.ways.a, self.ways.b) if forward else (self.ways.b, self.ways.a)
        return a[piece] + (b[piece] - a[piece]) * (at / self.piece_len[piece])

    def _search(self, node, limit, target=None):
        """Dijkstra from node: ({node: distance}, {node: (previous node, piece, forward)})."""
        found, came, heap = {}, {}, [(0.0, node, None)]
        while heap:
            d, n, step = heapq.heappop(heap)
            if n in found:
                continue
            found[n], came[n] = d, step
            if n == target:
                break
            for m, length, k, forward in self.next[n]:
                if m not in found and d + length <= limit:
                    heapq.heappush(heap, (d + length, m, (n, k, forward)))
        return found, came

    def reach(self, node, limit=NETWORK_REACH_M):
        """{node: distance} of everything within limit."""
        limit = NETWORK_REACH_M * np.ceil(limit / NETWORK_REACH_M)
        found = self._reach.get((node, limit))
        if found is None:
            found = self._reach[node, limit] = self._search(node, limit)[0]
        return found

    def route(self, start, end):
        """The pieces [(piece, forward)] on the shortest way between two nodes known to be connected."""
        steps = self._route.get((start, end))
        if steps is None:
            came, steps, n = self._search(start, np.inf, end)[1], [], end
            while came[n] is not None:
                n, k, forward = came[n]
                steps.append((k, forward))
            steps.reverse()
            self._route[start, end] = steps
        return steps

    def candidates(self, xy, u, free):
        """Per sample, the ways it could be on: [(cost, piece, forward, distance along piece, offset)], best first.

        A free sample has no direction of travel: any way near it will do, in both directions.
        """
        out = [[] for _ in xy]
        points = shapely.points(xy)
        s, k = self.ways.tree.query(points, predicate="dwithin", distance=SEARCH_M)
        keep = self.usable[self.ways.owner[k]] & (self.piece_len[k] > 0)
        s, k = s[keep], k[keep]
        if not len(s):
            return out
        v = (self.ways.b[k] - self.ways.a[k]) / self.piece_len[k][:, None]
        cos = (v * u[s]).sum(axis=1)
        angle = np.degrees(np.arccos(np.clip(np.abs(cos), 0, 1)))
        rel = xy[s] - self.ways.a[k]
        along = np.clip((rel * v).sum(axis=1), 0, self.piece_len[k])
        gap = rel - along[:, None] * v
        offset = np.hypot(*gap.T)
        # Where the way lies, to the right (+) of the direction of travel.
        right = -(gap[:, 0] * u[s][:, 1] - gap[:, 1] * u[s][:, 0])
        cost = (offset / OFFSET_SIGMA_M) ** 2 / 2 + np.where(free[s], 0.0, (angle / ANGLE_SIGMA_DEG) ** 2 / 2)
        best = [{} for _ in xy]
        angle = np.where(free[s], 0.0, angle)
        for r in np.flatnonzero(angle <= MAX_ANGLE_DEG):
            way = int(self.ways.owner[k[r]])
            for forward in (True, False) if free[s[r]] else (bool(cos[r] > 0),):
                c = float(cost[r]) + (AGAINST_COST if self.against[way][0 if forward else 1] else 0.0)
                if (way, forward) not in best[s[r]] or c < best[s[r]][way, forward][0]:
                    best[s[r]][way, forward] = (c, int(k[r]), forward, float(along[r]), float(offset[r]), float(right[r]), float(angle[r]))
        for i, found in enumerate(best):
            rows = list(found.values())
            if self.vehicle == "tram" and not free[i]:
                # Double track is drawn as two ways, usually with no direction. Trams keep right,
                # so a way with a parallel twin just to its right is the opposite direction's.
                rows = [(c[0] + AGAINST_COST * any(TWIN_TRACK_M[0] <= o[5] - c[5] <= TWIN_TRACK_M[1]
                                                   and abs(o[6] - c[6]) < 15 for o in rows), *c[1:]) for c in rows]
            out[i] = [c[:5] for c in sorted(rows)[:MAX_CANDIDATES * (2 if free[i] else 1)]]
        return out

    def driven(self, c1, c2, limit=NETWORK_REACH_M):
        """Network distance from one candidate position to another; None if out of reach."""
        _, k1, fwd1, a1, _ = c1
        _, k2, fwd2, a2, _ = c2
        if self.ways.owner[k1] == self.ways.owner[k2] and fwd1 == fwd2:
            d = (self.piece_pos[k2] + a2 - self.piece_pos[k1] - a1) * (1 if fwd1 else -1)
            if d >= -5.0:
                return max(d, 0.0)
        leave, enter = self.ends(k1, fwd1)[1], self.ends(k2, fwd2)[0]
        between = self.reach(leave, limit).get(enter)
        if between is None:
            return None
        return (self.piece_len[k1] - a1 if fwd1 else a1) + between + (a2 if fwd2 else self.piece_len[k2] - a2)


def samples(line):
    """Distances along a shape, their positions, and the direction of travel there."""
    n = max(1, round(line.length / SAMPLE_STEP_M))
    d = (np.arange(n) + 0.5) * line.length / n
    at = lambda s: shapely.get_coordinates(shapely.line_interpolate_point(line, np.clip(s, 0, line.length)))
    ahead = at(d + HEADING_M) - at(d - HEADING_M)
    norm = np.hypot(*ahead.T)
    return d, at(d), ahead / np.where(norm > 0, norm, 1)[:, None]


def straight_hops(line, d, fits):
    """[(from, to)] distances of the long straight lines in a shape that don't follow any street."""
    simple = line.simplify(1.0)
    at = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(shapely.get_coordinates(simple), axis=0).T))])
    at *= line.length / max(at[-1], 1e-9)
    out = []
    for a, b in zip(at[:-1], at[1:]):
        inside = (d >= a) & (d <= b)
        if b - a >= HOP_M and inside.any() and fits[inside].mean() < HOP_FIT:
            out.append((float(a), float(b)))
    return out


def match(network, line, hops=()):
    """Match one shape. Returns (distances, positions, directions, chosen candidate or None, joined).

    joined is False where a matched sample couldn't be reached from the matched sample before it.
    Of the hops, only the ends are sampled.
    """
    d, xy, u = samples(line)
    free = np.zeros(len(d), bool)
    if hops:
        keep = ~np.any([(d >= a) & (d <= b) for a, b in hops], axis=0)
        ends = np.unique(np.array(hops))
        at = shapely.get_coordinates(shapely.line_interpolate_point(line, ends))
        order = np.argsort(np.concatenate([d[keep], ends]), kind="stable")
        d = np.concatenate([d[keep], ends])[order]
        xy = np.vstack([xy[keep], at])[order]
        u = np.vstack([u[keep], np.zeros((len(ends), 2))])[order]
        free = np.concatenate([free[keep], np.ones(len(ends), bool)])[order]
    cands = network.candidates(xy, u, free)
    chosen, joined = [None] * len(d), np.ones(len(d), bool)
    seen = [i for i, c in enumerate(cands) if c]
    chain = []  # (sample, cost per candidate, best predecessor per candidate)

    def finish():
        if chain:
            j = int(np.argmin(chain[-1][1]))
            for i, _, back in reversed(chain):
                chosen[i] = cands[i][j]
                j = back[j]

    for i in seen:
        own = np.array([c[0] for c in cands[i]])
        if chain:
            prev, cost, _ = chain[-1]
            gap = d[i] - d[prev]
            total, back = np.full(len(own), np.inf), np.zeros(len(own), int)
            hop = any(a < d[i] and b > d[prev] for a, b in hops)
            most, typical = (gap + 200.0, HOP_DETOUR * gap) if hop else (MAX_DETOUR_M, DETOUR_M)
            for j, c2 in enumerate(cands[i]):
                for h, c1 in enumerate(cands[prev]):
                    if cost[h] >= total[j]:
                        continue
                    driven = network.driven(c1, c2, gap + most if hop else NETWORK_REACH_M)
                    if driven is None or abs(driven - gap) > most:
                        continue
                    t = cost[h] + abs(driven - gap) / typical
                    if t < total[j]:
                        total[j], back[j] = t, h
            if np.isfinite(total).any():
                chain.append((i, total + own, back))
                continue
            finish()
            joined[i] = False
        chain = [(i, own, np.zeros(len(own), int))]
    finish()
    return d, xy, u, chosen, joined


# --- One feed ----------------------------------------------------------------

def match_feed(network_of, shapes, modes):
    """Match every shape of a feed. Returns one row per sample, and per shape its path along the network.

    The samples show the first match, before hops are replaced, so the report judges ZET's drawing.
    """
    parts, paths = [], {}
    for row in shapes.itertuples():
        network = network_of[modes[row.shape_id]]
        ways = network.ways
        line = shapely.from_wkb(row.wkb)
        d, xy, u, chosen, joined = match(network, line)
        fits = np.array([c is not None and j and c[4] <= FIT_M for c, j in zip(chosen, joined)])
        if hops := straight_hops(line, d, fits):
            again = match(network, line, hops)
            paths[row.shape_id] = pieces.trace(network, line, again[0], *again[3:], redraw=True)
        else:
            paths[row.shape_id] = pieces.trace(network, line, d, chosen, joined)
        hit = [c is not None for c in chosen]
        piece = np.array([c[1] if c else 0 for c in chosen])
        along = np.array([c[3] if c else 0.0 for c in chosen])
        v = ways.b[piece] - ways.a[piece]
        on_way = ways.a[piece] + v * (along / np.where(network.piece_len[piece] > 0, network.piece_len[piece], 1))[:, None]
        forward = np.array([bool(c and c[2]) for c in chosen])
        parts.append(pd.DataFrame({
            "shape_id": row.shape_id, "dist_m": d, "x": xy[:, 0], "y": xy[:, 1], "ux": u[:, 0], "uy": u[:, 1],
            "matched": hit, "joined": joined,
            "way_id": np.where(hit, np.array(ways.ids)[ways.owner[piece]], 0), "forward": forward,
            "against": [bool(c) and network.against[ways.owner[c[1]]][0 if c[2] else 1] for c in chosen],
            "offset_m": np.array([c[4] if c else np.nan for c in chosen]),
            "fits": fits, "way_x": np.where(hit, on_way[:, 0], np.nan), "way_y": np.where(hit, on_way[:, 1], np.nan),
        }))
    m = pd.concat(parts, ignore_index=True)
    m["mode"] = m["shape_id"].map(modes)
    return m, paths


def agreement(m):
    """Share of places where all shapes going the same way through a spot landed on the same street.

    A spot is a CELL_M square and a direction. Only spots with several shapes count.
    """
    ok = m[m["fits"]]
    heading = np.round(np.degrees(np.arctan2(ok["uy"], ok["ux"])) / 30).astype(int) % 12
    keys = [ok["mode"], np.floor(ok["x"] / CELL_M), np.floor(ok["y"] / CELL_M), heading]
    g = ok.groupby(keys)
    ux, uy = g["ux"].transform("mean"), g["uy"].transform("mean")
    across = (-uy * ok["way_x"] + ux * ok["way_y"]) / np.hypot(ux, uy)
    spots = across.groupby(keys).agg(lambda a: a.max() - a.min()).to_frame("spread")
    spots["shapes"] = g["shape_id"].nunique()
    spots = spots[spots["shapes"] > 1]
    return {mode: {"shared_spots": len(s), "same_street": round(float((s["spread"] <= SAME_STREET_M).mean()), 3)}
            for mode, s in spots.groupby(level=0)}


def misses(m, lines_of):
    """GeoJSON of the stretches that don't fit, merged over the shapes drawn exactly alike there."""
    found = {}
    for shape_id, g in m.groupby("shape_id", sort=False):
        bad = ~g["fits"].to_numpy()
        edges = np.flatnonzero(np.diff(np.concatenate([[False], bad, [False]]).astype(int)))
        for a, b in zip(edges[::2], edges[1::2]):
            if b - a < MIN_MISS_SAMPLES:
                continue
            part = g.iloc[a:b]
            lon, lat = to_wgs84(part["x"], part["y"])
            coords = tuple(map(tuple, np.round(np.column_stack([lon, lat]), 5).tolist()))
            reason = "no way nearby" if not part["matched"].any() else "far from the way" if part["joined"].all() else "not connected"
            entry = found.setdefault(coords, {"mode": part["mode"].iloc[0], "length_m": round((b - a) * SAMPLE_STEP_M),
                                              "reason": reason, "lines": set()})
            entry["lines"] |= set(lines_of[shape_id])
    features = [{"type": "Feature", "geometry": {"type": "LineString", "coordinates": c},
                 "properties": {**p, "lines": sorted(p["lines"], key=lambda s: (len(s), s))}} for c, p in found.items()]
    features.sort(key=lambda f: -f["properties"]["length_m"] * len(f["properties"]["lines"]))
    return {"type": "FeatureCollection", "features": features}


def report(m, trips_of, lines_of):
    """How much fits. Weighted by trips, a shape used by 100 trips a week counts more than one used by 2."""
    m = m.assign(weight=m["shape_id"].map(trips_of))
    agree = agreement(m)
    out = {}
    for mode, g in m.groupby("mode"):
        per_shape = g.groupby("shape_id")["fits"].mean()
        offset = g.loc[g["matched"], "offset_m"]
        out[mode] = {
            "shapes": len(per_shape),
            "shapes_fitting_95": int((per_shape >= 0.95).sum()),
            "fits": round(float(g["fits"].mean()), 4),
            "fits_by_trips": round(float(np.average(g["fits"], weights=g["weight"])), 4),
            "no_way": round(float((~g["matched"]).mean()), 4),
            "too_far": round(float((g["offset_m"] > FIT_M).mean()), 4),
            "breaks": int((~g["joined"]).sum()),
            "against_one_way": round(float(g["against"].mean()), 4),
            "offset_median_m": round(float(offset.median()), 1) if len(offset) else None,
            "offset_p90_m": round(float(offset.quantile(0.9)), 1) if len(offset) else None,
            **agree.get(mode, {}),
        }
    by_line = m.assign(line=m["shape_id"].map(lines_of)).explode("line").groupby(["mode", "line"])["fits"].mean()
    worst = by_line.sort_values().head(25)
    out["worst_lines"] = [{"mode": mode, "line": line, "fits": round(float(v), 3)} for (mode, line), v in worst.items()]
    return out


def feed_shapes(store, version):
    """(shapes used by trips, mode per shape, trips per shape, line names per shape)."""
    read = lambda name: stores.read_parquet(store, f"gtfs/{version}/{name}.parquet")
    shapes, routes = read("shapes"), read("routes").set_index("route_id")
    trips = read("trips").dropna(subset=["pattern_id"])
    trips = trips.assign(tram=trips["route_id"].map(routes["route_type"]) == 0, line=trips["route_id"].map(routes["route_short_name"]))
    g = trips.groupby("shape_id")
    modes = {s: "tram" if t else "bus" for s, t in g["tram"].any().items()}
    return shapes[shapes["shape_id"].isin(modes)], modes, g.size().to_dict(), {s: sorted(set(v)) for s, v in g["line"]}


def pieces_of(shapes):
    """The distinct straight pieces of all shapes, to find the ways near any of them."""
    pairs = []
    for wkb in shapes["wkb"]:
        c = np.round(shapely.get_coordinates(shapely.from_wkb(wkb)))
        pairs.append(np.hstack([c[:-1], c[1:]]))
    return shapely.linestrings(np.unique(np.vstack(pairs), axis=0).reshape(-1, 2, 2))


def run(store, versions, force=False):
    """Match the feeds that aren't yet matched to the current map."""
    maps = osm.saved_maps(store)
    if maps and not force:
        versions = [v for v in versions if not store.exists(f"streets/{maps[-1]}/pieces-{v}.json")]
    if not versions:
        print("every feed is matched to the saved map", flush=True)
        return
    date, data = osm.current_map(store, versions)
    feeds = {v: feed_shapes(store, v) for v in versions}
    near = shapely.STRtree(pieces_of(pd.concat([f[0] for f in feeds.values()])))
    ways = osm.Ways(data["elements"], near, HOP_WAYS_M)
    signals = osm.Signals(data["elements"])
    timestamp = data.get("osm3s", {}).get("timestamp_osm_base")
    del data
    network_of = {vehicle: Network(ways, vehicle) for vehicle in ("tram", "bus")}
    print(f"map of {date}: {len(ways.tags)} ways near ZET lines", flush=True)

    out, paths = f"streets/{date}", {}
    for version, (shapes, modes, trips_of, lines_of) in feeds.items():
        started = time.monotonic()
        m, paths[version] = match_feed(network_of, shapes, modes)
        store.put(f"{out}/match-{version}.parquet", stores.parquet_bytes(
            m[["shape_id", "dist_m", "matched", "joined", "fits", "way_id", "forward", "against", "offset_m"]]))
        store.put(f"{out}/misses-{version}.geojson", json.dumps(misses(m, lines_of), ensure_ascii=False).encode())
        summary = {"feed_version": version, "map_date": date, "osm_timestamp": timestamp,
                   "matched_at": datetime.now(timezone.utc).isoformat(), "fit_m": FIT_M,
                   **report(m, trips_of, lines_of), "attribution": "© OpenStreetMap contributors, ODbL"}
        store.put(f"{out}/match-{version}.json", json.dumps(summary, indent=1, ensure_ascii=False).encode())
        brief = {k: summary.get(k) for k in ("tram", "bus")}
        print(f"feed {version} matched in {time.monotonic() - started:.0f} s: {json.dumps(brief)}", flush=True)
    pieces.build(store, date, network_of, signals, paths, feeds)


def main():
    from .static_gtfs import versions

    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--version", help="static feed version (default: all loaded)")
    ap.add_argument("--force", action="store_true", help="match again feeds that are already matched")
    args = ap.parse_args()
    store = stores.from_env()
    print(f"store: {store.description}")
    run(store, [args.version] if args.version else [m["feed_version"] for m in versions(store)], args.force)


if __name__ == "__main__":
    sys.exit(main())
