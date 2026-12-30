"""Matching shapes to a small made-up OpenStreetMap network."""

import json

import numpy as np
import pytest
import shapely

from analytics import osm, streets
from analytics.geo import to_metric
from analytics.static_gtfs import build
from analytics.store import FileStore
from analytics.tests.test_osm import OSM, gtfs_zip, lonlat, way

ORIGIN = np.array(to_metric(*lonlat(0, 0)))


def line(*points):
    return shapely.LineString(np.array(points, float) + ORIGIN)


def network(vehicle, *elements):
    everywhere = shapely.STRtree([shapely.box(*(ORIGIN - 9000), *(ORIGIN + 9000))])
    return streets.Network(osm.Ways(elements, everywhere), vehicle)


def bent(i, points, nodes, **tags):
    pts = [lonlat(*p) for p in points]
    return {"type": "way", "id": i, "nodes": nodes, "geometry": [{"lon": a, "lat": b} for a, b in pts], "tags": tags}


def ways_used(net, shape):
    """Way ids in order without repeats, and whether everything was matched in one piece."""
    *_, chosen, joined = streets.match(net, shape)
    ids = [net.ways.ids[net.ways.owner[c[1]]] if c else None for c in chosen]
    return [i for k, i in enumerate(ids) if k == 0 or ids[k - 1] != i], bool(joined.all())


def test_differently_drawn_shapes_land_on_the_same_street():
    net = network("bus", way(1, [0, 1000], 0, highway="primary", nodes=[1, 2]), way(2, [1000, 2000], 0, highway="primary", nodes=[2, 3]),
                  way(3, [0, 2000], 25, highway="service", nodes=[7, 8]))
    for y in (-9, 0, 9):
        assert ways_used(net, line((0, y), (2000, y + 2))) == ([1, 2], True)


def test_stays_on_its_street_past_a_closer_parallel_one():
    # For 200 m the drawing runs closer to a parallel road it has no way of reaching.
    net = network("bus", way(1, [0, 2000], 0, highway="primary"), way(2, [900, 1100], 20, highway="residential"))
    shape = line((0, 2), (850, 2), (900, 13), (1100, 13), (1150, 2), (2000, 2))
    assert ways_used(net, shape) == ([1], True)


def test_turns_a_corner():
    net = network("bus", bent(1, [(0, 0), (500, 0)], [1, 2], highway="primary"),
                  bent(2, [(500, 0), (500, 500)], [2, 3], highway="primary"),
                  bent(3, [(500, 0), (1000, 0)], [2, 4], highway="primary"))
    assert ways_used(net, line((0, 3), (480, 3), (503, 20), (503, 500))) == ([1, 2], True)


def test_one_way_carriageways():
    net = network("bus", way(1, [0, 1000], -5, highway="primary", oneway="yes"),
                  way(2, [1000, 0], 5, highway="primary", oneway="yes"))
    # Both directions drawn down the middle.
    assert ways_used(net, line((0, 1), (1000, 1))) == ([1], True)
    assert ways_used(net, line((1000, -1), (0, -1))) == ([2], True)


def test_trams_keep_to_the_right_hand_track():
    net = network("tram", way(1, [0, 1000], -2, railway="tram"), way(2, [0, 1000], 2, railway="tram"),
                  way(3, [0, 1000], 0, highway="primary"))
    for y in (-1.5, 0, 1.5):
        assert ways_used(net, line((0, y), (1000, y))) == ([1], True)
        assert ways_used(net, line((1000, y), (0, y))) == ([2], True)


def test_unmapped_stretch_and_unconnected_ways():
    net = network("bus", way(1, [0, 500], 0, highway="primary"), way(2, [1000, 1500], 0, highway="primary"))
    used, joined = ways_used(net, line((0, 0), (1500, 0)))
    assert used == [1, None, 2] and not joined


@pytest.fixture
def store(tmp_path):
    s = FileStore(tmp_path)
    build(gtfs_zip(), s)
    return s


def test_run_saves_one_map_and_reports_what_fits(store, monkeypatch):
    downloads = []
    # The bus street ends 600 m early.
    joints = {200: 101, 300: 202}  # connect the tram track's three ways
    elements = [{**e, "nodes": [joints.get(n, n) for n in e["nodes"]]} if "nodes" in e else e
                for e in OSM["elements"] if e["id"] not in (5, 6)] + [way(5, [0, 2400], 498, highway="primary")]
    monkeypatch.setattr(osm, "download", lambda bbox: downloads.append(bbox) or {**OSM, "elements": elements, "bbox": bbox})
    streets.run(store, ["test"])
    date, = osm.saved_maps(store)
    r = json.loads(store.get(f"streets/{date}/match-test.json"))
    assert r["tram"]["fits"] == 1 and r["tram"]["shapes_fitting_95"] == 1
    assert r["bus"]["fits"] == pytest.approx(0.8, abs=0.02)
    assert r["worst_lines"][0]["line"] == "204"
    miss, = json.loads(store.get(f"streets/{date}/misses-test.geojson"))["features"]
    assert miss["properties"]["lines"] == ["204"] and miss["properties"]["length_m"] == pytest.approx(600, abs=40)

    streets.run(store, ["test"])  # already matched
    streets.run(store, ["test"], force=True)  # the saved map is used again
    assert len(downloads) == 1
