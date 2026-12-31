import { gunzip } from 'zlib';
import { promisify } from 'util';
import { isNotFound } from './archive.js';

// Reads the nightly job's compact street files (analytics/street_sums.py describes the format)
// and adds up days without parsing tens of megabytes of JSON per day.

const unzip = promisify(gunzip);
const FORMAT = 1;
const TYPES = { u2: Uint16Array, u4: Uint32Array, f4: Float32Array }; // little-endian, like every machine this runs on
// Place of each sum in an hour's row. Place 6, delay growth, doesn't exist per street piece.
const PLACE = { n: 0, duration_s: 1, dwell_s: 2, stopped_s: 3, running_s: 4, lost_s: 5, dwell_signal_s: 7 };
const ROW = 8;

export async function decodeSums(bytes) {
    const body = await unzip(bytes);
    const start = 4 + body.readUInt32LE(0);
    const header = JSON.parse(body.toString('utf8', 4, start));
    if (header.format !== FORMAT) throw new Error(`unknown street sums format ${header.format}`);
    const columns = {};
    let at = body.byteOffset + start;
    for (const [name, type] of header.columns) {
        const size = header.rows * TYPES[type].BYTES_PER_ELEMENT;
        columns[name] = new TYPES[type](body.buffer.slice(at, at + size)); // a copy, because typed arrays need alignment
        at += size;
    }
    return { ...header, columns };
}

const byNumber = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

// Adds up days, oldest first. pieces: pieces.geojson; line: only that line's rides, and only the pieces it uses.
export class StreetTotals {
    constructor(pieces, line = null) {
        this.features = pieces.features;
        this.line = line;
        this.number = new Map(this.features.map((f, i) => [f.properties.id, i]));
        const n = this.features.length;
        // One block for all pieces: looking up an object per row would take most of the time.
        this.sums = new Float64Array(n * 24 * ROW);
        this.hasHour = new Uint8Array(n * 24);
        this.freeFlow = new Array(n).fill(null);
        this.lines = Array.from({ length: n }, () => new Set());
    }

    add(day) {
        const { piece, line, hour } = day.columns;
        const only = this.line === null ? -1 : day.lines.indexOf(this.line);
        const number = Int32Array.from(day.pieces, (id) => {
            const i = this.number.get(id);
            if (i === undefined) throw new Error(`street piece ${id} is missing from pieces.geojson`);
            return i;
        });
        day.free_flow_s.forEach((s, i) => { this.freeFlow[number[i]] = s ?? this.freeFlow[number[i]]; });

        const from = [], cells = [];
        for (let r = 0; r < day.rows; r++) {
            const i = number[piece[r]];
            // Which lines share the piece matters also when only one is shown. A line's rows on a piece come together.
            if (!r || piece[r] !== piece[r - 1] || line[r] !== line[r - 1]) this.lines[i].add(day.lines[line[r]]);
            if (this.line !== null && line[r] !== only) continue;
            from.push(r);
            cells.push(i * 24 + hour[r]);
            this.hasHour[i * 24 + hour[r]] = 1;
        }
        const { sums } = this;
        for (const [name, place] of Object.entries(PLACE)) {
            const column = Float64Array.from(day.columns[name]); // one type, which keeps the loop below fast
            for (let k = 0; k < cells.length; k++) sums[cells[k] * ROW + place] += column[from[k]];
        }
    }

    // GeoJSON features laid out like those of streets.geojson.
    result() {
        const out = [];
        this.features.forEach((f, i) => {
            const h = {};
            for (let cell = i * 24; cell < (i + 1) * 24; cell++) {
                if (!this.hasHour[cell]) continue;
                const row = Array.from(this.sums.subarray(cell * ROW, (cell + 1) * ROW));
                row[0] = Math.round(row[0] * 100) / 100;
                h[cell - i * 24] = row;
            }
            if (Object.keys(h).length) {
                out.push({ ...f, properties: { ...f.properties, routes: [...this.lines[i]].sort(byNumber), free_flow_s: this.freeFlow[i], h } });
            }
        });
        return out;
    }
}

// The days' features added up, or null when a day (or the map) has no compact file yet.
// get(key): bytes from the archive.
export async function loadStreets({ days, mapDate, line, get }) {
    const AT_ONCE = 4; // about 5 MB each once unpacked
    try {
        const total = new StreetTotals(JSON.parse(await get(`streets/${mapDate}/pieces.geojson`)), line);
        for (let i = 0; i < days.length; i += AT_ONCE) {
            const batch = await Promise.all(days.slice(i, i + AT_ONCE)
                .map(async (day) => decodeSums(await get(`derived/${day}/street_sums.bin.gz`))));
            for (const day of batch) total.add(day);
        }
        return total.result();
    } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
    }
}
