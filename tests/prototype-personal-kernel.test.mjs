import test from 'node:test';
import assert from 'node:assert/strict';
import {createEngine, simulate} from '../prototype/simulation.mjs';
import {legacySiteId} from '../prototype/installed-rules.mjs';
import {migrateLegacy} from '../website/migration.mjs';

const start = new Date(2026, 11, 7, 13, 0, 30).getTime();
const allDay = [{days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00'}];
const timerId = '11111111-1111-4111-8111-111111111111';
const classicSite = legacySiteId(timerId);
const target = 'https://example.test/article';
const outside = 'https://outside.test/';
const site = (id, details = {}) => ({id, name: id, basis: 'open', patterns: ['example.test'], ...details});
const rule = (id, member, details = {}) => ({id, name: id, kind: 'block', enabled: true, members: [member], schedule: allDay, ...details});
const open = (id, url = target) => ({type: 'open', site: id, url, focused: true});
const advance = seconds => ({type: 'advance', seconds});
const replay = (config, visitSite, actions) => simulate(config, {start, visitSite, actions});
const rowAt = (run, seconds) => run.timeline.findLast(row => row.time === start + seconds * 1000);
const budget = view => view.budgets[0];
const classicOptions = fields => ({numSets: '1', timerId1: timerId, sites1: 'example.test', days1: Array(7).fill(true),
  activeBlock1: true, countFocus1: false, ...fields});
const retainedClassic = fields => ({sites: [], rules: [], legacy: {sets: [1], options: classicOptions(fields)}});

test('Preview does not regenerate inactive allowance on its own physical gate', () => {
  const config = {sites: [site('a')], rules: [rule('refill', 'a', {
    kind: 'budget', method: 'regen', amount: 1, earn: 1, away: 1, awayBasis: 'inactive',
  })]};
  const actions = [open('a'), advance(60), advance(120)];
  const run = replay(config, 'a', actions);
  for (const seconds of [60, 180]) {
    const row = rowAt(run, seconds);
    assert.equal(row.visit.state, 'blocked');
    assert.equal(budget(row.sites.a).balance, 0);
  }
  const away = replay(config, 'a', [...actions, {type: 'activity', site: 'a', url: outside}, advance(30)]);
  assert.equal(away.visit.state, 'allowed');
  assert.equal(budget(away.sites.a).balance, 0.5);
});

test('an unacknowledged live block page cannot refill the allowance mid-heartbeat', () => {
  const config = {sites: [site('a')], rules: [rule('refill', 'a', {
    kind: 'budget', method: 'regen', amount: 1, earn: 1, away: 1, awayBasis: 'inactive',
  })]};
  const live = createEngine(config, {start, requireGate: true, seeds: {refill: {balance: 0.5 / 60}}});
  live.apply(open('a'));
  live.advanceTo(start + 1000);
  assert.equal(live.snapshot().a.state, 'blocked');
  assert.equal(budget(live.snapshot().a).balance, 0);

  live.apply({...open('a', outside), type: 'activity'});
  live.advanceTo(start + 1500);
  assert.equal(budget(live.snapshot().a).balance, 0.5 / 60);
});

test('only redirects that actually leave the document allow inactive earning', () => {
  for (const [redirectUrl, expected] of [[outside, 1], [target, 0.5]]) {
    const config = {
      sites: [site('redirect', {blockAction: 'redirect', redirectUrl}), site('a')],
      rules: [rule('redirect', 'redirect'), rule('refill', 'a', {
        kind: 'budget', method: 'regen', amount: 1, earn: 1, away: 1, awayBasis: 'inactive',
      })],
    };
    const live = createEngine(config, {start, requireGate: true, seeds: {refill: {balance: 0.5}}});
    live.applyAll(config.sites.map(({id}) => ({...open(id), tab: 1})));
    live.advanceTo(start + 30_000);
    assert.equal(budget(live.snapshot().a).balance, expected);
  }
});

test('a real or virtual gate ends overlapping Classic post-load grace; a redirect does not', () => {
  const start = new Date(2026, 11, 7, 13, 0, 55).getTime();
  for (const blockAction of ['block', 'redirect']) {
    const config = retainedClassic({times1: '0000-2400', waitSecs1: '30'});
    config.sites.push(site('hard', {blockAction, redirectUrl: outside}));
    config.rules.push(rule('hours', 'hard', {schedule: [{days: [1], start: '13:00', end: '13:01'}]}));
    const expected = blockAction === 'block' ? 'blocked' : 'allowed';

    const live = createEngine(config, {start, requireGate: true});
    const observations = [classicSite, 'hard'].map(id => ({...open(id), tab: 1, loadedTime: start}));
    live.applyAll(observations);
    assert.equal(live.snapshot()[classicSite].state, 'allowed');
    if (blockAction === 'block') live.applyAll(observations.map(action => ({
      ...action, type: 'activity', gated: true, waitGate: true,
    })));
    else live.applyAll(observations.map(action => ({...action, type: 'activity', url: outside})));
    live.advanceTo(start + 5000);
    assert.equal(live.snapshot().hard.state, 'allowed');
    assert.equal(live.snapshot()[classicSite].state, expected);

    const preview = simulate(config, {start, visitSite: 'hard',
      actions: [open('hard'), advance(5), advance(1), open('hard'), advance(1)]});
    const nativeRelease = preview.timeline.findLast(row => row.time === start + 5000);
    assert.equal(nativeRelease.visit.state, expected);
    assert.equal(nativeRelease.sites[classicSite].state, expected);
    assert.equal(preview.visit.state, 'allowed');
  }
});

const overlappingWait = details => ({
  sites: [site('hard', details), site('entry')],
  rules: [rule('hours', 'hard', {schedule: [{days: [1], start: '13:00', end: '13:01'}]}),
    rule('delay', 'entry', {kind: 'entry', seconds: 10, autoStart: true, autoContinue: true})],
});

test('an overlapping automatic entry wait finishes under a physical hard gate', () => {
  const config = overlappingWait();
  const live = createEngine(config, {start, requireGate: true});
  live.applyAll(config.sites.map(({id}) => ({...open(id), tab: 1, gated: true, waitGate: true})));
  live.advanceTo(start + 10_000);
  assert.equal(live.snapshot().entry.state, 'allowed');

  const run = replay(config, 'hard', [open('hard'), advance(10), advance(20)]);
  assert.equal(rowAt(run, 0).sites.entry.state, 'waiting');
  assert.equal(rowAt(run, 10).visit.state, 'blocked');
  assert.equal(rowAt(run, 10).sites.entry.state, 'allowed');
  assert.equal(run.visit.state, 'allowed');
});

test('an offsite redirect is not a physical gate for an overlapping automatic entry wait', () => {
  const config = overlappingWait({blockAction: 'redirect', redirectUrl: outside});
  const run = replay(config, 'hard', [open('hard'), advance(20), advance(10), advance(10)]);
  const redirected = rowAt(run, 20).sites.entry;
  assert.equal(redirected.state, 'click');
  assert.equal(redirected.waitReady, false);
  assert.equal(redirected.waitSeconds, 10);
  assert.equal(rowAt(run, 30).visit.state, 'waiting');
  assert.equal(rowAt(run, 30).visit.waitSeconds, 10);
  assert.equal(run.visit.state, 'allowed');
});

test('a password admits only hard rules still binding under a temporary override', () => {
  const verifier = 'pbkdf2-sha256:600000:' + '0'.repeat(32) + ':' + '1'.repeat(64);
  for (const allowPassword of [false, true]) {
    const config = {sites: [site('a', {blockAction: 'password', blockPassword: verifier})], rules: [
      rule('override-rule', 'a', {allowOverride: true, allowPassword}),
      rule('password-rule', 'a', {allowPassword: true}),
    ]};
    const run = replay(config, 'a', [open('a'), {type: 'override', site: 'a', minutes: 1},
      {type: 'password', site: 'a', proofs: [verifier]}, advance(60)]);
    assert.equal(run.timeline[1].sites.a.passwordAvailable, allowPassword);
    assert.deepEqual(run.timeline[2].visit.passwordSites, ['a']);
    assert.equal(rowAt(run, 0).visit.state, 'allowed');
    assert.equal(rowAt(run, 0).sites.a.passwordGranted, true);
    assert.equal(run.visit.state, 'blocked');
    assert.deepEqual(run.sites.a.bindings.map(binding => binding.id), ['override-rule']);
    assert.equal(run.sites.a.passwordAvailable, allowPassword);
  }
});

test('a disabled converted Classic hourly allowance still debits; a disabled authored rule does not', () => {
  const config = migrateLegacy(classicOptions({disable1: true, limitMins1: '1', limitPeriod1: '3600'}), {source: 'profile', now: start}).config;
  const [converted] = config.rules;
  const member = converted.members[0];
  config.sites.push(site('authored', {patterns: ['outside.test']}));
  config.rules.push(rule('authored-budget', 'authored', {enabled: false, kind: 'budget', method: 'fixed', period: 60, amount: 1}));
  const engine = createEngine(config, {start});
  engine.apply(open(member));
  engine.apply(open('authored', outside));
  engine.advanceTo(start + 90_000);
  const views = engine.snapshot();
  assert.equal(views[member].state, 'allowed');
  assert.equal(budget(views[member]).spent, 1.5);
  assert.equal(budget(views.authored).spent, 0);
  const enabled = engine.reconfigure({...config, rules: [{...converted, enabled: true}, config.rules[1]]});
  assert.equal(enabled.snapshot()[member].state, 'blocked');
});

test('Preview advances continuous Classic use, while an oversized sampled gap still does not count', () => {
  const config = retainedClassic({limitMins1: '2', limitPeriod1: '3600', ignoreJumpSecs: '5'});
  const oneStep = replay(config, classicSite, [open(classicSite), advance(60)]).sites[classicSite];
  const sampledSteps = replay(config, classicSite, [open(classicSite), ...Array.from({length: 60}, () => advance(1))]).sites[classicSite];
  assert.equal(budget(oneStep).spent, 1);
  assert.equal(budget(oneStep).spent, budget(sampledSteps).spent);
  assert.equal(oneStep.statistics.total, 60_000);
  assert.equal(oneStep.statistics.total, sampledSteps.statistics.total);

  const engine = createEngine(config, {start});
  engine.apply(open(classicSite));
  engine.advanceTo(start + 60_000);
  assert.equal(budget(engine.snapshot()[classicSite]).spent, 0);
  assert.equal(engine.snapshot()[classicSite].statistics.total, 0);
  engine.advanceTo(start + 61_000);
  assert.equal(engine.snapshot()[classicSite].statistics.total, 1000);
});

test('override request, set and cancel are global from either native or Classic selection', () => {
  const config = retainedClassic({times1: '0000-2400', allowOverride1: true});
  config.sites.push(site('native', {patterns: ['outside.test']}));
  config.rules.push(rule('native-rule', 'native', {allowOverride: true}));
  const states = engine => [engine.snapshot().native.state, engine.snapshot()[classicSite].state];
  for (const [selected, other] of [['native', classicSite], [classicSite, 'native']]) {
    const engine = createEngine(config, {start});
    engine.apply(open(classicSite));
    engine.apply(open('native', outside));
    assert.deepEqual(states(engine), ['blocked', 'blocked']);
    engine.apply({type: 'override', site: selected, minutes: 1});
    assert.deepEqual(states(engine), ['allowed', 'allowed']);
    engine.apply({type: 'cancel-override', site: other});
    assert.deepEqual(states(engine), ['blocked', 'blocked']);
    engine.apply({type: 'set-override', site: selected, until: start + 30_000});
    assert.deepEqual(states(engine), ['allowed', 'allowed']);
    engine.advanceTo(start + 30_000);
    assert.deepEqual(states(engine), ['blocked', 'blocked']);
  }
});
