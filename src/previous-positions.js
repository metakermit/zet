// Adds where each vehicle was one snapshot earlier, so that the live map can show it moving
// from the moment the page opens instead of waiting for the next snapshot.

import { gunzipSync } from 'zlib';

// Snapshots come every 15 s at best, and up to 2 minutes apart while the collector goes slower
// because ZET answered 429 (maxPaceMs in polite-feed.js). Anything older is a gap in the recording.
export const MAX_GAP_S = 180;
// The positions matter more than the effect: don't keep a visitor waiting for it.
const MAX_WAIT_MS = 2000;
// With visitors around, memory does the job. This bounds the reads if it can't, say on odd timestamps.
const SEARCH_EVERY_MS = 60000;

const newestTimestamp = (vehicles) => vehicles.reduce((max, v) => Math.max(max, Number(v.timestamp) || 0), 0);

// True when `earlier` is an earlier state of the feed, recent enough to move from.
function precedes(earlier, vehicles) {
    const gap = newestTimestamp(vehicles) - newestTimestamp(earlier);
    return gap > 0 && gap <= MAX_GAP_S;
}

function addPrevious(vehicles, earlier) {
    const positions = new Map(earlier.map((v) => [v.id, v.position]));
    return vehicles.map((v) => {
        const was = positions.get(v.id);
        if (!was?.latitude || !was?.longitude) return v;
        if (was.latitude === v.position?.latitude && was.longitude === v.position?.longitude) return v;
        return { ...v, previous: { latitude: was.latitude, longitude: was.longitude } };
    });
}

// Wraps a function that loads the decoded vehicles (src/live-feed.js). While someone has the map
// open, the snapshot served before this one is still in memory. After a quiet spell it isn't, and
// findEarlier(vehicles) may look it up; whatever goes wrong there, the positions are served.
export function withPrevious(load, { findEarlier = async () => null, maxWaitMs = MAX_WAIT_MS, log = console.warn, now = Date.now } = {}) {
    let searchedAt = -Infinity;
    let last = null; // the newest vehicles as loaded
    let served = null; // the same with their previous positions
    return async () => {
        const vehicles = await load();
        if (vehicles === last) return served;
        let earlier = last && precedes(last, vehicles) ? last : null;
        if (!earlier && now() - searchedAt >= SEARCH_EVERY_MS) {
            searchedAt = now();
            let timer;
            const timeout = new Promise((resolve) => { timer = setTimeout(resolve, maxWaitMs, null); });
            const search = Promise.resolve()
                .then(() => findEarlier(vehicles))
                .catch((error) => { log(`previous positions not found: ${error.message}`); return null; });
            earlier = await Promise.race([search, timeout]);
            clearTimeout(timer);
        }
        last = vehicles;
        served = earlier ? addPrevious(vehicles, earlier) : vehicles;
        return served;
    };
}

// Finds the snapshot before the given vehicles in the raw archive: one or two small listings.
export function earlierInArchive(archive, decode, { prefix = 'raw' } = {}) {
    return async (vehicles) => {
        const at = newestTimestamp(vehicles) * 1000;
        if (!at) return null;
        const hour = (ms) => `${prefix}/${new Date(ms).toISOString().slice(0, 13).replace(/[-T]/g, '/')}/`;
        // Keys carry the time of fetching, a little after the vehicles' own times.
        const hours = [...new Set([at - MAX_GAP_S * 1000, at, at + MAX_GAP_S * 1000].map(hour))];
        const keys = (await Promise.all(hours.map((p) => archive.list(p)))).flat().filter((key) => key.endsWith('.pb.gz')).sort();
        // The newest is normally the one being served, sometimes one already newer.
        for (const key of keys.slice(-4).reverse()) {
            const earlier = decode(gunzipSync(await archive.get(key)));
            if (precedes(earlier, vehicles)) return earlier;
        }
        return null;
    };
}
