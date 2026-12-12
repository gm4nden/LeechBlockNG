import test from 'node:test';
import assert from 'node:assert/strict';
import {createEngine, simulate} from '../prototype/simulation.mjs';

// Isolated node:test file; all fixtures use a controlled local timezone.
process.env.TZ = 'America/New_York';
const allDay = [{days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00'}];
const site = {id: 'yt', name: 'YouTube', basis: 'audio', patterns: ['youtube.com'], exceptions: []};
const rule = (kind, details) => ({id: 'rule', name: 'Rule', enabled: true, kind, members: ['yt'], schedule: allDay, ...details});
const run = (r, start, actions, seeds) => simulate({sites: [site], rules: [r]}, {start, actions, seeds});
const open = {type: 'open', site: 'yt', audio: true, focused: true};
const advance = minutes => ({type: 'advance', seconds: minutes * 60});
const fixed = period => rule('budget', {method: 'fixed', amount: 40, period});
const scheduled = time => rule('budget', {method: 'scheduled', amount: 45, grants: [{days: [0], time, amount: 20}]});
const time = text => new Date(text).getTime();

test('S5: calendar days contain 23 or 25 elapsed hours across DST', () => {
  for (const [date, following, hours, offset] of [
    ['2026-03-08', '2026-03-09', 23, '-04:00'],
    ['2026-11-01', '2026-11-02', 25, '-05:00'],
  ]) {
    const result = run(fixed(1440), `${date}T00:00`, [open, advance(hours * 60 - 1), advance(1)], {rule: {spent: 40}});
    const before = result.timeline.find(e => e.time === result.end - 60_000);
    assert.equal(before.sites.yt.state, 'blocked');
    assert.equal(before.sites.yt.nextTime, time(`${following}T00:00${offset}`));
    assert.equal(result.sites.yt.state, 'allowed');
    assert.equal(result.sites.yt.budgets[0].balance, 40);
  }
});

test('S5: skipped grant time credits at first valid instant, repeated time once', () => {
  const spring = run(scheduled('02:30'), '2026-03-08T01:59:59-05:00', [advance(1 / 60)]);
  assert.equal(spring.end, time('2026-03-08T03:00:00-04:00'));
  assert.equal(spring.sites.yt.budgets[0].balance, 20);
  assert.equal(spring.sites.yt.budgets[0].nextGrant.time, time('2026-03-15T02:30-04:00'));
  const fall = run(scheduled('01:30'), '2026-11-01T01:29-04:00', [advance(1), advance(60)]);
  assert.equal(fall.end, time('2026-11-01T01:30-05:00'));
  assert.equal(fall.sites.yt.budgets[0].balance, 20);
  assert.equal(fall.sites.yt.budgets[0].nextGrant.time, time('2026-11-08T01:30-05:00'));
});

test('S2/S5: wall-clock schedule reevaluates in both repeated hours', () => {
  const block = rule('block', {schedule: [{days: [0], start: '01:30', end: '02:30'}]});
  const result = run(block, '2026-11-01T01:29-04:00', [open, advance(1), advance(30), advance(30), advance(60)]);
  const state = date => result.timeline.filter(e => e.time === time(date)).at(-1).sites.yt.state;
  assert.equal(state('2026-11-01T01:30-04:00'), 'blocked');
  assert.equal(state('2026-11-01T01:00-05:00'), 'allowed');
  assert.equal(state('2026-11-01T01:30-05:00'), 'blocked');
  assert.equal(state('2026-11-01T02:30-05:00'), 'allowed');
});

test('S3: calendar-week limit resets Sunday local midnight', () => {
  const result = run(fixed(10080), '2026-12-12T23:59', [open, advance(1)], {rule: {spent: 40}});
  assert.equal(result.timeline[1].sites.yt.nextTime, time('2026-12-13T00:00-05:00'));
  assert.equal(result.sites.yt.state, 'allowed');
  assert.equal(result.sites.yt.budgets[0].balance, 40);
});

for (const [direction, from, to] of [
  ['eastward', 'America/Chicago', 'America/New_York'],
  ['westward', 'America/New_York', 'America/Chicago'],
]) test(`restoring ${direction} ages a pending local reset only once`, () => {
  const previousTZ = process.env.TZ;
  try {
    const daily = {...fixed(1440), amount: 30, rollover: true};
    const weekly = {...daily, id: 'week', period: 10080};
    const cfg = {sites: [site], rules: [daily, weekly]};
    process.env.TZ = from;
    const engine = createEngine(cfg, {start: time('2026-12-12T23:00')});
    engine.apply(open);
    const savedAt = time('2026-12-12T23:30');
    engine.advanceTo(savedAt);
    assert.equal(engine.snapshot().yt.state, 'blocked');
    const checkpoint = engine.checkpoint();

    process.env.TZ = to;
    const restore = start => {
      const restored = createEngine(cfg, {checkpoint, start});
      restored.apply(open);
      return restored.snapshot().yt;
    };
    assert.equal(restore(savedAt - 15 * 60_000).state, 'blocked');
    const morning = restore(time('2026-12-13T09:00'));
    assert.equal(morning.state, 'allowed');
    assert.deepEqual(morning.budgets.map(({balance, nextTime}) => [balance, nextTime]), [
      [30, time('2026-12-14T00:00')],
      [30, time('2026-12-20T00:00')],
    ]);
    const followingDay = restore(time('2026-12-14T09:00'));
    assert.deepEqual(followingDay.budgets.map(({balance}) => balance), [60, 30]);
  } finally {
    process.env.TZ = previousTZ;
  }
});
