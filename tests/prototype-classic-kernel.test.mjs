import test from 'node:test';
import assert from 'node:assert/strict';
import {createEngine, convertCheckpoint, simulate} from '../prototype/simulation.mjs';
import {compileInstalledRules, legacyRuleId, legacySiteId} from '../prototype/installed-rules.mjs';

const at = new Date(2026, 11, 7, 14, 20, 10).getTime();
const timer = n => `88888888-8888-4888-8888-${String(n).padStart(12,'0')}`;
const rule = n => legacyRuleId(timer(n));
const site = n => legacySiteId(timer(n));
function profile(sets, general = {}) {
  const options = {numSets:String(sets.length), ...general};
  sets.forEach((fields,i) => {
    for (const [key,value] of Object.entries({timerId:timer(i+1),sites:'example.test',days:Array(7).fill(true),times:'',activeBlock:true,countFocus:false,rollover:false,...fields}))
      options[key+(i+1)] = value;
  });
  return {sites:[],rules:[],legacy:{sets:sets.map((_,i)=>i+1),options}};
}
const view = (engine,n=1) => engine.snapshot()[site(n)];
const visit = (engine,url='https://example.test/',options={}) => engine.apply({type:'open',site:site(1),url,focused:true,...options});
const seconds = (engine,n) => engine.apply({type:'advance',seconds:n});
const spent = (engine,n=1) => view(engine,n).budgets[0].spent;

test('countAllowed spends and protects settings without blocking the exception document', () => {
  const engine = createEngine(profile([{sites:'example.test +example.test/free',countAllowed:true,limitMins:'1',limitPeriod:'300',prevOpts:true}]),{start:at});
  visit(engine,'https://www.example.test/free/lesson');
  seconds(engine,90);
  assert.equal(spent(engine),1.5);
  assert.equal(view(engine).state,'allowed');
  assert.equal(view(engine).tabs[0].countOnly,true);
  assert.equal(engine.protectsSettings(rule(1)),true);
  engine.apply({type:'activity',site:site(1),url:'https://example.test/other'});
  assert.equal(view(engine).state,'blocked');
  engine.apply({type:'close',site:site(1)});
  assert.equal(engine.protectsSettings(rule(1)),true);
  assert.equal(engine.checkpoint().statistics[rule(1)].total,90_000);
});

test('keyword, active-tab scope and disabled status do not exclude Classic lifetime or allowance accounting', () => {
  const engine = createEngine(profile([{sites:'example.test ~lesson',titleOnly:true,allowKeywords:true,activeTabMode:1,disable:true,limitMins:'1',limitPeriod:'3600'}]),{start:at});
  visit(engine,'https://example.test/',{title:'Lesson',active:false,metadataUnknown:true});
  seconds(engine,120);
  assert.equal(spent(engine),2);
  assert.equal(engine.checkpoint().statistics[rule(1)].total,120_000);
  assert.equal(view(engine).state,'allowed');
  assert.equal(engine.protectsSettings(rule(1)),false);
});

test('a spent budget triggers a delay, admission expires, and admitted time still counts', () => {
  const engine = createEngine(profile([{limitMins:'1',limitPeriod:'3600',blockURL:'delayed.html?$S&$U',delaySecs:'10',delayAutoLoad:true,delayCancel:false,delayFirst:true,delayFirstMode:0,delayAllowMins:'1'}]),{start:at});
  visit(engine);
  seconds(engine,60);
  assert.equal(view(engine).state,'waiting');
  assert.equal(view(engine).gate,'entry');
  seconds(engine,10);
  assert.equal(view(engine).state,'allowed');
  assert.equal(view(engine).tabs[0].admissionUntil,at+130_000);
  engine.apply({type:'activity',site:site(1),url:'https://www.example.test/another'});
  assert.equal(view(engine).tabs[0].admitted,true);
  seconds(engine,60);
  assert.equal(spent(engine),2);
  assert.equal(view(engine).state,'waiting');
});

for (const [name,delayFirst,delayFirstMode,expected] of [['page',false,0,['waiting','allowed']],['host',true,0,['allowed','waiting']],['set',true,1,['allowed','allowed']]]) {
  test(`delay permission has ${name} scope and is inherited only by a new child tab`, () => {
    const config = profile([{sites:'example.test other.test',times:'0000-2400',blockURL:'delayed.html?$S&$U',delaySecs:'3',delayAutoLoad:true,delayCancel:false,delayFirst,delayFirstMode}]);
    const engine = createEngine(config,{start:at});
    visit(engine,'https://example.test/one',{tab:1});
    seconds(engine,3);
    engine.createTab(2,1);
    engine.apply({type:'open',site:site(1),tab:2,url:'https://www.example.test/two',focused:true});
    assert.equal(view(engine).tabs.find(t=>t.id===2).state,expected[0]);
    engine.apply({type:'activity',site:site(1),tab:1,url:'https://other.test/one'});
    assert.equal(view(engine).tabs.find(t=>t.id===1).state,name==='page'?'waiting':expected[1]);
    engine.apply({type:'open',site:site(1),tab:3,url:'https://example.test/one',focused:true});
    assert.equal(view(engine).tabs.find(t=>t.id===3).state,'waiting');
  });
}

test('Preview can finish an already-gated inactive-only Advanced delay in focus', () => {
  const config = profile([{times:'0000-2400',activeTabMode:'2',blockURL:'delayed.html?$S&$U',
    delaySecs:'8',delayCancel:true,delayAutoLoad:false,delayFirst:true,delayFirstMode:'0',delayAllowMins:'1'}]);
  const url='https://example.test/';
  const run = simulate(config,{start:at,visitSite:site(1),actions:[
    {type:'open',url,focused:true},
    {type:'activity',focused:false},{type:'advance',seconds:1},
    {type:'activity',focused:true},{type:'advance',seconds:3},
    {type:'activity',focused:false},{type:'advance',seconds:1},
    {type:'activity',focused:true},{type:'advance',seconds:7},
    {type:'advance',seconds:1},{type:'advance',seconds:1},
    {type:'continue',site:site(1)},{type:'activity',focused:false},
  ]});
  const physicalVisits = run.timeline.filter(row=>row.label==='Visit: activity' || row.label==='Visit: open').map(row=>row.visit);
  assert.deepEqual(physicalVisits.map(v=>v.state),['allowed','click','waiting','click','waiting','allowed']);
  const visitAt = seconds => run.timeline.findLast(row=>row.time===at+seconds*1000).visit;
  assert.equal(visitAt(12).waitSeconds,1);
  assert.equal(visitAt(13).state,'continue');
  assert.equal(run.visit.state,'allowed');
  assert.equal(run.visit.url,url);
});

test('activeBlock false does not interrupt existing visits at a budget threshold, but a new navigation blocks', () => {
  const engine = createEngine(profile([{activeBlock:false,limitMins:'1',limitPeriod:'3600'}]),{start:at});
  visit(engine);
  seconds(engine,60);
  assert.equal(view(engine).state,'allowed');
  assert.equal(engine.protectsSettings(rule(1)),true);
  visit(engine);
  assert.equal(view(engine).state,'blocked');
});

test('post-load grace preserves a navigation-only obligation, including late metadata', () => {
  const config = profile([{times:'1420-1421',waitSecs:'5',activeBlock:false}]);
  for (const metadataPending of [false,true]) {
    const engine = createEngine(config,{start:at,requireGate:true});
    const url='https://example.test/';
    const observed={site:site(1),tab:1,url,focused:true,loadedTime:at};
    engine.applyAll([{...observed,type:'open',metadataUnknown:metadataPending}], [{
      id:1,url,navigation:1,matchingSites:metadataPending ? [] : [site(1)],pendingSites:metadataPending ? [site(1)] : [],
    }]);
    engine.advanceTo(at+4000);
    if (metadataPending) engine.applyAll([{...observed,type:'activity',metadataUnknown:false}], [{
      id:1,url,navigation:1,matchingSites:[site(1)],
    }]);
    assert.equal(view(engine).state,'allowed');
    engine.advanceTo(at+5000);
    assert.equal(view(engine).state,'blocked');
  }
});

for (const direct of [false,true]) test(`an accounting-only ${direct?'Preview':'browser'} visit cannot arm a later history route`, () => {
  const config = profile([{sites:'example.test +example.test/free',countAllowed:true,times:'1420-1421',
    waitSecs:'10',activeBlock:false,limitMins:'1',limitPeriod:'3600'}]);
  const engine = createEngine(config,{start:at,requireGate:true});
  const free = 'https://example.test/free', restricted = 'https://example.test/restricted';
  const observation = {tab:1,site:site(1),focused:true,loadedTime:at};
  if (direct) visit(engine,free,observation);
  else engine.applyAll([{...observation,type:'open',url:free}],[{id:1,url:free,navigation:1}]);
  assert.equal(view(engine).tabs[0].countOnly,true);
  seconds(engine,3);
  engine.applyAll([{...observation,type:'activity',url:restricted}],
    [{id:1,url:restricted,navigation:direct?undefined:1}]);
  seconds(engine,7);
  assert.equal(view(engine).state,'allowed');
  assert.equal(engine.checkpoint().statistics[rule(1)].total,10_000);
  assert.equal(engine.checkpoint().budgets[rule(1)].spent,10_000);

  engine.applyAll([{...observation,type:'activity',url:restricted,loadedTime:engine.time}],
    [{id:1,url:restricted,navigation:2}]);
  seconds(engine,9);
  assert.equal(view(engine).state,'allowed');
  seconds(engine,1);
  assert.equal(view(engine).state,'blocked');
});

test('referrer evidence cannot arm a commit made under a Classic override with no matching tab yet', () => {
  const config = profile([{sites:'>source.test',times:'1420-1421',waitSecs:'10',activeBlock:false,allowOverride:true}]);
  const engine = createEngine(config,{start:at,requireGate:true});
  const url = 'https://example.test/', referrer = 'https://source.test/';
  engine.setOverride(at+5000);
  engine.applyAll([],[{id:1,url,navigation:1,pendingSites:[site(1)]}]);
  seconds(engine,6);
  const observation = {site:site(1),tab:1,url,referrer,focused:true};
  engine.applyAll([{...observation,type:'open',loadedTime:at}],[{id:1,url,navigation:1}]);
  seconds(engine,4);
  assert.equal(view(engine).state,'allowed');
  assert.equal(engine.checkpoint().statistics[rule(1)].total,4000);

  const reload = engine.time;
  engine.applyAll([{...observation,type:'activity',referrer:'',metadataUnknown:true,loadedTime:reload}],
    [{id:1,url,navigation:2,pendingSites:[site(1)]}]);
  seconds(engine,6);
  engine.applyAll([{...observation,type:'activity',metadataUnknown:false}],[{id:1,url,navigation:2}]);
  seconds(engine,4);
  assert.equal(view(engine).state,'blocked');
});

test('deferred navigation-only checks neither survive nor arm in a later binding band', () => {
  const engine=createEngine(profile([{times:'1420-1421,1422-1423',waitSecs:'140',activeBlock:false}]),{start:at-20_000});
  visit(engine,'https://example.test/grandfathered',{tab:1});
  engine.advanceTo(at);
  visit(engine,'https://example.test/expired',{tab:2});
  engine.advanceTo(at+140_000);
  assert.equal(view(engine).tabs.find(tab=>tab.id===1).state,'allowed');
  assert.equal(view(engine).tabs.find(tab=>tab.id===2).state,'allowed');
});

test('shifted schedule, delayed checking and minimum block survive the schedule ending', () => {
  const engine = createEngine(profile([{times:'1450-1500',waitSecs:'5',minBlock:'15'}],{clockOffset:'30'}),{start:at});
  visit(engine);
  assert.equal(view(engine).state,'allowed');
  seconds(engine,5);
  assert.equal(view(engine).state,'blocked');
  const expiry = at+905_000;
  assert.equal(view(engine).minBlockUntil,expiry);
  engine.advanceTo(new Date(2026,11,7,14,30).getTime());
  assert.equal(view(engine).state,'blocked');
  assert.equal(engine.protectsSettings(rule(1)),true);
  engine.advanceTo(expiry);
  assert.equal(view(engine).state,'allowed');
});

test('Classic effect order keeps a later close from overriding the first set filter; its usage remains clockable', () => {
  const config = profile([{times:'0000-2400',applyFilter:true,filterName:'blur (16px)',allowOverride:true},{times:'0000-2400',closeTab:true,allowOverride:false}]);
  const r = simulate(config,{start:at,visitSite:site(2),actions:[{type:'open',site:site(2),url:'https://example.test/',focused:true},{type:'advance',seconds:60},{type:'override',site:site(1),minutes:1}]});
  assert.equal(r.timeline.find(row=>row.time===at+60_000).visit.id,site(1));
  assert.equal(r.sites[site(1)].statistics.total,60_000);
  assert.equal(r.sites[site(2)].statistics.total,60_000);
  assert.equal(r.visit.id,site(2));
  assert.equal(r.sites[site(2)].response.action,'close');
  assert.equal(r.sites[site(1)].tabCount,0);
});

test('per-rule lockdown and override quota share the protection ledger with no open tabs', () => {
  const config = profile([{times:'0000-2400',allowOverride:true,allowOverLock:false,prevOpts:true}],{orln:'1',orlp:'300'});
  const engine = createEngine(config,{start:at});
  engine.setLockdowns([rule(1)],at+90_000);
  assert.equal(engine.protectsSettings(rule(1)),true);
  assert.equal(engine.setOverride(at+60_000),true);
  assert.equal(engine.setOverride(at+80_000),false);
  visit(engine);
  assert.equal(view(engine).state,'blocked');
  engine.setLockdowns([rule(1)],null);
  assert.equal(view(engine).state,'allowed');
  assert.equal(engine.protectsSettings(rule(1)),true);
  engine.setOverride(null);
  assert.equal(view(engine).state,'blocked');
  engine.advanceTo(at+300_000);
  assert.equal(engine.checkpoint().overrideUsage.count,0);
  assert.equal(engine.setOverride(at+360_000),true);
});

test('focused Classic accounting counts qualifying windows, ignores oversized samples, and retains lifetime when allowance suspended', () => {
  const config = profile([{countFocus:true,countAudio:true,limitMins:'10',limitPeriod:'3600'}],{allFocused:true,ignoreJumpSecs:'5'});
  const engine = createEngine(config,{start:at,seeds:{[rule(1)]:{suspended:true,spent:10}}});
  visit(engine,'https://example.test/',{tab:1,focused:false,classicFocused:true,audio:true});
  visit(engine,'https://example.test/',{tab:2,focused:false,classicFocused:true,audio:true});
  engine.advanceTo(at+2_000);
  engine.advanceTo(at+10_000);
  engine.advanceTo(at+11_000);
  assert.equal(engine.checkpoint().statistics[rule(1)].total,6_000);
  assert.equal(spent(engine),10);
  assert.equal(view(engine).state,'allowed');
  assert.equal(engine.protectsSettings(rule(1)),false);
  assert.equal(engine.allowanceCommand(rule(1),'discard-time'),true);
  assert.equal(engine.protectsSettings(rule(1)),false);
  assert.equal(view(engine).accountingSuspended,true);
});

test('uncommon fixed periods and edited Classic period identity retain the reference debit semantics', () => {
  const config = profile([{limitMins:'10',limitPeriod:'90'}],{clockOffset:'1'});
  const effective = compileInstalledRules(config);
  const engine = createEngine(effective,{start:at});
  const shift=60;
  const refStart=globalThis.LeechBlockLegacy.getTimePeriodStart(Math.floor(at/1000)+shift,90,0);
  const reset=(refStart+90-shift)*1000;
  assert.equal(engine.checkpoint().budgets[rule(1)].reset,reset);
  visit(engine);
  engine.advanceTo(reset+1000);
  assert.equal(engine.checkpoint().budgets[rule(1)].spent,1000);
  const next = profile([{limitMins:'10',limitPeriod:'86400'}],{clockOffset:'1'});
  const converted = convertCheckpoint(engine.checkpoint(),next).checkpoint;
  assert.equal(converted.budgets[rule(1)].spent,0);
  assert.equal(converted.statistics[rule(1)].total,reset+1000-at);
  const swapped = engine.reconfigure(next,converted);
  assert.equal(view(swapped).state,'allowed');
});

test('active-only interval processing still interrupts genuine inactive navigation', () => {
  const config = profile([{times:'1421-1422'}],{processActiveTabs:true});
  const engine = createEngine(config,{start:at});
  visit(engine,'https://example.test/',{tab:1,browserActive:false,active:false,focused:false});
  engine.advanceTo(new Date(2026,11,7,14,21).getTime());
  assert.equal(view(engine).tabs[0].state,'allowed');
  visit(engine,'https://example.test/',{tab:2,browserActive:false,active:false,focused:false});
  assert.equal(view(engine).tabs.find(t=>t.id===2).state,'blocked');
  engine.apply({type:'activity',site:site(1),tab:1,browserActive:true});
  assert.equal(view(engine).tabs.find(t=>t.id===1).state,'blocked');
});

test('a replayed navigation requires an unexpired original Classic binding', () => {
  const engine = createEngine(profile([{times:'1421-1422',activeBlock:false}]),{start:at});
  const midnight=new Date(2026,11,7).getTime();
  const intervalEnd=midnight+(14*60+22)*60_000;
  engine.advanceTo(intervalEnd-30_000);
  assert.equal(engine.protectionEnd(rule(1)),intervalEnd);
  engine.applyAll([{type:'open',site:site(1),tab:1,url:'https://example.test/',focused:true}],
    [{id:1,url:'https://example.test/',navigate:true,navigation:1,navigationIntervals:new Map()}]);
  assert.equal(view(engine).state,'allowed');
  engine.applyAll([{type:'activity',site:site(1),tab:1,url:'https://example.test/',focused:true}],
    [{id:1,url:'https://example.test/',navigate:true,navigation:2,navigationIntervals:new Map([[rule(1),intervalEnd]])}]);
  assert.equal(view(engine).state,'blocked');
});

test('Classic delay with manual continuation starts its admission duration when the countdown completes', () => {
  const engine = createEngine(profile([{times:'0000-2400',blockURL:'delayed.html?$S&$U',delaySecs:'3',delayFirst:true,delayFirstMode:0,delayAutoLoad:false,delayCancel:false,delayAllowMins:'1'}]),{start:at});
  visit(engine);
  seconds(engine,3);
  assert.equal(view(engine).state,'continue');
  seconds(engine,20);
  engine.apply({type:'continue',site:site(1)});
  assert.equal(view(engine).state,'allowed');
  assert.equal(view(engine).passwordGranted,false);
  assert.equal(view(engine).tabs[0].admissionUntil,at+63_000);
  seconds(engine,40);
  assert.equal(view(engine).state,'waiting');
});

test('Classic warning and URL-only countdown share the same remaining allowance', () => {
  for (const warnImmediate of [false,true]) {
    const engine=createEngine(profile([{sites:'example.test ~lesson',titleOnly:true,activeBlock:false,limitMins:'1',limitPeriod:'3600'}],{warnSecs:'30',warnImmediate}),{start:at});
    visit(engine,'https://example.test/',{title:'Unrelated story'});
    seconds(engine,35);
    const tab=view(engine).tabs[0];
    assert.equal(tab.matched,false);
    assert.equal(tab.timerMatch,true);
    assert.equal(tab.timerSeconds,25);
    assert.equal(tab.warning?.seconds??null,warnImmediate?null:25);
  }
});

test('Preview can admit a Classic password and an overlapping native password in one submission',()=>{
  const config=profile([{times:'0000-2400',blockURL:'password.html?$S&$U',passwordRequire:'3',passwordSetSpec:'sample'}]);
  const verifier='pbkdf2-sha256:600000:'+'0'.repeat(32)+':'+'1'.repeat(64);
  config.sites.push({id:'native',name:'Native',basis:'open',patterns:['example.test'],blockAction:'password',blockPassword:verifier});
  config.rules.push({id:'native-block',name:'Native block',kind:'block',enabled:true,members:['native'],schedule:[
    {days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}],allowPassword:true});
  const result=simulate(config,{start:at,visitSite:site(1),actions:[
    {type:'open',site:site(1),url:'https://example.test/'},
    {type:'password',site:site(1),classicVerifiedSites:[site(1)],proofs:[verifier]},
  ]});
  assert.equal(result.visit.state,'allowed');
  assert.equal(result.sites[site(1)].passwordGranted,true);
});

test('Preview cannot replay a Classic password while a native blank page or redirect wins',()=>{
  for (const blockAction of ['blank','redirect']) {
    const config=profile([{times:'0000-2400',blockURL:'password.html?$S&$U',passwordRequire:'3',passwordSetSpec:'sample'}]);
    config.sites.push({id:'native',name:'Native',basis:'open',patterns:['example.test'],blockAction,redirectUrl:'https://other.test/'});
    config.rules.push({id:'native-block',name:'Native block',kind:'block',enabled:true,members:['native'],
      schedule:[{days:[1],start:'14:00',end:'14:30'}]});
    const password={type:'password',site:site(1),classicVerifiedSites:[site(1)]};
    const actions=[{type:'open',site:site(1),url:'https://example.test/'},password,{type:'advance',seconds:590}];
    const run=()=>simulate(config,{start:at,visitSite:site(1),actions});
    const result=run();
    assert.deepEqual(result.timeline[1].visit.passwordSites,[]);
    assert.equal(result.visit.state,'departed');
    assert.deepEqual(result.visit.passwordSites,[]);
    actions.push({type:'return',site:site(1)});
    const returned=run();
    assert.equal(returned.visit.state,'blocked');
    assert.deepEqual(returned.visit.passwordSites,[site(1)]);
    actions.push(password);
    assert.equal(run().visit.state,'allowed');
  }
});

test('global override duration is elapsed for native rules but civil for Classic across clock corrections and restart',()=>{
  const config=profile([{times:'0000-2400',allowOverride:true}]);
  config.sites.push({id:'native',name:'Native',basis:'open',patterns:['example.test']});
  config.rules.push({id:'native-block',name:'Native block',kind:'block',enabled:true,members:['native'],schedule:[
    {days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}],allowOverride:true});
  const make=(options)=>{
    const engine=createEngine(config,options);
    visit(engine);
    engine.apply({type:'open',site:'native',url:'https://example.test/'});
    return engine;
  };
  const states=engine=>[engine.snapshot().native.state, view(engine).state];
  const hour=60*60_000, duration=60_000;
  const forward=make({start:at});
  assert.equal(forward.setOverride(at+duration),true);
  forward.advanceTo(at+hour+20_000,{elapsed:20_000});
  assert.deepEqual(states(forward),['allowed','blocked']);
  assert.equal(forward.snapshot().native.overrideUntil,at+hour+duration);
  const restored=make({start:at-hour+20_000,checkpoint:forward.checkpoint()});
  assert.deepEqual(states(restored),['allowed','blocked']);
  seconds(restored,39);
  assert.deepEqual(states(restored),['allowed','blocked']);
  seconds(restored,1);
  assert.deepEqual(states(restored),['blocked','blocked']);

  const backward=make({start:at});
  backward.setOverride(at+duration);
  backward.advanceTo(at-hour+duration,{elapsed:duration});
  assert.deepEqual(states(backward),['blocked','allowed']);
  const later=make({start:backward.time,checkpoint:backward.checkpoint()});
  assert.deepEqual(states(later),['blocked','allowed']);
  later.setOverride(null);
  assert.deepEqual(states(later),['blocked','blocked']);
});

test('Classic access forecasts can distinguish a grandfathered tab from a filtered navigation',()=>{
  const engine=createEngine(profile([{times:'1430-1500',activeBlock:false,applyFilter:true}]),{start:at});
  const boundary=new Date(2026,11,7,14,30).getTime(), release=new Date(2026,11,7,15).getTime();
  visit(engine,'https://example.test/old',{tab:1});
  engine.advanceTo(boundary);
  visit(engine,'https://example.test/new',{tab:2});
  assert.equal(engine.nextAccessTime([site(1)],{tabId:1,includeFilters:true}),boundary);
  assert.equal(engine.nextAccessTime([site(1)],{tabId:2,includeFilters:true}),release);
  assert.equal(engine.nextAccessTime([site(1)],{tabId:2}),boundary);
  assert.equal(engine.nextAccessTime([site(1)],{includeFilters:true}),release);
});

test('Classic password expiry is rechecked at the overlapping hard-block opening',()=>{
  const start=new Date(2026,11,7,14,20).getTime();
  const release=new Date(2026,11,7,14,50).getTime();
  for (const [end, expected] of [['14:24',start+240_000],['14:25',release],['14:30',release]]) {
    const config=profile([{times:'1400-1450',blockURL:'password.html?$S&$U',passwordRequire:'3',passwordSetSpec:'sample',delayAllowMins:'5'}]);
    config.sites.push({id:'native',name:'Native',basis:'open',patterns:['example.test']});
    config.rules.push({id:'native-block',name:'Native block',kind:'block',enabled:true,members:['native'],
      schedule:[{days:[1],start:'14:21',end}]});
    const {visit,sites}=simulate(config,{start,visitSite:site(1),actions:[
      {type:'open',site:site(1),url:'https://example.test/'},
      {type:'password',site:site(1),classicVerifiedSites:[site(1)]},
      {type:'advance',seconds:60},
    ]});
    assert.equal(sites[site(1)].passwordGranted,true);
    assert.equal(visit.nextTime,expected,end);
  }
});
