# CLAUDE.md

Real-time map of Zagreb public transport (ZET trams and buses), being extended into an analytics tool that finds where vehicles lose time in traffic. **Read `PLAN.md` before any non-trivial work.** It holds the architecture, metrics, processing method and phases. Its "Current status" section lists what is built, known data gaps, decisions and next steps; keep it up to date in the same pull request as the work.

## Current code

- **Only the collector contacts ZET** (`https://www.zet.hr/gtfs-rt-protobuf`, `/gtfs-scheduled/latest`), and every request goes through `src/polite-feed.js` (named user agent, conditional requests, waits set by ZET's answers; README "How it asks"). ZET doesn't answer Render's addresses. Don't add code that fetches from ZET anywhere else.
- `collector/`: the production collector, a Cloudflare Worker with one Durable Object (`cf` CLI, `cloudflare.config.ts`). Polls on its alarm and writes to R2 through a binding: every new snapshot under `raw/`, the newest also at `live/latest.pb.gz`, ZET's static zip at `gtfs-static/latest.zip`. It imports `src/polite-feed.js`, `src/gtfs-rt.js` (dependency-free feed check) and `src/snapshot-key.js`, so those three must stay free of Node APIs.
- `src/index.js`: `ZagrebGTFSClient`. Decodes GTFS-RT with protobufjs using `proto/gtfs-realtime.proto` and flattens VehiclePositions to JSON. Non-vehicle entities are dropped.
- `server.js`: Express. `GET /api/vehicles` from the collector's newest snapshot in the archive, or straight from ZET when no bucket is configured (`src/live-feed.js`; `LIVE_FEED_SOURCE`), with a 5 s in-memory cache shared by all visitors (stale data served on error, `src/vehicles.js`), tram/bus from `gtfs/route_types.json`, `GET /api/freshness` for uptime monitors (`src/freshness.js`; 503 when archiving has stopped), plus static files from `public/`.
- `public/styles.css`: colours, type and the header shared by both pages, after the City of Zagreb visual identity (blue `#0072BC`; gold only for "stopped in traffic", green only for "at stops"). No build step. The live map has **no link to `/analytics`** on purpose: that page isn't publicly announced yet.
- `public/index.html` + `app.js`: vanilla Leaflet live map. Polls every 5 s; line-number markers with a pointer for the direction of travel (worked out from the last two positions, as the feed has no bearing), line search, tram/bus filter, a list of lines running now, a card for the chosen vehicle, locate-me control. Tram vs bus is the `type` field from the API. `public/vehicle-motion.js` glides markers between reported positions over 15 s, in straight lines, so a marker is drawn up to that far behind the newest report. On page load it starts from the `previous` position the API sends (`src/previous-positions.js`: from memory, or from `raw/` after a quiet spell).
- `worker/ingest.js`: the same collector as a Node process, for local use or a machine of one's own; not deployed. Archives via `src/archive.js` (filesystem by default, S3-compatible when `ARCHIVE_S3_*` is set). `scripts/inspect-archive.js` summarises a day, `scripts/fake-feed.js` stands in for ZET locally. See README for env vars.
- `analytics/` (Python, `.venv`): `store.py` reads/writes keys in `data/` or the R2 bucket (`ARCHIVE_S3_*`); `static_gtfs.py` loads versioned static GTFS (patterns, stop distances along shapes, stop-to-stop segments) into `gtfs/<feed_version>/`, from the collector's copy in the store; `process_day.py` turns one service day of raw archive into `derived/<date>/` (traversals, stop crossings, 15-min bins, `segments.geojson`, `summary.json`); `osm.py` tags segments with lane separation and signals from OpenStreetMap (hand corrections in `separation_overrides.csv`); `streets.py` matches route shapes to a saved OpenStreetMap network in `streets/<map_date>/` and `pieces.py` cuts it into ~200 m pieces shared by lines, which `process_day.py` also times (`streets.geojson`, `street_lines.json`; own version in `pieces.VERSION`); `street_sums.py` packs those per day into `street_sums.bin.gz`, which `src/street-sums.js` adds up for the web service (same format in both, checked by `test/fixtures/street_sums.bin.gz`); `nightly.py` is the Render cron entry point (static update, OSM tags, street pieces, then missing days of the last 28, each in its own process because of memory). Files in R2 instead of PostGIS for now.
- `public/analytics.html` + `analytics.js`: dashboard at `/analytics` (map with the worst ten numbered, details in a card instead of popups, time lost by hour, lanes comparison, lines table; one column on a phone; from/to picker in `date-range.js` + `.css`); `server.js` serves `derived/` from the archive with an in-memory cache. `src/analytics-range.js` combines several days on request (`/api/analytics/range`; `view=streets[&line=]` for street pieces); day types come from `analytics/holidays.json` via `src/day-types.js` and `analytics/day_types.py`, which must agree.
- `render.yaml`: Render Blueprint (web service, nightly cron job; Frankfurt; and `zet-previews`, a free static site that previews `public/` on pull requests, with `/api/*` forwarded to the deployed `zet-web`). When a page path is added to `server.js`, add it to the routes there too.
- Node ≥ 20 (`.nvmrc` pins the major), ESM (`"type": "module"`). `npm run dev` runs nodemon with the inspector.

## Direction (see PLAN.md)

- Hosting is on **Render** (moved from Vercel): web service and cron job (nightly processing), with the collector on **Cloudflare** and the raw archive and outputs in Cloudflare R2. Postgres + PostGIS is planned but doesn't exist yet.
- Don't rely on TimescaleDB community features (compression, continuous aggregates); Render doesn't offer them. Plain Postgres + PostGIS.
- The collector archives **every raw protobuf snapshot it fetches**; that archive is the source of truth.
- Processing jobs are Python (shapely, pandas, pyproj) and idempotent per service day. Derived rows carry `method_version`.
- Geometry in EPSG:3765 (HTRS96/TM, metres).
- Static GTFS loads are versioned per feed.

## Working locally

- Tests: `npm test`, and `npm run analytics:test` after `npm run analytics:setup`. Neither needs the network or a bucket. Both run on every pull request, which also builds the collector.
- `npm run dev` with nothing configured asks ZET directly, politely, while a map is open. `npm run fake-feed` replaces ZET for local work (`GTFS_REALTIME_URL=http://127.0.0.1:8790/gtfs-rt-protobuf`); `npm run collector:dev` uses it by default.
- Nothing loads `.env` by itself. Export it first: `set -a; . ./.env; set +a`.
- Without `ARCHIVE_S3_*` everything reads and writes `data/`. With it, the live map reads the collector's snapshot from the bucket, and `npm run ingest` and the analytics jobs write to the **production bucket**; use a read-only token unless that is intended.
- This repository is public. Keep credentials and private links out of it.

## Conventions

- Keep the live map working at every step; analytics are additive.
- Prefer small, reviewable PRs that follow the phases in PLAN.md.
- Times: store UTC; display Europe/Zagreb. GTFS service times can exceed 24:00.
