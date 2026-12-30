import test from 'node:test';
import assert from 'node:assert/strict';
import { UploadQueue } from '../src/upload-queue.js';

const item = (key) => ({ key, body: key });

test('uploads one at a time, in order, retrying failures', async () => {
    const done = [];
    let active = 0;
    let failures = 2;
    const queue = new UploadQueue({
        maxPending: 10,
        minRetryMs: 1,
        put: async (key) => {
            assert.equal(++active, 1);
            await new Promise(setImmediate);
            active--;
            if (failures-- > 0) throw new Error('down');
            done.push(key);
        },
    });
    ['a', 'b', 'c'].forEach((key) => queue.push(item(key)));
    await queue.drain(1000);
    assert.deepEqual(done, ['a', 'b', 'c']);
    assert.equal(queue.size, 0);
});

test('drops the oldest when full, even while it is uploading', async () => {
    const done = [];
    let dropped = 0;
    let fail;
    const queue = new UploadQueue({
        maxPending: 2,
        minRetryMs: 1,
        onDropped: () => { dropped++; },
        put: (key) => {
            if (key === 'a') return new Promise((_, reject) => { fail = reject; });
            done.push(key);
            return Promise.resolve();
        },
    });
    ['a', 'b', 'c'].forEach((key) => queue.push(item(key)));
    fail(new Error('down'));
    await queue.drain(1000);
    assert.deepEqual(done, ['b', 'c']);
    assert.equal(dropped, 1);
});

test('drain cuts a long backoff short', async () => {
    let attempts = 0;
    let failed;
    const firstFailure = new Promise((resolve) => { failed = resolve; });
    const queue = new UploadQueue({
        maxPending: 10,
        minRetryMs: 60000,
        maxRetryMs: 60000,
        onError: () => setImmediate(failed),
        put: async () => { if (++attempts === 1) throw new Error('down'); },
    });
    queue.push(item('a'));
    await firstFailure;
    await queue.drain(1000);
    assert.equal(queue.size, 0);
});
