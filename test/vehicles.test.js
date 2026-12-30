import test from 'node:test';
import assert from 'node:assert/strict';
import { createCachedLoader, createRouteTypes, dropStale, vehicleType } from '../src/vehicles.js';

test('simultaneous callers share one load, and the result is reused until it expires', async () => {
    let calls = 0;
    let time = 0;
    const get = createCachedLoader(async () => ++calls, 1000, () => time);
    assert.deepEqual(await Promise.all([get(), get(), get()]), [1, 1, 1]);
    time = 999;
    assert.equal(await get(), 1);
    time = 1000;
    assert.deepEqual(await Promise.all([get(), get()]), [2, 2]);
});

test('a failed load serves the last value and is not retried before the interval is up', async () => {
    let calls = 0;
    let time = 0;
    let fail = false;
    const get = createCachedLoader(async () => {
        calls++;
        if (fail) throw new Error('feed down');
        return `value ${calls}`;
    }, 1000, () => time);
    assert.equal(await get(), 'value 1');
    fail = true;
    time = 1000;
    assert.equal(await get(), 'value 1');
    assert.equal(await get(), 'value 1');
    assert.equal(calls, 2);
    fail = false;
    time = 2000;
    assert.equal(await get(), 'value 3');
});

test('without any value the failure reaches every caller', async () => {
    const get = createCachedLoader(async () => { throw new Error('feed down'); }, 1000);
    const results = await Promise.allSettled([get(), get()]);
    assert.deepEqual(results.map((r) => r.reason?.message), ['feed down', 'feed down']);
});

test('vehicles that stopped reporting are dropped', () => {
    const now = 1_000_000;
    const vehicles = [{ timestamp: String(now - 300) }, { timestamp: String(now - 301) }, { timestamp: undefined }];
    assert.deepEqual(dropStale(vehicles, now * 1000), [vehicles[0], vehicles[2]]);
});

test('vehicle type comes from the static GTFS, else from the line number', () => {
    const types = { 6: 0, 40: 3, 268: 3 };
    assert.equal(vehicleType('6', types), 'tram');
    assert.equal(vehicleType('40', types), 'bus');
    assert.equal(vehicleType('6'), 'tram');
    assert.equal(vehicleType('268'), 'bus');
    assert.equal(vehicleType(undefined, types), 'bus');
});

test('route types load in the background and survive a storage failure', async (t) => {
    t.mock.method(console, 'warn', () => {});
    let time = 0;
    let read = async () => Buffer.from('{"feed_version": "1", "route_types": {"40": 3}}');
    const routeTypes = createRouteTypes({ get: () => read() }, 1000, () => time);
    assert.deepEqual(routeTypes.current(), {});
    await new Promise(setImmediate);
    assert.deepEqual(routeTypes.current(), { 40: 3 });
    read = async () => { throw new Error('bucket down'); };
    time = 1000;
    routeTypes.current();
    await new Promise(setImmediate);
    assert.deepEqual(routeTypes.current(), { 40: 3 });
});
