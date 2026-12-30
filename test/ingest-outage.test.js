// Runs the real ingest worker against a local feed and a local S3 stand-in.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import ZagrebGTFSClient from '../src/index.js';

// Snapshot keys have one-second resolution, so poll no faster than that.
const POLL_MS = 1000;

async function listen(t, handler) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    return `http://127.0.0.1:${server.address().port}`;
}

async function startWorker(t, { feedDelay = () => 0, feedAnswer = () => false, env = {} } = {}) {
    const client = new ZagrebGTFSClient();
    await client.initialize();
    const state = { mode: 'ok', polls: [], headers: [], puts: new Set(), latest: 0, hung: 0, log: '' };

    const feedUrl = await listen(t, async (req, res) => {
        state.polls.push(performance.now());
        state.headers.push(req.headers);
        const n = state.polls.length;
        await sleep(feedDelay(n));
        if (feedAnswer(n, req, res)) return;
        res.end(client.FeedMessage.encode({
            header: { gtfsRealtimeVersion: '2.0', timestamp: 1700000000 + n },
        }).finish());
    });
    const s3Url = await listen(t, (req, res) => {
        req.resume();
        if (state.mode === 'hang') {
            state.hung++;
            return;
        }
        if (state.mode === 'error') {
            res.writeHead(503).end('SlowDown');
            return;
        }
        // The copy for the live map is overwritten every time; only raw snapshots are counted.
        if (req.method === 'PUT' && req.url.endsWith('/live/latest.pb.gz')) state.latest++;
        else if (req.method === 'PUT') state.puts.add(req.url);
        res.end('<ListBucketResult/>');
    });

    state.start = () => {
        const child = spawn(process.execPath, ['worker/ingest.js'], {
            env: {
                ...process.env,
                GTFS_REALTIME_URL: feedUrl,
                ARCHIVE_S3_BUCKET: 'test',
                ARCHIVE_S3_ENDPOINT: s3Url,
                ARCHIVE_S3_ACCESS_KEY_ID: 'test',
                ARCHIVE_S3_SECRET_ACCESS_KEY: 'test',
                INGEST_POLL_INTERVAL_MS: String(POLL_MS),
                ...env,
            },
        });
        child.stdout.on('data', (chunk) => { state.log += chunk; });
        child.stderr.on('data', (chunk) => { state.log += chunk; });
        t.after(() => child.kill('SIGKILL'));
        state.child = child;
    };
    state.stop = async () => {
        state.child.kill('SIGTERM');
        const [code] = await once(state.child, 'exit');
        return code;
    };
    return state;
}

function gaps(times) {
    return times.slice(1).map((time, i) => time - times[i]);
}

function assertCadence(state) {
    for (const gap of gaps(state.polls)) {
        assert.ok(gap > POLL_MS * 0.5 && gap < POLL_MS * 1.5, `poll gap ${gap} ms\n${state.log}`);
    }
}

// Mostly waiting on timers, so run them side by side.
describe('ingest worker', { concurrency: true }, () => {
    for (const mode of ['error', 'hang']) {
        test(`keeps polling while the archive is down (${mode}), then uploads everything`, async (t) => {
            const worker = await startWorker(t, { env: { INGEST_UPLOAD_TIMEOUT_MS: '1500' } });
            worker.mode = mode; // down from the start, so the startup check fails too
            worker.start();
            await sleep(7500);
            assert.ok(worker.polls.length >= 6, `only ${worker.polls.length} polls\n${worker.log}`);
            assert.equal(worker.puts.size, 0);
            if (mode === 'hang') assert.ok(worker.hung >= 2, 'timed-out uploads are retried');

            worker.mode = 'ok';
            await sleep(2500);
            assert.equal(await worker.stop(), 0, worker.log);
            assertCadence(worker);
            assert.equal(worker.puts.size, worker.polls.length, worker.log);
        });
    }

    test('a slow feed response is not made up for with a burst', async (t) => {
        const worker = await startWorker(t, { feedDelay: (n) => (n === 2 ? 3500 : 0) });
        worker.start();
        await sleep(8000);
        assert.equal(await worker.stop(), 0, worker.log);
        const [, slow, ...rest] = gaps(worker.polls);
        assert.ok(slow > 3500, `slow gap ${slow}`);
        assert.ok(rest.length >= 2, worker.log);
        for (const gap of rest) assert.ok(gap > POLL_MS * 0.5, `burst: ${gap} ms`);
        assert.equal(worker.puts.size, worker.polls.length, worker.log);
        assert.ok(worker.latest >= 2, 'the newest snapshot is also copied for the live map');
    });

    test('names itself, sends conditional requests and archives nothing for a 304', async (t) => {
        const worker = await startWorker(t, {
            feedAnswer: (n, req, res) => {
                if (req.headers['if-none-match'] === '"same"') return res.writeHead(304).end();
                res.setHeader('ETag', '"same"');
                return false;
            },
        });
        worker.start();
        await sleep(3500);
        assert.equal(await worker.stop(), 0, worker.log);
        assert.ok(worker.polls.length >= 3, worker.log);
        assert.match(worker.headers[0]['user-agent'], /^zet-map-collector\/\d/);
        assert.equal(worker.headers[0]['if-none-match'], undefined);
        assert.equal(worker.headers[1]['if-none-match'], '"same"');
        assert.equal(worker.puts.size, 1, worker.log);
    });

    test('waits out Retry-After after a 429 and then keeps a slower pace', async (t) => {
        const worker = await startWorker(t, {
            feedAnswer: (n, req, res) => n === 2 && res.writeHead(429, { 'Retry-After': '3' }).end('Too many requests'),
        });
        worker.start();
        await sleep(9000);
        assert.equal(await worker.stop(), 0, worker.log);
        const [first, afterThrottle, ...rest] = gaps(worker.polls);
        assert.ok(first < POLL_MS * 1.5, `first gap ${first}`);
        assert.ok(afterThrottle >= 2900, `asked again ${afterThrottle} ms after a 429 with Retry-After: 3`);
        assert.ok(rest.length >= 1, worker.log);
        for (const gap of rest) assert.ok(gap > POLL_MS * 1.8, `pace not halved: ${gap} ms`);
        assert.match(worker.log, /fetch failed: HTTP 429, next request in 3 s/);
    });

    test('backs off while the feed fails instead of asking at full pace', async (t) => {
        const worker = await startWorker(t, { feedAnswer: (n, req, res) => res.writeHead(500).end() });
        worker.start();
        await sleep(8000);
        assert.equal(await worker.stop(), 0, worker.log);
        // 2 s, 4 s, ... with 10% jitter: 3 requests in 8 s where the fixed interval made 8.
        assert.ok(worker.polls.length <= 4, `${worker.polls.length} requests to a failing feed`);
        const [first, second] = gaps(worker.polls);
        assert.ok(first > 1700 && second > 3500, `gaps ${first} and ${second}`);
        assert.equal(worker.puts.size, 0);
    });

    test('gives up on shutdown after the time limit and reports what was lost', async (t) => {
        const worker = await startWorker(t, { env: { INGEST_SHUTDOWN_TIMEOUT_MS: '1000' } });
        worker.mode = 'hang';
        worker.start();
        await sleep(2500);
        const start = performance.now();
        assert.equal(await worker.stop(), 1);
        assert.ok(performance.now() - start < 3000);
        assert.match(worker.log, /ERROR exiting with \d+ snapshot\(s\) not archived/);
    });
});
