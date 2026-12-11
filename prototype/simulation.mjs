import {Budget, sameAccounting} from './simulation-budget.mjs';
import {DAY, MINUTE, compileSchedule, scheduleActive, nextScheduleChange, legacyFixedStart} from './simulation-time.mjs';
import {matchesPage, classicPageMatch, cleanClassicURL} from './matching.mjs';
import {compileInstalledRules} from './installed-rules.mjs';
import {effectivePageResponse, filterUnavailableOnOpen} from './page-response.mjs';

const nonnegative = value => Math.max(0, Number(value) || 0);
// Engine state and duration deadlines use an elapsed ledger. Schedule queries
// and public epoch timestamps use the independently sampled civil clock.
const wallTime = (clock, time) => time == null ? null : time + clock.offset;
const elapsedTime = (clock, time) => time == null ? null : time - clock.offset;
const scheduleAt = (schedule, time, clock) => scheduleActive(schedule, wallTime(clock, time));
const nextScheduleAt = (schedule, time, clock) => elapsedTime(clock, nextScheduleChange(schedule, wallTime(clock, time)));

const classicShift = rule => Number(rule.classicClockShift ?? (Number(rule.classicPolicy?.general?.clockOffset) || 0) * MINUTE) || 0;
const ruleClock = (rule, clock) => classicShift(rule) ? {get offset() { return clock.offset + classicShift(rule); }} : clock;
const classicClockable = url => !url || /^(https?|file):/i.test(cleanClassicURL(url));

const privacyMatches = (policy, page) => !(Number(policy.incogMode) === 1 && page.private || Number(policy.incogMode) === 2 && !page.private);
const activeMatches = (policy, page) => !(Number(policy.activeTabMode) === 1 && !(page.active ?? page.focused) ||
  Number(policy.activeTabMode) === 2 && (page.active ?? page.focused));

export function classicMatch(site, page, {ignoreKeywords = false, ignoreScope = false, ignoreReferrer = false, referrerMatch = page.referrerMatch} = {}) {
  const policy = site.classicPolicy;
  const evidence = page.url ? classicPageMatch(site,page,{ignoreKeywords,ignoreReferrer,referrerMatch}) : {block:true,count:true,countOnly:false};
  const privacy = ignoreScope || privacyMatches(policy,page);
  const active = ignoreScope || activeMatches(policy,page);
  const matched = privacy && active && (evidence.block || evidence.countOnly);
  // Keyword conditions affect interruption, not Classic's URL-level timer.
  const timerMatch = privacy && active && (matched || evidence.count && !ignoreKeywords &&
    classicPageMatch(site,page,{ignoreKeywords:true,ignoreReferrer,referrerMatch}).block);
  return {matched,timerMatch:Boolean(timerMatch),countOnly:privacy && Boolean(evidence.countOnly),
    accounting:privacy && classicClockable(page.url) && Boolean(evidence.count), keyword:evidence.keyword ?? null};
}

const classicDelay = rule => Boolean(rule.classicPolicy && !rule.classicPolicy.closeTab && !rule.classicPolicy.applyFilter &&
  (rule.legacyEntry || rule.kind === 'entry' || /^(?:\w+\/)?delayed\.html\?\$S&\$U$/.test(rule.classicPolicy.blockURL ?? '')));
const navigationOnly = rule => rule.classicPolicy ? !rule.classicPolicy.activeBlock : rule.legacyEntry && !rule.legacyActiveBlock;
const navigationTracked = rule => navigationOnly(rule) || rule.classicPolicy?.general.processActiveTabs;
const navigationOwed = (rule,tab) => Boolean(tab?.legacyVisit?.navigationRules.has(rule.id));
const classicImmediate = (rule,tab,gated) => !rule.classicPolicy.general.processActiveTabs || (tab.browserActive ?? tab.active ?? tab.focused) || gated || navigationOwed(rule,tab);
const visitRule = rule => rule.classicPolicy || rule.legacyEntry;
const classicAdmission = (tab, rule, time) => {
  const admission = tab?.legacyVisit?.admission;
  return admission?.ruleId === rule.id && (admission.until == null || admission.until > time);
};
function admissionTarget(url) {
  try {
    const parsed = new URL(cleanClassicURL(url));
    return {host:legacyEntryHost(parsed.href),path:parsed.pathname + parsed.search};
  } catch { return {host:legacyEntryHost(url),path:''}; }
}
function grantClassicAdmission(tab, rule, time, byPassword = false) {
  const policy = rule.classicPolicy, {host,path} = admissionTarget(tab.url);
  const duration = nonnegative(policy.delayAllowMins) * MINUTE;
  tab.legacyVisit.admission = {
    ruleId:rule.id, host:policy.delayFirst && Number(policy.delayFirstMode) === 1 ? null : host,
    path:policy.delayFirst ? null : path, until:duration ? time + duration : null, byPassword,
  };
  tab.legacyVisit.navigationRules.delete(rule.id);
  tab.legacyVisit.navigationCandidates.delete(rule.id);
}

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
const qualified = (basis, tab, focused = tab.focused) => {
  if (tab.gated || tab.legacyWait || tab.physicalGated) return false;
  switch (basis) {
    case 'audio': return tab.audio;
    case 'focused': return focused;
    case 'focused-audio': return focused && tab.audio;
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
  if (rule.classicPolicy) {
    const policy = rule.classicPolicy;
    if (rule.kind !== 'budget' || policy.conjMode) return schedule;
    const days = (policy.days ?? []).flatMap((selected,day) => selected ? [day] : []);
    return compileSchedule([{days,start:'00:00',end:'24:00'}]);
  }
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
    legacyEntries: rules.filter(visitRule),
    state: 'closed', counted: 0, requested: false, focused: false, suspended: false,
    matchedTabCount: 0, lastMatched: true, lockdownUntil: saved?.lockdownUntil ?? null, overrideUntil: saved?.overrideUntil ?? null,
    minBlockUntil: saved?.minBlockUntil ?? null, accountingSuspended:Boolean(saved?.accountingSuspended),
    entryDone: new Set(), passwordRules: new Set(), overrideApplied: false, response: null, warning: null, nextWarning: null,
    repeats, repeatObligations,
    requestedFor(rule) {
      if (this.suspended) return false;
      if (!rule.classicPolicy) {
        if (!rule.legacySet && (!rule.basis || rule.basis === this.basis)) return this.requested;
        for (const tab of this.tabs.values()) if (tab.matched &&
            qualified(rule.basis ?? this.basis,tab,rule.legacySet ? tab.classicFocused ?? tab.focused : tab.focused)) return true;
      }
      return rule.classicPolicy ? this.accountingRate(rule) > 0 : false;
    },
    accountingRate(rule) {
      if (this.suspended) return 0;
      const policy = rule.classicPolicy;
      let rate = 0;
      // Unlike a shared native allowance, Classic tallies focused time in
      // every focused tab (with allFocused), but open time only once per set.
      for (const tab of this.tabs.values()) if (tab.classicAccounting && !tab.gated && !tab.physicalGated &&
          (!tab.effect || tab.effect.action === 'filter') && !tab.legacyWait &&
          (!policy.countAudio || tab.audio) &&
          (!policy.countFocus || (tab.classicFocused ?? tab.focused))) {
        if (!policy.countFocus) return 1;
        rate++;
      }
      return rate;
    },
    inactiveFor(rule) {
      if (this.requestedFor(rule)) return false;
      if (!this.suspended) for (const tab of this.tabs.values()) {
        if (tab.matched && (tab.gated || tab.physicalWaitGate)) return false;
      }
      return true;
    },
  };
}

function exclusion(site, tab) {
  if (site.classicPolicy) {
    const evidence = tab.classicMatch ?? classicMatch(site,tab,{ignoreScope:true});
    const privacy = privacyMatches(site.classicPolicy,tab);
    tab.classicAccounting = Boolean(evidence.accounting && privacy);
    tab.countOnly = Boolean(evidence.countOnly && privacy);
    tab.timerMatch = privacy && activeMatches(site.classicPolicy,tab) && Boolean(evidence.timerMatch ?? evidence.matched);
    tab.keyword = evidence.keyword ?? null;
    if (!privacy) return 'Page does not match the selected privacy mode';
    if (!activeMatches(site.classicPolicy,tab)) return 'Page does not match the selected tab mode';
    return !tab.metadataUnknown && evidence.matched ? null : 'Page does not match this website';
  }
  if (tab.metadataUnknown || tab.url && !(site.matchKey && tab.matchKey === site.matchKey) && !matchesPage(site, tab)) return 'Page does not match this website';
  if (site.privacy === 'private' && !tab.private) return 'Private tabs only';
  if (site.privacy === 'normal' && tab.private) return 'Normal tabs only';
  // A tracked, gated tab keeps its visit while Firefox resolves a move.
  if (tab.scopeUnknown && tab.gated) return null;
  if (site.tabScope === 'active' && !tab.focused) return 'Active tabs only';
  if (site.tabScope === 'background' && tab.focused) return 'Background tabs only';
  return null;
}

function updateTab(site, tab, action) {
  const newTarget = action.url !== undefined && action.url !== tab.url;
  if (newTarget || action.navigate) tab.physicalWaitGate = false;
  if (newTarget) {
    tab.title = tab.text = tab.referrer = '';
    tab.matchKey = null;
    tab.classicMatch = null;
    tab.loadedTime = null;
    tab.effect = null;
    tab.legacyWait = null;
  } else if (site.classicPolicy && tab.legacyWait?.stage === 'continue' && (action.type === 'open' || action.gated === false && tab.gated)) {
    tab.legacyWait = null;
  }
  for (const key of ['url', 'title', 'text', 'referrer']) if (action[key] !== undefined) tab[key] = action[key] ?? '';
  if (action.matchKey !== undefined) tab.matchKey = action.matchKey;
  if (action.metadataUnknown !== undefined) tab.metadataUnknown = Boolean(action.metadataUnknown);
  if (action.classicMatch !== undefined) tab.classicMatch = action.classicMatch;
  for (const key of ['active','browserActive','classicFocused','loadedTime','scopeUnknown']) if (action[key] !== undefined) tab[key] = action[key];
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

const overridden = (site, rule, time) => {
  if (!(site.overrideUntil > time && rule.allowOverride === true)) return false;
  const policy = rule.classicPolicy;
  return !policy || !(site.lockdownUntil > time && !policy.allowOverLock);
};
const passwordAdmitted = (site, rule) => rule.allowPassword === true && site.passwordRules.has(rule.id);
const bypassed = (site, rule, time) => overridden(site, rule, time) || passwordAdmitted(site, rule);
const isHardRule = rule => rule.enabled && !classicDelay(rule) &&
  (rule.classicPolicy || rule.kind === 'block' || rule.budget);

function bindingSchedule(rule, exhausted) {
  if (rule.classicPolicy) {
    if (!rule.budget) return rule.classicPolicy.conjMode ? [] : rule.compiledSchedule;
    if (!rule.classicPolicy.conjMode) return exhausted ? rule.countSchedule : rule.compiledSchedule;
    return exhausted ? rule.compiledSchedule : [];
  }
  if (rule.kind === 'block') return rule.compiledSchedule;
  if (rule.combine === 'or') return exhausted ? rule.countSchedule : rule.compiledSchedule;
  return exhausted ? rule.compiledSchedule : [];
}

function hardRuleBinds(rule, time) {
  return isHardRule(rule) && scheduleAt(bindingSchedule(rule, rule.budget && !rule.budget.usable(time)), time, rule.clock);
}

function classicBinds(site, rule, time, raw = false) {
  if (!rule.enabled) return false;
  const locked = site.lockdownUntil > time;
  if (!raw && overridden(site,rule,time)) return false;
  if (locked || site.minBlockUntil > time) return true;
  const policy = rule.classicPolicy;
  if (!rule.budget) return !policy.conjMode && scheduleAt(rule.compiledSchedule,time,rule.clock);
  return scheduleAt(bindingSchedule(rule,!site.accountingSuspended && !rule.budget.usable(time)),time,rule.clock);
}

function classicOverrideForTab(site, rule, tab, time) {
  return overridden(site,rule,time) && (rule.classicPolicy.prevOverride ||
    !/^about:(addons|support|profiles|debugging)/i.test(cleanClassicURL(tab.url)));
}

function classicBudgetRemaining(site,rule,now) {
  const budget = rule.budget;
  return budget && rule.active ? site.accountingSuspended ?
    budget.capacity + (rule.rollover ? budget.carry : 0) : budget.balance(now) : Infinity;
}

// The Classic timer is available on URL-level matches, including exceptions
// and keyword-conditional sites. It reports the remaining allowance, not a
// prediction that this tab will necessarily spend it before the next reset.
function classicTimerSeconds(site,rule,tab,now) {
  if (!rule.enabled) return null;
  if (classicAdmission(tab,rule,now)) {
    const until = tab.legacyVisit.admission.until;
    return until == null ? null : (until-now)/1000;
  }
  if (!tab.timerMatch || tab.checkAt != null || tab.countOnly && classicBinds(site,rule,now,true)) return null;
  const band = scheduleAt(rule.compiledSchedule,now,rule.clock);
  const nextBand = band ? now : nextScheduleAt(rule.compiledSchedule,now,rule.clock);
  const allowance = classicBudgetRemaining(site,rule,now);
  let remaining = site.lockdownUntil > now ? 0 : rule.classicPolicy.conjMode ?
    band ? allowance : Infinity : Math.min(nextBand == null ? Infinity : nextBand-now,allowance);
  if (classicOverrideForTab(site,rule,tab,now)) remaining = Math.max(remaining,site.overrideUntil-now);
  return Number.isFinite(remaining) ? remaining/1000 : null;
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
  if (!site.physicalPreview && !site.requireGate) return true;
  const key = site.physicalPreview ? 'physicalWaitGate' : 'waitGate';
  if (tab) return Boolean(tab[key]);
  for (const tab of site.tabs.values()) if ((tab.matched || tab.visitPending || tab.waitPending) && !tab[key]) return false;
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

function completeLegacyWait(tab, now) {
  for (const rule of tab.legacyWait.due) {
    if (rule.classicPolicy) {
      if (!classicAdmission(tab,rule,now)) grantClassicAdmission(tab,rule,now);
    } else tab.legacyVisit.done.add(rule.id);
  }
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
      if (wait.stage === 'waiting' && now >= wait.end && waitReady(site,tab)) {
        if (wait.autoContinue) completeLegacyWait(tab,now);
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

// Classic policies are one-rule sites. They use the same elapsed ledger,
// budget and wait machinery as authored sites, but gate each document
// independently and admit only the selected rule of that physical tab.
function settleClassic(site, now, earlier) {
  const rule = site.rules[0], policy = rule.classicPolicy;
  const loadGrace = nonnegative(policy.waitSecs)*1000;
  site.overrideApplied = false;
  if (site.tabs.size || site.response?.action !== 'close') site.response = null;
  let firstBlocked = null, firstWait = null, allowed = false;
  for (const [id,tab] of site.tabs) {
    const previousEffect = tab.effect;
    const gated = tab.gated || site.physicalPreview && tab.physicalWaitGate;
    tab.effect = null;
    tab.passwordAvailable = false;
    tab.admissionUntil = null;
    const permitted = classicAdmission(tab,rule,now);
    if (!permitted && tab.legacyWait?.stage === 'continue') tab.legacyWait = null;
    const pendingContinue = permitted && tab.legacyWait?.stage === 'continue';
    tab.admitted = permitted && !pendingContinue;
    tab.passwordGranted = tab.admitted && tab.legacyVisit.admission.byPassword === true;
    if (permitted) tab.admissionUntil = tab.legacyVisit.admission.until;
    const binding = classicBinds(site,rule,now,true);
    const bypass = classicOverrideForTab(site,rule,tab,now);
    if (binding && bypass && tab.matched && !tab.countOnly) site.overrideApplied = true;
    if (bypass && navigationTracked(rule)) {
      tab.legacyVisit?.navigationRules.delete(rule.id);
      tab.legacyVisit?.navigationCandidates.delete(rule.id);
    }
    // Grace postpones a check without consuming the original navigation proof.
    const dueAt = !gated && tab.loadedTime != null && loadGrace ? elapsedTime(site.clock,tab.loadedTime) + loadGrace : null;
    tab.checkAt = dueAt != null && dueAt > now ? dueAt : null;
    // Unknown move topology cannot release or start a gate. Keep an existing
    // scoped wait dormant until Firefox confirms the tab's new window and scope.
    if (tab.scopeUnknown && gated && tab.legacyWait && binding && !bypass &&
        (site.tabScope === 'active' || site.tabScope === 'background')) continue;
    const eligible = tab.matched && !tab.countOnly && !tab.admitted && !bypass && binding &&
      (pendingContinue || (navigationOnly(rule) ? navigationOwed(rule,tab) : classicImmediate(rule,tab,gated) || previousEffect || tab.legacyWait)) &&
      tab.checkAt == null;
    if (!eligible || earlier.has(tab.legacyVisit)) {
      tab.legacyWait = null;
      allowed ||= tab.matched;
      continue;
    }
    // Minimum duration is a set-wide condition, started only when this
    // set actually applies its effect, not on an unrelated binding.
    const response = {...blockResponse(site), legacySet:policy.set, keyword:tab.keyword,
      filterCustom:policy.filterCustom ?? '', addHistory:Boolean(policy.addHistory),
      customMsg:policy.customMsg ?? '', reloadSecs:nonnegative(policy.reloadSecs)};
    if (nonnegative(policy.minBlock) && !(site.minBlockUntil > now) &&
        (response.action === 'filter' || !gated && !previousEffect && !tab.legacyWait))
      site.minBlockUntil = now + nonnegative(policy.minBlock)*MINUTE;
    if (classicDelay(rule)) {
      const previous = tab.legacyWait;
      const wait = tab.legacyWait = makeWait([rule],nonnegative(policy.delaySecs)*1000,previous);
      wait.kind = 'entry';
      wait.requireFocus = Boolean(policy.delayCancel);
      wait.autoStart = true;
      wait.autoContinue = Boolean(policy.delayAutoLoad);
      if (wait.requireFocus && (site.suspended || !tab.focused) && wait.stage === 'waiting') {
        wait.stage = 'click';
        wait.end = null;
      }
      if (wait.stage === 'click') startWait(site,now,tab);
      if (wait.stage === 'waiting' && now >= wait.end && waitReady(site,tab)) {
        if (wait.autoContinue) {
          completeLegacyWait(tab,now);
          tab.admitted = true;
          tab.admissionUntil = tab.legacyVisit.admission.until;
          allowed = true;
          continue;
        }
        grantClassicAdmission(tab,rule,now);
        tab.admissionUntil = tab.legacyVisit.admission.until;
        wait.stage = 'continue';
      }
      firstWait ??= wait;
    } else {
      tab.legacyWait = null;
      tab.effect = response;
      // A password page is itself a set-scoped admission, including when
      // lockdown is the triggering condition.
      tab.passwordAvailable = response.action === 'password';
      firstBlocked ??= response;
    }
    earlier.add(tab.legacyVisit);
  }
  if (site.tabs.size || site.response?.action !== 'close') site.response = firstBlocked;
  updateActivity(site);
  site.state = allowed ? 'allowed' : firstBlocked ? 'blocked' : firstWait ? firstWait.stage : site.tabs.size ? 'allowed' : 'closed';
  return null;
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
    ...(wait?.due[0]?.classicPolicy ? {legacySet:wait.due[0].classicPolicy.set} : {}),
  };
}

const sameWait = (old, next) => old && next && ['signature','duration','requireFocus','autoStart','autoContinue'].every(key => old[key] === next[key]);
const sameEntry = (old, next) => old?.classicPolicy && next.classicPolicy ?
  sameFields(old.classicPolicy,next.classicPolicy,['delayFirst','delayFirstMode','delayAllowMins','delaySecs','delayCancel','delayAutoLoad','blockURL','passwordRequire','passwordSetSpec']) &&
    old.enabled === next.enabled && JSON.stringify(old.compiledSchedule) === JSON.stringify(next.compiledSchedule) :
  old?.kind === 'entry' && ['legacyEntry','legacyActiveBlock','seconds','enabled','requireFocus','autoStart','autoContinue'].every(key => old[key] === next[key]) &&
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
  if (site.classicPolicy) values.push(...['regexpBlock','blockRE','regexpAllow','allowRE','referRE','regexpKeyword','keywordRE','allowRefers','allowKeywords','titleOnly','countAllowed','prevAddons','prevSupport','prevProfiles','prevDebugging'].map(key=>site.classicPolicy[key]));
  if (scope && site.classicPolicy) values.push(site.classicPolicy.incogMode,site.classicPolicy.activeTabMode,site.classicPolicy.general?.allowLBWebsite);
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

// The physical browser can show only one effect. Native hard actions take
// precedence over a retained Classic set; Classic set ordering is preserved
// before ranking the remaining native waits and page filters.
function effectRank(site,response,state) {
  if (response?.action === 'close' && !site.classicPolicy) return 0;
  if (response && response.action !== 'filter') {
    if (site.classicPolicy) return 4;
    return response.action === 'block' || response.action === 'password' ? 1 : 2;
  }
  if (state === 'click' || state === 'waiting' || state === 'continue') return 5;
  if (response?.action === 'filter') return site.classicPolicy ? 7 : 6;
  return Infinity;
}

function previewEffectRank(site, response, effective, state) {
  // A failed filter uses a gate, ahead of waits but after native hard actions.
  // A self-redirect still wins as a redirect before falling back to that gate.
  return effective?.filterUnavailable ? site.classicPolicy ? 4 : 3 : effectRank(site,response,state);
}

const needsPasswordAdmission = (site, rule, time) => !bypassed(site, rule, time) && hardRuleBinds(rule, time);

function canAdmitPassword(site, time) {
  if (site.classicPolicy) return [...site.tabs.values()].some(tab=>tab.passwordAvailable);
  if (site.state !== 'blocked' || site.lockdownUntil > time || site.blockAction !== 'password' || !site.blockPassword) return false;
  let eligible = false;
  for (const rule of site.rules) {
    if (!needsPasswordAdmission(site, rule, time)) continue;
    if (rule.allowPassword !== true) return false;
    eligible = true;
  }
  return eligible;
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
    if (site.response.action === 'close' && !site.physicalPreview) {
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

// Renew a minimum across an uninterrupted winning interval, but not at the
// boundary itself: the schedule and owning set may change there.
function renewMinimum(until, duration, boundary) {
  return until + Math.max(0, Math.ceil((boundary - until) / duration)) * duration;
}

// Forecast no additional spending. Between finite balance/timer changes the
// blocking conditions form a weekly union of schedules. Jump across a covered
// week directly to the next balance/timer change (possibly months in the future).
function earliestClear(subjects, now, availability, raw, includeLockdown = false) {
  let cursor = now;
  const minimums = subjects.some(([, , , forecast]) => forecast?.minimum) &&
    subjects.some(([site,rules, , forecast]) => site.classicPolicy && rules.length && !forecast?.filterPasses && !forecast?.delay) ?
    new Map() : null;
  const orderedFilters = minimums || subjects.some(([, , , forecast]) => forecast?.filterPasses);
  let nativeLockdown = null;
  for (const [site, , , forecast] of subjects) {
    if (includeLockdown && !site.classicPolicy && site.lockdownUntil > now)
      nativeLockdown = Math.max(nativeLockdown ?? now, site.lockdownUntil);
    if (minimums && forecast?.minimum && site.minBlockUntil > now) minimums.set(site, site.minBlockUntil);
  }
  if (!minimums && nativeLockdown != null) cursor = nativeLockdown;
  while (true) {
    let nextPhase = nativeLockdown != null && nativeLockdown > cursor ? nativeLockdown : null;
    let blockedUntil = null;
    const grouped = new Map();
    const orderedEffects = orderedFilters ? [] : null;
    for (const [site, rules, tabs, forecast] of subjects) for (const rule of rules) {
      if (forecast?.delay && !minimums) continue;
      if (forecast?.until != null) {
        const until = Math.max(forecast.until, minimums?.get(site) ?? -Infinity);
        if (until <= cursor) continue;
        nextPhase = minimum(nextPhase,until);
      }
      if (!raw && passwordAdmitted(site, rule)) continue;
      if (!raw && tabs) {
        // A Classic rule can bind as soon as one matching tab no longer has
        // an admission or override. Permanent admissions contribute no deadline.
        let starts = Infinity;
        for (const tab of tabs) {
          const admission = classicAdmission(tab,rule,cursor) ? tab.legacyVisit.admission.until ?? Infinity : cursor;
          const override = classicOverrideForTab(site,rule,tab,cursor) ? site.overrideUntil : cursor;
          const gate = tab.gated || site.physicalPreview && tab.physicalWaitGate;
          if (minimums && !gate && !navigationOnly(rule) &&
              !classicImmediate(rule,tab) && !tab.effect && !tab.legacyWait) continue;
          const checkAt = minimums && !gate ? tab.checkAt ?? cursor : cursor;
          starts = Math.min(starts,Math.max(admission,override,checkAt));
          if (starts === cursor) break;
        }
        if (starts > cursor) {
          if (starts !== Infinity) nextPhase = minimum(nextPhase,starts);
          continue;
        }
      } else if (!raw && overridden(site, rule, cursor) && (!rule.classicPolicy ||
        ![...site.tabs.values()].some(tab=>tab.matched && !tab.countOnly && !tab.admitted && !classicOverrideForTab(site,rule,tab,cursor)))) {
        nextPhase = minimum(nextPhase, site.overrideUntil);
        continue;
      }
      const available = availability.get(rule.id);
      const exhausted = rule.budget && !site.accountingSuspended && (available == null || available > cursor);
      if (exhausted && available != null) nextPhase = minimum(nextPhase, available);
      const intervals = bindingSchedule(rule, exhausted);
      const deadline = site.classicPolicy ? Math.max(minimums && forecast?.minimum ? -Infinity : site.minBlockUntil ?? -Infinity,
        site.lockdownUntil ?? -Infinity) : -Infinity;
      if (orderedEffects && rule.classicPolicy) {
        if (deadline > cursor) nextPhase = minimum(nextPhase,deadline);
        orderedEffects.push({site,clock:rule.clock,union:intervals,always:deadline > cursor,
          duration:minimums && forecast?.minimum,wait:classicDelay(rule),blocks:!forecast?.filterPasses});
      } else {
        if (deadline > cursor) blockedUntil = Math.max(blockedUntil ?? deadline,deadline);
        const shift = classicShift(rule);
        const group = grouped.get(shift) ?? {clock:rule.clock,intervals:[]};
        group.intervals.push(...intervals);
        grouped.set(shift,group);
      }
    }
    if (blockedUntil != null) {
      cursor = minimum(blockedUntil,nextPhase);
      continue;
    }
    const groups = [...grouped.values()].map(({clock,intervals})=>({clock,union:mergeIntervals(intervals)}));
    // The first eligible Advanced effect can start a filter minimum even
    // under a native hard gate. Waits affect ownership, but their completion
    // is separate from this hard-block opening forecast.
    const cycles = minimums && orderedEffects.some(effect=>effect.duration) ? new Map() : null;
    let longMinimums;
    let phaseCursor = cursor, horizon = cursor + (cycles ? 16 : 8)*DAY;
    while (phaseCursor < horizon) {
      let winner, winnerScheduled, hard;
      if (orderedEffects) for (const effect of orderedEffects) {
        const scheduled = effect.always || scheduleAt(effect.union,phaseCursor,effect.clock);
        if (!scheduled && !(minimums?.get(effect.site) > phaseCursor)) continue;
        if (!winner) {
          winner = effect;
          winnerScheduled = scheduled;
        }
        if (!effect.wait) {
          hard = effect;
          break;
        }
      }
      let ends = minimums?.get(winner?.site);
      if (winner?.duration && !(ends > phaseCursor)) {
        ends = phaseCursor + winner.duration;
        minimums.set(winner.site,ends);
      }
      if (!hard?.blocks && !(nativeLockdown != null && nativeLockdown > phaseCursor) &&
          !groups.some(({clock,union})=>scheduleAt(union,phaseCursor,clock))) return phaseCursor;

      let change = nativeLockdown != null && nativeLockdown > phaseCursor ? null :
        minimum(...groups.map(({clock,union})=>nextScheduleAt(union,phaseCursor,clock)));
      if (orderedEffects) for (const effect of orderedEffects) {
        if (!effect.always) {
          const edge = nextScheduleAt(effect.union,phaseCursor,effect.clock);
          // The owner's minimum masks its own schedule changes until expiry.
          const masked = effect === winner && ends > phaseCursor && (!winnerScheduled || edge != null && edge < ends);
          change = minimum(change,masked ? ends : edge);
        }
        if (effect === hard) break;
      }
      if (change == null || nextPhase != null && nextPhase <= change) {
        if (winner?.duration && winnerScheduled && nextPhase != null)
          minimums.set(winner.site,renewMinimum(ends,winner.duration,nextPhase));
        break;
      }

      if (cycles) {
        const date = new Date(wallTime(subjects[0][0].clock,phaseCursor));
        const key = [date.getDay(),date.getHours(),date.getMinutes(),date.getSeconds(),date.getMilliseconds(),
          date.getTimezoneOffset(), ...orderedEffects.map(({site})=>Math.max(0,(minimums.get(site) ?? phaseCursor)-phaseCursor))].join(',');
        const prior = cycles.get(key);
        if (prior != null) {
          if (nextPhase == null) return null;
          const period = phaseCursor - prior, jump = Math.floor((nextPhase - phaseCursor - 1) / period) * period;
          if (jump > 0 && new Date(date.getTime()+jump).getTimezoneOffset() === date.getTimezoneOffset()) {
            for (const [site,until] of minimums) if (until > phaseCursor) minimums.set(site,until+jump);
            phaseCursor += jump;
            horizon += jump;
            cycles.clear();
            continue;
          }
        } else cycles.set(key,phaseCursor);
        if (winner?.duration && winnerScheduled) minimums.set(winner.site,renewMinimum(ends,winner.duration,change));
        // Allow one long jump per minimum owner in this phase. A timer that
        // keeps rearming must not extend the search window indefinitely.
        if (change === ends && change >= horizon && !longMinimums?.has(winner.site)) {
          (longMinimums ??= new Set()).add(winner.site);
          horizon = change + 8*DAY;
        }
      }
      if (change === nextPhase) break;
      phaseCursor = change;
    }
    // If the projected timers did not repeat within the search window,
    // no later opening has been established.
    if (cycles && phaseCursor >= horizon) return null;
    if (nextPhase == null) return null;
    cursor = nextPhase;
  }
}

function hardBindings(site, now, availability, raw = false) {
  if (site.classicPolicy) {
    const rule = site.rules[0];
    const locked = site.lockdownUntil > now;
    const minBlock = site.minBlockUntil > now;
    const eligible = raw || !site.tabs.size ? classicBinds(site,rule,now,raw) :
      [...site.tabs.values()].some(tab=>tab.effect || tab.legacyWait);
    if (!eligible) return {bindings:[],nextTime:null};
    const nextTime = earliestClear([[site,[rule]]],now,availability,raw,true);
    const bindings = [{id:rule.id,name:rule.name,kind:rule.kind,nextTime}];
    if (locked) bindings.unshift({id:'lockdown',name:'Lockdown',kind:'lockdown',nextTime:site.lockdownUntil});
    if (minBlock) bindings.unshift({id:'min-block',name:'Minimum block',kind:'block',nextTime:site.minBlockUntil});
    return {bindings,nextTime};
  }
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
  let next = rule.kind === 'block' || rule.kind === 'entry' || rule.combine === 'or' ? nextActive(rule.compiledSchedule, from, rule.clock) : null;
  if (rule.budget && !site.accountingSuspended) {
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
  config = compileInstalledRules(config);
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
    notices.push(`${rule.name ?? rule.id}: accounting method, period or alignment changed. ${replacement.spent < saved.spent ?
      'The previous Classic period no longer applies.' : `Carry forward ${saved.spent / MINUTE} min of known consumption${expiry == null ? '' : ` until ${new Date(expiry).toLocaleString()}`} without assuming earlier usage or exact release history.`}`);
  }
  return {checkpoint: converted, notices};
}

export function createEngine(config, {start, startElapsed, seeds = {}, checkpoint, requireGate = false, extensionURL = ''} = {}) {
  return buildEngine(config, {start, startElapsed, seeds, checkpoint, requireGate, extensionURL});
}

function buildEngine(config, {start, startElapsed, seeds = {}, checkpoint, onEvent, liveSites, liveLegacyVisits, liveRules, requireGate, extensionURL = '', previewClosures}) {
  config = compileInstalledRules(config);
  const physicalPreview = previewClosures != null;
  const record = onEvent;
  onEvent = null;
  const initial = normalizeTime(start ?? checkpoint?.time);
  if (!Number.isFinite(initial)) throw new RangeError('Preview requires a valid start date and time.');
  let now = checkpoint?.elapsedTime ?? checkpoint?.time ?? initial;
  const savedWall = checkpoint?.time ?? initial;
  const clock = {offset: savedWall - now, highWater: Math.max(checkpoint?.civilHighWater ?? savedWall,
    ...Object.values(seeds).map(seed=>seed.observedStart ?? 0))};
  if (!Number.isFinite(now) || !Number.isFinite(savedWall)) throw new RangeError('Invalid usage checkpoint clock.');
  const rules = config.rules.map(rule => {
    const policy = rule.classicPolicy;
    const compiledSchedule = compileSchedule(policy && !policy.times ? [] : rule.schedule);
    const legacyEntry = !policy && isLegacyEntry(rule,config);
    const legacyActiveBlock = policy ? Boolean(policy.activeBlock) : !legacyEntry || config.legacy?.options?.[`activeBlock${rule.legacySet}`] !== false;
    // An immediate allowance converted from Classic keeps counting even
    // while its blocking effect is disabled.
    const countWhenDisabled = Boolean(policy || rule.legacySet && rule.legacyPeriod && rule.method === 'fixed');
    return {
      ...rule, legacyEntry, legacyActiveBlock, legacyWarn:(legacyEntry || policy) && ((policy?.general?.warnImmediate ?? config.classicGeneral?.warnImmediate ?? config.legacy?.options?.warnImmediate) !== true || legacyActiveBlock),
      clock:ruleClock(rule,clock), compiledSchedule, countSchedule: countSchedule(rule, compiledSchedule), countWhenDisabled, active: false,
      budget: rule.kind === 'budget' ? new Budget(rule, now, seeds[rule.id], checkpoint?.budgets?.[rule.id], clock) : null,
    };
  });
  const sites = new Map(config.sites.map(site => {
    const members = rules.filter(rule => rule.members.includes(site.id));
    const seed = seeds[members[0]?.id];
    const saved = checkpoint?.sites?.[site.id] ?? (site.classicPolicy && seed ? {
      lockdownUntil:elapsedTime(clock,seed.lockdownUntil), overrideUntil:elapsedTime(clock,seed.overrideUntil),
      minBlockUntil:elapsedTime(clock,seed.minBlockUntil), accountingSuspended:seed.suspended,
    } : undefined);
    return [site.id,{...makeSite(site,members,saved),clock,requireGate,physicalPreview}];
  }));
  const general = config.classicGeneral ?? rules.find(rule=>rule.classicPolicy)?.classicPolicy.general ?? config.legacy?.options ?? {};
  const {elapsedUntil, ...overrideUsage} = checkpoint?.overrideUsage ?? {
    until: Number(general.oret)>0 ? (Number(general.oret) - (Number(general.clockOffset)||0)*60)*1000 : null,
    periodStart:Number(general.orlps)||0,count:Number(general.orlc)||0,
  };
  // Classic retains its civil deadline. Authored rules get the remaining
  // duration at activation (or at the last checkpoint for older profiles).
  let nativeOverrideUntil = elapsedUntil === undefined ? elapsedTime(clock,overrideUsage.until) : elapsedUntil;
  const hasNativeRules = rules.some(rule=>!rule.classicPolicy), hasClassicRules = rules.some(rule=>rule.classicPolicy);
  const lockdowns = new Map(Object.entries(checkpoint?.lockdowns ?? {}).filter(([id])=>rules.some(rule=>rule.id===id)));
  if (!checkpoint?.lockdowns) for (const rule of rules)
    if (seeds[rule.id]?.lockdownUntil > savedWall) lockdowns.set(rule.id,elapsedTime(clock,seeds[rule.id].lockdownUntil));
  for (const site of sites.values()) {
    if (site.classicPolicy) {
      if (!lockdowns.has(site.rules[0].id) && site.lockdownUntil != null) lockdowns.set(site.rules[0].id,site.lockdownUntil);
      site.localLockdownUntil = null;
      site.localOverrideUntil = checkpoint?.overrideUsage ? null : site.overrideUntil;
    } else {
      site.localLockdownUntil = site.lockdownUntil;
      site.localOverrideUntil = site.overrideUntil;
    }
    site.lockdownUntil = Math.max(site.localLockdownUntil ?? 0,...site.rules.filter(rule=>rule.enabled).map(rule=>lockdowns.get(rule.id) ?? 0)) || null;
  }
  const ruleById = new Map(rules.map(rule=>[rule.id,rule]));
  const orderedSites = [...sites.values()].sort((a,b)=>(a.classicPolicy?.set ?? Infinity)-(b.classicPolicy?.set ?? Infinity));
  const ruleBinding = rule => rule.classicPolicy ? rule.members.some(id=>classicBinds(sites.get(id),rule,now,true)) : rule.active;
  let ignoreClassicJump = false;
  const budgetRules = rules.filter(r => r.budget);
  // Classic delay admission belongs to the physical tab, not a website
  // group. One converted rule can cover several disjoint same-host paths.
  const legacyRules = rules.filter(visitRule);
  const legacyVisits = new Map();
  if (legacyRules.length && liveLegacyVisits) {
    const unchanged = new Set(legacyRules.filter(rule => sameEntry(liveRules.find(old => old.id === rule.id), rule) &&
      (!rule.classicPolicy || rule.members.some(id=>liveSites.has(id) && sameSelector(liveSites.get(id),sites.get(id))))).map(rule => rule.id));
    // A new countdown policy need not preserve the remaining time, but an
    // outstanding navigation-only obligation survives while its rule is active
    // and at least one of its original matching selectors still applies.
    const activeNavigation = new Map(legacyRules.filter(rule => navigationTracked(rule) && rule.enabled &&
      (rule.classicPolicy ? rule.members.some(id=>classicBinds(sites.get(id),rule,now,true)) :
        scheduleAt(rule.countSchedule,now,rule.clock))).map(rule => [rule.id,rule]));
    const retainObligations = (obligations, done) => new Map([...obligations].flatMap(([ruleId,members]) => {
      const rule = activeNavigation.get(ruleId);
      if (!rule || done.has(ruleId)) return [];
      const retained = members.filter(id => rule.members.includes(id) && sites.has(id) &&
        liveSites.has(id) && sameSelector(liveSites.get(id),sites.get(id)));
      return retained.length ? [[ruleId,retained]] : [];
    }));
    for (const [id, visit] of liveLegacyVisits) legacyVisits.set(id, {
      host: visit.host, navigation: visit.navigation, observedAddress: visit.observedAddress,
      done: new Set([...visit.done].filter(id => unchanged.has(id))),
      admission:unchanged.has(visit.admission?.ruleId) ? {...visit.admission} : null,
      navigationRules: retainObligations(visit.navigationRules,visit.done),
      navigationTarget: visit.navigationTarget,
      navigationCandidates: retainObligations(visit.navigationCandidates,visit.done),
    });
  }
  // Classic Statistics tracks lifetime use independently of the allowance
  // window, including time spent outside the schedule. Only the installed
  // bridge supplies a baseline for legacy identities.
  const statistics = new Map();
  for (const rule of rules) {
    const saved = checkpoint?.statistics?.[rule.id] ?? seeds[rule.id]?.statistics;
    statistics.set(rule.id,{rule,start:saved?.start ?? savedWall+classicShift(rule),total:saved?.total ?? 0});
  }
  let clockOffset = new Date(savedWall).getTimezoneOffset();
  if (checkpoint?.clockOffset !== undefined && checkpoint.clockOffset !== clockOffset) {
    for (const rule of budgetRules) rule.budget.refreshClock(now);
  }
  function nativeRate(rule, includeFilters = false) {
    const qualifies = site => !site.suspended && (site.state === 'allowed' || includeFilters && site.response?.action === 'filter');
    if (!(rule.legacySet && rule.classicGeneral?.allFocused && rule.members.every(id=>['focused','focused-audio'].includes(rule.basis ?? sites.get(id).basis))))
      return rule.members.some(id=>qualifies(sites.get(id)) && sites.get(id).requestedFor(rule)) ? 1 : 0;
    const physical = new Set();
    for (const id of rule.members) {
      const site = sites.get(id);
      if (!qualifies(site)) continue;
      for (const [tabId,tab] of site.tabs) if (tab.matched && qualified(rule.basis ?? site.basis,tab,tab.classicFocused ?? tab.focused))
        physical.add(tabId === 'main' && !physicalPreview ? tab : tabId);
    }
    return physical.size;
  }
  const ratesFor = () => budgetRules.map(rule => ({
    rule,
    counted: !(rule.legacySet && ignoreClassicJump) &&
      (rule.active || rule.countWhenDisabled && !rule.enabled && scheduleAt(rule.countSchedule,now,rule.clock)) ?
      rule.classicPolicy ? rule.members.reduce((rate,id)=>{
        const site = sites.get(id);
        return rate+(site.accountingSuspended ? 0 : site.accountingRate(rule));
      },0) : rule.legacyPeriod && rule.budget.method === 'fixed' ? nativeRate(rule) : Boolean(nativeRate(rule)) : false,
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
      if ((site.classicPolicy ? [...site.tabs.values()].some(tab=>tab.timerMatch || tab.admitted) :
        site.state === 'allowed' && site.matchedTabCount) && !site.suspended && site.warningSeconds > 0) {
        let time = null, limiting = null;
        for (const rule of site.classicPolicy ? [] : site.rules) {
          const candidate = impendingBlock(site, rule, now, rates.get(rule.id));
          if (candidate != null && (time == null || candidate < time)) {
            time = candidate;
            limiting = rule;
          }
        }
        const warningFor = (at, rule, speed = 1) => {
          if (at == null) return null;
          const onset = at - nonnegative(site.warningSeconds) * 1000;
          if (onset <= now) return {time:at, seconds:(at-now)/1000, ruleId:rule.id, ruleName:rule.name};
          if (speed > 0) site.nextWarning = minimum(site.nextWarning,Math.ceil(now+(onset-now)/speed));
          return null;
        };
        if (!site.legacyEntries.length) site.warning = warningFor(time, limiting);
        else for (const tab of site.tabs.values()) {
          if (tab.legacyWait || tab.gated || tab.effect || tab.physicalGated) continue;
          if (site.classicPolicy) {
            const rule = site.rules[0];
            const seconds = rule.legacyWarn && classicTimerSeconds(site,rule,tab,now);
            if (!(seconds > 0)) continue;
            const rate = !tab.admitted && classicBudgetRemaining(site,rule,now)/1000 === seconds ? rates.get(rule.id)?.counted : 1;
            tab.warning = warningFor(now+seconds*1000,rule,rate ?? 0);
          } else {
            if (!tab.matched) continue;
            let tabTime = time, tabRule = limiting;
            for (const rule of site.legacyEntries) {
              const candidate = impendingLegacyEntry(site, tab, rule, now);
              if (candidate != null && (tabTime == null || candidate < tabTime)) {
                tabTime = candidate;
                tabRule = rule;
              }
            }
            tab.warning = warningFor(tabTime, tabRule);
          }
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
      rule.active = Boolean(rule.enabled && scheduleAt(rule.countSchedule, now, rule.clock));
      if (!rule.classicPolicy && navigationOnly(rule) && wasActive && !rule.active)
        for (const visit of legacyVisits.values()) {
          visit.navigationRules.delete(rule.id);
          visit.navigationCandidates.delete(rule.id);
        }
    }
    if (overrideUsage.until != null && overrideUsage.until <= wallTime(clock,now)) overrideUsage.until = null;
    if (nativeOverrideUntil != null && nativeOverrideUntil <= now) nativeOverrideUntil = null;
    normalizeOverridePeriod();
    for (const [id,until] of lockdowns) if (!(until > now)) lockdowns.delete(id);
    const previous = changes && orderedSites.map(site=>site.state);
    // Preview observes its virtual gate immediately. That can end post-load
    // grace or start a wait on another profile without any elapsed time.
    do settleSites(changes);
    while (settlePhysicalEffects());
    if (changes) for (const [i, site] of orderedSites.entries()) {
      const label = stateLabel(site, previous[i]);
      if (label) changes.push(label);
    }
    updateWarnings(changes);
    return changes;
  }

  function settleSites(changes) {
    const earlier = new Set();
    for (const site of orderedSites) {
      for (const [field, label] of [['localLockdownUntil','lockdown'], ['localOverrideUntil','override'], ['minBlockUntil','minimum block']]) {
        if (site[field] != null && site[field] <= now) {
          site[field] = null;
          changes?.push(`${site.name}: ${label} expired`);
        }
      }
      for (const rule of site.rules) if (repeatDue(site, rule)) site.repeatObligations.add(rule.id);
      site.lockdownUntil = Math.max(site.localLockdownUntil ?? 0, ...site.rules.filter(r=>r.enabled).map(r=>lockdowns.get(r.id) ?? 0)) || null;
      const globalOverride = site.classicPolicy ? elapsedTime(clock,overrideUsage.until) : nativeOverrideUntil;
      site.overrideUntil = Math.max(site.localOverrideUntil ?? 0,
        site.rules.some(r=>r.allowOverride) ? globalOverride ?? 0 : 0) || null;
      if (site.classicPolicy && navigationTracked(site.rules[0]) && !classicBinds(site,site.rules[0],now,true))
        for (const visit of legacyVisits.values()) {
          visit.navigationRules.delete(site.rules[0].id);
          visit.navigationCandidates.delete(site.rules[0].id);
        }
      const response = site.classicPolicy ? settleClassic(site,now,earlier) : settle(site, now);
      if (response) changes?.push(response);
    }
  }

  function settlePhysicalEffects() {
    // A tab on another site's redirect/gate is no longer a clockable
    // document. Filter effects do not replace the underlying document.
    const winners = new Map();
    const keyFor = (id,tab) => id==='main' && !physicalPreview ? tab.legacyVisit ?? tab : id;
    for (const site of orderedSites) for (const [id,tab] of site.tabs) {
      if (!tab.matched) continue;
      const key = keyFor(id,tab), raw = site.classicPolicy ? tab.effect : site.response;
      const state = tab.legacyWait?.stage ?? site.wait?.stage;
      const response = physicalPreview || raw?.action === 'redirect' || raw?.action === 'blank' ?
        effectivePageResponse(raw,tab.url,site.classicPolicy) : raw;
      const rank = physicalPreview ? previewEffectRank(site,raw,response,state) : effectRank(site,raw,state);
      if (rank < (winners.get(key)?.rank ?? Infinity)) winners.set(key,{site,rank,response});
    }
    let reconsider = false;
    for (const site of sites.values()) {
      for (const [id,tab] of site.tabs) {
        const winner = winners.get(keyFor(id,tab));
        tab.physicalGated = Boolean(winner && winner.rank < 6);
        // Redirects and blank pages replace the document without a gate.
        // In Firefox this projection suppresses inactive credit even before
        // the browser acknowledges a pending block page.
        const action = winner?.response?.action;
        const waitGate = winner?.rank === 5 || action === 'block' || action === 'password';
        if (physicalPreview && waitGate && !tab.physicalWaitGate) {
          const wait = site.wait ?? tab.legacyWait;
          reconsider ||= site.classicPolicy && tab.matched ||
            wait?.stage === 'click' && (wait.autoStart || wait.startRequested) ||
            wait?.stage === 'waiting' && wait.end <= now;
        }
        tab.physicalWaitGate = (requireGate || physicalPreview) && waitGate;
        if (!requireGate && winner?.response?.action==='close') {
          previewClosures?.set(id,winner);
          site.tabs.delete(id);
        }
      }
      updateActivity(site);
      if (!site.tabs.size) site.state = 'closed';
    }
    return reconsider;
  }

  function nextAccessTime(siteIds, {includeFilters = false, filterGates, tabId} = {}) {
    if (!siteIds.length) return null;
    const availability = new Map(), subjects = [];
    for (const id of siteIds) {
      const site = sites.get(id);
      if (!site) continue;
      const filterPasses = !includeFilters && site.blockAction === 'filter' && !filterGates?.has(site.id);
      const classic = site.classicPolicy && site.rules[0];
      if (filterPasses && !classic) continue;
      const tabs = classic && (tabId != null || site.tabs.size) ?
        (tabId == null ? [...site.tabs.values()] : [site.tabs.get(tabId)]).filter(tab=>
          tab?.matched && !tab.countOnly && (!navigationOnly(classic) || navigationOwed(classic,tab))) : null;
      if (tabs && !tabs.length) continue;
      const delay = classic && classic.enabled && classicDelay(classic);
      const rules = delay ? [classic] : site.rules.filter(isHardRule);
      for (const rule of rules) if (rule.budget && !availability.has(rule.id)) {
        availability.set(rule.id, rule.budget.timeForBalance(now, 0, rule.budget.earning(sites)));
      }
      // A navigation-only rule cannot re-arm in a later schedule band
      // without another navigation, even if another rule keeps the gate up.
      const obligationEnd = classic && tabs && navigationOnly(classic) ?
        earliestClear([[site,rules]],now,availability,true,true) : null;
      const duration = classic && tabs && site.blockAction === 'filter' && rules.length ?
        nonnegative(classic.classicPolicy.minBlock)*MINUTE : 0;
      subjects.push([site,rules,tabs,{until:obligationEnd,filterPasses,minimum:duration,delay}]);
    }
    // In one physical tab the first binding Advanced set owns the effect.
    const projectsMinimums = subjects.some(([, , , forecast]) => forecast.minimum);
    if (projectsMinimums || subjects.some(([, , , forecast]) => forecast.filterPasses))
      subjects.sort(([a],[b])=>(a.classicPolicy?.set ?? Infinity)-(b.classicPolicy?.set ?? Infinity));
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
        if (!rule.enabled || overridden(site, rule, time)) return false;
        if (rule.classicPolicy) {
          const available = rule.budget?.timeForBalance(now,0,rule.budget.earning(sites));
          const exhausted = rule.budget && !site.accountingSuspended && (available == null || available > time);
          return classicDelay(rule) && !classicAdmission(tab,rule,time) && (!navigationOnly(rule) || tab?.legacyVisit?.navigationRules.has(rule.id)) &&
            (site.minBlockUntil > time || site.lockdownUntil > time || scheduleAt(bindingSchedule(rule,exhausted),time,rule.clock));
        }
        if (!scheduleAt(rule.countSchedule, time, rule.clock)) return false;
        if (rule.kind === 'repeat') return nonnegative(rule.interval) > 0 &&
          (site.repeatObligations.has(rule.id) || site.repeats.get(rule.id) >= rule.interval * MINUTE);
        if (rule.kind !== 'entry') return false;
        if (rule.legacyEntry) {
          if (!legacyEntryEligible(tab,rule)) return false;
          if (rule.legacyActiveBlock) return true;
          const boundary = nextScheduleAt(rule.compiledSchedule,now,rule.clock);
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
      const remainingMinutes = active.length && (!site.tabs.size || site.matchedTabCount || site.classicPolicy && [...site.tabs.values()].some(tab=>tab.timerMatch)) ? Math.min(...active.map(b => b.balance)) : null;
      const shownWait = displayedWait(site), ready = shownWait && waitReady(site);
      let response = site.response;
      if (physicalPreview && site.state !== 'blocked') {
        response = null;
        for (const close of previewClosures.values()) if (close.site === site) {
          response = close.response;
          break;
        }
      }
      return [id, {
        id, state: site.state, countedMinutes: site.counted / MINUTE,
        ...waitDetails(shownWait,now,ready),
        remainingMinutes, bindings: displayBindings(bindings), nextTime: wallTime(clock, nextTime), budgets,
        protectionBindings: displayBindings(site.classicPolicy || site.overrideUntil || site.passwordRules.size || !site.lastMatched ? hardBindings(site, now, availability, true).bindings : bindings),
        tabCount: site.tabs.size, matchedTabCount: site.matchedTabCount, focused: site.focused, suspended: site.suspended, qualifying: site.requested && site.state === 'allowed',
        tabs: [...site.tabs].map(([id, {legacyVisit,legacyVisitId,legacyWait,warning,effect,classicMatch:proof,...tab}]) => {
          const wait = tab.matched && (site.classicPolicy ? !effect : site.state !== 'blocked') ? site.wait ?? legacyWait : null;
          const state = !tab.matched ? 'allowed' : (site.classicPolicy ? effect : site.state==='blocked') ? 'blocked' : wait?.stage??'allowed';
          return {id,...tab,state,...waitDetails(wait,now,site.wait ? ready : wait && waitReady(site,tab)),
            ...(site.classicPolicy ? {response:effect,admissionUntil:wallTime(clock,tab.admissionUntil),legacySet:site.classicPolicy.set,
              timerSeconds:classicTimerSeconds(site,site.rules[0],site.tabs.get(id),now)} : {}),
            ...(site.legacyEntries.length ? {warning:displayWarning(warning)} : {})};
        }),
        lockdownUntil: wallTime(clock, site.lockdownUntil), overrideUntil: wallTime(clock, site.overrideUntil), overrideApplied: site.overrideApplied,
        ...(site.classicPolicy ? {minBlockUntil:wallTime(clock,site.minBlockUntil), accountingSuspended:site.accountingSuspended, legacySet:site.classicPolicy.set,
          statistics:{start:statistics.get(site.rules[0].id)?.start,total:statistics.get(site.rules[0].id)?.total}} : {}),
        passwordAvailable: canAdmitPassword(site, now), passwordGranted: site.classicPolicy ?
          [...site.tabs.values()].some(tab=>tab.passwordGranted) : site.passwordRules.size > 0,
        blockAction: site.blockAction ?? 'block', redirectUrl: site.redirectUrl ?? '', filter: site.filter ?? 'blur', mute: Boolean(site.mute),
        response: response ? {...response} : null, warning: displayWarning(site.warning),
        repeats: site.rules.filter(r => r.kind === 'repeat').map(r => ({id: r.id, name: r.name, active: r.active, countedMinutes: site.repeats.get(r.id) / MINUTE, intervalMinutes: r.interval})),
      }];
    }));
  }

  const emit = (label, notice) => onEvent?.({time: wallTime(clock, now), label, sites: snapshot(), ...(notice && {notice})});
  const allQuiescent = () => {
    for (const site of sites.values()) {
      if ((site.matchedTabCount || site.classicPolicy && [...site.tabs.values()].some(tab=>tab.classicAccounting)) && !site.suspended || site.wait?.stage === 'waiting') return false;
      if (site.legacyEntries.length) for (const tab of site.tabs.values()) if (tab.legacyWait?.stage==='waiting') return false;
    }
    return true;
  };

  function scheduleBoundary(rule, schedule, key) {
    if (rule[key] === undefined || rule[key] != null && rule[key] <= now) rule[key] = nextScheduleAt(schedule, now, rule.clock);
    return rule[key];
  }

  function advance(target) {
    if (!Number.isFinite(target) || target < now) throw new RangeError('Preview duration must be a finite nonnegative value.');
    while (now < target) {
      if (!onEvent && allQuiescent()) {
        // No matched activity needs the intermediate boundaries, but a
        // navigation-only eligibility from an earlier active period must
        // not survive an unobserved inactive interval.
        for (const rule of legacyRules) if (navigationOnly(rule) && ruleBinding(rule)) {
          const boundary = nextScheduleAt(rule.compiledSchedule, now, rule.clock);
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
      for (const rule of rules) if (rule.enabled || rule.countWhenDisabled) {
        consider(scheduleBoundary(rule, rule.compiledSchedule, 'nextSchedule'), onEvent && `${rule.name}: schedule boundary`);
        if (rule.countSchedule !== rule.compiledSchedule) consider(scheduleBoundary(rule, rule.countSchedule, 'nextCountSchedule'), onEvent && `${rule.name}: selected day boundary`);
      }
      const rates = ratesFor();
      for (const rate of rates) consider(rate.rule.budget.nextBoundary(now, rate.counted, rate.earning), onEvent && `${rate.rule.name}: allowance boundary`);
      for (const site of sites.values()) {
        consider(site.lockdownUntil);
        consider(site.overrideUntil);
        consider(site.minBlockUntil);
        consider(site.nextWarning);
        if (site.wait?.stage === 'waiting' && waitReady(site)) consider(Math.ceil(site.wait.end), onEvent && `${site.name}: wait elapsed`);
        if (site.legacyEntries.length) for (const tab of site.tabs.values()) {
          consider(tab.admissionUntil,onEvent && `${site.name}: tab admission expired`);
          consider(tab.checkAt,onEvent && `${site.name}: delayed block check`);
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
      if (requireGate || physicalPreview) for (const site of sites.values()) {
        if (site.wait?.stage === 'waiting' && !waitReady(site)) site.wait.end += elapsed;
        if (site.legacyEntries.length) for (const tab of site.tabs.values()) {
          if (tab.legacyWait?.stage === 'waiting' && !waitReady(site, tab)) tab.legacyWait.end += elapsed;
        }
      }
      for (const {rule, counted, earning} of rates) rule.budget.advance(now, elapsed, counted, earning);
      for (const stat of statistics.values()) {
        if (stat.rule.legacySet && ignoreClassicJump) continue;
        if (stat.rule.classicPolicy) {
          for (const id of stat.rule.members) stat.total += elapsed * sites.get(id).accountingRate(stat.rule);
        } else stat.total += elapsed * nativeRate(stat.rule,true);
      }
      for (const site of sites.values()) {
        if (site.classicPolicy) {
          if (!ignoreClassicJump) site.counted += elapsed * site.accountingRate(site.rules[0]);
          continue;
        }
        if (site.state !== 'allowed') continue;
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

  function advanceTo(target, {idle = false, sampled = true, elapsed = Math.max(0, target - wallTime(clock, now))} = {}) {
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
    const jump = sampled ? nonnegative(general.ignoreJumpSecs)*1000 : 0;
    ignoreClassicJump = jump > 0 && elapsed > jump;
    if (!idle || !elapsed) {
      advance(elapsedTarget);
      ignoreClassicJump = false;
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
    ignoreClassicJump = false;
    clockOffset = new Date(wallTime(clock, now)).getTimezoneOffset();
  }

  const tabAction = action => ['open', 'close', 'activity'].includes(action.type);
  function createTab(tabId, openerTabId) {
    if (!legacyRules.length) return;
    const opener = legacyVisits.get(openerTabId);
    legacyVisits.set(tabId, {host:opener?.host ?? '',done:new Set(opener?.done),navigation:0,
      admission:opener?.admission ? {...opener.admission} : null,navigationRules:new Map(),navigationCandidates:new Map(),observedAddress:false});
  }

  function observeVisit(id, url, {navigation, navigate=false, gated=false, navigationObligations, matchingSites, pendingSites=[], navigationIntervals} = {}) {
    url = cleanClassicURL(url);
    const prior = legacyVisits.get(id);
    // Match Classic's quick exits, including its own blocking pages and
    // optional documentation exemption. Other blockable schemes are real
    // departures even when URL.hostname is empty (file:, about:).
    const exempt = url === 'about:blank' || !/^(http|file|about|moz-extension)/i.test(url) ||
      extensionURL && ['blocked.html','delayed.html','password.html','website/gate.html'].some(page => url.startsWith(extensionURL + page)) ||
      general.allowLBWebsite !== false && url.startsWith('https://www.proginosko.com/leechblock/');
    const host = exempt ? prior?.host ?? '' : legacyEntryHost(url);
    let visit = prior;
    if (!visit || host !== visit.host) {
      visit = {host,done:new Set(),navigation:prior?.navigation ?? 0,navigationRules:new Map(),
        admission:prior?.admission ?? null,navigationCandidates:new Map(),observedAddress:prior?.observedAddress ?? false};
      legacyVisits.set(id,visit);
    }
    if (!exempt && visit.admission) {
      const {host,path} = admissionTarget(url);
      const admission = visit.admission;
      if (admission.host != null && admission.host !== host || admission.path != null && admission.path !== path ||
          admission.until != null && admission.until <= now) visit.admission = null;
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
        if (!navigationTracked(rule) || !ruleBinding(rule) || visit.done.has(rule.id) ||
            visit.admission?.ruleId===rule.id && (visit.admission.until == null || visit.admission.until > now)) continue;
        // Discovery may replay a commit long after its actual schedule
        // interval. Require the same rule interval, even for late metadata.
        if (navigationIntervals) {
          if (!navigationIntervals.has(rule.id)) continue;
          const expiry = navigationIntervals.get(rule.id);
          if (rule.classicPolicy ? expiry != null && expiry <= wallTime(clock,now) :
            expiry !== wallTime(clock,nextScheduleAt(rule.countSchedule,now,rule.clock))) continue;
        }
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
      if (!navigationOnly(rule) || !ruleBinding(rule) || !members || visit.done.has(rule.id)) continue;
      owed.push([rule.id,rule.classicPolicy ? protectionEnd(rule.id) : wallTime(clock,nextScheduleAt(rule.countSchedule,now,rule.clock)),members.slice()]);
    }
    return owed;
  }

  // Preview's implicit "main" tabs represent independent website visits,
  // while explicit browser tab IDs can move between website memberships.
  const visitKey = (id, tab) => id === 'main' && !physicalPreview ? (tab.legacyVisitId ??= Symbol()) : id;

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

  function pruneVisits(preserve) {
    for (const [id,visit] of legacyVisits) {
      if (preserve?.has(id) && !visit.observedAddress) continue;
      if (!trackedTab(id)) legacyVisits.delete(id);
    }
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
      if (tabId === 'main' && !physicalPreview) {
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
      if (navigate && tab && action.loadedTime === undefined) tab.loadedTime = wallTime(clock,now);
      if (tab) observeVisit(key,tab.url,{navigate,matchingSites:tab.matched ? [site.id] : []});
    }
  }

  function applyAll(actions, browserTabs) {
    // Firefox observes a coherent tab sample. In particular, closing the old
    // matched tab and opening a replacement in that same sample must not
    // manufacture a new visit or cancel a focused wait.
    if (actions.some(action => !tabAction(action) || !sites.has(action.site))) throw new RangeError('Batch requires known-site tab actions.');
    if (previewClosures?.size) for (const id of previewClosures.keys()) {
      const tab = browserTabs.find(tab=>tab.id===id);
      if (!tab || tab.navigate) previewClosures.delete(id);
    }
    if (!browserTabs) pruneVisits(new Set(actions.filter(action=>action.type==='open').map(action=>action.tab ?? 'main')));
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
    if (onEvent) emit(`Visit: ${actions[0]?.type ?? 'activity'}`);
  }

  function apply(action) {
    if (action.type === 'advance') {
      const elapsed = Math.round(Number(action.seconds) * 1000);
      advanceTo(wallTime(clock, now) + elapsed, {elapsed, sampled:false});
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
    let notice;
    if (tabAction(action)) {
      pruneVisits(action.type==='open' ? new Set([action.tab ?? 'main']) : null);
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
          if (tab?.legacyWait?.stage === 'continue') completeLegacyWait(tab,now);
        }
        break;
      }
      case 'lockdown': {
        const duration = Math.round(Number(action.minutes) * MINUTE);
        if (!(duration > 0 && Number.isFinite(now + duration))) throw new RangeError('Preview lockdown requires a positive finite duration.');
        if (site.classicPolicy) lockdowns.set(site.rules[0].id,Math.max(site.lockdownUntil ?? 0,now+duration));
        else site.localLockdownUntil = Math.max(site.localLockdownUntil ?? 0, now + duration);
        break;
      }
      case 'set-lockdown':
      case 'cancel-lockdown':
        if (site.classicPolicy) setLockdowns([site.rules[0].id],action.until);
        else site.localLockdownUntil = action.until > wallTime(clock,now) ? elapsedTime(clock,action.until) : null;
        break;
      case 'override': {
        const duration = Math.round(Number(action.minutes) * MINUTE);
        const until = wallTime(clock,now+duration);
        if (!(duration > 0 && Number.isFinite(until))) throw new RangeError('Preview override requires a positive finite duration.');
        const replacing = overrideUsage.until > wallTime(clock,now) || nativeOverrideUntil > now;
        if (!updateOverride(until)) {
          notice = 'Override denied: the limit for this period has been reached.';
          emit(notice,notice);
          return;
        }
        if (replacing) notice = `Previous override replaced: ${pluralMinutes(duration)} from now.`;
        break;
      }
      case 'set-override':
        updateOverride(action.until);
        break;
      case 'cancel-override':
        updateOverride(null);
        break;
      case 'password':
        if (site.classicPolicy) {
          const tab = action.tab == null ? site.tabs.get('main') ?? [...site.tabs.values()].find(t=>t.passwordAvailable) : site.tabs.get(action.tab);
          if (tab?.passwordAvailable && (action.classicVerified === true || site.blockPassword && Array.isArray(action.proofs) && action.proofs.includes(site.blockPassword))) grantClassicAdmission(tab,site.rules[0],now,true);
          break;
        }
        if (canAdmitPassword(site, now) && Array.isArray(action.proofs) && action.proofs.includes(site.blockPassword)) {
          for (const rule of site.rules) if (needsPasswordAdmission(site, rule, now)) site.passwordRules.add(rule.id);
        }
        break;
      default: throw new RangeError(`Unknown preview action: ${action.type}`);
    }
    updateActivity(site);
    const changes = settleAll();
    if (onEvent) {
      const ownChange = stateLabel(site, before);
      if (ownChange && !changes.includes(ownChange)) changes.unshift(ownChange);
      emit([notice ?? scenarioLabel(site, action), ...changes].join(' · '),notice);
    }
  }

  function allowanceCommand(id, action) {
    const rule = budgetRules.find(r => r.id === id && r.active);
    if (!rule) return false;
    if (action === 'discard-time') {
      if (!rule.budget.discard(now,Boolean(rule.classicPolicy && rule.members.some(siteId=>sites.get(siteId).accountingSuspended)))) return false;
    } else if (action === 'reset-rollover') rule.budget.resetRollover();
    else throw new RangeError('Unknown allowance command.');
    settleAll();
    return true;
  }

  function setLockdowns(ids, until) {
    for (const id of ids) if (ruleById.has(id)) {
      if (until > wallTime(clock,now)) lockdowns.set(id,Math.max(lockdowns.get(id) ?? 0,elapsedTime(clock,until)));
      else lockdowns.delete(id);
    }
    settleAll();
    return true;
  }

  function normalizeOverridePeriod() {
    const quota = nonnegative(general.orln), period = nonnegative(general.orlp);
    // Disabling the quota must not erase usage that would still apply
    // when it is re-enabled during the original period.
    if (!quota || !period) return 0;
    const shift = (Number(general.clockOffset)||0)*MINUTE;
    const periodStart = (legacyFixedStart({period:period/60,classicClockShift:shift},clock.highWater) + shift)/1000;
    if (periodStart !== overrideUsage.periodStart) {
      overrideUsage.periodStart = periodStart;
      overrideUsage.count = 0;
    }
    return quota;
  }

  function updateOverride(until) {
    const active = until > wallTime(clock,now);
    const quota = normalizeOverridePeriod();
    if (active && quota) {
      if (overrideUsage.count >= quota) return false;
      overrideUsage.count++;
    }
    overrideUsage.until = active ? until : null;
    nativeOverrideUntil = active ? elapsedTime(clock,until) : null;
    for (const site of sites.values()) site.localOverrideUntil = null;
    return true;
  }

  function setOverride(until) {
    if (!updateOverride(until)) return false;
    settleAll();
    return true;
  }

  // An allowance already available now is not evidence of exhaustion when
  // replaying a navigation that predates the first storage read.
  function protectionBalanceTime(rule, at) {
    const available = rule.budget?.timeForBalance(now,0,rule.budget.earning(sites));
    return available === now && at < now ? at : available;
  }
  function protectsSettings(id, atWall = wallTime(clock,now)) {
    const rule = ruleById.get(id);
    if (!rule?.enabled) return false;
    const at = elapsedTime(clock,atWall);
    if (lockdowns.get(id) > at) return true;
    return rule.members.some(siteId=>{
      const site = sites.get(siteId);
      if (rule.classicPolicy && (site.minBlockUntil > at || site.lockdownUntil > at)) return true;
      if (!rule.classicPolicy && site.localLockdownUntil > at) return true;
      const available = protectionBalanceTime(rule,at);
      const exhausted = Boolean(rule.budget && !site.accountingSuspended && (available == null || available > at));
      if (rule.kind === 'repeat' || rule.kind === 'entry' && !rule.classicPolicy) return false;
      return scheduleAt(bindingSchedule(rule,exhausted),at,rule.clock);
    });
  }

  function protectionEnd(id, atWall = wallTime(clock,now)) {
    const rule = ruleById.get(id);
    if (!rule?.enabled) return atWall;
    const at = elapsedTime(clock,atWall);
    const available = new Map();
    if (rule.budget) available.set(rule.id,protectionBalanceTime(rule,at));
    return wallTime(clock,earliestClear(rule.members.map(siteId=>[sites.get(siteId),[rule]]),at,available,true,true));
  }

  function restartStatistics(ids) {
    for (const id of ids) {
      const stat = statistics.get(id);
      if (stat) {
        stat.start = wallTime(clock,now) + classicShift(stat.rule);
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
      // An absent elapsed deadline can be reconstructed from the saved
      // civil deadline; an explicit null must survive when just Classic is active.
      overrideUsage:{...overrideUsage,...(nativeOverrideUntil !== elapsedTime(clock,overrideUsage.until) && {elapsedUntil:nativeOverrideUntil})},
      lockdowns:Object.fromEntries(lockdowns),
      sites: Object.fromEntries([...sites].map(([id, site]) => [id, {
        repeats: Object.fromEntries([...site.repeats].map(([ruleId, counted]) => [ruleId, {counted, due: site.repeatObligations.has(ruleId)}])),
        lockdownUntil:site.localLockdownUntil, overrideUntil:site.localOverrideUntil,
        ...(site.classicPolicy ? {minBlockUntil:site.minBlockUntil,accountingSuspended:site.accountingSuspended} : {}),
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
        if (!sameMatch) {copy.visitPending = copy.waitPending = false; copy.classicMatch = null;}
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
        if (rule.kind !== 'entry' || visitRule(rule) || previous.visitEntry && !previous.entryDone.has(rule.id)) continue;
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
    allowanceCommand, restartStatistics, setLockdowns, setOverride, protectsSettings, protectionEnd,
    overrideActive: () => hasNativeRules && nativeOverrideUntil > now || (!hasNativeRules || hasClassicRules) && overrideUsage.until > wallTime(clock,now),
    seeds: () => Object.fromEntries(budgetRules.map(rule => [rule.id, rule.budget.seed(now)])),
    reconfigure(nextConfig, convertedCheckpoint = checkpointNow()) {
      if (convertedCheckpoint.time !== wallTime(clock, now) || (convertedCheckpoint.elapsedTime ?? convertedCheckpoint.time) !== now) throw new RangeError('Configuration swap requires current accounting.');
      return buildEngine(nextConfig, {start: wallTime(clock, now), checkpoint: convertedCheckpoint, liveSites: sites, liveLegacyVisits: legacyVisits, liveRules: rules, requireGate, extensionURL, previewClosures});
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
export function simulate(config, {start, seeds = {}, checkpoint, actions = [], visitSite, syntheticSites = []}) {
  const timeline = [];
  config = compileInstalledRules(config);
  const previewClosures = visitSite == null ? null : new Map();
  const waitPriority = {click:0,waiting:1,continue:2};
  const ordered = [...config.sites].sort((a,b)=>(a.classicPolicy?.set ?? Infinity)-(b.classicPolicy?.set ?? Infinity));
  function visitFor(views, id) {
    const closed = previewClosures.get(id);
    if (closed) return {id:closed.site.id,state:'closed',profiles:[closed.site.id],waitSeconds:null,gate:null,passwordSites:[]};
    const profiles = [], passwords = [];
    let primary, waitSeconds = 0, repeat = false;
    for (const site of ordered) {
      const view = views[site.id], tab = view.tabs.find(t=>t.id===id);
      if (!tab?.matched) continue;
      profiles.push(site.id);
      const response = site.classicPolicy ? tab.response : view.response;
      const effective = effectivePageResponse(response,tab.url,site.classicPolicy);
      const rank = previewEffectRank(site,response,effective,tab.state);
      if (rank === 5) {
        waitSeconds = Math.max(waitSeconds,tab.waitSeconds);
        repeat ||= tab.gate === 'repeat';
      }
      if (tab.state === 'blocked' && (tab.passwordAvailable ?? view.passwordAvailable)) passwords.push(site.id);
      if (rank < (primary?.rank ?? Infinity) || rank===5 && primary?.rank===5 && waitPriority[tab.state] < waitPriority[primary.state])
        primary = {id:site.id,rank,state:tab.state,response:effective,gate:tab.gate};
    }
    const siteId = primary?.id ?? (profiles.includes(visitSite) ? visitSite : profiles[0] ?? visitSite);
    return {id:siteId,state:primary?.state ?? views[siteId]?.tabs.find(tab=>tab.id===id)?.state ?? 'closed',profiles,
      response:primary?.response ?? null,
      waitSeconds:primary?.rank === 5 ? waitSeconds : null,
      gate:primary?.rank === 5 ? repeat ? 'repeat' : primary.gate : null,
      passwordSites:primary?.response?.action === 'password' || primary?.response?.action === 'block' ? passwords : []};
  }
  function record(row) {
    if (previewClosures) {
      const visit = visitFor(row.sites,'main');
      const closed = previewClosures.has('main');
      const blocked = closed || visit.state === 'blocked';
      const tab = !closed && row.sites[visit.id]?.tabs.find(t=>t.id==='main');
      visit.filterUnavailable = filterUnavailableOnOpen(tab?.url);
      const scope = closed ? {} : {tabId:'main',includeFilters:visit.filterUnavailable};
      visit.nextTime = blocked ? engine.nextAccessTime(visit.profiles,scope) : null;
      visit.unfilteredTime = blocked && !scope.includeFilters && visit.profiles.some(id=>row.sites[id].blockAction === 'filter') ?
        engine.nextAccessTime(visit.profiles,{...scope,includeFilters:true}) : visit.nextTime;
      row.visit = visit;
    }
    timeline.push(row);
  }
  const engine = buildEngine(config, {start, seeds, checkpoint, previewClosures, onEvent:record});
  const initial = engine.time;
  record({time: initial, label: 'Starting snapshot', sites: engine.snapshot()});
  const physicalTabs = new Map();
  for (const action of actions) {
    if (!previewClosures) {
      engine.apply(action);
      continue;
    }
    const id = action.tab ?? 'main';
    if (['open','activity','close'].includes(action.type)) {
      const old = physicalTabs.get(id);
      const view = timeline.at(-1).sites;
      if (action.type !== 'open' && !old) continue;
      // Explicit URLs sample every installed selector; an abstract preview
      // without a URL models only the selected site and supplied peers.
      const url = action.url ?? old?.url ?? '';
      const members = action.type === 'close' ? [] : url ? ordered.map(site=>site.id) :
        ordered.filter(site=>site.id===visitSite || syntheticSites.includes(site.id)).map(site=>site.id);
      const navigate = action.type === 'open' || url !== old?.url;
      const current = {...old,...action,id,url,members,navigate,loadedTime:navigate ? engine.time : old?.loadedTime};
      if (url !== old?.url) for (const field of ['title','text','referrer']) current[field] = action[field] ?? '';
      if (action.type === 'close') physicalTabs.delete(id);
      else {
        if (!old || navigate && previewClosures.has(id)) engine.createTab(id,action.openerTab);
        physicalTabs.set(id,current);
      }
      const batch = [];
      for (const site of ordered) {
        const exists = view[site.id].tabs.some(tab=>tab.id===id);
        if (members.includes(site.id)) {
          if (!exists && action.type !== 'open' && !navigate && old?.members.includes(site.id)) continue;
          batch.push({...(exists ? action : current),site:site.id,url,navigate,loadedTime:current.loadedTime,tab:id,type:exists?'activity':'open'});
        } else if (exists) batch.push({type:'close',site:site.id,tab:id});
      }
      engine.applyAll(batch,[...physicalTabs.values()]);
      for (const tab of physicalTabs.values()) tab.navigate = false;
    } else if (['click','continue','password'].includes(action.type)) {
      const row = timeline.at(-1);
      const visit = id === 'main' ? row.visit : visitFor(row.sites,id);
      const expected = {click:'click',continue:'continue',password:'blocked'}[action.type];
      if (visit.state !== expected) continue;
      // Sample eligibility before changing any profile, just like a single
      // submission on the installed gate. One proof may admit several profiles.
      const candidates = action.type === 'password' ? visit.passwordSites : visit.profiles.filter(siteId=>
        row.sites[siteId].tabs.find(tab=>tab.id===id)?.state === expected);
      for (const siteId of candidates) {
        engine.apply({...action,site:siteId,tab:id,classicVerified:action.classicVerifiedSites?.includes(siteId) === true});
      }
    } else if (action.type === 'advance' || action.type === 'suspend' || action.type === 'resume' || config.sites.some(site=>site.id===action.site)) engine.apply(action);
  }
  const final = timeline.at(-1);
  return {start:initial,end:engine.time,sites:final.sites,timeline,...(previewClosures ? {visit:final.visit} : {})};
}
