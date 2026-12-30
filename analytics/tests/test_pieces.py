"""Street pieces: tracing shapes through the network, cutting, and timing rides on them."""

import json

import numpy as np
import pandas as pd
import pytest
import shapely

from analytics import osm, pieces, streets
from analytics.process_day import process_day
from analytics.store import read_parquet
from analytics.tests.test_osm import DATE, OSM, store  # noqa: F401  (store is a fixture with a day of pings)
from analytics.tests.test_streets import bent, line, network, way

PRIMARY = {"highway": "primary"}


def traced(net, shape):
    d, _, _, chosen, joined = streets.match(net, shape)
    return pieces.trace(net, shape, d, chosen, joined)


def cut(net, *shapes, edges=None):
    """(edges, pieces along each shape) for bus shapes with the given numbers of trips."""
    paths = [traced(net, s) for s, _ in shapes]
    edges = pd.DataFrame(columns=pieces.EDGE_COLUMNS) if edges is None else edges
    edges = pieces.add_strokes(edges, {"bus": net}, [("bus", p, n) for p, (_, n) in zip(paths, shapes)])
    place = {("bus", r.p, r.q): (r.stroke, r.start_m, r.stroke_m) for r in edges.itertuples()}
    return edges, [pieces.along_shape(net, "bus", p, place) for p in paths]


CROSS = [way(1, [0, 1000], 0, nodes=[1, 2], **PRIMARY), way(2, [1000, 2000], 0, nodes=[2, 3], **PRIMARY),
         bent(3, [(1000, 0), (1000, -1000)], [2, 4], **PRIMARY)]


def test_lines_share_pieces_whatever_their_drawing_and_directions_do_not():
    net = network("bus", *CROSS)
    _, (a, b, back) = cut(net, (line((0, 4), (2000, 4)), 10), (line((0, -6), (2000, -3)), 1), (line((2000, 2), (0, 2)), 5))
    assert [p for p, *_ in a] == [p for p, *_ in b] and len(a) == 10
    assert not {p for p, *_ in a} & {p for p, *_ in back}
    for _, d0, d1, share in a[1:-1]:
        assert d1 - d0 == pytest.approx(200, abs=1) and share == pytest.approx(1)


def test_a_line_that_turns_off_midway_covers_part_of_a_piece():
    net = network("bus", *CROSS)
    straight, turning = line((0, 0), (2000, 0)), line((0, 0), (1000, 0), (1000, -1000))
    edges, (a, b) = cut(net, (straight, 10), (turning, 1))
    assert edges["stroke"].nunique() == 2  # the busy way runs on through the junction
    assert [p for p, *_ in b[:5]] == [p for p, *_ in a[:5]]
    assert len(b) == 10


def test_a_new_feed_leaves_existing_pieces_alone():
    net = network("bus", *CROSS)
    edges, (a,) = cut(net, (line((0, 0), (2000, 0)), 1))
    grown, (b, c) = cut(net, (line((0, 0), (2000, 0)), 1), (line((0, 0), (1000, 0), (1000, -1000)), 99), edges=edges)
    assert a == b
    pd.testing.assert_frame_equal(grown.iloc[:len(edges)], edges, check_dtype=False)
    assert {p for p, *_ in c} - {p for p, *_ in a} == {f"b2.{i}" for i in range(5)}


def test_strokes_close_a_loop():
    lengths = {(1, 2): 10.0, (2, 3): 10.0, (3, 1): 10.0}
    trips = {((1, 2), (2, 3)): 1, ((2, 3), (3, 1)): 1, ((3, 1), (1, 2)): 1}
    chain, = pieces.strokes(trips, lengths)
    assert set(chain) == set(lengths)


def test_a_straight_hop_follows_the_street():
    # The street goes round a block; the drawing cuts across it between two stops.
    net = network("bus", bent(1, [(0, 0), (500, 0), (500, 300), (1000, 300), (1000, 0), (2000, 0)], [1, 2, 3, 4, 5, 6], **PRIMARY),
                  bent(2, [(700, 300), (700, -200)], [8, 9], highway="service"))
    shape = line((0, 0), (450, 0), (1050, 0), (2000, 0))
    shape = shapely.LineString(np.vstack([shapely.get_coordinates(shape)[:2] + [0, 12], shapely.get_coordinates(shape)[2:]]))
    d, _, _, chosen, joined = streets.match(net, shape)
    fits = np.array([c is not None and bool(j) and c[4] <= streets.FIT_M for c, j in zip(chosen, joined)])
    hops = streets.straight_hops(shape, d, fits)
    assert len(hops) == 1 and hops[0] == pytest.approx((450, 1050), abs=2)
    d, _, _, chosen, joined = streets.match(net, shape, hops)
    path = pieces.trace(net, shape, d, chosen, joined, redraw=True)
    assert path.line.length == pytest.approx(2600, abs=40)
    corner = shapely.Point(*(shapely.get_coordinates(line((500, 300), (500, 301)))[0]))
    assert path.line.distance(corner) < 1
    # Distances are along the new line.
    k, f, a, b, d0, d1 = path.steps[len(path.steps) // 2]
    assert path.line.interpolate(d0).distance(shapely.Point(*net.position(k, f, a))) < 0.5


def test_a_shape_that_fits_is_not_redrawn():
    net = network("bus", *CROSS)
    shape = line((0, 5), (2000, 5))
    d, _, _, chosen, joined = streets.match(net, shape)
    assert streets.straight_hops(shape, d, np.array([c is not None for c in chosen]) & joined) == []


def test_day_with_pieces(store, monkeypatch):  # noqa: F811
    joints = {200: 101, 300: 202}
    elements = [{**e, "nodes": [joints.get(n, n) for n in e["nodes"]]} if "nodes" in e else e for e in OSM["elements"]]
    named = next(i for i, e in enumerate(elements) if "railway" in e["tags"])  # only one street has a name
    elements = [{**e, "tags": {**{k: v for k, v in e["tags"].items() if k != "name"}, **({"name": "Ilica"} if i == named else {})}} for i, e in enumerate(elements)]
    before = process_day(store, DATE, min_samples=3)
    segments = store.get(f"derived/{DATE}/segments.geojson")
    assert before["streets"] is None

    monkeypatch.setattr(osm, "download", lambda bbox: {**OSM, "elements": elements, "bbox": list(bbox)})
    streets.run(store, ["test"])
    after = process_day(store, DATE, min_samples=3)
    # The stop-to-stop figures don't change.
    assert store.get(f"derived/{DATE}/segments.geojson") == segments
    assert after["vehicle_hours"] == before["vehicle_hours"]

    found = {f["properties"]["id"]: f["properties"] for f in json.loads(store.get(f"derived/{DATE}/streets.geojson"))["features"]}
    assert {p["street"] for p in found.values()} == {"Ilica", None}
    tram = {k: p for k, p in found.items() if p["tram"]}
    assert len(tram) == 15 and all(p["routes"] == ["4"] for p in tram.values())
    total = lambda ps, i: sum(row[i] for p in ps.values() for row in p["h"].values())
    # Stops at 100 and 2900 m: 14 pieces' worth of road, by six trams.
    assert total(tram, 0) == pytest.approx(6 * 14, abs=0.5)
    # Each waits 60 s at the stop at 1000 m (dwell) and 30 s at 1490 m (lost). Each wait is in one piece.
    assert total(tram, 2) == pytest.approx(360, abs=70)
    lost = sorted(sum(r[5] for r in p["h"].values()) for p in tram.values())
    assert lost[-1] == pytest.approx(180, abs=65) and lost[-2] < 40
    # Pieces add up to the segments.
    trav = read_parquet(store, f"derived/{DATE}/street_traversals.parquet")
    assert after["streets"]["vehicle_hours"]["duration_s"] == pytest.approx(after["vehicle_hours"]["duration_s"], rel=0.02)
    assert set(trav["method_version"]) == {after["streets"]["method_version"]}
    lines = json.loads(store.get(f"derived/{DATE}/street_lines.json"))
    assert lines["4"] == {k: p["h"] for k, p in tram.items()}
