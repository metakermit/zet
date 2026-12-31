# Zagreb Public Transport Live Map

A real-time map application that displays the current positions of public transport vehicles (trams and buses) in Zagreb, Croatia. The application uses the GTFS (General Transit Feed Specification) real-time feed provided by ZET (Zagreb Electric Tram).

## Features

- Real-time vehicle tracking: a collector asks ZET for its feed every 15 seconds, and the browser polls this server every 5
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
- Where the live map's positions come from depends on what is configured (`LIVE_FEED_SOURCE=archive` or `direct` overrides it):
  - **Nothing configured**, as in a fresh checkout: the server asks ZET for the feed itself, by the same rules as the collector ([How it asks](#how-it-asks)): at most every 15 s (`FEED_INTERVAL_MS`), and only while a map is open. ZET has to answer your address; it doesn't answer some cloud hosts
  - **`ARCHIVE_S3_*` exported** (`set -a; . ./.env; set +a`): the server reads the collector's newest snapshot from the bucket and never contacts ZET. A read-only token is enough, and `/analytics` shows the real data too
  - **Without ZET at all**: `npm run fake-feed` serves a small moving feed on port 8790. Start the server with `GTFS_REALTIME_URL=http://127.0.0.1:8790/gtfs-rt-protobuf npm run dev`. Opening `http://127.0.0.1:8790/control?mode=429&retry-after=30` makes the fake feed misbehave (also `403`, `404`, `500`, `503`, `304`, `html`, `hang`; `ok` ends it)
- `/api/vehicles` shares one read between all visitors per `CACHE_TTL_MS` (default 5000) and serves the last positions when a read fails. Vehicles that haven't reported for 5 minutes are left out. A vehicle that moved since the snapshot before carries that position as `previous`, so the map can show it moving as soon as the page opens
- Tram or bus comes from the static GTFS (`gtfs/route_types.json`, written by `analytics:static` and the nightly job). Until that file exists, line numbers below 100 count as trams
- The map is centered on Zagreb with a zoom level suitable for viewing the entire city

## Tests

```bash
npm test                 # Node: archive, feed decoding, how ZET is asked, the server and the Node collector
npm run analytics:setup  # once: creates .venv with the job and test dependencies
npm run analytics:test   # Python: projection, stop crossings, time split
```

Neither suite needs the network, the ZET feed or a bucket. GitHub Actions runs both on every pull request and on `main`, with the Node version from `.nvmrc` and the Python version from `render.yaml`.

## Collector

Everything this project gets from ZET is fetched by one program, the collector, and stored in a bucket. The live map, the nightly job and the dashboard read the bucket; none of them contacts ZET.

| Key | Content |
|---|---|
| `raw/YYYY/MM/DD/HH/YYYYMMDDTHHMMSSZ.pb.gz` | Every new realtime snapshot as gzipped protobuf, named by UTC fetch time. The source of truth for all analytics |
| `live/latest.pb.gz` | A copy of the newest snapshot, which `/api/vehicles` serves |
| `gtfs-static/latest.zip`, `gtfs-static/latest.json` | ZET's static GTFS as last fetched, and when. The nightly job loads it from here |

### How it asks

The rules are in `src/polite-feed.js` and apply to every request this project sends to ZET:

- **One client, one request at a time**, which names itself: `User-Agent: zet-map-collector/1.0 (+https://github.com/metakermit/zet#data-source)`.
- **Every 15 seconds** for the realtime feed, which is 4 requests a minute. ZET publishes a new feed about every 10 seconds, so this records two snapshots out of three. The static GTFS is checked twice a day.
- **Conditional requests**: `If-None-Match` and `If-Modified-Since` from the last answer, so unchanged data costs ZET a 304 without a body. They carry `Cache-Control: max-age=0`, because `fetch` otherwise adds `no-cache` to them and ZET then sends the whole feed again.
- **It does what the answer says:**

| Answer | What the collector does |
|---|---|
| 200 with new data | Archives it and asks again after the interval |
| 304, or the same data again | Archives nothing. After 4 in a row the wait doubles, up to 2 minutes, until the feed moves again |
| 429 | Waits for `Retry-After` (without one: 1 minute, doubling up to 1 hour) and doubles its regular interval, up to 2 minutes. The interval comes back down by a third for every hour without another 429 |
| 5xx, no answer, a 200 that isn't a feed | Waits 30 s, then 1, 2, 4, 8 and 15 minutes. A longer `Retry-After` is honoured |
| 401, 403, 451, 404, 410 | Waits 15 minutes, doubling up to 6 hours |

A feed that stays unreachable gets about 100 requests a day this way. The fixed 10-second loop this replaces sent 8,640.

### Cloudflare Worker (production)

`collector/` is a Cloudflare Worker with one Durable Object, which polls on its own alarm and writes to the R2 bucket through a binding (no S3 credentials). There is exactly one of it, also during a deploy, and what it has learnt from ZET's answers (ETag, backoff, a slower pace after a 429) survives restarts. Snapshots that R2 doesn't take are kept in the object's storage, up to about an hour's worth, and uploaded later.

```bash
npm run collector:setup   # once: installs cf, Cloudflare's CLI, into collector/
cd collector
npx cf auth login         # once
npx cf deploy
```

Deploy again after changing `collector/` or the files it shares with the Node code (`src/polite-feed.js`, `src/gtfs-rt.js`, `src/snapshot-key.js`). It starts by itself within a few minutes; opening `https://zet-collector.<your subdomain>.workers.dev/status` starts it at once and shows what it is doing: the time and result of the last request, the next one, the pace, and the state of the static GTFS copy. Logs are under the Worker in the Cloudflare dashboard.

Settings are in `collector/cloudflare.config.ts`:

| Setting | Default | |
|---|---|---|
| `ARCHIVE` | bucket `zet` | The R2 bucket |
| `POLL_INTERVAL_S` | `15` | Seconds between requests for the realtime feed; values below 10 are raised to 10 |
| `USER_AGENT` | see above | Keep the link pointing at a page that says what this is and how to reach you |
| `COLLECTOR_ENABLED` | `true` | `false` stops all requests to ZET with the next deploy |
| `FEED_URL`, `STATIC_URL`, `ARCHIVE_PREFIX` | ZET's URLs, `raw` | |

At 15 seconds it runs 5,760 times a day and writes two objects per snapshot. Cloudflare's free plan allows 100,000 Durable Object requests a day but only 10 ms of CPU per run; if runs get cut off for CPU, it needs the paid Workers plan. In its first minutes in production (30 December 2026) a run took about 4 ms of CPU and 9 ms at most, so there is little room to spare.

To work on it locally, without ZET and without the real bucket:

```bash
npm run fake-feed         # one terminal
npm run collector:dev     # another; then open the /status URL it prints
```

`cf dev` uses the fake feed and a simulated bucket under `collector/.cloudflare/`.

### Node collector

`worker/ingest.js` does the same job as a plain Node process, by the same rules: `npm run ingest` (or `npm run ingest:dev`, which restarts on changes). Use it to fill a local `data/` folder, or on a machine of your own that ZET answers. It writes the same keys, so don't run it against a bucket the Cloudflare collector writes to. Uploads run separately from polling: while the archive is slow or unreachable, snapshots are buffered in memory and retried. A stats line is logged every minute.

```bash
npm run ingest          # writes to ./data/ by default
npm run archive:inspect # summary of today's (UTC) snapshots + decode of the latest
npm run archive:inspect -- 2026-10-28
```

With `data/live/latest.pb.gz` being written, `LIVE_FEED_SOURCE=archive npm run dev` serves the map from it, the way production does.

Configuration (environment variables), for the Node collector, the web server and the analytics jobs:

| Variable | Default | |
|---|---|---|
| `ARCHIVE_DIR` | `./data` | Filesystem archive root, used when no S3 bucket is set |
| `ARCHIVE_S3_BUCKET` | | Enables the S3-compatible archive (Cloudflare R2, Backblaze B2, MinIO) |
| `ARCHIVE_S3_ENDPOINT` | | e.g. `https://<account>.r2.cloudflarestorage.com`, `https://s3.eu-central-003.backblazeb2.com` |
| `ARCHIVE_S3_REGION` | `auto` | `auto` for R2; the region in the endpoint for B2 |
| `ARCHIVE_S3_ACCESS_KEY_ID`, `ARCHIVE_S3_SECRET_ACCESS_KEY` | | Credentials for the bucket |
| `ARCHIVE_PREFIX` | `raw` | Key prefix of the snapshots |
| `LIVE_FEED_SOURCE` | `archive` with a bucket, else `direct` | Web server: read the newest snapshot from the archive, or ask ZET |
| `GTFS_REALTIME_URL` | ZET's feed | Web server in `direct` mode, and the Node collector |
| `FEED_USER_AGENT` | see above | The same two |
| `FEED_INTERVAL_MS`, `FEED_TIMEOUT_MS` | `15000`, `8000` | Web server in `direct` mode |
| `INGEST_POLL_INTERVAL_MS`, `INGEST_FETCH_TIMEOUT_MS` | `15000`, `8000` | Node collector |
| `INGEST_STATS_INTERVAL_MS` | `60000` | |
| `INGEST_UPLOAD_TIMEOUT_MS` | `15000` | Limit for one archive request; it is then retried with backoff (1 s to 30 s) |
| `INGEST_SHUTDOWN_TIMEOUT_MS` | `50000` | Time to flush the buffer after SIGTERM |

**Node version and zet.hr's certificate:** the project needs Node ≥ 20; `.nvmrc` pins the major version used on Render (`nvm use` picks it up locally). zet.hr uses a Sectigo R46 root that Node 18's bundled CA list doesn't include, so fetches fail there with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`. If you're stuck on an old Node, point it at the macOS roots:

```bash
security find-certificate -a -p /System/Library/Keychains/SystemRootCertificates.keychain > ~/.macos-roots.pem
export NODE_EXTRA_CA_CERTS=~/.macos-roots.pem
```

## Deploying to Render

`render.yaml` is a [Render Blueprint](https://render.com/docs/blueprint-spec) with two services in Frankfurt and a static site for [pull request previews](#pull-request-previews). None of them contacts ZET, which doesn't answer Render's addresses; the [collector](#collector) on Cloudflare fills the bucket they read.

- `zet-web` (web service): the live map, `/analytics` and `/api/vehicles`. Health check at `/healthz`.
- `zet-nightly` (cron job, 05:30 UTC): `python -m analytics.nightly`, loads new static GTFS versions and processes every missing service day of the last 28, up to 4 per run, from the bucket back into it. Needs the `standard` plan (2 GB); a full weekday peaks at about 1 GB.

`zet-web` and `zet-nightly` use the same `ARCHIVE_S3_*` variables. `zet-web` only reads (`live/`, `derived/` and `gtfs/route_types.json`), so it can have a read-only token.

One-time setup:

1. Create a bucket (e.g. Cloudflare R2, EU jurisdiction) and an API token with object read + write on that bucket only.
2. Deploy the collector ([Cloudflare Worker](#cloudflare-worker-production)) and wait until its `/status` shows snapshots.
3. Check the credentials locally before deploying:
   ```bash
   ARCHIVE_S3_BUCKET=... ARCHIVE_S3_ENDPOINT=... ARCHIVE_S3_ACCESS_KEY_ID=... ARCHIVE_S3_SECRET_ACCESS_KEY=... npm run archive:inspect
   ```
4. In Render: **New → Blueprint**, pick this repo, and fill in the `ARCHIVE_S3_*` values it prompts for, for each service (they're `sync: false`, so never committed). Render only prompts when a Blueprint is first created: for a service or variable added later, set the values in that service's **Environment** tab. The endpoint is `https://<account>.r2.cloudflarestorage.com`, without the bucket name the R2 dashboard appends (both are accepted, but that's the form to use).
5. After the first night, `zet-nightly`'s log ends with `done in … s` and `/analytics` lists the day. Days that failed are picked up again by the next runs. To catch up sooner, use **Trigger Run** on the cron job; to reprocess one day, run `python -m analytics.nightly --date YYYY-MM-DD` with the bucket's variables set.
6. Set up the alerts below.

Removing a service from `render.yaml` doesn't delete it on Render. The former `zet-ingest` background worker has to be suspended or deleted by hand.

### Pull request previews

Render builds a preview of `public/` for every pull request that changes it, and GitHub shows the link as a deployment on the pull request. New commits update the preview, and it is removed when the pull request is closed. Put `[skip preview]` in the title to go without.

Previews come from `zet-previews`, a free static site with no credentials. It forwards `/api/*` to the deployed `zet-web`, so a preview shows real data but runs the API from `main`. To try an API change, run the server locally.

Don't turn on previews for `zet-web` itself: they copy its bucket credentials to code that hasn't been merged, and are billed like the service.

### Alerts when data stops

Data that isn't recorded can't be recovered, so set up both:

- **Within minutes: an uptime monitor on `https://zet.metakermit.com/api/freshness`.** Any service that alerts on an HTTP error works; check every 5 minutes or so. The endpoint answers 200 while fresh data is being archived and 503 when the newest snapshot, or the feed data inside it, is more than 15 minutes old (`FRESHNESS_MAX_AGE_S`, in seconds). The JSON body says which, and when the last snapshot was taken. Don't use it as Render's health check: Render would restart the web service because of a dead feed. That's what `/healthz` is for.
- **The next morning: Render's failure notifications** (**Integrations → Notifications**, at least "Only failure notifications"). `zet-nightly` exits with status 1 when a day fails, or when nothing was archived for yesterday. Its last log lines list the days processed, failed, and without data. Older days without data are listed but don't fail the job.

The freshness check says that data stopped, and the collector's `/status` says why: the last answer it got from ZET and when it will ask again.

Builds run `npm ci`, so `package-lock.json` must stay committed and in sync with `package.json`.

## Analytics (proof of concept)

Python jobs in `analytics/` turn the raw archive into per-segment time-loss statistics, and `/analytics` shows them on a map. Jobs and the web service read and write the same keys either in `data/` or, when `ARCHIVE_S3_BUCKET` is set, in the bucket: `raw/` (snapshots), `gtfs/<feed_version>/` (static GTFS) and `derived/<date>/` (Parquet + GeoJSON outputs; `summary.json` is written last and marks the day as done). Nothing reads `.env` by itself, neither the Python jobs nor the Node server and worker; export the variables (`set -a; . ./.env; set +a`) to run them against the bucket. The jobs then write to that bucket, so to only look at the dashboard with real data, use a read-only token and `npm run dev`.

```bash
PYTHON=python3.13 npm run analytics:setup   # once: creates .venv (tested with Python 3.13)
npm run analytics:static                    # load ZET's static GTFS into data/gtfs/<feed_version>/ (the collector's copy if the store has one, else a download)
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

`/analytics` combines any range of up to 100 days, chosen in one calendar that crosses out days without data (`public/date-range.js`), and filtered by day type: weekday, Saturday, Sunday or Croatian public holiday (`analytics/holidays.json`; a holiday counts as one whatever day it falls on). The web service adds up the per-day outputs on request (`GET /api/analytics/range?from=&to=&types=`), so no extra files or backfill are needed, and the page shows averages per included day. It lists days that are missing or only partly recorded. If the range mixes `method_version`s, only the days using the most common one are included and the others are named; reprocess those to bring them in.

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

Stop-to-stop segments only combine lines that stop at the same two platforms. Street pieces of about 200 m combine all trams, or all buses, going the same way along a street. The nightly job makes them once per feed version (`python -m analytics.streets`) and then times every ride on them, next to the stop-to-stop figures.

1. Every ZET route shape is matched to one saved copy of OpenStreetMap's streets and tram tracks. Where ZET draws a shape as straight hops across blocks, the shortest way by street between the ends of each hop is used, and vehicles are followed along that.
2. The streets used are cut into pieces (`analytics/pieces.py`). Existing pieces never change: a new feed only adds pieces for streets no line used before. A new map (`python -m analytics.osm --new-map`) starts over, and past days then need reprocessing.
3. `derived/<date>/` gets `street_traversals.parquet` (one row per ride and piece), `streets.geojson` (hourly sums per piece, laid out like `segments.geojson`) and `street_lines.json` (the same sums per line). A ride over part of a piece counts as that part in `n`. There is no schedule per piece, so delay growth is 0. Free flow is the 15th percentile of the time per metre.
4. `street_sums.bin.gz` holds the same hourly sums per piece and line in a compact form (`analytics/street_sums.py`), so that the web service can add up weeks quickly; `streets/<map_date>/pieces.geojson` has the geometry and names. The nightly job converts days that lack the file from their existing results. If any day in a range lacks it, the web service falls back to the GeoJSON, which is slower.

Files in `streets/<map_date>/`:

- `pieces.parquet`, `edges.parquet`, `shape_pieces-<feed>.parquet`, `redrawn-<feed>.parquet`, `pieces-<feed>.json`: the pieces, where they run, and which shapes were redrawn.

- `match-<feed>.json`: the share of route length that fits (matched within 15 m and connected to the stretch before it), per mode, plus the worst lines.
- `misses-<feed>.geojson`: the stretches that don't fit, with their lines, to look at on a map.
- `match-<feed>.parquet`: the way matched every 20 m along each shape.
- `osm.json.gz`: the saved map, shared with the lane tagging above. Later OpenStreetMap edits don't affect it.

## Data Source

Vehicle positions and timetables are ZET's published GTFS data:
- Realtime feed: `https://www.zet.hr/gtfs-rt-protobuf` (protocol buffer definition: `proto/gtfs-realtime.proto`)
- Static GTFS: `https://www.zet.hr/gtfs-scheduled/latest`

Requests with the user agent `zet-map-collector` come from this project. It is a single client that asks for the realtime feed every 15 seconds and for the static feed twice a day, uses conditional requests, and waits when told to; [How it asks](#how-it-asks) has the details. If you look after ZET's systems and would like it to ask differently, or less often, please [open an issue](https://github.com/metakermit/zet/issues).

## License

This project is open source and available under the MIT License. 