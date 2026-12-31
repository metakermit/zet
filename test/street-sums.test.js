import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { decodeSums, loadStreets } from '../src/street-sums.js';

// Written by analytics/tests/test_street_sums.py, which checks that the job still writes the same.
const sums = await readFile(new URL('./fixtures/street_sums.bin.gz', import.meta.url));
const pieces = (...ids) => Buffer.from(JSON.stringify({
    features: ids.map((id) => ({ type: 'Feature', geometry: { type: 'LineString' }, properties: { id, street: 'Ilica' } })),
}));
const notFound = () => Object.assign(new Error('not found'), { status: 404 });

function load(files, line = null) {
    const get = async (key) => {
        if (!files[key]) throw notFound();
        return files[key];
    };
    return loadStreets({ days: ['2026-12-01', '2026-12-02'], mapDate: '2026-12-30', line, get });
}
const files = {
    'streets/2026-12-30/pieces.geojson': pieces('t1.0', 't1.1', 't9.0'),
    'derived/2026-12-01/street_sums.bin.gz': sums,
    'derived/2026-12-02/street_sums.bin.gz': sums,
};

test('decodeSums reads what the nightly job writes', async () => {
    const day = await decodeSums(sums);
    assert.deepEqual([day.rows, day.lines, day.free_flow_s], [4, ['6', '11'], [30.5, null]]);
    assert.deepEqual([...day.columns.duration_s], [70000, 40, 50, 90]);
});

test('loadStreets adds up days and lines', async () => {
    const features = await load(files);
    assert.deepEqual(features.map((f) => f.properties), [
        { id: 't1.0', street: 'Ilica', routes: ['6', '11'], free_flow_s: 30.5,
            h: { 7: [3, 140000, 20, 40, 139940, 60, 0, 10], 8: [6.5, 260, 10, 12, 238, 18, 0, 2] } },
        { id: 't1.1', street: 'Ilica', routes: ['6'], free_flow_s: null, h: { 8: [2, 100, 0, 0, 100, 6, 0, 0] } },
    ]);
});

test('loadStreets shows one line, still naming the others on its pieces', async () => {
    const [only, ...rest] = await load(files, '11');
    assert.deepEqual([only.properties.routes, only.properties.h, rest], [['6', '11'], { 8: [4.5, 180, 10, 12, 158, 14, 0, 2] }, []]);
    assert.deepEqual(await load(files, '99'), []);
});

test('loadStreets gives up when a file is not there yet, and fails on a storage error', async () => {
    for (const key of Object.keys(files)) assert.equal(await load({ ...files, [key]: null }), null);
    await assert.rejects(loadStreets({ days: [], mapDate: 'x', line: null, get: async () => { throw new Error('timeout'); } }), /timeout/);
    await assert.rejects(load({ ...files, 'streets/2026-12-30/pieces.geojson': pieces('t1.0') }), /t1\.1 is missing/);
});
