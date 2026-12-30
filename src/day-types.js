import { readFileSync } from 'fs';

// Day type of a service date (YYYY-MM-DD). Mirrors analytics/day_types.py; both read holidays.json.
// Computed from the date rather than stored, so days processed earlier need no backfill.
const holidays = JSON.parse(readFileSync(new URL('../analytics/holidays.json', import.meta.url), 'utf8'));
const DAY_MS = 86400000;

export const DAY_TYPES = ['weekday', 'saturday', 'sunday', 'holiday'];

// Gregorian Easter Sunday as UTC milliseconds (anonymous Gregorian algorithm).
function easterMs(year) {
    const div = (x, y) => Math.floor(x / y);
    const a = year % 19, b = div(year, 100), c = year % 100;
    const h = (19 * a + b - div(b, 4) - div(b - div(b + 8, 25) + 1, 3) + 15) % 30;
    const k = (32 + 2 * (b % 4) + 2 * div(c, 4) - h - (c % 4)) % 7;
    const m = div(a + 11 * h + 22 * k, 451);
    const n = h + k - 7 * m + 114;
    return Date.UTC(year, div(n, 31) - 1, (n % 31) + 1);
}

export function holidayName(day) {
    const ms = Date.parse(`${day}T00:00:00Z`);
    const offset = Math.round((ms - easterMs(+day.slice(0, 4))) / DAY_MS);
    return holidays.fixed[day.slice(5)] ?? holidays.days_after_easter[offset] ?? null;
}

export function dayType(day) {
    if (holidayName(day)) return 'holiday';
    return { 6: 'saturday', 0: 'sunday' }[new Date(`${day}T00:00:00Z`).getUTCDay()] ?? 'weekday';
}

// A real calendar date in YYYY-MM-DD form (rejects 2026-02-30).
export function isDate(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
    const ms = Date.parse(`${day}T00:00:00Z`);
    return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

// Every date from `from` to `to`, inclusive.
export function datesBetween(from, to) {
    const out = [];
    for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.parse(`${to}T00:00:00Z`); ms += DAY_MS) {
        out.push(new Date(ms).toISOString().slice(0, 10));
    }
    return out;
}
