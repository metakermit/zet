"""Nightly job: load ZET's current static GTFS, then process every recent service day that is still missing.

    python -m analytics.nightly [--limit N] [--look-back N] [--min-samples N]
    python -m analytics.nightly --date YYYY-MM-DD     # (re)process just that day

A day is missing when it has no derived/<date>/summary.json. Yesterday always
gets a turn; the rest of the limit goes to older missing days, oldest first,
because each day's free-flow baseline uses the days before it. Room left after
that goes to days processed before their feed had its current lane and signal tags
or street pieces, or before trams and buses were counted apart and lines by the hour,
or that left out many rides before those were counted by the hour,
oldest first for the same reason. Exits with
status 1 if a day failed or yesterday has no data, so Render sends its
cron-failure notification.

Runs as a Render cron job against the R2 bucket (ARCHIVE_S3_* variables), or
locally against data/. Schedule it after 06:00 Europe/Zagreb: a service day's
pings run until 06:00 the next morning.
"""

import argparse
import functools
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from . import LOCAL_TZ, pieces
from . import store as stores
from .process_day import EXIT_NO_DATA

LOOK_BACK_DAYS = 28
MAX_DAYS_PER_RUN = 4  # ~4 min each


def missing_days(store, yesterday, look_back):
    """Service days from the last look_back days (ending yesterday) without a summary, oldest first."""
    done = {m[1] for k in store.list("derived/") if (m := re.fullmatch(r"derived/([\d-]{10})/summary\.json", k))}
    days = (f"{yesterday - timedelta(days=k):%Y-%m-%d}" for k in range(look_back - 1, -1, -1))
    return [d for d in days if d not in done]


COUNTED_SHARE = 0.8  # usually about 0.91 of rides between stops have no gap in recording


def outdated_days(store, yesterday, look_back):
    """Days processed without the OpenStreetMap tags or street pieces that their feed has by now, with older ones,
    or without separate counts of trams and buses or figures per line and hour; oldest first.
    Days that left out many rides also need the count by hour, for the dashboard's warning."""
    rules = {m[1]: json.loads(store.get(k)).get("rules") for k in store.list("gtfs/") if (m := re.fullmatch(r"gtfs/([^/]+)/osm_tags\.json", k))}
    pieces_of = functools.cache(lambda feed: pieces.current_method(store, feed))
    oldest, newest = f"{yesterday - timedelta(days=look_back - 1):%Y-%m-%d}", f"{yesterday:%Y-%m-%d}"
    days = []
    for key in store.list("derived/"):
        m = re.fullmatch(r"derived/([\d-]{10})/summary\.json", key)
        if not m or not oldest <= m[1] <= newest:
            continue
        summary = json.loads(store.get(key))
        feed, used = summary.get("static_feed_version"), summary.get("osm")
        old_tags = feed in rules and (not used or used.get("rules") != rules[feed])
        method = pieces_of(feed)
        one_count = any("trams" not in m for m in summary.get("vehicles_per_minute", []))
        no_line_hours = any("hours" not in r for r in summary.get("routes", []))
        uncounted = "traversals_by_hour" not in summary and \
            summary.get("traversals_good", 0) < COUNTED_SHARE * summary.get("traversals", 0)
        if uncounted or old_tags or one_count or no_line_hours or (method and (summary.get("streets") or {}).get("method_version") != method):
            days.append(m[1])
    return sorted(days)


def catch_up(missing, yesterday, limit, process):
    """Process up to `limit` missing days; returns (processed, no_data, failed).

    `process(day)` returns an exit code. Failed days and days without data don't
    use up the limit, so a day that can never succeed doesn't hold up the others.
    """
    processed, no_data, failed = [], [], []
    for day in missing:
        # Keep the last place for yesterday.
        room = limit - len(processed) - (yesterday in missing and day != yesterday)
        if room <= 0:
            continue
        code = process(day)
        (processed if code == 0 else no_data if code == EXIT_NO_DATA else failed).append(day)
    return processed, no_data, failed


def run_module(name, *args):
    """Run an analytics module in its own process.

    Memory is returned after each day, and a day that runs out of it (the
    kernel kills the process) doesn't take the other days down with it.
    """
    root = Path(__file__).resolve().parent.parent
    code = subprocess.run([sys.executable, "-m", f"analytics.{name}", *args], cwd=root).returncode
    if code < 0:
        print(f"analytics.{name} was killed by signal {-code}; signal 9 usually means out of memory",
              file=sys.stderr, flush=True)
    return code


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--date", help="process only this service date, YYYY-MM-DD, even if it was processed before")
    ap.add_argument("--limit", type=int, default=MAX_DAYS_PER_RUN, help="most days to process in one run")
    ap.add_argument("--look-back", type=int, default=LOOK_BACK_DAYS, help="how many days back to look for missing days")
    ap.add_argument("--min-samples", type=int, default=20, help="minimum traversals for a free-flow baseline")
    args = ap.parse_args()
    if args.limit < 1 or args.look_back < 1:
        ap.error("--limit and --look-back must be at least 1")
    started = time.monotonic()

    store = stores.from_env()
    if os.environ.get("RENDER") and isinstance(store, stores.FileStore):
        raise SystemExit("ARCHIVE_S3_* not set on this service; on Render the job must use the bucket")
    print(f"store: {store.description}", flush=True)

    # Loading every night keeps one version per published feed, so each day is
    # matched against the schedule that was valid then. The zip is the collector's
    # copy in the store. Not having one isn't fatal: the day can still use a feed loaded earlier.
    if run_module("static_gtfs") != 0:
        print("warning: static GTFS update failed, using loaded versions", file=sys.stderr, flush=True)

    # Lane separation and signals from OpenStreetMap, once per feed version. Optional too:
    # an untagged feed is processed without them and tried again the next night.
    if run_module("osm") != 0:
        print("warning: OpenStreetMap tagging failed, processing without missing tags", file=sys.stderr, flush=True)

    # Street pieces that lines share, also once per feed. Without them a day gets only stop-to-stop figures.
    if run_module("streets") != 0:
        print("warning: cutting streets into pieces failed, processing without them", file=sys.stderr, flush=True)

    # Quick: rewrites existing results. Without it the dashboard only loads more slowly.
    if run_module("street_sums") != 0:
        print("warning: compact street files failed, the streets view will load slowly", file=sys.stderr, flush=True)

    def process(day):
        print(f"== service day {day}", flush=True)
        return run_module("process_day", day, "--min-samples", str(args.min_samples))

    if args.date:
        missing, yesterday = [args.date], args.date
    else:
        yesterday_date = datetime.now(ZoneInfo(LOCAL_TZ)).date() - timedelta(days=1)
        yesterday = f"{yesterday_date:%Y-%m-%d}"
        missing = missing_days(store, yesterday_date, args.look_back)
        print(f"missing days: {', '.join(missing) or 'none'}", flush=True)
    processed, no_data, failed = catch_up(missing, yesterday, args.limit, process)

    if not args.date and len(processed) < args.limit:
        outdated = outdated_days(store, yesterday_date, args.look_back)
        print(f"days without current lane tags, street pieces, vehicle types or lines by hour: {', '.join(outdated) or 'none'}", flush=True)
        for day in outdated[:args.limit - len(processed)]:
            (processed if process(day) == 0 else failed).append(day)

    waiting = [d for d in missing if d not in {*processed, *no_data, *failed}]
    for label, days in [("processed", processed), ("no data archived", no_data), ("FAILED", failed),
                        ("left for the next run", waiting)]:
        if days:
            print(f"{label}: {', '.join(days)}", flush=True)
    print(f"done in {time.monotonic() - started:.0f} s", flush=True)

    if failed or yesterday in no_data:
        raise SystemExit(f"{len(failed)} day(s) failed" if failed else
                         f"nothing archived for {yesterday}: check the collector and ZET's feed")


if __name__ == "__main__":
    main()
