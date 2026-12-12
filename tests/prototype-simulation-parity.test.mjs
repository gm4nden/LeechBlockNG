import test from 'node:test';
import assert from 'node:assert/strict';
import {simulate} from '../prototype/simulation.mjs';

const days = [0, 1, 2, 3, 4, 5, 6];
const window = (start = '00:00', end = '24:00', selected = days) => [{days: selected, start, end}];
const website = (id = 'a', options = {}) => ({id, name: id, patterns: [`${id}.example`], exceptions: [], basis: 'open', ...options});
const rule = (id, kind, options = {}) => ({id, name: id, kind, members: ['a'], enabled: true, schedule: window(), ...options});
const budget = (id, options = {}) => rule(id, 'budget', {amount: 10, period: 1440, method: 'fixed', ...options});
const open = (options = {}, site = 'a') => ({type: 'open', site, ...options});
const activity = (options, site = 'a') => ({type: 'activity', site, ...options});
const action = (type, options = {}, site = 'a') => ({type, site, ...options});
const advance = minutes => ({type: 'advance', seconds: minutes * 60});
const baseStart = '2026-12-07T13:00:00';
const clock = time => new Date(`2026-12-07T${time}`).getTime();
const replay = (sites, rules, actions, start = baseStart, seeds) => simulate({sites, rules}, {start, seeds, actions});
const at = (run, time, site = 'a') => run.timeline.filter(event => event.time === clock(time)).at(-1).sites[site];
const balance = (site, id) => site.budgets.find(rule => rule.id === id).balance;

// Tab scope decides access, usage basis decides whether the matched page spends.
test('matched and excluded tabs coexist; excluded or nonqualifying use cannot spend a shared allowance', () => {
  const sites = [website('a', {privacy: 'private', tabScope: 'background', basis: 'audio', exceptions: ['a.example/free']}), website('b', {privacy: 'normal', tabScope: 'active'})];
  const rules = [budget('personal', {amount: 2}), budget('shared', {members: ['a', 'b']})];
  const actions = [
    open({tab: 'matched', url: 'https://a.example/watch', private: true, focused: false, audio: true}),
    open({tab: 'normal', url: 'https://a.example/watch', audio: true}),
    open({tab: 'foreground', url: 'https://a.example/watch', private: true, focused: true, audio: true}),
    open({tab: 'exception', url: 'https://a.example/free', private: true, audio: true}),
    open({tab: 'other', url: 'https://other.example', private: true, audio: true}),
    open({url: 'https://b.example', private: false, focused: true}, 'b'),
    advance(1), activity({tab: 'matched', audio: false}), advance(1),
    activity({tab: 'matched', audio: true}), advance(1), advance(1),
    activity({tab: 'matched', focused: true}), advance(1),
  ];
  const run = replay(sites, rules, actions);
  const blocked = at(run, '13:03:00');
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.countedMinutes, 2);
  assert.equal(blocked.matchedTabCount, 1);
  assert.deepEqual(blocked.tabs.map(tab => [tab.id, tab.matched, tab.state]), [
    ['matched', true, 'blocked'], ['normal', false, 'allowed'], ['foreground', false, 'allowed'], ['exception', false, 'allowed'], ['other', false, 'allowed'],
  ]);
  assert.deepEqual(blocked.bindings.map(binding => binding.id), ['personal']);
  assert.equal(run.sites.a.state, 'allowed');
  assert.equal(run.sites.a.matchedTabCount, 0);
  assert.equal(run.sites.a.remainingMinutes, null);
  assert.deepEqual(run.sites.a.protectionBindings, []);
  assert.equal(run.sites.b.countedMinutes, 5);
  assert.equal(balance(run.sites.b, 'shared'), 5);
  assert.equal(balance(run.sites.a, 'personal'), 0);
});

test('navigation reevaluates the supplied synthetic page context and only matched visits incur entry waits', () => {
  const sites = [website('a', {exceptions: ['a.example/free']})];
  const rules = [rule('entry', 'entry', {seconds: 15, autoStart: false, autoContinue: true})];
  const actions = [open({url: 'https://unrelated.example', focused: true}), advance(1), activity({url: 'https://a.example/watch', title: 'Watch', text: 'Sample', referrer: 'https://search.example'}), action('click'), advance(.25), advance(1), activity({url: 'https://a.example/free'}), advance(1)];
  const run = replay(sites, rules, actions);
  assert.equal(run.timeline[1].sites.a.state, 'allowed');
  const matched = run.timeline.find(event => event.label.includes('page changed') && event.sites.a.state === 'click').sites.a;
  assert.equal(matched.tabs[0].title, 'Watch');
  assert.equal(matched.tabs[0].referrer, 'https://search.example');
  assert.equal(matched.countedMinutes, 0);
  assert.equal(run.sites.a.countedMinutes, 1);
  assert.equal(run.sites.a.tabs[0].matched, false);
  assert.equal(run.sites.a.state, 'allowed');
  assert.equal(run.sites.a.tabs[0].title, '');
  assert.equal(replay(sites, rules, [open()]).sites.a.state, 'click');
});

test('legacy AND counts only inside time bands; OR blocks inside the band or when its weekday allowance runs out', () => {
  const schedule = window('14:00', '15:00', [1]);
  const limit = budget('limit', {amount: 1.5, schedule});
  const actions = [open(), advance(3.5), advance(60)];
  const and = replay([website()], [{...limit, combine: 'and'}], actions, '2026-12-07T13:58:00');
  assert.equal(at(and, '14:00:00').remainingMinutes, 1.5);
  assert.equal(at(and, '14:01:30').state, 'blocked');
  assert.equal(at(and, '14:01:30').nextTime, clock('15:00:00'));
  assert.equal(and.sites.a.state, 'allowed');
  assert.equal(balance(and.sites.a, 'limit'), 0);
  const or = replay([website()], [{...limit, combine: 'or'}], actions, '2026-12-07T13:58:00');
  assert.equal(at(or, '13:59:30').state, 'blocked');
  assert.equal(at(or, '13:59:30').nextTime, new Date('2026-12-08T00:00:00').getTime());
  assert.equal(or.sites.a.state, 'blocked');
  const unspent = replay([website()], [{...limit, combine: 'or'}], [open(), advance(61)], '2026-12-07T14:00:00');
  assert.equal(unspent.timeline[1].sites.a.state, 'blocked');
  assert.equal(unspent.timeline[1].sites.a.remainingMinutes, 1.5);
  assert.equal(unspent.sites.a.state, 'allowed');
  assert.equal(unspent.sites.a.remainingMinutes, .5);
  const tuesday = replay([website()], [{...limit, combine: 'or'}], [open(), advance(10)], '2026-12-08T13:58:00');
  assert.equal(tuesday.sites.a.state, 'allowed');
  assert.equal(balance(tuesday.sites.a, 'limit'), 1.5);
});

test('budget-only OR supports sub-minute usage and multiweek periods', () => {
  const limit = budget('limit', {combine: 'or', schedule: [], amount: .25, period: 43200, method: 'anchored'});
  const run = replay([website()], [limit], [open(), advance(1)]);
  assert.equal(run.sites.a.countedMinutes, .25);
  assert.equal(run.sites.a.state, 'blocked');
  assert.equal(run.sites.a.nextTime, clock('13:00:00') + 30 * 86400000);
});

test('global override honors opt-in, expires independently of lockdown and never clears edit-protection bindings', () => {
  const sites = [website(), website('b')];
  const rules = [rule('flex', 'block', {allowOverride: true, members: ['a', 'b']}), rule('firm', 'block', {schedule: window('13:01', '13:02')})];
  const actions = [open(), open({}, 'b'), action('override', {minutes: 5}), advance(1), advance(1), action('lockdown', {minutes: 2}), advance(1), action('lockdown', {minutes: .5}), advance(1), advance(1)];
  const run = replay(sites, rules, actions);
  const overridden = run.timeline.find(event => event.label.includes('override for')).sites.a;
  assert.equal(overridden.state, 'allowed');
  assert.equal(overridden.overrideApplied, true);
  assert.deepEqual(overridden.protectionBindings.map(binding => binding.id), ['flex']);
  assert.equal(at(run, '13:01:00').state, 'blocked');
  assert.deepEqual(at(run, '13:01:00').bindings.map(binding => binding.id), ['firm']);
  assert.equal(at(run, '13:02:00').lockdownUntil, clock('13:04:00'));
  assert.equal(at(run, '13:03:00').state, 'blocked');
  assert.deepEqual(at(run, '13:03:00').bindings.map(binding => binding.kind), ['lockdown']);
  assert.equal(at(run, '13:03:00').nextTime, clock('13:04:00'));
  assert.equal(at(run, '13:04:00').state, 'allowed');
  assert.equal(at(run, '13:04:00').lockdownUntil, null);
  assert.equal(run.sites.a.state, 'blocked');
  assert.equal(run.sites.a.overrideUntil, null);
  assert.equal(run.sites.a.countedMinutes, 2);
  assert.equal(run.sites.b.state, 'blocked');
  assert.equal(run.sites.b.countedMinutes, 5);
});

test('a shorter override replaces the current expiry, but a denied request cannot reopen a blocked visit', () => {
  const config={sites:[website()],rules:[rule('flex','block',{allowOverride:true})],classicGeneral:{orln:2,orlp:3600}};
  const run=simulate(config,{start:baseStart,actions:[open(),action('override',{minutes:15}),action('override',{minutes:3}),
    action('cancel-override'),action('override',{minutes:20})]});
  assert.equal(run.timeline[3].sites.a.overrideUntil,clock('13:03:00'));
  assert.match(run.timeline[3].notice,/replaced/);
  assert.match(run.timeline.at(-1).notice,/denied/);
  assert.equal(run.sites.a.overrideUntil,null);
  assert.equal(run.sites.a.state,'blocked');
});

test('under saved and draft rules a global override uses each configured duration, not the selected site', () => {
  const saved = {sites:[website()],rules:[rule('flex','block',{allowOverride:true})],classicGeneral:{orm:'5'}};
  const draft = {...saved,sites:[...saved.sites,website('new')],classicGeneral:{orm:'9'}};
  const steps = [open({url:'https://a.example/'},'new'),action('override',{minutes:15},'new')];
  const run = (config, ...extra) => simulate(config,{start:baseStart,visitSite:'new',actions:[...steps,...extra]});
  for (const [config,minutes] of [[saved,5],[draft,9]]) {
    const initial = run(config);
    assert.equal(initial.visit.state,'allowed');
    assert.equal(initial.sites.a.overrideUntil,clock('13:00:00')+minutes*60000);
    assert.match(initial.timeline.at(-1).notice,new RegExp(`override for ${minutes} min`));
    assert.equal(run(config,action('cancel-override',{},'new')).visit.state,'blocked');
  }
  assert.equal(run(saved,advance(5)).visit.state,'blocked');
  assert.equal(run(draft,advance(5)).visit.state,'allowed');
  assert.equal(run(draft,advance(9)).visit.state,'blocked');
});

test('a refused file redirect falls back to the block page and keeps overlapping password admission available', () => {
  const options={numSets:'1',timerId1:'99999999-9999-4999-8999-000000000001',sites1:'a.example',
    days1:Array(7).fill(true),times1:'0000-2400',activeBlock1:true,blockURL1:'file:///break.html'};
  const sites=[website()], actions=[open({url:'https://a.example/'})];
  const preview=(sites,rules,options)=>simulate({sites,rules,legacy:{sets:[1],options}},{start:baseStart,visitSite:'a',actions}).visit;
  assert.equal(preview(sites,[],options).response.action,'block');
  const overlapping=preview([website('a',{blockAction:'redirect',redirectUrl:'file:///break.html'})],[rule('native','block')],
    {...options,blockURL1:'password.html?$S&$U',passwordRequire1:'3',passwordSetSpec1:'sample'});
  assert.equal(overlapping.response.action,'block');
  assert.equal(overlapping.passwordSites[0],overlapping.profiles.find(id=>id!=='a'));
  assert.equal(overlapping.passwordSites.length,1);
});

test('a deferred opted-in entry gate resumes without repeating the firm entry wait', () => {
  const rules = [rule('firm', 'entry', {seconds: 10, autoStart: true, autoContinue: true}), rule('flex', 'entry', {seconds: 15, autoStart: true, autoContinue: true, allowOverride: true})];
  const run = replay([website()], rules, [action('override', {minutes: 1}), open(), advance(2)]);
  assert.equal(at(run, '13:00:10').state, 'allowed');
  assert.equal(at(run, '13:01:00').gateName, 'flex');
  assert.equal(at(run, '13:01:15').state, 'allowed');
  assert.equal(run.sites.a.countedMinutes, 95 / 60);
});

test('opted-in rules continue accounting for admitted use and future firm rules still block', () => {
  const websiteWithPassword = website('a', {blockAction: 'password', blockPassword: 'encoded-verifier'});
  const rules = [budget('flex', {amount: 1, allowPassword: true}), rule('firm', 'block', {schedule: window('13:03', '13:04')})];
  const attempt = proofs => action('password', {proofs});
  const run = replay([websiteWithPassword], rules, [open(), advance(1), attempt(['wrong']), attempt(['encoded-verifier']), advance(2), attempt(['encoded-verifier']), advance(1), action('lockdown', {minutes: 1}), attempt(['encoded-verifier']), advance(1), action('close'), open()]);
  const denied = run.timeline.find(event => event.label.includes('password attempt')).sites.a;
  assert.equal(denied.state, 'blocked');
  assert.equal(denied.passwordAvailable, true);
  const granted = at(run, '13:01:00');
  assert.equal(granted.state, 'allowed');
  assert.equal(granted.passwordGranted, true);
  assert.deepEqual(granted.protectionBindings.map(binding => binding.id), ['flex']);
  const firm = at(run, '13:03:00');
  assert.equal(firm.state, 'blocked');
  assert.equal(firm.passwordAvailable, false);
  assert.equal(firm.budgets[0].spent, 3);
  assert.equal(at(run, '13:04:00').state, 'blocked');
  assert.equal(at(run, '13:04:00').passwordAvailable, false);
  assert.equal(run.sites.a.state, 'blocked');
  assert.equal(run.sites.a.passwordGranted, false);
  const defaultsFirm = replay([websiteWithPassword], [rule('firm', 'block')], [open(), attempt(['encoded-verifier'])]);
  assert.equal(defaultsFirm.sites.a.state, 'blocked');
  assert.equal(defaultsFirm.sites.a.passwordAvailable, false);
});

test('advance warnings snapshot before elapsed threshold and scheduled block; response clears afterwards', () => {
  const site = website('a', {warningSeconds: 30, blockAction: 'filter', filter: 'grayscale', mute: true});
  const scheduled = rule('band', 'block', {schedule: window('13:03', '13:04')});
  const run = replay([site], [budget('limit', {amount: 1.5, period: 1.5}), scheduled], [open(), advance(5)]);
  // Fixed resets can coincide with a spent allowance: no false warning for an
  // immediate refill. The scheduled band still warns before its start.
  assert.equal(at(run, '13:02:30').warning.ruleId, 'band');
  assert.equal(at(run, '13:02:30').warning.time, clock('13:03:00'));
  assert.equal(at(run, '13:02:30').warning.seconds, 30);
  assert.equal(at(run, '13:03:00').warning, null);
  assert.deepEqual(at(run, '13:03:00').response, {action: 'filter', redirectUrl: null, filter: 'grayscale', muted: true});
  assert.equal(at(run, '13:04:00').response, null);
  assert.equal(run.sites.a.countedMinutes, 4);
  const threshold = replay([site], [budget('limit', {amount: 1.5})], [open(), advance(3)]);
  assert.equal(at(threshold, '13:01:00').warning.time, clock('13:01:30'));
  assert.equal(at(threshold, '13:01:30').warning, null);
  assert.equal(threshold.sites.a.countedMinutes, 1.5);
});

test('close affects only matched simulated tabs; redirects and blank are descriptive responses, not real navigation', () => {
  const block = rule('blocked', 'block');
  const sites = [website('a', {blockAction: 'close', privacy: 'private'}), website('b')];
  const run = replay(sites, [block], [open({tab: 'normal'}), open({tab: 'private', private: true}), open({}, 'b'), advance(1)]);
  assert.equal(run.sites.a.tabCount, 1);
  assert.deepEqual(run.sites.a.tabs.map(tab => tab.id), ['normal']);
  assert.equal(run.sites.a.response.action, 'close');
  assert.equal(run.sites.a.state, 'allowed');
  assert.equal(run.sites.b.countedMinutes, 1);
  assert.equal(run.sites.b.tabCount, 1);
  const closed = replay([website('a', {blockAction: 'close'})], [block], [open(), advance(1)]).sites.a;
  assert.equal(closed.state, 'closed');
  assert.equal(closed.tabCount, 0);
  assert.equal(closed.response.action, 'close');
  assert.equal(closed.countedMinutes, 0);
  for (const [blockAction, url] of [['redirect', 'https://example.test/rest'], ['blank', 'about:blank']]) {
    const site = website('a', {blockAction, redirectUrl: 'https://example.test/rest'});
    const blocked = replay([site], [block], [open({url: 'https://a.example'}), advance(1)]).sites.a;
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.response.redirectUrl, url);
    assert.equal(blocked.tabs[0].url, 'https://a.example');
    assert.equal(blocked.countedMinutes, 0);
  }
});

test('warnings update on activity changes and predict the end of sustained zero-balance rolling access', () => {
  const site = website('a', {basis: 'audio', warningSeconds: 30});
  const limit = budget('limit', {amount: 1, period: 10, method: 'rolling'});
  const seeds = {limit: {history: [{start: '2026-12-07T12:50:00', end: '2026-12-07T12:51:00'}]}};
  const rolling = replay([site], [limit], [open({audio: true}), advance(2)], baseStart, seeds);
  assert.equal(rolling.timeline[1].sites.a.state, 'allowed');
  assert.equal(at(rolling, '13:00:30').warning.time, clock('13:01:00'));
  assert.equal(at(rolling, '13:01:00').state, 'blocked');
  const paused = replay([site], [limit], [open({audio: true}), advance(.5), activity({audio: false}), advance(1)], baseStart, seeds);
  assert.equal(at(paused, '13:00:30').warning, null);
  assert.equal(paused.sites.a.state, 'allowed');
  assert.equal(paused.sites.a.countedMinutes, .5);
});
