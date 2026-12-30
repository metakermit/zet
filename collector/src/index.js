// ZET collector on Cloudflare. One Durable Object asks ZET for the realtime feed on a
// timer and writes every new snapshot to the R2 bucket the rest of the project reads:
//
//   raw/YYYY/MM/DD/HH/<fetch time>.pb.gz   every snapshot (the archive, as before)
//   live/latest.pb.gz                      the newest one, for the live map
//   gtfs-static/latest.zip + latest.json   ZET's static GTFS, for the nightly job
//
// It is the only part of the project that talks to ZET, and it does so by the rules in
// ../../src/polite-feed.js. A Durable Object, because there is exactly one of it: no
// second copy during a deploy, and what it has learnt about ZET's answers (ETag,
// backoff, slower pace after a 429) survives restarts.

import { DurableObject } from 'cloudflare:workers';
import { deadline, describe, feedConfig, initialState, parseRetryAfter, politePoll, requestHeaders } from '../../src/polite-feed.js';
import { LATEST_KEY, snapshotKey, STATIC_META_KEY, STATIC_ZIP_KEY } from '../../src/snapshot-key.js';

// ZET publishes about every 10 s; asking more often only fetches the same thing.
const MIN_INTERVAL_S = 10;
// Must match the schedule in cloudflare.config.ts.
const WATCHDOG_CRON = '*/5 * * * *';
// Snapshots held in the object's own storage while R2 doesn't take them (about an hour's worth).
const MAX_PENDING = 240;
const FLUSH_PER_POLL = 5;
const STATIC_TIMEOUT_MS = 120_000;
const STATIC_ACCEPT = 'application/zip, application/octet-stream;q=0.9, */*;q=0.1';
const BINARY = { httpMetadata: { contentType: 'application/octet-stream' } };

function configFrom(env) {
    const seconds = Number(env.POLL_INTERVAL_S) || 15;
    return feedConfig({ intervalMs: Math.max(MIN_INTERVAL_S, seconds) * 1000, userAgent: env.USER_AGENT });
}

async function gzip(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

export class FeedCollector extends DurableObject {
    get enabled() {
        return this.env.COLLECTOR_ENABLED !== 'false';
    }

    // Starts the polling loop unless it is running. Safe to call any number of times.
    async ensureRunning() {
        if (!this.enabled) {
            await this.ctx.storage.deleteAlarm();
            return;
        }
        if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
        // First start: fetch the static GTFS now instead of at the next scheduled check.
        if (!(await this.ctx.storage.get('static'))) this.ctx.waitUntil(this.checkStatic());
    }

    async alarm() {
        if (!this.enabled) return;
        const startedAt = Date.now();
        // If a poll fails in a way the policy doesn't cover (a bug, storage trouble), try again in a minute.
        let delayMs = 60_000;
        try {
            delayMs = await this.poll();
        } catch (error) {
            console.error('poll failed:', error);
        } finally {
            // Counted from the start of the request, so a slow answer doesn't stretch the interval.
            await this.ctx.storage.setAlarm(Math.max(Date.now(), startedAt + delayMs));
        }
    }

    // One request to ZET; returns how long to wait before the next.
    async poll() {
        const stored = await this.ctx.storage.get(['state', 'stats']);
        const state = stored.get('state') ?? initialState();
        const stats = stored.get('stats') ?? { since: Date.now(), requests: 0, snapshots: 0, unchanged: 0, failed: 0, lastSnapshotAt: null, lastFailure: null };

        const { result, state: next, delayMs } = await politePoll(this.env.FEED_URL, state, configFrom(this.env));
        stats.requests++;
        if (result.kind === 'new') {
            stats.snapshots++;
            stats.lastSnapshotAt = result.fetchedAt;
        } else if (result.kind === 'unchanged') {
            stats.unchanged++;
        } else {
            stats.failed++;
            stats.lastFailure = { at: result.fetchedAt, what: describe(result, delayMs) };
            console.warn(`fetch failed: ${describe(result, delayMs)}`);
        }
        // Before the upload: whatever happens to it, the next request must know about this one.
        await this.ctx.storage.put({ state: next, stats });

        if (result.kind === 'new') {
            const key = snapshotKey(new Date(result.fetchedAt), this.env.ARCHIVE_PREFIX || 'raw');
            await this.archive(key, await gzip(result.bytes));
        }
        await this.flushPending();
        return delayMs;
    }

    async archive(key, body) {
        try {
            await this.env.ARCHIVE.put(key, body, BINARY);
        } catch (error) {
            console.error(`archive write failed, keeping ${key} for later: ${error.message}`);
            await this.ctx.storage.put(`pending:${key}`, body);
            const pending = await this.ctx.storage.list({ prefix: 'pending:' });
            if (pending.size > MAX_PENDING) {
                const oldest = [...pending.keys()].slice(0, pending.size - MAX_PENDING);
                await this.ctx.storage.delete(oldest);
                console.error(`ERROR dropped ${oldest.length} snapshot(s) that could not be archived`);
            }
            return;
        }
        // Only the newest matters here, so a failed write isn't kept: the next snapshot replaces it.
        await this.env.ARCHIVE.put(LATEST_KEY, body, BINARY)
            .catch((error) => console.error(`could not update ${LATEST_KEY}: ${error.message}`));
    }

    // Oldest first, a few per poll, stopping at the first failure.
    async flushPending() {
        const pending = await this.ctx.storage.list({ prefix: 'pending:', limit: FLUSH_PER_POLL });
        for (const [name, body] of pending) {
            try {
                await this.env.ARCHIVE.put(name.slice('pending:'.length), body, BINARY);
            } catch {
                return;
            }
            await this.ctx.storage.delete(name);
        }
    }

    // ZET's static GTFS zip: a conditional request, and a copy to the bucket when it has changed.
    async checkStatic() {
        if (!this.enabled) return;
        const meta = (await this.ctx.storage.get('static')) ?? {};
        const now = Date.now();
        if (now < (meta.notBefore ?? 0)) return;
        const next = { ...meta, checkedAt: now, notBefore: 0, error: null };
        const limit = deadline(STATIC_TIMEOUT_MS);
        try {
            const headers = requestHeaders(meta, { userAgent: configFrom(this.env).userAgent, accept: STATIC_ACCEPT });
            const response = await fetch(this.env.STATIC_URL, { headers, signal: limit.signal });
            next.status = response.status;
            if (response.status === 200) {
                const zip = new Uint8Array(await response.arrayBuffer());
                // "PK\x03\x04": an error page served with 200 must not replace the last good zip.
                if (zip.length < 4 || zip[0] !== 0x50 || zip[1] !== 0x4b || zip[2] !== 0x03 || zip[3] !== 0x04) throw new Error('the answer is not a zip file');
                Object.assign(next, { etag: response.headers.get('etag'), lastModified: response.headers.get('last-modified'), fetchedAt: now, bytes: zip.length });
                await this.env.ARCHIVE.put(STATIC_ZIP_KEY, zip, { httpMetadata: { contentType: 'application/zip' } });
                await this.env.ARCHIVE.put(STATIC_META_KEY, JSON.stringify({
                    source: this.env.STATIC_URL, etag: next.etag, last_modified: next.lastModified, fetched_at: iso(now), bytes: zip.length,
                }), { httpMetadata: { contentType: 'application/json' } });
                console.log(`static GTFS updated: ${zip.length} bytes, last modified ${next.lastModified}`);
            } else {
                await response.body?.cancel();
                if (response.status !== 304) {
                    next.error = `HTTP ${response.status}`;
                    // The next check is hours away anyway; a longer wait asked for by ZET is kept.
                    next.notBefore = now + Math.min(parseRetryAfter(response.headers.get('retry-after'), now) ?? 0, 24 * 3600_000);
                }
            }
        } catch (error) {
            next.error = limit.expired() ? `no answer within ${STATIC_TIMEOUT_MS} ms` : error.message;
        } finally {
            limit.clear();
        }
        if (next.error) console.warn(`static GTFS check failed: ${next.error}`);
        await this.ctx.storage.put('static', next);
    }

    async status() {
        const stored = await this.ctx.storage.get(['state', 'stats', 'static']);
        const state = stored.get('state') ?? initialState();
        const stats = stored.get('stats');
        const staticMeta = stored.get('static');
        const config = configFrom(this.env);
        const pending = await this.ctx.storage.list({ prefix: 'pending:' });
        return {
            enabled: this.enabled,
            feed: this.env.FEED_URL,
            userAgent: config.userAgent,
            intervalS: config.intervalMs / 1000,
            // Longer than intervalS while slowed down after a 429.
            paceS: (state.paceMs || config.intervalMs) / 1000,
            nextRequestAt: iso(await this.ctx.storage.getAlarm()),
            lastRequest: state.last && { ...state.last, at: iso(state.last.at) },
            failuresInARow: state.failures,
            unchangedInARow: state.unchanged,
            feedTimestamp: iso(state.feedTimestamp * 1000),
            snapshotsWaitingForR2: pending.size,
            stats: stats && { ...stats, since: iso(stats.since), lastSnapshotAt: iso(stats.lastSnapshotAt), lastFailure: stats.lastFailure && { ...stats.lastFailure, at: iso(stats.lastFailure.at) } },
            staticGtfs: staticMeta && {
                source: this.env.STATIC_URL, status: staticMeta.status, error: staticMeta.error, bytes: staticMeta.bytes ?? null,
                lastModified: staticMeta.lastModified ?? null, checkedAt: iso(staticMeta.checkedAt), fetchedAt: iso(staticMeta.fetchedAt),
            },
        };
    }
}

// One object for the whole project, kept in eastern Europe, close to ZET.
function collector(ctx) {
    const namespace = ctx.exports.FeedCollector;
    return namespace.get(namespace.idFromName('zet'), { locationHint: 'eeur' });
}

export default {
    // Read-only: what the collector is doing. Nothing here makes it ask ZET sooner.
    async fetch(request, env, ctx) {
        const { pathname } = new URL(request.url);
        if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method not allowed\n', { status: 405 });
        if (pathname === '/') return new Response('zet-collector: see /status\n');
        if (pathname !== '/status') return new Response('not found\n', { status: 404 });
        const stub = collector(ctx);
        await stub.ensureRunning();
        return Response.json(await stub.status(), { headers: { 'Cache-Control': 'no-store' } });
    },

    async scheduled(controller, env, ctx) {
        const stub = collector(ctx);
        await stub.ensureRunning();
        if (controller.cron !== WATCHDOG_CRON) await stub.checkStatic();
    },
};
