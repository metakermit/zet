import test from 'node:test';
import assert from 'node:assert/strict';
import ZagrebGTFSClient from '../src/index.js';
import { encodeFeed, TIMESTAMP } from './feed.js';

const client = new ZagrebGTFSClient();
await client.initialize();

test('decodes vehicle positions and drops other entities', () => {
    const vehicles = client.decodeVehicles(encodeFeed(client.FeedMessage));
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

test('a feed without entities gives no vehicles', () => {
    assert.deepEqual(client.decodeVehicles(encodeFeed(client.FeedMessage, { header: { gtfsRealtimeVersion: '2.0' } })), []);
});

test('bodies that are not a feed are rejected', () => {
    assert.throws(() => client.decodeVehicles(Buffer.from('<html>maintenance</html>')));
});
