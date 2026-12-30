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


def test_the_collectors_copy_is_loaded_without_asking_zet(store, monkeypatch):
    store.put(static_gtfs.MIRROR_ZIP, b"zip from the collector")
    store.put(static_gtfs.MIRROR_META, json.dumps({"fetched_at": "2026-12-30T03:40:00.000Z"}).encode())
    monkeypatch.setattr(static_gtfs, "download", fail)
    loaded = []
    monkeypatch.setattr(static_gtfs, "build", lambda data, store, force: loaded.append(data))
    static_gtfs.main()
    assert loaded == [b"zip from the collector"]


def test_url_downloads_even_when_there_is_a_copy(store, monkeypatch):
    store.put(static_gtfs.MIRROR_ZIP, b"zip from the collector")
    monkeypatch.setattr(sys, "argv", ["static_gtfs", "--url", "https://example.org/gtfs.zip"])
    monkeypatch.setattr(static_gtfs, "download", lambda url: url.encode())
    loaded = []
    monkeypatch.setattr(static_gtfs, "build", lambda data, store, force: loaded.append(data))
    static_gtfs.main()
    assert loaded == [b"https://example.org/gtfs.zip"]


def test_without_a_copy_a_laptop_downloads_and_render_does_not(store, monkeypatch):
    asked = []
    monkeypatch.setattr(static_gtfs, "download", lambda url: asked.append(url) or b"zip")
    assert static_gtfs.source_zip(store, env={}) == b"zip"
    assert asked == [static_gtfs.DEFAULT_URL]
    with pytest.raises(OSError, match="collector hasn't copied"):
        static_gtfs.source_zip(store, env={"RENDER": "true"})
    assert len(asked) == 1


def test_a_download_names_the_client(monkeypatch):
    seen = {}

    class Response:
        def __enter__(self): return self
        def __exit__(self, *_): return False
        def read(self): return b"zip"

    def urlopen(request, timeout):
        seen.update(request.header_items())
        return Response()

    monkeypatch.setattr(static_gtfs.urllib.request, "urlopen", urlopen)
    assert static_gtfs.download("https://example.org/gtfs.zip") == b"zip"
    assert seen["User-agent"].startswith("zet-map-collector/")
