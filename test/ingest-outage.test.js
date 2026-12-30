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

async function startWorker(t, { feedDelay = () => 0, env = {} } = {}) {
    const client = new ZagrebGTFSClient();
    await client.initialize();
    const state = { mode: 'ok', polls: [], puts: new Set(), hung: 0, log: '' };

    const feedUrl = await listen(t, async (req, res) => {
        state.polls.push(performance.now());
        const n = state.polls.length;
        await sleep(feedDelay(n));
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
        if (req.method === 'PUT') state.puts.add(req.url);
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

    test('skips polls missed during a slow feed response instead of replaying them', async (t) => {
        const worker = await startWorker(t, { feedDelay: (n) => (n === 2 ? 3500 : 0) });
        worker.start();
        await sleep(8000);
        assert.equal(await worker.stop(), 0, worker.log);
        const [, slow, ...rest] = gaps(worker.polls);
        assert.ok(slow > 3500, `slow gap ${slow}`);
        assert.ok(rest.length >= 2, worker.log);
        for (const gap of rest) assert.ok(gap > POLL_MS * 0.5, `burst: ${gap} ms`);
        assert.match(worker.log, /"skippedPolls":3/);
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
