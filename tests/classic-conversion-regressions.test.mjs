import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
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

// The oracle is the pre-redesign release, never the code under test.
const baseline='74010bc6af20c4a12e919968efe8c52e73bd6bfd';
const scripts=['common.js','background.js'].map(name=>execFileSync('git',['show',`${baseline}:${name}`],{cwd:new URL('..',import.meta.url),encoding:'utf8'})).join('\n');
function classic(options,time=now) {
  const noop=()=>{}, event={addListener:noop}, removed=[];
  const context=createContext({Date:class extends Date {static now(){return time;}},removed,browser:{runtime:{getURL:path=>'moz-extension://conversion/'+path,getPlatformInfo:async()=>({os:'win'}),onMessage:event},
    storage:{local:{},onChanged:event},i18n:{getMessage:()=>''},action:{setPopup:noop},tabs:{onCreated:event,onUpdated:event,onActivated:event,onRemoved:event,remove:id=>removed.push(id)},
    webNavigation:{onBeforeNavigate:event},alarms:{create:noop,onAlarm:event}},window:{setInterval:()=>1}});
  runInContext(scripts,context);
  context.gOptions=structuredClone(options);
  context.gNumSets=1;
  context.gOptions.timedata1=[now/1000,0,0,0,0,0,0,0,0];
  context.createRegExps();
  context.initTab(2);
  context.gTabs[2].url=target;
  return context;
}
function usage(options,time,focused=true) {
  const context=classic(options,time);
  context.gActiveTabId=focused?2:1;
  context.updateTimeData(2,60,focused?60:0);
  return context.gOptions.timedata1[3];
}
function nativeUsage(config,time,focused) {
  const engine=createEngine(config,{start:time});
  const site=config.sites[0].id;
  engine.apply({type:'open',site,tab:2,url:target,focused});
  engine.apply({type:'advance',seconds:60});
  return engine.snapshot()[site].budgets[0].spent*60;
}

test('Advanced day and hour edits preserve the other half of an installed Website schedule',()=>{
  const config=profile({times1:'0800-1200',limitMins1:'',limitPeriod1:''});
  config.rules[0].schedule=[interval([0,1,2,3,4,5,6],'09:00','17:00')];
  const old=config.legacy.options;
  const {draft,losses}=classicDraft(config,old,{...old,days1:days(1,2,3,4,5,6)},compile,now);
  assert.deepEqual(losses,[]);
  const site=draft.sites[0].id;
  for(const [day,hour,state] of [[1,15,'blocked'],[0,15,'allowed'],[1,8,'allowed']]) {
    const engine=createEngine(draft,{start:at(day,hour)});
    engine.apply({type:'open',site,url:target,focused:true});
    assert.equal(engine.snapshot()[site].state,state);
  }
  const quota=profile({times1:'0800-1200',conjMode1:true});
  quota.rules[0].schedule=[interval([2,4],'09:00','17:00')];
  const options=quota.legacy.options;
  const changed=classicDraft(quota,options,{...options,times1:'1000-1400'},compile,now);
  assert.equal(nativeUsage(changed.draft,at(2,11),true),60);
  assert.equal(nativeUsage(changed.draft,at(3,11),true),0);
});

test('Advanced distinguishes explicit all-day blocks from allowance-only weekdays',()=>{
  const config=profile();
  config.rules[0].schedule=[interval([2,4],'09:00','17:00')];
  const old=config.legacy.options;
  const {draft}=classicDraft(config,old,{...old,times1:'0000-2400'},compile,now);
  const site=draft.sites[0].id;
  for(const [day,state] of [[2,'blocked'],[3,'allowed']]) {
    const engine=createEngine(draft,{start:at(day,8)});
    engine.apply({type:'open',site,url:target,focused:true});
    assert.equal(engine.snapshot()[site].state,state);
  }
  Object.assign(config.rules[0],{combine:'or',schedule:[]});
  const limited=classicDraft(config,old,{...old,days1:days(1,2,3,4,5)},compile,now);
  assert.equal(nativeUsage(limited.draft,at(2,8),true),60);
  assert.equal(nativeUsage(limited.draft,at(6,8),true),0);
});

test('Advanced does not guess hours when adding days to different Website schedules',()=>{
  const config=profile({times1:'0800-1200',days1:days(1,2)});
  config.rules[0].schedule=[interval([1],'09:00','17:00'),interval([2],'20:00','02:00')];
  const old=config.legacy.options;
  const added=classicDraft(config,old,{...old,days1:days(1,2,3)},compile,now);
  assert.match(added.losses.join(' '),/hours vary by day/);
  const removed=classicDraft(config,old,{...old,days1:days(2)},compile,now);
  assert.deepEqual(removed.losses,[]);
  assert.deepEqual(removed.draft.rules[0].schedule,[interval([2],'20:00','02:00')]);
});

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

test('removing all hard-block periods from an all-day AND allowance does not close fresh tabs',()=>{
  const config=profile({times1:'0000-2400',conjMode1:true});
  Object.assign(config.rules[0],{combine:'or',schedule:[]});
  const {options,losses}=convert(config);
  assert.deepEqual(losses,[]);
  assert.equal(options.times1,'');
  assert.equal(options.conjMode1,false);
  const context=classic(options,at(1,10));
  assert.equal(context.checkTab(2,false,true),false,'with a full allowance there is no hard-block period');
  assert.deepEqual(context.removed,[]);
  const data=context.gOptions.timedata1;
  data[2]=context.getTimePeriodStart(at(1,10)/1000,options.limitPeriod1,options.limitOffset1);
  data[3]=Number(options.limitMins1)*60;
  assert.equal(context.checkTab(2,false,true),true,'exhausting the allowance still blocks');
  assert.deepEqual(context.removed,[2]);

  const explicitHours=convert(config,{times1:'1000-1200'});
  assert.deepEqual(explicitHours.losses,[]);
  assert.equal(explicitHours.options.times1,'1000-1200','a simultaneous explicit Classic hours edit takes precedence');
  assert.equal(explicitHours.options.conjMode1,false);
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

test('a period edit re-encodes the effective offset unless Classic explicitly edits it',()=>{
  const config=profile({limitPeriod1:'86400',limitOffset1:'-1'}),rule=config.rules[0];
  assert.equal(rule.offset,1380);
  const unchanged=convert(config);
  assert.deepEqual(unchanged.losses,[]);
  assert.equal(unchanged.options.limitOffset1,'-1','keep the equivalent archived spelling for a daily period');

  const period=20160;
  rule.period=period;
  const {options,losses}=convert(config);
  assert.deepEqual(losses,[]);
  assert.equal(options.limitPeriod1,String(period*60));
  assert.equal(options.limitOffset1,'23');
  for(const time of [at(1,8),at(4,23),at(6,17)]) {
    const observed=classic(options,time);
    observed.updateTimeData(2,60,60,time);
    assert.equal(observed.gOptions.timedata1[2]*1000,legacyFixedStart(rule,time));
  }
  const explicit=convert(config,{limitOffset1:'-2'});
  assert.deepEqual(explicit.losses,[]);
  assert.equal(explicit.options.limitOffset1,'-2','an explicit Classic reset edit takes precedence');

  rule.period=1440;
  const classicPeriod=convert(config,{limitPeriod1:String(period*60)});
  assert.deepEqual(classicPeriod.losses,[]);
  assert.equal(classicPeriod.options.limitOffset1,'23','a Classic-side period edit must also carry the effective native reset offset');
});

test('Classic conversion carries website presentation and lockdown preferences without applying them to ordinary saves',()=>{
  const config=profile(), site=config.sites[0], rule=config.rules[0];
  Object.assign(site,{customMsg:'Study first.\nTry again later.',reloadSecs:45,addHistory:true});
  Object.assign(rule,{allowOverride:true,allowOverLock:false});
  const previous=config.legacy.options;
  const saved=classicDraft(config,previous,{...previous,setName1:'Renamed'},compile,now);
  assert.deepEqual(saved.losses,[]);
  assert.deepEqual(saved.draft.sites,[site]);
  assert.equal(saved.draft.rules[0].allowOverLock,false);
  for(const key of ['customMsg','reloadSecs','addHistory','allowOverride','allowOverLock']) {
    assert.equal(saved.draft.legacy.options[key+1],previous[key+1]);
  }

  const forceClassic={closeTab1:false,minBlock1:'1'};
  const {options,losses}=convert(config,forceClassic);
  assert.deepEqual(losses,[]);
  assert.equal(options.customMsg1,site.customMsg);
  assert.equal(options.reloadSecs1,'45');
  assert.equal(options.addHistory1,true);
  assert.equal(options.allowOverride1,true);
  assert.equal(options.allowOverLock1,false);
  const explicit=convert(config,{...forceClassic,customMsg1:'Classic message',reloadSecs1:'60'});
  assert.equal(explicit.options.customMsg1,'Classic message');
  assert.equal(explicit.options.reloadSecs1,'60');

  const archived=profile({allowOverLock1:false});
  archived.rules[0].allowOverride=true;
  assert.equal(convert(archived,forceClassic).options.allowOverLock1,true,
    'the Website rule defaults to allowing override during lockdown, irrespective of a dormant Classic choice');
});

test('Classic conversion uses filter presets when exact and custom CSS for other strengths',()=>{
  for(const [filter,intensity,custom,preset,css] of [
    ['blur',undefined,undefined,'blur (16px)',''],
    ['blur',8,undefined,'blur (8px)',''],
    ['fade',80,undefined,'fade (80%)',''],
    ['fade',0,undefined,'custom','opacity(100%)'],
    ['grayscale',45,undefined,'custom','grayscale(45%)'],
    ['sepia',undefined,undefined,'sepia',''],
    ['custom',undefined,'contrast(120%) sepia(25%)','custom','contrast(120%) sepia(25%)'],
  ]) {
    const config=profile();
    Object.assign(config.sites[0],{blockAction:'filter',filter,filterIntensity:intensity,filterCustom:custom,mute:true});
    const {options,losses}=convert(config,{closeTab1:false,minBlock1:'1'});
    assert.deepEqual(losses,[]);
    assert.equal(options.applyFilter1,true);
    assert.equal(options.filterName1,preset);
    assert.equal(options.filterCustom1,css);
    assert.equal(options.filterMute1,true);
  }
});

test('a shared rule discloses distinct website controls rather than applying one site’s values to both',()=>{
  const config=profile(), [first]=config.sites;
  Object.assign(first,{blockAction:'filter',filter:'blur',filterIntensity:2,customMsg:'Read first',reloadSecs:15,addHistory:true});
  const second={...first,id:'second',name:'Other site',patterns:['other.example'],
    filterIntensity:4,customMsg:'Work first',reloadSecs:30,addHistory:false};
  config.sites.push(second);
  config.rules[0].members.push(second.id);
  const forceClassic={closeTab1:false,minBlock1:'1'};
  const {options,losses}=convert(config,forceClassic);
  assert.equal(options.applyFilter1,true,'the shared response is still representable');
  assert.match(losses.join('\n'),/blocked-page message.*automatic retry.*blocked-visit history.*page filter/i);

  const explicit=convert(config,{...forceClassic,filterName1:'custom',filterCustom1:'blur(6px)'});
  assert.equal(explicit.options.filterCustom1,'blur(6px)');
  assert.doesNotMatch(explicit.losses.join('\n'),/page filter/i);
});

test('Classic conversion carries keyword expressions while disclosing the change to usage accounting',()=>{
  const config=profile();
  Object.assign(config.sites[0],{regexKeyword:'\\bpractice\\b',keywordMode:'allow',keywordScope:'title'});
  const {options,losses}=convert(config);
  assert.equal(options.regexpKeyword1,'\\bpractice\\b');
  assert.equal(options.allowKeywords1,true);
  assert.equal(options.titleOnly1,true);
  assert.match(losses.join('\n'),/keyword usage accounting/i);
  assert.doesNotMatch(losses.join('\n'),/custom website matching/i);

  const explicit=convert(config,{regexpKeyword1:'lecture'});
  assert.equal(explicit.options.regexpKeyword1,'lecture');
  assert.doesNotMatch(explicit.losses.join('\n'),/keyword usage accounting/i);
});

test('Classic conversion warns about explicit site warning values without changing general settings',()=>{
  for(const [general,website,disclosesLoss] of [
    ['45',undefined,false],
    ['45',0,true],
    ['',0,true],
    ['45',45,true],
  ]) {
    const config=profile({warnSecs:general});
    if(website!==undefined) config.sites[0].warningSeconds=website;
    const {options,losses}=convert(config);
    assert.equal(options.warnSecs,general);
    assert.equal(losses.some(message=>/website-specific advance warning/i.test(message)),disclosesLoss);
  }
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
    assert.match(losses.join('\n'),/firefox-window focus for tab-scope blocking/i);
    if(charges) assert.match(losses.join('\n'),/tab-scope usage accounting/i);
    else assert.doesNotMatch(losses.join('\n'),/tab-scope usage accounting/i,'focused-only active scope does not newly charge background use');
  }
  const config=profile();
  config.sites[0].tabScope='active';
  const {options,losses}=convert(config,{activeTabMode1:'2'});
  assert.equal(options.activeTabMode1,'2','explicit Classic scope supersedes website scope');
  assert.deepEqual(losses,[]);
});

test('review discloses that the last active tab can close when Firefox loses window focus',()=>{
  const config=profile({times1:'0900-1700',conjMode1:false,countFocus1:true});
  config.sites[0].tabScope='active';
  const site=config.sites[0].id;
  const engine=createEngine(config,{start:now});
  engine.apply({type:'open',site,tab:2,focused:true,url:target});
  engine.apply({type:'activity',site,tab:2,focused:false});
  engine.apply({type:'advance',seconds:7200});
  assert.equal(engine.snapshot()[site].tabs[0].state,'allowed','native excludes the whole unfocused window at the scheduled boundary');
  const {options,losses}=convert(config);
  assert.equal(options.activeTabMode1,'1');
  const context=classic(options,at(1,10));
  context.gActiveTabId=2;
  context.gFocusWindowId=-1;
  assert.equal(context.checkTab(2,false,true),true);
  assert.deepEqual(context.removed,[2],'the original evaluator closes the last active tab even outside the focused browser window');
  assert.match(losses.join('\n'),/firefox-window focus for tab-scope blocking/i);
  assert.doesNotMatch(losses.join('\n'),/tab-scope usage accounting/i);
});

test('reordering a whole-domain owner and an overlapping Classic-only path retains the Website repeat and its progress',()=>{
  const config=profile({numSets:'2',timerId2:'22222222-2222-4222-8222-222222222222',setName2:'Private path',
    sites2:'study.example/private',times2:'0000-2400',days2:Array(7).fill(true),activeBlock2:true});
  assert.deepEqual(config.legacy.sets,[2]);
  assert.deepEqual(config.legacy.converted,[1]);
  const [site]=config.sites;
  const {amount,period,method,offset,rollover,legacyPeriod,combine,...original}=config.rules[0];
  const repeat={...original,kind:'repeat',interval:15,waitSeconds:10,autoStart:false,requireFocus:false,autoContinue:true,
    schedule:[interval([0,1,2,3,4,5,6],'00:00','24:00')]};
  config.rules=[repeat];
  const engine=createEngine(config,{start:now});
  engine.apply({type:'open',site:site.id,url:target,focused:true});
  engine.apply({type:'advance',seconds:60});
  const swap=options=>Object.fromEntries(Object.entries(options).map(([key,value])=>
    [key.replace(/([12])$/,(slot)=>slot==='1'?'2':'1'),value]));
  const reordered=classicDraft(config,config.legacy.options,swap(config.legacy.options),compile,now+60_000);
  assert.deepEqual(reordered.losses,[],'renumbering must not report a repeat-to-Classic conversion');
  assert.deepEqual(reordered.draft.legacy.sets,[1]);
  assert.deepEqual(reordered.draft.legacy.converted,[2]);
  assert.equal(reordered.draft.legacy.options.timerId1,'22222222-2222-4222-8222-222222222222');
  assert.equal(reordered.draft.legacy.options.sites1,'study.example/private');
  assert.deepEqual(reordered.draft.rules,[{...repeat,legacySet:2}]);
  assert.deepEqual(reordered.draft.sites,[site]);
  const next=engine.reconfigure(reordered.draft);
  assert.equal(next.snapshot()[site.id].repeats[0].countedMinutes,1);
  next.apply({type:'advance',seconds:60});
  const back=classicDraft(reordered.draft,reordered.draft.legacy.options,swap(reordered.draft.legacy.options),compile,now+120_000);
  assert.deepEqual(back.losses,[]);
  assert.deepEqual(back.draft.legacy.sets,[2]);
  assert.deepEqual(back.draft.rules,[repeat]);
  assert.equal(next.reconfigure(back.draft).snapshot()[site.id].repeats[0].countedMinutes,2);
});
