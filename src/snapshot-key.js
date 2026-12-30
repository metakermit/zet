// Where snapshots live in the archive. No Node APIs here: the Cloudflare collector imports this too.

const pad = (n, width = 2) => String(n).padStart(width, '0');

// raw/YYYY/MM/DD/HH/YYYYMMDDTHHMMSSZ.pb.gz, all in UTC (fetch time).
export function snapshotKey(date, prefix = 'raw') {
    const y = date.getUTCFullYear();
    const mo = pad(date.getUTCMonth() + 1);
    const d = pad(date.getUTCDate());
    const h = pad(date.getUTCHours());
    const mi = pad(date.getUTCMinutes());
    const s = pad(date.getUTCSeconds());
    return `${prefix}/${y}/${mo}/${d}/${h}/${y}${mo}${d}T${h}${mi}${s}Z.pb.gz`;
}

// A copy of the newest snapshot, overwritten on every new one. The live map reads
// this single key instead of listing the archive or asking ZET itself.
export const LATEST_KEY = 'live/latest.pb.gz';

// ZET's static GTFS zip as the collector last saw it, and what it knows about it
// (ETag, Last-Modified, when it was fetched). The nightly job loads from here.
export const STATIC_ZIP_KEY = 'gtfs-static/latest.zip';
export const STATIC_META_KEY = 'gtfs-static/latest.json';
