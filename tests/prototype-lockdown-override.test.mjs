import test from 'node:test';
import assert from 'node:assert/strict';
import {compileInstalledRules} from '../prototype/installed-rules.mjs';
import {createEngine, simulate} from '../prototype/simulation.mjs';

const start = new Date(2026, 11, 7, 13).getTime();
const at = minutes => start + minutes * 60_000;
const site = id => ({id, name: id, patterns: [`${id}.example`], exceptions: [], basis: 'open'});
const rule = (id, options = {}) => ({id, name: id, kind: 'block', enabled: true, members: ['a'], schedule: [], ...options});
const open = (id, url = `https://${id}.example/`) => ({type: 'open', site: id, url});
const lockdown = (id, minutes) => ({type: 'lockdown', site: id, minutes});
const override = minutes => ({type: 'override', minutes});
const lock = bindings => bindings.find(binding => binding.kind === 'lockdown');

test('only opted-in rules permit temporary override of their own lockdown', () => {
  for (const [options, waived] of [
    [{allowOverride: true}, true],
    [{allowOverride: true, allowOverLock: true}, true],
    [{allowOverride: true, allowOverLock: false}, false],
    [{allowOverLock: true}, false],
  ]) {
    const engine = createEngine({sites: [site('a')], rules: [rule('owner', options)]}, {
      start, seeds: {owner: {lockdownUntil: at(8)}},
    });
    engine.apply(open('a'));
    assert.equal(engine.snapshot().a.state, 'blocked');
    engine.setOverride(at(4));
    const view = engine.snapshot().a;
    assert.equal(view.state, waived ? 'allowed' : 'blocked');
    assert.equal(view.overrideApplied, waived);
    assert.equal(lock(view.bindings)?.nextTime, waived ? undefined : at(8));
    assert.equal(lock(view.protectionBindings)?.nextTime, at(8));
    assert.equal(engine.protectsSettings('owner'), true);
    assert.equal(engine.nextAccessTime(['a']), waived ? start : at(8));
  }
});

test('a shorter firm lockdown blocks only its members and the shared lockdown resumes after restart', () => {
  const config = {sites: ['a', 'b', 'c'].map(site), rules: [
    rule('shared', {members: ['a', 'b'], allowOverride: true}),
    rule('firm', {allowOverride: true, allowOverLock: false}),
  ]};
  let engine = createEngine(config, {start});
  engine.setLockdowns(['shared'], at(8));
  engine.setLockdowns(['firm'], at(2));
  engine.applyAll(['a', 'b', 'c'].map(id => open(id)));
  assert.deepEqual(Object.values(engine.snapshot()).map(view => view.state), ['blocked', 'blocked', 'allowed']);
  engine.setOverride(at(5));
  const current = engine.snapshot();
  assert.deepEqual(Object.values(current).map(view => view.state), ['blocked', 'allowed', 'allowed']);
  assert.equal(lock(current.a.bindings)?.nextTime, at(2));
  assert.equal(lock(current.a.protectionBindings)?.nextTime, at(8));
  assert.equal(engine.nextAccessTime(['a', 'b']), at(2));
  engine.advanceTo(at(4));
  assert.equal(engine.snapshot().a.countedMinutes, 2);

  engine = createEngine(config, {start: at(4), checkpoint: JSON.parse(JSON.stringify(engine.checkpoint()))});
  engine.applyAll([open('a'), open('b')]);
  assert.deepEqual([engine.snapshot().a.state, engine.snapshot().b.state], ['allowed', 'allowed']);
  engine.advanceTo(at(5));
  assert.deepEqual([engine.snapshot().a.state, engine.snapshot().b.state], ['blocked', 'blocked']);
  assert.equal(engine.nextAccessTime(['a', 'b']), at(8));
  engine.advanceTo(at(8));
  assert.deepEqual([engine.snapshot().a.state, engine.snapshot().b.state], ['allowed', 'allowed']);
  assert.equal(engine.protectsSettings('shared'), false);
});

test('Preview applies and cancels shared rule lockdown without waiving a member’s local timer', () => {
  const config = {sites: [site('a'), site('b')], rules: [rule('shared', {members: ['a', 'b'], allowOverride: true})]};
  const engine = createEngine(config, {start});
  engine.apply(lockdown('b', 9));
  const result = simulate(config, {start, visitSite: 'a', checkpoint: engine.checkpoint(), actions: [
    open('a'), lockdown('a', 6), override(4), open('b'), open('a'),
    {type: 'advance', seconds: 240}, open('b'), {type: 'cancel-lockdown', site: 'a'},
  ]});
  const locked = result.timeline.find(row => row.label.includes('lockdown for 6 min'));
  assert.equal(locked.visit.nextTime, at(6));
  const granted = result.timeline.findIndex(row => row.notice?.includes('Temporary override for'));
  assert.equal(result.timeline[granted].visit.state, 'allowed');
  assert.equal(lock(result.timeline[granted].sites.a.protectionBindings)?.nextTime, at(6));
  assert.equal(result.timeline[granted + 1].visit.state, 'blocked');
  assert.equal(result.timeline[granted + 1].visit.nextTime, at(9));
  const relocked = result.timeline.find(row => row.label === 'Advance 4 min');
  assert.equal(relocked.visit.state, 'blocked');
  assert.equal(relocked.visit.nextTime, at(6));
  assert.equal(result.sites.a.lockdownUntil, null);
  assert.equal(result.visit.state, 'blocked');
  assert.equal(result.visit.nextTime, at(9));
});

test('password admission can finish opening an overridden lockdown but cannot prevent re-lock', () => {
  const credential = 'proof';
  const config = {sites: [{...site('a'), blockAction: 'password', blockPassword: credential}], rules: [
    rule('owner', {allowOverride: true}),
    rule('password', {allowPassword: true, schedule: [{days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00'}]}),
  ]};
  const engine = createEngine(config, {start});
  engine.apply(open('a'));
  engine.setLockdowns(['owner'], at(8));
  assert.equal(engine.snapshot().a.passwordAvailable, false);
  engine.setOverride(at(4));
  assert.equal(engine.snapshot().a.passwordAvailable, true);
  engine.apply({type: 'password', site: 'a', proofs: [credential]});
  assert.equal(engine.snapshot().a.state, 'allowed');
  engine.advanceTo(at(4));
  assert.equal(engine.snapshot().a.state, 'blocked');
  assert.equal(engine.nextAccessTime(['a']), at(8));
});

test('a mixed Classic and native forecast opens only if the earlier gate ends before re-lock', () => {
  for (const [classicEnd, expected] of [['13:02', at(2)], ['13:04', at(8)]]) {
    const config = compileInstalledRules({sites: [site('a')], rules: [rule('native', {allowOverride: true})],
      legacy: {sets: [1], options: {numSets: '1', timerId1: '88888888-8888-4888-8888-000000000001',
        sites1: 'a.example', activeBlock1: true, days1: Array(7).fill(true), times1: `1300-${classicEnd.replace(':', '')}`}},
    });
    const ids = config.sites.map(({id}) => id);
    const engine = createEngine(config, {start, requireGate: true});
    engine.setLockdowns(['native'], at(8));
    engine.setOverride(at(3));
    engine.applyAll(ids.map(id => ({...open(id, 'https://a.example/'), tab: 1, gated: true})));
    assert.equal(engine.snapshot().a.state, 'allowed');
    assert.equal(engine.nextAccessTime(ids, {tabId: 1}), expected);
  }
});
