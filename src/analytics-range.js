import { DAY_TYPES, dayType, datesBetween, holidayName } from './day-types.js';
import { loadStreets } from './street-sums.js';

// Combines the nightly job's per-day outputs into one summary + GeoJSON of the same shape as a
// single day's. All values are sums over the included days; `range.included.length` turns them
// into per-day averages. Nothing here is written back: derived/<date>/ stays the only source.

export const MAX_RANGE_DAYS = 100;
const SUMMARY_CONCURRENCY = 8; // 0.2 MB each
const FETCH_CONCURRENCY = 2; // a day's GeoJSON is a few MB; the web service has 512 MB
const PARTIAL_DAY_SHARE = 0.7; // fewer snapshots than this share of the range's median: incomplete day

const SPARSE_HOUR_SHARE = 0.5; // fewer rides counted than this share: time lost in that hour is far too low
const SPARSE_HOUR_RIDES = 50; // in hours with fewer rides the share says little

// Hours of the day in which most rides were left out, because snapshots came too far apart.
// Empty for days processed before rides were counted by the hour.
const sparseHours = (summary) => Object.entries(summary.traversals_by_hour ?? {})
    .filter(([, [good, all]]) => all >= SPARSE_HOUR_RIDES && good < SPARSE_HOUR_SHARE * all)
    .map(([hour]) => +hour).sort((a, b) => a - b);

const median = (values) => {
    const v = [...values].sort((a, b) => a - b);
    return v.length ? v[Math.floor(v.length / 2)] : 0;
};

async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    }));
    return out;
}

// Different methods give numbers that can't be added up. Keep the one most days use; ties go to the newest day's.
export function pickMethod(days) {
    const counts = new Map();
    for (const { method } of days) counts.set(method, (counts.get(method) || 0) + 1);
    let best = null;
    for (const { method } of days) if (best === null || counts.get(method) >= counts.get(best)) best = method;
    return best;
}

// Adds a day's features (oldest day first) to `segments`: id -> { feature, h }.
// Names, geometry and free flow come from the newest day that has the segment, tags from the newest day that has them.
export function addFeatures(segments, features) {
    for (const f of features) {
        const { h, ...properties } = f.properties;
        const seen = segments.get(properties.id);
        const hours = seen?.h ?? {};
        for (const [hour, row] of Object.entries(h)) {
            const acc = (hours[hour] ??= []);
            for (let i = 0; i < row.length; i++) acc[i] = (acc[i] ?? 0) + row[i];
        }
        segments.set(properties.id, {
            feature: { type: f.type, geometry: f.geometry, properties: { ...seen?.feature.properties, ...properties } }, h: hours,
        });
    }
}

const sum = (rows, get) => rows.reduce((t, r) => t + (get(r) ?? 0), 0);
const round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits;

function weightedMean(rows, key, digits) {
    const known = rows.filter((r) => r[key] != null);
    const weight = sum(known, (r) => r.trips);
    return weight ? round(sum(known, (r) => r[key] * r.trips) / weight, digits) : null;
}

// A line's figures per hour, added up over the days that have them. See line_hours in analytics/process_day.py.
function addLineHours(rows) {
    const hours = {};
    for (const r of rows) {
        for (const [hour, row] of Object.entries(r.hours ?? {})) {
            const acc = (hours[hour] ??= row.map(() => 0));
            row.forEach((v, i) => { acc[i] = round(acc[i] + v, 2); });
        }
    }
    return hours;
}

// Summaries oldest first.
export function mergeSummaries(summaries) {
    const last = summaries[summaries.length - 1];

    const minutes = new Map();
    for (const s of summaries) {
        for (const m of s.vehicles_per_minute) {
            const acc = minutes.get(m.t) ?? { t: m.t, minute: m.minute, total: 0, days: 0, trams: 0, buses: 0, typedDays: 0 };
            acc.total += m.vehicles;
            acc.days++;
            if (m.trams != null) {
                acc.trams += m.trams;
                acc.buses += m.buses;
                acc.typedDays++;
            }
            minutes.set(m.t, acc);
        }
    }

    const byRoute = new Map();
    for (const s of summaries) {
        for (const r of s.routes) byRoute.set(r.route_id, [...(byRoute.get(r.route_id) ?? []), r]);
    }

    const coverage = {};
    for (const s of summaries) {
        for (const [k, v] of Object.entries(s.coverage)) if (typeof v === 'number') coverage[k] = (coverage[k] ?? 0) + v;
    }

    const versions = [...new Set(summaries.map((s) => s.static_feed_version))];
    const scheduled = summaries.filter((s) => s.observed_vs_scheduled != null);
    return {
        method_version: last.method_version,
        static_feed_version: versions.join(', '),
        coverage,
        traversals: sum(summaries, (s) => s.traversals),
        traversals_good: sum(summaries, (s) => s.traversals_good),
        free_flow: last.free_flow,
        km_driven: round(sum(summaries, (s) => s.km_driven), 1),
        observed_vs_scheduled: scheduled.length
            ? round(sum(scheduled, (s) => s.observed_vs_scheduled * s.traversals) / (sum(scheduled, (s) => s.traversals) || 1), 3)
            : null,
        // Mean over the days that have data for that minute, so a gap on one day doesn't look like fewer vehicles.
        vehicles_per_minute: [...minutes.values()].sort((a, b) => a.t - b.t)
            .map((m) => ({
                t: m.t, minute: m.minute, vehicles: round(m.total / m.days, 1),
                // Only from days that count them apart, so these needn't add up to `vehicles`.
                ...(m.typedDays && { trams: round(m.trams / m.typedDays, 1), buses: round(m.buses / m.typedDays, 1) }),
            })),
        routes: [...byRoute.values()].map((rows) => ({
            ...rows[rows.length - 1],
            trips: sum(rows, (r) => r.trips),
            km: round(sum(rows, (r) => r.km), 1),
            lost_h: round(sum(rows, (r) => r.lost_h), 2),
            dwell_h: round(sum(rows, (r) => r.dwell_h), 2),
            // Percentiles can't be combined exactly from daily values: trip-weighted means of the daily figures.
            median_delay_s: weightedMean(rows, 'median_delay_s', 0),
            p90_delay_s: weightedMean(rows, 'p90_delay_s', 0),
            headway_cv: weightedMean(rows, 'headway_cv', 2),
            hours: addLineHours(rows),
        })),
    };
}

// The street-piece figures of a day's summary, in the place of the stop-to-stop ones.
const streetSummary = ({ streets, ...s }) => ({
    ...s,
    method_version: streets.method_version,
    traversals: streets.traversals,
    traversals_good: streets.traversals_good,
    free_flow: { ...streets.free_flow, segments: streets.free_flow.pieces },
});

// Only the pieces one line uses, with that line's sums.
function forLine(features, byPiece = {}) {
    return features.filter((f) => byPiece[f.properties.id])
        .map((f) => ({ ...f, properties: { ...f.properties, h: byPiece[f.properties.id] } }));
}

/**
 * from, to: YYYY-MM-DD, inclusive. types: day types to include. available: all processed days.
 * view: 'segments' (stop to stop) or 'streets' (~200 m pieces shared by lines); line: only that line's rides (streets only).
 * getJson(key): parsed object from the archive. get(key): its bytes, for the compact street files; without it, or
 * while a day has none, the days' GeoJSON is added up instead, which gives the same but takes much longer.
 */
export async function loadRange({ from, to, types = DAY_TYPES, available, getJson, get, view = 'segments', line = null }) {
    const processed = new Set(available);
    const wanted = datesBetween(from, to).filter((d) => types.includes(dayType(d)));
    // Dates outside the archive's lifetime were never expected, so they aren't "missing".
    const first = available.reduce((a, b) => (a < b ? a : b), '9999');
    const last = available.reduce((a, b) => (a > b ? a : b), '');
    const missing = wanted.filter((d) => !processed.has(d) && d > first && d < last);

    const all = await mapLimit(wanted.filter((d) => processed.has(d)), SUMMARY_CONCURRENCY, async (day) => {
        const summary = await getJson(`derived/${day}/summary.json`);
        const usable = view === 'streets' ? summary.streets && streetSummary(summary) : summary;
        return { day, summary: usable, method: usable?.method_version };
    });
    const found = all.filter((d) => d.summary);
    const method = pickMethod(found);
    const included = found.filter((d) => d.method === method);

    const typical = median(included.map((d) => d.summary.coverage.snapshots));
    const range = {
        from, to, types, missing,
        included: included.map(({ day }) => ({ day, type: dayType(day), holiday: holidayName(day) })),
        other_method: found.filter((d) => d.method !== method).map(({ day, method: m }) => ({ day, method_version: m })),
        // Processed before street pieces existed.
        without_streets: all.filter((d) => !d.summary).map((d) => d.day),
        // Processed without OpenStreetMap tags: no count of dwell near signals.
        untagged: included.filter((d) => !d.summary.osm).map((d) => d.day),
        // Processed before trams and buses were counted apart.
        without_vehicle_types: included.filter((d) => d.summary.vehicles_per_minute.some((m) => m.trams == null)).map((d) => d.day),
        // Processed before lines had figures per hour.
        without_line_hours: included.filter((d) => d.summary.routes.some((r) => !r.hours)).map((d) => d.day),
        sparse: included.map((d) => ({ day: d.day, hours: sparseHours(d.summary) })).filter((d) => d.hours.length),
        partial: included.filter((d) => d.summary.coverage.snapshots < PARTIAL_DAY_SHARE * typical).map((d) => d.day),
    };
    if (!included.length) return { range, summary: null, segments: { type: 'FeatureCollection', features: [] } };

    const done = (features) => ({
        range,
        summary: mergeSummaries(included.map((d) => d.summary)),
        segments: { type: 'FeatureCollection', features },
    });
    if (view === 'streets' && get) {
        const mapDate = method.split('/')[1]; // see Pieces.version in analytics/pieces.py
        const features = await loadStreets({ days: included.map((d) => d.day), mapDate, line, get });
        if (features) return done(features);
    }

    // Fetch in parallel but add in date order, dropping each day once it's added.
    const segments = new Map();
    const atOnce = view === 'streets' ? 1 : FETCH_CONCURRENCY; // those files are about twice the size
    for (let i = 0; i < included.length; i += atOnce) {
        const batch = await Promise.all(included.slice(i, i + atOnce)
            .map(async ({ day }) => {
                const { features } = await getJson(`derived/${day}/${view}.geojson`);
                return line ? forLine(features, (await getJson(`derived/${day}/street_lines.json`))[line]) : features;
            }));
        for (const features of batch) addFeatures(segments, features);
    }
    return done([...segments.values()].map(({ feature, h }) => ({ ...feature, properties: { ...feature.properties, h } })));
}
