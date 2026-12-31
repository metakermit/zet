import gzip
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from analytics import street_sums
from analytics.store import FileStore, parquet_bytes

# test/street-sums.test.js reads the same file. Rewrite it with python -m analytics.tests.test_street_sums.
FIXTURE = Path(__file__).resolve().parents[2] / "test/fixtures/street_sums.bin.gz"
BY_LINE = {"6": {"t1.0": {"7": [1.5, 70000, 10, 20, 69970, 30, 0, 5], "8": [1, 40, 0, 0, 40, 2, 0, 0]}, "t1.1": {"8": [1, 50, 0, 0, 50, 3, 0, 0]}},
           "11": {"t1.0": {"8": [2.25, 90, 5, 6, 79, 7, 0, 1]}}}
FREE_FLOW = {"t1.0": 30.5, "t1.1": None}


def test_encoded_file_is_what_the_web_service_test_reads():
    body = gzip.decompress(street_sums.encode(BY_LINE, FREE_FLOW))
    assert body == gzip.decompress(FIXTURE.read_bytes())
    size = int(np.frombuffer(body, "<u4", 1)[0])
    header = json.loads(body[4:4 + size])
    # Seconds need 4 bytes only in a column with a large sum.
    assert dict(header["columns"])["duration_s"] == "u4" and dict(header["columns"])["dwell_s"] == "u2"
    assert len(body) == 4 + size + 4 * (3 * 2 + 4 + 2 * 4 + 4 * 2)


def test_negative_sums_are_refused():
    with pytest.raises(ValueError):
        street_sums.encode({"6": {"t1.0": {"7": [1, -1, 0, 0, 0, 0, 0, 0]}}}, {"t1.0": None})


def test_past_days_are_converted_from_their_results(tmp_path, monkeypatch, capsys):
    store = FileStore(tmp_path)
    monkeypatch.setattr(street_sums.stores, "from_env", lambda: store)
    monkeypatch.setattr(sys, "argv", ["street_sums"])
    features = [{"properties": {"id": k, "free_flow_s": v}} for k, v in FREE_FLOW.items()]
    for day in ("2026-12-01", "2026-12-02", "2026-12-03"):
        store.put(f"derived/{day}/street_lines.json", json.dumps(BY_LINE).encode())
        store.put(f"derived/{day}/streets.geojson", json.dumps({"features": features}).encode())
    store.put("derived/2026-12-01/summary.json", b"{}")
    store.put("derived/2026-12-02/summary.json", b"{}")  # the third day was cut short
    store.put("derived/2026-12-02/street_sums.bin.gz", b"kept")
    table = pd.DataFrame({"piece_id": ["t1.0", "t1.1"], "mode": "tram", "length_m": 200.4, "street": ["Ilica", None], "near_stop": "Trg",
                          "separation": "mixed", "reserved_share": 0.0, "signals": 1, "coords_wgs84": "[[15.9,45.8],[15.91,45.8]]"})
    store.put("streets/2026-12-30/pieces.parquet", parquet_bytes(table))
    street_sums.main()
    assert gzip.decompress(store.get("derived/2026-12-01/street_sums.bin.gz")) == gzip.decompress(FIXTURE.read_bytes())
    assert store.get("derived/2026-12-02/street_sums.bin.gz") == b"kept"
    assert not store.exists("derived/2026-12-03/street_sums.bin.gz")
    names = [f["properties"]["street"] for f in json.loads(store.get("streets/2026-12-30/pieces.geojson"))["features"]]
    assert names == ["Ilica", None]
    capsys.readouterr()
    street_sums.main()
    assert "wrote" not in capsys.readouterr().out


if __name__ == "__main__":
    FIXTURE.parent.mkdir(exist_ok=True)
    FIXTURE.write_bytes(street_sums.encode(BY_LINE, FREE_FLOW))
