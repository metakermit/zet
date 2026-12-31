import express from 'express';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import os from 'os';
import ZagrebGTFSClient from './src/index.js';
import { createArchive, isNotFound } from './src/archive.js';
import { loadRange, MAX_RANGE_DAYS } from './src/analytics-range.js';
import { DAY_TYPES, isDate } from './src/day-types.js';
import { checkFreshness } from './src/freshness.js';
import { archiveFeed, directFeed, liveFeedSource, ZET_FEED_URL } from './src/live-feed.js';
import { feedConfig } from './src/polite-feed.js';
import { earlierInArchive, withPrevious } from './src/previous-positions.js';
import { createCachedLoader, createRouteTypes, dropStale, vehicleType } from './src/vehicles.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const port = process.env.PORT || 3000;

// Initialize GTFS client
const client = new ZagrebGTFSClient();
await client.initialize();

// Render health check; never touches the feed.
app.get('/healthz', (req, res) => res.send('ok'));

// Serve static files from the public directory
app.use(express.static(join(__dirname, 'public')));

// Everything the collector and the nightly Python job write: the newest snapshot under
// live/, analytics outputs under derived/<YYYY-MM-DD>/. In the R2 bucket when
// ARCHIVE_S3_* is set, else in data/.
const archive = createArchive();

// The live map's positions: the collector's newest snapshot, or (for development
// without a bucket) ZET itself. See src/live-feed.js.
const feedSource = liveFeedSource();
const decodeVehicles = (bytes) => client.decodeVehicles(bytes);
const loadVehicles = feedSource === 'archive'
    ? archiveFeed(archive, decodeVehicles)
    : directFeed(process.env.GTFS_REALTIME_URL || ZET_FEED_URL, decodeVehicles, {
        config: feedConfig({
            intervalMs: process.env.FEED_INTERVAL_MS && parseInt(process.env.FEED_INTERVAL_MS, 10),
            timeoutMs: process.env.FEED_TIMEOUT_MS && parseInt(process.env.FEED_TIMEOUT_MS, 10),
            userAgent: process.env.FEED_USER_AGENT,
        }),
    });
console.log(`live feed: ${feedSource === 'archive' ? `newest snapshot in ${archive.description}` : `direct from ${process.env.GTFS_REALTIME_URL || ZET_FEED_URL}`}`);

// Visitors share one read per CACHE_TTL_MS; if it fails they get the last positions.
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_MS || '5000', 10);
const getVehicles = createCachedLoader(withPrevious(loadVehicles, feedSource === 'archive'
    ? { findEarlier: earlierInArchive(archive, decodeVehicles, { prefix: process.env.ARCHIVE_PREFIX || 'raw' }) }
    : {}), CACHE_TTL_MS);
let vehiclesFailure = null;

app.get('/api/vehicles', async (req, res) => {
    try {
        const vehicles = dropStale(await getVehicles());
        const types = routeTypes.current();
        vehiclesFailure = null;
        res.json(vehicles.map((v) => ({ ...v, type: vehicleType(v.trip.routeId, types) })));
    } catch (error) {
        // Once per cause, not once per visitor per poll.
        if (vehiclesFailure !== error.message) console.error('vehicle positions unavailable:', error.message);
        vehiclesFailure = error.message;
        res.status(502).json({ error: 'Failed to fetch vehicle positions' });
    }
});

// Render sets RENDER=true; its disk is empty and ephemeral, so the map and analytics only work from the bucket.
const analyticsMisconfigured = process.env.RENDER && !process.env.ARCHIVE_S3_BUCKET;
console.log(`analytics storage: ${archive.description}`);
if (analyticsMisconfigured) console.error('ERROR ARCHIVE_S3_* not set on this service: the map and /analytics have no data');
const ANALYTICS_TTL_MS = parseInt(process.env.ANALYTICS_CACHE_TTL_MS || '600000', 10);
// Load once at startup so that the first visitor already gets real vehicle types.
const routeTypes = createRouteTypes(archive, ANALYTICS_TTL_MS);
routeTypes.current();
const ANALYTICS_MAX_BYTES = 100e6; // a range is 3 to 15 MB, and the service has 512 MB in all
const analyticsCache = new Map(); // key -> { at, value }; Map order doubles as LRU order

async function cached(key, load) {
    const hit = analyticsCache.get(key);
    if (hit && Date.now() - hit.at < ANALYTICS_TTL_MS) {
        analyticsCache.delete(key);
        analyticsCache.set(key, hit);
        return hit.value;
    }
    const value = await load();
    analyticsCache.set(key, { at: Date.now(), value });
    // Drop the least recently used, but always keep the newest.
    let bytes = 0;
    for (const [k, entry] of [...analyticsCache].reverse()) {
        bytes += entry.value.byteLength ?? 0;
        if (bytes > ANALYTICS_MAX_BYTES && k !== key) analyticsCache.delete(k);
    }
    return value;
}

// Processed days, newest first. A day is listed once its summary exists; the job writes it last.
const processedDays = () => cached('days', async () => {
    const keys = await archive.list('derived/');
    return keys
        .map((k) => k.match(/^derived\/(\d{4}-\d{2}-\d{2})\/summary\.json$/)?.[1])
        .filter(Boolean)
        .sort()
        .reverse();
});

app.get('/api/analytics/days', async (req, res) => {
    if (analyticsMisconfigured) return res.status(503).json({ error: 'analytics storage not configured' });
    try {
        const days = await processedDays();
        res.set('Cache-Control', 'public, max-age=300').json(days);
    } catch (error) {
        // Listing an existing bucket never 404s, so any error here is configuration or an outage, not "no days".
        console.error('analytics days failed:', error.message);
        res.status(502).json({ error: 'analytics storage unavailable' });
    }
});

// Ranges are combined one at a time, to bound memory; identical requests share one load.
const rangesLoading = new Map();
let rangeQueue = Promise.resolve();

function rangeBody({ from, to, types, view, line }) {
    const key = `range/${from}/${to}/${types.join(',')}/${view}/${line ?? ''}`;
    if (!rangesLoading.has(key)) {
        const load = rangeQueue.then(() => cached(key, async () => Buffer.from(JSON.stringify(await loadRange({
            from, to, types, view, line,
            available: await processedDays(),
            getJson: async (k) => JSON.parse(await archive.get(k)),
            get: (k) => archive.get(k),
        })))));
        rangeQueue = load.catch(() => {});
        rangesLoading.set(key, load.finally(() => rangesLoading.delete(key)));
    }
    return rangesLoading.get(key);
}

// Several days combined: ?from=YYYY-MM-DD&to=YYYY-MM-DD[&types=weekday,saturday,sunday,holiday]
// [&view=segments|streets[&line=<line number>, with streets only]]
app.get('/api/analytics/range', async (req, res) => {
    if (analyticsMisconfigured) return res.status(503).json({ error: 'analytics storage not configured' });
    const { from, to, view = 'segments', line = null } = req.query;
    const asked = String(req.query.types ?? DAY_TYPES.join(',')).split(',');
    const types = DAY_TYPES.filter((t) => asked.includes(t)); // canonical order, so the cache key is too
    if (!isDate(String(from)) || !isDate(String(to)) || from > to) return res.status(400).json({ error: 'from and to must be dates, from first' });
    if (types.length !== asked.length) return res.status(400).json({ error: `types must be from ${DAY_TYPES.join(', ')}` });
    if ((Date.parse(to) - Date.parse(from)) / 86400000 >= MAX_RANGE_DAYS) return res.status(400).json({ error: `at most ${MAX_RANGE_DAYS} days` });
    if (!['segments', 'streets'].includes(view)) return res.status(400).json({ error: 'view must be segments or streets' });
    if (line !== null && (view !== 'streets' || !/^\w{1,6}$/.test(line))) return res.status(400).json({ error: 'line needs view=streets and a line number' });
    try {
        const body = await rangeBody({ from, to, types, view, line });
        res.set('Cache-Control', 'public, max-age=300').type('json').send(body);
    } catch (error) {
        console.error(`analytics range ${from}..${to} failed:`, error.message);
        res.status(502).json({ error: 'analytics storage unavailable' });
    }
});

app.get('/api/analytics/:day/:file(summary.json|segments.geojson)', async (req, res) => {
    const { day, file } = req.params;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).end();
    try {
        const body = await cached(`${day}/${file}`, () => archive.get(`derived/${day}/${file}`));
        // res.send sets an ETag and answers conditional requests with 304.
        res.set('Cache-Control', 'public, max-age=300').type(file.endsWith('.geojson') ? 'application/geo+json' : 'json').send(body);
    } catch (error) {
        if (isNotFound(error)) return res.status(404).json({ error: 'not processed' });
        console.error(`analytics ${day}/${file} failed:`, error.message);
        res.status(502).json({ error: 'analytics storage unavailable' });
    }
});

// For an uptime monitor: 503 when the archive has stopped getting fresh data.
// Separate from /healthz, or Render would restart the web service over a dead feed.
const FRESHNESS_MAX_AGE_S = parseInt(process.env.FRESHNESS_MAX_AGE_S || '900', 10);
const FRESHNESS_CACHE_MS = 60000;
let freshness = { at: 0, promise: null };

app.get('/api/freshness', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (analyticsMisconfigured) return res.status(503).json({ ok: false, reason: 'archive storage not configured' });
    if (Date.now() - freshness.at > FRESHNESS_CACHE_MS) {
        // Cache the promise, errors included, so requests can't pile up on the bucket.
        freshness = {
            at: Date.now(),
            promise: checkFreshness(archive, client.FeedMessage, {
                prefix: process.env.ARCHIVE_PREFIX || 'raw',
                maxAgeS: FRESHNESS_MAX_AGE_S,
            }).catch((error) => {
                console.error('freshness check failed:', error.message);
                return { ok: false, reason: 'archive storage unavailable' };
            }),
        };
    }
    const status = await freshness.promise;
    res.status(status.ok ? 200 : 503).json(status);
});

app.get('/analytics', (req, res) => {
    res.sendFile(join(__dirname, 'public', 'analytics.html'));
});

// Handle all other routes by serving index.html
app.get('*', (req, res) => {
    res.sendFile(join(__dirname, 'public', 'index.html'));
});

// Express only uses error handlers registered after the routes.
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status || 500; // e.g. 400 for a malformed URL
    if (status >= 500) console.error(`${req.method} ${req.url} failed:`, err);
    res.status(status).json({ error: status >= 500 ? 'Internal server error' : 'Bad request' });
});

// Function to get local network IP address
function getLocalIP() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return 'localhost';
}

const server = app.listen(port, '0.0.0.0', () => {
    const { port } = server.address();
    console.log(`Server running at http://localhost:${port}`);
    if (process.env.NODE_ENV !== 'production') {
        const localIP = getLocalIP();
        console.log(`Server accessible on network at http://${localIP}:${port}`);
        console.log('Debugger is available. To start debugging:');
        console.log('1. Open Chrome DevTools');
        console.log('2. Click the Node.js icon or visit chrome://inspect');
        console.log('3. Click "Open dedicated DevTools for Node"');
    }
});

export default app; 