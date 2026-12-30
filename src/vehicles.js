// What /api/vehicles serves: the feed behind a short cache, plus tram/bus from the static GTFS.

// Same limit as analytics/pings.py: older positions are ghosts of vehicles that stopped reporting.
export const MAX_STALENESS_S = 300;

// Wraps `load` so that it runs at most once per ttlMs, however many callers there are.
// Simultaneous callers share one call. After a failure the last value is served, if there is one.
export function createCachedLoader(load, ttlMs, now = Date.now) {
    let value;
    let error = null;
    let attemptedAt = -Infinity;
    let inFlight = null;

    return async function get() {
        if (!inFlight && now() - attemptedAt >= ttlMs) {
            attemptedAt = now();
            inFlight = Promise.resolve()
                .then(load)
                .then((result) => { value = result; error = null; })
                .catch((e) => { error = e; })
                .finally(() => { inFlight = null; });
        }
        if (inFlight) await inFlight;
        if (value === undefined) throw error;
        return value;
    };
}

export function dropStale(vehicles, nowMs = Date.now()) {
    // Vehicles without a timestamp are kept: there's nothing to judge them by.
    return vehicles.filter((v) => !Number(v.timestamp) || nowMs / 1000 - Number(v.timestamp) <= MAX_STALENESS_S);
}

// routeTypes maps route_id to GTFS route_type (0 = tram). Without an entry, guess from the line number.
export function vehicleType(routeId, routeTypes = {}) {
    if (Object.hasOwn(routeTypes, routeId ?? '')) return routeTypes[routeId] === 0 ? 'tram' : 'bus';
    return parseInt(routeId, 10) < 100 ? 'tram' : 'bus';
}

// Reads the route types the nightly job writes. current() never waits for storage: it returns
// what is loaded so far ({} at first) and refreshes in the background.
export function createRouteTypes(archive, ttlMs, now = Date.now) {
    let types = {};
    let checkedAt = -Infinity;
    return {
        current() {
            if (now() - checkedAt >= ttlMs) {
                checkedAt = now();
                archive.get('gtfs/route_types.json')
                    .then((body) => { types = JSON.parse(body).route_types ?? {}; })
                    .catch((error) => console.warn(`route types not loaded, keeping what we have: ${error.message}`));
            }
            return types;
        },
    };
}
