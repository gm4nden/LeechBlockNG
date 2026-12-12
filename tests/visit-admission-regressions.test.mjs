import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {webcrypto} from 'node:crypto';
import {createEnforcement} from '../website/enforcement.mjs';
import {createEngine} from '../prototype/simulation.mjs';
import {legacyRuleId} from '../prototype/installed-rules.mjs';
import {migrateLegacy,validateConfig} from '../website/migration.mjs';
import {makePasswordVerifier} from '../prototype/demo-credentials.mjs';
import {timerId} from './fixtures/website-legacy.mjs';

const start = new Date(2026,11,10,13,59,0).getTime();
const root = 'moz-extension://visit-regression/';
const gateURL = root+'website/gate.html';
const watch = 'https://media.example/watch';
const excluded = 'https://www.media.example/public';
const outside = 'https://other.example/';
const days = Array(7).fill(true);
const always = [{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}];
const band = [{days:[0,1,2,3,4,5,6],start:'13:00',end:'15:00'}];
const site = (id='media',patterns=['media.example/watch']) => ({id,name:id,patterns,exceptions:[],basis:'open'});
const tab = (id,url,extra={}) => ({id,url,title:'Page',active:id===1,windowId:1,incognito:false,audible:false,status:'complete',mutedInfo:{muted:false},...extra});
const config = (sites,rules) => ({sites,rules,protection:{enabled:false,windows:[],surfaces:[]}});
const block = (...members) => ({id:'block',name:'Password block',kind:'block',enabled:true,allowPassword:true,members,schedule:always,
  timer:{id:timerId(42),visible:true,label:true,size:'1',anchor:'0',offsetX:'2',offsetY:'2',badge:true}});

function signal() {
  const handlers = new Set();
  return {addListener:f=>handlers.add(f),removeListener:f=>handlers.delete(f),emit:(...args)=>[...handlers].map(f=>f(...args))};
}

// Firefox observations and effects only; all admission, migration and gate
// decisions are made by the installed engine and enforcement adapter.
function browserFixture(initial) {
  const records = new Map(initial.map(raw=>[raw.id,structuredClone(raw)]));
  const messages = [], session = new Map();
  const browser = {
    runtime:{id:'visit-regression',getURL:path=>path==='website/service.mjs'?new URL('../website/service.mjs',import.meta.url).href:root+path,onMessage:signal(),async getPlatformInfo(){return {os:'win'};}},
    sessions:{async getTabValue(id,key){return structuredClone(session.get(`${id}:${key}`));},async setTabValue(id,key,value){session.set(`${id}:${key}`,structuredClone(value));},async removeTabValue(id,key){session.delete(`${id}:${key}`);}},
    tabs:{onCreated:signal(),onUpdated:signal(),onRemoved:signal(),onActivated:signal(),onDetached:signal(),onAttached:signal(),onReplaced:signal(),
      async query(filter){return [...records.values()].filter(raw=>!filter?.active || raw.active).map(raw=>structuredClone(raw));},
      async update(id,patch){const old=records.get(id);if(!old)throw Error('Tab gone');if(patch.url)patch={...patch,url:new URL(patch.url,root).href};const next={...old,...patch};records.set(id,next);browser.tabs.onUpdated.emit(id,patch,structuredClone(next));return structuredClone(next);},
      async remove(id){records.delete(id);browser.tabs.onRemoved.emit(id,{});},
      async sendMessage(id,message){const raw=records.get(id);if(!raw)throw Error('Tab gone');messages.push({id,...structuredClone(message)});if(message.type==='website-page-info')return {url:raw.url,title:raw.title,text:'',referrer:''};if(message.type==='website-pause-media')return [];return {accepted:true};}},
    windows:{onFocusChanged:signal(),async getLastFocused(){return {id:1,focused:true};}},
    webNavigation:{onBeforeNavigate:signal(),onCommitted:signal(),onHistoryStateUpdated:signal(),onReferenceFragmentUpdated:signal()},
    action:{setPopup(){},setIcon(){},setBadgeBackgroundColor(){},setBadgeText(){},setTitle(){}},
    i18n:{getMessage:()=>''},commands:{onCommand:signal()},alarms:{create(){},onAlarm:signal()},
  };
  const url = id => records.get(id)?.url;
  return {browser,records,messages,url,session,
    activate(id){const {windowId}=records.get(id);for(const raw of records.values())if(raw.windowId===windowId)raw.active=raw.id===id;browser.tabs.onActivated.emit({tabId:id,windowId});},
    open(raw){records.set(raw.id,raw);browser.tabs.onCreated.emit(structuredClone(raw));},
    async go(id,target){records.set(id,{...records.get(id),url:target});browser.webNavigation.onBeforeNavigate.emit({tabId:id,frameId:0,url:target});browser.webNavigation.onCommitted.emit({tabId:id,frameId:0,url:target});},
    async gateAction(id,action,extra={}){const raw=structuredClone(records.get(id));const replies=browser.runtime.onMessage.emit({type:'website-gate',action,...extra},{tab:raw,url:raw.url,frameId:0});return (await Promise.all(replies)).find(value=>value!==undefined);},
  };
}

async function liveFixture(t,settings,initial,customize,{checkpoint,onStart} = {}) {
  const api=browserFixture(initial),errors=[];
  let wall=start;
  customize?.(api);
  const launch=()=>createEnforcement(api.browser,{clock:()=>wall,tickMs:2**30,sleepCutoffMs:60_000,onError:error=>errors.push(error)});
  let live=launch();
  t.after(async()=>{await live.stop();assert.deepEqual(errors,[]);});
  await live.configure(validateConfig(settings),{checkpoint});
  await live.start(onStart && (()=>onStart(api)));
  return {...api,get live(){return live;},async flush(){await live.flush();},async step(seconds){wall+=seconds*1000;await live.flush();},
    async commit(settings){await live.transaction(checkpoint=>({config:validateConfig(settings),checkpoint}));await live.flush();},
    async restart(settings,placeholder,seconds=0){
      const checkpoint=live.checkpoint();
      await live.stop();
      wall+=seconds*1000;
      api.records.set(placeholder.id,placeholder);
      live=launch();
      await live.configure(validateConfig(settings),{checkpoint});
      await live.start();
    }};
}

function assertGateTarget(raw,target) {
  assert.ok(raw?.startsWith(gateURL+'#'),`Expected a gate for ${target}, got ${raw}`);
  assert.equal(JSON.parse(decodeURIComponent(raw.slice(gateURL.length+1))).url,target);
}

test('an unrelated settings commit does not interrupt an admitted password visit; relevant edits do',async t=>{
  const verifier=await makePasswordVerifier('first password');
  let settings=config([{...site(),blockAction:'password',blockPassword:verifier},site('other',['unrelated.example'])],[block('media')]);
  const p=await liveFixture(t,settings,[tab(1,watch)]);
  assertGateTarget(p.url(1),watch);
  await p.gateAction(1,'password',{password:'first password'});
  assert.equal(p.url(1),watch);
  settings=structuredClone(settings);
  settings.sites[0].name='Renamed website';
  settings.rules[0].name='Renamed restriction';
  settings.rules[0].timer.visible=false;
  settings.rules.push({id:'other-block',kind:'block',name:'Unrelated restriction',enabled:true,members:['other'],schedule:always});
  await p.commit(settings);
  assert.equal(p.url(1),watch);
  assert.equal(p.live.snapshot().media.passwordGranted,true);

  settings=structuredClone(settings);
  settings.sites[0].blockPassword=await makePasswordVerifier('second password');
  await p.commit(settings);
  assertGateTarget(p.url(1),watch);
  assert.equal(p.live.snapshot().media.passwordGranted,false);
  await p.gateAction(1,'password',{password:'second password'});
  assert.equal(p.url(1),watch);

  settings=structuredClone(settings);
  settings.sites[0].patterns.push('media.example/another'); // Still matches the current page.
  await p.commit(settings);
  assertGateTarget(p.url(1),watch);
  await p.gateAction(1,'password',{password:'second password'});
  assert.equal(p.url(1),watch);

  settings=structuredClone(settings);
  settings.rules[0].schedule=band; // Still active, but the applicable policy changed.
  await p.commit(settings);
  assertGateTarget(p.url(1),watch);
  await p.gateAction(1,'password',{password:'second password'});
  assert.equal(p.url(1),watch);

  settings=structuredClone(settings);
  settings.rules[0].allowPassword=false;
  await p.commit(settings);
  assertGateTarget(p.url(1),watch);
  assert.equal((await p.gateAction(1,'status')).password,false);
  settings=structuredClone(settings);
  settings.rules[0].allowPassword=true;
  await p.commit(settings);
  assertGateTarget(p.url(1),watch);
  await p.gateAction(1,'password',{password:'second password'});
  assert.equal(p.url(1),watch);

  await p.go(1,outside);await p.flush();
  await p.go(1,watch);await p.flush();
  assertGateTarget(p.url(1),watch);
  assert.equal(p.live.snapshot().media.passwordGranted,false);
});

test('Classic child inherits at creation even when its first document is excluded and its opener closes',async t=>{
  const settings=delayConfig('media.example/watch');
  const p=await liveFixture(t,settings,[tab(1,watch)]);
  assertGateTarget(p.url(1),watch);
  await p.step(5);
  assert.equal(p.url(1),watch);
  p.open(tab(2,excluded,{openerTabId:1}));
  await p.browser.tabs.remove(1);
  await p.flush();
  assert.equal(p.url(2),excluded);
  // Updating settings while the child is excluded must not erase its admission.
  const renamed=structuredClone(settings);
  renamed.rules.find(rule=>rule.legacyEntry).name='Renamed delay';
  await p.commit(renamed);
  await p.go(2,watch);await p.flush();
  assert.equal(p.url(2),watch);
  await p.go(2,outside);await p.flush();
  await p.go(2,watch);await p.flush();
  assertGateTarget(p.url(2),watch);
});

test('a Classic child cannot acquire an admission the opener earned after creation',async t=>{
  const p=await liveFixture(t,delayConfig('media.example/watch'),[tab(1,watch)]);
  p.open(tab(2,excluded,{openerTabId:1}));await p.flush();
  await p.step(5);
  assert.equal(p.url(1),watch);
  await p.go(2,watch);await p.flush();
  assertGateTarget(p.url(2),watch);
});

test('preview visits remain independent unless explicitly observing the same tab',()=>{
  const settings=delayConfig('a.example','b.example');
  const a=settings.sites.find(site=>site.patterns.includes('a.example')).id;
  const b=settings.sites.find(site=>site.patterns.includes('b.example')).id;
  const engine=createEngine(validateConfig(settings),{start});
  engine.apply({type:'open',site:a,url:'https://a.example/'});
  engine.advanceTo(start+5000);
  engine.apply({type:'open',site:b,url:'https://b.example/'});
  assert.equal(engine.snapshot()[a].state,'allowed');
  assert.equal(engine.snapshot()[b].state,'waiting');
  engine.advanceTo(start+10000);
  assert.equal(engine.snapshot()[a].state,'allowed');
  assert.equal(engine.snapshot()[b].state,'allowed');

  const sharedSettings=delayConfig('media.example/one','media.example/two');
  const one=sharedSettings.sites.find(site=>site.patterns.includes('media.example/one')).id;
  const two=sharedSettings.sites.find(site=>site.patterns.includes('media.example/two')).id;
  const shared=createEngine(validateConfig(sharedSettings),{start});
  shared.apply({type:'open',site:one,tab:1,url:'https://media.example/one'});
  shared.advanceTo(start+5000);
  shared.applyAll([{type:'close',site:one,tab:1},{type:'open',site:two,tab:1,url:'https://media.example/two'}]);
  assert.equal(shared.snapshot()[two].state,'allowed');
});

function legacyOptions(sets,general={}) {
  const options={numSets:String(sets.length),...general};
  for (const [index,set] of sets.entries()) for (const [key,value] of Object.entries({timerId:timerId(index+1),activeBlock:true,days,times:'0000-2400',...set})) options[`${key}${index+1}`]=value;
  return options;
}
const classicDelay = {blockURL:'delayed.html?$S&$U',delaySecs:'5',delayFirst:true,delayFirstMode:'0',delayAutoLoad:true,delayCancel:false};

for (const [mode,key] of [['1','orp'],['2','password']]) test(`changing the Advanced ${key} revokes an open tab's password admission`,async t=>{
  const settings=migrateLegacy(legacyOptions([{sites:'media.example',blockURL:'password.html?$S&$U',passwordRequire:mode,
    delayAllowMins:''}],{[key]:'first'}),{source:'profile',now:start}).config;
  const p=await liveFixture(t,settings,[tab(1,watch)]);
  await p.gateAction(1,'password',{password:'first'});
  await p.flush();
  assert.equal(p.url(1),watch);
  const renamed=structuredClone(settings);
  renamed.legacy.options.setName1='Changed';
  await p.commit(renamed);
  assert.equal(p.url(1),watch);
  const changed=structuredClone(renamed);
  changed.legacy.options[key]='second';
  await p.commit(changed);
  assertGateTarget(p.url(1),watch);
  await p.gateAction(1,'password',{password:'second'});
  await p.flush();
  assert.equal(p.url(1),watch);
  const cleared=structuredClone(changed);
  cleared.legacy.options[key]='';
  await p.commit(cleared);
  assertGateTarget(p.url(1),watch);
  assert.equal((await p.gateAction(1,'status')).password,false);
});

function delayConfig(...targets) {
  const partition=targets.length>1 ? targets.map(sites=>({sites,disable:true})) : [];
  return migrateLegacy(legacyOptions([...partition,{sites:targets.join(' '),...classicDelay}]),{source:'profile',now:start}).config;
}

for (const cold of [false,true]) test(`Classic Count allowed does not arm a history route (${cold?'cold':'warm'} commit)`,async t=>{
  const settings=migrateLegacy(legacyOptions([{sites:'media.example +media.example/public',countAllowed:true,
    activeBlock:false,waitSecs:'10',limitMins:'1',limitPeriod:'3600'}]),{source:'profile',now:start}).config;
  const commit=api=>api.go(1,excluded);
  const p=await liveFixture(t,settings,[tab(1,outside)],undefined,{onStart:cold?commit:undefined});
  if (!cold) {await commit(p);await p.flush();}
  await p.step(3);
  const id=legacyRuleId(timerId(1));
  assert.equal(p.live.checkpoint().budgets[id].spent,3000);
  p.records.get(1).url=watch;
  p.browser.webNavigation.onHistoryStateUpdated.emit({tabId:1,frameId:0,url:watch});
  await p.flush();
  await p.step(7);
  assert.equal(p.url(1),watch,'pushState does not create a navigation obligation');
  const cp=p.live.checkpoint();
  assert.equal(cp.statistics[id].total,10_000);
  assert.equal(cp.budgets[id].spent,10_000);

  await p.go(1,watch);await p.flush();
  await p.step(9);
  assert.equal(p.url(1),watch);
  await p.step(1);
  assertGateTarget(p.url(1),watch);
});

for (const mode of ['warm','cold','buffered before startup']) test(`late Classic referrer cannot arm a commit under override (${mode})`,async t=>{
  const settings=migrateLegacy(legacyOptions([{sites:'>source.example',activeBlock:false,waitSecs:'10',
    activeTabMode:'1',allowOverride:true}]),{source:'profile',now:start}).config;
  const buffered=mode==='buffered before startup', source='https://source.example/';
  const seed=createEngine(settings,{start:buffered?start-3000:start});
  seed.setOverride(start+(buffered?-1000:5000));
  const commit=api=>{
    Object.assign(api.records.get(1),{url:watch,status:'loading',documentId:'overridden',referrer:source});
    const detail={tabId:1,frameId:0,url:watch};
    api.browser.webNavigation.onCommitted.emit(detail,buffered?{at:start-2000}:undefined);
  };
  const p=await liveFixture(t,settings,[tab(1,outside),tab(2,outside)],api=>{
    const send=api.browser.tabs.sendMessage;
    api.browser.tabs.sendMessage=async(id,message)=>{
      if (message.type!=='website-page-info') return send(id,message);
      const raw=api.records.get(id);
      if (raw.status==='complete') return {url:raw.url,documentId:raw.documentId,title:raw.title,referrer:raw.referrer ?? ''};
    };
  },{checkpoint:seed.checkpoint(),onStart:mode==='warm'?undefined:commit});
  if (mode==='warm') {commit(p);await p.flush();}
  await p.step(6);
  await p.browser.tabs.update(1,{status:'complete'});await p.flush();
  await p.step(4);
  assert.equal(p.url(1),watch,'the expired override cannot retroactively arm this commit');
  assert.equal(p.live.checkpoint().statistics[legacyRuleId(timerId(1))].total,4000);

  const load=async documentId=>{
    Object.assign(p.records.get(1),{status:'loading',documentId});
    await p.go(1,watch);await p.flush();
  };
  const finishLoad=async()=>{
    await p.browser.tabs.update(1,{status:'complete'});await p.flush();
  };
  p.activate(2);await p.flush();
  await load('out-of-scope-at-commit');
  p.activate(1);await p.flush();
  await finishLoad();
  await p.step(10);
  assert.equal(p.url(1),watch,'current scope cannot arm a commit made out of scope');

  await load('eligible-at-commit');
  p.activate(2);await p.flush();
  await finishLoad();
  await p.step(10);
  assert.equal(p.url(1),watch,'the originally eligible document is not gated outside its current scope');
  p.activate(1);await p.flush();
  assertGateTarget(p.url(1),watch);
});

// This is the previously converted native mode captured from an older
// build, rather than a navigation-only set newly assigned to Classic.
function navigationDelayConfig(schedule=band) {
  const {file:{config:settings}}=JSON.parse(readFileSync(new URL('./fixtures/website-c85ed78.json',import.meta.url),'utf8'));
  const delay=settings.rules.find(rule=>rule.legacySet===1);
  Object.assign(delay,{schedule,seconds:30,requireFocus:false});
  return {settings,delay};
}

const until = end => [{days:[0,1,2,3,4,5,6],start:'13:00',end}];
const addHardBlock = (settings,delay,end='14:00') => settings.rules.push({...block(...delay.members),allowPassword:false,schedule:until(end)});

for (const [eventType,late] of [['onCommitted',false],['onCommitted',true],['onHistoryStateUpdated',false],['onHistoryStateUpdated',true]]) test(`a hard gate preserves only a genuine intervening article commit (${eventType}, ${late?'late delivery':'queued delivery'})`,async t=>{
  const {settings,delay}=navigationDelayConfig();
  settings.sites.find(site=>delay.members.includes(site.id)).patterns=['navigate.example/article'];
  addHardBlock(settings,delay);
  const article='https://navigate.example/article', prior='https://navigate.example/public';
  const p=await liveFixture(t,settings,[tab(1,prior)]);
  const signal=p.browser.webNavigation[eventType];
  if (eventType==='onCommitted') p.browser.webNavigation.onBeforeNavigate.emit({tabId:1,frameId:0,url:article});
  await p.browser.tabs.update(1,{url:article,status:eventType==='onCommitted'?'loading':'complete'});
  if (late) {
    await p.flush();
    assertGateTarget(p.url(1),article);
  }
  signal.emit({tabId:1,frameId:0,url:article});
  await p.flush();
  assertGateTarget(p.url(1),article);
  const gate=p.url(1);
  p.browser.webNavigation.onBeforeNavigate.emit({tabId:1,frameId:0,url:gate});
  p.browser.webNavigation.onCommitted.emit({tabId:1,frameId:0,url:gate});
  await p.flush();
  assert.equal((await p.gateAction(1,'status')).state,'blocked');
  await p.step(60);
  if (eventType==='onCommitted') {
    assertGateTarget(p.url(1),article);
    const pending=await p.gateAction(1,'status');
    assert.equal(pending.state,'waiting');
    assert.equal(pending.waitSeconds,30);
    await p.step(29);
    assertGateTarget(p.url(1),article);
    await p.step(1);
  }
  assert.equal(p.url(1),article);
});

for (const owed of [false,true]) test(`restarting through about:blank restores only an actually owed navigation delay under a hard gate (${owed?'owed':'already open'})`,async t=>{
  const {settings,delay}=navigationDelayConfig([{days:[0,1,2,3,4,5,6],start:'14:00',end:'15:00'}]);
  addHardBlock(settings,delay,'14:01');
  const article='https://navigate.example/';
  const p=await liveFixture(t,settings,[tab(1,owed?outside:article)]);
  if (!owed) assertGateTarget(p.url(1),article);
  await p.step(60);
  if (owed) { await p.go(1,article);await p.flush(); }
  assertGateTarget(p.url(1),article);
  const gate=p.url(1);
  await p.restart(settings,tab(1,'about:blank'));
  p.browser.webNavigation.onBeforeNavigate.emit({tabId:1,frameId:0,url:gate});
  await p.flush();
  await p.browser.tabs.update(1,{url:gate,status:'loading'});
  p.browser.webNavigation.onCommitted.emit({tabId:1,frameId:0,url:gate});
  await p.browser.tabs.update(1,{status:'complete'});
  await p.flush();
  assert.equal((await p.gateAction(1,'status')).state,'blocked');
  await p.step(60);
  if (owed) {
    assertGateTarget(p.url(1),article);
    assert.equal((await p.gateAction(1,'status')).waitSeconds,30);
    await p.step(30);
  }
  assert.equal(p.url(1),article);
});

test('restoring a new hard gate as an active tab cannot invent a missed navigation delay',async t=>{
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  target.tabScope='active';
  settings.sites.push(site('hard-only',['navigate.example']));
  settings.rules.push({...block('hard-only'),allowPassword:false,schedule:until('14:00')});
  const article='https://navigate.example/';
  const p=await liveFixture(t,settings,[tab(1,outside),tab(2,article)]);
  assertGateTarget(p.url(2),article);
  const gate=p.url(2);
  p.records.get(1).active=false;
  await p.restart(settings,tab(2,'about:blank',{active:true}));
  p.browser.webNavigation.onBeforeNavigate.emit({tabId:2,frameId:0,url:gate});
  await p.flush();
  await p.browser.tabs.update(2,{url:gate,status:'loading'});
  p.browser.webNavigation.onCommitted.emit({tabId:2,frameId:0,url:gate});
  await p.browser.tabs.update(2,{status:'complete'});
  await p.flush();
  assert.equal((await p.gateAction(2,'status')).state,'blocked');
  await p.step(60);
  assert.equal(p.url(2),article,'the background gate never represented an owed navigation delay');
  await p.go(2,outside);await p.flush();
  await p.go(2,article);await p.flush();
  assertGateTarget(p.url(2),article);
  assert.equal((await p.gateAction(2,'status')).waitSeconds,30,'a real navigation as the active tab still owes the delay');
});

for (const shared of [false,true]) test(`an active-only navigation delay remains owed while a hard gate is backgrounded through restart (${shared?'shared':'independent'} hard block)`,async t=>{
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  target.tabScope='active';
  settings.sites.push(site('hard-only',['navigate.example']));
  settings.rules.push({...block(...(shared?[target.id,'hard-only']:['hard-only'])),allowPassword:false,schedule:until('14:00')});
  const article='https://navigate.example/';
  const p=await liveFixture(t,settings,[tab(1,outside),tab(2,outside)]);
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
  assert.equal((await p.gateAction(1,'status')).state,'blocked');
  const gate=p.url(1);
  p.activate(2);await p.flush();
  assert.equal(p.url(1),gate);
  await p.restart(settings,tab(1,'about:blank',{active:false}));
  await p.browser.tabs.update(1,{url:gate,status:'complete'});
  await p.flush();
  assert.equal((await p.gateAction(1,'status')).state,'blocked');
  // With an independent hard block, the delay can count once the tab is
  // active, even while the hard gate still covers that article.
  if (!shared) await p.step(59);
  p.activate(1);await p.flush();
  await p.step(shared?60:1);
  assertGateTarget(p.url(1),article);
  const remaining=shared?30:29;
  assert.equal((await p.gateAction(1,'status')).waitSeconds,remaining);
  await p.step(remaining-1);
  assertGateTarget(p.url(1),article);
  await p.step(1);
  assert.equal(p.url(1),article);
});

test('restarting an activated gate does not add another website to a shared navigation obligation',async t=>{
  const {settings,delay}=navigationDelayConfig();
  const original=settings.sites.find(site=>delay.members.includes(site.id));
  const activeOnly={...original,id:'active-only',name:'Active tabs',tabScope:'active'};
  settings.sites.push(activeOnly);
  delay.members.push(activeOnly.id);
  const article='https://navigate.example/';
  const p=await liveFixture(t,settings,[tab(1,outside),tab(2,outside)]);
  await p.go(2,article);await p.flush();
  assertGateTarget(p.url(2),article);
  p.activate(2);await p.flush();
  const gate=p.url(2);
  await p.restart(settings,tab(2,gate,{active:true}));
  assertGateTarget(p.url(2),article);
  assert.equal((await p.gateAction(2,'status')).waitSeconds,30);
  const edited=structuredClone(settings);
  edited.rules.find(rule=>rule.id===delay.id).members=[activeOnly.id];
  await p.commit(edited);
  assert.equal(p.url(2),article,'the active-only member did not confirm the background navigation');
  await p.go(2,outside);await p.flush();
  await p.go(2,article);await p.flush();
  assertGateTarget(p.url(2),article);
  assert.equal((await p.gateAction(2,'status')).waitSeconds,30,'the remaining member now confirms a real active navigation');
});

test('an observed nonmatching navigation-only rule records an explicitly empty gate proof',()=>{
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  target.tabScope='active';
  const article='https://navigate.example/';
  const engine=createEngine(validateConfig(settings),{start});
  engine.applyAll([],[{id:2,url:article,navigation:1},{id:3,url:'about:blank',navigation:0}]);
  assert.deepEqual(engine.navigationObligations(2),[]);
  assert.equal(engine.navigationObligations(3),undefined,'a restore placeholder has no resolved proof');
  assert.equal(engine.navigationObligations(4),undefined,'there is no proof for an unobserved tab');
});

test('restarting a gate that actually represents a navigation-only delay restarts its full countdown',async t=>{
  const {settings}=navigationDelayConfig();
  const article='https://navigate.example/';
  const p=await liveFixture(t,settings,[tab(1,outside)]);
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
  await p.step(10);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,20);
  const gate=p.url(1);
  await p.restart(settings,tab(1,'about:blank'));
  await p.browser.tabs.update(1,{url:gate,status:'complete'});
  await p.flush();
  assert.equal((await p.gateAction(1,'status')).waitSeconds,30);
  await p.step(29);
  assertGateTarget(p.url(1),article);
  await p.step(1);
  assert.equal(p.url(1),article);
});

for (const advanced of [false,true]) test(`reordering equivalent ${advanced?'metadata and hosted selectors':'domain lists'} preserves a running navigation wait`,async t=>{
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  target.exceptions=['navigate.example/public','website-edited.example/public'];
  if (advanced) Object.assign(target,{
    keywords:['Page','Article'],keywordScope:'title',referrers:['source.example','other-source.example'],
    remoteURL:'https://lists.example/domains.txt',remoteSnapshotURL:'https://lists.example/domains.txt',
    remotePatterns:['remote.example','other-remote.example'],remoteExceptions:['remote.example/public','other-remote.example/public'],
    remoteKeywords:['News','Report'],remoteReferrers:['publisher.example','other-publisher.example'],
  });
  const article='https://navigate.example/article';
  const p=await liveFixture(t,settings,[tab(1,outside)]);
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
  await p.step(11);
  const edited=structuredClone(settings);
  const reordered=edited.sites.find(site=>site.id===target.id);
  for(const key of Object.keys(reordered)) if(Array.isArray(reordered[key])) reordered[key].reverse();
  const gate=p.url(1);
  await p.commit(edited);
  assert.equal(p.url(1),gate);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,19);
  await p.step(19);
  assert.equal(p.url(1),article);
  await p.go(1,outside);await p.flush();
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
  // The saved selector identity must also tolerate the same reorder while
  // the gate is being restored, including decisions based on page metadata.
  await p.restart(settings,tab(1,p.url(1)));
  assertGateTarget(p.url(1),article);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,30);
  await p.step(30);
  assert.equal(p.url(1),article);
});

for (const [privacy,tabScope] of [[undefined,undefined],['any',undefined],[undefined,'any'],['any','any']]) {
  test(`an owed delay survives an equivalent window/tab scope edit (${privacy ?? 'implicit'}, ${tabScope ?? 'implicit'})`,async t=>{
    const {settings,delay}=navigationDelayConfig();
    const target=settings.sites.find(site=>delay.members.includes(site.id));
    delete target.privacy; delete target.tabScope;
    if (privacy) target.privacy=privacy;
    if (tabScope) target.tabScope=tabScope;
    const article='https://navigate.example/article';
    const p=await liveFixture(t,settings,[tab(1,outside)]);
    await p.go(1,article);await p.flush();
    const gate=p.url(1);
    assertGateTarget(gate,article);
    // A profile saved before scope normalization encoded each omitted field as null.
    const fields=['patterns','exceptions','regexBlock','regexAllow','legacyMatch','legacyAllowLBWebsite','matchSubdomains','ignoreHash',
      'keywords','keywordMode','keywordScope','referrers','referrerMode','remoteURL','remoteSnapshotURL','remotePatterns','remoteExceptions','remoteKeywords','remoteReferrers','privacy','tabScope'];
    const values=fields.map(k=>Array.isArray(target[k])?[...new Set(target[k])].sort():target[k]);
    const digest=await webcrypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(values)));
    const proof=p.session.get('1:website-gate-match-v1');
    proof.navigationObligations[0][2][0][1]=Buffer.from(digest).toString('hex');
    const edited=structuredClone(settings);
    const member=edited.sites.find(site=>site.id===target.id);
    if (privacy) delete member.privacy; else member.privacy='any';
    if (tabScope) delete member.tabScope; else member.tabScope='any';
    await p.restart(edited,tab(1,gate));
    assert.equal((await p.gateAction(1,'status')).waitSeconds,30);
    await p.step(10);
    await p.commit(settings);
    assert.equal((await p.gateAction(1,'status')).waitSeconds,20);
    await p.step(20);
    assert.equal(p.url(1),article);
  });
}

for (const edit of ['selector','privacy','tabScope','member','expiry']) test(`a restored navigation proof cannot survive a changed ${edit}`,async t=>{
  // Both narrowed scopes still match the active non-private tab at restore.
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  const article='https://navigate.example/article';
  const p=await liveFixture(t,settings,[tab(1,outside)]);
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
  const edited=structuredClone(settings);
  const member=edited.sites.find(site=>site.id===target.id);
  if(edit==='selector') member.patterns=['navigate.example'];
  if(edit==='privacy') member.privacy='normal';
  if(edit==='tabScope') member.tabScope='active';
  if(edit==='member'){
    edited.sites.push({...target,id:'replacement',name:'Replacement'});
    edited.rules.find(rule=>rule.id===delay.id).members=['replacement'];
  }
  await p.restart(edited,tab(1,p.url(1)),edit==='expiry'?24*60*60:0);
  assert.equal(p.url(1),article,'the typed proof cannot be reconstructed from currently matching websites');
  await p.go(1,outside);await p.flush();
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,30);
});

test('the previous rule-only and order-sensitive session proof still restores a matching navigation delay',async t=>{
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  Object.assign(target,{patterns:['website-edited.example','navigate.example'],keywords:['Page','Article'],keywordScope:'title'});
  const article='https://navigate.example/article';
  const p=await liveFixture(t,settings,[tab(1,outside)]);
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
  const proof=p.session.get('1:website-gate-match-v1');
  // Reproduce the actual field order and hash used in the old profile.
  const oldFields=['patterns','exceptions','regexBlock','regexAllow','legacyMatch','legacyAllowLBWebsite','matchSubdomains','ignoreHash',
    'keywords','keywordMode','keywordScope','referrers','referrerMode','remoteURL','remoteSnapshotURL','remotePatterns','remoteExceptions','remoteKeywords','remoteReferrers'];
  const digest=await webcrypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(oldFields.map(key=>target[key]))));
  proof.matches.find(entry=>entry[0]===target.id)[1]=Buffer.from(digest).toString('hex');
  proof.navigationObligations=proof.navigationObligations.map(entry=>entry.slice(0,2));
  await p.restart(settings,tab(1,p.url(1)));
  assertGateTarget(p.url(1),article);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,30);
  await p.step(30);
  assert.equal(p.url(1),article);
});

test('broadening a navigation-only rule cannot transfer a delay to a previously nonmatching path',async t=>{
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  target.patterns=['navigate.example/watched'];
  const article='https://navigate.example/public';
  const p=await liveFixture(t,settings,[tab(1,outside)]);
  await p.go(1,article);await p.flush();
  assert.equal(p.url(1),article);
  const edited=structuredClone(settings);
  edited.sites.find(site=>site.id===target.id).patterns=['navigate.example'];
  edited.rules.find(rule=>rule.id===delay.id).seconds=60;
  await p.commit(edited);
  assert.equal(p.url(1),article);
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,60);
});

for (const edit of ['member','selector']) test(`an owed navigation delay cannot transfer to a different path after changing its ${edit}`,async t=>{
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  target.patterns=['navigate.example/one'];
  const one='https://navigate.example/one',two='https://navigate.example/two';
  const p=await liveFixture(t,settings,[tab(1,outside)]);
  await p.go(1,one);await p.flush();
  assertGateTarget(p.url(1),one);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,30);
  const edited=structuredClone(settings);
  if (edit==='member') {
    edited.sites.push(site('next-path',['navigate.example/two']));
    edited.rules.find(rule=>rule.id===delay.id).members=['next-path'];
  } else edited.sites.find(site=>site.id===target.id).patterns=['navigate.example/two'];
  await p.commit(edited);
  assert.equal(p.url(1),one,'the old target no longer owes a wait');
  await p.browser.tabs.update(1,{url:two,status:'complete'});
  p.browser.webNavigation.onHistoryStateUpdated.emit({tabId:1,frameId:0,url:two});
  await p.flush();
  assert.equal(p.url(1),two,'history cannot transfer an obligation established for a different selector');
  await p.go(1,two);await p.flush();
  assertGateTarget(p.url(1),two);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,30,'a real commit can establish the edited obligation');
});

for (const matches of [false,true]) test(`a navigation-only selector may resolve after the commit (${matches?'matching':'nonmatching'} article)`,async t=>{
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  Object.assign(target,{keywords:['matchphrase'],keywordScope:'text'});
  const article='https://navigate.example/';
  const p=await liveFixture(t,settings,[tab(1,outside)],api=>{
    const send=api.browser.tabs.sendMessage;
    api.browser.tabs.sendMessage=async(id,message)=>{
      if (message.type!=='website-page-info') return send(id,message);
      const raw=api.records.get(id);
      if (raw.status==='complete') return {url:raw.url,documentId:'article',title:'Article',text:matches?'matchphrase':'other',referrer:''};
    };
  });
  p.browser.webNavigation.onBeforeNavigate.emit({tabId:1,frameId:0,url:article});
  await p.browser.tabs.update(1,{url:article,status:'loading'});
  p.browser.webNavigation.onCommitted.emit({tabId:1,frameId:0,url:article});
  await p.flush();
  assert.equal(p.url(1),article);
  await p.browser.tabs.update(1,{status:'complete'});
  await p.flush();
  if (matches) {
    assertGateTarget(p.url(1),article);
    assert.equal((await p.gateAction(1,'status')).waitSeconds,30);
    await p.step(30);
  }
  assert.equal(p.url(1),article);
});

for (const [name,metadata,ignoreHash,fragment,firstPath,wait] of [
  ['keyword',{keywords:['matchphrase'],keywordScope:'text'},true,'#section','article',true],
  ['referrer',{patterns:['never.example'],referrers:['source.example'],referrerMode:'block'},true,'#section','article',true],
  ['significant fragment',{keywords:['matchphrase'],keywordScope:'text'},false,'#section','article',false],
  ['hashbang',{keywords:['matchphrase'],keywordScope:'text'},true,'#!section','article',false],
  ['history-only candidate',{keywords:['matchphrase'],keywordScope:'text'},true,'#section','public',false],
]) test(`navigation-only metadata proof is tied to the commit's effective target (${name})`,async t=>{
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  Object.assign(target,{patterns:['navigate.example/article'],ignoreHash,...metadata});
  const article=`https://navigate.example/${firstPath}`;
  const changed='https://navigate.example/article'+fragment;
  const p=await liveFixture(t,settings,[tab(1,outside)],api=>{
    const send=api.browser.tabs.sendMessage;
    api.browser.tabs.sendMessage=async(id,message)=>{
      if (message.type!=='website-page-info') return send(id,message);
      const raw=api.records.get(id);
      if (raw.status==='complete') return {url:raw.url,documentId:raw.url===outside?'outside':'article',
        title:'Article',text:'matchphrase',referrer:raw.url===outside?'':'https://source.example/'};
    };
  });
  p.browser.webNavigation.onBeforeNavigate.emit({tabId:1,frameId:0,url:article});
  await p.browser.tabs.update(1,{url:article,status:'loading'});
  p.browser.webNavigation.onCommitted.emit({tabId:1,frameId:0,url:article});
  await p.flush();
  assert.equal(p.url(1),article);
  await p.browser.tabs.update(1,{url:changed,status:'loading'});
  p.browser.webNavigation[firstPath==='article'?'onReferenceFragmentUpdated':'onHistoryStateUpdated'].emit({tabId:1,frameId:0,url:changed});
  await p.flush();
  assert.equal(p.url(1),changed,'metadata is still unresolved');
  await p.browser.tabs.update(1,{status:'complete'});
  await p.flush();
  if (wait) {
    assertGateTarget(p.url(1),changed);
    assert.equal((await p.gateAction(1,'status')).waitSeconds,30);
    await p.step(30);
  }
  assert.equal(p.url(1),changed);
});

for (const changedFragment of [false,true]) test(`a shared navigation obligation retains exactly the confirmed members after ${changedFragment?'an ignored fragment':'unchanged navigation'}`,()=>{
  const {settings,delay}=navigationDelayConfig();
  const target=settings.sites.find(site=>delay.members.includes(site.id));
  Object.assign(target,{keywords:['matchphrase'],keywordScope:'text',ignoreHash:true});
  const sensitive={...target,id:'sensitive',name:'Sensitive',ignoreHash:false};
  settings.sites.push(sensitive);
  delay.members.push(sensitive.id);
  let engine=createEngine(validateConfig(settings),{start});
  const article='https://navigate.example/',changed=article+(changedFragment?'#section':'');
  const candidates=delay.members;
  engine.applyAll([],[{id:1,url:article,navigation:1,pendingSites:candidates}]);
  engine.applyAll([],[{id:1,url:changed,navigation:1,pendingSites:candidates}]);
  engine.applyAll(candidates.map(site=>({type:'open',site,tab:1,url:changed,text:'matchphrase',focused:true})),
    [{id:1,url:changed,navigation:1}]);
  assert.equal(engine.snapshot()[target.id].state,'waiting');
  const edited=structuredClone(settings);
  edited.rules.find(rule=>rule.id===delay.id).members=[sensitive.id];
  engine=engine.reconfigure(validateConfig(edited));
  assert.equal(engine.snapshot()[sensitive.id].state,changedFragment?'allowed':'waiting',
    changedFragment?'the sensitive member never established its own obligation':'the remaining member independently established an obligation');
});

test('an unrelated save preserves a deferred Start until a loading article resolves',async t=>{
  const original='https://wait.example/one',late='https://wait.example/two';
  const settings=config([{...site('wait',['wait.example']),keywords:['matchphrase'],keywordScope:'text'},site('unrelated',['unrelated.example'])],
    [{id:'wait-rule',name:'Wait',kind:'entry',enabled:true,members:['wait'],schedule:always,seconds:30,autoStart:false,autoContinue:true,requireFocus:false},block('unrelated')]);
  const p=await liveFixture(t,settings,[tab(1,original),tab(2,late,{status:'loading'})],api=>{
    const send=api.browser.tabs.sendMessage;
    api.browser.tabs.sendMessage=async(id,message)=>{
      if (message.type!=='website-page-info') return send(id,message);
      const raw=api.records.get(id);
      if (raw.status==='complete') return {url:raw.url,documentId:String(id),title:'Article',text:'matchphrase',referrer:''};
    };
  });
  assertGateTarget(p.url(1),original);
  const requested=await p.gateAction(1,'start');
  assert.equal(requested.state,'click');
  assert.equal(requested.waitReady,false);
  assert.equal(requested.startRequested,true);
  const edited=structuredClone(settings);
  edited.sites[1].name='Renamed unrelated website';
  await p.commit(edited);
  assert.equal((await p.gateAction(1,'status')).startRequested,true);
  await p.browser.tabs.update(2,{status:'complete'});
  await p.flush();
  assertGateTarget(p.url(2),late);
  assert.equal((await p.gateAction(1,'status')).state,'waiting');
  await p.step(30);
  assert.equal(p.url(1),original);
  assert.equal(p.url(2),late);
});

for (const forged of [false,true]) test(`Firefox restoring an earlier-build navigation-only gate after about:blank still requires the full wait${forged?' even with URL-supplied obligation IDs':''}`,async t=>{
  const {settings}=navigationDelayConfig();
  const article='https://navigate.example/';
  const p=await liveFixture(t,settings,[tab(1,'about:blank')]);
  const restored=gateURL+'#'+encodeURIComponent(JSON.stringify({url:article,media:[],...(forged?{navigationObligations:[]}: {})}));
  p.browser.webNavigation.onBeforeNavigate.emit({tabId:1,frameId:0,url:restored});
  await p.flush(); // The tab still reports the restore placeholder.
  await p.browser.tabs.update(1,{url:restored,status:'loading'});
  p.browser.webNavigation.onCommitted.emit({tabId:1,frameId:0,url:restored});
  await p.browser.tabs.update(1,{status:'complete'});
  await p.flush();
  assertGateTarget(p.url(1),article);
  const gate=await p.gateAction(1,'status');
  assert.equal(gate.state,'waiting');
  assert.equal(gate.waitSeconds,30);
  await p.step(29);
  assertGateTarget(p.url(1),article);
  await p.step(1);
  assert.equal(p.url(1),article);
  await p.go(1,article+'other');await p.flush();
  assert.equal(p.url(1),article+'other','the completed wait admits this host');
  await p.go(1,outside);await p.flush();
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
});

test('editing the duration of a pending navigation-only delay restarts the wait, not the article',async t=>{
  const {settings,delay}=navigationDelayConfig([{days:[0,1,2,3,4,5,6],start:'14:00',end:'15:00'}]);
  const article='https://navigate.example/';
  const p=await liveFixture(t,settings,[tab(1,article),tab(2,article)]);
  await p.step(60);
  assert.equal(p.url(1),article);
  assert.equal(p.url(2),article);

  // The schedule starting doesn't gate either document, but a true reload
  // establishes an obligation for just that tab.
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
  await p.step(10);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,20);
  const edited=structuredClone(settings);
  edited.rules.find(rule=>rule.id===delay.id).seconds=60;
  await p.commit(edited);
  assertGateTarget(p.url(1),article);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,60);
  assert.equal(p.url(2),article,'the edit must not invent a navigation in another tab');
  await p.step(59);
  assertGateTarget(p.url(1),article);
  assert.equal((await p.gateAction(1,'status')).waitSeconds,1);
  await p.step(1);
  assert.equal(p.url(1),article);

  await p.go(1,outside);await p.flush();
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
  const inactive=structuredClone(edited);
  inactive.rules.find(rule=>rule.id===delay.id).schedule=[{days:[0,1,2,3,4,5,6],start:'15:00',end:'16:00'}];
  await p.commit(inactive);
  assert.equal(p.url(1),article,'ending the active period releases the gate');
  await p.commit(edited);
  assert.equal(p.url(1),article,'the old obligation cannot recur in a new active period');
  await p.go(1,article);await p.flush();
  assertGateTarget(p.url(1),article);
});

test('a shared converted delay admits the physical tab on same-host paths in different websites',async t=>{
  const migrated=migrateLegacy(legacyOptions([
    {sites:'media.example/one',disable:true},
    {sites:'media.example/two',disable:true},
    {sites:'media.example/one media.example/two',...classicDelay},
  ]),{source:'profile',now:start});
  const rule=migrated.config.rules.find(rule=>rule.legacySet===3);
  assert.equal(rule.legacyEntry,true);
  assert.equal(rule.members.length,2);
  const one='https://media.example/one',two='https://www.media.example/two';
  const p=await liveFixture(t,migrated.config,[tab(1,one)]);
  assertGateTarget(p.url(1),one);
  await p.step(5);
  assert.equal(p.url(1),one);
  p.open(tab(2,two,{openerTabId:1}));await p.flush();
  assert.equal(p.url(2),two);
  await p.go(1,two);await p.flush();
  assert.equal(p.url(1),two);
  p.open(tab(3,two));await p.flush();
  assertGateTarget(p.url(3),two);
  await p.go(1,outside);await p.flush();
  await p.go(1,one);await p.flush();
  assertGateTarget(p.url(1),one);
});

test('Classic host admission survives exempt departure pages but expires on other blockable schemes',async t=>{
  const settings=delayConfig('media.example');
  const p=await liveFixture(t,settings,[tab(1,watch)]);
  assertGateTarget(p.url(1),watch);
  await p.step(5);
  assert.equal(p.url(1),watch);

  for (const exempt of ['about:blank','data:text/html,temporary',root+'blocked.html','https://www.proginosko.com/leechblock/',
    `view-source:${excluded}`,'view-source:about:blank','view-source:https://www.proginosko.com/leechblock/']) {
    await p.go(1,exempt);await p.flush();
    await p.go(1,watch);await p.flush();
    assert.equal(p.url(1),watch,`Classic exempt page ${exempt} must not revoke the admitted host`);
  }
  for (const departure of ['about:support','file:///tmp/local.html','moz-extension://other/blocked.html',
    `view-source:${outside}`,'view-source:file:///tmp/local.html']) {
    await p.go(1,departure);await p.flush();
    await p.go(1,watch);await p.flush();
    assertGateTarget(p.url(1),watch);
    await p.step(5);
    assert.equal(p.url(1),watch);
  }
});

test('preview uses the same Classic-significant non-HTTP host departures',()=>{
  const settings=delayConfig('media.example');
  const id=settings.sites.find(site=>site.patterns.includes('media.example')).id;
  const engine=createEngine(validateConfig(settings),{start});
  engine.apply({type:'open',site:id,tab:1,url:watch});
  engine.advanceTo(start+5000);
  assert.equal(engine.snapshot()[id].state,'allowed');
  engine.apply({type:'activity',site:id,tab:1,url:'about:blank'});
  engine.apply({type:'activity',site:id,tab:1,url:watch});
  assert.equal(engine.snapshot()[id].state,'allowed');
  engine.apply({type:'activity',site:id,tab:1,url:'about:support'});
  engine.apply({type:'activity',site:id,tab:1,url:watch});
  assert.equal(engine.snapshot()[id].state,'waiting');
  engine.advanceTo(start+9999);
  assert.equal(engine.snapshot()[id].state,'waiting');
  engine.advanceTo(start+10000);
  assert.equal(engine.snapshot()[id].state,'allowed');
  engine.apply({type:'activity',site:id,tab:1,url:`view-source:${excluded}`});
  engine.apply({type:'activity',site:id,tab:1,url:watch});
  assert.equal(engine.snapshot()[id].state,'allowed');
  engine.apply({type:'activity',site:id,tab:1,url:`view-source:${outside}`});
  engine.apply({type:'activity',site:id,tab:1,url:watch});
  assert.equal(engine.snapshot()[id].state,'waiting');
});

test('a redirect-loop gate forecasts from the destination that stays open',async t=>{
  const a='https://first.example/',b='https://second.example/';
  const {config:settings}=migrateLegacy(legacyOptions([
    {sites:'second.example',times:'1401-1402',applyFilter:true,minBlock:'5'},
    {sites:'second.example',times:'1402-1410',blockURL:'password.html?$S&$U',passwordRequire:'3',passwordSetSpec:'sample'},
  ]),{source:'profile',now:start});
  settings.sites.push({...site('first',['first.example']),blockAction:'redirect',redirectUrl:b},
    {...site('second',['second.example']),blockAction:'redirect',redirectUrl:a});
  const redirectBand = end => [{days:[0,1,2,3,4,5,6],start:'14:00',end}];
  settings.rules.push({...block('first'),id:'first-redirect',allowPassword:false,schedule:redirectBand('24:00'),timer:undefined},
    {...block('second'),id:'second-redirect',allowPassword:false,schedule:redirectBand('14:03'),timer:undefined});
  const p=await liveFixture(t,settings,[tab(1,a)]);
  await p.step(60);
  if (p.url(1)===b) {
    await p.go(1,b);
    await p.flush();
  }
  assertGateTarget(p.url(1),b);
  const gate=await p.gateAction(1,'status'), opening=start+240_000;
  assert.equal(gate.state,'blocked');
  assert.equal(gate.nextTime,opening);
  for (let minute=0;minute<3;minute++) await p.step(60);
  assert.equal(p.url(1),b);
  assert.ok(p.messages.some(message=>message.id===1 && message.type==='website-filter' && message.filter));
});

test('imported passive delay waits for navigation while immediate scheduled delay still warns',async t=>{
  const passive='https://passive.example/',immediate='https://warning.example/';
  const saved=legacyOptions([
    {sites:'passive.example',times:'1400-1500',activeBlock:false,...classicDelay},
    {sites:'warning.example',times:'1400-1500',...classicDelay},
  ],{warnSecs:'30',warnImmediate:true});
  const {config:settings}=migrateLegacy(saved,{source:'profile',now:start});
  const p=await liveFixture(t,settings,[tab(1,passive),tab(2,immediate)]);
  await p.step(30);
  assert.ok(p.messages.some(message=>message.id===2&&message.type==='website-alert'&&message.text.includes('0:30')));
  assert.ok(!p.messages.some(message=>message.id===1&&message.type==='website-alert'));
  await p.step(30);
  assert.equal(p.url(1),passive);
  assertGateTarget(p.url(2),immediate);
  await p.go(1,passive+'another');
  await p.flush();
  assertGateTarget(p.url(1),passive+'another');
});
