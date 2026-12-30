import json
import sys

import pandas as pd
import pytest

from analytics import static_gtfs
from analytics.store import FileStore, parquet_bytes


def add_feed(store, version, start, types):
    routes = pd.DataFrame({"route_id": list(types), "route_type": list(types.values())})
    store.put(f"gtfs/{version}/routes.parquet", parquet_bytes(routes))
    store.put(f"gtfs/{version}/feed.json", json.dumps({"feed_version": version, "feed_start_date": start}).encode())


@pytest.fixture
def store(tmp_path, monkeypatch):
    store = FileStore(tmp_path)
    monkeypatch.setattr(static_gtfs.stores, "from_env", lambda: store)
    monkeypatch.setattr(sys, "argv", ["static_gtfs"])
    return store


def fail(*_):
    raise TimeoutError("timed out")


def test_route_types_come_from_the_newest_loaded_feed_when_the_download_fails(store, monkeypatch):
    add_feed(store, "000398", "20261109", {"6": 0, "268": 0})
    add_feed(store, "000399", "20261209", {"6": 0, "268": 3})
    monkeypatch.setattr(static_gtfs, "download", fail)
    with pytest.raises(SystemExit, match="download failed"):
        static_gtfs.main()
    assert json.loads(store.get("gtfs/route_types.json")) == {"feed_version": "000399", "route_types": {"6": 0, "268": 3}}


def test_route_types_follow_a_newly_loaded_feed(store, monkeypatch):
    add_feed(store, "000398", "20261109", {"6": 0})
    monkeypatch.setattr(static_gtfs, "download", lambda url: b"")
    monkeypatch.setattr(static_gtfs, "build", lambda data, store, force: add_feed(store, "000399", "20261209", {"6": 3}))
    static_gtfs.main()
    assert json.loads(store.get("gtfs/route_types.json")) == {"feed_version": "000399", "route_types": {"6": 3}}


def test_no_loaded_feed_writes_nothing(store, monkeypatch):
    monkeypatch.setattr(static_gtfs, "download", fail)
    with pytest.raises(SystemExit, match="download failed"):
        static_gtfs.main()
    assert not store.exists("gtfs/route_types.json")
