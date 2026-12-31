import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { earlierInArchive, withPrevious } from '../src/previous-positions.js';
import { snapshotKey } from '../src/snapshot-key.js';

const T = Date.UTC(2026, 11, 31, 9, 0, 5) / 1000; // just after a full hour
const vehicle = (id, latitude, timestamp) => ({ id, position: { latitude, longitude: 16 }, timestamp: String(timestamp) });
const previous = (vehicles) => vehicles.map((v) => v.previous?.latitude ?? null);
const decode = (bytes) => JSON.parse(bytes);

function sequence(...states) {
    let i = 0;
    return async () => states[Math.min(i++, states.length - 1)];
}

function fakeArchive(snapshots) { // [fetch time in s, vehicles]
    const files = new Map(snapshots.map(([at, vehicles]) => [snapshotKey(new Date(at * 1000)), gzipSync(JSON.stringify(vehicles))]));
    return {
        list: async (prefix) => [...files.keys()].filter((key) => key.startsWith(prefix)).sort(),
        get: async (key) => files.get(key),
    };
}

test('vehicles that moved since the last snapshot carry their previous position', async () => {
    const first = [vehicle('a', 45.8, T), vehicle('b', 45.7, T)];
    const second = [vehicle('a', 45.81, T + 15), vehicle('b', 45.7, T + 15), vehicle('new', 45.6, T + 15)];
    const load = withPrevious(sequence(first, second, second));
    assert.deepEqual(previous(await load()), [null, null]);
    assert.deepEqual(previous(await load()), [45.8, null, null]);
    assert.deepEqual(previous(await load()), [45.8, null, null]); // the same snapshot again
    assert.equal(second[0].previous, undefined); // the loader's own data stays as it was
});

test('an old snapshot in memory is not used; the archive is asked instead', async () => {
    const asked = [];
    let now = 0;
    const load = withPrevious(sequence([vehicle('a', 45.8, T)], [vehicle('a', 45.9, T + 600)], [vehicle('a', 45.95, T + 1200)]), {
        now: () => now,
        findEarlier: async (vehicles) => { asked.push(vehicles[0].timestamp); return asked.length === 2 ? [vehicle('a', 45.89, T + 585)] : null; },
    });
    assert.deepEqual(previous(await load()), [null]);
    now += 600_000;
    assert.deepEqual(previous(await load()), [45.89]);
    now += 1000; // too soon for another search
    assert.deepEqual(previous(await load()), [null]);
    assert.equal(asked.length, 2);
});

test('positions are served when the search fails or takes too long', async () => {
    const now = [vehicle('a', 45.8, T)];
    const log = [];
    assert.deepEqual(await withPrevious(async () => now, { findEarlier: async () => { throw new Error('no bucket'); }, log: (m) => log.push(m) })(), now);
    assert.match(log[0], /no bucket/);
    assert.deepEqual(await withPrevious(async () => now, { findEarlier: () => new Promise(() => {}), maxWaitMs: 10 })(), now);
});

test('the archive gives the snapshot before the one served, across a full hour', async () => {
    const served = [vehicle('a', 45.83, T)];
    const find = earlierInArchive(fakeArchive([
        [T - 28, [vehicle('a', 45.81, T - 30)]],
        [T - 13, [vehicle('a', 45.82, T - 15)]], // in the hour before
        [T + 2, served],
        [T + 17, [vehicle('a', 45.84, T + 15)]], // already newer than what is served
    ]), decode);
    assert.equal((await find(served))[0].position.latitude, 45.82);
});

test('snapshots two minutes apart, the collector\'s slowest pace, still count', async () => {
    const first = [vehicle('a', 45.8, T)], second = [vehicle('a', 45.805, T + 120)];
    const load = withPrevious(sequence(first, second));
    await load();
    assert.deepEqual(previous(await load()), [45.8]);
    assert.deepEqual(await earlierInArchive(fakeArchive([[T + 2, first], [T + 122, second]]), decode)(second), first);
});

test('the archive gives nothing after a gap in the recording', async () => {
    const served = [vehicle('a', 45.83, T)];
    assert.equal(await earlierInArchive(fakeArchive([[T - 300, [vehicle('a', 45.8, T - 302)]], [T + 2, served]]), decode)(served), null);
    assert.equal(await earlierInArchive(fakeArchive([]), decode)(served), null);
});
