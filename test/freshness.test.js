import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import ZagrebGTFSClient from '../src/index.js';
import { snapshotKey } from '../src/archive.js';
import { checkFreshness, newestSnapshotKey } from '../src/freshness.js';

const NOW = Date.parse('2026-12-30T00:05:00Z');
const MINUTE = 60_000;
const client = new ZagrebGTFSClient();
await client.initialize();

// An archive holding one snapshot per [fetch time, feed header time].
function archiveOf(...snapshots) {
    const files = new Map(snapshots.map(([fetched, header]) => [
        snapshotKey(new Date(fetched)),
        gzipSync(client.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp: header / 1000 } }).finish()),
    ]));
    return {
        lists: 0,
        async list(prefix) { this.lists++; return [...files.keys()].filter((k) => k.startsWith(prefix)).sort(); },
        async get(key) { return files.get(key); },
    };
}
const check = (archive) => checkFreshness(archive, client.FeedMessage, { now: NOW });

test('fresh snapshots are ok, with one listing', async () => {
    const archive = archiveOf([NOW - 2 * MINUTE, NOW - 2 * MINUTE], [NOW - MINUTE, NOW - MINUTE]);
    const status = await check(archive);
    assert.equal(status.ok, true);
    assert.equal(status.snapshotAgeS, 60);
    assert.equal(archive.lists, 1);
});

test('finds the newest snapshot across an hour and day boundary', async () => {
    const archive = archiveOf([NOW - 7 * MINUTE, NOW - 7 * MINUTE]);
    assert.equal(await newestSnapshotKey(archive, { now: NOW }), 'raw/2026/12/29/23/20261229T235800Z.pb.gz');
    assert.equal((await check(archive)).ok, true);
});

test('an outage reports when snapshots stopped', async () => {
    const stopped = Date.parse('2026-12-25T20:23:15Z');
    const status = await check(archiveOf([stopped, stopped]));
    assert.equal(status.ok, false);
    assert.equal(status.lastSnapshotAt, '2026-12-25T20:23:15.000Z');
});

test('new snapshots of an old feed are not ok', async () => {
    const status = await check(archiveOf([NOW - MINUTE, NOW - 60 * MINUTE]));
    assert.equal(status.ok, false);
    assert.equal(status.feedAgeS, 3600);
});

test('an empty archive is not ok', async () => {
    assert.equal((await check(archiveOf())).ok, false);
});
