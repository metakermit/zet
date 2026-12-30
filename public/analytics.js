// Analytics dashboard: segments coloured by time lost, over one or more days (/api/analytics/range).
// Sums cover all included days; dividing by dayCount gives the per-day figures shown.
// A segment runs from stop to stop, or in the streets view is a ~200 m piece of street that lines share.
// Per-segment hourly sums: h[hour] = [n, duration, dwell, stopped, running, lost, delayGrowth, dwellAtSignal] (seconds).
const N = 0, DUR = 1, DWELL = 2, STOPPED = 3, RUNNING = 4, LOST = 5, GROWTH = 6, DWELL_SIGNAL = 7;
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const SEQ = [1, 2, 3, 4, 5].map((i) => css(`--seq-${i}`));
const MIN_N_PER_VEHICLE = 3;

const $ = (id) => document.getElementById(id);
const map = L.map('map').setView([45.8, 15.98], 12);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    className: 'muted-tiles',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);
const segLayer = L.layerGroup().addTo(map);
const canvas = L.canvas({ tolerance: 5 }); // thousands of street pieces are too many for SVG
const legend = L.control({ position: 'bottomright' });
legend.onAdd = () => L.DomUtil.create('div', 'legend');
legend.addTo(map);

let summary = null;
let range = null;
let dayCount = 1;
let features = [];
let lines = new Map();

const fmtMin = (s) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`);
const fmtNum = (v) => v.toLocaleString('en', { maximumFractionDigits: v < 10 ? 1 : 0 });
const fmtS = (s) => `${Math.round(s)} s`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

for (let h = 0; h < 24; h++) $('from').add(new Option(`${String(h).padStart(2, '0')}:00`, h));
for (let h = 1; h <= 24; h++) $('to').add(new Option(`${String(h).padStart(2, '0')}:00`, h));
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
const metric = () => METRICS[$('metric').value];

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

const SPLIT = [['running', RUNNING], ['stopped', STOPPED], ['dwell', DWELL]];

function splitSpans(s) {
    return SPLIT.filter(([, i]) => s[i] > 0)
        .map(([k, i]) => `<span style="flex:${s[i]};background:var(--${k})" title="${k}"></span>`)
        .join('');
}

function popupHtml(f, s) {
    const p = f.properties;
    const total = s[DWELL] + s[STOPPED] + s[RUNNING] || 1;
    const pct = (v) => `${Math.round((100 * v) / total)}%`;
    return `<div class="popup">
        <h3>${esc(nameOf(p))}</h3>
        <div style="font-size:12px;color:var(--ink-2)">${chosenLine() ? `Line ${esc(chosenLine())} only; used by` : 'Lines'} ${esc(p.routes.join(', '))} · ${p.length_m} m${p.suspect_stops ? ' · ⚠ stop position suspect' : ''}</div>
        <div class="split" style="height:8px">${splitSpans(s)}</div>
        <div class="split-legend">
            <span><i class="swatch" style="background:var(--running)"></i>running ${pct(s[RUNNING])}</span>
            <span><i class="swatch" style="background:var(--stopped)"></i>stopped ${pct(s[STOPPED])}</span>
            <span><i class="swatch" style="background:var(--dwell)"></i>dwell ${pct(s[DWELL])}</span>
        </div>
        <div class="kv">
            ${p.separation ? `<span>Lanes (OSM)</span><span>${LANES[p.separation]}${p.separation_checked ? ' ✓' : ''}</span>
            <span>Signals (OSM)</span><span>${p.signals}</span>` : ''}
            ${p.signal_at_stop && !range.untagged.length ? `<span>Dwell at a signal</span><span>${fmtS(dwellAtSignal(f) / s[N])} per vehicle</span>` : ''}
            <span>Traversals${perDay()}</span><span>${fmtNum(s[N] / dayCount)}</span>
            <span>Mean time</span><span>${fmtS(s[DUR] / s[N])}</span>
            <span>Mean speed</span><span>${fmtKmh(speedKmh(f, s))}</span>
            <span>Free-flow running</span><span>${p.free_flow_s == null ? 'not enough data' : fmtS(p.free_flow_s)}</span>
            <span>Lost per vehicle</span><span>${fmtS(s[LOST] / s[N])}</span>
            <span>Total lost${perDay()}</span><span>${fmtMin(s[LOST] / dayCount)}</span>
            ${p.from ? `<span>Mean delay growth</span><span>${fmtS(s[GROWTH] / s[N])}</span>` : ''}
        </div>
    </div>`;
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
map.on('zoomend', () => { for (const line of lines.values()) placeLine(line); });

function renderMap(rows, b) {
    segLayer.clearLayers();
    lines = new Map();
    const maxN = Math.max(1, ...rows.map((r) => r.s[N]));
    // Draw the worst segments last so they sit on top; segments without a value go first.
    const m = metric();
    const rank = (r) => (r.value == null ? -Infinity : m.lowIsBad ? -r.value : r.value);
    for (const r of [...rows].sort((a, b2) => rank(a) - rank(b2))) {
        const latlngs = r.f.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
        const weight = 2 + 4 * Math.sqrt(r.s[N] / maxN);
        const line = L.polyline(latlngs, {
            ...(streetsView() && { renderer: canvas }),
            color: r.value == null ? css('--axis') : colourFor(r.value, b),
            weight,
            opacity: 0.9,
            lineCap: 'round',
        });
        line.baseWeight = weight;
        if (streetsView()) line.course = latlngs;
        placeLine(line);
        line.bindPopup(() => popupHtml(r.f, r.s), { maxWidth: 300 });
        line.on('mouseover', () => line.setStyle({ weight: weight + 3 }));
        line.on('mouseout', () => line.setStyle({ weight }));
        line.addTo(segLayer);
        lines.set(r.f.properties.id, line);
    }

    const u = m.fmt;
    const labels = b.length
        ? [`≤ ${u(b[0])}`, `${u(b[0])}–${u(b[1])}`, `${u(b[1])}–${u(b[2])}`, `${u(b[2])}–${u(b[3])}`, `> ${u(b[3])}`]
        : [];
    // Legend always reads light to dark.
    const rowsHtml = labels.map((l, i) => `<div class="row"><span class="line" style="background:${stepColour(i)}"></span>${l}</div>`);
    if (m.lowIsBad) rowsHtml.reverse();
    legend.getContainer().innerHTML = `<strong>${m.title}</strong>${rowsHtml.join('')}<div class="row" style="color:var(--muted)">width = traffic</div>`;
}

function renderTop(rows) {
    const top = rows.filter((r) => r.s[LOST] > 0).sort((a, b) => b.s[LOST] - a.s[LOST]).slice(0, 20);
    const max = top[0]?.s[LOST] || 1;
    $('top').innerHTML = top.length
        ? top.map((r, i) => `<li data-id="${esc(r.f.properties.id)}">
            <span class="rank">${i + 1}</span>
            <span class="name">${esc(nameOf(r.f.properties))} <span class="routes">${esc(r.f.properties.routes.join(', '))}</span></span>
            <span class="val">${fmtMin(r.s[LOST] / dayCount)}</span>
            <span></span><span class="bar" style="width:${(100 * r.s[LOST]) / max}%"></span>
        </li>`).join('')
        : '<li class="empty">No data for this selection.</li>';
    for (const li of $('top').querySelectorAll('li[data-id]')) {
        li.onclick = () => {
            const line = lines.get(li.dataset.id);
            map.fitBounds(line.getBounds(), { maxZoom: 16, padding: [40, 40] });
            line.openPopup();
        };
    }
}

function renderTotals(rows) {
    const t = [0, 0, 0, 0, 0, 0, 0];
    for (const r of rows) for (let i = 0; i < t.length; i++) t[i] += r.s[i];
    $('t-lost').textContent = (t[LOST] / dayCount / 3600).toFixed(1);
    $('t-trav').textContent = Math.round(t[N] / dayCount).toLocaleString('en');
    const km = chosenLine() ? summary.routes.find((r) => r.name === chosenLine())?.km ?? 0 : summary.km_driven;
    $('t-km').textContent = Math.round(km / dayCount).toLocaleString('en');
    const total = t[DWELL] + t[STOPPED] + t[RUNNING] || 1;
    $('split').innerHTML = splitSpans(t);
    const labels = { running: 'running', stopped: 'stopped away from stops', dwell: 'dwell at stops' };
    $('split-legend').innerHTML = SPLIT.map(([k, i]) =>
        `<span><i class="swatch" style="background:var(--${k})"></i>${labels[k]} ${(t[i] / dayCount / 3600).toFixed(1)} h (${Math.round((100 * t[i]) / total)}%)</span>`).join('');
}

// Time lost per km driven, by lane separation. Ignores the lane filter, since it compares its options.
function renderLanes() {
    const rows = features.filter(modeMatches).map((f) => ({ f, s: sumHours(f) })).filter((r) => r.s[N] > 0);
    if (!rows.some((r) => r.f.properties.separation)) {
        $('lanes-table').innerHTML = '';
        $('lanes-note').textContent = 'No OpenStreetMap lane data for the selected days yet.';
        return;
    }
    const body = [];
    for (const tram of [true, false]) {
        for (const status of Object.keys(LANES)) {
            const group = rows.filter((r) => r.f.properties.tram === tram && lanesOf(r.f) === status);
            if (!group.length) continue;
            const km = group.reduce((a, r) => a + (r.s[N] * r.f.properties.length_m) / 1000, 0);
            const lost = group.reduce((a, r) => a + r.s[LOST], 0);
            const signals = group.reduce((a, r) => a + r.s[N] * (r.f.properties.signals || 0), 0);
            const perKm = (v) => (km ? v / km : 0);
            body.push(`<tr><td>${tram ? '🚃' : '🚌'} ${LANES[status]}</td><td>${group.length}</td><td>${Math.round(km / dayCount).toLocaleString('en')}</td>
                <td>${fmtS(perKm(lost))}</td><td>${perKm(signals).toFixed(1)}</td></tr>`);
        }
    }
    $('lanes-table').innerHTML = `<thead><tr><th>Lanes</th><th>${streetsView() ? 'Pieces' : 'Segments'}</th><th>km driven${perDay()}</th><th>Lost / km</th><th>Signals / km</th></tr></thead><tbody>${body.join('')}</tbody>`;
    const dwell = rows.reduce((a, r) => a + r.s[DWELL], 0);
    const atSignal = rows.reduce((a, r) => a + dwellAtSignal(r.f), 0);
    $('lanes-note').innerHTML = `Lane and signal data © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, matched automatically.
        Up to ${fmtMin(atSignal / dayCount)} of the ${fmtMin(dwell / dayCount)} dwell${perDay()} is within 50 m of a signal ahead, so it may be queueing at the light. It isn't counted as lost.${range.untagged.length
            ? ` ${range.untagged.length} of ${dayCount} days were processed before signals were tagged, so the true figure is probably higher.` : ''}`;
}

const VEHICLE_TYPES = [
    { key: 'trams', name: 'Trams', color: 'var(--tram)' },
    { key: 'buses', name: 'Buses', color: 'var(--bus)' },
];

function renderVehicles() {
    // Days processed before trams and buses were counted apart have only the total.
    const typed = summary.vehicles_per_minute.filter((d) => d.trams != null);
    const series = typed.length ? VEHICLE_TYPES : [{ key: 'vehicles', name: 'Vehicles', color: 'var(--running)' }];
    // t is minutes since the service date's midnight, so service after midnight continues past 24:00.
    const data = typed.length ? typed : summary.vehicles_per_minute;
    const untyped = range.without_vehicle_types;
    $('vpm-legend').innerHTML = typed.length
        ? series.map((s) => `<span><span class="swatch" style="background:${s.color}"></span>${s.name}</span>`).join('') : '';
    $('vpm-note').textContent = !untyped.length ? ''
        : typed.length ? `Without ${fmtDays(untyped)}, where trams and buses haven't been counted separately yet.`
            : "Trams and buses haven't been counted separately for this period yet.";
    const el = $('vpm');
    if (data.length < 2) {
        el.innerHTML = '<p class="empty">Not enough data yet.</p>';
        return;
    }
    const W = el.clientWidth || 360, H = 110, padL = 30, padB = 18, padT = 8;
    const t0 = data[0].t, t1 = data[data.length - 1].t;
    const vMax = Math.max(...data.flatMap((d) => series.map((s) => d[s.key])));
    const yMax = Math.ceil(vMax / 50) * 50 || 50;
    const x = (t) => padL + ((t - t0) / Math.max(1, t1 - t0)) * (W - padL - 4);
    const y = (v) => padT + (1 - v / yMax) * (H - padT - padB);
    // Break the line where minutes are missing (no service or no data) instead of bridging the gap.
    const path = (key) => data.map((d, i) => `${i && d.t - data[i - 1].t <= 5 ? 'L' : 'M'}${x(d.t).toFixed(1)},${y(d[key]).toFixed(1)}`).join('');
    const ticks = [0, yMax / 2, yMax];
    const hourTicks = [];
    for (let h = Math.ceil(t0 / 60); h * 60 <= t1; h += Math.max(1, Math.ceil((t1 - t0) / 60 / 6))) hourTicks.push(h);
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${typed.length ? 'Trams and buses' : 'Vehicles'} in service per minute">
        ${ticks.map((v) => `<line x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="var(--grid)" stroke-width="1"/>
            <text x="${padL - 6}" y="${y(v) + 4}" font-size="10" text-anchor="end" fill="var(--muted)">${v}</text>`).join('')}
        ${hourTicks.map((h) => `<text x="${x(h * 60)}" y="${H - 4}" font-size="10" text-anchor="middle" fill="var(--muted)">${String(h % 24).padStart(2, '0')}:00</text>`).join('')}
        ${series.map((s) => `<path d="${path(s.key)}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round"/>`).join('')}
        <line id="vpm-x" y1="${padT}" y2="${H - padB}" stroke="var(--axis)" visibility="hidden"/>
        ${series.map((s) => `<circle class="vpm-dot" r="4" fill="${s.color}" stroke="var(--surface)" stroke-width="2" visibility="hidden"/>`).join('')}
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
let routeSort = { key: 'lost_h', dir: -1 };
function renderRoutes() {
    const mode = $('mode').value;
    const cols = [
        ['name', 'Line'], ['trips', 'Trips'], ['km', 'km'], ['lost_h', 'Lost h'], ['dwell_h', 'Dwell h'],
        ['median_delay_s', 'Delay p50'], ['p90_delay_s', 'p90'], ['headway_cv', 'Headway CV'],
    ];
    const rows = summary.routes
        .filter((r) => (mode === 'all' || r.type === mode) && (!chosenLine() || r.name === chosenLine()))
        .map((r) => ({ ...r, trips: Math.round(r.trips / dayCount), km: tenth(r.km / dayCount), lost_h: tenth(r.lost_h / dayCount), dwell_h: tenth(r.dwell_h / dayCount) }))
        .sort((a, b) => {
            const av = a[routeSort.key], bv = b[routeSort.key];
            if (routeSort.key === 'name') return routeSort.dir * String(av).localeCompare(String(bv), 'en', { numeric: true });
            return routeSort.dir * ((av ?? -Infinity) - (bv ?? -Infinity));
        });
    const fmt = (k, v) => (v == null ? '–' : k.endsWith('_s') ? `${Math.round(v / 60 * 10) / 10} min` : v);
    $('routes').innerHTML = `<thead><tr>${cols.map(([k, l]) => `<th data-k="${k}">${l}${routeSort.key === k ? (routeSort.dir < 0 ? ' ↓' : ' ↑') : ''}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((r) => `<tr title="${esc(r.long_name)}">${cols.map(([k]) => `<td>${k === 'name' ? `${r.type === 'tram' ? '🚃' : '🚌'} ${esc(r.name)}` : fmt(k, r[k])}</td>`).join('')}</tr>`).join('')}</tbody>`;
    for (const th of $('routes').querySelectorAll('th')) {
        th.onclick = () => {
            routeSort = { key: th.dataset.k, dir: routeSort.key === th.dataset.k ? -routeSort.dir : -1 };
            renderRoutes();
        };
    }
}

function renderQuality() {
    const c = summary.coverage;
    const pct = (a, b) => `${((100 * a) / Math.max(1, b)).toFixed(1)}%`;
    $('quality').innerHTML = `
        ${c.snapshots.toLocaleString('en')} snapshots, ${c.pings_unique.toLocaleString('en')} unique pings.
        Without trip: ${pct(c.pings_no_trip, c.pings_unique)} · cancelled trips: ${pct(c.pings_canceled_trip, c.pings_unique)} ·
        off-route (&gt; 40 m): ${pct(c.off_route, c.pings_service_day)} · backwards: ${pct(c.backwards, c.pings_service_day)}.<br>
        ${summary.traversals_good.toLocaleString('en')} of ${summary.traversals.toLocaleString('en')} traversals have no ping gap over 60 s and are shown.
        Free-flow baseline for ${summary.free_flow.segments} ${streetsView() ? 'street pieces' : 'segments'} (≥ ${summary.free_flow.min_samples} samples, ${summary.free_flow.window_days_found} day(s) of data);
        ${streetsView() ? 'pieces' : 'segments'} without one count only stopped time as lost.<br>
        ${streetsView() ? 'Shorter pieces show more of the time lost, so totals are higher than stop to stop. Compare days and places within one view.<br>' : ''}
        Observed / scheduled time: ${summary.observed_vs_scheduled}. Static feed ${esc(summary.static_feed_version)}, method ${esc(summary.method_version)}.${dayCount > 1 ? '<br>Over several days, line delays and headway CV are averages of the daily figures, weighted by trips.' : ''}`;
}

function render() {
    const rows = features.filter((f) => modeMatches(f) && lanesMatch(f)).map((f) => {
        const s = sumHours(f);
        return { f, s, value: s[N] ? metric().value(f, s) : null };
    }).filter((r) => r.s[N] > 0);
    const b = breaks(rows.map((r) => r.value).filter((v) => v != null));
    renderMap(rows, b);
    renderTop(rows);
    renderTotals(rows);
    renderLanes();
    renderRoutes();
}

const TYPE_NAMES = { weekday: ['weekday', 'weekdays'], saturday: ['Saturday', 'Saturdays'], sunday: ['Sunday', 'Sundays'], holiday: ['public holiday', 'public holidays'] };
const fmtDay = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
const fmtDays = (days) => (days.length > 6 ? `${days.slice(0, 6).map(fmtDay).join(', ')} and ${days.length - 6} more` : days.map(fmtDay).join(', '));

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
    $('period').innerHTML = notes.join('<br>');
}

function showEmpty(message) {
    features = [];
    segLayer.clearLayers();
    lines = new Map();
    legend.getContainer().innerHTML = '';
    for (const id of ['t-lost', 't-trav', 't-km']) $(id).textContent = '–';
    for (const id of ['split', 'split-legend', 'vpm-legend', 'vpm', 'vpm-note', 'routes', 'quality']) $(id).replaceChildren();
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = message;
    $('top').replaceChildren(li);
}

let processed = []; // newest first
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
    if (!from || !to || from > to) {
        document.body.classList.remove('loading');
        summary = null;
        $('period').textContent = 'The first day must be on or before the last day.';
        showEmpty('Choose a valid date range.');
        return;
    }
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
        $('l-trav').textContent = streetsView() ? 'street pieces driven' : 'segment traversals';
        $('l-worst').textContent = streetsView() ? 'street pieces' : 'segments';
        renderPeriod();
        if (summary) {
            fillLines();
            renderVehicles();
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
    for (const id of ['day-from', 'day-to']) {
        $(id).min = days[days.length - 1];
        $(id).max = days[0];
        $(id).value = days[0];
        $(id).onchange = load;
    }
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
            load();
        };
    }
    for (const id of ['from', 'to', 'mode', 'lanes', 'metric']) $(id).onchange = () => { if (summary) render(); };
    await load();
}

init();
