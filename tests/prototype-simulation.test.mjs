import test from 'node:test';
import assert from 'node:assert/strict';
import {simulate} from '../prototype/simulation.mjs';

const allDays = [0, 1, 2, 3, 4, 5, 6];
const allDay = [{days: allDays, start: '00:00', end: '24:00'}];
const site = (id = 'yt', basis = 'audio') => ({id, name: id, basis, patterns: [id], exceptions: []});
const rule = (id, kind, options = {}) => ({id, name: id, kind, enabled: true, members: ['yt'], schedule: allDay, ...options});
const budget = (id, options = {}) => rule(id, 'budget', {amount: 40, period: 120, method: 'fixed', ...options});
const entry = (options = {}) => rule('entry', 'entry', {seconds: 60, autoStart: false, autoContinue: true, requireFocus: false, ...options});
const repeat = (options = {}) => rule('repeat', 'repeat', {interval: 15, waitSeconds: null, autoStart: false, autoContinue: true, requireFocus: false, ...options});
const config = (rules, sites = [site()]) => ({sites, rules});
const open = (site = 'yt', options = {}) => ({type: 'open', site, focused: true, audio: true, ...options});
const close = (site = 'yt', options = {}) => ({type: 'close', site, ...options});
const click = (site = 'yt') => ({type: 'click', site});
const activity = (options, site = 'yt') => ({type: 'activity', site, ...options});
const advance = minutes => ({type: 'advance', seconds: minutes * 60});
const clock = time => new Date(`2026-12-07T${time}`).getTime();
const run = (c, actions, options = {}) => simulate(c, {start: '2026-12-07T13:10', actions, ...options});
const balance = (s, id) => s.budgets.find(b => b.id === id).balance;
const at = (r, time) => r.timeline.filter(event => event.time === clock(time)).at(-1).sites.yt;

const youtube = config([budget('short'), budget('daily', {amount: 180, period: 1440}), entry(), repeat()]);

test('D8: canonical entry, interruptions, click/idle and hard budget stop', () => {
  const r = run(youtube, [open(), click(), advance(1), advance(8), activity({audio: false}), advance(5), activity({audio: true, focused: false}), advance(15), advance(5), click(), advance(1), advance(15), click(), advance(1), advance(2)], {start: '2026-12-07T12:00'});
  const rows = [
    ['12:01', 40, 180, 'allowed'],
    ['12:14', 32, 172, 'allowed'],
    ['12:29', 17, 157, 'click'],
    ['12:34', 17, 157, 'waiting'],
    ['12:35', 17, 157, 'allowed'],
    ['12:50', 2, 142, 'waiting'],
    ['12:51', 2, 142, 'allowed'],
    ['12:53', 0, 140, 'blocked'],
  ];
  for (const [time, short, daily, state] of rows) {
    const s = at(r, time);
    assert.deepEqual([balance(s, 'short'), balance(s, 'daily'), s.state], [short, daily, state]);
  }
  assert.equal(at(r, '12:10').repeats[0].countedMinutes, 0);
  const idle = r.timeline.find(e => e.time === clock('12:34') && e.sites.yt.state === 'click');
  assert.equal(idle.sites.yt.waitSeconds, 60);
  const secondBreak = r.timeline.find(e => e.time === clock('12:50') && e.sites.yt.state === 'click');
  assert.equal(secondBreak.sites.yt.gate, 'repeat');
  assert.deepEqual(r.sites.yt.bindings.map(b => b.id), ['short']);
  assert.equal(r.sites.yt.nextTime, clock('14:00'));
});

test('U2/U3: only qualifying use; overlapping tabs and reloads do not duplicate spend or interruptions', () => {
  const s = run(youtube, [open(), click(), advance(1), advance(8), activity({audio: false}), advance(.5), activity({focused: false, audio: true}), open('yt', {tab: 'second'}), advance(5), open(), close('yt', {tab: 'second'}), advance(2)]).sites.yt;
  assert.equal(s.countedMinutes, 15);
  assert.equal(balance(s, 'short'), 25);
  assert.equal(balance(s, 'daily'), 165);
  assert.equal(s.state, 'click');
  assert.equal(s.gate, 'repeat');
});

test('U1: focused-audio requires both flags, and focused/open count silence appropriately', () => {
  const rules = [budget('focusedAudio', {members: ['fa']}), budget('focus', {members: ['f']}), budget('open', {members: ['o']})];
  const sites = [site('fa', 'focused-audio'), site('f', 'focused'), site('o', 'open')];
  const r = run(config(rules, sites), [open('fa'), open('f', {audio: false}), open('o', {focused: false, audio: false}), advance(2), activity({focused: false}, 'fa'), activity({focused: false}, 'f'), advance(3), activity({focused: true, audio: false}, 'fa'), advance(4)]);
  assert.deepEqual(Object.values(r.sites).map(s => s.countedMinutes), [2, 2, 9]);
});

test('D1/D4/D6: linked repeat waits persist across closing, duplicate clicks and focus cancellation', () => {
  const c = config([entry({seconds: 45}), repeat({requireFocus: true, autoContinue: false})]);
  const actions = [open(), click(), advance(.75), advance(15), click(), advance(.25), click(), activity({focused: false}), advance(1), activity({focused: true}), click(), advance(.5), close(), open()];
  const r = run(c, actions);
  assert.equal(r.sites.yt.gate, 'repeat');
  assert.equal(r.sites.yt.state, 'click');
  assert.equal(r.sites.yt.waitSeconds, 45);
  const focusedLost = r.timeline.find(e => e.label.includes('background') && e.sites.yt.state === 'click');
  assert.equal(focusedLost.sites.yt.waitSeconds, 45);
  const complete = run(c, [...actions, click(), advance(.75)]).sites.yt;
  assert.equal(complete.state, 'continue');
  assert.equal(complete.countedMinutes, 15);
  const continued = run(c, [...actions, click(), advance(.75), {type: 'continue', site: 'yt'}, advance(1)]).sites.yt;
  assert.equal(continued.state, 'allowed');
  assert.equal(continued.countedMinutes, 16);
  assert.equal(continued.repeats[0].countedMinutes, 1);
  const independent = config([entry({seconds: 45}), repeat({waitSeconds: 30})]);
  assert.equal(run(independent, [open(), click(), advance(.75), advance(15)]).sites.yt.waitSeconds, 30);
});

test('D7: hard block wins a simultaneous interruption, only one wait after refill', () => {
  const c = config([budget('short', {amount: 15, period: 30}), entry(), repeat()]);
  const actions = [open(), click(), advance(1), advance(15)];
  const r = run(c, actions, {start: '2026-12-07T13:00'});
  assert.equal(r.sites.yt.state, 'blocked');
  assert.equal(r.sites.yt.waitSeconds, null);
  assert.equal(r.sites.yt.nextTime, clock('13:30'));
  const refilled = run(c, [...actions, advance(14)], {start: '2026-12-07T13:00'}).sites.yt;
  assert.equal(refilled.gate, 'repeat');
  const continued = run(c, [...actions, advance(14), click(), advance(1)], {start: '2026-12-07T13:00'}).sites.yt;
  assert.equal(continued.state, 'allowed');
  assert.equal(balance(continued, 'short'), 15);
});

test('U4/D3: suspended playback accrues nothing and pending interruption survives simulated restart', () => {
  const c = config([budget('short'), entry(), repeat({requireFocus: true})]);
  const r = run(c, [open(), click(), advance(1), advance(8), {type: 'suspend'}, advance(5), {type: 'resume'}, advance(15), click(), advance(.5), {type: 'suspend'}, advance(5), {type: 'resume'}]);
  assert.equal(r.sites.yt.countedMinutes, 23);
  assert.equal(balance(r.sites.yt, 'short'), 17);
  assert.equal(r.sites.yt.state, 'click');
  assert.equal(r.sites.yt.gate, 'repeat');
  assert.equal(r.sites.yt.waitSeconds, 60);
});

test('T1: fixed limits reset at wall clock boundary, including offset and one-period rollover', () => {
  const c = config([budget('short')]);
  const r = run(c, [open(), advance(40), close(), advance(10)]);
  assert.equal(at(r, '13:50').remainingMinutes, 0);
  assert.equal(at(r, '13:50').nextTime, clock('14:00'));
  assert.equal(at(r, '14:00').remainingMinutes, 40);
  // The refill occurs at the boundary before any new use starts.
  assert.equal(balance(r.sites.yt, 'short'), 40);
  const offset = run(config([budget('short', {offset: 15})]), [open(), advance(40)]);
  assert.equal(offset.sites.yt.nextTime, clock('14:15'));
  const rollover = run(config([budget('short', {rollover: true})]), [open(), advance(10), close(), advance(40)]);
  assert.equal(balance(rollover.sites.yt, 'short'), 70);
});

test('T2: rolling usage returns in the exact pattern of prior consumption', () => {
  const c = config([budget('rolling', {method: 'rolling'})]);
  const r = run(c, [open(), advance(40), close(), advance(80), advance(10), advance(30)]);
  const empty = at(r, '13:50');
  assert.equal(balance(empty, 'rolling'), 0);
  assert.equal(empty.budgets[0].nextTime, clock('15:10'));
  assert.equal(empty.budgets[0].nextFiveTime, clock('15:15'));
  assert.equal(balance(at(r, '15:20'), 'rolling'), 10);
  assert.equal(balance(at(r, '15:50'), 'rolling'), 40);
  const bursts = run(c, [open(), advance(10), activity({audio: false}), advance(10), activity({audio: true}), advance(15), close(), advance(85), advance(10), advance(10), advance(7.5)]);
  assert.equal(balance(at(bursts, '15:20'), 'rolling'), 25);
  assert.equal(balance(at(bursts, '15:30'), 'rolling'), 25);
  assert.equal(balance(at(bursts, '15:37:30'), 'rolling'), 32.5);
});

test('T3: anchored window begins with actual qualifying use and reanchors after expiry', () => {
  const r = run(config([budget('anchored', {method: 'anchored'})]), [open(), advance(40), close(), advance(80), advance(135), open(), advance(1)]);
  assert.equal(at(r, '13:50').budgets[0].nextTime, clock('15:10'));
  assert.equal(balance(at(r, '15:10'), 'anchored'), 40);
  assert.equal(r.sites.yt.budgets[0].nextTime, clock('19:25'));
});

test('T4/T7: regeneration earns fractional credit only for its selected away behavior', () => {
  const regen = budget('regen', {method: 'regen', earn: 1, away: 3, awayBasis: 'left'});
  const c = config([regen]);
  const r = run(c, [open(), advance(40), advance(10), close(), advance(30), advance(90)]);
  assert.equal(balance(at(r, '14:00'), 'regen'), 0);
  assert.equal(at(r, '14:00').budgets[0].nextFiveTime, clock('14:15'));
  assert.equal(balance(at(r, '14:30'), 'regen'), 10);
  assert.equal(balance(at(r, '16:00'), 'regen'), 40);
  const example = run(c, [open(), advance(40), close(), advance(30), advance(90)]);
  assert.equal(balance(at(example, '14:20'), 'regen'), 10);
  assert.equal(balance(at(example, '15:50'), 'regen'), 40);
  const inactive = run(config([{...regen, awayBasis: 'inactive'}]), [open(), advance(40), activity({audio: false}), advance(1)]);
  assert.equal(balance(inactive.sites.yt, 'regen'), 1 / 3);
});

test('Minimum-break regeneration forecasts and earns retroactive or delayed credit at exact thresholds', () => {
  for (const recoveryStart of [undefined, 'retroactive', 'delayed']) {
    const delayed = recoveryStart === 'delayed';
    const regen = budget('regen', {method: 'regen', earn: 1, away: 2, awayBasis: 'left', minBreak: 30,
      ...(recoveryStart ? {recoveryStart} : {})});
    const result = run(config([regen]), [open(), advance(40), close(), advance(30 - 1 / 60_000), advance(1 / 60_000),
      advance(1 / 60_000), advance((delayed ? 80 : 50) - 1 / 60_000), advance(10), open(), advance(1)], {visitSite: 'yt'});
    const forecast = at(result, '13:50').budgets[0];
    assert.equal(forecast.nextTime, clock(delayed ? '14:20:02' : '14:20'));
    assert.equal(forecast.nextFiveTime, clock(delayed ? '14:30' : '14:20'));
    assert.equal(forecast.nextFullTime, clock(delayed ? '15:40' : '15:10'));
    assert.equal(balance(at(result, '14:19:59.999'), 'regen'), 0);
    assert.equal(balance(at(result, '14:20'), 'regen'), delayed ? 0 : 15);
    assert.equal(balance(at(result, '14:20:00.001'), 'regen'), ((delayed ? 0 : 900_000) + 0.5) / 60_000);
    assert.equal(balance(at(result, delayed ? '15:40' : '15:10'), 'regen'), 40);
    assert.equal(result.visit.state, 'allowed');
    assert.equal(balance(result.sites.yt, 'regen'), 39);
  }
});

test('Zero minimum retains continuous fractional regeneration even in delayed mode', () => {
  const regen = budget('regen', {method: 'regen', earn: 1, away: 3, awayBasis: 'left'});
  const actions = [open(), advance(40), close(), advance(1), open(), advance(.25)];
  for (const options of [{}, {minBreak: 0, recoveryStart: 'delayed'}]) {
    const result = run(config([{...regen, ...options}]), actions);
    const forecast = at(result, '13:50').budgets[0];
    assert.equal(forecast.nextTime, clock('13:50:03'));
    assert.equal(forecast.nextFiveTime, clock('14:05'));
    assert.equal(forecast.nextFullTime, clock('15:50'));
    assert.equal(balance(at(result, '13:51'), 'regen'), 1 / 3);
    assert.equal(balance(result.sites.yt, 'regen'), 1 / 12);
  }
});

test('T5/T8: scheduled grants add independently, cap balance and do not repeat on reload', () => {
  const scheduled = budget('grants', {amount: 45, method: 'scheduled', grants: [{days: allDays, time: '10:00', amount: 20}, {days: allDays, time: '16:00', amount: 30}]});
  const c = config([scheduled]);
  const options = {start: '2026-12-07T09:59'};
  const r = run(c, [advance(1), open(), advance(10), open(), close(), advance(350)], options);
  assert.equal(at(r, '10:00').budgets[0].balance, 20);
  assert.equal(at(r, '10:10').budgets[0].nextGrant.balance, 40);
  assert.equal(r.sites.yt.budgets[0].balance, 40);
  assert.equal(run(c, [advance(361)], options).sites.yt.budgets[0].balance, 45);
  // Snapshot taken at grant time already contains that grant.
  assert.equal(run(c, [], {start: '2026-12-07T10:00', seeds: {grants: {balance: 20}}}).sites.yt.budgets[0].balance, 20);
});

test('T6: fixed 15/30 permits use across a reset; rolling does not', () => {
  const actions = [open(), advance(30)];
  const options = {start: '2026-12-07T12:15'};
  const base = budget('limit', {amount: 15, period: 30});
  assert.equal(run(config([base]), actions, options).sites.yt.countedMinutes, 30);
  const rolling = run(config([{...base, method: 'rolling'}]), actions, options);
  assert.equal(at(rolling, '12:30').state, 'blocked');
  assert.equal(rolling.sites.yt.countedMinutes, 15);
  assert.equal(rolling.sites.yt.state, 'allowed');
  assert.equal(run(config([{...base, method: 'rolling'}]), [...actions, advance(7)], options).sites.yt.countedMinutes, 22);
});

test('T9: seeded exact rolling history and conservative unknown history survive replay', () => {
  const c = config([budget('roll', {method: 'rolling'})]);
  const history = [{start: '2026-12-07T11:20', end: '2026-12-07T11:30'}, {start: '2026-12-07T12:00', end: '2026-12-07T12:00:30'}];
  const exact = run(c, [advance(15)], {seeds: {roll: {history}}});
  assert.equal(exact.sites.yt.budgets[0].spent, 5.5);
  assert.equal(exact.sites.yt.budgets[0].nextTime, clock('13:25'));
  const unknown = run(c, [advance(15)], {seeds: {roll: {spent: 10.5}}});
  assert.equal(unknown.sites.yt.budgets[0].spent, 10.5);
  assert.equal(unknown.sites.yt.budgets[0].nextTime, clock('15:10'));
  assert.equal(unknown.sites.yt.budgets[0].assumedDebitUntil, clock('15:10'));
  assert.equal(exact.sites.yt.budgets[0].assumedDebitUntil, undefined);
  const released = run(c, [advance(180)], {seeds: {roll: {spent: 10.5}}});
  assert.equal(released.sites.yt.budgets[0].assumedDebitUntil, undefined);
});

test('S1/S3: time band schedules apply and count independently, daily keeps earlier usage', () => {
  const schedule = (start, end) => [{days: [1, 2, 3, 4, 5], start, end}];
  const c = config([
    rule('morning', 'block', {schedule: schedule('00:00', '10:00')}),
    budget('day', {amount: 15, schedule: schedule('10:00', '16:00')}),
    budget('evening', {amount: 30, schedule: schedule('16:00', '20:00')}),
    budget('late', {amount: 60, schedule: schedule('20:00', '24:00')}),
    budget('daily', {amount: 180, period: 1440}),
  ]);
  const r = run(c, [open(), advance(1), advance(15), activity({audio: false}), advance(345), activity({audio: true}), advance(30)], {start: '2026-12-07T09:59'});
  assert.equal(at(r, '09:59').state, 'blocked');
  assert.equal(at(r, '10:00').remainingMinutes, 15);
  const evening = at(r, '16:00');
  assert.equal(evening.remainingMinutes, 30);
  assert.equal(balance(evening, 'daily'), 165);
  assert.equal(r.sites.yt.state, 'blocked');
  assert.equal(balance(r.sites.yt, 'daily'), 135);
  assert.equal(r.sites.yt.budgets.find(b => b.id === 'day').active, false);
});

test('S2/S4: overnight and overlapping blocks with combined future clear time', () => {
  const overnight = rule('overnight', 'block', {schedule: [{days: [5], start: '22:00', end: '02:00'}]});
  const overlap = rule('later', 'block', {schedule: [{days: [6], start: '01:00', end: '03:00'}]});
  const r = run(config([overnight, overlap]), [open(), advance(120), advance(60)], {start: '2026-12-12T00:00'});
  assert.equal(r.timeline[1].sites.yt.nextTime, new Date('2026-12-12T03:00').getTime());
  assert.equal(r.timeline.find(e => e.time === new Date('2026-12-12T01:00').getTime()).sites.yt.bindings.length, 2);
  assert.equal(r.sites.yt.state, 'allowed');
  const stacked = run(config([budget('short'), budget('daily', {amount: 180, period: 1440})]), [open()], {seeds: {short: {spent: 40}, daily: {spent: 180}}});
  assert.equal(stacked.sites.yt.bindings.length, 2);
  assert.equal(stacked.sites.yt.nextTime, new Date('2026-12-08T00:00').getTime());
  const permanent = run(config([rule('forever', 'block')]), [open()]).sites.yt;
  assert.equal(permanent.state, 'blocked');
  assert.equal(permanent.nextTime, null);
});

test('S6/S7/S8: shared pool spends the union, personal exhaustion is independent', () => {
  const ids = ['yt', 'reddit', 'discord', 'linkedin'];
  const c = config([
    budget('personal-yt', {amount: 180, period: 1440}),
    budget('personal-r', {members: ['reddit'], amount: 60, period: 1440}),
    budget('personal-d', {members: ['discord'], amount: 90, period: 1440}),
    budget('entertainment', {members: ids.slice(0, 3), amount: 240, period: 1440}),
  ], ids.map(id => site(id)));
  const sequential = run(c, [open(), advance(150), close(), open('reddit'), advance(45), close('reddit'), open('discord'), advance(45), open(), open('reddit'), open('linkedin')], {start: '2026-12-07T10:00'});
  assert.deepEqual(ids.map(id => sequential.sites[id].state), ['blocked', 'blocked', 'blocked', 'allowed']);
  assert.equal(balance(sequential.sites.yt, 'personal-yt'), 30);
  assert.equal(balance(sequential.sites.reddit, 'personal-r'), 15);
  assert.equal(balance(sequential.sites.discord, 'personal-d'), 45);
  assert.equal(balance(sequential.sites.yt, 'entertainment'), 0);
  assert.equal(sequential.sites.yt.bindings[0].id, 'entertainment');
  const concurrent = run(c, [open(), open('reddit'), advance(5), close(), advance(5)]);
  assert.equal(balance(concurrent.sites.yt, 'personal-yt'), 175);
  assert.equal(balance(concurrent.sites.reddit, 'personal-r'), 50);
  assert.equal(balance(concurrent.sites.reddit, 'entertainment'), 230);
  const individual = run(c, [open('reddit'), advance(60), open()]);
  assert.equal(individual.sites.reddit.state, 'blocked');
  assert.equal(individual.sites.yt.state, 'allowed');
  assert.equal(balance(individual.sites.yt, 'entertainment'), 180);
});

test('V3/V4: same seeds compare saved and draft without granting extra usage or mutating configuration', () => {
  const c = config([budget('short'), budget('daily', {amount: 180, period: 1440})]);
  const draft = amount => config([{...c.rules[0], amount}, c.rules[1]]);
  const options = {seeds: {short: {spent: 35}, daily: {spent: 160}}};
  const original = structuredClone(c);
  assert.equal(run(c, [open()], options).sites.yt.remainingMinutes, 5);
  assert.equal(run(draft(50), [open()], options).sites.yt.remainingMinutes, 15);
  assert.equal(run(draft(30), [open()], options).sites.yt.state, 'blocked');
  options.seeds.daily.spent = 177;
  assert.equal(run(c, [open()], options).sites.yt.remainingMinutes, 3);
  assert.equal(run(draft(50), [open()], options).sites.yt.remainingMinutes, 3);
  const disabled = config([budget('short', {enabled: false}), c.rules[1]]);
  const restored = run(disabled, [open()], options).sites.yt;
  assert.deepEqual([restored.budgets[0].enabled, restored.budgets[0].active, restored.budgets[0].balance], [false, false, 5]);
  assert.deepEqual(c, original);
});

test('P4: restoring only Discord daily cap retains its spend and independent morning block', () => {
  const discord = site('discord', 'focused');
  const daily = budget('dc-daily', {enabled: false, members: ['discord'], amount: 80, period: 1440});
  const hourly = budget('dc-hour', {enabled: false, members: ['discord'], amount: 30, period: 60});
  const delay = entry({enabled: false, members: ['discord'], seconds: 45});
  const morning = rule('dc-morning', 'block', {members: ['discord'], schedule: [{days: allDays, start: '00:00', end: '14:00'}]});
  const saved = config([daily, hourly, delay, morning], [discord]);
  const draft = config([{...daily, enabled: true}, hourly, delay, morning], [discord]);
  const options = {start: '2026-12-07T13:59', seeds: {'dc-daily': {spent: 76}}};
  const actions = [open('discord'), advance(1), advance(4)];
  assert.equal(run(saved, actions, options).sites.discord.state, 'allowed');
  const preview = run(draft, actions, options);
  assert.equal(preview.sites.discord.state, 'blocked');
  assert.equal(preview.sites.discord.bindings[0].id, 'dc-daily');
  assert.equal(preview.sites.discord.budgets.find(b => b.id === 'dc-hour').enabled, false);
  assert.equal(preview.timeline[1].sites.discord.bindings[0].id, 'dc-morning');
});

test('S7: changing pool membership preserves previously known spend under stable identity', () => {
  const original = budget('pool', {members: ['yt', 'reddit'], amount: 30});
  const sites = [site(), site('reddit'), site('discord')];
  const draft = config([{...original, members: ['reddit', 'discord']}], sites);
  const s = run(draft, [open('discord'), advance(10)], {seeds: {pool: {spent: 20}}}).sites;
  assert.equal(s.discord.state, 'blocked');
  assert.equal(s.reddit.budgets[0].balance, 0);
  assert.equal(s.yt.budgets.length, 0);
});
