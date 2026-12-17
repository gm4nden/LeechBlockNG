import '../common.js';
import {element as el, button, switchTrack} from './controls.mjs';
import {setAdvancedOption} from './general-options.mjs';

const {PER_SET_OPTIONS, MAX_SETS, PARSE_URL, checkTimerOffsetFormat, getMinPeriods} = globalThis.LeechBlockLegacy;
const defaultValue = key => PER_SET_OPTIONS[key].def;
const stored = (options, set, key) => options?.[`${key}${set}`] ?? defaultValue(key);
const daysOfWeek = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayOrder = [1, 2, 3, 4, 5, 6, 0];
const choices = labels => labels.map((text, index) => [String(index), text]);
const periods = [['', 'No period'], ...[
  [5, '5 minutes'], [10, '10 minutes'], [15, '15 minutes'], [20, '20 minutes'], [30, '30 minutes'],
  [60, '1 hour'], [90, '1.5 hours'], [120, '2 hours'], [180, '3 hours'], [240, '4 hours'],
  [360, '6 hours'], [480, '8 hours'], [720, '12 hours'], [1440, '1 day'], [2880, '2 days'],
  [4320, '3 days'], [5760, '4 days'], [10080, '1 week'], [20160, '2 weeks'],
  [43200, '30 days'], [86400, '60 days'], [129600, '90 days'],
].map(([minutes, label]) => [String(minutes * 60), label])];
const filters = [
  ['none', 'None'], ...[1, 2, 4, 8, 16, 32].map(px => [`blur (${px}px)`, `Blur · ${px} px`]),
  ...[80, 90, 100].map(percent => [`fade (${percent}%)`, `Fade · ${percent}%`]),
  ['grayscale', 'Grayscale'], ['invert', 'Invert'], ['sepia', 'Sepia'], ['custom', 'Custom CSS filter'],
];
const pageURLs = {
  block: defaultValue('blockURL'), delay: 'delayed.html?$S&$U', password: 'password.html?$S&$U', blank: 'about:blank',
};
const responses = [
  ['block', 'Show blocked page'], ['delay', 'Require entry delay'], ['password', 'Require password'],
  ['redirect', 'Redirect to URL'], ['blank', 'Show blank page'], ['close', 'Close tab'], ['filter', 'Filter page'],
];
function pageMode(url) {
  if (url === pageURLs.blank) return 'blank';
  const page = /^(?:\w+\/)?(blocked|delayed|password)\.html\?\$S&\$U$/.exec(url)?.[1];
  return page === 'blocked' ? 'block' : page === 'delayed' ? 'delay' : page ?? 'redirect';
}
function responseMode(get) {
  return get('closeTab') ? 'close' : get('applyFilter') ? 'filter' : pageMode(get('blockURL'));
}

const positiveInt = str => /^[1-9]\d*$/.test(str) && Number.isSafeInteger(Number(str));
const optionalInt = str => str === '' || positiveInt(str);
const positiveDecimal = str => /^(?:0\.\d+|[1-9]\d*(?:\.\d+)?)$/.test(str) && Number.isFinite(Number(str)) && Number(str) > 0;
const validTimes = str => !str || /^\d{4}-\d{4}(?:[, ]+\d{4}-\d{4})*$/.test(str) &&
  str.split(/[, -]+/).every(clock => Number(clock.slice(2)) < 60) &&
  getMinPeriods(str).every(({start, end}) => start < end && end <= 1440);
const validRedirect = str => !/^(?:javascript|file):/i.test(str) && !/\s/.test(str) && PARSE_URL.test(str);
const validFilter = str => !!str.trim() && (!globalThis.CSS || CSS.supports('filter', str));
const validRegexp = flags => str => {
  try { new RegExp(str, flags); return true; } catch { return false; }
};
const validation = {
  times: [validTimes, 'Use HHMM-HHMM intervals (for example, 0900-1230,1330-1700). Use 2400 only as an end time.'],
  limitMins: [str => str === '' || positiveDecimal(str), 'Enter an allowance greater than 0 minutes, or leave it blank.'],
  limitOffset: [str => str === '' || positiveInt(str.replace(/^-/, '')), 'Enter a nonzero whole number of hours for the reset offset, or leave it blank.'],
  delaySecs: [positiveInt, 'Enter an entry delay of at least 1 whole second.'],
  delayAllowMins: [optionalInt, 'Enter a positive whole number of minutes for admission, or leave it blank.'],
  reloadSecs: [optionalInt, 'Enter a positive whole number of seconds between retries, or leave it blank.'],
  minBlock: [optionalInt, 'Enter a positive whole number of minutes for the minimum block duration, or leave it blank.'],
  waitSecs: [optionalInt, 'Enter a positive whole number of seconds before checking a page, or leave it blank.'],
  blockURL: [str => pageMode(str) !== 'redirect' || validRedirect(str), 'Enter a complete redirect URL. File and JavaScript URLs are not supported.'],
  filterCustom: [validFilter, 'Enter a valid CSS filter, such as grayscale(50%).'],
  timerOffsetX: [checkTimerOffsetFormat, 'Enter a horizontal offset from −1,000,000 to 1,000,000 px.'],
  timerOffsetY: [checkTimerOffsetFormat, 'Enter a vertical offset from −1,000,000 to 1,000,000 px.'],
  regexpBlock: [validRegexp('i'), 'Enter a valid block regular expression.'],
  regexpAllow: [validRegexp('i'), 'Enter a valid exception regular expression.'],
  regexpKeyword: [validRegexp('iu'), 'Enter a valid Unicode keyword regular expression.'],
};
function relevant(key, get) {
  if (key === 'blockURL') return responseMode(get) === 'redirect';
  if (key === 'filterCustom') return responseMode(get) === 'filter' && get('filterName') === 'custom';
  return true;
}
function problem(key, get) {
  const [valid, message] = validation[key];
  return relevant(key, get) && !valid(get(key)) ? message : '';
}

// Validate only changed controls, comparing by timer identity so an imported
// value, moved set or dormant action setting is not accidentally rewritten.
export function validateAdvancedOptions(draft, previous) {
  const options = draft.legacy?.options;
  if (!options) return [];
  const prior = previous?.legacy?.options;
  const previousByTimer = new Map();
  for (let set = 1; set <= Math.min(MAX_SETS, Number(prior?.numSets)); set++) {
    previousByTimer.set(prior[`timerId${set}`]?.toLowerCase(), set);
  }
  const errors = [];
  for (const set of draft.legacy.sets) {
    const get = key => stored(options, set, key);
    const oldSet = previousByTimer.get(options[`timerId${set}`]?.toLowerCase());
    const before = key => stored(prior, oldSet, key);
    for (const key of Object.keys(validation)) {
      if (get(key) === before(key) && relevant(key, before)) continue;
      const error = problem(key, get);
      if (error) errors.push(`${get('setName').trim() || `Block Set ${set}`}: ${error}`);
    }
  }
  return errors;
}

function canonicalSites(text) {
  return text.trim().split(/\s+/).map(token => token.replace(/^([+>]?)[a-z-]+:\/+/,'$1')).join(' ');
}

export function renderAdvancedEditor(root, {draft, site, rule, readOnly, changed}) {
  const policy = site.classicPolicy, {set, managed} = policy;
  const get = key => managed ? policy[key] : stored(draft.legacy.options, set, key);
  const locked = managed || readOnly;
  const panel = el('section', undefined, 'ed-root advanced-editor');
  panel.dataset.advancedSet = set;
  if (rule) panel.dataset.advancedRule = rule.id;
  const editable = () => !locked && !panel.closest('[inert]');
  const update = (updates, refresh) => {
    if (!editable()) return;
    let edited = false;
    for (const [key, value] of Object.entries(updates)) {
      if (value === get(key)) continue;
      setAdvancedOption(draft, set, key, value);
      edited = true;
    }
    refresh?.();
    if (edited) changed();
  };
  const id = key => `advanced-${key}`;
  const fields = (...children) => {
    const container = el('div', undefined, 'advanced-fields');
    container.append(...children);
    return container;
  };
  const group = (key, title, ...children) => {
    const section = el('section', undefined, 'advanced-group');
    section.id = id(key);
    section.append(el('h3', title), ...children);
    return section;
  };
  const hint = text => el('p', text, 'ed-hint');
  function identify(control, key) {
    control.id = id(key);
    control.dataset.advancedKey = key;
    return control;
  }
  const inspections = new Map();
  function field(caption, control, {wide, help, slot = control, check} = {}) {
    const wrap = el('div', undefined, wide ? 'ed-field advanced-wide' : 'ed-field');
    const label = el('label', caption);
    label.htmlFor = control.id;
    wrap.append(label, slot);
    const descriptions = [];
    if (help) {
      const note = hint(help);
      note.id = `${control.id}-hint`;
      descriptions.push(note.id);
      wrap.append(note);
    }
    if (check) {
      const error = el('p', undefined, 'ed-hint advanced-error');
      error.id = `${control.id}-error`;
      descriptions.push(error.id);
      wrap.append(error);
      inspections.set(check, () => {
        const text = problem(check, get);
        error.textContent = text;
        if (text) {
          wrap.dataset.invalid = '';
          control.setAttribute('aria-invalid', 'true');
        } else {
          delete wrap.dataset.invalid;
          control.removeAttribute('aria-invalid');
        }
      });
    }
    if (descriptions.length) control.setAttribute('aria-describedby', descriptions.join(' '));
    return wrap;
  }
  function text(key, caption, {wide, help, rows, placeholder, inputMode, action, read = get, transform = value => value, readonly = false} = {}) {
    const input = identify(el(rows ? 'textarea' : 'input'), key);
    if (rows) input.rows = rows;
    else input.type = 'text';
    input.value = read(key);
    input.readOnly = locked || readonly;
    if (placeholder) input.placeholder = placeholder;
    if (inputMode) input.inputMode = inputMode;
    if (key !== 'customMsg' && key !== 'setName') input.spellcheck = false;
    const check = Object.hasOwn(validation, key) ? key : null;
    input.addEventListener('input', () => {
      if (!input.readOnly) update({[key]: transform(input.value)}, inspections.get(check));
    });
    let slot = input;
    if (action) {
      slot = el('div', undefined, 'advanced-input-action');
      slot.append(input, action);
    }
    return field(caption, input, {wide, help, check, slot});
  }
  function select(key, caption, options, {read = get, write = value => update({[key]: value}), wide, help} = {}) {
    const input = identify(el('select'), key);
    const current = read(key);
    for (const [value, label] of options) input.add(new Option(label, value));
    // Profiles can have values from other releases. Don't switch them to
    // the first available preset just because they aren't in today's menu.
    if (!options.some(([value]) => value === current)) input.add(new Option(current ? `Saved value: ${current}` : 'Saved empty value', current));
    input.value = current;
    input.disabled = locked;
    input.addEventListener('change', () => { if (editable()) write(input.value); });
    const slot = el('span');
    slot.dataset.slot = 'native-select-wrapper';
    slot.append(input);
    return field(caption, input, {slot, wide, help});
  }
  function toggle(key, caption, {inverse = false, switchUI = false, refresh, write = value => update({[key]: value}, refresh)} = {}) {
    const input = identify(el('input'), key);
    input.type = 'checkbox';
    input.checked = inverse ? !get(key) : get(key);
    input.disabled = locked;
    input.addEventListener('change', () => { if (editable()) write(inverse ? !input.checked : input.checked); });
    const label = el('label', undefined, 'ed-check');
    label.append(switchUI ? switchTrack(input) : input, el('span', caption));
    return label;
  }
  function weekdays() {
    const dayFields = el('fieldset', undefined, 'advanced-wide advanced-days');
    dayFields.append(el('legend', 'Days'));
    const row = el('div', undefined, 'ed-days');
    for (const day of dayOrder) {
      const input = identify(el('input'), `days-${day}`);
      input.type = 'checkbox';
      input.checked = get('days')[day];
      input.disabled = locked;
      input.setAttribute('aria-label', daysOfWeek[day]);
      input.addEventListener('change', () => {
        if (!editable()) return;
        const next = get('days').slice();
        if (next[day] !== input.checked) {
          next[day] = input.checked;
          update({days: next});
        }
      });
      const label = el('label', undefined, 'ed-day');
      label.append(input, daysOfWeek[day].slice(0, 3));
      row.append(label);
    }
    dayFields.append(row);
    return dayFields;
  }

  const hosted = !!get('sitesURL');
  panel.append(group('matching', 'Advanced restriction', fields(
    text('setName', 'Restriction name', {placeholder: `Block Set ${set}`}),
    toggle('disable', 'Enable restriction', {inverse: true, switchUI: true}),
    text('sites', hosted ? 'Hosted list snapshot' : 'Website patterns and exceptions', {
      rows: 5, wide: true, readonly: hosted, read: key => get(key).trim().replace(/\s+/g, '\n'),
      transform: canonicalSites, placeholder: 'example.com\n+example.com/allowed\n~keyword_phrase',
      help: hosted ? `This read-only snapshot comes from ${get('sitesURL')}.` :
        'Enter one item per line. Use * or ** for wildcards, + for exceptions, > for referrers, ~ for keywords, # for ignored tokens, and FILE for local files. Separate words in keyword phrases with underscores.',
    }),
  )));
  const allDay = button('All day', () => {
    if (!editable()) return;
    timeRange.querySelector('input').value = '0000-2400';
    update({times: '0000-2400'}, inspections.get('times'));
  });
  allDay.id = id('all-day');
  allDay.disabled = locked;
  const timeRange = text('times', 'Blocking periods', {wide: true, action: allDay, placeholder: '0900-1230,1330-1700', help: 'Use HHMM-HHMM intervals. Leave blank for no scheduled blocking.'});
  panel.append(group('schedule', 'Schedule and allowance', fields(timeRange, weekdays(),
    text('limitMins', 'Allowance (minutes)', {inputMode: 'decimal', help: 'Leave blank for no time limit.'}),
    select('limitPeriod', 'Allowance period', periods),
    select('conjMode', 'Block when', [['or', 'Blocking period or exhausted allowance'], ['and', 'Blocking period and exhausted allowance']], {
      wide: true, read: () => get('conjMode') ? 'and' : 'or', write: value => update({conjMode: value === 'and'}),
    }),
    toggle('rollover', 'Roll over unused allowance'),
  )));

  const redirect = text('blockURL', 'Redirect URL', {wide: true, help: 'Use $U for the blocked URL, $S for the Classic block set number, or $K for the matched keyword.', placeholder: 'https://example.com/'});
  const customFilter = text('filterCustom', 'Custom CSS filter', {wide: true, placeholder: 'grayscale(50%)'});
  const filterOptions = fields(
    select('filterName', 'Filter preset', filters, {write: value => update({filterName: value}, refreshResponse)}),
    toggle('filterMute', 'Mute filtered tab'), customFilter,
  );
  const passwordInput = identify(el('input'), 'passwordSetSpec');
  passwordInput.type = 'password';
  passwordInput.autocomplete = 'new-password';
  passwordInput.disabled = locked;
  const passwordStatus = hint('');
  passwordStatus.setAttribute('role', 'status');
  const stagePassword = button('Set password', () => {
    if (!editable()) return;
    if (!passwordInput.value) {
      passwordStatus.textContent = 'Enter a new password.';
      passwordInput.focus();
      return;
    }
    const value = passwordInput.value;
    passwordInput.value = '';
    update({passwordSetSpec: value}, refreshPassword);
  });
  stagePassword.id = id('password-set');
  const removePassword = button('Clear password', () => {
    if (!editable()) return;
    passwordInput.value = '';
    update({passwordSetSpec: ''}, refreshPassword);
  });
  removePassword.id = id('password-remove');
  const passwordActions = el('div', undefined, 'advanced-actions');
  passwordActions.append(stagePassword, removePassword);
  const setPassword = el('div', undefined, 'advanced-password advanced-wide');
  if (!locked) setPassword.append(field('New restriction password', passwordInput, {help: 'Passwords use Classic storage and are not displayed after entry.'}), passwordActions);
  setPassword.append(passwordStatus);
  function refreshPassword() {
    const configured = !!get('passwordSetSpec');
    passwordStatus.textContent = configured ? 'A restriction password is set.' : 'No restriction password is set.';
    removePassword.disabled = !configured;
  }
  const passwordOptions = fields(select('passwordRequire', 'Password source', choices(['Restriction password', 'Override password', 'Shared access password']), {
    wide: true, write: value => update({passwordRequire: value}, refreshResponse),
  }), setPassword);
  const admission = fields(
    toggle('delayFirst', 'Require admission only on the first page', {refresh: refreshResponse}),
    select('delayFirstMode', 'Reuse admission for', choices(['This website', 'This restriction'])),
    text('delayAllowMins', 'Admission duration (minutes)', {inputMode: 'numeric', help: 'Leave blank for no admission time limit.'}),
  );
  const delayOptions = fields(
    text('delaySecs', 'Entry delay (seconds)', {inputMode: 'numeric'}),
    toggle('delayCancel', 'Cancel entry delay when the page loses focus'),
    toggle('delayAutoLoad', 'Open the page automatically after the delay'),
  );
  const savedBlockURL = get('blockURL');
  let redirectDraft = pageMode(savedBlockURL) === 'redirect' ? savedBlockURL : '';
  const redirectControl = redirect.querySelector('input');
  function changeResponse(mode) {
    const url = get('blockURL');
    if (responseMode(get) === 'redirect') redirectDraft = url;
    if (mode === 'close' || mode === 'filter') {
      const updates = mode === 'close' ? {closeTab: true} : {closeTab: false, applyFilter: true};
      if (url !== savedBlockURL && pageMode(url) === 'redirect' && !validRedirect(url)) updates.blockURL = savedBlockURL;
      update(updates, refreshResponse);
    } else {
      update({closeTab: false, applyFilter: false, blockURL: mode === 'redirect' ? redirectDraft :
        pageMode(url) === mode ? url : pageURLs[mode]}, refreshResponse);
    }
    redirectControl.value = get('blockURL');
  }
  function refreshResponse() {
    const mode = responseMode(get);
    redirect.hidden = mode !== 'redirect';
    filterOptions.hidden = mode !== 'filter';
    customFilter.hidden = get('filterName') !== 'custom';
    passwordOptions.hidden = mode !== 'password';
    setPassword.hidden = get('passwordRequire') !== '0';
    if (passwordOptions.hidden || setPassword.hidden) passwordInput.value = '';
    admission.hidden = mode !== 'delay' && mode !== 'password';
    admission.querySelector('select').disabled = locked || !get('delayFirst');
    delayOptions.hidden = mode !== 'delay';
    inspections.get('blockURL')();
    inspections.get('filterCustom')();
  }
  panel.append(group('response', 'Block response', fields(
    select('blockResponse', 'When blocked', responses, {read: () => responseMode(get), write: changeResponse, wide: true}), redirect,
    text('customMsg', 'Blocked page message', {wide: true, rows: 2}),
  ), filterOptions, passwordOptions, delayOptions, admission));
  refreshPassword();
  // Existing unusual imported values must stay editable, not be silently replaced.
  refreshResponse();

  const historyStatus = hint('');
  historyStatus.setAttribute('role', 'status');
  const browserAPI = globalThis.browser;
  let hasHistory = !!browserAPI?.history, requestingHistory = false;
  const grantHistory = button('Grant history permission', () => requestHistory(false));
  grantHistory.id = id('history-permission');
  const history = toggle('addHistory', 'Add blocked pages to browser history', {write: enable => {
    if (enable && !hasHistory) void requestHistory(true);
    else {
      historyStatus.textContent = '';
      update({addHistory: enable}, refreshHistory);
    }
  }});
  const historyInput = history.querySelector('input');
  function refreshHistory() {
    historyInput.checked = get('addHistory');
    historyInput.disabled = locked || requestingHistory;
    grantHistory.hidden = locked || hasHistory || !get('addHistory');
    grantHistory.disabled = requestingHistory;
  }
  async function requestHistory(enable) {
    if (!editable() || requestingHistory) return;
    requestingHistory = true;
    refreshHistory();
    historyStatus.textContent = 'Requesting browser history permission…';
    let granted, status;
    try {
      if (browserAPI?.permissions) granted = await browserAPI.permissions.request({permissions: ['history']});
      status = granted === undefined ? 'Browser history permission is unavailable.' :
        granted ? 'Browser history permission granted.' : 'Browser history permission denied.';
    } catch {
      status = 'Browser history permission is unavailable.';
    }
    requestingHistory = false;
    if (!panel.isConnected) return;
    historyStatus.textContent = status;
    if (granted) {
      hasHistory = true;
      if (enable) update({addHistory: true});
    }
    refreshHistory();
  }
  const historyControls = el('div', undefined, 'advanced-wide advanced-history');
  historyControls.append(history, grantHistory, historyStatus);
  refreshHistory();
  const overLock = toggle('allowOverLock', 'Allow temporary override during lockdown');
  const refreshOverride = () => { overLock.querySelector('input').disabled = locked || !get('allowOverride'); };
  panel.append(group('enforcement', 'Block timing and overrides', fields(
    toggle('activeBlock', 'Block open pages immediately'),
    text('minBlock', 'Minimum block duration (minutes)', {inputMode: 'numeric', help: 'Leave blank for no minimum.'}),
    text('reloadSecs', 'Retry interval (seconds)', {inputMode: 'numeric', help: 'Only the default blocked page retries automatically. Leave blank to disable retries.'}),
    historyControls,
    toggle('allowOverride', 'Allow temporary override', {refresh: refreshOverride}), overLock,
  )));
  refreshOverride();
  panel.append(group('timer', 'Countdown timer', fields(
    toggle('timerVisible', 'Show countdown on the page'), toggle('timerLabel', 'Include restriction name in countdown'),
    toggle('showTimer', 'Include this restriction in the toolbar badge'),
    select('timerSize', 'Timer size', choices(['Small', 'Medium', 'Large', 'Extra large'])),
    select('timerAnchor', 'Timer position', choices(['Top left', 'Top center', 'Top right', 'Middle left', 'Center', 'Middle right', 'Bottom left', 'Bottom center', 'Bottom right'])),
    text('timerOffsetX', 'Horizontal offset (px)', {inputMode: 'decimal', help: 'Positive moves right.'}),
    text('timerOffsetY', 'Vertical offset (px)', {inputMode: 'decimal', help: 'Positive moves down.'}),
  )));

  const advanced = el('details', undefined, 'advanced-extra');
  advanced.id = id('options');
  advanced.append(el('summary', 'Advanced options'),
    group('scope', 'Scope and time tracking', fields(
      select('incogMode', 'Browsing windows', choices(['Normal and private', 'Normal only', 'Private only'])),
      select('activeTabMode', 'Affected tabs', choices(['Active and inactive', 'Active only', 'Inactive only'])),
      toggle('countFocus', 'Count active-tab time only'), toggle('countAudio', 'Count time only while the tab plays audio'),
      toggle('countAllowed', 'Count time on targeted URLs with exceptions'),
      text('limitOffset', 'Allowance reset offset (hours)', {help: 'The offset applies to periods longer than 1 hour. Leave blank for no offset.'}),
    )),
    group('expressions', 'Matching details', fields(
      text('regexpBlock', 'Block regular expression', {wide: true, help: 'This expression replaces website patterns when set.'}),
      text('regexpAllow', 'Exception regular expression', {wide: true, help: 'This expression replaces URL exceptions when set.'}),
      text('regexpKeyword', 'Keyword regular expression', {wide: true, help: 'This expression replaces keyword patterns when set. Matching is case-insensitive and Unicode-aware.'}),
      toggle('allowRefers', 'Treat matching referrers as exceptions'), toggle('allowKeywords', 'Treat matching keywords as exceptions'),
      toggle('titleOnly', 'Check only the page title for keywords'), toggle('showKeyword', 'Show matched keyword on the blocked page'),
      toggle('ignoreHash', 'Ignore URL fragments except #!'),
      text('waitSecs', 'Delay before checking a loaded page (seconds)', {inputMode: 'numeric', help: 'Leave blank to check immediately.'}),
    )),
    group('locks', 'During blocking', fields(
      toggle('prevOpts', 'Prevent changes to this restriction'), toggle('prevGenOpts', 'Prevent changes to General settings'),
      toggle('prevAddons', 'Block about:addons'), toggle('prevSupport', 'Block about:support'),
      toggle('prevProfiles', 'Block about:profiles'), toggle('prevDebugging', 'Block about:debugging'),
      toggle('prevOverride', 'Allow temporary override for these Firefox pages'),
    )),
  );
  panel.append(advanced);
  root.append(panel);
}
