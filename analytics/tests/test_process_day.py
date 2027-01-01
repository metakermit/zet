"""Projection, stop crossings and the dwell / stopped / running split on small made-up tracks.

These pin down current behaviour. A deliberate change of method should change
the expected values here together with METHOD_VERSION.
"""

from datetime import datetime, timezone
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest
import shapely

from analytics.geo import DenseShape
from analytics.process_day import crossings, line_hours, pick_crossings, project_trip, service_day_origin, split_by_hour, split_time, traversals_by_hour, vehicles_per_minute

STEP = 2.0  # DenseShape samples every 2 m, so distances are only that precise
NAN = np.nan


def project(points, track, sched=None):
    """Project (t, x, y) pings; the schedule defaults to 10 m/s along the shape."""
    dense = DenseShape(shapely.LineString(points))
    t, x, y = np.array(track, dtype=float).T
    sched_t, sched_d = sched or ([0, dense.length / 10], [0, dense.length])
    stats = {"off_route": 0, "backwards": 0, "anchors": 0}
    d, runs = project_trip(t, x, y, dense, sched_t, sched_d, stats)
    return d, runs, stats


class TestProjectTrip:
    LINE = [(0, 0), (2000, 0)]
    LOOP = [(0, 0), (500, 0), (500, 500), (0, 500), (0, 0)]
    OUT_AND_BACK = [(0, 0), (500, 0), (0, 0)]

    def test_straight_line(self):
        d, runs, stats = project(self.LINE, [(0, 0, 3), (10, 100, -3), (20, 200, 3)])
        assert d == pytest.approx([0, 100, 200], abs=STEP)
        assert list(runs) == [0, 0, 0]
        assert stats == {"off_route": 0, "backwards": 0, "anchors": 1}

    def test_loop_ends_at_full_length_not_at_the_start(self):
        track = [(0, 0, 0), (25, 250, 0), (50, 500, 0), (75, 500, 250), (100, 500, 500),
                 (125, 250, 500), (150, 0, 500), (175, 0, 250), (200, 0, 0)]
        d, runs, _ = project(self.LOOP, track)
        assert d == pytest.approx(np.arange(9) * 250, abs=STEP)
        assert set(runs) == {0}

    def test_loop_first_ping_is_anchored_by_the_schedule(self):
        # (0, 0) is both ends of the loop; only the time tells them apart.
        assert project(self.LOOP, [(0, 0, 0)])[0] == pytest.approx([0], abs=STEP)
        assert project(self.LOOP, [(200, 0, 0)])[0] == pytest.approx([2000], abs=STEP)

    def test_out_and_back_follows_the_vehicle_round_the_turn(self):
        track = [(0, 100, 0), (20, 300, 0), (40, 500, 0), (60, 300, 0), (80, 100, 0)]
        d, runs, _ = project(self.OUT_AND_BACK, track, sched=([0, 80], [100, 900]))
        assert d == pytest.approx([100, 300, 500, 700, 900], abs=STEP)
        assert set(runs) == {0}

    def test_out_and_back_first_ping_on_the_return_leg(self):
        d, _, _ = project(self.OUT_AND_BACK, [(70, 300, 0), (80, 200, 0)])
        assert d == pytest.approx([700, 800], abs=STEP)

    def test_short_excursion_is_dropped_without_a_new_run(self):
        track = [(0, 0, 0), (10, 100, 0), (20, 200, 300), (30, 300, 300), (40, 400, 0)]
        d, runs, stats = project(self.LINE, track)
        assert d == pytest.approx([0, 100, NAN, NAN, 400], abs=STEP, nan_ok=True)
        assert list(runs) == [0, 0, -1, -1, 0]
        assert stats["off_route"] == 2

    def test_detour_starts_a_new_run(self):
        track = [(0, 0, 0), (10, 100, 0), (20, 200, 300), (30, 300, 300), (40, 400, 300), (50, 1500, 0), (60, 1600, 0)]
        d, runs, stats = project(self.LINE, track)
        assert d == pytest.approx([0, 100, NAN, NAN, NAN, 1500, 1600], abs=STEP, nan_ok=True)
        assert list(runs) == [0, 0, -1, -1, -1, 1, 1]
        assert stats == {"off_route": 3, "backwards": 0, "anchors": 2}

    def test_small_backwards_jitter_holds_the_position(self):
        d, runs, stats = project(self.LINE, [(0, 100, 0), (10, 94, 0), (20, 104, 0)])
        assert d == pytest.approx([100, 100, 104], abs=STEP)
        assert (np.diff(d) >= 0).all()
        assert set(runs) == {0}
        assert stats["backwards"] == 0

    def test_larger_backwards_move_is_dropped(self):
        d, runs, stats = project(self.LINE, [(0, 100, 0), (10, 70, 0), (20, 150, 0)])
        assert d == pytest.approx([100, NAN, 150], abs=STEP, nan_ok=True)
        assert list(runs) == [0, -1, 0]
        assert stats["backwards"] == 1

    def test_impossible_jump_is_rejected(self):
        # 1500 m in 10 s is far beyond MAX_SPEED_MS.
        d, _, stats = project(self.LINE, [(0, 0, 0), (10, 1500, 0), (20, 200, 0)])
        assert d == pytest.approx([0, NAN, 200], abs=STEP, nan_ok=True)
        assert stats["off_route"] == 1


class TestCrossings:
    def test_interpolates_between_pings_and_reports_the_gap(self):
        tc, gap = crossings(np.array([0.0, 10, 40]), np.array([0.0, 100, 400]), np.array([50.0, 250]))
        assert tc == pytest.approx([5, 25])
        assert gap == pytest.approx([10, 30])

    def test_unobserved_stops_are_nan(self):
        tc, gap = crossings(np.array([0.0, 10]), np.array([100.0, 200]), np.array([50.0, 150, 250]))
        assert tc == pytest.approx([NAN, 5, NAN], nan_ok=True)
        assert gap == pytest.approx([NAN, 10, NAN], nan_ok=True)

    def test_vehicle_standing_at_the_stop_crosses_on_arrival(self):
        tc, _ = crossings(np.array([0.0, 10, 20, 30]), np.array([0.0, 100, 100, 200]), np.array([100.0]))
        assert tc == pytest.approx([10])


class TestPickCrossings:
    def test_single_run(self):
        assert list(pick_crossings(np.array([[0.0, 10, 20]]))) == [0, 0, 0]

    def test_last_departure_from_the_terminus_wins(self):
        tc = np.array([[0.0, NAN, NAN], [300, 400, 500]])
        assert list(pick_crossings(tc)) == [1, 1, 1]

    def test_later_stops_take_the_first_crossing_after_departure(self):
        # Run 0 saw stop 1 before the real departure in run 1; runs 1 and 2 both saw stop 2.
        tc = np.array([[0.0, 50, NAN], [300, 400, 500], [NAN, NAN, 450]])
        assert list(pick_crossings(tc)) == [1, 1, 2]

    def test_first_stop_never_observed(self):
        tc = np.array([[NAN, 10, NAN], [NAN, NAN, 30]])
        assert list(pick_crossings(tc)) == [-1, 0, 1]

    def test_stop_seen_by_no_run(self):
        assert list(pick_crossings(np.array([[0.0, NAN, 20]]))) == [0, -1, 0]


class TestSplitTime:
    STOPS = np.array([0.0, 500, 1000])

    def test_each_interval_is_one_category(self):
        t = np.array([0.0, 20, 50, 80, 110])
        #             run  dwell at 500  run  stopped at 750
        d = np.array([300.0, 500, 505, 750, 755])
        cum = split_time(t, d, self.STOPS)
        assert list(cum["running"]) == [0, 20, 20, 50, 50]
        assert list(cum["dwell"]) == [0, 0, 30, 30, 30]
        assert list(cum["stopped"]) == [0, 0, 0, 0, 30]

    def test_dwell_radius(self):
        for offset, category in [(29, "dwell"), (31, "stopped")]:
            cum = split_time(np.array([0.0, 10]), np.array([500.0 + offset] * 2), self.STOPS)
            assert cum[category][-1] == 10, offset

    def test_speed_threshold(self):
        # 1 m/s is running, anything slower is stopped.
        assert split_time(np.array([0.0, 10]), np.array([700.0, 710]), self.STOPS)["running"][-1] == 10
        assert split_time(np.array([0.0, 10]), np.array([700.0, 709]), self.STOPS)["stopped"][-1] == 10

    def test_parts_add_up_to_the_elapsed_time(self):
        rng = np.random.default_rng(1)
        t = np.cumsum(rng.uniform(5, 30, 200))
        d = np.cumsum(rng.choice([0.0, 3, 80], 200))
        total = sum(split_time(t, d, np.arange(0, 8000, 400.0)).values())
        assert total == pytest.approx(t - t[0])


@pytest.mark.parametrize("service_date, expected", [
    ("20260115", datetime(2026, 1, 14, 23, tzinfo=timezone.utc)),   # winter: local midnight
    ("20260715", datetime(2026, 7, 14, 22, tzinfo=timezone.utc)),   # summer: local midnight
    ("20260329", datetime(2026, 3, 28, 22, tzinfo=timezone.utc)),   # clocks go forward: 23:00 the day before
    ("20261025", datetime(2026, 10, 24, 23, tzinfo=timezone.utc)),  # clocks go back: 01:00 summer time
])
def test_service_day_origin_is_noon_minus_12_hours(service_date, expected):
    assert service_day_origin(service_date) == expected.timestamp()


def test_vehicles_per_minute_counts_trams_and_buses_apart():
    static = SimpleNamespace(trips=pd.DataFrame({"route_id": ["6", "109"]}, index=["tram-trip", "bus-trip"]),
                             routes=pd.DataFrame({"route_type": [0, 3]}, index=["6", "109"]))
    noon = int(datetime(2026, 12, 16, 11, tzinfo=timezone.utc).timestamp())  # 12:00 in Zagreb
    pings = pd.DataFrame([
        (noon, "t1", "tram-trip", "6"), (noon + 15, "t1", "tram-trip", "6"),  # seen twice, counted once
        (noon, "t2", "not-in-feed", "6"),  # its line still says what it is
        (noon, "b1", "bus-trip", "109"),
        (noon, "x1", "not-in-feed", "999"),  # unknown line
        (noon + 12 * 3600 + 60, "b1", "bus-trip", "109"),  # after midnight, no trams
    ], columns=["poll_ts", "vehicle_id", "trip_id", "route_id"])
    assert vehicles_per_minute(pings, static, "20261216") == [
        {"t": 720, "minute": "12:00", "vehicles": 4, "trams": 2, "buses": 1},
        {"t": 1441, "minute": "00:01", "vehicles": 1, "trams": 0, "buses": 1},
    ]


def test_split_by_hour_keeps_the_total():
    parts = split_by_hour(np.array([3000.0, 4200.0, 7800.0]), np.array([100.0, 1300.0, 1300.0]))
    assert parts == [(0, 600.0, 600.0), (3600, 600.0, 3600.0), (7200, 0.0, 600.0)]
    assert split_by_hour(np.array([10.0, 20.0]), np.array([0.0, 5.0])) == [(0, 5.0, 10.0)]


def test_line_hours_counts_a_trip_once():
    eight = int(datetime(2026, 12, 16, 7, tzinfo=timezone.utc).timestamp())  # 08:00 in Zagreb
    trav = pd.DataFrame([
        ("6", "a", eight + 3500, 8, 60, 30, True), ("6", "a", eight + 2 * 3600, 10, 40, 20, True),  # runs through 09:00 too
        ("6", "b", eight + 3700, 9, 10, 5, True), ("6", "b", eight + 3800, 9, 999, 999, False),  # a gap in recording
    ], columns=["route_id", "trip_id", "entry_ts", "hour", "lost_s", "dwell_s", "good"])
    cross = pd.DataFrame({"route_id": "6", "cross_ts": [eight, eight + 1], "delay_s": [60.0, 120.0]})
    km = pd.DataFrame({"route_id": "6", "hour_ts": [eight, eight], "metres": [1000.0, 500.0]})
    hw = pd.DataFrame({"route_id": ["6"], "hour": [9], "gaps": [10], "cv": [0.5]})
    assert line_hours(trav, cross, km, hw) == {"6": {
        8: [1, 0, 1.5, 60, 30, 2, 180, 228, 0, 0],
        9: [1, 1, 0, 10, 5, 0, 0, 0, 10, 5],
        10: [0, 1, 0, 40, 20, 0, 0, 0, 0, 0],
    }}


def test_traversals_by_hour():
    trav = pd.DataFrame({"hour": [8, 8, 9], "good": [True, False, False]})
    assert traversals_by_hour(trav) == {8: [1, 2], 9: [0, 1]}
