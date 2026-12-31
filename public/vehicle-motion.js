// Moves vehicles smoothly between reported positions. No map code here, so it can be tested in Node.

// How long the collector waits between two snapshots at its normal pace, so a vehicle arrives when
// its next position is due. When snapshots come further apart, vehicles get there quicker than in
// reality and then stand still: better than being drawn minutes behind the newest report.
export const GLIDE_MS = 15000;
// Further than this between two reports means a gap in the data: place the vehicle, don't fly it.
export const MAX_GLIDE_M = 1000;

const metres = ([lat1, lon1], [lat2, lon2]) => Math.hypot((lat2 - lat1) * 111200, (lon2 - lon1) * 77600);

export function createMotion({ glideMs = GLIDE_MS, maxGlideM = MAX_GLIDE_M } = {}) {
    const vehicles = new Map(); // id -> { from, to, startedAt }; from is null once it has arrived

    function at(vehicle, now) {
        if (!vehicle.from) return vehicle.to;
        const share = Math.min(1, Math.max(0, (now - vehicle.startedAt) / glideMs));
        return vehicle.from.map((start, i) => start + (vehicle.to[i] - start) * share);
    }

    return {
        // Tells where a vehicle is reported, and returns where to draw it now. Repeating the same
        // position changes nothing, so this can be called on every render.
        report(id, position, now, animate = true) {
            const known = vehicles.get(id);
            if (known && animate && known.to[0] === position[0] && known.to[1] === position[1]) return at(known, now);
            const from = known && animate ? at(known, now) : null;
            const glides = from && metres(from, position) <= maxGlideM;
            vehicles.set(id, { from: glides ? from : null, to: position, startedAt: now });
            return glides ? from : position;
        },
        // [id, position] for every vehicle under way, the last time exactly at its reported position.
        moving(now) {
            const moves = [];
            for (const [id, vehicle] of vehicles) {
                if (!vehicle.from) continue;
                if (now - vehicle.startedAt >= glideMs) vehicle.from = null;
                moves.push([id, at(vehicle, now)]);
            }
            return moves;
        },
        forget(id) {
            vehicles.delete(id);
        },
    };
}
