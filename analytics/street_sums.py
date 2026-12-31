"""Compact per-day files for the dashboard's streets view, so that it can add up weeks quickly.

    python -m analytics.street_sums

Writes, for every day that has street pieces but not this file yet:

  derived/<date>/street_sums.bin.gz    time sums per piece, line and hour

from that day's street_lines.json and streets.geojson, so nothing is reprocessed, and

  streets/<map_date>/pieces.geojson    what doesn't change from day to day: geometry, names, lanes

process_day.py writes the first one itself for the days it processes.

The .bin.gz is gzip around: the header's length (uint32), the header (JSON, UTF-8), then
the columns one after the other, one value per row, little-endian, without padding. The
header has `pieces` and `lines` (what the numbers in those columns stand for), `free_flow_s`
per piece, `rows`, and `columns` as [name, type]. src/street-sums.js reads it.
"""

import gzip
import json
import re

import numpy as np

from . import store as stores

FORMAT = 1
NAME = "street_sums.bin.gz"
# The order of an hour's row in street_lines.json; delay growth, between lost_s and dwell_signal_s, is always 0 here.
SUMS = {"n": 0, "duration_s": 1, "dwell_s": 2, "stopped_s": 3, "running_s": 4, "lost_s": 5, "dwell_signal_s": 7}


def encode(by_line, free_flow):
    """by_line: {line: {piece_id: {hour: row}}} as in street_lines.json; free_flow: {piece_id: seconds or None}."""
    pieces = list(free_flow)
    number = {p: i for i, p in enumerate(pieces)}
    lines = list(by_line)
    keys, values = [], []
    for i, line in enumerate(lines):
        for piece_id, hours in by_line[line].items():
            for hour, row in hours.items():
                keys.append((number[piece_id], i, int(hour)))
                values.append(row)
    keys = np.array(keys, dtype=np.int64).reshape(-1, 3)
    values = np.array(values, dtype=np.float64).reshape(-1, 8)
    columns = [("piece", keys[:, 0].astype("<u2")), ("line", keys[:, 1].astype("<u2")), ("hour", keys[:, 2].astype("<u2"))]
    if len(pieces) > 65535 or (len(values) and values.min() < 0):
        raise ValueError("street sums don't fit the format")
    for name, i in SUMS.items():
        v = values[:, i]
        columns.append((name, v.astype("<f4" if name == "n" else "<u2" if not len(v) or v.max() < 65536 else "<u4")))
    header = json.dumps({"format": FORMAT, "rows": len(keys), "pieces": pieces, "lines": lines,
                         "free_flow_s": list(free_flow.values()), "columns": [[name, c.dtype.str[1:]] for name, c in columns]},
                        ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    body = b"".join([np.array([len(header)], "<u4").tobytes(), header, *(c.tobytes() for _, c in columns)])
    return gzip.compress(body, 6, mtime=0)


def pieces_geojson(table):
    """pieces.parquet as GeoJSON, with the property names of streets.geojson."""
    features = [{"type": "Feature", "geometry": {"type": "LineString", "coordinates": json.loads(p.coords_wgs84)}, "properties": {
        "id": p.piece_id, "street": p.street if isinstance(p.street, str) else None, "near": p.near_stop,
        "length_m": round(float(p.length_m)), "tram": p.mode == "tram", "separation": p.separation,
        "reserved_share": float(p.reserved_share), "signals": int(p.signals)}} for p in table.itertuples()]
    return json.dumps({"type": "FeatureCollection", "features": features}, ensure_ascii=False, allow_nan=False,
                      separators=(",", ":")).encode()


def write_pieces(store):
    """pieces.geojson for every saved map that has pieces; put only when it changed."""
    for key in store.list("streets/"):
        if re.fullmatch(r"streets/[\d-]{10}/pieces\.parquet", key):
            target = key.replace(".parquet", ".geojson")
            body = pieces_geojson(stores.read_parquet(store, key))
            if not store.exists(target) or store.get(target) != body:
                store.put(target, body)
                print(f"wrote {target}")


def convert(store, day):
    features = json.loads(store.get(f"derived/{day}/streets.geojson"))["features"]
    by_line = json.loads(store.get(f"derived/{day}/street_lines.json"))
    store.put(f"derived/{day}/{NAME}", encode(by_line, {f["properties"]["id"]: f["properties"]["free_flow_s"] for f in features}))


def main():
    store = stores.from_env()
    print(f"store: {store.description}")
    write_pieces(store)
    keys = set(store.list("derived/"))
    days = sorted(m[1] for k in keys if (m := re.fullmatch(r"derived/([\d-]{10})/street_lines\.json", k)))
    waiting = [d for d in days if f"derived/{d}/{NAME}" not in keys and f"derived/{d}/summary.json" in keys]
    for day in waiting:
        convert(store, day)
    print(f"compact street sums written for: {', '.join(waiting) or 'no days, all have them'}")


if __name__ == "__main__":
    main()
