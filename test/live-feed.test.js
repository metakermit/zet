import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import ZagrebGTFSClient from '../src/index.js';
import { archiveFeed, directFeed, liveFeedSource } from '../src/live-feed.js';
import { feedConfig } from '../src/polite-feed.js';
import { LATEST_KEY } from '../src/snapshot-key.js';
import { encodeFeed, FEED } from './feed.js';

const client = new ZagrebGTFSClient();
await client.initialize();
const decode = (bytes) => client.decodeVehicles(bytes);
const feedAt = (timestamp) => encodeFeed(client.FeedMessage, { ...FEED, header: { ...FEED.header, timestamp } });

test('the source follows the environment', () => {
    assert.equal(liveFeedSource({}), 'direct');
    assert.equal(liveFeedSource({ ARCHIVE_S3_BUCKET: 'zet' }), 'archive');
    assert.equal(liveFeedSource({ RENDER: 'true' }), 'archive'); // never ZET from Render, even when misconfigured
    assert.equal(liveFeedSource({ ARCHIVE_S3_BUCKET: 'zet', LIVE_FEED_SOURCE: 'direct' }), 'direct');
    assert.equal(liveFeedSource({ LIVE_FEED_SOURCE: 'archive' }), 'archive');
    assert.throws(() => liveFeedSource({ LIVE_FEED_SOURCE: 'zet' }), /archive or direct/);
});

test('archive: serves the newest snapshot and decodes it once', async () => {
    let decodes = 0;
    const archive = {
        description: 'test archive',
        body: null,
        async get(key) {
            assert.equal(key, LATEST_KEY);
            if (!this.body) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            return this.body;
        },
    };
    const feed = archiveFeed(archive, (bytes) => { decodes++; return decode(bytes); });
    await assert.rejects(feed(), /collector hasn't written/);

    archive.body = gzipSync(feedAt(100));
    assert.deepEqual((await feed()).map((v) => v.id), ['v1', 'v2']);
    await feed();
    assert.equal(decodes, 1);
    archive.body = gzipSync(feedAt(111));
    await feed();
    assert.equal(decodes, 2);
});

test('direct: asks ZET no more often than the policy allows, whoever calls', async () => {
    let now = 1_000_000;
    const requests = [];
    let respond = () => new Response(feedAt(100), { headers: { ETag: '"a"' } });
    const feed = directFeed('http://zet.test/feed', decode, {
        config: feedConfig({ jitter: 0 }),
        fetch: async (url, init) => { requests.push(init.headers); return respond(); },
        now: () => now,
        log: () => {},
    });

    assert.equal((await feed()).length, 2);
    now += 5000;
    await feed();
    now += 5000;
    await feed();
    assert.equal(requests.length, 1);

    // 15 s after the first request: a conditional one, answered 304.
    now += 5000;
    respond = () => new Response(null, { status: 304 });
    assert.equal((await feed()).length, 2);
    assert.equal(requests.length, 2);
    assert.equal(requests[1]['If-None-Match'], '"a"');

    // A failure is reported until the backoff (30 s) is over; ZET isn't asked in between.
    now += 15000;
    respond = () => new Response('busy', { status: 503 });
    await assert.rejects(feed(), /HTTP 503, next request in 30 s/);
    now += 29000;
    await assert.rejects(feed(), /HTTP 503/);
    assert.equal(requests.length, 3);
    now += 1000;
    respond = () => new Response(feedAt(200), { headers: { ETag: '"b"' } });
    assert.equal((await feed()).length, 2);
    assert.equal(requests.length, 4);
});
