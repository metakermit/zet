// Analytics dashboard: segments coloured by time lost, over one or more days (/api/analytics/range).
// Sums cover all included days; dividing by dayCount gives the per-day figures shown.
// A segment runs from stop to stop, or in the streets view is a ~200 m piece of street that lines share.
// Per-segment hourly sums: h[hour] = [n, duration, dwell, stopped, running, lost, delayGrowth, dwellAtSignal] (seconds).

import { dateRangePicker } from './date-range.js';

const N = 0, DUR = 1, DWELL = 2, STOPPED = 3, RUNNING = 4, LOST = 5, GROWTH = 6, DWELL_SIGNAL = 7;
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const SEQ = [1, 2, 3, 4, 5].map((i) => css(`--seq-${i}`));
const MIN_N_PER_VEHICLE = 3;
const TOP_SHORT = 10, TOP_LONG = 20; // worst segments listed; the short list also gets numbered pins on the map
const ROUTES_SHORT = 5; // lines listed on a phone before "Show all"

const $ = (id) => document.getElementById(id);
const desktop = matchMedia('(min-width: 901px)');
const touch = matchMedia('(pointer: coarse)').matches;

// The map sits in a page that scrolls. So the wheel zooms it only after a click on it,
// and on a touch screen one finger scrolls the page while two move the map.
const map = L.map('map', { zoomControl: false, scrollWheelZoom: false, dragging: !touch }).setView([45.8, 15.98], desktop.matches ? 12 : 11);
// The map's box changes with the layout (phone, desktop, a longer list beside it).
new ResizeObserver(() => map.invalidateSize()).observe($('map'));
map.on('click', () => map.scrollWheelZoom.enable());
map.getContainer().addEventListener('mouseleave', () => map.scrollWheelZoom.disable());
L.control.zoom({ position: 'topright' }).addTo(map);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    className: 'muted-tiles',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);
map.createPane('halo').style.zIndex = 390; // the outline of the chosen segment, under the segments
const haloLayer = L.layerGroup().addTo(map);
const segLayer = L.layerGroup().addTo(map);
const pinLayer = L.layerGroup().addTo(map);
const canvas = L.canvas({ tolerance: 5 }); // thousands of street pieces are too many for SVG

let summary = null;
let range = null;
let dayCount = 1;
let features = [];
let lines = new Map();
let metricKey = 'total';
let ranked = []; // shown segments with time lost, worst first
let rowsById = new Map();
let selectedId = null;
let topLong = false;
let routesAll = false;
let hourly = []; // time lost in each hour of the day, per day
let hourPicked = null;

const fmtMin = (s) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`);
const fmtNum = (v) => v.toLocaleString('en', { maximumFractionDigits: v < 10 ? 1 : 0 });
const fmtS = (s) => `${Math.round(s)} s`;
const fmtHours = (h) => `${h >= 100 ? Math.round(h).toLocaleString('en') : h.toFixed(1)} h`;
const hh = (h) => `${String(h).padStart(2, '0')}:00`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

for (let h = 0; h < 24; h++) $('from').add(new Option(hh(h), h));
for (let h = 1; h <= 24; h++) $('to').add(new Option(hh(h), h));
$('from').value = 0;
$('to').value = 24;

function inHours(h) {
    const from = +$('from').value, to = +$('to').value;
    return from < to ? h >= from && h < to : h >= from || h < to;
}

const streetsView = () => $('view').value === 'streets';
const chosenLine = () => (streetsView() ? $('line').value : '');

const nameOf = ({ from, to, street, near }) => (from ? `${from} → ${to}` : street ? `${street}, near ${near}` : `Near ${near}`);

// Sum the selected hours of one segment.
function sumHours(f) {
    const acc = [0, 0, 0, 0, 0, 0, 0];
    for (const [h, row] of Object.entries(f.properties.h)) {
        if (!inHours(+h)) continue;
        for (let i = 0; i < acc.length; i++) acc[i] += row[i];
    }
    return acc;
}

function modeMatches(f) {
    const mode = $('mode').value;
    return mode === 'all' || (mode === 'tram') === f.properties.tram;
}

// Tags come from OpenStreetMap; days processed before tagging have none.
const LANES = { separated: 'Separated', reserved: 'Painted lane', partial: 'Partly separated', mixed: 'Mixed traffic', unknown: 'Unknown' };
const lanesOf = (f) => f.properties.separation || 'unknown';
const lanesMatch = (f) => $('lanes').value === 'all' || $('lanes').value === lanesOf(f);
// Dwell with a signal just ahead: could be boarding or a queue at the light.
const dwellAtSignal = (f) => Object.entries(f.properties.h)
    .reduce((sum, [h, row]) => sum + (inHours(+h) ? row[DWELL_SIGNAL] || 0 : 0), 0);

const perDay = () => (dayCount > 1 ? ' per day' : '');
const fmtTime = (s) => (s < 120 ? fmtS(s) : fmtMin(s));
const fmtKmh = (v) => `${Math.round(v)} km/h`;

// Speed is distance over total time (dwell included), so it is what a passenger experiences.
const speedKmh = (f, s) => (s[DUR] ? (3.6 * f.properties.length_m * s[N]) / s[DUR] : null);

// lowIsBad metrics get the scale flipped: breaks come from the slow tail and the darkest colour means slowest.
const METRICS = {
    total: { get title() { return `Time lost${perDay()}`; }, value: (f, s) => s[LOST] / dayCount, fmt: fmtTime },
    per: { title: 'Lost per vehicle', value: (f, s) => (s[N] >= MIN_N_PER_VEHICLE ? s[LOST] / s[N] : null), fmt: fmtTime },
    speed: { title: 'Mean speed', value: (f, s) => (s[N] >= MIN_N_PER_VEHICLE ? speedKmh(f, s) : null), fmt: fmtKmh, lowIsBad: true },
};
const metric = () => METRICS[metricKey];

// Quantile breaks so the colour scale adapts to whatever is selected.
function breaks(values) {
    const v = values.filter((x) => x > 0).sort((a, b) => a - b);
    if (!v.length) return [];
    const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
    return metric().lowIsBad ? [q(0.03), q(0.1), q(0.25), q(0.5)] : [q(0.5), q(0.75), q(0.9), q(0.97)];
}

const stepColour = (i) => SEQ[metric().lowIsBad ? SEQ.length - 1 - i : i];

function colourFor(value, b) {
    let i = 0;
    while (i < b.length && value > b[i]) i++;
    return stepColour(i);
}

const SPLIT = [['running', RUNNING, 'Moving'], ['stopped', STOPPED, 'Stopped in traffic'], ['dwell', DWELL, 'At stops']];
const splitTotal = (s) => s[DWELL] + s[STOPPED] + s[RUNNING] || 1;
const splitPct = (s, i) => Math.round((100 * s[i]) / splitTotal(s));

// The bar's parts, each with its share written in it where that fits.
function splitSpans(s) {
    return SPLIT.filter(([, i]) => s[i] > 0)
        .map(([k, i, label]) => `<span class="${k}" style="flex:${s[i]}" title="${label} ${splitPct(s, i)}%">${splitPct(s, i) >= 9 ? `${splitPct(s, i)}%` : ''}</span>`)
        .join('');
}
const splitLabel = (s) => SPLIT.map(([, i, label]) => `${label} ${splitPct(s, i)}%`).join(', ');

function detailHtml(r) {
    const { f, s } = r, p = f.properties;
    const rank = ranked.indexOf(r) + 1;
    const used = `${p.routes.length === 1 ? 'line' : 'lines'} ${esc(p.routes.join(', '))}`;
    const rows = [
        [`Total lost${perDay()}`, fmtMin(s[LOST] / dayCount)],
        [`Vehicles${perDay()}`, fmtNum(s[N] / dayCount)],
        ['Average time', fmtTime(s[DUR] / s[N])],
        ['On a clear road', p.free_flow_s == null ? 'not enough data' : fmtTime(p.free_flow_s)],
        p.from && ['Added delay', fmtS(s[GROWTH] / s[N])],
        p.signal_at_stop && !range.untagged.length && ['At stops, near a signal', `${fmtS(dwellAtSignal(f) / s[N])} per vehicle`],
        ['Length', `${p.length_m.toLocaleString('en')} m`],
        p.separation && ['Lanes', `${LANES[p.separation]}${p.separation_checked ? ', checked' : ''}`],
        p.separation && ['Traffic signals', p.signals],
    ].filter(Boolean);
    return `<div class="where">
            <span>${rank ? `Number ${rank} · ` : ''}${chosenLine() ? `line ${esc(chosenLine())} only; used by ${used}` : used}</span>
            <h2>${esc(nameOf(p))}</h2>
        </div>
        <div class="figures">
            <span><strong>${fmtS(s[LOST] / s[N])}</strong>lost per vehicle</span>
            <span><strong>${fmtKmh(speedKmh(f, s))}</strong>mean speed</span>
        </div>
        <div class="split small" role="img" aria-label="${splitLabel(s)}">${splitSpans(s)}</div>
        <div class="split-key">${SPLIT.map(([k, , label]) => `<span><i class="swatch ${k}"></i>${label}</span>`).join('')}</div>
        <dl>${rows.map(([name, value]) => `<dt>${name}</dt><dd>${value}</dd>`).join('')}</dl>
        ${p.suspect_stops ? '<p class="note">The stop position here looks wrong, so the time at stops may be off.</p>' : ''}`;
}

// Both directions of a street have the same course, so draw each to the right of it, a fixed distance on screen.
function shiftRight(latlngs, px) {
    const pts = latlngs.map((l) => map.project(l)).filter((p, i, all) => !i || p.distanceTo(all[i - 1]) > 0.01);
    if (pts.length < 2) return latlngs;
    const normals = pts.slice(1).map((p, i) => {
        const d = p.subtract(pts[i]), len = Math.hypot(d.x, d.y);
        return L.point(-d.y / len, d.x / len); // y points down on screen
    });
    return pts.map((p, i) => {
        const a = normals[Math.max(0, i - 1)], c = normals[Math.min(normals.length - 1, i)];
        const sum = a.add(c), len2 = sum.x ** 2 + sum.y ** 2;
        // At a corner go further out, but not far away at a hairpin.
        return map.unproject(p.add(sum.multiplyBy(px * Math.min(2 / Math.max(len2, 0.01), 1.5))));
    });
}

const placeLine = (line) => { if (line.course) line.setLatLngs(shiftRight(line.course, line.baseWeight / 2 + 0.5)); };
map.on('zoomend', () => {
    for (const line of lines.values()) placeLine(line);
    renderHalo();
    renderPins();
});

function renderMap(rows, b) {
    segLayer.clearLayers();
    lines = new Map();
    const maxN = Math.max(1, ...rows.map((r) => r.s[N]));
    // Draw the worst segments last so they sit on top; segments without a value go first.
    const m = metric();
    const rank = (r) => (r.value == null ? -Infinity : m.lowIsBad ? -r.value : r.value);
    for (const r of [...rows].sort((a, b2) => rank(a) - rank(b2))) {
        const latlngs = r.f.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
        const weight = 3 + 5 * Math.sqrt(r.s[N] / maxN);
        const line = L.polyline(latlngs, {
            ...(streetsView() && { renderer: canvas }),
            color: r.value == null ? css('--no-data') : colourFor(r.value, b),
            weight,
            opacity: 0.95,
            lineCap: 'round',
        });
        line.baseWeight = weight;
        if (streetsView()) line.course = latlngs;
        placeLine(line);
        line.on('click', () => select(r.f.properties.id, false));
        line.on('mouseover', () => line.setStyle({ weight: weight + 3 }));
        line.on('mouseout', () => line.setStyle({ weight }));
        line.addTo(segLayer);
        lines.set(r.f.properties.id, line);
    }

    const u = m.fmt;
    // "6–12 km/h" rather than "6 km/h–12 km/h", when both ends have the same unit.
    const span = (from, to) => {
        const [a, c] = [u(from), u(to)];
        const unit = c.replace(/^[\d.,\s]+/, '');
        return `${unit && a.endsWith(unit) ? a.slice(0, -unit.length).trim() : a}–${c}`;
    };
    const labels = b.length
        ? [`≤ ${u(b[0])}`, span(b[0], b[1]), span(b[1], b[2]), span(b[2], b[3]), `> ${u(b[3])}`]
        : [];
    // Legend always reads light to dark.
    const steps = labels.map((l, i) => `<span class="step"><i style="background:${stepColour(i)}"></i>${l}</span>`);
    if (m.lowIsBad) steps.reverse();
    $('legend').innerHTML = `<strong>${m.title}</strong><div class="steps">${steps.join('')}</div><span class="hint">Thicker line = more vehicles</span><span class="touch-hint">Use two fingers to move the map</span>`;
}

// Black outline around the chosen segment, as on the worst-segments list.
function renderHalo() {
    haloLayer.clearLayers();
    const line = lines.get(selectedId);
    if (!line) return;
    for (const [color, extra] of [['#FFFFFF', 14], ['#000000', 10], ['#FFFFFF', 4]]) {
        L.polyline(line.getLatLngs(), { pane: 'halo', color, weight: line.baseWeight + extra, lineCap: 'round', interactive: false }).addTo(haloLayer);
    }
}

// Numbered pins beside the worst segments, nudged apart where segments are close together.
function renderPins() {
    pinLayer.clearLayers();
    const placed = [];
    ranked.slice(0, TOP_SHORT).forEach((r, i) => {
        const line = lines.get(r.f.properties.id);
        if (!line) return;
        const pts = line.getLatLngs().map((l) => map.latLngToLayerPoint(l));
        const a = pts[Math.floor((pts.length - 1) / 2)], c = pts[Math.floor((pts.length - 1) / 2) + 1] ?? a;
        const mid = a.add(c).divideBy(2), len = a.distanceTo(c) || 1;
        const normal = L.point(-(c.y - a.y) / len, (c.x - a.x) / len);
        let at = mid;
        for (const off of [16, -16, 26, -26, 38, -38, 52, -52]) {
            at = mid.add(normal.multiplyBy(off));
            if (placed.every((p) => p.distanceTo(at) >= 27)) break;
        }
        placed.push(at);
        const id = r.f.properties.id;
        L.marker(map.layerPointToLatLng(at), {
            icon: L.divIcon({ className: '', html: `<span class="pin${id === selectedId ? ' on' : ''}">${i + 1}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] }),
            title: `Number ${i + 1}, ${nameOf(r.f.properties)}`,
            zIndexOffset: id === selectedId ? 1000 : -i,
        }).on('click', () => select(id, false)).addTo(pinLayer);
    });
}

function renderSelection() {
    renderHalo();
    renderPins();
    const r = rowsById.get(selectedId);
    $('detail').hidden = !r;
    $('detail').innerHTML = r ? detailHtml(r) : '';
    for (const button of $('top').querySelectorAll('button')) button.setAttribute('aria-pressed', button.dataset.id === selectedId);
}

// reveal: also bring the segment into view, clear of the card that describes it.
function select(id, reveal) {
    selectedId = id;
    renderSelection();
    const line = lines.get(id);
    if (!reveal || !line) return;
    map.fitBounds(line.getBounds(), desktop.matches
        ? { maxZoom: 15, paddingTopLeft: [60, 90], paddingBottomRight: [400, 80] }
        : { maxZoom: 15, padding: [40, 40] });
    if (!desktop.matches) $('map').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function renderTop() {
    const top = ranked.slice(0, topLong ? TOP_LONG : TOP_SHORT);
    const max = top[0]?.s[LOST] || 1;
    $('top').innerHTML = top.length
        ? top.map((r, i) => `<li><button type="button" data-id="${esc(r.f.properties.id)}" aria-pressed="${r.f.properties.id === selectedId}">
            <strong>${i + 1}</strong>
            <span class="name">${esc(nameOf(r.f.properties))}</span>
            <strong class="val">${fmtMin(r.s[LOST] / dayCount)}</strong>
            <span></span><span class="routes">${r.f.properties.routes.length === 1 ? 'line' : 'lines'} ${esc(r.f.properties.routes.join(', '))}</span>
            <span></span><span class="bar" style="width:${(100 * r.s[LOST]) / max}%"></span>
        </button></li>`).join('')
        : '<li class="empty">No data for this selection.</li>';
    for (const button of $('top').querySelectorAll('button')) button.onclick = () => select(button.dataset.id, true);
    $('top-more').hidden = ranked.length <= TOP_SHORT;
    $('top-more').textContent = topLong ? `Show the worst ${TOP_SHORT}` : `Show the worst ${TOP_LONG}`;
    $('top-more').setAttribute('aria-expanded', topLong);
}

const TYPE_NAMES = { weekday: ['weekday', 'weekdays'], saturday: ['Saturday', 'Saturdays'], sunday: ['Sunday', 'Sundays'], holiday: ['public holiday', 'public holidays'] };
const fmtDay = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
const fmtDays = (days) => (days.length > 6 ? `${days.slice(0, 6).map(fmtDay).join(', ')} and ${days.length - 6} more` : days.map(fmtDay).join(', '));
const hoursChosen = () => (+$('from').value === 0 && +$('to').value === 24 ? '' : `${hh(+$('from').value)}–${hh(+$('to').value)}`);

// What the headline number covers, in words.
function heroWhat() {
    const who = chosenLine() ? `line ${chosenLine()}` : { all: 'all trams and buses', tram: 'all trams', bus: 'all buses' }[$('mode').value];
    const days = range.included, kinds = new Set(days.map((d) => d.type));
    const when = days.length === 1 ? `on ${fmtDay(days[0].day)}` : `on an average ${kinds.size === 1 ? TYPE_NAMES[days[0].type][0] : 'day'}`;
    const lanes = $('lanes').value === 'all' ? '' : `, lanes: ${LANES[$('lanes').value].toLowerCase()}`;
    return `lost by ${who} ${when}${hoursChosen() && `, ${hoursChosen()}`}${lanes}`;
}

function renderTotals(rows) {
    const t = [0, 0, 0, 0, 0, 0, 0];
    for (const r of rows) for (let i = 0; i < t.length; i++) t[i] += r.s[i];
    $('t-lost').textContent = fmtHours(t[LOST] / dayCount / 3600);
    $('hero-what').textContent = heroWhat();
    $('t-trav').textContent = Math.round(t[N] / dayCount).toLocaleString('en');
    // Of the same rides as the segments driven, so it follows every filter; rides with gaps in recording aren't in it.
    const km = rows.reduce((sum, r) => sum + (r.s[N] * r.f.properties.length_m) / 1000, 0);
    $('t-km').textContent = Math.round(km / dayCount).toLocaleString('en');
    $('split').innerHTML = splitSpans(t);
    $('split').setAttribute('role', 'img');
    $('split').setAttribute('aria-label', splitLabel(t));
    $('split-legend').innerHTML = `<thead class="visually-hidden"><tr><th scope="col">Where the time goes</th><th scope="col">Vehicle-hours${perDay()}</th></tr></thead>
        <tbody>${SPLIT.map(([k, i, label]) => `<tr><th scope="row"><i class="swatch ${k}"></i>${label}</th><td>${fmtHours(t[i] / dayCount / 3600)}</td></tr>`).join('')}</tbody>`;
}

// Time lost in each hour of the day. All hours are drawn; those outside the chosen hours are paler.
// A round top value for an axis of time, at or above the largest bar, with labels at zero, half and top.
// Hours from one hour up, minutes below. Tops are 1, 2, 4, 5 or 10 times a power of ten, so half is round too.
function timeScale(maxSeconds) {
    const [size, unit] = maxSeconds >= 3600 ? [3600, 'h'] : [60, 'min'];
    const most = Math.max(maxSeconds / size, unit === 'min' ? 2 : 1);
    const power = 10 ** Math.floor(Math.log10(most));
    const round = [1, 2, 4, 5, 10].find((step) => step * power >= most - 1e-9) * power;
    const top = unit === 'min' ? Math.min(round, 60) : round;
    const label = (v) => (v ? `${v.toLocaleString('en', { maximumFractionDigits: 2 })} ${unit}` : '0');
    return { top: top * size, ticks: [0, top / 2, top].map((v) => ({ seconds: v * size, label: label(v) })) };
}

function renderHours() {
    hourly = new Array(24).fill(0);
    for (const f of features) {
        if (!modeMatches(f) || !lanesMatch(f)) continue;
        for (const [h, row] of Object.entries(f.properties.h)) hourly[+h % 24] += row[LOST] / dayCount;
    }
    const scale = timeScale(Math.max(...hourly));
    $('hours-scale').innerHTML = scale.ticks.map((t) => `<span style="bottom:${(100 * t.seconds) / scale.top}%"><b>${t.label}</b></span>`).join('');
    $('hours').innerHTML = hourly.map((v, h) => `<button type="button" data-h="${h}" class="${inHours(h) ? '' : 'out'}"
        aria-label="${hh(h)} to ${hh(h + 1)}, ${fmtMin(v)} lost"><i style="height:${((100 * v) / scale.top).toFixed(1)}%"></i></button>`).join('');
    const show = (h) => {
        for (const button of $('hours').children) button.classList.toggle('on', +button.dataset.h === h);
        $('hours-read').innerHTML = `${hh(h)}–${hh(h + 1)} <strong>${fmtMin(hourly[h])}</strong>`;
    };
    const rest = () => show(hourPicked ?? hourly.indexOf(Math.max(...hourly)));
    for (const button of $('hours').children) {
        const h = +button.dataset.h;
        button.onmouseenter = button.onfocus = () => show(h);
        button.onclick = () => { hourPicked = h; show(h); };
    }
    $('hours').onmouseleave = rest;
    rest();
}

// Time lost per km driven, by lane separation. Ignores the lane filter, since it compares its options.
function renderLanes() {
    const rows = features.filter(modeMatches).map((f) => ({ f, s: sumHours(f) })).filter((r) => r.s[N] > 0);
    if (!rows.some((r) => r.f.properties.separation)) {
        $('lanes-table').innerHTML = '';
        $('lanes-note').textContent = 'No OpenStreetMap lane data for the selected days yet.';
        return;
    }
    const groups = [];
    for (const tram of [true, false]) {
        const body = [];
        for (const status of Object.keys(LANES)) {
            const group = rows.filter((r) => r.f.properties.tram === tram && lanesOf(r.f) === status);
            if (!group.length) continue;
            const km = group.reduce((a, r) => a + (r.s[N] * r.f.properties.length_m) / 1000, 0);
            const lost = group.reduce((a, r) => a + r.s[LOST], 0);
            const signals = group.reduce((a, r) => a + r.s[N] * (r.f.properties.signals || 0), 0);
            body.push({ label: LANES[status], n: group.length, km, lostPerKm: km ? lost / km : 0, signalsPerKm: km ? signals / km : 0 });
        }
        if (body.length) groups.push({ title: tram ? 'Trams' : 'Buses', body });
    }
    const max = Math.max(1, ...groups.flatMap((g) => g.body.map((r) => r.lostPerKm)));
    $('lanes-table').innerHTML = `<thead><tr><th scope="col">Lanes</th><th scope="col">Lost per km</th><th scope="col">${streetsView() ? 'Pieces' : 'Seg&shy;ments'}</th>
            <th scope="col">km driven${perDay()}</th><th scope="col">Signals per km</th></tr></thead>
        ${groups.map((g) => `<tbody>${groups.length > 1 ? `<tr class="group"><th colspan="5" scope="rowgroup">${g.title}</th></tr>` : ''}
            ${g.body.map((r) => `<tr><th scope="row">${r.label}<span class="bar" style="width:${Math.round((100 * r.lostPerKm) / max)}%"></span></th>
                <td><strong>${fmtS(r.lostPerKm)}</strong></td><td>${r.n.toLocaleString('en')}</td><td>${Math.round(r.km / dayCount).toLocaleString('en')}</td>
                <td>${r.signalsPerKm.toFixed(1)}</td></tr>`).join('')}</tbody>`).join('')}`;
    const dwell = rows.reduce((a, r) => a + r.s[DWELL], 0);
    const atSignal = rows.reduce((a, r) => a + dwellAtSignal(r.f), 0);
    $('lanes-note').innerHTML = `Lanes and signals come from OpenStreetMap, matched automatically.
        Up to ${fmtMin(atSignal / dayCount)} of the ${fmtMin(dwell / dayCount)} at stops${perDay()} is within 50 m of a signal ahead, so it may be a wait for the light. It isn't counted as lost.${range.untagged.length
            ? ` ${range.untagged.length} of ${dayCount} days were processed before signals were tagged, so the true figure is probably higher.` : ''}`;
}

const VEHICLE_TYPES = [
    { key: 'trams', mode: 'tram', name: 'Trams', color: 'var(--tram)' },
    { key: 'buses', mode: 'bus', name: 'Buses', color: 'var(--bus)' },
];

function renderVehicles() {
    // Days processed before trams and buses were counted apart have only the total.
    const typed = summary.vehicles_per_minute.filter((d) => d.trams != null);
    const mode = $('mode').value;
    const series = typed.length ? VEHICLE_TYPES.filter((s) => mode === 'all' || s.mode === mode) : [{ key: 'vehicles', name: 'Vehicles', color: 'var(--running)' }];
    // t is minutes since the service date's midnight, so service after midnight continues past 24:00.
    const data = typed.length ? typed : summary.vehicles_per_minute;
    const untyped = range.without_vehicle_types ?? []; // missing from an older API, as in a pull request preview
    $('vpm-key').innerHTML = typed.length
        ? series.map((s) => `<span><i class="swatch" style="background:${s.color}"></i>${s.name}</span>`).join('') : '';
    $('vpm-note').textContent = !untyped.length ? ''
        : typed.length ? `Without ${fmtDays(untyped)}, where trams and buses haven't been counted separately yet.`
            : "Trams and buses haven't been counted separately for this period yet.";
    $('vpm-note').hidden = !untyped.length;
    const el = $('vpm');
    if (data.length < 2) {
        el.innerHTML = '<p class="empty">Not enough data yet.</p>';
        return;
    }
    const W = el.clientWidth || 400, H = 176, padL = 34, padB = 22, padT = 10;
    const t0 = data[0].t, t1 = data[data.length - 1].t;
    const vMax = Math.max(...data.flatMap((d) => series.map((s) => d[s.key])));
    const yMax = Math.ceil(vMax / 50) * 50 || 50;
    const x = (t) => padL + ((t - t0) / Math.max(1, t1 - t0)) * (W - padL - 4);
    const y = (v) => padT + (1 - v / yMax) * (H - padT - padB);
    // Break the line where minutes are missing (no service or no data) instead of bridging the gap.
    const path = (key) => data.map((d, i) => `${i && d.t - data[i - 1].t <= 5 ? 'L' : 'M'}${x(d.t).toFixed(1)},${y(d[key]).toFixed(1)}`).join('');
    // The whole day is drawn; a veil makes the hours outside the chosen ones paler, as in the time lost by hour.
    const veils = [];
    for (let h = Math.floor(t0 / 60); h * 60 < t1; h++) {
        if (inHours(h % 24)) continue;
        const left = x(Math.max(t0, h * 60)), right = x(Math.min(t1, (h + 1) * 60));
        veils.push(`<rect x="${left.toFixed(1)}" y="0" width="${(right - left).toFixed(1)}" height="${H - padB - 1}" fill="#FFFFFF" opacity="0.7" shape-rendering="crispEdges"/>`);
    }
    const ticks = [0, yMax / 2, yMax];
    const hourTicks = [];
    for (let h = Math.ceil(t0 / 60); h * 60 <= t1; h += Math.max(1, Math.ceil((t1 - t0) / 60 / 6))) hourTicks.push(h);
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${series.map((s) => `${s.name} in service per minute, at most ${Math.round(Math.max(...data.map((d) => d[s.key])))}`).join('. ')}" font-size="13">
        ${ticks.map((v) => `<line x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)" stroke-width="1"/>
            <text x="${padL - 6}" y="${y(v) + 4}" text-anchor="end" fill="var(--ink-2)">${v}</text>`).join('')}
        ${hourTicks.map((h) => `<text x="${x(h * 60)}" y="${H - 4}" text-anchor="middle" fill="var(--ink-2)">${hh(h % 24)}</text>`).join('')}
        ${series.map((s) => `<path d="${path(s.key)}" fill="none" stroke="${s.color}" stroke-width="2.5" stroke-linejoin="round"/>`).join('')}
        ${veils.join('')}
        <line id="vpm-x" y1="${padT}" y2="${H - padB}" stroke="var(--border)" visibility="hidden"/>
        ${series.map((s) => `<circle class="vpm-dot" r="5" fill="${s.color}" stroke="#FFFFFF" stroke-width="2" visibility="hidden"/>`).join('')}
    </svg><div class="tip" id="vpm-tip" hidden></div>`;
    const svg = el.querySelector('svg');
    svg.onmousemove = (e) => {
        const rect = svg.getBoundingClientRect();
        const px = ((e.clientX - rect.left) / rect.width) * W;
        const t = t0 + ((px - padL) / (W - padL - 4)) * (t1 - t0);
        let best = data[0];
        for (const d of data) if (Math.abs(d.t - t) < Math.abs(best.t - t)) best = d;
        const cx = x(best.t), cy = Math.min(...series.map((s) => y(best[s.key])));
        el.querySelector('#vpm-x').setAttribute('x1', cx);
        el.querySelector('#vpm-x').setAttribute('x2', cx);
        el.querySelector('#vpm-x').setAttribute('visibility', 'visible');
        el.querySelectorAll('.vpm-dot').forEach((dot, i) => {
            dot.setAttribute('cx', cx); dot.setAttribute('cy', y(best[series[i].key])); dot.setAttribute('visibility', 'visible');
        });
        const tip = $('vpm-tip');
        tip.hidden = false;
        tip.textContent = `${best.minute} · ${series.map((s) => `${Math.round(best[s.key])} ${s.name.toLowerCase()}`).join(' · ')}`;
        tip.style.left = `${(cx / W) * rect.width}px`;
        tip.style.top = `${(cy / H) * rect.height - 8}px`;
    };
    svg.onmouseleave = () => {
        $('vpm-tip').hidden = true;
        el.querySelector('#vpm-x').setAttribute('visibility', 'hidden');
        for (const dot of el.querySelectorAll('.vpm-dot')) dot.setAttribute('visibility', 'hidden');
    };
}

const tenth = (v) => Math.round(v * 10) / 10;
const fmtDelay = (s) => (s == null ? '–' : `${tenth(s / 60)} min`);
// Headway CV in words: how even the gaps between one vehicle and the next are.
const gapWord = (cv) => (cv < 0.35 ? 'Even' : cv < 0.45 ? 'Fairly even' : cv < 0.55 ? 'Uneven' : 'Very uneven');
const ROUTE_COLS = [
    ['name', 'Line'], ['trips', 'Trips'], ['km', 'km'], ['lost_h', 'Lost'], ['lost_per_trip', 'Lost per trip'], ['dwell_h', 'At stops'],
    ['median_delay_s', 'Typical delay'], ['p90_delay_s', '1 in 10 is later than'], ['headway_cv', 'Gaps between vehicles'],
];
const ROUTE_CELL = {
    name: (r) => `<span class="line"><span class="line-tile ${r.type}">${esc(r.name)}</span><span>${esc(r.long_name ?? '')}</span></span>`,
    trips: (r) => r.trips.toLocaleString('en'),
    km: (r) => Math.round(r.km).toLocaleString('en'),
    lost_h: (r) => `${r.lost_h} h`,
    lost_per_trip: (r) => (r.lost_per_trip == null ? '–' : `${tenth(r.lost_per_trip)} min`),
    dwell_h: (r) => `${r.dwell_h} h`,
    median_delay_s: (r) => fmtDelay(r.median_delay_s),
    p90_delay_s: (r) => fmtDelay(r.p90_delay_s),
    headway_cv: (r) => (r.headway_cv == null ? '–' : `${gapWord(r.headway_cv)}, ${r.headway_cv.toFixed(2)}`),
};

// One line's figures per day in the chosen hours, from sums per hour (line_hours in analytics/process_day.py).
function lineInHours(r, days) {
    const acc = new Array(10).fill(0);
    for (const [h, row] of Object.entries(r.hours ?? {})) if (inHours(+h)) row.forEach((v, i) => { acc[i] += v; });
    const [begun, , km, lost, dwell, crossings, median, p90, gaps, cv] = acc;
    const trips = begun + (r.hours?.[+$('from').value]?.[1] ?? 0); // and those already under way when the first hour starts
    return {
        ...r, trips: trips / days, km: km / days, lost_h: lost / 3600 / days, dwell_h: dwell / 3600 / days,
        median_delay_s: crossings ? median / crossings : null, p90_delay_s: crossings ? p90 / crossings : null, headway_cv: gaps ? cv / gaps : null,
    };
}
const lineAllDay = (r) => ({ ...r, trips: r.trips / dayCount, km: r.km / dayCount, lost_h: r.lost_h / dayCount, dwell_h: r.dwell_h / dayCount });

let routeSort = { key: 'lost_h', dir: -1 };
function renderRoutes() {
    const mode = $('mode').value;
    // Days processed before lines had figures per hour can only be shown whole.
    const someHours = !hourly.every((_, h) => inHours(h));
    const unsplit = range.without_line_hours ?? range.included.map((d) => d.day); // missing from an older API, as in a pull request preview
    const daysByHour = dayCount - unsplit.length;
    const byHour = someHours && daysByHour > 0;
    // Say what the table covers where it can't follow a filter.
    $('routes-scope').textContent = `${!someHours ? '' : byHour ? `, ${hoursChosen()}` : ', all hours'}${$('lanes').value === 'all' ? '' : ', all lane types'}`;
    const notes = [
        someHours && unsplit.length && (byHour ? `Without ${fmtDays(unsplit)}, where lines haven't been measured by the hour yet.` : "Lines haven't been measured by the hour for this period yet."),
        byHour && 'Trips are those running at some point in these hours.',
        streetsView() && "Time lost per line is measured from stop to stop, so it doesn't add up to the street figures above.",
    ].filter(Boolean);
    $('routes-note').hidden = !notes.length;
    $('routes-note').textContent = notes.join(' ');
    const rows = summary.routes
        .filter((r) => (mode === 'all' || r.type === mode) && (!chosenLine() || r.name === chosenLine()))
        .map((r) => (byHour ? lineInHours(r, daysByHour) : lineAllDay(r)))
        .filter((r) => r.trips > 0)
        .map((r) => ({
            ...r, trips: Math.round(r.trips), km: tenth(r.km), lost_h: tenth(r.lost_h), dwell_h: tenth(r.dwell_h),
            lost_per_trip: (r.lost_h * 60) / r.trips,
        }))
        .sort((a, b) => {
            const av = a[routeSort.key], bv = b[routeSort.key];
            if (routeSort.key === 'name') return routeSort.dir * String(av).localeCompare(String(bv), 'en', { numeric: true });
            return routeSort.dir * ((av ?? -Infinity) - (bv ?? -Infinity));
        });
    const sorted = (k) => (routeSort.key !== k ? 'none' : routeSort.dir < 0 ? 'descending' : 'ascending');
    $('routes').innerHTML = `<thead><tr>${ROUTE_COLS.map(([k, l]) => `<th scope="col" aria-sort="${sorted(k)}"><button type="button" data-k="${k}">${l}${routeSort.key === k ? (routeSort.dir < 0 ? ' ↓' : ' ↑') : ''}</button></th>`).join('')}</tr></thead>
        <tbody>${rows.map((r) => `<tr>${ROUTE_COLS.map(([k]) => (k === 'name' ? `<th scope="row">${ROUTE_CELL[k](r)}</th>` : `<td${k === 'lost_h' ? ' class="lost"' : ''}>${ROUTE_CELL[k](r)}</td>`)).join('')}</tr>`).join('')}</tbody>`;
    for (const button of $('routes').querySelectorAll('thead button')) {
        button.onclick = () => {
            routeSort = { key: button.dataset.k, dir: routeSort.key === button.dataset.k ? -routeSort.dir : button.dataset.k === 'name' ? 1 : -1 };
            renderRoutes();
        };
    }
    // The same lines as a list, shown instead of the table on a narrow screen.
    $('routes-list').innerHTML = rows.slice(0, routesAll ? rows.length : ROUTES_SHORT).map((r) => `<li>
        <span class="line-tile ${r.type}">${esc(r.name)}</span>
        <span class="about">${esc(r.long_name ?? '')}<span>${ROUTE_CELL.trips(r)} trips, ${ROUTE_CELL.km(r)} km, ${ROUTE_CELL.dwell_h(r)} at stops.
            ${r.median_delay_s == null ? '' : `Typical delay ${fmtDelay(r.median_delay_s)}${r.p90_delay_s == null ? '.' : `, 1 in 10 is later than ${fmtDelay(r.p90_delay_s)}.`}`}
            ${r.headway_cv == null ? '' : `${gapWord(r.headway_cv)} gaps.`}</span></span>
        <strong>${ROUTE_CELL.lost_h(r)}</strong>
    </li>`).join('');
    $('routes-more').hidden = rows.length <= ROUTES_SHORT;
    $('routes-more').textContent = routesAll ? 'Show fewer lines' : `Show all ${rows.length} lines`;
    $('routes-more').setAttribute('aria-expanded', routesAll);
}

function renderQuality() {
    const c = summary.coverage;
    const pct = (a, b) => `${((100 * a) / Math.max(1, b)).toFixed(1)}%`;
    const unit = streetsView() ? 'Street pieces' : 'Segments';
    const rows = [
        ['Snapshots of the live feed', c.snapshots.toLocaleString('en')],
        ['Vehicle positions', c.pings_unique.toLocaleString('en')],
        ['Positions without a trip', pct(c.pings_no_trip, c.pings_unique)],
        ['Cancelled trips', pct(c.pings_canceled_trip, c.pings_unique)],
        ['More than 40 m off the route', pct(c.off_route, c.pings_service_day)],
        ['Moving backwards', pct(c.backwards, c.pings_service_day)],
        [`${unit} driven with no gap over 60 s`, `${summary.traversals_good.toLocaleString('en')} of ${summary.traversals.toLocaleString('en')}`],
        [`${unit} with a clear-road time`, summary.free_flow.segments.toLocaleString('en')],
        ['Actual time against the timetable', summary.observed_vs_scheduled ?? '–'],
        ['Timetable version', esc(summary.static_feed_version)],
        ['Method version', esc(summary.method_version)],
    ];
    $('quality-scope').textContent = dayCount > 1 ? `, total for all ${dayCount} days` : '';
    $('quality').innerHTML = rows.map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join('');
    const piece = streetsView() ? 'piece' : 'segment';
    $('quality-note').innerHTML = `Only runs with no gap over 60 s between positions are shown.
        A ${piece} needs at least ${summary.free_flow.min_samples} of them, from ${summary.free_flow.window_days_found} day(s) of data, to get a clear-road time. Without one, only stopped time counts as lost.
        ${streetsView() ? 'Shorter pieces show more of the time lost, so totals are higher than stop to stop. Compare days and places within one view.' : ''}
        ${dayCount > 1 ? 'Over several days, line delays and gaps are averages of the daily figures, weighted by trips.' : ''}
        With hours chosen, they are averages of the hourly figures.`;
}

// The filters in a line, for the fold-away filter box on a narrow screen.
function renderFilterSummary() {
    const from = $('day-from').value, to = $('day-to').value;
    const day = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
    const text = (id) => $(id).selectedOptions[0].text.toLowerCase();
    $('filter-summary').textContent = [
        !from || !to ? 'No dates' : from === to ? day(from) : `${day(from)}–${day(to)}`,
        text('types'), hoursChosen() || 'all day', chosenLine() ? `line ${chosenLine()}` : text('mode'),
        $('lanes').value !== 'all' && text('lanes'), streetsView() && 'streets',
    ].filter(Boolean).join(', ');
}

function render() {
    const rows = features.filter((f) => modeMatches(f) && lanesMatch(f)).map((f) => {
        const s = sumHours(f);
        return { f, s, value: s[N] ? metric().value(f, s) : null };
    }).filter((r) => r.s[N] > 0);
    const b = breaks(rows.map((r) => r.value).filter((v) => v != null));
    ranked = rows.filter((r) => r.s[LOST] > 0).sort((a, c) => c.s[LOST] - a.s[LOST]);
    rowsById = new Map(rows.map((r) => [r.f.properties.id, r]));
    // Start on the worst segment, and go back to it when the chosen one drops out of the selection.
    if (!rowsById.has(selectedId)) selectedId = ranked[0]?.f.properties.id ?? null;
    renderMap(rows, b);
    renderTop();
    renderTotals(rows);
    renderHours();
    renderLanes();
    renderVehicles();
    renderRoutes();
    renderSelection();
    renderSparse();
    renderFilterSummary();
}

// Which days the figures cover, and which they don't.
function renderPeriod() {
    const days = range.included;
    const counts = Object.entries(TYPE_NAMES)
        .map(([type, names]) => [days.filter((d) => d.type === type).length, names])
        .filter(([n]) => n)
        .map(([n, names]) => `${n} ${names[n === 1 ? 0 : 1]}`);
    const notes = [];
    if (days.length === 1) notes.push(`<strong>${fmtDay(days[0].day)}</strong>, ${days[0].holiday ? `public holiday (${esc(days[0].holiday)})` : TYPE_NAMES[days[0].type][0]}.`);
    else if (days.length) notes.push(`<strong>${days.length} days</strong>: ${counts.join(', ')}. Figures are averages per day.`);
    else notes.push('<strong>No processed days match.</strong> Try a longer range or another day type.');
    if (range.without_streets.length) notes.push(`Left out because lines haven't been combined there yet: ${fmtDays(range.without_streets)}.`);
    if (range.missing.length) notes.push(`Missing: ${fmtDays(range.missing)}.`);
    if (range.partial.length) notes.push(`Incomplete recording, still included: ${fmtDays(range.partial)}.`);
    if (range.other_method.length) notes.push(`Left out because an older or newer method processed them: ${fmtDays(range.other_method.map((d) => d.day))}.`);
    $('period').innerHTML = notes.join(' ');
}

// Consecutive hours as spans: [7, 8, 10] is "07:00–09:00, 10:00–11:00".
function hourSpans(hours) {
    const spans = [];
    for (const h of hours) {
        if (spans.length && spans.at(-1)[1] === h) spans.at(-1)[1] = h + 1;
        else spans.push([h, h + 1]);
    }
    return spans.map(([a, b]) => `${hh(a)}–${hh(b)}`).join(', ');
}

// Warn about the chosen hours in which most rides weren't counted, so that they don't look like good ones.
function renderSparse() {
    const days = (range?.sparse ?? []).map((d) => ({ ...d, hours: d.hours.filter(inHours) })).filter((d) => d.hours.length);
    const shown = days.slice(-3).reverse(), more = days.length - shown.length;
    $('sparse').hidden = !days.length;
    $('sparse').innerHTML = days.length ? `<strong>Time lost is too low here.</strong> Recording was slow, so most rides aren't counted on
        ${shown.map((d) => `${fmtDay(d.day)} (${hourSpans(d.hours)})`).join('; ')}${more ? ` and ${more} more ${more === 1 ? 'day' : 'days'}` : ''}.` : '';
}

function showEmpty(message) {
    $('sparse').hidden = true;
    document.body.classList.add('no-data');
    features = [];
    ranked = [];
    rowsById = new Map();
    selectedId = null;
    for (const layer of [segLayer, haloLayer, pinLayer]) layer.clearLayers();
    lines = new Map();
    for (const id of ['t-lost', 't-trav', 't-km']) $(id).textContent = '–';
    for (const id of ['legend', 'detail', 'hero-what', 'split', 'split-legend', 'hours', 'hours-scale', 'hours-read', 'lanes-table', 'lanes-note', 'vpm-key', 'vpm', 'vpm-note', 'routes', 'routes-list', 'quality', 'quality-note']) $(id).replaceChildren();
    for (const id of ['detail', 'vpm-note', 'top-more', 'routes-more']) $(id).hidden = true;
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = message;
    $('top').replaceChildren(li);
    renderFilterSummary();
}

let processed = []; // newest first
let dates = null; // the date picker
const MAX_RANGE_DAYS = 100; // the API's limit (src/analytics-range.js)
let request = 0;

function fillLines() {
    const names = new Set(summary.routes.map((r) => r.name));
    if ($('line').value) names.add($('line').value); // keep the choice, even if it didn't run on these days
    const chosen = $('line').value;
    const sorted = [...names].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    $('line').replaceChildren(new Option('All lines', ''), ...sorted.map((n) => new Option(n, n)));
    $('line').value = chosen;
}

async function load() {
    const from = $('day-from').value, to = $('day-to').value;
    const current = ++request; // a slow answer must not replace a newer selection
    for (const b of $('presets').children) b.setAttribute('aria-pressed', to === processed[0] && from === presetStart(+b.dataset.days));
    document.body.classList.add('loading');
    $('period').textContent = 'Loading…';
    try {
        const response = await fetch(`/api/analytics/range?${new URLSearchParams({
            from, to, types: $('types').value, view: $('view').value, ...(chosenLine() && { line: chosenLine() }),
        })}`);
        const body = await response.json().catch(() => null);
        if (current !== request) return;
        if (!response.ok || !body) throw new Error(body?.error || `HTTP ${response.status}`);
        ({ range, summary } = body);
        features = body.segments.features;
        dayCount = Math.max(1, range.included.length);
        for (const el of document.querySelectorAll('.per-day')) el.textContent = perDay();
        for (const el of document.querySelectorAll('.mean-day')) el.textContent = dayCount > 1 ? ', average day' : '';
        for (const el of document.querySelectorAll('.all-lines')) el.textContent = chosenLine() ? ', all lines' : '';
        $('l-trav').textContent = streetsView() ? 'street pieces driven' : 'segments driven';
        $('l-worst').textContent = streetsView() ? 'street pieces' : 'segments';
        renderPeriod();
        if (summary) {
            document.body.classList.remove('no-data');
            fillLines();
            renderQuality();
            render();
        } else showEmpty('No data for this selection.');
    } catch (error) {
        if (current !== request) return;
        summary = null;
        $('period').textContent = '';
        showEmpty(`Analytics data unavailable (${error.message}).`);
    } finally {
        if (current === request) document.body.classList.remove('loading');
    }
}

// First day of the preset that ends on the latest processed day.
function presetStart(days) {
    const start = new Date(Date.parse(`${processed[0]}T00:00:00Z`) - (days - 1) * 86400000).toISOString().slice(0, 10);
    const oldest = processed[processed.length - 1];
    return start < oldest ? oldest : start;
}

// On a wide screen every filter is in view; on a narrow one they fold away behind a summary line.
const placeFilters = () => { $('more-filters').open = desktop.matches; };
placeFilters();
desktop.addEventListener('change', placeFilters);

for (const button of $('metric').children) {
    button.onclick = () => {
        metricKey = button.dataset.metric;
        for (const b of $('metric').children) b.setAttribute('aria-pressed', b === button);
        if (summary) render();
    };
}
$('top-more').onclick = () => { topLong = !topLong; renderTop(); };
$('routes-more').onclick = () => { routesAll = !routesAll; renderRoutes(); };

async function init() {
    const response = await fetch('/api/analytics/days');
    const days = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(days)) {
        showEmpty(`Analytics data unavailable (${days?.error || `HTTP ${response.status}`}).`);
        return;
    }
    if (!days.length) {
        showEmpty('No processed days yet. The nightly job adds yesterday each morning.');
        return;
    }
    processed = days;
    for (const id of ['day-from', 'day-to']) $(id).value = days[0];
    dates = dateRangePicker({ button: $('dates'), from: $('day-from'), to: $('day-to'), days, maxDays: MAX_RANGE_DAYS, onChange: load });
    $('dates').disabled = false;
    $('types').onchange = load;
    $('line').onchange = load;
    $('view').onchange = () => {
        $('line-label').hidden = !streetsView();
        load();
    };
    for (const b of $('presets').children) {
        b.onclick = () => {
            $('day-from').value = presetStart(+b.dataset.days);
            $('day-to').value = processed[0];
            dates.show();
            load();
        };
    }
    for (const id of ['from', 'to', 'mode', 'lanes']) $(id).onchange = () => { if (summary) render(); };
    await load();
}

init();
