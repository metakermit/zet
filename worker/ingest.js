// Node collector: polls the ZET GTFS-RT feed and archives every raw protobuf
// snapshot (gzipped). In production the Cloudflare collector in collector/ does this
// job; this one is for a machine of your own (it needs an address ZET answers) and
// for filling a local data/ folder. Both follow src/polite-feed.js and write the
// same keys, so run only one of them against a bucket.

import { promisify } from 'util';
import { gzip as gzipCb } from 'zlib';
import { createArchive, snapshotKey, LATEST_KEY } from '../src/archive.js';
import { ZET_FEED_URL } from '../src/live-feed.js';
import { describe, feedConfig, initialState, politePoll } from '../src/polite-feed.js';
import { UploadQueue } from '../src/upload-queue.js';

const gzip = promisify(gzipCb);
const int = (value) => (value ? parseInt(value, 10) : undefined);

const FEED_URL = process.env.GTFS_REALTIME_URL || ZET_FEED_URL;
const config = feedConfig({
    intervalMs: int(process.env.INGEST_POLL_INTERVAL_MS),
    timeoutMs: int(process.env.INGEST_FETCH_TIMEOUT_MS),
    userAgent: process.env.FEED_USER_AGENT,
});
const UPLOAD_TIMEOUT_MS = parseInt(process.env.INGEST_UPLOAD_TIMEOUT_MS || '15000', 10);
const SHUTDOWN_TIMEOUT_MS = parseInt(process.env.INGEST_SHUTDOWN_TIMEOUT_MS || '50000', 10);
const STATS_INTERVAL_MS = parseInt(process.env.INGEST_STATS_INTERVAL_MS || '60000', 10);
const ARCHIVE_PREFIX = process.env.ARCHIVE_PREFIX || 'raw';
// Snapshots kept in memory while the archive is unreachable (~1.5 h at 15 s).
const MAX_PENDING = parseInt(process.env.INGEST_MAX_PENDING || '360', 10);

// The upload queue does the retrying.
const archive = createArchive(process.env, { timeoutMs: UPLOAD_TIMEOUT_MS, retries: 0 });

const uploads = new UploadQueue({
    put: (key, body) => archive.put(key, body),
    maxPending: MAX_PENDING,
    onArchived: () => { stats.archived++; },
    onDropped: () => { stats.dropped++; },
    onError: (error) => {
        stats.writeErrors++;
        log(`archive write failed, ${uploads.size} pending: ${error.message}`);
    },
});
let state = initialState();
let stopping = false;
let timer = null;
let inFlight = null;
let latestWrite = null;

// Reset after every stats log line.
let stats = newStats();
function newStats() {
    return { polls: 0, archived: 0, unchanged: 0, fetchErrors: 0, writeErrors: 0, dropped: 0, feedIntervals: [] };
}

function log(message, extra) {
    const line = extra ? `${message} ${JSON.stringify(extra)}` : message;
    console.log(`${new Date().toISOString()} ${line}`);
}

// The live map reads this copy of the newest snapshot. Only the newest matters, so a
// failed write isn't retried and a slow one isn't queued behind: the next snapshot replaces it.
function writeLatest(body) {
    if (latestWrite) return;
    latestWrite = archive.put(LATEST_KEY, body)
        .catch((error) => log(`could not update ${LATEST_KEY}: ${error.message}`))
        .finally(() => { latestWrite = null; });
}

// One request; returns how long to wait before the next.
async function poll() {
    stats.polls++;
    const previousTimestamp = state.feedTimestamp;
    const { result, state: next, delayMs } = await politePoll(FEED_URL, state, config);
    state = next;

    if (result.kind === 'unchanged') {
        stats.unchanged++;
    } else if (result.kind !== 'new') {
        stats.fetchErrors++;
        log(`fetch failed: ${describe(result, delayMs)}`);
    } else {
        if (previousTimestamp && result.feed.timestamp > previousTimestamp) {
            stats.feedIntervals.push(result.feed.timestamp - previousTimestamp);
        }
        const body = await gzip(result.bytes);
        uploads.push({ key: snapshotKey(new Date(result.fetchedAt), ARCHIVE_PREFIX), body });
        writeLatest(body);
    }
    return { startedAt: result.fetchedAt, delayMs };
}

function logStats() {
    const intervals = [...stats.feedIntervals].sort((a, b) => a - b);
    const feedAgeS = state.feedTimestamp ? Math.round(Date.now() / 1000 - state.feedTimestamp) : null;
    log('stats', {
        ...stats,
        feedIntervals: undefined,
        pending: uploads.size,
        feedAgeS,
        // How often ZET actually refreshes the feed, as far as our polls can tell.
        feedIntervalMedianS: intervals.length ? intervals[Math.floor(intervals.length / 2)] : null,
        // The interval we are keeping to right now: longer than configured after a 429.
        paceS: Math.round((state.paceMs || config.intervalMs) / 1000),
        failures: state.failures,
    });
    stats = newStats();
}

async function loop() {
    const run = async () => {
        if (stopping) return;
        inFlight = poll();
        const { startedAt, delayMs } = await inFlight;
        // Counted from the start of the request, so a slow answer doesn't stretch the
        // interval. Requests never overlap and are never made up for in a burst.
        const wait = Math.max(0, startedAt + delayMs - Date.now());
        if (!stopping) timer = setTimeout(run, wait);
    };
    await run();
}

async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    const deadline = performance.now() + SHUTDOWN_TIMEOUT_MS;
    clearTimeout(timer);
    await inFlight;
    log(`${signal} received, flushing ${uploads.size} pending snapshot(s)`);
    await uploads.drain(Math.max(0, deadline - performance.now()));
    if (uploads.size) log(`ERROR exiting with ${uploads.size} snapshot(s) not archived`);
    logStats();
    process.exit(uploads.size ? 1 : 0);
}

// Fail loudly on a misconfigured archive, but keep polling: snapshots buffer until it works.
async function checkArchive() {
    try {
        await archive.list(`${ARCHIVE_PREFIX}/0000/`);
        log('archive reachable');
    } catch (error) {
        log(`ERROR archive unreachable, snapshots will only buffer in memory: ${error.message}`);
    }
}

async function main() {
    log('ingest worker starting', {
        feed: FEED_URL,
        archive: archive.description,
        prefix: ARCHIVE_PREFIX,
        pollIntervalMs: config.intervalMs,
        userAgent: config.userAgent,
    });
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    setInterval(logStats, STATS_INTERVAL_MS).unref();
    checkArchive(); // not awaited: an unreachable archive must not delay the first poll
    await loop();
}

main().catch((error) => {
    console.error('ingest worker crashed:', error);
    process.exit(1);
});
