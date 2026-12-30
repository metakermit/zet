import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import ZagrebGTFSClient from '../src/index.js';
import { readFeedHeader } from '../src/gtfs-rt.js';
import {
    DEFAULT_USER_AGENT, feedConfig, initialState, parseRetryAfter, plan, politePoll, pollFeed, requestHeaders,
} from '../src/polite-feed.js';
import { encodeFeed, FEED, TIMESTAMP } from './feed.js';

const client = new ZagrebGTFSClient();
await client.initialize();
const feedBytes = encodeFeed(client.FeedMessage);

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const config = feedConfig({ jitter: 0 });
const T0 = Date.parse('2026-12-30T12:00:00Z');

// The waits after the same kind of answer, n times in a row.
function waits(kind, n, extra = {}, cfg = config) {
    let state = initialState();
    const out = [];
    for (let i = 0; i < n; i++) {
        const planned = plan(state, { kind, status: null, error: null, retryAfterMs: null, fetchedAt: T0, ...extra }, cfg, { now: T0 });
        state = planned.state;
        out.push(planned.delayMs / SECOND);
    }
    return { out, state };
}

test('the feed header is read without protobufjs', () => {
    assert.deepEqual(readFeedHeader(feedBytes), { version: '2.0', timestamp: TIMESTAMP, entities: FEED.entity.length });
    const bare = encodeFeed(client.FeedMessage, { header: { gtfsRealtimeVersion: '2.0' } });
    assert.deepEqual(readFeedHeader(bare), { version: '2.0', timestamp: 0, entities: 0 });
});

test('things that are not a feed are told apart from one', () => {
    for (const body of ['', '<html>maintenance</html>', '{"error":"busy"}', 'Too many requests', '\n']) {
        assert.throws(() => readFeedHeader(Buffer.from(body)), /not a GTFS-RT feed/, JSON.stringify(body));
    }
    assert.throws(() => readFeedHeader(feedBytes.subarray(0, feedBytes.length - 3)), /not a GTFS-RT feed/);
});

test('requests say who asks, and carry the validators of the last answer', () => {
    assert.match(DEFAULT_USER_AGENT, /^\S+\/\d+\.\d+ \(\+https:\/\/\S+\)$/);
    assert.deepEqual(requestHeaders(initialState(), config), {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.1',
    });
    const headers = requestHeaders({ ...initialState(), etag: 'W/"1"', lastModified: 'Wed, 30 Dec 2026 16:41:36 GMT' }, config);
    assert.equal(headers['If-None-Match'], 'W/"1"');
    assert.equal(headers['If-Modified-Since'], 'Wed, 30 Dec 2026 16:41:36 GMT');
    assert.equal(headers['Cache-Control'], 'max-age=0');
});

test('Retry-After as seconds and as a date', () => {
    assert.equal(parseRetryAfter('120'), 120 * SECOND);
    assert.equal(parseRetryAfter('Wed, 30 Dec 2026 12:05:00 GMT', T0), 5 * MINUTE);
    assert.equal(parseRetryAfter('Wed, 30 Dec 2026 11:00:00 GMT', T0), 0);
    assert.equal(parseRetryAfter(null), null);
    assert.equal(parseRetryAfter('soon'), null);
});

test('new data keeps the configured interval', () => {
    const result = { kind: 'new', fetchedAt: T0, feed: { timestamp: 5 }, fingerprint: 'abc', validators: { etag: 'W/"2"', lastModified: null } };
    const { state, delayMs } = plan({ ...initialState(), failures: 3, unchanged: 9 }, result, config, { now: T0 });
    assert.equal(delayMs, 15 * SECOND);
    assert.deepEqual([state.failures, state.unchanged, state.etag, state.fingerprint, state.feedTimestamp], [0, 0, 'W/"2"', 'abc', 5]);
});

test('a feed that stands still is asked less and less often', () => {
    assert.deepEqual(waits('unchanged', 14).out, [15, 15, 15, 30, 30, 30, 30, 60, 60, 60, 60, 120, 120, 120]);
});

test('errors back off from twice the interval to 15 minutes', () => {
    assert.deepEqual(waits('error', 8).out, [30, 60, 120, 240, 480, 900, 900, 900]);
});

test('a blocked or missing feed is asked a few times a day', () => {
    assert.deepEqual(waits('refused', 7).out.map((s) => s / 60), [15, 30, 60, 120, 240, 360, 360]);
    assert.deepEqual(waits('missing', 2).out.map((s) => s / 60), [15, 30]);
});

test('429: wait as told, then keep a slower pace that recovers by the hour', () => {
    let { state, delayMs } = plan(initialState(), { kind: 'throttled', status: 429, retryAfterMs: 40 * SECOND, fetchedAt: T0 }, config, { now: T0 });
    assert.equal(delayMs, 40 * SECOND);
    assert.equal(state.paceMs, 30 * SECOND);

    // Without Retry-After: a minute, then two, ...; the pace doubles again, up to two minutes.
    ({ state, delayMs } = plan(state, { kind: 'throttled', status: 429, retryAfterMs: null, fetchedAt: T0 }, config, { now: T0 }));
    assert.equal(delayMs, 2 * MINUTE);
    assert.equal(state.paceMs, MINUTE);
    assert.equal(waits('throttled', 12).state.paceMs, 2 * MINUTE);
    assert.equal(waits('throttled', 12).out.at(-1), 3600);

    // Answers at the slower pace; one step faster per clean hour.
    const ok = { kind: 'new', fetchedAt: T0, feed: { timestamp: 1 }, fingerprint: 'x', validators: {} };
    ({ state, delayMs } = plan(state, ok, config, { now: T0 + 59 * MINUTE }));
    assert.equal(delayMs, MINUTE);
    ({ state, delayMs } = plan(state, ok, config, { now: T0 + HOUR }));
    assert.equal(delayMs, 40 * SECOND);
    ({ state } = plan(state, ok, config, { now: T0 + 2 * HOUR }));
    ({ state, delayMs } = plan(state, ok, config, { now: T0 + 3 * HOUR }));
    assert.equal(delayMs, 17778); // 60 s, 40 s, 26.7 s, 17.8 s, then the configured 15 s
    ({ state, delayMs } = plan(state, ok, config, { now: T0 + 4 * HOUR }));
    assert.deepEqual([delayMs, state.paceMs], [15 * SECOND, 0]);
});

test('Retry-After on an error is honoured, up to a day', () => {
    const at = (retryAfterMs) => plan(initialState(), { kind: 'error', status: 503, retryAfterMs, fetchedAt: T0 }, config, { now: T0 }).delayMs;
    assert.equal(at(10 * MINUTE), 10 * MINUTE);
    assert.equal(at(5 * SECOND), 30 * SECOND);
    assert.equal(at(72 * HOUR), 24 * HOUR);
});

test('backoff waits are jittered', () => {
    const cfg = feedConfig();
    const delay = (r) => plan(initialState(), { kind: 'error', retryAfterMs: null, fetchedAt: T0 }, cfg, { now: T0, random: () => r }).delayMs;
    assert.deepEqual([delay(0), delay(0.5), delay(1)], [27 * SECOND, 30 * SECOND, 33 * SECOND]);
});

// A stand-in for ZET that answers conditional requests like it does: 304 for a matching
// ETag, unless the request says "Cache-Control: no-cache", which fetch() adds by itself
// to conditional requests that don't set Cache-Control.
async function fakeZet(t) {
    const seen = [];
    const zet = { seen, respond: null, etag: 'W/"11e38-1a2c7d41a80"', body: feedBytes };
    const server = createServer((req, res) => {
        seen.push(req.headers);
        if (zet.respond) return zet.respond(req, res);
        const fresh = req.headers['if-none-match'] === zet.etag && !/no-cache/.test(req.headers['cache-control'] || '');
        if (fresh) return res.writeHead(304).end();
        res.writeHead(200, { ETag: zet.etag, 'Last-Modified': 'Wed, 30 Dec 2026 16:41:36 GMT', 'Content-Type': 'application/x-protobuf' });
        res.end(zet.body);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    zet.url = `http://127.0.0.1:${server.address().port}/gtfs-rt-protobuf`;
    return zet;
}

test('against a server: 200, then 304 for the same feed, then the next feed', async (t) => {
    const zet = await fakeZet(t);
    let { result, state } = await politePoll(zet.url, initialState(), config);
    assert.equal(result.kind, 'new');
    assert.deepEqual(Buffer.from(result.bytes), feedBytes);
    assert.deepEqual(result.feed, { version: '2.0', timestamp: TIMESTAMP, entities: 3 });
    assert.equal(zet.seen[0]['user-agent'], DEFAULT_USER_AGENT);
    assert.match(zet.seen[0].accept, /application\/x-protobuf/);
    assert.match(zet.seen[0]['accept-encoding'], /gzip/);
    assert.equal(zet.seen[0]['if-none-match'], undefined);

    ({ result, state } = await politePoll(zet.url, state, config));
    assert.deepEqual([result.kind, result.status], ['unchanged', 304]);
    assert.equal(zet.seen[1]['if-none-match'], zet.etag);
    assert.equal(zet.seen[1]['if-modified-since'], 'Wed, 30 Dec 2026 16:41:36 GMT');

    zet.etag = 'W/"next"';
    zet.body = encodeFeed(client.FeedMessage, { ...FEED, header: { ...FEED.header, timestamp: TIMESTAMP + 11 } });
    ({ result, state } = await politePoll(zet.url, state, config));
    assert.deepEqual([result.kind, result.feed.timestamp, state.etag], ['new', TIMESTAMP + 11, 'W/"next"']);

    // The same bytes under a new ETag are still not new.
    zet.etag = 'W/"renamed"';
    ({ result, state } = await politePoll(zet.url, state, config));
    assert.deepEqual([result.kind, result.status, state.etag], ['unchanged', 200, 'W/"renamed"']);
});

test('against a server: every kind of refusal', async (t) => {
    const zet = await fakeZet(t);
    const answer = (status, headers = {}, body = '') => { zet.respond = (req, res) => res.writeHead(status, headers).end(body); };
    const poll = () => pollFeed(zet.url, initialState(), feedConfig({ timeoutMs: 300 }));

    answer(429, { 'Retry-After': '90' }, 'Too many requests');
    assert.deepEqual(await poll().then((r) => [r.kind, r.status, r.retryAfterMs]), ['throttled', 429, 90 * SECOND]);
    answer(503, { 'Retry-After': '30' });
    assert.deepEqual(await poll().then((r) => [r.kind, r.retryAfterMs]), ['error', 30 * SECOND]);
    for (const [status, kind] of [[500, 'error'], [502, 'error'], [403, 'refused'], [401, 'refused'], [451, 'refused'], [404, 'missing'], [410, 'missing'], [204, 'error']]) {
        answer(status);
        assert.deepEqual(await poll().then((r) => [r.kind, r.error]), [kind, `HTTP ${status}`]);
    }

    answer(200, { 'Content-Type': 'text/html' }, '<html>maintenance</html>');
    assert.match((await poll()).error, /not a GTFS-RT feed/);
    answer(200, { 'Content-Length': String(64 * 1024 * 1024) });
    assert.match((await poll()).error, /too large/);

    zet.respond = () => {}; // never answers
    const hung = await poll();
    assert.deepEqual([hung.kind, hung.status, hung.error], ['error', null, 'no answer within 300 ms']);
});

test('against nothing: a refused connection is an error, not an exception', async () => {
    const result = await pollFeed('http://127.0.0.1:1/', initialState(), config);
    assert.equal(result.kind, 'error');
    assert.match(result.error, /ECONNREFUSED|fetch failed/);
});
