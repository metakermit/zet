"""Tag stop-to-stop segments with lane separation and traffic signals from OpenStreetMap.

    python -m analytics.osm [--version FEED] [--osm-json PATH] [--new-map] [--force]

Writes to gtfs/<feed_version>/ in the store, next to the static tables:
  segment_tags.parquet   separation status, the length shares behind it, signal count
  shape_signals.parquet  distance of each signalised junction or crossing along each shape
  osm_tags.json          when and from what the tags were made (written last)

The map is downloaded once and saved as streets/<map_date>/osm.json.gz, which analytics.streets
uses too.

Every SAMPLE_STEP_M along a segment, the way the vehicle runs on is classed as
  separated  own track or road that cars can't use
  reserved   a painted tram/bus lane on a road shared with cars
  mixed      shared with cars
  unknown    no matching way, or the map doesn't settle it
and the shares decide the segment's status (see segment_status). Hand-checked
corrections go in separation_overrides.csv and apply whenever a day is processed.

Data (c) OpenStreetMap contributors, ODbL.
"""

import argparse
import gzip
import http.client
import json
import re
import shutil
import socket
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import shapely

from . import store as stores
from .geo import dense_shape, to_metric

USER_AGENT = "gtfs-segment-tagger/1.0"
OVERRIDES = Path(__file__).with_name("separation_overrides.csv")
# Bump when the rules below change: the nightly job then tags every feed again from the saved map.
TAG_RULES = 2
STATUSES = ("separated", "reserved", "partial", "mixed", "unknown")

SAMPLE_STEP_M = 20.0
MATCH_M = 15.0            # farthest a way may be from the segment to be the one the vehicle uses
PARALLEL_DEG = 30.0       # and the largest angle between them
TIE_M = 3.0               # ways this close to equally near must agree, else the sample is unknown
TRACK_TIE_M = 1.5         # the same for tram tracks, less than the distance between a street's two tracks
ROAD_SEARCH_M = 20.0      # look this far from a tram track for a road that could contain it
LANE_M = 3.25             # lane width when working out a road's extent from its lanes tag
CLEAR_M = 1.0             # a track this far outside the road's edge is off the road
UNKNOWN_MAX = 0.3         # more unknown length than this makes the segment unknown
DOMINANT = 0.8            # share of the known length needed to give the segment one status
SIGNAL_OFFSET_M = 15.0    # farthest a signal may be from the shape
SIGNAL_CLUSTER_M = 50.0   # signals within this distance along the shape are one junction

CAR_ROADS = {"motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential",
             "living_street", "service", "road"}
CAR_ROADS |= {f"{h}_link" for h in ("motorway", "trunk", "primary", "secondary", "tertiary")}
CAR_FREE = {"busway", "bus_guideway", "pedestrian"}


# --- What a way's tags say -------------------------------------------------

def oneway(tags):
    """1: only along the way's direction, -1: only against it, 0: both."""
    v = tags.get("oneway")
    if v in ("yes", "true", "1"):
        return 1
    if v == "-1":
        return -1
    return 1 if tags.get("junction") in ("roundabout", "circular") and v != "no" else 0


def cars_allowed(tags):
    """Whether general traffic may use this highway."""
    if tags.get("highway") not in CAR_ROADS:
        return False
    # The most specific access key wins.
    for key in ("motorcar", "motor_vehicle", "vehicle", "access"):
        if key in tags:
            return tags[key] not in ("no", "private")
    return True


def has_reserved_lane(tags, vehicle, forward):
    """Whether a lane is set aside for `vehicle` ("tram" or "bus") when travelling along (or against) the way."""
    suffixes = ("", ":forward" if forward else ":backward")
    # Each keeps to its own: a bus-only lane says nothing about trams, nor a tram lane about buses.
    kinds = (vehicle, "psv")
    for kind in kinds:
        for suffix in suffixes:
            if re.fullmatch(r"[1-9]\d*", tags.get(f"lanes:{kind}{suffix}", "")):
                return True
            if "designated" in re.split(r"[|;]", tags.get(f"{kind}:lanes{suffix}", "")):
                return True
    if vehicle == "bus":
        # Right-hand traffic: the right side of a two-way road runs along the way.
        side = "right" if forward or oneway(tags) else "left"
        return any(tags.get(k) == "lane" for k in ("busway", "busway:both", f"busway:{side}"))
    return False


def road_class(tags, vehicle, forward):
    if not cars_allowed(tags):
        return "separated"
    return "reserved" if has_reserved_lane(tags, vehicle, forward) else "mixed"


def track_class(track, roads, forward):
    """Class of a tram track, given (tags, offset from the track, forward) of the car roads alongside it."""
    if "highway" in track:  # Zagreb's street tracks are often one way tagged as both road and tram
        return road_class(track, "tram", forward)
    # Zagreb's tracks are drawn as their own ways and the road isn't marked, so whether they are
    # in the street follows from how far they are from its centre line and how wide it is.
    undecided = False
    for tags, offset, road_forward in sorted(roads, key=lambda r: r[1]):
        if track.get("embedded") == "yes" or offset < 1.0 or tags.get("embedded_rails") in ("tram", "yes"):
            return road_class(tags, "tram", road_forward)
        lanes = int(tags["lanes"]) if tags.get("lanes", "").isdigit() else None
        # Without a lane count, assume a narrow road to place the track in it and a wide one to rule that out.
        if offset < (lanes or (1 if oneway(tags) else 2)) * LANE_M / 2:
            return road_class(tags, "tram", road_forward)
        undecided |= offset <= (lanes or 4) * LANE_M / 2 + CLEAR_M
    return "unknown" if undecided else "separated"


def segment_status(shares):
    """Status from the length shares: 'partial' covers segments that change along the way."""
    known = 1.0 - shares["unknown"]
    if shares["unknown"] > UNKNOWN_MAX:
        return "unknown"
    for status in ("separated", "reserved", "mixed"):
        if shares[status] >= DOMINANT * known:
            return status
    return "partial"


# --- Geometry --------------------------------------------------------------

class Ways:
    """OSM ways near the network, searchable by position and direction."""

    def __init__(self, elements, near, within=ROAD_SEARCH_M + MATCH_M):
        self.ids, self.tags, self.nodes, lines = [], [], [], []
        for e in elements:
            if e["type"] != "way" or len(e.get("geometry", [])) < 2:
                continue
            x, y = to_metric([p["lon"] for p in e["geometry"]], [p["lat"] for p in e["geometry"]])
            line = shapely.LineString(np.column_stack([x, y]))
            if not len(near.query(line, predicate="dwithin", distance=within)):
                continue
            self.ids.append(e.get("id", 0))
            self.tags.append(e["tags"])
            self.nodes.append(e.get("nodes", []))
            lines.append(line)
        # One entry per straight piece, so each has a single direction.
        a, b, owner = [], [], []
        for i, line in enumerate(lines):
            c = shapely.get_coordinates(line)
            a.append(c[:-1]); b.append(c[1:]); owner.append(np.full(len(c) - 1, i))
        self.a = np.concatenate(a) if a else np.empty((0, 2))
        self.b = np.concatenate(b) if b else np.empty((0, 2))
        self.owner = np.concatenate(owner) if owner else np.empty(0, int)
        self.tree = shapely.STRtree(shapely.linestrings(np.stack([self.a, self.b], axis=1)))

    def parallel(self, x, y, ux, uy, radius):
        """{way index: (offset, forward)} of ways within radius running parallel to direction (ux, uy)."""
        point = shapely.Point(x, y)
        out = {}
        for k in self.tree.query(point, predicate="dwithin", distance=radius):
            v = self.b[k] - self.a[k]
            norm = np.hypot(*v)
            if not norm:
                continue
            cos = (v[0] * ux + v[1] * uy) / norm
            if abs(cos) < np.cos(np.radians(PARALLEL_DEG)):
                continue
            offset = float(self.tree.geometries[k].distance(point))
            way = int(self.owner[k])
            if way not in out or offset < out[way][0]:
                out[way] = (offset, bool(cos > 0))
        return out


def drivable(tags, forward):
    return oneway(tags) in (0, 1 if forward else -1)


def classify_sample(ways, x, y, ux, uy, vehicle):
    near = ways.parallel(x, y, ux, uy, MATCH_M)
    found = []
    for i, (offset, forward) in near.items():
        tags = ways.tags[i]
        if vehicle == "tram":
            # Tracks are often drawn without a direction, so oneway isn't required to agree.
            if tags.get("railway") == "tram":
                found.append((offset, i, forward))
        elif (tags.get("highway") in CAR_ROADS | CAR_FREE) and (drivable(tags, forward) or tags.get("oneway:bus") == "no"
                                                                or tags.get("oneway:psv") == "no"):
            found.append((offset, i, forward))
    if not found:
        return "unknown"
    best = min(found)[0]
    classes = set()
    for offset, i, forward in found:
        if offset > best + (TRACK_TIE_M if vehicle == "tram" else TIE_M):
            continue
        tags = ways.tags[i]
        if vehicle == "bus":
            classes.add(road_class(tags, "bus", forward))
            continue
        # Distances to roads are measured from the track, not from the GTFS shape.
        px, py = nearest_on_way(ways, i, x, y)
        roads = [(ways.tags[j], off, fwd) for j, (off, fwd) in ways.parallel(px, py, ux, uy, ROAD_SEARCH_M).items()
                 if j != i and cars_allowed(ways.tags[j])]
        classes.add(track_class(tags, roads, forward))
    return classes.pop() if len(classes) == 1 else "unknown"


def nearest_on_way(ways, i, x, y):
    k = slice(*np.searchsorted(ways.owner, [i, i + 1]))  # owner is sorted
    p = shapely.Point(x, y)
    pieces = ways.tree.geometries[k]
    piece = pieces[int(np.argmin(shapely.distance(pieces, p)))]
    q = piece.interpolate(piece.project(p))
    return q.x, q.y


def classify_segment(ways, line, vehicle):
    n = max(1, round(line.length / SAMPLE_STEP_M))
    counts = dict.fromkeys(("separated", "reserved", "mixed", "unknown"), 0)
    for d in (np.arange(n) + 0.5) * line.length / n:
        p = line.interpolate(d)
        a, b = line.interpolate(max(0.0, d - 5)), line.interpolate(min(line.length, d + 5))
        norm = np.hypot(b.x - a.x, b.y - a.y)
        cls = "unknown" if not norm else classify_sample(ways, p.x, p.y, (b.x - a.x) / norm, (b.y - a.y) / norm, vehicle)
        counts[cls] += 1
    return {k: v / n for k, v in counts.items()}


# --- Signals ---------------------------------------------------------------

def is_signal(tags):
    return (tags.get("highway") == "traffic_signals" or tags.get("crossing") == "traffic_signals"
            or tags.get("crossing:signals") == "yes")


class Signals:
    def __init__(self, elements):
        nodes = [e for e in elements if e["type"] == "node" and is_signal(e.get("tags", {}))]
        self.tags = [e["tags"] for e in nodes]
        self.x, self.y = to_metric([e["lon"] for e in nodes], [e["lat"] for e in nodes])
        self.tree = shapely.STRtree(shapely.points(np.column_stack([self.x, self.y])))
        ids = {e["id"]: i for i, e in enumerate(nodes)}
        # For each signal, the (direction of the way there, tags) of the ways it sits on.
        self.on = defaultdict(list)
        for e in elements:
            if e["type"] != "way" or "nodes" not in e:
                continue
            for k, node in enumerate(e["nodes"]):
                if node in ids:
                    g = e["geometry"]
                    p, q = g[max(0, k - 1)], g[min(len(g) - 1, k + 1)]
                    px, py = to_metric([p["lon"], q["lon"]], [p["lat"], q["lat"]])
                    v = np.array([px[1] - px[0], py[1] - py[0]])
                    if np.hypot(*v):
                        self.on[ids[node]].append((v / np.hypot(*v), e["tags"]))

    def faces(self, i, u):
        """False if signal i only controls traffic going the opposite way to unit vector u."""
        opposed = []
        for v, tags in self.on[i]:
            facing = {"forward": 1, "backward": -1}.get(self.tags[i].get("traffic_signals:direction")) or oneway(tags)
            opposed.append(bool(facing) and float(v @ u) * facing < -np.cos(np.radians(PARALLEL_DEG)))
        return not opposed or not all(opposed)

    def along(self, dense):
        """Distances along a shape at which it meets a signalised junction or crossing, one per junction."""
        found = []
        for i in self.tree.query(dense.line, predicate="dwithin", distance=SIGNAL_OFFSET_M):
            for d, _ in dense.candidates(self.x[i], self.y[i], SIGNAL_OFFSET_M):
                a, b = (dense.line.interpolate(np.clip(d + s, 0, dense.length)) for s in (-5, 5))
                u = np.array([b.x - a.x, b.y - a.y])
                if np.hypot(*u) and self.faces(i, u / np.hypot(*u)):
                    found.append(d)
        return cluster(found)


def cluster(distances):
    """First distance of each group of signals; a big junction has several nodes but stops a vehicle once."""
    out = []
    for d in sorted(distances):
        if not out or d - out[-1] > SIGNAL_CLUSTER_M:
            out.append(d)
    return out


# --- Building and loading the tags ------------------------------------------

def tag_feed(store, version, osm):
    """Write the tags for one loaded static feed version."""
    read = lambda name: stores.read_parquet(store, f"gtfs/{version}/{name}.parquet")
    segments, shapes, routes, ps = read("segments"), read("shapes"), read("routes"), read("pattern_stops")
    trams = set(routes.loc[routes["route_type"] == 0, "route_id"])
    elements = osm["elements"]

    lines = []
    for coords in segments["coords_wgs84"]:
        lon, lat = np.array(json.loads(coords)).T
        lines.append(shapely.LineString(np.column_stack(to_metric(lon, lat))))
    ways = Ways(elements, shapely.STRtree(lines))
    signals = Signals(elements)

    used = shapes[shapes["shape_id"].isin(ps["shape_id"])]
    by_shape = {r.shape_id: signals.along(dense_shape(r.shape_id, r.wkb)) for r in used.itertuples()}
    shape_signals = pd.DataFrame([(s, d) for s, ds in by_shape.items() for d in ds], columns=["shape_id", "dist_m"])
    shape_signals = shape_signals.astype({"shape_id": str, "dist_m": float})

    # A segment's geometry comes from the first pattern that has it; count signals on the same one.
    first = ps.dropna(subset=["segment_id"]).sort_values(["pattern_id", "idx"]).drop_duplicates("segment_id")
    start = first.set_index("segment_id")[["shape_id", "dist_m"]]
    rows = []
    for seg, line in zip(segments.itertuples(), lines):
        vehicle = "tram" if trams & set(seg.route_ids.split(",")) else "bus"
        shares = classify_segment(ways, line, vehicle)
        d0 = start.at[seg.segment_id, "dist_m"]
        count = sum(d0 <= d < d0 + seg.length_m for d in by_shape[start.at[seg.segment_id, "shape_id"]])
        rows.append((seg.segment_id, segment_status(shares), *(round(shares[k], 3) for k in shares), count))
    tags = pd.DataFrame(rows, columns=["segment_id", "separation", "separated_share", "reserved_share", "mixed_share",
                                       "unknown_share", "signals"])

    out = f"gtfs/{version}"
    store.put(f"{out}/segment_tags.parquet", stores.parquet_bytes(tags))
    store.put(f"{out}/shape_signals.parquet", stores.parquet_bytes(shape_signals))
    meta = {
        "feed_version": version,
        "rules": TAG_RULES,
        "osm_timestamp": osm.get("osm3s", {}).get("timestamp_osm_base"),
        "tagged_at": datetime.now(timezone.utc).isoformat(),
        "segments": tags["separation"].value_counts().to_dict(),
        "attribution": "© OpenStreetMap contributors, ODbL",
    }
    store.put(f"{out}/osm_tags.json", json.dumps(meta, indent=2, ensure_ascii=False).encode())
    print(f"osm tags for feed {version}: {meta['segments']}", flush=True)


def tags_current(store, version):
    """Whether a feed has tags made with the current rules."""
    key = f"gtfs/{version}/osm_tags.json"
    return store.exists(key) and json.loads(store.get(key)).get("rules") == TAG_RULES


def load_tags(store, version, overrides=OVERRIDES):
    """(segment tags with hand corrections, signal distances per shape, metadata), or None if the feed isn't tagged."""
    if not store.exists(f"gtfs/{version}/osm_tags.json"):
        return None
    meta = json.loads(store.get(f"gtfs/{version}/osm_tags.json"))
    tags = stores.read_parquet(store, f"gtfs/{version}/segment_tags.parquet").set_index("segment_id")
    signals = stores.read_parquet(store, f"gtfs/{version}/shape_signals.parquet")
    fixes = pd.read_csv(overrides, dtype=str).set_index("segment_id")["status"]
    bad = fixes[~fixes.isin(STATUSES)]
    if len(bad) or fixes.index.has_duplicates:
        raise ValueError(f"{overrides}: each segment once, with a status from {', '.join(STATUSES)}; check {list(bad.index)}")
    fixes = fixes[fixes.index.isin(tags.index)]
    tags["checked"] = tags.index.isin(fixes.index)
    tags.loc[fixes.index, "separation"] = fixes
    return tags, {s: np.sort(g.to_numpy()) for s, g in signals.groupby("shape_id")["dist_m"]}, meta


# --- The map -----------------------------------------------------------------
#
# One copy of the map is saved in the store and used for everything, so lane tags and street
# matching agree, later edits don't shift anything, and one download has to succeed only once.
# The main source is Geofabrik's daily extract, which is made for downloading; a public Overpass
# server is the fallback. overpass-api.de is not used: it can't be reached from Render (its operator has blocked cloud hosts).

EXTRACT_URL = "https://download.geofabrik.de/europe/croatia/croatia-latest.osm.pbf"  # ~200 MB
OVERPASS_URL = "https://overpass.private.coffee/api/interpreter"  # open to any project
SKIPPED_SERVICE = {"parking_aisle", "driveway"}
MAP_MARGIN_DEG = 0.03     # save about 2-3 km more map than today's lines need, for new ones


def wanted_way(tags):
    return tags.get("railway") == "tram" or (tags.get("highway") in CAR_ROADS | CAR_FREE
                                             and tags.get("service") not in SKIPPED_SERVICE)


def query(bbox):
    south, west, north, east = bbox
    roads = "|".join(sorted(CAR_ROADS | CAR_FREE))
    return f"""[out:json][timeout:180][bbox:{south:.4f},{west:.4f},{north:.4f},{east:.4f}];
(
  way[railway=tram];
  way[highway~"^({roads})$"][service!~"^({"|".join(sorted(SKIPPED_SERVICE))})$"];
  node[highway=traffic_signals];
  node[crossing=traffic_signals];
  node["crossing:signals"=yes];
);
out body geom;"""


def read_extract(path, bbox):
    """The ways and signals within bbox from an .osm.pbf file, in the form Overpass returns them."""
    import osmium

    south, west, north, east = bbox
    inside = lambda lat, lon: south <= lat <= north and west <= lon <= east
    elements = []
    # All node positions are held in memory (16 bytes each); only tagged objects reach the loop.
    objects = osmium.FileProcessor(path, osmium.osm.NODE | osmium.osm.WAY).with_locations("sparse_mem_array")
    for o in objects.with_filter(osmium.filter.KeyFilter("highway", "railway", "crossing", "crossing:signals")):
        tags = {t.k: t.v for t in o.tags}
        if o.is_node():
            if is_signal(tags) and inside(o.lat, o.lon):
                elements.append({"type": "node", "id": o.id, "lat": round(o.lat, 7), "lon": round(o.lon, 7), "tags": tags})
        elif wanted_way(tags):
            nodes = [(n.ref, n.lat, n.lon) for n in o.nodes if n.location.valid()]
            if any(inside(lat, lon) for _, lat, lon in nodes):
                elements.append({"type": "way", "id": o.id, "nodes": [n[0] for n in nodes], "tags": tags,
                                 "geometry": [{"lat": round(lat, 7), "lon": round(lon, 7)} for _, lat, lon in nodes]})
    with osmium.io.Reader(path, osmium.osm.NOTHING) as reader:
        timestamp = reader.header().get("osmosis_replication_timestamp") or None
    return {"osm3s": {"timestamp_osm_base": timestamp}, "elements": elements}


def from_extract(bbox, url=EXTRACT_URL):
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "extract.osm.pbf"
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": USER_AGENT}), timeout=60) as r:
            expected = r.headers.get("Content-Length")
            with path.open("wb") as f:
                shutil.copyfileobj(r, f, 1 << 20)
        if expected and path.stat().st_size != int(expected):
            raise ValueError(f"got {path.stat().st_size} of {expected} bytes")
        return read_extract(str(path), bbox)


def from_overpass(bbox, url=OVERPASS_URL):
    req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": query(bbox)}).encode(),
                                 headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=240) as r:
        return json.load(r)


SOURCES = ((EXTRACT_URL, from_extract), (OVERPASS_URL, from_overpass))


def connection_report(url):
    """What happens when connecting to each address of the URL's host. Python itself only reports the first one's error."""
    host = urllib.parse.urlsplit(url).hostname
    try:
        found = sorted({info[4][0] for info in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)})
    except OSError as e:
        return f"{host} doesn't resolve: {e}"
    results = []
    for address in found:
        try:
            socket.create_connection((address, 443), timeout=5).close()
            results.append(f"{address} connects")
        except OSError as e:
            results.append(f"{address} {e!r}")
    return f"{host}: {', '.join(results)}"


def download(bbox, attempts=2):
    """Map data for bbox from the first source that delivers it."""
    for url, fetch in SOURCES:
        for attempt in range(1, attempts + 1):
            try:
                print(f"downloading OpenStreetMap data from {url}", flush=True)
                return {**check(fetch(bbox)), "source": url, "bbox": list(bbox)}
            except (OSError, ValueError, RuntimeError, http.client.HTTPException) as e:  # RuntimeError: a damaged extract
                print(f"  attempt {attempt} failed: {e!r}\n  {connection_report(url)}", file=sys.stderr, flush=True)
                if attempt < attempts:
                    time.sleep(30)
    raise SystemExit("no source of OpenStreetMap data could be reached")


def check(osm):
    # Overpass reports a query that ran out of time or memory in a remark, with status 200 and partial data.
    if "error" in osm.get("remark", "") or not any(e["type"] == "way" for e in osm.get("elements", [])):
        raise ValueError(f"incomplete OpenStreetMap data: {osm.get('remark', 'no ways')}")
    return osm


def saved_maps(store):
    """Dates of the saved maps, oldest first."""
    return sorted(m[1] for k in store.list("streets/") if (m := re.fullmatch(r"streets/(\d{4}-\d\d-\d\d)/osm\.json\.gz", k)))


def current_map(store, versions, new=False):
    """(date, data) of the newest saved map; downloads and saves one the first time, or when new is set."""
    boxes = np.array([feed_bbox(store, v) for v in versions])
    south, west = (float(v) for v in boxes[:, :2].min(axis=0))
    north, east = (float(v) for v in boxes[:, 2:].max(axis=0))
    maps = saved_maps(store)
    if maps and not new:
        data = json.loads(gzip.decompress(store.get(f"streets/{maps[-1]}/osm.json.gz")))
        s, w, n, e = data["bbox"]
        if south < s or west < w or north > n or east > e:
            print(f"warning: ZET lines run outside the map saved on {maps[-1]}; --new-map saves a larger one", file=sys.stderr, flush=True)
        return maps[-1], data
    m = MAP_MARGIN_DEG
    data = download((south - m, west - m, north + m, east + m))
    date = f"{datetime.now(timezone.utc):%Y-%m-%d}"
    store.put(f"streets/{date}/osm.json.gz", gzip.compress(json.dumps(data, separators=(",", ":")).encode(), 6))
    return date, data


def feed_bbox(store, version):
    """Extent of the feed's segments (south, west, north, east) with a margin of about 100 m."""
    segments = stores.read_parquet(store, f"gtfs/{version}/segments.parquet", columns=["coords_wgs84"])
    c = np.vstack([np.array(json.loads(s)) for s in segments["coords_wgs84"]])
    (west, south), (east, north) = c.min(axis=0) - 0.0015, c.max(axis=0) + 0.0015
    return south, west, north, east


def ensure(store, version, osm):
    """Tag a feed version from map data in the form Overpass returns it."""
    tag_feed(store, version, check(osm))


def main():
    from .static_gtfs import versions

    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--version", help="static feed version (default: all loaded)")
    ap.add_argument("--osm-json", help="use this Overpass response instead of the saved map")
    ap.add_argument("--new-map", action="store_true", help="save a fresh copy of the map and tag again from it")
    ap.add_argument("--force", action="store_true", help="tag again feeds whose tags are up to date")
    args = ap.parse_args()
    store = stores.from_env()
    print(f"store: {store.description}")
    loaded = [m["feed_version"] for m in versions(store)]
    wanted = [v for v in ([args.version] if args.version else loaded)
              if args.force or args.new_map or not tags_current(store, v)]
    if not wanted:
        return
    osm = json.loads(Path(args.osm_json).read_text()) if args.osm_json else current_map(store, loaded, args.new_map)[1]
    for version in wanted:
        ensure(store, version, osm)


if __name__ == "__main__":
    main()
