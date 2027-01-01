import test from 'node:test';
import assert from 'node:assert/strict';
import { dayType, holidayName, isDate } from '../src/day-types.js';
import { loadRange, pickMethod } from '../src/analytics-range.js';

test('day types, with movable holidays', () => {
    const cases = {
        '2026-12-28': 'weekday', '2026-12-19': 'saturday', '2026-12-20': 'sunday',
        '2026-12-25': 'holiday', '2026-12-26': 'holiday', // a Friday and a Saturday
        '2026-12-24': 'weekday', '2026-12-31': 'weekday',
        '2026-04-03': 'weekday', // Good Friday is a working day
        '2026-04-05': 'holiday', '2026-04-06': 'holiday', '2026-06-04': 'holiday',
        '2027-03-28': 'holiday', '2027-03-29': 'holiday', '2027-05-27': 'holiday',
        '2038-04-25': 'holiday', // latest possible Easter
    };
    for (const [day, type] of Object.entries(cases)) assert.equal(dayType(day), type, day);
    assert.equal(holidayName('2027-05-27'), 'Corpus Christi');
});

test('isDate rejects impossible dates', () => {
    assert.ok(isDate('2028-02-29'));
    for (const bad of ['2026-02-29', '2026-13-01', '2026-1-1', 'undefined', '../../etc']) assert.ok(!isDate(bad), bad);
});

test('pickMethod takes the most common method, then the newest', () => {
    assert.equal(pickMethod([{ method: 'a' }, { method: 'a' }, { method: 'b' }]), 'a');
    assert.equal(pickMethod([{ method: 'a' }, { method: 'b' }]), 'b');
});

const summary = (over = {}) => ({
    method_version: 'm1', static_feed_version: '1', coverage: { snapshots: 1000 }, traversals: 10, traversals_good: 9,
    free_flow: {}, km_driven: 5, observed_vs_scheduled: 1, vehicles_per_minute: [{ t: 300, minute: '05:00', vehicles: 10 }],
    routes: [{ route_id: '6', trips: 10, km: 5, lost_h: 1, dwell_h: 1, median_delay_s: 60, p90_delay_s: 100, headway_cv: null }], ...over,
});
const geo = (...segs) => ({ features: segs.map(([id, h, extra]) => ({ type: 'Feature', geometry: null, properties: { id, h, ...extra } })) });

function archive(days) {
    const files = Object.fromEntries(Object.entries(days).flatMap(([d, [s, g]]) => [
        [`derived/${d}/summary.json`, s], [`derived/${d}/segments.geojson`, g]]));
    return { available: Object.keys(days).reverse(), getJson: async (k) => structuredClone(files[k]) };
}

const DAYS = {
    '2026-12-21': [summary(), geo(['a', { 8: [1, 100] }, { free_flow_s: 1 }])],
    '2026-12-22': [summary({ method_version: 'old' }), geo(['a', { 8: [99, 9900] }])],
    // 23 December isn't processed
    '2026-12-24': [summary({ coverage: { snapshots: 100 }, vehicles_per_minute: [] }), geo(['a', { 8: [2, 50], 9: [1, 5] }, { free_flow_s: 2 }], ['b', { 9: [1, 7] }])],
    '2026-12-25': [summary(), geo(['b', { 9: [1, 3] }])],
    '2026-12-28': [summary({ routes: [{ ...summary().routes[0], trips: 30, median_delay_s: 100 }] }), geo(['a', { 8: [1, 1] }, { free_flow_s: 3 }])],
};

test('loadRange sums days, takes tags from the newest, and reports what it left out', async () => {
    const r = await loadRange({ from: '2026-12-01', to: '2026-12-31', types: ['weekday'], ...archive(DAYS) });
    assert.deepEqual(r.range.included.map((d) => d.day), ['2026-12-21', '2026-12-24', '2026-12-28']);
    assert.deepEqual(r.range.other_method, [{ day: '2026-12-22', method_version: 'old' }]);
    assert.deepEqual(r.range.missing, ['2026-12-23']); // not the dates before or after the archive
    assert.deepEqual(r.range.partial, ['2026-12-24']);
    const a = r.segments.features.find((f) => f.properties.id === 'a').properties;
    assert.deepEqual(a, { id: 'a', free_flow_s: 3, h: { 8: [4, 151], 9: [1, 5] } });
    assert.equal(r.summary.km_driven, 15);
    assert.equal(r.summary.routes[0].median_delay_s, 84); // (60*10 + 60*10 + 100*30) / 50
    assert.equal(r.summary.routes[0].headway_cv, null);
    assert.equal(r.summary.vehicles_per_minute[0].vehicles, 10); // mean over days with data, not over all days
});

test('loadRange keeps tags and signal dwell when only some days have them', async () => {
    const r = await loadRange({ from: '2026-12-01', to: '2026-12-31', ...archive({
        '2026-12-21': [summary(), geo(['a', { 8: [1, 2] }])],
        '2026-12-22': [summary({ osm: {} }), geo(['a', { 8: [1, 2, 5] }, { separation: 'mixed' }])],
        '2026-12-23': [summary(), geo(['a', { 8: [1, 2] }])],
    }) });
    assert.deepEqual(r.segments.features[0].properties, { id: 'a', separation: 'mixed', h: { 8: [3, 6, 5] } });
    assert.deepEqual(r.range.untagged, ['2026-12-21', '2026-12-23']);
});

test('loadRange averages trams and buses over the days that count them apart', async () => {
    const minute = (over) => ({ vehicles_per_minute: [{ t: 300, minute: '05:00', ...over }] });
    const days = {
        '2026-12-21': [summary(minute({ vehicles: 40 })), geo()],
        '2026-12-22': [summary(minute({ vehicles: 30, trams: 10, buses: 20 })), geo()],
        '2026-12-23': [summary(minute({ vehicles: 20, trams: 0, buses: 20 })), geo()],
    };
    const r = await loadRange({ from: '2026-12-21', to: '2026-12-23', ...archive(days) });
    assert.deepEqual(r.summary.vehicles_per_minute, [{ t: 300, minute: '05:00', vehicles: 30, trams: 5, buses: 20 }]);
    assert.deepEqual(r.range.without_vehicle_types, ['2026-12-21']);

    const old = await loadRange({ from: '2026-12-21', to: '2026-12-21', ...archive(days) });
    assert.deepEqual(old.summary.vehicles_per_minute, [{ t: 300, minute: '05:00', vehicles: 40 }]);
});

test('loadRange adds up figures per line and hour over the days that have them', async () => {
    const day = (hours) => [summary({ routes: [{ ...summary().routes[0], ...(hours && { hours }) }] }), geo()];
    const days = { '2026-12-21': day({ 8: [1, 0, 2.5] }), '2026-12-22': day({ 8: [2, 1, 0.1], 9: [1, 1, 1] }), '2026-12-23': day() };
    const r = await loadRange({ from: '2026-12-21', to: '2026-12-23', ...archive(days) });
    assert.deepEqual(r.summary.routes[0].hours, { 8: [3, 1, 2.6], 9: [1, 1, 1] });
    assert.deepEqual(r.range.without_line_hours, ['2026-12-23']);
});

test('loadRange names the hours in which most rides were left out', async () => {
    const day = (traversals_by_hour) => [summary({ traversals_by_hour }), geo()];
    const r = await loadRange({ from: '2026-12-21', to: '2026-12-23', ...archive({
        '2026-12-21': day({ 10: [10, 100], 7: [49, 100], 8: [50, 100], 3: [0, 49] }), '2026-12-22': day({ 8: [90, 100] }), '2026-12-23': day(),
    }) });
    assert.deepEqual(r.range.sparse, [{ day: '2026-12-21', hours: [7, 10] }]);
});

test('loadRange with holidays only, and with nothing', async () => {
    const holiday = await loadRange({ from: '2026-12-21', to: '2026-12-28', types: ['holiday'], ...archive(DAYS) });
    assert.deepEqual(holiday.range.included, [{ day: '2026-12-25', type: 'holiday', holiday: 'Christmas Day' }]);
    const none = await loadRange({ from: '2026-12-23', to: '2026-12-23', ...archive(DAYS) });
    assert.equal(none.summary, null);
    assert.deepEqual(none.segments.features, []);
});

test('loadRange with street pieces, for all lines and for one', async () => {
    const streets = (over = {}) => summary({ streets: { method_version: 's1/map', traversals: 40, traversals_good: 30, free_flow: { pieces: 2 }, ...over } });
    const files = {
        '2026-12-21': [streets(), geo(['p1', { 8: [2, 20] }], ['p2', { 8: [1, 10] }]), { 6: { p1: { 8: [1, 5] } } }],
        '2026-12-22': [summary(), null, null], // processed before street pieces
        '2026-12-23': [streets({ method_version: 's1/oldmap' }), geo(), {}],
        '2026-12-24': [streets(), geo(['p1', { 8: [3, 30] }]), { 6: { p1: { 9: [1, 7] } }, 11: {} }],
    };
    const available = Object.keys(files).reverse();
    const getJson = async (k) => {
        const [, day, file] = k.split('/');
        return structuredClone(files[day][['summary.json', 'streets.geojson', 'street_lines.json'].indexOf(file)]);
    };
    const ask = { from: '2026-12-21', to: '2026-12-24', available, getJson, view: 'streets' };
    const all = await loadRange(ask);
    assert.deepEqual(all.range.included.map((d) => d.day), ['2026-12-21', '2026-12-24']);
    assert.deepEqual(all.range.without_streets, ['2026-12-22']);
    assert.deepEqual(all.range.other_method, [{ day: '2026-12-23', method_version: 's1/oldmap' }]);
    assert.deepEqual([all.summary.traversals, all.summary.free_flow.segments, all.summary.km_driven], [80, 2, 10]);
    assert.deepEqual(all.segments.features.map((f) => f.properties), [{ id: 'p1', h: { 8: [5, 50] } }, { id: 'p2', h: { 8: [1, 10] } }]);
    const one = await loadRange({ ...ask, line: '6' });
    assert.deepEqual(one.segments.features.map((f) => f.properties), [{ id: 'p1', h: { 8: [1, 5], 9: [1, 7] } }]);
    assert.deepEqual((await loadRange({ ...ask, line: '99' })).segments.features, []);
});
