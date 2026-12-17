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
const earnedSeconds = engine => ledger(engine).budgets[0].recovery.earnedSeconds;

const youtube = config([budget('short'), budget('daily', {amount: 180, period: 1440}), entry, repeat]);

test('D8: incremental browser engine matches the complete canonical replay at each observation', () => {
  const actions = [open(), action('click'), {type: 'advance', seconds: 60}, {type: 'advance', seconds: 480}, action('activity', {audio: false}), {type: 'advance', seconds: 600}, action('activity', {audio: true, focused: false}), {type: 'advance', seconds: 900}, {type: 'advance', seconds: 300}, action('click'), {type: 'advance', seconds: 60}, {type: 'advance', seconds: 900}, action('click'), {type: 'advance', seconds: 60}, {type: 'advance', seconds: 120}];
  const engine = createEngine(youtube, {start});
  const rows = new Map([
    [2, ['allowed', 40, 180]], [3, ['allowed', 32, 172]], [5, ['allowed', 32, 172]],
    [7, ['click', 17, 157]], [8, ['click', 17, 157]], [10, ['allowed', 17, 157]],
    [11, ['click', 2, 142]], [13, ['allowed', 2, 142]], [14, ['blocked', 0, 140]],
  ]);
  for (let i = 0; i < actions.length; i++) {
    engine.apply(actions[i]);
    assert.deepEqual(engine.snapshot(), simulate(youtube, {start, actions: actions.slice(0, i + 1)}).sites);
    if (rows.has(i)) assert.deepEqual([ledger(engine).state, balance(engine, 'short'), balance(engine, 'daily')], rows.get(i));
  }
  assert.deepEqual([ledger(engine).state, balance(engine, 'short'), balance(engine, 'daily')], ['blocked', 0, 140]);
});

test('partial repeats reset only after one uninterrupted break, without refunding other limits', () => {
  const engine = createEngine(config([budget('daily'), {...repeat, waitSeconds: 60}]), {start});
  engine.apply(open());
  advance(engine, 14);
  const pause = () => engine.apply(action('activity', {audio: false}));
  const resume = () => engine.apply(action('activity', {audio: true}));
  pause();
  engine.advanceTo(engine.time + 59_999);
  resume();
  pause();
  engine.advanceTo(engine.time + 59_999);
  assert.equal(ledger(engine).repeats[0].countedMinutes, 14);
  engine.advanceTo(engine.time + 1);
  assert.equal(ledger(engine).repeats[0].countedMinutes, 0);
  resume();
  advance(engine, 1);
  assert.equal(ledger(engine).state, 'allowed');
  assert.equal(ledger(engine).repeats[0].countedMinutes, 1);
  assert.equal(balance(engine, 'daily'), 25);
  advance(engine, 14);
  assert.equal(ledger(engine).gate, 'repeat');
  engine.apply(action('close'));
  advance(engine, 5);
  engine.apply(open());
  assert.equal(ledger(engine).gate, 'repeat');
});

test('each repeat follows its own break minimum, counting basis and cumulative option', () => {
  const c = config([
    {...repeat, waitSeconds: 60, resetAfterSeconds: 20},
    {...repeat, id: 'cumulative', name: 'Cumulative', waitSeconds: 60, resetAfterSeconds: 0},
    {...repeat, id: 'focus', waitSeconds: 30, basis: 'focused'},
  ]);
  let engine = createEngine(c, {start});
  const counts = () => ledger(engine).repeats.map(r => r.countedMinutes * 60);
  engine.apply(open());
  advance(engine, 14);
  engine.apply(action('activity', {audio: false}));
  engine.advanceTo(engine.time + 10_000);
  engine = engine.reconfigure(c);
  engine.advanceTo(engine.time + 10_000);
  assert.deepEqual(counts(), [0, 840, 860]);
  engine.apply(action('close'));
  advance(engine, 5);
  assert.deepEqual(counts(), [0, 840, 0]);
  engine.apply(open());
  advance(engine, 1);
  assert.equal(ledger(engine).gateName, 'Cumulative');
  assert.equal(ledger(engine).repeats[1].countedMinutes, 15);
});

test('a break spans checkpoints and closed tabs, but wall corrections cannot finish it', () => {
  const c = config([{...repeat, waitSeconds: 60}]);
  let engine = createEngine(c, {start});
  engine.apply(open());
  advance(engine, 14);
  engine.apply(action('close'));
  engine.advanceTo(engine.time + 10 * minute, {elapsed: 27_000});
  const saved = persisted(engine);
  engine = createEngine(c, {checkpoint: saved, start: engine.time + 32_999});
  assert.equal(ledger(engine).repeats[0].countedMinutes, 14);
  engine.advanceTo(engine.time + 1);
  engine.apply(open());
  advance(engine, 1);
  assert.equal(ledger(engine).state, 'allowed');
  assert.equal(ledger(engine).repeats[0].countedMinutes, 1);
});

test('the default break minimum follows the active entry delay for a linked repeat', () => {
  const shorter = {...entry, id: 'shorter', seconds: 20};
  const later = {...entry, schedule: [{days, start: '12:15', end: '14:00'}]};
  const engine = createEngine(config([shorter, later, repeat]), {start});
  engine.apply(open());
  engine.apply(action('click'));
  engine.advanceTo(start + 14 * minute);
  engine.apply(action('activity', {audio: false}));
  engine.advanceTo(start + 14 * minute + 20_000);
  assert.equal(ledger(engine).repeats[0].countedMinutes, 0);
  engine.apply(action('activity', {audio: true}));
  engine.advanceTo(start + 15 * minute);
  engine.apply(action('activity', {audio: false}));
  engine.advanceTo(start + 16 * minute - 1);
  assert.equal(ledger(engine).repeats[0].countedMinutes, 40 / 60);
  engine.advanceTo(start + 16 * minute);
  assert.equal(ledger(engine).repeats[0].countedMinutes, 0);
});

test('short restart preserves repeat progress, entry waits are not breaks and a due wait survives a long exit', () => {
  let engine = createEngine(youtube, {start});
  engine.apply(open('yt', {url: 'https://yt.example/private-video', title: 'Private video title'}));
  engine.apply(action('click'));
  advance(engine, 1);
  advance(engine, 8);
  const first = persisted(engine);
  assert.doesNotMatch(JSON.stringify(first), /private-video|Private video title|https:|"tabs"/);
  engine = createEngine(youtube, {checkpoint: first, start: engine.time + 59_000});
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

test('discarding time after a full break requires another break and does not strand the allowance', () => {
  const c = config([budget('reset', {method: 'break', minBreak: 30, awayBasis: 'inactive'})]);
  const engine = createEngine(c, {start});
  engine.apply(open());
  advance(engine, 10);
  engine.apply(action('activity', {audio: false}));
  advance(engine, 30);
  assert.equal(balance(engine, 'reset'), 40);
  assert.equal(earnedSeconds(engine), 600);
  assert.equal(engine.allowanceCommand('reset', 'discard-time'), true);
  assert.equal(earnedSeconds(engine), 0);
  engine.apply(action('close'));
  advance(engine, 29);
  assert.equal(balance(engine, 'reset'), 0);
  assert.equal(earnedSeconds(engine), 0);
  advance(engine, 1);
  assert.equal(balance(engine, 'reset'), 40);
  assert.equal(earnedSeconds(engine), 2400);
});

for (const awayBasis of ['left','inactive']) test(`entry alone cannot earn ${awayBasis} credit, even after its wait auto-completes`, () => {
  const c = config([entry,budget('regen',{method:'regen',amount:2,earn:1,away:3,awayBasis})]);
  const engine = createEngine(c,{start,requireGate:true,seeds:{regen:{balance:1}}});
  engine.apply(open('yt',{gated:true,waitGate:true,audio:false}));
  engine.apply(action('click'));
  advance(engine,2);
  assert.equal(balance(engine,'regen'),1);
  assert.equal(ledger(engine).countedMinutes,0);
  engine.apply(action('close'));
  advance(engine,3);
  assert.equal(balance(engine,'regen'),2);
});

for (const awayBasis of ['left','inactive']) {
  test(`confirmed hard pages are away for all ${awayBasis} matches but a separate live tab still interrupts`, () => {
    const recovery = budget('regen',{method:'regen',amount:2,earn:1,away:2,minBreak:1,awayBasis,members:['yt','news']});
    const c = config([rule('hard','block'),recovery],
      [{...site(),blockAction:'password'},{...site('news','open'),patterns:['news.example','yt.example']}]);
    const engine = createEngine(c,{start,requireGate:true,seeds:{regen:{balance:0.5}}});
    const pages = [open('yt',{tab:1}),open('news',{tab:1,url:open().url})];
    engine.applyAll(pages);
    assert.equal(ledger(engine).budgets[0].recovery.earning,false);
    engine.applyAll(pages.map(({site,tab})=>({type:'activity',site,tab,gated:true,waitGate:true,audio:false})));
    advance(engine,0.5);
    assert.equal(ledger(engine).budgets[0].recovery.elapsedSeconds,30);
    engine.apply(open('news',{tab:2}));
    assert.equal(ledger(engine).budgets[0].recovery.earning,false);
    assert.equal(ledger(engine).budgets[0].recovery.elapsedSeconds,0);
    engine.apply(action('close',{tab:2},'news'));
    advance(engine,1);
    assert.equal(balance(engine,'regen'),1);
  });
}

test('opening onto an unconfirmed depleted gate does not erase progress or earn before delivery', () => {
  const c = config([budget('regen',{method:'regen',amount:1,earn:1,away:2,minBreak:2,awayBasis:'left'})]);
  const engine = createEngine(c,{start,requireGate:true,seeds:{regen:{spent:1}}});
  advance(engine,1);
  engine.apply(open());
  let allowance = ledger(engine).budgets[0];
  assert.equal(allowance.recovery.elapsedSeconds,60);
  assert.equal(allowance.recovery.earning,false);
  engine.apply(action('activity',{gated:true,waitGate:true,recoveryGate:true,audio:false}));
  advance(engine,1);
  allowance = ledger(engine).budgets[0];
  assert.equal(allowance.balance,1);
  assert.equal(allowance.recovery.elapsedSeconds,120);
  engine.apply(action('activity',{gated:false,waitGate:false,recoveryGate:false,audio:true}));
  advance(engine,0.5);
  assert.equal(balance(engine,'regen'),0.5);
});

test('the recovery snapshot separates earned balance from debt, preexisting time, and caps', () => {
  for (const [method, spent, delayed, atMinimum, earnedAtMinimum, earnedOneMinuteLater] of [
    ['regen',4.5,false,0,0,0], ['regen',3,false,0.5,30,60], ['regen',1,false,2,60,60],
    ['regen',1.5,true,0.5,0,30], ['break',3,false,2,120,120],
  ]) {
    const c = config([budget('refill',{method, amount:2,minBreak:3,earn:1,away:2,awayBasis:'left',
      recoveryStart:delayed?'delayed':'retroactive'})]);
    const engine = createEngine(c,{start,seeds:{refill:{spent}}});
    advance(engine,2);
    assert.deepEqual(ledger(engine).budgets[0].recovery,{
      earning:true,minimumSeconds:180,elapsedSeconds:120,earnedSeconds:0,atMinimum,
      ...(method==='regen' && {earn:1,away:2}),delayed,awayBasis:'left',
    });
    advance(engine,1);
    assert.equal(balance(engine,'refill'),atMinimum);
    assert.equal(earnedSeconds(engine),earnedAtMinimum);
    advance(engine,1);
    assert.equal(earnedSeconds(engine),earnedOneMinuteLater);
  }
});

test('continuous recovery tracks fractional credit after navigation and resets on an instant pool interruption', () => {
  const c = config([budget('regen', {method: 'regen', amount: 2, earn: 1, away: 4, members: ['yt', 'news']})],
    [site(), site('news')]);
  let engine = createEngine(c, {start});
  engine.apply(open());
  advance(engine, 1);
  engine.apply(action('activity', {url: 'https://outside.example', navigate: true}));
  assert.equal(earnedSeconds(engine), 0);
  engine.advanceTo(engine.time + 2000);
  assert.equal(earnedSeconds(engine), 0.5);

  engine = createEngine(c, {checkpoint: persisted(engine), start: engine.time + 2000});
  assert.equal(balance(engine, 'regen'), 61 / 60);
  assert.equal(earnedSeconds(engine), 1);

  engine.apply(open('news'));
  assert.equal(earnedSeconds(engine), 0);
  engine.apply(action('close', {}, 'news'));
  advance(engine, 4);
  assert.equal(balance(engine, 'regen'), 2);
  assert.equal(earnedSeconds(engine), 59);
});

test('capacity edits do not count as earning and eligibility edits start a new break', () => {
  const regen = budget('regen', {method: 'regen', amount: 10, earn: 1, away: 2, minBreak: 2, awayBasis: 'left'});
  let engine = createEngine(config([regen]), {start});
  engine.apply(open());
  advance(engine, 7);
  engine.apply(action('close'));
  advance(engine, 4);
  assert.equal(balance(engine, 'regen'), 5);
  assert.equal(earnedSeconds(engine), 120);

  for (const [amount, balanceAfterEdit, earnedAfterEdit] of [[15,10,120], [6,1,60], [8,3,60]]) {
    engine = engine.reconfigure(config([{...regen, amount}]));
    assert.equal(balance(engine, 'regen'), balanceAfterEdit);
    assert.equal(earnedSeconds(engine), earnedAfterEdit);
  }
  engine = engine.reconfigure(config([{...regen, amount: 8, recoveryStart: 'delayed'}]));
  assert.equal(balance(engine, 'regen'), 3);
  assert.equal(ledger(engine).budgets[0].recovery.elapsedSeconds, 0);
  assert.equal(earnedSeconds(engine), 0);
  advance(engine, 3);
  assert.equal(balance(engine, 'regen'), 3.5);
  assert.equal(earnedSeconds(engine), 30);
});

test('restoring recovery without saved earning preserves qualification but does not invent credit', () => {
  const c = config([budget('regen', {method: 'regen', earn: 1, away: 2, minBreak: 2})]);
  const engine = createEngine(c, {start, seeds: {regen: {spent: 5}}});
  advance(engine, 3);
  const checkpoint = persisted(engine);
  delete checkpoint.budgets.regen.recovery.earned;
  const restored = createEngine(c, {checkpoint, start: engine.time});
  assert.equal(balance(restored, 'regen'), 36.5);
  assert.equal(ledger(restored).budgets[0].recovery.elapsedSeconds, 120);
  assert.equal(earnedSeconds(restored), 0);
  advance(restored, 1);
  assert.equal(balance(restored, 'regen'), 37);
  assert.equal(earnedSeconds(restored), 30);
});

test('activity on any idle pool member interrupts pending regeneration without erasing banked credit', () => {
  const c = config([budget('pool', {method: 'regen', earn: 1, away: 2, awayBasis: 'inactive', minBreak: 30,
    members: ['yt', 'news']})], [site(), site('news')]);
  const engine = createEngine(c, {start});
  engine.apply(open());
  advance(engine, 40);
  engine.apply(action('activity', {audio: false}));
  advance(engine, 29);
  // Even a qualifying open/close without elapsed time interrupts the break.
  engine.apply(open('news'));
  engine.apply(action('close', {}, 'news'));
  advance(engine, 1);
  assert.equal(balance(engine, 'pool'), 0);
  advance(engine, 29);
  assert.equal(balance(engine, 'pool'), 15);
  advance(engine, 6);
  engine.apply(action('activity', {audio: true}));
  advance(engine, 3);
  assert.equal(balance(engine, 'pool'), 15);
  engine.apply(action('activity', {audio: false}));
  advance(engine, 29);
  assert.equal(balance(engine, 'pool'), 15);
  engine.apply(action('activity', {audio: true}));
  advance(engine, 1);
  assert.equal(balance(engine, 'pool'), 14);
});

test('pending retroactive recovery survives a capacity edit, civil jump, restart and seed replay', () => {
  const regen = budget('regen', {method: 'regen', earn: 1, away: 2, awayBasis: 'left', minBreak: 30});
  let engine = createEngine(config([regen]), {start});
  engine.apply(open());
  advance(engine, 28);
  engine.apply(action('close'));
  advance(engine, 20);
  engine.advanceTo(engine.time + 120 * minute, {elapsed: 0});
  const smaller = config([{...regen, name: 'Renamed', amount: 35}]);
  engine = engine.reconfigure(smaller);
  assert.equal(balance(engine, 'regen'), 7);
  assert.equal(ledger(engine).budgets[0].nextTime, engine.time + 10 * minute);
  const checkpoint = persisted(engine);
  const seedStart = start + 24 * 60 * minute;
  const seeded = createEngine(smaller, {start: seedStart, seeds: JSON.parse(JSON.stringify(engine.seeds()))});
  advance(seeded, 10);
  assert.equal(balance(seeded, 'regen'), 22);
  assert.equal(earnedSeconds(seeded), 900);
  const restored = createEngine(smaller, {checkpoint, start: engine.time + 9 * minute});
  assert.equal(balance(restored, 'regen'), 7);
  assert.equal(ledger(restored).budgets[0].nextTime, restored.time + minute);
  advance(restored, 1);
  assert.equal(balance(restored, 'regen'), 22);
  assert.equal(earnedSeconds(restored), 900);
  advance(restored, 26);
  assert.equal(balance(restored, 'regen'), 35);
  assert.equal(earnedSeconds(restored), 1680);
  assert.deepEqual(engine.checkpoint(), checkpoint);
});

test('break resets partial use only after the selected uninterrupted away interval, including idle and restore', () => {
  for (const awayBasis of ['left', 'inactive']) {
    const c = config([budget('break', {method: 'break', minBreak: 30, awayBasis})]);
    let engine = createEngine(c, {start});
    engine.apply(open());
    advance(engine, 36);
    advance(engine, 10, {idle: true});
    assert.equal(balance(engine, 'break'), 4);
    assert.equal(ledger(engine).budgets[0].nextTime, null);
    if (awayBasis === 'left') engine.apply(action('close'));
    else engine.apply(action('activity', {audio: false}));
    const threshold = engine.time + 30 * minute;
    const forecast = ledger(engine).budgets[0];
    assert.deepEqual([forecast.nextTime, forecast.nextFiveTime, forecast.nextFullTime], [threshold, threshold, threshold]);
    advance(engine, 21, {idle: true});
    engine = createEngine(c, {checkpoint: persisted(engine), start: threshold - 1});
    assert.equal(balance(engine, 'break'), 4);
    engine.advanceTo(threshold);
    assert.equal(balance(engine, 'break'), 40);
    engine.apply(open());
    advance(engine, 6);
    assert.equal(balance(engine, 'break'), 34);
  }
});

test('recovery conversion carries over-cap debit without importing a previous break', () => {
  const regen = budget('usage', {method: 'regen', earn: 1, away: 2, awayBasis: 'left', minBreak: 30});
  let engine = createEngine(config([regen]), {start});
  engine.apply(open());
  advance(engine, 35);
  engine.apply(action('close'));
  advance(engine, 20);
  const fullBreak = config([budget('usage', {method: 'break', amount: 20, minBreak: 30, awayBasis: 'left'})]);
  const {checkpoint} = convertCheckpoint(persisted(engine), fullBreak);
  engine = engine.reconfigure(fullBreak, checkpoint);
  assert.equal(ledger(engine).budgets[0].spent, 35);
  assert.equal(balance(engine, 'usage'), 0);
  const threshold = engine.time + 30 * minute;
  assert.equal(ledger(engine).budgets[0].nextTime, threshold);
  engine.advanceTo(threshold - 1);
  assert.equal(balance(engine, 'usage'), 0);
  engine.advanceTo(threshold);
  assert.equal(balance(engine, 'usage'), 20);
});

test('long restart and sleep gaps bulk-age allowances, prevent phantom spend and deduplicate grants', () => {
  const c = config([budget('fixed', {rollover: true}), budget('grant', {method: 'scheduled', amount: 45, grants: [{days, time: '10:00', amount: 20}, {days, time: '16:00', amount: 30}]}), budget('anchor', {method: 'anchored'}), {...repeat, waitSeconds: 60}]);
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
  assert.equal(ledger(engine).gate, null);
  assert.equal(ledger(engine).repeats[0].countedMinutes, 5);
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
  assert.equal(engine.checkpoint().overrideUsage.until, start + 10 * minute);
  advance(engine, 1);
  assert.deepEqual(ledger(engine).bindings.map(binding => binding.id), ['firm']);
  engine.apply(action('lockdown', {minutes: 3}));
  engine.apply(action('cancel-override'));
  assert.equal(engine.checkpoint().overrideUsage.until, null);
  assert.equal(engine.checkpoint().sites.yt.lockdownUntil, start + 4 * minute);
  assert.deepEqual(ledger(engine).bindings.map(binding => binding.id), ['lockdown', 'flex', 'firm']);
  engine.apply(action('set-lockdown',{until:start+2*minute}));
  assert.equal(engine.checkpoint().sites.yt.lockdownUntil,start+2*minute);
  assert.deepEqual(ledger(engine).bindings.map(binding => binding.id), ['lockdown', 'flex', 'firm']);
});
