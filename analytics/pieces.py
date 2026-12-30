"""Street pieces of about PIECE_M that every line going the same way along a street shares.

Built by analytics.streets from the matched shapes. Trams and buses have separate
pieces, and so has each direction. Pieces are cut from strokes: chains of network
edges followed by most trips, so a piece runs on past a junction where only a few
lines turn off. A line that joins or leaves midway counts for the part it covers.

Once made, a stroke never changes: a later feed adds strokes for the edges no
earlier feed used. So pieces are the same across feeds, for as long as the saved
map is. A new map means new pieces, and days processed with the old ones need
reprocessing to be combined with new days.

Files in streets/<map_date>/ (see streets.py for the others):
  edges.parquet           directed network edges and their place on a stroke
  pieces.parquet          geometry, street name, nearest stop, lanes and signals per piece
  shape_pieces-<feed>.parquet  the pieces along each shape, by distance along it
  redrawn-<feed>.parquet  the shapes that needed redrawing (see trace)
  pieces-<feed>.json      counts (written last)
"""

import json
from collections import Counter, defaultdict
from dataclasses import dataclass, field

import numpy as np
import pandas as pd
import shapely
import shapely.ops

from . import osm
from . import store as stores
from .geo import DenseShape, dense_shape, to_wgs84

PIECE_M = 200.0
VERSION = "streets-2"     # raise when pieces or their timing change: the nightly job then redoes the days before it
STRETCH = (0.5, 2.0)      # drop places where the network and the shape disagree more than this on the distance
MIN_PART_M = 10.0         # ignore parts of a piece shorter than this


# --- The way a shape takes through the network -------------------------------

@dataclass
class Path:
    """Steps along network pieces: (piece, forward, from, to, d_from, d_to), metres along piece and along shape."""
    steps: list = field(default_factory=list)
    line: shapely.LineString | None = None  # the redrawn shape, if the distances are along that instead


def trace(network, line, d, chosen, joined, redraw=False):
    """The path through the chosen candidates of a matched shape.

    With redraw, also a new line that follows the path instead of ZET's drawing.
    Where the match has gaps, that line keeps to the drawing.
    """
    length = network.piece_len
    path, runs, run = Path(), [], None
    for i, c in enumerate(chosen):
        if c is None:
            continue
        _, k, forward, along, _ = c
        at = along if forward else length[k] - along
        if run is None or not joined[i]:
            run = {"steps": [], "s": [0.0], "d": [float(d[i])]}
            runs.append(run)
            here = (k, forward, at)
            continue
        k0, forward0, at0 = here
        same = network.ways.owner[k] == network.ways.owner[k0] and forward == forward0
        ahead = (network.piece_pos[k] + along - network.piece_pos[k0] - (at0 if forward else length[k0] - at0)) * (1 if forward else -1)
        if same and -5.0 <= ahead <= 0:  # a sample slightly behind the last one
            continue
        if same and ahead > 0:
            between = [(j, forward) for j in range(k0, k, 1 if forward else -1)][1:]
            leaves = k != k0
        else:
            between = network.route(network.ends(k0, forward0)[1], network.ends(k, forward)[0])
            leaves = True
        steps = [(k0, forward0, at0, length[k0]), *((j, f, 0.0, length[j]) for j, f in between), (k, forward, 0.0, at)] \
            if leaves else [(k0, forward0, at0, at)]
        steps = [x for x in steps if x[3] > x[2]]
        run["steps"] += steps
        run["s"].append(run["s"][-1] + sum(x[3] - x[2] for x in steps))
        run["d"].append(float(d[i]))
        here = (k, forward, at)

    points, drawn, total = [], 0.0, 0.0

    def add(new):
        nonlocal total
        for p in new:
            total += float(np.hypot(*(p - points[-1]))) if points else 0.0
            points.append(p)

    original = lambda a, b: shapely.get_coordinates(shapely.ops.substring(line, a, b))
    for run in runs:
        if redraw:
            add(original(drawn, run["d"][0]))
            drawn = run["d"][-1]
            if run["steps"]:
                add([network.position(*run["steps"][0][:3])])
        s = 0.0
        for k, forward, a, b in run["steps"]:
            if redraw:
                d0 = total
                add([network.position(k, forward, b)])
                d1 = total
            else:
                d0, d1 = np.interp([s, s + b - a], run["s"], run["d"])
            path.steps.append((k, forward, a, b, float(d0), float(d1)))
            s += b - a
    if redraw and runs:
        add(original(drawn, line.length))
        path.line = shapely.LineString(points)
    return path


# --- Strokes -----------------------------------------------------------------

def strokes(trips, lengths):
    """Chains of directed edges. Edge b follows a when most trips on a go on to b and most on b come from a.

    trips: Counter of (edge, next edge).
    """
    best_next, best_prev = {}, {}
    for (a, b), n in sorted(trips.items(), key=lambda t: (-t[1], str(t[0]))):
        if a in lengths and b in lengths and b != (a[1], a[0]):
            best_next.setdefault(a, b)
            best_prev.setdefault(b, a)
    follows = {a: b for a, b in best_next.items() if best_prev[b] == a}
    led = set(follows.values())
    out, used = [], set()
    # Chains with a beginning first, then what is left: closed loops.
    for start in sorted(e for e in lengths if e not in led) + sorted(lengths):
        chain, e = [], start
        while e is not None and e not in used:
            used.add(e)
            chain.append(e)
            e = follows.get(e)
        if chain:
            out.append(chain)
    return out


def add_strokes(edges, network_of, paths):
    """Rows for the edges that `edges` doesn't have yet. paths: [(mode, Path, trips)]."""
    known = set(zip(edges["mode"], edges["p"], edges["q"]))
    rows = []
    for mode, network in network_of.items():
        trips, lengths = Counter(), {}
        for m, path, n in paths:
            if m != mode:
                continue
            seq = []
            for k, forward, *_ in path.steps:
                e = network.ends(k, forward)
                if not seq or seq[-1] != e:
                    seq.append(e)
                if (mode, *e) not in known:
                    lengths[e] = float(network.piece_len[k])
            for a, b in zip(seq, seq[1:]):
                trips[a, b] += n
        number = 1 + max((int(s[1:]) for s in edges.loc[edges["mode"] == mode, "stroke"].unique()), default=0)
        for i, chain in enumerate(strokes(trips, lengths)):
            at = np.concatenate([[0.0], np.cumsum([lengths[e] for e in chain])])
            rows += [(mode, *e, f"{mode[0]}{number + i}", float(a), lengths[e], float(at[-1])) for e, a in zip(chain, at)]
    return pd.concat([edges, pd.DataFrame(rows, columns=EDGE_COLUMNS)], ignore_index=True) if rows else edges


EDGE_COLUMNS = ["mode", "p", "q", "stroke", "start_m", "length_m", "stroke_m"]


def cuts(stroke_m):
    """How many equal pieces a stroke is cut into."""
    return max(1, round(stroke_m / PIECE_M))


# --- Pieces along shapes --------------------------------------------------------

def along_shape(network, mode, path, place):
    """[(piece_id, d0, d1, share)] for one shape, in order; share is how much of the piece it covers."""
    parts = []  # stretches of one stroke without a jump: [stroke, stroke_m, from, to, [(position, d)]]
    for k, forward, a, b, d0, d1 in path.steps:
        stroke, start, stroke_m = place[mode, *network.ends(k, forward)]
        if parts and parts[-1][0] == stroke and abs(parts[-1][3] - (start + a)) < 0.5 and abs(parts[-1][4][-1][1] - d0) < 0.5:
            parts[-1][3] = start + b
            parts[-1][4].append((start + b, d1))
        else:
            parts.append([stroke, stroke_m, start + a, start + b, [(start + a, d0), (start + b, d1)]])
    out = []
    for stroke, stroke_m, a, b, at in parts:
        n = cuts(stroke_m)
        size = stroke_m / n
        pos, dist = np.array(at).T
        for i in range(int(a // size), min(n, int(np.ceil(b / size)))):
            lo, hi = max(a, i * size), min(b, (i + 1) * size)
            if hi - lo < MIN_PART_M:
                continue
            d0, d1 = np.interp([lo, hi], pos, dist)
            # A jump to a side street and back, or a corner cut short: the ride's time there means nothing.
            if STRETCH[0] <= (d1 - d0) / (hi - lo) <= STRETCH[1]:
                out.append((f"{stroke}.{i}", float(d0), float(d1), (hi - lo) / size))
    return out


# --- The pieces themselves -------------------------------------------------------

def describe(edges, network_of, signals, stops):
    """Geometry and labels of every piece."""
    tree = shapely.STRtree(shapely.points(stops["x"], stops["y"]))
    where = {mode: {network.ends(k, f): k for k in np.flatnonzero(network.usable[network.ways.owner]) for f in (True, False)}
             for mode, network in network_of.items()}
    rows = []
    for stroke, g in edges.groupby("stroke", sort=False):
        mode = g["mode"].iloc[0]
        network = network_of[mode]
        ways = network.ways
        steps = [(k, network.ends(k, True) == (p, q)) for p, q in zip(g["p"], g["q"]) for k in [where[mode][p, q]]]
        line = shapely.LineString([network.position(*steps[0], 0.0), *(network.position(k, f, network.piece_len[k]) for k, f in steps)])
        starts, n = g["start_m"].to_numpy(), cuts(g["stroke_m"].iloc[0])
        size = line.length / n
        lit = signals.along(DenseShape(line)) if len(signals.tags) else []
        for i in range(n):
            piece = shapely.ops.substring(line, i * size, (i + 1) * size)
            names = Counter()
            for (k, _), a in zip(steps, starts):
                overlap = min(a + network.piece_len[k], (i + 1) * size) - max(a, i * size)
                if overlap > 0 and (name := street_name(ways, k)):
                    names[name] += overlap
            middle = piece.interpolate(0.5, normalized=True)
            near = stops["stop_name"].iloc[int(tree.nearest(middle))]
            shares = osm.classify_segment(ways, piece, mode)
            lon, lat = to_wgs84(*shapely.get_coordinates(piece).T)
            rows.append((f"{stroke}.{i}", mode, piece.length, names.most_common(1)[0][0] if names else None, near,
                         osm.segment_status(shares), round(shares["reserved"], 3), sum(i * size <= s < (i + 1) * size for s in lit),
                         json.dumps(np.round(np.column_stack([lon, lat]), 6).tolist())))
    return pd.DataFrame(rows, columns=["piece_id", "mode", "length_m", "street", "near_stop", "separation", "reserved_share",
                                       "signals", "coords_wgs84"])


def street_name(ways, k):
    """The way's name, or for an unnamed tram track that of the street it runs along."""
    if name := ways.tags[ways.owner[k]].get("name"):
        return name
    if "highway" in ways.tags[ways.owner[k]]:
        return None
    v = ways.b[k] - ways.a[k]
    x, y = (ways.a[k] + ways.b[k]) / 2
    norm = np.hypot(*v)
    beside = ways.parallel(x, y, *(v / norm), osm.ROAD_SEARCH_M) if norm else {}
    named = sorted((offset, ways.tags[i]["name"]) for i, (offset, _) in beside.items()
                   if "highway" in ways.tags[i] and "name" in ways.tags[i])
    return named[0][1] if named else None


def build(store, date, network_of, signals, paths, feeds):
    """Add the feeds' shapes to the pieces of the saved map. paths: {feed: {shape_id: Path}}."""
    out = f"streets/{date}"
    had = store.exists(f"{out}/edges.parquet")
    edges = stores.read_parquet(store, f"{out}/edges.parquet") if had else pd.DataFrame(columns=EDGE_COLUMNS)
    used = [(feeds[v][1][s], path, feeds[v][2][s]) for v in paths for s, path in paths[v].items()]
    grown = add_strokes(edges, network_of, used)
    if len(grown) > len(edges):
        stops = stores.read_parquet(store, f"gtfs/{max(paths)}/stops.parquet")
        new = describe(grown[~grown["stroke"].isin(set(edges["stroke"]))], network_of, signals, stops)
        table = pd.concat([stores.read_parquet(store, f"{out}/pieces.parquet"), new], ignore_index=True) if had else new
        # Edges last: they say which strokes exist, and pieces without edges are harmless.
        store.put(f"{out}/pieces.parquet", stores.parquet_bytes(table.drop_duplicates("piece_id", keep="last")))
        store.put(f"{out}/edges.parquet", stores.parquet_bytes(grown))
    else:
        table = stores.read_parquet(store, f"{out}/pieces.parquet")
    place = {(m, p, q): (s, a, total) for m, p, q, s, a, total in
             zip(grown["mode"], grown["p"], grown["q"], grown["stroke"], grown["start_m"], grown["stroke_m"])}

    for version, by_shape in paths.items():
        shapes, modes, _, lines_of = feeds[version]
        rows, redrawn, covered = [], [], defaultdict(list)
        drawn = {r.shape_id: r.length_m for r in shapes.itertuples()}
        for shape_id, path in by_shape.items():
            mode = modes[shape_id]
            found = along_shape(network_of[mode], mode, path, place)
            rows += [(shape_id, *r) for r in found]
            length = path.line.length if path.line else drawn[shape_id]
            covered[mode].append((sum(d1 - d0 for _, d0, d1, _ in found), length))
            if path.line:
                redrawn.append((shape_id, shapely.to_wkb(path.line), path.line.length, drawn[shape_id]))
        table_of = pd.DataFrame(rows, columns=["shape_id", "piece_id", "d0", "d1", "share"])
        store.put(f"{out}/shape_pieces-{version}.parquet", stores.parquet_bytes(table_of))
        store.put(f"{out}/redrawn-{version}.parquet", stores.parquet_bytes(
            pd.DataFrame(redrawn, columns=["shape_id", "wkb", "length_m", "drawn_m"])))
        lines_on = table_of.assign(line=table_of["shape_id"].map(lines_of)).explode("line").groupby("piece_id")["line"].nunique()
        mine = table[table["piece_id"].isin(set(table_of["piece_id"]))]
        summary = {"feed_version": version, "map_date": date, "version": VERSION}
        for mode, c in covered.items():
            ids = mine.loc[mine["mode"] == mode]
            summary[mode] = {"pieces": len(ids), "covered": round(float(sum(a for a, _ in c) / sum(b for _, b in c)), 4),
                             "length_median_m": round(float(ids["length_m"].median())),
                             "shorter_than_100_m": round(float((ids["length_m"] < 100).mean()), 3),
                             "shared_by_lines": round(float((lines_on.reindex(ids["piece_id"]) > 1).mean()), 3)}
        summary["redrawn"] = [{"lines": lines_of[s], "drawn_m": round(b), "by_street_m": round(a)} for s, _, a, b in redrawn]
        store.put(f"{out}/pieces-{version}.json", json.dumps(summary, indent=1, ensure_ascii=False).encode())
        print(f"feed {version} pieces: {json.dumps({k: v for k, v in summary.items() if k != 'redrawn'})}, "
              f"{len(redrawn)} shapes redrawn", flush=True)


# --- For process_day ----------------------------------------------------------------

class Pieces:
    """The pieces along one feed's shapes, ready for timing."""

    def __init__(self, store, date, version):
        self.date = date
        self.version = f"{VERSION}/{date}"
        self.table = stores.read_parquet(store, f"streets/{date}/pieces.parquet")
        number = {p: i for i, p in enumerate(self.table["piece_id"])}
        along = stores.read_parquet(store, f"streets/{date}/shape_pieces-{version}.parquet")
        along["piece"] = along["piece_id"].map(number).astype(np.int32)
        self.of_shape = {s: tuple(g[c].to_numpy() for c in ("piece", "d0", "d1", "share"))
                         for s, g in along.groupby("shape_id", sort=False)}
        self.redrawn = stores.read_parquet(store, f"streets/{date}/redrawn-{version}.parquet").set_index("shape_id")["wkb"].to_dict()

    def dense(self, shape_id):
        """The redrawn shape, or None when ZET's own drawing is used."""
        return dense_shape(f"redrawn {self.date} {shape_id}", self.redrawn[shape_id]) if shape_id in self.redrawn else None


def current_map(store, version):
    """Date of the newest saved map if a feed's pieces have been cut from it, else None."""
    maps = osm.saved_maps(store)
    return maps[-1] if maps and store.exists(f"streets/{maps[-1]}/pieces-{version}.json") else None


def current_method(store, version):
    """The method_version that a day of this feed would get now; None without pieces."""
    date = current_map(store, version)
    return date and f"{VERSION}/{date}"


def load(store, version):
    """The pieces for a feed on the newest saved map; None if they haven't been made yet."""
    date = current_map(store, version)
    return date and Pieces(store, date, version)
