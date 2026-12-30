// A stand-in for ZET's feeds, for developing without sending ZET a single request.
//
//   npm run fake-feed            # http://127.0.0.1:8790
//
//   /gtfs-rt-protobuf            a small feed that changes every 10 s, with ETag and 304 like ZET's
//   /gtfs-scheduled/latest       the newest static zip under data/gtfs/, if there is one
//   /control?mode=429&retry-after=30    make the feed answer like that from now on
//   /control?mode=ok                    back to normal
//
// Modes: ok, 304 (frozen feed), 429, 403, 404, 500, 503, html (an error page with 200), hang.
// Point things at it with GTFS_REALTIME_URL=http://127.0.0.1:8790/gtfs-rt-protobuf;
// the Cloudflare collector's `cf dev` does that by itself.

import { createServer } from 'http';
import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import ZagrebGTFSClient from '../src/index.js';

const PORT = parseInt(process.env.FAKE_FEED_PORT || '8790', 10);
const PERIOD_S = parseInt(process.env.FAKE_FEED_PERIOD_S || '10', 10);
const DATA_DIR = process.env.ARCHIVE_DIR || join(process.cwd(), 'data');

const client = new ZagrebGTFSClient();
await client.initialize();

// Trams 6 and 11 and bus 268, going round in circles near Trg bana Jelačića.
const VEHICLES = [
    { id: '2301', routeId: '6', tripId: '0_1_601_6_10001', lat: 45.8131, lon: 15.9775, radius: 0.004 },
    { id: '2278', routeId: '11', tripId: '0_1_1101_11_10007', lat: 45.8129, lon: 15.9930, radius: 0.006 },
    { id: '541', routeId: '268', tripId: '0_1_26801_268_10002', lat: 45.8009, lon: 15.9795, radius: 0.008 },
];

function feedAt(timestamp) {
    const startDate = new Date(timestamp * 1000).toISOString().slice(0, 10).replaceAll('-', '');
    const entity = VEHICLES.map((v, i) => {
        const angle = (timestamp / 600) * 2 * Math.PI + i;
        return {
            id: `v${v.id}`,
            vehicle: {
                trip: { tripId: v.tripId, routeId: v.routeId, startDate },
                vehicle: { id: v.id },
                position: { latitude: v.lat + v.radius * Math.sin(angle), longitude: v.lon + v.radius * 1.4 * Math.cos(angle) },
                timestamp: timestamp - 3,
            },
        };
    });
    const message = client.FeedMessage.fromObject({ header: { gtfsRealtimeVersion: '2.0', timestamp }, entity });
    return Buffer.from(client.FeedMessage.encode(message).finish());
}

async function staticZip() {
    try {
        const versions = (await readdir(join(DATA_DIR, 'gtfs'), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
        for (const version of versions.reverse()) {
            try {
                return { version, body: await readFile(join(DATA_DIR, 'gtfs', version, 'source.zip')) };
            } catch { /* a version without its zip; try an older one */ }
        }
    } catch { /* no data/gtfs */ }
    return null;
}

let mode = 'ok';
let retryAfter = null;
let frozenAt = null;
let requests = 0;

const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const log = (what) => console.log(`${new Date().toISOString()} ${req.method} ${url.pathname} -> ${what}  [${req.headers['user-agent'] || 'no user-agent'}${req.headers['if-none-match'] ? ', conditional' : ''}]`);

    if (url.pathname === '/control') {
        mode = url.searchParams.get('mode') || 'ok';
        retryAfter = url.searchParams.get('retry-after');
        frozenAt = mode === '304' ? Math.floor(Date.now() / 1000 / PERIOD_S) * PERIOD_S : null;
        res.end(`feed mode: ${mode}${retryAfter ? `, Retry-After: ${retryAfter}` : ''}\n`);
        return;
    }

    if (url.pathname === '/gtfs-scheduled/latest') {
        const zip = await staticZip();
        if (!zip) {
            log('404 (no data/gtfs/<version>/source.zip)');
            res.writeHead(404).end();
            return;
        }
        const etag = `W/"${zip.version}-${zip.body.length}"`;
        if (req.headers['if-none-match'] === etag) {
            log('304');
            res.writeHead(304, { ETag: etag }).end();
            return;
        }
        log(`200, feed ${zip.version}, ${zip.body.length} bytes`);
        res.writeHead(200, { 'Content-Type': 'application/zip', ETag: etag, 'Content-Length': zip.body.length }).end(zip.body);
        return;
    }

    if (url.pathname !== '/gtfs-rt-protobuf') {
        res.writeHead(404).end();
        return;
    }

    requests++;
    const headers = retryAfter ? { 'Retry-After': retryAfter } : {};
    if (mode === 'hang') {
        log('(no answer)');
        return;
    }
    if (mode === 'html') {
        log('200 with an error page');
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><body>Maintenance</body></html>');
        return;
    }
    if (/^[45]\d\d$/.test(mode)) {
        log(`${mode}${retryAfter ? `, Retry-After: ${retryAfter}` : ''}`);
        res.writeHead(Number(mode), headers).end(`HTTP ${mode}\n`);
        return;
    }

    // Like ZET: a new feed every PERIOD_S, a weak ETag, and 304 for a matching If-None-Match,
    // but not when the request says "Cache-Control: no-cache".
    const timestamp = frozenAt ?? Math.floor(Date.now() / 1000 / PERIOD_S) * PERIOD_S;
    const body = feedAt(timestamp);
    const etag = `W/"${body.length.toString(16)}-${timestamp.toString(16)}"`;
    const common = { ETag: etag, 'Last-Modified': new Date(timestamp * 1000).toUTCString(), 'Cache-Control': 'public, max-age=0' };
    if (req.headers['if-none-match'] === etag && !/no-cache/.test(req.headers['cache-control'] || '')) {
        log('304');
        res.writeHead(304, common).end();
        return;
    }
    log(`200, feed of ${new Date(timestamp * 1000).toISOString().slice(11, 19)}`);
    res.writeHead(200, { ...common, 'Content-Type': 'application/x-protobuf', 'Content-Length': body.length }).end(body);
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(`fake ZET feed at http://127.0.0.1:${PORT}/gtfs-rt-protobuf (new data every ${PERIOD_S} s)`);
    console.log(`change its behaviour with http://127.0.0.1:${PORT}/control?mode=429&retry-after=30`);
});

process.on('SIGINT', () => {
    console.log(`\n${requests} feed request(s) served`);
    process.exit(0);
});
