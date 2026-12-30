import test from 'node:test';
import assert from 'node:assert/strict';
import { createMotion } from '../public/vehicle-motion.js';

const A = [45.8, 15.97], B = [45.801, 15.972], C = [45.802, 15.972];
const near = (actual, expected) => actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 1e-9, `${actual} is not ${expected}`));
const setup = () => createMotion({ glideMs: 1000, maxGlideM: 600 });

test('a new vehicle appears where it is reported', () => {
    const motion = setup();
    assert.deepEqual(motion.report('v', A, 0), A);
    assert.deepEqual(motion.moving(10), []);
});

test('a vehicle glides to its next position and then rests', () => {
    const motion = setup();
    motion.report('v', A, 0);
    near(motion.report('v', B, 5000), A);
    near(motion.moving(5500)[0][1], [45.8005, 15.971]);
    assert.deepEqual(motion.moving(6200), [['v', B]]);
    assert.deepEqual(motion.moving(6300), []);
});

test('repeating a position does not restart the glide', () => {
    const motion = setup();
    motion.report('v', A, 0);
    motion.report('v', B, 0);
    near(motion.report('v', [...B], 500), [45.8005, 15.971]);
    near(motion.moving(750)[0][1], [45.80075, 15.9715]);
});

test('a position that arrives mid-glide continues from where the vehicle is drawn', () => {
    const motion = setup();
    motion.report('v', A, 0);
    motion.report('v', B, 0);
    near(motion.report('v', C, 500), [45.8005, 15.971]);
    near(motion.moving(1500)[0][1], C);
});

test('a vehicle is placed directly after a long jump, or when motion is off', () => {
    const motion = setup();
    motion.report('v', A, 0);
    assert.deepEqual(motion.report('v', [45.81, 15.97], 0), [45.81, 15.97]);
    assert.deepEqual(motion.moving(100), []);
    assert.deepEqual(motion.report('v', [45.811, 15.97], 200, false), [45.811, 15.97]);
    assert.deepEqual(motion.moving(300), []);
});

test('turning motion off mid-glide finishes the move at once', () => {
    const motion = setup();
    motion.report('v', A, 0);
    motion.report('v', B, 0);
    assert.deepEqual(motion.report('v', B, 500, false), B);
    assert.deepEqual(motion.moving(600), []);
});

test('a forgotten vehicle stops moving', () => {
    const motion = setup();
    motion.report('v', A, 0);
    motion.report('v', B, 0);
    motion.forget('v');
    assert.deepEqual(motion.moving(100), []);
});
