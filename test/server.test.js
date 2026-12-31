// Runs the real server against a fake ZET feed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ZagrebGTFSClient from '../src/index.js';
import { snapshotKey } from '../src/snapshot-key.js';
import { encodeFeed, FEED } from './feed.js';

const client = new ZagrebGTFSClient();
await client.initialize();

const nowS = Math.floor(Date.now() / 1000);
const [tram, , bus] = FEED.entity;
const at = (entity, timestamp, id = entity.id) => ({ ...entity, id, vehicle: { ...entity.vehicle, timestamp } });
const feed = encodeFeed(client.FeedMessage, {
    header: { ...FEED.header, timestamp: nowS },
    entity: [at(tram, nowS - 5), at(bus, nowS - 5), at(bus, nowS - 3600, 'ghost')],
});

async function startServer(t, respond, { routeTypes, latest, env } = {}) {
    let requests = 0;
    const headers = [];
    const upstream = createServer((req, res) => { requests++; headers.push(req.headers); respond(res); }).listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const dir = await mkdtemp(join(tmpdir(), 'zet-server-'));
    if (routeTypes) {
        await mkdir(join(dir, 'gtfs'));
        await writeFile(join(dir, 'gtfs/route_types.json'), JSON.stringify({ feed_version: '1', route_types: routeTypes }));
    }
    if (latest) {
        await mkdir(join(dir, 'live'));
        await writeFile(join(dir, 'live/latest.pb.gz'), gzipSync(latest));
    }
    const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
        env: {
            PATH: process.env.PATH, PORT: '0', ARCHIVE_DIR: dir,
            GTFS_REALTIME_URL: `http://127.0.0.1:${upstream.address().port}/`, ...env,
        },
        stdio: ['ignore', 'pipe', 'ignore'],
    });
    t.after(async () => {
        child.kill();
        upstream.closeAllConnections();
        upstream.close();
        await rm(dir, { recursive: true, force: true });
    });
    let output = '';
    for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
        output += chunk;
        const url = output.match(/running at (http:\/\/localhost:\d+)/)?.[1];
        if (url) {
            child.stdout.resume();
            return { url, dir, headers, requests: () => requests };
        }
    }
    throw new Error(`server did not start:\n${output}`);
}

test('simultaneous visitors cause one feed request; ghosts are left out', async (t) => {
    const server = await startServer(t, (res) => setTimeout(() => res.end(feed), 100));
    const bodies = await Promise.all(Array.from({ length: 5 }, async () => (await fetch(`${server.url}/api/vehicles`)).json()));
    assert.equal(server.requests(), 1);
    for (const body of bodies) assert.deepEqual(body.map((v) => [v.id, v.type]), [['v1', 'tram'], ['v2', 'bus']]);
});

test('the feed is asked politely: named client, conditional requests, no faster than the interval', async (t) => {
    const server = await startServer(t, (res) => res.setHeader('ETag', '"v1"').end(feed), { env: { CACHE_TTL_MS: '0', FEED_INTERVAL_MS: '300' } });
    const get = () => fetch(`${server.url}/api/vehicles`).then((r) => r.json());
    assert.equal((await get()).length, 2);
    assert.equal((await get()).length, 2);
    assert.equal(server.requests(), 1);
    assert.match(server.headers[0]['user-agent'], /^zet-map-collector\/\d/);
    assert.equal(server.headers[0]['if-none-match'], undefined);
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal((await get()).length, 2);
    assert.equal(server.requests(), 2);
    assert.equal(server.headers[1]['if-none-match'], '"v1"');
});

test('with LIVE_FEED_SOURCE=archive the map shows the collector\'s newest snapshot and ZET is never asked', async (t) => {
    const server = await startServer(t, (res) => res.end(feed), { latest: feed, env: { LIVE_FEED_SOURCE: 'archive', CACHE_TTL_MS: '0' } });
    const get = () => fetch(`${server.url}/api/vehicles`);
    assert.deepEqual((await (await get()).json()).map((v) => [v.id, v.type]), [['v1', 'tram'], ['v2', 'bus']]);

    // The collector replaces the snapshot; the next read has it.
    const next = encodeFeed(client.FeedMessage, { header: { ...FEED.header, timestamp: nowS }, entity: [at(tram, nowS - 1)] });
    await writeFile(join(server.dir, 'live/latest.pb.gz'), gzipSync(next));
    assert.deepEqual((await (await get()).json()).map((v) => v.id), ['v1']);
    assert.equal(server.requests(), 0);
});

test('the first visitor gets each vehicle\'s previous position from the archive', async (t) => {
    const server = await startServer(t, (res) => res.end(feed), { latest: feed, env: { LIVE_FEED_SOURCE: 'archive' } });
    const moved = { ...tram.vehicle, position: { latitude: 45.8125, longitude: 15.977 }, timestamp: nowS - 20 };
    const earlier = encodeFeed(client.FeedMessage, { header: FEED.header, entity: [{ id: 'v1', vehicle: moved }, at(bus, nowS - 20)] });
    for (const [body, seconds] of [[earlier, 18], [feed, 3]]) {
        const path = join(server.dir, snapshotKey(new Date((nowS - seconds) * 1000)));
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, gzipSync(body));
    }
    const vehicles = await (await fetch(`${server.url}/api/vehicles`)).json();
    assert.ok(Math.abs(vehicles[0].previous.latitude - 45.8125) < 1e-5);
    assert.equal(vehicles[1].previous, undefined); // the bus stood still
});

test('with LIVE_FEED_SOURCE=archive and no snapshot the map gets an error, still without asking ZET', async (t) => {
    const server = await startServer(t, (res) => res.end(feed), { env: { LIVE_FEED_SOURCE: 'archive' } });
    assert.equal((await fetch(`${server.url}/api/vehicles`)).status, 502);
    assert.equal(server.requests(), 0);
});

test('static GTFS route types win over the line number', async (t) => {
    const server = await startServer(t, (res) => res.end(feed), { routeTypes: { 6: 3, 268: 0 } });
    const body = await (await fetch(`${server.url}/api/vehicles`)).json();
    assert.deepEqual(body.map((v) => v.type), ['bus', 'tram']);
});

test('a feed that never answers times out', async (t) => {
    const server = await startServer(t, () => {}, { env: { FEED_TIMEOUT_MS: '200' } });
    const response = await fetch(`${server.url}/api/vehicles`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 502);
});

test('pages and errors', async (t) => {
    const server = await startServer(t, (res) => res.end(feed));
    const get = (path) => fetch(server.url + path);
    assert.equal(await (await get('/healthz')).text(), 'ok');
    assert.match(await (await get('/')).text(), /id="map"/);
    assert.equal((await get('/analytics')).status, 200);
    assert.deepEqual(await (await get('/api/analytics/days')).json(), []);
    assert.equal((await get('/api/analytics/2026-01-01/summary.json')).status, 404);
    const range = (query) => get(`/api/analytics/range?from=2026-01-01&to=2026-01-02${query}`);
    assert.deepEqual((await (await range('&view=streets&line=109')).json()).segments.features, []);
    for (const query of ['&view=roads', '&line=6', '&view=streets&line=..%2Fx', '&view=streets&line=6&line=7']) {
        assert.equal((await range(query)).status, 400, query);
    }
    const malformed = await get('/api/analytics/%E0%A4%A/summary.json');
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: 'Bad request' });
    assert.equal(server.requests(), 0);
});
