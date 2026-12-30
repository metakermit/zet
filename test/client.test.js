import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { encodeFeed, TIMESTAMP } from './feed.js';

// src/index.js reads the feed URL when it is imported, so the fake feed has to be up first.
let respond;
const upstream = createServer((req, res) => respond(res)).listen(0, '127.0.0.1');
await once(upstream, 'listening');
test.after(() => upstream.close());
process.env.GTFS_REALTIME_URL = `http://127.0.0.1:${upstream.address().port}/`;
const { default: ZagrebGTFSClient } = await import('../src/index.js');

test('decodes vehicle positions and drops other entities', async () => {
    const client = new ZagrebGTFSClient();
    await client.initialize();
    respond = (res) => res.end(encodeFeed(client.FeedMessage));

    const vehicles = await client.getVehiclePositions();
    assert.deepEqual(vehicles.map((v) => v.id), ['v1', 'v2']);
    const [tram] = vehicles;
    assert.equal(tram.vehicleId, '2301');
    assert.equal(tram.trip.tripId, '0_1_601_6_10001');
    assert.equal(tram.trip.routeId, '6');
    assert.equal(tram.timestamp, String(TIMESTAMP - 5));
    // Positions are 32-bit floats in the feed.
    assert.ok(Math.abs(tram.position.latitude - 45.8131) < 1e-5);
    assert.ok(Math.abs(tram.position.longitude - 15.9775) < 1e-5);
});

test('a feed without entities gives no vehicles', async () => {
    const client = new ZagrebGTFSClient();
    await client.initialize();
    respond = (res) => res.end(encodeFeed(client.FeedMessage, { header: { gtfsRealtimeVersion: '2.0' } }));
    assert.deepEqual(await client.getVehiclePositions(), []);
});

test('HTTP errors and bodies that are not a feed are rejected', async (t) => {
    t.mock.method(console, 'error', () => {});
    const client = new ZagrebGTFSClient();
    respond = (res) => { res.statusCode = 503; res.end(); };
    await assert.rejects(client.getVehiclePositions(), /503/);
    respond = (res) => res.end('<html>maintenance</html>');
    await assert.rejects(client.getVehiclePositions());
});
