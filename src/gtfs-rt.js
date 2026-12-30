// Just enough of the protobuf wire format to tell a GTFS-RT FeedMessage from an
// error page and to read its header. No dependencies and no code generation, so
// it also runs in a Cloudflare Worker (protobufjs builds its decoders with
// `new Function`, which Workers don't allow).

const VARINT = 0;
const FIXED64 = 1;
const LEN = 2;
const FIXED32 = 5;

function reader(bytes, start = 0, end = bytes.length) {
    let pos = start;
    const fail = (what) => { throw new Error(`not a GTFS-RT feed: ${what}`); };

    function varint() {
        let value = 0;
        let scale = 1;
        for (let i = 0; i < 10; i++) {
            if (pos >= end) fail('truncated varint');
            const byte = bytes[pos++];
            // Multiplying instead of shifting keeps 64-bit timestamps exact up to 2^53.
            value += (byte & 0x7f) * scale;
            if (byte < 0x80) return value;
            scale *= 128;
        }
        return fail('varint too long');
    }

    return {
        get done() { return pos >= end; },
        // Returns { field, type, value } where value is a number, or [start, end) for LEN fields.
        next() {
            const tag = varint();
            const field = Math.floor(tag / 8);
            const type = tag % 8;
            if (field === 0) fail('field number 0');
            if (type === VARINT) return { field, type, value: varint() };
            const length = type === LEN ? varint() : type === FIXED64 ? 8 : type === FIXED32 ? 4 : fail(`wire type ${type}`);
            if (pos + length > end) fail('truncated field');
            const value = [pos, pos + length];
            pos += length;
            return { field, type, value };
        },
    };
}

// { version, timestamp, entities } of a FeedMessage; throws if the bytes aren't one.
// timestamp is the header's POSIX time in seconds, or 0 if the feed doesn't set it.
export function readFeedHeader(bytes) {
    let header = null;
    let entities = 0;
    const message = reader(bytes);
    while (!message.done) {
        const { field, type, value } = message.next();
        if (field === 1 && type === LEN) header = value;
        else if (field === 2 && type === LEN) entities++;
        // Anything else is an extension; a well-formed one has been skipped by next().
    }
    if (!header) throw new Error('not a GTFS-RT feed: no header');

    let version = null;
    let timestamp = 0;
    const fields = reader(bytes, header[0], header[1]);
    while (!fields.done) {
        const { field, type, value } = fields.next();
        if (field === 1 && type === LEN) version = new TextDecoder().decode(bytes.subarray(value[0], value[1]));
        else if (field === 3 && type === VARINT) timestamp = value;
    }
    if (!version || !/^\d+\.\d+$/.test(version)) throw new Error('not a GTFS-RT feed: no version in the header');
    return { version, timestamp, entities };
}
