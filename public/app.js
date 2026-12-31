// Live map: every vehicle in the feed as a line-number marker, a list of the lines running now,
// and a card for the vehicle you pick. Positions come from /api/vehicles.
import { createMotion } from './vehicle-motion.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const phone = matchMedia('(max-width: 700px)');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

const map = L.map('map', { zoomControl: false }).setView([45.8150, 15.9819], 13);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

// What the visitor has chosen. `line` is a row picked from the list, `q` what they typed.
const state = { mode: 'all', q: '', line: null, selected: null };
let vehicles = [];
let lastOk = null; // time of the last answer from the server
let failed = false;
const markers = new Map(); // id -> marker
const motion = createMotion(); // where each marker is drawn between two reports
const tracks = new Map(); // id -> { lat, lon, heading }

const labelOf = (v) => String(v.trip?.routeId || v.label || v.vehicleId || '?');
const clock = (ms) => new Date(ms).toLocaleTimeString('en-GB');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function matches(v) {
    if (state.mode !== 'all' && v.type !== state.mode) return false;
    if (state.line) return labelOf(v) === state.line;
    return !state.q || labelOf(v).toLowerCase().startsWith(state.q);
}

// The feed has no direction of travel, so take it from the last move of at least a few metres.
function track(v) {
    const { latitude: lat, longitude: lon, bearing } = v.position;
    const seen = tracks.get(v.id) ?? (v.previous && { lat: v.previous.latitude, lon: v.previous.longitude, heading: null });
    let heading = seen?.heading ?? null;
    if (bearing) heading = bearing;
    else if (seen) {
        const north = (lat - seen.lat) * 111200, east = (lon - seen.lon) * 77600;
        if (Math.hypot(north, east) < 8) return heading;
        heading = (Math.atan2(east, north) * 180) / Math.PI;
    }
    tracks.set(v.id, { lat, lon, heading });
    return heading;
}

function icon(v, heading, selected) {
    const label = labelOf(v);
    let nub = '';
    if (heading != null) {
        // Sit the arrow just outside the label, whichever way it points.
        const a = ((heading - 90) * Math.PI) / 180, halfW = 9 + 4.5 * label.length, halfH = 12;
        const d = 1 / Math.hypot(Math.cos(a) / halfW, Math.sin(a) / halfH) + 6;
        nub = `<span class="veh-nub" style="transform: translate(${(d * Math.cos(a)).toFixed(1)}px, ${(d * Math.sin(a)).toFixed(1)}px) rotate(${Math.round(heading - 90)}deg)"></span>`;
    }
    return L.divIcon({
        className: `veh-icon veh-${v.type}${selected ? ' veh-sel' : ''}`,
        html: `${nub}<span class="veh-label">${esc(label)}</span>`,
        iconSize: [44, 44],
        iconAnchor: [22, 22],
    });
}

function select(id) {
    state.selected = id;
    if (id) openSheet(true);
    render();
}

function openSheet(open) {
    $('sheet').classList.toggle('open', open);
    $('sheet-handle').setAttribute('aria-expanded', open);
    $('sheet-handle').setAttribute('aria-label', open ? 'Hide the list of lines' : 'Show the list of lines');
    map.invalidateSize();
}

function renderMarkers() {
    const seen = new Set();
    for (const v of vehicles) {
        if (!v.position?.latitude || !v.position?.longitude) continue;
        seen.add(v.id);
        const heading = track(v);
        const selected = v.id === state.selected;
        const key = `${v.type} ${labelOf(v)} ${selected} ${heading == null ? '' : Math.round(heading / 10)}`;
        // A vehicle new to the page starts where it was one snapshot ago, so it moves right away.
        if (v.previous && !markers.has(v.id)) motion.report(v.id, [v.previous.latitude, v.previous.longitude], performance.now());
        const position = motion.report(v.id, [v.position.latitude, v.position.longitude], performance.now(), !reducedMotion.matches);
        let marker = markers.get(v.id);
        if (!marker) {
            marker = L.marker(position, { icon: icon(v, heading, selected), keyboard: true });
            marker.on('click', () => select(v.id));
            marker.key = key;
            markers.set(v.id, marker);
        }
        marker.setLatLng(position);
        // Rebuilding an icon replaces its DOM element, so only do it when it looks different.
        if (marker.key !== key) {
            marker.setIcon(icon(v, heading, selected));
            marker.key = key;
        }
        marker.options.title = `${v.type === 'tram' ? 'Tram' : 'Bus'} ${labelOf(v)}`;
        marker.setZIndexOffset(selected ? 1000 : v.type === 'tram' ? 100 : 0);
        if (matches(v) || selected) marker.addTo(map);
        else marker.remove();
    }
    // Vehicles that are no longer in the feed.
    for (const [id, marker] of markers) {
        if (!seen.has(id)) {
            marker.remove();
            markers.delete(id);
            tracks.delete(id);
            motion.forget(id);
        }
    }
}

// Leaflet animates the markers itself while zooming, so leave them alone until it's done.
let zooming = false;
map.on('zoomstart', () => { zooming = true; });
map.on('zoomend', () => { zooming = false; });

// Markers sit on whole pixels, so 20 steps a second look as smooth as 60. The browser stops
// calling this in a hidden tab; positions depend on time only, so they are right on return.
const STEP_MS = 50;
let lastStep = -Infinity;
function animate(now) {
    if (!zooming && now - lastStep >= STEP_MS) {
        lastStep = now;
        for (const [id, position] of motion.moving(performance.now())) markers.get(id)?.setLatLng(position);
    }
    requestAnimationFrame(animate);
}
requestAnimationFrame(animate);

function renderLines() {
    const counts = new Map(); // label -> { type, n }
    for (const v of vehicles) {
        if (state.mode !== 'all' && v.type !== state.mode) continue;
        const label = labelOf(v);
        if (state.q && !label.toLowerCase().startsWith(state.q)) continue;
        const row = counts.get(label) ?? { label, type: v.type, n: 0 };
        row.n++;
        counts.set(label, row);
    }
    const rows = [...counts.values()].sort((a, b) => (a.type === b.type
        ? a.label.localeCompare(b.label, 'en', { numeric: true })
        : a.type === 'tram' ? -1 : 1));
    $('line-list').innerHTML = rows.map((r) => `<li><button type="button" data-line="${esc(r.label)}" aria-pressed="${r.label === state.line}">
        <span class="line-tile ${r.type}">${esc(r.label)}</span>
        <span class="count">${r.type === 'tram' ? plural(r.n, 'tram', 'trams') : plural(r.n, 'bus', 'buses')}</span>
    </button></li>`).join('');
    for (const button of $('line-list').querySelectorAll('button')) {
        button.onclick = () => {
            state.line = state.line === button.dataset.line ? null : button.dataset.line;
            render();
            if (state.line) showLine(state.line);
        };
    }
    $('no-lines').hidden = rows.length > 0;
    $('no-lines').textContent = !vehicles.length ? 'No vehicles are reporting right now.'
        : state.q ? `No running line starts with “${state.q}”.` : 'Nothing of this kind is running right now.';
}

// Zoom to where a line's vehicles are, clear of the panel.
function showLine(line) {
    const points = vehicles.filter((v) => labelOf(v) === line && v.position?.latitude).map((v) => [v.position.latitude, v.position.longitude]);
    if (!points.length) return;
    map.fitBounds(points, phone.matches
        ? { paddingTopLeft: [30, 140], paddingBottomRight: [30, 30], maxZoom: 15 }
        : { paddingTopLeft: [420, 60], paddingBottomRight: [60, 60], maxZoom: 15 });
}

function renderVehicle() {
    const v = vehicles.find((x) => x.id === state.selected);
    $('vehicle').hidden = !v;
    $('lines').hidden = !!v;
    if (!v) return;
    const kind = v.type === 'tram' ? 'Tram' : 'Bus';
    const words = (s) => String(s).replace(/_/g, ' ').toLowerCase();
    // The feed fills in few of these; show what there is.
    const rows = [
        ['Last position', v.timestamp && clock(v.timestamp * 1000)],
        ['Trip', v.trip?.tripId],
        ['Licence plate', v.licensePlate],
        ['Status', v.currentStatus && words(v.currentStatus)],
        ['Speed', v.position?.speed && `${Math.round(v.position.speed * 3.6)} km/h`],
        ['Direction', v.position?.bearing && `${Math.round(v.position.bearing)}°`],
        ['Congestion', v.congestionLevel && words(v.congestionLevel)],
        ['Occupancy', v.occupancyStatus && words(v.occupancyStatus)],
    ].filter(([, value]) => value);
    $('vehicle').innerHTML = `<div class="vehicle-head">
            <span class="line-tile ${v.type}">${esc(labelOf(v))}</span>
            <div><h1>${kind} line ${esc(labelOf(v))}</h1><span>${v.vehicleId ? `Vehicle ${esc(v.vehicleId)}` : kind}</span></div>
            <button type="button" class="close" id="close" aria-label="Close"><svg width="18" height="18" viewBox="0 0 18 18" stroke="#000000" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 3l12 12M15 3L3 15"/></svg></button>
        </div>
        <dl>${rows.map(([name, value]) => `<dt>${name}</dt><dd>${esc(value)}</dd>`).join('')}</dl>`;
    $('close').onclick = () => select(null);
}

function renderStatus() {
    const shown = vehicles.filter((v) => v.position?.latitude && (matches(v) || v.id === state.selected)).length;
    const newest = Math.max(0, ...vehicles.map((v) => Number(v.timestamp) || 0)) * 1000 || lastOk;
    let text, level = 'ok';
    if (failed) {
        level = 'warn';
        text = lastOk ? `Live positions are unavailable right now. Showing those from ${clock(newest)}.` : 'Live positions are unavailable right now. Trying again.';
    } else if (!vehicles.length) {
        level = 'warn';
        text = 'No vehicles are reporting right now.';
    } else if (Date.now() - newest > 120000) {
        level = 'warn';
        text = `${plural(shown, 'vehicle', 'vehicles')} on the map. No newer positions since ${clock(newest)}.`;
    } else {
        text = `<strong>${shown}</strong> ${shown === 1 ? 'vehicle' : 'vehicles'} on the map, updated ${clock(newest)}`;
    }
    $('status').className = `status ${level}`;
    $('status-text').innerHTML = text;
}

function render() {
    if (state.selected && !vehicles.some((v) => v.id === state.selected)) state.selected = null;
    renderMarkers();
    renderVehicle();
    renderLines();
    renderStatus();
}

async function update() {
    try {
        const response = await fetch('/api/vehicles');
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        vehicles = await response.json();
        lastOk = Date.now();
        failed = false;
    } catch (error) {
        // Keep what is on the map; the status line says it is old.
        if (!failed) console.error('Error updating vehicle positions:', error);
        failed = true;
    }
    render();
}

for (const button of $('modes').children) {
    button.onclick = () => {
        state.mode = button.dataset.mode;
        state.line = null;
        for (const b of $('modes').children) b.setAttribute('aria-pressed', b === button);
        render();
    };
}
$('q').oninput = () => {
    state.q = $('q').value.trim().toLowerCase();
    state.line = null;
    if (state.q) openSheet(true);
    render();
};
$('sheet-handle').onclick = () => openSheet(!$('sheet').classList.contains('open'));
map.on('click', () => { if (state.selected) select(null); });

// Show-my-location button, above the zoom buttons.
const Locate = L.Control.extend({
    options: { position: 'topright' },
    onAdd() {
        const container = L.DomUtil.create('div', 'leaflet-bar leaflet-control');
        const button = L.DomUtil.create('a', 'locate', container);
        button.href = '#';
        button.title = 'Show my location';
        button.setAttribute('role', 'button');
        button.setAttribute('aria-label', 'Show my location');
        button.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="#000000" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="5"/><path d="M11 1v4M11 17v4M1 11h4M17 11h4"/></svg>';
        L.DomEvent.disableClickPropagation(container);
        L.DomEvent.on(button, 'click', (e) => {
            L.DomEvent.preventDefault(e);
            this.toggle(button);
        });
        return container;
    },
    stop(button) {
        if (this.watchId != null) navigator.geolocation.clearWatch(this.watchId);
        this.watchId = null;
        this.marker?.remove();
        this.circle?.remove();
        this.marker = this.circle = null;
        button.classList.remove('active');
        button.setAttribute('aria-pressed', 'false');
    },
    toggle(button) {
        if (this.watchId != null) return this.stop(button);
        if (!navigator.geolocation) return this.fail(button, 'This browser can’t show your location.');
        button.classList.add('active');
        button.setAttribute('aria-pressed', 'true');
        this.watchId = navigator.geolocation.watchPosition(
            ({ coords }) => {
                const latlng = [coords.latitude, coords.longitude];
                if (!this.marker) {
                    this.circle = L.circle(latlng, { radius: coords.accuracy, color: '#0072BC', weight: 1, fillOpacity: 0.12 }).addTo(map);
                    this.marker = L.circleMarker(latlng, { radius: 7, color: '#FFFFFF', weight: 3, fillColor: '#0072BC', fillOpacity: 1 }).addTo(map);
                    map.setView(latlng, 16);
                } else {
                    this.marker.setLatLng(latlng);
                    this.circle.setLatLng(latlng).setRadius(coords.accuracy);
                }
            },
            (error) => this.fail(button, `Your location isn’t available (${error.message}).`),
            { enableHighAccuracy: true, timeout: 5000, maximumAge: 0 },
        );
    },
    fail(button, message) {
        this.stop(button);
        button.title = message;
        $('status').className = 'status warn';
        $('status-text').textContent = message;
    },
});
new Locate().addTo(map);
L.control.zoom({ position: 'topright' }).addTo(map);

// On a desktop the list is always open; on a phone it starts as a strip under the map.
openSheet(!phone.matches);
phone.addEventListener('change', () => openSheet(!phone.matches));

// Poll every 5 seconds. The server re-reads the collector's newest snapshot at most that often;
// the collector asks ZET every 15 seconds or so.
update();
setInterval(update, 5000);
