# CLAUDE.md

Real-time map of Zagreb public transport (ZET trams and buses), being extended into an analytics tool that finds where vehicles lose time in traffic. **Read `PLAN.md` before any non-trivial work.** It holds the architecture, metrics, processing method and phases. Its "Current status" section lists what is built, known data gaps, decisions and next steps; keep it up to date in the same pull request as the work.

## Current code

- `src/index.js`: `ZagrebGTFSClient`. Fetches the ZET GTFS-RT protobuf (`https://www.zet.hr/gtfs-rt-protobuf`), decodes it with protobufjs using `proto/gtfs-realtime.proto`, and flattens VehiclePositions to JSON. Non-vehicle entities are dropped.
- `server.js`: Express. `GET /api/vehicles` with a 10 s in-memory cache shared by all visitors (stale data served on error, `src/vehicles.js`), tram/bus from `gtfs/route_types.json`, `GET /api/freshness` for uptime monitors (`src/freshness.js`; 503 when archiving has stopped), plus static files from `public/`.
- `public/app.js`: vanilla Leaflet map. Polls every 5 s, emoji markers with route labels, locate-me control. Tram vs bus is the `type` field from the API.
- `worker/ingest.js`: ingest worker. Archives every new raw snapshot (gzipped) via `src/archive.js` (filesystem by default, S3-compatible when `ARCHIVE_S3_*` is set). `scripts/inspect-archive.js` summarises a day. See README for env vars.
- `analytics/` (Python, `.venv`): `store.py` reads/writes keys in `data/` or the R2 bucket (`ARCHIVE_S3_*`); `static_gtfs.py` loads versioned static GTFS (patterns, stop distances along shapes, stop-to-stop segments) into `gtfs/<feed_version>/`; `process_day.py` turns one service day of raw archive into `derived/<date>/` (traversals, stop crossings, 15-min bins, `segments.geojson`, `summary.json`); `osm.py` tags segments with lane separation and signals from OpenStreetMap (hand corrections in `separation_overrides.csv`); `streets.py` matches route shapes to a saved OpenStreetMap network in `streets/<map_date>/` and `pieces.py` cuts it into ~200 m pieces shared by lines, which `process_day.py` also times (`streets.geojson`, `street_lines.json`; own version in `pieces.VERSION`); `nightly.py` is the Render cron entry point (static update, OSM tags, street pieces, then missing days of the last 28, each in its own process because of memory). Files in R2 instead of PostGIS for now.
- `public/analytics.html` + `analytics.js`: dashboard at `/analytics`; `server.js` serves `derived/` from the archive with an in-memory cache. `src/analytics-range.js` combines several days on request (`/api/analytics/range`; `view=streets[&line=]` for street pieces); day types come from `analytics/holidays.json` via `src/day-types.js` and `analytics/day_types.py`, which must agree.
- `render.yaml`: Render Blueprint (web service, ingest worker, nightly cron job; Frankfurt).
- Node ≥ 20 (`.nvmrc` pins the major), ESM (`"type": "module"`). `npm run dev` runs nodemon with the inspector.

## Direction (see PLAN.md)

- Hosting is on **Render** (moved from Vercel): web service, background worker (ingest) and cron job (nightly processing), with the raw archive and outputs in Cloudflare R2. Postgres + PostGIS is planned but doesn't exist yet.
- Don't rely on TimescaleDB community features (compression, continuous aggregates); Render doesn't offer them. Plain Postgres + PostGIS.
- The ingest worker archives **every raw protobuf snapshot**; that archive is the source of truth.
- Processing jobs are Python (shapely, pandas, pyproj) and idempotent per service day. Derived rows carry `method_version`.
- Geometry in EPSG:3765 (HTRS96/TM, metres).
- Static GTFS loads are versioned per feed.

## Working locally

- Tests: `npm test`, and `npm run analytics:test` after `npm run analytics:setup`. Neither needs the network or a bucket. Both run on every pull request.
- Nothing loads `.env` by itself. Export it first: `set -a; . ./.env; set +a`.
- Without `ARCHIVE_S3_*` everything reads and writes `data/`. With it, `npm run ingest` and the analytics jobs write to the **production bucket**; use a read-only token unless that is intended.
- This repository is public. Keep credentials and private links out of it.

## Conventions

- Keep the live map working at every step; analytics are additive.
- Prefer small, reviewable PRs that follow the phases in PLAN.md.
- Times: store UTC; display Europe/Zagreb. GTFS service times can exceed 24:00.
