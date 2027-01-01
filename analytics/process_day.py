"""Process one service day: project pings, cut traversals, split time, aggregate.

    python -m analytics.process_day YYYY-MM-DD [--min-samples N]

Reads and writes through the store (local data/ or the R2 bucket, see store.py).
Idempotent: rewrites derived/<date>/ completely. Implements PLAN.md steps 1-7
for stop-to-stop segments, and steps 3-5 and 7 for street pieces (pieces.py).
"""

import argparse
import io
import json
import sys
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

from . import LOCAL_TZ, METHOD_VERSION, osm, pieces, street_sums
from . import store as stores
from .day_types import day_type as day_type_of
from .geo import dense_shape, locate_stops_on_shape, to_metric
from .pings import read_pings
from .static_gtfs import version_for

MAX_SPEED_MS = 30.0       # farthest plausible move between pings
BACK_TOLERANCE_M = 50.0   # search this far behind the last position
JITTER_M = 10.0           # backwards moves smaller than this are GPS noise
OFF_ROUTE_M = 40.0        # farther than this from the shape: detour / bad ping
REANCHOR_AFTER = 3        # consecutive off-route pings before searching the whole shape
STOPPED_SPEED_MS = 1.0    # slower than this between pings counts as stopped
DWELL_RADIUS_M = 30.0     # stopped within this distance of a stop is dwell
SIGNAL_AHEAD_M = 50.0     # dwell with a traffic signal this close ahead may be a queue at the light
SIGNAL_BEHIND_M = 10.0    # GPS noise allowance: a vehicle at the stop line can appear just past it
MAX_GAP_S = 60.0          # traversals with a longer ping gap are excluded from fine stats
DEPART_M = 10.0           # a trip departs its first stop when it gets this far past it (beats terminus GPS jitter)
FREE_FLOW_QUANTILE = 0.15
FREE_FLOW_WINDOW_DAYS = 28
FREE_FLOW_SHARDS = 16
PACE_SHARE = 0.5          # rides covering less of a street piece than this don't count towards its free flow

EXIT_NO_DATA = 3          # exit status when the archive has nothing for the day


def service_day_origin(service_date):
    """Epoch seconds of 'noon minus 12 h' local time, the zero point of GTFS times (DST-safe)."""
    tz = ZoneInfo(LOCAL_TZ)
    noon = datetime.strptime(service_date, "%Y%m%d").replace(hour=12, tzinfo=tz)
    return noon.timestamp() - 12 * 3600


class NoData(Exception):
    """The archive holds nothing usable for the service day (as opposed to processing it failing)."""


class Static:
    def __init__(self, store, version, trip_ids):
        """Tables of one feed version; stop_times only for trip_ids, since the full table is ~2 million rows."""
        self.version = version
        read = lambda name, **kw: stores.read_parquet(store, f"gtfs/{version}/{name}.parquet", **kw)
        self.routes = read("routes").set_index("route_id")
        self.trips = read("trips").set_index("trip_id")
        self.stops = read("stops").set_index("stop_id")
        self.shapes = read("shapes").set_index("shape_id")
        self.segments = read("segments").set_index("segment_id")
        ps = read("pattern_stops").sort_values(["pattern_id", "idx"])
        self.pattern_stops = {pid: g.reset_index(drop=True) for pid, g in ps.groupby("pattern_id")}
        self.stop_times = read("stop_times", filters=[("trip_id", "in", set(trip_ids))])
        # None until analytics.osm has tagged this feed; everything else works without.
        self.segment_tags, self.shape_signals, self.osm_meta = osm.load_tags(store, version) or (None, {}, None)
        # None until analytics.streets has cut this feed's streets into pieces.
        self.pieces = pieces.load(store, version)

    def dense(self, shape_id):
        return dense_shape(shape_id, self.shapes.at[shape_id, "wkb"])


def project_trip(t, x, y, dense, sched_t, sched_d, stats):
    """Distance along the shape for each ping, plus a run id; NaN for discarded pings.

    A run is a stretch of monotonic progress. Re-anchoring after a detour starts a new run.
    """
    n = len(t)
    d_out = np.full(n, np.nan)
    run_out = np.full(n, -1)
    last_d = last_t = None
    misses = 0
    run = -1
    for i in range(n):
        if last_d is None or misses >= REANCHOR_AFTER:
            cands = dense.candidates(x[i], y[i], OFF_ROUTE_M)
            if not cands:
                stats["off_route"] += 1
                misses += 1
                continue
            # Pick the pass of the shape closest to where the schedule says the vehicle is.
            expected = np.interp(t[i], sched_t, sched_d)
            d = min(cands, key=lambda c: abs(c[0] - expected))[0]
            run += 1
            stats["anchors"] += 1
        else:
            reach = MAX_SPEED_MS * (t[i] - last_t) + 100.0
            d, off = dense.nearest_in_window(x[i], y[i], last_d - BACK_TOLERANCE_M, last_d + reach)
            if off > OFF_ROUTE_M:
                stats["off_route"] += 1
                misses += 1
                continue
            if d < last_d - JITTER_M:
                stats["backwards"] += 1
                continue
            d = max(d, last_d)
        misses = 0
        last_d, last_t = d, t[i]
        d_out[i] = d
        run_out[i] = run
    return d_out, run_out


def crossings(t, d, boundaries):
    """Interpolated time at which a monotonic (t, d) track passes each boundary; NaN if not observed."""
    k = np.searchsorted(d, boundaries, side="left")
    ok = (k > 0) & (k < len(d))
    k_ok = np.where(ok, k, 1)
    d0, d1 = d[k_ok - 1], d[k_ok]
    t0, t1 = t[k_ok - 1], t[k_ok]
    with np.errstate(invalid="ignore", divide="ignore"):
        tc = t0 + (boundaries - d0) / (d1 - d0) * (t1 - t0)
    return np.where(ok, tc, np.nan), np.where(ok, t1 - t0, np.nan)


def pick_crossings(tc):
    """Which run supplies each stop's crossing (-1: none), given a runs x stops matrix of crossing times.

    A vehicle waiting at the terminus often drifts off the shape and re-anchors,
    so the first stop can be "departed" several times; the last departure is the
    real one. Every later stop takes its first crossing after that departure.
    """
    pick = np.full(tc.shape[1], -1)
    first = tc[:, 0]
    depart = -np.inf
    if not np.isnan(first).all():
        pick[0] = int(np.nanargmax(first))
        depart = first[pick[0]]
    with np.errstate(invalid="ignore"):
        later = np.where(tc[:, 1:] >= depart, tc[:, 1:], np.nan)
    has = ~np.isnan(later).all(axis=0)
    pick[1:][has] = np.nanargmin(later[:, has], axis=0)
    return pick


def signal_ahead(d, signal_d):
    """Whether each position has a traffic signal just ahead (sorted signal distances on the same shape)."""
    if not len(signal_d):
        return np.zeros(len(d), bool)
    k = np.searchsorted(signal_d, d - SIGNAL_BEHIND_M, side="left")
    return (k < len(signal_d)) & (signal_d[np.minimum(k, len(signal_d) - 1)] - d <= SIGNAL_AHEAD_M)


def split_time(t, d, stop_d, signal_d=()):
    """Cumulative dwell / stopped-elsewhere / running seconds at each ping.

    dwell_signal is the part of dwell with a signal just ahead, where boarding
    can't be told from queueing. It is a measurement only: it stays in dwell.

    Each ping interval is one category; interpolating these cumulative series at
    any two instants gives the split for the time in between.
    """
    dt = np.diff(t)
    dd = np.diff(d)
    stopped = dd < STOPPED_SPEED_MS * dt
    mid = (d[:-1] + d[1:]) / 2
    near = np.abs(mid[:, None] - stop_d[None, :]).min(axis=1) <= DWELL_RADIUS_M
    cats = {
        "dwell": stopped & near,
        "stopped": stopped & ~near,
        "running": ~stopped,
        "dwell_signal": stopped & near & signal_ahead(mid, np.asarray(signal_d, float)),
    }
    return {name: np.concatenate([[0.0], np.cumsum(np.where(mask, dt, 0.0))]) for name, mask in cats.items()}


def make_tracks(t, d, runs, boundaries):
    """[(t, d, crossing times, ping gaps)] per run of at least two pings."""
    out = []
    for run in np.unique(runs[runs >= 0]):
        m = runs == run
        if m.sum() >= 2:
            out.append((t[m], d[m], *crossings(t[m], d[m], boundaries)))
    return out


class StreetTimes:
    """Collects the time each ride spends on each street piece.

    A busy day has several hundred thousand of these, so they are kept as arrays per trip.
    """

    TIMES = ["duration_s", "dwell_s", "stopped_s", "running_s", "dwell_signal_s", "max_gap_s", "share"]

    def __init__(self, street_pieces):
        self.pieces = street_pieces
        self.parts, self.trips = [], []
        self.stats = {"trips": 0, "trips_without_pieces": 0, "redrawn_pings": 0, "redrawn_off_route": 0}

    def add(self, trip_id, vehicle_id, trip, tracks, stop_d, signal_d):
        """tracks: [(t, d, ...)] along the shape the pieces are measured on."""
        along = self.pieces.of_shape.get(trip["shape_id"])
        if along is None:
            self.stats["trips_without_pieces"] += 1
            return
        self.stats["trips"] += 1
        piece, d0, d1, share = along
        # Only between the first and the last stop: before and after, the vehicle may be waiting for its next trip.
        start = stop_d[0] + DEPART_M
        lo, hi = np.maximum(d0, start), np.minimum(d1, stop_d[-1])
        on = hi - lo >= pieces.MIN_PART_M
        piece, share, lo, hi = piece[on], (share * (hi - lo) / (d1 - d0))[on], lo[on], hi[on]
        if not len(piece):
            return
        n = len(piece)
        boundaries = np.concatenate([[start], lo, hi])
        crossed = np.vstack([crossings(t, d, boundaries)[0] for t, d, *_ in tracks])
        pick = pick_crossings(crossed)
        enters, leaves = pick[1:n + 1], pick[n + 1:]
        number = len(self.trips)
        self.trips.append((trip_id, vehicle_id, trip["route_id"]))
        for r in np.unique(enters[enters >= 0]):
            i = np.flatnonzero((enters == r) & (leaves == r))
            if not len(i):
                continue
            t, d = tracks[r][:2]
            entry, exit_ = crossed[r, 1 + i], crossed[r, 1 + n + i]
            spent = {k: np.interp(exit_, t, v) - np.interp(entry, t, v) for k, v in split_time(t, d, stop_d, signal_d).items()}
            dt = np.diff(t)
            a = np.maximum(0, np.searchsorted(t, entry, side="right") - 1)
            b = np.maximum(a + 1, np.searchsorted(t, exit_, side="left"))
            gap = [dt[x:y].max() for x, y in zip(a, b)]
            times = [exit_ - entry, spent["dwell"], spent["stopped"], spent["running"], spent["dwell_signal"], gap, share[i]]
            self.parts.append((np.full(len(i), number, np.int32), piece[i], entry, np.array(times, dtype=np.float32)))

    def frame(self):
        """One row per ride and piece."""
        if not self.parts:
            return None
        number = np.concatenate([p[0] for p in self.parts])
        trip_id, vehicle_id, route_id = (pd.Categorical(v) for v in zip(*self.trips))
        df = pd.DataFrame({
            "piece_id": pd.Categorical.from_codes(np.concatenate([p[1] for p in self.parts]), self.pieces.table["piece_id"]),
            "trip_id": trip_id[number], "vehicle_id": vehicle_id[number], "route_id": route_id[number],
            "entry_ts": np.concatenate([p[2] for p in self.parts])})
        times = np.concatenate([p[3] for p in self.parts], axis=1)
        self.parts = []
        return df.assign(**dict(zip(self.TIMES, times)))


def process_trips(pings, static, service_date):
    origin = service_day_origin(service_date)
    stats = {"trip_instances": 0, "no_static_trip": 0, "no_shape": 0, "off_route": 0, "backwards": 0, "anchors": 0}
    trav_rows, cross_rows, km_rows = [], [], []
    streets = StreetTimes(static.pieces) if static.pieces else None
    st_by_trip = static.stop_times.set_index("trip_id").sort_index()

    pings = pings.copy()
    pings["x"], pings["y"] = to_metric(pings["lon"].to_numpy(), pings["lat"].to_numpy())

    for (trip_id, vehicle_id), g in pings.groupby(["trip_id", "vehicle_id"], sort=False):
        if trip_id not in static.trips.index:
            stats["no_static_trip"] += 1
            continue
        trip = static.trips.loc[trip_id]
        if pd.isna(trip["pattern_id"]):  # no usable shape in the static feed
            stats["no_shape"] += 1
            continue
        stats["trip_instances"] += 1
        ps = static.pattern_stops[trip["pattern_id"]]
        sched = st_by_trip.loc[[trip_id]].sort_values("idx")
        stop_d = ps["dist_m"].to_numpy()
        sched_t = origin + sched["dep_s"].to_numpy().astype(float)
        dense = static.dense(trip["shape_id"])
        signal_d = static.shape_signals.get(trip["shape_id"], ())
        stop_at_signal = signal_ahead(stop_d, np.asarray(signal_d, float))

        t, x, y = g["ts"].to_numpy().astype(float), g["x"].to_numpy(), g["y"].to_numpy()
        d, runs = project_trip(t, x, y, dense, sched_t, stop_d, stats)

        # The first stop is usually at the very start of the shape (d = 0), where no ping
        # can be before it; measure its departure a few metres past it instead.
        boundaries = stop_d.astype(float)
        boundaries[0] += DEPART_M
        tracks = make_tracks(t, d, runs, boundaries)
        km_rows += [(trip["route_id"], vehicle_id, trip_id, *part) for tr, dr, *_ in tracks for part in split_by_hour(tr, dr)]

        if streets:
            if redrawn := static.pieces.dense(trip["shape_id"]):
                # ZET draws this shape as straight hops. Follow the vehicle along the streets instead.
                xy = static.stops.loc[ps["stop_id"], ["x", "y"]].to_numpy()
                street_stop_d = locate_stops_on_shape(redrawn, *xy.T)[0]
                seen = {"off_route": 0, "backwards": 0, "anchors": 0}
                street_d, street_runs = project_trip(t, x, y, redrawn, sched_t, street_stop_d, seen)
                streets.stats["redrawn_pings"] += len(t)
                streets.stats["redrawn_off_route"] += seen["off_route"]
                if street_tracks := make_tracks(t, street_d, street_runs, street_stop_d):
                    streets.add(trip_id, vehicle_id, trip, street_tracks, street_stop_d, ())
            elif tracks:
                streets.add(trip_id, vehicle_id, trip, tracks, stop_d, signal_d)
        if not tracks:
            continue

        # One crossing per stop per trip instance, even when the trip was cut into several runs.
        pick = pick_crossings(np.vstack([tc for _, _, tc, _ in tracks]))
        for i in np.flatnonzero(pick >= 0):
            _, _, tc, gap = tracks[pick[i]]
            cross_rows.append((trip_id, vehicle_id, trip["route_id"], trip["direction_id"], int(i),
                               ps.at[i, "stop_id"], tc[i], sched_t[i], gap[i]))

        # A traversal needs both its crossings from the same run, to split its time.
        for r in np.unique(pick[pick >= 0]):
            tr, dr, tc, gap = tracks[r]
            cum = split_time(tr, dr, stop_d, signal_d)
            cum_at = {k: np.interp(tc, tr, v) for k, v in cum.items()}
            dt = np.diff(tr)
            for i in range(len(stop_d) - 1):
                if pick[i] != r or pick[i + 1] != r:
                    continue
                entry, exit_ = tc[i], tc[i + 1]
                a = max(0, np.searchsorted(tr, entry, side="right") - 1)
                b = np.searchsorted(tr, exit_, side="left")
                max_gap = float(dt[a:b].max()) if b > a else float(gap[i + 1])
                trav_rows.append((
                    ps.at[i, "segment_id"], trip_id, vehicle_id, trip["route_id"], i,
                    entry, exit_, exit_ - entry,
                    cum_at["dwell"][i + 1] - cum_at["dwell"][i],
                    cum_at["stopped"][i + 1] - cum_at["stopped"][i],
                    cum_at["running"][i + 1] - cum_at["running"][i],
                    max_gap,
                    sched_t[i + 1] - sched_t[i],
                    (exit_ - sched_t[i + 1]) - (entry - sched_t[i]),
                    cum_at["dwell_signal"][i + 1] - cum_at["dwell_signal"][i],
                    bool(stop_at_signal[i] or stop_at_signal[i + 1]),
                ))

    trav = pd.DataFrame(trav_rows, columns=[
        "segment_id", "trip_id", "vehicle_id", "route_id", "stop_idx", "entry_ts", "exit_ts", "duration_s",
        "dwell_s", "stopped_s", "running_s", "max_gap_s", "scheduled_s", "delay_growth_s",
        "dwell_signal_s", "signal_at_stop"])
    cross = pd.DataFrame(cross_rows, columns=[
        "trip_id", "vehicle_id", "route_id", "direction_id", "stop_idx", "stop_id", "cross_ts", "scheduled_ts", "gap_s"])
    cross["delay_s"] = cross["cross_ts"] - cross["scheduled_ts"]
    km = pd.DataFrame(km_rows, columns=["route_id", "vehicle_id", "trip_id", "hour_ts", "metres", "seconds"])
    return trav, cross, km, stats, streets


def free_flow(store, today_trav, service_date, min_samples, table="traversals", key="segment_id", value="running_s",
              method=METHOD_VERSION):
    """15th percentile of `value` (running time) per segment over the trailing window (including today)."""
    day = datetime.strptime(service_date, "%Y%m%d")
    wanted = {f"derived/{day - timedelta(days=k):%Y-%m-%d}/{table}.parquet" for k in range(1, FREE_FLOW_WINDOW_DAYS)}
    keys = sorted(k for k in store.list("derived/") if k in wanted)

    # The window is ~4 million rows. Keep only a segment number and a float32 per
    # usable row, one day at a time, so it takes tens of MB instead of over 1 GB.
    segment_no = {}
    codes, seconds = [], []

    def add(df):
        df = df[(df["max_gap_s"] <= MAX_GAP_S) & (df["method_version"] == method) & df[value].notna()]
        day_codes, segments = pd.factorize(df[key])
        numbers = np.array([segment_no.setdefault(s, len(segment_no)) for s in segments], dtype=np.int32)
        codes.append(numbers[day_codes])
        seconds.append(df[value].to_numpy(dtype=np.float32))

    add(today_trav)
    columns = [key, value, "max_gap_s", "method_version"]
    for _, body in stores.get_many(store, keys, chunk=4):
        add(pq.read_table(io.BytesIO(body), columns=columns).to_pandas())
    # Grouping needs many times the memory of the rows themselves, so take a share of the segments at a time.
    parts = []
    for i in range(FREE_FLOW_SHARDS):
        mine = [c % FREE_FLOW_SHARDS == i for c in codes]
        g = pd.Series(np.concatenate([v[m] for v, m in zip(seconds, mine)])).groupby(np.concatenate([c[m] for c, m in zip(codes, mine)]))
        parts.append(pd.DataFrame({"free_flow_s": g.quantile(FREE_FLOW_QUANTILE), "ff_samples": g.size()}))
    ff = pd.concat(parts).sort_index()
    ff.index = pd.Index(list(segment_no), name=key, dtype=object)[ff.index]
    return ff[ff["ff_samples"] >= min_samples], len(codes)


def dwell_ambiguity(good, tram_routes):
    """How much dwell could really be queueing at signals, per mode.

    upper_bound_h is all dwell with a signal just ahead. estimate_h compares
    traversals with a signal at either stop against those without: the extra
    dwell per traversal, times their number. Stops at big junctions may simply
    be busier, so the estimate is indicative, not a correction.
    """
    out = {}
    is_tram = good["route_id"].isin(tram_routes)
    for mode, g in (("tram", good[is_tram]), ("bus", good[~is_tram])):
        at, away = g[g["signal_at_stop"].astype(bool)], g[~g["signal_at_stop"].astype(bool)]
        upper = float(at["dwell_signal_s"].sum())
        row = {"dwell_h": round(float(g["dwell_s"].sum()) / 3600, 2), "upper_bound_h": round(upper / 3600, 2),
               "traversals_at_signal": len(at), "traversals_away": len(away),
               "mean_dwell_at_signal_s": None, "mean_dwell_away_s": None, "estimate_h": None}
        if len(at) and len(away):
            extra = (at["dwell_s"].mean() - away["dwell_s"].mean()) * len(at)
            row.update(mean_dwell_at_signal_s=round(float(at["dwell_s"].mean()), 1),
                       mean_dwell_away_s=round(float(away["dwell_s"].mean()), 1),
                       estimate_h=round(float(np.clip(extra, 0, upper)) / 3600, 2))
        out[mode] = row
    return out


def vehicles_per_minute(pings, static, service_date):
    """Vehicles in service per local minute: all of them, and trams and buses apart.

    Uses snapshot time, so minutes before the archive started don't show partial counts. A vehicle on
    a line that the static feed doesn't know counts only in the total.
    """
    minute = pd.to_datetime(pings["poll_ts"], unit="s", utc=True).dt.tz_convert(LOCAL_TZ).dt.floor("min")
    # t = minutes since local midnight of the service date; past-midnight service continues at 24:00+, like GTFS.
    midnight = pd.Timestamp(datetime.strptime(service_date, "%Y%m%d"), tz=LOCAL_TZ)
    t = ((minute - midnight).dt.total_seconds() // 60).astype(int)
    route_id = pings["trip_id"].map(static.trips["route_id"]).fillna(pings["route_id"])
    route_type = route_id.map(static.routes["route_type"])
    count = lambda rows: pings[rows].groupby(t[rows])["vehicle_id"].nunique()
    counts = pd.DataFrame({"vehicles": pings.groupby(t)["vehicle_id"].nunique(), "trams": count(route_type == 0),
                           "buses": count(route_type.notna() & (route_type != 0))}).fillna(0).astype(int)
    return [{"t": int(m), "minute": f"{m // 60 % 24:02d}:{m % 60:02d}", **{k: int(v) for k, v in row.items()}}
            for m, row in counts.iterrows()]


def split_by_hour(t, d):
    """Distance and time driven in each clock hour: [(start of the hour, metres, seconds)]."""
    first, last = int(t[0] // 3600), int(t[-1] // 3600)
    edges = np.array([t[0], *(h * 3600.0 for h in range(first + 1, last + 1)), t[-1]])
    metres = np.diff(np.interp(edges, t, d))
    return list(zip((h * 3600 for h in range(first, last + 1)), metres.tolist(), np.diff(edges).tolist()))


def local_hour(ts):
    return pd.to_datetime(ts, unit="s", utc=True).dt.tz_convert(LOCAL_TZ).dt.hour


def line_hours(trav, cross, km, hw):
    """Figures per line and local hour, all of them sums so that hours and days can be added up.

    {route_id: {hour: [trips begun, trips already under way, km, lost s, dwell s,
                       stop crossings, crossings x median delay, crossings x 90th percentile delay,
                       gaps between vehicles, gaps x headway CV]}}
    A trip under way in several hours counts as begun only once, so the trips that ran in some
    consecutive hours are those begun in them plus those already under way in the first.
    Like the segments, a ride between two stops belongs to the hour it began in.
    """
    span = (trav["entry_ts"] // 3600).groupby([trav["route_id"], trav["trip_id"]]).agg(["min", "max"]).astype(int)
    active = pd.DataFrame([(route_id, h * 3600, h == first) for (route_id, _), first, last in span.itertuples()
                           for h in range(first, last + 1)], columns=["route_id", "ts", "begun"])
    active["hour"] = local_hour(active["ts"])
    trips = active.groupby(["route_id", "hour"])["begun"].agg(begun="sum", n="size")
    driven = km["metres"].groupby([km["route_id"], local_hour(km["hour_ts"]).rename("hour")]).sum() / 1000
    good = trav[trav["good"]].groupby(["route_id", "hour"])[["lost_s", "dwell_s"]].sum()
    delay = cross["delay_s"].groupby([cross["route_id"], local_hour(cross["cross_ts"]).rename("hour")])
    n = delay.size()
    gaps = hw.set_index(["route_id", "hour"])
    table = pd.DataFrame({
        "begun": trips["begun"], "under_way": trips["n"] - trips["begun"], "km": driven, "lost_s": good["lost_s"], "dwell_s": good["dwell_s"],
        "crossings": n, "median": n * delay.median(), "p90": n * delay.quantile(0.9), "gaps": gaps["gaps"], "cv": gaps["gaps"] * gaps["cv"],
    }).fillna(0.0)
    out = {}
    for (route_id, hour), row in zip(table.index, table.to_numpy(float)):
        out.setdefault(route_id, {})[int(hour)] = [round(v, 2) if i in (2, 9) else round(v) for i, v in enumerate(row.tolist())]
    return out


def traversals_by_hour(trav):
    """{hour: [without a gap in recording, all]}. Only the former count towards time lost, so it is too low
    in hours when snapshots were far apart."""
    g = trav.groupby("hour")["good"].agg(["sum", "size"])
    return {int(h): [int(good), int(n)] for h, good, n in g.itertuples()}


def headway_cv(cross, routes):
    """Coefficient of variation of gaps between consecutive vehicles, per route and local hour."""
    c = cross.sort_values("cross_ts")
    c["gap"] = c.groupby(["route_id", "direction_id", "stop_id"])["cross_ts"].diff()
    c = c[c["gap"].between(30, 3600)]
    c["hour"] = pd.to_datetime(c["cross_ts"], unit="s", utc=True).dt.tz_convert(LOCAL_TZ).dt.hour
    g = c.groupby(["route_id", "hour"])["gap"]
    out = pd.DataFrame({"gaps": g.size(), "mean_headway_s": g.mean(), "cv": g.std() / g.mean()}).reset_index()
    return out[out["gaps"] >= 10]


def segment_tag_properties(static, seg_id, signal_at_stop):
    """OpenStreetMap tags for the dashboard; empty when the feed isn't tagged."""
    if static.segment_tags is None:
        return {}
    tag = static.segment_tags.loc[seg_id]
    return {"separation": tag["separation"], "separation_checked": bool(tag["checked"]),
            "reserved_share": float(tag["reserved_share"]), "signals": int(tag["signals"]),
            "signal_at_stop": signal_at_stop}


HOURLY = ["n", "duration_s", "dwell_s", "stopped_s", "running_s", "lost_s", "delay_growth_s", "dwell_signal_s"]


def write_streets(store, out, service_date, static, streets, min_samples):
    """Time per street piece. Same layout as segments.geojson, so the dashboard can show either.

    n counts a ride over part of a piece as that part, so n x length is the distance driven and
    lost / n the time lost over the whole piece. There is no schedule per piece, so no delay growth.
    """
    df = streets.frame()
    if df is None:
        return None
    method = static.pieces.version
    df["method_version"] = pd.Categorical.from_codes(np.zeros(len(df), np.int8), [method])
    length = static.pieces.table.set_index("piece_id")["length_m"]
    metres = df["share"] * length.to_numpy(np.float32)[df["piece_id"].cat.codes]
    df["pace"] = (df["running_s"] / metres).where(df["share"] >= PACE_SHARE).astype(np.float32)
    ff, ff_days = free_flow(store, df, service_date, min_samples, "street_traversals", "piece_id", "pace", method)
    free_pace = ff["free_flow_s"].reindex(static.pieces.table["piece_id"]).to_numpy(np.float32)[df["piece_id"].cat.codes]
    df["lost_s"] = df["stopped_s"] + (df["running_s"] - free_pace * metres).clip(lower=0).fillna(0)
    store.put(f"{out}/street_traversals.parquet", stores.parquet_bytes(df))

    good = df.loc[df["max_gap_s"] <= MAX_GAP_S, ["piece_id", "route_id", "entry_ts", "share", *HOURLY[1:6], "dwell_signal_s"]]
    good["hour"] = pd.to_datetime(good.pop("entry_ts"), unit="s", utc=True).dt.tz_convert(LOCAL_TZ).dt.hour
    names = static.routes["route_short_name"]
    good["line"] = good.pop("route_id").map(names).astype(str)
    good = good.rename(columns={"share": "n"})
    # Sum in float64: float32 loses seconds over a day.
    good = good.astype({c: float for c in ["n", *HOURLY[1:6], "dwell_signal_s"]})
    by_line = good.groupby(["line", "piece_id", "hour"], observed=True).sum()
    by_line["delay_growth_s"] = 0.0
    hourly = by_line.groupby(["piece_id", "hour"], observed=True).sum()

    def rows(table):
        """{first key: {hour: row}}, whole seconds."""
        found = {}
        values = table[HOURLY].to_numpy()
        for (piece_id, hour), v in zip(table.index, values):
            found.setdefault(piece_id, {})[int(hour)] = [round(float(v[0]), 2), *(int(x) for x in np.rint(v[1:]))]
        return found

    lines_on = by_line.reset_index().groupby("piece_id", observed=True)["line"].agg(lambda s: sorted(set(s), key=lambda r: (len(r), r)))
    table = static.pieces.table.set_index("piece_id")
    features = []
    for piece_id, h in rows(hourly).items():
        p = table.loc[piece_id]
        free = ff["free_flow_s"].get(piece_id)
        features.append({"type": "Feature", "geometry": {"type": "LineString", "coordinates": json.loads(p["coords_wgs84"])}, "properties": {
            "id": piece_id, "near": p["near_stop"],
            "street": p["street"] if isinstance(p["street"], str) else None,  # pandas reads a missing name as NaN
            "length_m": round(float(p["length_m"])),
            "routes": lines_on[piece_id], "tram": p["mode"] == "tram",
            "free_flow_s": None if free is None else round(float(free) * float(p["length_m"]), 1),
            "separation": p["separation"], "reserved_share": float(p["reserved_share"]), "signals": int(p["signals"]), "h": h}})
    store.put(f"{out}/streets.geojson", json.dumps({"type": "FeatureCollection", "features": features}, ensure_ascii=False,
                                                   allow_nan=False, separators=(",", ":")).encode())
    # The same sums per line, for looking at a single line.
    per_line = {line: rows(g.droplevel("line")) for line, g in by_line.groupby(level="line")}
    store.put(f"{out}/street_lines.json", json.dumps(per_line, allow_nan=False, separators=(",", ":")).encode())
    # And once more in a form that the web service can add up quickly.
    store.put(f"{out}/{street_sums.NAME}", street_sums.encode(
        per_line, {f["properties"]["id"]: f["properties"]["free_flow_s"] for f in features}))
    return {"method_version": method, "map_date": static.pieces.date, "pieces_observed": len(features), **streets.stats,
            "traversals": len(df), "traversals_good": len(good),
            "free_flow": {"pieces": len(ff), "min_samples": min_samples, "window_days_found": ff_days},
            "vehicle_hours": {k: round(float(good[k].sum()) / 3600, 2) for k in HOURLY[1:6]}}


def write_outputs(store, out, service_date, static, pings, coverage, trav, cross, km, stats, ff, ff_days, min_samples,
                  streets=None):
    tz = LOCAL_TZ
    trav = trav.join(ff, on="segment_id")
    trav["good"] = trav["max_gap_s"] <= MAX_GAP_S
    trav["excess_running_s"] = (trav["running_s"] - trav["free_flow_s"]).clip(lower=0)
    # Time lost to traffic: waiting away from stops plus running slower than free flow.
    trav["lost_s"] = trav["stopped_s"] + trav["excess_running_s"].fillna(0)
    entry_local = pd.to_datetime(trav["entry_ts"], unit="s", utc=True).dt.tz_convert(tz)
    trav["bin15"] = entry_local.dt.hour * 4 + entry_local.dt.minute // 15
    trav["hour"] = entry_local.dt.hour
    trav["method_version"] = METHOD_VERSION
    store.put(f"{out}/traversals.parquet", stores.parquet_bytes(trav))

    cross["method_version"] = METHOD_VERSION
    store.put(f"{out}/stop_crossings.parquet", stores.parquet_bytes(cross))

    good = trav[trav["good"]]
    agg_cols = dict(n=("duration_s", "size"), duration_s=("duration_s", "sum"), dwell_s=("dwell_s", "sum"),
                    stopped_s=("stopped_s", "sum"), running_s=("running_s", "sum"), lost_s=("lost_s", "sum"),
                    excess_running_s=("excess_running_s", "sum"), delay_growth_s=("delay_growth_s", "sum"),
                    dwell_signal_s=("dwell_signal_s", "sum"), signal_at_stop=("signal_at_stop", "max"),
                    median_duration_s=("duration_s", "median"))
    day_type = day_type_of(datetime.strptime(service_date, "%Y%m%d").date())
    bins = good.groupby(["segment_id", "bin15"]).agg(**agg_cols).reset_index()
    bins["day_type"] = day_type
    bins["method_version"] = METHOD_VERSION
    store.put(f"{out}/segment_bins.parquet", stores.parquet_bytes(bins))

    # Per-route summary.
    routes = static.routes
    hw = headway_cv(cross, routes)
    by_hour_of = line_hours(trav, cross, km, hw)
    route_rows = []
    for route_id, g in trav.groupby("route_id"):
        c = cross[cross["route_id"] == route_id]
        h = hw[hw["route_id"] == route_id]
        route_rows.append({
            "route_id": route_id,
            "name": routes.at[route_id, "route_short_name"],
            "long_name": routes.at[route_id, "route_long_name"],
            "type": "tram" if routes.at[route_id, "route_type"] == 0 else "bus",
            "trips": int(g["trip_id"].nunique()),
            "km": round(float(km.loc[km["route_id"] == route_id, "metres"].sum()) / 1000, 1),
            "lost_h": round(float(g.loc[g["good"], "lost_s"].sum()) / 3600, 2),
            "dwell_h": round(float(g.loc[g["good"], "dwell_s"].sum()) / 3600, 2),
            "median_delay_s": None if c.empty else round(float(c["delay_s"].median())),
            "p90_delay_s": None if c.empty else round(float(c["delay_s"].quantile(0.9))),
            "headway_cv": None if h.empty else round(float((h["cv"] * h["gaps"]).sum() / h["gaps"].sum()), 2),
            "hours": by_hour_of[route_id],  # see line_hours
        })

    # Segment GeoJSON with per-hour sums so the dashboard can filter by time of day.
    hourly = good.groupby(["segment_id", "hour"]).agg(**{k: v for k, v in agg_cols.items() if k != "median_duration_s"})
    features = []
    stops = static.stops
    for seg_id, h in hourly.groupby(level=0):
        seg = static.segments.loc[seg_id]
        by_hour = {int(hr): [int(r.n), round(r.duration_s), round(r.dwell_s), round(r.stopped_s), round(r.running_s),
                             round(r.lost_s), round(r.delay_growth_s), round(r.dwell_signal_s)]
                   for (_, hr), r in h.iterrows()}
        route_names = sorted({routes.at[r, "route_short_name"] for r in seg["route_ids"].split(",") if r in routes.index},
                             key=lambda s: (len(s), s))
        features.append({
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": json.loads(seg["coords_wgs84"])},
            "properties": {
                "id": seg_id,
                "from": stops.at[seg["from_stop_id"], "stop_name"],
                "to": stops.at[seg["to_stop_id"], "stop_name"],
                "length_m": round(float(seg["length_m"])),
                "routes": route_names,
                "tram": any(routes.at[r, "route_type"] == 0 for r in seg["route_ids"].split(",") if r in routes.index),
                "free_flow_s": None if seg_id not in ff.index else round(float(ff.at[seg_id, "free_flow_s"]), 1),
                "suspect_stops": bool(seg["stop_offset_m"] > 60),
                **segment_tag_properties(static, seg_id, bool(h["signal_at_stop"].any())),
                "h": by_hour,
            },
        })
    store.put(f"{out}/segments.geojson", json.dumps({"type": "FeatureCollection", "features": features}, allow_nan=False).encode())

    sched_total = trav["scheduled_s"].sum()
    summary = {
        "service_date": service_date,
        "day_type": day_type,
        "method_version": METHOD_VERSION,
        "static_feed_version": static.version,
        "processed_at": datetime.now(ZoneInfo("UTC")).isoformat(),
        "coverage": {**coverage, **stats},
        "traversals": len(trav),
        "traversals_good": int(trav["good"].sum()),
        "traversals_by_hour": traversals_by_hour(trav),
        "segments_observed": int(trav["segment_id"].nunique()),
        "free_flow": {"segments": len(ff), "min_samples": min_samples, "window_days_found": ff_days},
        "km_driven": round(float(km["metres"].sum()) / 1000, 1),
        "vehicle_hours": {k: round(float(good[k].sum()) / 3600, 2)
                          for k in ["duration_s", "dwell_s", "stopped_s", "running_s", "excess_running_s", "lost_s"]},
        "streets": streets,
        "osm": static.osm_meta,
        "dwell_ambiguity": None if static.osm_meta is None else
        dwell_ambiguity(good, static.routes.index[static.routes["route_type"] == 0]),
        # Sanity check: observed vs scheduled time over the same segments (should be near 1).
        "observed_vs_scheduled": None if not sched_total else round(float(trav["duration_s"].sum() / sched_total), 3),
        "vehicles_per_minute": vehicles_per_minute(pings, static, service_date),
        "routes": sorted(route_rows, key=lambda r: -r["lost_h"]),
    }
    # Written last: the dashboard lists a day only once its summary exists.
    store.put(f"{out}/summary.json", json.dumps(summary, separators=(",", ":"), default=float).encode())
    return summary


def process_day(store, date, min_samples=20):
    """Process service day `date` (YYYY-MM-DD) and write derived/<date>/; returns the summary."""
    service_date = date.replace("-", "")
    pings, coverage = read_pings(store, service_date)
    print(f"{coverage['snapshots']} snapshots, {len(pings)} usable pings")
    if pings.empty:
        raise NoData(f"no pings for service day {date}: {coverage['snapshots']} snapshots in {store.description} "
                     f"for it; is the archive running, and does it cover that day?")
    trip_ids = pings["trip_id"].unique()
    static = Static(store, version_for(store, service_date, trip_ids), trip_ids)
    print(f"static feed {static.version}")

    trav, cross, km, stats, street_times = process_trips(pings, static, service_date)
    trav["method_version"] = METHOD_VERSION
    ff, ff_days = free_flow(store, trav, service_date, min_samples)
    out = f"derived/{date}"
    streets = write_streets(store, out, service_date, static, street_times, min_samples) if street_times else None
    return write_outputs(store, out, service_date, static, pings, coverage,
                         trav, cross, km, stats, ff, ff_days, min_samples, streets)


def print_summary(summary):
    brief = {k: v for k, v in summary.items() if k not in ("vehicles_per_minute", "routes")}
    print(json.dumps(brief, indent=1))
    print("top routes by lost hours:", [(r["name"], r["lost_h"]) for r in summary["routes"][:8]])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("date", help="service date, YYYY-MM-DD")
    ap.add_argument("--min-samples", type=int, default=20, help="minimum traversals for a free-flow baseline")
    args = ap.parse_args()
    store = stores.from_env()
    print(f"store: {store.description}")
    try:
        print_summary(process_day(store, args.date, args.min_samples))
    except NoData as e:
        print(e, file=sys.stderr)
        sys.exit(EXIT_NO_DATA)


if __name__ == "__main__":
    main()
