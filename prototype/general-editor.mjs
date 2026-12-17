import {element as el, button, switchTrack} from './controls.mjs';
import {generalValue, setGeneralOption} from './general-options.mjs';

const periods = [['', 'Unlimited'], ['3600', 'Hour'], ['86400', 'Day'], ['604800', 'Week']];
const accessModes = [
  ['0', 'None'], ['1', 'Shared access password'],
  ['2', 'Random 32-character code'], ['3', 'Random 64-character code'], ['4', 'Random 128-character code'],
  ['8', 'Predefined access code'], ['9', 'Override password'],
];

function identify(node, key) {
  node.id = `general-${key}`;
  node.dataset.editorKey = node.id;
  return node;
}

function section(root, key, title, help) {
  const card = el('section', undefined, 'card general-section');
  card.id = `general-${key}`;
  const heading = el('h2', title);
  heading.id = `${card.id}-title`;
  card.setAttribute('aria-labelledby', heading.id);
  card.append(heading);
  if (help) card.append(el('p', help, 'ed-hint'));
  root.append(card);
  return card;
}

export function renderGeneralEditor(root, {draft, effective, saved, overrideCount, readOnly, managedOptions, changed, openProtection, openSite, advanced}) {
  const managed = key => Object.hasOwn(managedOptions, key);
  const locked = key => readOnly || managed(key);
  const value = (key, config = draft) => managed(key) ? managedOptions[key] : generalValue(config, key);
  const write = (key, next) => {
    if (locked(key) || value(key) === next) return false;
    setGeneralOption(draft, key, next);
    return true;
  };
  function stage(key, next, update) {
    if (!write(key, next)) return;
    update?.();
    changed();
  }
  function control(tag, key, name = key) {
    const node = identify(el(tag), name);
    node.dataset.generalOption = key;
    node.disabled = locked(key);
    return node;
  }
  function field(key, title, input, help, presented = input) {
    const row = el('div', undefined, 'general-field');
    const copy = el('div', undefined, 'general-field-copy');
    const label = el('label', title);
    label.htmlFor = input.id;
    copy.append(label);
    if (help || managed(key)) {
      const hint = el('p', [help, managed(key) && 'Managed by an administrator.'].filter(Boolean).join(' '), 'ed-hint');
      hint.id = `${input.id}-help`;
      input.setAttribute('aria-describedby', hint.id);
      copy.append(hint);
    }
    row.append(copy, presented);
    return row;
  }
  function select(key, title, options, help, {name = key, selected = value(key), onChange = next => stage(key, next)} = {}) {
    const input = control('select', key, name);
    for (const [v, caption] of options) {
      const option = el('option', caption);
      option.value = v;
      input.append(option);
    }
    input.value = selected;
    input.addEventListener('change', () => onChange(input.value));
    const wrapper = el('span');
    wrapper.dataset.slot = 'native-select-wrapper';
    wrapper.append(input);
    return field(key, title, input, help, wrapper);
  }
  function toggle(key, title, help) {
    const input = control('input', key);
    input.type = 'checkbox';
    input.checked = value(key);
    input.addEventListener('change', () => stage(key, input.checked));
    return field(key, title, input, help, switchTrack(input));
  }
  function wholeNumber(key, title, help, {min = 0, optional = true} = {}) {
    const input = control('input', key);
    input.type = 'number';
    input.min = String(min);
    input.max = String(Number.MAX_SAFE_INTEGER);
    input.step = '1';
    input.value = value(key);
    input.required = !optional;
    if (optional) input.placeholder = 'Not set';
    const format = min < 0 ? /^-?\d+$/ : /^\d+$/;
    function update() {
      const next = input.value;
      const valid = input.validity.valid && (next === '' || format.test(next));
      if (valid) {
        input.removeAttribute('aria-invalid');
        stage(key, next);
      } else input.setAttribute('aria-invalid', 'true');
    }
    input.addEventListener('input', update);
    input.addEventListener('blur', () => {
      if (!input.hasAttribute('aria-invalid')) return;
      input.value = value(key);
      input.removeAttribute('aria-invalid');
    });
    return field(key, title, input, help);
  }
  function secret(key, title, kind, help, update) {
    const input = control('input', key);
    input.type = 'password';
    input.autocomplete = 'new-password';
    const status = el('p', undefined, 'ed-hint');
    status.setAttribute('aria-live', 'polite');
    const replace = identify(button('', () => {
      if (input.value) {
        const next = input.value;
        input.value = '';
        stage(key, next);
        refresh();
      } else status.textContent = `Enter a ${kind}.`;
      input.focus();
    }), `${key}-replace`);
    const clear = identify(button(`Clear ${kind}`, () => {
      input.value = '';
      stage(key, '', () => { refresh(); update?.(); });
      (row.hidden ? root.querySelector('#general-ora') : input)?.focus();
    }), `${key}-clear`);
    const actions = el('div', undefined, 'ed-actions');
    actions.append(replace, clear);
    const editor = el('div', undefined, 'general-credential');
    editor.append(input, actions, status);
    const row = field(key, title, input, help, editor);
    const refresh = () => {
      const configured = Boolean(value(key));
      replace.textContent = configured ? `Replace ${kind}` : `Set ${kind}`;
      replace.disabled = input.disabled;
      clear.disabled = input.disabled || !configured;
      status.textContent = configured ? `A ${kind} is set.` : `No ${kind} is set.`;
    };
    refresh();
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); replace.click(); }
    });
    return row;
  }

  if (advanced) {
    const presentation = section(root, 'block-pages', 'Blocked pages');
    const customStyle = control('textarea', 'customStyle');
    customStyle.rows = 4;
    customStyle.spellcheck = false;
    customStyle.value = value('customStyle');
    customStyle.addEventListener('input', () => stage('customStyle', customStyle.value));
    presentation.append(
      field('customStyle', 'Custom CSS', customStyle, 'Styles apply to built-in blocked, entry delay, and password pages.'),
      toggle('disableLink', 'Hide links to the blocked URL on built-in pages'),
    );

    const timing = section(root, 'compatibility', 'Clock and focus');
    timing.append(
      wholeNumber('clockOffset', 'Classic clock offset (minutes)', 'Enter a positive or negative offset. Leave blank for no offset.', {min: Number.MIN_SAFE_INTEGER}),
      wholeNumber('ignoreJumpSecs', 'Ignore time jumps over (seconds)', 'Leave blank to include time jumps in tracked usage.'),
      toggle('allFocused', 'Treat all browser windows as focused', 'For Classic restrictions, each window’s active tab counts as focused.'),
      toggle('useDocFocus', 'Require document focus on Android', 'The active tab counts only while its document has focus.'),
    );

    const performance = section(root, 'performance', 'Performance');
    performance.append(
      wholeNumber('processTabsSecs', 'Tab check interval (seconds)', 'The default is 1 second.', {min: 1, optional: false}),
      wholeNumber('saveSecs', 'Usage save interval (seconds)', 'The default is 10 seconds.', {min: 1, optional: false}),
      toggle('processActiveTabs', 'Check only active tabs for Classic restrictions'),
    );

    const support = section(root, 'support', 'Support and diagnostics');
    const diagnostics = identify(el('a', 'Open diagnostics'), 'diagnostics');
    diagnostics.href = '/diagnostics.html';
    support.append(
      toggle('allowLBWebsite', 'Exempt LeechBlock documentation from Classic blocking'),
      toggle('diagMode', 'Log diagnostics to the browser console'), diagnostics,
    );
    return;
  }

  const overrides = section(root, 'temporary-overrides', 'Temporary overrides', 'Rules must allow overrides. Overrides during lockdown require a separate rule setting.');
  const duration = wholeNumber('orm', 'Fixed duration (minutes)', undefined, {min: 1, optional: false});
  const durationInput = duration.querySelector('input');
  const durationMode = select('orm', 'Duration', [['ask', 'Prompt at activation'], ['fixed', 'Fixed duration']], undefined, {
    name: 'orm-mode', selected: value('orm') ? 'fixed' : 'ask',
    onChange: next => stage('orm', next === 'fixed' ? '5' : '', () => {
      duration.hidden = next === 'ask';
      durationInput.value = value('orm');
      durationInput.removeAttribute('aria-invalid');
    }),
  });
  duration.hidden = !value('orm');
  const count = wholeNumber('orln', 'Maximum overrides per period', 'Leave blank for no limit.', {min: 1});
  const countInput = count.querySelector('input');
  const periodValue = value('orlp');
  const periodChoices = periods.some(([v]) => v === periodValue) ? periods : [...periods, [periodValue, `Custom (${periodValue} s)`]];
  const quotaPeriod = select('orlp', 'Override limit period', periodChoices, undefined, {
    onChange: next => {
      if (!write('orlp', next)) return;
      count.hidden = next === '';
      if (next && !(Number(value('orln')) > 0) && write('orln', '1')) countInput.value = value('orln');
      changed();
    },
  });
  count.hidden = !periodValue;
  overrides.append(durationMode, duration, quotaPeriod, count);
  const quota = Number(value('orln', saved));
  let updateCount;
  if (quota > 0 && Number(value('orlp', saved)) > 0) {
    const remaining = identify(el('p', undefined, 'ed-hint'), 'override-remaining');
    remaining.setAttribute('role', 'status');
    updateCount = used => {
      remaining.textContent = `${Math.max(0, quota - used)}/${quota} overrides remaining (saved limit).`;
    };
    updateCount(overrideCount);
    overrides.append(remaining);
  }

  const accessPassword = el('div', undefined, 'general-conditional');
  const hasAccessPassword = Boolean(value('password'));
  accessPassword.append(el('p', hasAccessPassword
    ? 'The password in Protection → Advanced access is separate from the built-in settings password.'
    : 'Set a shared access password in Advanced access before saving.', 'ed-hint'));
  if (!hasAccessPassword) accessPassword.append(identify(button('Open Protection', openProtection), 'set-access-password'));
  const usesOverridePassword = effective.sites.some(site => site.classicPolicy?.passwordRequire === '1');
  const predefined = secret('orcode', 'Predefined access code', 'code', undefined, showAccessFields);
  const password = secret('orp', 'Override password', 'password',
    'Advanced restrictions can also require this password.', showAccessFields);
  function showAccessFields() {
    const mode = value('ora');
    accessPassword.hidden = mode !== '1';
    predefined.hidden = mode !== '8' && !value('orcode');
    password.hidden = mode !== '9' && !usesOverridePassword && !value('orp');
    for (const field of [predefined, password]) if (field.hidden) field.querySelector('input').value = '';
  }
  overrides.append(
    select('ora', 'Activation credential', accessModes, undefined, {onChange: next => stage('ora', next, showAccessFields)}),
    accessPassword, predefined, password,
    toggle('orc', 'Show confirmation after override activation'),
  );
  showAccessFields();

  const optedIn = el('div', undefined, 'general-rule-list');
  optedIn.id = 'general-override-rules';
  optedIn.append(el('h3', 'Rules that allow overrides'));
  const sites = new Map(effective.sites.map(site => [site.id, site]));
  const list = el('ul');
  for (const rule of effective.rules) {
    if (!rule.allowOverride) continue;
    const row = el('li');
    row.dataset.ruleId = rule.id;
    const id = encodeURIComponent(rule.id);
    const members = rule.members.map(siteId => sites.get(siteId)).filter(Boolean);
    if (members.length !== 1 || members[0].name !== rule.name) row.append(el('span', rule.name));
    for (const site of members) {
      const link = identify(button(site.name, () => openSite(site.id), 'ed-remove'), `override-site-${encodeURIComponent(site.id)}:${id}`);
      link.dataset.siteId = site.id;
      row.append(link);
    }
    if (!rule.enabled) row.append(el('span', 'Off', 'ed-hint'));
    list.append(row);
  }
  optedIn.append(list.childElementCount ? list : el('p', 'No rules allow overrides.', 'ed-hint'));
  overrides.append(optedIn);

  const timer = section(root, 'countdown', 'Countdown');
  timer.append(
    wholeNumber('timerMaxHours', 'Show in-page countdowns below (hours)', 'Leave blank or enter 0 for no threshold.'),
    toggle('timerBadge', 'Show countdown on the toolbar icon', 'Eligible countdowns appear with less than 10 min remaining.'),
  );

  const warnings = section(root, 'warnings', 'Warnings');
  warnings.append(
    wholeNumber('warnSecs', 'Default warning (seconds)', 'Leave blank or enter 0 for no default warning. Website settings take priority, including 0.'),
    toggle('warnImmediate', 'Warn only before immediate blocking', 'The default warning does not appear when blocking starts on the next page load.'),
  );

  const appearance = section(root, 'browser', 'Browser and appearance');
  appearance.append(
    toggle('contextMenu', 'Show LeechBlock in the browser context menu'),
    toggle('matchSubdomains', 'Match all subdomains by default', 'The www subdomain matches even when this is off. Website settings take priority.'),
    select('theme', 'Extension theme', [['', 'Default'], ['light', 'Light'], ['dark', 'Dark'], ['spruce', 'Spruce']]),
    select('clockTimeFormat', 'Clock format', [['0', 'Browser default'], ['1', '12-hour'], ['2', '24-hour']]),
  );

  const access = section(root, 'access', 'Settings access');
  access.append(identify(button('Open Protection', openProtection), 'open-protection'));
  return updateCount;
}
