import { simulate } from './simulation.mjs';
import {classicPagePassword} from './installed-rules.mjs';
import { allowanceText, refillText } from './refill.mjs';
import { scheduleLabel } from './schedule-labels.mjs';
import { exampleDate, exampleTime, scenarioFor, useSnapshot, detachSnapshot } from './preview-scenario.mjs';
import { usageSeed } from './sample.mjs';
import { passwordProofs } from './demo-credentials.mjs';

const clockFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'short', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const timelinePageSize = 50;
const activity = (site, focused, audio) => ({type: 'activity', site, focused, audio});
const advance = seconds => ({type: 'advance', seconds});
const open = (site, focused = true, audio = true, context = {}) => ({type: 'open', site, focused, audio, ...context});

// Classic admission proofs are scoped to the exact effective configurations
// examined by the form. A later settings projection cannot inherit them.
// The scenario holds no plaintext credential or reference to a policy.
const classicAdmissions = new WeakMap();
const visitActions = (actions, config) => actions.some(action=>classicAdmissions.has(action))
  ? actions.map(action=>classicAdmissions.has(action) ? {...action,classicVerifiedSites:classicAdmissions.get(action).get(config) ?? []} : action) : actions;

// Keep the page test inputs separate from the documents each version visits.
function tabActivity(actions) {
  const current = {focused: true, audio: true, private: false, url: '', title: '', text: '', referrer: ''};
  const keys = Object.keys(current);
  for (const action of actions) {
    if (action.type !== 'open' && action.type !== 'activity') continue;
    for (const key of keys) {
      if (action[key] !== undefined) current[key] = action[key];
    }
  }
  return current;
}

const excluded = site => site?.tabCount > 0 && site.matchedTabCount === 0;
const mainTab = site => site?.tabs?.find(tab => tab.id === 'main');
const responseLabels = {block: 'Block access', close: 'Close tab', redirect: 'Redirect', blank: 'Blank page', password: 'Password challenge', filter: 'Filter page'};
const filterLabels = {blur: 'Blur', grayscale: 'Grayscale', fade: 'Fade', invert: 'Invert', sepia: 'Sepia', custom: 'Custom', none: 'None'};
function filterLabel({filter, filterIntensity}) {
  const name = Object.hasOwn(filterLabels,filter) ? filterLabels[filter] : filter ?? 'Unknown';
  return filterIntensity === undefined ? name : `${name} (${filterIntensity}${filter === 'blur' ? 'px' : '%'})`;
}

// Preview only built-in filters. Never apply arbitrary CSS or load a resource
// from an imported setting in the extension's settings document.
function sampleFilter({filter, filterIntensity}) {
  const blur = /^blur \((1|2|4|8|16|32)px\)$/.exec(filter);
  const fade = /^fade \((80|90|100)%\)$/.exec(filter);
  if (blur || filter === 'blur') return `blur(${blur?.[1] ?? filterIntensity ?? 16}px)`;
  if (fade || filter === 'fade') return `opacity(${100 - (fade?.[1] ?? filterIntensity ?? 90)}%)`;
  if (filter === 'grayscale' || filter === 'invert' || filter === 'sepia') return `${filter}(${filterIntensity ?? 100}%)`;
  return 'none';
}

function warningText(warning, now, accountingOnly = false) {
  if (!warning || warning.time <= now) return null;
  if (accountingOnly) return `Advance warning: ${warning.ruleName} timer expires at ${clock(warning.time)}.`;
  const seconds = Math.ceil((warning.time - now) / 1000);
  return `Advance warning: ${warning.ruleName} blocks access in ${seconds} s (${clock(warning.time)}).`;
}

function accountingText({id, seconds}, config) {
  const name = config.sites.find(site => site.id === id)?.name ?? id;
  return `${name} · ${duration(seconds / 60)} left (usage tracking only).`;
}

function timerText(site, {time:now, sites, visit}, siteId, name) {
  const {overrideUntil} = visit;
  const messages = [];
  const selectedUntil = sites[siteId]?.lockdownUntil;
  if (selectedUntil > now) {
    const separate = visit.departure || visit.profiles.length !== 1 || visit.profiles[0] !== siteId;
    messages.push(`${separate ? `${name}: ` : ''}Lockdown active until ${clock(selectedUntil)}.`);
  }
  let otherUntil = 0;
  for (const id of visit.profiles) if (id !== siteId) otherUntil = Math.max(otherUntil, sites[id].lockdownUntil ?? 0);
  if (otherUntil > now) messages.push(`${visit.departure ? 'Destination' : 'Other matching'} lockdown active until ${clock(otherUntil)}.`);
  if (overrideUntil > now) messages.push(`Temporary override active until ${clock(overrideUntil)}.`);
  if (site?.overrideUntil > now && site.overrideUntil !== overrideUntil) {
    messages.push(`Website override active until ${clock(site.overrideUntil)}.`);
  }
  if (overrideUntil > now || site?.overrideUntil > now) {
    messages.push(site?.overrideApplied ? 'Only eligible restrictions are bypassed.' : 'No restriction bypassed on this page.');
  }
  return messages.join(' ');
}

function duration(minutes) {
  if (minutes == null) return 'No active time limit';
  if (minutes <= 0) return '0 min';
  const seconds = Math.floor(minutes * 60 + 1e-7);
  if (!seconds) return '<1 s';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return [mins && `${mins} min`, secs && `${secs} s`].filter(Boolean).join(' ');
}

function clock(time) {
  return clockFormat.format(new Date(time));
}

function recoveryText(rule) {
  const {earning, minimumSeconds, elapsedSeconds, atMinimum, awayBasis} = rule.recovery;
  if (rule.balance >= rule.capacity) return 'Allowance full.';
  if (!earning) return awayBasis === 'left'
    ? 'Break paused: leave all matching pages.'
    : 'Break paused: stop counted use in all matching tabs.';
  if (elapsedSeconds < minimumSeconds)
    return `Break: ${duration(elapsedSeconds / 60)} of ${duration(minimumSeconds / 60)} · ${duration(atMinimum)} available at the minimum.`;
  return 'Allowance increasing.';
}

function stateText(site) {
  switch (site.state) {
    case 'allowed':
      if (excluded(site)) return 'Access allowed · outside restriction scope';
      if (site.passwordGranted) return 'Access granted · password';
      if (site.overrideApplied) return 'Access granted · temporary override';
      return 'Access allowed';
    case 'blocked': return site.response?.action === 'filter' ? 'Access filtered' :
      site.response && site.response.action !== 'block' ? `Blocked · ${responseLabels[site.response.action]}` : 'Blocked';
    case 'click': return `Wait not started · ${Math.ceil(site.waitSeconds)} s`;
    case 'waiting': return `Waiting · ${Math.ceil(site.waitSeconds)} s remaining`;
    case 'continue': return site.gate === 'recovery' ? 'Ready to return' : 'Wait complete';
    case 'closed': return site.response?.action === 'close' ? 'Blocked · tab closed' : 'Tab closed';
    case 'departed': return site.departure.response.action === 'blank' ? 'Blank page' : 'Tab redirected';
    default: return site.state;
  }
}

const waitName = gate => gate === 'repeat' ? 'Repeat interruption' : gate === 'entry' ? 'Entry delay' : 'Wait';
const filterUnavailableText = 'Firefox cannot filter this address. The block page appears instead.';

function revisitText({revisitTime, retryTime, returnWait, manualFileReturn}, now) {
  let text = revisitTime == null ? 'No end predicted for the original page hard block.'
    : revisitTime <= now ? 'No hard block predicted on return now.'
    : `Original page hard block clears: ${clock(revisitTime)}.`;
  if (returnWait) {
    if (returnWait.seconds > 0) {
      const wait = `${waitName(returnWait.kind).toLowerCase()} (${Math.ceil(returnWait.seconds)} s)`;
      text += returnWait.autoStart ? ` Returning starts the ${wait}.` : ` After returning, select Start wait for the ${wait}.`;
      if (returnWait.requireFocus) text += ' Keep the tab focused during the wait.';
    } else if (!returnWait.autoStart) text += ' After returning, select Start wait.';
    if (returnWait.scheduleChangeTime != null) {
      text += ` Wait requirements change at ${clock(returnWait.scheduleChangeTime)}. Access may resume sooner.`;
      if (!returnWait.autoContinue) text += ' Select Continue if shown.';
    } else if (!returnWait.autoContinue) text += returnWait.seconds > 0 ? ' Select Continue after the wait.' : ' Select Continue to finish.';
  }
  if (manualFileReturn) text += ' Firefox cannot reopen local files automatically. Use Return to test access.';
  else if (retryTime != null) text += ` Automatic retry (custom block page): ${clock(retryTime)}.`;
  return text;
}

const openingTime = time => time == null ? 'no predicted opening' : clock(time);
const originalOpening = site => site.departure ? site.departure.revisitTime : site.state === 'blocked' ? site.nextTime : undefined;
const sameBalance = (a, b) => a === b || (a != null && b != null && Math.abs(a - b) < 1e-7);
const budgetApplies = (site, rule) => site.profiles.length > 0 && rule.active;
const limitingBudgets = site => site.budgets.filter(rule => budgetApplies(site,rule) && sameBalance(rule.balance, site.remainingMinutes));

function draftImpact(before, after, limiting) {
  if (!before) return ['New website in draft.'];
  const lines = [];
  if (stateText(before) !== stateText(after)) lines.push(`Access: ${stateText(before)} → ${stateText(after)}.`);
  if (before.departure && after.departure && before.departure.to !== after.departure.to)
    lines.push(`Redirect destination: ${before.departure.to} → ${after.departure.to}.`);
  if (before.departure || after.departure) {
    const oldTime = originalOpening(before), newTime = originalOpening(after);
    if (oldTime !== undefined && newTime !== undefined && oldTime !== newTime) {
      lines.push(`Original page hard block clears: ${openingTime(oldTime)} → ${openingTime(newTime)}.`);
    }
  }
  if (before.state === 'blocked' && after.state === 'blocked' && Boolean(before.departure) === Boolean(after.departure)) {
    const page = after.departure ? 'Destination' : 'Page';
    if (before.nextTime !== after.nextTime) lines.push(`${page} access: ${openingTime(before.nextTime)} → ${openingTime(after.nextTime)}.`);
    if (before.unfilteredTime !== after.unfilteredTime &&
        (before.unfilteredTime !== before.nextTime || after.unfilteredTime !== after.nextTime)) {
      lines.push(`Unfiltered ${after.departure ? 'destination access' : 'access'}: ${openingTime(before.unfilteredTime)} → ${openingTime(after.unfilteredTime)}.`);
    }
  }
  const active = new Map();
  for (const rule of before.budgets) if (budgetApplies(before,rule)) active.set(rule.id,rule);
  const accessChanges = lines.length;
  for (const rule of after.budgets) if (budgetApplies(after,rule)) {
    const old = active.get(rule.id);
    if (!old) lines.push(`${rule.name}: now applies with ${duration(rule.balance)} left.`);
    else if (!sameBalance(old.balance, rule.balance)) lines.push(`${rule.name}: ${duration(old.balance)} → ${duration(rule.balance)} left.`);
    active.delete(rule.id);
  }
  for (const rule of active.values()) lines.push(`${rule.name} no longer applies.`);
  if (!sameBalance(before.remainingMinutes, after.remainingMinutes)) {
    lines.push(`Allowance left: ${duration(before.remainingMinutes)} → ${duration(after.remainingMinutes)}.`);
  } else if (lines.length > accessChanges && limiting.length) {
    lines.push(`Allowance unchanged: ${duration(after.remainingMinutes)} (limited by ${limiting.map(rule => rule.name).join(' and ')}).`);
  }
  return lines;
}

function nextAccess(site) {
  if (site.state !== 'blocked') return null;
  const page = site.departure ? 'destination' : 'page';
  const target = site.departure ? ' to the destination' : '';
  if (site.nextTime == null) return `No ${page} opening predicted under these conditions.`;
  if (site.nextTime === site.unfilteredTime) return `Earliest access${target}: ${clock(site.nextTime)} (other restrictions may apply).`;
  const pageAccess = site.response?.action === 'filter' ? `If Firefox can apply the filter, the ${page} is accessible now.`
    : `Earliest access${target}: ${clock(site.nextTime)} if Firefox can apply the filter.`;
  const unfiltered = site.unfilteredTime == null ? `No unfiltered access${target} predicted.`
    : `Earliest unfiltered access${target}: ${clock(site.unfilteredTime)} (other restrictions may apply).`;
  return `${pageAccess} ${unfiltered}`;
}

function zeroAllowanceText(site, row, config) {
  if (site.passwordGranted || site.overrideApplied) return 'The access grant permits this visit without remaining allowance.';
  const limiting = limitingBudgets(site);
  for (const budget of limiting) {
    const rule = config.rules.find(rule => rule.id === budget.id);
    const policy = rule.classicPolicy;
    if (!policy) continue;
    const profile = row.sites[rule.members[0]];
    // The Classic rule can bind for settings protection even when it does not
    // interrupt this document. Use the replayed tab, not just the policy.
    if (!profile.protectionBindings.some(binding => binding.id === budget.id)) continue;
    const tab = mainTab(profile);
    if (tab.admitted) return 'Completing the wait grants access without remaining allowance.';
    if (tab.checkAt != null) return 'The post-load grace period delays the blocking check.';
    if (!policy.activeBlock) return 'This limit is checked only on navigation.';
    if (policy.general.processActiveTabs && !(tab.browserActive ?? tab.active ?? tab.focused))
      return 'This limit is checked only on the active tab.';
  }
  if (limiting.some(rule => rule.method === 'rolling' && rule.spent === rule.capacity && rule.nextTime === row.time))
    return 'Earlier use is expiring from the rolling limit.';
  return null;
}

function limitText(site) {
  if (site.state === 'closed' && site.response?.action !== 'close') return null;
  if (site.bindings.length) {
    const label = site.state === 'closed' ? 'Would block on return' : site.response?.action === 'filter' ? 'Filtering now'
      : site.bindings.some(rule => rule.filterOnly) ? 'Active restrictions' : 'Blocking now';
    return `${label}: ${[...new Set(site.bindings.map(rule => rule.name))].join(' · ')}`;
  }
  if (site.overrideApplied || site.passwordGranted || site.remainingMinutes == null) return null;
  const limiting = limitingBudgets(site);
  return limiting.length ? `Limiting ${limiting.length === 1 ? 'rule' : 'rules'}: ${limiting.map(rule => rule.name).join(' · ')}` : null;
}

// The simulation records boundary events for replay. Use familiar settings
// language rather than exposing its internal accounting terms in the timeline.
const eventLabels = {
  'schedule boundary':'schedule starts or ends', 'allowance boundary':'time available changes',
  'wait elapsed':'wait ends', 'fixed reset':'allowance resets',
  'first-use period expired':'allowance period ends', 'seed debit released':'assumed prior use no longer counts', 'hard block':'access blocked',
};
function eventText(label) {
  return label.replace(/^Starting snapshot$/, 'Before the visit')
    .replace(/: (schedule boundary|allowance boundary|wait elapsed|fixed reset|first-use period expired|seed debit released|hard block)(?= · |$)/g, (_, event) => `: ${eventLabels[event]}`)
    .replace(/(: [^·]+) threshold(?= · |$)/g, '$1 — interruption due')
    .replace(/: grant (\d+(?:\.\d+)? min)(?= · |$)/g, ': $1 added')
    .replace(/^(Advance \d+(?:\.\d+)?)s$/, '$1 s');
}

function canonicalActions(site) {
  const click = () => ({type: 'click', site});
  const sixtySeconds = () => advance(60);
  return [
    open(site), click(), sixtySeconds(),
    advance(8 * 60), activity(site, true, false), advance(10 * 60), activity(site, true, true), advance(15 * 60),
    advance(5 * 60), click(), sixtySeconds(),
    advance(15 * 60), click(), sixtySeconds(), advance(2 * 60),
  ];
}

// The replay records each profile independently, but the simulated browser
// tab is shared by all matching profiles. Show the combined visit rather
// than the selected profile's allowance or state in isolation.
function visitResult(row, siteId) {
  if (!row) return null;
  const selected = row.sites[siteId];
  const {id, state, nextTime, unfilteredTime, gate, waitSeconds, passwordSites, departure, tabOpen, url, canReturn} = row.visit;
  const profiles = row.visit.profiles.filter(profileId => !mainTab(row.sites[profileId])?.countOnly);
  const accounting = [];
  for (const view of Object.values(row.sites)) {
    if (view.legacySet == null) continue;
    const tab = mainTab(view);
    if (tab?.timerSeconds == null || tab.matched && !tab.countOnly) continue;
    accounting.push({id:view.id,seconds:tab.timerSeconds,warning:tab.warning,budgetId:view.budgets[0]?.id});
  }
  const context = {departure, tabOpen, url, canReturn, accounting};
  if (!profiles.length) {
    const view = selected ?? row.sites[id];
    return view && {...view,...context,state,profiles,response:row.visit.response,bindings:[],remainingMinutes:null,
      gate,waitSeconds,matchedTabCount:0,warning:null,passwordAvailable:false,passwordSites,passwordGranted:false,overrideApplied:false};
  }
  const matches = profiles.map(id => row.sites[id]);
  const primary = profiles.includes(id) ? row.sites[id] : matches[0], tab = mainTab(primary);
  const blocked = matches.filter(site => mainTab(site)?.state === 'blocked' || state === 'closed' && site.id === id);
  const budgets = [...new Map(matches.flatMap(site=>site.budgets.map(rule=>[rule.id,rule]))).values()];
  const bindings = new Map();
  for (const site of blocked) {
    const filterOnly = site.blockAction === 'filter' && !row.visit.filterUnavailable;
    for (const rule of site.bindings) {
      const id = rule.id === 'lockdown' ? `${site.id}:lockdown` : rule.id;
      bindings.set(`${filterOnly}:${id}`,filterOnly ? {...rule,filterOnly} : rule);
    }
  }
  const balances = matches.map(site=>site.remainingMinutes).filter(value=>value!=null);
  const warnings = matches.map(site=>site.legacySet == null ? site.warning : mainTab(site)?.warning).filter(Boolean);
  return {...primary, ...context, state, response:row.visit.response,
    tabs:selected?.tabs ?? primary.tabs,
    tabCount:state === 'closed' ? 0 : Math.max(...matches.map(site=>site.tabCount)),
    matchedTabCount:Math.max(...matches.map(site=>site.matchedTabCount)),
    focused:tab?.focused ?? primary.focused,
    gate, waitSeconds,
    overrideUntil:Math.max(...matches.map(site=>site.overrideUntil ?? 0)),
    countedMinutes:Math.max(...matches.map(site=>site.countedMinutes)),
    remainingMinutes:balances.length?Math.min(...balances):null,budgets,bindings:[...bindings.values()],
    nextTime, unfilteredTime,
    warning:warnings.reduce((first,warning)=>!first || warning.time<first.time?warning:first,null),
    passwordAvailable:passwordSites.length > 0,
    passwordSites,
    passwordGranted:matches.some(site=>mainTab(site)?.passwordGranted ?? site.passwordGranted),
    overrideApplied:matches.some(site=>site.overrideApplied),
    profiles};
}

const profileNames = (site, config) => site?.profiles?.map(id=>config.sites.find(candidate=>candidate.id===id)?.name ?? id) ?? [];
const previewRules = (config, site, siteId) => {
  const members = new Set([siteId,...(site?.profiles ?? []),...(site?.accounting.map(entry=>entry.id) ?? [])]);
  return config.rules.filter(rule=>rule.members.some(id=>members.has(id)));
};


export function renderPreview(root, {draft, saved, siteId, snapshot, live = false, refreshSnapshot, draftSyntheticSites = [], savedSyntheticSites = []}) {
  const doc = root.ownerDocument;
  const scenario = scenarioFor(siteId, saved, {live,snapshot});
  const draftSite = draft.sites.find(site => site.id === siteId);
  const savedSite = saved.sites.find(site => site.id === siteId);
  const name = draftSite.name;
  const snapshotMode=live && scenario.preset==='snapshot';
  const args = {start: snapshotMode ? snapshot.capturedAt : `${scenario.date}T${scenario.time}`, seeds: scenario.seeds, visitSite:siteId};
  const projection = snapshotMode && snapshot.projection;
  const draftCheckpoint = snapshotMode && (projection?.checkpoint ?? snapshot.checkpoint);
  const tab = tabActivity(scenario.actions);
  const currentRun = simulate(draft, {...args,actions:visitActions(scenario.actions,draft),syntheticSites:draftSyntheticSites,...(draftCheckpoint && {checkpoint:draftCheckpoint})});
  const savedRun = savedSite || tab.url ? simulate(saved, {...args,actions:visitActions(scenario.actions,saved),syntheticSites:savedSyntheticSites,...(snapshotMode && snapshot.checkpoint && {checkpoint:snapshot.checkpoint})}) : null;
  const draftRow = currentRun.timeline.at(-1), savedRow = savedRun?.timeline.at(-1);
  const current = visitResult(draftRow,siteId);
  const previous = visitResult(savedRow,siteId);
  const draftTimers = timerText(current, draftRow, siteId, name);
  const savedTimers = savedRow ? timerText(previous, savedRow, siteId, savedSite?.name ?? name) : '';

  function el(tag, cls, text) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function refresh(change) {
    const key = doc.activeElement?.dataset.previewControl;
    for (const details of root.querySelectorAll('[data-preview-detail]')) {
      scenario.details ??= {};
      scenario.details[details.dataset.previewDetail] = details.open;
    }
    change();
    renderPreview(root, {draft, saved, siteId, snapshot, live, refreshSnapshot,draftSyntheticSites,savedSyntheticSites});
    if (key) {
      const control = [...root.querySelectorAll('[data-preview-control]')]
        .find(node => node.dataset.previewControl === key && !node.disabled);
      (control || root.querySelector('.preview-gate-title'))?.focus();
    }
  }
  function button(text, key, fn, {primary = false, disabled = false, pressed} = {}) {
    const result = el('button', primary ? 'primary' : '', text);
    result.type = 'button';
    result.disabled = disabled;
    if (pressed != null) result.setAttribute('aria-pressed', String(pressed));
    result.dataset.previewControl = key;
    result.addEventListener('click', () => refresh(fn));
    return result;
  }
  function add(...actions) {
    scenario.actions.push(...actions);
  }
  function section(title) {
    const result = el('section', 'card stack preview-panel');
    result.append(el('h3', '', title));
    return result;
  }
  function disclosure(title, key, description) {
    const node = el('details', 'preview-disclosure');
    node.dataset.previewDetail = key;
    node.open = !!scenario.details?.[key];
    node.addEventListener('toggle', () => {
      if (!root.contains(node)) return;
      scenario.details ??= {};
      scenario.details[key] = node.open;
    });
    const body = el('div', 'stack preview-detail-body');
    node.append(el('summary', '', title), body);
    if (description) body.append(el('p', 'setting-help', description));
    return {node, body};
  }
  function field(labelText, key, type, value, properties, onChange) {
    const label = el('label', 'preview-field');
    label.append(el('span', '', labelText));
    const input = el('input');
    Object.assign(input, {type, value: String(value), required: true, ...properties});
    input.dataset.previewControl = key;
    label.append(input);
    if (onChange) input.addEventListener('change', () => {
      if (input.reportValidity()) refresh(() => onChange(input));
    });
    return {label, input};
  }
  function timeNode(time) {
    const node = el('time', '', clock(time));
    node.dateTime = new Date(time).toISOString();
    return node;
  }
  function accountingDetails(container, site, now, config) {
    for (const entry of site.accounting) {
      container.append(el('p', 'preview-accounting', accountingText(entry,config)));
      const warning = warningText(entry.warning,now,true);
      if (warning) container.append(el('p', 'preview-warning', warning));
    }
  }
  function budgetCard(rule, now, config, site) {
    const item = el('li', 'preview-budget');
    const line = el('div', 'preview-budget-head');
    const status = !rule.enabled ? 'Off' :
      site.accounting.some(entry=>entry.budgetId === rule.id) ? 'Usage tracking only' :
      !site.profiles.length ? site.tabOpen ? 'Outside page or tab scope' : 'No open page' : rule.active ? 'Applies now' : 'Outside schedule';
    line.append(el('strong', '', rule.name), el('span', 'muted', status));
    item.append(line);
    const configured = config.rules.find(candidate => candidate.id === rule.id);
    const classic=!!configured.classicPolicy;
    const allowance=classic ? `${duration(configured.amount)} per ${duration(configured.period)}` : allowanceText(configured);
    const resetAfterBreak = configured.method === 'break';
    const refill = `${configured.method === 'fixed' || resetAfterBreak ? 'Reset' : 'Time returns'}: ${classic ? `Every ${duration(configured.period)} (Classic alignment${configured.offset ? `, offset ${duration(configured.offset)}` : ''})${configured.rollover?' · Unused time carries over':''}` : refillText(configured)}`;
    item.append(el('p', '', `${duration(rule.balance)} left · ${['regen','scheduled'].includes(rule.method) ? `${duration(rule.spent)} below maximum` : `${duration(rule.spent)} used`}`),
      el('p', 'muted', `${allowance} · ${refill}`),
      el('p', 'muted', `${configured.combine === 'and' || configured.combine === 'or' ? 'Block schedule' : 'Applies'}: ${scheduleLabel(configured.schedule)}`));
    if (configured.shared || configured.members.length > 1) {
      const names = configured.members.map(id => config.sites.find(site => site.id === id)?.name ?? id);
      item.append(el('p', 'muted', `Shared allowance: ${names.join(', ')}`));
    }
    if (rule.enabled) {
      if (rule.recovery) item.append(el('p', 'muted', recoveryText(rule)));
      const future = [];
      if (rule.nextTime != null && !rule.nextGrant) {
        const next = rule.method === 'fixed' || rule.method === 'anchored' || resetAfterBreak ? 'Next reset' : 'More time available';
        future.push(rule.nextTime <= now ? resetAfterBreak ? 'Allowance resets now' : 'Time is returning now' : `${next}: ${clock(rule.nextTime)}`);
      }
      if (!resetAfterBreak && rule.nextFiveTime != null && rule.nextFiveTime > now) future.push(`5 min available: ${clock(rule.nextFiveTime)}`);
      if (!resetAfterBreak && rule.nextFullTime != null && rule.nextFullTime > now) future.push(`Full allowance available: ${clock(rule.nextFullTime)}`);
      if (future.length) item.append(el('p', 'muted', future.join(' · ')));
      if (rule.nextGrant) {
        const grant = rule.nextGrant;
        item.append(el('p', 'muted', `Next addition: ${duration(grant.amount)} at ${clock(grant.time)} · ${duration(grant.balance)} left if unused until then`));
      }
    }
    if (rule.seedNote) {
      const release = rule.assumedDebitUntil == null ? '' : ` Assumed prior use counts until ${clock(rule.assumedDebitUntil)}.`;
      item.append(el('p', 'muted', `${rule.seedNote}${release}`));
    }
    return item;
  }
  function resultCard(title, site, row, config, timers) {
    const card = el('section', 'card stack preview-result');
    card.append(el('h3', '', title));
    if (!site) {
      card.append(el('p', 'muted', tab.url ? 'No match in saved settings.' : 'Website not in saved settings.'));
      if (timers) card.append(el('p', 'preview-binding', timers));
      return card;
    }
    const now = row.time;
    card.append(el('span', `preview-state preview-state-${site.state}`, stateText(site)));
    if (site.remainingMinutes != null)
      card.append(el('div', 'preview-amount', duration(site.remainingMinutes)), el('p', 'muted', 'Allowance left'));
    else if (!site.accounting.length) card.append(el('div', 'preview-amount', duration(null)));
    accountingDetails(card,site,now,config);
    if (site.state === 'allowed' && site.remainingMinutes === 0) {
      const explanation = zeroAllowanceText(site,row,config);
      if (explanation) card.append(el('p', 'muted', explanation));
    }
    const limit = site.state === 'blocked' ? null : limitText(site);
    if (limit) card.append(el('strong', 'preview-reason', limit));
    const contextTab = mainTab(site);
    if (contextTab && !contextTab.matched && contextTab.excludedReason)
      card.append(el('p', 'preview-binding', `Excluded from selection: ${contextTab.excludedReason}`));
    const profiles = profileNames(site,config);
    if (profiles.length>1 || profiles.length && !site.profiles.includes(siteId)) card.append(el('p', 'preview-binding', `Matches: ${profiles.join(' · ')}`));
    if (timers) card.append(el('p', 'preview-binding', timers));
    const warning = warningText(site.warning, now);
    if (warning) card.append(el('p', 'preview-warning', warning));
    if (site.departure) departureDetails(card,site.departure,now);
    if (site.response?.action === 'filter')
      card.append(el('p', 'preview-binding', `Filter: ${filterLabel(site.response)} · ${site.response.muted ? 'Audio muted' : 'Audio not muted'}`));
    else if (site.response?.muted) card.append(el('p', 'preview-binding', 'Audio muted.'));
    if (site.response?.filterUnavailable) card.append(el('p', 'preview-binding', filterUnavailableText));
    for (const reason of site.bindings) {
      const end = reason.nextTime == null ? reason.filterOnly ? 'No predicted filter end' : 'No predicted opening' :
        `${reason.filterOnly ? 'Earliest filter end' : 'Earliest opening'}: ${clock(reason.nextTime)}`;
      card.append(el('p', 'preview-binding', `${reason.name} — ${end}`));
    }
    const access = nextAccess(site);
    if (access) card.append(el('p', '', access));
    if (site.budgets.length) {
      const list = el('ul', 'preview-budgets');
      for (const rule of site.budgets) list.append(budgetCard(rule, now, config, site));
      card.append(list);
    }
    return card;
  }

  function departureDetails(container, departure, now) {
    if (departure.response.action !== 'blank')
      container.append(el('p', '', `Redirect destination: ${departure.to}`));
    container.append(el('p', '', revisitText(departure,now)));
  }

  const page = el('div', 'preview-page stack');
  const picker = el('div', 'preview-scenario-bar');
  const comparison = el('div', 'preview-comparison');
  comparison.append(resultCard('Saved rules', previous, savedRow, saved, savedTimers), resultCard('Draft rules', current, draftRow, draft, draftTimers));
  const assumptions=el('details','context-note');
  assumptions.append(el('summary','','Assumptions'),
    el('p','','Both versions replay the same visit. Time left reflects allowances only, not waits or scheduled blocks. Predictions assume no further counted use and unchanged tab activity.'),
    el('p','','Preview does not save visits to History or change real usage, tabs, settings, or editing windows.'));
  if(snapshotMode) assumptions.append(el('p','','Starting balances and pending interruptions come from saved usage.'));
  else if(!live) assumptions.append(el('p','','Editing locks use saved rules and the editing clock within the visit’s starting week. Before the visit, a matching page is assumed. After the visit, the last tab activity is reused.'));
  if (projection?.notices) for (const notice of projection.notices) assumptions.append(el('p','preview-warning',notice));
  const breakdown = disclosure('Rule comparison', 'rule-details');
  breakdown.body.append(comparison, assumptions);

  const interaction = section('Visit controls');
  const gate = el('section', `preview-gate preview-gate-${current.state} stack`);
  let gateHeading = `${name}: ${stateText(current)}`, gateMessage;
  if (current.state === 'continue' && current.gate === 'recovery') {
    gateMessage = 'Allowance recovery can continue until the visit resumes.';
  } else if (current.state === 'click' || current.state === 'waiting' || current.state === 'continue') {
    const wait = waitName(current.gate);
    gateHeading = current.state === 'continue' ? `${wait} complete`
      : `${wait}: ${Math.ceil(current.waitSeconds)} s${current.state === 'waiting' ? ' remaining' : ''}`;
    gateMessage = current.state === 'waiting' ? 'Waiting does not use allowance.'
      : !current.focused && current.state === 'click' ? 'If focus is required, focus the tab to start the wait.' : null;
  } else if (current.state === 'blocked') {
    const action = current.response?.action ?? 'block';
    const reasons = current.bindings.filter(rule => Boolean(rule.filterOnly) === (action === 'filter'));
    gateHeading = `${current.departure ? 'The destination' : name} is ${action === 'filter' ? 'filtered' : 'blocked'}${reasons.length ? ` by ${reasons.map(rule => rule.name).join(' and ')}` : ''}.`;
    if (current.response?.filterUnavailable) gateMessage = filterUnavailableText;
    else if (action === 'password' && !current.passwordAvailable)
      gateMessage = 'Password access is unavailable because of a firm restriction, lockdown, or missing password configuration.';
  } else if (current.state === 'closed') {
    if (current.response?.action === 'close' && current.bindings.length)
      gateHeading += ` by ${current.bindings.map(rule => rule.name).join(' and ')}`;
    else if (current.response?.action !== 'close') gateMessage = 'Time away does not complete an unstarted wait.';
  } else if (!current.departure && excluded(current)) {
    const reason = mainTab(current)?.excludedReason;
    if (reason) gateMessage = `Excluded from selection: ${reason}`;
  }
  const gateTitle = el('h2', 'preview-gate-title', gateHeading);
  gateTitle.tabIndex = -1;
  gate.append(gateTitle);
  if (gateMessage) gate.append(el('p', '', gateMessage));
  const access = nextAccess(current);
  if (access) gate.append(el('p', '', access));
  if (current.state === 'blocked' && ['block','password'].includes(current.response?.action)) {
    if (current.response.customMsg) gate.append(el('p', 'preview-custom-message', current.response.customMsg));
    if (current.response.reloadSecs > 0) gate.append(el('p', 'muted', `Firefox retries after ${current.response.reloadSecs} s without bypassing rules.`));
  }
  if (current.state === 'blocked' || current.gate === 'recovery') {
    const bindingIds = new Set(current.bindings.filter(rule => !rule.filterOnly).map(rule => rule.id));
    for (const rule of current.budgets) if (rule.enabled && rule.recovery &&
      (bindingIds.has(rule.id) || current.gate === 'recovery' && rule.active))
      gate.append(el('p', 'preview-binding', `${rule.name} — ${recoveryText(rule)}`));
  }
  if (current.departure) departureDetails(gate,current.departure,currentRun.end);
  else if (tab.url || tab.private)
    gate.append(el('p', 'muted preview-context', `${tab.private ? 'Private tab' : 'Normal tab'} · ${current.url || tab.url || 'Synthetic page (matching assumed)'}`));
  else gate.append(el('p', 'muted preview-context', 'Synthetic page (matching assumed)'));
  const profiles = profileNames(current,draft);
  if(profiles.length>1 || profiles.length && !current.profiles.includes(siteId)) gate.append(el('p','preview-binding',`Matches: ${profiles.join(' · ')}`));
  const gateWarning = warningText(current.warning, currentRun.end);
  if (gateWarning) gate.append(el('p', 'preview-warning', gateWarning));
  if (draftTimers) gate.append(el('p', 'preview-binding', draftTimers));
  if (current.response?.action === 'filter') {
    const sample = el('div', 'preview-surface');
    const filter = current.response.filter;
    const filtered = el('div', 'preview-sample');
    filtered.style.filter = sampleFilter(current.response);
    filtered.setAttribute('aria-hidden', 'true');
    filtered.append(el('div', 'preview-sample-picture'), el('div', 'preview-sample-heading', 'Sample page'), el('div', 'preview-sample-line'), el('div', 'preview-sample-line preview-sample-line-short'));
    sample.append(filtered, el('p', 'muted', filter==='custom' ? 'Preview does not apply custom CSS.' : `Filter sample: ${filterLabel(current.response)}`));
    gate.append(sample);
  } else if (current.response?.action === 'blank') {
    const blank = el('div', 'preview-blank');
    blank.setAttribute('role', 'img');
    blank.setAttribute('aria-label', 'Simulated blank page');
    gate.append(blank);
  }
  if (current.response?.muted) gate.append(el('p', 'muted', 'Audio muted.'));
  const gates = el('div', 'preview-controls');
  const choose = state => current.state === state ? current : previous?.state === state ? previous : null;
  const click = choose('click');
  if (click) gates.append(button(`Start wait${click !== current ? ' (saved)' : ''}`, 'start-wait', () => add({type: 'click', site: siteId}), {primary: true}));
  const waiting = choose('waiting');
  if (waiting) gates.append(button(`Finish wait · advance ${Math.ceil(waiting.waitSeconds)} s${waiting !== current ? ' (saved)' : ''}`, 'finish-wait', () => add(advance(Math.ceil(waiting.waitSeconds))), {primary: true}));
  const toContinue = choose('continue');
  if (toContinue) gates.append(button(`Continue to ${toContinue.departure ? 'the destination' : name}${toContinue !== current ? ' (saved)' : ''}`, 'continue', () => add({type: 'continue', site: siteId}), {primary: true}));
  const returning = current.canReturn ? current : previous?.canReturn ? previous : null;
  if (returning) gates.append(button(`Return to ${returning.departure?.from ? 'previous page' : name}${returning !== current ? ' (saved)' : ''}`,
    'return', () => add({type:'return',site:siteId}), {primary: true}));
  if (gates.childElementCount) gate.append(gates);
  if (current.passwordAvailable || previous?.passwordAvailable) {
    const form = el('form', 'preview-controls preview-custom-step');
    const samplePassword = field(live?'Website password':'Sample password', 'sample-password', 'password', '', {autocomplete: 'off'});
    const submit = el('button', 'primary', `Submit password${!current.passwordAvailable ? ' (saved)' : ''}`);
    submit.type = 'submit';
    submit.dataset.previewControl = 'password-submit';
    const status = el('p', 'setting-help');
    status.setAttribute('role', 'status');
    form.append(samplePassword.label, submit, status);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!samplePassword.input.reportValidity()) return;
      const typed = samplePassword.input.value;
      samplePassword.input.value = '';
      submit.disabled = true;
      try {
        const verifiers = [], authorized = new WeakMap();
        let classicAccepted = false;
        for (const [result,config] of [[previous,saved],[current,draft]]) {
          const verified = [];
          for (const site of config.sites) {
            if (!result?.passwordAvailable || !(result.passwordSites ?? [result.id]).includes(site.id)) continue;
            if (!site.classicPolicy) verifiers.push(site.blockPassword);
            else if (typed===classicPagePassword(site.classicPolicy)) verified.push(site.id);
          }
          authorized.set(config,verified);
          classicAccepted ||= verified.length>0;
        }
        const proofs = await passwordProofs(typed,verifiers);
        if (!root.contains(form)) return;
        if (proofs.length || classicAccepted) refresh(() => {
          const action={type:'password',site:siteId,proofs};
          if(classicAccepted) classicAdmissions.set(action,authorized);
          add(action);
        });
        else status.textContent = 'Neither version accepted the password.';
      } catch {
        status.textContent = 'Password check failed. Try again.';
      } finally {
        submit.disabled = false;
      }
    });
    gate.append(form, el('p', 'setting-help', live ? 'A password grants access only in Preview and only for eligible rules. It does not unlock editing.' :
      'Use a sample password only. Only rules that allow password access can be bypassed.'));
  }
  if ([click, waiting, toContinue, returning].some(site => site && site !== current)) {
    gate.append(el('p', 'muted', 'Actions marked (saved) replay in both versions without bypassing draft restrictions.'));
  }
  const limiting = limitingBudgets(current);
  const impact = draftImpact(previous, current, limiting);
  const balance = el('div', 'preview-balance');
  if (current.remainingMinutes != null) {
    balance.append(el('h3', '', `Allowance left: ${duration(current.remainingMinutes)}`));
    if (['click','waiting','continue'].includes(current.state) && current.gate !== 'recovery')
      balance.append(el('p', 'muted', 'The allowance may change before access resumes.'));
    if (limiting.length && !impact.length) {
      const names = limiting.map(rule => rule.name).join(' and ');
      const other = current.budgets.reduce((next, rule) => rule.active && !sameBalance(rule.balance, current.remainingMinutes) && (!next || rule.balance < next.balance) ? rule : next, null);
      const why = `${limiting.length > 1 ? 'Tied limits' : 'Limiting rule'}: ${names}.`;
      balance.append(el('p', 'muted', other ? `${why} ${other.name}: ${duration(other.balance)} left.` : why));
    }
  } else if (!current.accounting.length && !excluded(current) && current.tabOpen) balance.append(el('p', '', 'No active time limit.'));
  accountingDetails(balance,current,currentRun.end,draft);
  if (impact.length) {
    const delta = el('div', 'preview-impact');
    delta.append(el('h3', '', 'Draft changes'), ...impact.map(text => el('p', '', text)));
    balance.append(delta);
  }
  if (balance.childElementCount) gate.append(balance);
  page.append(gate, picker, breakdown.node);
  const playback = el('div', 'preview-controls');
  playback.append(button('Restart visit', 'reset-steps', () => { scenario.actions = [open(siteId)]; }));
  if (scenario.preset === 'canonical-fresh') {
    playback.append(button('Replay interruption example', 'canonical-run', () => { scenario.actions = canonicalActions(siteId); }));
  }
  if (current.tabOpen || previous?.tabOpen) playback.append(button(`Close tab${!current.tabOpen ? ' (saved)' : ''}`, 'close', () => add({type: 'close', site: siteId})));
  interaction.append(playback);

  const activityLabel = 'Tab activity';
  const basis = draftSite.basis;
  const basisText = {open: 'while the page is open', focused: 'while the tab is focused', audio: 'while audio plays, including in the background', 'focused-audio': 'while the tab is focused and audio plays'};
  interaction.append(el('h4', '', activityLabel), el('p', 'setting-help', `The selection counts time ${basisText[basis]}. Other matches may count time differently.`));
  const toggle = el('div', 'preview-controls');
  toggle.setAttribute('role', 'group');
  toggle.setAttribute('aria-label', activityLabel);
  const activityTab = current.tabOpen ? mainTab(current) ?? tab : mainTab(previous) ?? tab;
  for (const [label, key, focused, audio] of [
    ['Focused, audio playing', 'active-audio', true, true], ['Background audio', 'background-audio', false, true],
    ['Focused, audio paused', 'paused', true, false], ['Background, audio paused', 'silent-background', false, false],
  ]) {
    toggle.append(button(label, key, () => add(activity(siteId, focused, audio)), {
      disabled: !current.tabOpen && !previous?.tabOpen, pressed: (!!current.tabOpen || !!previous?.tabOpen) && activityTab.focused === focused && activityTab.audio === audio,
    }));
  }
  interaction.append(toggle);

  const pageTest = disclosure('Page context', 'page-test', 'A URL checks all matching restrictions. A blank URL assumes the selection and its associated restrictions match, subject to tab scope. Preview does not load pages.');
  const contextForm = el('form', 'stack');
  const contextFields = el('div', 'preview-inputs');
  const url = field('Page URL (HTTP, HTTPS or local file)', 'page-url', 'url', tab.url, {required: false, autocomplete: 'off', placeholder: 'https://example.com/path'});
  const title = field('Page title', 'page-title', 'text', tab.title, {required: false, autocomplete: 'off', spellcheck: false});
  const referrer = field('Referrer URL', 'page-referrer', 'url', tab.referrer, {required: false, autocomplete: 'off', placeholder: 'https://example.org/'});
  const privateLabel = el('label', 'preview-context-check');
  const privateInput = el('input');
  privateInput.type = 'checkbox';
  privateInput.checked = tab.private;
  privateInput.dataset.previewControl = 'page-private';
  privateLabel.append(privateInput, doc.createTextNode('Private tab'));
  contextFields.append(url.label, title.label, referrer.label, privateLabel);
  const textLabel = el('label', 'preview-field', 'Page text');
  const textInput = el('textarea');
  textInput.rows = 3;
  textInput.value = tab.text;
  textInput.spellcheck = false;
  textInput.setAttribute('autocomplete', 'off');
  textInput.dataset.previewControl = 'page-text';
  textLabel.append(textInput);
  const pageTestControls = el('div', 'preview-controls');
  const testPage = el('button', '', 'Test page');
  testPage.type = 'submit';
  testPage.dataset.previewControl = 'page-test-submit';
  pageTestControls.append(testPage, button('Use synthetic page', 'page-reset', () => add(open(siteId, tab.focused, tab.audio, {url: '', title: '', text: '', referrer: '', private: privateInput.checked}))));
  contextForm.append(contextFields, textLabel, pageTestControls);
  for (const address of [url.input, referrer.input]) address.addEventListener('input', () => address.setCustomValidity(''));
  contextForm.addEventListener('submit', event => {
    event.preventDefault();
    for (const address of [url.input, referrer.input]) {
      if (address.value.trim()) {
        try {
          const {protocol,href} = new URL(address.value);
          if (protocol !== 'https:' && protocol !== 'http:' && !(address === url.input && protocol === 'file:')) throw Error();
          address.value = href;
        } catch {
          address.setCustomValidity(address === url.input ? 'Enter an absolute HTTP, HTTPS, or file URL.' : 'Enter an absolute HTTP or HTTPS referrer URL.');
          address.reportValidity();
          return;
        }
      }
    }
    refresh(() => add(open(siteId, tab.focused, tab.audio, {url: url.input.value.trim(), title: title.input.value, text: textInput.value, referrer: referrer.input.value.trim(), private: privateInput.checked})));
  });
  pageTest.body.append(contextForm);
  interaction.append(pageTest.node);

  const temporary = disclosure('Lockdown and temporary override', 'timed-access', 'A new lockdown can extend but not shorten an active lockdown. A temporary override uses the duration in General settings when configured. It replaces any active override, applies only to eligible rules, and cannot unlock editing.');
  const timerForm = el('form', 'preview-controls preview-custom-step');
  const minutesField = field('Duration (minutes, up to 7 days)', 'timer-minutes', 'number', scenario.timerMinutes ?? 15, {min: .01, max: 10080, step: 'any'});
  timerForm.append(minutesField.label);
  for (const [type, label] of [['lockdown', 'Start lockdown'], ['override', 'Request temporary override']]) {
    const submit = el('button', '', label);
    submit.type = 'submit';
    submit.value = type;
    submit.dataset.previewControl = `timer-${type}`;
    timerForm.append(submit);
  }
  const canCancel = (site, run) => run && (run.visit.overrideUntil > run.end || site?.overrideUntil > run.end);
  if (canCancel(current,currentRun) || canCancel(previous,savedRun)) {
    timerForm.append(button('Cancel override','timer-cancel',()=>add({type:'cancel-override',site:siteId})));
  }
  timerForm.addEventListener('submit', event => {
    event.preventDefault();
    if (minutesField.input.reportValidity() && event.submitter) refresh(() => {
      const minutes = minutesField.input.valueAsNumber;
      scenario.timerMinutes = minutes;
      add({type: event.submitter.value, site: siteId, minutes});
    });
  });
  const inactiveTimers = 'No active lockdown or override.';
  if (savedRun && savedTimers !== draftTimers) {
    temporary.body.append(el('p', '', `Draft: ${draftTimers || inactiveTimers}`), el('p', '', `Saved: ${savedTimers || inactiveTimers}`));
  } else temporary.body.append(el('p', '', draftTimers || inactiveTimers));
  temporary.body.append(timerForm);
  const draftNotice = draftRow.notice, savedNotice = savedRow?.notice;
  const timerNotice = savedRun && draftNotice !== savedNotice
    ? [draftNotice && `Draft: ${draftNotice}`,savedNotice && `Saved: ${savedNotice}`].filter(Boolean).join(' ') : draftNotice;
  if (timerNotice) temporary.body.append(el('p', 'preview-binding', timerNotice));
  interaction.append(temporary.node);
  interaction.append(el('h4', '', 'Advance usage clock'), el('p', 'setting-help', 'Advancing time continues tab activity but does not start manual waits.'));
  const steps = el('div', 'preview-controls');
  for (const minutes of [1, 5, 10, 15]) steps.append(button(`+${minutes} min`, `advance-${minutes}m`, () => add(advance(minutes * 60))));
  interaction.append(steps);
  const customStep = el('form', 'preview-controls preview-custom-step');
  const seconds = field('Duration (seconds, 1–86,400)', 'step-seconds', 'number', 60, {min: 1, max: 86400, step: 1});
  const submit = el('button', '', 'Advance');
  submit.type = 'submit';
  submit.dataset.previewControl = 'step-submit';
  customStep.append(seconds.label, submit);
  customStep.addEventListener('submit', event => {
    event.preventDefault();
    if (seconds.input.reportValidity()) refresh(() => add(advance(seconds.input.valueAsNumber)));
  });
  interaction.append(customStep);
  page.append(interaction);

  const setup = disclosure('Starting conditions', 'starting-conditions', 'Changing the start date, time, or prior use replays the visit. With a usage snapshot, these edits retain known consumption but discard its timestamps.');
  const inputs = el('div', 'preview-inputs');
  inputs.append(
    field('Start date', 'start-date', 'date', scenario.date, {min: '2000-01-01', max: '2099-12-31'}, input => { detachSnapshot(scenario); scenario.date = input.value; }).label,
    field('Start time (local)', 'start-time', 'time', scenario.time, {step: 1}, input => { detachSnapshot(scenario); scenario.time = input.value; }).label,
  );
  setup.body.append(inputs);
  const scenarioLabel = el('label', 'preview-field', 'Scenario');
  const wrapper = el('span');
  wrapper.dataset.slot = 'native-select-wrapper';
  const select = el('select');
  select.dataset.previewControl = 'scenario';
  const choices = [['clean','No prior use']];
  if (live) choices.unshift(['snapshot','Current usage snapshot']);
  else if (siteId === 'youtube') choices.push(['twenty','Short-term: 35 min used · Daily: 20 min left'], ['three','Short-term: 35 min used · Daily: 3 min left'], ['canonical-fresh','Interruption example']);
  if (scenario.preset === 'custom') choices.push(['custom','Custom']);
  for (const [key, label] of choices) {
    const option = el('option', '', label);
    option.value = key;
    select.append(option);
  }
  select.value = scenario.preset;
  select.addEventListener('change', () => refresh(() => {
    const key = select.value;
    if(key==='snapshot') {useSnapshot(scenario,siteId,snapshot); return;}
    scenario.preset = key;
    scenario.seeds = key === 'twenty' || key === 'three' ? usageSeed(saved, key === 'three' ? 3 : 20) : {};
    scenario.actions = [open(siteId)];
    if (key !== 'clean') { scenario.date = exampleDate; scenario.time = exampleTime; }
  }));
  wrapper.append(select);
  scenarioLabel.append(wrapper);
  const nowBox = el('div', 'preview-clock');
  nowBox.append(el('span', 'muted', 'Usage clock'), timeNode(currentRun.end));
  picker.append(scenarioLabel, nowBox);
  if (live) {
    picker.append(button('Refresh usage snapshot','snapshot-refresh',()=>{void refreshSnapshot();},{disabled:!refreshSnapshot}));
    if(snapshotMode) picker.append(el('p','setting-help',`Snapshot captured ${clock(snapshot.capturedAt)}. Replay starts with a new simulated visit.`));
  }
  if (scenario.preset === 'canonical-fresh') {
    const note = el('p', 'setting-help', 'The example pauses playback for 10 min and attempts to resume after each interruption. The active rules determine when access is blocked.');
    playback.after(note);
  }

  const budgets = new Map([...previewRules(saved,previous,siteId),...previewRules(draft,current,siteId)]
    .filter(rule => rule.kind === 'budget').map(rule => [rule.id, rule]));
  if (budgets.size) {
    setup.body.append(el('h4', '', 'Prior use'), el('p', 'setting-help', 'Prior use applies to both versions. Leave a field blank for no prior use.'));
    const seedInputs = el('div', 'preview-inputs');
    for (const rule of budgets.values()) {
      const value = scenario.seeds[rule.id]?.spent;
      const seedField = field(`${rule.name} (minutes used)`, `seed-${rule.id}`, 'number', value ?? '',
        {min: 0, step: 'any', required: false}, input => {
          detachSnapshot(scenario);
          if (input.value === '') delete scenario.seeds[rule.id];
          else scenario.seeds[rule.id] = {spent: input.valueAsNumber};
        });
      seedInputs.append(seedField.label);
      if (rule.method === 'scheduled') seedField.label.append(el('small', 'muted', 'If blank, only scheduled additions count. Otherwise, the starting allowance is the maximum minus prior use.'));
    }
    setup.body.append(seedInputs);
  }
  picker.after(setup.node);

  function trace(run, siteName, config) {
    const list = el('ol', 'preview-timeline');
    const rows = run.sites[siteId] ? run.timeline : run.timeline.filter(row => row.sites[row.visit.id]);
    function showRows(start, end) {
      const batch = doc.createDocumentFragment();
      for (let i = start; i < end; i++) {
        const row = rows[i], snapshot = visitResult(row,siteId);
        const item = el('li', 'preview-timeline-event');
        item.append(timeNode(row.time));
        const event = el('div', 'preview-event-body');
        const gateName = snapshot.gate === 'repeat' || snapshot.gate === 'entry' ? `${waitName(snapshot.gate)} · ` : '';
        const limit = limitText(snapshot);
        event.append(el('strong', '', eventText(row.label)), el('p', '', `${gateName}${stateText(snapshot)}`),
          el('p', 'muted', `Time counted: ${duration(snapshot.countedMinutes)}${limit ? ` · ${limit}` : ''}`));
        const timers = timerText(snapshot, row, siteId, siteName);
        if (timers) event.append(el('p', 'muted', timers));
        const warning = warningText(snapshot.warning, row.time);
        if (warning) event.append(el('p', 'preview-warning', warning));
        accountingDetails(event,snapshot,row.time,config);
        const balances = snapshot.budgets.filter(rule => budgetApplies(snapshot,rule)).map(rule => `${rule.name}: ${duration(rule.balance)}`);
        if (balances.length) event.append(el('p', 'preview-trace-balances', balances.join(' · ')));
        const predicted = nextAccess(snapshot);
        if (predicted) event.append(el('p', '', predicted));
        if (snapshot.departure) event.append(el('p', '', revisitText(snapshot.departure,row.time)));
        item.append(event);
        batch.append(item);
      }
      list.replaceChildren(batch);
    }
    if (rows.length <= timelinePageSize) {
      showRows(0, rows.length);
      return list;
    }
    const wrapper = el('div', 'stack');
    const controls = el('div', 'preview-controls preview-timeline-pagination');
    const earlier = el('button', '', 'Earlier events'), later = el('button', '', 'Later events');
    earlier.type = later.type = 'button';
    const status = el('span', 'muted');
    status.setAttribute('role', 'status');
    let start = 0;
    function showPage(offset) {
      start = offset;
      const end = Math.min(start + timelinePageSize, rows.length);
      showRows(start, end);
      earlier.disabled = start === 0;
      later.disabled = end === rows.length;
      status.textContent = `Events ${start + 1}–${end} of ${rows.length}`;
    }
    earlier.addEventListener('click', () => {
      showPage(start - timelinePageSize);
      if (earlier.disabled) later.focus();
    });
    later.addEventListener('click', () => {
      showPage(start + timelinePageSize);
      if (later.disabled) earlier.focus();
    });
    controls.append(earlier, later, status);
    wrapper.append(list, controls);
    showPage(0);
    return wrapper;
  }
  const timeline = section('Timeline');
  timeline.append(el('h4', '', 'Draft events'), trace(currentRun,name,draft));
  if (savedRun) {
    const details = el('details');
    details.open = scenario.savedTimelineOpen ?? false;
    const showSaved = () => {
      if (details.open && details.childElementCount === 1) details.append(trace(savedRun,savedSite?.name ?? name,saved));
    };
    details.addEventListener('toggle', () => {
      if (!root.contains(details)) return;
      scenario.savedTimelineOpen = details.open;
      showSaved();
    });
    details.append(el('summary', '', 'Saved events'));
    showSaved();
    timeline.append(details);
  }
  page.append(timeline);
  const priorPage = root.querySelector(':scope > .preview-page');
  let announcement = root.querySelector(':scope > .preview-announcement');
  if (priorPage && announcement) {
    priorPage.replaceWith(page);
  } else {
    announcement = el('p', 'preview-announcement');
    announcement.setAttribute('role', 'status');
    root.replaceChildren(page, announcement);
  }
  const allowance = current.remainingMinutes != null ? `Allowance left: ${duration(current.remainingMinutes)}.` :
    !current.accounting.length && !excluded(current) && current.tabOpen ? 'No active time limit.' : '';
  const accounting = current.accounting.map(entry=>accountingText(entry,draft)).join(' ');
  const limit = limitText(current);
  announcement.textContent = [timerNotice, `${clock(currentRun.end)}. Draft: ${stateText(current)}.`, allowance, limit && `${limit}.`, accounting].filter(Boolean).join(' ');
}
