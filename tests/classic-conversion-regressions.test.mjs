import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {migrateLegacy} from '../website/migration.mjs';
import {classicDraft} from '../website/service.mjs';
import {createEngine} from '../prototype/simulation.mjs';
import {legacyFixedStart} from '../prototype/simulation-time.mjs';

// Use local civil dates because both editors interpret weekdays and hours in
// the browser's time zone. 7 December 2026 is Monday.
const at=(day,hour)=>new Date(2026,11,6+day,hour).getTime();
const now=at(1,8);
const target='https://study.example/article';
const days=(...selected)=>Array.from({length:7},(_,day)=>selected.includes(day));
const interval=(selected,start,end)=>({days:selected,start,end});
function profile(patch={}) {
  return migrateLegacy({numSets:'1',timerId1:'11111111-1111-4111-8111-111111111111',setName1:'Study budget',
    sites1:'study.example',activeBlock1:true,days1:Array(7).fill(true),limitMins1:'30',limitPeriod1:'7200',countFocus1:false,...patch},
  {source:'profile',now}).config;
}
const compile=(options,set)=>{
  const expressions=globalThis.LeechBlockLegacy.getRegExpSites(options['sites'+set],options.matchSubdomains);
  for(const key of ['block','allow','refer','keyword']) options[key+'RE'+set]=expressions[key];
};
function convert(config,patch={}) {
  const previous=config.legacy.options, raw={...previous,closeTab1:true,...patch};
  const result=classicDraft(config,previous,raw,compile,now);
  assert.deepEqual(result.draft.rules,[]);
  assert.deepEqual(result.draft.legacy.sets,[1]);
  return {...result,options:result.draft.legacy.options};
}

// Execute the real original accounting loop using the resulting Classic
// options. Only WebExtension startup hooks and the tab observation are faked.
const scripts=['common.js','background.js'].map(name=>readFileSync(new URL('../'+name,import.meta.url),'utf8')).join('\n');
function classic(options) {
  const noop=()=>{}, event={addListener:noop};
  const context=createContext({Date,browser:{runtime:{getURL:path=>'moz-extension://conversion/'+path,getPlatformInfo:async()=>({os:'win'}),onMessage:event},
    storage:{local:{}},i18n:{getMessage:()=>''},action:{setPopup:noop},tabs:{onCreated:event,onUpdated:event,onActivated:event,onRemoved:event},
    webNavigation:{onBeforeNavigate:event},alarms:{create:noop,onAlarm:event}},window:{setInterval:()=>1}});
  runInContext(scripts,context);
  context.gOptions=structuredClone(options);
  context.gNumSets=1;
  context.gLegacySets=new Set([1]);
  context.gOptions.timedata1=[now/1000,0,0,0,0,0,0,0,0];
  context.createRegExps();
  context.initTab(2);
  context.gTabs[2].url=target;
  return context;
}
function usage(options,time,focused=true) {
  const context=classic(options);
  context.gActiveTabId=focused?2:1;
  context.updateTimeData(2,60,focused?60:0,time);
  return context.gOptions.timedata1[3];
}
function nativeUsage(config,time,focused) {
  const engine=createEngine(config,{start:time});
  const site=config.sites[0].id;
  engine.apply({type:'open',site,tab:2,url:target,focused});
  engine.apply({type:'advance',seconds:60});
  return engine.snapshot()[site].budgets[0].spent*60;
}

test('a Classic weekday edit does not discard website hours or their budget conjunction',()=>{
  const config=profile();
  config.rules[0].schedule=[interval([1,2,3,4,5],'09:00','17:00')];
  const {options,losses}=convert(config,{days1:days(1,6)});
  assert.deepEqual(losses,[]);
  assert.equal(options.times1,'0900-1700');
  assert.deepEqual(options.days1,days(1,6));
  assert.equal(options.conjMode1,true);
  assert.equal(usage(options,at(1,8)),0);
  assert.equal(usage(options,at(1,10)),60);
  assert.equal(usage(options,at(3,10)),0);
  assert.equal(usage(options,at(6,10)),60);
});

test('a Classic hour edit leaves the website weekday change intact',()=>{
  const config=profile({times1:'0800-1200',conjMode1:true});
  config.rules[0].schedule=[interval([2,4],'08:00','12:00')];
  const {options,losses}=convert(config,{times1:'1000-1400'});
  assert.deepEqual(losses,[]);
  assert.equal(options.times1,'1000-1400');
  assert.deepEqual(options.days1,days(2,4));
  assert.equal(options.conjMode1,true);
  assert.equal(usage(options,at(2,9)),0);
  assert.equal(usage(options,at(2,11)),60);
  assert.equal(usage(options,at(3,11)),0);
});

test('hours and conjunction can be edited independently in either editor',()=>{
  const config=profile({times1:'0800-1200',conjMode1:true});
  config.rules[0].schedule=[interval([0,1,2,3,4,5,6],'09:00','17:00')];
  let result=convert(config,{conjMode1:false});
  assert.deepEqual(result.losses,[]);
  assert.equal(result.options.times1,'0900-1700');
  assert.equal(result.options.conjMode1,false);
  assert.equal(usage(result.options,at(1,8)),60,'OR charges outside the blocking hours');

  config.rules[0].combine='or';
  result=convert(config,{times1:'1300-1400'});
  assert.deepEqual(result.losses,[]);
  assert.equal(result.options.times1,'1300-1400');
  assert.equal(result.options.conjMode1,false);
  assert.equal(usage(result.options,at(1,8)),60,'carried website OR charges outside Classic-edited hours');

  config.rules[0].schedule=[interval([0,1,2,3,4,5,6],'00:00','24:00')];
  config.rules[0].combine='and';
  result=convert(config,{conjMode1:false});
  assert.deepEqual(result.losses,[]);
  assert.equal(result.options.times1,'0000-2400','an explicit Classic OR edit still has all-day blocking hours');
  assert.equal(result.options.conjMode1,false);
});

test('nonuniform website hours warn only when a Classic edit cannot replace or represent them',()=>{
  const config=profile();
  config.rules[0].schedule=[interval([1],'09:00','11:00'),interval([5],'13:00','15:00')];
  const lost=convert(config);
  assert.match(lost.losses.join('\n'),/schedule hours/i);
  assert.deepEqual(lost.options.days1,days(1,5),'the weekdays can still be preserved');
  assert.equal(lost.options.times1,'');
  assert.equal(lost.options.conjMode1,false);
  assert.equal(usage(lost.options,at(1,12)),60,'unrepresentable hours fall back to the Classic all-day allowance');
  assert.equal(usage(lost.options,at(2,12)),0);

  const replaced=convert(config,{times1:'1000-1200'});
  assert.deepEqual(replaced.losses,[],'an explicit hours edit supersedes the nonuniform native hours');
  assert.deepEqual(replaced.options.days1,days(1,5));
  assert.equal(replaced.options.times1,'1000-1200');
  assert.equal(replaced.options.conjMode1,true);
  assert.equal(usage(replaced.options,at(5,10)),60);
  assert.equal(usage(replaced.options,at(5,13)),0);

  const narrowed=convert(config,{days1:days(1)});
  assert.deepEqual(narrowed.losses,[],'the remaining selected day has a representable daily pattern');
  assert.equal(narrowed.options.times1,'0900-1100');
  assert.deepEqual(narrowed.options.days1,days(1));
  assert.equal(narrowed.options.conjMode1,true);
  assert.equal(usage(narrowed.options,at(1,10)),60);
  assert.equal(usage(narrowed.options,at(5,10)),0);
});

test('every Classic period preset, including 14, 30, 60 and 90 days, can carry an edited Classic-aligned allowance',()=>{
  for(const period of [5,10,15,20,30,60,90,120,180,240,360,480,720,1440,2880,4320,5760,10080,20160,43200,86400,129600]) {
    const config=profile({limitMins1:'2'}),rule=config.rules[0];
    rule.period=period;
    assert.equal(rule.legacyPeriod,true);
    const {options,losses}=convert(config);
    assert.deepEqual(losses,[],`losses for ${period} minutes`);
    assert.equal(options.limitPeriod1,String(period*60));
    const observed=classic(options);
    observed.updateTimeData(2,60,60,now);
    assert.equal(observed.gOptions.timedata1[3],60);
    assert.equal(observed.gOptions.timedata1[2]*1000,legacyFixedStart(rule,now));
  }
  const config=profile({limitMins1:'2'});
  config.rules[0].period=11;
  const unsupported=convert(config);
  assert.match(unsupported.losses.join('\n'),/allowance period/i);
  assert.equal(unsupported.options.limitPeriod1,'7200');
  const overridden=convert(config,{limitPeriod1:'600'});
  assert.deepEqual(overridden.losses,[]);
  assert.equal(overridden.options.limitPeriod1,'600');
});

test('returning an edited daily reset to midnight produces a valid Classic form value',()=>{
  const config=profile({limitPeriod1:'86400',limitOffset1:'3'}),rule=config.rules[0];
  rule.offset=0;
  const {draft,options,losses}=convert(config);
  assert.deepEqual(losses,[]);
  assert.equal(options.limitOffset1,'');
  const observed=classic(options);
  assert.equal(observed.checkPosNegIntFormat(options.limitOffset1),true,'the Classic save validator accepts the resulting value');
  observed.updateTimeData(2,60,60,now);
  assert.equal(observed.gOptions.timedata1[2]*1000,legacyFixedStart(rule,now));
  const reopened=classicDraft(draft,options,{...options,setName1:'Renamed'},compile,now);
  assert.deepEqual(reopened.losses,[]);
  assert.equal(reopened.draft.legacy.options.setName1,'Renamed');
  assert.equal(reopened.draft.legacy.options.limitOffset1,'');
});

test('Classic conversion previews the actual accounting loss from tab activity scope',()=>{
  for(const [scope,basis,focused,mode,charges] of [
    ['active','open',false,'1',60],
    ['background','focused',true,'2',60],
    ['active','focused',false,'1',0],
  ]) {
    const config=profile({countFocus1:basis==='focused'});
    Object.assign(config.sites[0],{tabScope:scope,basis});
    assert.equal(nativeUsage(config,at(1,10),focused),0,'native excludes this tab from spending');
    const {options,losses}=convert(config);
    assert.equal(options.activeTabMode1,mode,'keep the representable Classic blocking scope');
    assert.equal(usage(options,at(1,10),focused),charges,'measure the difference in the original allowance evaluator');
    if(charges) assert.match(losses.join('\n'),/tab-scope usage accounting/i);
    else assert.deepEqual(losses,[],'focused-only active scope does not newly charge background use');
  }
  const config=profile();
  config.sites[0].tabScope='active';
  const {options,losses}=convert(config,{activeTabMode1:'2'});
  assert.equal(options.activeTabMode1,'2','explicit Classic scope supersedes website scope');
  assert.deepEqual(losses,[]);
});
