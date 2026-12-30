"""Versioned static GTFS loader.

    python -m analytics.static_gtfs [--zip PATH | --url URL] [--force]

The zip comes from the collector's copy in the store (gtfs-static/latest.zip) when
there is one, so that only the collector talks to ZET. Without a copy, as on a
laptop with just data/, it is downloaded from ZET; --url forces that.

Writes gtfs/<feed_version>/ in the store (local data/ or the R2 bucket, see
store.py) with the source zip and Parquet tables:
routes, trips (+ pattern_id), stops, shapes (EPSG:3765 WKB), stop_times,
pattern_stops (stop distance along shape) and segments (stop-to-stop).
"""

import argparse
import hashlib
import io
import json
import os
import sys
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import shapely
import shapely.ops

from . import store as stores
from .geo import DenseShape, locate_stops_on_shape, to_metric, to_wgs84

DEFAULT_URL = "https://www.zet.hr/gtfs-scheduled/latest"
# The collector's copy of that zip and what it knows about it; the same keys as in src/snapshot-key.js.
MIRROR_ZIP = "gtfs-static/latest.zip"
MIRROR_META = "gtfs-static/latest.json"
# Who ZET sees when this downloads directly; the same client as in src/polite-feed.js.
USER_AGENT = "zet-map-collector/1.0 (+https://github.com/metakermit/zet#data-source)"
# Share of a day's realtime trips a feed must know to be taken at once, and to be used at all.
GOOD_MATCH = 0.9
MIN_MATCH = 0.5


def _read(z, name, **kw):
    return pd.read_csv(z.open(name), dtype=str, keep_default_na=False, **kw)


def _gtfs_seconds(series):
    """'HH:MM:SS' (HH may exceed 23) to seconds since service-day noon - 12h."""
    parts = series.str.split(":", expand=True).astype(int)
    return parts[0] * 3600 + parts[1] * 60 + parts[2]


def build(zip_bytes, store, force=False):
    """Load a GTFS zip into gtfs/<feed_version>/ unless that version is already there; returns the version."""
    z = zipfile.ZipFile(io.BytesIO(zip_bytes))
    feed_info = _read(z, "feed_info.txt").iloc[0]
    version = feed_info["feed_version"]
    out = f"gtfs/{version}"
    if store.exists(f"{out}/feed.json") and not force:
        print(f"feed {version} already loaded")
        return version
    store.put(f"{out}/source.zip", zip_bytes)

    routes = _read(z, "routes.txt")[["route_id", "route_short_name", "route_long_name", "route_type"]]
    routes["route_type"] = routes["route_type"].astype(int)

    stops = _read(z, "stops.txt")[["stop_id", "stop_name", "stop_lat", "stop_lon", "parent_station"]]
    stops["stop_lat"] = stops["stop_lat"].astype(float)
    stops["stop_lon"] = stops["stop_lon"].astype(float)
    stops["x"], stops["y"] = to_metric(stops["stop_lon"], stops["stop_lat"])

    print("shapes...")
    sh = _read(z, "shapes.txt")
    sh["seq"] = sh["shape_pt_sequence"].astype(int)
    sh = sh.sort_values(["shape_id", "seq"])
    sh["x"], sh["y"] = to_metric(sh["shape_pt_lon"].astype(float), sh["shape_pt_lat"].astype(float))
    shape_rows = []
    lines = {}
    for shape_id, g in sh.groupby("shape_id", sort=False):
        if len(g) < 2:  # e.g. 330_4 in feed 000398; its trips get no pattern
            print(f"  skipping shape {shape_id}: {len(g)} point(s)")
            continue
        line = shapely.LineString(np.column_stack([g["x"].to_numpy(), g["y"].to_numpy()]))
        lines[shape_id] = line
        shape_rows.append((shape_id, shapely.to_wkb(line), line.length))
    shapes = pd.DataFrame(shape_rows, columns=["shape_id", "wkb", "length_m"])

    print("stop_times...")
    st = _read(z, "stop_times.txt", usecols=["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"])
    st["stop_sequence"] = st["stop_sequence"].astype(int)
    st = st.sort_values(["trip_id", "stop_sequence"])
    st["idx"] = st.groupby("trip_id").cumcount().astype(np.int32)
    st["arr_s"] = _gtfs_seconds(st["arrival_time"]).astype(np.int32)
    st["dep_s"] = _gtfs_seconds(st["departure_time"]).astype(np.int32)
    stop_times = st[["trip_id", "idx", "stop_id", "arr_s", "dep_s"]].reset_index(drop=True)

    trips = _read(z, "trips.txt")[["trip_id", "route_id", "service_id", "direction_id", "shape_id", "trip_headsign"]]

    # A pattern is a shape plus an ordered stop list; trips sharing one share stop distances.
    print("patterns...")
    stop_lists = stop_times.groupby("trip_id", sort=False)["stop_id"].agg("|".join).rename("stop_list")
    trips = trips.merge(stop_lists, on="trip_id", how="left")
    # Trips without a usable shape (feed 000398 has ~5% on tram lines, probably diversions)
    # or without stop times can't be projected: they stay in trips with no pattern_id.
    usable = trips["shape_id"].isin(lines) & trips["stop_list"].notna()
    print(f"  {int((~usable).sum())} of {len(trips)} trips have no usable shape or stop times")
    keys = trips.loc[usable, ["shape_id", "stop_list"]].drop_duplicates().reset_index(drop=True)
    keys["pattern_id"] = keys["shape_id"] + "#" + keys.groupby("shape_id").cumcount().astype(str)
    trips = trips.merge(keys, on=["shape_id", "stop_list"], how="left").drop(columns="stop_list")

    stop_xy = stops.set_index("stop_id")[["x", "y"]]
    ps_rows = []
    for row in keys.itertuples():
        stop_ids = row.stop_list.split("|")
        xy = stop_xy.loc[stop_ids]
        dense = DenseShape(lines[row.shape_id])
        dists, offsets = locate_stops_on_shape(dense, xy["x"].to_numpy(), xy["y"].to_numpy())
        for i, (sid, d, off) in enumerate(zip(stop_ids, dists, offsets)):
            ps_rows.append((row.pattern_id, row.shape_id, i, sid, float(d), float(off)))
    pattern_stops = pd.DataFrame(ps_rows, columns=["pattern_id", "shape_id", "idx", "stop_id", "dist_m", "offset_m"])

    print("segments...")
    # Stop-to-stop segments, shared by every pattern that serves the same consecutive stops.
    ps = pattern_stops.sort_values(["pattern_id", "idx"])
    nxt = ps.groupby("pattern_id").shift(-1)
    seg = ps.assign(to_stop_id=nxt["stop_id"], to_dist_m=nxt["dist_m"], to_offset_m=nxt["offset_m"]).dropna(subset=["to_stop_id"])
    seg = seg.rename(columns={"stop_id": "from_stop_id", "dist_m": "from_dist_m"})
    seg["segment_id"] = seg["from_stop_id"] + ">" + seg["to_stop_id"]
    pattern_route = trips.dropna(subset=["pattern_id"]).drop_duplicates("pattern_id").set_index("pattern_id")["route_id"]
    seg["route_id"] = seg["pattern_id"].map(pattern_route)
    # How far the end stops are from the shape; large values mean bad stop coordinates.
    seg["stop_offset_m"] = np.maximum(seg["offset_m"], seg["to_offset_m"].astype(float))
    seg_routes = seg.groupby("segment_id")["route_id"].agg(lambda s: ",".join(sorted(set(s), key=lambda r: (len(r), r))))
    first = seg.drop_duplicates("segment_id").set_index("segment_id")
    seg_rows = []
    for sid, r in first.iterrows():
        piece = shapely.ops.substring(lines[r["shape_id"]], r["from_dist_m"], r["to_dist_m"])
        coords = shapely.get_coordinates(piece)
        if len(coords) < 2:
            coords = np.vstack([coords, coords])
        lon, lat = to_wgs84(coords[:, 0], coords[:, 1])
        seg_rows.append((sid, r["from_stop_id"], r["to_stop_id"], r["to_dist_m"] - r["from_dist_m"],
                         seg_routes[sid], r["stop_offset_m"], json.dumps(np.round(np.column_stack([lon, lat]), 6).tolist())))
    segments = pd.DataFrame(seg_rows, columns=["segment_id", "from_stop_id", "to_stop_id", "length_m", "route_ids", "stop_offset_m", "coords_wgs84"])
    pattern_stops = pattern_stops.merge(  # segment that starts at each pattern stop
        seg[["pattern_id", "idx", "segment_id"]], on=["pattern_id", "idx"], how="left")

    calendar_dates = _read(z, "calendar_dates.txt")

    for name, df in [("routes", routes), ("stops", stops), ("shapes", shapes), ("stop_times", stop_times),
                     ("trips", trips), ("pattern_stops", pattern_stops), ("segments", segments),
                     ("calendar_dates", calendar_dates)]:
        store.put(f"{out}/{name}.parquet", stores.parquet_bytes(df))

    meta = {
        "feed_version": version,
        "feed_start_date": feed_info["feed_start_date"],
        "feed_end_date": feed_info["feed_end_date"],
        "sha256": hashlib.sha256(zip_bytes).hexdigest(),
        "loaded_at": datetime.now(timezone.utc).isoformat(),
        "counts": {"routes": len(routes), "trips": len(trips),
                   "trips_without_pattern": int(trips["pattern_id"].isna().sum()), "patterns": len(keys), "segments": len(segments)},
        "max_stop_offset_m": float(pattern_stops["offset_m"].max()),
    }
    # Written last: a version counts as loaded only once all its tables are in place.
    store.put(f"{out}/feed.json", json.dumps(meta, indent=2).encode())
    print(json.dumps(meta, indent=2))
    return version


def download(url=DEFAULT_URL):
    print(f"downloading {url}")
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/zip, */*;q=0.1"})
    with urllib.request.urlopen(request, timeout=120) as r:
        return r.read()


def source_zip(store, zip_path=None, url=None, env=os.environ):
    """The static GTFS zip to load: a file, a URL, the collector's copy, or as a last resort ZET itself."""
    if zip_path:
        return Path(zip_path).read_bytes()
    if url:
        return download(url)
    if store.exists(MIRROR_ZIP):
        meta = json.loads(store.get(MIRROR_META)) if store.exists(MIRROR_META) else {}
        print(f"using the collector's copy, fetched {meta.get('fetched_at', 'at an unknown time')}"
              f" (last modified {meta.get('last_modified', 'unknown')})")
        return store.get(MIRROR_ZIP)
    if env.get("RENDER"):
        # ZET doesn't answer Render, and asking anyway is what we stopped doing.
        raise OSError(f"no {MIRROR_ZIP} in the store yet: the collector hasn't copied ZET's static GTFS there")
    return download(DEFAULT_URL)


def versions(store):
    keys = [k for k in store.list("gtfs/") if k.endswith("/feed.json")]
    out = [json.loads(store.get(k)) for k in keys]
    return sorted(out, key=lambda m: (m["feed_start_date"], m["feed_version"]))


def version_for(store, service_date: str, trip_ids):
    """The loaded feed that service_date (YYYYMMDD) ran on: the one that knows its realtime trip ids.

    Normally that's the newest feed whose validity covers the date. ZET sometimes
    switches trip ids a day before the new feed's start date, or publishes a feed
    late (8 December 2026 ran on ids that only feed 000399, valid from the 9th,
    has), so fall back to whichever feed matches best.
    """
    trip_ids = set(trip_ids)
    loaded = versions(store)
    valid = [m for m in loaded if m["feed_start_date"] <= service_date <= m["feed_end_date"]]
    others = [m for m in loaded if m not in valid]
    best, best_share = None, 0.0
    # Newest valid feed first, then the other feeds, nearest start date first.
    distance = lambda m: abs(datetime.strptime(m["feed_start_date"], "%Y%m%d") - datetime.strptime(service_date, "%Y%m%d"))
    for m in valid[::-1] + sorted(others, key=distance):
        known = stores.read_parquet(store, f"gtfs/{m['feed_version']}/trips.parquet", columns=["trip_id"])["trip_id"]
        share = len(trip_ids.intersection(known)) / max(len(trip_ids), 1)
        if share >= GOOD_MATCH:
            return m["feed_version"]
        if share > best_share:
            best, best_share = m["feed_version"], share
    if best_share < MIN_MATCH:
        raise RuntimeError(f"no loaded static GTFS matches the trips of {service_date} "
                           f"(best: {best}, {best_share:.0%} of {len(trip_ids)} trips)")
    print(f"warning: static feed {best} knows only {best_share:.0%} of the trips of {service_date}")
    return best


def write_route_types(store):
    """Write gtfs/route_types.json, the live map's tram/bus lookup, from the newest loaded feed."""
    loaded = versions(store)
    if not loaded:
        return
    version = loaded[-1]["feed_version"]
    routes = stores.read_parquet(store, f"gtfs/{version}/routes.parquet")
    types = {r: int(t) for r, t in zip(routes["route_id"], routes["route_type"])}
    store.put("gtfs/route_types.json", json.dumps({"feed_version": version, "route_types": types}).encode())


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--zip")
    ap.add_argument("--url", help=f"download from here even if the store has the collector's copy ({DEFAULT_URL})")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()
    store = stores.from_env()
    print(f"store: {store.description}")
    # Before getting the zip too: that can fail, and the live map can use a feed loaded earlier.
    write_route_types(store)
    try:
        data = source_zip(store, args.zip, args.url)
    except OSError as e:
        raise SystemExit(f"static GTFS download failed: {e}")
    build(data, store, force=args.force)
    write_route_types(store)


if __name__ == "__main__":
    sys.exit(main())
