const DAY = 86400;
const AXIS_START = 6 * 3600;
const SNAP = 15 * 60;
const ADD_DURATION = 30 * 60;
const wrap = value => (value % DAY + DAY) % DAY;
const axisOffset = value => wrap(value - AXIS_START);
const duration = (start, end) => end < start ? end + DAY - start : end - start;
const percent = seconds => `${seconds / DAY * 100}%`;
const pad = number => String(number).padStart(2, '0');
function clock(seconds) {
  const fine = seconds % 60;
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}${fine ? `:${pad(fine)}` : ''}`;
}

// Ordered from the actual start: the second segment, if any, continues at 06:00.
// This also covers a full day (with both real handles at midnight).
export function timelineSegments(start, end) {
  const from = axisOffset(start), to = from + duration(start, end);
  return to > DAY ? [[from, DAY], [0, to - DAY]] : [[from, to]];
}

// Snap the displacement rather than the endpoints so typed seconds survive a move.
// A whole day has exactly one valid representation: 00:00–24:00.
export function dragWindow(start, end, mode, delta) {
  const length = duration(start, end);
  if (!delta) return [start, end];
  if (mode === 'move') {
    if (length === DAY || wrap(delta) === 0) return [start, end];
    return [wrap(start + delta), wrap(end + delta) || DAY];
  }
  if (mode === 'start') {
    const max = wrap(end) === 0 ? DAY : DAY - 1;
    const next = Math.max(1, Math.min(max, length - delta));
    if (next === length) return [start, end];
    return [wrap(end - next), next === DAY ? DAY : end];
  }
  const max = start === 0 ? DAY : DAY - 1;
  const next = Math.max(1, Math.min(max, length + delta));
  if (next === length) return [start, end];
  return [start, wrap(start + next) || DAY];
}

function overlaps(a, b) {
  // For half-open circular intervals an overlap contains at least one start.
  return wrap(a.start - b.start) < duration(b.start, b.end) ||
    wrap(b.start - a.start) < duration(a.start, a.end);
}

function layout(track, rows) {
  const splits = row => axisOffset(row.item.start) + duration(row.item.start, row.item.end) > DAY;
  // Place wrapping ranges first, since they occupy both ends of the ruler.
  const ordered = rows.slice().sort((a, b) => Number(splits(b)) - Number(splits(a)) || axisOffset(a.item.start) - axisOffset(b.item.start));
  const lanes = [];
  for (const row of ordered) {
    let lane = lanes.findIndex(items => !items.some(item => overlaps(row.item, item)));
    if (lane < 0) lane = lanes.push([]) - 1;
    lanes[lane].push(row.item);
    row.block.style.setProperty('--lane', lane);
  }
  track.style.setProperty('--lanes', Math.max(1, lanes.length));
}

function node(tag, className, attributes = {}) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  return element;
}

function createAxis() {
  const axis = node('div', 'schedule-axis', {'aria-hidden': 'true'});
  for (let i = 0; i <= 24; i++) {
    if (i % 2 !== 0 && i % 3 !== 0) continue;
    const tick = node('span');
    tick.style.gridColumn = i + 1;
    tick.dataset.step = i % 6 === 0 ? '6' : i % 3 === 0 ? '3' : '2';
    if (i === 18) {
      const day = node('span', 'axis-next-day');
      day.textContent = 'next day';
      tick.append('Midnight ', day);
    } else {
      tick.textContent = pad((6 + i) % 24);
      const minutes = node('span', 'axis-minutes');
      minutes.textContent = ':00';
      tick.append(minutes);
    }
    axis.append(tick);
  }
  return axis;
}

function segment(main) {
  const element = node('div', 'interval-segment', main ? {} : {'aria-hidden': 'true'});
  const bar = node(main ? 'button' : 'span', 'interval-bar', main ? {type: 'button', role: 'button', 'aria-pressed': 'false', 'data-drag': 'move'} : {'data-drag': 'move'});
  const label = node('span', '', {'aria-hidden': 'true'});
  const shortLabel = node('span', '', {'aria-hidden': 'true', 'data-label': 'start'});
  bar.append(label, shortLabel);
  element.append(bar);
  if (main) element.append(node('span', 'interval-grip', {'data-drag': 'start', title: 'Drag to change start time', 'aria-hidden': 'true'}));
  const endGrip = node('span', 'interval-grip', {'data-drag': 'end', title: 'Drag to change end time', 'aria-hidden': 'true'});
  element.append(endGrip);
  return {element, bar, label, shortLabel, endGrip};
}

function paint(row, start = row.item.start, end = row.item.end) {
  const {item, first, second, block} = row;
  const parts = timelineSegments(start, end);
  const split = parts.length > 1;
  const range = `${clock(start)}–${clock(end)}`;
  const identity = [item.label, range + (start > end ? ' next day' : '')].filter(Boolean).join(', ');
  first.bar.setAttribute('aria-label', item.valid ? identity : `Invalid editing window: ${identity}`);
  for (const {bar} of [first, second]) bar.title = identity;
  block.toggleAttribute('data-invalid', !item.valid);
  block.toggleAttribute('data-full-day', duration(start, end) === DAY);
  first.endGrip.hidden = split;
  second.element.hidden = !split;
  for (const [i, [from, to]] of parts.entries()) {
    const part = i === 0 ? first : second;
    part.element.style.insetInlineStart = percent(from);
    part.element.style.inlineSize = percent(to - from);
    const begin = clock(i === 0 ? start : AXIS_START);
    const finish = clock(i === 0 && split ? AXIS_START : end);
    part.label.textContent = `${begin}–${finish}`;
    part.shortLabel.textContent = begin;
  }
}

export function createWindowTimeline({locked, onAdd, onSelect, onPreview, onCommit}) {
  const isLocked = typeof locked === 'function' ? locked : () => locked;
  const element = node('div', 'schedule-timeline');
  const plot = node('div', 'schedule-plot');
  const track = node('div', '', {id: 'schedule-track', role: 'group', 'aria-label': 'Editing window timeline, 06:00 to 06:00 the next day (local time)', 'aria-describedby': 'schedule-format'});
  const empty = node('span', 'schedule-empty-cue', {'aria-hidden': 'true'});
  empty.textContent = 'No editing windows';
  const placement = node('span', '', {id: 'schedule-placement-time', 'aria-hidden': 'true', hidden: ''});
  plot.style.setProperty('--placement-size', percent(ADD_DURATION));
  plot.append(track, empty, placement);
  element.append(createAxis(), plot);
  const rows = new Map();
  let selected, press;

  function refreshLock() {
    const readonly = isLocked();
    element.toggleAttribute('data-readonly', readonly);
    if (readonly) placement.hidden = true;
    return readonly;
  }

  function select(key) {
    if (selected !== key) {
      rows.get(selected)?.first.bar.setAttribute('aria-pressed', 'false');
      selected = key;
    }
    rows.get(key)?.first.bar.setAttribute('aria-pressed', 'true');
  }

  function choose(row, focusRow) {
    if (!focusRow && selected === row.item.key) return;
    select(row.item.key);
    onSelect(row.item.key, focusRow);
  }

  function addBlock(item) {
    const block = node('div', 'interval-block');
    const first = segment(true), second = segment(false);
    block.append(first.element, second.element);
    const row = {item, block, first, second};
    block.addEventListener('pointerdown', event => {
      const mode = event.target.closest('[data-drag]')?.dataset.drag;
      if (mode) startPress(event, row, mode);
    });
    first.bar.addEventListener('focus', () => choose(row, false));
    // Native Enter/Space and assistive-technology activation. Pointer selection
    // is finished on pointerup below (drags must not scroll/focus a row).
    first.bar.addEventListener('click', event => {
      if (event.detail === 0) choose(row, true);
    });
    track.append(block);
    return row;
  }

  function finishPress(apply = false) {
    if (!press) return;
    const {row, pointer, capture, start, end, moved, edit, place} = press;
    press = undefined;
    capture.removeEventListener('pointermove', updatePress);
    capture.removeEventListener('pointerup', releasePress);
    window.removeEventListener('pointercancel', cancelPress);
    window.removeEventListener('lostpointercapture', cancelPress);
    window.removeEventListener('blur', cancelPress);
    window.removeEventListener('keydown', escapePress);
    if (capture.hasPointerCapture(pointer)) capture.releasePointerCapture(pointer);
    if (row) {
      row.block.removeAttribute('data-dragging');
      if (apply && edit && moved && !refreshLock() && row.item.valid && (start !== row.item.start || end !== row.item.end)) {
        onCommit(row.item.key, start, end);
      } else if (edit && moved) {
        paint(row);
        onPreview(row.item);
      } else if (apply && !moved) choose(row, true);
    } else if (apply && !moved && place !== undefined && !refreshLock()) {
      placement.hidden = true;
      onAdd(place);
    }
  }

  function setRows(items) {
    // Any external row refresh wins over an unfinished gesture.
    finishPress();
    placement.hidden = true;
    refreshLock();
    const keys = new Set(items.map(item => item.key));
    for (const [key, row] of rows) {
      if (keys.has(key)) continue;
      row.block.remove();
      rows.delete(key);
    }
    if (!keys.has(selected)) selected = undefined;
    const ordered = items.map(item => {
      let row = rows.get(item.key);
      if (!row) {
        row = addBlock(item);
        rows.set(item.key, row);
      }
      row.item = item;
      row.first.bar.setAttribute('aria-controls', item.rowId);
      row.first.bar.setAttribute('aria-pressed', String(selected === item.key));
      paint(row);
      return row;
    }).sort((a, b) => axisOffset(a.item.start) - axisOffset(b.item.start));
    // Move the siblings around a focused block rather than detaching it.
    const focused = ordered.findIndex(row => row.block.contains(document.activeElement));
    if (focused >= 0) {
      let next = ordered[focused].block;
      for (let i = focused - 1; i >= 0; i--) {
        const block = ordered[i].block;
        if (block.nextElementSibling !== next) track.insertBefore(block, next);
        next = block;
      }
      let previous = ordered[focused].block;
      for (let i = focused + 1; i < ordered.length; i++) {
        const block = ordered[i].block;
        if (previous.nextElementSibling !== block) previous.after(block);
        previous = block;
      }
    } else {
      let next = null;
      for (let i = ordered.length - 1; i >= 0; i--) {
        const block = ordered[i].block;
        if (block.nextElementSibling !== next) track.insertBefore(block, next);
        next = block;
      }
    }
    layout(track, ordered);
  }

  function placementStart(event, rect = track.getBoundingClientRect()) {
    const offset = Math.round((event.clientX - rect.left) * DAY / rect.width / SNAP) * SNAP;
    return wrap(AXIS_START + Math.max(0, Math.min(DAY - SNAP, offset)));
  }

  function updatePress(event) {
    if (!press || press.pointer !== event.pointerId) return;
    const dx = event.clientX - press.x, dy = event.clientY - press.y;
    const delta = Math.round(dx * DAY / press.width / SNAP) * SNAP;
    if (Math.abs(dx) >= 4 || Math.abs(dy) >= 4 || (press.edit && delta !== 0)) press.moved = true;
    if (!press.edit) return;
    if (refreshLock() || !press.row.item.valid || !element.isConnected) {
      finishPress();
      return;
    }
    const {row, mode} = press;
    const [start, end] = dragWindow(row.item.start, row.item.end, mode, delta);
    if (start === press.start && end === press.end) return;
    press.start = start;
    press.end = end;
    paint(row, start, end);
    onPreview(row.item, start, end);
  }

  function startPress(event, row, mode) {
    if (event.button !== 0 || !event.isPrimary || press) return;
    placement.hidden = true;
    if (row) {
      event.preventDefault();
      row.first.bar.focus({preventScroll: true});
      choose(row, false);
      if (!row.block.isConnected) return;
    }
    const rect = track.getBoundingClientRect();
    const edit = Boolean(row && !refreshLock() && row.item.valid && !(mode === 'move' && duration(row.item.start, row.item.end) === DAY));
    const capture = event.currentTarget;
    capture.setPointerCapture(event.pointerId);
    press = {row, mode, edit, capture, pointer: event.pointerId, x: event.clientX, y: event.clientY, width: rect.width,
      start: row?.item.start, end: row?.item.end, moved: false};
    if (edit) row.block.dataset.dragging = mode;
    capture.addEventListener('pointermove', updatePress);
    capture.addEventListener('pointerup', releasePress);
    // Firefox extension pages can blur the bar on mousedown over a grip.
    // The captured pointer still owns the gesture until the window loses focus.
    window.addEventListener('pointercancel', cancelPress);
    window.addEventListener('lostpointercapture', cancelPress);
    window.addEventListener('blur', cancelPress);
    window.addEventListener('keydown', escapePress);
  }

  track.addEventListener('pointerdown', event => {
    if (event.target === track && !refreshLock()) startPress(event);
  });
  track.addEventListener('pointermove', event => {
    if (press) return;
    if (refreshLock() || event.target !== track || event.pointerType === 'touch') {
      placement.hidden = true;
      return;
    }
    const start = placementStart(event);
    plot.style.setProperty('--placement', percent(axisOffset(start)));
    placement.textContent = `${clock(start)}–${clock(wrap(start + ADD_DURATION) || DAY)}`;
    placement.hidden = false;
  });
  track.addEventListener('pointerleave', () => { placement.hidden = true; });
  function releasePress(event) {
    if (press?.pointer !== event.pointerId) return;
    updatePress(event);
    if (!press) return;
    if (!press.row) {
      const rect = track.getBoundingClientRect();
      if (event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom) {
        press.place = placementStart(event, rect);
      }
    }
    finishPress(true);
  }

  function cancelPress(event) {
    if (event.type !== 'blur' && event.pointerId !== press.pointer) return;
    if (event.type === 'lostpointercapture' && press.capture.hasPointerCapture(event.pointerId)) return;
    finishPress();
  }

  function escapePress(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    finishPress();
  }
  refreshLock();
  return {element, setRows, select};
}
