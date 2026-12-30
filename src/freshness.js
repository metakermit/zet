// How old the newest archived snapshot is. Catches a dead ingest worker, an
// unreachable feed and a feed that keeps serving old data, because all three
// stop fresh snapshots from reaching the archive.

import { gunzipSync } from 'zlib';

const HOUR_MS = 3600_000;

const datePath = (ms, length) => new Date(ms).toISOString().slice(0, length).replace(/[-T]/g, '/');

// Newest snapshot key, or null. Looks through recent hours first: in normal
// operation that's one small listing. Falls back to whole days during an outage.
export async function newestSnapshotKey(archive, { prefix = 'raw', now = Date.now(), days = 7 } = {}) {
    const prefixes = [0, 1, 2].map((h) => `${prefix}/${datePath(now - h * HOUR_MS, 13)}/`);
    for (let d = 0; d < days; d++) prefixes.push(`${prefix}/${datePath(now - d * 24 * HOUR_MS, 10)}/`);
    for (const p of prefixes) {
        const keys = (await archive.list(p)).filter((key) => key.endsWith('.pb.gz'));
        if (keys.length) return keys[keys.length - 1];
    }
    return null;
}

// Fetch time encoded in a key: .../YYYYMMDDTHHMMSSZ.pb.gz
export function snapshotTime(key) {
    const m = key.match(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\.pb\.gz$/);
    return m ? Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6]) : null;
}

// { ok, reason, lastSnapshotAt, snapshotAgeS, feedTimestamp, feedAgeS }
export async function checkFreshness(archive, FeedMessage, { prefix, maxAgeS = 900, now = Date.now() } = {}) {
    const key = await newestSnapshotKey(archive, { prefix, now });
    if (!key) return { ok: false, reason: 'no snapshot archived in the last 7 days' };

    const at = snapshotTime(key);
    const status = { lastSnapshotAt: new Date(at).toISOString(), snapshotAgeS: Math.round((now - at) / 1000) };
    if (status.snapshotAgeS > maxAgeS) {
        return { ok: false, reason: 'no new snapshots: the ingest worker is down or cannot reach the feed', ...status };
    }

    // Snapshots can keep arriving while ZET's own data stands still.
    const feed = FeedMessage.decode(gunzipSync(await archive.get(key)));
    const feedMs = Number(feed.header?.timestamp || 0) * 1000;
    status.feedTimestamp = new Date(feedMs).toISOString();
    status.feedAgeS = Math.round((now - feedMs) / 1000);
    if (status.feedAgeS > maxAgeS) return { ok: false, reason: 'the feed is being archived but its data is old', ...status };
    return { ok: true, ...status };
}
