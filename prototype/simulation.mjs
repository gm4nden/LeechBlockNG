import {Budget, sameAccounting} from './simulation-budget.mjs';
import {DAY, MINUTE, compileSchedule, scheduleActive, nextScheduleChange, legacyFixedStart} from './simulation-time.mjs';
import {matchesPage, classicPageMatch, cleanClassicURL} from './matching.mjs';
import {classicPagePassword,compileInstalledRules} from './installed-rules.mjs';
import {customBlockPage, effectivePageResponse, filterUnavailableOnOpen, redirectCycle} from './page-response.mjs';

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
function matchingAdmission(admission, url, time) {
  if (!admission || admission.until != null && admission.until <= time) return null;
  const {host,path} = admissionTarget(url);
  return (admission.host == null || admission.host === host) && (admission.path == null || admission.path === path) ? admission : null;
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
const matchesBasis = (basis, tab, focused = tab.focused) => {
  switch (basis) {
    case 'audio': return tab.audio;
    case 'focused': return focused;
    case 'focused-audio': return focused && tab.audio;
    default: return true;
  }
};
const qualified = (basis, tab, focused) =>
  !tab.gated && !tab.recoveryGate && !tab.legacyWait && !tab.physicalGated && matchesBasis(basis, tab, focused);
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
  const repeats = new Map(), repeatObligations = new Map();
  for (const rule of rules) {
    if (rule.kind !== 'repeat') continue;
    const prior = saved?.repeats?.[rule.id];
    repeats.set(rule.id, {
      rule, counted: prior?.counted ?? 0, counting: false, resetIn: null,
      breakElapsed: prior?.breakBasis === (rule.basis ?? site.basis) ? prior?.breakElapsed ?? 0 : 0,
    });
    if (prior?.due) repeatObligations.set(rule.id, prior.obligation ?? newRepeatObligation(site));
  }
  return {
    ...site, rules, tabs: new Map(), visiting: false, visitEntry: false, wait: null,
    legacyEntries: rules.filter(visitRule),
    state: 'closed', counted: 0, requested: false, focused: false, suspended: false,
    matchedTabCount: 0, hasScopedTab: false, lastMatched: true, lockdownUntil: saved?.lockdownUntil ?? null, overrideUntil: saved?.overrideUntil ?? null,
    minBlockUntil: saved?.minBlockUntil ?? null, accountingSuspended:Boolean(saved?.accountingSuspended),
    entryDone: new Set(), passwordRules: new Set(), overrideApplied: false, response: null, warning: null, nextWarning: null,
    repeats, repeatObligations,
    requestedFor(rule) {
      if (this.suspended) return false;
      if (!rule.classicPolicy) {
        if (!rule.legacySet && (!rule.basis || rule.basis === this.basis)) return this.requested;
        for (const tab of this.tabs.values()) if (tab.matched && tab.excludedReason === null &&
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
      for (const tab of this.tabs.values()) if (tab.classicAccounting && !tab.gated && !tab.recoveryGate && !tab.physicalGated &&
          (!tab.effect || tab.effect.action === 'filter') && !tab.legacyWait &&
          (!policy.countAudio || tab.audio) &&
          (!policy.countFocus || (tab.classicFocused ?? tab.focused))) {
        if (!policy.countFocus) return 1;
        rate++;
      }
      return rate;
    },
    awayFor(rule, ignorePendingGate) {
      const inactive = rule.kind === 'repeat' || rule.awayBasis === 'inactive';
      if (inactive && this.suspended) return true;
      for (const tab of this.tabs.values()) {
        if (!tab.matched || inactive && tab.excludedReason !== null || tab.recoveryAway === 'away') continue;
        if (ignorePendingGate && tab.recoveryAway === 'pending') continue;
        if (!inactive || tab.gated || tab.physicalWaitGate || tab.recoveryAway === 'pending') return false;
        if (rule.kind === 'repeat' && (tab.legacyWait || sharedWaitForTab(this, tab))) return false;
        // Keep the installed redirect/close heartbeat: a departing live
        // document cannot count use, but it has not yet left its matches.
        if (tab.recoveryAway === 'departing') continue;
        if (matchesBasis(rule.basis ?? this.basis, tab, rule.legacySet ? tab.classicFocused : tab.focused)) return false;
      }
      return true;
    },
  };
}

const backgroundOnly = 'Background tabs only';
const classicTabMode = 'Page does not match the selected tab mode';

function exclusion(site, tab) {
  if (site.classicPolicy) {
    const evidence = tab.classicMatch ?? classicMatch(site,tab,{ignoreScope:true});
    const privacy = privacyMatches(site.classicPolicy,tab);
    tab.classicAccounting = Boolean(evidence.accounting && privacy);
    tab.countOnly = Boolean(evidence.countOnly && privacy);
    tab.timerMatch = privacy && activeMatches(site.classicPolicy,tab) && Boolean(evidence.timerMatch ?? evidence.matched);
    tab.keyword = evidence.keyword ?? null;
    if (!privacy) return 'Page does not match the selected privacy mode';
    if (!activeMatches(site.classicPolicy,tab)) return classicTabMode;
    return !tab.metadataUnknown && evidence.matched ? null : 'Page does not match this website';
  }
  if (tab.metadataUnknown || tab.url && !(site.matchKey && tab.matchKey === site.matchKey) && !matchesPage(site, tab)) return 'Page does not match this website';
  if (site.privacy === 'private' && !tab.private) return 'Private tabs only';
  if (site.privacy === 'normal' && tab.private) return 'Normal tabs only';
  // A tracked, gated tab keeps its visit while Firefox resolves a move.
  if (tab.scopeUnknown && tab.gated) return null;
  if (site.tabScope === 'active' && !tab.focused) return 'Active tabs only';
  if (site.tabScope === 'background' && tab.focused) return backgroundOnly;
  return null;
}

function updateTab(site, tab, action) {
  const newTarget = action.url !== undefined && action.url !== tab.url;
  if (newTarget || action.navigate) tab.physicalWaitGate = tab.recoveryGate = false;
  if (newTarget) {
    tab.title = tab.text = tab.referrer = '';
    tab.matchKey = null;
    tab.classicMatch = null;
    tab.loadedTime = null;
    tab.keepFilterGrace = tab.filterUnavailable = false;
    tab.effect = null;
    tab.legacyWait = null;
  } else if (site.classicPolicy && tab.legacyWait?.stage === 'continue' && (action.type === 'open' || action.gated === false && tab.gated)) {
    tab.legacyWait = null;
  }
  for (const key of ['url', 'title', 'text', 'referrer']) if (action[key] !== undefined) tab[key] = action[key] ?? '';
  if (action.matchKey !== undefined) tab.matchKey = action.matchKey;
  if (action.metadataUnknown !== undefined) tab.metadataUnknown = Boolean(action.metadataUnknown);
  if (action.classicMatch !== undefined) tab.classicMatch = action.classicMatch;
  if (action.redirectChain !== undefined) tab.redirectChain = action.redirectChain;
  for (const key of ['active','browserActive','classicFocused','loadedTime','scopeUnknown']) if (action[key] !== undefined) tab[key] = action[key];
  if (action.visitPending !== undefined) tab.visitPending = Boolean(action.visitPending);
  if (action.waitPending !== undefined) tab.waitPending = Boolean(action.waitPending);
  for (const key of ['private', 'focused', 'audio']) if (action[key] !== undefined) tab[key] = Boolean(action[key]);
  if (action.gated !== undefined) tab.gated = Boolean(action.gated);
  if (action.waitGate !== undefined) tab.waitGate = Boolean(action.waitGate);
  if (action.recoveryGate !== undefined) tab.recoveryGate = Boolean(action.recoveryGate);
  if (action.filterUnavailable !== undefined) tab.filterUnavailable = action.filterUnavailable;
  const reason = exclusion(site, tab);
  if ((tab.backgroundWait || tab.backgroundAdmission) && (newTarget || action.navigate || action.type === 'open' ||
      site.classicPolicy || site.tabScope !== 'background' || reason && reason !== backgroundOnly)) {
    tab.backgroundWait = null;
    tab.backgroundAdmission = false;
  }
  if (action.backgroundWait?.length && tab.gated && reason === backgroundOnly) tab.backgroundWait = action.backgroundWait;
  if (tab.backgroundAdmission && reason === null && !tab.scopeUnknown) tab.backgroundAdmission = false;
  // A move can temporarily obscure scope, but cannot expand a wait-only
  // match into ordinary eligibility.
  tab.excludedReason = reason ?? (tab.scopeUnknown && tab.excludedReason === backgroundOnly &&
    (tab.backgroundWait || tab.backgroundAdmission) ? backgroundOnly : null);
  tab.matched = tab.excludedReason === null || Boolean(tab.backgroundWait);
}

function updateActivity(site) {
  const previous = site.visiting;
  site.requested = false;
  site.focused = false;
  site.matchedTabCount = 0;
  site.hasScopedTab = site.visiting = false;
  for (const tab of site.tabs.values()) {
    if (!tab.matched) {
      site.visiting ||= Boolean(tab.visitPending || tab.backgroundAdmission);
      continue;
    }
    site.visiting = true;
    ++site.matchedTabCount;
    const inScope = tab.excludedReason === null;
    site.hasScopedTab ||= inScope;
    if (!site.suspended) {
      site.requested ||= inScope && qualified(site.basis, tab);
      site.focused ||= tab.focused;
    }
  }
  if (site.tabs.size) site.lastMatched = site.hasScopedTab;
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
  return policy ? !(site.lockdownUntil > time && !policy.allowOverLock) :
    rule.allowOverLock !== false || !(rule.lockdownUntil > time);
};

// Keep the raw timer for display and edit protection. Effective access may
// waive some owning rules, but never a separate lockdown on the whole site.
function lockdownDeadline(site, time) {
  let until = site.localLockdownUntil;
  for (const rule of site.rules)
    if (rule.enabled && rule.lockdownUntil != null && (until == null || rule.lockdownUntil > until) &&
        (time == null || !overridden(site, rule, time))) until = rule.lockdownUntil;
  return until;
}

const nativeLockdownDeadline = (site, time) =>
  site.lockdownUntil > time && site.overrideUntil > time ? lockdownDeadline(site, time) : site.lockdownUntil;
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

function requiresRecovery(rule, time) {
  return rule.budget?.recoversAway && isHardRule(rule) && !rule.budget.usable(time) &&
    !scheduleAt(bindingSchedule(rule,false),time,rule.clock) && scheduleAt(bindingSchedule(rule,true),time,rule.clock);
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

const classicOverrideApplies = (rule,url) => rule.classicPolicy.prevOverride ||
  !/^about:(addons|support|profiles|debugging)/i.test(cleanClassicURL(url));

function classicOverrideForTab(site, rule, tab, time) {
  return overridden(site,rule,time) && classicOverrideApplies(rule,tab.url);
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
  if (tab.timerMatch && tab.classicAccounting && (!tab.matched || tab.countOnly)) {
    const balance = classicBudgetRemaining(site,rule,now);
    return Number.isFinite(balance) ? balance/1000 : null;
  }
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

// Identify this instance of the debt, not just a rule that may come due again.
const newRepeatObligation = site => site.repeatContinueKey ? crypto.randomUUID() : null;
const repeatOwed = (site, rule) => rule.kind === 'repeat' && nonnegative(rule.interval) > 0 &&
  (site.repeatObligations.has(rule.id) || site.repeats.get(rule.id).counted >= rule.interval * MINUTE);
const repeatDue = (site, rule) => rule.active && repeatOwed(site,rule);
const entryOwed = (site, rule) => rule.kind === 'entry' && !rule.legacyEntry && !site.entryDone.has(rule.id);
const entryDue = (site, rule) => site.visitEntry && rule.active && entryOwed(site,rule);
const deferredEntry = (site, time) => site.rules.some(r => entryDue(site, r) && overridden(site, r, time));

const currentlyActive = rule => rule.active;
function repeatWaitSeconds(rule, rules, active = currentlyActive) {
  if (rule.waitSeconds != null) return nonnegative(rule.waitSeconds);
  let longest = 0, applicable = 0;
  for (const entry of rules) if (entry.kind === 'entry') {
    const seconds = nonnegative(entry.seconds);
    longest = Math.max(longest, seconds);
    if (active(entry)) applicable = Math.max(applicable, seconds);
  }
  return applicable || longest;
}

// Only partial intervals can be forgiven. Observe every transition, including
// a resume and pause at the same instant, so separate breaks never add up.
function observeRepeats(site) {
  for (const progress of site.repeats.values()) {
    const {rule} = progress;
    progress.counting = site.state === 'allowed' && rule.active && rule.interval > 0 && site.requestedFor(rule);
    progress.resetIn = null;
    if (progress.counting || !progress.counted || !rule.enabled || rule.resetAfterSeconds === 0 || repeatOwed(site, rule)) {
      progress.breakElapsed = 0;
      continue;
    }
    if (!site.awayFor(rule)) {
      // A pending hard gate can be confirmed in the same instant.
      if (progress.breakElapsed && !site.awayFor(rule, true)) progress.breakElapsed = 0;
      continue;
    }
    const seconds = rule.resetAfterSeconds ?? repeatWaitSeconds(rule, site.rules);
    if (!(seconds > 0)) continue;
    const remaining = seconds * 1000 - progress.breakElapsed;
    if (remaining > 0) progress.resetIn = remaining;
    else progress.counted = progress.breakElapsed = 0;
  }
}

// Gate one site (not each tab). If several waits bind simultaneously, one
// wait satisfying every requirement suffices; a pending repeat takes priority
// over a new visit's entry gate.
function gating(site, time, returning = false, scoped = site.hasScopedTab) {
  const active = r => returning ? r.enabled && scheduleAt(r.countSchedule,time,r.clock) : r.active;
  const owedInScope = r => {
    if (returning || scoped) return true;
    for (const tab of site.tabs.values()) if (tab.excludedReason === backgroundOnly && tab.backgroundWait?.includes(r.id)) return true;
    return false;
  };
  const repeats = site.rules.filter(r => repeatOwed(site,r) && active(r) && owedInScope(r) && !overridden(site, r, time));
  const needsEntry = site.visitEntry || returning && !site.visiting;
  if (!repeats.length && !needsEntry) return null;
  const due = repeats.length ? repeats : site.rules.filter(r => entryOwed(site, r) && active(r) && owedInScope(r) && !overridden(site, r, time));
  if (!due.length) return null;
  const duration = Math.max(...due.map(r => r.kind === 'entry' ? nonnegative(r.seconds) : repeatWaitSeconds(r, site.rules, active))) * 1000;
  return reconcileWait(due, duration, site.wait, time);
}

function makeWait(due, duration, previous) {
  const ruleIds = due.map(r => r.id), signature = ruleIds.join('\0');
  if (previous?.signature === signature) return previous;
  return {
    signature, ruleIds, due, duration, kind: due[0].kind, stage: 'click', end: null,
    requireFocus: due.some(r => r.requireFocus), autoStart: due.every(r => r.autoStart), autoContinue: due.every(r => r.autoContinue),
  };
}

function reconcileWait(due, duration, previous, now) {
  const wait = makeWait(due, duration, previous?.duration === duration ? previous : null);
  // A countdown still satisfies a surviving subset. A newly due rule
  // requires its own countdown, not credit from unrelated elapsed time.
  if (previous && previous !== wait && due.every(r => previous.ruleIds.includes(r.id))) {
    if (previous.stage === 'continue' && duration > previous.duration) {
      wait.stage = 'waiting';
      wait.end = now + duration - previous.duration;
    } else {
      wait.stage = previous.stage;
      wait.end = previous.end == null ? null : previous.end - previous.duration + duration;
    }
    wait.startRequested = previous.startRequested;
  }
  return wait;
}

const nativeBlockedTab = (site, tab) => site.state === 'blocked' && tab.excludedReason === null;
const sharedWaitForTab = (site, tab) => site.wait && (tab.excludedReason === null ? !nativeBlockedTab(site,tab) :
  site.wait.ruleIds.some(id => tab.backgroundWait?.includes(id))) ? site.wait : null;

function waitFocused(site) {
  if (site.suspended) return false;
  for (const tab of site.tabs.values()) if (tab.focused && sharedWaitForTab(site,tab)) return true;
  return false;
}

// The preview interrupts access at the simulated boundary. Installed waits
// start only after Firefox has actually gated the relevant documents.
function waitReady(site, tab) {
  if (!site.physicalPreview && !site.requireGate) return true;
  const key = site.physicalPreview ? 'physicalWaitGate' : 'waitGate';
  if (tab) return Boolean(tab[key]);
  for (const tab of site.tabs.values()) if (!tab[key] && (sharedWaitForTab(site,tab) ||
      site.state !== 'blocked' && (tab.visitPending || tab.waitPending))) return false;
  return true;
}

function startWait(site, time, tab) {
  const wait = tab ? tab.legacyWait : site.wait;
  if (site.suspended || wait?.stage !== 'click' || !waitReady(site, tab) || wait.requireFocus && !(tab ? tab.focused : waitFocused(site))) return false;
  wait.stage = 'waiting';
  wait.startRequested = false;
  wait.end = time + wait.duration;
  return true;
}

// Background tabs can carry the waits they already owe into the foreground,
// where they neither count time nor acquire newly due obligations.
function syncBackgroundWait(site) {
  if (site.tabScope !== 'background') return;
  let changed = false;
  for (const tab of site.tabs.values()) {
    const ruleIds = (sharedWaitForTab(site,tab) ?? tab.legacyWait)?.ruleIds;
    if (tab.excludedReason === null && !tab.scopeUnknown) tab.backgroundWait = ruleIds ?? null;
    else if (tab.backgroundWait && !tab.backgroundWait.every(id => ruleIds?.includes(id))) {
      const remaining = ruleIds && tab.backgroundWait.filter(id => ruleIds.includes(id));
      tab.backgroundWait = remaining?.length ? remaining : null;
      if (!tab.backgroundWait && tab.excludedReason === backgroundOnly) {
        tab.matched = false;
        changed = true;
      }
    }
  }
  if (changed) updateActivity(site);
}

function completeWait(site, time, onRepeatObligationChange) {
  for (const rule of site.wait.due) if (rule.kind === 'repeat') {
    site.repeats.get(rule.id).counted = 0;
    if (site.repeatObligations.delete(rule.id)) onRepeatObligationChange?.();
  }
  // Completing a repeat can satisfy this visit's entry wait as before, but
  // cannot silently consume an entry gate temporarily deferred by override.
  for (const rule of site.rules) if (rule.kind === 'entry' && !rule.legacyEntry && !overridden(site, rule, time)) site.entryDone.add(rule.id);
  site.visitEntry = deferredEntry(site, time);
  if (site.tabScope === 'background' && site.entryDone.size) {
    // Return to the same visit after Continue, even if the tab is still
    // focused. That admission must not make the foreground page clockable.
    for (const tab of site.tabs.values()) if (tab.excludedReason === backgroundOnly && sharedWaitForTab(site,tab))
      tab.backgroundAdmission = true;
  }
  site.wait = null;
}

function completeLegacyWait(tab, now) {
  for (const rule of tab.legacyWait.due) {
    if (rule.classicPolicy) {
      if (!classicAdmission(tab,rule,now)) grantClassicAdmission(tab,rule,now);
    } else tab.legacyVisit.done.add(rule.id);
  }
  tab.legacyWait = null;
}

function settleLegacy(site, now) {
  if (!site.legacyEntries.length) return;
  let allowed = false, first = null;
  for (const tab of site.tabs.values()) {
    if (!tab.matched || nativeBlockedTab(site,tab) || sharedWaitForTab(site,tab)) {
      tab.legacyWait = null;
      continue;
    }
    let due, seconds = 0;
    for (const rule of site.legacyEntries) {
      if (!rule.active || !legacyEntryEligible(tab, rule) || overridden(site, rule, now) ||
          tab.excludedReason !== null && !tab.backgroundWait?.includes(rule.id)) continue;
      (due ??= []).push(rule);
      seconds = Math.max(seconds, rule.seconds);
    }
    tab.legacyWait = due ? reconcileWait(due, seconds * 1000, tab.legacyWait, now) : null;
    const wait = tab.legacyWait;
    if (wait) {
      if (wait.requireFocus && (site.suspended || !tab.focused) && wait.stage === 'waiting') {
        wait.stage = 'click';
        wait.end = null;
      }
      if (wait.stage === 'click' && wait.autoStart) startWait(site, now, tab);
      if ((wait.stage === 'continue' || wait.stage === 'waiting' && now >= wait.end) && waitReady(site,tab)) {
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
  if (!allowed && first && site.state === 'allowed') site.state = first.stage;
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
    // Keep the gate's focus obligation through the eligibility check, but
    // never let an expired permission satisfy the next countdown.
    const expiredContinue = !permitted && tab.legacyWait?.stage === 'continue';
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
    const dueAt = rule.enabled && tab.matched && !tab.countOnly && (!gated || tab.keepFilterGrace) && tab.loadedTime != null && loadGrace
      ? elapsedTime(site.clock,tab.loadedTime) + loadGrace : null;
    tab.checkAt = dueAt != null && dueAt > now ? dueAt : null;
    // Unknown move topology cannot release or start a gate. Keep an existing
    // scoped wait dormant until Firefox confirms the tab's new window and scope.
    if (tab.scopeUnknown && gated && tab.legacyWait && binding && !bypass &&
        (site.tabScope === 'active' || site.tabScope === 'background')) continue;
    // Selection changes an inactive-only tab's scope, but is how the user
    // fulfills a focus-required wait that already gated this same document.
    const carriedDelay = gated && site.tabScope === 'background' && tab.excludedReason === classicTabMode &&
      tab.legacyWait?.requireFocus && !tab.metadataUnknown &&
      (tab.classicMatch ?? classicMatch(site,tab,{ignoreScope:true})).matched;
    const eligible = (tab.matched || carriedDelay) && !tab.countOnly && !tab.admitted && !bypass && binding &&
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
      const previous = expiredContinue ? null : tab.legacyWait;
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
  if (site.state === 'allowed' || site.state === 'closed' || site.state === 'blocked') return null;
  if (site.wait) return site.wait;
  for (const tab of site.tabs.values()) if (tab.legacyWait) return tab.legacyWait;
  return null;
}

function waitDetails(wait, now, ready) {
  return {
    waitSeconds: wait ? wait.stage === 'waiting' ? Math.max(0, (wait.end-now)/1000) : wait.stage === 'continue' ? 0 : wait.duration/1000 : null,
    gate: wait?.kind ?? null, gateName: wait?.due.map(r=>r.name).join(' + ') ?? null,
    waitRequireFocus: wait?.requireFocus ?? null, waitAutoContinue: wait?.autoContinue ?? null,
    waitReady: wait ? ready : null, waitAutoStart: wait?.autoStart ?? null, waitStartRequested: wait?.startRequested ?? false,
    ...(wait?.stage === 'continue' && wait.continueKey ? {repeatContinue:wait.continueKey} : {}),
    ...(wait?.due[0]?.classicPolicy ? {legacySet:wait.due[0].classicPolicy.set} : {}),
  };
}

const sameWait = (old, next) => old && next && ['signature','duration','requireFocus','autoStart','autoContinue'].every(key => old[key] === next[key]);
const sameEntry = (old, next) => old?.classicPolicy && next.classicPolicy ?
  sameFields(old.classicPolicy,next.classicPolicy,['delayFirst','delayFirstMode','delayAllowMins','delaySecs','delayCancel','delayAutoLoad','blockURL','closeTab','applyFilter','passwordRequire']) &&
    old.allowPassword === next.allowPassword && (!next.allowPassword || classicPagePassword(old.classicPolicy) === classicPagePassword(next.classicPolicy)) &&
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
  // Preserve existing match proofs for sites without a custom expression.
  if (site.regexKeyword) values.push(site.regexKeyword);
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
  sameFields(old, next, ['kind','enabled','allowOverride','basis','combine','amount','method','period','offset','rollover','legacyPeriod','earn','away','awayBasis','minBreak','recoveryStart','grants','compiledSchedule']);

function tabForWait(site, action) {
  if (action.tab != null) return site.tabs.get(action.tab);
  if (site.tabs.has('main')) return site.tabs.get('main');
  for (const tab of site.tabs.values()) if (tab.legacyWait) return tab;
}

function blockResponse(site) {
  const action = site.blockAction ?? 'block';
  const response = {
    action,
    redirectUrl: action === 'redirect' ? site.redirectUrl ?? '' : action === 'blank' ? 'about:blank' : null,
    filter: action === 'filter' ? site.filter ?? 'blur' : null,
    muted: action === 'filter' && Boolean(site.mute),
  };
  if (action === 'filter') {
    if (response.filter === 'custom') response.filterCustom = site.filterCustom;
    if (site.filterIntensity !== undefined) response.filterIntensity = site.filterIntensity;
  } else if (action !== 'close') {
    if (site.addHistory) response.addHistory = true;
    if (action === 'block' || action === 'password') {
      if (site.customMsg) response.customMsg = site.customMsg;
      if (site.reloadSecs) response.reloadSecs = site.reloadSecs;
    }
  }
  return response;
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

const previewURLKey = url => { try { return new URL(url).href; } catch { return null; } };
const previewLandingURL = url => previewURLKey(url) ?? url;

function previewResponse(site, response, url, departure) {
  const effective = effectivePageResponse(response,url,site.classicPolicy);
  if (effective?.action !== 'redirect' && effective?.action !== 'blank') return effective;
  const canonical = previewURLKey(effective.redirectUrl);
  const target = canonical ?? effective.redirectUrl;
  if (redirectCycle(departure,site.id,target)) return {action:'block'};
  if (!canonical && /^[\w-]+:/.test(target)) return {action:'block'};
  if (effective.action === 'redirect' && !site.classicPolicy && !/^https?:\/\//.test(canonical ?? '')) return {action:'block'};
  return effective;
}

function previewReturn(target, current, at) {
  return {...target,departure:undefined,recoverySite:undefined,loadedTime:at,focused:current.focused,active:current.active,
    browserActive:current.browserActive,classicFocused:current.classicFocused,private:current.private};
}

// A forecast can branch from a real visit. Never extend its redirect chain in place.
function previewNavigation(old, site, response, now, clock) {
  const chain = old.departure, source = chain?.source ?? old;
  const departure = {site:site.id,response,source,sourceKey:chain?.sourceKey ?? previewURLKey(source.url) ?? source.url,
    redirectedBy:new Set(chain?.redirectedBy).add(site.id),visitedKeys:new Set(chain?.visitedKeys)};
  if (response.action === 'close') return {...old,closed:true,departure};
  const url = previewLandingURL(response.redirectUrl);
  departure.visitedKeys.add(url);
  // The custom receiver retries the most recent blocked URL, not the first
  // page in the chain. Like Return, the retry starts a fresh navigation.
  if (site.classicPolicy?.reloadSecs > 0 && customBlockPage(url)) {
    if (/^file:/i.test(old.url)) departure.manualFileReturn = true;
    else {
      departure.retryAt = now + Math.ceil(site.classicPolicy.reloadSecs)*1000;
      departure.retryTarget = chain ? {...old,departure:undefined} : old;
    }
  }
  return {id:old.id,url,loadedTime:wallTime(clock,now),focused:old.focused,active:old.active,
    browserActive:old.browserActive,classicFocused:old.classicFocused,private:old.private,audio:false,departure};
}

const needsPasswordAdmission = (site, rule, time) => !bypassed(site, rule, time) && hardRuleBinds(rule, time);

function canAdmitPassword(site, time) {
  if (site.classicPolicy) return [...site.tabs.values()].some(tab=>tab.passwordAvailable);
  if (site.state !== 'blocked' || nativeLockdownDeadline(site, time) > time || site.blockAction !== 'password' || !site.blockPassword) return false;
  let eligible = false;
  for (const rule of site.rules) {
    if (!needsPasswordAdmission(site, rule, time)) continue;
    if (rule.allowPassword !== true) return false;
    eligible = true;
  }
  return eligible;
}

function settle(site, now, onRepeatObligationChange, restoredContinues) {
  site.overrideApplied = false;
  if (!site.matchedTabCount) {
    site.state = site.tabs.size ? 'allowed' : 'closed';
    if (site.response?.action !== 'close') site.response = null;
    settleLegacy(site, now);
    return null;
  }
  const hard = site.hasScopedTab ? site.rules.filter(r => hardRuleBinds(r, now)) : [];
  site.overrideApplied = site.rules.some(r => overridden(site, r, now) &&
    (site.hasScopedTab && r.enabled && r.lockdownUntil > now || hard.includes(r) || repeatDue(site, r) || entryDue(site, r)));
  const blocked = site.hasScopedTab && (nativeLockdownDeadline(site, now) > now || hard.some(r => !bypassed(site, r, now)));
  site.response = blocked ? blockResponse(site) : null;
  site.state = blocked ? 'blocked' : 'allowed';

  // A hard block suppresses delays on tabs within its scope, not delays
  // that another tab was already carrying outside that scope.
  const wait = site.wait = gating(site, now, false, site.hasScopedTab && !blocked);
  if (wait) {
    if (wait.kind === 'repeat' && !wait.autoContinue && site.repeatContinueKey) {
      wait.continueKey ??= JSON.stringify([site.repeatContinueKey,site.basis,wait.duration,
        wait.due.map(rule => [rule.id,site.repeatObligations.get(rule.id),rule.interval,rule.waitSeconds,
          Boolean(rule.requireFocus),Boolean(rule.autoStart),Boolean(rule.autoContinue),Boolean(rule.allowOverride),
          rule.basis ?? site.basis,rule.compiledSchedule]).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)]);
      // The browser supplies a claim only when opening a session-authenticated
      // gate. The countdown is complete, but the interruption remains owed.
      if (restoredContinues?.has(wait.continueKey)) {
        wait.stage = 'continue';
        wait.end = null;
        wait.startRequested = false;
      }
    }
    if (wait.requireFocus && !waitFocused(site) && wait.stage === 'waiting') {
      wait.stage = 'click';
      wait.end = null;
      wait.startRequested = false;
    }
    if (wait.stage === 'click' && (wait.autoStart || wait.startRequested)) startWait(site, now);
    if ((wait.stage === 'continue' || wait.stage === 'waiting' && now >= wait.end) && waitReady(site)) {
      if (wait.autoContinue) completeWait(site, now, onRepeatObligationChange);
      else wait.stage = 'continue';
    }
    if (!blocked && site.wait) site.state = wait.stage;
  } else if (!blocked) site.visitEntry = deferredEntry(site, now);
  settleLegacy(site, now);
  syncBackgroundWait(site);

  if (site.response?.action === 'close' && !site.physicalPreview && !site.requireGate) {
    for (const [id, tab] of site.tabs) if (nativeBlockedTab(site,tab)) site.tabs.delete(id);
    updateActivity(site);
    site.state = site.wait?.stage ?? (site.tabs.size ? 'allowed' : 'closed');
    if (!site.wait) settleLegacy(site,now);
    return `${site.name}: blocked tabs closed`;
  }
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
  if (includeLockdown) for (const [site] of subjects)
    if (!site.classicPolicy && site.localLockdownUntil > cursor) cursor = site.localLockdownUntil;
  while (true) {
    let nextPhase = null, blockedUntil = null;
    const grouped = new Map();
    for (const [site, rules] of subjects) for (const rule of rules) {
      if (!rule.enabled) continue;
      const locked = includeLockdown && !site.classicPolicy && rule.lockdownUntil > cursor;
      const scheduled = site.classicPolicy || isHardRule(rule);
      const admitted = !raw && passwordAdmitted(site, rule);
      if (!locked && (!scheduled || admitted)) continue;
      if (!raw && overridden(site, rule, cursor) && (!rule.classicPolicy ||
        ![...site.tabs.values()].some(tab=>tab.matched && !tab.countOnly && !tab.admitted && !classicOverrideForTab(site,rule,tab,cursor)))) {
        nextPhase = minimum(nextPhase, site.overrideUntil);
        continue;
      }
      if (locked) blockedUntil = Math.max(blockedUntil ?? rule.lockdownUntil, rule.lockdownUntil);
      if (!scheduled || admitted) continue;
      const available = availability.get(rule.id);
      const exhausted = rule.budget && !site.accountingSuspended && (available == null || available > cursor);
      if (exhausted && available != null) nextPhase = minimum(nextPhase, available);
      if (site.classicPolicy) {
        const deadline = Math.max(site.minBlockUntil ?? -Infinity, site.lockdownUntil ?? -Infinity);
        if (deadline > cursor) blockedUntil = Math.max(blockedUntil ?? deadline,deadline);
      }
      const shift = classicShift(rule);
      const group = grouped.get(shift) ?? {clock:rule.clock,intervals:[]};
      group.intervals.push(...bindingSchedule(rule, exhausted));
      grouped.set(shift,group);
    }
    if (blockedUntil != null) {
      cursor = minimum(blockedUntil,nextPhase);
      continue;
    }
    const groups = [...grouped.values()].map(({clock,intervals})=>({clock,union:mergeIntervals(intervals)}));
    const horizon = cursor + 8*DAY;
    while (cursor < horizon) {
      if (!groups.some(({clock,union})=>scheduleAt(union,cursor,clock))) return cursor;
      const change = minimum(...groups.map(({clock,union})=>nextScheduleAt(union,cursor,clock)));
      if (change == null || nextPhase != null && nextPhase <= change) break;
      cursor = change;
    }
    if (nextPhase == null) return null;
    cursor = nextPhase;
  }
}

// Weekly repetition holds only while the civil offset is unchanged. Inspect
// a full seasonal cycle with margin, not just the destination (which may
// already be back on the original offset).
const clockSeason = 400 * DAY;
function forecastClockBoundary(offsets, from, until) {
  const limit = Math.min(until,from+clockSeason);
  let boundary = null;
  for (const clockOffset of offsets) {
    const offsetAt = time => new Date(time + clockOffset).getTimezoneOffset();
    const offset = offsetAt(from);
    let left = from;
    while (left < (boundary ?? limit)) {
      const right = Math.min(left + DAY,boundary ?? limit);
      if (offsetAt(right) !== offset) {
        let lo = left, hi = right;
        while (hi - lo > 1) {
          const mid = Math.floor((lo + hi)/2);
          if (offsetAt(mid) === offset) lo = mid;
          else hi = mid;
        }
        boundary = hi;
        break;
      }
      left = right;
    }
  }
  return boundary;
}

function classicVisitExempt(url, extensionURL, general) {
  url = cleanClassicURL(url);
  return url === 'about:blank' || !/^(http|file|about|moz-extension)/i.test(url) ||
    extensionURL && ['blocked.html','delayed.html','password.html','website/gate.html'].some(page => url.startsWith(extensionURL + page)) ||
    general.allowLBWebsite !== false && url.startsWith('https://www.proginosko.com/leechblock/');
}

function forecastTab(site, sample) {
  if (!sample.url && !sample.members?.includes(site.id)) return null;
  const tab = {url:''};
  const classicMatch = sample.blockedSite === site.id && site.classicPolicy ?
    {matched:true,keyword:sample.keyword} : sample.classicMatches?.get(site.id);
  updateTab(site,tab,classicMatch || sample.classicMatch || sample.gated ?
    {...sample,classicMatch,gated:false,waitGate:false} : sample);
  return tab.matched && !tab.countOnly ? tab : null;
}

// An uninterrupted visit cannot acquire a new navigation obligation. Keep
// a pending wait, which can still owe Continue after the obligation is cleared.
const forecastNavigationEligible = (rule,tab) => !navigationOnly(rule) || navigationOwed(rule,tab) || Boolean(tab.legacyWait);
const forecastDeparts = action => action === 'close' || action === 'redirect' || action === 'blank';

// The only projected state shared by different documents is a Classic
// minimum. Find the physical tabs that can affect one of the target's sets,
// following redirects and queued returns in either direction through minima.
function forecastDocuments(sites, targets, keyFor, previewTabs, revisit) {
  const observed = new Map(), keys = new Set(revisit ? [revisit.id] : targets);
  const carrier = revisit && previewTabs?.get(revisit.id);
  if (carrier && !carrier.closed)
    observed.set(revisit.id,{id:revisit.id,sample:carrier,departure:carrier.departure,entries:[]});
  const shared = sites.filter(site=>site.classicPolicy && nonnegative(site.classicPolicy.minBlock));
  function collect(targetOnly) {
    const only = targetOnly && keys.size === 1 && keys.values().next().value;
    for (const site of sites) for (const id of only && typeof only !== 'object' ? keys : site.tabs.keys()) {
      const tab = site.tabs.get(id);
      if (!tab) continue;
      const carriesReturn = revisit && id === revisit.id;
      const eligible = !tab.countOnly && (site.classicPolicy ? tab.matched || tab.legacyWait :
        tab.matched && tab.excludedReason === null);
      if (!eligible && !carriesReturn) continue;
      const key = carriesReturn ? id : keyFor(id,tab);
      if (keys.has(key) !== targetOnly) continue;
      let page = observed.get(key);
      if (!page) {
        const sample = previewTabs?.get(id) ?? tab;
        page = {id,sample,departure:sample.departure ?? tab.redirectChain,entries:[]};
        observed.set(key,page);
      }
      if (eligible) page.entries.push([site,tab]);
    }
    if (!targetOnly) for (const sample of previewTabs?.values() ?? []) {
      if (sample.departure?.retryAt != null && !observed.has(sample.id))
        observed.set(sample.id,{id:sample.id,sample,departure:sample.departure,entries:[]});
    }
  }
  if (keys.size) collect(true);
  if (!shared.length) return {observed,keys};
  const sharedSet = new Set(shared);
  function reachable(page, target = false) {
    const sets = new Set(), seen = new Set(), landings = [];
    let canDepart = false, canRetry = false;
    function scan(site, tab, sample, initial) {
      if (initial && site.classicPolicy && !forecastNavigationEligible(site.rules[0],tab)) return;
      if (sharedSet.has(site)) sets.add(site);
      if (!forecastDeparts(site.blockAction)) return;
      const response = previewResponse(site,{...blockResponse(site),keyword:tab.keyword},sample.url,initial ? page.departure : undefined);
      if (!forecastDeparts(response.action)) return;
      canDepart ||= initial;
      if (response.action === 'close') return;
      // $U can produce a different URL on every hop. Conservatively keep
      // its possible dependencies, without enumerating the redirect paths.
      if (site.classicPolicy && site.redirectUrl?.includes('$U')) {
        for (const site of shared) sets.add(site);
        return;
      }
      const url = previewLandingURL(response.redirectUrl);
      canRetry ||= initial && site.classicPolicy?.reloadSecs > 0 && customBlockPage(url) && !/^file:/i.test(sample.url);
      if (!seen.has(url)) {
        seen.add(url);
        landings.push({url,focused:sample.focused,active:sample.active,browserActive:sample.browserActive,
          classicFocused:sample.classicFocused,private:sample.private});
      }
    }
    for (const [site,tab] of page.entries) scan(site,tab,page.sample,true);
    // A target departure probes its original URL as a fresh request. A
    // secondary document can acquire the same new obligations only if it
    // can actually return (including a retry armed by a future redirect).
    if (canRetry) {
      for (const [site,tab] of page.entries) if (tab.matched) scan(site,tab,page.sample,false);
    } else if (target && canDepart) {
      for (const [site,tab] of page.entries) if (tab.matched && sharedSet.has(site)) sets.add(site);
    }
    if (page.departure?.retryAt != null) landings.push(previewReturn(page.departure.retryTarget,page.sample,null));
    for (const sample of landings) {
      for (const site of sites) {
        const tab = forecastTab(site,sample);
        if (tab) scan(site,tab,sample,false);
      }
    }
    return sets;
  }

  const connected = revisit ? new Set(shared.filter(site=>forecastTab(site,revisit))) : new Set();
  for (const key of keys) {
    const page = observed.get(key);
    if (page) for (const site of reachable(page,!revisit)) connected.add(site);
  }
  if (connected.size) {
    collect(false);
    const links = new Map(), matchesByTab = new Map();
    for (const [key,page] of observed) if (!keys.has(key)) {
      const matches = reachable(page);
      if (matches.size) matchesByTab.set(key,matches);
      for (const site of matches) {
        let tabs = links.get(site);
        if (!tabs) links.set(site,tabs = []);
        tabs.push(key);
      }
    }
    for (const site of connected) for (const key of links.get(site) ?? []) if (!keys.has(key)) {
      keys.add(key);
      for (const site of matchesByTab.get(key)) connected.add(site);
    }
  }
  return {observed,keys};
}

// Keep only an exponentially spaced checkpoint (Brent cycle detection).
// A long combination of independent periods need not retain every state.
function forecastCycle() {
  let key, time, steps = 0, span = 1;
  return {
    reset() { key = undefined; steps = 0; span = 1; },
    period(state,cursor) {
      if (key === state) return cursor - time;
      if (key === undefined || steps === span) {
        key = state;
        time = cursor;
        span *= 2;
        steps = 0;
      }
      ++steps;
      return 0;
    },
  };
}

function classicAccessForecast(orderedSites, subjects, targets, keyFor, now, availableAt, includeFilters, filterGates, previewTabs, revisit,
  legacyVisits, extensionURL, general, onOpening) {
  const selected = new Set(subjects.map(([site])=>site));
  orderedSites = orderedSites.filter(site=>!site.classicPolicy || site.rules[0].enabled);
  const {observed,keys} = forecastDocuments(orderedSites,targets,keyFor,previewTabs,revisit);
  const documents = new Set();
  const projections = new Map(), projected = [], native = [];
  const offsets = new Set(), fixed = new Set(), initialAdmissions = new Set();
  let cursor = now, deadlines, index = 0, clockBoundary, clockHorizon, next, calendar, pageIndex = 0, carrier, requestPage;
  const addFixed = time => {
    if (time > cursor && !fixed.has(time)) {
      fixed.add(time);
      deadlines = null;
    }
  };
  const watchClock = clock => {
    if (!offsets.has(clock.offset)) {
      offsets.add(clock.offset);
      clockBoundary = undefined;
    }
  };
  const isolatedSite = source => ({...source,tabs:new Map(),entryDone:new Set(),passwordRules:new Set()});
  function projection(source) {
    let entry = projections.get(source);
    if (entry) return entry;
    const choice = selected.has(source);
    addFixed(source.overrideUntil);
    if (source.classicPolicy) {
      addFixed(source.lockdownUntil);
      const original = source.rules[0], available = availableAt(original);
      const budget = original.budget && {usable: time => available != null && available <= time};
      const site = {...isolatedSite(source),rules:[{...original,budget}]};
      addFixed(available);
      watchClock(original.clock);
      projected.push(site);
      // Only the least restrictive budget phase can establish permanent
      // coverage. A reset at a finite time can release a budget-only block.
      const baseline = choice && bindingSchedule(original,original.budget && !source.accountingSuspended && available == null);
      entry = {site,selected:choice,baseline};
    } else {
      addFixed(source.localLockdownUntil);
      for (const rule of source.rules) if (rule.enabled) addFixed(rule.lockdownUntil);
      const rules = source.rules.filter(isHardRule);
      for (const rule of rules) {
        addFixed(availableAt(rule));
        watchClock(rule.clock);
      }
      entry = {source,rules,selected:choice,response:blockResponse(source)};
      native.push(entry);
    }
    projections.set(source,entry);
    return entry;
  }
  function addClassic(page, entry, tab) {
    const {site} = entry;
    if (page.request) {
      const probe = {...isolatedSite(site),requireGate:true};
      probe.tabs.set(page.id,tab);
      page.classic.push({...entry,tab,probe});
    } else {
      site.tabs.set(page,tab);
      page.classic.push({...entry,tab});
      if (!page.resampled && tab.loadedTime != null && nonnegative(site.classicPolicy.waitSecs))
        addFixed(elapsedTime(site.clock,tab.loadedTime) + nonnegative(site.classicPolicy.waitSecs)*1000);
    }
  }

  function initialVisit(previous) {
    if (previous?.admission) {
      initialAdmissions.add(previous.admission);
      addFixed(previous.admission.until);
    }
    return {...previous,navigationRules:new Map(previous?.navigationRules),navigationCandidates:new Map()};
  }
  for (const key of keys) {
    const observedPage = observed.get(key);
    if (!observedPage) continue;
    const {id,sample,departure,entries} = observedPage;
    const visit = initialVisit(legacyVisits.get(id) ?? entries.find(([,tab])=>tab.legacyVisit)?.[1].legacyVisit);
    // Live metadata proofs are site-specific. A queued retry of this page
    // can reuse them, but must not apply one set's evidence to another set.
    const proofs = !previewTabs && entries.filter(([,tab])=>tab.classicMatch);
    const source = proofs?.length ? {...sample,classicMatches:new Map(proofs.map(([site,tab])=>[site.id,tab.classicMatch]))} : sample;
    const page = {id,index:pageIndex++,sample:source,url:sample.url,filterUnavailable:filterUnavailableOnOpen(sample.url),classic:[],native:[],
      visit,target:!revisit && targets.has(key),departure};
    if (revisit && id === revisit.id) carrier = page;
    documents.add(page);
    for (const [source,tab] of entries) {
      const entry = projection(source);
      if (source.classicPolicy) addClassic(page,entry,{...tab,legacyVisit:visit,legacyWait:tab.legacyWait && {...tab.legacyWait}});
      else page.native.push(entry);
    }
  }

  function removeClassic(page) {
    for (const {site} of page.classic) site.tabs.delete(page);
  }
  function samplePage(page, sample, previous) {
    page.sample = sample;
    page.url = sample.url;
    page.departure = sample.departure;
    page.filterUnavailable = filterUnavailableOnOpen(sample.url);
    page.classic = [];
    page.native = [];
    page.resampled = !page.request;
    const admission = classicVisitExempt(sample.url,extensionURL,general) ? previous?.admission :
      matchingAdmission(previous?.admission,sample.url,cursor);
    const visit = page.visit = {admission,navigationRules:new Map(),navigationCandidates:new Map()};
    for (const source of orderedSites) {
      const tab = forecastTab(source,sample);
      if (!tab) continue;
      const entry = projection(source);
      if (!source.classicPolicy) {
        page.native.push(entry);
        continue;
      }
      tab.legacyVisit = visit;
      const rule = entry.site.rules[0];
      if (!page.request && navigationTracked(rule) && classicBinds(entry.site,rule,cursor,true) &&
          !classicAdmission(tab,rule,cursor) && !classicOverrideForTab(entry.site,rule,tab,cursor))
        visit.navigationRules.set(rule.id,rule.members);
      addClassic(page,entry,tab);
    }
  }

  if (revisit) {
    requestPage = {id:revisit.id,index:pageIndex++,target:true,request:true,carrier};
    samplePage(requestPage,{...revisit,loadedTime:null},carrier?.visit ?? initialVisit(legacyVisits.get(revisit.id)));
    documents.add(requestPage);
  }
  const bySet = (a,b) => a.classicPolicy.set - b.classicPolicy.set;
  projected.sort(bySet);
  const cycles = forecastCycle(), phaseCycles = forecastCycle(), edges = new Map();
  let phase;
  const earlier = new Set(), renewing = [], departures = [];
  const unavailable = (page,site) => page.filterUnavailable || page.target && filterGates?.has(site.id);
  function permanentCoverage(page) {
    // A fresh probe never navigates the physical document. A real page can
    // leave this set of owners if a native redirect or queued retry wins.
    if (!page.request && (page.departure?.retryAt != null ||
        page.native.some(({response})=>forecastDeparts(response.action)))) return false;
    let groups;
    for (const {site,tab,selected,baseline} of page.classic) {
      const rule = site.rules[0], policy = site.classicPolicy, action = site.blockAction;
      if (!page.request && !forecastNavigationEligible(rule,tab)) continue;
      // A preceding eligible non-hard owner can hand off to an opening,
      // even when it does not bind at the current cursor.
      const departs = forecastDeparts(action) &&
        forecastDeparts(previewResponse(site,{...blockResponse(site),keyword:tab.keyword},page.url,page.departure).action);
      if (!selected || classicDelay(rule) || departs || action === 'filter' && !includeFilters && !unavailable(page,site)) {
        const exhausted = rule.budget && !site.accountingSuspended && !rule.budget.usable(cursor);
        if (site.lockdownUntil > cursor || site.minBlockUntil > cursor || bindingSchedule(rule,exhausted).length) break;
        continue;
      }
      if (!tab.matched || !baseline.length || classicAdmission(tab,rule,cursor)) continue;
      const overrideStart = policy.allowOverLock ? cursor : Math.max(cursor,site.lockdownUntil ?? cursor);
      if (classicOverrideForTab(site,rule,tab,overrideStart)) continue;
      if (action === 'filter' && tab.loadedTime != null &&
          elapsedTime(site.clock,tab.loadedTime) + nonnegative(policy.waitSecs)*1000 > cursor) continue;
      const allWeek = baseline.length === 1 && baseline[0][0] === 0 && baseline[0][1] === 7*DAY;
      // A real document loses navigation eligibility when a band ends.
      // An inactive page may also lose the current physical gate on handoff.
      if (!page.request && (navigationOnly(rule) && !allWeek ||
          policy.general.processActiveTabs && !(tab.browserActive ?? tab.active ?? tab.focused) &&
          !(allWeek && (tab.effect || navigationOwed(rule,tab))))) continue;
      if (allWeek) return true;
      // A common civil clock makes the union valid even across DST. A
      // shared minimum or another tab's delay can only add to this coverage.
      groups ??= new Map();
      const offset = rule.clock.offset;
      if (groups.has(offset)) groups.get(offset).push(...baseline);
      else groups.set(offset,[...baseline]);
    }
    for (const spans of groups?.values() ?? []) {
      const union = mergeIntervals(spans);
      if (union.length === 1 && union[0][0] === 0 && union[0][1] === 7*DAY) return true;
    }
    return false;
  }
  const watchSchedule = (rule,intervals) => {
    let edge = edges.get(rule);
    if (!edge || edge.intervals !== intervals || edge.time != null && edge.time <= cursor) {
      edge = {intervals,time:nextScheduleAt(intervals,cursor,rule.clock)};
      edges.set(rule,edge);
    }
    if (edge.time != null) {
      calendar = minimum(calendar,edge.time);
      next = minimum(next,edge.time);
    }
  };
  while (true) {
    if (!deadlines) {
      deadlines = [...fixed].filter(time=>time > cursor).sort((a,b)=>a-b);
      index = 0;
      cycles.reset();
      phaseCycles.reset();
      clockBoundary = clockHorizon = undefined;
    }
    if (cursor >= deadlines[index]) {
      while (cursor >= deadlines[index]) ++index;
      cycles.reset();
      phaseCycles.reset();
      clockBoundary = clockHorizon = undefined;
    } else if (clockBoundary != null && cursor >= clockBoundary) {
      cycles.reset();
      phaseCycles.reset();
      clockBoundary = undefined;
    }
    const nextFixed = deadlines[index];
    next = minimum(nextFixed,clockBoundary);
    calendar = null;

    // Continue watching schedules of departed pages: a repeating retry
    // can re-enter one of them after its schedule changes.
    for (const entry of native) {
      const {source,rules} = entry;
      let binds = nativeLockdownDeadline(source, cursor) > cursor;
      if (!binds) for (const rule of rules) {
        if (bypassed(source,rule,cursor)) continue;
        const available = availableAt(rule);
        const intervals = bindingSchedule(rule,rule.budget && !(available != null && available <= cursor));
        watchSchedule(rule,intervals);
        binds ||= scheduleAt(intervals,cursor,rule.clock);
      }
      entry.binds = binds;
    }
    let blocked = false;
    for (const page of documents) {
      page.nativeRank = Infinity;
      page.nativeResponse = null;
      for (const {source,response,selected,binds} of page.native) {
        if (!binds) continue;
        const fallback = response.action === 'filter' && unavailable(page,source);
        if (page.target && selected && (response.action !== 'filter' || includeFilters || fallback)) blocked = true;
        const rank = fallback ? 3 : effectRank(source,response);
        if (rank < page.nativeRank) {
          page.nativeRank = rank;
          page.nativeSite = source;
          page.nativeResponse = previewResponse(source,response,page.url,page.departure);
          page.nativeGate = fallback || page.nativeResponse.action === 'block' || page.nativeResponse.action === 'password';
        }
      }
    }

    // Reuse the same eligibility, minimum and admission transitions as live
    // settlement, on isolated state. A confirmed gate can survive an owner
    // handoff without reloading; don't credit a gate still awaiting confirmation.
    let reconsider;
    do {
      earlier.clear();
      for (const site of projected) {
        const rule = site.rules[0];
        if (!classicBinds(site,rule,cursor,true) && navigationTracked(rule))
          for (const tab of site.tabs.values()) tab.legacyVisit.navigationRules.delete(rule.id);
        settleClassic(site,cursor,earlier);
      }
      reconsider = false;
      for (const page of documents) {
        // This is a fresh request at the candidate time. Inspect the shared
        // minimum and surviving admission, but don't complete a wait here.
        if (page.request) {
          if (page.carrier) page.visit.admission = matchingAdmission(page.carrier.visit.admission,page.url,cursor);
          for (const {site,tab,probe} of page.classic) {
            const rule = site.rules[0];
            if (navigationTracked(rule) && classicBinds(site,rule,cursor,true) && !classicAdmission(tab,rule,cursor))
              page.visit.navigationRules.set(rule.id,rule.members);
            else page.visit.navigationRules.delete(rule.id);
            probe.minBlockUntil = site.minBlockUntil;
            settleClassic(probe,cursor,earlier);
          }
        }
        page.owner = page.classic.find(({tab})=>tab.effect || tab.legacyWait);
        const owner = page.owner;
        const response = owner?.tab.effect, wait = owner?.tab.legacyWait;
        const effective = response && previewResponse(owner.site,response,page.url,page.departure);
        const fallback = response?.action === 'filter' && unavailable(page,owner.site);
        const nativeWins = page.nativeRank < 4;
        const winningResponse = nativeWins ? page.nativeResponse : effective;
        const action = winningResponse?.action;
        page.departing = forecastDeparts(action);
        if (page.departing) {
          if (!page.request) departures.push({page,site:nativeWins ? page.nativeSite : owner.site,response:winningResponse});
          continue;
        }
        if (page.request) continue;
        const gate = nativeWins ? page.nativeGate : Boolean(wait || fallback || action === 'block' || action === 'password');
        if (gate && page.departure?.retryAt != null)
          page.departure = {...page.departure,retryAt:undefined,retryTarget:undefined};
        for (const {site,tab} of page.classic) {
          // Don't manufacture a later Classic gate to bypass grace on an
          // earlier filter that would immediately replace that same gate.
          const keepFilterGrace = gate && page.nativeRank >= 4 && site.classicPolicy.set < owner?.site.classicPolicy.set &&
            site.blockAction === 'filter' && !unavailable(page,site);
          if ((site.physicalPreview ? Boolean(tab.physicalWaitGate) : Boolean(tab.gated)) === gate &&
              Boolean(tab.keepFilterGrace) === keepFilterGrace) continue;
          tab.keepFilterGrace = keepFilterGrace;
          if (site.physicalPreview) tab.physicalWaitGate = gate;
          else tab.gated = tab.waitGate = gate;
          reconsider = true;
        }
      }
    } while (reconsider && !departures.length);
    if (departures.length) {
      for (const {page,site,response} of departures) {
        removeClassic(page);
        if (page.target) {
          // Reuse the original page's selector evidence, but not its
          // navigation obligations, current effect or post-load grace.
          const visit = {navigationRules:new Map(),navigationCandidates:new Map()};
          const request = {...page,index:pageIndex++,classic:[],request:true,visit,departure:undefined,
            carrier:response.action === 'close' ? null : page};
          for (const entry of page.classic) {
            const tab = {...entry.tab,legacyVisit:visit,loadedTime:null,gated:false,waitGate:false,
              physicalWaitGate:false,keepFilterGrace:false,effect:null,legacyWait:null};
            addClassic(request,entry,tab);
          }
          documents.add(request);
        }
        page.target = false;
        if (response.action === 'close') {
          page.visit.admission = null;
          documents.delete(page);
        } else samplePage(page,previewNavigation({...page.sample,id:page.id,departure:page.departure},site,response,cursor,site.clock),page.visit);
      }
      departures.length = 0;
      projected.sort(bySet);
      continue;
    }
    let retried = false;
    for (const page of documents) {
      const retryAt = page.departure?.retryAt;
      if (retryAt == null) continue;
      if (retryAt > cursor) next = minimum(next,retryAt);
      else {
        removeClassic(page);
        const sample = previewReturn(page.departure.retryTarget,page.sample,wallTime(orderedSites[0].clock,cursor));
        samplePage(page,sample,page.visit);
        retried = true;
      }
    }
    if (retried) {
      projected.sort(bySet);
      continue;
    }
    for (const page of documents) {
      if (!page.target) continue;
      const owner = page.owner;
      if (page.departing) blocked = true;
      else if (owner?.selected && owner.tab.effect &&
          (owner.tab.effect.action !== 'filter' || includeFilters || unavailable(page,owner.site))) {
        if (permanentCoverage(page)) return null;
        blocked = true;
      }
    }
    if (!blocked) {
      if (requestPage && onOpening)
        onOpening({admission:requestPage.visit.admission,minima:new Map(projected.map(site=>[site.id,site.minBlockUntil]))});
      return cursor;
    }

    renewing.length = 0;
    for (const site of projected) {
      const rule = site.rules[0];
      const intervals = bindingSchedule(rule,rule.budget && !site.accountingSuspended && !rule.budget.usable(cursor));
      watchSchedule(rule,intervals);
      if (site.minBlockUntil > cursor) {
        if (site.blockAction === 'filter' && site.response &&
            (site.lockdownUntil > cursor || scheduleAt(intervals,cursor,rule.clock))) renewing.push(site);
        else next = minimum(next,site.minBlockUntil);
      }
    }
    const remaining = time => time > cursor ? time - cursor : 0;
    const sampleKey = sample => sample && [sample.url,sample.title,sample.text,sample.referrer,sample.metadataUnknown,
      sample.matchKey,sample.keyword,sample.classicMatches && [...sample.classicMatches]];
    const state = [native.length];
    for (const site of projected) state.push([site.id,remaining(site.minBlockUntil)]);
    for (const page of documents) {
      const {visit,departure} = page, admission = visit.admission;
      if (admission?.until > cursor) next = minimum(next,admission.until);
      const key = [page.index,page.target,page.resampled,sampleKey(page.sample),
        departure && [departure.sourceKey,[...departure.redirectedBy],departure.visitedKeys && [...departure.visitedKeys],
          remaining(departure.retryAt),sampleKey(departure.retryTarget)],
        admission?.until == null || admission.until > cursor ?
          admission && [admission.ruleId,admission.host,admission.path,admission.until == null ? null :
            initialAdmissions.has(admission) ? 'fixed' : remaining(admission.until)] : null];
      for (const {site,tab,probe} of page.classic) {
        const wait = tab.legacyWait, rule = site.rules[0];
        const grace = page.resampled && tab.loadedTime != null &&
          remaining(elapsedTime(site.clock,tab.loadedTime) + nonnegative(site.classicPolicy.waitSecs)*1000);
        // Include the virtual load grace even when an intervening gate
        // currently suppresses it. Expiry can affect a later handoff.
        if (grace) next = minimum(next,cursor+grace);
        if (wait?.stage === 'waiting' && waitReady(probe ?? site,tab)) next = minimum(next,Math.ceil(wait.end));
        key.push([site.id,navigationOwed(rule,tab),tab.effect?.action,tab.keyword,tab.gated,tab.waitGate,tab.physicalWaitGate,tab.keepFilterGrace,
          wait?.stage,wait?.startRequested,wait?.stage === 'waiting' ? wait.end-cursor : 0,grace]);
      }
      state.push(key);
    }
    if (next == null) return null;

    // Repeat inside a stable schedule band first. A short retry or wait
    // cycle needn't be sampled at every tick until the next schedule edge.
    const nextPhase = minimum(calendar,nextFixed,clockBoundary);
    if (phase !== nextPhase) {
      phase = nextPhase;
      phaseCycles.reset();
    }
    const key = JSON.stringify(state);
    let period = phaseCycles.period(key,cursor), boundary = phase, weekly = false;
    if (!period && calendar != null) {
      const civil = [new Date(cursor).getUTCDay(),cursor % DAY];
      for (const offset of offsets) civil.push(new Date(cursor+offset).getTimezoneOffset());
      period = cycles.period(civil.join(',') + key,cursor);
      if (period) {
        weekly = true;
        if (nextFixed == null && offsets.size < 2) return null;
        // With no later deadline there is no reason to rescan subsequent
        // years of the same weekly/seasonal phases. With a finite deadline
        // keep checking successive transitions before crossing it.
        clockHorizon ??= cursor + clockSeason;
        if (clockBoundary === undefined) clockBoundary = forecastClockBoundary(offsets,cursor,nextFixed ?? clockHorizon);
        boundary = minimum(nextFixed,clockBoundary);
        next = minimum(next,clockBoundary);
      }
    }
    if (period) {
      if (boundary == null) return null;
      const jump = Math.floor((boundary - cursor - 1) / period) * period;
      if (jump > 0) {
        for (const site of projected) if (site.minBlockUntil > cursor) site.minBlockUntil += jump;
        for (const page of documents) {
          const {visit,departure} = page;
          if (visit.admission?.until > cursor && !initialAdmissions.has(visit.admission))
            visit.admission = {...visit.admission,until:visit.admission.until+jump};
          if (departure?.retryAt > cursor) page.departure = {...departure,retryAt:departure.retryAt+jump};
          for (const {tab} of page.classic) {
            if (page.resampled && tab.loadedTime != null) tab.loadedTime += jump;
            if (tab.legacyWait?.stage === 'waiting') tab.legacyWait.end += jump;
          }
        }
        cursor += jump;
        phaseCycles.reset();
        if (weekly) cycles.reset();
        continue;
      }
    }
    for (const site of renewing)
      site.minBlockUntil = renewMinimum(site.minBlockUntil,nonnegative(site.classicPolicy.minBlock)*MINUTE,next);
    for (const site of projected) for (const tab of site.tabs.values())
      if (tab.legacyWait?.stage === 'waiting' && !waitReady(site,tab)) tab.legacyWait.end += next-cursor;
    cursor = next;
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
  if (site.tabs.size ? !site.hasScopedTab : raw && !site.lastMatched) return {bindings: [], nextTime: null};
  const rules = site.rules.filter(isHardRule);
  const bindings = rules.filter(r => hardRuleBinds(r, now) && (raw || !bypassed(site, r, now))).map(r => ({
    id: r.id, name: r.name, kind: r.kind, nextTime: earliestClear([[site, [r]]], now, availability, raw),
    ...(requiresRecovery(r,now) && {recovery:true}),
  }));
  const until = raw ? site.lockdownUntil : nativeLockdownDeadline(site, now);
  if (until > now) bindings.unshift({id: 'lockdown', name: 'Lockdown', kind: 'lockdown', nextTime: until});
  return {bindings, nextTime: bindings.length ? earliestClear([[site, site.rules]], now, availability, raw, true) : null};
}

const nextActive = (schedule, time, clock) => scheduleAt(schedule, time, clock) ? time : nextScheduleAt(schedule, time, clock);

// Predict the next hard block while the current piecewise-constant activity
// persists. Reconsider before any earlier reset, grant or schedule change.
function impendingBlock(site, rule, now, rate) {
  if (rule.enabled && rule.lockdownUntil > site.overrideUntil && overridden(site, rule, now)) return site.overrideUntil;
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
  if (!rule.enabled || (site.warnImmediate && navigationOnly(rule)) || tab.legacyVisit.done.has(rule.id)) return null;
  const from = overridden(site, rule, now) ? site.overrideUntil : now;
  const next = nextActive(rule.compiledSchedule, from, rule.clock);
  return next > now ? next : null;
}

const globalOverride = type => type === 'override' || type === 'set-override' || type === 'cancel-override';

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
    case 'cancel-lockdown': return `${site.name}: lockdown cancelled`;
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
    notices.push(`${rule.name ?? rule.id}: accounting method, period, or reset time changed. ${replacement.spent < saved.spent ?
      'The previous Classic period no longer applies.' : `Carry forward ${saved.spent / MINUTE} min of known consumption${expiry == null ? '' : ` until ${new Date(expiry).toLocaleString()}`}. Individual usage timestamps do not carry over.`}`);
  }
  return {checkpoint: converted, notices};
}

export function createEngine(config, {start, startElapsed, seeds = {}, checkpoint, requireGate = false, extensionURL = '', onRepeatObligationChange} = {}) {
  return buildEngine(config, {start, startElapsed, seeds, checkpoint, requireGate, extensionURL, onRepeatObligationChange});
}

function buildEngine(config, {start, startElapsed, seeds = {}, checkpoint, onEvent, liveSites, liveLegacyVisits, liveRules, requireGate, extensionURL = '', previewTabs, onRepeatObligationChange}) {
  config = compileInstalledRules(config);
  const physicalPreview = previewTabs != null;
  const record = onEvent;
  onEvent = null;
  const initial = normalizeTime(start ?? checkpoint?.time);
  if (!Number.isFinite(initial)) throw new RangeError('Preview requires a valid start date and time.');
  let now = checkpoint?.elapsedTime ?? checkpoint?.time ?? initial;
  const savedWall = checkpoint?.time ?? initial;
  const clock = {offset: savedWall - now, highWater: Math.max(checkpoint?.civilHighWater ?? savedWall,
    ...Object.values(seeds).map(seed=>seed.observedStart ?? 0))};
  if (!Number.isFinite(now) || !Number.isFinite(savedWall)) throw new RangeError('Invalid usage checkpoint clock.');
  const savedLockdowns = checkpoint?.lockdowns;
  const rules = config.rules.map(rule => {
    const policy = rule.classicPolicy;
    const compiledSchedule = compileSchedule(policy && !policy.times ? [] : rule.schedule);
    const legacyEntry = !policy && isLegacyEntry(rule,config);
    const legacyActiveBlock = policy ? Boolean(policy.activeBlock) : !legacyEntry || config.legacy?.options?.[`activeBlock${rule.legacySet}`] !== false;
    // An immediate allowance converted from Classic keeps counting even
    // while its blocking effect is disabled.
    const countWhenDisabled = Boolean(policy || rule.legacySet && rule.legacyPeriod && rule.method === 'fixed');
    return {
      ...rule, legacyEntry, legacyActiveBlock,
      clock:ruleClock(rule,clock), compiledSchedule, countSchedule: countSchedule(rule, compiledSchedule), countWhenDisabled, active: false,
      budget: rule.kind === 'budget' ? new Budget(rule, now, seeds[rule.id], checkpoint?.budgets?.[rule.id], clock) : null,
      lockdownUntil: savedLockdowns ? (Object.hasOwn(savedLockdowns,rule.id) ? savedLockdowns[rule.id] : null) :
        seeds[rule.id]?.lockdownUntil > savedWall ? elapsedTime(clock,seeds[rule.id].lockdownUntil) : null,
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
  // A buffered Firefox commit can predate startup's first clock sample,
  // even when an override has already expired by the time we replay it.
  const startupClassicOverrideUntil = overrideUsage.until;
  // Classic retains its civil deadline. Authored rules get the remaining
  // duration at activation (or at the last checkpoint for older profiles).
  let nativeOverrideUntil = elapsedUntil === undefined ? elapsedTime(clock,overrideUsage.until) : elapsedUntil;
  const hasNativeRules = rules.some(rule=>!rule.classicPolicy), hasClassicRules = rules.some(rule=>rule.classicPolicy);
  for (const site of sites.values()) {
    if (site.classicPolicy) {
      site.rules[0].lockdownUntil ??= site.lockdownUntil;
      site.localLockdownUntil = null;
      site.localOverrideUntil = checkpoint?.overrideUsage ? null : site.overrideUntil;
    } else {
      site.localLockdownUntil = site.lockdownUntil;
      site.localOverrideUntil = site.overrideUntil;
    }
    site.lockdownUntil = lockdownDeadline(site);
  }
  const ruleById = new Map(rules.map(rule=>[rule.id,rule]));
  const orderedSites = [...sites.values()].sort((a,b)=>(a.classicPolicy?.set ?? Infinity)-(b.classicPolicy?.set ?? Infinity));
  const ruleBinding = rule => rule.classicPolicy ? rule.members.some(id=>classicBinds(sites.get(id),rule,now,true)) : rule.active;
  let ignoreClassicJump = false;
  const budgetRules = rules.filter(r => r.budget);
  const recoveryRules = budgetRules.filter(r => r.budget.recoversAway);
  const announced = new Map(Object.entries(checkpoint?.announced ?? {}));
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
    // An eastward move can place the pending boundary before the saved
    // cursor in the new zone. Only age the old boundary if it actually elapsed.
    const pendingResetThrough = clockOffset < checkpoint.clockOffset ? initial : null;
    for (const rule of budgetRules) rule.budget.refreshClock(now, pendingResetThrough);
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

  // The predicted block time moves whenever playback pauses. A delivered
  // warning belongs to the low balance, not that prediction or a document.
  // A scheduled block, in contrast, has a real deadline.
  function markAnnounced(siteId, warning, accounting) {
    const rule = ruleById.get(warning.ruleId);
    const threshold = sites.get(siteId).warningSeconds * 1000;
    const low = rule.budget && rule.budget.balance(now) <= threshold;
    announced.set(rule.id, low ? {threshold,accounting} : {until:warning.time,accounting});
  }

  function alreadyAnnounced(ruleId, accounting) {
    const prior = announced.get(ruleId);
    // A count-only notice must not mask an actual block on a matching page.
    return prior != null && (!prior.accounting || accounting);
  }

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
            const seconds = classicTimerSeconds(site,rule,tab,now);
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

  function settleAll(restoredContinues) {
    const changes = onEvent ? [] : null;
    for (const rule of rules) {
      const wasActive = rule.active;
      rule.active = Boolean(rule.enabled && scheduleAt(rule.countSchedule, now, rule.clock));
      if (rule.lockdownUntil != null && rule.lockdownUntil <= now) rule.lockdownUntil = null;
      if (!rule.classicPolicy && navigationOnly(rule) && wasActive && !rule.active)
        for (const visit of legacyVisits.values()) {
          visit.navigationRules.delete(rule.id);
          visit.navigationCandidates.delete(rule.id);
        }
    }
    if (overrideUsage.until != null && overrideUsage.until <= wallTime(clock,now)) overrideUsage.until = null;
    if (nativeOverrideUntil != null && nativeOverrideUntil <= now) nativeOverrideUntil = null;
    normalizeOverridePeriod();
    const previous = changes && orderedSites.map(site=>site.state);
    // Observe preview navigation and both sides of gate handoffs before
    // displaying a result or advancing accounting.
    do settleSites(changes,restoredContinues);
    while (settlePhysicalEffects());
    for (const rule of recoveryRules) rule.budget.observeAway(sites);
    for (const site of orderedSites) if (site.repeats.size) observeRepeats(site);
    for (const [id, notice] of announced) {
      const rule = ruleById.get(id);
      if (!rule?.enabled || (notice.until != null ? wallTime(clock,now) >= notice.until
          : !rule.budget || rule.budget.balance(now) > notice.threshold)) announced.delete(id);
    }
    if (changes) for (const [i, site] of orderedSites.entries()) {
      const label = stateLabel(site, previous[i]);
      if (label) changes.push(label);
    }
    updateWarnings(changes);
    return changes;
  }

  function oweRepeat(site, id) {
    if (site.repeatObligations.has(id)) return;
    site.repeatObligations.set(id,newRepeatObligation(site));
    onRepeatObligationChange?.();
  }

  function settleSites(changes,restoredContinues) {
    const earlier = new Set();
    for (const site of orderedSites) {
      for (const [field, label] of [['localLockdownUntil','lockdown'], ['localOverrideUntil','override'], ['minBlockUntil','minimum block']]) {
        if (site[field] != null && site[field] <= now) {
          site[field] = null;
          changes?.push(`${site.name}: ${label} expired`);
        }
      }
      for (const rule of site.rules) if (repeatDue(site, rule)) oweRepeat(site, rule.id);
      site.lockdownUntil = lockdownDeadline(site);
      const globalOverride = site.classicPolicy ? elapsedTime(clock,overrideUsage.until) : nativeOverrideUntil;
      site.overrideUntil = Math.max(site.localOverrideUntil ?? 0,
        site.rules.some(r=>r.allowOverride) ? globalOverride ?? 0 : 0) || null;
      if (site.classicPolicy && navigationTracked(site.rules[0]) && !classicBinds(site,site.rules[0],now,true))
        for (const visit of legacyVisits.values()) {
          visit.navigationRules.delete(site.rules[0].id);
          visit.navigationCandidates.delete(site.rules[0].id);
        }
      const response = site.classicPolicy ? settleClassic(site,now,earlier) :
        settle(site,now,onRepeatObligationChange,restoredContinues?.get(site.id));
      if (response) changes?.push(response);
    }
  }

  function settlePhysicalEffects() {
    // A tab on another site's redirect/gate is no longer a clockable
    // document. Filter effects do not replace the underlying document.
    const winners = new Map();
    let recoveries;
    const keyFor = (id,tab) => id==='main' && !physicalPreview ? tab.legacyVisit ?? tab : id;
    for (const site of orderedSites) for (const [id,tab] of site.tabs) {
      if (!tab.matched && !tab.legacyWait) continue;
      const key = keyFor(id,tab), raw = site.classicPolicy ? tab.effect : nativeBlockedTab(site,tab) ? site.response : null;
      const state = (sharedWaitForTab(site,tab) ?? tab.legacyWait)?.stage;
      const response = raw?.action === 'filter' && tab.filterUnavailable ? {action:'block',filterUnavailable:true} :
        physicalPreview ? previewResponse(site,raw,tab.url,previewTabs.get(id)?.departure) :
          effectivePageResponse(raw,tab.url,site.classicPolicy);
      const rank = physicalPreview || response?.filterUnavailable ? previewEffectRank(site,raw,response,state) : effectRank(site,raw,state);
      const hard = response?.action === 'block' || response?.action === 'password';
      if (rank < (winners.get(key)?.rank ?? Infinity)) winners.set(key,{site,rank,response,hard});
      if (physicalPreview && hard && !recoveries?.has(id) &&
          site.rules.some(rule=>requiresRecovery(rule,now) && !bypassed(site,rule,now)))
        (recoveries ??= new Map()).set(id,site.id);
    }
    let reconsider = false;
    if (physicalPreview) for (const [id,old] of previewTabs) {
      if (old.closed) continue;
      const winner = winners.get(id);
      if (old.recoverySite && sites.get(old.recoverySite)?.tabs.get(id)?.excludedReason !== null)
        old.recoverySite = undefined;
      if (winner?.hard) old.recoverySite ??= recoveries?.get(id);
      if (old.recoverySite && !(winner?.rank < 6)) {
        winners.set(id,{site:sites.get(old.recoverySite),rank:5.5});
      }
    }
    if (physicalPreview) for (const [id,{site,response,rank}] of winners) {
      const action = response?.action, old = previewTabs.get(id);
      if (action !== 'close' && action !== 'redirect' && action !== 'blank') {
        // A gate replaces the custom page and its retry timer.
        if (rank < 6 && old.departure?.retryAt != null) {
          delete old.departure.retryAt;
          delete old.departure.retryTarget;
        }
        continue;
      }
      samplePreviewTab(previewNavigation(old,site,response,now,clock),true);
      winners.delete(id);
      reconsider = true;
    }
    for (const site of sites.values()) {
      for (const [id,tab] of site.tabs) {
        const winner = winners.get(keyFor(id,tab));
        tab.physicalGated = Boolean(winner && winner.rank < 6);
        // Firefox projects a pending gate before it is acknowledged. Preview
        // observes it immediately, and restores post-load grace on release.
        const action = winner?.response?.action;
        const confirmed = tab.gated && tab.waitGate !== false;
        const held = physicalPreview ? previewTabs.get(id)?.recoverySite : confirmed && tab.recoveryGate;
        const departing = action === 'redirect' || action === 'blank' || action === 'close';
        // The prediction suppresses accounting but does not prove a hard
        // page was delivered. A held recovery continues behind stacked waits.
        tab.recoveryAway = held || winner?.hard && (physicalPreview || confirmed) ||
          confirmed && departing ? 'away' :
          requireGate && winner?.hard ? 'pending' : requireGate && departing ? 'departing' : null;
        const waitGate = (requireGate || physicalPreview) && (winner?.rank === 5 || winner?.hard || physicalPreview && Boolean(held));
        // Installing a later Advanced gate must not make an earlier filter
        // replace that same gate. Keep grace until the document returns.
        const keepFilterGrace = waitGate ? site.blockAction === 'filter' && site.classicPolicy?.set < winner.site.classicPolicy?.set &&
          !tab.filterUnavailable && !filterUnavailableOnOpen(tab.url) : Boolean(tab.gated && tab.keepFilterGrace && !winner);
        if (physicalPreview && (Boolean(tab.physicalWaitGate) !== waitGate || Boolean(tab.keepFilterGrace) !== keepFilterGrace)) {
          const wait = sharedWaitForTab(site,tab) ?? tab.legacyWait;
          reconsider ||= site.classicPolicy && tab.matched ||
            waitGate && (wait?.stage === 'click' && (wait.autoStart || wait.startRequested) ||
              wait?.stage === 'waiting' && wait.end <= now);
        }
        tab.physicalWaitGate = waitGate;
        tab.keepFilterGrace = keepFilterGrace;
        if (!requireGate && action === 'close') {
          site.tabs.delete(id);
        }
      }
      updateActivity(site);
      if (!site.tabs.size) site.state = 'closed';
    }
    return reconsider;
  }

  function availableBalanceTime(rule, availability) {
    if (!rule.budget) return;
    if (!availability.has(rule.id))
      availability.set(rule.id,rule.budget.timeForBalance(now,0,rule.budget.earning(sites)));
    return availability.get(rule.id);
  }

  function nextAccessTime(siteIds, {includeFilters = false, filterGates, tabId, revisit, onOpening, availability = new Map()} = {}) {
    if (!siteIds.length) return null;
    const subjects = [];
    const availableAt = rule => availableBalanceTime(rule,availability);
    const keyFor = (id,tab) => id === 'main' && !physicalPreview ? tab.legacyVisit ?? tab : id;
    let projectsClassic = false;
    for (const id of siteIds) {
      const site = sites.get(id);
      if (!site) continue;
      // A filter or delay need not count as a hard block to affect the
      // winning response on Return.
      if (revisit && site.classicPolicy && site.rules[0].enabled) projectsClassic = true;
      if (!includeFilters && site.blockAction === 'filter' && !filterGates?.has(id)) continue;
      if (!site.classicPolicy && !revisit && tabId != null && site.tabs.get(tabId)?.excludedReason !== null) continue;
      const rules = site.classicPolicy ? site.rules.filter(isHardRule) : site.rules;
      if (site.classicPolicy) {
        if (!rules.length) continue;
        if (!revisit && (tabId != null || site.tabs.size)) {
          // An unowed navigation-only set is ineligible on this document,
          // not on a fresh request after a projected departure.
          const visitCanBind = tab => tab?.matched && !tab.countOnly;
          if (!(tabId != null ? visitCanBind(site.tabs.get(tabId)) : [...site.tabs.values()].some(visitCanBind))) continue;
          projectsClassic = true;
        }
      }
      for (const rule of rules) if (isHardRule(rule)) availableAt(rule);
      subjects.push([site,rules]);
    }
    if (projectsClassic) {
      const targets = new Set();
      if (revisit) targets.add(revisit.id);
      else for (const [site] of subjects) {
        if (tabId == null) {
          for (const [id,tab] of site.tabs) if (tab.matched && !tab.countOnly) targets.add(keyFor(id,tab));
        } else {
          const tab = site.tabs.get(tabId);
          if (tab?.matched && !tab.countOnly) targets.add(keyFor(tabId,tab));
        }
      }
      return wallTime(clock,classicAccessForecast(orderedSites,subjects,targets,keyFor,now,availableAt,includeFilters,filterGates,previewTabs,revisit,
        legacyVisits,extensionURL,general,onOpening));
    }
    return wallTime(clock,earliestClear(subjects,now,availability,false,true));
  }

  function previewDepartureTimes(document) {
    const {source,retryAt} = document.departure;
    const at = wallTime(clock,now), revisit = previewReturn(source,document,at);
    const ids = [];
    for (const site of orderedSites) {
      if (!revisit.url && !revisit.members.includes(site.id)) continue;
      if (site.classicPolicy) {
        const match = classicMatch(site,revisit);
        if (!match.matched || match.countOnly) continue;
      } else if (exclusion(site,revisit)) continue;
      ids.push(site.id);
    }
    const availability = new Map();
    let opening;
    const revisitTime = ids.length ? nextAccessTime(ids,{revisit,includeFilters:filterUnavailableOnOpen(revisit.url),
      availability,onOpening:state=>{ opening = state; }}) : at;
    const result = {revisitTime,retryTime:wallTime(clock,retryAt)};
    if (revisitTime != null) result.returnWait = returnWait(ids,revisit,elapsedTime(clock,revisitTime),opening,availability);
    if (document.departure.manualFileReturn) result.manualFileReturn = true;
    return result;
  }

  function delayBindsAt(site,rule,time) {
    if (!classicDelay(rule)) return false;
    const available = rule.budget?.timeForBalance(now,0,rule.budget.earning(sites));
    const exhausted = rule.budget && !site.accountingSuspended && (available == null || available > time);
    return site.minBlockUntil > time || site.lockdownUntil > time || scheduleAt(bindingSchedule(rule,exhausted),time,rule.clock);
  }

  // Test the first eligible Advanced response on a fresh document, not on
  // the detached hard-block request, which deliberately ignores load grace.
  function classicReturnEffect(ids,page,time,opening,availability,gate) {
    const sample = {...page,loadedTime:wallTime(clock,time)};
    const canNavigate = !classicVisitExempt(page.url,extensionURL,general) || !page.url;
    const visit = {admission:opening.admission,navigationRules:new Map(),navigationCandidates:new Map()};
    const earlier = new Set();
    let deferred = false;
    for (const id of ids) {
      const site = sites.get(id);
      if (!site.classicPolicy) continue;
      const original = site.rules[0];
      if (!original.enabled) continue;
      const tab = forecastTab(site,sample);
      if (!tab) continue;
      // An earlier filter still gets its load grace when a later Advanced
      // response gates this document: otherwise filter and gate would swap.
      tab.physicalWaitGate = Boolean(gate);
      tab.keepFilterGrace = site.blockAction === 'filter' && site.classicPolicy.set < gate?.set &&
        !filterUnavailableOnOpen(page.url);
      const available = availableBalanceTime(original,availability);
      const budget = original.budget && {usable: at => available != null && available <= at};
      const rule = {...original,budget};
      const minBlockUntil = opening.minima.get(id);
      const probe = {...site,minBlockUntil,rules:[rule],tabs:new Map([[page.id,tab]]),entryDone:new Set(),passwordRules:new Set()};
      tab.legacyVisit = visit;
      if (canNavigate && navigationTracked(rule) && classicBinds(probe,rule,time,true) &&
          !classicAdmission(tab,rule,time) && !classicOverrideForTab(probe,rule,tab,time))
        visit.navigationRules.set(rule.id,rule.members);
      settleClassic(probe,time,earlier);
      // A minimum that starts on the new page survives gate acknowledgement.
      if (probe.minBlockUntil !== minBlockUntil) opening.minima.set(id,probe.minBlockUntil);
      deferred ||= tab.checkAt != null;
      if (tab.legacyWait || tab.effect)
        return {deferred,set:site.classicPolicy.set,wait:tab.legacyWait,response:previewResponse(site,tab.effect,page.url),probe};
    }
    return {deferred};
  }

  // A detached request forecasts the end of a hard block. A new visit
  // can still owe a wait even when the break page itself has no timer.
  function returnWait(ids,page,time,opening,availability) {
    const visit = legacyVisits.get(page.id);
    let result;
    function describe(wait, probe) {
      if (!wait) return;
      const remaining = wait.stage === 'waiting' ? Math.max(0,wait.end-time) : wait.stage === 'continue' ? 0 : wait.duration;
      if (!remaining && wait.autoContinue) return;
      result ??= {kind:'entry',seconds:0,autoStart:true,autoContinue:true,requireFocus:false};
      if (wait.kind === 'repeat') result.kind = 'repeat';
      result.seconds = Math.max(result.seconds,Math.ceil(remaining/1000));
      result.autoStart &&= wait.stage !== 'click' || wait.autoStart;
      result.autoContinue &&= wait.autoContinue;
      result.requireFocus ||= wait.requireFocus;
      const describeChange = change => {
        if (change != null && change <= time + remaining)
          result.scheduleChangeTime = minimum(result.scheduleChangeTime,wallTime(clock,change));
      };
      if (probe) describeChange(earliestClear([[probe,probe.rules]],time,availability,false));
      else for (const rule of wait.due) describeChange(nextScheduleAt(rule.countSchedule,time,rule.clock));
    }
    let nativeWaits;
    for (const id of ids) {
      const site = sites.get(id);
      if (site.classicPolicy) continue;
      // A usable filter suppresses its own site's waits, not those of
      // other sites matching this document.
      if (nativeLockdownDeadline(site, time) > time || site.rules.some(rule => {
        if (!isHardRule(rule) || bypassed(site,rule,time)) return false;
        const available = availableBalanceTime(rule,availability);
        return scheduleAt(bindingSchedule(rule,rule.budget && (available == null || available > time)),time,rule.clock);
      })) continue;
      let wait = gating(site,time,true);
      if (!wait && site.legacyEntries.length) {
        const due = site.legacyEntries.filter(rule => rule.enabled && !overridden(site,rule,time) &&
          scheduleAt(rule.countSchedule,time,rule.clock) &&
          !(visit?.host === legacyEntryHost(page.url) && visit.done.has(rule.id)));
        if (due.length) wait = makeWait(due,Math.max(...due.map(r=>r.seconds))*1000);
      }
      if (wait) (nativeWaits ??= []).push(wait);
    }
    if (opening) {
      let classic = classicReturnEffect(ids,page,time,opening,availability);
      if (classic.deferred || classic.wait?.duration === 0 && classic.wait.autoContinue) {
        const action = classic.response?.action;
        const gate = classic.wait || action === 'block' || action === 'password' ? classic :
          nativeWaits && (!action || action === 'filter') ? {} : null;
        if (gate) classic = classicReturnEffect(ids,page,time,opening,availability,gate);
      }
      if (classic.response && classic.response.action !== 'filter') return undefined;
      describe(classic.wait,classic.probe);
    }
    if (nativeWaits) for (const wait of nativeWaits) describe(wait);
    return result;
  }

  function overrideDeadline() {
    const native = hasNativeRules ? wallTime(clock,nativeOverrideUntil) : null;
    const civil = !hasNativeRules || hasClassicRules ? overrideUsage.until : null;
    return native == null ? civil : civil == null ? native : Math.max(native,civil);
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
          return !classicAdmission(tab,rule,time) && (!navigationOnly(rule) || tab?.legacyVisit?.navigationRules.has(rule.id)) &&
            delayBindsAt(site,rule,time);
        }
        if (tab?.excludedReason != null && !tab.backgroundWait?.includes(rule.id)) return false;
        if (!scheduleAt(rule.countSchedule, time, rule.clock)) return false;
        if (rule.kind === 'repeat') return repeatOwed(site,rule);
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
      const shownWait = displayedWait(site), sharedReady = site.wait && waitReady(site);
      let ready = sharedReady;
      if (shownWait && !site.wait) for (const tab of site.tabs.values()) if (tab.legacyWait === shownWait) {
        ready = waitReady(site,tab);
        break;
      }
      let response = site.response;
      if (physicalPreview && site.state !== 'blocked') {
        response = null;
        for (const {closed,departure} of previewTabs.values()) if (closed && departure?.site === id) {
          response = departure.response;
          break;
        }
      }
      return [id, {
        id, state: site.state, countedMinutes: site.counted / MINUTE,
        ...waitDetails(shownWait,now,ready),
        remainingMinutes, bindings: displayBindings(bindings), nextTime: wallTime(clock, nextTime), budgets,
        protectionBindings: displayBindings(site.classicPolicy || site.overrideUntil || site.passwordRules.size || !site.lastMatched ? hardBindings(site, now, availability, true).bindings : bindings),
        tabCount: site.tabs.size, matchedTabCount: site.matchedTabCount, focused: site.focused, suspended: site.suspended, qualifying: site.requested && site.state === 'allowed',
        tabs: [...site.tabs].map(([id, current]) => {
          const {legacyVisit,legacyVisitId,legacyWait,warning,effect,classicMatch:proof,redirectChain,recoveryAway,...tab} = current;
          const shared = !site.classicPolicy && sharedWaitForTab(site,current);
          const wait = shared || legacyWait;
          const blocked = site.classicPolicy ? effect : nativeBlockedTab(site,current);
          const state = blocked ? 'blocked' : wait?.stage ?? 'allowed';
          return {id,...tab,state,...waitDetails(wait,now,shared ? sharedReady : wait && waitReady(site,current)),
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
        repeats: Array.from(site.repeats.values(), ({rule, counted}) => ({id: rule.id, name: rule.name, active: rule.active, countedMinutes: counted / MINUTE, intervalMinutes: rule.interval})),
      }];
    }));
  }

  const emit = (label, notice) => onEvent?.({time: wallTime(clock, now), label, sites: snapshot(), ...(notice && {notice})});
  const allQuiescent = () => {
    for (const site of sites.values()) {
      if ((site.matchedTabCount || site.classicPolicy && [...site.tabs.values()].some(tab=>tab.classicAccounting)) && !site.suspended || site.wait?.stage === 'waiting') return false;
      if (site.legacyEntries.length) for (const tab of site.tabs.values()) if (tab.legacyWait?.stage==='waiting') return false;
      // A linked break can change duration at an entry schedule boundary.
      if (site.repeats.size) for (const progress of site.repeats.values()) if (progress.resetIn != null) return false;
    }
    return true;
  };

  function scheduleBoundary(rule, schedule, key) {
    if (rule[key] === undefined || rule[key] != null && rule[key] <= now) rule[key] = nextScheduleAt(schedule, now, rule.clock);
    return rule[key];
  }

  function advance(target) {
    if (!Number.isFinite(target) || target < now) throw new RangeError('Preview duration must be a finite nonnegative value.');
    // Only fold a retry after observing it land back on the same break page.
    // An activity edit or another advance must sample the outcome afresh.
    let repeated;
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
      if (physicalPreview) {
        if (repeated) for (const tab of repeated.keys()) consider(legacyVisits.get(tab.id)?.admission?.until);
        consider(elapsedTime(clock,overrideDeadline()),'Temporary override expired');
      }
      for (const rule of rules) if (rule.enabled || rule.countWhenDisabled) {
        if (rule.enabled) consider(rule.lockdownUntil);
        consider(scheduleBoundary(rule, rule.compiledSchedule, 'nextSchedule'), onEvent && `${rule.name}: schedule boundary`);
        if (rule.countSchedule !== rule.compiledSchedule) consider(scheduleBoundary(rule, rule.countSchedule, 'nextCountSchedule'), onEvent && `${rule.name}: selected day boundary`);
      }
      const rates = ratesFor();
      for (const rate of rates) consider(rate.rule.budget.nextBoundary(now, rate.counted, rate.earning), onEvent && `${rate.rule.name}: allowance boundary`);
      for (const site of sites.values()) {
        consider(site.localLockdownUntil);
        consider(site.overrideUntil);
        consider(site.minBlockUntil);
        consider(site.nextWarning);
        if (site.wait?.stage === 'waiting' && waitReady(site)) consider(Math.ceil(site.wait.end), onEvent && `${site.name}: wait elapsed`);
        if (site.legacyEntries.length) for (const [id,tab] of site.tabs) {
          consider(tab.admissionUntil,onEvent && `${site.name}: tab admission expired`);
          // Only a proven identical reload strictly before grace expires
          // supersedes this check. At a tie the check still runs first.
          if (tab.checkAt != null) {
            const page = repeated?.size && previewTabs.get(id);
            if (!page || !repeated.has(page) || page.departure.retryAt >= tab.checkAt)
              consider(tab.checkAt,onEvent && `${site.name}: delayed block check`);
          }
          if (tab.legacyWait?.stage === 'waiting' && waitReady(site, tab)) consider(Math.ceil(tab.legacyWait.end),onEvent && `${site.name}: tab entry wait elapsed`);
        }
        if (site.repeats.size) for (const {rule, counted, counting, resetIn} of site.repeats.values()) {
          if (resetIn != null) consider(now + resetIn, onEvent && `${site.name}: ${rule.name} interval reset after a break`);
          if (counting) {
            const remainder = rule.interval * MINUTE - counted;
            if (remainder > 0) consider(now + Math.ceil(remainder), onEvent && `${site.name}: ${rule.name} threshold`);
          }
        }
      }
      // Skip unchanged round trips strictly before the next clock edge.
      // A retry exactly on an edge runs after its new rules take effect.
      const edge = next;
      if (physicalPreview) for (const tab of previewTabs.values()) {
        if (tab.departure?.retryAt != null && !repeated?.has(tab)) consider(tab.departure.retryAt);
      }
      if (repeated?.size) {
        let skipped = 0;
        for (const [tab,period] of repeated) {
          const {retryAt} = tab.departure;
          if (retryAt >= next) continue;
          const count = Math.ceil((next - retryAt) / period);
          skipped += count;
          tab.departure.retryAt += count * period;
          tab.loadedTime = wallTime(clock,tab.departure.retryAt - period);
          for (const site of sites.values()) site.tabs.get(tab.id).loadedTime = tab.loadedTime;
        }
        if (skipped) boundaries.push(`${skipped} unchanged custom page ${skipped === 1 ? 'retry' : 'retries'}`);
        if (next === edge) repeated.clear();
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
        if (site.state === 'allowed' && site.requested) site.counted += elapsed;
        if (site.repeats.size) for (const progress of site.repeats.values()) {
          const {rule, resetIn} = progress;
          if (resetIn != null) {
            if (elapsed >= resetIn) progress.counted = progress.breakElapsed = 0;
            else progress.breakElapsed += elapsed;
            continue;
          }
          if (!progress.counting) {
            progress.breakElapsed = 0;
            continue;
          }
          progress.counted += elapsed;
          // Capture the obligation even if a schedule switches off at this
          // exact instant, or a later edit raises the interruption interval.
          if (progress.counted >= rule.interval * MINUTE) oweRepeat(site, rule.id);
        }
      }
      now = next;
      const replenishments = onEvent ? [] : null;
      for (const rule of budgetRules) for (const event of rule.budget.replenish(now)) replenishments?.push(`${rule.name}: ${event}`);
      clock.highWater = Math.max(clock.highWater, wallTime(clock, now));
      const changes = settleAll();
      if (physicalPreview) {
        let retried;
        for (const tab of previewTabs.values()) if (tab.departure?.retryAt === now) {
          (retried ??= []).push(tab);
          samplePreviewTab(previewReturn(tab.departure.retryTarget,tab,wallTime(clock,now)),true);
        }
        if (retried) {
          changes.push('Custom block page retried',...settleAll());
          for (const previous of retried) {
            const tab = previewTabs.get(previous.id);
            if (tab.url !== previous.url || !(tab.departure?.retryAt > now) || tab.departure.site !== previous.departure.site ||
                tab.departure.retryTarget.url !== previous.departure.retryTarget.url) {
              repeated?.clear();
              break;
            }
            repeated?.delete(previous);
            (repeated ??= new Map()).set(tab,tab.departure.retryAt - now);
          }
        }
      }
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
    const exempt = classicVisitExempt(url,extensionURL,general);
    const host = exempt ? prior?.host ?? '' : legacyEntryHost(url);
    let visit = prior;
    if (!visit || host !== visit.host) {
      visit = {host,done:new Set(),navigation:prior?.navigation ?? 0,navigationRules:new Map(),
        admission:prior?.admission ?? null,navigationCandidates:new Map(),observedAddress:prior?.observedAddress ?? false};
      legacyVisits.set(id,visit);
    }
    if (!exempt && visit.admission) visit.admission = matchingAdmission(visit.admission,url,now);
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
      for (const site of sites.values()) {
        const tab = site.tabs.get(id);
        if (tab?.matched && !tab.countOnly) matchingSites.push(site.id);
      }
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
        if (rule.classicPolicy && classicOverrideAtNavigation(rule.id,url)) continue;
        // Remember which websites actually established this obligation. A
        // later edit cannot move the evidence to a differently targeted site.
        const confirmed = rule.members.filter(id => matchingSites.includes(id));
        if (confirmed.length) visit.navigationRules.set(rule.id,confirmed);
        const candidates = rule.members.filter(id => pendingSites.includes(id));
        if (candidates.length) visit.navigationCandidates.set(rule.id,candidates);
      }
    } else for (const [ruleId, members] of visit.navigationCandidates) {
      const rule = ruleById.get(ruleId);
      if (rule.classicPolicy && classicOverrideAtNavigation(ruleId,visit.navigationTarget)) {
        visit.navigationCandidates.delete(ruleId);
        continue;
      }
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
      if (tab) observeVisit(key,tab.url,{navigate,matchingSites:tab.matched && !tab.countOnly ? [site.id] : []});
    }
  }

  function samplePreviewTab(tab, navigate, openerTab) {
    const {id, url, members, closed} = tab;
    if (!closed && (!previewTabs.has(id) || previewTabs.get(id).closed)) createTab(id,openerTab);
    previewTabs.set(id,tab);
    const sample = !closed && {...tab,tab:id,navigate};
    for (const site of sites.values()) {
      if (sample && (url || members.includes(site.id))) {
        sample.type = site.tabs.has(id) ? 'activity' : 'open';
        mutateTab(site,sample,true);
      } else if (!site.tabs.delete(id)) continue;
      updateActivity(site);
    }
    if (closed) legacyVisits.delete(id);
    else if (legacyRules.length) observeVisit(id,url,{navigate});
    attachVisits();
  }

  function applyPreviewTab(tab, navigate, action) {
    samplePreviewTab(tab,navigate,action.openerTab);
    settleAll();
    emit(`Visit: ${action.type}`);
  }

  function continuePreviewRecovery(id) {
    const tab = previewTabs.get(id);
    if (!tab?.recoverySite) return;
    const site = sites.get(tab.recoverySite);
    tab.recoverySite = undefined;
    const changes = settleAll();
    emit([scenarioLabel(site,{type:'continue'}), ...changes].join(' · '));
  }

  function applyAll(actions, browserTabs) {
    // Firefox observes a coherent tab sample. In particular, closing the old
    // matched tab and opening a replacement in that same sample must not
    // manufacture a new visit or cancel a focused wait.
    if (actions.some(action => !tabAction(action) || !sites.has(action.site))) throw new RangeError('Batch requires known-site tab actions.');
    if (!browserTabs) pruneVisits(new Set(actions.filter(action=>action.type==='open').map(action=>action.tab ?? 'main')));
    const changed = new Set();
    let restoredContinues;
    for (const action of actions) {
      const site = sites.get(action.site);
      mutateTab(site, action, Boolean(browserTabs));
      changed.add(site);
      if (action.type === 'open' && action.repeatContinue) {
        restoredContinues ??= new Map();
        if (!restoredContinues.has(site.id)) restoredContinues.set(site.id,new Set());
        restoredContinues.get(site.id).add(action.repeatContinue);
      }
    }
    if (browserTabs) observeBrowserVisits(browserTabs);
    else pruneVisits();
    attachVisits();
    for (const site of changed) {
      const wasVisiting = site.visiting;
      updateActivity(site);
      // Undo Close Tab restores per-tab claims. Invalidate those against the
      // outstanding debt when the visit ends, not when the visible wait goes
      // away (a pending title can keep the visit alive). A closing window
      // can instead be restored as a live session.
      if (wasVisiting && !site.visiting && site.repeatContinueKey && site.repeatObligations.size &&
          !actions.some(action => action.site === site.id && action.windowClosing)) {
        for (const id of site.repeatObligations.keys()) site.repeatObligations.set(id,newRepeatObligation(site));
        onRepeatObligationChange?.();
      }
    }
    settleAll(restoredContinues);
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
    if (globalOverride(action.type)) {
      let until = action.until, notice;
      if (action.type === 'override') {
        const duration = Math.round(Number(general.orm || action.minutes) * MINUTE);
        until = wallTime(clock,now+duration);
        if (!(duration > 0 && Number.isFinite(until))) throw new RangeError('Preview override requires a positive finite duration.');
        const replacing = overrideUsage.until > wallTime(clock,now) || nativeOverrideUntil > now;
        notice = replacing ? `Previous override replaced: ${pluralMinutes(duration)} from now.` : `Temporary override for ${pluralMinutes(duration)}.`;
      }
      if (!updateOverride(action.type === 'cancel-override' ? null : until)) {
        const denied = 'Override denied: the limit for this period has been reached.';
        emit(denied,denied);
        return;
      }
      const changes = settleAll();
      if (onEvent) emit([notice ?? (action.type === 'cancel-override' ? 'Temporary override cancelled' : 'Temporary override updated'), ...changes].join(' · '),notice);
      return;
    }
    const site = sites.get(action.site);
    if (!site) throw new RangeError(`Unknown preview site: ${action.site}`);
    const before = site.state;
    if (tabAction(action)) {
      pruneVisits(action.type==='open' ? new Set([action.tab ?? 'main']) : null);
      mutateTab(site, action);
      pruneVisits();
      attachVisits();
    } else switch (action.type) {
      case 'click':
      case 'continue': {
        const tab = tabForWait(site, action);
        const shared = tab ? sharedWaitForTab(site,tab) : action.tab == null ? site.wait : null;
        if (action.type === 'click') {
          if (shared?.stage === 'click') shared.startRequested = true;
          else if (tab?.legacyWait) startWait(site, now, tab);
        } else if (shared?.stage === 'continue' && waitReady(site)) completeWait(site, now, onRepeatObligationChange);
        else if (tab?.legacyWait?.stage === 'continue' && (site.classicPolicy || waitReady(site,tab))) completeLegacyWait(tab,now);
        break;
      }
      case 'lockdown':
      case 'set-lockdown':
      case 'cancel-lockdown': {
        const startLockdown = action.type === 'lockdown';
        const length = startLockdown ? Math.round(Number(action.minutes) * MINUTE) : 0;
        if (startLockdown && !(length > 0 && Number.isFinite(now + length))) throw new RangeError('Preview lockdown requires a positive finite duration.');
        const until = startLockdown ? now + length : action.until > wallTime(clock,now) ? elapsedTime(clock,action.until) : null;
        // Preview targets the selected site's rule owners, as the installed
        // lockdown command does. Site-local timers remain independent.
        if (site.classicPolicy || physicalPreview) {
          for (const rule of site.rules) if (site.classicPolicy || rule.enabled) updateRuleLockdown(rule,until);
        } else site.localLockdownUntil = startLockdown ? Math.max(site.localLockdownUntil ?? until,until) : until;
        break;
      }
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
      emit([scenarioLabel(site, action), ...changes].join(' · '));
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

  function updateRuleLockdown(rule, until) {
    rule.lockdownUntil = until == null ? null : Math.max(rule.lockdownUntil ?? until,until);
  }

  function setLockdowns(ids, until) {
    const deadline = until > wallTime(clock,now) ? elapsedTime(clock,until) : null;
    for (const id of ids) {
      const rule = ruleById.get(id);
      if (rule) updateRuleLockdown(rule,deadline);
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
    if (rule.lockdownUntil > at) return true;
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

  function classicOverrideAtNavigation(id, url, startupCommitTime) {
    const rule = ruleById.get(id);
    if (rule.allowOverride !== true || !classicOverrideApplies(rule,url)) return false;
    const site = sites.get(rule.members[0]);
    if (startupCommitTime == null) return overridden(site,rule,now);
    if (!(startupClassicOverrideUntil > startupCommitTime)) return false;
    const lockEnd = checkpoint?.lockdowns?.[id] ?? checkpoint?.sites?.[site.id]?.lockdownUntil ??
      elapsedTime(clock,seeds[id]?.lockdownUntil);
    return rule.classicPolicy.allowOverLock || !(lockEnd > elapsedTime(clock,startupCommitTime));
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
      ...(announced.size && {announced:Object.fromEntries(announced)}),
      statistics: Object.fromEntries([...statistics].map(([id,{start,total}]) => [id,{start,total}])),
      // An absent elapsed deadline can be reconstructed from the saved
      // civil deadline; an explicit null must survive when just Classic is active.
      overrideUsage:{...overrideUsage,...(nativeOverrideUntil !== elapsedTime(clock,overrideUsage.until) && {elapsedUntil:nativeOverrideUntil})},
      lockdowns:Object.fromEntries(rules.flatMap(rule => rule.lockdownUntil == null ? [] : [[rule.id,rule.lockdownUntil]])),
      sites: Object.fromEntries([...sites].map(([id, site]) => [id, {
        repeats: Object.fromEntries(Array.from(site.repeats.values(), ({rule, counted, breakElapsed}) => {
          const obligation = site.repeatObligations.get(rule.id);
          return [rule.id,{counted,due:site.repeatObligations.has(rule.id),...(obligation && {obligation}),
            ...(breakElapsed && {breakElapsed,breakBasis:rule.basis ?? site.basis})}];
        })),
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
        if (!sameMatch) {
          copy.visitPending = copy.waitPending = copy.backgroundAdmission = false;
          copy.classicMatch = copy.backgroundWait = null;
        }
        // A focused background wait and an unconfirmed admission cannot
        // be reconstructed from the current page observation alone.
        if (sameMatch && site.classicPolicy && legacyWait && (legacyWait.stage === 'continue' ||
            tab.excludedReason === classicTabMode && legacyWait.requireFocus) && sameEntry(previous.rules[0],site.rules[0])) {
          copy.legacyVisit = legacyVisits.get(visitKey(tabId,copy));
          copy.legacyWait = {...legacyWait,due:site.rules};
        }
        updateTab(site, copy, {});
        site.tabs.set(tabId, copy);
      }
      updateActivity(site);
      if (!previous.visiting || !site.visiting ||
          ![...site.tabs].some(([tabId, tab]) => {
            const prior = previous.tabs.get(tabId);
            return (tab.matched || tab.visitPending || tab.backgroundAdmission) &&
              (prior?.matched || prior?.visitPending || prior?.backgroundAdmission);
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
      if (continuingSites.has(id) && sameWait(old,wait) && old.continueKey === wait.continueKey) {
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
    ...(physicalPreview && {applyPreviewTab,continuePreviewRecovery,previewDepartureTimes,overrideDeadline}),
    checkpoint: checkpointNow,
    alreadyAnnounced, markAnnounced,
    allowanceCommand, restartStatistics, setLockdowns, setOverride, protectsSettings, protectionEnd, classicOverrideAtNavigation,
    overrideActive: () => overrideDeadline() != null,
    get overrideCount() { return overrideUsage.count; },
    seeds: () => Object.fromEntries(budgetRules.map(rule => [rule.id, rule.budget.seed(now)])),
    reconfigure(nextConfig, convertedCheckpoint = checkpointNow()) {
      if (convertedCheckpoint.time !== wallTime(clock, now) || (convertedCheckpoint.elapsedTime ?? convertedCheckpoint.time) !== now) throw new RangeError('Configuration swap requires current accounting.');
      return buildEngine(nextConfig, {start: wallTime(clock, now), checkpoint: convertedCheckpoint, liveSites: sites, liveLegacyVisits: legacyVisits, liveRules: rules, requireGate, extensionURL, previewTabs, onRepeatObligationChange});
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
  const previewTabs = visitSite == null ? null : new Map();
  const syntheticMembers = [visitSite,...syntheticSites];
  const waitPriority = {click:0,waiting:1,continue:2};
  const ordered = [...config.sites].sort((a,b)=>(a.classicPolicy?.set ?? Infinity)-(b.classicPolicy?.set ?? Infinity));
  function visitFor(views, id) {
    const document = previewTabs.get(id), departed = document?.departure;
    const departure = departed && {from:departed.source.url,to:document.url,response:departed.response,site:departed.site};
    if (document?.closed) {
      const siteId = departure?.site ?? visitSite;
      return {id:siteId,state:'closed',profiles:departure ? [siteId] : [],response:departure?.response ?? null,
        waitSeconds:null,gate:null,passwordSites:[],tabOpen:false,canReturn:true};
    }
    const profiles = [], passwords = [];
    let primary, waitSeconds = 0, repeat = false;
    for (const site of ordered) {
      const view = views[site.id], tab = view.tabs.find(t=>t.id===id);
      if (!tab?.matched && !tab?.gate) continue;
      profiles.push(site.id);
      const response = site.classicPolicy ? tab.response : tab.state === 'blocked' ? view.response : null;
      const effective = previewResponse(site,response,tab.url,departed);
      const rank = previewEffectRank(site,response,effective,tab.state);
      if (rank === 5) {
        waitSeconds = Math.max(waitSeconds,tab.waitSeconds);
        repeat ||= tab.gate === 'repeat';
      }
      if (tab.state === 'blocked' && (tab.passwordAvailable ?? view.passwordAvailable)) passwords.push(site.id);
      if (rank < (primary?.rank ?? Infinity) || rank===5 && primary?.rank===5 && waitPriority[tab.state] < waitPriority[primary.state])
        primary = {id:site.id,rank,state:tab.state,response:effective,gate:tab.gate};
    }
    if (document?.recoverySite && !(primary?.rank < 6))
      primary = {id:document.recoverySite,rank:5,state:'continue',gate:'recovery'};
    const siteId = primary?.id ?? (profiles.includes(visitSite) ? visitSite : profiles[0] ?? departure?.site ?? visitSite);
    return {id:siteId,state:primary?.state ?? (departure ? 'departed' : document ? 'allowed' : 'closed'),profiles,
      response:primary ? primary.response ?? null : departure?.response ?? null,
      tabOpen:Boolean(document),url:document?.url,departure,canReturn:Boolean(departure),
      waitSeconds:primary?.rank === 5 ? waitSeconds : null,
      gate:primary?.rank === 5 ? repeat ? 'repeat' : primary.gate : null,
      passwordSites:primary?.response?.action === 'password' || primary?.response?.action === 'block' ? passwords : []};
  }
  function record(row) {
    if (previewTabs) {
      const visit = visitFor(row.sites,'main');
      visit.overrideUntil = engine.overrideDeadline();
      if (visit.departure) Object.assign(visit.departure,engine.previewDepartureTimes(previewTabs.get('main')));
      const closed = visit.state === 'closed' && visit.response?.action === 'close';
      const blocked = closed || visit.state === 'blocked';
      visit.filterUnavailable = filterUnavailableOnOpen(visit.url);
      const scope = closed ? {} : {tabId:'main',includeFilters:visit.filterUnavailable};
      visit.nextTime = blocked ? engine.nextAccessTime(visit.profiles,scope) : null;
      visit.unfilteredTime = blocked && !scope.includeFilters && visit.profiles.some(id=>row.sites[id].blockAction === 'filter') ?
        engine.nextAccessTime(visit.profiles,{...scope,includeFilters:true}) : visit.nextTime;
      row.visit = visit;
    }
    timeline.push(row);
  }
  const engine = buildEngine(config, {start, seeds, checkpoint, previewTabs, onEvent:record});
  const initial = engine.time;
  record({time: initial, label: 'Starting snapshot', sites: engine.snapshot()});
  for (const action of actions) {
    if (!previewTabs) {
      engine.apply(action);
      continue;
    }
    const id = action.tab ?? 'main';
    if (['open','activity','close','return'].includes(action.type)) {
      const old = previewTabs.get(id);
      if (action.type === 'return' && !(old?.closed || old?.departure)) continue;
      if ((action.type === 'activity' || action.type === 'close') && (!old || old.closed)) continue;
      if (action.type === 'close') {
        engine.applyPreviewTab({...old,closed:true,departure:undefined,source:old.departure?.source ?? old},false,action);
        continue;
      }
      const base = action.type === 'return' || action.type === 'open' && action.url === undefined ?
        old?.departure?.source ?? old?.source ?? old : old;
      const url = action.url ?? base?.url ?? '';
      const navigate = action.type !== 'activity' || url !== old.url;
      const current = {id,url,members:syntheticMembers,loadedTime:navigate ? engine.time : old.loadedTime,
        departure:navigate ? undefined : old.departure,
        recoverySite:old && !old.closed && url === old.url ? old.recoverySite : undefined};
      const scope = action.type === 'return' && !old.closed ? old : base;
      for (const field of ['private','focused','active','browserActive','classicFocused']) current[field] = action[field] ?? scope?.[field];
      current.audio = action.audio ?? base?.audio;
      for (const field of ['title','text','referrer']) current[field] = action[field] ?? (url === base?.url ? base[field] : '');
      engine.applyPreviewTab(current,navigate,action);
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
      if (action.type === 'continue') engine.continuePreviewRecovery(id);
    } else if (action.type === 'advance' || action.type === 'suspend' || action.type === 'resume' || globalOverride(action.type) || config.sites.some(site=>site.id===action.site)) engine.apply(action);
  }
  const final = timeline.at(-1);
  return {start:initial,end:engine.time,sites:final.sites,timeline,...(previewTabs ? {visit:final.visit} : {})};
}
