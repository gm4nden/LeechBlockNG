import {Budget, sameAccounting} from './simulation-budget.mjs';
import {DAY, MINUTE, compileSchedule, scheduleActive, nextScheduleChange} from './simulation-time.mjs';
import {matchesPage} from './matching.mjs';

const nonnegative = value => Math.max(0, Number(value) || 0);
const qualified = (basis, tab) => {
  if (tab.gated) return false;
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
    ...site, rules, tabs: new Map(), visitEntry: false, wait: null,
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
        if (tab.matched && tab.gated) return false;
      }
      return true;
    },
  };
}

function exclusion(site, tab) {
  if (tab.url && !matchesPage(site, tab)) return 'Page does not match this website';
  if (site.privacy === 'private' && !tab.private) return 'Private tabs only';
  if (site.privacy === 'normal' && tab.private) return 'Normal tabs only';
  if (site.tabScope === 'active' && !tab.focused) return 'Active tabs only';
  if (site.tabScope === 'background' && tab.focused) return 'Background tabs only';
  return null;
}

function updateTab(site, tab, action) {
  if (action.url !== undefined && action.url !== tab.url) {
    tab.title = tab.text = tab.referrer = '';
    site.passwordRules.clear();
  }
  for (const key of ['url', 'title', 'text', 'referrer']) if (action[key] !== undefined) tab[key] = action[key] ?? '';
  for (const key of ['private', 'focused', 'audio']) if (action[key] !== undefined) tab[key] = Boolean(action[key]);
  if (action.gated !== undefined) tab.gated = Boolean(action.gated);
  tab.excludedReason = exclusion(site, tab);
  tab.matched = tab.excludedReason === null;
}

function updateActivity(site) {
  const previous = site.matchedTabCount;
  site.requested = false;
  site.focused = false;
  site.matchedTabCount = 0;
  for (const tab of site.tabs.values()) {
    if (!tab.matched) continue;
    ++site.matchedTabCount;
    if (!site.suspended) {
      site.requested ||= qualified(site.basis, tab);
      site.focused ||= tab.focused;
    }
  }
  if (site.tabs.size) site.lastMatched = site.matchedTabCount > 0;
  if (!site.matchedTabCount) {
    site.wait = null;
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
  return isHardRule(rule) && scheduleActive(bindingSchedule(rule, rule.budget && !rule.budget.usable(time)), time);
}

const repeatDue = (site, rule) => rule.kind === 'repeat' && rule.active && nonnegative(rule.interval) > 0 &&
  (site.repeatObligations.has(rule.id) || site.repeats.get(rule.id) >= rule.interval * MINUTE);
const entryDue = (site, rule) => site.visitEntry && rule.kind === 'entry' && rule.active && !site.entryDone.has(rule.id);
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
  const signature = due.map(r => r.id).join('\0');
  if (site.wait?.signature === signature) return site.wait;
  return {
    signature, due, duration, kind: due[0].kind, stage: 'click', end: null,
    requireFocus: due.some(r => r.requireFocus), autoStart: due.every(r => r.autoStart), autoContinue: due.every(r => r.autoContinue),
  };
}

function startWait(site, time) {
  const wait = site.wait;
  if (site.suspended || wait?.stage !== 'click' || wait.requireFocus && !site.focused) return false;
  wait.stage = 'waiting';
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
  for (const rule of site.rules) if (rule.kind === 'entry' && !overridden(site, rule, time)) site.entryDone.add(rule.id);
  site.visitEntry = deferredEntry(site, time);
  site.wait = null;
  site.state = 'allowed';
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
    site.state = site.tabs.size ? 'allowed' : 'closed';
    if (site.response?.action !== 'close') site.response = null;
    return null;
  }
  const hard = site.rules.filter(r => hardRuleBinds(r, now));
  site.overrideApplied = site.rules.some(r => overridden(site, r, now) && (hard.includes(r) || repeatDue(site, r) || entryDue(site, r)));
  if (site.lockdownUntil > now || hard.some(r => !bypassed(site, r, now))) {
    site.state = 'blocked';
    site.wait = null;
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
    return null;
  }
  const wait = site.wait;
  if (wait.requireFocus && !site.focused && wait.stage === 'waiting') {
    wait.stage = 'click';
    wait.end = null;
  }
  if (wait.stage === 'click' && wait.autoStart) startWait(site, now);
  if (wait.stage === 'waiting' && now >= wait.end) {
    if (wait.autoContinue) {
      completeWait(site, now);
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
function earliestClear(site, rules, now, availability, raw, includeLockdown = false) {
  let cursor = now;
  if (includeLockdown && site.lockdownUntil > cursor) cursor = site.lockdownUntil;
  while (true) {
    let nextPhase = null;
    const intervals = [];
    for (const rule of rules) {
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
    if (!scheduleActive(union, cursor)) return cursor;
    const change = nextScheduleChange(union, cursor);
    if (change != null && (nextPhase == null || change < nextPhase)) return change;
    if (nextPhase == null) return null;
    cursor = nextPhase;
  }
}

function hardBindings(site, now, availability, raw = false) {
  if (site.tabs.size ? !site.matchedTabCount : raw && !site.lastMatched) return {bindings: [], nextTime: null};
  const rules = site.rules.filter(isHardRule);
  const bindings = rules.filter(r => hardRuleBinds(r, now) && (raw || !bypassed(site, r, now))).map(r => ({
    id: r.id, name: r.name, kind: r.kind, nextTime: earliestClear(site, [r], now, availability, raw),
  }));
  const locked = site.lockdownUntil > now;
  if (locked) bindings.unshift({id: 'lockdown', name: 'Lockdown', kind: 'lockdown', nextTime: site.lockdownUntil});
  return {bindings, nextTime: bindings.length ? earliestClear(site, rules, now, availability, raw, locked) : null};
}

const nextActive = (schedule, time) => scheduleActive(schedule, time) ? time : nextScheduleChange(schedule, time);

// Predict the next hard block while the current piecewise-constant activity
// persists. Reconsider before any earlier reset, grant or schedule change.
function impendingBlock(site, rule, now, rate) {
  if (!isHardRule(rule) || passwordAdmitted(site, rule)) return null;
  const from = overridden(site, rule, now) ? site.overrideUntil : now;
  let next = rule.kind === 'block' || rule.combine === 'or' ? nextActive(rule.compiledSchedule, from) : null;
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
      const change = nextScheduleChange(rule.countSchedule, now);
      if (depletion != null && change != null && change <= depletion) depletion = null;
    }
    if (depletion != null) {
      const threshold = nextActive(bindingSchedule(rule, true), Math.max(from, depletion));
      const releaseStops = rule.budget.method === 'rolling' && rule.budget.usable(now) && rule.budget.rawBalance(now) === 0;
      if (threshold != null && (refill == null || threshold < refill || releaseStops && threshold === refill)) next = minimum(next, threshold);
    }
  }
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
    case 'click': return `${site.name}: ${site.wait.kind === 'repeat' ? 'interruption due' : 'entry delay'} — waiting for click`;
    case 'waiting': return `${site.name}: ${site.wait.duration / 1000}s ${site.wait.kind === 'repeat' ? 're-entry' : 'entry'} wait running`;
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
  for (const rule of config.rules) {
    if (rule.kind !== 'budget') continue;
    const saved = converted.budgets[rule.id];
    if (!saved || sameAccounting(rule, saved)) continue;
    const replacement = Budget.convert(rule, checkpoint.time, saved);
    converted.budgets[rule.id] = replacement;
    const expiry = rule.method === 'rolling' ? replacement.heldUntil
      : rule.method === 'anchored' && replacement.anchor != null ? replacement.anchor + replacement.period
      : rule.method === 'fixed' ? replacement.reset : null;
    notices.push(`${rule.name ?? rule.id}: accounting method, period or alignment changed. Carry forward ${saved.spent / MINUTE} min of known consumption${expiry == null ? '' : ` until ${new Date(expiry).toLocaleString()}`} without assuming earlier usage or exact release history.`);
  }
  return {checkpoint: converted, notices};
}

export function createEngine(config, {start, seeds = {}, checkpoint} = {}) {
  return buildEngine(config, {start, seeds, checkpoint});
}

function buildEngine(config, {start, seeds = {}, checkpoint, onEvent, liveSites}) {
  const record = onEvent;
  onEvent = null;
  const initial = normalizeTime(start ?? checkpoint?.time);
  if (!Number.isFinite(initial)) throw new RangeError('Preview requires a valid start date and time.');
  let now = checkpoint?.time ?? initial;
  if (!Number.isFinite(now) || now > initial) throw new RangeError('Checkpoint must not be newer than the requested start.');
  const rules = config.rules.map(rule => {
    const compiledSchedule = compileSchedule(rule.schedule);
    return {
      ...rule, compiledSchedule, countSchedule: countSchedule(rule, compiledSchedule), active: false,
      budget: rule.kind === 'budget' ? new Budget(rule, now, seeds[rule.id], checkpoint?.budgets[rule.id]) : null,
    };
  });
  const sites = new Map(config.sites.map(site => [site.id, makeSite(site, rules.filter(rule => rule.members.includes(site.id)), checkpoint?.sites[site.id])]));
  const budgetRules = rules.filter(r => r.budget);
  let clockOffset = new Date(now).getTimezoneOffset();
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
      if (site.state === 'allowed' && site.matchedTabCount && !site.suspended && site.warningSeconds > 0) {
        let time = null, limiting = null;
        for (const rule of site.rules) {
          const candidate = impendingBlock(site, rule, now, rates.get(rule.id));
          if (candidate != null && (time == null || candidate < time)) {
            time = candidate;
            limiting = rule;
          }
        }
        if (time != null) {
          const onset = time - nonnegative(site.warningSeconds) * 1000;
          if (onset <= now) site.warning = {time, seconds: (time - now) / 1000, ruleId: limiting.id, ruleName: limiting.name};
          else site.nextWarning = Math.ceil(onset);
        }
      }
      if (site.warning && (previous?.time !== site.warning.time || previous.ruleId !== site.warning.ruleId)) changes?.push(`${site.name}: advance warning — ${site.warning.ruleName}`);
      else if (previous && !site.warning) changes?.push(`${site.name}: warning cleared`);
    }
  }

  function settleAll() {
    const changes = onEvent ? [] : null;
    for (const rule of rules) rule.active = Boolean(rule.enabled && scheduleActive(rule.countSchedule, now));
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

  function snapshot() {
    const budgetSnapshots = new Map(), availability = new Map();
    for (const rule of budgetRules) {
      const earning = rule.budget.earning(sites);
      budgetSnapshots.set(rule.id, rule.budget.snapshot(now, rule.active, earning));
      availability.set(rule.id, rule.budget.timeForBalance(now, 0, earning));
    }
    return Object.fromEntries([...sites].map(([id, site]) => {
      const budgets = site.rules.filter(r => r.budget).map(r => budgetSnapshots.get(r.id));
      const active = budgets.filter(b => b.active);
      const {bindings, nextTime} = hardBindings(site, now, availability);
      // Keep actual zero distinct from no budget and expose sustained rolling
      // availability even at zero (time returning matches time consumed).
      const remainingMinutes = active.length && (!site.tabs.size || site.matchedTabCount) ? Math.min(...active.map(b => b.balance)) : null;
      return [id, {
        id, state: site.state, countedMinutes: site.counted / MINUTE,
        waitSeconds: site.wait ? site.wait.stage === 'waiting' ? Math.max(0, (site.wait.end - now) / 1000) : site.wait.stage === 'continue' ? 0 : site.wait.duration / 1000 : null,
        gate: site.wait?.kind ?? null, gateName: site.wait?.due.map(r => r.name).join(' + ') ?? null,
        waitRequireFocus: site.wait?.requireFocus ?? null, waitAutoContinue: site.wait?.autoContinue ?? null,
        remainingMinutes, bindings, nextTime, budgets,
        protectionBindings: site.overrideUntil || site.passwordRules.size || !site.lastMatched ? hardBindings(site, now, availability, true).bindings : bindings,
        tabCount: site.tabs.size, matchedTabCount: site.matchedTabCount, focused: site.focused, suspended: site.suspended, qualifying: site.requested && site.state === 'allowed',
        tabs: [...site.tabs].map(([id, tab]) => ({id, ...tab, state: tab.matched ? site.state : 'allowed'})),
        lockdownUntil: site.lockdownUntil, overrideUntil: site.overrideUntil, overrideApplied: site.overrideApplied,
        passwordAvailable: canAdmitPassword(site, now), passwordGranted: site.passwordRules.size > 0,
        blockAction: site.blockAction ?? 'block', redirectUrl: site.redirectUrl ?? '', filter: site.filter ?? 'blur', mute: Boolean(site.mute),
        response: site.response ? {...site.response} : null, warning: site.warning ? {...site.warning} : null,
        repeats: site.rules.filter(r => r.kind === 'repeat').map(r => ({id: r.id, name: r.name, active: r.active, countedMinutes: site.repeats.get(r.id) / MINUTE, intervalMinutes: r.interval})),
      }];
    }));
  }

  const emit = label => onEvent?.({time: now, label, sites: snapshot()});
  const allQuiescent = () => {
    for (const site of sites.values()) if (site.matchedTabCount && !site.suspended || site.wait?.stage === 'waiting') return false;
    return true;
  };

  function scheduleBoundary(rule, schedule, key) {
    if (rule[key] === undefined || rule[key] != null && rule[key] <= now) rule[key] = nextScheduleChange(schedule, now);
    return rule[key];
  }

  function advance(target) {
    if (!Number.isFinite(target) || target < now) throw new RangeError('Preview duration must be a finite nonnegative value.');
    while (now < target) {
      if (!onEvent && allQuiescent()) {
        for (const rule of budgetRules) rule.budget.advanceIdle(now, target, rule.budget.earning(sites));
        now = target;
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
        if (site.wait?.stage === 'waiting') consider(Math.ceil(site.wait.end), onEvent && `${site.name}: wait elapsed`);
        if (site.state === 'allowed') for (const rule of site.rules) {
          if (rule.kind !== 'repeat' || !rule.active || !(rule.interval > 0) || !site.requestedFor(rule)) continue;
          const remainder = rule.interval * MINUTE - site.repeats.get(rule.id);
          if (remainder > 0) consider(now + Math.ceil(remainder), onEvent && `${site.name}: ${rule.name} threshold`);
        }
      }
      const elapsed = next - now;
      for (const {rule, counted, earning} of rates) rule.budget.advance(now, elapsed, counted, earning);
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
      const changes = settleAll();
      if (onEvent && (boundaries.length || replenishments.length || changes.length)) emit([...new Set([...boundaries, ...replenishments, ...changes])].join(' · '));
    }
  }

  function advanceTo(target, {idle = false} = {}) {
    if (!Number.isFinite(target) || target < now) throw new RangeError('Preview duration must be a finite nonnegative value.');
    const observedOffset = new Date(now).getTimezoneOffset();
    if (observedOffset !== clockOffset) {
      for (const rule of rules) rule.nextSchedule = rule.nextCountSchedule = undefined;
      for (const rule of budgetRules) rule.budget.refreshClock(now);
      clockOffset = observedOffset;
      settleAll();
    }
    if (!idle || target === now) {
      advance(target);
      clockOffset = new Date(now).getTimezoneOffset();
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
    advance(target);
    for (const site of active) {
      site.suspended = false;
      updateActivity(site);
    }
    settleAll();
    clockOffset = new Date(now).getTimezoneOffset();
  }

  const tabAction = action => ['open', 'close', 'activity'].includes(action.type);
  function mutateTab(site, action) {
    const tabId = action.tab ?? 'main';
    if (action.type === 'open') {
      site.response = null;
      if (!site.tabs.has(tabId)) site.tabs.set(tabId, {url: '', title: '', text: '', referrer: '', private: false, focused: false, audio: false});
      // Opening an existing tab id is a reload, not a new visit.
      updateTab(site, site.tabs.get(tabId), action);
    } else if (action.type === 'close') site.tabs.delete(tabId);
    else {
      const tab = site.tabs.get(tabId);
      if (tab) updateTab(site, tab, action);
    }
  }

  function applyAll(actions) {
    // Firefox observes a coherent tab sample. In particular, closing the old
    // matched tab and opening a replacement in that same sample must not
    // manufacture a new visit or cancel a focused wait.
    if (actions.some(action => !tabAction(action) || !sites.has(action.site))) throw new RangeError('Batch requires known-site tab actions.');
    const changed = new Set();
    for (const action of actions) {
      const site = sites.get(action.site);
      mutateTab(site, action);
      changed.add(site);
    }
    for (const site of changed) updateActivity(site);
    settleAll();
  }

  function apply(action) {
    if (action.type === 'advance') {
      const elapsed = Math.round(Number(action.seconds) * 1000);
      advanceTo(now + elapsed);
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
    if (tabAction(action)) mutateTab(site, action);
    else switch (action.type) {
      case 'click': startWait(site, now); break;
      case 'continue':
        if (site.wait?.stage === 'continue') completeWait(site, now);
        break;
      case 'lockdown':
      case 'override': {
        const duration = Math.round(Number(action.minutes) * MINUTE);
        if (!(duration > 0 && Number.isFinite(now + duration))) throw new RangeError('Preview lockdown/override requires a positive finite duration.');
        const field = action.type === 'lockdown' ? 'lockdownUntil' : 'overrideUntil';
        site[field] = Math.max(site[field] ?? 0, now + duration);
        break;
      }
      case 'set-lockdown': site.lockdownUntil = Number.isFinite(action.until) && action.until > now ? action.until : null; break;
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

  function checkpointNow() {
    return {
      time: now,
      clockOffset,
      budgets: Object.fromEntries(budgetRules.map(rule => [rule.id, rule.budget.checkpoint(now)])),
      sites: Object.fromEntries([...sites].map(([id, site]) => [id, {
        repeats: Object.fromEntries([...site.repeats].map(([ruleId, counted]) => [ruleId, {counted, due: site.repeatObligations.has(ruleId)}])),
        lockdownUntil: site.lockdownUntil, overrideUntil: site.overrideUntil,
      }])),
    };
  }

  settleAll();
  if (initial > now) advanceTo(initial, {idle: true});
  if (liveSites) {
    // Transfer only live runtime state for currently matched visits. New or
    // changed entry rules must still gate, and passwords are never transferred.
    const continuingSites = new Set();
    for (const [id, site] of sites) {
      const previous = liveSites.get(id);
      if (!previous) continue;
      site.counted = previous.counted;
      site.suspended = previous.suspended;
      for (const [tabId, tab] of previous.tabs) {
        const copy = {...tab};
        updateTab(site, copy, {});
        site.tabs.set(tabId, copy);
      }
      updateActivity(site);
      if (!previous.matchedTabCount || !site.matchedTabCount ||
          ![...site.tabs].some(([tabId, tab]) => tab.matched && previous.tabs.get(tabId)?.matched)) continue;
      continuingSites.add(id);
      for (const rule of site.rules) {
        if (rule.kind !== 'entry' || previous.visitEntry && !previous.entryDone.has(rule.id)) continue;
        const old = previous.rules.find(r => r.id === rule.id && r.kind === 'entry');
        if (old && ['seconds', 'enabled', 'requireFocus', 'autoStart', 'autoContinue'].every(key => old[key] === rule[key]) &&
            JSON.stringify(old.compiledSchedule) === JSON.stringify(rule.compiledSchedule)) site.entryDone.add(rule.id);
      }
    }
    settleAll();
    for (const [id, site] of sites) {
      const old = liveSites.get(id)?.wait, wait = site.wait;
      if (continuingSites.has(id) && old && wait && ['signature', 'duration', 'requireFocus', 'autoStart', 'autoContinue'].every(key => old[key] === wait[key])) {
        wait.stage = old.stage;
        wait.end = old.end;
      }
    }
    settleAll();
  }
  onEvent = record;
  return {
    get time() { return now; },
    advanceTo, apply, applyAll, snapshot,
    checkpoint: checkpointNow,
    seeds: () => Object.fromEntries(budgetRules.map(rule => [rule.id, rule.budget.seed(now)])),
    reconfigure(nextConfig, convertedCheckpoint = checkpointNow()) {
      if (convertedCheckpoint.time !== now) throw new RangeError('Configuration swap requires current accounting.');
      return buildEngine(nextConfig, {start: now, checkpoint: convertedCheckpoint, liveSites: sites});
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
