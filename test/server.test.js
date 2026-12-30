// Runs the real server against a fake ZET feed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ZagrebGTFSClient from '../src/index.js';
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

async function startServer(t, respond, { routeTypes, env } = {}) {
    let requests = 0;
    const upstream = createServer((req, res) => { requests++; respond(res); }).listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const dir = await mkdtemp(join(tmpdir(), 'zet-server-'));
    if (routeTypes) {
        await mkdir(join(dir, 'gtfs'));
        await writeFile(join(dir, 'gtfs/route_types.json'), JSON.stringify({ feed_version: '1', route_types: routeTypes }));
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
            return { url, requests: () => requests };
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
