import {clockLabel} from './schedule-labels.mjs';
import {methods, awayBases} from './rule-choices.mjs';

const HOUR = 60;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MAX_MINUTES = WEEK;
export const MAX_PERIOD_MINUTES = 90 * DAY;
export const MIN_ALLOWANCE_MINUTES = .01;
export const validAllowance = n => Number.isFinite(n) && n >= MIN_ALLOWANCE_MINUTES && n <= MAX_PERIOD_MINUTES && Number(n.toFixed(2)) === n;
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const periodMethods = ['fixed', 'rolling', 'anchored'];
const presets = {
  five: 5, ten: 10, fifteen: 15, twenty: 20, halfHour: 30,
  hour: HOUR, ninety: 90, twoHours: 2 * HOUR, threeHours: 3 * HOUR,
  fourHours: 4 * HOUR, sixHours: 6 * HOUR, eightHours: 8 * HOUR, halfDay: 12 * HOUR,
  day: DAY, twoDays: 2 * DAY, threeDays: 3 * DAY, fourDays: 4 * DAY,
  week: WEEK, twoWeeks: 2 * WEEK, thirtyDays: 30 * DAY, sixtyDays: 60 * DAY, ninetyDays: 90 * DAY,
};
const intIn = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
const minuteText = n => intIn(n, 1, MAX_MINUTES) ? plural(n, 'minute') : '— minutes';
const pad = n => String(n).padStart(2, '0');
const clockValue = minute => `${pad(Math.floor(minute / HOUR))}:${pad(minute % HOUR)}`;
const offsetOf = rule => rule.offset === undefined ? 0 : rule.offset;
const validPeriod = rule => intIn(rule.period, 1, MAX_PERIOD_MINUTES);
const validOffset = rule => validPeriod(rule) && intIn(offsetOf(rule), 0, rule.period - 1);

export function clockText(minutes) {
  return intIn(minutes, 0, DAY - 1) ? clockLabel(clockValue(minutes)) : 'Choose a time';
}

export function durationText(minutes) {
  if (!intIn(minutes, 1, MAX_PERIOD_MINUTES)) return '—';
  const days = minutes > WEEK ? Math.floor(minutes / DAY) : 0;
  const hours = Math.floor((minutes - days * DAY) / HOUR), remainder = minutes % HOUR;
  return [days && plural(days, 'day'), hours && plural(hours, 'hour'), remainder && plural(remainder, 'minute')].filter(Boolean).join(' ');
}

export function allowanceUnit(rule) {
  switch (rule.method) {
    case 'fixed':
      return rule.period === DAY ? 'per day' : rule.period === WEEK ? 'per week' : rule.period === HOUR ? 'per hour' : `per ${durationText(rule.period)}`;
    case 'rolling': return `in any ${durationText(rule.period)}`;
    case 'anchored': return `per period of ${durationText(rule.period)}`;
    case 'regen':
    case 'scheduled': return 'maximum';
    default: return '';
  }
}

export function allowanceText(rule) {
  return `${validAllowance(rule.amount) ? plural(rule.amount, 'minute') : '— minutes'} ${allowanceUnit(rule)}`.trim();
}

export function refillText(rule) {
  switch (rule.method) {
    case 'fixed': {
      if (!validPeriod(rule)) return 'Choose a period';
      if (!validOffset(rule)) return 'Choose a valid reset time';
      const offset = offsetOf(rule);
      if (rule.legacyPeriod) {
        const legacy = `Every ${durationText(rule.period)} (classic alignment${rule.period > HOUR && offset ? `, offset ${plural(offset, 'minute')}` : ''})`;
        return rule.rollover ? `${legacy} · Unused time carries over` : legacy;
      }
      let text;
      if (rule.period === DAY) text = `${clockText(offset)} local time`;
      else if (rule.period === WEEK) text = `${weekdays[Math.floor(offset / DAY)]} at ${clockText(offset % DAY)} local time`;
      else if (rule.period === HOUR) text = offset ? `At :${pad(offset)} every hour` : 'At the start of every hour';
      else text = `Every ${durationText(rule.period)} on the local clock${offset ? `, shifted by ${plural(offset, 'minute')}` : ''}`;
      return rule.rollover ? `${text} · Unused time carries over` : text;
    }
    case 'rolling': return validPeriod(rule) ? `Each minute returns after ${durationText(rule.period)}` : 'Choose a window length';
    case 'anchored': return validPeriod(rule) ? `Full allowance returns ${durationText(rule.period)} after first use` : 'Choose a period length';
    case 'regen': return `Earn ${minuteText(rule.earn)} for every ${minuteText(rule.away)} ${rule.awayBasis === 'inactive' ? 'without counted use' : 'away'}`;
    case 'scheduled': return rule.grants?.length ? plural(rule.grants.length, 'scheduled grant') : 'Add scheduled grants';
    default: return 'Choose how time returns';
  }
}

function setMethod(rule, method) {
  rule.method = method;
  if(method !== 'fixed') delete rule.legacyPeriod;
  if (periodMethods.includes(method) && rule.period === undefined) rule.period = DAY;
  if (method === 'fixed') {
    if (rule.offset === undefined) rule.offset = 0;
    if (rule.rollover === undefined) rule.rollover = false;
  } else if (method === 'regen') {
    if (rule.earn === undefined) rule.earn = 1;
    if (rule.away === undefined) rule.away = 3;
    if (rule.awayBasis === undefined) rule.awayBasis = 'left';
  } else if (method === 'scheduled' && rule.grants === undefined) {
    rule.grants = [
      {days: [0, 1, 2, 3, 4, 5, 6], time: '10:00', amount: 20},
      {days: [0, 1, 2, 3, 4, 5, 6], time: '16:00', amount: 30},
    ];
  }
}

function editorState(rule, refillState) {
  let state = refillState.get(rule.id);
  if (!state) {
    state = {preset: Object.keys(presets).find(key => presets[key] === rule.period) || 'custom'};
    refillState.set(rule.id, state);
  }
  // A custom field remains custom even when the value being typed happens to
  // equal a preset. Switching away and back restores the custom duration.
  if (state.preset !== 'custom' && presets[state.preset] !== rule.period) {
    state.preset = Object.keys(presets).find(key => presets[key] === rule.period) || 'custom';
  }
  return state;
}

function periodEditor(rule, ui, state) {
  const {h, selectField, ruleNumber, update} = ui;
  const fixed = rule.method === 'fixed';
  const caption = fixed ? 'Reset every' : rule.method === 'rolling' ? 'Look back' : 'Period lasts';
  const choices = Object.entries(presets).map(([key, minutes]) => [key,
    fixed && minutes === DAY ? '1 day' : fixed && minutes === WEEK ? '1 week' :
    minutes >= 2 * DAY && minutes % DAY === 0 && (fixed || minutes > WEEK) ? plural(minutes / DAY, 'day') : durationText(minutes)]);
  choices.push(['custom', 'Custom duration']);
  const changePreset = preset => update(() => {
    if (state.preset === 'custom') state.customPeriod = rule.period;
    if (fixed && validOffset(rule)) {
      if (rule.period === WEEK && preset === 'day') {
        state.weekday = Math.floor(offsetOf(rule) / DAY);
        rule.offset = offsetOf(rule) % DAY;
      } else if (rule.period === DAY && preset === 'week' && state.weekday) {
        rule.offset = state.weekday * DAY + offsetOf(rule);
      }
    }
    rule.period = preset === 'custom' ? (Object.hasOwn(state, 'customPeriod') ? state.customPeriod : rule.period) : presets[preset];
    state.preset = preset;
  }, true);
  return h('div', {class: 'ed-fields'},
    selectField(caption, `${rule.id}-period-preset`, state.preset, choices, changePreset),
    state.preset === 'custom' && ruleNumber(rule, 'period', 'Custom duration', 1, MAX_PERIOD_MINUTES, 'min', 30));
}

function fixedClockEditor(rule, ui, state) {
  const {h, field, selectField, store, keyAttrs, locked, live, onControl} = ui;
  const weekly = state.preset === 'week';
  let weekday = validOffset(rule) ? Math.floor(offsetOf(rule) / DAY) : state.weekday ?? 0;
  const key = `${rule.id}-reset-time`;
  const saveClock = () => {
    if (weekly) state.weekday = weekday;
    const minutes = input.valueAsNumber / 60_000;
    const valid = intIn(minutes, 0, DAY - 1);
    if (valid) input.removeAttribute('aria-invalid');
    else input.setAttribute('aria-invalid', 'true');
    store(rule, 'offset', valid ? (weekly ? weekday * DAY : 0) + minutes : null);
  };
  const input = h('input', {type: 'time', value: validOffset(rule) ? clockValue(offsetOf(rule) % DAY) : '',
    step: 60, required: true, disabled: locked, ...keyAttrs(key), oninput: onControl(saveClock)});
  if (!validOffset(rule)) input.setAttribute('aria-invalid', 'true');
  return h('div', {class: 'ed-fields'},
    weekly && selectField('Day of week', `${rule.id}-reset-day`, String(weekday), weekdays.map((day, i) => [String(i), day]), value => {
      weekday = Number(value);
      saveClock();
    }),
    field('Local reset time', key, input),
    live(() => !validOffset(rule) && offsetOf(rule) != null ? 'Choose a time within the new period.' : '', h('p', {class: 'ed-warning'})));
}

function fixedOptions(rule, ui, state) {
  const {h, live, ruleNumber, check, store} = ui;
  let clock;
  if (!rule.legacyPeriod && (state.preset === 'day' || state.preset === 'week')) clock = fixedClockEditor(rule, ui, state);
  else {
    const hourly = state.preset === 'hour';
    clock = h('div', {class: 'ed-fields'},
      ruleNumber(rule, 'offset', rule.legacyPeriod && rule.period<=HOUR ? 'Local-clock offset (switch alignment)' : rule.legacyPeriod ? 'Classic alignment offset' : hourly ? 'Minutes past the hour' : 'Clock offset', 0, () => validPeriod(rule) ? rule.period - 1 : 0, 'min', 1),
      !hourly && live(() => rule.legacyPeriod ? 'Retains the reset cycle of the original block set, including its clock alignment.' : rule.period === WEEK
        ? 'The weekly cycle starts on Sunday at midnight. The offset shifts that start.'
        : validPeriod(rule) && DAY % rule.period === 0
          ? 'Repeats at the same local times every day, shifted by this many minutes from midnight.'
          : 'Repeats on the local clock, measured from 1 January 1970 at midnight plus the offset.',
      h('p', {class: 'ed-hint ed-period-note'})));
  }
  return [
    h('div',{class:'stack'},clock,rule.legacyPeriod && h('div',{class:'ed-fields'}, h('p',{class:'ed-hint'},'The original block set uses its classic period alignment; switch to the new local-clock alignment only if you intend to change the reset cycle.'),
      live(()=>rule.period<=HOUR?'Classic periods of 60 minutes or less ignore offsets. Entering an offset switches this rule to local-clock alignment.':'',h('p',{class:'ed-hint'})),
      ui.button('Use local-clock alignment',()=>ui.update(()=>delete rule.legacyPeriod,true)))),
    check('Carry over unused time', `${rule.id}-rollover`, !!rule.rollover, value => store(rule, 'rollover', value),
      'Add unused time from this period to the next allowance. It does not accumulate across multiple periods.')];
}

// The caller owns the disclosure; all its controls remain within this editor.
export function refillEditor(rule, ui) {
  const {h, choiceField, ruleNumber, grantsEditor, store, update, refillState, detail} = ui;
  const state = periodMethods.includes(rule.method) ? editorState(rule, refillState) : null;
  const chooser = choiceField('How should minutes come back?', `${rule.id}-method`, rule.method, methods,
    method => update(() => setMethod(rule, method), true));
  const pattern = (...extra) => detail(`${rule.id}-pattern`, 'Change reset pattern', chooser, ...extra);
  switch (rule.method) {
    case 'fixed': {
      const [clock, carry] = fixedOptions(rule, ui, state);
      if (state.preset === 'day' || state.preset === 'week') return [
        clock, pattern(periodEditor(rule, ui, state), carry)];
      return [pattern(), periodEditor(rule, ui, state), detail(`${rule.id}-alignment`, 'Clock alignment and carryover', clock, carry)];
    }
    case 'rolling':
    case 'anchored':
      return [pattern(), periodEditor(rule, ui, state)];
    case 'regen':
      return [pattern(), h('div', {class: 'ed-fields'},
        ruleNumber(rule, 'earn', 'Earn', 1, MAX_MINUTES, 'min', 1),
        ruleNumber(rule, 'away', 'For every', 1, MAX_MINUTES, 'min away', 1)),
      choiceField('What counts as time away?', `${rule.id}-awayBasis`, rule.awayBasis, awayBases, basis => store(rule, 'awayBasis', basis))];
    case 'scheduled':
      return [pattern(), grantsEditor(rule)];
  }
  return pattern();
}
