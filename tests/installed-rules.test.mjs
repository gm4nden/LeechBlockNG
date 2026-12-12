import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';
import {migrateLegacy} from '../website/migration.mjs';
import {compileInstalledRules,installedUsageSeeds,legacyRuleId,legacySiteId} from '../prototype/installed-rules.mjs';
import {classicPageMatch,matchesPage} from '../prototype/matching.mjs';
import {createEngine} from '../prototype/simulation.mjs';

const at=new Date(2026,11,7,14,20).getTime();
const timerId=n=>`11111111-1111-4111-8111-${String(n).padStart(12,'0')}`;
const days=()=>Array(7).fill(true);
const referenceSource=readFileSync(new URL('./fixtures/classic-installed-reference.js',import.meta.url),'utf8');
function profile(sets,general={}) {
  const options={numSets:String(sets.length),...general};
  sets.forEach((fields,i)=>Object.entries({timerId:timerId(i+1),days:days(),times:'0000-2400',activeBlock:true,...fields})
    .forEach(([key,value])=>options[key+(i+1)]=value));
  return options;
}
const migrate=options=>migrateLegacy(options,{source:'profile',now:at});
const advanced=(config,n)=>config.sites.find(site=>site.id===legacySiteId(timerId(n)));

// The original checkTab/updateTimeData/regex and content keyword functions are
// frozen from the pre-cutover revision. Fake only the browser observations and
// response side effects; the reference itself decides whether to block/count.
function reference(options,page={},time=at) {
  const removed=[], redirects=[];
  const context=createContext({
    Date:class extends Date {static now(){return time;}},browser:{
      i18n:{getMessage:()=>''},tabs:{remove:id=>removed.push(id),update:(id,change)=>redirects.push(change),
        sendMessage:async(id,message)=>message.type==='keyword'?context.checkKeyword(message.keywordRE,message.titleOnly):undefined},
    },document:{title:page.title??'',body:{innerText:page.text??''}},warn:()=>{},log:()=>{},
    checkWarning:()=>{},BLOCKABLE_URL:/^(http|file|about|moz-extension)/i,CLOCKABLE_URL:/^(http|file)/i,
    EXTENSION_URL:'moz-extension://classic/',BLOCKED_PAGE_URL:'moz-extension://classic/blocked.html',
    DELAYED_PAGE_URL:'moz-extension://classic/delayed.html',PASSWORD_PAGE_URL:'moz-extension://classic/password.html',
    gOptions:structuredClone(options),gNumSets:Number(options.numSets),gLegacySets:null,gRegExps:[],gTabs:[],
    gSetCounted:[],gClockOffset:Number(options.clockOffset||0),gIgnoreJumpSecs:Number(options.ignoreJumpSecs||0),
    gDiagMode:false,gActiveTabId:1,
  });
  runInContext(referenceSource,context);
  for (let n=1;n<=context.gNumSets;n++) context.gOptions[`timedata${n}`] ??= [time/1000,0,0,0,0,0,0,0,0];
  context.gOptions.oret ??= 0;
  context.createRegExps();context.initTab(1);
  Object.assign(context.gTabs[1],{url:context.getCleanURL(page.url),referrer:page.referrer??'',incog:!!page.private,audible:!!page.audio});
  return {context,removed,redirects};
}
async function classicOutcome(options,page,source) {
  const {context,removed,redirects}=reference(options,page);
  const compiled=context.getRegExpSites(options.sites1,options.matchSubdomains);
  for (const name of ['block','allow','refer','keyword']) if (source[`${name}RE1`]===undefined)
    context.gOptions[`${name}RE1`]=compiled[name];
  context.createRegExps();
  // Match the real observations: accounting occurs only on clockable pages.
  context.checkTab(1,!!page.beforeNav,false);
  await Promise.resolve();
  if (/^(http|file)/i.test(context.gTabs[1].url)) context.updateTimeData(1,1,1,at);
  return {block:removed.length>0 || redirects.some(change=>change.url),count:context.gOptions.timedata1[1]>0,
    countOnly:context.gTabs[1].timers.some(timer=>timer.overlayEligible===false)};
}

const cases=[
  ['prefix and ordinary hash ignored',{sites:'example.test/path#match'}, {url:'https://example.test/path#match'},false,false],
  ['hashbang retained',{sites:'example.test/path#!match'}, {url:'https://www.example.test/path#!match/extra'},true,true],
  ['FILE scheme',{sites:'FILE +example.test'}, {url:'file:///tmp/local.html'},true,true],
  ['FILE exception counted only when otherwise targeted',{sites:'FILE +FILE',countAllowed:true}, {url:'file:///tmp/local.html'},false,true],
  ['unrelated allowed URL never counted',{sites:'example.test +unrelated.test',countAllowed:true}, {url:'https://unrelated.test/'},false,false],
  ['allowed path never blocked',{sites:'example.test +example.test/free',countAllowed:true}, {url:'https://www.example.test/free/one'},false,true],
  ['custom block regex replaces generated target',{sites:'example.test',regexpBlock:'^https://other\\.test/path\\?q=ok'}, {url:'https://other.test/path?q=ok'},true,true],
  ['custom regex ignores generated match',{sites:'example.test',regexpBlock:'^https://other\\.test/'}, {url:'https://example.test/'},false,false],
  ['custom allow regex replaces generated exception',{sites:'example.test +example.test/free',regexpAllow:'/permit(?:/|$)',countAllowed:true}, {url:'https://example.test/permit/path'},false,true],
  ['saved hosted snapshot wins over current list',{sites:'old.test',sitesURL:'https://list.test/sites',blockRE:'^https://saved\\.test/'}, {url:'https://saved.test/'},true,true],
  ['referrer is raw (ordinary fragments included)',{sites:'>source.test/#region',ignoreHash:true}, {url:'https://target.test/',referrer:'https://source.test/#region'},true,true],
  ['referrer exemption',{sites:'target.test >source.test',allowRefers:true,countAllowed:true}, {url:'https://target.test/',referrer:'https://source.test/'},false,false],
  ['keyword uses Unicode word boundaries and title',{sites:'target.test ~éléphant',titleOnly:true}, {url:'https://target.test/',title:'Un ÉLÉPHANT apparaît'},true,true],
  ['custom keyword regex replaces list and preserves matched casing',{sites:'target.test ~other',regexpKeyword:'\\p{L}+_42'}, {url:'https://target.test/',title:'Étiquette_42'},true,true],
  ['keyword title-only ignores body, still accrues use',{sites:'target.test ~word',titleOnly:true}, {url:'https://target.test/',title:'other',text:'word'},false,true],
  ['allow-keyword exemption still accrues use',{sites:'target.test ~lesson',allowKeywords:true}, {url:'https://target.test/',text:'Lesson'},false,true],
  ['navigation before content metadata defers keyword blocking',{sites:'target.test ~lesson',allowKeywords:true}, {url:'https://target.test/',beforeNav:true},false,true],
  ['documentation is exempt from block but clockable',{sites:'proginosko.com'}, {url:'https://www.proginosko.com/leechblock/help'},false,true],
  ['View Source URL targets underlying website',{sites:'target.test'}, {url:'view-source:https://target.test/article'},true,true],
  ['Reader View targets underlying website',{sites:'target.test'}, {url:'about:reader?url='+encodeURIComponent('https://target.test/article')},true,true],
  ['privileged page protection without website target',{prevAddons:true,sites:''}, {url:'about:addons'},true,false],
];
for (const [label,fields,page,block,count] of cases) test(`installed matcher: ${label}`, async()=>{
  const raw=profile([{closeTab:true,countFocus:false,...fields}]);
  const {config}=migrate(raw);
  const effective=compileInstalledRules(config), site=advanced(effective,1);
  assert.ok(site);
  const legacy=await classicOutcome(config.legacy.options,page,raw);
  assert.deepEqual({block:legacy.block,count:legacy.count},{block,count});
  const actual=classicPageMatch(site,page);
  assert.equal(matchesPage(site,page),legacy.block);
  assert.deepEqual({block:actual.block,count:actual.count,countOnly:actual.countOnly},legacy);
});

test('View Source and Reader View follow converted legacy selectors and exceptions',async()=>{
  const raw=profile([{sites:'example.test +example.test/free'}]);
  const {config}=migrate(raw);
  assert.equal(config.rules[0].legacySet,1);
  const site=config.sites.find(site=>config.rules[0].members.includes(site.id));
  for (const [url,block] of [
    ['view-source:https://example.test/article',true],
    ['view-source:https://example.test/free',false],
    ['view-source:https://outside.test/',false],
    ['view-source:https://www.proginosko.com/leechblock/',false],
    ['view-source:about:blank',false],
    ['about:reader?url='+encodeURIComponent('https://example.test/article'),true],
  ]) {
    const page={url};
    const legacy=await classicOutcome(config.legacy.options,page,raw);
    assert.equal(legacy.block,block,url);
    assert.equal(matchesPage(site,page),legacy.block,url);
  }
});

test('effective rules remain transient, preserve authored identities, and use current managed selectors',()=>{
  const {config}=migrate(profile([{sites:'alpha.test'},{sites:'beta.test'},{sites:'FILE',countAllowed:true}]));
  const [alpha,beta]=config.rules;
  config.rules=config.rules.filter(rule=>rule.id!==beta.id); // deletion, not demotion
  alpha.name='Authored title';alpha.schedule=[{days:[2],start:'09:00',end:'10:00'}];
  const authored=structuredClone(config);
  const effective=compileInstalledRules(config);
  assert.deepEqual(config,authored);
  assert.equal(effective.rules[0].name,'Authored title');
  assert.deepEqual(effective.rules[0].schedule,alpha.schedule);
  assert.ok(!effective.rules.some(rule=>rule.id===beta.id));
  assert.equal(effective.rules[1].id,legacyRuleId(timerId(3)));
  assert.equal(effective.rules[1].members[0],legacySiteId(timerId(3)));
  assert.equal(effective.rules[1].classicPolicy,advanced(effective,3).classicPolicy);
  assert.equal(compileInstalledRules(effective),effective);

  const managed=compileInstalledRules(config,{...config.legacy.options,sites1:'changed.test',matchSubdomains:true,clockOffset:'25'},[1]);
  const site=advanced(managed,1);
  assert.equal(site.classicPolicy.managed,true);
  assert.equal(site.classicPolicy.general.clockOffset,'25');
  assert.equal(managed.rules[0].classicClockShift,25*60_000);
  assert.equal(matchesPage(site,{url:'https://deep.changed.test/'}),true);
  assert.equal(matchesPage(site,{url:'https://alpha.test/'}),false);
  assert.equal(compileInstalledRules(managed),managed);
  assert.equal(compileInstalledRules(managed,undefined,undefined),managed);
  const explicit=compileInstalledRules(config,{...config.legacy.options,sites2:'changed.test'},[2],['blockRE2']);
  assert.equal(matchesPage(advanced(explicit,2),{url:'https://beta.test/'}),true);
  assert.equal(matchesPage(advanced(explicit,2),{url:'https://changed.test/'}),false);
  const transferred=structuredClone(managed);
  assert.deepEqual(compileInstalledRules(transferred),managed);
  assert.deepEqual(config,authored);
});

test('a colliding managed timer and converted rule keep independent debit and enforcement',()=>{
  const {config}=migrate(profile([
    {sites:'authored.test',times:'',limitMins:'10',limitPeriod:'3600'},
    {sites:'native.test',times:'',limitMins:'10',limitPeriod:'3600'},
  ]));
  const authored=structuredClone(config);
  const native=config.rules.find(rule=>rule.legacySet===2);
  const options={...config.legacy.options,timerId1:timerId(2).toUpperCase(),sites1:'managed.test',limitMins1:'5'};
  const effective=compileInstalledRules(config,options,[1]);
  const managed=effective.rules.find(rule=>rule.legacySet===1);
  assert.notEqual(managed.id,native.id);
  assert.notEqual(managed.timer.id.toLowerCase(),native.timer.id.toLowerCase());
  assert.equal(effective.rules.find(rule=>rule.legacySet===2).id,native.id);
  // Hiding the other slot must not hand its UUID or debit to this policy.
  const reduced=compileInstalledRules(effective,{...options,numSets:'1'},[1]);
  assert.equal(reduced.rules[0].id,managed.id);
  assert.deepEqual(config,authored);

  const hour=Math.floor(at/3_600_000)*3600;
  const physical={...options,timedata1:[hour-3600,500,hour,300,0,0,0,hour+3600,0],
    timedata2:[hour-7200,1200,hour,600,0,0,0,hour+3600,0]};
  const seeds=installedUsageSeeds(effective,physical,at);
  const engine=createEngine(effective,{start:at,seeds});
  for (const [rule,url] of [[native,'https://native.test/'],[managed,'https://managed.test/']]) {
    engine.apply({type:'open',site:rule.members[0],url,focused:true});
    assert.equal(engine.snapshot()[rule.members[0]].state,'blocked',url);
  }
  const cp=engine.checkpoint();
  assert.equal(cp.budgets[native.id].spent,600_000);
  assert.equal(cp.budgets[managed.id].spent,300_000);
  assert.equal(cp.statistics[native.id].total,1_200_000);
  assert.equal(cp.statistics[managed.id].total,500_000);
  assert.equal(installedUsageSeeds(effective,{...physical,timedata2:undefined},at)[native.id],undefined);
  assert.equal(installedUsageSeeds(effective,{...physical,timedata1:undefined},at)[managed.id],undefined);
});

test('effective set count hides both types of numbered rules without editing the archive',()=>{
  const {config}=migrate(profile([
    {sites:'kept.test'},
    {sites:'converted.test'},
    {sites:'advanced.test',countAllowed:true},
  ]));
  config.sites.push({id:'native-site',name:'Native website',patterns:['unnumbered.test']});
  config.rules.push({id:'native',name:'Native rule',kind:'block',enabled:true,
    schedule:config.rules[0].schedule,members:['native-site']});
  const authored=structuredClone(config);
  const effective=compileInstalledRules(config,{...config.legacy.options,numSets:'1'});
  assert.deepEqual(effective.rules.map(rule=>rule.legacySet ?? rule.id),[1,'native']);
  const capped=compileInstalledRules(config,{...config.legacy.options,numSets:'1',sites3:'managed.test'},[3],['numSets','sites3']);
  assert.deepEqual(capped.rules.map(rule=>rule.legacySet ?? rule.id),[1,'native']);
  const full=compileInstalledRules(effective,config.legacy.options);
  assert.deepEqual(new Set(full.rules.map(rule=>rule.legacySet ?? rule.id)),new Set([1,2,3,'native']));
  assert.deepEqual(config,authored);
});

test('physical usage is matched by UUID, carrying exact shifted period, credit and suspension',()=>{
  const {config}=migrate(profile([
    {sites:'clock.test',times:'',limitMins:'12.75',limitPeriod:'4500',limitOffset:'-0.25',rollover:true,allowOverride:true},
    {sites:'suspended.test',times:'',limitMins:'15',limitPeriod:'3600',rollover:true},
    {sites:'lost-row.test',times:'',limitMins:'10',limitPeriod:'900'},
  ],{clockOffset:'37'}));
  const effective=compileInstalledRules(config), first=effective.rules.find(rule=>rule.id===legacyRuleId(timerId(1)));
  const raw={...config.legacy.options,oret:Math.floor(at/1000)+37*60+600};
  const {context}=reference(raw);
  const shifted=Math.floor(at/1000)+37*60;
  const period=context.getTimePeriodStart(shifted,raw.limitPeriod1,raw.limitOffset1);
  const row=[shifted-5000,1245.75,period,123.5,shifted+60,17.5,100.125,period+4500,shifted+125];
  const suspended=[shifted-6000,33.125,-1,555,0,22,99,context.getTimePeriodStart(shifted,3600,0)+3600,0];
  // Physical numbering from the old profile is not the new editor numbering.
  raw.timerId1=timerId(2);raw.timedata1=suspended;
  raw.timerId2=timerId(1);raw.timedata2=row;
  const seeds=installedUsageSeeds(effective,raw,at);
  const seed=seeds[first.id];
  assert.equal(seed.spent,123.5/60);
  assert.equal(seed.carry,17.5/60);
  assert.equal(seed.trackedCarry,100.125/60);
  assert.equal(seed.rolloverEnd,(period+4500-37*60)*1000);
  assert.deepEqual(seed.statistics,{start:row[0]*1000,total:row[1]*1000});
  assert.equal(seed.lockdownUntil,(shifted+60-37*60)*1000);
  assert.equal(seed.minBlockUntil,(shifted+125-37*60)*1000);
  assert.equal(seed.overrideUntil,(shifted+600-37*60)*1000);
  const suspendedSeed=seeds[legacyRuleId(timerId(2))];
  assert.equal(suspendedSeed.suspended,true);
  assert.equal(suspendedSeed.spent,0);
  assert.deepEqual(suspendedSeed.legacyTimeData,suspended);
  assert.equal(seeds[legacyRuleId(timerId(3))],undefined);
  assert.deepEqual(raw.timedata2,row);
});

test('Classic period rollover credits old tracked carry, and an observed future debit survives a wall-clock correction',()=>{
  const {config}=migrate(profile([{sites:'budget.test',times:'',limitMins:'10',limitPeriod:'3600',rollover:true,countAllowed:true}]));
  const effective=compileInstalledRules(config), id=legacyRuleId(timerId(1));
  const raw={...config.legacy.options};
  const {context}=reference(raw);
  const period=context.getTimePeriodStart(Math.floor(at/1000),3600,0);
  raw.timedata1=[period-20000,1000,period-3600,500,0,77,99.25,period,0];
  const original=[...raw.timedata1];
  context.updateRolloverTime(original,10,3600,period);
  const rollover=installedUsageSeeds(effective,raw,at)[id];
  assert.equal(rollover.spent,0);
  assert.equal(rollover.carry,original[5]/60);
  assert.equal(rollover.trackedCarry,original[6]/60);
  assert.equal(rollover.rolloverEnd,original[7]*1000);
  raw.timedata1=[period-20000,1700,period+3600,659,0,59,0,period+7200,0];
  const future=installedUsageSeeds(effective,raw,at)[id];
  assert.equal(future.observedStart,(period+3600)*1000);
  assert.equal(future.spent,659/60);
  assert.equal(future.balance,0);
  const cp=createEngine(effective,{start:at,seeds:{[id]:future}}).checkpoint();
  assert.equal(cp.civilHighWater,(period+3600)*1000);
  assert.equal(cp.budgets[id].spent,659_000);
});

test('shortening a Classic period keeps the current debit without advancing other budgets',()=>{
  const {config}=migrate(profile([
    {sites:'shortened.test',times:'',limitMins:'10',limitPeriod:'3600',rollover:true,countAllowed:true},
    {sites:'unrelated.test',times:'',limitMins:'10',limitPeriod:'3600'},
  ]));
  const effective=compileInstalledRules(config);
  const hour=Math.floor(at/3_600_000)*3600;
  const raw={...config.legacy.options,timedata1:[hour-3600,601,hour,601,0,0,0,hour+604800,0],
    timedata2:[hour-3600,424,hour,424,0,0,0,hour+3600,0]};
  const seeds=installedUsageSeeds(effective,raw,at);
  const id=legacyRuleId(timerId(1));
  const engine=createEngine(effective,{start:at,seeds});
  const cp=engine.checkpoint();
  assert.equal(cp.civilHighWater,at);
  assert.equal(cp.budgets[id].spent,601_000);
  assert.equal(cp.budgets[id].balance,0);
  assert.equal(cp.budgets[id].legacyRolloverEnd,(hour+3600)*1000);
  assert.equal(cp.budgets[legacyRuleId(timerId(2))].spent,424_000);
});
