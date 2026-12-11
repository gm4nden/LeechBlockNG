import {Budget, sameAccounting} from './simulation-budget.mjs';
import {DAY, MINUTE, compileSchedule, scheduleActive, nextScheduleChange} from './simulation-time.mjs';
import {matchesPage} from './matching.mjs';

const nonnegative = value => Math.max(0, Number(value) || 0);
// Engine state and duration deadlines use an elapsed ledger. Schedule queries
// and public epoch timestamps use the independently sampled civil clock.
const wallTime = (clock, time) => time == null ? null : time + clock.offset;
const elapsedTime = (clock, time) => time == null ? null : time - clock.offset;
const scheduleAt = (schedule, time, clock) => scheduleActive(schedule, wallTime(clock, time));
const nextScheduleAt = (schedule, time, clock) => elapsedTime(clock, nextScheduleChange(schedule, wallTime(clock, time)));

// A migrated Classic delay admits one tab on one host, ignoring the optional
// www prefix and port as the original evaluator did. Older migrated archives
// did not yet carry an explicit admission-scope flag.
export function legacyEntryHost(url) {
  try { return new URL(url).hostname.replace(/^www\./i, '').toLowerCase(); }
  catch { return ''; }
}
export function isLegacyEntry(rule, config) {
  return rule.kind === 'entry' && (rule.legacyEntry ?? (rule.legacySet != null &&
    /delayed\.html\?\$S&\$U$/.test(config.legacy?.options?.[`blockURL${rule.legacySet}`] ?? '')));
}
// Historical projections included delays configured to block only on a real
// navigation. In that case an already-open document may stay open when the
// schedule starts; an explicit request is still subject to the delay.
const legacyEntryEligible = (tab, rule) => !!tab?.legacyVisit && !tab.legacyVisit.done.has(rule.id) &&
  (rule.legacyActiveBlock || tab.legacyVisit.navigationRules.has(rule.id));
const qualified = (basis, tab) => {
  if (tab.gated || tab.legacyWait) return false;
  switch (basis) {
    case 'audio': return tab.audio;
    case 'focused': return tab.focused;
    case 'focused-audio': return tab.focused && tab.audio;
    default: return true;
  }
};
const normalizeTime = value => typeof value === 'number' ? value : new Date(value).getTime();
const minimum = (...values) => values.reduce((min, n) => n != null && (min == null || n < min) ? n : min, null);
const pluralMinutes = duration => `${duration / MINUTE} min`;

function mergeIntervals(intervals) {
  const union = [];
  for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
    const last = union.at(-1);
    if (last && last[1] >= start) last[1] = Math.max(last[1], end);
    else union.push([start, end]);
  }
  return union;
}

// A legacy OR limit accrues outside the configured blocked hours, on the
// selected weekdays. An overnight band also applies on the day it carries into.
function countSchedule(rule, schedule) {
  if (rule.kind !== 'budget' || rule.combine !== 'or') return schedule;
  const days = new Set(rule.schedule?.flatMap(window => window.days) ?? []);
  if (!rule.schedule?.length) for (let day = 0; day < 7; day++) days.add(day);
  for (const [start, end] of schedule) {
    for (let day = Math.floor(start / DAY); day < end / DAY; day++) days.add(day);
  }
  return compileSchedule([{days: [...days], start: '00:00', end: '24:00'}]);
}

function makeSite(site, rules, saved) {
  const repeats = new Map(), repeatObligations = new Set();
  for (const rule of rules) {
    if (rule.kind !== 'repeat') continue;
    const prior = saved?.repeats?.[rule.id];
    repeats.set(rule.id, prior?.counted ?? 0);
    if (prior?.due) repeatObligations.add(rule.id);
  }
  return {
    ...site, rules, tabs: new Map(), visiting: false, visitEntry: false, wait: null,
    legacyEntries: rules.filter(rule => rule.kind === 'entry' && rule.legacyEntry),
    state: 'closed', counted: 0, requested: false, focused: false, suspended: false,
    matchedTabCount: 0, lastMatched: true, lockdownUntil: saved?.lockdownUntil ?? null, overrideUntil: saved?.overrideUntil ?? null,
    entryDone: new Set(), passwordRules: new Set(), overrideApplied: false, response: null, warning: null, nextWarning: null,
    repeats, repeatObligations,
    requestedFor(rule) {
      if (this.suspended) return false;
      if (!rule.basis || rule.basis === this.basis) return this.requested;
      for (const tab of this.tabs.values()) if (tab.matched && qualified(rule.basis, tab)) return true;
      return false;
    },
    inactiveFor(rule) {
      if (this.requestedFor(rule)) return false;
      if (!this.suspended) for (const tab of this.tabs.values()) {
        if (tab.matched && (tab.gated || tab.legacyWait)) return false;
      }
      return true;
    },
  };
}

function exclusion(site, tab) {
  if (tab.metadataUnknown || tab.url && !(site.matchKey && tab.matchKey === site.matchKey) && !matchesPage(site, tab)) return 'Page does not match this website';
  if (site.privacy === 'private' && !tab.private) return 'Private tabs only';
  if (site.privacy === 'normal' && tab.private) return 'Normal tabs only';
  if (site.tabScope === 'active' && !tab.focused) return 'Active tabs only';
  if (site.tabScope === 'background' && tab.focused) return 'Background tabs only';
  return null;
}

function updateTab(site, tab, action) {
  if (action.url !== undefined && action.url !== tab.url) {
    tab.title = tab.text = tab.referrer = '';
    tab.matchKey = null;
  }
  for (const key of ['url', 'title', 'text', 'referrer']) if (action[key] !== undefined) tab[key] = action[key] ?? '';
  if (action.matchKey !== undefined) tab.matchKey = action.matchKey;
  if (action.metadataUnknown !== undefined) tab.metadataUnknown = Boolean(action.metadataUnknown);
  if (action.visitPending !== undefined) tab.visitPending = Boolean(action.visitPending);
  if (action.waitPending !== undefined) tab.waitPending = Boolean(action.waitPending);
  for (const key of ['private', 'focused', 'audio']) if (action[key] !== undefined) tab[key] = Boolean(action[key]);
  if (action.gated !== undefined) tab.gated = Boolean(action.gated);
  if (action.waitGate !== undefined) tab.waitGate = Boolean(action.waitGate);
  tab.excludedReason = exclusion(site, tab);
  tab.matched = tab.excludedReason === null;
}

function updateActivity(site) {
  const previous = site.visiting;
  site.requested = false;
  site.focused = false;
  site.matchedTabCount = 0;
  site.visiting = false;
  for (const tab of site.tabs.values()) {
    if (!tab.matched) {
      site.visiting ||= Boolean(tab.visitPending);
      continue;
    }
    site.visiting = true;
    ++site.matchedTabCount;
    if (!site.suspended) {
      site.requested ||= qualified(site.basis, tab);
      site.focused ||= tab.focused;
    }
  }
  if (site.tabs.size) site.lastMatched = site.matchedTabCount > 0;
  if (!site.matchedTabCount) site.wait = null;
  if (!site.visiting) {
    site.visitEntry = false;
    site.entryDone.clear();
    site.passwordRules.clear();
  } else if (!previous) site.visitEntry = true;
}

const overridden = (site, rule, time) => site.overrideUntil > time && rule.allowOverride === true;
const passwordAdmitted = (site, rule) => rule.allowPassword === true && site.passwordRules.has(rule.id);
const bypassed = (site, rule, time) => overridden(site, rule, time) || passwordAdmitted(site, rule);
const isHardRule = rule => rule.enabled && (rule.kind === 'block' || rule.budget);

function bindingSchedule(rule, exhausted) {
  if (rule.kind === 'block') return rule.compiledSchedule;
  if (rule.combine === 'or') return exhausted ? rule.countSchedule : rule.compiledSchedule;
  return exhausted ? rule.compiledSchedule : [];
}

function hardRuleBinds(rule, time) {
  return isHardRule(rule) && scheduleAt(bindingSchedule(rule, rule.budget && !rule.budget.usable(time)), time, rule.clock);
}

const repeatDue = (site, rule) => rule.kind === 'repeat' && rule.active && nonnegative(rule.interval) > 0 &&
  (site.repeatObligations.has(rule.id) || site.repeats.get(rule.id) >= rule.interval * MINUTE);
const entryDue = (site, rule) => site.visitEntry && rule.kind === 'entry' && !rule.legacyEntry && rule.active && !site.entryDone.has(rule.id);
const deferredEntry = (site, time) => site.rules.some(r => entryDue(site, r) && overridden(site, r, time));

// Gate one site (not each tab). If several waits bind simultaneously, one
// wait satisfying every requirement suffices; a pending repeat takes priority
// over a new visit's entry gate.
function gating(site, time) {
  const repeats = site.rules.filter(r => repeatDue(site, r) && !overridden(site, r, time));
  const entries = site.rules.filter(r => r.kind === 'entry');
  const activeEntries = entries.filter(r => r.active);
  const due = repeats.length ? repeats : activeEntries.filter(r => entryDue(site, r) && !overridden(site, r, time));
  if (!due.length) return null;
  const inherited = Math.max(0, ...(activeEntries.length ? activeEntries : entries).map(r => nonnegative(r.seconds)));
  const duration = Math.max(...due.map(r => r.kind === 'entry' ? nonnegative(r.seconds) : r.waitSeconds == null ? inherited : nonnegative(r.waitSeconds))) * 1000;
  return makeWait(due, duration, site.wait);
}

function makeWait(due, duration, previous) {
  const signature = due.map(r => r.id).join('\0');
  if (previous?.signature === signature) return previous;
  return {
    signature, due, duration, kind: due[0].kind, stage: 'click', end: null,
    requireFocus: due.some(r => r.requireFocus), autoStart: due.every(r => r.autoStart), autoContinue: due.every(r => r.autoContinue),
  };
}

// The preview interrupts access at the simulated boundary. Installed waits
// start only after Firefox has actually gated the relevant documents.
function waitReady(site, tab) {
  if (!site.requireGate) return true;
  if (tab) return tab.waitGate;
  for (const tab of site.tabs.values()) if ((tab.matched || tab.visitPending || tab.waitPending) && !tab.waitGate) return false;
  return true;
}

function startWait(site, time, tab) {
  const wait = tab ? tab.legacyWait : site.wait;
  if (site.suspended || wait?.stage !== 'click' || !waitReady(site, tab) || wait.requireFocus && !(tab ? tab.focused : site.focused)) return false;
  wait.stage = 'waiting';
  wait.startRequested = false;
  wait.end = time + wait.duration;
  return true;
}

function completeWait(site, time) {
  for (const rule of site.wait.due) if (rule.kind === 'repeat') {
    site.repeats.set(rule.id, 0);
    site.repeatObligations.delete(rule.id);
  }
  // Completing a repeat can satisfy this visit's entry wait as before, but
  // cannot silently consume an entry gate temporarily deferred by override.
  for (const rule of site.rules) if (rule.kind === 'entry' && !rule.legacyEntry && !overridden(site, rule, time)) site.entryDone.add(rule.id);
  site.visitEntry = deferredEntry(site, time);
  site.wait = null;
  site.state = 'allowed';
}

function completeLegacyWait(tab) {
  for (const rule of tab.legacyWait.due) tab.legacyVisit.done.add(rule.id);
  tab.legacyWait = null;
}

function clearLegacyWaits(site) {
  if (!site.legacyEntries.length) return;
  for (const tab of site.tabs.values()) tab.legacyWait = null;
  updateActivity(site);
}

function settleLegacy(site, now) {
  if (!site.legacyEntries.length) return;
  let allowed = false, first = null;
  for (const tab of site.tabs.values()) {
    if (!tab.matched) {
      tab.legacyWait = null;
      continue;
    }
    let due, seconds = 0;
    for (const rule of site.legacyEntries) {
      if (!rule.active || !legacyEntryEligible(tab, rule) || overridden(site, rule, now)) continue;
      (due ??= []).push(rule);
      seconds = Math.max(seconds, rule.seconds);
    }
    tab.legacyWait = due ? makeWait(due, seconds * 1000, tab.legacyWait) : null;
    const wait = tab.legacyWait;
    if (wait) {
      if (wait.requireFocus && (site.suspended || !tab.focused) && wait.stage === 'waiting') {
        wait.stage = 'click';
        wait.end = null;
      }
      if (wait.stage === 'click' && wait.autoStart) startWait(site, now, tab);
      if (wait.stage === 'waiting' && now >= wait.end) {
        if (wait.autoContinue) completeLegacyWait(tab);
        else wait.stage = 'continue';
      }
    }
    allowed ||= !tab.legacyWait;
    first ??= tab.legacyWait;
  }
  // Charge shared allowance from admitted tabs only, even while another
  // matching tab is waiting on its own Classic entry gate.
  updateActivity(site);
  if (!allowed && first) site.state = first.stage;
}

function displayedWait(site) {
  if (site.wait) return site.wait;
  if (site.state === 'allowed' || site.state === 'closed' || site.state === 'blocked') return null;
  for (const tab of site.tabs.values()) if (tab.legacyWait) return tab.legacyWait;
  return null;
}

function waitDetails(wait, now, ready) {
  return {
    waitSeconds: wait ? wait.stage === 'waiting' ? Math.max(0, (wait.end-now)/1000) : wait.stage === 'continue' ? 0 : wait.duration/1000 : null,
    gate: wait?.kind ?? null, gateName: wait?.due.map(r=>r.name).join(' + ') ?? null,
    waitRequireFocus: wait?.requireFocus ?? null, waitAutoContinue: wait?.autoContinue ?? null,
    waitReady: wait ? ready : null, waitAutoStart: wait?.autoStart ?? null, waitStartRequested: wait?.startRequested ?? false,
  };
}

const sameWait = (old, next) => old && next && ['signature','duration','requireFocus','autoStart','autoContinue'].every(key => old[key] === next[key]);
const sameEntry = (old, next) => old?.kind === 'entry' && ['legacyEntry','legacyActiveBlock','seconds','enabled','requireFocus','autoStart','autoContinue'].every(key => old[key] === next[key]) &&
  JSON.stringify(old.compiledSchedule) === JSON.stringify(next.compiledSchedule);

const sameFields = (old, next, fields) => JSON.stringify(fields.map(key => old[key])) === JSON.stringify(fields.map(key => next[key]));
const selectorFields = ['patterns','exceptions','regexBlock','regexAllow','legacyMatch','legacyAllowLBWebsite','matchSubdomains','ignoreHash',
  'keywords','keywordMode','keywordScope','referrers','referrerMode','remoteURL','remoteSnapshotURL','remotePatterns','remoteExceptions','remoteKeywords','remoteReferrers'];
// All selector lists use unordered membership tests. Their order in the
// editor (or in a remotely loaded list) is not part of the selector identity.
export function selectorIdentity(site, {scope = true, ordered = false, privacy = site.privacy ?? 'any', tabScope = site.tabScope ?? 'any'} = {}) {
  const values = selectorFields.map(key => {
    const value = site[key];
    return !ordered && Array.isArray(value) ? [...new Set(value)].sort() : value;
  });
  if (scope) values.push(privacy,tabScope);
  return JSON.stringify(values);
}
const sameSelector = (old, next) => selectorIdentity(old) === selectorIdentity(next);
// Classic's ignoreHash excludes ordinary fragments, but hashbang routes
// remain part of the effective target.
export const navigationTargetFor = (site, url) => {
  const hash = url?.indexOf('#') ?? -1;
  return site.legacyMatch && site.ignoreHash && hash >= 0 && url[hash+1] !== '!' ? url.slice(0,hash) : url;
};
const samePasswordPolicy = (old, next) => old?.allowPassword === true && next.allowPassword === true &&
  sameFields(old, next, ['kind','enabled','allowOverride','basis','combine','amount','method','period','offset','rollover','legacyPeriod','earn','away','awayBasis','grants','compiledSchedule']);

function tabForWait(site, action) {
  if (action.tab != null) return site.tabs.get(action.tab);
  if (site.tabs.has('main')) return site.tabs.get('main');
  for (const tab of site.tabs.values()) if (tab.legacyWait) return tab;
}

function blockResponse(site) {
  const action = site.blockAction ?? 'block';
  return {
    action,
    redirectUrl: action === 'redirect' ? site.redirectUrl ?? '' : action === 'blank' ? 'about:blank' : null,
    filter: action === 'filter' ? site.filter ?? 'blur' : null,
    muted: action === 'filter' && Boolean(site.mute),
  };
}

function canAdmitPassword(site, time) {
  if (site.state !== 'blocked' || site.lockdownUntil > time || site.blockAction !== 'password' || !site.blockPassword) return false;
  const bindings = site.rules.filter(r => hardRuleBinds(r, time));
  return bindings.length > 0 && bindings.every(r => r.allowPassword === true);
}

function settle(site, now) {
  site.overrideApplied = false;
  if (!site.matchedTabCount) {
    clearLegacyWaits(site);
    site.state = site.tabs.size ? 'allowed' : 'closed';
    if (site.response?.action !== 'close') site.response = null;
    return null;
  }
  const hard = site.rules.filter(r => hardRuleBinds(r, now));
  site.overrideApplied = site.rules.some(r => overridden(site, r, now) && (hard.includes(r) || repeatDue(site, r) || entryDue(site, r)));
  if (site.lockdownUntil > now || hard.some(r => !bypassed(site, r, now))) {
    site.state = 'blocked';
    site.wait = null;
    clearLegacyWaits(site);
    site.response = blockResponse(site);
    if (site.response.action === 'close') {
      for (const [id, tab] of site.tabs) if (tab.matched) site.tabs.delete(id);
      updateActivity(site);
      site.state = site.tabs.size ? 'allowed' : 'closed';
      return `${site.name}: blocked tabs closed`;
    }
    return null;
  }
  site.response = null;
  site.wait = gating(site, now);
  if (!site.wait) {
    site.visitEntry = deferredEntry(site, now);
    site.state = 'allowed';
    settleLegacy(site, now);
    return null;
  }
  clearLegacyWaits(site);
  const wait = site.wait;
  if (wait.requireFocus && !site.focused && wait.stage === 'waiting') {
    wait.stage = 'click';
    wait.end = null;
    wait.startRequested = false;
  }
  if (wait.stage === 'click' && (wait.autoStart || wait.startRequested)) startWait(site, now);
  if (wait.stage === 'waiting' && now >= wait.end && waitReady(site)) {
    if (wait.autoContinue) {
      completeWait(site, now);
      settleLegacy(site, now);
      return null;
    }
    wait.stage = 'continue';
  }
  site.state = wait.stage;
  return null;
}

// Forecast no additional spending. Between finite balance/timer changes the
// blocking conditions form a weekly union of schedules. Jump across a covered
// week directly to the next balance/timer change (possibly months in the future).
function earliestClear(subjects, now, availability, raw, includeLockdown = false) {
  const clock = subjects[0][0].clock;
  let cursor = now;
  if (includeLockdown) for (const [site] of subjects) {
    if (site.lockdownUntil > cursor) cursor = site.lockdownUntil;
  }
  while (true) {
    let nextPhase = null;
    const intervals = [];
    for (const [site, rules] of subjects) for (const rule of rules) {
      if (!raw && passwordAdmitted(site, rule)) continue;
      if (!raw && overridden(site, rule, cursor)) {
        nextPhase = minimum(nextPhase, site.overrideUntil);
        continue;
      }
      const available = availability.get(rule.id);
      const exhausted = rule.budget && (available == null || available > cursor);
      if (exhausted && available != null) nextPhase = minimum(nextPhase, available);
      intervals.push(...bindingSchedule(rule, exhausted));
    }
    const union = mergeIntervals(intervals);
    if (!scheduleAt(union, cursor, clock)) return cursor;
    const change = nextScheduleAt(union, cursor, clock);
    if (change != null && (nextPhase == null || change < nextPhase)) return change;
    if (nextPhase == null) return null;
    cursor = nextPhase;
  }
}

function hardBindings(site, now, availability, raw = false) {
  if (site.tabs.size ? !site.matchedTabCount : raw && !site.lastMatched) return {bindings: [], nextTime: null};
  const rules = site.rules.filter(isHardRule);
  const bindings = rules.filter(r => hardRuleBinds(r, now) && (raw || !bypassed(site, r, now))).map(r => ({
    id: r.id, name: r.name, kind: r.kind, nextTime: earliestClear([[site, [r]]], now, availability, raw),
  }));
  const locked = site.lockdownUntil > now;
  if (locked) bindings.unshift({id: 'lockdown', name: 'Lockdown', kind: 'lockdown', nextTime: site.lockdownUntil});
  return {bindings, nextTime: bindings.length ? earliestClear([[site, rules]], now, availability, raw, locked) : null};
}

const nextActive = (schedule, time, clock) => scheduleAt(schedule, time, clock) ? time : nextScheduleAt(schedule, time, clock);

// Predict the next hard block while the current piecewise-constant activity
// persists. Reconsider before any earlier reset, grant or schedule change.
function impendingBlock(site, rule, now, rate) {
  if (!isHardRule(rule) || passwordAdmitted(site, rule)) return null;
  const from = overridden(site, rule, now) ? site.overrideUntil : now;
  let next = rule.kind === 'block' || rule.combine === 'or' ? nextActive(rule.compiledSchedule, from, rule.clock) : null;
  if (rule.budget) {
    const {counted, earning} = rate;
    let depletion, refill;
    if (!rule.budget.usable(now)) {
      depletion = now;
      refill = rule.budget.timeForBalance(now, 0, earning);
      // While still spending under override, regeneration may not increase the
      // balance. Its normal away basis already handles this activity.
    } else {
      depletion = rule.budget.depletionTime(now, counted);
      refill = rule.budget.nextRebalanceBoundary(now, counted, earning);
      const change = nextScheduleAt(rule.countSchedule, now, rule.clock);
      if (depletion != null && change != null && change <= depletion) depletion = null;
    }
    if (depletion != null) {
      const threshold = nextActive(bindingSchedule(rule, true), Math.max(from, depletion), rule.clock);
      const releaseStops = rule.budget.method === 'rolling' && rule.budget.usable(now) && rule.budget.rawBalance(now) === 0;
      if (threshold != null && (refill == null || threshold < refill || releaseStops && threshold === refill)) next = minimum(next, threshold);
    }
  }
  return next > now ? next : null;
}

function impendingLegacyEntry(site, tab, rule, now) {
  if (!rule.enabled || !rule.legacyWarn || tab.legacyVisit.done.has(rule.id)) return null;
  const from = overridden(site, rule, now) ? site.overrideUntil : now;
  const next = nextActive(rule.compiledSchedule, from, rule.clock);
  return next > now ? next : null;
}

function scenarioLabel(site, action) {
  switch (action.type) {
    case 'open': return `${site.name}: open tab${action.tab ? ` ${action.tab}` : ''}`;
    case 'close': return `${site.name}: close tab${action.tab ? ` ${action.tab}` : ''}`;
    case 'activity': {
      const detail = [action.focused === undefined ? '' : action.focused ? 'focused' : 'background', action.audio === undefined ? '' : action.audio ? 'audio playing' : 'silent', action.url === undefined ? '' : 'page changed', action.private === undefined ? '' : action.private ? 'private' : 'normal'].filter(Boolean).join(', ');
      return `${site.name}: ${detail || 'activity unchanged'}`;
    }
    case 'click': return `${site.name}: start wait`;
    case 'continue': return `${site.name}: continue`;
    case 'lockdown': return `${site.name}: lockdown for ${action.minutes} min`;
    case 'override': return `${site.name}: override for ${action.minutes} min`;
    case 'cancel-lockdown': return `${site.name}: lockdown cancelled`;
    case 'cancel-override': return `${site.name}: override cancelled`;
    case 'password': return `${site.name}: password attempt`;
    default: return action.type;
  }
}

const stateLabel = (site, state) => {
  if (site.state === state) return null;
  switch (site.state) {
    case 'blocked': return `${site.name}: hard block`;
    case 'click': return `${site.name}: ${displayedWait(site).kind === 'repeat' ? 'interruption due' : 'entry delay'} — waiting for click`;
    case 'waiting': return `${site.name}: ${displayedWait(site).duration / 1000}s ${displayedWait(site).kind === 'repeat' ? 're-entry' : 'entry'} wait running`;
    case 'continue': return `${site.name}: wait completed — Continue required`;
    case 'allowed': return `${site.name}: access granted`;
    case 'closed': return `${site.name}: all tabs closed`;
    default: return null;
  }
};

/**
 * Durable accounting uses epoch milliseconds and unrounded millisecond debit.
 * It contains no tabs, URLs, password admission, or entry visit permission.
 * A fresh engine ages a checkpoint to start with no open tabs, then the caller
 * reconciles observed tabs. For a live configuration edit, use reconfigure to
 * retain the current visit and unchanged waits without persisting browsing data.
 *
 * A checkpoint with incompatible accounting identity cannot be restored until
 * the settings transaction explicitly converts it. Conversion holds known
 * spend for the new method, not invented history.
 */
export function convertCheckpoint(checkpoint, config) {
  const converted = structuredClone(checkpoint);
  const notices = [];
  const elapsed = checkpoint.elapsedTime ?? checkpoint.time;
  const clock = {offset: checkpoint.time - elapsed, highWater: checkpoint.civilHighWater ?? checkpoint.time};
  for (const rule of config.rules) {
    if (rule.kind !== 'budget') continue;
    const saved = converted.budgets[rule.id];
    if (!saved || sameAccounting(rule, saved)) continue;
    if (sameAccounting(rule, saved, clock.highWater)) {
      converted.budgets[rule.id] = new Budget(rule, elapsed, undefined, saved, clock).checkpoint(elapsed);
      continue;
    }
    const replacement = Budget.convert(rule, elapsed, saved, clock);
    converted.budgets[rule.id] = replacement;
    const expiry = rule.method === 'rolling' ? wallTime(clock, replacement.heldUntil)
      : rule.method === 'anchored' && replacement.anchor != null ? wallTime(clock, replacement.anchor + replacement.period)
      : rule.method === 'fixed' ? replacement.reset : null;
    notices.push(`${rule.name ?? rule.id}: accounting method, period or alignment changed. Carry forward ${saved.spent / MINUTE} min of known consumption${expiry == null ? '' : ` until ${new Date(expiry).toLocaleString()}`} without assuming earlier usage or exact release history.`);
  }
  return {checkpoint: converted, notices};
}

export function createEngine(config, {start, startElapsed, seeds = {}, checkpoint, requireGate = false, extensionURL = ''} = {}) {
  return buildEngine(config, {start, startElapsed, seeds, checkpoint, requireGate, extensionURL});
}

function buildEngine(config, {start, startElapsed, seeds = {}, checkpoint, onEvent, liveSites, liveLegacyVisits, liveRules, requireGate, extensionURL = ''}) {
  const record = onEvent;
  onEvent = null;
  const initial = normalizeTime(start ?? checkpoint?.time);
  if (!Number.isFinite(initial)) throw new RangeError('Preview requires a valid start date and time.');
  let now = checkpoint?.elapsedTime ?? checkpoint?.time ?? initial;
  const savedWall = checkpoint?.time ?? initial;
  const clock = {offset: savedWall - now, highWater: checkpoint?.civilHighWater ?? savedWall};
  if (!Number.isFinite(now) || !Number.isFinite(savedWall)) throw new RangeError('Invalid usage checkpoint clock.');
  const rules = config.rules.map(rule => {
    const compiledSchedule = compileSchedule(rule.schedule);
    const legacyEntry = isLegacyEntry(rule,config);
    const legacyActiveBlock = !legacyEntry || config.legacy?.options?.[`activeBlock${rule.legacySet}`] !== false;
    return {
      ...rule, legacyEntry, legacyActiveBlock, legacyWarn:legacyEntry && (config.legacy?.options?.warnImmediate !== true || legacyActiveBlock),
      clock, compiledSchedule, countSchedule: countSchedule(rule, compiledSchedule), active: false,
      budget: rule.kind === 'budget' ? new Budget(rule, now, seeds[rule.id], checkpoint?.budgets[rule.id], clock) : null,
    };
  });
  const sites = new Map(config.sites.map(site => [site.id, {...makeSite(site, rules.filter(rule => rule.members.includes(site.id)), checkpoint?.sites[site.id]), clock, requireGate}]));
  const budgetRules = rules.filter(r => r.budget);
  // Classic delay admission belongs to the physical tab, not a website
  // group. One converted rule can cover several disjoint same-host paths.
  const legacyRules = rules.filter(rule => rule.legacyEntry);
  const legacyVisits = new Map();
  if (legacyRules.length && liveLegacyVisits) {
    const unchanged = new Set(legacyRules.filter(rule => sameEntry(liveRules.find(old => old.id === rule.id), rule)).map(rule => rule.id));
    // A new countdown policy need not preserve the remaining time, but an
    // outstanding navigation-only obligation survives while its rule is active
    // and at least one of its original matching selectors still applies.
    const activeNavigation = new Map(legacyRules.filter(rule => !rule.legacyActiveBlock && rule.enabled &&
      scheduleAt(rule.countSchedule, now, clock)).map(rule => [rule.id,rule]));
    const retainObligations = (obligations, done) => new Map([...obligations].flatMap(([ruleId,members]) => {
      const rule = activeNavigation.get(ruleId);
      if (!rule || done.has(ruleId)) return [];
      const retained = members.filter(id => rule.members.includes(id) && sites.has(id) &&
        sameSelector(liveSites.get(id),sites.get(id)));
      return retained.length ? [[ruleId,retained]] : [];
    }));
    for (const [id, visit] of liveLegacyVisits) legacyVisits.set(id, {
      host: visit.host, navigation: visit.navigation, observedAddress: visit.observedAddress,
      done: new Set([...visit.done].filter(id => unchanged.has(id))),
      navigationRules: retainObligations(visit.navigationRules,visit.done),
      navigationTarget: visit.navigationTarget,
      navigationCandidates: retainObligations(visit.navigationCandidates,visit.done),
    });
  }
  // Classic Statistics tracks lifetime use independently of the allowance
  // window, including time spent outside the schedule. Only the installed
  // bridge supplies a baseline for legacy identities.
  const statistics = new Map();
  for (const rule of rules) if (rule.legacySet) {
    const saved = checkpoint?.statistics?.[rule.id] ?? seeds[rule.id]?.statistics;
    if (saved) statistics.set(rule.id,{rule,start:saved.start,total:saved.total});
  }
  let clockOffset = new Date(savedWall).getTimezoneOffset();
  if (checkpoint?.clockOffset !== undefined && checkpoint.clockOffset !== clockOffset) {
    for (const rule of budgetRules) rule.budget.refreshClock(now);
  }
  const ratesFor = () => budgetRules.map(rule => ({
    rule,
    counted: rule.active && rule.members.some(id => {
      const site = sites.get(id);
      return site?.state === 'allowed' && site.requestedFor(rule);
    }),
    earning: rule.budget.earning(sites),
  }));

  function updateWarnings(changes) {
    const warningSites = [...sites.values()].filter(site => site.warningSeconds > 0 || site.warning);
    if (!warningSites.length) return;
    const rates = new Map(ratesFor().map(rate => [rate.rule.id, rate]));
    for (const site of warningSites) {
      const previous = site.warning;
      site.warning = site.nextWarning = null;
      if (site.legacyEntries.length) for (const tab of site.tabs.values()) tab.warning = null;
      if (site.state === 'allowed' && site.matchedTabCount && !site.suspended && site.warningSeconds > 0) {
        let time = null, limiting = null;
        for (const rule of site.rules) {
          const candidate = impendingBlock(site, rule, now, rates.get(rule.id));
          if (candidate != null && (time == null || candidate < time)) {
            time = candidate;
            limiting = rule;
          }
        }
        const warningFor = (at, rule) => {
          if (at == null) return null;
          const onset = at - nonnegative(site.warningSeconds) * 1000;
          if (onset <= now) return {time:at, seconds:(at-now)/1000, ruleId:rule.id, ruleName:rule.name};
          site.nextWarning = minimum(site.nextWarning, Math.ceil(onset));
          return null;
        };
        if (!site.legacyEntries.length) site.warning = warningFor(time, limiting);
        else for (const tab of site.tabs.values()) {
          if (!tab.matched || tab.legacyWait || tab.gated) continue;
          let tabTime = time, tabRule = limiting;
          for (const rule of site.legacyEntries) {
            const candidate = impendingLegacyEntry(site, tab, rule, now);
            if (candidate != null && (tabTime == null || candidate < tabTime)) {
              tabTime = candidate;
              tabRule = rule;
            }
          }
          tab.warning = warningFor(tabTime, tabRule);
          if (tab.warning && (!site.warning || tab.warning.time < site.warning.time)) site.warning = tab.warning;
        }
      }
      if (site.warning && (previous?.time !== site.warning.time || previous.ruleId !== site.warning.ruleId)) changes?.push(`${site.name}: advance warning — ${site.warning.ruleName}`);
      else if (previous && !site.warning) changes?.push(`${site.name}: warning cleared`);
    }
  }

  function settleAll() {
    const changes = onEvent ? [] : null;
    for (const rule of rules) {
      const wasActive = rule.active;
      rule.active = Boolean(rule.enabled && scheduleAt(rule.countSchedule, now, clock));
      if (wasActive && rule.legacyEntry && !rule.legacyActiveBlock && !rule.active)
        for (const visit of legacyVisits.values()) {
          visit.navigationRules.delete(rule.id);
          visit.navigationCandidates.delete(rule.id);
        }
    }
    for (const site of sites.values()) {
      for (const [field, label] of [['lockdownUntil', 'lockdown'], ['overrideUntil', 'override']]) {
        if (site[field] != null && site[field] <= now) {
          site[field] = null;
          changes?.push(`${site.name}: ${label} expired`);
        }
      }
      for (const rule of site.rules) if (repeatDue(site, rule)) site.repeatObligations.add(rule.id);
      const previous = site.state;
      const response = settle(site, now);
      if (response) changes?.push(response);
      const label = changes && stateLabel(site, previous);
      if (label) changes.push(label);
    }
    updateWarnings(changes);
    return changes;
  }

  function nextAccessTime(siteIds, {includeFilters = false} = {}) {
    if (!siteIds.length) return null;
    const availability = new Map(), subjects = [];
    for (const id of siteIds) {
      const site = sites.get(id);
      if (!includeFilters && site.blockAction === 'filter') continue;
      const hardRules = site.rules.filter(isHardRule);
      for (const rule of hardRules) if (rule.budget && !availability.has(rule.id)) {
        availability.set(rule.id, rule.budget.timeForBalance(now, 0, rule.budget.earning(sites)));
      }
      subjects.push([site, hardRules]);
    }
    return subjects.length ? wallTime(clock, earliestClear(subjects, now, availability, false, true)) : wallTime(clock, now);
  }

  // A forecast describes the first common hard-block opening, not the
  // completion of outstanding entry/re-entry requirements. A same-site hard
  // block can conceal those requirements until it releases.
  function waitMayDelayAccess(siteIds, tabId, at) {
    const time = elapsedTime(clock, at);
    return siteIds.some(id => {
      const site = sites.get(id), tab = site.tabs.get(tabId);
      return site.rules.some(rule => {
        if (!rule.enabled || overridden(site, rule, time) || !scheduleAt(rule.countSchedule, time, clock)) return false;
        if (rule.kind === 'repeat') return nonnegative(rule.interval) > 0 &&
          (site.repeatObligations.has(rule.id) || site.repeats.get(rule.id) >= rule.interval * MINUTE);
        if (rule.kind !== 'entry') return false;
        if (rule.legacyEntry) {
          if (!legacyEntryEligible(tab,rule)) return false;
          if (rule.legacyActiveBlock) return true;
          const boundary = nextScheduleAt(rule.compiledSchedule,now,clock);
          return boundary == null || time < boundary;
        }
        return site.visitEntry && !site.entryDone.has(rule.id);
      });
    });
  }

  function snapshot() {
    const budgetSnapshots = new Map(), availability = new Map();
    for (const rule of budgetRules) {
      const earning = rule.budget.earning(sites);
      budgetSnapshots.set(rule.id, rule.budget.snapshot(now, rule.active, earning));
      availability.set(rule.id, rule.budget.timeForBalance(now, 0, earning));
    }
    const displayBindings = bindings => bindings.map(binding => ({...binding, nextTime: wallTime(clock, binding.nextTime)}));
    const displayWarning = warning => warning ? {...warning, time:wallTime(clock,warning.time)} : null;
    return Object.fromEntries([...sites].map(([id, site]) => {
      const budgets = site.rules.filter(r => r.budget).map(r => budgetSnapshots.get(r.id));
      const active = budgets.filter(b => b.active);
      const {bindings, nextTime} = hardBindings(site, now, availability);
      // Keep actual zero distinct from no budget and expose sustained rolling
      // availability even at zero (time returning matches time consumed).
      const remainingMinutes = active.length && (!site.tabs.size || site.matchedTabCount) ? Math.min(...active.map(b => b.balance)) : null;
      const shownWait = displayedWait(site), ready = shownWait && waitReady(site);
      return [id, {
        id, state: site.state, countedMinutes: site.counted / MINUTE,
        ...waitDetails(shownWait,now,ready),
        remainingMinutes, bindings: displayBindings(bindings), nextTime: wallTime(clock, nextTime), budgets,
        protectionBindings: displayBindings(site.overrideUntil || site.passwordRules.size || !site.lastMatched ? hardBindings(site, now, availability, true).bindings : bindings),
        tabCount: site.tabs.size, matchedTabCount: site.matchedTabCount, focused: site.focused, suspended: site.suspended, qualifying: site.requested && site.state === 'allowed',
        tabs: [...site.tabs].map(([id, {legacyVisit,legacyVisitId,legacyWait,warning,...tab}]) => {
          const wait = tab.matched && site.state !== 'blocked' ? site.wait ?? legacyWait : null;
          return {id,...tab,state:!tab.matched?'allowed':site.state==='blocked'?'blocked':wait?.stage??'allowed',...waitDetails(wait,now,site.wait ? ready : tab.waitGate || !site.requireGate),
            ...(site.legacyEntries.length ? {warning:displayWarning(warning)} : {})};
        }),
        lockdownUntil: wallTime(clock, site.lockdownUntil), overrideUntil: wallTime(clock, site.overrideUntil), overrideApplied: site.overrideApplied,
        passwordAvailable: canAdmitPassword(site, now), passwordGranted: site.passwordRules.size > 0,
        blockAction: site.blockAction ?? 'block', redirectUrl: site.redirectUrl ?? '', filter: site.filter ?? 'blur', mute: Boolean(site.mute),
        response: site.response ? {...site.response} : null, warning: displayWarning(site.warning),
        repeats: site.rules.filter(r => r.kind === 'repeat').map(r => ({id: r.id, name: r.name, active: r.active, countedMinutes: site.repeats.get(r.id) / MINUTE, intervalMinutes: r.interval})),
      }];
    }));
  }

  const emit = label => onEvent?.({time: wallTime(clock, now), label, sites: snapshot()});
  const allQuiescent = () => {
    for (const site of sites.values()) {
      if (site.matchedTabCount && !site.suspended || site.wait?.stage === 'waiting') return false;
      if (site.legacyEntries.length) for (const tab of site.tabs.values()) if (tab.legacyWait?.stage==='waiting') return false;
    }
    return true;
  };

  function scheduleBoundary(rule, schedule, key) {
    if (rule[key] === undefined || rule[key] != null && rule[key] <= now) rule[key] = nextScheduleAt(schedule, now, clock);
    return rule[key];
  }

  function advance(target) {
    if (!Number.isFinite(target) || target < now) throw new RangeError('Preview duration must be a finite nonnegative value.');
    while (now < target) {
      if (!onEvent && allQuiescent()) {
        // No matched activity needs the intermediate boundaries, but a
        // navigation-only eligibility from an earlier active period must
        // not survive an unobserved inactive interval.
        for (const rule of legacyRules) if (!rule.legacyActiveBlock && rule.active) {
          const boundary = nextScheduleAt(rule.compiledSchedule, now, clock);
          if (boundary != null && boundary <= target)
            for (const visit of legacyVisits.values()) {
              visit.navigationRules.delete(rule.id);
              visit.navigationCandidates.delete(rule.id);
            }
        }
        for (const rule of budgetRules) rule.budget.advanceIdle(now, target, rule.budget.earning(sites));
        now = target;
        clock.highWater = Math.max(clock.highWater, wallTime(clock, now));
        settleAll();
        break;
      }
      let next = target;
      let boundaries = onEvent ? [] : null;
      const consider = (time, label) => {
        if (time == null || time <= now || time > next) return;
        if (time < next) {
          next = time;
          if (boundaries) boundaries.length = 0;
        }
        if (label) boundaries?.push(label);
      };
      for (const rule of rules) if (rule.enabled) {
        consider(scheduleBoundary(rule, rule.compiledSchedule, 'nextSchedule'), onEvent && `${rule.name}: schedule boundary`);
        if (rule.countSchedule !== rule.compiledSchedule) consider(scheduleBoundary(rule, rule.countSchedule, 'nextCountSchedule'), onEvent && `${rule.name}: selected day boundary`);
      }
      const rates = ratesFor();
      for (const rate of rates) consider(rate.rule.budget.nextBoundary(now, rate.counted, rate.earning), onEvent && `${rate.rule.name}: allowance boundary`);
      for (const site of sites.values()) {
        consider(site.lockdownUntil);
        consider(site.overrideUntil);
        consider(site.nextWarning);
        if (site.wait?.stage === 'waiting' && waitReady(site)) consider(Math.ceil(site.wait.end), onEvent && `${site.name}: wait elapsed`);
        if (site.legacyEntries.length) for (const tab of site.tabs.values()) {
          if (tab.legacyWait?.stage === 'waiting' && waitReady(site, tab)) consider(Math.ceil(tab.legacyWait.end),onEvent && `${site.name}: tab entry wait elapsed`);
        }
        if (site.state === 'allowed') for (const rule of site.rules) {
          if (rule.kind !== 'repeat' || !rule.active || !(rule.interval > 0) || !site.requestedFor(rule)) continue;
          const remainder = rule.interval * MINUTE - site.repeats.get(rule.id);
          if (remainder > 0) consider(now + Math.ceil(remainder), onEvent && `${site.name}: ${rule.name} threshold`);
        }
      }
      const elapsed = next - now;
      // A newly observed, not-yet-gated matching document also pauses a wait
      // that was already running for another tab in the same website.
      if (requireGate) for (const site of sites.values()) {
        if (site.wait?.stage === 'waiting' && !waitReady(site)) site.wait.end += elapsed;
        if (site.legacyEntries.length) for (const tab of site.tabs.values()) {
          if (tab.legacyWait?.stage === 'waiting' && !waitReady(site, tab)) tab.legacyWait.end += elapsed;
        }
      }
      for (const {rule, counted, earning} of rates) rule.budget.advance(now, elapsed, counted, earning);
      for (const stat of statistics.values()) if (stat.rule.members.some(id => {
        const site = sites.get(id);
        return (site?.state === 'allowed' || site?.response?.action === 'filter') && site.requestedFor(stat.rule);
      })) stat.total += elapsed;
      for (const site of sites.values()) if (site.state === 'allowed') {
        if (site.requested) site.counted += elapsed;
        for (const rule of site.rules) if (rule.kind === 'repeat' && rule.active && rule.interval > 0 && site.requestedFor(rule)) {
          const counted = site.repeats.get(rule.id) + elapsed;
          site.repeats.set(rule.id, counted);
          // Capture the obligation even if a schedule switches off at this
          // exact instant, or a later edit raises the interruption interval.
          if (counted >= rule.interval * MINUTE) site.repeatObligations.add(rule.id);
        }
      }
      now = next;
      const replenishments = onEvent ? [] : null;
      for (const rule of budgetRules) for (const event of rule.budget.replenish(now)) replenishments?.push(`${rule.name}: ${event}`);
      clock.highWater = Math.max(clock.highWater, wallTime(clock, now));
      const changes = settleAll();
      if (onEvent && (boundaries.length || replenishments.length || changes.length)) emit([...new Set([...boundaries, ...replenishments, ...changes])].join(' · '));
    }
  }

  function advanceTo(target, {idle = false, elapsed = Math.max(0, target - wallTime(clock, now))} = {}) {
    if (!Number.isFinite(target) || !Number.isFinite(elapsed) || elapsed < 0) throw new RangeError('Preview duration must be a finite nonnegative value.');
    const observedOffset = new Date(wallTime(clock, now)).getTimezoneOffset();
    if (observedOffset !== clockOffset) {
      for (const rule of rules) rule.nextSchedule = rule.nextCountSchedule = undefined;
      for (const rule of budgetRules) rule.budget.refreshClock(now);
      clockOffset = observedOffset;
      settleAll();
    }
    // A civil clock correction is not elapsed time. Rebase only the wall
    // mapping, and age calendar events if we skipped forward. Never replay
    // those events when crossing a previously observed wall instant again.
    const nextOffset = target - elapsed - now;
    if (nextOffset !== clock.offset) {
      clock.offset = nextOffset;
      const wall = wallTime(clock, now);
      if (wall > clock.highWater) {
        for (const rule of budgetRules) rule.budget.advanceCalendar(clock.highWater, wall);
        clock.highWater = wall;
      }
      for (const rule of rules) rule.nextSchedule = rule.nextCountSchedule = undefined;
      settleAll();
    }
    const elapsedTarget = now + elapsed;
    if (!idle || !elapsed) {
      advance(elapsedTarget);
      clockOffset = new Date(wallTime(clock, now)).getTimezoneOffset();
      return;
    }
    // Do not attribute an unobserved sleep gap to the last audio/focus sample.
    // A focus-required running wait is cancelled; a non-focus wait may elapse.
    const active = [];
    for (const site of sites.values()) if (!site.suspended) {
      active.push(site);
      site.suspended = true;
      updateActivity(site);
    }
    settleAll();
    advance(elapsedTarget);
    for (const site of active) {
      site.suspended = false;
      updateActivity(site);
    }
    settleAll();
    clockOffset = new Date(wallTime(clock, now)).getTimezoneOffset();
  }

  const tabAction = action => ['open', 'close', 'activity'].includes(action.type);
  function createTab(tabId, openerTabId) {
    if (!legacyRules.length) return;
    const opener = legacyVisits.get(openerTabId);
    legacyVisits.set(tabId, {host:opener?.host ?? '',done:new Set(opener?.done),navigation:0,
      navigationRules:new Map(),navigationCandidates:new Map(),observedAddress:false});
  }

  function observeVisit(id, url, {navigation, navigate=false, gated=false, navigationObligations, matchingSites, pendingSites=[], navigationIntervals} = {}) {
    if (url?.startsWith('view-source:')) url = url.slice(12);
    const prior = legacyVisits.get(id);
    // Match Classic's quick exits, including its own blocking pages and
    // optional documentation exemption. Other blockable schemes are real
    // departures even when URL.hostname is empty (file:, about:).
    const exempt = url === 'about:blank' || !/^(http|file|about|moz-extension)/i.test(url) ||
      extensionURL && ['blocked.html','delayed.html','password.html','website/gate.html'].some(page => url.startsWith(extensionURL + page)) ||
      config.legacy?.options?.allowLBWebsite !== false && url.startsWith('https://www.proginosko.com/leechblock/');
    const host = exempt ? prior?.host ?? '' : legacyEntryHost(url);
    let visit = prior;
    if (!visit || host !== visit.host) {
      visit = {host,done:new Set(),navigation:prior?.navigation ?? 0,navigationRules:new Map(),
        navigationCandidates:new Map(),observedAddress:prior?.observedAddress ?? false};
      legacyVisits.set(id,visit);
    }
    // The first real address after Firefox's restore placeholder may be a
    // gate, but only a real navigation (or an older, untyped restored gate)
    // can establish a new obligation. The session proof identifies what
    // the newer gate actually owed; a hard block alone does not imply one.
    const restored = !visit.observedAddress && gated;
    const navigated = navigate || navigation != null && navigation !== visit.navigation;
    if (!exempt) visit.observedAddress = true;
    if (navigation != null) visit.navigation = navigation;
    if (!matchingSites && (navigated || restored || visit.navigationCandidates.size)) {
      matchingSites = [];
      for (const site of sites.values()) if (site.tabs.get(id)?.matched) matchingSites.push(site.id);
    }
    if ((navigated || restored) && (!exempt || !url)) {
      visit.navigationRules.clear();
      visit.navigationCandidates.clear();
      visit.navigationTarget = url;
      for (const rule of legacyRules) {
        if (rule.legacyActiveBlock || !rule.active || visit.done.has(rule.id)) continue;
        // Discovery may replay a commit long after its actual schedule
        // interval. Require the same rule interval, even for late metadata.
        if (navigationIntervals && (!navigationIntervals.has(rule.id) ||
            navigationIntervals.get(rule.id) !== wallTime(clock,nextScheduleAt(rule.countSchedule,now,clock)))) continue;
        if (!navigated && Array.isArray(navigationObligations)) {
          const proof = navigationObligations.find(entry => Array.isArray(entry) && entry[0] === rule.id &&
            (entry[1] === null || Number.isFinite(entry[1]) && entry[1] > wallTime(clock, now)));
          if (!proof) continue;
          // A typed member proof was validated against its original selector
          // before restoration. Scope eligibility may have changed since the
          // navigation, but cannot add or remove a confirming website.
          if (proof.length !== 2) {
            const confirmed = Array.isArray(proof[2]) ? rule.members.filter(id => proof[2].includes(id)) : [];
            if (confirmed.length) visit.navigationRules.set(rule.id,confirmed);
            continue;
          }
          // Earlier builds stored only the rule ID and expiry. Their original
          // member set is unknowable; retain the historical restore behavior.
        }
        // Remember which websites actually established this obligation. A
        // later edit cannot move the evidence to a differently targeted site.
        const confirmed = rule.members.filter(id => matchingSites.includes(id));
        if (confirmed.length) visit.navigationRules.set(rule.id,confirmed);
        const candidates = rule.members.filter(id => pendingSites.includes(id));
        if (candidates.length) visit.navigationCandidates.set(rule.id,candidates);
      }
    } else for (const [ruleId, members] of visit.navigationCandidates) {
      // Keyword/referrer data may settle after the commit. Only selectors
      // that were outstanding then, on a still-equivalent target, can arm
      // a wait later. History alone cannot establish a new candidate.
      const pending = [], confirmed = visit.navigationRules.get(ruleId) ?? [];
      for (const id of members) {
        const site = sites.get(id);
        if (navigationTargetFor(site,url) !== navigationTargetFor(site,visit.navigationTarget)) continue;
        if (matchingSites.includes(id)) confirmed.push(id);
        else if (pendingSites.includes(id)) pending.push(id);
      }
      if (confirmed.length) visit.navigationRules.set(ruleId,confirmed);
      if (pending.length) visit.navigationCandidates.set(ruleId,pending);
      else visit.navigationCandidates.delete(ruleId);
    }
  }

  function navigationObligations(tabId) {
    const visit = legacyVisits.get(tabId);
    if (!visit?.observedAddress) return undefined;
    const owed = [];
    for (const rule of legacyRules) {
      const members = visit.navigationRules.get(rule.id);
      if (rule.legacyActiveBlock || !rule.active || !members || visit.done.has(rule.id)) continue;
      owed.push([rule.id,wallTime(clock,nextScheduleAt(rule.countSchedule,now,clock)),members.slice()]);
    }
    return owed;
  }

  // Preview's implicit "main" tabs represent independent website visits,
  // while explicit browser tab IDs can move between website memberships.
  const visitKey = (id, tab) => id === 'main' ? (tab.legacyVisitId ??= Symbol()) : id;

  function attachVisits() {
    if (!legacyRules.length) return;
    for (const site of sites.values()) if (site.legacyEntries.length) for (const [id,tab] of site.tabs) {
      const key = visitKey(id,tab);
      if (!legacyVisits.has(key)) observeVisit(key,tab.url);
      const visit = legacyVisits.get(key);
      if (tab.legacyVisit !== visit) {
        tab.legacyVisit = visit;
        tab.legacyWait = null;
      }
    }
  }

  function trackedTab(key) {
    for (const site of sites.values()) {
      if (typeof key === 'symbol' ? site.tabs.get('main')?.legacyVisitId === key : site.tabs.has(key)) return true;
    }
    return false;
  }

  function pruneVisits() {
    for (const id of legacyVisits.keys()) if (!trackedTab(id)) legacyVisits.delete(id);
  }

  function observeBrowserVisits(browserTabs) {
    if (!legacyRules.length) return;
    const live = new Set();
    for (const tab of browserTabs) {
      live.add(tab.id);
      observeVisit(tab.id,tab.url,tab);
    }
    for (const id of legacyVisits.keys()) if (!live.has(id)) legacyVisits.delete(id);
  }

  function mutateTab(site, action, browserObserved = false) {
    const tabId = action.tab ?? 'main';
    let key = tabId;
    let navigate = false;
    if (!browserObserved && legacyRules.length && action.type !== 'close') {
      if (tabId === 'main') {
        const tab = site.tabs.get(tabId);
        key = tab ? visitKey(tabId,tab) : Symbol();
      }
      if (action.type === 'open' && !legacyVisits.has(key)) createTab(key,action.openerTab === 'main' ? site.tabs.get('main')?.legacyVisitId : action.openerTab);
      const previous = site.tabs.get(tabId);
      navigate = action.type === 'open' || action.url !== undefined && action.url !== previous?.url;
    }
    if (action.type === 'open') {
      site.response = null;
      if (!site.tabs.has(tabId)) site.tabs.set(tabId, {url: '', title: '', text: '', referrer: '', private: false, focused: false, audio: false});
      if (typeof key === 'symbol') site.tabs.get(tabId).legacyVisitId = key;
      // Opening an existing tab id is a reload, not a new visit.
      updateTab(site, site.tabs.get(tabId), action);
    } else if (action.type === 'close') site.tabs.delete(tabId);
    else {
      const tab = site.tabs.get(tabId);
      if (tab) updateTab(site, tab, action);
    }
    if (!browserObserved && legacyRules.length && action.type !== 'close') {
      const tab = site.tabs.get(tabId);
      if (tab) observeVisit(key,tab.url,{navigate,matchingSites:tab.matched ? [site.id] : []});
    }
  }

  function applyAll(actions, browserTabs) {
    // Firefox observes a coherent tab sample. In particular, closing the old
    // matched tab and opening a replacement in that same sample must not
    // manufacture a new visit or cancel a focused wait.
    if (actions.some(action => !tabAction(action) || !sites.has(action.site))) throw new RangeError('Batch requires known-site tab actions.');
    if (!browserTabs) pruneVisits();
    const changed = new Set();
    for (const action of actions) {
      const site = sites.get(action.site);
      mutateTab(site, action, Boolean(browserTabs));
      changed.add(site);
    }
    if (browserTabs) observeBrowserVisits(browserTabs);
    else pruneVisits();
    attachVisits();
    for (const site of changed) updateActivity(site);
    settleAll();
  }

  function apply(action) {
    if (action.type === 'advance') {
      const elapsed = Math.round(Number(action.seconds) * 1000);
      advanceTo(wallTime(clock, now) + elapsed, {elapsed});
      if (onEvent) emit(`Advance ${elapsed % MINUTE === 0 ? pluralMinutes(elapsed) : `${elapsed / 1000}s`}`);
      return;
    }
    if (action.type === 'suspend' || action.type === 'resume') {
      for (const site of sites.values()) {
        site.suspended = action.type === 'suspend';
        updateActivity(site);
      }
      const changes = settleAll();
      if (onEvent) emit([action.type === 'suspend' ? 'Browser suspended (simulation)' : 'Browser resumed (simulation)', ...changes].join(' · '));
      return;
    }
    const site = sites.get(action.site);
    if (!site) throw new RangeError(`Unknown preview site: ${action.site}`);
    const before = site.state;
    if (tabAction(action)) {
      pruneVisits();
      mutateTab(site, action);
      pruneVisits();
      attachVisits();
    } else switch (action.type) {
      case 'click':
        if (site.wait) {
          if (site.wait.stage === 'click') site.wait.startRequested = true;
        }
        else if (site.legacyEntries.length) startWait(site, now, tabForWait(site, action));
        break;
      case 'continue': {
        if (site.wait?.stage === 'continue' && waitReady(site)) completeWait(site, now);
        else {
          const tab = tabForWait(site, action);
          if (tab?.legacyWait?.stage === 'continue') completeLegacyWait(tab);
        }
        break;
      }
      case 'lockdown':
      case 'override': {
        const duration = Math.round(Number(action.minutes) * MINUTE);
        if (!(duration > 0 && Number.isFinite(now + duration))) throw new RangeError('Preview lockdown/override requires a positive finite duration.');
        const field = action.type === 'lockdown' ? 'lockdownUntil' : 'overrideUntil';
        site[field] = Math.max(site[field] ?? 0, now + duration);
        break;
      }
      case 'set-lockdown': site.lockdownUntil = Number.isFinite(action.until) && action.until > wallTime(clock, now) ? elapsedTime(clock, action.until) : null; break;
      case 'cancel-lockdown': site.lockdownUntil = null; break;
      case 'cancel-override': site.overrideUntil = null; break;
      case 'password':
        if (canAdmitPassword(site, now) && Array.isArray(action.proofs) && action.proofs.includes(site.blockPassword)) {
          for (const rule of site.rules) if (hardRuleBinds(rule, now)) site.passwordRules.add(rule.id);
        }
        break;
      default: throw new RangeError(`Unknown preview action: ${action.type}`);
    }
    updateActivity(site);
    const changes = settleAll();
    if (onEvent) {
      const ownChange = stateLabel(site, before);
      if (ownChange && !changes.includes(ownChange)) changes.unshift(ownChange);
      emit([scenarioLabel(site, action), ...changes].join(' · '));
    }
  }

  function allowanceCommand(id, action) {
    const rule = budgetRules.find(r => r.id === id && r.active);
    if (!rule) return false;
    if (action === 'discard-time') {
      if (!rule.budget.discard(now)) return false;
    } else if (action === 'reset-rollover') rule.budget.resetRollover();
    else throw new RangeError('Unknown allowance command.');
    settleAll();
    return true;
  }

  function restartStatistics(ids) {
    for (const id of ids) {
      const stat = statistics.get(id);
      if (stat) {
        stat.start = wallTime(clock,now);
        stat.total = 0;
      }
    }
  }

  function checkpointNow() {
    return {
      time: wallTime(clock, now),
      elapsedTime: now,
      civilHighWater: clock.highWater,
      clockOffset,
      budgets: Object.fromEntries(budgetRules.map(rule => [rule.id, rule.budget.checkpoint(now)])),
      statistics: Object.fromEntries([...statistics].map(([id,{start,total}]) => [id,{start,total}])),
      sites: Object.fromEntries([...sites].map(([id, site]) => [id, {
        repeats: Object.fromEntries([...site.repeats].map(([ruleId, counted]) => [ruleId, {counted, due: site.repeatObligations.has(ruleId)}])),
        lockdownUntil: site.lockdownUntil, overrideUntil: site.overrideUntil,
      }])),
    };
  }

  settleAll();
  if (initial !== savedWall || startElapsed != null && startElapsed !== now) {
    advanceTo(initial, {idle: true, elapsed: startElapsed == null ? Math.max(0, initial - savedWall) : startElapsed - now});
  }
  if (liveSites) {
    // Transfer only live runtime state for continuing visits. Credentials,
    // target selectors and the admitted rule's policy must still agree.
    const continuingSites = new Set();
    for (const [id, site] of sites) {
      const previous = liveSites.get(id);
      if (!previous) continue;
      site.counted = previous.counted;
      site.suspended = previous.suspended;
      const sameMatch = sameSelector(previous,site);
      for (const [tabId, tab] of previous.tabs) {
        const {legacyVisit,legacyWait,warning,...copy} = tab;
        if (!sameMatch) copy.visitPending = copy.waitPending = false;
        updateTab(site, copy, {});
        site.tabs.set(tabId, copy);
      }
      updateActivity(site);
      if (!previous.visiting || !site.visiting ||
          ![...site.tabs].some(([tabId, tab]) => {
            const prior = previous.tabs.get(tabId);
            return (tab.matched || tab.visitPending) && (prior?.matched || prior?.visitPending);
          })) continue;
      continuingSites.add(id);
      if (sameMatch && previous.basis === site.basis && previous.blockAction === site.blockAction && previous.blockPassword === site.blockPassword) {
        for (const rule of site.rules) if (previous.passwordRules.has(rule.id) &&
          samePasswordPolicy(previous.rules.find(old => old.id === rule.id),rule)) site.passwordRules.add(rule.id);
      }
      for (const rule of site.rules) {
        if (rule.kind !== 'entry' || rule.legacyEntry || previous.visitEntry && !previous.entryDone.has(rule.id)) continue;
        if (sameEntry(previous.rules.find(r => r.id === rule.id),rule)) site.entryDone.add(rule.id);
      }
    }
    attachVisits();
    settleAll();
    for (const [id, site] of sites) {
      const previous=liveSites.get(id), old=previous?.wait, wait=site.wait;
      if (continuingSites.has(id) && sameWait(old,wait)) {
        wait.stage = old.stage;
        wait.end = old.end;
        wait.startRequested = old.startRequested;
      }
      if (site.legacyEntries.length) for (const [tabId,tab] of site.tabs) {
        const prior = previous?.tabs.get(tabId);
        if (prior && prior.legacyVisit?.host === tab.legacyVisit?.host && sameWait(prior.legacyWait,tab.legacyWait) &&
            tab.legacyWait.due.every(rule=>sameEntry(previous.rules.find(r=>r.id===rule.id),rule))) {
          tab.legacyWait.stage = prior.legacyWait.stage;
          tab.legacyWait.end = prior.legacyWait.end;
        }
      }
    }
    settleAll();
  }
  onEvent = record;
  return {
    get time() { return wallTime(clock, now); },
    advanceTo, apply, applyAll, createTab, snapshot, nextAccessTime, waitMayDelayAccess, navigationObligations,
    checkpoint: checkpointNow,
    allowanceCommand, restartStatistics,
    seeds: () => Object.fromEntries(budgetRules.map(rule => [rule.id, rule.budget.seed(now)])),
    reconfigure(nextConfig, convertedCheckpoint = checkpointNow()) {
      if (convertedCheckpoint.time !== wallTime(clock, now) || (convertedCheckpoint.elapsedTime ?? convertedCheckpoint.time) !== now) throw new RangeError('Configuration swap requires current accounting.');
      return buildEngine(nextConfig, {start: wallTime(clock, now), checkpoint: convertedCheckpoint, liveSites: sites, liveLegacyVisits: legacyVisits, liveRules: rules, requireGate, extensionURL});
    },
  };
}

/**
 * Replay a synthetic scenario against one immutable configuration. Durations
 * in actions are seconds except lockdown/override minutes; rule amounts/periods,
 * seeds and displayed balances are minutes. Time values in the result are epoch
 * milliseconds (local civil schedules). Only this wrapper records a timeline.
 *
 * `seeds[id]` can be {spent: minutes} (preferred across capacity edits),
 * {balance: minutes}, plus explicit rolling history or first-use anchor.
 * Without a scheduled-budget seed, the balance starts at zero and waits for
 * grants; clean starts for other methods have one base allowance.
 */
export function simulate(config, {start, seeds = {}, checkpoint, actions = []}) {
  const timeline = [];
  const engine = buildEngine(config, {start, seeds, checkpoint, onEvent: event => timeline.push(event)});
  const initial = engine.time;
  timeline.push({time: initial, label: 'Starting snapshot', sites: engine.snapshot()});
  for (const action of actions) engine.apply(action);
  return {start: initial, end: engine.time, sites: timeline.at(-1).sites, timeline};
}
