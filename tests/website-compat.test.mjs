import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext,constants} from 'node:vm';
import {webcrypto} from 'node:crypto';
import {createEngine} from '../prototype/simulation.mjs';

const root='moz-extension://compat-test/';
const target='https://limits.example/article';
const timerIds=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333'];
const ruleId=n=>`legacy-rule-${timerIds[n-1]}`;
const date=Date.UTC(2026,11,10,14,10);
const dayNames=Array(7).fill(true);
const periodStart=Math.floor(date/3_600_000)*3600;
const tab=(id=1)=>({id,url:target,title:'Example article',active:id===1,windowId:1,incognito:false,audible:false,status:'complete',mutedInfo:{muted:false}});
const usage=(total,spent,carry,tracked)=>[periodStart-86400,total,periodStart,spent,0,carry,tracked,periodStart+3600,0];
function profile(extra={}) {
  return {numSets:'2',timerId1:timerIds[0],timerId2:timerIds[1],sites1:'limits.example',sites2:'limits.example',
    activeBlock1:true,activeBlock2:true,days1:dayNames,days2:dayNames,limitMins1:'40',limitMins2:'10',
    limitPeriod1:'3600',limitPeriod2:'3600',rollover1:true,rollover2:true,countFocus1:false,countAllowed2:true,
    timedata1:usage(1200,600,300,1800),timedata2:usage(900,580,10,20),timerVisible1:true,timerVisible2:false,timerMaxHours:'1',...extra};
}
function signal(){const handlers=new Set();return {addListener:f=>handlers.add(f),removeListener:f=>handlers.delete(f),emit:(...args)=>[...handlers].map(f=>f(...args))};}
function clock(t) {
  let now=date, elapsed=0;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(performance,'now',()=>elapsed);
  return {now:()=>now,advance(seconds){now+=seconds*1000;elapsed+=seconds*1000;}};
}
const scripts=['common.js','background.js','website/background-entry.js'].map(name=>readFileSync(new URL('../'+name,import.meta.url),'utf8')).join('\n');

// Execute the actual classic background and installed bridge. Only Firefox
// observations, storage, toolbar effects and hosted HTTP replies are faked.
async function launch(t,saved,tabs=[tab()]) {
  const records=new Map(tabs.map(raw=>[raw.id,structuredClone(raw)]));
  const badges=new Map(), titles=new Map(), messages=[], requests=[], warnings=[];
  const storage={async get(keys){if(keys==null)return structuredClone(saved);const selected=typeof keys==='string'?[keys]:keys;return Object.fromEntries(selected.filter(k=>Object.hasOwn(saved,k)).map(k=>[k,structuredClone(saved[k])]));},async set(patch){Object.assign(saved,structuredClone(patch));},async remove(keys){for(const key of keys)delete saved[key];}};
  const browser={
    runtime:{id:'compat-test',getURL:path=>path==='website/service.mjs'?new URL('../website/service.mjs',import.meta.url).href:root+path,onMessage:signal(),async getPlatformInfo(){return {os:'win'};}},
    storage:{local:storage,sync:{async get(){return {};},async set(){},async remove(){}},managed:{async get(){return {};}}},
    i18n:{getMessage:()=>''}, action:{setPopup(){},setIcon(){},setBadgeBackgroundColor(){},setBadgeText({tabId,text}){badges.set(tabId,text);},setTitle({tabId,title}){titles.set(tabId,title);}},
    tabs:{onCreated:signal(),onUpdated:signal(),onActivated:signal(),onRemoved:signal(),onDetached:signal(),onAttached:signal(),onReplaced:signal(),
      async query(filter){return [...records.values()].filter(raw=>!filter?.active || raw.active).map(raw=>structuredClone(raw));},
      async update(id,patch){const old=records.get(id);if(!old)throw Error('Tab gone');const next={...old,...patch};records.set(id,next);browser.tabs.onUpdated.emit(id,patch,structuredClone(next));return structuredClone(next);},
      async remove(id){records.delete(id);browser.tabs.onRemoved.emit(id,{});},
      async sendMessage(id,message){if(!records.has(id))throw Error('Tab gone');messages.push({id,...structuredClone(message)});if(message.type==='website-page-info')return {url:records.get(id).url,title:records.get(id).title,text:'',referrer:''};if(message.type==='website-pause-media')return [];return {accepted:true};}},
    windows:{onFocusChanged:signal(),async getLastFocused(){return {id:1,focused:true};}},
    webNavigation:{onBeforeNavigate:signal(),onCommitted:signal(),onHistoryStateUpdated:signal(),onReferenceFragmentUpdated:signal()},
    commands:{onCommand:signal()}, alarms:{create(){},onAlarm:signal()},
  };
  const context=createContext({browser,Date,crypto:webcrypto,console:{log(){},warn(...args){warnings.push(args.join(' '));}},window:{setInterval(){return 1;},clearInterval(){}},
    fetch:url=>new Promise(resolve=>requests.push({url,reply:(text,status=200)=>resolve({status,async text(){return text;}})}))});
  runInContext(scripts,context,{importModuleDynamically:constants.USE_MAIN_CONTEXT_DEFAULT_LOADER});
  const api=await context.websiteService();
  t.after(()=>api.live.stop());
  const send=(message,page='popup.html',id=99)=>{
    const sender={id:browser.runtime.id,url:root+page,frameId:0,tab:{id,url:root+page}};
    return Promise.resolve(browser.runtime.onMessage.emit(message,sender).find(value=>value!==undefined));
  };
  const stats=()=>send({type:'website-settings',op:'statistics'},'stats.html');
  const classicSave=(patch,id=99)=>send({type:'website-settings',op:'classic-save',base:api.repo.revision(),options:{...context.gOptions,...patch},allowLossy:true},'options.html',id);
  async function tickClassic(){
    for(const raw of records.values()) if(raw.url.startsWith('https:')) context.handleMessage({type:'loaded',url:raw.url},{tab:raw},()=>{});
    context.processTabs(false);await Promise.resolve();await api.live.flush();
  }
  await tickClassic();
  await tickClassic();
  return {api,context,browser,records,badges,titles,messages,requests,warnings,send,stats,classicSave,tickClassic,
    async flushHosted(){await new Promise(setImmediate);await runInContext('gSiteListUpdates',context);},
    async persist(){await api.repo.persist(api.live.checkpoint());}};
}

test('mixed toolbar and popup/shortcut allowance commands select the actual limiting owner',async t=>{
  const time=clock(t);
  const saved=profile(),p=await launch(t,saved);
  assert.equal(p.context.gLegacySets.has(1),false);
  assert.equal(p.context.gLegacySets.has(2),true);
  assert.equal(p.badges.get(1),'0:30');
  assert.match(p.titles.get(1),/0:30/);
  assert.equal(p.messages.findLast(m=>m.type==='timer').timers.length,0,'Classic overlay is hidden independently');
  assert.equal(p.messages.findLast(m=>m.type==='website-timer').timers.length,1,'native overlay is still visible');
  await p.classicSave({showTimer2:false});await p.tickClassic();
  assert.equal(p.badges.get(1),'','the eligible native timer is beyond the ten-minute badge threshold');
  await p.classicSave({showTimer2:true});await p.tickClassic();
  await p.send({type:'reset-rollover'});
  assert.equal(saved.timedata2[5],0);
  assert.equal(p.api.live.checkpoint().budgets[ruleId(1)].carry,300_000);
  await Promise.all(p.browser.commands.onCommand.emit('lb-discard-time'));
  assert.equal(saved.timedata2[3],600);
  assert.equal(saved.timedata2[6],0);
  assert.equal(p.api.live.checkpoint().budgets[ruleId(1)].spent,600_000);
  await p.classicSave({disable2:true});
  await p.browser.tabs.update(1,{url:target,status:'complete'});await p.tickClassic();
  await Promise.all(p.browser.commands.onCommand.emit('lb-reset-rollover'));
  assert.equal(saved.websiteUsageV1.checkpoint.budgets[ruleId(1)].carry,0);
  assert.equal(saved.websiteUsageV1.checkpoint.budgets[ruleId(1)].spent,600_000);
  await p.send({type:'discard-time'});
  const b=saved.websiteUsageV1.checkpoint.budgets[ruleId(1)];
  assert.equal(b.balance,0);
  assert.equal(b.legacyTrackedCarry,0);
  assert.match(p.records.get(1).url,/website\/gate\.html/);
  const {options,native}=await p.stats();
  assert.equal(native[1].balance,0);
  assert.equal(options.timedata1[1],1200,'discarded allowance is not lifetime usage');
  await p.send({type:'restart',set:1},'stats.html');
  assert.equal(saved.websiteUsageV1.checkpoint.statistics[ruleId(1)].total,0);
  assert.equal(saved.websiteUsageV1.checkpoint.budgets[ruleId(1)].balance,0,'restarting statistics cannot replenish the allowance');
  time.advance(periodStart+3600-time.now()/1000);await p.tickClassic();
  assert.equal((await p.stats()).native[1].balance,2400,'discarded time must not carry into the next period');
});

test('native lifetime and current balance survive reconfigure, background restart, and returning to Classic',async t=>{
  const time=clock(t),saved=profile({disable2:true});
  let p=await launch(t,saved,[tab(),tab(2)]);
  time.advance(4);await p.tickClassic();
  let view=await p.stats();
  assert.equal(view.options.timedata1[1],1204,'multiple matching open tabs charge the stable rule once');
  assert.equal(view.native[1].balance,2096);
  const draft=structuredClone(p.api.repo.config());draft.rules.find(r=>r.id===ruleId(1)).amount=50;
  await p.send({type:'website-settings',op:'commit',base:p.api.repo.revision(),draft},'website/settings.html');
  time.advance(3);await p.tickClassic();view=await p.stats();
  assert.equal(view.options.timedata1[1],1207);
  assert.equal(view.native[1].balance,2693,'read capacity from the edited native rule, not its archived Classic cap');
  await p.persist();await p.api.live.stop();
  p=await launch(t,saved,[tab(),tab(2)]);
  view=await p.stats();assert.equal(view.options.timedata1[1],1207);assert.equal(view.native[1].balance,2693);
  await p.classicSave({closeTab1:true});
  view=await p.stats();assert.equal(view.native[1],undefined);assert.equal(view.options.limitMins1,'50');assert.equal(view.options.timedata1[1],1207);assert.equal(view.options.timedata1[3],607);
  time.advance(2);await p.tickClassic();view=await p.stats();
  assert.equal(view.options.timedata1[1],1209);assert.equal(view.options.timedata1[3],609);
  await p.classicSave({closeTab1:false});
  view=await p.stats();assert.equal(view.options.timedata1[1],1209);assert.equal(view.native[1].balance,2691);

  // A reset while the same identity runs in Classic is authoritative even
  // when the retired native checkpoint has a larger lifetime total.
  await p.classicSave({closeTab1:true});
  const trackingStart=time.now()/1000;
  await p.send({type:'restart',set:1},'stats.html');
  time.advance(2);await p.tickClassic();
  view=await p.stats();
  assert.equal(view.options.timedata1[0],trackingStart);
  assert.equal(view.options.timedata1[1],2);
  await p.classicSave({closeTab1:false});
  view=await p.stats();
  assert.equal(view.options.timedata1[0],trackingStart);
  assert.equal(view.options.timedata1[1],2,'reset Classic statistics supersede the retired native total');
  assert.equal(view.native[1].balance,2689,'resetting statistics is independent of allowance consumption');
});

test('lockdown uses the longest enabled overlapping expiry, ignoring a disabled converted set',async t=>{
  const time=clock(t),p=await launch(t,profile({numSets:'3',countAllowed2:false,countFocus2:false,disable2:true,
    timerId3:timerIds[2],sites3:'limits.example',activeBlock3:true,countFocus3:false,days3:dayNames,
    limitMins3:'10',limitPeriod3:'3600'}));
  const site=p.api.repo.config().rules.find(r=>r.id===ruleId(1)).members[0];
  await p.send({type:'lockdown',set:2,endTime:time.now()/1000+300},'lockdown.html');await p.api.live.flush();
  assert.equal(p.api.live.snapshot()[site].state,'allowed');
  await p.send({type:'lockdown',set:1,endTime:time.now()/1000+60},'lockdown.html');await p.api.live.flush();
  assert.equal(p.api.live.snapshot()[site].lockdownUntil,time.now()+60_000);
  await p.send({type:'lockdown',set:3,endTime:time.now()/1000+120},'lockdown.html');await p.api.live.flush();
  assert.equal(p.api.live.snapshot()[site].lockdownUntil,time.now()+120_000);
  await p.send({type:'lockdown',set:3,endTime:0},'lockdown.html');await p.api.live.flush();
  assert.equal(p.api.live.snapshot()[site].lockdownUntil,time.now()+60_000);
  assert.match(p.records.get(1).url,/website\/gate\.html/);
  // Native settings can enable a rule whose archived Classic set is disabled.
  // Its existing expiry, and subsequent Classic lockdowns, must now apply.
  const draft=structuredClone(p.api.repo.config());
  draft.rules.find(r=>r.id===ruleId(2)).enabled=true;
  await p.send({type:'website-settings',op:'commit',base:p.api.repo.revision(),draft},'website/settings.html');
  assert.equal(p.api.live.snapshot()[site].lockdownUntil,time.now()+300_000);
  await p.send({type:'lockdown',set:2,endTime:time.now()/1000+360},'lockdown.html');await p.api.live.flush();
  assert.equal(p.api.live.snapshot()[site].lockdownUntil,time.now()+360_000);
  await p.send({type:'lockdown',set:2,endTime:0},'lockdown.html');await p.api.live.flush();
  assert.equal(p.api.live.snapshot()[site].lockdownUntil,time.now()+60_000);
});

function optionsEditor(p) {
  const form={inert:false},state={hidden:0,disabled:false},alerts=[];
  const context=createContext({
    document:{getElementById:()=>form,addEventListener(){}},
    window:{confirm:()=>true,alert:message=>alerts.push(message),addEventListener(){}},
    browser:{runtime:{sendMessage:message=>p.send(message,'options.html'),getPlatformInfo:async()=>({os:'win'})},storage:{onChanged:signal()}},
    $:()=>({html:()=>'',dialog(){},button(action){state.disabled=action==='disable';},hide({complete}){state.hidden++;complete();}})
  });
  runInContext(readFileSync(new URL('../options.js',import.meta.url),'utf8'),context);
  context.gWebsiteBase=p.api.repo.revision();
  let reload;
  context.retrieveOptions=()=>{reload=p.send({type:'website-settings',op:'classic-read'},'options.html').then(reply=>{context.gWebsiteBase=reply.base;return reply;});};
  return {context,form,state,alerts,getReload:()=>reload};
}

for(const mode of ['password','code']) test(`hosted list save and close keep ${mode} authorization until the atomic save finishes, with retry on failure`,async t=>{
  clock(t);
  const saved=profile({numSets:'1',sites1:'old.example',sitesURL1:'https://lists.example/a',
    oa:mode==='password'?'1':'2',password:'fixture-password'});
  const editorTab={...tab(99),url:root+'options.html',active:true};
  const p=await launch(t,saved,[editorTab]);
  const auth=await p.send({type:'website-settings',op:'load'},'website/settings.html');
  await p.send({type:'website-settings',op:'unlock',value:mode==='password'?'fixture-password':auth.challenge.code},'website/settings.html');
  await p.classicSave({setName1:'Renamed'});
  assert.equal(p.requests.length,1,'unrelated saves do not fetch the hosted list');
  const editor=optionsEditor(p),base=p.api.repo.revision();
  const options={...p.context.gOptions,sitesURL1:'https://lists.example/b'};
  let pending=editor.context.commitClassicOptions(options,true);
  await new Promise(setImmediate);
  assert.deepEqual(p.requests.map(r=>r.url),['https://lists.example/a','https://lists.example/b']);
  assert.equal(editor.form.inert,true);
  assert.equal(editor.state.disabled,true);
  assert.equal(saved.sitesURL1,'https://lists.example/a');
  assert.equal(saved.sites1,'old.example');
  assert.equal(p.records.has(99),true,'Save & Close has not closed while fetching');
  // Another click (or shortcut) cannot start a second save while pending.
  await editor.context.commitClassicOptions(options,false);
  assert.equal(p.requests.length,2);
  p.requests[1].reply('',503);await pending;
  assert.match(editor.alerts[0],/HTTP 503.*Options were not saved.*Retry/);
  assert.equal(editor.form.inert,false);
  assert.equal(editor.state.disabled,false);
  assert.equal(editor.state.hidden,0);
  assert.equal(p.records.has(99),true);
  assert.equal(p.api.repo.revision(),base);
  assert.equal(saved.sitesURL1,'https://lists.example/a');
  assert.equal(saved.sites1,'old.example');

  // Retry the very same editor draft; no stale source commit or new unlock.
  pending=editor.context.commitClassicOptions(options,false);
  await new Promise(setImmediate);
  assert.equal(p.requests[2].url,'https://lists.example/b');
  p.requests[0].reply('stale.example');await p.flushHosted();
  assert.equal(saved.sites1,'old.example','stale startup response cannot replace the draft');
  p.requests[2].reply('fresh.example');await pending;
  const reload=await editor.getReload();
  assert.equal(reload.options.sitesURL1,'https://lists.example/b');
  assert.equal(reload.options.sites1,'fresh.example');
  assert.equal(saved.sites1,'fresh.example');
  assert.equal(p.api.repo.revision(),base+1,'source and contents have one settings revision');
  assert.equal(p.records.has(99),true,'Save leaves the editor open');
  assert.equal(new RegExp(saved.blockRE1,'i').test('https://fresh.example/'),true);
  assert.equal(new RegExp(saved.blockRE1,'i').test('https://old.example/'),false);
  assert.equal(p.requests.length,3,'committing the new list does not fetch it again');

  // Save & Close also waits for a successful empty response, then releases
  // the authorization by closing the actual tab.
  pending=editor.context.commitClassicOptions({...reload.options,sitesURL1:'https://lists.example/empty'},true);
  await new Promise(setImmediate);
  assert.equal(p.records.has(99),true);
  p.requests[3].reply('  ');await pending;
  assert.equal(saved.sitesURL1,'https://lists.example/empty');
  assert.equal(saved.sites1,'');
  assert.equal(saved.blockRE1,'');
  assert.equal(p.api.repo.revision(),base+2);
  assert.equal(p.records.has(99),false);
  assert.equal(p.api.repo.status(99).challenge.mode,mode);
});

for(const mode of ['password','code']) test(`authorized Classic ${mode} session can refresh an unchanged list without a second revision for identical contents`,async t=>{
  clock(t);
  const url='https://lists.example/saved',saved=profile({numSets:'1',sites1:'old.example',sitesURL1:url,
    oa:mode==='password'?'1':'2',password:'fixture-password'});
  const p=await launch(t,saved,[]);
  p.requests[0].reply('unattended.example');await p.flushHosted();
  assert.equal(saved.sites1,'old.example');
  const refresh=()=>p.send({type:'website-settings',op:'classic-save',base:p.api.repo.revision(),options:p.context.gOptions,refreshIds:[saved.timerId1]},'options.html');
  await assert.rejects(refresh(),/Unlock website settings/);
  assert.equal(p.requests.length,1);
  const auth=await p.send({type:'website-settings',op:'load'},'website/settings.html');
  await p.send({type:'website-settings',op:'unlock',value:mode==='password'?'fixture-password':auth.challenge.code},'website/settings.html');
  const base=p.api.repo.revision();
  for(let i=1;i<=2;i++) {
    const pending=refresh();await new Promise(setImmediate);
    assert.equal(p.requests[i].url,url);
    p.requests[i].reply('refreshed.example');await pending;
    assert.equal(p.api.repo.revision(),base+1);
    assert.equal(saved.sites1,'refreshed.example');
    assert.ok(new RegExp(saved.blockRE1).test('https://refreshed.example/'));
  }
});

test('hosted list save rechecks authorization when the protected editor locks during fetch',async t=>{
  clock(t);
  const saved=profile({numSets:'1',sites1:'old.example',sitesURL1:'https://lists.example/a',oa:'1',password:'fixture-password'}),p=await launch(t,saved,[]);
  await p.send({type:'website-settings',op:'unlock',value:'fixture-password'},'website/settings.html');
  await assert.rejects(p.classicSave({sitesURL1:'https://lists.example/protected'},100),/Unlock website settings/);
  assert.equal(p.requests.length,1,'a locked editor cannot start a list fetch');
  const pending=p.classicSave({sitesURL1:'https://lists.example/protected'});
  const rejected=assert.rejects(pending,/Unlock website settings/);
  await new Promise(setImmediate);
  await p.send({type:'website-settings',op:'lock'},'website/settings.html');
  p.requests[1].reply('unauthorized.example');await rejected;
  assert.equal(saved.sitesURL1,'https://lists.example/a');
  assert.equal(saved.sites1,'old.example');
});

test('a newly hosted list replaces native-edited scope even when it matches the archived list',async t=>{
  clock(t);
  const saved=profile({numSets:'1'}),p=await launch(t,saved,[]);
  const draft=structuredClone(p.api.repo.config());
  const site=draft.sites.find(s=>draft.rules[0].members.includes(s.id));
  site.patterns=['native-edit.example'];
  await p.send({type:'website-settings',op:'commit',base:p.api.repo.revision(),draft},'website/settings.html');
  const pending=p.classicSave({sitesURL1:'https://lists.example/remote'});
  await new Promise(setImmediate);
  p.requests[0].reply('limits.example');await pending;
  assert.equal(saved.sitesURL1,'https://lists.example/remote');
  assert.equal(saved.sites1,'limits.example');
  assert.equal(new RegExp(saved.blockRE1,'i').test('https://limits.example/'),true);
  assert.equal(new RegExp(saved.blockRE1,'i').test('https://native-edit.example/'),false);
});

test('rolling discard preserves earlier release instants and does not fabricate use history',()=>{
  const config={sites:[{id:'s',name:'Example',basis:'open',patterns:['limits.example'],exceptions:[]}],rules:[{id:'rolling',kind:'budget',method:'rolling',name:'Rolling',enabled:true,members:['s'],amount:5,period:10,schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}]}]};
  let engine=createEngine(config,{start:date,seeds:{rolling:{spent:2,held:2,heldUntil:date+60_000}}});
  assert.equal(engine.allowanceCommand('rolling','discard-time'),true);
  assert.equal(engine.checkpoint().budgets.rolling.balance,0);
  engine.advanceTo(date+60_000);
  assert.equal(engine.checkpoint().budgets.rolling.balance,120_000);
  const cp=engine.checkpoint();assert.deepEqual(cp.budgets.rolling.history,[]);
  engine=createEngine(config,{start:date+60_000,checkpoint:cp});
  engine.advanceTo(date+600_000);assert.equal(engine.checkpoint().budgets.rolling.balance,300_000);
});
