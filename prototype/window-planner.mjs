import {element as el, button} from './controls.mjs';
import {DAYS, clockTime, timeValue} from './workspace.mjs';
import {dayLabel, dayPreset, presetDays} from './schedule-labels.mjs';
import {createWindowTimeline} from './window-timeline.mjs';

const DAY = 86400, QUARTER = 900, AXIS = 6 * 3600;
const stamp = sec => sec === DAY ? '24:00' : clockTime(sec, sec % 60 !== 0);
const axisOrder = start => (start - AXIS + DAY) % DAY;
function duration(from, to) {
  const n = to > from ? to - from : DAY + to - from;
  if (n === DAY) return 'All day';
  return [[Math.floor(n / 3600), 'h'], [Math.floor(n / 60) % 60, 'min'], [n % 60, 's']]
    .filter(([v]) => v).map(([v, unit]) => `${v} ${unit}`).join(' ') + (to < from ? ' · ends next day' : '');
}

function dayPicker(w, locked, changed) {
  const panel = el('details', undefined, 'window-days'), summary = el('summary', dayLabel(w.days));
  const label = el('label', 'Repeat on'), wrap = el('span'), select = el('select');
  wrap.dataset.slot = 'native-select-wrapper'; wrap.append(select); label.append(wrap);
  for (const [value, text] of [['daily','Every day'],['weekdays','Weekdays'],['weekends','Weekends'],['custom','Choose days']]) select.add(new Option(text, value));
  select.value = dayPreset(w.days); select.disabled = locked;
  const checks = el('div', undefined, 'ed-days');
  const inputs = DAYS.map((name, d) => {
    const label = el('label', undefined, 'ed-day'), input = el('input');
    input.type = 'checkbox'; input.checked = w.days.includes(d); input.disabled = locked;
    input.setAttribute('aria-label', name); label.append(input, name.slice(0, 3)); checks.append(label);
    input.onchange = () => {
      w.days = inputs.flatMap((box, day) => box.checked ? [day] : []);
      summary.textContent = dayLabel(w.days); changed();
    };
    return input;
  });
  checks.hidden = select.value !== 'custom';
  select.onchange = () => {
    checks.hidden = select.value !== 'custom';
    if (!checks.hidden) return; // Opening custom days is not an edit.
    w.days = presetDays(select.value);
    inputs.forEach((input, d) => { input.checked = w.days.includes(d); });
    summary.textContent = dayLabel(w.days); changed();
  };
  panel.append(summary, label, checks);
  return panel;
}

// The ruler and exact fields edit the same draft objects; display order never
// rewrites a saved window's weekdays or reorders the underlying configuration.
export function createWindowPlanner(windows, {locked, getClock, changed}) {
  const section = el('section', undefined, 'window-planner'); section.id = 'protection-windows';
  const header = el('div', undefined, 'planner-head'), title = el('h2', 'Schedule');
  title.id = 'schedule-times-heading'; header.append(title, el('small','Local time'));
  const list = el('ol'); list.id = 'intervals'; list.setAttribute('aria-label', 'Editing windows');
  const keyboardHelp = 'Press Enter or Space on a window to focus its row.';
  const help = el('p', locked ? keyboardHelp :
    `Click empty space to add a 30-minute window. Drag the center to move or an edge to resize (15-minute steps). Press Esc to cancel a drag. ${keyboardHelp} Enter exact times in Start and End.`, 'ed-hint');
  help.id = 'schedule-format';
  const add = button('Add editing time', () => addWindow(Math.floor((getClock() % DAY + DAY) % DAY / QUARTER) * QUARTER, true));
  add.id = 'protection-add-window'; add.disabled = locked;
  const rows = new Map(); let selected, sequence = 0;
  const timeline = createWindowTimeline({locked,
    onAdd: sec => addWindow(sec, false), onSelect: select, onPreview: showDuration,
    onCommit(w, start, end) {
      if (locked || !section.isConnected) return;
      const row = rows.get(w);
      w.start = row.startInput.value = stamp(start); w.end = row.endInput.value = stamp(end);
      editRow(row);
    },
  });
  function select(w, focus = false) {
    rows.get(selected)?.node.removeAttribute('data-selected');
    selected = w; const row = rows.get(w);
    row?.node.setAttribute('data-selected', ''); timeline.select(w);
    if (focus && row) (locked ? row.node : row.startInput).focus();
  }
  function showDuration(row, start = row.start, end = row.end) {
    const range = start === row.start && end === row.end ? '' : `${stamp(start)}–${stamp(end)} · `;
    row.summary.textContent = row.valid ? range + duration(start, end) : '';
  }
  function measure(row) {
    const w = row.key, from = timeValue(w.start), to = timeValue(w.end, true);
    const badStart = !Number.isFinite(from), badEnd = !Number.isFinite(to);
    const equal = !badStart && from === to;
    row.startInput.setAttribute('aria-invalid', String(badStart)); row.endInput.setAttribute('aria-invalid', String(badEnd || equal));
    const error = badStart ? 'Enter a 24-hour start time (HH:MM or HH:MM:SS).' :
      badEnd ? 'Enter a 24-hour end time, or 24:00 for the end of the day.' :
      equal ? 'Use different start and end times. Use 00:00–24:00 for a full day.' :
      !w.days.length ? 'Select at least one day.' : '';
    row.error.textContent = error;
    row.valid = !error;
    if (!badStart && !badEnd && !equal) { row.start = from; row.end = to; }
    showDuration(row);
    row.label = dayLabel(w.days);
  }
  function layout() {
    const order = [...rows.values()].sort((a,b) => axisOrder(a.start) - axisOrder(b.start));
    // Reorder siblings around the focused field rather than detaching it and losing the caret.
    const fixed = order.findIndex(row => row.node.contains(document.activeElement));
    let anchor = fixed < 0 ? null : order[fixed].node;
    for (let i = (fixed < 0 ? order.length : fixed) - 1; i >= 0; i--) {
      const node = order[i].node;
      if (node.parentNode !== list || node.nextElementSibling !== anchor) list.insertBefore(node, anchor);
      anchor = node;
    }
    if (fixed >= 0) {
      anchor = order[fixed].node;
      for (let i = fixed + 1; i < order.length; i++) {
        const node = order[i].node; if (anchor.nextElementSibling !== node) anchor.after(node); anchor = node;
      }
    }
    timeline.setRows(order);
  }
  function editRow(row) { measure(row); layout(); changed(); }
  function mountRow(w) {
    const node = el('li', undefined, 'planner-row'); node.id = `editing-time-${++sequence}`; node.tabIndex = -1;
    const row = {key:w, node, rowId:node.id, start:AXIS, end:AXIS+1800}; rows.set(w,row);
    row.summary = el('span', undefined, 'planner-duration'); row.error = el('p', undefined, 'planner-error');
    row.error.id = `${node.id}-error`;
    function exact(key, caption) {
      const label = el('label', caption), input = el('input');
      input.type = 'text'; input.value = w[key]; input.placeholder = key === 'start' ? '09:00' : '09:30'; input.spellcheck = false;
      input.autocomplete = 'off'; input.disabled = locked; input.dataset.time = key; input.setAttribute('aria-describedby', row.error.id);
      input.setAttribute('aria-label', `${caption} of editing time ${sequence}`);
      function accept() {
        const normalized = input.value.trim().replace(/^(\d):/, '0$1:');
        const value = Number.isFinite(timeValue(normalized, key === 'end')) ? normalized : input.value;
        if (w[key] !== value) { w[key] = value; editRow(row); }
      }
      input.oninput = accept;
      input.onblur = () => { accept(); if (input.value !== w[key]) input.value = w[key]; };
      label.append(input); node.append(label); return input;
    }
    row.startInput = exact('start','Start'); row.endInput = exact('end','End');
    node.onfocusin = () => select(w);
    const remove = button('Remove', () => {
      const next = node.nextElementSibling ?? node.previousElementSibling;
      windows.splice(windows.indexOf(w), 1); rows.delete(w); node.remove(); layout(); changed();
      (next?.querySelector('[data-time=start]') ?? add).focus();
      if (!next) select(null);
    }, 'ed-remove');
    remove.dataset.remove = ''; remove.setAttribute('aria-label', `Remove editing time ${sequence}`); remove.disabled = locked;
    node.append(row.summary, dayPicker(w, locked, () => editRow(row)), remove, row.error);
    measure(row); return row;
  }
  function addWindow(start, focus) {
    if (locked || !section.isConnected) return;
    const until = start + 1800, w = {days:presetDays('daily'), start:stamp(start), end:stamp(until > DAY ? until - DAY : until)};
    windows.push(w); mountRow(w); layout(); select(w, focus); changed();
  }
  windows.forEach(mountRow); layout();
  section.append(header, timeline.element, help, list, add);
  return section;
}
