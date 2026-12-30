"""Lane and signal tagging, on tags seen in Zagreb and on a small made-up network run end to end."""

import gzip
import io
import json
import zipfile
from datetime import datetime, timezone

import numpy as np
import pytest
from google.transit import gtfs_realtime_pb2 as rt

from analytics import osm
from analytics.geo import to_metric, to_wgs84
from analytics.process_day import process_day, service_day_origin, split_time
from analytics.static_gtfs import build
from analytics.store import FileStore

SAVSKA = {"highway": "secondary", "railway": "tram", "lanes": "3", "lanes:psv": "2",
          "tram:lanes:forward": "|designated", "tram:lanes:backward": "|designated"}
TRAM_ONLY_STREET = {"highway": "service", "railway": "tram", "access": "private", "psv": "designated", "oneway": "yes"}


def test_street_tags():
    assert osm.track_class(SAVSKA, [], True) == "reserved"
    assert osm.track_class(TRAM_ONLY_STREET, [], True) == "separated"
    assert osm.track_class({"highway": "tertiary", "railway": "tram"}, [], True) == "mixed"
    assert osm.road_class({"highway": "busway"}, "bus", True) == "separated"
    assert osm.road_class({"highway": "primary"}, "bus", True) == "mixed"


def test_reserved_lane_depends_on_direction_and_vehicle():
    road = {"highway": "primary", "lanes:psv:forward": "1"}
    assert osm.road_class(road, "bus", True) == "reserved"
    assert osm.road_class(road, "bus", False) == "mixed"
    assert osm.road_class({"highway": "primary", "lanes:psv": "0"}, "bus", True) == "mixed"
    assert osm.road_class({"highway": "primary", "tram:lanes": "|designated"}, "bus", True) == "mixed"
    assert osm.road_class({"highway": "primary", "bus:lanes": "|designated"}, "tram", True) == "mixed"


def test_separately_drawn_track():
    track = {"railway": "tram"}
    road = {"highway": "primary", "lanes": "2"}
    assert osm.track_class(track, [], True) == "separated"
    assert osm.track_class(track, [(road, 9.0, True)], True) == "separated"
    assert osm.track_class(track, [(road, 3.0, True)], True) == "mixed"  # inside the road
    assert osm.track_class(track, [(road, 4.0, True)], True) == "unknown"  # right at its edge
    assert osm.track_class(track, [({"highway": "primary"}, 5.0, True)], True) == "unknown"  # width not mapped
    assert osm.track_class(track, [({"highway": "primary"}, 1.7, True)], True) == "mixed"  # inside even if narrow
    assert osm.track_class(track, [({**road, "embedded_rails": "tram"}, 4.0, True)], True) == "mixed"


def test_real_streets():
    """Tags and typical track offsets from the map of 29 December 2026; the tracks are separate ways."""
    track = {"railway": "tram"}
    ilica = {  # the stretch without a marked tram lane
        "highway": "secondary", "oneway": "yes", "lanes": "4"}
    savska = {"highway": "secondary", "lanes": "4", "lanes:psv": "2"}
    vukovarska = {"highway": "secondary", "oneway": "yes", "lanes": "3"}
    assert osm.track_class(track, [(ilica, 3.8, True)], True) == "mixed"
    assert osm.track_class(track, [(savska, 4.3, True)], True) == "reserved"
    assert osm.track_class(track, [(vukovarska, 9.0, True)], True) == "separated"


def test_segment_status():
    shares = lambda s=0, r=0, m=0, u=0: {"separated": s, "reserved": r, "mixed": m, "unknown": u}
    assert osm.segment_status(shares(s=0.8, u=0.2)) == "separated"
    assert osm.segment_status(shares(s=0.5, m=0.5)) == "partial"
    assert osm.segment_status(shares(r=1)) == "reserved"
    assert osm.segment_status(shares(s=0.6, u=0.4)) == "unknown"
    assert osm.segment_status(shares(u=1)) == "unknown"


def test_cluster_counts_a_junction_once():
    assert osm.cluster([130, 100, 120, 400]) == [100, 400]


def test_dwell_signal_is_part_of_dwell():
    # Stands at a stop (d=100) for 60 s, then at d=300, away from stops.
    t = np.array([0, 60, 80, 140], float)
    d = np.array([100, 100, 300, 300], float)
    at_light = split_time(t, d, np.array([100.0]), [130.0])
    clear = split_time(t, d, np.array([100.0]), [180.0])
    assert at_light["dwell"][-1] == clear["dwell"][-1] == 60
    assert at_light["dwell_signal"][-1] == 60
    assert clear["dwell_signal"][-1] == 0
    assert at_light["stopped"][-1] == clear["stopped"][-1] == 60


def test_partial_overpass_answer_is_rejected():
    with pytest.raises(ValueError):
        osm.check({"remark": "runtime error: Query timed out", "elements": [{"type": "node"}]})


# --- End to end --------------------------------------------------------------

X0, Y0 = (float(v[0]) for v in to_metric([15.95], [45.80]))
STOPS = [100, 1000, 2000, 2900]
DATE = "2026-12-01"


def lonlat(x, y):
    lon, lat = to_wgs84([X0 + x], [Y0 + y])
    return float(lon[0]), float(lat[0])


def gtfs_zip():
    line = lambda y: "\n".join(f"{{s}},{lonlat(x, y)[1]},{lonlat(x, y)[0]},{i}" for i, x in enumerate(range(0, 3001, 100)))
    files = {
        "feed_info.txt": "feed_version,feed_start_date,feed_end_date\ntest,20261101,20261231",
        "routes.txt": "route_id,route_short_name,route_long_name,route_type\n4,4,Tram,0\n204,204,Bus,3",
        "stops.txt": "stop_id,stop_name,stop_lat,stop_lon,parent_station\n" + "\n".join(
            f"{k}{i},Stop {k}{i},{lonlat(x, y)[1]},{lonlat(x, y)[0]}," for k, y in (("T", 0), ("B", 500))
            for i, x in enumerate(STOPS)),
        "shapes.txt": "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n" + line(0).replace("{s}", "st")
                      + "\n" + line(500).replace("{s}", "sb"),
        "trips.txt": "trip_id,route_id,service_id,direction_id,shape_id,trip_headsign\n" + "\n".join(
            f"{k}{n},{r},s,0,{s},x" for k, r, s in (("t", "4", "st"), ("b", "204", "sb")) for n in range(6)),
        "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n" + "\n".join(
            f"{k}{n},{8 + n:02d}:{2 * i:02d}:00,{8 + n:02d}:{2 * i:02d}:00,{s}{i},{i}"
            for k, s in (("t", "T"), ("b", "B")) for n in range(6) for i in range(4)),
        "calendar_dates.txt": "service_id,date,exception_type\ns,20261201,1",
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)
    return buf.getvalue()


def way(i, xs, y, nodes=None, **tags):
    pts = [lonlat(x, y) for x in xs]
    return {"type": "way", "id": i, "nodes": nodes or [i * 100 + k for k in range(len(xs))],
            "geometry": [{"lon": p[0], "lat": p[1]} for p in pts], "tags": tags}


def node(i, x, y, **tags):
    lon, lat = lonlat(x, y)
    return {"type": "node", "id": i, "lon": lon, "lat": lat, "tags": tags}


OSM = {"osm3s": {"timestamp_osm_base": "2026-12-01T00:00:00Z"}, "elements": [
    # Tram: own track, then shared street, then a painted lane.
    way(1, [0, 1000], 2, railway="tram"),
    way(2, [1000, 1500, 2000], 2, highway="secondary", railway="tram"),
    way(3, [2000, 3000], 2, **SAVSKA),
    way(4, [1500, 1500.1], 60, highway="residential"),
    # Bus: ordinary road, with the opposite carriageway next to it.
    way(5, [0, 3000], 498, highway="primary", oneway="yes"),
    way(6, [3000, 2500, 0], 510, nodes=[61, 62, 63], highway="primary", oneway="yes"),
    # One junction with two signal nodes just past stop T1, one signalled crossing away from stops.
    node(10, 1020, 4, highway="traffic_signals"),
    node(11, 1035, -4, highway="traffic_signals"),
    node(12, 1500, 2, highway="crossing", crossing="traffic_signals"),
    # Only faces the opposite carriageway.
    node(62, 2500, 510, highway="traffic_signals"),
]}


def position(s):
    """Distance along the line s seconds into a trip: 10 m/s, waiting 60 s at x=1000 and 30 s at x=1490."""
    for x, wait in ((1000, 60), (1490, 30)):
        if s <= x / 10:
            return s * 10
        s -= min(wait, s - x / 10)
    return s * 10


def write_pings(store):
    origin = service_day_origin("20261201")
    for n in range(6):
        for s in range(0, 390, 10):
            ts = int(origin + (8 + n) * 3600 + s)
            feed = rt.FeedMessage()
            feed.header.gtfs_realtime_version = "2.0"
            for k, route, y in (("t", "4", 0), ("b", "204", 500)):
                e = feed.entity.add(id=k)
                e.vehicle.timestamp = ts
                e.vehicle.vehicle.id = k
                e.vehicle.trip.trip_id, e.vehicle.trip.route_id = f"{k}{n}", route
                e.vehicle.trip.start_date = "20261201"
                e.vehicle.position.longitude, e.vehicle.position.latitude = lonlat(position(s), y)
            when = datetime.fromtimestamp(ts, timezone.utc)
            store.put(f"raw/{when:%Y/%m/%d/%H}/{when:%Y%m%dT%H%M%SZ}.pb.gz", gzip.compress(feed.SerializeToString()))


@pytest.fixture
def store(tmp_path):
    s = FileStore(tmp_path)
    build(gtfs_zip(), s)
    write_pings(s)
    return s


def features(store):
    fc = json.loads(store.get(f"derived/{DATE}/segments.geojson"))
    return {f["properties"]["id"]: f["properties"] for f in fc["features"]}


def test_day_with_and_without_tags(store):
    before = process_day(store, DATE, min_samples=3)
    assert before["osm"] is None and before["dwell_ambiguity"] is None
    assert "separation" not in features(store)["T0>T1"]

    osm.ensure(store, "test", OSM)
    after = process_day(store, DATE, min_samples=3)
    # Tagging adds information and leaves the time split alone.
    assert after["vehicle_hours"] == before["vehicle_hours"]
    f = features(store)
    assert [f[s]["separation"] for s in ("T0>T1", "T1>T2", "T2>T3")] == ["separated", "mixed", "reserved"]
    assert [f[s]["signals"] for s in ("T0>T1", "T1>T2", "T2>T3")] == [0, 2, 0]
    assert {f[s]["separation"] for s in f if s[0] == "B"} == {"mixed"}
    assert all(f[s]["signals"] == 0 for s in f if s[0] == "B")
    # Six trams each wait 60 s at stop T1, right before the light.
    tram = after["dwell_ambiguity"]["tram"]
    assert tram["upper_bound_h"] == pytest.approx(0.1, abs=0.02)
    assert after["dwell_ambiguity"]["bus"]["upper_bound_h"] == 0
    assert f["T1>T2"]["signal_at_stop"] and not f["T2>T3"]["signal_at_stop"]


def test_overrides(store, tmp_path):
    osm.ensure(store, "test", OSM)
    csv = tmp_path / "o.csv"
    csv.write_text("segment_id,status,note\nT0>T1,mixed,checked on site\nGONE>X,mixed,old feed\n")
    tags, _, _ = osm.load_tags(store, "test", csv)
    assert tags.at["T0>T1", "separation"] == "mixed" and tags.at["T0>T1", "checked"]
    assert not tags["checked"].drop("T0>T1").any()
    csv.write_text("segment_id,status,note\nT0>T1,seperated,typo\n")
    with pytest.raises(ValueError):
        osm.load_tags(store, "test", csv)


# --- Getting the map ---------------------------------------------------------

BBOX = (*lonlat(-200, -200)[::-1], *lonlat(3200, 700)[::-1])


@pytest.fixture
def extract(tmp_path):
    """The made-up map as an .osm.pbf file, plus things that must be left out."""
    import osmium

    path = tmp_path / "extract.osm.pbf"
    ways = [e for e in OSM["elements"] if e["type"] == "way"]
    ways += [way(7, [9000, 9500], 0, highway="primary"), way(8, [0, 100], 40, highway="service", service="driveway"),
             way(9, [0, 100], 50, railway="rail")]
    at, tagged = {}, {e["id"]: e["tags"] for e in OSM["elements"] if e["type"] == "node"}
    for w in ways:
        at.update(zip(w["nodes"], ((g["lon"], g["lat"]) for g in w["geometry"])))
    at.update({e["id"]: (e["lon"], e["lat"]) for e in OSM["elements"] if e["type"] == "node"})
    with osmium.SimpleWriter(str(path)) as w:
        for i in sorted(at):
            w.add_node(osmium.osm.mutable.Node(id=i, location=at[i], tags=tagged.get(i, {})))
        for x in sorted(ways, key=lambda x: x["id"]):
            w.add_way(osmium.osm.mutable.Way(id=x["id"], nodes=x["nodes"], tags=x["tags"]))
    return path


def test_extract_gives_what_overpass_would(extract):
    got = {(e["type"], e["id"]): e for e in osm.read_extract(str(extract), BBOX)["elements"]}
    assert set(got) == {(e["type"], e["id"]) for e in OSM["elements"]}
    for e in OSM["elements"]:
        g = got[e["type"], e["id"]]
        assert g["tags"] == e["tags"] and g.get("nodes") == e.get("nodes")
        for a, b in zip(g.get("geometry", [g]), e.get("geometry", [e])):
            assert (a["lat"], a["lon"]) == (pytest.approx(b["lat"], abs=1e-6), pytest.approx(b["lon"], abs=1e-6))


def test_downloaded_extract(extract):
    assert len(osm.from_extract(BBOX, extract.as_uri())["elements"]) == len(OSM["elements"])


def test_falls_back_and_says_what_failed(monkeypatch, capsys):
    def refused(bbox):
        raise OSError(101, "Network is unreachable")

    monkeypatch.setattr(osm.time, "sleep", lambda s: None)
    monkeypatch.setattr(osm.socket, "getaddrinfo", lambda *a, **k: [(0, 0, 0, "", (ip, 443)) for ip in ("192.0.2.1", "2001:db8::1")])
    monkeypatch.setattr(osm.socket, "create_connection", lambda addr, timeout: refused(None))
    monkeypatch.setattr(osm, "SOURCES", (("https://a.example/x", refused), ("https://b.example/y", lambda bbox: OSM)))
    assert osm.download(BBOX)["source"] == "https://b.example/y"
    err = capsys.readouterr().err
    assert "192.0.2.1 OSError(101" in err and "2001:db8::1 OSError(101" in err
    monkeypatch.setattr(osm, "SOURCES", (("https://a.example/x", refused),))
    with pytest.raises(SystemExit):
        osm.download(BBOX)


def test_tagging_downloads_the_map_once_for_all_feeds(store, monkeypatch):
    calls = []
    monkeypatch.setattr(osm, "download", lambda bbox: calls.append(bbox) or {**OSM, "bbox": list(bbox)})
    monkeypatch.setattr(osm.stores, "from_env", lambda: store)
    for args, downloads in (([], 1), ([], 1), (["--force"], 1), (["--new-map"], 2)):
        monkeypatch.setattr("sys.argv", ["osm", *args])
        osm.main()
        assert len(calls) == downloads and store.exists("gtfs/test/osm_tags.json")
