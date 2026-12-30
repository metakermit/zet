// From/to date picker: one button that opens a calendar where you click the first day, then the last.
// Dates are YYYY-MM-DD strings, so comparing them as strings orders them.

const DAY_MS = 86400000;
const parse = (day) => Date.parse(`${day}T00:00:00Z`);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const format = (options) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...options });

const shortDay = format({ day: 'numeric', month: 'short', year: 'numeric' });
const longDay = format({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const monthName = format({ month: 'long', year: 'numeric' });

export const addDays = (day, n) => iso(parse(day) + n * DAY_MS);
export const daysApart = (a, b) => Math.abs(parse(a) - parse(b)) / DAY_MS;
export const rangeLabel = (from, to) => shortDay.formatRange(parse(from), parse(to));

// The same day n months away, or that month's last day if it is shorter.
export function addMonths(day, n) {
    const [y, m, d] = day.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
    return iso(Date.UTC(y, m - 1 + n, Math.min(d, lastDay)));
}

// The month's days in weeks from Monday; null where a week reaches into another month.
export function monthWeeks(month) {
    const first = `${month}-01`;
    const count = daysApart(first, addMonths(first, 1));
    const cells = Array((new Date(parse(first)).getUTCDay() + 6) % 7).fill(null);
    for (let i = 0; i < count; i++) cells.push(addDays(first, i));
    while (cells.length % 7) cells.push(null);
    return Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));
}

/**
 * button: opens the calendar and shows the chosen range. from, to: inputs holding the first and last day.
 * days: the days that have data, the only ones that can be chosen. maxDays: longest range allowed.
 * onChange: called after both inputs have been set. Returns show(), to call when the inputs change elsewhere.
 */
export function dateRangePicker({ button, from, to, days, maxDays, onChange }) {
    const available = new Set(days);
    const sorted = [...days].sort();
    const oldest = sorted[0], newest = sorted[sorted.length - 1];
    let first = null; // the first click, while the second is awaited
    let focused = newest; // the day the arrow keys move from; its month is the one shown

    const panel = document.createElement('div');
    panel.className = 'date-range';
    panel.popover = 'auto';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Choose the first and last day');
    panel.innerHTML = `
        <div class="dr-head">
            <button type="button" class="dr-nav" data-step="-1" aria-label="Previous month">‹</button>
            <span class="dr-month" aria-live="polite"></span>
            <button type="button" class="dr-nav" data-step="1" aria-label="Next month">›</button>
        </div>
        <table role="grid">
            <thead><tr>${['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
                .map((d) => `<th scope="col" abbr="${d}">${d.slice(0, 2)}</th>`).join('')}</tr></thead>
            <tbody></tbody>
        </table>
        <p class="dr-hint" role="status"></p>
        <p class="dr-key">Crossed out: no data for that day.</p>`;
    button.after(panel);
    button.popoverTargetElement = panel;
    button.setAttribute('aria-haspopup', 'dialog');
    const body = panel.querySelector('tbody');

    const tooFar = (day) => first !== null && daysApart(first, day) >= maxDays;
    const canPick = (day) => available.has(day) && !tooFar(day);
    const clamp = (day) => (day < oldest ? oldest : day > newest ? newest : day);

    // Tints the range: the chosen one or, after the first click, the one that ends at `end`.
    function paint(end = first) {
        const [a, b] = first === null ? [from.value, to.value] : [first, end].sort();
        for (const cell of body.querySelectorAll('td[data-day]')) {
            const { day } = cell.dataset;
            cell.classList.toggle('dr-in', day >= a && day <= b);
            cell.classList.toggle('dr-end', day === a || day === b);
            cell.setAttribute('aria-selected', day >= a && day <= b);
        }
    }

    function render() {
        const month = focused.slice(0, 7);
        panel.querySelector('.dr-month').textContent = monthName.format(parse(focused));
        panel.querySelector('[data-step="-1"]').disabled = month <= oldest.slice(0, 7);
        panel.querySelector('[data-step="1"]').disabled = month >= newest.slice(0, 7);
        const weeks = monthWeeks(month);
        body.innerHTML = weeks.map((week) => `<tr>${week.map((day) => {
            if (!day) return '<td></td>';
            const gap = !available.has(day) && day > oldest && day < newest;
            const why = gap ? ', no data' : available.has(day) && tooFar(day) ? `, more than ${maxDays} days away` : '';
            return `<td role="gridcell" data-day="${day}"><button type="button" tabindex="${day === focused ? 0 : -1}"
                class="${gap ? 'dr-gap' : ''}" aria-disabled="${!canPick(day)}"
                aria-label="${longDay.format(parse(day))}${why}">${+day.slice(8)}</button></td>`;
        }).join('')}</tr>`).join('');
        panel.querySelector('.dr-key').hidden = !body.querySelector('.dr-gap');
        panel.querySelector('.dr-hint').textContent = first === null ? 'Choose the first day.'
            : `From ${shortDay.format(parse(first))}. Now choose the last day, or the same day again for one day.`;
        paint();
    }

    function focusDay(day) {
        focused = clamp(day);
        render();
        body.querySelector(`[data-day="${focused}"] button`).focus();
    }

    // Below the button, or above it when there is more room there; always inside the window.
    function place() {
        const b = button.getBoundingClientRect(), p = panel.getBoundingClientRect();
        const below = b.bottom + 4 + p.height <= innerHeight || b.top < innerHeight - b.bottom;
        panel.style.left = `${Math.max(8, Math.min(b.left, document.documentElement.clientWidth - p.width - 8))}px`;
        panel.style.top = `${Math.max(8, Math.min(below ? b.bottom + 4 : b.top - p.height - 4, innerHeight - p.height - 8))}px`;
    }

    function show() {
        button.textContent = from.value && to.value ? rangeLabel(from.value, to.value) : 'Choose dates';
    }

    // Before it opens, so that the browser moves focus to the chosen day as part of opening.
    panel.addEventListener('beforetoggle', (e) => {
        first = null; // closing after one click keeps the range as it was
        if (e.newState !== 'open') return;
        panel.style.opacity = 0; // until it is placed
        focused = clamp(to.value || newest);
        render();
        body.querySelector(`[data-day="${focused}"] button`).autofocus = true;
    });

    panel.addEventListener('toggle', (e) => {
        const open = e.newState === 'open';
        for (const [target, type] of [[window, 'resize'], [document, 'scroll']]) {
            if (open) target.addEventListener(type, place, true);
            else target.removeEventListener(type, place, true);
        }
        if (!open) return;
        place();
        panel.style.opacity = '';
    });

    panel.addEventListener('click', (e) => {
        const step = e.target.closest('[data-step]');
        if (step) {
            focused = clamp(addMonths(focused, +step.dataset.step));
            render();
            place();
            return;
        }
        const day = e.target.closest('td[data-day]')?.dataset.day;
        if (!day || !canPick(day)) return;
        if (first === null) {
            first = day;
            focusDay(day);
            place();
            return;
        }
        [from.value, to.value] = [first, day].sort();
        show();
        panel.hidePopover();
        button.focus();
        onChange();
    });

    const preview = (e) => {
        const day = e.target.closest('td[data-day]')?.dataset.day;
        if (first !== null && day) paint(canPick(day) ? day : first);
    };
    body.addEventListener('pointerover', preview);
    body.addEventListener('focusin', preview);

    body.addEventListener('keydown', (e) => {
        const weekday = (new Date(parse(focused)).getUTCDay() + 6) % 7;
        const target = {
            ArrowLeft: () => addDays(focused, -1),
            ArrowRight: () => addDays(focused, 1),
            ArrowUp: () => addDays(focused, -7),
            ArrowDown: () => addDays(focused, 7),
            Home: () => addDays(focused, -weekday),
            End: () => addDays(focused, 6 - weekday),
            PageUp: () => addMonths(focused, -1),
            PageDown: () => addMonths(focused, 1),
        }[e.key];
        if (!target) return;
        e.preventDefault();
        focusDay(target());
        place();
    });

    show();
    return { show };
}
