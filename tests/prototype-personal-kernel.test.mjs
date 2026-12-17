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
const delayedBlockURL = 'delayed.html?$S&$U';

for (const awayBasis of ['left','inactive']) test(`Preview keeps earning on a ${awayBasis} recovery gate until Continue`, () => {
  const config = {sites: [site('a')], rules: [rule('refill', 'a', {
    kind: 'budget', method: 'regen', amount: 1, earn: 1, away: 2, awayBasis, minBreak: 1,
  })]};
  const close = {type:'close',site:'a'}, resume = {type:'continue',site:'a'};
  const run = replay(config, 'a', [open('a'), advance(90), close, open('a'), resume, advance(30), advance(30), resume, advance(15)]);
  const pending = rowAt(run, 90);
  assert.equal(pending.visit.state, 'blocked', 'reopening a depleted page still requires the break');
  assert.equal(budget(pending.sites.a).recovery.elapsedSeconds, 30, 'reopening onto the same gate keeps the elapsed break');
  assert.equal(budget(pending.sites.a).balance, 0);
  const ready = rowAt(run, 120);
  assert.equal(ready.visit.state, 'continue');
  assert.equal(ready.visit.gate, 'recovery');
  assert.equal(budget(ready.sites.a).balance, 0.5);
  const beforeReturn = run.timeline.find(row => row.time === start + 150_000);
  assert.equal(beforeReturn.visit.gate, 'recovery');
  assert.equal(budget(beforeReturn.sites.a).balance, 0.75);
  assert.equal(run.visit.state, 'allowed');
  assert.equal(budget(run.sites.a).balance, 0.5, 'only the 15 seconds after Continue spend earned time');
});

test('a manual repeat wait can take over a Preview recovery gate and its Continue also returns', () => {
  const config = {sites: [site('a')], rules: [
    rule('refill', 'a', {kind:'budget',method:'regen',amount:1,earn:1,away:2,awayBasis:'left',minBreak:1}),
    rule('repeat', 'a', {kind:'repeat',interval:1,waitSeconds:15,autoStart:true,autoContinue:false}),
  ]};
  const run = replay(config, 'a', [open('a'), advance(120), advance(15), {type:'continue',site:'a'}, advance(15)]);
  assert.equal(rowAt(run, 120).visit.state, 'waiting');
  const beforeReturn = run.timeline.find(row => row.time === start + 135_000);
  assert.equal(beforeReturn.visit.state, 'continue');
  assert.equal(beforeReturn.visit.gate, 'repeat');
  assert.equal(budget(beforeReturn.sites.a).balance, 0.625);
  assert.equal(run.visit.state, 'allowed');
  assert.equal(budget(run.sites.a).balance, 0.375);
});

for (const [url, fallback] of [[target,false],['https://example.test/lb-custom',true]]) {
  test(`Preview ${fallback ? 'earns on a failed filter’s block page' : 'does not treat a working filter as a recovery gate'}`, () => {
    const config = {sites:[site('a',{blockAction:'filter'})],rules:[
      rule('refill','a',{kind:'budget',method:'break',amount:1,minBreak:1,awayBasis:'left'}),
    ]};
    const run = replay(config,'a',[open('a',url),advance(120)]);
    assert.equal(run.visit.state,fallback ? 'continue' : 'blocked');
    assert.equal(run.visit.gate,fallback ? 'recovery' : null);
    assert.equal(budget(run.sites.a).balance,fallback ? 1 : 0);
  });
}

test('Preview waits for an overlapping hard restriction before offering recovery Continue', () => {
  const config = {sites:[site('scheduled',{blockAction:'password'}),site('a')],rules:[
    rule('hours','scheduled',{schedule:[{days:[1],start:'13:01',end:'13:03'}]}),
    rule('refill','a',{kind:'budget',method:'regen',amount:2,earn:1,away:2,minBreak:1,awayBasis:'left'}),
  ]};
  const run = simulate(config,{start,visitSite:'a',seeds:{refill:{balance:0.5}},actions:[
    open('a'), advance(90), {type:'continue',site:'a'}, advance(60), {type:'continue',site:'a'}, advance(15),
  ]});
  const stacked = rowAt(run,90);
  assert.equal(stacked.visit.response.action,'password');
  assert.equal(budget(stacked.sites.a).balance,0.5);
  const ready = run.timeline.find(row=>row.time === start + 150_000);
  assert.equal(ready.visit.gate,'recovery');
  assert.equal(budget(ready.sites.a).balance,1);
  assert.equal(run.visit.state,'allowed');
  assert.equal(budget(run.sites.a).balance,0.75);
});

test('an OR allowance already blocking on its schedule does not require recovery Continue', () => {
  const config = {sites: [site('a')], rules: [rule('refill','a',{
    kind:'budget',method:'break',amount:1,minBreak:1,awayBasis:'left',combine:'or',
    schedule:[{days:[1],start:'13:00',end:'13:02'}],
  })]};
  const run = simulate(config,{start,visitSite:'a',seeds:{refill:{spent:1}},actions:[open('a'),advance(60),advance(30)]});
  assert.equal(rowAt(run,60).visit.state,'blocked');
  assert.equal(rowAt(run,60).sites.a.bindings[0].recovery,undefined);
  assert.equal(run.visit.state,'allowed','the scheduled block releases normally once the balance is usable');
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

  live.apply({...open('a'),type:'activity',gated:true,waitGate:false,recoveryGate:true});
  live.advanceTo(start + 1250);
  assert.equal(budget(live.snapshot().a).balance,0,'a pending navigation timestamp cannot start recovery');
  live.apply({...open('a', outside), type:'activity', gated:false, waitGate:false, recoveryGate:false});
  live.advanceTo(start + 1750);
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
    assert.equal(nativeRelease.visit.state, blockAction === 'redirect' ? 'departed' : expected);
    assert.equal(nativeRelease.sites[classicSite].state, expected);
    assert.equal(preview.visit.state, 'allowed');
  }
});

test('Preview restores Classic filter grace at the native gate release boundary', () => {
  const start = new Date(2026, 11, 7, 13, 0, 55).getTime();
  const options = {times1: '0000-2400', waitSecs1: '30', applyFilter1: true};
  const native = rule('hours', 'hard', {schedule: [{days: [1], start: '13:00', end: '13:01'}]});
  const later = legacySiteId('22222222-2222-4222-8222-222222222222');
  for (const competing of [false, true]) {
    const config = retainedClassic(options);
    if (competing) {
      config.legacy.sets.push(2);
      Object.assign(config.legacy.options, {
        numSets:'2', timerId2:'22222222-2222-4222-8222-222222222222', sites2:'example.test',
        days2:Array(7).fill(true), times2:'0000-2400', activeBlock2:true, countFocus2:false,
      });
    }
    config.sites.push(site('hard'));
    config.rules.push(native);
    const run = simulate(config, {start, visitSite:'hard', actions:[open('hard'), advance(5), advance(1), advance(24)]});
    assert.equal(run.timeline[1].visit.id, 'hard');
    for (const seconds of [5, 6]) {
      const row = run.timeline.findLast(row => row.time === start + seconds * 1000);
      assert.equal(row.sites[classicSite].state, 'allowed');
      assert.equal(row.visit.state, competing ? 'blocked' : 'allowed');
      assert.equal(row.visit.id, competing ? later : 'hard');
    }
    assert.equal(run.visit.id, classicSite);
    assert.equal(run.visit.response.action, 'filter');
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

for (const kind of ['entry','repeat']) test(`Preview completes a background-only ${kind} wait in focus without counting foreground use`, () => {
  const config = {
    sites: [site('a', {basis:'audio',tabScope:'background'})],
    rules: [rule('wait', 'a', {kind, seconds:8, interval:0.1, waitSeconds:8, requireFocus:true,
      autoStart:false, autoContinue:false})],
  };
  const focus = focused => ({type:'activity',site:'a',focused});
  const click = {type:'click',site:'a'}, proceed = {type:'continue',site:'a'};
  const initial = [{...open('a'),audio:true},advance(10)];
  assert.equal(replay(config,'a',initial).visit.state,'allowed');
  const waitAt = kind==='repeat' ? 16 : 10;
  const run = replay(config,'a',[
    ...initial,focus(false),...(kind==='repeat' ? [advance(6)] : []),
    focus(true),advance(1),click,advance(3),focus(false),advance(4),
    focus(true),advance(1),click,advance(8),advance(1),proceed,advance(10),focus(false),advance(5),
  ]);
  assert.equal(rowAt(run,waitAt).visit.state,'click');
  assert.equal(rowAt(run,waitAt+1).visit.state,'waiting');
  assert.equal(rowAt(run,waitAt+4).visit.state,'click');
  assert.equal(rowAt(run,waitAt+17).visit.state,'continue');
  assert.equal(rowAt(run,waitAt+18).visit.state,'allowed');
  assert.equal(run.visit.state,'allowed');
  assert.equal(run.sites.a.countedMinutes,(kind==='repeat' ? 11 : 5)/60);
});

test('a selected Preview gate keeps its surviving entry wait, not a newly active delay', () => {
  const beforeBoundary = new Date(2026, 11, 7, 12, 59, 50).getTime();
  const entry = {kind:'entry',seconds:60,requireFocus:true,autoStart:false,autoContinue:false};
  const config = {
    sites: [site('a',{tabScope:'background'})],
    rules: [
      rule('surviving','a',entry),
      rule('expired','a',{...entry,schedule:[{days:[1],start:'00:00',end:'13:00'}]}),
      rule('later','a',{...entry,seconds:180,schedule:[{days:[1],start:'13:00',end:'14:00'}]}),
    ],
  };
  const run = simulate(config,{start:beforeBoundary,visitSite:'a',actions:[
    {...open('a'),focused:false},{type:'activity',focused:true},{type:'click',site:'a'},
    advance(10),advance(49),advance(1),advance(1),{type:'continue',site:'a'},
  ]});
  const visitAt = seconds => run.timeline.findLast(row => row.time === beforeBoundary + seconds*1000).visit;
  assert.equal(visitAt(10).state,'waiting');
  assert.equal(visitAt(10).waitSeconds,50);
  assert.equal(visitAt(59).waitSeconds,1);
  assert.equal(visitAt(60).state,'continue');
  assert.equal(run.visit.state,'allowed');
  assert.equal(run.visit.url,target);
});

test('an all-tabs Preview wait keeps the elapsed time of a surviving delay', () => {
  const boundary = new Date(2026,11,7,13).getTime();
  const entry = {kind:'entry',seconds:60,requireFocus:true,autoStart:false,autoContinue:false};
  const config = {
    sites:[site('a')],
    rules:[rule('surviving','a',entry),rule('expiring','a',{...entry,schedule:[{days:[1],start:'00:00',end:'13:00'}]})],
  };
  const run = simulate(config,{start:boundary-10_000,visitSite:'a',actions:[
    open('a'),{type:'click',site:'a'},advance(10),advance(49),advance(1),
  ]});
  assert.equal(run.timeline.findLast(row=>row.time===boundary).visit.waitSeconds,50);
  assert.equal(run.timeline.findLast(row=>row.time===boundary+49_000).visit.waitSeconds,1);
  assert.equal(run.visit.state,'continue');
});

test('Preview returns a selected background gate when only its expired delay needed Continue', () => {
  const boundary = new Date(2026,11,7,13).getTime();
  const entry = {kind:'entry',seconds:8,requireFocus:true,autoStart:false};
  const config = {
    sites:[site('a',{tabScope:'background'})],
    rules:[rule('surviving','a',{...entry,autoContinue:true}),
      rule('expiring','a',{...entry,autoContinue:false,schedule:[{days:[1],start:'00:00',end:'13:00'}]})],
  };
  const run = simulate(config,{start:boundary-10_000,visitSite:'a',actions:[
    {...open('a'),focused:false},{type:'activity',focused:true},{type:'click',site:'a'},advance(8),advance(2),
  ]});
  assert.equal(run.timeline.findLast(row=>row.time===boundary-2_000).visit.state,'continue');
  assert.equal(run.visit.state,'allowed');
  assert.equal(run.visit.url,target);
});

for (const legacyEntry of [false,true]) test(`a background sibling block does not release the selected ${legacyEntry?'converted':'shared'} Preview wait`, () => {
  const boundary=new Date(2026,11,7,13).getTime();
  const config={
    sites:[site('a',{tabScope:'background'})],
    rules:[rule('delay','a',{kind:'entry',legacyEntry,seconds:60,requireFocus:true,autoStart:false,autoContinue:false}),
      rule('hard','a',{schedule:[{days:[1],start:'13:00',end:'14:00'}]})],
  };
  const run=simulate(config,{start:boundary-10_000,visitSite:'a',actions:[
    {...open('a'),focused:false},{...open('a'),tab:2,focused:false},
    {type:'activity',focused:true},{type:'click',site:'a'},advance(10),advance(49),advance(1),
    {type:'continue',site:'a'},advance(10),
  ]});
  const cutover=run.timeline.findLast(row=>row.time===boundary);
  assert.equal(cutover.visit.state,'waiting');
  assert.equal(cutover.visit.waitSeconds,50);
  assert.equal(cutover.sites.a.tabs.find(tab=>tab.id===2).state,'blocked');
  assert.equal(run.timeline.findLast(row=>row.time===boundary+49_000).visit.waitSeconds,1);
  assert.equal(run.visit.state,'allowed');
  assert.equal(run.sites.a.tabs.find(tab=>tab.id===2).state,'blocked');
  assert.equal(run.sites.a.countedMinutes,0);
});

test('Preview forecasts the actual hard opening when a selected background wait overlaps an active block', () => {
  const selectedAt = new Date(2026, 11, 7, 13).getTime();
  const opening = selectedAt + 120_000;
  const config = {
    sites: [site('background',{tabScope:'background'}),site('active',{tabScope:'active'})],
    rules: [
      rule('delay','background',{kind:'entry',seconds:90,requireFocus:true,autoStart:true,autoContinue:true}),
      rule('background hours','background',{schedule:[{days:[1],start:'13:01',end:'14:00'}]}),
      rule('active hours','active',{schedule:[{days:[1],start:'13:00',end:'13:02'}]}),
    ],
  };
  const run = simulate(config,{start:selectedAt,visitSite:'active',actions:[
    {...open('active'),focused:false},{type:'activity',focused:true},
    advance(89),advance(1),advance(29),advance(1),
  ]});
  const row = seconds => run.timeline.findLast(item => item.time === selectedAt + seconds*1000);
  assert.equal(row(0).visit.state,'blocked');
  assert.equal(row(0).visit.nextTime,opening);
  assert.equal(row(89).visit.nextTime,opening);
  assert.equal(row(89).sites.background.waitSeconds,1);
  assert.equal(row(90).sites.background.state,'allowed');
  assert.equal(row(119).visit.state,'blocked');
  assert.equal(run.visit.state,'allowed');
  assert.equal(run.visit.url,target);
});

test('a focused Preview wait does not extend a background-only Close into the foreground', () => {
  const config = {
    sites: [site('a', {tabScope:'background',blockAction:'close'})],
    rules: [
      rule('wait', 'a', {kind:'entry',seconds:40,requireFocus:true,autoStart:false,autoContinue:true}),
      rule('close', 'a', {schedule:[{days:[1],start:'13:01',end:'24:00'}]}),
    ],
  };
  const run = replay(config,'a',[
    {...open('a'),focused:false},{type:'activity',site:'a',focused:true},{type:'click',site:'a'},
    advance(40),advance(1),{type:'activity',site:'a',focused:false},
  ]);
  assert.equal(rowAt(run,30).visit.state,'waiting');
  assert.equal(rowAt(run,40).visit.state,'allowed');
  assert.equal(run.visit.state,'closed','Close starts applying again when the tab goes to the background');
});

test('redirect and blank pages stay away beyond release until Return starts a fresh entry wait', () => {
  for (const [blockAction,url] of [['redirect',outside], ['blank','about:blank']]) {
    const config = overlappingWait({blockAction, redirectUrl:outside});
    const run = replay(config, 'hard', [
      open('hard'), advance(20), advance(10), {type:'activity',site:'hard',focused:false}, advance(9),
      {type:'return',site:'hard'}, advance(11),
    ]);
    for (const seconds of [0, 20, 30]) {
      const {visit,sites} = rowAt(run, seconds);
      assert.equal(visit.state, 'departed');
      assert.equal(visit.url, url);
      assert.equal(visit.departure.from, target);
      assert.equal(visit.departure.revisitTime, start + 30_000);
      assert.deepEqual(visit.departure.returnWait,{kind:'entry',seconds:10,autoStart:true,autoContinue:true,requireFocus:false});
      assert.equal(visit.departure.retryTime, null);
      assert.equal(visit.response.action, blockAction);
      assert.equal(sites.entry.matchedTabCount, 0);
      assert.equal(sites.entry.waitSeconds, null);
      assert.equal(sites.entry.countedMinutes, 0);
    }
    const returned = rowAt(run, 39);
    assert.equal(returned.visit.state, 'waiting');
    assert.equal(returned.visit.url, target);
    assert.equal(returned.sites.hard.tabs[0].focused, false);
    assert.equal(returned.visit.waitSeconds, 10);
    assert.equal(run.visit.state, 'allowed');
    assert.equal(run.sites.entry.countedMinutes, 1 / 60);
  }
});

test('Return forecasts only the entry requirement active at the hard opening', () => {
  const config = overlappingWait({blockAction:'blank'});
  const entry = config.rules[1];
  Object.assign(entry,{autoStart:false,autoContinue:false,requireFocus:true,
    schedule:[{days:[1],start:'13:01',end:'13:02'}]});
  const run = replay(config,'hard',[open('hard'),advance(30),{type:'return',site:'hard'}]);
  assert.deepEqual(rowAt(run,0).visit.departure.returnWait,{kind:'entry',seconds:10,autoStart:false,autoContinue:false,requireFocus:true});
  assert.equal(run.visit.state,'click');
  entry.schedule = config.rules[0].schedule;
  assert.equal(replay(config,'hard',[open('hard')]).visit.departure.returnWait,undefined);
});

test('Return opens under a temporary override while a firm blank page remains in effect', () => {
  const config = retainedClassic({times1:'0000-2400',activeBlock1:false,allowOverride1:true});
  config.sites.push(site('hard',{blockAction:'blank'}));
  config.rules.push(rule('hours','hard',{allowOverride:false,schedule:[{days:[1],start:'13:00',end:'13:01'}]}));
  const run = replay(config,'hard',[open('hard'),{type:'override',site:'hard',minutes:5},advance(30),{type:'return',site:'hard'}]);
  const departed = rowAt(run,0).visit;
  assert.equal(departed.url,'about:blank');
  assert.equal(departed.overrideUntil,start + 300_000);
  assert.equal(departed.departure.revisitTime,run.end);
  assert.equal(departed.departure.returnWait,undefined);
  assert.equal(run.visit.url,target);
  assert.equal(run.visit.state,'allowed');
});

test('an active filter suppresses its own Return wait but not one from another website', () => {
  for (const separateWait of [false,true]) {
    const config = {sites:[site('hard',{blockAction:'blank'}),site('filtered',{blockAction:'filter'})],
      rules:[rule('hours','hard',{schedule:[{days:[1],start:'14:00',end:'14:21'}]}),
        rule('filter-hours','filtered',{schedule:[{days:[1],start:'14:00',end:'15:00'}]}),
        rule('own-wait','filtered',{kind:'entry',seconds:30,autoStart:true,autoContinue:true})]};
    if (separateWait) {
      config.sites.push(site('other'));
      config.rules.push(rule('other-wait','other',{kind:'entry',seconds:10,autoStart:true,autoContinue:true}));
    }
    const at = new Date(2026,11,7,14,20).getTime();
    const run = simulate(config,{start:at,visitSite:'hard',actions:[open('hard'),advance(60),{type:'return',site:'hard'}]});
    const {revisitTime,returnWait} = run.timeline[1].visit.departure;
    assert.equal(revisitTime,run.end);
    assert.equal(run.visit.url,target);
    assert.equal(run.sites.filtered.response.action,'filter');
    assert.equal(run.sites.filtered.waitSeconds,null);
    assert.equal(returnWait?.seconds,separateWait ? 10 : undefined);
    assert.equal(run.visit.waitSeconds,separateWait ? 10 : null);
    assert.equal(run.visit.state,separateWait ? 'waiting' : 'blocked');
  }
});

test('Return predicts the first Advanced response on the fresh document', () => {
  for (const delaySet of [1, 2]) {
    const filterSet = 3 - delaySet;
    const id2 = '22222222-2222-4222-8222-222222222222';
    const config = retainedClassic({numSets:'2',timerId2:id2,sites2:'example.test',days2:Array(7).fill(true),
      activeBlock2:true,times1:'0000-2400',times2:'0000-2400',[`applyFilter${filterSet}`]:true,
      [`blockURL${delaySet}`]:delayedBlockURL,[`delaySecs${delaySet}`]:'60',[`delayAllowMins${delaySet}`]:'5'});
    config.legacy.sets.push(2);
    config.sites.push(site('hard',{blockAction:'blank'}));
    config.rules.push(rule('hours','hard',{schedule:[{days:[1],start:'13:00',end:'13:01'}]}));
    const run = replay(config,'hard',[open('hard'),advance(30),{type:'return',site:'hard'}]);
    const prediction = rowAt(run,0).visit.departure;
    assert.equal(prediction.revisitTime,run.end);
    assert.equal(run.visit.url,target);
    if (delaySet === 1) {
      assert.equal(run.visit.state,'waiting');
      assert.equal(run.visit.waitSeconds,60);
      assert.equal(prediction.returnWait.seconds,run.visit.waitSeconds);
      assert.equal(prediction.returnWait.autoStart,true);
    } else {
      assert.equal(run.visit.response.action,'filter');
      assert.equal(run.visit.waitSeconds,null);
      assert.equal(prediction.returnWait,undefined);
    }
  }
});

test('Return uses the filter minimum that started on the redirect destination', () => {
  const at = new Date(2026,11,7,14,0).getTime(), landing = 'https://example.test/break';
  const config = retainedClassic({numSets:'2',timerId2:'22222222-2222-4222-8222-222222222222',
    sites2:'example.test/article',days2:Array(7).fill(true),activeBlock2:true,
    times1:'1401-1402',applyFilter1:true,minBlock1:'5',
    times2:'1403-1405',blockURL2:delayedBlockURL,delaySecs2:'60'});
  config.legacy.sets.push(2);
  config.sites.push(site('hard',{patterns:['example.test/article'],blockAction:'redirect',redirectUrl:landing}));
  config.rules.push(rule('hours','hard',{schedule:[{days:[1],start:'14:00',end:'14:03'}]}));
  const run = simulate(config,{start:at,visitSite:'hard',actions:[open('hard'),advance(180),{type:'return',site:'hard'},advance(181)]});
  const departed = run.timeline[1].visit;
  const returned = run.timeline.find(row=>row.label === 'Visit: return');
  assert.equal(departed.url,landing);
  assert.equal(departed.departure.revisitTime,returned.time);
  assert.equal(departed.departure.returnWait,undefined);
  assert.equal(returned.visit.url,target);
  assert.equal(returned.visit.response.action,'filter');
  assert.equal(returned.visit.waitSeconds,null);
  assert.equal(run.visit.state,'allowed');
});

test('a landing delay can replace the source admission before Return', () => {
  const at = new Date(2026,11,7,14,19,30).getTime(), landing = 'https://example.test/break';
  const config = retainedClassic({numSets:'2',timerId2:'22222222-2222-4222-8222-222222222222',
    sites1:'example.test/article',times1:'0000-2400',blockURL1:delayedBlockURL,delaySecs1:'5',delayAllowMins1:'10',
    sites2:'example.test/break',days2:Array(7).fill(true),activeBlock2:true,
    times2:'1421-1422',blockURL2:delayedBlockURL,delaySecs2:'5',delayAllowMins2:'10',delayFirst2:false});
  config.legacy.sets.push(2);
  config.sites.push(site('hard',{patterns:['example.test/article'],blockAction:'redirect',redirectUrl:landing}));
  config.rules.push(rule('hours','hard',{schedule:[{days:[1],start:'14:20',end:'14:23'}]}));
  const run = simulate(config,{start:at,visitSite:'hard',actions:[open('hard'),advance(29),advance(1),advance(180),{type:'return',site:'hard'}]});
  const departing = run.timeline.find(row => row.time === at + 30_000 && row.visit.departure).visit;
  assert.equal(run.timeline.findLast(row => row.time === at + 29_000).visit.state,'allowed');
  assert.equal(departing.url,landing);
  assert.equal(departing.departure.revisitTime,run.end);
  assert.equal(departing.departure.returnWait.seconds,5);
  assert.equal(run.visit.url,target);
  assert.equal(run.visit.state,'waiting');
  assert.equal(run.visit.waitSeconds,departing.departure.returnWait.seconds);
});

test('Return carries a host admission earned on the redirect destination', () => {
  const at = new Date(2026,11,7,14,20).getTime(), landing = 'https://example.test/break';
  const config = retainedClassic({times1:'1421-1425',blockURL1:delayedBlockURL,delaySecs1:'5',delayAllowMins1:'10'});
  config.sites.push(site('hard',{patterns:['example.test/article'],blockAction:'redirect',redirectUrl:landing}));
  config.rules.push(rule('hours','hard',{schedule:[{days:[1],start:'14:20',end:'14:23'}]}));
  const run = simulate(config,{start:at,visitSite:'hard',actions:[open('hard'),advance(180),{type:'return',site:'hard'}]});
  const {revisitTime,returnWait} = run.timeline[1].visit.departure;
  assert.equal(run.timeline.findLast(row=>row.time === at + 60_000).visit.waitSeconds,5);
  assert.equal(revisitTime,run.end);
  assert.equal(returnWait,undefined);
  assert.equal(run.visit.url,target);
  assert.equal(run.visit.state,'allowed');
});

test('Return grace can outlast the Advanced delay schedule', () => {
  const config = retainedClassic({times1:'1301-1302',blockURL1:delayedBlockURL,
    delaySecs1:'60',delayAllowMins1:'5',waitSecs1:'120'});
  config.sites.push(site('hard',{blockAction:'blank'}));
  config.rules.push(rule('hours','hard',{schedule:[{days:[1],start:'13:00',end:'13:01'}]}));
  const run = replay(config,'hard',[open('hard'),advance(30),{type:'return',site:'hard'},advance(120)]);
  const prediction = rowAt(run,0).visit.departure;
  assert.equal(prediction.revisitTime,start + 30_000);
  assert.equal(prediction.returnWait,undefined);
  const returned = run.timeline.slice(run.timeline.findIndex(row=>row.label === 'Visit: return'));
  assert.equal(returned[0].visit.url,target);
  assert.equal(returned[0].time,prediction.revisitTime);
  assert.ok(returned.every(row=>row.visit.state === 'allowed' && row.visit.waitSeconds == null));
});

test('a later gate can end the earlier Advanced wait’s load grace on Return', () => {
  const config = retainedClassic({numSets:'2',timerId2:'22222222-2222-4222-8222-222222222222',
    sites2:'example.test',days2:Array(7).fill(true),activeBlock2:true,
    times1:'1301-1302',blockURL1:delayedBlockURL,waitSecs1:'120',delaySecs1:'10',delayAllowMins1:'5',
    times2:'1301-1302',blockURL2:delayedBlockURL,delaySecs2:'60',delayAllowMins2:'5'});
  config.legacy.sets.push(2);
  config.sites.push(site('hard',{blockAction:'blank'}));
  config.rules.push(rule('hours','hard',{schedule:[{days:[1],start:'13:00',end:'13:01'}]}));
  const run = replay(config,'hard',[open('hard'),advance(30),{type:'return',site:'hard'}]);
  const {revisitTime,returnWait} = rowAt(run,0).visit.departure;
  assert.equal(run.end,revisitTime);
  assert.equal(run.visit.state,'waiting');
  assert.equal(run.visit.waitSeconds,10);
  assert.equal(returnWait.seconds,run.visit.waitSeconds);
});

test('an expiring Return wait opens the page before Continue would be due', () => {
  const config = overlappingWait({blockAction:'blank'});
  Object.assign(config.rules[0],{schedule:[{days:[1],start:'14:00',end:'14:21'}]});
  Object.assign(config.rules[1],{seconds:120,autoStart:true,autoContinue:false,schedule:[{days:[1],start:'14:21',end:'14:22'}]});
  const at = new Date(2026,11,7,14,20).getTime();
  const actions = [open('hard'),advance(60),{type:'return',site:'hard'},advance(59),advance(1)];
  const run = simulate(config,{start:at,visitSite:'hard',actions});
  const {revisitTime,returnWait} = run.timeline[1].visit.departure;
  const returned = run.timeline.find(row=>row.label === 'Visit: return');
  assert.equal(returned.time,revisitTime);
  assert.equal(returned.visit.state,'waiting');
  assert.equal(returned.visit.waitSeconds,returnWait.seconds);
  assert.equal(returnWait.autoContinue,false);
  assert.equal(run.timeline.findLast(row=>row.time === at + 119_000).visit.waitSeconds,61);
  assert.equal(run.end,returnWait.scheduleChangeTime);
  assert.equal(run.visit.state,'allowed');
  assert.equal(run.visit.waitSeconds,null);
});

test('an Advanced allowance reset can end a Return wait without Continue', () => {
  const at = new Date(2026,11,7,13,57).getTime();
  for (const scheduled of [false,true]) {
    const config = retainedClassic({limitMins1:'1',limitPeriod1:'3600',times1:scheduled ? '1358-1405' : '',
      blockURL1:delayedBlockURL,delaySecs1:'120',delayAutoLoad1:false});
    config.sites.push(site('hard',{blockAction:'blank'}));
    config.rules.push(rule('hours','hard',{schedule:[{days:[1],start:'13:58',end:'13:59'}]}));
    const run = simulate(config,{start:at,visitSite:'hard',
      actions:[open('hard'),advance(60),advance(60),{type:'return',site:'hard'},advance(60),...(scheduled ? [advance(60)] : [])]});
    const prediction = run.timeline.find(row => row.time === at + 60_000 && row.visit.departure).visit.departure;
    const returned = run.timeline.find(row=>row.label === 'Visit: return');
    const reset = run.timeline.findLast(row => row.time === at + 180_000);
    assert.equal(prediction.revisitTime,returned.time);
    assert.equal(returned.visit.state,'waiting');
    assert.equal(returned.visit.waitSeconds,prediction.returnWait.seconds);
    assert.equal(prediction.returnWait.autoContinue,false);
    assert.equal(prediction.returnWait.scheduleChangeTime,scheduled ? undefined : reset.time);
    assert.equal(reset.visit.waitSeconds,scheduled ? 60 : null);
    assert.equal(run.visit.state,scheduled ? 'continue' : 'allowed');
  }
});

test('accounting-only pages show the allowance rather than the simultaneous scheduled block', () => {
  for (const fields of [{sites1:'example.test ~News',titleOnly1:true},
    {sites1:'example.test +example.test/free',countAllowed1:true}]) {
    const config=retainedClassic({...fields,times1:'1300-1330',limitMins1:'10',limitPeriod1:'3600',countFocus1:true});
    const run=replay(config,classicSite,[{...open(classicSite,'https://example.test/free'),title:'Lesson'},advance(35)]);
    assert.equal(run.visit.state,'allowed');
    assert.equal(run.sites[classicSite].tabs[0].timerSeconds,565);
  }
});

test('a title excluded from blocking still shows an Advanced timer and spends the allowance', () => {
  const config = retainedClassic({sites1:'example.test ~News',titleOnly1:true,countFocus1:true,
    limitMins1:'1',limitPeriod1:'3600',warnSecs:'30'});
  const run = replay(config,classicSite,[{...open(classicSite),title:'Lesson'},advance(35),advance(25)]);
  const {visit,sites} = rowAt(run,35), view = sites[classicSite], tab = view.tabs[0];
  assert.equal(visit.state,'allowed');
  assert.deepEqual(visit.profiles,[]);
  assert.equal(Math.round(budget(view).balance * 60),25);
  assert.equal(tab.timerSeconds,25);
  assert.equal(tab.warning.seconds,25);
  assert.equal(tab.warning.time,start + 60_000);
  assert.equal(budget(run.sites[classicSite]).spent,1);
  assert.equal(run.visit.state,'allowed','spending the allowance does not block the excluded title');
  assert.equal(run.sites[classicSite].tabs[0].warning,null);
});

test('Preview matches and accounts for the redirect destination independently of the saved visit', () => {
  const draft = overlappingWait({blockAction:'redirect',redirectUrl:outside});
  const saved = {...draft,sites:[site('hard'),draft.sites[1]]};
  const destination = site('break', {patterns:['outside.test']});
  const steps = [open('hard'),advance(40)];
  const onBreak = replay({...draft,sites:[...draft.sites,destination]},'hard',steps);
  assert.deepEqual(onBreak.visit.profiles,['break']);
  assert.equal(onBreak.sites.break.tabs[0].url,outside);
  assert.equal(onBreak.sites.break.countedMinutes,40 / 60);
  assert.equal(onBreak.sites.hard.countedMinutes,0);
  assert.equal(onBreak.visit.departure.revisitTime,start + 40_000);
  const back = [...steps,{type:'return',site:'hard'}];
  assert.equal(replay(draft,'hard',back).visit.waitSeconds,10);
  const unchanged = replay(saved,'hard',back);
  assert.equal(unchanged.visit.state,'allowed');
  assert.equal(unchanged.sites.hard.tabs[0].loadedTime,start);
  assert.equal(unchanged.sites.hard.countedMinutes,10 / 60);
});

test('a blank page preserves the difference between saved and draft source openings', () => {
  const at = new Date(2026,11,7,14,20).getTime();
  const run = end => simulate({sites:[site('a',{blockAction:'blank'})],
    rules:[rule('hours','a',{schedule:[{days:[1],start:'14:00',end}]})]},
    {start:at,visitSite:'a',actions:[open('a'),advance(60)]});
  const saved = run('14:30'), draft = run('15:00');
  for (const result of [saved,draft]) {
    assert.equal(result.visit.url,'about:blank');
    assert.equal(result.sites.a.countedMinutes,0);
    assert.equal(result.visit.nextTime,null);
  }
  assert.equal(saved.visit.departure.revisitTime,at + 10*60_000);
  assert.equal(draft.visit.departure.revisitTime,at + 40*60_000);
});

test('a blocked destination has a different forecast from a navigation-only source', () => {
  const config = retainedClassic({activeBlock1:false,times1:'1300-1301',blockURL1:outside});
  config.sites.push(site('destination',{patterns:['outside.test']}));
  config.rules.push(rule('block','destination',{schedule:[{days:[1],start:'13:00',end:'13:02'}]}));
  const run = replay(config,classicSite,[open(classicSite),advance(40)]);
  assert.equal(run.visit.state,'blocked');
  assert.equal(run.visit.url,outside);
  assert.equal(run.visit.nextTime,start + 90_000);
  assert.equal(rowAt(run,0).visit.departure.revisitTime,start + 30_000);
  assert.equal(run.visit.departure.revisitTime,start + 40_000);
  assert.equal(run.sites[classicSite].countedMinutes,0);
});

test('custom block pages retry a fresh visit on schedule and only count time after return', () => {
  const at = start + 27_000;
  for (const suffix of ['lb-custom','wait?lb-custom']) {
    const config = retainedClassic({times1:'1300-1301',blockURL1:outside + suffix,reloadSecs1:'5'});
    const run = simulate(config,{start:at,visitSite:classicSite,actions:[
      {...open(classicSite),private:true},advance(4),{type:'activity',focused:false},advance(3),
    ]});
    const departed = run.timeline.findLast(row=>row.time === at + 4000).visit;
    assert.equal(departed.url,outside + suffix);
    assert.equal(departed.departure.revisitTime,at + 4000);
    assert.equal(departed.departure.retryTime,at + 5000);
    assert.equal(run.timeline.find(row=>row.time === at + 5000).visit.url,target);
    assert.equal(run.visit.state,'allowed');
    assert.equal(run.sites[classicSite].tabs[0].focused,false);
    assert.equal(run.sites[classicSite].countedMinutes,2 / 60);
  }
});

test('custom page retries recheck a still-active block and stop on replacement or close', () => {
  const custom = outside + 'lb-custom';
  const config = retainedClassic({times1:'1300-1301',blockURL1:custom,reloadSecs1:'5'});
  const steps = [open(classicSite),advance(5)];
  const run = replay(config,classicSite,[...steps,advance(26)]);
  assert.equal(rowAt(run,5).visit.url,custom);
  assert.equal(rowAt(run,5).visit.departure.retryTime,start + 10_000);
  assert.equal(rowAt(run,5).visit.departure.revisitTime,start + 30_000);
  assert.equal(run.visit.url,target);
  assert.equal(run.sites[classicSite].countedMinutes,1 / 60);
  const replaced = replay(config,classicSite,[...steps,open(classicSite,outside),advance(30)]);
  assert.equal(replaced.visit.url,outside);
  assert.equal(replay(config,classicSite,[...steps,{type:'close'},advance(30)]).visit.state,'closed');
  config.sites.push(site('gate',{patterns:['outside.test']}));
  config.rules.push(rule('block','gate'));
  const gated = replay(config,classicSite,[open(classicSite),advance(35)]);
  assert.equal(gated.visit.state,'blocked');
  assert.equal(gated.visit.url,custom);
  assert.equal(gated.visit.departure.retryTime,null);
});

test('a local file stays offsite after a custom retry deadline until the user reopens it', () => {
  const file = 'file:///tmp/notes.html', custom = outside+'lb-custom';
  const config = retainedClassic({sites1:'FILE',times1:'1300-1301',blockURL1:custom,reloadSecs1:'5'});
  const run = replay(config,classicSite,[advance(27),open(classicSite,file),advance(8),{type:'return',site:classicSite},advance(2)]);
  const away = run.timeline.find(row=>row.time === start+35_000);
  assert.equal(away.visit.url,custom);
  assert.equal(away.visit.departure.retryTime,null);
  assert.equal(away.visit.departure.manualFileReturn,true);
  assert.equal(away.sites[classicSite].countedMinutes,0);
  assert.equal(run.visit.url,file);
  assert.equal(run.sites[classicSite].countedMinutes,2/60);
});

test('Preview groups identical retries without drifting off the timer or skipping a release', () => {
  const custom = outside+'lb-custom';
  const graceTimer = '22222222-2222-4222-8222-222222222222', graceSite = legacySiteId(graceTimer);
  const config = retainedClassic({numSets:'2',times1:'0000-2400',blockURL1:custom,reloadSecs1:'1',
    timerId2:graceTimer,sites2:'other.test',times2:'0000-2400',days2:Array(7).fill(true),
    activeBlock2:true,waitSecs2:'1',blockURL2:'blocked.html?$S&$U'});
  config.legacy.sets.push(2);
  const matching = replay(config,graceSite,[open(graceSite,'https://other.test/'),advance(.999),advance(.001)]);
  assert.equal(rowAt(matching,.999).visit.state,'allowed');
  assert.equal(rowAt(matching,1).visit.state,'blocked','a matching document keeps its exact grace deadline');

  const day = replay(config,classicSite,[open(classicSite),advance(86400)]);
  assert.equal(day.visit.url,custom);
  assert.equal(day.visit.departure.retryTime,start+86_401_000);
  assert.equal(day.sites[classicSite].countedMinutes,0);
  assert.ok(day.timeline.length < 20,'identical retries must not generate a day of one-second snapshots');
  const staggered = replay(config,classicSite,[open(classicSite),advance(.5),{...open(classicSite),tab:'other'},advance(3600)]);
  assert.ok(staggered.timeline.length < 20,'staggered retries must not keep waking each other');
  assert.equal(staggered.visit.departure.retryTime,start+3_601_000);
  const refreshing=structuredClone(config);
  Object.assign(refreshing.legacy.options,{sites2:'outside.test',waitSecs2:'2'});
  const grouped=replay(refreshing,classicSite,[open(classicSite),advance(86400)]);
  assert.equal(grouped.visit.url,custom);
  assert.equal(grouped.visit.state,'departed');
  assert.equal(grouped.sites[graceSite].state,'allowed');
  assert.equal(grouped.visit.departure.retryTime,start+86_401_000);
  assert.ok(grouped.timeline.length<20);
  refreshing.legacy.options.waitSecs2='1';
  const tied=replay(refreshing,classicSite,[open(classicSite),advance(1)]);
  assert.equal(tied.visit.state,'blocked');

  Object.assign(config.legacy.options,{times1:'1300-1301',reloadSecs1:'7'});
  const run = replay(config,classicSite,[open(classicSite),advance(38)]);
  assert.equal(rowAt(run,30).visit.departure.retryTime,start+35_000);
  assert.equal(rowAt(run,35).visit.url,target);
  assert.equal(run.sites[classicSite].countedMinutes,3/60);
});

test('a fresh activity sample or balance change can end a recurring redirect', () => {
  const custom = outside+'lb-custom';
  const config = retainedClassic({times1:'0000-2400',activeTabMode1:'1',blockURL1:custom,reloadSecs1:'2'});
  const away = replay(config,classicSite,[open(classicSite),advance(15),{type:'activity',focused:false},advance(2)]);
  assert.equal(rowAt(away,15).visit.departure.retryTime,start+16_000);
  assert.equal(away.visit.url,target);
  config.sites.push(site('break',{patterns:['outside.test']}));
  config.rules.push(rule('limit','break',{kind:'budget',method:'fixed',amount:1,period:120}));
  const capped = replay(config,classicSite,[open(classicSite),advance(90)]);
  assert.equal(rowAt(capped,60).visit.state,'blocked');
  assert.equal(capped.visit.departure.retryTime,null);
  assert.equal(capped.sites.break.countedMinutes,1);
});

test('ordinary redirects do not gain a custom page timer from the host or fragment', () => {
  for (const blockURL1 of [outside,outside+'#lb-custom','https://lb-custom.test/']) {
    const config = retainedClassic({times1:'1300-1301',blockURL1,reloadSecs1:'5'});
    const run = replay(config,classicSite,[open(classicSite),advance(40)]);
    assert.equal(run.visit.url,blockURL1);
    assert.equal(run.visit.departure.retryTime,null);
    assert.equal(run.visit.departure.revisitTime,start + 40_000);
  }
});

test('refused and self redirects stay on the source gate', () => {
  for (const redirectUrl of [target,'https://EXAMPLE.test/article','file:///break.html','not an address','https://']) {
    const run = replay(overlappingWait({blockAction:'redirect',redirectUrl}),'hard',[open('hard'),advance(10),advance(20)]);
    const gated = rowAt(run, 0);
    assert.equal(gated.visit.state,'blocked');
    assert.equal(gated.visit.response.action,'block');
    assert.equal(gated.visit.url,target);
    assert.equal(gated.sites.entry.state,'waiting');
    assert.equal(run.visit.state,'allowed');
  }
});

test('a redirect back to the source falls back to a gate at the destination', () => {
  const config = {
    sites:[site('source',{blockAction:'redirect',redirectUrl:outside}),
      site('break',{patterns:['outside.test'],blockAction:'redirect',redirectUrl:target})],
    rules:[rule('leave','source'),rule('loop','break')],
  };
  const run = replay(config,'source',[open('source'),advance(1)]);
  assert.equal(run.visit.state,'blocked');
  assert.equal(run.visit.response.action,'block');
  assert.equal(run.visit.departure.from,target);
  assert.equal(run.visit.url,outside);
  assert.deepEqual(run.visit.profiles,['break']);
  assert.equal(run.sites.source.matchedTabCount,0);
});

test('a chain cannot revisit an intermediate URL even under a different redirect rule', () => {
  const next = 'https://another.test/';
  const config = {sites:[site('source',{blockAction:'redirect',redirectUrl:outside}),
    site('middle',{patterns:['outside.test'],blockAction:'redirect',redirectUrl:next}),
    site('end',{patterns:['another.test'],blockAction:'redirect',redirectUrl:outside})],
    rules:[rule('a','source'),rule('b','middle'),rule('c','end')]};
  const run = replay(config,'source',[open('source'),advance(1)]);
  assert.equal(run.visit.url,next);
  assert.equal(run.visit.departure.from,target);
  assert.equal(run.visit.response.action,'block');
});

test('Preview exposes a global override on firm and unmatched pages without granting firm access', () => {
  const config = {sites:[site('firm'),site('flex',{patterns:['outside.test']})],
    rules:[rule('a','firm',{allowOverride:false}),rule('b','flex',{allowOverride:true})]};
  const actions = [open('firm'),{type:'override',site:'firm',minutes:1},advance(1),
    open('firm','https://unmatched.test/'),advance(1),open('firm',outside),advance(1),
    {type:'cancel-override',site:'firm'}];
  const run = replay(config,'firm',actions);
  assert.equal(rowAt(run,0).visit.state,'blocked');
  assert.equal(rowAt(run,0).sites.firm.overrideUntil,null);
  assert.equal(rowAt(run,0).visit.overrideUntil,start + 60_000);
  assert.deepEqual(rowAt(run,1).visit.profiles,[]);
  assert.equal(rowAt(run,1).visit.overrideUntil,start + 60_000);
  assert.equal(rowAt(run,2).visit.state,'allowed');
  assert.equal(run.visit.state,'blocked');
  assert.equal(run.visit.overrideUntil,null);
  const expired = replay(config,'firm',[...actions.slice(0,2),advance(61)]);
  assert.equal(rowAt(expired,60).visit.overrideUntil,null);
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
