import {switchTrack} from './controls.mjs';
import {allowanceText, allowanceUnit, refillText, refillEditor, validAllowance, MIN_ALLOWANCE_MINUTES, MAX_PERIOD_MINUTES} from './refill.mjs';
import {methods, bases, kinds, recoveryStarts} from './rule-choices.mjs';
import {scheduleLabel, dayPreset, presetDays} from './schedule-labels.mjs';
import {targetErrors} from './matching.mjs';
import {makePasswordVerifier, isPasswordVerifier} from './demo-credentials.mjs';

const days = [[1, 'Mon', 'Monday'], [2, 'Tue', 'Tuesday'], [3, 'Wed', 'Wednesday'], [4, 'Thu', 'Thursday'], [5, 'Fri', 'Friday'], [6, 'Sat', 'Saturday'], [0, 'Sun', 'Sunday']];
const allDays = () => [0, 1, 2, 3, 4, 5, 6];
const fullDay = () => ({ days: allDays(), start: '00:00', end: '24:00' });
const MAX_MINUTES = 10080;
const MAX_SECONDS = 86400;
const dayMinutes = 1440;
const weekMinutes = 7 * dayMinutes;

function parseTime(text, allowEnd = false) {
  if (allowEnd && text === '24:00') return dayMinutes;
  if (typeof text !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text)) return null;
  return Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
}

function balanceText(minutes) {
  const seconds=Math.floor(Math.max(0,minutes)*60+1e-6);
  return minutes>0 && seconds===0?'<1 s':`${Math.floor(seconds/60)} min${seconds%60?` ${seconds%60} s`:''}`;
}

const intIn = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const validDays = values => Array.isArray(values) && values.length > 0 && values.every(d => intIn(d, 0, 6)) && new Set(values).size === values.length;
const nonempty = text => typeof text === 'string' && text.trim().length > 0;
const isShared = rule => rule.shared === true || rule.members.length > 1;
const always = interval => interval.start === '00:00' && interval.end === '24:00' && interval.days.length === 7;

const privacyChoices = [['any', 'All windows'], ['private', 'Private windows only'], ['normal', 'Normal windows only']];
const tabChoices = [['any', 'All tabs'], ['active', 'Active tabs only'], ['background', 'Background tabs only']];
const actionChoices = [['block', 'Show blocked page'], ['close', 'Close tab'], ['redirect', 'Show another page'], ['blank', 'Show a blank page'], ['password', 'Offer password admission'], ['filter', 'Filter the page']];
const filterChoices = [['blur', 'Blur'], ['grayscale', 'Grayscale'], ['fade', 'Fade'], ['invert', 'Invert colors'], ['sepia', 'Sepia'], ['custom', 'Custom CSS filter'], ['none', 'No visual filter']];
const filterStrength = filter => filter === 'blur' ? 32 : ['grayscale', 'fade', 'invert', 'sepia'].includes(filter) ? 100 : 0;
const choiceLabel = (choices, value) => choices.find(([key]) => key === value)?.[1];
const combineChoices = {
  scheduled: ['Allowance during active hours', 'Count usage and enforce the allowance only during active hours.'],
  and: ['Active hours AND spent allowance', 'Count usage only during active hours. Block when both conditions are met.'],
  or: ['Active hours OR spent allowance', 'Block during active hours. On scheduled days, enforce the allowance outside those hours. Without a scheduled block, enforce the allowance every day.'],
};
const orBudget = rule => rule.kind === 'budget' && rule.combine === 'or';
const validRedirect = value => {
  if (typeof value !== 'string' || !/^https?:\/\/\S+$/i.test(value)) return false;
  try { return Boolean(new URL(value).hostname); } catch { return false; }
};

export function siteErrors(site, missingPasswords) {
  const errors = [];
  if (!nonempty(site.name)) errors.push('Enter a website name.');
  if (!Object.hasOwn(bases, site.basis)) errors.push('Choose a usage basis.');
  errors.push(...targetErrors(site));
  for (const [key, choices, message] of [
    ['privacy', privacyChoices, 'Select browsing windows.'],
    ['tabScope', tabChoices, 'Select affected tabs.'],
    ['blockAction', actionChoices, 'Select a block response.'],
    ['filter', filterChoices, 'Choose a supported page filter.'],
  ]) if (site[key] !== undefined && !choiceLabel(choices, site[key])) errors.push(message);
  if ((site.blockAction === 'redirect' || site.redirectUrl !== undefined) && !validRedirect(site.redirectUrl)) errors.push('Enter a valid HTTP(S) redirect URL.');
  if (site.blockAction === 'password' && site.blockPassword === undefined && missingPasswords) missingPasswords.push({kind:'website',id:site.id});
  else if ((site.blockAction === 'password' || site.blockPassword !== undefined) && !isPasswordVerifier(site.blockPassword)) errors.push('Set a password for this website.');
  if (site.mute !== undefined && typeof site.mute !== 'boolean') errors.push('Select whether to mute filtered pages.');
  if (site.customMsg !== undefined && typeof site.customMsg !== 'string') errors.push('Enter a plain-text blocked-page message.');
  if (site.reloadSecs !== undefined && (!Number.isSafeInteger(site.reloadSecs) || site.reloadSecs <= 0)) errors.push('Automatic retry: enter a positive whole number of seconds or leave blank.');
  if (site.addHistory !== undefined && typeof site.addHistory !== 'boolean') errors.push('Choose whether blocked visits are added to browser history.');
  if (site.filterCustom !== undefined && typeof site.filterCustom !== 'string' ||
      site.blockAction === 'filter' && site.filter === 'custom' &&
      (!nonempty(site.filterCustom) || globalThis.CSS?.supports('filter', site.filterCustom) === false)) errors.push('Enter a valid CSS filter value.');
  if (site.filterIntensity !== undefined) {
    const max = filterStrength(site.filter ?? 'blur');
    if (!max || !intIn(site.filterIntensity, 0, max)) errors.push(max
      ? `Filter intensity: enter a whole number from 0 to ${max}.` : 'This filter does not support an intensity.');
  }
  if (site.warningSeconds !== undefined && !intIn(site.warningSeconds, 0, MAX_SECONDS)) errors.push(`Advance warning: enter a whole number from 0 to ${MAX_SECONDS} seconds.`);
  return errors;
}

function intervalErrors(schedule) {
  if (!Array.isArray(schedule) || !schedule.length) return ['Add at least one time window.'];
  const errors = [];
  schedule.forEach((interval, i) => {
    const start = parseTime(interval.start), end = parseTime(interval.end, true);
    if (!validDays(interval.days)) errors.push(`Time window ${i + 1}: Select at least one day.`);
    if (start === null || end === null) errors.push(`Time window ${i + 1}: Enter local times as HH:MM. Use 24:00 only for the end.`);
    else if (start === end) errors.push(`Time window ${i + 1}: Start and end must differ. Use 00:00–24:00 for all day.`);
  });
  return errors;
}

function inheritedWait(config, siteId, day, minute) {
  let entries = config.rules.filter(r => r.kind === 'entry' && Array.isArray(r.members) && r.members.includes(siteId));
  if (day !== undefined) {
    const applicable = entries.filter(r => r.enabled && activeAt(r.schedule, day, minute));
    if (applicable.length) entries = applicable;
  }
  return entries.length > 0 ? Math.max(...entries.map(r => r.seconds)) : null;
}

function ruleErrors(config, rule) {
  const errors = [];
  const number = (field, min, max) => {
    if (!intIn(rule[field], min, max)) errors.push(`${({ amount: 'Allowance', period: 'Period', offset: 'Offset', earn: 'Time earned', away: 'Time away', minBreak: 'Minimum uninterrupted break', seconds: 'Entry delay', interval: 'Interruption interval', waitSeconds: 'Re-entry wait' })[field]}: enter a whole number from ${min} to ${max}.`);
  };
  if (!nonempty(rule.name)) errors.push('Enter a rule name.');
  if (typeof rule.enabled !== 'boolean') errors.push('Choose whether the rule is enabled.');
  if (!Array.isArray(rule.members) || !rule.members.length || rule.members.some(id => !config.sites.some(site => site.id === id)) || new Set(rule.members).size !== rule.members.length) errors.push('Select one or more distinct websites.');
  if (!(orBudget(rule) && Array.isArray(rule.schedule) && rule.schedule.length === 0)) errors.push(...intervalErrors(rule.schedule));
  for (const [key, caption] of [['allowOverride', 'Temporary override'], ['allowOverLock', 'Override during lockdown'], ['allowPassword', 'Password admission'], ['lockWhileBlocked', 'Lock while blocking']]) {
    if (rule[key] !== undefined && typeof rule[key] !== 'boolean') errors.push(`${caption}: choose on or off.`);
  }
  if (rule.basis !== undefined && !Object.hasOwn(bases, rule.basis)) errors.push('Select a usage basis for this rule.');
  if (rule.timer !== undefined) {
    const timer = rule.timer;
    if (!timer || typeof timer.visible !== 'boolean' || typeof timer.label !== 'boolean' ||
      !['0','1','2','3'].includes(timer.size) || !['0','1','2','3','4','5','6','7','8'].includes(timer.anchor) ||
      !nonempty(timer.id)) errors.push('Select valid countdown timer settings.');
    if (timer && ['offsetX','offsetY'].some(key => typeof timer[key]!=='string' ||
      !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(timer[key]) || Math.abs(Number(timer[key]))>1000000)) errors.push('Countdown timer offsets: enter values from −1,000,000 to 1,000,000 pixels.');
    if(timer?.badge !== undefined && typeof timer.badge !== 'boolean') errors.push('Select whether to include the rule in the toolbar countdown.');
  }
  if (rule.legacyPeriod !== undefined && typeof rule.legacyPeriod !== 'boolean') errors.push('Choose a supported period alignment.');
  if (rule.kind === 'budget') {
    if (rule.combine !== undefined && !Object.hasOwn(combineChoices, rule.combine)) errors.push('Choose how active hours and the allowance combine.');
    if (!validAllowance(rule.amount)) errors.push(`Allowance: enter ${MIN_ALLOWANCE_MINUTES} to ${MAX_PERIOD_MINUTES} minutes, with up to two decimal places.`);
    if (!Object.hasOwn(methods, rule.method)) errors.push('Select a reset method.');
    if (['fixed', 'rolling', 'anchored'].includes(rule.method)) {
      number('period', 1, MAX_PERIOD_MINUTES);
      if (Number.isFinite(rule.amount) && Number.isInteger(rule.period) && rule.amount > rule.period) errors.push('The allowance cannot exceed the period length.');
    }
    if (rule.method === 'fixed') {
      if (!intIn(rule.offset === undefined ? 0 : rule.offset, 0, rule.period - 1)) errors.push('Choose a valid reset time or a clock offset within the period.');
    } else if (rule.method === 'regen' || rule.method === 'break') {
      if (rule.method === 'regen') {
        number('earn', 1, MAX_MINUTES);
        number('away', 1, MAX_MINUTES);
        if (rule.minBreak !== undefined) number('minBreak', 0, MAX_MINUTES);
        if (rule.recoveryStart !== undefined && (typeof rule.recoveryStart !== 'string' || !Object.hasOwn(recoveryStarts, rule.recoveryStart)))
          errors.push('Choose when recovery starts.');
      } else number('minBreak', 1, MAX_MINUTES);
      if (!['left', 'inactive'].includes(rule.awayBasis)) errors.push('Choose what counts as time away.');
    } else if (rule.method === 'scheduled') {
      if (!Array.isArray(rule.grants) || !rule.grants.length) errors.push('Add at least one scheduled grant.');
      else rule.grants.forEach((grant, i) => {
        if (!validDays(grant.days)) errors.push(`Grant ${i + 1}: Select at least one day.`);
        if (parseTime(grant.time) === null) errors.push(`Grant ${i + 1}: Enter a time from 00:00 to 23:59.`);
        if (!intIn(grant.amount, 1, MAX_MINUTES)) errors.push(`Grant ${i + 1}: Enter an amount from 1 to ${MAX_MINUTES} minutes.`);
      });
    }
  } else if (rule.kind === 'entry' || rule.kind === 'repeat') {
    if (rule.kind === 'entry') number('seconds', 1, MAX_SECONDS);
    else {
      number('interval', 1, MAX_MINUTES);
      if (rule.waitSeconds === null) {
        if (Array.isArray(rule.members) && rule.members.some(id => !intIn(inheritedWait(config, id), 1, MAX_SECONDS))) errors.push('Set an entry delay for each affected website or use a separate re-entry wait.');
      } else number('waitSeconds', 1, MAX_SECONDS);
    }
    if (['autoStart', 'requireFocus', 'autoContinue'].some(key => typeof rule[key] !== 'boolean')) errors.push('Choose the delay start, focus and continuation behavior.');
  } else if (rule.kind !== 'block') errors.push('Select a rule type.');
  if (Object.hasOwn(rule, 'resetAfterSeconds')) {
    if (rule.kind !== 'repeat') errors.push('The break reset setting only applies to repeat interruptions.');
    else if (!intIn(rule.resetAfterSeconds, 0, MAX_SECONDS)) errors.push(`Minimum break: enter a whole number from 1 to ${MAX_SECONDS} seconds, or choose Never reset.`);
  }
  return errors;
}

export function validateRules(config, missingPasswords) {
  const errors = [];
  const siteIds = new Set();
  const ruleIds = new Set();
  for (const site of config.sites) {
    if (!nonempty(site.id) || siteIds.has(site.id)) errors.push('Website IDs must be present and unique.');
    siteIds.add(site.id);
    for (const error of siteErrors(site,missingPasswords)) errors.push(`${site.name || site.id || 'Website'}: ${error}`);
  }
  for (const rule of config.rules) {
    if (!nonempty(rule.id) || ruleIds.has(rule.id)) errors.push('Rule IDs must be present and unique.');
    ruleIds.add(rule.id);
    for (const error of ruleErrors(config, rule)) errors.push(`${rule.name || rule.id || 'Rule'}: ${error}`);
  }
  return errors;
}

function calendarRanges(schedule) {
  const ranges = [];
  if (intervalErrors(schedule).length) return ranges;
  for (const i of schedule) {
    const start = parseTime(i.start), end = parseTime(i.end, true);
    for (const day of i.days) {
      const from = day * dayMinutes + start;
      const to = day * dayMinutes + end + (end < start ? dayMinutes : 0);
      ranges.push([from, Math.min(to, weekMinutes)]);
      if (to > weekMinutes) ranges.push([0, to - weekMinutes]);
    }
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

function scheduleOverlap(schedule) {
  let end = -1;
  return calendarRanges(schedule).some(([from, to]) => {
    const overlap = from < end;
    end = Math.max(to, end);
    return overlap;
  });
}

function activeAt(schedule, day, minute) {
  const t = day * dayMinutes + minute;
  return calendarRanges(schedule).some(([from, end]) => t >= from && t < end);
}


const membersText = (config, rule) => rule.members.map(id => config.sites.find(s => s.id === id)?.name || id).join(', ') || 'No websites selected';

function repeatWaitSeconds(config, rule, day, minute) {
  if (rule.waitSeconds !== null) return rule.waitSeconds;
  let common;
  for (const id of rule.members) {
    const seconds = inheritedWait(config, id, day, minute);
    if (!intIn(seconds, 1, MAX_SECONDS) || (common !== undefined && common !== seconds)) return null;
    common = seconds;
  }
  return common;
}

function ruleText(rule) {
  if (rule.kind === 'block') {
    const hours = scheduleLabel(rule.schedule);
    return hours === 'All day, every day' ? 'Blocked all day, every day' : `Block: ${hours}`;
  }
  if (rule.kind === 'entry') return `Wait ${rule.seconds ?? '—'} s before entry`;
  if (rule.kind === 'repeat') return `Every ${rule.interval ?? '—'} min of counted use`;
  return `${rule.classicPolicy ? `${rule.amount} min per ${rule.period} min` : allowanceText(rule)}${orBudget(rule) && rule.schedule.length ? ' or scheduled block' : rule.classicPolicy && rule.combine==='and' ? ' and scheduled block' : ''}`;
}

function newRule(config, siteId, kind) {
  const rule = { id: crypto.randomUUID(), name: kinds[kind][0], members: [siteId], kind, enabled: true, schedule: [fullDay()] };
  if (kind === 'budget') Object.assign(rule, { amount: 30, period: 120, method: 'fixed', offset: 0, rollover: false });
  if (kind === 'entry' || kind === 'repeat') Object.assign(rule, { autoStart: false, requireFocus: true, autoContinue: true });
  if (kind === 'entry') rule.seconds = 60;
  if (kind === 'repeat') Object.assign(rule, { interval: 15, waitSeconds: inheritedWait(config, siteId) === null ? 60 : null });
  return rule;
}

// Use DOM APIs for every label/value, including website names and URL patterns from the draft.
function h(tag, attrs, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === 'class') element.className = value;
    else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (['checked', 'disabled', 'value', 'open'].includes(key)) element[key] = value;
    else element.setAttribute(key, value);
  }
  element.append(...children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false));
  return element;
}

export function renderEditor(root, { draft, siteId, groupId, locked = false, addOnly = false, lockedSite = false, lockedRuleIds = new Set(), isCurrent = () => true, pendingCredential=()=>{}, changed, openGroup, dayOfWeek = 1, minuteOfDay = 605, live: production = false, snapshot, savedConfig, refreshSnapshot,
  effective = draft, savedEffective = savedConfig, advancedOnly = false, advancedSites = [], savedAdvancedSites = [], openAdvanced, openPreview, enableRule, renderAdvanced, addAdvanced }) {
  const additionsOnly = locked && addOnly;
  const fullyLocked = locked && !addOnly;
  const savedRuleIds = additionsOnly ? new Set(savedConfig.rules.map(rule => rule.id)) : null;
  const ruleReadOnly = rule => lockedRuleIds.has(rule.id) || savedRuleIds?.has(rule.id);
  let controlsLocked = fullyLocked;
  // Scope control creation, not the entire site: one saved blocking rule may
  // prohibit its own edits while unrelated rules remain independently editable.
  const inScope = (readOnly, render) => {
    const previous = controlsLocked;
    controlsLocked = previous || readOnly;
    try { return render(); } finally { controlsLocked = previous; }
  };
  const onControl = action => e => {
    if (!e.currentTarget.disabled && root.contains(e.currentTarget) && isCurrent()) action(e);
  };
  let refreshers = [];
  let pendingRemoval = null;
  const expandedRules = new Set();
  const customSchedules = new Set(), previousSchedules = new Map(), customDays = new WeakSet(), refillState = new Map();
  const update = (fn, redraw = false) => {
    if (fullyLocked || !isCurrent()) return;
    fn();
    if (redraw) draw();
    else refresh();
    changed();
  };
  const refresh = () => refreshers.forEach(fn => fn());
  const live = (fn, target) => {
    refreshers.push(() => {
      const value = fn();
      if (target.textContent !== value) target.textContent = value;
    });
    return target;
  };
  const visibleWhen = (fn, target) => {
    refreshers.push(() => {
      const hidden = !fn();
      if (target.hidden !== hidden) target.hidden = hidden;
    });
    return target;
  };
  const store = (obj, key, value, redraw = false) => update(() => { obj[key] = value; }, redraw);
  const button = (text, action, attrs = {}) => h('button', { type: 'button', disabled: controlsLocked, onclick: onControl(action), ...attrs }, text);
  const keyAttrs = key => ({ id: `rule-editor-${key}`, 'data-editor-key': key });
  const label = (text, key) => h('label', { for: keyAttrs(key).id }, text);
  const field = (text, key, control, hint = null) => h('div', { class: 'ed-field' }, label(text, key), control, hint && h('p', { class: 'ed-hint' }, hint));
  const textField = (caption, key, value, onInput, attrs = {}) => {
    const input = h('input', { type: 'text', value, disabled: controlsLocked, ...keyAttrs(key), ...attrs, oninput: onControl(e => onInput(e.target.value)) });
    return field(caption, key, input);
  };
  const selectField = (caption, key, value, choices, onChange) => {
    const select = h('select', { disabled: controlsLocked, ...keyAttrs(key), onchange: onControl(e => onChange(e.target.value)) },
      choices.map(([val, text]) => h('option', { value: val }, text)));
    select.value = value;
    return field(caption, key, h('span', { 'data-slot': 'native-select-wrapper' }, select));
  };
  const choiceField = (caption, key, current, choices, onChange, hint) => {
    const group = keyAttrs(key);
    return h('fieldset', { class: 'ed-choices', ...group, ...(hint && { 'aria-describedby': `${group.id}-hint` }) },
      h('legend', {}, caption), hint && h('p', { class: 'ed-hint', id: `${group.id}-hint` }, hint),
      Object.entries(choices).map(([value, [title, help]]) => {
        const attrs = keyAttrs(`${key}-${value}`);
        return h('label', { class: 'ed-choice' },
          h('input', { type: 'radio', name: group.id, value, checked: current === value, disabled: controlsLocked, ...attrs,
            'aria-labelledby': `${attrs.id}-title`, 'aria-describedby': `${attrs.id}-help`,
            onchange: onControl(e => { if (e.target.checked) onChange(value); }) }),
          h('span', {}, h('span', { id: `${attrs.id}-title` }, title), h('small', { id: `${attrs.id}-help` }, help)));
      }));
  };
  const check = (caption, key, value, onChange, hint = null) => h('label', { class: 'ed-check' },
    h('input', { type: 'checkbox', disabled: controlsLocked, checked: value, ...keyAttrs(key), onchange: onControl(e => onChange(e.target.checked, e.currentTarget)) }),
    h('span', {}, caption, hint && h('small', { class: 'ed-hint' }, hint)));

  function optionalNumber(caption, site, name, min, max, hint) {
    const key = `${site.id}-${name}`;
    const input = h('input', { type: 'number', value: site[name] ?? '', min, max, step: 1, disabled: controlsLocked,
      ...keyAttrs(key), oninput: onControl(e => update(() => {
        if (e.target.value === '' && !e.target.validity.badInput) delete site[name];
        else site[name] = e.target.validity.badInput ? null : e.target.valueAsNumber;
      })) });
    refreshers.push(() => {
      if (site[name] !== undefined && !intIn(site[name], min, max)) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    });
    return field(caption, key, input, hint);
  }

  function numeric(caption, key, value, onInput, min, max, units, increment = 5, fractional = false) {
    const maximum = typeof max === 'function' ? max : () => max;
    const input = h('input', { type: 'number', value: value ?? '', step: fractional ? MIN_ALLOWANCE_MINUTES : 1, min, max: maximum(), disabled: controlsLocked, ...keyAttrs(key), 'aria-describedby': `${keyAttrs(key).id}-range` });
    const range = h('small', { id: `${keyAttrs(key).id}-range`, class: 'ed-range' });
    input.addEventListener('input', onControl(() => onInput(Number.isNaN(input.valueAsNumber) ? null : input.valueAsNumber)));
    function step(sign) {
      const n = input.valueAsNumber;
      const adjusted = fractional ? Number((n + sign * increment).toFixed(2)) : Math.round(n) + sign * increment;
      const next = Number.isNaN(n) ? min : Math.min(maximum(), Math.max(min, adjusted));
      input.value = next;
      onInput(next);
    }
    const less = button('−', () => step(-1), { 'aria-label': `Decrease ${caption} by ${increment}`, 'data-editor-key': `${key}-less` });
    const more = button('+', () => step(1), { 'aria-label': `Increase ${caption} by ${increment}`, 'data-editor-key': `${key}-more` });
    refreshers.push(() => {
      const num = input.valueAsNumber, limit = maximum();
      if (!range.textContent || input.max !== String(limit)) {
        input.max = limit;
        range.textContent = `Range: ${min}–${limit} ${units}.`;
      }
      less.disabled = input.disabled || num <= min;
      more.disabled = input.disabled || num >= limit;
      if (!(fractional ? validAllowance(num) && num <= limit : intIn(num, min, limit))) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    });
    return h('div', { class: 'ed-field ed-numeric-field' }, label(caption, key),
      h('div', { class: 'ed-number' },
        h('label', { class: 'ed-value', for: input.id }, input, h('span', { class: 'ed-unit' }, units)),
        h('div', { 'data-slot': 'stepper', role: 'group', 'aria-label': `Adjust ${caption.toLowerCase()}` }, less, more)),
      range);
  }

  const ruleNumber = (rule, fieldName, caption, min, max, units, step = 5) => {
    const optionalMinimum = fieldName === 'minBreak' && rule.method === 'regen';
    const value = rule[fieldName];
    return numeric(caption, `${rule.id}-${fieldName}`, value === undefined && (fieldName === 'offset' || optionalMinimum) ? 0 : value, next => {
      if (fieldName==='offset' && rule.legacyPeriod && rule.period<=60) update(()=>{rule.offset=next; delete rule.legacyPeriod;},true);
      else if (optionalMinimum && next === 0) update(() => delete rule.minBreak);
      // null explicitly links a repeat wait to entry delays; an emptied independent
      // numeric field must survive draft serialization without changing that mode.
      else store(rule,fieldName,fieldName==='waitSeconds' && next===null ? '' : next);
    }, min, max, units, step, fieldName === 'amount');
  };
  const detail = (key, title, ...body) => h('details', { class: 'ed-detail', 'data-editor-detail': key },
    h('summary', {}, title), h('div', { class: 'ed-detail-body' }, body));
  const fact = (key, caption, value, ...body) => h('details', { class: 'ed-fact', 'data-editor-detail': key },
    h('summary', {}, h('span', {}, typeof caption === 'function' ? live(caption, h('span')) : caption), live(value, h('span'))),
    h('div', { class: 'ed-detail-body' }, body));
  function errorList(get) {
    const box = h('ul', { class: 'ed-errors', 'aria-live': 'polite' });
    let prior = '';
    refreshers.push(() => {
      const messages = get();
      box.hidden = messages.length === 0;
      if (messages.join('\\n') !== prior) {
        prior = messages.join('\\n');
        box.replaceChildren(...messages.map(message => h('li', {}, message)));
      }
    });
    return box;
  }

  function dayPicker(obj, key) {
    const preset = customDays.has(obj) ? 'custom' : dayPreset(obj.days);
    const picker = selectField('Days', `${key}-days`, preset,
      [['daily', 'Every day'], ['weekdays', 'Weekdays'], ['weekends', 'Weekends'], ['custom', 'Choose days…']], choice => {
        if (choice === 'custom') { customDays.add(obj); draw(); }
        else { customDays.delete(obj); store(obj, 'days', presetDays(choice), true); }
      });
    if (preset === 'custom') picker.append(h('div', { class: 'ed-days', role: 'group', 'aria-label': 'Choose days' },
      days.map(([day, short, long]) => h('label', { class: 'ed-day' },
        h('input', { type: 'checkbox', 'aria-label': long, disabled: controlsLocked, checked: obj.days.includes(day), ...keyAttrs(`${key}-day-${day}`),
          onchange: onControl(e => store(obj, 'days', e.target.checked ? [...obj.days, day].sort() : obj.days.filter(value => value !== day))) }), short))));
    return picker;
  }

  function scheduleEditor(rule) {
    const key = `${rule.id}-schedule`;
    const isAllDay = () => rule.schedule.length === 1 && always(rule.schedule[0]);
    const none = orBudget(rule) && rule.schedule.length === 0;
    const custom = !none && (!isAllDay() || customSchedules.has(rule.id));
    const choices = [['all', 'All day, every day'], ['custom', 'Custom schedule']];
    if (orBudget(rule)) choices.unshift(['none', 'Allowance only']);
    const mode = selectField(orBudget(rule) ? 'Block schedule' : 'Active hours', `${key}-mode`, none ? 'none' : custom ? 'custom' : 'all', choices, choice => {
      if (choice === 'custom') {
        customSchedules.add(rule.id);
        if (previousSchedules.has(rule.id)) store(rule, 'schedule', previousSchedules.get(rule.id), true);
        else if (none) store(rule, 'schedule', [fullDay()], true);
        else draw();
      } else {
        customSchedules.delete(rule.id);
        if (rule.schedule.length) previousSchedules.set(rule.id, rule.schedule);
        if (choice === 'none') store(rule, 'schedule', [], true);
        else if (isAllDay()) draw(); else store(rule, 'schedule', [fullDay()], true);
      }
    });
    const panel = fact(key, orBudget(rule) ? 'Block schedule' : 'Active hours', () => none ? 'Allowance only' : scheduleLabel(rule.schedule), mode);
    if (!custom) return panel;
    const items = rule.schedule.map((interval, i) => {
      const key = `${rule.id}-schedule-${i}`;
      return h('div', { class: 'ed-interval' },
        rule.schedule.length > 1 && h('div', { class: 'ed-inline-heading' }, h('strong', {}, `Time window ${i + 1}`),
          button('Remove window', () => update(() => rule.schedule.splice(i, 1), true), { 'data-editor-key': `${key}-remove` })),
        h('div', { class: 'ed-fields' }, dayPicker(interval, key),
          textField('From', `${key}-start`, interval.start, value => store(interval, 'start', value), { type: 'time' }),
          textField('Until', `${key}-end`, interval.end === '24:00' ? '00:00' : interval.end, value => store(interval, 'end', value === '00:00' ? '24:00' : value), { type: 'time' })));
    });
    panel.lastElementChild.append(...items,
      live(() => scheduleOverlap(rule.schedule) ? 'Overlapping windows count time only once.' : '', h('p', { class: 'ed-warning', 'aria-live': 'polite' })),
      button('Add time window', () => update(() => rule.schedule.push({ days: presetDays('weekdays'), start: '10:00', end: '16:00' }), true), { 'data-editor-key': `${rule.id}-add-schedule` }));
    return panel;
  }

  function grantsEditor(rule) {
    return h('div', { class: 'ed-grants' }, h('h4', {}, 'Scheduled grants'),
      h('p', { class: 'ed-hint' }, 'Grants add to the existing balance, up to the allowance.'),
      rule.grants.map((grant, i) => {
        const key = `${rule.id}-grant-${i}`;
        return h('div', { class: 'ed-interval' },
          h('div', { class: 'ed-inline-heading' }, h('strong', {}, `Grant ${i + 1}`),
            button('Remove grant', () => update(() => rule.grants.splice(i, 1), true), { 'data-editor-key': `${key}-remove` })),
          dayPicker(grant, key),
          h('div', { class: 'ed-fields' },
            textField('Local time', `${key}-time`, grant.time, value => store(grant, 'time', value), { type: 'time' }),
            numeric('Grant amount', `${key}-amount`, grant.amount, value => store(grant, 'amount', value), 1, MAX_MINUTES, 'min')));
      }),
      button('Add grant', () => update(() => rule.grants.push({ days: allDays(), time: '12:00', amount: 10 }), true), { 'data-editor-key': `${rule.id}-add-grant` }));
  }

  function repeatResetField(rule, waitSeconds) {
    const mode = !Object.hasOwn(rule, 'resetAfterSeconds') ? 'wait' : rule.resetAfterSeconds === 0 ? 'never' : 'custom';
    const defaultLabel = 'Same as re-entry wait';
    return fact(`${rule.id}-reset`, 'Reset after a break', () => {
      if (mode === 'never') return 'Never reset';
      const seconds = mode === 'wait' ? waitSeconds() : rule.resetAfterSeconds;
      if (mode === 'wait') return intIn(seconds, 1, MAX_SECONDS) ? `${defaultLabel} (${seconds} s)` : defaultLabel;
      return intIn(seconds, 1, MAX_SECONDS) ? `${seconds} s` : 'Enter a minimum break';
    },
    selectField('Minimum break', `${rule.id}-reset`, mode, [['wait', defaultLabel], ['custom', 'Custom duration'], ['never', 'Never reset']],
      value => update(() => {
        if (value === 'wait') delete rule.resetAfterSeconds;
        else if (value === 'never') rule.resetAfterSeconds = 0;
        else {
          const seconds = rule.waitSeconds === null ? inheritedWait(draft, rule.members[0], dayOfWeek, minuteOfDay) : rule.waitSeconds;
          rule.resetAfterSeconds = intIn(seconds, 1, MAX_SECONDS) ? seconds : 60;
        }
      }, true)),
    mode === 'custom' && numeric('Custom break duration', `${rule.id}-resetAfterSeconds`, rule.resetAfterSeconds,
      // Zero is reserved for the explicit Never reset choice, not a custom duration.
      value => store(rule, 'resetAfterSeconds', value === 0 ? null : value), 1, MAX_SECONDS, 's'),
    h('p', { class: 'ed-hint' }, mode === 'never'
      ? 'Breaks do not reset partial progress.'
      : 'Counted use must stop for this long in one break to reset a partial interval. Shorter breaks keep progress.',
    ' A wait that is already due must still be completed.'));
  }

  function waitFields(rule) {
    const inherit = rule.waitSeconds === null;
    const waitSeconds = () => repeatWaitSeconds(draft, rule, dayOfWeek, minuteOfDay);
    return [
      rule.kind === 'repeat' && fact(`${rule.id}-duration`, 'Wait duration', () => {
        const seconds = waitSeconds();
        if (inherit) return seconds === null || seconds === undefined ? 'Entry delay for each website' : `Same as entry delay (${seconds} s)`;
        return intIn(seconds, 1, MAX_SECONDS) ? `${seconds} s` : 'Enter a wait duration';
      },
      choiceField('Wait duration', `${rule.id}-inherit`, inherit ? 'entry' : 'independent', {
        entry: ['Same as entry delay', 'Requires an entry delay for each affected website and follows future changes.'],
        independent: ['Set a separate wait', 'Changes to the entry delay do not affect this wait.'],
      },
        value => store(rule, 'waitSeconds', value === 'entry' ? null : (inheritedWait(draft, rule.members[0], dayOfWeek, minuteOfDay) || 60), true)),
      !inherit && ruleNumber(rule, 'waitSeconds', 'Re-entry wait', 1, MAX_SECONDS, 's')),
      rule.kind === 'repeat' && repeatResetField(rule, waitSeconds),
      fact(`${rule.id}-wait`, 'Timer starts', () => `${rule.autoStart ? 'Automatically' : 'Click Start'}${rule.requireFocus ? ' · restarts on focus loss' : ''}`,
        selectField('Start timer', `${rule.id}-autoStart`, String(rule.autoStart), [['false', 'Click Start'], ['true', 'Automatically']], value => store(rule, 'autoStart', value === 'true')),
        check('Restart the wait when the tab loses focus', `${rule.id}-focus`, rule.requireFocus, value => store(rule, 'requireFocus', value))),
      fact(`${rule.id}-finish`, 'After the wait', () => rule.autoContinue ? 'Continue automatically' : 'Click Continue',
        selectField('After the wait', `${rule.id}-continue`, String(rule.autoContinue), [['true', 'Continue automatically'], ['false', 'Click Continue']], value => store(rule, 'autoContinue', value === 'true')))
    ].filter(Boolean);
  }

  function status(rule) {
    if (lockedRuleIds.has(rule.id)) return 'Locked while the saved rule blocks';
    if (!rule.enabled) return 'Off';
    if (orBudget(rule) && rule.schedule.length === 0) return '';
    if (intervalErrors(rule.schedule).length) return 'Incomplete schedule';
    if (orBudget(rule)) return activeAt(rule.schedule, dayOfWeek, minuteOfDay)
      ? (production ? 'Draft schedule blocks now' : 'Blocking now')
      : 'Scheduled block or spent allowance';
    if (!activeAt(rule.schedule, dayOfWeek, minuteOfDay)) return 'Outside active hours';
    if (rule.kind === 'block') return production ? 'Draft schedule blocks now' : 'Blocking now';
    return '';
  }

  function ruleCard(rule, tag, reference = false, tracking = null) {
    const shared = isShared(rule), listed = tag === 'li';
    const card = h(tag, { class: 'ed-rule', 'data-rule-id': rule.id });
    const heading = h('div', { class: 'ed-rule-heading' });
    const line = h('div', { class: 'ed-rule-line' }, heading);
    card.append(line);
    const expanded = expandedRules.has(rule.id);
    const quickSummary = () => live(() => ruleText(rule), h('p', { class: 'ed-rule-summary' }));
    const state = live(() => reference || rule.enabled || lockedRuleIds.has(rule.id) ? status(rule) : '', h('p', { class: 'ed-state' }));
    const labelNode = live(() => rule.name || 'Untitled rule', h('span', { id: `rule-title-${rule.id}` }));
    if (rule.basis) heading.append(live(() => `Rule usage: ${bases[rule.basis]?.[0] || rule.basis}`, h('p', {class:'ed-hint'})));
    const seed=production && snapshot?.seeds?.[rule.id];
    const savedRule=(seed || enableRule && !rule.enabled) && savedConfig.rules.find(r=>r.id===rule.id);
    if(savedRule?.kind==='budget' && Number.isFinite(seed?.balance)) {
      heading.append(h('p',{class:'ed-hint'},`Saved balance: ${balanceText(seed.balance)} at ${new Date(snapshot.capturedAt).toLocaleTimeString()}`));
    }
    if (reference) {
      const open = button('', () => openGroup(rule.id), { disabled: false, class: 'ed-expander ed-open-shared' });
      open.append(labelNode);
      heading.append(h('h3', {}, open), live(() => `Shared by ${membersText(draft, rule)}`, h('p', { class: 'ed-hint' })));
      line.append(h('div', { class: 'ed-reading' }, quickSummary(), state));
      return card;
    }
    const optionsId = `options-${rule.id}`;
    const toggle = button('', () => {
      if (expanded) expandedRules.delete(rule.id); else expandedRules.add(rule.id);
      draw(`${rule.id}-options`);
    }, { class: 'ed-expander', disabled: false, 'aria-controls': optionsId, 'aria-expanded': String(expanded), 'data-editor-key': `${rule.id}-options` });
    toggle.append(labelNode);
    heading.append(h('h3', {}, toggle));
    if (!listed && !expanded) heading.append(quickSummary());
    heading.append(state);
    const quick = rule.kind === 'budget' ? ruleNumber(rule, 'amount', 'Allowance', MIN_ALLOWANCE_MINUTES, MAX_PERIOD_MINUTES, 'min')
      : rule.kind === 'entry' ? ruleNumber(rule, 'seconds', 'Wait for', 1, MAX_SECONDS, 's')
      : rule.kind === 'repeat' ? ruleNumber(rule, 'interval', 'Interrupt after', 1, MAX_MINUTES, 'min') : null;
    if (quick && !expanded) {
      if (listed) {
        const suffix = rule.kind === 'budget' ? allowanceUnit(rule) : rule.kind === 'entry' ? 'before entry' : 'of counted use';
        const number = quick.querySelector('.ed-number');
        number.insertBefore(h('span', { class: 'ed-frequency' }, suffix), number.lastElementChild);
        number.append(h('div', { class: 'ed-quick-adjust' }, number.lastElementChild, quick.querySelector('.ed-range')));
      }
      line.append(quick);
    } else if (listed && !expanded) line.append(quickSummary());
    const canEnable = locked && enableRule && !lockedRuleIds.has(rule.id) && !rule.enabled && savedRule?.enabled === false
      && savedRule.kind === rule.kind && isShared(savedRule) === shared && (shared || savedRule.members.includes(siteId));
    const enabled = h('input', { type: 'checkbox', disabled: controlsLocked && !canEnable, checked: rule.enabled, ...keyAttrs(`${rule.id}-enabled`),
      'aria-labelledby': labelNode.id, ...(canEnable ? {
        'aria-haspopup': 'dialog',
        onclick: onControl(e => {
          e.preventDefault();
          enableRule(savedRule, ruleText(savedRule), membersText(savedConfig, savedRule));
        })
      } : { onchange: onControl(e => store(rule, 'enabled', e.target.checked)) }) });
    line.append(h('label', { class: 'ed-rule-switch' }, switchTrack(enabled),
      live(() => rule.enabled ? 'On' : 'Off', h('span', { 'aria-hidden': 'true' }))));
    const options = h('div', { class: 'ed-options', id: optionsId });
    card.append(options, errorList(() => ruleErrors(draft, rule)));
    options.hidden = !expanded;
    if (!expanded) return card;
    if (quick) {
      quick.classList.add('ed-primary-fact');
      if (rule.kind !== 'entry') quick.querySelector('.ed-number').append(live(
        () => rule.kind === 'budget' ? allowanceUnit(rule) : 'of counted use', h('span', { class: 'ed-frequency' })));
      options.append(quick);
    }
    if (rule.kind === 'budget') options.append(fact(`${rule.id}-refill`,
      () => rule.method === 'fixed' && [1440, 10080].includes(rule.period) ? 'Resets at' : 'Time returns', () => refillText(rule),
      refillEditor(rule, {h, field, selectField, choiceField, ruleNumber, check, detail, grantsEditor, store, update, keyAttrs, locked: controlsLocked, onControl, live, visibleWhen, refillState, button})));
    if (tracking) options.append(tracking);
    if (rule.kind === 'repeat' || rule.kind === 'entry') options.append(...waitFields(rule));
    if (rule.kind === 'budget') options.append(fact(`${rule.id}-combine`, 'Block when', () => combineChoices[rule.combine ?? 'scheduled']?.[0] || 'Choose a combination',
      choiceField('Combine active hours and allowance', `${rule.id}-combine`, rule.combine ?? 'scheduled', combineChoices,
        value => update(() => {
          rule.combine = value;
          if (value !== 'or' && !rule.schedule.length) rule.schedule = [fullDay()];
        }, true))));
    options.append(scheduleEditor(rule));
    if (production && (rule.kind !== 'entry' || rule.timer)) options.append(timerEditor(rule));
    options.append(detail(`${rule.id}-advanced`, 'Advanced rule settings',
      check('Allow temporary override', `${rule.id}-allowOverride`, rule.allowOverride === true, value => store(rule, 'allowOverride', value),
        'Other rules and editing protection still apply.'),
      check('Allow override during lockdown', `${rule.id}-allowOverLock`, rule.allowOverLock !== false, value => store(rule, 'allowOverLock', value),
        'Requires temporary override for this rule.'),
      (rule.kind === 'block' || rule.kind === 'budget') && check(`Allow ${production ? '' : 'sample '}password admission`, `${rule.id}-allowPassword`, rule.allowPassword === true, value => store(rule, 'allowPassword', value),
        `A correct ${production ? '' : 'sample '}password permits the current visit only if all blocking rules allow admission. Entry delays and repeat interruptions still apply.`),
      check('Lock editing while this rule blocks', `${rule.id}-lockWhileBlocked`, rule.lockWhileBlocked === true, value => store(rule, 'lockWhileBlocked', value),
        'While this saved rule blocks, the rule and affected website settings are read-only. Other rules remain editable.')));
    if (production && ['budget','repeat'].includes(rule.kind)) options.append(fact(`${rule.id}-basis`, 'Usage basis', () => rule.basis ? bases[rule.basis]?.[0] || 'Unknown' : 'Use website setting',
      selectField('Count usage for this rule',`${rule.id}-specific-basis`,rule.basis ?? 'site',
        [['site','Use website setting'],...Object.entries(bases).map(([key,[name]])=>[key,name])],
        value=>update(()=>{if(value==='site') delete rule.basis; else rule.basis=value;},true))));

    const remove = () => {
      if (shared && pendingRemoval !== rule.id) {
        pendingRemoval = rule.id;
        draw(`${rule.id}-cancel-delete`);
        return;
      }
      pendingRemoval = null;
      update(() => draft.rules.splice(draft.rules.indexOf(rule), 1), true);
    };
    const duplicate = () => {
      const copy=structuredClone(rule); copy.id=crypto.randomUUID(); copy.name=`${rule.name} (copy)`;
      delete copy.legacySet;
      delete copy.legacyEntry;
      if(copy.timer) copy.timer.id=crypto.randomUUID();
      expandedRules.add(copy.id);
      update(() => {
        if (additionsOnly) draft.rules.push(copy);
        else draft.rules.splice(draft.rules.indexOf(rule) + 1, 0, copy);
      }, true);
      if(shared) openGroup(copy.id);
    };
    const showManageActions = production || additionsOnly;
    const peers=showManageActions ? draft.rules.filter(other=>shared ? isShared(other) : !isShared(other) && other.members.includes(siteId)) : [];
    const position=peers.indexOf(rule);
    const canReorder = direction => {
      const peer = peers[position + direction];
      if (controlsLocked || lockedRuleIds.size || !peer) return false;
      if (additionsOnly) {
        const from = draft.rules.indexOf(rule), to = draft.rules.indexOf(peer);
        for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
          if (savedRuleIds.has(draft.rules[i].id)) return false;
        }
      }
      return true;
    };
    const reorder=direction=>update(()=>{
      const index=draft.rules.indexOf(rule), target=draft.rules.indexOf(peers[position+direction]);
      [draft.rules[index],draft.rules[target]]=[draft.rules[target],draft.rules[index]];
    },true);
    options.append(detail(`${rule.id}-manage`, 'Manage rule',
      textField('Rule name', `${rule.id}-name-value`, rule.name, value => store(rule, 'name', value)),
      showManageActions && h('div',{class:'ed-actions'},
        button('Duplicate restriction',duplicate),
        button('Move up',()=>reorder(-1),{disabled:!canReorder(-1)}),
        button('Move down',()=>reorder(1),{disabled:!canReorder(1)})),
      pendingRemoval === rule.id ? h('div', { class: 'ed-remove-confirm', role: 'group', 'aria-label': 'Confirm shared rule removal' },
      h('p', {}, `Remove the shared rule “${rule.name}” from ${membersText(draft, rule)}?`),
      h('div', { class: 'ed-actions' }, button('Cancel', () => { pendingRemoval = null; draw(`${rule.id}-delete`); }, { 'data-editor-key': `${rule.id}-cancel-delete` }),
        button('Remove for all affected websites', remove, { class: 'ed-danger', 'data-editor-key': `${rule.id}-confirm-delete` }))) :
      h('div', { class: 'ed-rule-footer' }, button('Remove restriction', remove, { class: 'ed-remove', 'data-editor-key': `${rule.id}-delete` }))));
    return card;
  }
  function timerEditor(rule) {
    const timer=rule.timer ?? {visible:false,label:true,size:'1',anchor:'0',offsetX:'2',offsetY:'2'};
    const sizes=[['0','Small'],['1','Medium'],['2','Large'],['3','Extra large']];
    const anchors=['Top left','Top center','Top right','Middle left','Center','Middle right','Bottom left','Bottom center','Bottom right'].map((title,i)=>[String(i),title]);
    const set=(key,value)=>update(()=>{if(!rule.timer) {timer.id=crypto.randomUUID(); rule.timer=timer;} timer[key]=value;});
    const offset=(key,caption)=>textField(caption,`${rule.id}-timer-${key}`,timer[key],value=>set(key,value),{type:'number',step:'any',min:-1000000,max:1000000});
    return fact(`${rule.id}-timer`,'On-page countdown',()=>timer.visible?`${choiceLabel(sizes,timer.size)} · ${timer.label?'With label':'No label'}`:'Hidden',
      check('Show on-page countdown',`${rule.id}-timer-visible`,timer.visible,value=>set('visible',value)),
      check('Include in toolbar countdown',`${rule.id}-timer-badge`,timer.badge!==false,value=>set('badge',value)),
      check('Show rule name on countdown',`${rule.id}-timer-label`,timer.label,value=>set('label',value)),
      h('div',{class:'ed-fields'},selectField('Size',`${rule.id}-timer-size`,timer.size,sizes,value=>set('size',value)),
        selectField('Position preset',`${rule.id}-timer-anchor`,timer.anchor,anchors,value=>set('anchor',value)),
        offset('offsetX','X offset (pixels)'),offset('offsetY','Y offset (pixels)')),
      h('p',{class:'ed-hint'},'Positive X moves right; positive Y moves down. Drag the handle or focus it and use the arrow keys. Hold Shift for larger steps. Double-click to hide. Timer position persists per rule.'));
  }


  function passwordEditor(site) {
    const key = `${site.id}-blockPassword`;
    const passwordName=production ? 'password' : 'sample password';
    const input = h('input', {type: 'password', value: '', autocomplete: 'new-password', disabled: controlsLocked, ...keyAttrs(key)});
    const status = h('p', {class: 'ed-hint', 'aria-live': 'polite'});
    const configured = isPasswordVerifier(site.blockPassword);
    const save = button(configured ? `Replace ${passwordName}` : `Set ${passwordName}`, async () => {
      if (!input.value) {
        status.textContent = `Enter a ${passwordName}.`;
        input.focus();
        return;
      }
      const password = input.value;
      input.value = '';
      input.readOnly = true;
      save.disabled = true;
      if (remove) remove.disabled = true;
      status.textContent = `Preparing ${passwordName}…`;
      pendingCredential(1);
      try {
        const verifier = await makePasswordVerifier(password);
        if (!input.disabled && root.contains(input) && isCurrent()) store(site, 'blockPassword', verifier, true);
      } catch {
        if (!input.disabled && root.contains(input) && isCurrent()) {
          status.textContent = `Could not set the ${passwordName}. Try again.`;
          input.readOnly = false;
          save.disabled = false;
          if (remove) remove.disabled = false;
        }
      }
      finally {pendingCredential(-1);}
    }, {'data-editor-key': `${site.id}-password-save`});
    const remove = site.blockPassword !== undefined && button(`Remove ${passwordName}`, () => update(() => { delete site.blockPassword; }, true), {'data-editor-key': `${site.id}-password-remove`});
    return h('div', {class: 'ed-password'},
      field(production?'Website admission password':'Sample password', key, input, production
        ? 'Only a verifier is stored. Every blocking rule must allow admission. This is not browser authentication.'
        : 'Do not enter a real credential. Only a verifier is stored.'),
      h('div', {class: 'ed-actions'}, save, remove), status);
  }

  function historyEditor(site) {
    const status = h('p', { class: 'ed-hint', role: 'status' });
    return h('div', {}, check('Add blocked visits to browser history', `${site.id}-addHistory`, site.addHistory === true, async (value, input) => {
      status.textContent = '';
      if (!value || browser.history) {
        store(site, 'addHistory', value);
        return;
      }
      input.disabled = true;
      pendingCredential(1);
      let granted = false;
      try { granted = await browser.permissions.request({permissions: ['history']}); }
      catch { /* Permission can be unavailable on this browser. */ }
      finally { pendingCredential(-1); }
      if (!root.contains(input) || !isCurrent()) return;
      input.disabled = false;
      input.checked = granted;
      if (granted) store(site, 'addHistory', true);
      else status.textContent = 'Browser history permission was not granted.';
    }, 'Requires browser history permission. Private visits are never recorded.'), status);
  }

  function filterEditor(site) {
    const filter = site.filter ?? 'blur', max = filterStrength(filter);
    const defaults = filter === 'blur' ? '16 px' : filter === 'fade' ? '90%' : '100%';
    return h('div', {class: 'ed-fields'},
      selectField('Page filter', `${site.id}-filter`, filter, filterChoices, value => update(() => {
        if (filterStrength(value) !== max) delete site.filterIntensity;
        site.filter = value;
      }, true)),
      max > 0 && optionalNumber(max === 32 ? 'Blur radius (pixels)' : 'Filter intensity (%)', site, 'filterIntensity', 0, max,
        `Enter 0–${max}. Leave blank to use ${defaults}.`),
      filter === 'custom' && textField('CSS filter value', `${site.id}-filterCustom`, site.filterCustom ?? '', value => store(site, 'filterCustom', value),
        { placeholder: 'grayscale(50%) contrast(120%)', spellcheck: 'false' }),
      check('Mute filtered page', `${site.id}-mute`, site.mute === true, value => store(site, 'mute', value)));
  }

  function responseCard(site) {
    const action = site.blockAction ?? 'block';
    const messageKey = `${site.id}-customMsg`;
    const response = fact(`${site.id}-response`, 'When blocked', () => choiceLabel(actionChoices, site.blockAction ?? 'block') || 'Choose a response',
        !production && h('p', {class: 'ed-hint'}, 'Applies only in Preview.'),
        selectField('Block response', `${site.id}-blockAction`, action, actionChoices, value => store(site, 'blockAction', value, true)),
        (action === 'redirect' || site.redirectUrl !== undefined) && textField('Redirect to HTTP(S) URL', `${site.id}-redirectUrl`, site.redirectUrl ?? '', value =>
          update(() => { if (value === '') delete site.redirectUrl; else site.redirectUrl = value; }), {type: 'url', placeholder: 'https://example.com/'}),
        action === 'filter' && filterEditor(site),
        (action === 'block' || action === 'password') && field('Custom blocked-page message', messageKey,
          h('textarea', { rows: 3, value: site.customMsg ?? '', disabled: controlsLocked, ...keyAttrs(messageKey),
            oninput: onControl(e => update(() => {
              if (e.target.value === '') delete site.customMsg;
              else site.customMsg = e.target.value;
            })) }), 'Plain text only.'),
        (action === 'block' || action === 'password') && optionalNumber('Automatic retry (seconds)', site, 'reloadSecs', 1, Number.MAX_SAFE_INTEGER,
          'Leave blank to disable retries.'),
        production && !['close', 'filter'].includes(action) && historyEditor(site),
        (action === 'password' || site.blockPassword !== undefined) && passwordEditor(site));
    const password = response.querySelector('input[type=password]');
    if (password) response.addEventListener('toggle', () => { if (!response.open) password.value = ''; });
    return response;
  }

  function timeTracking(site) {
    return fact(`${site.id}-tracking`, 'Count time when', () => bases[site.basis]?.[0] || 'Choose what counts',
      choiceField('Website usage basis', `${site.id}-basis`, site.basis, bases,
        value => store(site, 'basis', value), 'Rules can override this setting. Blocked pages and waits do not count.'));
  }

  function blockingOptions(site) {
    return detail(`${site.id}-blocking-options`, 'Blocking options',
      fact(`${site.id}-context`, 'Restrict in', () => `${choiceLabel(privacyChoices, site.privacy ?? 'any') || 'Choose windows'} · ${choiceLabel(tabChoices, site.tabScope ?? 'any') || 'Choose tabs'}`,
        selectField('Browsing windows', `${site.id}-privacy`, site.privacy ?? 'any', privacyChoices, value => store(site, 'privacy', value)),
        selectField('Affected tabs', `${site.id}-tabScope`, site.tabScope ?? 'any', tabChoices, value => store(site, 'tabScope', value))),
      responseCard(site),
      fact(`${site.id}-warning`, 'Advance warning', () => production && site.warningSeconds === undefined ? 'Use general warning' :
        site.warningSeconds > 0 ? `${site.warningSeconds} s before blocking` : 'Off',
        production && check('Use general warning', `${site.id}-useGeneralWarning`, site.warningSeconds === undefined, value => update(() => {
          if (value) delete site.warningSeconds;
          else site.warningSeconds = 0;
        }, true)),
        (!production || site.warningSeconds !== undefined) && numeric('Warn before blocking', `${site.id}-warningSeconds`,
          site.warningSeconds === undefined ? 0 : site.warningSeconds, value => store(site, 'warningSeconds', value), 0, MAX_SECONDS, 's'),
        (!production || site.warningSeconds !== undefined) && h('p', {class: 'ed-hint'}, 'Set to 0 to disable the warning.')));
  }
  function advancedRestrictions() {
    if(!advancedSites.length) return null;
    return h('section',{class:'card stack'},h('h2',{},'Associated advanced restrictions'),
      h('ul',{class:'panel-list'},advancedSites.map(site=>{
        const rule=effective.rules.find(r=>r.members.includes(site.id));
        return h('li',{},button(site.name,()=>openAdvanced(site.id),{disabled:false}),
          h('p',{class:'ed-hint'},`${site.classicPolicy.managed?'Managed by administrator · ':''}${rule?.enabled?'On':'Off'}${rule ? ` · ${ruleText(rule)}` : ''}`));
      })),
      h('p',{class:'ed-hint'},'Advanced restrictions use separate matching settings and apply alongside website rules.'),
      button('Preview restrictions',openPreview,{disabled:false}));
  }

  function advancedDetails(site) {
    const rule=effective.rules.find(r=>r.members.includes(site.id));
    const info=h('section',{class:'card stack'},
      h('h2',{},'Advanced restriction'),
      h('p',{class:'ed-hint'},site.classicPolicy.managed?'Read-only. Managed by an administrator.':'Uses Classic block-set behavior alongside website rules.'),
      site.classicPolicy.managed && rule && h('div',{class:'ed-rule'},h('h3',{},rule.name),h('p',{},`${rule.enabled?'On':'Off'} · ${ruleText(rule)}`),
        h('p',{},`${rule.kind==='budget' && rule.combine==='and' ? 'Blocks only within' : rule.kind==='budget' && rule.combine==='or' ? 'Also blocks during' : 'Schedule'}: ${scheduleLabel(rule.schedule)}`),
        rule.classicClockShift!==0 && rule.classicClockShift!=null && h('p',{},`Clock offset: ${rule.classicClockShift/60000} min`),
        rule.kind==='budget' && h('p',{},`Reset every ${rule.period} min (Classic alignment${rule.offset ? `, offset ${rule.offset} min` : ''})${rule.rollover?' · Unused time carries over':''}`),
        h('p',{},`Count time: ${bases[rule.basis ?? site.basis]?.[0] ?? site.basis}`),
        h('p',{},`When blocked: ${rule.legacyEntry?`Wait ${rule.seconds} s`:choiceLabel(actionChoices,site.blockAction ?? 'block') ?? site.blockAction}`)),
      site.classicPolicy.managed && h('section',{class:'stack'},h('h3',{},'Matching settings'),
      site.patterns?.length > 0 && h('p',{},`Matching domains: ${site.patterns.join(', ')}`),
      site.exceptions?.length > 0 && h('p',{},`Exceptions: ${site.exceptions.join(', ')}`),
      site.regexBlock && h('p',{},`Block expression: ${site.regexBlock}`),
      site.regexAllow && h('p',{},`Allow expression: ${site.regexAllow}`),
      site.keywords?.length > 0 && h('p',{},`Keywords: ${site.keywords.join(', ')}`),
      site.referrers?.length > 0 && h('p',{},`Referrer patterns: ${site.referrers.join(', ')}`),
      site.remoteURL && h('p',{},`Hosted list: ${site.remoteURL}`),
      h('p',{},`${choiceLabel(privacyChoices,site.privacy ?? 'any')} · ${choiceLabel(tabChoices,site.tabScope ?? 'any')}`)));
    if(!site.classicPolicy.managed) renderAdvanced?.(info,site,rule);
    info.append(button('Preview restriction',openPreview,{disabled:false}));
    return info;
  }

  function scopeCard(rule) {
    return h('section', { class: 'ed-scope-card', 'aria-label': 'Shared rule scope' }, fact(`${rule.id}-scope`, 'Affected websites', () => membersText(draft, rule),
      h('p', { class: 'ed-hint' }, rule.kind === 'budget'
        ? 'Selected websites share one balance. Overlapping use counts once. Changing the scope does not reset usage.'
        : 'Changes apply to all selected websites. Website-specific rules are unaffected.'),
      h('div', { class: 'ed-members' }, draft.sites.map(site =>
        check(site.name, `${rule.id}-member-${site.id}`, rule.members.includes(site.id),
          selected => store(rule, 'members', draft.sites.filter(s => s.id === site.id ? selected : rule.members.includes(s.id)).map(s => s.id)),
          bases[site.basis]?.[0])))));
  }

  function addRule(site, kind) {
    const rule = newRule(draft, site.id, kind);
    expandedRules.add(rule.id);
    if (kind === 'block') customSchedules.add(rule.id);
    const picker = root.querySelector('.ed-add > details');
    if (picker) picker.open = false;
    update(() => draft.rules.push(rule), true);
    const card = document.getElementById(`options-${rule.id}`);
    const open = kind === 'budget' ? 'refill' : kind === 'block' ? 'schedule' : null;
    if (open) card.querySelector(`[data-editor-detail="${rule.id}-${open}"]`).open = true;
    const first = {budget: 'amount', block: 'schedule-0-days', entry: 'seconds', repeat: 'interval'}[kind];
    card.querySelector(`[data-editor-key="${rule.id}-${first}"]`).focus();
  }

  function addition(site, first) {
    const choices = h('div', { class: 'ed-rule-choices' }, [
      ['budget', 'Set a time limit'],
      ['block', 'Block at certain times'],
      ['entry', 'Add a delay'],
      ['repeat', 'Pause during use'],
    ].map(([kind, label]) => {
      const key = `${site.id}-add-${kind}`;
      const action = button(label, () => addRule(site, kind), {'data-editor-key': key, 'aria-describedby': `${key}-help`});
      return h('div', {}, action, h('p', { class: 'ed-hint', id: `${key}-help` }, kinds[kind][1]));
    }));
    return first ? choices : h('div', { class: 'ed-add' }, detail(`${site.id}-add-picker`, 'Add restriction', choices));
  }

  const usesSiteTime = rule => (rule.kind === 'budget' || rule.kind === 'repeat') && !rule.basis;

  function siteRuleList(site, rules, reference = false, tracking = null) {
    const titleId = `${siteId}-${reference ? 'shared' : 'site'}-restrictions`;
    const first = !reference && !rules.length;
    const host = tracking && rules.findLast(rule => expandedRules.has(rule.id) && usesSiteTime(rule));
    return h('section', { class: 'ed-rule-group' },
      h('h2', { class: 'ed-section-heading', id: titleId }, reference ? 'Shared rules' : first ? 'Add restriction' : 'Restrictions'),
      rules.length > 0 && h('ul', { class: 'ed-rule-list', role: 'list', 'aria-labelledby': titleId },
        rules.map(rule => inScope(ruleReadOnly(rule), () => ruleCard(rule, 'li', reference, rule === host ? tracking : null)))),
      !reference && addition(site, first),
      tracking && !host && h('div', {class: 'ed-list-tracking'}, tracking));
  }

  function liveSiteSummary(site) {
    const current=snapshot?.sites?.[site.id];
    const captured=snapshot && new Date(snapshot.capturedAt).toLocaleString();
    const card=h('section',{class:'card stack'},h('h2',{},'Saved enforcement'),
      h('p',{class:'ed-hint'},current?`Captured ${captured}. Draft changes are not included.`:'No usage snapshot available.'));
    if(current) {
      const state=current.bindings.length?`Blocked by ${current.bindings.map(binding=>binding.name).join(' and ')}`:
        current.state==='waiting'?`Waiting · ${current.gateName ?? 'Access delay'}`:current.state==='click'?`Waiting to start · ${current.gateName ?? 'Access delay'}`:
        current.state==='continue'?'Wait finished · Continue required':current.matchedTabCount===0?'No matching tabs':'Access allowed';
      card.append(h('p',{},`${site.name} · ${state}`));
      if(Number.isFinite(current.remainingMinutes)) card.append(h('p',{},`Remaining allowance: ${balanceText(current.remainingMinutes)}`));
      if(Number.isFinite(current.remainingMinutes) && current.remainingMinutes>0) {
        const limiting=current.budgets.filter(rule=>rule.active && Math.abs(rule.balance-current.remainingMinutes)<1e-7);
        if(limiting.length) card.append(h('p',{class:'ed-hint'},`Smallest active balance: ${limiting.map(rule=>rule.name).join(' and ')}`));
      }
      if(current.bindings.length) card.append(h('p',{},current.nextTime!=null ? `Earliest block end: ${new Date(current.nextTime).toLocaleString()}` : 'Block end time unknown.'));
    }
    for(const associated of savedAdvancedSites) {
      const state=snapshot?.sites?.[associated.id];
      if(!state) continue;
      const status=state.bindings.length?`Blocked by ${state.bindings.map(binding=>binding.name).join(' and ')}`:
        ['waiting','click','continue'].includes(state.state)?`Access delay · ${state.gateName ?? associated.name}`:state.matchedTabCount===0?'No matching tabs':'Access allowed';
      card.append(h('p',{},`${associated.name} · ${status}`));
      if(Number.isFinite(state.remainingMinutes)) card.append(h('p',{class:'ed-hint'},`Remaining allowance: ${balanceText(state.remainingMinutes)}`));
    }
    card.append(h('p',{class:'ed-hint'},'Other restrictions may apply. Use Preview to check an address.'));
    card.append(button('Refresh usage snapshot',refreshSnapshot,{disabled:!refreshSnapshot}));
    return card;
  }

  function draw(focusKey = null) {
    const open = new Set([...root.querySelectorAll('details[open]')].map(el => el.dataset.editorDetail));
    const focused = focusKey || (root.contains(document.activeElement) ? document.activeElement.dataset.editorKey : null);
    const site = (advancedOnly ? effective : draft).sites.find(s => s.id === siteId);
    const group = draft.rules.find(r => r.id === groupId);
    refreshers = [];
    const section = h('div', { class: 'ed-root' });
    if (advancedOnly && site) {
      section.append(advancedDetails(site));
      if(savedEffective.sites.some(s=>s.id===siteId)) section.append(liveSiteSummary(site));
    } else if (groupId) {
      if(production) section.append(button('Refresh usage snapshot',refreshSnapshot,{disabled:!refreshSnapshot}));
      if (group) inScope(ruleReadOnly(group), () => section.append(scopeCard(group), ruleCard(group, 'section')));
      else section.append(h('p', { class: 'card' }, 'Shared rule removed from the draft.'));
    } else if (site) {
      const owned = [], shared = [];
      for (const rule of draft.rules) {
        if (rule.members.includes(siteId) && !advancedSites.some(s=>s.classicPolicy.managed && s.classicPolicy.set===rule.legacySet)) (isShared(rule) ? shared : owned).push(rule);
      }
      if (lockedSite && !locked) section.append(h('p', {class: 'ed-locked'}, 'A saved blocking rule locks these website settings.'));
      if (production && site.legacyMatch) section.append(h('p', {class: 'ed-hint'}, 'Uses Classic domain matching. See Edit domains.'));
      const siteReadOnly = lockedSite || additionsOnly && savedConfig.sites.some(savedSite => savedSite.id === site.id);
      const tracking = (owned.some(usesSiteTime) || shared.some(usesSiteTime)) && inScope(siteReadOnly, () => timeTracking(site));
      section.append(h('div', { class: 'ed-site-rules' },
        siteRuleList(site, owned, false, tracking), shared.length > 0 && siteRuleList(site, shared, true)),
        inScope(siteReadOnly, () => blockingOptions(site)), errorList(() => siteErrors(site)));
      if(production) {
        const advanced=advancedRestrictions();
        if(advanced) section.append(advanced);
        if(addAdvanced) section.append(detail(`${site.id}-advanced`, 'Advanced',
          h('p',{class:'ed-hint'},'Use Classic options such as navigation-only blocking or a minimum block duration. Advanced restrictions apply alongside website rules.'),
          button('Add advanced restriction',()=>addAdvanced(site),{...keyAttrs(`${site.id}-addAdvanced`)})));
        if (savedConfig.rules.some(rule => rule.members.includes(siteId)) || savedAdvancedSites.length) section.append(liveSiteSummary(site));
      }
    } else section.append(h('p', { class: 'card' }, 'Select a website or shared rule.'));
    if (locked && !advancedOnly) {
      const canEnableSaved = section.querySelector('.ed-rule-switch input[aria-haspopup="dialog"]:enabled');
      const text = additionsOnly
        ? `Only new ${groupId ? 'shared rules' : 'websites and rules'} can be edited. They lock on save.${canEnableSaved ? ' Saved rules can also be enabled.' : ''}`
        : canEnableSaved ? 'Saved rules can be enabled. Other changes are locked.'
          : 'Read-only until the next editing window.';
      section.prepend(h('p', { class: 'ed-locked' }, text));
    }
    root.replaceChildren(section);
    for (const el of section.querySelectorAll('details')) if (open.has(el.dataset.editorDetail)) el.open = true;
    refresh();
    if (focused) {
      const target = [...section.querySelectorAll('[data-editor-key]')].find(el => el.dataset.editorKey === focused);
      (target?.closest('details:not([open])')?.querySelector('summary') || target)?.focus({preventScroll: true});
    }
  }
  draw();
  return clock=>{
    dayOfWeek=Math.floor(clock/86400)%7;
    minuteOfDay=Math.floor(clock%86400/60);
    refresh();
  };
}
