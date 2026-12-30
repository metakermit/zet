// Where /api/vehicles gets the feed from.
//
//   archive  the collector's newest snapshot (live/latest.pb.gz in data/ or the bucket).
//            The web service never talks to ZET. This is production.
//   direct   ask ZET ourselves, by the same rules as the collector (src/polite-feed.js).
//            For development on a machine ZET answers, without a bucket or a collector.

import { gunzipSync } from 'zlib';
import { isNotFound } from './archive.js';
import { LATEST_KEY } from './snapshot-key.js';
import { describe, feedConfig, initialState, politePoll } from './polite-feed.js';

export const ZET_FEED_URL = 'https://www.zet.hr/gtfs-rt-protobuf';

// LIVE_FEED_SOURCE wins. Otherwise: the archive when there is a bucket (or on Render,
// where ZET doesn't answer), ZET itself when there is only the local data/ folder.
export function liveFeedSource(env = process.env) {
    const asked = env.LIVE_FEED_SOURCE;
    if (asked) {
        if (asked !== 'archive' && asked !== 'direct') throw new Error(`LIVE_FEED_SOURCE must be archive or direct, not ${asked}`);
        return asked;
    }
    return env.ARCHIVE_S3_BUCKET || env.RENDER ? 'archive' : 'direct';
}

// Both return an async function giving the decoded vehicles; `decode` turns feed bytes into them.

export function archiveFeed(archive, decode) {
    let lastBody = null;
    let vehicles;
    return async () => {
        let body;
        try {
            body = await archive.get(LATEST_KEY);
        } catch (error) {
            if (isNotFound(error)) throw new Error(`no ${LATEST_KEY} in ${archive.description}: the collector hasn't written a snapshot there`);
            throw error;
        }
        if (!lastBody || !body.equals(lastBody)) {
            vehicles = decode(gunzipSync(body));
            lastBody = body;
        }
        return vehicles;
    };
}

// Callers may ask as often as they like: ZET is asked only when the policy allows the
// next request. In between, and while a failure is being waited out, this throws or
// repeats the last answer, and createCachedLoader keeps serving the last positions.
export function directFeed(url, decode, { config = feedConfig(), fetch: fetchImpl, now = Date.now, log = console.warn } = {}) {
    let state = initialState();
    let vehicles;
    let notBefore = -Infinity;
    let failure = null;
    return async () => {
        if (now() >= notBefore) {
            const { result, state: next, delayMs } = await politePoll(url, state, config, { fetch: fetchImpl, now });
            notBefore = result.fetchedAt + delayMs;
            state = next;
            failure = null;
            if (result.kind === 'new') {
                try {
                    vehicles = decode(result.bytes);
                } catch (error) {
                    // Don't let conditional requests keep answering "unchanged" for a body we couldn't use.
                    state = { ...state, etag: null, lastModified: null, fingerprint: null };
                    failure = new Error(`feed could not be decoded: ${error.message}`);
                }
            } else if (result.kind !== 'unchanged') {
                failure = new Error(`feed request failed: ${describe(result, delayMs)}`);
            }
            if (failure) log(failure.message);
        }
        if (failure) throw failure;
        return vehicles;
    };
}
