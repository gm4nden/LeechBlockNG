import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {Worker} from 'node:worker_threads';
import {savedBlockingRuleIds} from '../prototype/editor-locks.mjs';
import {scenarioFor,detachSnapshot} from '../prototype/preview-scenario.mjs';
import {createEngine, simulate} from '../prototype/simulation.mjs';
import {compileInstalledRules, legacySiteId} from '../prototype/installed-rules.mjs';

const monday = 86400;
const at = (hour, min = 0, sec = 0) => monday + hour * 3600 + min * 60 + sec;
const allDay = [{days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00'}];
const visit = id => ({id, name: id, basis: 'open', patterns: ['example.com'], exceptions: []});
const block = (id, site, fields = {}) => ({id, name: id, kind: 'block', enabled: true, members: [site], schedule: allDay, lockWhileBlocked: true, ...fields});
const check = (config, clock) => [...savedBlockingRuleIds(config, clock)];

test('protects a saved blocking schedule before any preview, including private/background scope', () => {
  const site = {...visit('baseline'), tabScope: 'background', privacy: 'private'};
  const config = {sites: [site], rules: [
    block('morning', site.id, {schedule: [{days: [1], start: '10:00', end: '11:00'}]}),
    block('unprotected', site.id, {lockWhileBlocked: false}),
  ]};
  assert.deepEqual(check(config, at(10, 5)), ['morning']);
  assert.deepEqual(check(config, at(11)), []);
});

test('exhausting a budget or granting an override in Preview cannot lock the editor', () => {
  const site = visit('measured-budget');
  const config = {sites: [site], rules: [block('minutes', site.id, {
    kind: 'budget', amount: 1, period: 120, method: 'fixed', offset: 0, rollover: false, allowOverride: true,
  })]};
  const scenario = scenarioFor(site.id, config);
  const state = () => simulate(config, {start: `${scenario.date}T${scenario.time}`, ...scenario}).sites[site.id].state;
  scenario.actions.push({type: 'advance', seconds: 120});
  assert.equal(state(), 'blocked');
  assert.deepEqual(check(config, at(13, 2)), []);
  scenario.actions.push({type: 'override', site: site.id, minutes: 30});
  assert.equal(state(), 'allowed');
  assert.deepEqual(check(config, at(13, 2)), []);
});

test('preview navigation, closing a tab and changing the start time cannot unlock a saved blocking rule', () => {
  const site = visit('scope-change');
  const config = {sites: [site], rules: [block('scope-change-block', site.id)]};
  const scenario = scenarioFor(site.id, config);
  scenario.time = '10:00:00';
  scenario.actions.push({type: 'open', site: site.id, url: 'https://unrelated.example/'});
  const result = simulate(config, {start: `${scenario.date}T${scenario.time}`, actions:scenario.actions});
  assert.equal(result.sites[site.id].state, 'allowed');
  assert.deepEqual(check(config, at(10, 5)), ['scope-change-block']);
  scenario.actions.push({type: 'close', site: site.id});
  assert.deepEqual(check(config, at(10, 5)), ['scope-change-block']);
});

test('password admission of a saved blocking rule does not make its settings editable', () => {
  const verifier = `pbkdf2-sha256:600000:${'0'.repeat(32)}:${'1'.repeat(64)}`;
  const site = {...visit('password-demo'), blockAction: 'password', blockPassword: verifier};
  const config = {sites: [site], rules: [block('password-rule', site.id, {allowPassword: true})]};
  const scenario = scenarioFor(site.id, config);
  scenario.actions.push({type: 'password', site: site.id, proofs: [verifier]});
  assert.deepEqual(check(config, at(13)), ['password-rule']);
});

test('extension preview starts at captured usage rather than demo balances and never mutates the captured history',()=>{
  const site=visit('youtube');
  const rule=block('cap',site.id,{kind:'budget',amount:40,period:120,method:'rolling'});
  const config={sites:[site],rules:[rule]};
  const capturedAt=new Date(2026,11,10,13,15,5).getTime();
  const snapshot={capturedAt,seeds:{cap:{spent:7,balance:33,history:[{start:capturedAt-7*60000,end:capturedAt}]}}};
  const scenario=scenarioFor(site.id,config,{live:true,snapshot});
  assert.equal(scenario.preset,'snapshot');
  assert.equal(scenario.date,'2026-12-10');
  assert.equal(scenario.time,'13:15:05');
  assert.equal(simulate(config,{start:capturedAt,seeds:scenario.seeds,actions:scenario.actions}).sites.youtube.budgets[0].balance,33);
  detachSnapshot(scenario);
  scenario.seeds.cap.spent=35;
  assert.equal(scenario.preset,'custom');
  assert.equal(scenario.seeds.cap.history,undefined);
  assert.equal(snapshot.seeds.cap.spent,7);
  assert.equal(snapshot.seeds.cap.history.length,1);
  const newer={capturedAt:capturedAt+60000,seeds:{cap:{spent:8,balance:32}}};
  const refreshed=scenarioFor(site.id,config,{live:true,snapshot:newer});
  assert.equal(refreshed.preset,'snapshot');
  assert.equal(refreshed.seeds.cap.spent,8);
  assert.equal(refreshed.time,'13:16:05');
});

test('one Preview password submit admits every eligible overlapping profile, but not firm or unverified rules',()=>{
  const verifier='pbkdf2-sha256:600000:'+'0'.repeat(32)+':'+'1'.repeat(64);
  const other='pbkdf2-sha256:600000:'+'0'.repeat(32)+':'+'2'.repeat(64);
  const sites=['firm','first','second','unverified'].map(id=>({...visit(id),blockAction:'password',
    blockPassword:id==='unverified'?other:verifier}));
  const config={sites,rules:sites.map(({id})=>block(`${id}-rule`,id,{allowPassword:id!=='firm'}))};
  const run=simulate(config,{start:new Date(2026,11,7,14,20),visitSite:'firm',actions:[
    {type:'open',site:'firm',url:'https://example.com/'},
    {type:'password',site:'firm',proofs:[verifier]},
  ]});
  assert.equal(run.visit.state,'blocked');
  assert.equal(run.sites.firm.state,'blocked');
  assert.equal(run.sites.first.state,'allowed');
  assert.equal(run.sites.second.state,'allowed');
  assert.equal(run.sites.unverified.state,'blocked');
});

test('Preview asks for overlapping wait actions in click, waiting, continue order',()=>{
  const sites=['finished','running','manual'].map(visit);
  const entry=(id,seconds,fields)=>block(`${id}-entry`,id,{kind:'entry',seconds,autoStart:true,autoContinue:false,...fields});
  const config={sites,rules:[
    entry('finished',5),
    entry('running',20),
    entry('manual',3,{autoStart:false}),
  ]};
  const start=new Date(2026,11,7,14,20).getTime();
  const actions=[{type:'open',site:'finished',url:'https://example.com/'},{type:'advance',seconds:6}];
  const run=()=>simulate(config,{start,visitSite:'finished',actions});
  assert.equal(run().visit.state,'click');
  assert.equal(run().visit.waitSeconds,14);
  actions.push({type:'continue',site:'finished'},{type:'click',site:'finished'},{type:'advance',seconds:3});
  const result=run();
  assert.equal(result.visit.state,'waiting');
  assert.equal(result.visit.waitSeconds,11);
  assert.equal(result.sites.finished.state,'continue');
  assert.equal(result.sites.manual.state,'continue');
  actions.push({type:'advance',seconds:11});
  assert.equal(run().visit.state,'continue');
  actions.push({type:'continue',site:'finished'});
  assert.equal(run().visit.state,'allowed');
});

test('a tab closed on an explicit Preview URL does not stay closed on a new synthetic page',()=>{
  const sites=[visit('selected'),{...visit('closer'),patterns:['close.example'],blockAction:'close'}];
  const config={sites,rules:[block('close-rule','closer')]};
  const run=simulate(config,{start:new Date(2026,11,7,14,20),visitSite:'selected',actions:[
    {type:'open',site:'selected',url:'https://close.example/'},
    {type:'open',site:'selected',url:''},
  ]});
  assert.equal(run.timeline[1].visit.id,'closer');
  assert.equal(run.timeline[1].visit.state,'closed');
  assert.equal(run.visit.id,'selected');
  assert.equal(run.visit.state,'allowed');
  assert.equal(run.sites.closer.response,null);
});

test('Preview forecasts page access separately from unfiltered access',()=>{
  const sites=[visit('gate'),{...visit('filter'),blockAction:'filter'}];
  const schedule=end=>[{days:[1],start:'14:00',end}];
  const config={sites,rules:[block('gate-rule','gate',{schedule:schedule('14:30')}),
    block('filter-rule','filter',{schedule:schedule('14:50')})]};
  const actions=[{type:'open',site:'gate',url:'https://example.com/'}];
  const run=(cfg=config)=>simulate(cfg,{start:new Date(2026,11,7,14,20),visitSite:'gate',actions}).visit;
  const pageReturn=new Date(2026,11,7,14,30).getTime(), unfiltered=new Date(2026,11,7,14,50).getTime();
  assert.equal(run().id,'gate');
  assert.equal(run().nextTime,pageReturn);
  assert.equal(run().unfilteredTime,unfiltered);
  actions.push({type:'advance',seconds:600});
  assert.equal(run().id,'filter');
  assert.equal(run().nextTime,pageReturn);
  assert.equal(run().unfilteredTime,unfiltered);
  actions.pop();
  const allDayFilter={...config,rules:[config.rules[0],{...config.rules[1], schedule:allDay}]};
  assert.equal(run(allDayFilter).nextTime,pageReturn);
  assert.equal(run(allDayFilter).unfilteredTime,null);
});

function withAdvanced(sets, sites = [], rules = [], general = {}) {
  const options = {...general,numSets:String(sets.length)};
  sets.forEach((set,i)=>{
    const fields = {timerId:`88888888-8888-4888-8888-${String(i+1).padStart(12,'0')}`,sites:'example.com',
      days:Array(7).fill(true),times:'0000-2400',activeBlock:true,...set};
    for (const [key,value] of Object.entries(fields)) options[key+(i+1)] = value;
  });
  return compileInstalledRules({sites,rules,legacy:{sets:sets.map((_,i)=>i+1),options}});
}

test('a higher-priority Advanced filter can open a page while a later set still blocks',()=>{
  const filter={times:'1430-1500',applyFilter:true}, hard={times:'0000-2400'};
  const start=new Date(2026,11,7,14,20).getTime(), openAt=start+600_000;
  for (const [sets,expected] of [[[filter,hard],openAt],[[hard,filter],null]]) {
    const cfg=withAdvanced(sets), site=cfg.sites[0].id;
    const run=simulate(cfg,{start,visitSite:site,actions:[
      {type:'open',site,url:'https://example.com/'},{type:'advance',seconds:600}]});
    assert.equal(run.timeline[1].visit.nextTime,expected);
    assert.equal(run.visit.response.action,expected ? 'filter' : 'block');
    assert.equal(run.visit.unfilteredTime,null);
  }
});

test('a future Advanced filter minimum changes Preview and live access forecasts',()=>{
  const native=visit('native');
  const nativeGate=block('native-gate',native.id,{schedule:[{days:[1],start:'14:00',end:'14:35'}]});
  const start=new Date(2026,11,7,14,20).getTime(), opening=start+15*60_000;
  const filter={times:'1430-1431',applyFilter:true,minBlock:'10'};
  const open={type:'open',site:native.id,url:'https://example.com/'};
  for (const [label,sets,delay] of [
    ['native gate does not suppress the minimum',[filter],5],
    ['the minimum keeps the earlier filter ahead of a later hard block',[filter,{times:'1432-1438'}],5],
    ['earlier Advanced set suppresses the whole filter band',[{times:'1430-1432'},filter],0],
    ['an earlier Advanced wait suppresses the filter band',[{times:'1430-1432',blockURL:'delayed.html?$S&$U',delaySecs:'600'},filter],0],
    ['minimum starts only when the earlier Advanced set releases',[{times:'1430-1431'},{...filter,times:'1430-1432'}],6],
    ['navigation-only filter cannot start on an uninterrupted visit',[{...filter,activeBlock:false}],0],
    ['filter minimum renews while the set still owns the effect',[{...filter,times:'1430-1441'}],15],
  ]) {
    const cfg=withAdvanced(sets,[native],[nativeGate]);
    const unfiltered=opening+delay*60_000;
    const result=simulate(cfg,{start,visitSite:native.id,actions:[open,{type:'advance',seconds:15*60}]});
    assert.equal(result.timeline[1].visit.nextTime,opening,label);
    assert.equal(result.timeline[1].visit.unfilteredTime,unfiltered,label);
    assert.equal(result.visit.response?.action,delay ? 'filter' : undefined,label);

    const engine=createEngine(cfg,{start,requireGate:true});
    const ids=cfg.sites.map(site=>site.id);
    engine.applyAll(ids.map(site=>({...open,site,tab:1,gated:true})));
    const filterId=cfg.sites.find(site=>site.blockAction==='filter').id;
    assert.equal(engine.nextAccessTime(ids,{tabId:1}),opening,label);
    assert.equal(engine.nextAccessTime(ids,{includeFilters:true,tabId:1}),unfiltered,label);
    assert.equal(engine.nextAccessTime(ids,{filterGates:new Set([filterId]),tabId:1}),unfiltered,label);
  }
});

test('an automatic Advanced delay hands the tab to the next filter at completion, not at schedule end',()=>{
  const native=visit('native'), start=new Date(2026,11,7,14).getTime();
  const opening=start+7*60_000;
  const cfg=withAdvanced([
    {times:'1400-1405',blockURL:'delayed.html?$S&$U',delaySecs:'60',delayCancel:false,delayAutoLoad:true},
    {times:'1400-1406',applyFilter:true,minBlock:'5'},
  ],[native],[block('native-gate',native.id,{schedule:[{days:[1],start:'14:00',end:'14:07'}]})]);
  const filter=cfg.sites.find(site=>site.blockAction==='filter').id;
  for (const path of ['/article','/lb-custom']) {
    const {timeline,visit:result}=simulate(cfg,{start,visitSite:native.id,actions:[
      {type:'open',site:native.id,url:'https://example.com'+path,focused:true},
      {type:'advance',seconds:60},{type:'advance',seconds:360},
    ]});
    assert.equal(timeline[1].visit.nextTime,opening,path);
    assert.equal(timeline[1].visit.unfilteredTime,opening,path);
    assert.equal(timeline[1].sites[filter].minBlockUntil,null,path);
    assert.equal(timeline.find(row=>row.time===start+60_000).sites[filter].minBlockUntil,start+360_000,path);
    assert.equal(result.state,'allowed',path);
  }
});

test('another tab can start the Advanced filter minimum while the queried tab waits',()=>{
  const native=visit('native'), bandStart=new Date(2026,11,7,14).getTime();
  const start=bandStart-60_000, opening=bandStart+7*60_000;
  const cfg=withAdvanced([
    {sites:'example.com/delayed',times:'1400-1405',blockURL:'delayed.html?$S&$U',delaySecs:'240',delayCancel:false,delayAutoLoad:true},
    {times:'1400-1405',applyFilter:true,minBlock:'5'},
  ],[native],[block('native-gate',native.id,{schedule:[{days:[1],start:'13:59',end:'14:07'}]})]);
  const filter=cfg.sites.find(site=>site.blockAction==='filter').id;
  const {timeline,visit:result}=simulate(cfg,{start,visitSite:native.id,actions:[
    {type:'open',site:native.id,url:'https://example.com/delayed',focused:true},
    {type:'open',site:native.id,tab:'second',url:'https://example.com/other'},
    {type:'advance',seconds:300},{type:'advance',seconds:180},
  ]});
  assert.equal(timeline[1].visit.unfilteredTime,bandStart+9*60_000);
  assert.equal(timeline[2].sites[filter].minBlockUntil,null,'neither tab has started the minimum yet');
  assert.equal(timeline[2].visit.nextTime,opening);
  assert.equal(timeline[2].visit.unfilteredTime,opening);
  assert.equal(timeline.find(row=>row.time===bandStart).sites[filter].minBlockUntil,bandStart+5*60_000);
  assert.equal(timeline.find(row=>row.time===bandStart+4*60_000).sites[filter].minBlockUntil,bandStart+5*60_000);
  assert.equal(result.state,'allowed');
});

test('a projected close during Advanced grace does not open the requested URL',()=>{
  const closeAt=new Date(2026,11,7,14).getTime(), start=closeAt-5000;
  for (const [times,expected] of [['0000-2400',null],['1359-1401',closeAt+120_000]]) {
    const cfg=withAdvanced([{times:'1400-1402',closeTab:true,waitSecs:'30'},{times}]);
    const ids=cfg.sites.map(site=>site.id), site=ids[1], url='https://example.com/article';
    const result=simulate(cfg,{start,visitSite:site,actions:[
      {type:'open',site,url},{type:'advance',seconds:5},
    ]});
    assert.equal(result.timeline[1].visit.state,'blocked');
    assert.equal(result.timeline[1].visit.nextTime,expected);
    assert.equal(result.visit.state,'closed');

    const live=createEngine(cfg,{start,requireGate:true});
    live.applyAll(ids.map(site=>({type:'open',site,url,tab:1,loadedTime:start,gated:true,waitGate:true})));
    assert.equal(live.nextAccessTime(ids,{tabId:1}),expected);
  }
});

test('a shared filter minimum follows the secondary tab after departure',()=>{
  const departureAt=new Date(2026,11,7,14).getTime(), start=departureAt-60_000;
  const primary='https://example.com/primary', landing='https://landing.example/';
  const schedule=(start,end)=>[{days:[1],start,end}];
  const nativeGate={...visit('native'),patterns:['example.com/primary']};
  for (const family of ['Advanced','native']) for (const destination of [null,'https://outside.example/',landing]) {
    const label=`${family} ${destination ?? 'close'}`, blockedUntil=departureAt+7*60_000;
    // A redirect can establish contact with a shared set even when its
    // source document has never matched that set.
    const secondaryPattern=(destination===landing ? 'secondary.example' : 'example.com')+'/secondary';
    const secondary='https://'+secondaryPattern;
    const minStartedAt=departureAt+(destination===landing ? 1 : 4)*60_000;
    const minUntil=minStartedAt+5*60_000;
    const sets=[{sites:'example.com/primary',times:'1359-1404'}];
    const sites=[nativeGate], rules=[block('native-gate',nativeGate.id,{schedule:schedule('13:59','14:07')})];
    if (family==='Advanced') sets.push({sites:secondaryPattern,times:'1400-1410',
      ...(destination ? {blockURL:destination} : {closeTab:true})});
    else {
      sites.push({...visit('depart'),patterns:[secondaryPattern],
        blockAction:destination ? 'redirect' : 'close',redirectUrl:destination});
      rules.push(block('depart-rule','depart',{schedule:schedule('14:00','14:10')}));
    }
    sets.push({sites:'example.com landing.example',times:'1401-1405',applyFilter:true,minBlock:'5'});
    const cfg=withAdvanced(sets,sites,rules), filter=cfg.sites.find(site=>site.blockAction==='filter').id;
    const visitSite=nativeGate.id;
    const result=simulate(cfg,{start,visitSite,actions:[
      {type:'open',site:visitSite,url:primary},
      {type:'open',site:visitSite,tab:'second',url:secondary},
      {type:'advance',seconds:10*60},
    ]});
    assert.equal(result.timeline[2].visit.nextTime,blockedUntil,label);
    assert.equal(result.timeline[2].visit.unfilteredTime,Math.max(blockedUntil,minUntil),label);
    assert.equal(result.timeline.findLast(row=>row.time===minStartedAt).sites[filter].minBlockUntil,minUntil,label);

    const live=createEngine(cfg,{start,requireGate:true});
    const ids=cfg.sites.map(site=>site.id);
    live.applyAll(ids.flatMap(site=>[
      {type:'open',site,tab:1,url:primary,gated:true,waitGate:true},
      {type:'open',site,tab:2,url:secondary},
    ]));
    assert.equal(live.nextAccessTime(ids,{tabId:1}),blockedUntil,label);
    assert.equal(live.nextAccessTime(ids,{tabId:1,includeFilters:true}),Math.max(blockedUntil,minUntil),label);
    live.advanceTo(departureAt,{sampled:false});
    live.applyAll(ids.map(site=>destination
      ? {type:'activity',site,tab:2,url:destination}
      : {type:'close',site,tab:2}));
    live.advanceTo(minStartedAt,{sampled:false});
    assert.equal(live.snapshot()[filter].minBlockUntil,minUntil,label);
  }
});

test('a canonical redirect landing starts a shared regex minimum only in scope',()=>{
  const start=new Date(2026,11,7,13,59).getTime(), landingAt=start+60_000, minimumAt=start+120_000;
  const primary='https://primary.example/', secondary='https://secondary.example/', landing='https://landing.example';
  const cfg=withAdvanced([
    {sites:'primary.example',times:'1359-1404'},
    {sites:'secondary.example',times:'1400-1410',blockURL:landing},
    {sites:'',regexpBlock:'^https://(primary[.]example|landing[.]example)/',times:'1401-1402',minBlock:'5',activeTabMode:'1'},
  ]);
  const ids=cfg.sites.map(site=>site.id), [site,,shared]=ids;
  for (const active of [true,false]) {
    const minimumUntil=active ? minimumAt+300_000 : null;
    const opening=minimumUntil ?? start+300_000;
    const preview=simulate(cfg,{start,visitSite:site,actions:[
      {type:'open',site,url:primary,active:true},
      {type:'open',site,tab:'second',url:secondary,active},
      {type:'advance',seconds:120},
      {type:'advance',seconds:(opening-minimumAt)/1000},
    ]});
    const minimum=preview.timeline.findLast(row=>row.time===minimumAt).sites[shared];
    assert.equal(preview.timeline[2].visit.nextTime,opening);
    assert.equal(minimum.tabs.find(tab=>tab.id==='second').url,landing+'/');
    assert.equal(minimum.minBlockUntil,minimumUntil);
    assert.equal(preview.visit.state,'allowed');

    const live=createEngine(cfg,{start,requireGate:true});
    live.applyAll(ids.flatMap(site=>[
      {type:'open',site,tab:1,url:primary,active:true,gated:true},
      {type:'open',site,tab:2,url:secondary,active},
    ]));
    assert.equal(live.nextAccessTime(ids,{tabId:1}),opening);
    live.advanceTo(landingAt,{sampled:false});
    live.applyAll(ids.map(site=>({type:'activity',site,tab:2,url:landing+'/',active})));
    live.advanceTo(minimumAt,{sampled:false});
    assert.equal(live.snapshot()[shared].minBlockUntil,minimumUntil);
  }
});

test('a fresh request after departure can owe a shared minimum the old document did not',()=>{
  const start=new Date(2026,11,7,13,59).getTime(), opening=start+420_000;
  const url='https://primary.example/';
  const cfg=withAdvanced([
    {sites:'primary.example',times:'1359-1400'},
    {sites:'primary.example',times:'1400-1401',blockURL:'https://away.example/'},
    {sites:'second.example',times:'1401-1402',blockURL:'https://landing.example/'},
    {sites:'primary.example landing.example',times:'1400-1402',activeBlock:false,minBlock:'5'},
  ]);
  const [site,,,shared]=cfg.sites.map(site=>site.id);
  const run=simulate(cfg,{start,visitSite:site,actions:[
    {type:'open',site,url},{type:'open',site,tab:'second',url:'https://second.example/'},
    {type:'advance',seconds:120},{type:'advance',seconds:180},
    {type:'return',site},{type:'advance',seconds:120},
  ]});
  assert.equal(run.timeline[2].visit.nextTime,opening);
  const landing=run.timeline.findLast(row=>row.time===start+120_000);
  assert.equal(landing.visit.departure.revisitTime,opening);
  assert.equal(landing.sites[shared].minBlockUntil,opening);
  assert.equal(run.timeline.find(row=>row.label==='Visit: return').visit.state,'blocked');
  assert.equal(run.visit.state,'allowed');
});

test('a secondary tab starts the shared filter minimum at its first successful automatic return',()=>{
  const bandStart=new Date(2026,11,7,14).getTime(), start=bandStart-60_000, opening=bandStart+420_000;
  const native={...visit('primary'),patterns:['example.com/primary']};
  const schedule=[{days:[1],start:'13:59',end:'14:07'}];
  for (const [retrySecs,redirectBand,returnedAfter] of [[90,'1400-1401',90],[17,'1400-1403',187]]) {
    const cfg=withAdvanced([
      {sites:'example.com/primary',times:'1359-1404'},
      {sites:'example.com/secondary',times:redirectBand,blockURL:'https://outside.example/lb-custom',reloadSecs:String(retrySecs)},
      {times:'1401-1405',applyFilter:true,minBlock:'5'},
    ],[native],[block('primary-gate',native.id,{schedule})]);
    const url='https://example.com/primary', filter=cfg.sites.find(site=>site.blockAction==='filter').id;
    const returnedAt=bandStart+returnedAfter*1000, unfilteredAt=Math.max(opening,returnedAt+300_000);
    const run=simulate(cfg,{start,visitSite:native.id,actions:[
      {type:'open',site:native.id,url},
      {type:'open',site:native.id,tab:'second',url:'https://example.com/secondary'},
      {type:'advance',seconds:60},
      {type:'advance',seconds:returnedAfter},
      {type:'advance',seconds:540-returnedAfter},
    ]});
    assert.equal(run.timeline[2].visit.unfilteredTime,unfilteredAt);
    const duringBreak=run.timeline.findLast(row=>row.time===bandStart);
    assert.equal(duringBreak.visit.nextTime,opening);
    assert.equal(duringBreak.visit.unfilteredTime,unfilteredAt);
    assert.equal(run.timeline.findLast(row=>row.time===returnedAt).sites[filter].minBlockUntil,returnedAt+300_000);
    assert.equal(run.visit.state,'allowed');
  }
});

test('a future custom retry re-arms a secondary tab’s navigation-only shared minimum',()=>{
  const start=new Date(2026,11,7,13,59).getTime(), url='https://primary.example/';
  for (const [destination,opening] of [['lb-custom',start+450_000],['break',start+240_000]]) {
    const cfg=withAdvanced([
      {sites:'primary.example',times:'1359-1400'},
      {sites:'primary.example',times:'1400-1403',blockURL:'https://away.example/'},
      {sites:'second.example',times:'1400-1401',blockURL:`https://second-away.example/${destination}`,reloadSecs:'90'},
      {sites:'primary.example second.example',times:'1401-1402',activeBlock:false,minBlock:'5'},
    ]);
    const [site,,,shared]=cfg.sites.map(site=>site.id);
    const {timeline,visit:result}=simulate(cfg,{start,visitSite:site,actions:[
      {type:'open',site,url},{type:'open',site,tab:'second',url:'https://second.example/'},
      {type:'advance',seconds:(opening-start)/1000},{type:'return',site},
    ]});
    assert.equal(timeline[2].visit.nextTime,opening,destination);
    assert.equal(timeline.findLast(row=>row.time===start+60_000).visit.departure.revisitTime,opening,destination);
    if (destination==='lb-custom')
      assert.equal(timeline.findLast(row=>row.time===start+150_000).sites[shared].minBlockUntil,opening);
    assert.equal(result.state,'allowed',destination);
  }
});

test('forecasting a permanent gate does not synchronize repeating admissions',{timeout:5000},async t=>{
  const previousTZ=process.env.TZ;
  process.env.TZ='UTC';
  t.after(()=>{
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ=previousTZ;
  });
  const start=Date.UTC(2026,11,7,18);
  const password={sites:'gate.example',blockURL:'password.html?$S&$U',passwordRequire:'3',passwordSetSpec:'sample'};
  const delay={blockURL:'delayed.html?$S&$U',delaySecs:'5',delayCancel:false,delayAutoLoad:true};
  const waits=[
    {sites:'first.example',delayAllowMins:'10',...delay},
    {sites:'second.example',delayAllowMins:'14',...delay},
  ];
  const overlap='gate.example first.example second.example';
  const complementary=[{...password,times:'1200-2400'},{...password,times:'0000-1200'}];
  const unowed={sites:overlap,blockURL:'https://away.example/',times:'0900-1700',activeBlock:false,minBlock:'5'};
  const filter={sites:overlap,applyFilter:true,times:'1700-2000',minBlock:'5'};
  const cases=[
    withAdvanced([password,...waits,{...unowed,sites:'redirect.example'}]),
    // No one set is permanent: only pruning the ineligible shared edge
    // avoids waiting for all three admission/schedule clocks to align.
    withAdvanced([...complementary,...waits,unowed]),
    withAdvanced([password,...waits,filter]),
    withAdvanced([{sites:'gate.example',applyFilter:true,times:'1801-1810'},...complementary,...waits,filter]),
    withAdvanced([...complementary,...waits,filter]),
    withAdvanced([{...password,times:'1200-1801,1802-2400'},{...password,times:'0000-1200'},...waits,filter]),
  ];
  const urls=['gate','first','second','redirect'].map(host=>`https://${host}.example/`);
  const source=`
    import {parentPort,workerData} from 'node:worker_threads';
    const {createEngine}=await import(workerData.kernel);
    const {cases,urls,start}=workerData;
    for (const [index,cfg] of cases.entries()) {
      const ids=cfg.sites.map(site=>site.id), gate=cfg.sites.find(site=>site.blockAction==='password').id;
      const engine=createEngine(cfg,{start,requireGate:true});
      engine.applyAll(ids.flatMap(site=>urls.map((url,i)=>({type:'open',site,tab:i+1,url,gated:true,waitGate:true}))));
      const {response,passwordAvailable}=engine.snapshot()[gate].tabs.find(tab=>tab.id===1);
      const opening=engine.nextAccessTime(ids,{tabId:1});
      let sharedAction, minimumUntil, releasedAction;
      if (index >= 2) {
        engine.advanceTo(start+5000,{sampled:false});
        const shared=engine.snapshot()[ids.at(-1)];
        sharedAction=shared.tabs.find(tab=>tab.id===2).response?.action;
        minimumUntil=shared.minBlockUntil;
      }
      if (opening != null) {
        engine.advanceTo(opening,{sampled:false});
        releasedAction=engine.snapshot()[ids[0]].tabs.find(tab=>tab.id===1).response?.action;
      }
      parentPort.postMessage({index,action:response?.action,passwordAvailable,opening,sharedAction,minimumUntil,releasedAction});
    }
  `;
  const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(source)),{workerData:{
    kernel:new URL('../prototype/simulation.mjs',import.meta.url).href,cases,urls,start,
  }});
  t.after(()=>worker.terminate());
  // Wait for the whole batch; rapid consecutive worker messages can arrive
  // before a new one-shot listener is registered.
  const results=[];
  worker.on('message',result=>results.push(result));
  const [code]=await once(worker,'exit',{signal:t.signal});
  assert.equal(code,0);
  assert.deepEqual(results,cases.map((_,index)=>({
    index,action:'password',passwordAvailable:true,opening:index===3 || index===5 ? start+60_000 : null,
    sharedAction:index>=2 ? 'filter' : undefined,minimumUntil:index>=2 ? start+305_000 : undefined,
    releasedAction:index===3 ? 'filter' : undefined,
  })));
});

test('a continuous Advanced gate can still release into an override after a distant lockdown',()=>{
  const start=new Date(2026,11,7,18).getTime(), opening=start+35*24*3600_000;
  const cfg=withAdvanced([{allowOverride:true,allowOverLock:false}]);
  const [site]=cfg.sites, [rule]=cfg.rules;
  const engine=createEngine(cfg,{start,requireGate:true});
  engine.apply({type:'open',site:site.id,tab:1,url:'https://example.com/',gated:true});
  engine.setLockdowns([rule.id],opening);
  engine.setOverride(opening+60_000);
  assert.equal(engine.snapshot()[site.id].state,'blocked');
  assert.equal(engine.nextAccessTime([site.id],{tabId:1}),opening);
  engine.advanceTo(opening,{sampled:false});
  assert.equal(engine.snapshot()[site.id].state,'allowed');
});

test('departing a blocked document re-arms a later navigation-only rule for the original page',()=>{
  const url='https://example.com/', start=new Date(2026,11,7,13,59).getTime();
  const native=visit('initial'), schedule=[{days:[1],start:'13:59',end:'14:00'}];
  const cfg=withAdvanced([
    {times:'1400-1402',blockURL:'about:blank'},
    {times:'1400-1500',activeBlock:false},
  ],[native],[block('initial-band',native.id,{schedule})]);
  const opening=new Date(2026,11,7,15).getTime();
  const run=simulate(cfg,{start,visitSite:native.id,actions:[
    {type:'open',site:native.id,url},{type:'advance',seconds:60},
    {type:'advance',seconds:3600},{type:'return',site:native.id},
  ]});
  assert.equal(run.timeline[1].visit.nextTime,opening);
  assert.equal(run.timeline.findLast(row=>row.time===start+60_000).visit.departure.revisitTime,opening);
  assert.equal(run.visit.state,'allowed');
});

test('a fresh request for a custom block token ignores another tab’s navigation eligibility',()=>{
  const start=new Date(2026,11,7,13,59).getTime(), url='https://example.com/';
  const cfg=withAdvanced([{sites:'example.com ~News',titleOnly:true,times:'1400-1500',activeBlock:false,
    blockURL:'https://outside.example/lb-custom?keyword=$K'}]);
  const [site]=cfg.sites, engine=createEngine(cfg,{start,requireGate:true});
  engine.apply({type:'open',site:site.id,url,tab:2,title:'News'});
  engine.advanceTo(start+360_000);
  assert.equal(engine.snapshot()[site.id].state,'allowed');
  assert.equal(engine.nextAccessTime([site.id],{revisit:{id:1,url,blockedSite:site.id,keyword:'News'}}),
    new Date(2026,11,7,15).getTime());
});

test('Return forecasts preserve only a password admission still valid on the original page',()=>{
  const start=new Date(2026,11,7,14,20).getTime(), url='https://example.com/article';
  for (const [action,end,expected] of [['blank','14:22',120],['blank','14:31',null],['redirect','14:22',null]]) {
    const site={...visit('departure'),blockAction:action,redirectUrl:'https://outside.example/'};
    const schedule=[{days:[1],start:'14:21',end}];
    const cfg=withAdvanced([{blockURL:'password.html?$S&$U',passwordRequire:'3',passwordSetSpec:'sample',delayAllowMins:'10'}],
      [site],[block('departure-band',site.id,{schedule})]);
    const password=cfg.sites.find(site=>site.blockAction==='password').id;
    const run=simulate(cfg,{start,visitSite:site.id,actions:[
      {type:'open',site:site.id,url},{type:'password',site:password,classicVerifiedSites:[password]},
      {type:'advance',seconds:60},{type:'advance',seconds:end==='14:31'?600:60},{type:'return',site:site.id},
    ]});
    const departed=run.timeline.findLast(row=>row.time===start+60_000).visit;
    assert.equal(departed.state,'departed');
    assert.equal(departed.departure.revisitTime,expected==null ? null : start+expected*1000);
    assert.equal(run.visit.state,expected==null ? 'blocked' : 'allowed');
  }
});

test('Return follows a same-host landing delay that replaces the original password admission',()=>{
  const start=new Date(2026,11,7,14,20).getTime(), url='https://example.com/article';
  const site={...visit('departure'),patterns:['example.com/article'],blockAction:'redirect',redirectUrl:'https://example.com/break'};
  const schedule=[{days:[1],start:'14:21',end:'14:23'}];
  for (const delayTimes of ['1422-1423','1424-1425']) {
    const cfg=withAdvanced([
      {sites:'example.com/article',blockURL:'password.html?$S&$U',passwordRequire:'3',passwordSetSpec:'sample',delayAllowMins:'10'},
      {sites:'example.com/break',times:delayTimes,blockURL:'delayed.html?$S&$U',delaySecs:'5',delayCancel:false,delayAutoLoad:true,delayAllowMins:'1'},
    ],[site],[block('departure-band',site.id,{schedule})]);
    const password=cfg.sites.find(site=>site.blockAction==='password').id;
    const {timeline,visit:result}=simulate(cfg,{start,visitSite:site.id,actions:[
      {type:'open',site:site.id,url},{type:'password',site:password,classicVerifiedSites:[password]},
      {type:'advance',seconds:60},{type:'advance',seconds:120},{type:'return',site:site.id},
    ]});
    const departed=timeline.findLast(row=>row.time===start+60_000).visit;
    const replaced=delayTimes==='1422-1423';
    assert.equal(departed.state,'departed');
    assert.equal(departed.departure.revisitTime,replaced ? null : start+180_000);
    assert.equal(result.state,replaced ? 'blocked' : 'allowed');
    if (replaced) assert.equal(result.response.action,'password');
  }
});

test('an Advanced filter bypassed for its entire band never starts a forecast minimum',()=>{
  const native=visit('native');
  const cfg=withAdvanced([{times:'1430-1431',applyFilter:true,minBlock:'10',allowOverride:true}],[native],
    [block('native-gate',native.id,{schedule:[{days:[1],start:'14:00',end:'14:35'}]})]);
  const start=new Date(2026,11,7,14,20).getTime(), opening=start+15*60_000;
  const engine=createEngine(cfg,{start,requireGate:true});
  const ids=cfg.sites.map(site=>site.id);
  engine.applyAll(ids.map(site=>({type:'open',site,tab:1,url:'https://example.com/',gated:true})));
  engine.setOverride(start+12*60_000);
  assert.equal(engine.nextAccessTime(ids,{includeFilters:true,tabId:1}),opening);
});

test('access forecasts respect mixed clocks and distant lockdowns across US Eastern DST',t=>{
  const previousTZ=process.env.TZ;
  process.env.TZ='America/New_York';
  t.after(()=>{
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ=previousTZ;
  });
  const native=visit('native');
  const cfg=withAdvanced([{times:'1430-1431',applyFilter:true,minBlock:'10'}],[native],
    [block('native-gate',native.id,{schedule:[]})]);
  const start=Date.parse('2026-02-01T14:20:00-05:00');
  const ids=cfg.sites.map(site=>site.id), filter=cfg.sites.find(site=>site.blockAction==='filter').id;
  const unfiltered=Date.parse('2026-04-01T14:40:00-04:00');
  for (const opening of [Date.parse('2026-04-01T14:35:00-04:00'),Date.parse('2026-04-01T15:00:00-04:00')]) {
    const engine=createEngine(cfg,{start,requireGate:true});
    engine.applyAll(ids.map(site=>({type:'open',site,tab:1,url:'https://example.com/',gated:true,waitGate:true})));
    engine.apply({type:'lockdown',site:native.id,minutes:(opening-start)/60_000});
    assert.equal(engine.nextAccessTime(ids,{tabId:1}),opening);
    assert.equal(engine.nextAccessTime(ids,{tabId:1,includeFilters:true}),Math.max(opening,unfiltered));
    assert.equal(engine.nextAccessTime(ids,{tabId:1,filterGates:new Set([filter])}),Math.max(opening,unfiltered));
  }

  for (const [start, times, websiteBands, opening] of [
    ['2026-02-01T00:30:00-05:00','0100-0300',[['02:00','24:00']],'2026-03-08T01:00:00-05:00'],
    ['2026-07-01T00:30:00-04:00','0200-0300',[['00:00','01:00'],['02:00','24:00']],'2026-11-01T01:00:00-04:00'],
    ['2026-02-01T00:30:00-05:00','0100-0400',[['02:00','24:00']],null],
  ]) {
    const schedule=websiteBands.map(([start,end])=>({days:allDay[0].days,start,end}));
    const cfg=withAdvanced([{times}],[native],[block('native-gate',native.id,{schedule})],{clockOffset:'60'});
    const ids=cfg.sites.map(site=>site.id), engine=createEngine(cfg,{start:Date.parse(start),requireGate:true});
    engine.applyAll(ids.map(site=>({type:'open',site,tab:1,url:'https://example.com/',gated:true,waitGate:true})));
    const time=opening==null ? null : Date.parse(opening);
    assert.equal(engine.nextAccessTime(ids,{tabId:1}),time,`${start} ${times}`);
    if (time!=null) {
      engine.advanceTo(time-1,{sampled:false});
      assert.ok(ids.some(id=>engine.snapshot()[id].state==='blocked'));
      engine.advanceTo(time,{sampled:false});
      assert.ok(ids.every(id=>engine.snapshot()[id].state==='allowed'));
    }
  }
});

test('an uninterrupted visit does not owe a second navigation-only band in its opening forecast',()=>{
  const site=visit('native');
  const cfg=withAdvanced([{times:'1400-1410,1430-1600',activeBlock:false}],[site],
    [block('native-gate',site.id,{schedule:[{days:[1],start:'14:00',end:'15:00'}]})]);
  const start=new Date(2026,11,7,14,5).getTime();
  const actions=[{type:'open',site:site.id,url:'https://example.com/'},{type:'advance',seconds:55*60}];
  const run=simulate(cfg,{start,visitSite:site.id,actions});
  assert.equal(run.timeline[1].visit.nextTime,start+55*60_000);
  assert.equal(run.visit.state,'allowed');
  actions.push({type:'open',site:site.id,url:'https://example.com/another'});
  assert.equal(simulate(cfg,{start,visitSite:site.id,actions}).visit.nextTime,start+115*60_000);
});

test('a fresh excluded filter URL uses the fallback gate; a fragment or a file does not match the manifest exclusion',()=>{
  const site={...visit('soft'),blockAction:'filter',legacyMatch:true,patterns:[],regexBlock:'.*'};
  const cfg={sites:[site],rules:[block('soft-rule',site.id)]};
  for (const [url,fallback] of [['https://example.com/lb-custom',true],['https://example.com/?mode=lb-custom',true],
    ['https://example.com/#lb-custom',false],['file:///lb-custom.html',false]]) {
    const start=new Date(2026,11,7,14,20).getTime();
    const run=simulate(cfg,{start,visitSite:site.id,actions:[{type:'open',site:site.id,url}]});
    assert.equal(run.visit.response.action,fallback ? 'block' : 'filter',url);
    assert.equal(run.visit.nextTime,fallback ? null : start,url);
  }
});

test('Preview resolves the actual redirect and allows an overlapping password on a self-redirect gate',()=>{
  const url='https://example.com/story', start=new Date(2026,11,7,14,20).getTime();
  const cfg=withAdvanced([{sites:'example.com ~News',titleOnly:true,blockURL:'https://break.example/?set=$S&word=$K&article=$U'}]);
  const site=cfg.sites[0].id;
  const run=simulate(cfg,{start,visitSite:site,actions:[{type:'open',site,url,title:'News today'}]});
  assert.equal(run.visit.response.redirectUrl,'https://break.example/?set=1&word=News&article='+url);
  const self={...visit('self'),blockAction:'redirect',redirectUrl:url};
  const password=withAdvanced([{blockURL:'password.html?$S&$U',passwordRequire:'3',passwordSetSpec:'sample'}],
    [self],[block('self-rule','self')]);
  const proof=legacySiteId(password.legacy.options.timerId1);
  const replay=simulate(password,{start,visitSite:self.id,actions:[
    {type:'open',site:self.id,url},{type:'password',site:self.id,classicVerifiedSites:[proof]}]});
  assert.equal(replay.timeline[1].visit.response.action,'block');
  assert.deepEqual(replay.timeline[1].visit.passwordSites,[proof]);
  assert.equal(replay.sites[proof].passwordGranted,true);
  assert.equal(replay.visit.state,'blocked','the native self-redirect is still firm');
});
