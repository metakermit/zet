// The date arithmetic behind the from/to picker (public/date-range.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays, addMonths, daysApart, monthWeeks, rangeLabel } from '../public/date-range.js';

test('steps across months, years and the clock change', () => {
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2026-10-24', 2), '2026-10-26');
    assert.equal(daysApart('2026-10-24', '2026-10-26'), 2);
    assert.equal(daysApart('2026-12-30', '2026-12-01'), 29);
});

test('moves by months, stopping at the end of a shorter one', () => {
    assert.equal(addMonths('2026-12-15', 1), '2027-01-15');
    assert.equal(addMonths('2027-01-31', 1), '2027-02-28');
    assert.equal(addMonths('2027-01-31', -2), '2026-11-30');
});

test('lays a month out in weeks from Monday', () => {
    const december = monthWeeks('2026-12'); // starts on a Tuesday
    assert.deepEqual(december[0].slice(0, 2), [null, '2026-12-01']);
    assert.deepEqual(december.at(-1), ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', null, null, null]);
    assert.ok(december.every((week) => week.length === 7));
    assert.equal(monthWeeks('2027-02').length, 4); // Monday 1st to Sunday 28th
});

test('names one day once and a range by both ends', () => {
    assert.equal(rangeLabel('2026-12-24', '2026-12-24'), '24 Dec 2026');
    assert.match(rangeLabel('2026-11-28', '2026-12-04'), /^28 Nov\s*–\s*4 Dec 2026$/);
});
