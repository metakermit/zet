// How this project asks ZET for data, in one place: the Cloudflare collector, the
// Node ingest worker and the local dev server all go through pollFeed() and plan().
//
// The rules:
// - One request at a time, never retried within a poll.
// - Say who is asking (User-Agent with a link) and what we can read (Accept).
// - Conditional requests: send the ETag and Last-Modified of the last answer, so an
//   unchanged feed costs ZET a 304 without a body.
// - Do what the answer says: wait out Retry-After, slow down for good after a 429,
//   back off exponentially from errors, and nearly stop when refused (401/403/451).
// - Slow down while the feed itself stands still.
//
// No Node APIs, so that a Worker can import it.

import { readFeedHeader } from './gtfs-rt.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

// The link is where someone at ZET can find out what this is and how to reach us.
export const DEFAULT_USER_AGENT = 'zet-map-collector/1.0 (+https://github.com/metakermit/zet#data-source)';

// ZET publishes a new feed about every 10 s. 15 s takes two snapshots out of three,
// which is 4 requests a minute.
export const DEFAULT_INTERVAL_MS = 15 * SECOND;

// Everything the policy can be tuned by. Pairs are [first wait, longest wait].
export function feedConfig(overrides = {}) {
    const given = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    const intervalMs = given.intervalMs ?? DEFAULT_INTERVAL_MS;
    return {
        intervalMs,
        // Covers the whole request, including reading the body.
        timeoutMs: 8 * SECOND,
        userAgent: DEFAULT_USER_AGENT,
        accept: 'application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.1',
        // A feed is about 75 KB. Anything far larger isn't one, and isn't read.
        maxBytes: 20 * 1024 * 1024,
        // After a 429 the steady interval doubles, up to this. It comes back down one
        // step (a third) per recoverAfterMs without another 429.
        maxPaceMs: Math.max(2 * MINUTE, intervalMs),
        recoverAfterMs: HOUR,
        // After this many polls in a row without new data the wait doubles (at most 8x, and at most maxIdleMs).
        idleAfter: 4,
        maxIdleMs: Math.max(2 * MINUTE, intervalMs),
        // Timeouts, connection errors, 5xx and bodies that aren't a feed.
        errorBackoffMs: [2 * intervalMs, 15 * MINUTE],
        // 429 without Retry-After.
        throttleBackoffMs: [Math.max(MINUTE, 2 * intervalMs), HOUR],
        // 401, 403, 407, 451 (we are not wanted) and 404, 410 (the feed has moved).
        refusedBackoffMs: [15 * MINUTE, 6 * HOUR],
        // Longest Retry-After we take literally.
        maxRetryAfterMs: 24 * HOUR,
        // Backoff waits vary by this share either way, so retries aren't on a fixed beat.
        jitter: 0.1,
        ...given,
    };
}

// What has to be remembered between polls. Plain data: it is stored as JSON.
export function initialState() {
    return {
        etag: null,
        lastModified: null,
        fingerprint: null, // SHA-256 of the last new body
        feedTimestamp: 0, // its header timestamp, in seconds
        failures: 0, // requests in a row that didn't give a usable answer
        unchanged: 0, // answers in a row without new data
        paceMs: 0, // steady interval while slowed down by a 429; 0 = the configured one
        pacedAt: 0,
        last: null, // { at, kind, status, error, delayMs } of the latest poll
    };
}

export function requestHeaders(state, config) {
    const headers = { 'User-Agent': config.userAgent, Accept: config.accept };
    // Accept-Encoding is left to the runtime, which knows what it can decode.
    if (state.etag) headers['If-None-Match'] = state.etag;
    if (state.lastModified) headers['If-Modified-Since'] = state.lastModified;
    // fetch() adds "Cache-Control: no-cache" to a request with conditional headers unless it
    // already has one, and ZET answers that with the full body instead of 304 (checked
    // 2026-12-30). "max-age=0" asks for the same thing, revalidation, and still gets the 304.
    if (state.etag || state.lastModified) headers['Cache-Control'] = 'max-age=0';
    return headers;
}

// Retry-After is either seconds or an HTTP date. Returns milliseconds, or null.
export function parseRetryAfter(value, now = Date.now()) {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    if (/^\d+$/.test(text)) return Number(text) * SECOND;
    const date = Date.parse(text);
    return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function kindOf(status) {
    if (status === 429) return 'throttled';
    if ([401, 403, 407, 451].includes(status)) return 'refused';
    if (status === 404 || status === 410) return 'missing';
    return 'error';
}

async function sha256(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// One polite request. Never throws: the answer's kind says what happened.
//   new        200 with a feed we haven't seen: { bytes, feed: { timestamp, entities }, fingerprint, validators }
//   unchanged  304, or the same bytes again
//   throttled  429
//   refused    401, 403, 407, 451
//   missing    404, 410
//   error      anything else: 5xx, a timeout, a body that isn't a feed
export async function pollFeed(url, state, config, { fetch: fetchImpl = fetch, now = Date.now } = {}) {
    const fetchedAt = now();
    const result = { kind: 'error', status: null, error: null, retryAfterMs: null, fetchedAt };
    const limit = deadline(config.timeoutMs);
    try {
        const response = await fetchImpl(url, {
            headers: requestHeaders(state, config),
            redirect: 'follow',
            signal: limit.signal,
        });
        result.status = response.status;
        result.retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), fetchedAt);

        if (response.status === 304) {
            await response.body?.cancel();
            result.kind = 'unchanged';
            return result;
        }
        if (response.status !== 200) {
            await response.body?.cancel();
            result.kind = kindOf(response.status);
            result.error = `HTTP ${response.status}`;
            return result;
        }

        const declared = Number(response.headers.get('content-length') || 0);
        if (declared > config.maxBytes) {
            await response.body?.cancel();
            result.error = `body of ${declared} bytes is too large to be the feed`;
            return result;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > config.maxBytes) {
            result.error = `body of ${bytes.length} bytes is too large to be the feed`;
            return result;
        }
        // An error page served with 200 must not be archived, or taken for new data.
        const feed = readFeedHeader(bytes);
        result.validators = { etag: response.headers.get('etag'), lastModified: response.headers.get('last-modified') };
        result.fingerprint = await sha256(bytes);
        if (result.fingerprint === state.fingerprint) {
            result.kind = 'unchanged';
            return result;
        }
        return { ...result, kind: 'new', bytes, feed };
    } catch (error) {
        const cause = error.cause?.code || error.cause?.message;
        result.error = limit.expired() ? `no answer within ${config.timeoutMs} ms` : `${error.message}${cause ? ` (${cause})` : ''}`;
        return result;
    } finally {
        limit.clear();
    }
}

// A time limit for a request and its body, to be cleared when the work is done.
// AbortSignal.timeout() can't be cancelled, and on Cloudflare its pending timer kept every run
// of the Durable Object open for the whole timeout (seen in production on 2026-12-30).
export function deadline(ms) {
    const controller = new AbortController();
    let expired = false;
    const timer = setTimeout(() => {
        expired = true;
        controller.abort(new DOMException(`no answer within ${ms} ms`, 'TimeoutError'));
    }, ms);
    return { signal: controller.signal, expired: () => expired, clear: () => clearTimeout(timer) };
}

// What to remember after `result`, and how long to wait before the next request.
export function plan(state, result, config, { now = Date.now(), random = Math.random } = {}) {
    const next = { ...state };
    let pace = Math.max(config.intervalMs, state.paceMs || 0);
    const backoff = ([first, longest], n) => Math.min(longest, first * 2 ** Math.min(n - 1, 30));
    const jittered = (ms) => Math.round(ms * (1 + config.jitter * (2 * random() - 1)));
    const answered = result.kind === 'new' || result.kind === 'unchanged';
    let delayMs;

    if (answered) {
        next.failures = 0;
        next.unchanged = result.kind === 'new' ? 0 : state.unchanged + 1;
        if (result.validators) Object.assign(next, result.validators);
        if (result.kind === 'new') {
            next.fingerprint = result.fingerprint;
            next.feedTimestamp = result.feed.timestamp;
        }
        if (pace > config.intervalMs && now - state.pacedAt >= config.recoverAfterMs) {
            pace = Math.max(config.intervalMs, Math.round(pace / 1.5));
            next.pacedAt = now;
        }
        const idle = 2 ** Math.min(Math.floor(next.unchanged / config.idleAfter), 3);
        delayMs = Math.min(pace * idle, Math.max(pace, config.maxIdleMs));
    } else {
        next.failures = state.failures + 1;
        if (result.kind === 'throttled') {
            // ZET says this is too often. Wait as told, and keep a slower pace afterwards.
            pace = Math.min(pace * 2, Math.max(pace, config.maxPaceMs));
            next.pacedAt = now;
            delayMs = result.retryAfterMs !== null
                ? Math.max(result.retryAfterMs, pace)
                : jittered(backoff(config.throttleBackoffMs, next.failures));
        } else {
            const range = result.kind === 'error' ? config.errorBackoffMs : config.refusedBackoffMs;
            delayMs = Math.max(result.retryAfterMs ?? 0, jittered(backoff(range, next.failures)));
        }
        delayMs = Math.min(delayMs, config.maxRetryAfterMs);
    }

    next.paceMs = pace > config.intervalMs ? pace : 0;
    next.last = { at: result.fetchedAt, kind: result.kind, status: result.status, error: result.error, delayMs };
    return { state: next, delayMs };
}

// pollFeed() followed by plan(): { result, state, delayMs }.
export async function politePoll(url, state, config, { fetch: fetchImpl, now = Date.now, random } = {}) {
    const result = await pollFeed(url, state, config, { fetch: fetchImpl, now });
    return { result, ...plan(state, result, config, { now: now(), random }) };
}

// For logs: "HTTP 429, next request in 120 s".
export function describe(result, delayMs) {
    const what = result.error || (result.status === 304 ? 'not modified' : result.kind);
    return `${what}, next request in ${Math.round(delayMs / 1000)} s`;
}
