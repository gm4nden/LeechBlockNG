import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext,constants} from 'node:vm';
import {webcrypto} from 'node:crypto';
import {createEnforcement} from '../website/enforcement.mjs';
import {createEngine} from '../prototype/simulation.mjs';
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
  return {browser,records,messages,url,
    open(raw){records.set(raw.id,raw);browser.tabs.onCreated.emit(structuredClone(raw));},
    async go(id,target){records.set(id,{...records.get(id),url:target});browser.webNavigation.onBeforeNavigate.emit({tabId:id,frameId:0,url:target});browser.webNavigation.onCommitted.emit({tabId:id,frameId:0,url:target});},
    async gateAction(id,action,extra={}){const raw=structuredClone(records.get(id));const replies=browser.runtime.onMessage.emit({type:'website-gate',action,...extra},{tab:raw,url:raw.url,frameId:0});return (await Promise.all(replies)).find(value=>value!==undefined);},
  };
}

async function liveFixture(t,settings,initial) {
  const api=browserFixture(initial),errors=[];
  let wall=start;
  const live=createEnforcement(api.browser,{clock:()=>wall,tickMs:2**30,sleepCutoffMs:60_000,onError:error=>errors.push(error)});
  t.after(async()=>{await live.stop();assert.deepEqual(errors,[]);});
  await live.configure(validateConfig(settings));
  await live.start();
  return {...api,live,async flush(){await live.flush();},async step(seconds){wall+=seconds*1000;await live.flush();},
    async commit(settings){await live.transaction(checkpoint=>({config:validateConfig(settings),checkpoint}));await live.flush();}};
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

function delayConfig(...targets) {
  const partition=targets.length>1 ? targets.map(sites=>({sites,disable:true})) : [];
  return migrateLegacy(legacyOptions([...partition,{sites:targets.join(' '),...classicDelay}]),{source:'profile',now:start}).config;
}

// This is the previously converted native mode captured from an older
// build, rather than a navigation-only set newly assigned to Classic.
function navigationDelayConfig(schedule=band) {
  const {file:{config:settings}}=JSON.parse(readFileSync(new URL('./fixtures/website-c85ed78.json',import.meta.url),'utf8'));
  const delay=settings.rules.find(rule=>rule.legacySet===1);
  Object.assign(delay,{schedule,seconds:30,requireFocus:false});
  return {settings,delay};
}

test('Firefox restoring a navigation-only gate after an initial about:blank still requires the full wait',async t=>{
  const {settings}=navigationDelayConfig();
  const article='https://navigate.example/';
  const p=await liveFixture(t,settings,[tab(1,'about:blank')]);
  const restored=gateURL+'#'+encodeURIComponent(JSON.stringify({url:article,media:[]}));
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

// The fallback must preserve behavior, not just a migration flag. Run the
// actual Classic background and bridge on both delayed-page modes.
test('Classic passive delay waits for navigation while immediate scheduled delay still warns',async t=>{
  let wall=start,elapsed=0;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>elapsed);
  const passive='https://passive.example/',immediate='https://warning.example/';
  const saved=legacyOptions([
    {sites:'passive.example',times:'1400-1500',activeBlock:false,...classicDelay},
    {sites:'warning.example',times:'1400-1500',...classicDelay},
  ],{warnSecs:'30',warnImmediate:true});
  const p=browserFixture([tab(1,passive),tab(2,immediate)]);
  p.browser.storage={local:{async get(keys){if(keys==null)return structuredClone(saved);return Object.fromEntries((typeof keys==='string'?[keys]:keys).filter(key=>Object.hasOwn(saved,key)).map(key=>[key,structuredClone(saved[key])]));},async set(patch){Object.assign(saved,structuredClone(patch));},async remove(keys){for(const key of keys)delete saved[key];}},sync:{async get(){return {};},async set(){},async remove(){}},managed:{async get(){return {};}}};
  const context=createContext({browser:p.browser,Date,crypto:webcrypto,console:{log(){},warn(){}},window:{setInterval(){return 1;},clearInterval(){}}});
  const scripts=['common.js','background.js','website/background-entry.js'].map(name=>readFileSync(new URL('../'+name,import.meta.url),'utf8')).join('\n');
  runInContext(scripts,context,{importModuleDynamically:constants.USE_MAIN_CONTEXT_DEFAULT_LOADER});
  const service=await context.websiteService();
  t.after(()=>service.live.stop());
  assert.equal(context.gLegacySets.has(1),true);
  assert.equal(context.gLegacySets.has(2),true);
  for (const raw of p.records.values()) context.handleMessage({type:'loaded',url:raw.url},{tab:raw},()=>{});
  async function tick(seconds){wall+=seconds*1000;elapsed+=seconds*1000;context.processTabs(false);await Promise.resolve();await service.live.flush();}
  await tick(30);
  assert.ok(p.messages.some(message=>message.id===2&&message.type==='alert'&&message.text.includes('30 seconds')));
  assert.ok(!p.messages.some(message=>message.id===1&&message.type==='alert'));
  await tick(30);
  assert.equal(p.url(1),passive);
  assert.ok(p.url(2).startsWith(root+'delayed.html?'),p.url(2));
  await p.browser.tabs.update(1,{url:passive+'another',status:'complete'});
  await service.live.flush();
  assert.ok(p.url(1).startsWith(root+'delayed.html?'),p.url(1));
});
