import {MINUTE, compileGrants, nextGrant, grantTimeForAmount, grantAmountBetween, nextFixedReset, legacyFixedStart} from './simulation-time.mjs';

const toMs = minutes => Number.isFinite(Number(minutes)) ? Math.round(Math.max(0, Number(minutes)) * MINUTE) : 0;
const toTime = value => typeof value === 'number' ? value : new Date(value).getTime();
const first = (...times) => times.reduce((best, t) => t != null && (best == null || t < best) ? t : best, null);

// Accounting identity intentionally excludes cap, name, membership and schedule:
// those edits must not discard consumption. Quantities in checkpoints are ms,
// not rounded display minutes.
export function accountingIdentity(rule) {
  const classicClockShift = rule.method === 'fixed' && rule.legacyPeriod ? rule.classicClockShift : 0;
  return {
    method: rule.method,
    period: ['fixed', 'rolling', 'anchored'].includes(rule.method) ? toMs(rule.period) : null,
    offset: rule.method === 'fixed' ? Math.round((Number(rule.offset) || 0) * MINUTE) : null,
    rollover: rule.method === 'fixed' && Boolean(rule.rollover),
    legacyPeriod: rule.method === 'fixed' && Boolean(rule.legacyPeriod),
    ...(classicClockShift ? {classicClockShift} : {}),
  };
}

export function sameAccounting(rule, checkpoint, wall) {
  const identity = accountingIdentity(rule);
  if ((identity.classicClockShift ?? 0) === (checkpoint.classicClockShift ?? 0) &&
      Object.keys(identity).every(key => identity[key] === (key === 'legacyPeriod' ? Boolean(checkpoint[key]) : checkpoint[key]))) return true;
  // A Classic clock shift can name exactly the same real period. Rollover
  // enablement also changes availability, not the underlying Classic ledger.
  return wall != null && identity.legacyPeriod && checkpoint.legacyPeriod && checkpoint.method === 'fixed' &&
    identity.period === checkpoint.period && checkpoint.legacyStart === legacyFixedStart(rule, wall) &&
    checkpoint.reset === nextFixedReset(rule, wall);
}

export class Budget {
  constructor(rule, start, seed, checkpoint, calendar = null) {
    this.rule = rule;
    this.capacity = toMs(rule.amount);
    this.period = toMs(rule.period);
    this.method = rule.method;
    this.recoversAway = this.method === 'regen' || this.method === 'break';
    this.calendar = calendar;
    const wall = this.calendarTime(start);
    this.seedNote = null;
    this.spent = seed?.spent !== undefined ? toMs(seed.spent) : Math.max(0, this.capacity - toMs(seed?.balance ?? rule.amount));
    this.carry = rule.rollover || rule.method === 'fixed' && rule.legacyPeriod
      ? (seed?.carry !== undefined ? toMs(seed.carry) : !seed && !checkpoint && rule.classicPolicy ? this.capacity : Math.max(0, toMs(seed?.balance) - this.capacity)) : 0;
    if (this.method === 'fixed') {
      this.reset = nextFixedReset(rule, wall);
      if (rule.legacyPeriod) {
        this.legacyStart = legacyFixedStart(rule, wall);
        this.legacyRolloverEnd = seed?.rolloverEnd ?? this.legacyStart + this.period;
        this.legacyTrackedCarry = seed?.trackedCarry !== undefined ? toMs(seed.trackedCarry) : Math.max(0, this.capacity - this.spent);
      }
    }
    if (this.method === 'anchored') {
      this.anchor = seed?.anchor != null ? toTime(seed.anchor) : this.spent > 0 ? start : null;
      if (this.spent > 0 && seed?.anchor == null) this.seedNote = 'The original first-use time is unknown.';
      if (this.anchor != null && this.anchor + this.period <= start) {
        this.spent = 0;
        this.anchor = null;
        this.seedNote = null;
      }
    }
    if (this.method === 'rolling') {
      this.use = [];
      this.discarded = (seed?.discarded ?? []).filter(d => d.until > start).map(d => ({...d}));
      const history = (seed?.history ?? []).map(({start: a, end: b}) => [toTime(a), Math.min(start, toTime(b))]).sort((a, b) => a[0] - b[0]);
      for (const [a, b] of history) if (b > a && b > start - this.period) this.record(Math.max(a, start - this.period), b);
      this.held = seed?.held !== undefined ? toMs(seed.held) : Math.max(0, this.spent - this.rollingSpent(start));
      this.heldUntil = this.held > 0 ? seed?.heldUntil ?? start + this.period : null;
      if (this.heldUntil > start) this.seedNote = 'The exact timestamps of some earlier use are unknown.';
    }
    if (this.recoversAway) {
      this.stock = this.capacity - (checkpoint?.spent ?? this.spent);
      this.minBreak = toMs(rule.minBreak);
      const away = toMs(rule.away);
      this.earnRate = this.method === 'regen' && away > 0 ? toMs(rule.earn) / away : 0;
      this.delayedRecovery = this.method === 'regen' && rule.recoveryStart === 'delayed';
      // A changed away policy invalidates proof of an uninterrupted break,
      // not the debit or already earned credit. Capacity and schedules don't
      // change what counts as away.
      const inactive = rule.awayBasis === 'inactive';
      this.recoveryPolicy = JSON.stringify([this.method, this.minBreak, this.earnRate,
        this.delayedRecovery, inactive, inactive ? rule.basis ?? null : null, [...rule.members].sort()]);
      const recovery = (checkpoint ?? seed)?.recovery;
      if (recovery?.policy === this.recoveryPolicy) {
        this.breakElapsed = recovery.elapsed;
        // Capacity edits change availability, not what the break awarded.
        this.breakEarned = Math.min(recovery.earned ?? 0, Math.max(0, this.stock));
      } else this.resetBreak();
    }
    if (this.method === 'scheduled') {
      this.grants = compileGrants(rule.grants);
      this.stock = seed ? Math.max(0, this.capacity - this.spent) : 0;
      this.grant = nextGrant(this.grants, wall, !seed && !checkpoint && wall === this.wallTime(start));
      if (!checkpoint) this.replenish(start);
    }
    if (checkpoint) {
      if (!sameAccounting(rule, checkpoint, wall)) throw new RangeError(`Accounting conversion required for ${rule.name ?? rule.id}.`);
      this.spent = checkpoint.spent;
      this.carry = checkpoint.capacity === this.capacity ? checkpoint.carry : Math.min(this.capacity, checkpoint.carry);
      this.seedNote = checkpoint.seedNote ?? null;
      if (this.method === 'fixed') this.reset = checkpoint.reset;
      if (this.method === 'fixed' && rule.legacyPeriod) {
        this.legacyStart = checkpoint.legacyStart;
        this.legacyRolloverEnd = checkpoint.legacyRolloverEnd;
        this.legacyTrackedCarry = checkpoint.capacity === this.capacity ? checkpoint.legacyTrackedCarry
          : this.legacyRolloverEnd === this.legacyStart + this.period ? Math.max(0, this.capacity - this.spent)
          : Math.min(this.capacity, checkpoint.legacyTrackedCarry);
      }
      if (this.method === 'anchored') this.anchor = checkpoint.anchor;
      if (this.method === 'rolling') {
        this.use = checkpoint.history.map(span => [...span]);
        this.held = checkpoint.held;
        this.heldUntil = checkpoint.heldUntil;
        this.discarded = (checkpoint.discarded ?? []).map(d => ({...d}));
      }
      if (this.method === 'scheduled') this.stock = Math.min(this.capacity, checkpoint.capacity - checkpoint.spent);
    }
  }

  // The calendar watermark prevents a corrected wall clock from replaying
  // grants/resets. Usage and every duration still run on the elapsed ledger.
  calendarTime(time) {
    return this.calendar ? Math.max(this.calendar.highWater, time + this.calendar.offset) : time;
  }

  elapsedTime(wall) {
    return wall == null ? null : wall - (this.calendar?.offset ?? 0);
  }

  wallTime(time) {
    return time == null ? null : time + (this.calendar?.offset ?? 0);
  }

  refreshClock(time, pendingResetThrough = null) {
    time = this.calendarTime(time);
    if (this.method === 'fixed') {
      if (this.rule.legacyPeriod) this.rebaseLegacy(time);
      else {
        const reset = nextFixedReset(this.rule, time);
        if (pendingResetThrough != null && this.reset != null && reset != null &&
            this.reset <= pendingResetThrough && this.reset < reset) this.refillFixed();
        this.reset = reset;
      }
    }
    if (this.method === 'scheduled') this.grant = nextGrant(this.grants, time);
  }

  refillFixed(unusedPeriod = false) {
    this.carry = this.rule.rollover ? unusedPeriod ? this.capacity : Math.max(0, this.capacity - this.spent) : 0;
    this.spent = 0;
    this.seedNote = null;
  }

  rebaseLegacy(time) {
    const start = legacyFixedStart(this.rule, time);
    const changed = start !== this.legacyStart;
    // Mirror the classic rollover fields: DST can change the current period
    // identity before the previously tracked rollover timestamp has arrived.
    if (this.legacyRolloverEnd <= start) {
      this.carry = this.legacyRolloverEnd === start ? this.legacyTrackedCarry : this.capacity;
      this.legacyTrackedCarry = this.capacity;
      this.legacyRolloverEnd = start + this.period;
    }
    if (changed) {
      this.spent = 0;
      this.seedNote = null;
    }
    this.legacyStart = start;
    this.reset = nextFixedReset(this.rule, time);
    return changed;
  }

  legacyRefillTime(enough) {
    if (!enough(this.capacity * (this.rule.rollover ? 2 : 1))) return null;
    let end = this.legacyRolloverEnd, tracked = this.legacyTrackedCarry, carry = this.carry;
    for (let next = this.reset; next != null; next = nextFixedReset(this.rule, next)) {
      if (!this.rule.rollover) return next;
      const start = legacyFixedStart(this.rule, next);
      if (end <= start) {
        carry = end === start ? tracked : this.capacity;
        tracked = this.capacity;
        end = start + this.period;
      }
      if (enough(this.capacity + carry)) return next;
    }
    return null;
  }

  spentAt(time) {
    if (this.method === 'rolling') return this.rollingSpent(time);
    if (this.recoversAway || this.method === 'scheduled') return this.capacity - this.stock;
    return this.spent;
  }

  checkpoint(time) {
    return {
      ...accountingIdentity(this.rule), capacity: this.capacity,
      spent: this.spentAt(time), balance: this.balance(time),
      carry: this.carry, reset: this.reset ?? null, anchor: this.anchor ?? null,
      legacyStart: this.legacyStart ?? null, legacyRolloverEnd: this.legacyRolloverEnd ?? null,
      legacyTrackedCarry: this.legacyTrackedCarry ?? null,
      // Keep only the relevant rolling window, with adjacent counted intervals
      // merged. No tab identity, page, or per-visit events are stored.
      history: this.method === 'rolling' ? this.use.map(([a, b]) => [Math.max(a, time - this.period), b]) : [],
      held: this.held ?? 0, heldUntil: this.heldUntil ?? null,
      ...(this.method === 'rolling' ? {discarded:this.discarded.map(d => ({...d}))} : {}),
      ...(this.breakElapsed || this.breakEarned ? {recovery: {
        policy: this.recoveryPolicy, elapsed: this.breakElapsed,
        ...(this.breakEarned ? {earned: this.breakEarned} : {}),
      }} : {}),
      seedNote: this.seedNote,
    };
  }

  seed(time) {
    const checkpoint = this.checkpoint(time);
    return {
      spent: checkpoint.spent / MINUTE, balance: checkpoint.balance / MINUTE,
      carry: checkpoint.carry / MINUTE,
      ...(this.legacyStart == null ? {} : {rolloverEnd: this.legacyRolloverEnd, trackedCarry: this.legacyTrackedCarry / MINUTE}),
      anchor: checkpoint.anchor, history: checkpoint.history.map(([start, end]) => ({start, end})),
      held: checkpoint.held / MINUTE, heldUntil: checkpoint.heldUntil,
      ...(this.method === 'rolling' ? {discarded:checkpoint.discarded} : {}),
      ...(checkpoint.recovery ? {recovery: checkpoint.recovery} : {}),
    };
  }

  // Conversion is intentionally lossy and explicit. Exact rolling intervals
  // cannot establish an older period's consumption, and a current aggregate
  // does not establish a first-use anchor. Retain the known debit, rather
  // than inventing timestamps or minting a fresh allowance.
  static convert(rule, time, checkpoint, calendar) {
    const budget = new Budget(rule, time, {spent: checkpoint.spent / MINUTE}, undefined, calendar);
    budget.spent = checkpoint.spent;
    if (rule.method === 'fixed' && rule.legacyPeriod) {
      if (checkpoint.method === 'fixed' && checkpoint.legacyPeriod) {
        // Classic compares the aligned period identity when the period
        // length changes. A mere clock/offset correction, however, must
        // never erase consumption or mint a duplicate allowance.
        if (rule.legacySet && checkpoint.period !== budget.period && checkpoint.legacyStart !== budget.legacyStart)
          budget.spent = 0;
        // Retain actually earned carry independently of the current debit.
        budget.carry = Math.min(budget.capacity, checkpoint.carry);
      }
      budget.legacyTrackedCarry = Math.max(0, budget.capacity - budget.spent);
    }
    if (budget.method === 'rolling') {
      budget.held = checkpoint.spent;
      budget.heldUntil = checkpoint.spent > 0 ? time + budget.period : null;
    }
    if (budget.method === 'anchored') budget.anchor = checkpoint.spent > 0 ? time : null;
    if (budget.recoversAway || budget.method === 'scheduled') budget.stock = budget.capacity - checkpoint.spent;
    if (checkpoint.spent > 0 && budget.spent > 0) budget.seedNote ??= 'Known prior use was carried forward when this allowance changed.';
    return budget.checkpoint(time);
  }

  record(start, end) {
    const last = this.use.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(end, last[1]);
    else this.use.push([start, end]);
  }

  rollingSpent(time) {
    const windowStart = time - this.period;
    let spent = this.heldUntil != null && time < this.heldUntil ? this.held : 0;
    for (const debit of this.discarded) if (debit.until > time) spent += debit.amount;
    for (const [start, end] of this.use) spent += Math.max(0, Math.min(time, end) - Math.max(windowStart, start));
    return spent;
  }

  releaseRate(time) {
    const past = time - this.period;
    return this.use.some(([start, end]) => start <= past && past < end) ? 1 : 0;
  }

  releaseBoundaries(time) {
    const events = new Set();
    if (this.heldUntil > time) events.add(this.heldUntil);
    for (const debit of this.discarded) if (debit.until > time) events.add(debit.until);
    for (const [start, end] of this.use) {
      if (start + this.period > time) events.add(start + this.period);
      if (end + this.period > time) events.add(end + this.period);
    }
    return [...events].sort((a, b) => a - b);
  }

  nextReleaseBoundary(time) {
    const held = first(this.heldUntil > time ? this.heldUntil : null, this.discarded.find(d => d.until > time)?.until);
    // Intervals are sorted and nonoverlapping, so the first future edge
    // is also the earliest. Avoid sorting/copying the history every tick.
    for (const [start, end] of this.use) {
      if (start + this.period > time) return first(held, start + this.period);
      if (end + this.period > time) return first(held, end + this.period);
    }
    return held;
  }

  rawBalance(time) {
    if (this.method === 'rolling') return this.capacity - this.rollingSpent(time);
    if (this.recoversAway || this.method === 'scheduled') return this.stock;
    return this.capacity + (this.rule.rollover ? this.carry : 0) - this.spent;
  }

  balance(time) { return Math.max(0, this.rawBalance(time)); }

  // Discarding allowance is not time spent browsing. A rolling allowance
  // holds the discarded balance for one window, without inventing a visit or
  // changing the release timing of earlier consumption.
  discard(time, suspendedClassic = false) {
    const amount = this.balance(time);
    if (amount <= 0 && !suspendedClassic) return false;
    if (this.method === 'rolling') {
      this.discarded.push({amount,until:time + this.period});
    } else if (this.recoversAway || this.method === 'scheduled') {
      this.stock = Math.min(0,this.stock);
      // A break completed before this discard cannot refill it. Start a
      // new qualifying interval even if playback was already paused.
      if (this.recoversAway) this.resetBreak();
    } else {
      if (this.method === 'anchored' && this.anchor == null) this.anchor = time;
      this.spent = suspendedClassic ? this.capacity : Math.max(this.spent,this.capacity);
      this.carry = 0;
      if (this.rule.legacyPeriod) {
        this.legacyTrackedCarry = 0;
        this.legacyRolloverEnd = this.legacyStart + this.period;
      }
    }
    return true;
  }

  resetRollover() {
    if (this.method === 'fixed' && (this.rule.rollover || this.rule.legacyPeriod)) this.carry = 0;
  }

  usable(time) {
    const raw = this.rawBalance(time);
    return raw > 0 || this.method === 'rolling' && raw === 0 && this.releaseRate(time) > 0;
  }

  earning(sites, ignorePendingGate = false) {
    if (this.method !== 'break' && !(this.earnRate > 0)) return false;
    return this.rule.members.every(id => sites.get(id)?.awayFor(this.rule, ignorePendingGate) !== false);
  }

  resetBreak() {
    this.breakElapsed = 0;
    this.breakEarned = 0;
  }

  // Observe real activity even without elapsed time. A pending hard gate
  // can be delivered at the same instant as the request; don't discard
  // progress just for that handoff, or credit time until it is observed.
  observeAway(sites) {
    if ((this.breakElapsed || this.breakEarned) && !this.earning(sites, true)) this.resetBreak();
  }

  breakWait() { return this.minBreak - this.breakElapsed; }

  breakResetTime(time) {
    const wait = this.breakWait();
    return wait > 0 ? time + wait : null;
  }

  regenCreditTime(time, credit) {
    const wait = this.breakWait();
    // For a pending retroactive break, the elapsed part counts as soon as
    // the minimum is reached. For delayed recovery, only time after it does.
    const beforeCredit = wait > 0 && !this.delayedRecovery ? this.breakElapsed : -wait;
    return time + Math.max(wait, Math.ceil(credit / this.earnRate - beforeCredit));
  }

  regenIncrementTime(time, credit) {
    const wait = this.breakWait();
    if (wait > 0 && !this.delayedRecovery &&
        this.minBreak * this.earnRate > Math.max(0, -this.stock)) return time + wait;
    // As with continuous regeneration, forecast one second of credit unless
    // reaching the minimum itself makes more time available sooner.
    return this.regenCreditTime(time, credit);
  }

  timeForBalance(time, target, earning) {
    const raw = this.rawBalance(time);
    const enough = value => target === 0 ? value > 0 : value >= target;
    if (enough(raw) || target === 0 && this.usable(time)) return time;
    if (this.method === 'fixed') {
      if (this.rule.legacyPeriod) return this.elapsedTime(this.legacyRefillTime(enough));
      const nextBalance = this.capacity + (this.rule.rollover ? Math.max(0, this.capacity - this.spent) : 0);
      if (enough(nextBalance)) return this.elapsedTime(this.reset);
      return this.rule.rollover && enough(2 * this.capacity) && this.reset != null ? this.elapsedTime(nextFixedReset(this.rule, this.reset)) : null;
    }
    if (this.method === 'anchored') return enough(this.capacity) && this.anchor != null ? this.anchor + this.period : null;
    if (this.recoversAway) {
      if (!earning || !enough(this.capacity)) return null;
      if (this.method === 'break') return this.breakResetTime(time);
      return target ? this.regenCreditTime(time, target - raw) : this.regenIncrementTime(time, Math.min(this.capacity, 1000) - raw);
    }
    if (this.method === 'scheduled') {
      if (!enough(this.capacity)) return null;
      return this.elapsedTime(grantTimeForAmount(this.grants, this.calendarTime(time), (target || 1) - this.stock));
    }
    if (this.method === 'rolling') {
      if (!enough(this.capacity)) return null;
      let cursor = time;
      for (const end of this.releaseBoundaries(time)) {
        const now = this.rawBalance(cursor), rate = this.releaseRate(cursor);
        if (enough(now) || target === 0 && now === 0 && rate > 0) return cursor;
        if (rate > 0) {
          const crossing = cursor + (target - now) / rate;
          if (target ? crossing <= end : crossing < end) return Math.ceil(crossing);
        }
        cursor = end;
      }
      if (enough(this.rawBalance(cursor))) return cursor;
    }
    return null;
  }

  nextIncrement(time, earning) {
    switch (this.method) {
      case 'fixed': return this.elapsedTime(this.reset);
      case 'anchored': return this.anchor != null ? this.anchor + this.period : null;
      case 'scheduled': return this.elapsedTime(this.grant?.time);
      case 'break': return earning && this.stock < this.capacity ? this.breakResetTime(time) : null;
      case 'regen': {
        if (!earning || this.stock >= this.capacity) return null;
        const credit = this.minBreak && this.stock < 0 ? Math.min(1000, this.capacity) - this.stock : Math.min(1000, this.capacity - this.stock);
        return this.regenIncrementTime(time, credit);
      }
      case 'rolling':
        if (this.releaseRate(time) > 0) return time;
        return this.nextReleaseBoundary(time);
      default: return null;
    }
  }

  // The warning predictor uses the same boundaries without starting an
  // anchored period merely by displaying a forecast.
  nextRebalanceBoundary(time, counted, earning) {
    switch (this.method) {
      case 'fixed': return this.elapsedTime(this.reset);
      case 'anchored':
        return this.anchor != null ? this.anchor + this.period : counted && this.period > 0 ? time + this.period : null;
      case 'rolling':
        return first(this.nextReleaseBoundary(time), counted && this.period > 0 ? time + this.period : null);
      case 'scheduled': return this.elapsedTime(this.grant?.time);
      case 'break':
      case 'regen':
        if (!counted && earning && this.stock < this.capacity) {
          const threshold = this.breakResetTime(time);
          if (threshold != null || this.method === 'break') return threshold;
          return this.timeForBalance(time, this.stock <= 0 ? 0 : this.capacity, earning);
        }
        break;
    }
    return null;
  }

  depletionTime(time, counted) {
    const rate = Number(counted) - (this.method === 'rolling' ? this.releaseRate(time) : 0);
    const raw = this.rawBalance(time);
    if (rate > 0 && raw > 0) return time + Math.ceil(raw / rate);
    if (this.method === 'rolling' && counted && raw === 0 && rate === 0) {
      // A zero balance can remain usable while old use returns at the same
      // rate. If that earlier interval ends before our current interval,
      // release stops and the page blocks at that boundary.
      const past = time - this.period;
      const interval = this.use.find(([start, end]) => start <= past && past < end);
      if (interval && interval[1] < time) return interval[1] + this.period;
    }
    return null;
  }

  // Called at each piecewise-constant activity interval before advancing time.
  nextBoundary(time, counted, earning) {
    if (this.method === 'anchored' && counted && this.anchor == null && this.period > 0) this.anchor = time;
    return first(this.nextRebalanceBoundary(time, counted, earning), this.depletionTime(time, counted));
  }

  advanceRecovery(duration) {
    const wait = this.breakWait();
    const elapsed = this.breakElapsed;
    this.breakElapsed += Math.min(wait, duration);
    if (duration < wait || this.stock === this.capacity) return;
    const available = Math.max(0, this.stock);
    if (this.method === 'break') {
      // Only the threshold crossing resets this allowance; continuing the
      // same break cannot reset a balance discarded after it was restored.
      if (!wait) return;
      this.stock = this.capacity;
    } else {
      const credited = !wait ? duration : this.delayedRecovery ? duration - wait : duration + elapsed;
      this.stock = Math.min(this.capacity, this.stock + credited * this.earnRate);
    }
    // Paying down over-cap debit isn't credit the user can spend.
    this.breakEarned += Math.max(0, this.stock) - available;
    if (this.stock === this.capacity) this.seedNote = null;
  }

  advance(time, duration, counted, earning) {
    if (this.recoversAway) {
      if (!counted && earning) this.advanceRecovery(duration);
      else this.resetBreak();
    }
    if (counted) {
      if (this.method === 'rolling') this.record(time, time + duration);
      else if (this.recoversAway || this.method === 'scheduled') this.stock = Math.min(this.stock, Math.max(0, this.stock - duration));
      else {
        this.spent += duration * Number(counted);
        if (this.method === 'fixed' && this.rule.legacyPeriod) {
          this.legacyTrackedCarry = Math.max(0, this.capacity - this.spent);
          this.legacyRolloverEnd = this.legacyStart + this.period;
        }
      }
    }
  }

  replenish(time) {
    const events = [];
    const wall = this.calendarTime(time);
    if (this.method === 'fixed' && this.reset != null && wall >= this.reset) {
      if (this.rule.legacyPeriod) {
        if (this.rebaseLegacy(wall)) events.push('fixed reset');
      } else {
        this.refillFixed();
        this.reset = nextFixedReset(this.rule, wall);
        events.push('fixed reset');
      }
    }
    if (this.method === 'anchored' && this.anchor != null && time >= this.anchor + this.period) {
      this.anchor = null;
      this.spent = 0;
      this.seedNote = null;
      events.push('first-use period expired');
    }
    if (this.method === 'rolling') {
      if (this.heldUntil != null && this.heldUntil <= time) {
        this.held = 0;
        this.heldUntil = null;
        this.seedNote = null;
        events.push('seed debit released');
      }
      let discarded = 0;
      while (discarded < this.discarded.length && this.discarded[discarded].until <= time) discarded++;
      if (discarded) this.discarded.splice(0,discarded);
      const horizon = time - this.period;
      let expired = 0;
      while (expired < this.use.length && this.use[expired][1] <= horizon) expired++;
      if (expired) this.use.splice(0, expired);
      if (this.use.length && this.use[0][0] < horizon) this.use[0][0] = horizon;
    }
    if (this.method === 'scheduled' && this.grant && wall >= this.grant.time) {
      this.stock = Math.min(this.capacity, this.stock + this.grant.amount);
      events.push(`grant ${this.grant.amount / MINUTE} min`);
      this.grant = nextGrant(this.grants, wall);
    }
    return events;
  }

  // With no spend or gate/schedule observations to emit, skip the unobserved
  // intermediate boundaries. One unused fixed period fills rollover; all
  // scheduled grants in (time,target] sum before the capacity clamp.
  advanceIdle(time, target, earning) {
    if (this.method === 'fixed' || this.method === 'scheduled') this.advanceCalendar(this.calendarTime(time), this.calendarTime(target));
    else {
      this.advance(time, target - time, false, earning);
      this.replenish(target);
    }
  }

  advanceCalendar(time, target) {
    if (this.method === 'fixed' && this.reset != null && this.reset <= target) {
      if (this.rule.legacyPeriod) {
        this.rebaseLegacy(target);
        return;
      }
      const following = this.rule.rollover ? nextFixedReset(this.rule, this.reset) : null;
      this.refillFixed(following != null && following <= target);
      this.reset = nextFixedReset(this.rule, target);
    } else if (this.method === 'scheduled') {
      if (this.grant && this.grant.time <= target) {
        this.stock = Math.min(this.capacity, this.stock + grantAmountBetween(this.grants, time, target));
        this.grant = nextGrant(this.grants, target);
      }
    }
  }

  recoverySnapshot(earning) {
    let atMinimum = this.stock;
    if (this.breakWait() > 0) {
      if (this.method === 'break') atMinimum = this.capacity;
      else if (!this.delayedRecovery) atMinimum += this.minBreak * this.earnRate;
    }
    return {
      earning, minimumSeconds: this.minBreak / 1000, elapsedSeconds: this.breakElapsed / 1000,
      earnedSeconds: this.breakEarned / 1000,
      atMinimum: Math.max(0, Math.min(this.capacity, atMinimum)) / MINUTE,
      ...(this.method === 'regen' && {earn: Number(this.rule.earn), away: Number(this.rule.away)}),
      delayed: this.delayedRecovery,
      awayBasis: this.rule.awayBasis === 'inactive' ? 'inactive' : 'left',
    };
  }

  snapshot(time, active, earning) {
    const spent = this.spentAt(time);
    const assumedDebitUntil = this.method === 'rolling' ? this.heldUntil
      : this.method === 'anchored' && this.seedNote && this.anchor != null ? this.anchor + this.period : null;
    return {
      id: this.rule.id, name: this.rule.name, method: this.method, enabled: this.rule.enabled, active,
      spent: spent / MINUTE, balance: this.balance(time) / MINUTE,
      capacity: this.capacity / MINUTE,
      ...(this.recoversAway && {recovery: this.recoverySnapshot(earning)}),
      ...(this.method === 'fixed' && this.rule.legacyPeriod ? {carry: this.rule.rollover ? this.carry / MINUTE : 0} : {}),
      members: [...this.rule.members], seedNote: this.seedNote,
      ...(assumedDebitUntil > time ? {assumedDebitUntil: this.wallTime(assumedDebitUntil)} : {}),
      nextTime: this.wallTime(this.nextIncrement(time, earning)), nextFiveTime: this.wallTime(this.timeForBalance(time, 5 * MINUTE, earning)),
      nextFullTime: this.wallTime(this.timeForBalance(time, this.capacity, earning)),
      nextGrant: this.grant ? {time: this.grant.time, amount: this.grant.amount / MINUTE, balance: Math.min(this.capacity, this.stock + this.grant.amount) / MINUTE} : null,
    };
  }
}
