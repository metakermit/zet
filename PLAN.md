# ZET analytics — plan

Extend the live map into an analytical tool. It continuously records where ZET trams and buses are and measures **where and when they lose time**, so we can argue which parts of the city need traffic reorganised (for example physically separating trams or buses from cars).

Most of this file describes the target design. [Current status](#current-status-2026-12-30) says what exists, what is missing and what comes next.

## Goal and core metric

Raw speed and punctuality don't justify a bus lane by themselves. A slow segment can come from passengers boarding, traffic lights or congestion. So every segment traversal is split into causes:

- **Dwell**: time stopped within ~30 m of a stop (boarding, which lanes won't fix).
- **Stopped elsewhere**: time stopped away from stops (lights or traffic, the clearest sign of interference).
- **Running time**: what's left.

**Excess delay** = running time − free-flow time for that segment, clipped at 0. Free-flow time is the 15th percentile of running time over a rolling 4 weeks, with a minimum sample size. Summed over trips, this gives **vehicle-hours lost per segment per hour of the week**, the main ranking metric.

To argue for separation we also need a counterfactual. Each segment is tagged with whether the vehicle is physically separated or runs in mixed traffic (from OSM, checked by hand where unclear), plus its traffic-signal count (OSM `highway=traffic_signals`). Then "mixed-traffic segments lose X min/day versus comparable separated ones" is a direct argument.

Other tracked metrics:

- Vehicles in service per minute, trams and buses apart
- km driven
- Punctuality against the static schedule
- **Delay growth per segment** (delay at exit stop − delay at entry stop): pins lateness on the segment where it builds up
- **Headway regularity** (coefficient of variation of gaps between vehicles) for frequent tram lines, where riders don't use the timetable

## Architecture

This is the target. Today the jobs write files to R2 and the web service reads them from there; there is no Postgres yet.

```
ZET GTFS-RT feed ──► collector (Cloudflare) ──► raw .pb archive + newest snapshot (R2) ──► live map
ZET static GTFS ──►        │                            │
                           ▼                            ▼
              OSM ──► segment loader ──► nightly processing jobs ──► Postgres + PostGIS ──► dashboard
```

Only the collector talks to ZET. Everything else reads what it wrote to the bucket.

### Hosting: Render, with the collector on Cloudflare

Vercel can't run an always-on process. Background options there are time-limited functions (default 300 s), and Hobby cron runs only once a day. Render runs the web service and the processing; the collector moved to Cloudflare on 2026-12-30, because ZET stopped answering Render's addresses (see [Current status](#current-status-2026-12-30)):

| Component | Where | Notes |
|---|---|---|
| Live map + dashboard + API | Render web service | The existing Express app |
| Collector | Cloudflare Worker + Durable Object | Polls ZET on the object's alarm; writes to R2 through a binding |
| Pull request previews | Render static site (free) | `public/` only, with the deployed API |
| Nightly processing | Render cron job | Billed per minute while it runs |
| Database | Render Postgres | PostGIS enabled; not created yet |
| Raw archive | Cloudflare R2 | Render has no object storage |

Render's part runs in Frankfurt; the Durable Object is placed in eastern Europe.

**TimescaleDB:** Render offers it without the community-licensed features, which as far as we know includes compression and continuous aggregates. **We don't depend on Timescale.** Raw pings live in the archive, and aggregates are computed by our own nightly jobs, so plain Postgres + PostGIS is enough.

The web service serves the collector's newest snapshot, so ZET is polled from a single place instead of per visitor.

### Collector

- One loop, no task queue, and exactly one instance. It is the only code that contacts ZET, and it follows `src/polite-feed.js`: a named client, conditional requests, waits set by ZET's answers (README, "How it asks").
- Poll the GTFS-RT feed every 15 s. ZET publishes about every 10 s, so this keeps two snapshots out of three and costs ZET 4 requests a minute. `POLL_INTERVAL_S` in `collector/cloudflare.config.ts` changes it; 10 would record every snapshot. See the open question below.
- Write every new raw protobuf snapshot to object storage (`raw/YYYY/MM/DD/HH/<ts>.pb.gz`). **This is the source of truth.** The method will change, and only raw data lets us recompute history. Volume is a few GB per month compressed.
- Also write the newest snapshot to `live/latest.pb.gz` for the live map, and ZET's static GTFS zip to `gtfs-static/` for the nightly job.
- Optionally also insert decoded positions into Postgres for fast access to recent data.
- **Keep this running above all.** Every day without it is data we can't get back.

### Static GTFS + segment loader

- Load ZET's static GTFS (`routes`, `trips`, `stops`, `stop_times`, `shapes`), from the collector's copy in the bucket, **versioned per feed**, so realtime `tripId`s are matched against the schedule that was valid at the time.
- Store shapes in HTRS96/TM (**EPSG:3765**) so distances are in metres.
- Two segment models:
  - **stop-to-stop**: aligns with the schedule, used for punctuality
  - **fixed pieces of street, about 200 m**: localises problems and combines all trams, or all buses, going the same way along a street. Pieces are cut from one saved copy of the OpenStreetMap network that ZET's shapes are matched to (`analytics/streets.py`), so they stay the same across feeds. The nightly job times rides on them; the dashboard doesn't show them yet. See [the steps](#combining-lines-that-share-a-street).
- Tag segments with separation status and signal count from OSM.
- `routes.txt` `route_type` decides tram or bus in the live map (done; line numbers below 100 are only a fallback).

### Nightly processing jobs (per service day, 05:30 UTC the next morning)

Write these in Python (shapely, pandas, pyproj). The per-vehicle walk is stateful and too slow as PostGIS round-trips per ping. Keep PostGIS for loading shapes and for dashboard queries.

1. **Clean.** Deduplicate on `(vehicle_id, vehicle.timestamp)`, not poll time. Drop pings with no `tripId`, but count them as a coverage metric. Drop depot and out-of-city pings.
2. **Project onto the trip's shape.** Use linear referencing (equivalent to `ST_LineLocatePoint(shape, pt) * ST_Length(shape)`); no HMM map-matching needed for v1.
   - Loops and turnarounds: only search near the last known position, from ~50 m behind to the farthest plausible distance since. Discard pings that move backwards along the route.
   - Detours: offset > ~40 m from the shape → flag the trip, don't force the match.
3. **Interpolate boundary crossings.** For consecutive pings (d₁,t₁) and (d₂,t₂), boundary *b* is crossed at t₁ + (b−d₁)/(d₂−d₁)·(t₂−t₁). Traversal time = exit − entry. Store the ping gap as a quality flag and exclude traversals with gaps > ~60 s from fine-grained statistics.
4. **Split each traversal** into dwell, stopped elsewhere and running time (see above).
5. **Compute** free-flow baseline and excess delay.
6. **Punctuality.** Stops projected onto shapes give stop crossing times; compare with `stop_times`. GTFS times can exceed 24:00 and are measured relative to noon − 12 h, so DST days need care. Compute delay growth per segment and headway regularity.
7. **Aggregate.** Segment × 15-min bin × day type; vehicles in service per minute; km driven.

**Engineering rules**

- Jobs are idempotent per service day: delete and re-insert.
- Every derived row carries `method_version`, so changing the method means re-running instead of migrating.
- Validate before trusting: segment times summed along a trip ≈ trip duration; known slow spots from experience should stand out.

### Dashboard

Built into the existing app: MapLibre / deck.gl with segments coloured by vehicle-hours lost, a time-of-day slider, and per-segment drill-down (travel-time distribution, dwell vs stopped vs running, punctuality). Also a ranked **top 20 segments by lost hours** list, which is the most persuasive single view.

## Phases

1. **Move to Render and start archiving.** Web service plus ingest worker writing raw `.pb` to R2/B2. Urgent: data starts accumulating from here.
2. **Static GTFS + segment model.** Versioned loads, both segment types, OSM separation and signal tags.
3. **Processing jobs.** Prototype steps 1–3 against a day or two of archive first; projection on looping routes is the riskiest part. Then dwell split, baselines, punctuality, aggregates.
4. **Dashboard.**

## Open questions

- ~~Actual refresh rate of the ZET GTFS-RT feed, and whether it carries TripUpdates~~: first measurement (2026-10-28, evening) shows the header timestamp advancing every ~11–12 s, and each vehicle's own timestamp every ~11 s (median; p90 21 s). The feed carries TripUpdates (~480, mostly 1–2 stop_time_updates each) alongside VehiclePositions (~300). Snapshots are ~21 KB gzipped, so ~4–5 GB/month. Confirm over a full day from the ingest stats.
- ~~Whether realtime `tripId`s match static GTFS~~: 289/289 matched feed 000397, and pings carry `start_date`. Keep watching across feed changes.
- **How often to ask for the feed.** Since 2026-12-30 the collector asks every 15 s instead of 10, to stay well inside what ZET tolerates after the block. Pings are therefore 11 to 22 s apart instead of about 11, which makes the dwell/stopped/running split coarser (each interval between pings is one category) and differs from the days recorded before. Check the effect on the first days, and ask ZET what rate they are happy with; if 10 s is fine, set `POLL_INTERVAL_S` back.
- How often ZET publishes new static GTFS. So far: 000397 published 2026-10-21, 000398 valid from 2026-11-09, 000399 from 2026-12-09, 000400 loaded 2026-12-19 (the URL is `https://www.zet.hr/gtfs-scheduled/latest`).
- ~~Whether `occupancyStatus` is ever populated~~: not populated, nor are `speed`, `bearing`, `currentStatus`, `congestionLevel` or vehicle labels. Stopped time has to be inferred from movement.
- Static GTFS has no `shape_dist_traveled`; stop positions along shapes are computed (median offset 0.6 m; one stop at 0,0 and ~20 more than 60 m off, flagged on segments).
- About 7% of pings are > 40 m from their trip's shape. About half are near trip ends (layovers, next trip already assigned); the rest are concentrated on tram lines 1, 3, 5, 6, 13 (possibly a diversion). Worth checking per line over a full day.
- Definition of time lost: the proof of concept counts **stopped elsewhere + excess running**, since waiting at a red light or in a queue is the clearest interference and isn't part of running time. The plan above defines excess delay on running time only; settle which one the dashboard ranks by.

## Current status (2026-12-30)

Update this section when something here changes; it is where to look before picking up work.

**Running on Render:** the web service and the nightly job, with the archive and all outputs in R2. **Running on Cloudflare:** the collector, since 2026-12-30 17:35 UTC. It replaced the Render ingest worker after five days without recording (below). Phase 1 is done. Phases 2 to 4 work end to end on files, without Postgres: versioned static loads, stop-to-stop segments, the dwell/stopped/running split, free-flow baseline, punctuality, headway CV, 15-minute bins, OpenStreetMap lane and signal tags, and a Leaflet dashboard with date ranges and day types, by stop-to-stop segment or by street piece with lines combined.

**Pull request previews** ([#24](https://github.com/metakermit/zet/issues/24)): `zet-previews` in `render.yaml`, running since 2026-12-31.

**Not built:** Postgres + PostGIS tables, and 15-minute resolution in the dashboard (it shows hours; the bins are computed).

**Dashboard filters:** every figure and chart follows them or says in its title what it covers. The lines table follows the hours from sums per line and hour in `summary.json` (`line_hours` in `process_day.py`), but not the lanes.

**Frontend:** both pages follow the City of Zagreb visual identity (`public/styles.css`) and work on a phone. The live map doesn't link to `/analytics`, which isn't publicly announced yet; add the link in `public/index.html` when it is. Open points: permission to show the City of Zagreb and ZET logos, and the font (Archivo stands in for the city's EXAT, which needs a licence). The design also had a destination, next stops and lateness for each vehicle, and a search by stop; these need the timetable joined to the live feed (`/api/vehicles` has only line, trip, position and time), so they aren't built. Vehicles glide in a straight line between two reported positions; following the route's shape round corners would need the shapes in the web service.

### Known data gaps

The R2 archive starts on 2026-11-13 at 12:38 UTC. Earlier recordings exist only in a local `data/raw`.

| Service days | State |
|---|---|
| 13 Nov | Partial: recording started at 12:38 UTC |
| 25 Dec | Partial: mostly missing 16:00–18:00 UTC, and nothing after 20:23 UTC |
| 26–29 Dec | No data. This can't be recovered |
| 30 Dec | Partial: recording resumed at 17:35 UTC |

- Whenever recording is down, `/api/freshness` answers 503, the live map is empty and `zet-nightly` exits with status 1 because yesterday has no data. All three are expected.
- From 30 December 17:35 UTC, snapshots are 15 s apart instead of 10 (see the open question on how often to ask).
- ZET answers 429 to the Cloudflare collector too, and the collector slows down as designed. Snapshots were 20 to 30 s apart on 30 December 19:42 to 21:42 UTC, and 53 to 120 s apart on 31 December from 06:15 UTC (still 107 s at 09:28 UTC). Dwell and stop times from those hours are much coarser. Rides with a gap over 60 s aren't counted, which left out nearly all of them on 31 December from about 07:00 to 12:00 Zagreb time, so time lost there is far too low. The dashboard warns about hours in which fewer than half were counted (`traversals_by_hour` in `summary.json`).
- 8–11, 14 and 15 December were processed late, on 30 December, after runs had been killed for running out of memory. The job now runs each step in its own process.
- 2 to 25 December all have current lane and signal tags and street pieces, since 30 December. Earlier days have neither.
- Days processed before trams and buses were counted apart show only the total in the vehicle count graph, and those processed before lines were measured by the hour show whole days in the lines table. The nightly job reprocesses those within its look-back when it has room.
- The nightly job looks back 28 days. Process an older missing day with `python -m analytics.nightly --date YYYY-MM-DD`.

### ZET stopped answering Render (25 December)

Since 2026-12-25 20:23 UTC every connection from Render to zet.hr times out, for the ingest worker, the web service and the nightly static download alike; the feed answers from elsewhere. In the two days before, the worker had got a few HTTP 429s, and on 25 December half an hour of HTTP 500s, and it kept asking every 10 s through all of it and through five days of the block. Whether the block is aimed at this project or at Render's shared addresses isn't known.

What changed in response (2026-12-30):

- **One collector, on Cloudflare** (`collector/`), where a test on 30 December got answers from both of ZET's URLs. The web service and the nightly job no longer contact ZET; they read `live/latest.pb.gz` and `gtfs-static/latest.zip` from the bucket.
- **It asks politely** (`src/polite-feed.js`): named user agent with a link, conditional requests, 15 s instead of 10, `Retry-After` honoured, a lasting slower pace after a 429, exponential backoff from errors, and hours between tries when refused.
- `zet-ingest` is gone from `render.yaml`. `worker/ingest.js` stays as a Node collector for local use or a machine of one's own, by the same rules.

Done on 30 December: the collector is deployed (first snapshot 17:35:46 UTC, static zip copied), and `zet-ingest` on Render is suspended (last request 17:33:05 UTC). The suspended service still exists and can be deleted.

To do:

1. Write to ZET: say what the project does and how often it asks, and ask whether that is fine. Cloudflare's addresses are shared too, so the same block can happen there.
2. Watch the collector's CPU time on Cloudflare's free plan (10 ms per run). The first runs took about 4 ms, 9 ms at most, and none was cut off. Move to the paid Workers plan if that changes.
3. Check the first recorded days at 15 s against earlier ones (open question above).

### Static feeds seen

- 000398 (from 2026-11-09): about 5% of trips, all on tram lines 2/4/5/6/9/12/14/17, have no `shape_id` (likely diversions), and shape 330_4 has one point. Those trips are skipped and counted as `no_shape`.
- 000399 starts on 9 December, but vehicles already used its trip IDs on 8 December. The feed is therefore chosen from the recorded trip IDs, not from its dates.
- 000400 was loaded on 19 December and is used by the last recorded days.

### Combining lines that share a street

Goal: more rides per time interval, by combining all trams, or all buses, going the same way along a street. On 17 December about a third of segment length ran alongside another segment of the same mode and direction; combining would give a median of 2.3 times as many rides there for trams and 3 times for buses.

Decided: cut pieces of about 200 m from a saved copy of the OpenStreetMap network. ZET's shapes still decide where each line goes, and OpenStreetMap's own line routes aren't used. The stop-to-stop view stays.

1. **Match every ZET shape to the network** (`analytics/streets.py`): done, first run on 2026-12-30. Review the fit before changing the processing.

   | Feed | Tram length that fits | Bus length that fits | Bus breaks |
   |---|---|---|---|
   | 000398 | 99.97% | 99.6% | 47 |
   | 000399 | 99.96% | 99.4% | 87 |
   | 000400 | 99.95% | 97.6% | 496 |

   The drop in 000400 comes mostly from bus lines 142, 290 and 137, which ZET now draws partly as straight hops across blocks; the smaller misses before it (295, 307, 308, 270) are mostly drawn that way too. Such stretches follow the shortest way by street instead (`misses-<feed>.geojson` lists them).
2. Cut the pieces, with IDs that stay the same across feeds (`analytics/pieces.py`): built. Pieces last as long as the saved map.
3. Time rides at the piece boundaries in the nightly job: done on 2026-12-30 (peak 1.4 GB of 2 GB while cutting the pieces, 1.2 GB afterwards). About 7,500 pieces cover 99.7% of the route length; 40% of the bus pieces and 90% of the tram pieces are shared by lines. On 23 December:
   - Median rides per day, by street length: tram 171 per stop-to-stop segment, 200 per piece; bus 22 and 27.
   - Time lost comes out about 30% higher than stop to stop (1,247 against 952 vehicle-hours; 28 to 39% on the days so far). Pieces cover 10% more vehicle time, and most of the rest is probably that slow and fast stretches no longer cancel out within a segment. Don't compare totals between the views.
   - On redrawn shapes 13% of positions are off route, against 10% overall. For lines 142, 290 and 137 one shape goes round the same streets several times (142: 52 km drawn over about 10 km of streets), so it is often unclear which lap a bus is on; only about half of line 142's distance is timed. Together they are under 1% of the distance driven, so this is left as it is.
   - Unnamed streets made `streets.geojson` invalid JSON. Fixed in `streets-2`; the outputs now refuse `NaN`.
4. Add a "Stop to stop / Streets" switch and a line filter to the dashboard: done, and checked on the live site with real data on 2026-12-31. Stop to stop is still the default. Four weeks took 19 s to load, and again for each line picked, with the web service peaking at about 270 MB. The compact files (`analytics/street_sums.py`) are there to shorten that; measure it again once the nightly job has written them. After that, `street_lines.json` and the hourly sums in `streets.geojson` are only a fallback and could go. Stop-to-stop ranges still add up GeoJSON.
5. Reprocess past days from the raw archive: done on 2026-12-30 for 2 to 25 December. 13 November to 1 December fall outside the nightly job's look-back and have stop-to-stop figures only (`python -m analytics.nightly --date YYYY-MM-DD` adds the rest). The nightly job does this by itself for days in its 28-day window that lack current pieces, oldest first so that free-flow baselines build up, up to 4 per run.

### Lane tags and dwell at signals

- Check the tags against known streets before using the separated vs mixed comparison as evidence. Corrections go in `analytics/separation_overrides.csv`.
- Decide whether dwell just before a signal should count as lost time. On 11, 14 and 15 December about half of tram dwell was within 50 m before a signal (upper bound), and the rough estimate of queueing was about a quarter. For buses it was about 10% and 6%. Changing the split needs a new `METHOD_VERSION`.

### Design

A first mockup of a new home page and analytics page exists, for desktop and phone, kept outside the repository. It is a draft awaiting feedback, and none of it is implemented. Its look: tram blue `#0A4A9E`, line numbers as tiles, orange for lost time, Barlow type. All its figures are sample data.
