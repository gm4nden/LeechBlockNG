import {timeValue} from './workspace.mjs';

// Civil clock arithmetic is deliberate: fixed periods, active schedules and grants
// follow local time; rolling windows, waits and usage durations follow elapsed time.
export const MINUTE = 60_000;
export const DAY = 1440 * MINUTE;
const WEEK = 7 * DAY;

const civil = time => {
  const d = new Date(time);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
};
const offset = time => new Date(time).getTimezoneOffset() * MINUTE;
const midnight = time => Math.floor(civil(time) / DAY) * DAY;
const dayOfWeek = wall => new Date(wall).getUTCDay();
const mod = (value, divisor) => ((value % divisor) + divisor) % divisor;

function transitions(from, to) {
  const changes = [];
  let left = from;
  while (left < to) {
    const right = Math.min(left + DAY / 2, to);
    const oldOffset = offset(left);
    if (oldOffset !== offset(right)) {
      let lo = left, hi = right;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (offset(mid) === oldOffset) lo = mid;
        else hi = mid;
      }
      changes.push(hi);
    }
    left = right;
  }
  return changes;
}

function instants(wall) {
  if (!Number.isFinite(new Date(wall).getTime())) return [];
  const offsets = new Set([offset(wall - 2 * DAY), offset(wall), offset(wall + 2 * DAY)]);
  const exact = [...offsets].map(o => wall + o).filter(t => civil(t) === wall).sort((a, b) => a - b);
  if (exact.length) return exact;
  // A skipped clock time occurs at the first valid instant after the gap.
  return transitions(wall - 2 * DAY, wall + 2 * DAY).filter(t => civil(t - 1) < wall && civil(t) > wall);
}

const clockMinutes = text => {
  const match = /^(\d\d):(\d\d)$/.exec(text ?? '');
  if (!match) return NaN;
  const h = Number(match[1]), m = Number(match[2]);
  return (h < 24 && m < 60 || h === 24 && m === 0) ? h * 60 + m : NaN;
};

export function compileSchedule(schedule) {
  const intervals = [];
  for (const {days, start, end} of schedule ?? []) {
    const from = timeValue(start), to = timeValue(end, true);
    if (!Number.isFinite(from + to) || from === to) continue;
    for (const day of days ?? []) {
      if (!Number.isInteger(day) || day < 0 || day > 6) continue;
      const a = day * DAY + from * 1000;
      const b = day * DAY + to * 1000 + (to < from ? DAY : 0);
      intervals.push([a, Math.min(b, WEEK)]);
      if (b > WEEK) intervals.push([0, b - WEEK]);
    }
  }
  intervals.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const span of intervals) {
    const last = merged.at(-1);
    if (last && last[1] >= span[0]) last[1] = Math.max(last[1], span[1]);
    else merged.push(span);
  }
  return merged;
}

export function scheduleActive(schedule, time) {
  const wall = civil(time);
  const weekTime = dayOfWeek(wall) * DAY + mod(wall, DAY);
  return schedule.some(([start, end]) => start <= weekTime && weekTime < end);
}

export function nextScheduleChange(schedule, time) {
  if (!schedule.length || schedule.length === 1 && schedule[0][0] === 0 && schedule[0][1] === WEEK) return null;
  const day = midnight(time);
  const sunday = day - dayOfWeek(day) * DAY;
  const candidates = transitions(time, time + 8 * DAY);
  for (const [start, end] of schedule) {
    for (let week = 0; week <= 1; week++) {
      candidates.push(...instants(sunday + week * WEEK + start), ...instants(sunday + week * WEEK + end));
    }
  }
  let next = null;
  for (const t of candidates) {
    if (t > time && (next === null || t < next) && scheduleActive(schedule, t - 1) !== scheduleActive(schedule, t)) next = t;
  }
  return next;
}

// Existing installed sets use epoch-aligned periods with the offset at the
// instant of observation. Keep this explicitly selected compatibility mode
// separate from the civil-clock behavior of newly authored restrictions.
export function legacyFixedStart(rule, time) {
  const period = Math.round(Number(rule.period) * MINUTE);
  if (!(period > 0 && Number.isFinite(period))) return null;
  // Retired Classic allowances may use an additional user clock offset.
  // Store their boundaries in real time, not the shifted Classic epoch.
  const classicShift = rule.classicClockShift ?? 0;
  time += classicShift;
  const shift = period <= 60 * MINUTE ? 0
    : Math.round((Number(rule.offset) || 0) * MINUTE) + offset(time) - (period > DAY ? 4 * DAY : 0);
  return Math.floor((time - shift) / period) * period + shift - classicShift;
}

export function nextFixedReset(rule, time) {
  const period = Math.round(Number(rule.period) * MINUTE);
  if (!(period > 0 && Number.isFinite(period))) return null;
  if (rule.legacyPeriod) {
    const current = legacyFixedStart(rule, time);
    const boundary = current + period;
    if (period > 60 * MINUTE) {
      // The old period identity can change at a DST transition even before
      // the next aligned boundary (including a backward rebase).
      const shift = rule.classicClockShift ?? 0;
      for (const shifted of transitions(time + shift, boundary + shift)) {
        const change = shifted - shift;
        if (legacyFixedStart(rule, change) !== current) return change;
      }
    }
    return boundary;
  }
  // The existing fork uses Sunday as the first day of a calendar week.
  const shift = Number(rule.offset) * MINUTE;
  const origin = (period >= WEEK ? 3 * DAY : 0) + (Number.isFinite(shift) ? Math.round(shift) : 0);
  let wall = origin + (Math.floor((civil(time) - origin) / period) + 1) * period;
  while (Number.isFinite(wall) && Number.isFinite(new Date(wall).getTime())) {
    const next = instants(wall)[0]; // repeated local times replenish once
    if (next > time) return next;
    wall += period;
  }
  return null;
}

export function compileGrants(grants) {
  const result = [];
  for (const grant of grants ?? []) {
    const minute = clockMinutes(grant.time), amount = Math.round(Number(grant.amount) * MINUTE);
    if (!(Number.isFinite(amount) && amount > 0 && minute >= 0 && minute < 1440)) continue;
    for (const day of new Set(grant.days ?? [])) {
      if (Number.isInteger(day) && day >= 0 && day <= 6) result.push({day, minute, amount});
    }
  }
  return result.sort((a, b) => a.day - b.day || a.minute - b.minute);
}

export function nextGrant(grants, time, inclusive = false) {
  if (!grants.length) return null;
  const firstDay = midnight(time);
  let result = null;
  for (let i = 0; i <= 7; i++) {
    const wall = firstDay + i * DAY;
    const day = dayOfWeek(wall);
    for (const grant of grants) {
      if (grant.day !== day) continue;
      const t = instants(wall + grant.minute * MINUTE)[0];
      if (!(t > time || inclusive && t === time)) continue;
      if (!result || t < result.time) result = {time: t, amount: grant.amount};
      else if (t === result.time) result.amount += grant.amount;
    }
    if (result) return result;
  }
  return null;
}

// Credit each nominal wall-clock grant once, including skipped/repeated DST
// hours. Interior complete weeks need no individual Date calculations.
export function grantAmountBetween(grants, from, to) {
  if (!(from < to) || !grants.length) return 0;
  const sunday = time => midnight(time) - dayOfWeek(midnight(time)) * DAY;
  const first = sunday(from), last = sunday(to);
  let amount = 0;
  const addPartialWeek = week => {
    for (const grant of grants) {
      const t = instants(week + grant.day * DAY + grant.minute * MINUTE)[0];
      if (t > from && t <= to) amount += grant.amount;
    }
  };
  addPartialWeek(first);
  if (last > first) {
    amount += Math.max(0, (last - first) / WEEK - 1) * grants.reduce((sum, grant) => sum + grant.amount, 0);
    addPartialWeek(last);
  }
  return amount;
}

// Find a cumulative grant threshold without iterating across weeks of an
// unchanged repeating schedule. Nominal weekly order is preserved even when
// multiple grant times collapse to one instant at a spring-forward boundary.
export function grantTimeForAmount(grants, time, needed) {
  if (!grants.length) return null;
  const day = midnight(time);
  const sunday = day - dayOfWeek(day) * DAY;
  let weekly = 0;
  for (const grant of grants) {
    weekly += grant.amount;
    const t = instants(sunday + grant.day * DAY + grant.minute * MINUTE)[0];
    if (!(t > time)) continue;
    needed -= grant.amount;
    if (needed <= 0) return t;
  }
  const weeks = Math.ceil(needed / weekly) - 1;
  const futureSunday = sunday + (weeks + 1) * WEEK;
  needed -= weeks * weekly;
  for (const grant of grants) {
    needed -= grant.amount;
    if (needed <= 0) return instants(futureSunday + grant.day * DAY + grant.minute * MINUTE)[0] ?? null;
  }
  return null;
}
