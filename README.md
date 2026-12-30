# Zagreb Public Transport Live Map

A real-time map application that displays the current positions of public transport vehicles (trams and buses) in Zagreb, Croatia. The application uses the GTFS (General Transit Feed Specification) real-time feed provided by ZET (Zagreb Electric Tram).

## Features

- Real-time vehicle tracking: the server fetches ZET's feed at most every 10 seconds, the browser polls every 5
- Different icons for trams (🚃) and buses (🚌)
- Route numbers displayed next to vehicles
- Detailed vehicle information in popups:
  - Vehicle type and line number
  - Vehicle ID and license plate
  - Current status and speed
  - Direction and occupancy information
  - Last update timestamp

## Technical Stack

- Node.js with Express for the backend server
- GTFS real-time protocol buffer for data parsing
- Leaflet.js for the interactive map
- OpenStreetMap for map tiles

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Start the development server:
   ```bash
   npm run dev
   ```

3. Open your browser and navigate to:
   ```
   http://localhost:3000
   ```

## Development

- The server automatically restarts when files change (using nodemon)
- `/api/vehicles` shares one feed request between all visitors (`CACHE_TTL_MS`, default 10000), gives up on ZET after `FEED_TIMEOUT_MS` (default 8000) and then serves the last positions. Vehicles that haven't reported for 5 minutes are left out
- Tram or bus comes from the static GTFS (`gtfs/route_types.json`, written by `analytics:static` and the nightly job). Until that file exists, line numbers below 100 count as trams
- The map is centered on Zagreb with a zoom level suitable for viewing the entire city

## Tests

```bash
npm test                 # Node: archive and feed decoding
npm run analytics:setup  # once: creates .venv with the job and test dependencies
npm run analytics:test   # Python: projection, stop crossings, time split
```

Neither suite needs the network, the ZET feed or a bucket. GitHub Actions runs both on every pull request and on `main`, with the Node version from `.nvmrc` and the Python version from `render.yaml`.

## Ingest worker (raw archive)

`worker/ingest.js` polls the GTFS-RT feed every 10 s and archives each new snapshot as gzipped protobuf under `raw/YYYY/MM/DD/HH/YYYYMMDDTHHMMSSZ.pb.gz` (UTC fetch time). Byte-identical consecutive snapshots are skipped. Uploads run separately from polling: if the archive is slow or unreachable, polling keeps its cadence while snapshots are buffered in memory (up to ~1 h) and retried until it recovers. If a slow feed response makes the worker miss a poll, that poll is skipped rather than replayed. A stats line is logged every minute, including the observed feed refresh interval.

Run it locally (writes to `./data/` by default):

```bash
npm run ingest          # or: npm run ingest:dev (restarts on changes)
npm run archive:inspect # summary of today's (UTC) snapshots + decode of the latest
npm run archive:inspect -- 2026-10-28
```

Configuration (environment variables):

| Variable | Default | |
|---|---|---|
| `ARCHIVE_DIR` | `./data` | Filesystem archive root, used when no S3 bucket is set |
| `ARCHIVE_S3_BUCKET` | | Enables the S3-compatible archive (Cloudflare R2, Backblaze B2, MinIO) |
| `ARCHIVE_S3_ENDPOINT` | | e.g. `https://<account>.r2.cloudflarestorage.com`, `https://s3.eu-central-003.backblazeb2.com` |
| `ARCHIVE_S3_REGION` | `auto` | `auto` for R2; the region in the endpoint for B2 |
| `ARCHIVE_S3_ACCESS_KEY_ID`, `ARCHIVE_S3_SECRET_ACCESS_KEY` | | Credentials with write + list access to the bucket |
| `ARCHIVE_PREFIX` | `raw` | Key prefix |
| `INGEST_POLL_INTERVAL_MS` | `10000` | |
| `INGEST_STATS_INTERVAL_MS` | `60000` | |
| `INGEST_UPLOAD_TIMEOUT_MS` | `15000` | Limit for one archive request; it is then retried with backoff (1 s to 30 s) |
| `INGEST_SHUTDOWN_TIMEOUT_MS` | `50000` | Time to flush the buffer after SIGTERM; keep it below `maxShutdownDelaySeconds` in `render.yaml` |

**Node version and zet.hr's certificate:** the project needs Node ≥ 20; `.nvmrc` pins the major version used on Render (`nvm use` picks it up locally). zet.hr uses a Sectigo R46 root that Node 18's bundled CA list doesn't include, so fetches fail there with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`. If you're stuck on an old Node, point it at the macOS roots:

```bash
security find-certificate -a -p /System/Library/Keychains/SystemRootCertificates.keychain > ~/.macos-roots.pem
export NODE_EXTRA_CA_CERTS=~/.macos-roots.pem
```

## Deploying to Render

`render.yaml` is a [Render Blueprint](https://render.com/docs/blueprint-spec) with three services in Frankfurt:

- `zet-web` (web service): the live map, `/analytics` and `/api/vehicles`. Health check at `/healthz`.
- `zet-ingest` (background worker): `npm run ingest`, archiving to an S3-compatible bucket.
- `zet-nightly` (cron job, 05:30 UTC): `python -m analytics.nightly`, loads new static GTFS versions and processes every missing service day of the last 28, up to 4 per run, from the bucket back into it. Needs the `standard` plan (2 GB); a full weekday peaks at about 1 GB.

All three use the same `ARCHIVE_S3_*` variables. `zet-web` only reads (`derived/` and `gtfs/route_types.json`), so it can have a read-only token.

One-time setup:

1. Create a bucket (e.g. Cloudflare R2, EU jurisdiction) and an API token with object read + write on that bucket only.
2. Check the credentials locally before deploying:
   ```bash
   ARCHIVE_S3_BUCKET=... ARCHIVE_S3_ENDPOINT=... ARCHIVE_S3_ACCESS_KEY_ID=... ARCHIVE_S3_SECRET_ACCESS_KEY=... npm run ingest
   # in another shell, same env:
   npm run archive:inspect
   ```
3. In Render: **New → Blueprint**, pick this repo, and fill in the `ARCHIVE_S3_*` values it prompts for, for each service (they're `sync: false`, so never committed). Render only prompts when a Blueprint is first created: for a service or variable added later, set the values in that service's **Environment** tab. The endpoint is `https://<account>.r2.cloudflarestorage.com`, without the bucket name the R2 dashboard appends (both are accepted, but that's the form to use).
4. Watch the worker logs for `ingest worker starting` with the S3 archive and `archive reachable`, then a `stats` line every minute with `archived` > 0 and `writeErrors` 0.
5. After the first night, `zet-nightly`'s log ends with `done in … s` and `/analytics` lists the day. Days that failed are picked up again by the next runs. To catch up sooner, use **Trigger Run** on the cron job; to reprocess one day, run `python -m analytics.nightly --date YYYY-MM-DD` with the bucket's variables set.
6. Set up the alerts below.

### Alerts when data stops

Data that isn't recorded can't be recovered, so set up both:

- **Within minutes: an uptime monitor on `https://zet.metakermit.com/api/freshness`.** Any service that alerts on an HTTP error works; check every 5 minutes or so. The endpoint answers 200 while fresh data is being archived and 503 when the newest snapshot, or the feed data inside it, is more than 15 minutes old (`FRESHNESS_MAX_AGE_S`, in seconds). The JSON body says which, and when the last snapshot was taken. Don't use it as Render's health check: Render would restart the web service because of a dead feed. That's what `/healthz` is for.
- **The next morning: Render's failure notifications** (**Integrations → Notifications**, at least "Only failure notifications"). `zet-nightly` exits with status 1 when a day fails, or when nothing was archived for yesterday. Its last log lines list the days processed, failed, and without data. Older days without data are listed but don't fail the job.

Builds run `npm ci`, so `package-lock.json` must stay committed and in sync with `package.json`. On redeploy the worker gets SIGTERM and up to 60 s to flush buffered snapshots.

## Analytics (proof of concept)

Python jobs in `analytics/` turn the raw archive into per-segment time-loss statistics, and `/analytics` shows them on a map. Jobs and the web service read and write the same keys either in `data/` or, when `ARCHIVE_S3_BUCKET` is set, in the bucket: `raw/` (snapshots), `gtfs/<feed_version>/` (static GTFS) and `derived/<date>/` (Parquet + GeoJSON outputs; `summary.json` is written last and marks the day as done). Nothing reads `.env` by itself, neither the Python jobs nor the Node server and worker; export the variables (`set -a; . ./.env; set +a`) to run them against the bucket. The jobs then write to that bucket, so to only look at the dashboard with real data, use a read-only token and `npm run dev`.

```bash
PYTHON=python3.13 npm run analytics:setup   # once: creates .venv (tested with Python 3.13)
npm run analytics:static                    # download + load ZET static GTFS into data/gtfs/<feed_version>/
npm run analytics:process -- 2026-10-28     # process one service day into data/derived/2026-10-28/
npm run analytics:nightly                   # what the cron job runs: static GTFS update + missing days
npm run dev                                 # then open http://localhost:3000/analytics
```

`analytics:process` accepts `--min-samples N` (default 20), the number of traversals a segment needs before it gets a free-flow baseline. With only an hour or two of data, use something like `--min-samples 3`. Reprocessing a day replaces its output.

What it does, per service day (see PLAN.md for the reasoning):

1. Reads pings from the archive, drops stale (> 5 min old), duplicate, trip-less, cancelled-trip and out-of-area pings.
2. Projects each ping onto its trip's shape in EPSG:3765, searching only near the previous position (50 m back, up to 30 m/s forward), so loops work. The first ping of a trip, and any ping after 3 consecutive off-route pings (> 40 m), is anchored to the pass of the shape closest to where the schedule puts the vehicle.
3. Interpolates when each stop is passed; consecutive stops give stop-to-stop segment traversals.
4. Splits each traversal into dwell (stopped within 30 m of a stop), stopped elsewhere and running time. "Stopped" means moving slower than 1 m/s between pings.
5. Free-flow running time is the 15th percentile over the trailing 28 days of processed days. **Time lost = stopped elsewhere + max(0, running − free flow).**
6. Punctuality (passing time vs scheduled departure), delay growth per segment, headway CV per route and hour, vehicles in service per minute, km driven.

`/analytics` combines any range of up to 100 days, filtered by day type: weekday, Saturday, Sunday or Croatian public holiday (`analytics/holidays.json`; a holiday counts as one whatever day it falls on). The web service adds up the per-day outputs on request (`GET /api/analytics/range?from=&to=&types=`), so no extra files or backfill are needed, and the page shows averages per included day. It lists days that are missing or only partly recorded. If the range mixes `method_version`s, only the days using the most common one are included and the others are named; reprocess those to bring them in.

"Show" switches the page between stop-to-stop segments and [street pieces shared by lines](#street-pieces-shared-by-lines) (`&view=streets`), where one line can be picked (`&line=109`). Only days processed with street pieces can be shown that way; the page names the days it leaves out. Vehicles in service and data quality always cover all lines.

### Lane separation and traffic signals

`python -m analytics.osm` tags each static feed's segments from one saved copy of OpenStreetMap (`streets/<map_date>/osm.json.gz`). The nightly job does it once per feed version. The first time, it downloads [Geofabrik's Croatia extract](https://download.geofabrik.de/europe/croatia.html) (about 200 MB, needs that much temporary disk) and keeps the part around ZET's lines; a public Overpass server is the fallback. If neither can be reached it processes the day without tags and tries again the next night, and the log says what happened for each address. Days processed before their feed had its current tags or [street pieces](#street-pieces-shared-by-lines) are processed again by the next runs, oldest first, when no missing days need the turn (same 28-day window, up to 4 days per run in all). Use `--new-map` to pick up later map edits.

- **separated**: at least 80% of the segment (where known) is on track or road closed to cars.
- **mixed**: at least 80% is shared with cars. A road with no bus or tram lane mapped counts as shared.
- **reserved** ("Painted lane"): at least 80% has a tram or bus lane marked on a road shared with cars, as on Savska.
- **partial**: a segment that changes along the way.
- **unknown**: the map doesn't settle it for more than 30% of the segment, for example a track drawn beside a road whose width isn't mapped.

Tram tracks are drawn separately from the road in OpenStreetMap, so whether they run in the street follows from their distance to its centre line and its lane count. When these rules change (`TAG_RULES` in `osm.py`), the next nightly run tags every feed again from the saved map, and the days are redone like untagged ones.

To correct a segment by hand, add `segment_id,status,note` to `analytics/separation_overrides.csv` (the ID is `<from stop_id>><to stop_id>`) and reprocess.

Signals are counted once per junction (nodes within 50 m along the route), including signalled pedestrian crossings. Dwell with a signal at most 50 m ahead is also recorded as `dwell_signal_s`, because it could be a queue at the light. It stays in dwell and isn't counted as lost: `dwell_ambiguity` in `summary.json` gives the upper bound and a rough estimate per mode, to decide whether the split should change.

Lane and signal data © OpenStreetMap contributors, [ODbL](https://www.openstreetmap.org/copyright).

### Street pieces shared by lines

Stop-to-stop segments only combine lines that stop at the same two platforms. Street pieces of about 200 m combine all trams, or all buses, going the same way along a street. The nightly job makes them once per feed version (`python -m analytics.streets`) and then times every ride on them, next to the stop-to-stop figures. The dashboard doesn't show them yet.

1. Every ZET route shape is matched to one saved copy of OpenStreetMap's streets and tram tracks. Where ZET draws a shape as straight hops across blocks, the shortest way by street between the ends of each hop is used, and vehicles are followed along that.
2. The streets used are cut into pieces (`analytics/pieces.py`). Existing pieces never change: a new feed only adds pieces for streets no line used before. A new map (`python -m analytics.osm --new-map`) starts over, and past days then need reprocessing.
3. `derived/<date>/` gets `street_traversals.parquet` (one row per ride and piece), `streets.geojson` (hourly sums per piece, laid out like `segments.geojson`) and `street_lines.json` (the same sums per line). A ride over part of a piece counts as that part in `n`. There is no schedule per piece, so delay growth is 0. Free flow is the 15th percentile of the time per metre.

Files in `streets/<map_date>/`:

- `pieces.parquet`, `edges.parquet`, `shape_pieces-<feed>.parquet`, `redrawn-<feed>.parquet`, `pieces-<feed>.json`: the pieces, where they run, and which shapes were redrawn.

- `match-<feed>.json`: the share of route length that fits (matched within 15 m and connected to the stretch before it), per mode, plus the worst lines.
- `misses-<feed>.geojson`: the stretches that don't fit, with their lines, to look at on a map.
- `match-<feed>.parquet`: the way matched every 20 m along each shape.
- `osm.json.gz`: the saved map, shared with the lane tagging above. Later OpenStreetMap edits don't affect it.

## Data Source

The application uses the GTFS real-time feed from ZET:
- Feed URL: `https://www.zet.hr/gtfs-rt-protobuf`
- Protocol buffer definition: `proto/gtfs-realtime.proto`

## License

This project is open source and available under the MIT License. 