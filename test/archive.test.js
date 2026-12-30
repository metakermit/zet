import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createArchive, isNotFound, snapshotKey } from '../src/archive.js';

test('snapshotKey uses UTC and pads every part', () => {
    assert.equal(snapshotKey(new Date('2026-03-04T05:06:07.890Z')), 'raw/2026/03/04/05/20260304T050607Z.pb.gz');
    // 00:30 in Zagreb is still the previous day in UTC.
    assert.equal(snapshotKey(new Date('2026-07-01T00:30:00+02:00')), 'raw/2026/06/30/22/20260630T223000Z.pb.gz');
    assert.equal(snapshotKey(new Date('2026-12-31T23:59:59Z'), 'other'), 'other/2026/12/31/23/20261231T235959Z.pb.gz');
});

test('filesystem archive', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'zet-archive-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const archive = createArchive({ ARCHIVE_DIR: dir });

    await t.test('returns the bytes that were put', async () => {
        const body = Buffer.from([0, 255, 10, 13]);
        await archive.put('raw/2026/01/02/03/b.pb.gz', body);
        assert.deepEqual(await archive.get('raw/2026/01/02/03/b.pb.gz'), body);
    });

    await t.test('lists keys under a prefix, sorted', async () => {
        await archive.put('raw/2026/01/02/03/a.pb.gz', 'a');
        await archive.put('derived/2026-01-02/summary.json', '{}');
        assert.deepEqual(await archive.list('raw/'), ['raw/2026/01/02/03/a.pb.gz', 'raw/2026/01/02/03/b.pb.gz']);
        assert.deepEqual(await archive.list('raw/1999/'), []);
    });

    await t.test('reports a missing key as not found', async () => {
        await assert.rejects(archive.get('raw/missing'), (error) => isNotFound(error));
    });
});

test('isNotFound covers S3 404s but not other errors', () => {
    assert.equal(isNotFound(Object.assign(new Error(), { status: 404 })), true);
    assert.equal(isNotFound(Object.assign(new Error(), { status: 503 })), false);
});

test('a bucket without credentials is refused, naming what is missing', () => {
    assert.throws(
        () => createArchive({ ARCHIVE_S3_BUCKET: 'b', ARCHIVE_S3_ENDPOINT: 'https://example.test' }),
        /ARCHIVE_S3_ACCESS_KEY_ID, ARCHIVE_S3_SECRET_ACCESS_KEY/,
    );
});
