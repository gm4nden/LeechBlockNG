import test from 'node:test';
import assert from 'node:assert/strict';
import {createEngine, convertCheckpoint, simulate} from '../prototype/simulation.mjs';

// This file is isolated by node:test; fix the civil clock for restart and DST fixtures.
process.env.TZ = 'America/New_York';
const minute = 60_000;
const days = [0, 1, 2, 3, 4, 5, 6];
const schedule = [{days, start: '00:00', end: '24:00'}];
const time = text => new Date(text).getTime();
const start = time('2026-12-07T12:00:00');
const site = (id = 'yt', basis = 'audio') => ({id, name: id, basis, patterns: [`${id}.example`], exceptions: []});
const rule = (id, kind, options = {}) => ({id, name: id, kind, members: ['yt'], enabled: true, schedule, ...options});
const budget = (id, options = {}) => rule(id, 'budget', {method: 'fixed', amount: 40, period: 120, ...options});
const entry = rule('entry', 'entry', {seconds: 60, autoStart: false, autoContinue: true});
const repeat = rule('repeat', 'repeat', {interval: 15, waitSeconds: null, autoStart: false, autoContinue: true});
const config = (rules, sites = [site()]) => ({rules, sites});
const open = (site = 'yt', options = {}) => ({type: 'open', site, audio: true, focused: true, url: `https://${site}.example/watch`, ...options});
const action = (type, options = {}, site = 'yt') => ({type, site, ...options});
const advance = (engine, minutes, options) => engine.advanceTo(engine.time + minutes * minute, options);
const ledger = engine => engine.snapshot().yt;
const balance = (engine, id) => ledger(engine).budgets.find(b => b.id === id).balance;
const persisted = engine => JSON.parse(JSON.stringify(engine.checkpoint()));

const youtube = config([budget('short'), budget('daily', {amount: 180, period: 1440}), entry, repeat]);

test('D8: incremental browser engine matches the complete canonical replay at each observation', () => {
  const actions = [open(), action('click'), {type: 'advance', seconds: 60}, {type: 'advance', seconds: 480}, action('activity', {audio: false}), {type: 'advance', seconds: 600}, action('activity', {audio: true, focused: false}), {type: 'advance', seconds: 420}, {type: 'advance', seconds: 300}, action('click'), {type: 'advance', seconds: 60}, {type: 'advance', seconds: 900}, action('click'), {type: 'advance', seconds: 60}, {type: 'advance', seconds: 600}];
  const engine = createEngine(youtube, {start});
  const rows = new Map([
    [2, ['allowed', 40, 180]], [3, ['allowed', 32, 172]], [5, ['allowed', 32, 172]],
    [7, ['click', 25, 165]], [8, ['click', 25, 165]], [10, ['allowed', 25, 165]],
    [11, ['click', 10, 150]], [13, ['allowed', 10, 150]], [14, ['blocked', 0, 140]],
  ]);
  for (let i = 0; i < actions.length; i++) {
    engine.apply(actions[i]);
    assert.deepEqual(engine.snapshot(), simulate(youtube, {start, actions: actions.slice(0, i + 1)}).sites);
    if (rows.has(i)) assert.deepEqual([ledger(engine).state, balance(engine, 'short'), balance(engine, 'daily')], rows.get(i));
  }
  assert.deepEqual([ledger(engine).state, balance(engine, 'short'), balance(engine, 'daily')], ['blocked', 0, 140]);
});

test('restore retains repeat progress and obligation; opening after all tabs leave is a fresh visit', () => {
  let engine = createEngine(youtube, {start});
  engine.apply(open('yt', {url: 'https://yt.example/private-video', title: 'Private video title'}));
  engine.apply(action('click'));
  advance(engine, 1);
  advance(engine, 8);
  const first = persisted(engine);
  assert.doesNotMatch(JSON.stringify(first), /private-video|Private video title|https:|"tabs"/);
  engine = createEngine(youtube, {checkpoint: first, start: engine.time + 10 * minute});
  engine.apply(open());
  assert.equal(ledger(engine).gate, 'entry');
  engine.apply(action('click'));
  advance(engine, 1);
  advance(engine, 7);
  assert.equal(ledger(engine).gate, 'repeat');
  engine.apply(action('click'));
  advance(engine, .5);
  const pending = persisted(engine);
  engine = createEngine(youtube, {checkpoint: pending, start: engine.time + 5 * minute});
  engine.apply(open());
  assert.deepEqual([ledger(engine).gate, ledger(engine).state, ledger(engine).waitSeconds], ['repeat', 'click', 60]);
  engine.apply(action('click'));
  advance(engine, 1);
  assert.equal(ledger(engine).state, 'allowed');
  assert.equal(balance(engine, 'short'), 25);
  engine.apply(action('close'));
  engine.apply(open());
  assert.equal(ledger(engine).gate, 'entry');
});

test('config swaps retain known spend, live entry, and an already due repeat even if interval increases', () => {
  let engine = createEngine(youtube, {start});
  engine.apply(open());
  engine.apply(action('click'));
  advance(engine, 1);
  advance(engine, 10);
  const larger = config([{...youtube.rules[0], amount: 50}, youtube.rules[1], entry, repeat]);
  const old = engine;
  engine = engine.reconfigure(larger);
  assert.equal(ledger(engine).state, 'allowed');
  assert.equal(balance(engine, 'short'), 40);
  assert.equal(balance(old, 'short'), 30);
  advance(engine, 5);
  assert.equal(ledger(engine).gate, 'repeat');
  const stretched = config([larger.rules[0], larger.rules[1], entry, {...repeat, interval: 30}]);
  engine = engine.reconfigure(stretched);
  assert.equal(ledger(engine).gate, 'repeat');
  engine.apply(action('click'));
  advance(engine, .5);
  engine = engine.reconfigure(config([larger.rules[0], {...larger.rules[1], amount: 170}, entry, stretched.rules[3]]));
  assert.equal(ledger(engine).waitSeconds, 30);
  advance(engine, .5);
  assert.equal(ledger(engine).state, 'allowed');
  assert.equal(balance(engine, 'short'), 35);
  assert.equal(balance(engine, 'daily'), 155);
});

test('rolling checkpoints retain exact separated bursts, trim expired history and do not mutate source state', () => {
  const c = config([budget('roll', {method: 'rolling'})]);
  const engine = createEngine(c, {start});
  engine.apply(open());
  engine.advanceTo(start + 30_250);
  engine.apply(action('activity', {audio: false}));
  engine.advanceTo(start + 10 * minute);
  engine.apply(action('activity', {audio: true}));
  engine.advanceTo(start + 12 * minute);
  const checkpoint = persisted(engine);
  assert.deepEqual(checkpoint.budgets.roll.history, [[start, start + 30_250], [start + 10 * minute, start + 12 * minute]]);
  const restored = createEngine(c, {checkpoint, start: start + 120 * minute + 15_000});
  assert.equal(restored.checkpoint().budgets.roll.spent, 135_250);
  assert.equal(restored.checkpoint().budgets.roll.history[0][0], start + 15_000);
  restored.advanceTo(start + 130 * minute + 15_000);
  assert.equal(restored.checkpoint().budgets.roll.spent, 105_000);
  restored.advanceTo(start + 132 * minute);
  assert.equal(balance(restored, 'roll'), 40);
  assert.deepEqual(restored.checkpoint().budgets.roll.history, []);
  assert.deepEqual(engine.checkpoint(), checkpoint);
});

test('period and method edits explicitly carry a conservative debit, without fabricated timestamps', () => {
  const c = config([budget('limit')]);
  const engine = createEngine(c, {start});
  engine.apply(open());
  advance(engine, 35);
  const before = persisted(engine);
  const rolling = config([budget('limit', {method: 'rolling', amount: 30, period: 180})]);
  assert.throws(() => engine.reconfigure(rolling), /conversion required/i);
  const {checkpoint, notices} = convertCheckpoint(before, rolling);
  assert.match(notices[0], /35 min.*known consumption/);
  assert.deepEqual(checkpoint.budgets.limit.history, []);
  assert.equal(checkpoint.budgets.limit.heldUntil, engine.time + 180 * minute);
  let restored = engine.reconfigure(rolling, checkpoint);
  assert.equal(ledger(restored).state, 'blocked');
  restored = restored.reconfigure(config([{...rolling.rules[0], amount: 40}]));
  assert.equal(balance(restored, 'limit'), 5);
  const expanded = config([{...rolling.rules[0], amount: 40, period: 240}]);
  const resized = convertCheckpoint(restored.checkpoint(), expanded);
  restored = restored.reconfigure(expanded, resized.checkpoint);
  assert.equal(balance(restored, 'limit'), 5);
  assert.equal(restored.checkpoint().budgets.limit.heldUntil, engine.time + 240 * minute);
  assert.deepEqual(engine.checkpoint(), before);
});

test('shared usage is a union under rule-specific basis and atomic tab samples preserve focus wait', () => {
  const rules = [entry, budget('audio', {basis: 'audio', members: ['yt', 'reddit']}), budget('open', {basis: 'open'})];
  const c = config([{...rules[0], requireFocus: true}, ...rules.slice(1)], [site(), site('reddit', 'focused')]);
  const engine = createEngine(c, {start});
  engine.apply(open());
  engine.apply(action('click'));
  advance(engine, .5);
  engine.applyAll([action('close'), open('yt', {tab: 'second', audio: false})]);
  assert.equal(ledger(engine).waitSeconds, 30);
  advance(engine, .5);
  engine.apply(open('reddit', {focused: false}));
  advance(engine, 2);
  engine.apply(action('activity', {tab: 'second', audio: true}));
  advance(engine, 3);
  assert.equal(balance(engine, 'audio'), 35);
  assert.equal(balance(engine, 'open'), 35);
  assert.equal(ledger(engine).countedMinutes, 3);
  engine.apply(action('close', {tab: 'second'}));
  advance(engine, 1);
  assert.equal(balance(engine, 'audio'), 34);
  assert.equal(balance(engine, 'open'), 35);
});

test('a real gate does not spend after automatic wait completion or earn inactivity credit just by stopping audio', () => {
  const c = config([entry, budget('regen', {method: 'regen', amount: 2, earn: 1, away: 3, awayBasis: 'inactive'})]);
  const engine = createEngine(c, {start});
  engine.apply(open('yt', {gated: true}));
  engine.apply(action('click'));
  advance(engine, 2);
  assert.equal(balance(engine, 'regen'), 2);
  assert.equal(ledger(engine).countedMinutes, 0);
  engine.apply(action('activity', {gated: false}));
  advance(engine, 2);
  assert.equal(ledger(engine).state, 'blocked');
  engine.apply(action('activity', {gated: true, audio: false}));
  advance(engine, 6);
  assert.equal(balance(engine, 'regen'), 0);
  engine.apply(action('close'));
  advance(engine, 3);
  assert.equal(balance(engine, 'regen'), 1);
});

test('long restart and sleep gaps bulk-age allowances, prevent phantom spend and deduplicate grants', () => {
  const c = config([budget('fixed', {rollover: true}), budget('grant', {method: 'scheduled', amount: 45, grants: [{days, time: '10:00', amount: 20}, {days, time: '16:00', amount: 30}]}), budget('anchor', {method: 'anchored'}), repeat]);
  let engine = createEngine(c, {start: time('2026-12-07T10:00')});
  engine.apply(open());
  advance(engine, 10);
  assert.equal(balance(engine, 'grant'), 10);
  const before = persisted(engine);
  const later = time('2036-12-07T16:00');
  engine.advanceTo(later, {idle: true});
  assert.equal(ledger(engine).countedMinutes, 10);
  assert.equal(balance(engine, 'fixed'), 80);
  assert.equal(balance(engine, 'grant'), 45);
  assert.equal(balance(engine, 'anchor'), 40);
  const restored = createEngine(c, {checkpoint: before, start: later});
  assert.deepEqual(restored.checkpoint(), engine.checkpoint());
  const grantTime = persisted(restored);
  engine = createEngine(c, {checkpoint: grantTime, start: later});
  assert.equal(balance(engine, 'grant'), 45);
  engine.apply(open());
  advance(engine, 5);
  assert.equal(ledger(engine).gate, 'repeat');
  assert.equal(balance(engine, 'grant'), 40);
});

test('grant-time restart after partial consumption and across repeated DST hour grants only once', () => {
  const c = config([budget('grant', {method: 'scheduled', amount: 45, grants: [{days: [0], time: '01:30', amount: 20}]})]);
  const fall = time('2026-11-01T01:30-04:00');
  let engine = createEngine(c, {start: fall});
  engine.apply(open());
  advance(engine, 10);
  const checkpoint = persisted(engine);
  engine = createEngine(c, {checkpoint, start: time('2026-11-01T01:30-05:00')});
  assert.equal(balance(engine, 'grant'), 10);
  assert.equal(ledger(engine).budgets[0].nextGrant.time, time('2026-11-08T01:30-05:00'));
  const largerCap = config([{...c.rules[0], amount: 60}]);
  engine = engine.reconfigure(largerCap);
  assert.equal(balance(engine, 'grant'), 10);
  engine.advanceTo(time('2026-11-08T01:30-05:00'));
  assert.equal(balance(engine, 'grant'), 30);
});

test('focus-required wait cancels on sleep without clearing repeat obligation', () => {
  const c = config([entry, {...repeat, requireFocus: true}]);
  const engine = createEngine(c, {start});
  engine.apply(open());
  engine.apply(action('click'));
  advance(engine, 1);
  advance(engine, 15);
  engine.apply(action('click'));
  advance(engine, .5);
  advance(engine, 3, {idle: true});
  assert.deepEqual([ledger(engine).gate, ledger(engine).state, ledger(engine).waitSeconds, ledger(engine).countedMinutes], ['repeat', 'click', 60, 15]);
});

test('legacy fixed periods retain UTC sub-hour alignment and the classic DST rebase', () => {
  const timezone = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Kathmandu';
    const t = time('2026-12-07T13:20');
    const legacy = config([budget('limit', {legacyPeriod: true, amount: 15, period: 60, offset: 15})]);
    const engine = createEngine(legacy, {start: t, seeds: {limit: {spent: 15}}});
    engine.apply(open());
    assert.equal(ledger(engine).nextTime, time('2026-12-07T13:45'));
    engine.advanceTo(time('2026-12-07T13:45'));
    assert.equal(balance(engine, 'limit'), 15);
  } finally {
    process.env.TZ = timezone;
  }
  const t = time('2026-11-01T01:59:59-04:00');
  const boundary = time('2026-11-01T01:00:00-05:00');
  const daily = budget('daily', {period: 1440, amount: 40, rollover: true});
  const classic = config([{...daily, legacyPeriod: true}]);
  const seeds = {daily: {spent: 40, carry: 0, trackedCarry: 0, rolloverEnd: time('2026-11-02T00:00-04:00')}};
  let oldEngine = createEngine(classic, {start: t, seeds});
  oldEngine.apply(open());
  assert.equal(ledger(oldEngine).nextTime, boundary);
  oldEngine = createEngine(classic, {checkpoint: persisted(oldEngine), start: boundary});
  assert.equal(balance(oldEngine, 'daily'), 40);
  oldEngine.advanceTo(time('2026-11-02T00:00-05:00'));
  assert.equal(balance(oldEngine, 'daily'), 80);
  const civil = createEngine(config([daily]), {start: t, seeds});
  civil.apply(open());
  civil.advanceTo(boundary);
  assert.equal(ledger(civil).state, 'blocked');
  assert.equal(ledger(civil).nextTime, time('2026-11-02T00:00-05:00'));
});

test('classic cancellation commands clear only their own persisted field and cannot waive firm rules', () => {
  const flex = rule('flex', 'block', {allowOverride: true});
  const firm = rule('firm', 'block', {schedule: [{days, start: '12:01', end: '12:02'}]});
  const engine = createEngine(config([flex, firm]), {start});
  engine.apply(open());
  engine.apply(action('override', {minutes: 10}));
  engine.apply(action('lockdown', {minutes: 5}));
  assert.equal(ledger(engine).state, 'blocked');
  engine.apply(action('cancel-lockdown'));
  assert.equal(ledger(engine).state, 'allowed');
  assert.equal(engine.checkpoint().sites.yt.overrideUntil, start + 10 * minute);
  advance(engine, 1);
  assert.deepEqual(ledger(engine).bindings.map(binding => binding.id), ['firm']);
  engine.apply(action('lockdown', {minutes: 3}));
  engine.apply(action('cancel-override'));
  assert.equal(engine.checkpoint().sites.yt.overrideUntil, null);
  assert.equal(engine.checkpoint().sites.yt.lockdownUntil, start + 4 * minute);
  assert.deepEqual(ledger(engine).bindings.map(binding => binding.id), ['lockdown', 'flex', 'firm']);
  engine.apply(action('set-lockdown',{until:start+2*minute}));
  assert.equal(engine.checkpoint().sites.yt.lockdownUntil,start+2*minute);
  assert.deepEqual(ledger(engine).bindings.map(binding => binding.id), ['lockdown', 'flex', 'firm']);
});
