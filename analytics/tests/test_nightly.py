"""Which days the nightly job picks, what stops it, and which static feed a day gets."""

import json
from datetime import date

import pandas as pd
import pytest

from analytics import METHOD_VERSION, nightly, pieces, process_day
from analytics.process_day import EXIT_NO_DATA, free_flow
from analytics.static_gtfs import version_for
from analytics.store import FileStore, parquet_bytes

YESTERDAY = "2026-12-29"


@pytest.fixture
def store(tmp_path):
    return FileStore(tmp_path)


class TestMissingDays:
    def test_days_without_a_summary_oldest_first(self, store):
        store.put("derived/2026-12-27/summary.json", b"{}")
        store.put("derived/2026-12-28/traversals.parquet", b"")  # died before the summary: not done
        assert nightly.missing_days(store, date(2026, 12, 29), 4) == ["2026-12-26", "2026-12-28", "2026-12-29"]

    def test_look_back_is_bounded(self, store):
        assert nightly.missing_days(store, date(2026, 12, 29), 2) == ["2026-12-28", "2026-12-29"]


def test_outdated_days(store):
    def day(date, **summary):
        store.put(f"derived/{date}/summary.json", json.dumps(summary).encode())

    store.put("gtfs/400/osm_tags.json", b'{"rules": 2}')
    day("2026-12-10", static_feed_version="400", osm=None)  # too old
    day("2026-12-25", static_feed_version="400")  # processed before tagging existed
    day("2026-12-26", static_feed_version="400", osm=None)
    day("2026-12-27", static_feed_version="400", osm={"feed_version": "400", "rules": 2})
    day("2026-12-24", static_feed_version="400", osm={"feed_version": "400"})  # tagged by the first rules
    day("2026-12-28", static_feed_version="401", osm=None)  # its feed has no tags yet, so it would stay untagged
    assert nightly.outdated_days(store, date(2026, 12, 29), 10) == ["2026-12-24", "2026-12-25", "2026-12-26"]

    store.put("streets/2026-12-30/osm.json.gz", b"")
    store.put("streets/2026-12-30/pieces-401.json", b"{}")
    current = {"method_version": f"{pieces.VERSION}/2026-12-30"}
    day("2026-12-27", static_feed_version="401", streets=current)
    day("2026-12-28", static_feed_version="401", streets={"method_version": "streets-0/2026-12-30"})
    day("2026-12-29", static_feed_version="401", streets=None)
    assert nightly.outdated_days(store, date(2026, 12, 29), 3) == ["2026-12-28", "2026-12-29"]

    day("2026-12-28", static_feed_version="401", streets=current, vehicles_per_minute=[{"t": 300, "vehicles": 3}])
    day("2026-12-29", static_feed_version="401", streets=current,
        vehicles_per_minute=[{"t": 300, "vehicles": 3, "trams": 1, "buses": 2}])
    assert nightly.outdated_days(store, date(2026, 12, 29), 3) == ["2026-12-28"]

    day("2026-12-28", static_feed_version="401", streets=current, routes=[{"name": "6", "hours": {}}])
    day("2026-12-29", static_feed_version="401", streets=current, routes=[{"name": "6"}])
    assert nightly.outdated_days(store, date(2026, 12, 29), 3) == ["2026-12-29"]

    day("2026-12-28", static_feed_version="401", streets=current, traversals=100, traversals_good=60)
    day("2026-12-29", static_feed_version="401", streets=current, traversals=100, traversals_good=60, traversals_by_hour={"8": [60, 100]})
    assert nightly.outdated_days(store, date(2026, 12, 29), 3) == ["2026-12-28"]


class TestCatchUp:
    def run(self, missing, limit, codes=()):
        tried = []

        def process(day):
            tried.append(day)
            return dict(codes).get(day, 0)

        return tried, nightly.catch_up(missing, YESTERDAY, limit, process)

    def test_limit_keeps_a_place_for_yesterday(self):
        tried, (processed, _, _) = self.run(["2026-12-20", "2026-12-21", "2026-12-22", YESTERDAY], 2)
        assert tried == processed == ["2026-12-20", YESTERDAY]

    def test_limit_of_one_is_yesterday(self):
        assert self.run(["2026-12-20", YESTERDAY], 1)[0] == [YESTERDAY]

    def test_whole_limit_goes_to_older_days_once_yesterday_is_done(self):
        assert self.run(["2026-12-20", "2026-12-21", "2026-12-22"], 2)[0] == ["2026-12-20", "2026-12-21"]

    def test_failed_and_empty_days_do_not_block_or_use_up_the_limit(self):
        missing = ["2026-12-20", "2026-12-21", "2026-12-22", YESTERDAY]
        codes = {"2026-12-20": -9, "2026-12-21": EXIT_NO_DATA}
        _, (processed, no_data, failed) = self.run(missing, 2, codes)
        assert processed == ["2026-12-22", YESTERDAY]
        assert no_data == ["2026-12-21"]
        assert failed == ["2026-12-20"]


class TestMain:
    @pytest.fixture
    def run_main(self, store, monkeypatch):
        """Run the job with yesterday and the day before missing; returns the days it processed."""
        def run(codes):
            days = []

            def run_module(name, *args):
                if name in ("static_gtfs", "osm", "streets", "street_sums"):
                    return 1  # zet.hr or OpenStreetMap unreachable must not stop the job
                days.append(args[0])
                return codes[len(days) - 1]

            monkeypatch.setattr(nightly.stores, "from_env", lambda: store)
            monkeypatch.setattr(nightly, "run_module", run_module)
            monkeypatch.setattr("sys.argv", ["nightly", "--look-back", "2"])
            nightly.main()
            return days
        return run

    def test_success(self, run_main):
        assert len(run_main([0, 0])) == 2

    def test_room_left_goes_to_outdated_days(self, run_main, monkeypatch):
        monkeypatch.setattr(nightly, "outdated_days", lambda *a: ["2026-12-20", "2026-12-19", "2026-12-18"])
        days = run_main([0, 0, 0, 0])  # the limit is 4 and two days were missing
        assert days[2:] == ["2026-12-20", "2026-12-19"]

    def test_old_day_without_data_is_not_a_failure(self, run_main):
        run_main([EXIT_NO_DATA, 0])

    @pytest.mark.parametrize("codes", [[1, 0], [0, 1], [0, EXIT_NO_DATA]])
    def test_exits_non_zero_when_a_day_fails_or_yesterday_is_empty(self, run_main, codes):
        with pytest.raises(SystemExit) as e:
            run_main(codes)
        assert e.value.code not in (0, None)


def test_day_without_snapshots_exits_with_the_no_data_status(store, monkeypatch):
    monkeypatch.setattr(process_day.stores, "from_env", lambda: store)
    monkeypatch.setattr("sys.argv", ["process_day", "2026-12-27"])
    with pytest.raises(SystemExit) as e:
        process_day.main()
    assert e.value.code == EXIT_NO_DATA


class TestVersionFor:
    @pytest.fixture(autouse=True)
    def feeds(self, store):
        self.store = store
        for version, start, trips in [("398", "20261109", ["a1", "a2"]), ("399", "20261209", ["b1", "b2"]),
                                      ("400", "20261221", ["c1", "c2"])]:
            store.put(f"gtfs/{version}/trips.parquet", parquet_bytes(pd.DataFrame({"trip_id": trips})))
            store.put(f"gtfs/{version}/feed.json", json.dumps(
                {"feed_version": version, "feed_start_date": start, "feed_end_date": "20301231"}).encode())

    def test_newest_valid_feed(self):
        assert version_for(self.store, "20261222", ["c1", "c2"]) == "400"

    def test_trip_ids_from_a_feed_that_starts_the_next_day(self):
        assert version_for(self.store, "20261208", ["b1", "b2"]) == "399"

    def test_old_ids_still_running_after_a_new_feed_starts(self):
        assert version_for(self.store, "20261222", ["b1", "b2"]) == "399"

    def test_no_feed_matches(self):
        with pytest.raises(RuntimeError, match="no loaded static GTFS matches"):
            version_for(self.store, "20261222", ["x1", "x2"])


def test_free_flow_pools_usable_traversals_over_the_window(store):
    def day(rows):
        return pd.DataFrame(rows, columns=["segment_id", "running_s", "max_gap_s", "method_version"])

    store.put("derived/2026-12-15/traversals.parquet", parquet_bytes(day([
        ("B", 10.0, 5, METHOD_VERSION), ("A", 20.0, 5, METHOD_VERSION),
        ("A", 1.0, 500, METHOD_VERSION), ("A", 1.0, 5, "older-method")])))
    store.put("derived/2026-11-01/traversals.parquet", parquet_bytes(day([("A", 1.0, 5, METHOD_VERSION)])))
    today = day([("A", 40.0, 5, METHOD_VERSION), ("C", 7.0, 5, METHOD_VERSION)])

    ff, days = free_flow(store, today, "20261216", min_samples=2)
    assert days == 2
    assert ff.to_dict("index") == {"A": {"free_flow_s": pytest.approx(23.0), "ff_samples": 2}}
