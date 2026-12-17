import {clockLabel} from './schedule-labels.mjs';
import {methods, awayBases, recoveryStarts} from './rule-choices.mjs';

const HOUR = 60;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MAX_MINUTES = WEEK;
export const MAX_PERIOD_MINUTES = 90 * DAY;
export const MIN_ALLOWANCE_MINUTES = .01;
export const validAllowance = n => Number.isFinite(n) && n >= MIN_ALLOWANCE_MINUTES && n <= MAX_PERIOD_MINUTES && Number(n.toFixed(2)) === n;
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const periodMethods = ['fixed', 'rolling', 'anchored'];
const recoveryChoices = Object.entries(recoveryStarts);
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
const minBreakOf = rule => rule.minBreak === undefined ? 0 : rule.minBreak;
const awayText = rule => rule.awayBasis === 'inactive' ? 'without counted use' : 'away';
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
    case 'break':
    case 'scheduled': return 'maximum';
    default: return '';
  }
}

export function allowanceText(rule) {
  return `${validAllowance(rule.amount) ? rule.amount : '—'} min ${allowanceUnit(rule)}`.trim();
}

export function refillText(rule) {
  switch (rule.method) {
    case 'fixed': {
      if (!validPeriod(rule)) return 'Choose a period';
      if (!validOffset(rule)) return 'Choose a valid reset time';
      const offset = offsetOf(rule);
      if (rule.legacyPeriod) {
        const legacy = `Every ${durationText(rule.period)} (Classic alignment${rule.period > HOUR && offset ? `, offset ${offset} min` : ''})`;
        return rule.rollover ? `${legacy} · Unused time carries over` : legacy;
      }
      let text;
      if (rule.period === DAY) text = `${clockText(offset)} local time`;
      else if (rule.period === WEEK) text = `${weekdays[Math.floor(offset / DAY)]} at ${clockText(offset % DAY)} local time`;
      else if (rule.period === HOUR) text = offset ? `At :${pad(offset)} every hour` : 'On the hour';
      else text = `Every ${durationText(rule.period)} (local clock${offset ? `, offset ${offset} min` : ''})`;
      return rule.rollover ? `${text} · Unused time carries over` : text;
    }
    case 'rolling': return validPeriod(rule) ? `Each minute returns after ${durationText(rule.period)}` : 'Choose a window length';
    case 'anchored': return validPeriod(rule) ? `Full allowance returns ${durationText(rule.period)} after first use` : 'Choose a period length';
    case 'regen': {
      const rate = `Earn ${minuteText(rule.earn)} for every ${minuteText(rule.away)} ${awayText(rule)}`;
      const minimum = minBreakOf(rule);
      if (!intIn(minimum, 0, MAX_MINUTES)) return `${rate} · Choose a valid minimum break`;
      return minimum === 0 ? rate : `${rate} · ${minuteText(minimum)} minimum break · Credit from ${rule.recoveryStart === 'delayed' ? 'the minimum onward' : 'the start'}`;
    }
    case 'break': return intIn(rule.minBreak, 1, MAX_MINUTES)
      ? `Full allowance returns after ${minuteText(rule.minBreak)} ${awayText(rule)} in one break` : 'Choose a minimum break';
    case 'scheduled': return rule.grants?.length ? plural(rule.grants.length, 'scheduled grant') : 'Add scheduled grants';
    default: return 'Choose how time returns';
  }
}

function setMethod(rule, method, state) {
  // A full reset and gradual recovery can have different break lengths.
  // Remember both while editing, but save only the active method's minimum.
  if (rule.method === 'regen' || rule.method === 'break') {
    state[rule.method] = rule.minBreak;
    delete rule.minBreak;
  }
  rule.method = method;
  if(method !== 'fixed') delete rule.legacyPeriod;
  if (method === 'regen' || method === 'break') {
    if (rule.awayBasis === undefined) rule.awayBasis = 'left';
    const minimum = Object.hasOwn(state, method) ? state[method] : method === 'break' ? 80 : undefined;
    if (minimum !== undefined) rule.minBreak = minimum;
  }
  if (periodMethods.includes(method) && rule.period === undefined) rule.period = DAY;
  if (method === 'fixed') {
    if (rule.offset === undefined) rule.offset = 0;
    if (rule.rollover === undefined) rule.rollover = false;
  } else if (method === 'regen') {
    if (rule.earn === undefined) rule.earn = 1;
    if (rule.away === undefined) rule.away = 3;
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
  const caption = fixed ? 'Reset every' : rule.method === 'rolling' ? 'Rolling window' : 'Period length';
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
      !hourly && !rule.legacyPeriod && live(() => rule.period === WEEK
        ? 'Offset from Sunday at midnight.'
        : validPeriod(rule) && DAY % rule.period === 0
          ? 'Offset from local midnight each day.'
          : 'Offset from 1 January 1970 at local midnight.',
      h('p', {class: 'ed-hint ed-period-note'})));
  }
  return [
    h('div',{class:'stack'},clock,rule.legacyPeriod && h('div',{class:'ed-fields'},
      live(() => rule.period<=HOUR
        ? 'Classic periods of 60 minutes or less ignore offsets. Entering an offset switches to local-clock alignment.'
        : 'Switching alignment changes the reset cycle.', h('p',{class:'ed-hint'})),
      ui.button('Use local-clock alignment',()=>ui.update(()=>delete rule.legacyPeriod,true)))),
    check('Carry over unused time', `${rule.id}-rollover`, !!rule.rollover, value => store(rule, 'rollover', value),
      'Unused time carries over for one period only.')];
}

function exampleMinutes(minutes) {
  const rounded = Number(minutes.toFixed(2));
  if (minutes > 0 && rounded === 0) return 'less than 0.01 minutes';
  return `${Math.abs(rounded - minutes) > 1e-9 ? 'about ' : ''}${plural(rounded, 'minute')}`;
}

function recoveryExample(rule) {
  const reset = rule.method === 'break';
  const minimum = minBreakOf(rule);
  if (!validAllowance(rule.amount) || !intIn(minimum, reset ? 1 : 0, MAX_MINUTES)) return '';
  const condition = rule.awayBasis === 'inactive' ? 'without counted use' : 'with no matching tabs open';
  if (reset) return `After ${minuteText(minimum)} ${condition}, the allowance resets to ${plural(rule.amount, 'minute')}, even if time remains. Shorter breaks add no time.`;

  if (!intIn(rule.earn, 1, MAX_MINUTES) || !intIn(rule.away, 1, MAX_MINUTES)) return '';
  const recharge = rule.amount * rule.away / rule.earn;
  if (!minimum) return `From empty, the allowance is full after ${exampleMinutes(recharge)} ${condition}. Time is available as earned.`;
  const delayed = rule.recoveryStart === 'delayed';
  const atMinimum = delayed ? 0 : Math.min(rule.amount, minimum * rule.earn / rule.away);
  const full = delayed ? minimum + recharge : Math.max(minimum, recharge);
  return `From empty, the rule restores ${exampleMinutes(atMinimum)} after ${minuteText(minimum)} ${condition}. Full allowance takes ${exampleMinutes(full)} in one break. Breaks shorter than the minimum leave the balance unchanged.`;
}

function recoveryEditor(rule, ui) {
  const {h, choiceField, selectField, ruleNumber, store, update, live, visibleWhen} = ui;
  const gradual = rule.method === 'regen';
  return [
    gradual && h('div', {class: 'ed-fields'},
      ruleNumber(rule, 'earn', 'Earn', 1, MAX_MINUTES, 'min', 1),
      ruleNumber(rule, 'away', 'For every', 1, MAX_MINUTES, 'min away', 1)),
    h('div', {class: 'ed-fields'},
      ruleNumber(rule, 'minBreak', 'Minimum uninterrupted break', gradual ? 0 : 1, MAX_MINUTES, 'min'),
      gradual && visibleWhen(() => intIn(rule.minBreak, 1, MAX_MINUTES),
        selectField('Recovery starts', `${rule.id}-recoveryStart`, rule.recoveryStart ?? 'retroactive', recoveryChoices,
          start => update(() => {
            if (start === 'retroactive') delete rule.recoveryStart;
            else rule.recoveryStart = start;
          })))),
    choiceField('Time away', `${rule.id}-awayBasis`, rule.awayBasis, awayBases, basis => store(rule, 'awayBasis', basis),
      'Blocked pages count as time away. Entry delays and repeat interruptions do not.'),
    live(() => recoveryExample(rule), h('p', {class: 'ed-hint', 'aria-live': 'polite', 'data-editor-recovery-example': rule.id})),
  ];
}

// The caller owns the disclosure; all its controls remain within this editor.
export function refillEditor(rule, ui) {
  const {choiceField, grantsEditor, update, refillState, detail} = ui;
  const state = editorState(rule, refillState);
  const chooser = choiceField('Reset method', `${rule.id}-method`, rule.method, methods,
    method => update(() => setMethod(rule, method, state), true));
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
    case 'break':
      return [pattern(), ...recoveryEditor(rule, ui)];
    case 'scheduled':
      return [pattern(), grantsEditor(rule)];
  }
  return pattern();
}
