import io
import json
import zipfile

from analytics.static_gtfs import build
from analytics.store import FileStore


def test_route_types_are_written_even_if_the_feed_is_already_loaded(tmp_path):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("feed_info.txt", "feed_version\n000398\n")
        z.writestr("routes.txt", "route_id,route_short_name,route_long_name,route_type\n6,6,A - B,0\n268,268,C - D,3\n")
    store = FileStore(tmp_path)
    store.put("gtfs/000398/feed.json", b"{}")

    assert build(buf.getvalue(), store) == "000398"
    assert json.loads(store.get("gtfs/route_types.json")) == {"feed_version": "000398", "route_types": {"6": 0, "268": 3}}
