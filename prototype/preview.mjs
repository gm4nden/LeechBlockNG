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
const filterLabels = {blur: 'Blur', grayscale: 'Grayscale', fade: 'Fade'};
const filterLabel = value => Object.hasOwn(filterLabels,value) ? filterLabels[value] : value ?? 'Unknown';

function warningText(warning, now, accountingOnly = false) {
  if (!warning || warning.time <= now) return null;
  const seconds = Math.ceil((warning.time - now) / 1000);
  const message = accountingOnly ? `timer has ${seconds} s left` : `will block access in ${seconds} s`;
  return `Advance warning: ${warning.ruleName} ${message} (${clock(warning.time)}).`;
}

function accountingText({id, seconds}, config) {
  const name = config.sites.find(site => site.id === id)?.name ?? id;
  return `${name} · Accounting only: ${duration(seconds / 60)} left. This profile does not block this page.`;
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
  if (otherUntil > now) messages.push(`${visit.departure ? 'Destination' : 'Matching profile'} lockdown active until ${clock(otherUntil)}.`);
  if (overrideUntil > now) messages.push(`Temporary override active until ${clock(overrideUntil)}.`);
  if (site?.overrideUntil > now && site.overrideUntil !== overrideUntil) {
    messages.push(`Site-specific override active until ${clock(site.overrideUntil)}.`);
  }
  if (overrideUntil > now || site?.overrideUntil > now) {
    messages.push(site?.overrideApplied ? 'This visit bypasses opted-in restrictions; other restrictions still apply.' : 'No restriction bypassed on this page.');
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

function stateText(site) {
  if (!site) return 'Not saved yet';
  switch (site.state) {
    case 'allowed':
      if (excluded(site)) return 'Normal browsing · outside selected policy';
      if (site.passwordGranted) return 'Access granted · password';
      if (site.overrideApplied) return 'Access granted · temporary override';
      return 'Access allowed';
    case 'blocked': return site.response?.action === 'filter' ? 'Access filtered' :
      site.response && site.response.action !== 'block' ? `Blocked · ${responseLabels[site.response.action]}` : 'Blocked';
    case 'click': return `Click to start · ${Math.ceil(site.waitSeconds)} s wait`;
    case 'waiting': return `Waiting · ${Math.ceil(site.waitSeconds)} s left`;
    case 'continue': return 'Wait finished · click Continue';
    case 'closed': return site.response?.action === 'close' ? 'Blocked · tab closed automatically' : 'Site closed';
    case 'departed': return site.departure.response.action === 'blank' ? 'Showing a blank page' : 'Tab redirected';
    default: return site.state;
  }
}

const departureText = ({response,to}) => response.action === 'blank'
  ? 'The block response replaced the simulated document with a blank page.'
  : `The simulated tab redirected to ${to}. Preview did not open the address in Firefox.`;

function revisitText({revisitTime, retryTime, returnWait, manualFileReturn}, now) {
  let text = revisitTime == null ? 'No end to the hard block predicted for the original page.'
    : revisitTime <= now ? 'No hard block predicted if you return to the original page now.'
    : `Hard block clears on the original page: ${clock(revisitTime)}.`;
  if (returnWait) {
    if (returnWait.seconds > 0) {
      const wait = `${Math.ceil(returnWait.seconds)}-second ${returnWait.kind === 'repeat' ? 'interruption' : 'entry'} wait`;
      text += returnWait.autoStart ? ` Returning starts a ${wait} automatically.` : ` After returning, click Start wait to begin the ${wait}.`;
      if (returnWait.requireFocus) text += ' The tab must stay focused for the wait.';
    } else if (!returnWait.autoStart) text += ' After returning, click Start wait.';
    if (returnWait.scheduleChangeTime != null) {
      text += ` A wait requirement changes at ${clock(returnWait.scheduleChangeTime)}; the page may open sooner.`;
      if (!returnWait.autoContinue) text += ' Click Continue only if it appears.';
    } else if (!returnWait.autoContinue) text += returnWait.seconds > 0 ? ' Click Continue once the wait ends.' : ' Click Continue to finish.';
  }
  if (manualFileReturn) text += ' Firefox cannot automatically reopen a local file. Use Return to revisit it in Preview.';
  else if (retryTime != null) text += ` Automatic retry from the custom block page: ${clock(retryTime)}.`;
  return text;
}

const openingTime = time => time == null ? 'no predicted opening' : clock(time);
const originalOpening = site => site.departure ? site.departure.revisitTime : site.state === 'blocked' ? site.nextTime : undefined;
const sameBalance = (a, b) => a === b || (a != null && b != null && Math.abs(a - b) < 1e-7);
const budgetApplies = (site, rule) => site.profiles.length > 0 && rule.active;
const limitingBudgets = site => site.budgets.filter(rule => budgetApplies(site,rule) && sameBalance(rule.balance, site.remainingMinutes));

function draftImpact(before, after, limiting) {
  if (!before) return ['This website is new in your draft.'];
  const lines = [];
  if (stateText(before) !== stateText(after)) lines.push(`Access: ${stateText(before)} → ${stateText(after)}.`);
  if (before.departure && after.departure && before.departure.to !== after.departure.to)
    lines.push(`Redirect destination: ${before.departure.to} → ${after.departure.to}.`);
  if (before.departure || after.departure) {
    const oldTime = originalOpening(before), newTime = originalOpening(after);
    if (oldTime !== undefined && newTime !== undefined && oldTime !== newTime) {
      lines.push(`Original page hard block clears: ${oldTime == null ? 'no predicted release' : clock(oldTime)} → ${newTime == null ? 'no predicted release' : clock(newTime)}.`);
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
    lines.push(`Available allowance: ${duration(before.remainingMinutes)} → ${duration(after.remainingMinutes)}.`);
  } else if (lines.length > accessChanges && limiting.length) {
    lines.push(`Available allowance stays at ${duration(after.remainingMinutes)}. ${limiting.map(rule => rule.name).join(' and ')} ${limiting.length === 1 ? 'sets' : 'set'} that limit.`);
  }
  return lines;
}

function nextAccess(site) {
  if (site.state !== 'blocked') return null;
  const page = site.departure ? 'destination' : 'page';
  const target = site.departure ? ' to the destination' : '';
  if (site.nextTime == null) return `No ${page} opening predicted with the current settings and tab activity. Time away or a different schedule may be needed.`;
  if (site.nextTime === site.unfilteredTime) return `Earliest possible access${target}: ${clock(site.nextTime)} (other restrictions may still apply).`;
  const pageAccess = site.response?.action === 'filter' ? `If Firefox can apply the filter, the ${page} is accessible now.`
    : `Earliest possible access${target}: ${clock(site.nextTime)} if Firefox can apply the filter.`;
  const unfiltered = site.unfilteredTime == null ? `No unfiltered access${target} predicted with the current settings.`
    : `Earliest unfiltered access${target}: ${clock(site.unfilteredTime)} (other restrictions may still apply).`;
  return `${pageAccess} ${unfiltered}`;
}

function zeroAllowanceText(site, row, config) {
  if (site.passwordGranted || site.overrideApplied) return 'No time stored, but an access grant permits this visit.';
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
    if (tab.admitted) return 'No time stored, but completing the wait permits this visit.';
    if (tab.checkAt != null) return 'No time stored. The post-load grace period is delaying this limit’s blocking check.';
    if (!policy.activeBlock) return 'No time stored. The current page can stay open because this limit is checked on navigation, not continuously.';
    if (policy.general.processActiveTabs && !(tab.browserActive ?? tab.active ?? tab.focused))
      return 'No time stored. Blocking checks for this limit only run on the active tab.';
  }
  if (limiting.some(rule => rule.method === 'rolling' && rule.spent === rule.capacity && rule.nextTime === row.time))
    return 'No time stored, but earlier use is dropping out of the rolling limit now.';
  return null;
}

function limitText(site) {
  if (site.state === 'closed' && site.response?.action !== 'close') return 'No simulated page is open.';
  if (site.bindings.length) {
    const label = site.state === 'closed' ? 'Would block on return' : site.response?.action === 'filter' ? 'Filtering now'
      : site.bindings.some(rule => rule.filterOnly) ? 'Restrictions now' : 'Blocking now';
    return `${label}: ${[...new Set(site.bindings.map(rule => rule.name))].join(' · ')}`;
  }
  if (!site.profiles.length && site.tabOpen) return site.accounting.length ?
    'No matching restrictions block this page.' : 'No matching restrictions apply to this tab.';
  if (site.overrideApplied || site.passwordGranted) return 'Access grant active; firm restrictions still apply.';
  if (site.remainingMinutes == null) return 'No time limit currently applies.';
  const limiting = limitingBudgets(site);
  return limiting.length ? `Least time left: ${limiting.map(rule => rule.name).join(' · ')}` : 'An active time limit applies';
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
    .replace(/^Advance (\d+(?:\.\d+)?(?: min|s))$/, 'Advance clock by $1');
}

function canonicalActions(site) {
  const click = () => ({type: 'click', site});
  const sixtySeconds = () => advance(60);
  return [
    open(site), click(), sixtySeconds(),
    advance(8 * 60), activity(site, true, false), advance(10 * 60), activity(site, true, true), advance(7 * 60),
    advance(5 * 60), click(), sixtySeconds(),
    advance(15 * 60), click(), sixtySeconds(), advance(10 * 60),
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
  function section(title, description) {
    const result = el('section', 'card stack preview-panel');
    result.append(el('h3', '', title));
    if (description) result.append(el('p', 'muted', description));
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
    const status = !rule.enabled ? 'Off · settings kept' :
      site.accounting.some(entry=>entry.budgetId === rule.id) ? 'Accounting only · does not block this page' :
      !site.profiles.length ? site.tabOpen ? 'Outside page or tab scope' : 'No open page' : rule.active ? 'Applies now' : 'Outside schedule';
    line.append(el('strong', '', rule.name), el('span', 'muted', status));
    item.append(line);
    const configured = config.rules.find(candidate => candidate.id === rule.id);
    const classic=!!configured.classicPolicy;
    const allowance=classic ? `${duration(configured.amount)} per ${duration(configured.period)}` : allowanceText(configured);
    const refill = `${configured.method === 'fixed' ? 'Reset' : 'Time returns'}: ${classic ? `Every ${duration(configured.period)} (Classic alignment${configured.offset ? `, offset ${duration(configured.offset)}` : ''})${configured.rollover?' · Unused time carries over':''}` : refillText(configured)}`;
    item.append(el('p', '', `${duration(rule.balance)} left · ${['regen','scheduled'].includes(rule.method) ? `${duration(rule.spent)} below maximum` : `${duration(rule.spent)} used`}`),
      el('p', 'muted', `${allowance} · ${refill}`),
      el('p', 'muted', `${configured.combine === 'and' || configured.combine === 'or' ? 'Block schedule' : 'Applies'}: ${scheduleLabel(configured.schedule)}`));
    if (configured.shared || configured.members.length > 1) {
      const names = configured.members.map(id => config.sites.find(site => site.id === id)?.name ?? id);
      item.append(el('p', 'muted', `Shared allowance: ${names.join(', ')}`));
    }
    if (rule.enabled) {
      const future = [];
      if (rule.nextTime != null && !rule.nextGrant) {
        const next = rule.method === 'fixed' || rule.method === 'anchored' ? 'Next reset' : 'More time available';
        future.push(rule.nextTime <= now ? 'Time is returning now' : `${next}: ${clock(rule.nextTime)}`);
      }
      if (rule.nextFiveTime != null && rule.nextFiveTime > now) future.push(`5 min available: ${clock(rule.nextFiveTime)}`);
      if (rule.nextFullTime != null && rule.nextFullTime > now) future.push(`Full allowance available: ${clock(rule.nextFullTime)}`);
      if (future.length) item.append(el('p', 'muted', future.join(' · ')));
      if (rule.nextGrant) {
        const grant = rule.nextGrant;
        item.append(el('p', 'muted', `Next time added: ${duration(grant.amount)} at ${clock(grant.time)} · ${duration(grant.balance)} left afterward if unused until then`));
      }
    }
    if (rule.seedNote) {
      const release = rule.assumedDebitUntil == null ? '' : ` The assumed prior use counts until ${clock(rule.assumedDebitUntil)}.`;
      item.append(el('p', 'muted', `${rule.seedNote}${release}`));
    }
    return item;
  }
  function resultCard(title, site, row, config, timers) {
    const card = el('section', 'card stack preview-result');
    card.append(el('h3', '', title));
    if (!site) {
      card.append(el('p', 'muted', tab.url ? 'No matching profile in the saved version.' : 'This site is not in the saved version.'));
      if (timers) card.append(el('p', 'preview-binding', timers));
      return card;
    }
    const now = row.time;
    card.append(el('span', `preview-state preview-state-${site.state}`, stateText(site)));
    if (site.remainingMinutes != null || !site.accounting.length)
      card.append(el('div', 'preview-amount', duration(site.remainingMinutes)), el('p', 'muted', 'Time left in active allowances'));
    accountingDetails(card,site,now,config);
    if (site.state === 'allowed' && site.remainingMinutes === 0) {
      const explanation = zeroAllowanceText(site,row,config);
      if (explanation) card.append(el('p', 'muted', explanation));
    }
    card.append(el('strong', 'preview-reason', limitText(site)));
    const contextTab = mainTab(site);
    const configuredSite = config.sites.find(candidate => candidate.id === siteId);
    if (contextTab && (tab.url || excluded(site) || tab.private || configuredSite?.tabScope && configuredSite.tabScope !== 'any' || configuredSite?.privacy && configuredSite.privacy !== 'any')) {
      const match = contextTab.countOnly ? 'The selected profile counts time without blocking this page.' : 'Page and tab match the selected website policy.';
      card.append(el('p', 'preview-binding', contextTab.matched ? match : `Excluded from the selected profile: ${contextTab.excludedReason}`));
    }
    const profiles = profileNames(site,config);
    if (profiles.length>1 || profiles.length && !site.profiles.includes(siteId)) card.append(el('p', 'preview-binding', `Matching profiles: ${profiles.join(' · ')}`));
    if (timers) card.append(el('p', 'preview-binding', timers));
    const warning = warningText(site.warning, now);
    if (warning) card.append(el('p', 'preview-warning', warning));
    if (site.departure) card.append(el('p', 'preview-binding', departureText(site.departure)), el('p', '', revisitText(site.departure,now)));
    if (site.response?.action === 'filter') card.append(el('p', 'preview-binding', `Filter: ${filterLabel(site.response.filter)} · ${site.response.muted ? 'Audio muted' : 'Audio not muted'}`));
    else if (site.response?.muted) card.append(el('p', 'preview-binding', 'Audio muted.'));
    if (site.response?.filterUnavailable) card.append(el('p', 'preview-binding', 'Firefox cannot filter this address. It would show the block page instead.'));
    for (const reason of site.bindings) {
      const end = reason.nextTime == null ? reason.filterOnly ? 'No predicted end to this filter' : 'No predicted opening' :
        `${reason.filterOnly ? 'Earliest filter end' : 'Next possible opening'}: ${clock(reason.nextTime)}`;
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

  const page = el('div', 'preview-page stack');
  const picker = el('div', 'preview-scenario-bar');
  const comparison = el('div', 'preview-comparison');
  comparison.append(resultCard('Saved rules', previous, savedRow, saved, savedTimers), resultCard('Draft rules', current, draftRow, draft, draftTimers));
  const assumptions=el('details','context-note');
  assumptions.append(el('summary','','How to read the comparison'),el('p','','Both versions replay the same visit. The time left reflects time limits, not entry waits or scheduled blocks. Predictions assume no further counted use and unchanged tab activity. The usage clock moves only when you advance it, independently of editing windows.'));
  if(live && snapshotMode) assumptions.append(el('p','','Starting balances and pending interruption accounting are copied from the saved engine snapshot. The simulation never changes real usage, tabs, settings or editing windows.'));
  else if(!live) assumptions.append(el('p','','Rule editing locks replay saved rules at the editing clock within the visit’s starting week (using a default matching page before the start, or holding the last tab activity after the visit).'));
  if (projection?.notices) for (const notice of projection.notices) assumptions.append(el('p','preview-warning',notice));
  const breakdown = disclosure('Compare saved and draft rule details', 'rule-details');
  breakdown.body.append(comparison, assumptions);

  const interaction = section('Visit controls', 'All matching profiles contribute to this simulated visit.');
  const gate = el('section', `preview-gate preview-gate-${current.state} stack`);
  const visitName = current.departure ? 'the destination' : name;
  let gateHeading = `${name}: ${stateText(current)}`, gateMessage = '';
  if (current.state === 'click' || current.state === 'waiting' || current.state === 'continue') {
    const reason = current.gate === 'repeat' ? 'interruption' : current.gate === 'entry' ? 'entry' : 'access';
    gateHeading = current.state === 'click' ? `Start the ${Math.ceil(current.waitSeconds)}-second ${reason} wait to ${reason === 'repeat' ? 'resume' : 'open'} ${visitName}.`
      : current.state === 'waiting' ? `${current.departure ? 'Waiting on the destination' : `${name} is waiting`}: ${Math.ceil(current.waitSeconds)} seconds left.`
      : `The wait is over. Continue to ${visitName}.`;
    gateMessage = current.state === 'waiting' ? 'Advance the simulated clock to finish the wait. Waiting doesn’t spend your allowance.'
      : !current.focused && current.state === 'click' ? 'If the wait requires focus, bring the tab into focus to start.' : '';
  } else if (current.state === 'blocked') {
    const action = current.response?.action ?? 'block';
    const outcome = {
      block: current.response?.filterUnavailable ? 'Firefox cannot filter this address. It would show the block page instead.' :
        `${current.departure ? 'The destination' : name} would stop access and playback now.`,
      password: current.passwordAvailable ? `${live?'A correct password':'A sample password'} can grant simulated access for the currently binding, opted-in rules.` : 'Password access is unavailable. A firm restriction, lockdown or missing verifier prevents it.',
      filter: 'Firefox would apply the filter if this page permits it; otherwise it shows the block page.',
    };
    const reasons = current.bindings.filter(rule => Boolean(rule.filterOnly) === (action === 'filter'));
    gateHeading = `${current.departure ? 'The destination' : name} is ${action === 'filter' ? 'filtered' : 'blocked'}${reasons.length ? ` by ${reasons.map(rule => rule.name).join(' and ')}` : ''}.`;
    gateMessage = `${outcome[action] ?? outcome.block} ${nextAccess(current) ?? ''}`;
  } else if (current.state === 'closed') {
    gateMessage = current.response?.action === 'close'
      ? `The configured block response${current.bindings.length ? ` (${current.bindings.map(rule=>rule.name).join(' and ')})` : ''} closed the simulated tab automatically. Return to test access again.`
      : 'The simulated tab is closed. Time away does not complete an unstarted wait. Return to see which restrictions apply.';
  } else if (!current.departure && excluded(current)) {
    gateMessage = `${mainTab(current)?.excludedReason ?? 'The simulated page is excluded'}. ${limitText(current)}`;
  }
  const gateTitle = el('h2', 'preview-gate-title', gateHeading);
  gateTitle.tabIndex = -1;
  gate.append(gateTitle);
  if (gateMessage) gate.append(el('p', '', gateMessage));
  if (current.departure) {
    const returnHint = current.departure.manualFileReturn ? '' : ' Use Return to revisit the original page.';
    gate.append(el('p', '', departureText(current.departure) + returnHint), el('p', '', revisitText(current.departure,currentRun.end)));
  } else if (tab.url || tab.private) gate.append(el('p', 'muted preview-context', `${tab.private ? 'Private tab' : 'Normal tab'} · ${current.url || tab.url || 'Synthetic page'}`));
  const profiles = profileNames(current,draft);
  if(profiles.length>1 || profiles.length && !current.profiles.includes(siteId)) gate.append(el('p','preview-binding',`Matching profiles: ${profiles.join(' · ')}`));
  if(!tab.url && !current.departure) gate.append(el('p','setting-help','The synthetic page assumes a match to the selected profile and its associated restrictions. Enter an address to evaluate actual matching, including other overlapping targets.'));
  const gateWarning = warningText(current.warning, currentRun.end);
  if (gateWarning) gate.append(el('p', 'preview-warning', gateWarning));
  if (draftTimers) gate.append(el('p', 'preview-binding', draftTimers));
  if (current.response?.action === 'filter') {
    // Generated sample only: never load the page or its HTML/media, and do
    // not apply any custom stylesheet from the saved Classic options.
    const sample = el('div', 'preview-surface');
    const filter = current.response.filter;
    const filtered = el('div', `preview-sample${Object.hasOwn(filterLabels,filter) ? ` preview-filter-${filter}` : ''}`);
    const blur = /^blur \((1|2|4|8|16|32)px\)$/.exec(filter);
    const fade = /^fade \((80|90|100)%\)$/.exec(filter);
    if(blur) filtered.style.filter=`blur(${blur[1]}px)`;
    else if(fade) filtered.style.opacity=String(1-Number(fade[1])/100);
    else if(filter==='invert' || filter==='sepia') filtered.style.filter=`${filter}(1)`;
    filtered.setAttribute('aria-hidden', 'true');
    filtered.append(el('div', 'preview-sample-picture'), el('div', 'preview-sample-heading', 'Sample page'), el('div', 'preview-sample-line'), el('div', 'preview-sample-line preview-sample-line-short'));
    sample.append(filtered, el('p', 'muted', filter==='custom' ? 'Local sample · Custom filter configured; custom CSS is not applied in Preview.' : `Local sample · ${filterLabel(filter)} filter`));
    gate.append(sample);
  } else if (current.response?.action === 'blank') {
    const blank = el('div', 'preview-blank');
    blank.setAttribute('role', 'img');
    blank.setAttribute('aria-label', 'Simulated blank page');
    gate.append(blank);
  }
  if (current.response?.muted || current.response?.action === 'filter') gate.append(el('p', 'muted', current.response.muted ? 'Audio muted by block response.' : 'No mute applied by block response.'));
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
    const samplePassword = field(live?'Website password (simulation only)':'Sample password', 'sample-password', 'password', '', {autocomplete: 'off'});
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
        else status.textContent = 'Password not accepted by either version.';
      } catch {
        status.textContent = 'Could not check the password.';
      } finally {
        submit.disabled = false;
      }
    });
    gate.append(form, el('p', 'setting-help', live?'This checks the password in the simulation only. It cannot admit a real tab or unlock editing.':'Use a sample password only. Admission is limited to rules allowing password access for this visit.'));
  }
  if ([click, waiting, toContinue, returning].some(site => site && site !== current)) {
    gate.append(el('p', 'muted', 'Actions marked (saved) still replay in both versions; they cannot bypass a restriction in the draft.'));
  }
  const limiting = limitingBudgets(current);
  const impact = draftImpact(previous, current, limiting);
  const balance = el('div', 'preview-balance');
  if (current.remainingMinutes != null) {
    balance.append(el('h3', '', `Current allowance: ${duration(current.remainingMinutes)}`));
    if (['click','waiting','continue'].includes(current.state))
      balance.append(el('p', 'muted', 'This balance may change before the page opens.'));
    if (limiting.length && !impact.length) {
      const names = limiting.map(rule => rule.name).join(' and ');
      const other = current.budgets.reduce((next, rule) => rule.active && !sameBalance(rule.balance, current.remainingMinutes) && (!next || rule.balance < next.balance) ? rule : next, null);
      const why = limiting.length > 1 ? `${names} are tied at ${duration(current.remainingMinutes)}.`
        : `${names} has ${other ? 'the least time left: ' : ''}${duration(current.remainingMinutes)}${other ? '' : ' left'}.`;
      balance.append(el('p', 'muted', other ? `${why} ${other.name} has ${duration(other.balance)} left.` : why));
    }
  } else if (!current.accounting.length && !excluded(current)) balance.append(el('p', '', 'No time allowance limits this visit.'));
  accountingDetails(balance,current,currentRun.end,draft);
  if (impact.length) {
    const delta = el('div', 'preview-impact');
    delta.append(el('h3', '', 'What your draft changes'), ...impact.map(text => el('p', '', text)));
    balance.append(delta);
  }
  if (balance.childElementCount) gate.append(balance);
  page.append(gate, picker, breakdown.node);
  const playback = el('div', 'preview-controls');
  playback.append(button('Restart visit', 'reset-steps', () => { scenario.actions = [open(siteId)]; }));
  if (scenario.preset === 'canonical-fresh') {
    playback.append(button('Replay interruption example', 'canonical-run', () => { scenario.actions = canonicalActions(siteId); }));
  }
  if (current.tabOpen || previous?.tabOpen) playback.append(button(`Close ${current.departure ? 'simulated tab' : name}${!current.tabOpen ? ' (saved)' : ''}`, 'close', () => add({type: 'close', site: siteId})));
  interaction.append(playback);

  const activityLabel = el('h4', '', 'What are you doing in the tab?');
  const basis = draftSite.basis;
  const basisText = {open: 'while the page is open', focused: 'while the page is focused', audio: 'while audio is playing, including background audio', 'focused-audio': 'only while the page is focused and audio is playing'};
  interaction.append(activityLabel, el('p', 'setting-help', `For the selected profile, time counts ${basisText[basis]}. Other matching profiles can have different usage settings. Blocked or waiting pages don’t spend time.`));
  const toggle = el('div', 'preview-controls');
  toggle.setAttribute('role', 'group');
  toggle.setAttribute('aria-label', 'Tab activity to simulate');
  const activityTab = current.tabOpen ? mainTab(current) ?? tab : mainTab(previous) ?? tab;
  for (const [label, key, focused, audio] of [
    ['Focused, audio playing', 'active-audio', true, true], ['Background audio', 'background-audio', false, true],
    ['Focused, audio paused', 'paused', true, false], ['Silent background', 'silent-background', false, false],
  ]) {
    toggle.append(button(label, key, () => add(activity(siteId, focused, audio)), {
      disabled: !current.tabOpen && !previous?.tabOpen, pressed: (!!current.tabOpen || !!previous?.tabOpen) && activityTab.focused === focused && activityTab.audio === audio,
    }));
  }
  interaction.append(toggle);

  const pageTest = disclosure('Page address, content and tab scope', 'page-test', 'Optional · test an address, title, text or referrer against all matching website and advanced profiles. Leave the address blank for a synthetic page matching the selected profile and its associated restrictions (only tab scope is checked). Nothing is fetched, visited or rendered.');
  const contextForm = el('form', 'stack');
  const contextFields = el('div', 'preview-inputs');
  const url = field('Page URL (HTTP, HTTPS or local file)', 'page-url', 'url', tab.url, {required: false, autocomplete: 'off', placeholder: 'https://example.com/path'});
  const title = field('Sample page title', 'page-title', 'text', tab.title, {required: false, autocomplete: 'off', spellcheck: false});
  const referrer = field('Referrer URL', 'page-referrer', 'url', tab.referrer, {required: false, autocomplete: 'off', placeholder: 'https://example.org/'});
  const privateLabel = el('label', 'preview-context-check');
  const privateInput = el('input');
  privateInput.type = 'checkbox';
  privateInput.checked = tab.private;
  privateInput.dataset.previewControl = 'page-private';
  privateLabel.append(privateInput, doc.createTextNode('Private tab'));
  contextFields.append(url.label, title.label, referrer.label, privateLabel);
  const textLabel = el('label', 'preview-field', 'Sample page text');
  const textInput = el('textarea');
  textInput.rows = 3;
  textInput.value = tab.text;
  textInput.spellcheck = false;
  textInput.setAttribute('autocomplete', 'off');
  textInput.dataset.previewControl = 'page-text';
  textLabel.append(textInput);
  const pageTestControls = el('div', 'preview-controls');
  const testPage = el('button', '', 'Test page context');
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
          address.setCustomValidity(address === url.input ? 'Enter an absolute HTTP, HTTPS or file URL.' : 'Enter an absolute HTTP or HTTPS referrer.');
          address.reportValidity();
          return;
        }
      }
    }
    refresh(() => add(open(siteId, tab.focused, tab.audio, {url: url.input.value.trim(), title: title.input.value, text: textInput.value, referrer: referrer.input.value.trim(), private: privateInput.checked})));
  });
  pageTest.body.append(contextForm);
  interaction.append(pageTest.node);

  const temporary = disclosure('Lockdown and temporary override', 'timed-access', 'Starting another lockdown can extend it, not shorten it. An override uses the duration in General settings if one is set; otherwise it uses the duration below. It replaces any previous override, applies only to rules that allow it, and never unlocks editing.');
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
  interaction.append(el('h4', '', 'Advance the usage clock'), el('p', 'setting-help', 'Tab activity continues. A click-to-start wait won’t run until you start it.'));
  const steps = el('div', 'preview-controls');
  for (const minutes of [1, 5, 10, 15]) steps.append(button(`+${minutes} min`, `advance-${minutes}m`, () => add(advance(minutes * 60))));
  interaction.append(steps);
  const customStep = el('form', 'preview-controls preview-custom-step');
  const seconds = field('Advance by seconds (1–86,400)', 'step-seconds', 'number', 60, {min: 1, max: 86400, step: 1});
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

  const setup = disclosure('Adjust starting conditions', 'starting-conditions', 'Changing the start time or prior use replays the same visit.');
  const inputs = el('div', 'preview-inputs');
  inputs.append(
    field('Start date', 'start-date', 'date', scenario.date, {min: '2000-01-01', max: '2099-12-31'}, input => { detachSnapshot(scenario); scenario.date = input.value; }).label,
    field('Start time (local)', 'start-time', 'time', scenario.time, {step: 1}, input => { detachSnapshot(scenario); scenario.time = input.value; }).label,
  );
  setup.body.append(inputs);
  const scenarioLabel = el('label', 'preview-field', 'Change scenario');
  const wrapper = el('span');
  wrapper.dataset.slot = 'native-select-wrapper';
  const select = el('select');
  select.dataset.previewControl = 'scenario';
  const choices = [['clean','Fresh visit · no prior use']];
  if (live) choices.unshift(['snapshot','Current usage snapshot']);
  else if (siteId === 'youtube') choices.push(['twenty','Short-term: 35 min used · Daily: 20 min left'], ['three','Short-term: 35 min used · Daily: 3 min left'], ['canonical-fresh','Interruption example']);
  if (scenario.preset === 'custom') choices.push(['custom','Custom starting conditions']);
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
    if(snapshotMode) picker.append(el('p','setting-help',`Captured from saved usage at ${clock(snapshot.capturedAt)}. Replay begins with a simulated new visit; your real tabs are unchanged.`));
  }
  if (scenario.preset === 'canonical-fresh') {
    const note = el('p', 'setting-help', 'Replay starts at entry, pauses playback for 10 minutes, then follows the interruptions through the example. Your rules determine when blocking starts.');
    playback.after(note);
  }

  const budgets = new Map([...previewRules(saved,previous,siteId),...previewRules(draft,current,siteId)]
    .filter(rule => rule.kind === 'budget').map(rule => [rule.id, rule]));
  if (budgets.size) {
    setup.body.append(el('h4', '', 'Prior use'), el('p', 'setting-help', 'Minutes already used apply to both versions. Leave blank for a fresh start. Editing these values or the start time replaces an exact snapshot with custom starting conditions. When precise history is unavailable, the preview conservatively retains known consumption.'));
    const seedInputs = el('div', 'preview-inputs');
    for (const rule of budgets.values()) {
      const value = scenario.seeds[rule.id]?.spent;
      const seedField = field(`${rule.name} · minutes already used`, `seed-${rule.id}`, 'number', value ?? '',
        {min: 0, step: 'any', required: false, placeholder: 'No prior use'}, input => {
          detachSnapshot(scenario);
          if (input.value === '') delete scenario.seeds[rule.id];
          else scenario.seeds[rule.id] = {spent: input.valueAsNumber};
        });
      seedInputs.append(seedField.label);
      if (rule.method === 'scheduled') seedField.label.append(el('small', 'muted', 'Blank starts with scheduled time additions only. Entering prior use starts with the maximum allowance minus the minutes used.'));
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
        const gateName = snapshot.gate === 'repeat' ? 'Re-entry interruption · ' : snapshot.gate === 'entry' ? 'Entry delay · ' : '';
        event.append(el('strong', '', eventText(row.label)), el('p', '', `${gateName}${stateText(snapshot)}`),
          el('p', 'muted', `Time counted: ${duration(snapshot.countedMinutes)} · ${limitText(snapshot)}`));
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
  const timeline = section('Timeline', 'Simulated events aren’t saved in configuration history.');
  timeline.append(el('h4', '', 'Draft timeline'), trace(currentRun,name,draft));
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
    details.append(el('summary', '', 'Compare saved timeline'));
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
  const allowance = current.remainingMinutes != null || !current.accounting.length ? ` Time left: ${duration(current.remainingMinutes)}.` : '';
  const accounting = current.accounting.map(entry=>accountingText(entry,draft)).join(' ');
  announcement.textContent = `${timerNotice ? timerNotice+' ' : ''}${clock(currentRun.end)}. Draft: ${stateText(current)}.${allowance} ${limitText(current)}. ${accounting}`.trim();
}
