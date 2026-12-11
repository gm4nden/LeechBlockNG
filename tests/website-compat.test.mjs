import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext,constants} from 'node:vm';
import {webcrypto} from 'node:crypto';
import {createEngine} from '../prototype/simulation.mjs';
import {legacyFixedStart} from '../prototype/simulation-time.mjs';
import {withCurrentAccess} from '../prototype/workspace.mjs';
import {exportSettings} from '../website/migration.mjs';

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
  return {now:()=>now,advance(seconds){now+=seconds*1000;elapsed+=seconds*1000;},correct(seconds){now+=seconds*1000;}};
}
const scripts=['common.js','background.js','website/background-entry.js'].map(name=>readFileSync(new URL('../'+name,import.meta.url),'utf8')).join('\n');

// Execute the actual classic background and installed bridge. Only Firefox
// observations, storage, toolbar effects and hosted HTTP replies are faked.
async function launch(t,saved,tabs=[tab()],synced={}) {
  const records=new Map(tabs.map(raw=>[raw.id,structuredClone(raw)]));
  const badges=new Map(), titles=new Map(), messages=[], requests=[], warnings=[];
  const area=records=>({async get(keys){if(keys==null)return structuredClone(records);const selected=typeof keys==='string'?[keys]:keys;return Object.fromEntries(selected.filter(k=>Object.hasOwn(records,k)).map(k=>[k,structuredClone(records[k])]));},async set(patch){Object.assign(records,structuredClone(patch));},async remove(keys){for(const key of keys)delete records[key];}});
  const browser={
    runtime:{id:'compat-test',getURL:path=>path==='website/service.mjs'?new URL('../website/service.mjs',import.meta.url).href:root+path,onMessage:signal(),async getPlatformInfo(){return {os:'win'};}},
    storage:{local:area(saved),sync:area(synced),managed:{async get(){return {};}}},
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

const editorOp=(profile,op,fields={})=>profile.send({type:'website-settings',op,...fields},'website/settings.html');
async function presentSync(p,fields) {
  const preview=await editorOp(p,'sync-read',fields);
  await editorOp(p,'sync-presented',{candidate:preview.candidate});
  return preview;
}

test('a live Classic Sync store remains the startup source with counters when a second profile upgrades after a website upload',async t=>{
  clock(t);
  const synced=profile({sync:true}),initial=structuredClone(synced);
  const first=await launch(t,{sync:true},[],synced);
  assert.equal(first.api.live.checkpoint().budgets[ruleId(1)].spent,600_000);
  const unseen=await editorOp(first,'sync-read');
  await editorOp(first,'cancel-import',{candidate:unseen.candidate});
  await assert.rejects(editorOp(first,'sync-presented',{candidate:unseen.candidate}),/no longer current/);
  await assert.rejects(editorOp(first,'sync-write',{base:first.api.repo.revision()}),/Review/);
  assert.equal((await presentSync(first)).syncSource,'classic');
  await editorOp(first,'sync-write',{base:first.api.repo.revision()});
  assert.deepEqual(Object.fromEntries(Object.keys(initial).map(k=>[k,synced[k]])),initial);
  // This profile was still on Classic with only sync:true stored locally. It
  // continued tracking usage and editing options before installing the redesign.
  synced.timedata1=usage(1450,750,300,1800);
  synced.timedata2=usage(1000,590,10,20);
  synced.setName2='Later Classic set';
  const secondLocal={sync:true},second=await launch(t,secondLocal,[],synced);
  const cp=second.api.live.checkpoint(),stats=await second.stats();
  assert.equal(cp.budgets[ruleId(1)].spent,750_000);
  assert.equal(stats.options.timedata1[1],1450);
  assert.equal(stats.options.timedata2[1],1000);
  assert.equal(stats.options.timedata2[3],590);
  assert.equal(second.api.repo.config().legacy.options.setName2,'Later Classic set');
  const website=await presentSync(second);
  assert.equal(website.syncSource,'website');
  assert.notEqual(website.config.legacy.options.setName2,'Later Classic set');
  await assert.rejects(editorOp(second,'sync-write',{base:second.api.repo.revision()}),/Review/);
  const classic=await presentSync(second,{source:'classic'});
  assert.equal(classic.syncSource,'classic');
  assert.equal(classic.config.legacy.options.setName2,'Later Classic set');
  await editorOp(second,'sync-write',{base:second.api.repo.revision()});
  assert.equal(synced.setName2,'Later Classic set');
  assert.deepEqual(synced.timedata1,usage(1450,750,300,1800));
  assert.deepEqual(synced.timedata2,usage(1000,590,10,20));
});

test('restoring a raw Classic Sync credential with literal backslash-n permits the same unlock after saving',async t=>{
  clock(t);
  const password='literal\\ncredential',synced={numSets:'1',sites1:'raw.example',times1:'0000-2400',oa:'1',password,ora:'9',orp:'override\\ncredential',passwordSetSpec1:'block\\ncredential'};
  const dest=await launch(t,{},[],synced);
  const plan=await editorOp(dest,'sync-read',{source:'classic'});
  assert.equal(plan.config.legacy.options.password,password);
  assert.equal(plan.config.legacy.options.orp,synced.orp);
  assert.equal(plan.config.legacy.options.passwordSetSpec1,synced.passwordSetSpec1);
  const {importId,base}=await editorOp(dest,'accept-import',{candidate:plan.candidate});
  await editorOp(dest,'commit',{base,draft:plan.config,importId});
  await editorOp(dest,'lock');
  assert.equal((await editorOp(dest,'load')).workspace,null);
  await assert.rejects(editorOp(dest,'unlock',{value:'literal\ncredential'}),/challenge did not match/);
  const unlocked=await editorOp(dest,'unlock',{value:password});
  assert.equal(unlocked.workspace.config.legacy.options.password,password);
});

test('failed inspection of a redacted website backup cannot authorize replacement or invalidate an already inspected Classic version',async t=>{
  clock(t);
  const synced={},source=await launch(t,profile({oa:'1',password:'source-password'}),[],synced);
  await editorOp(source,'unlock',{value:'source-password'});
  await editorOp(source,'sync-write',{base:source.api.repo.revision()});
  Object.assign(synced,{numSets:'1',sites1:'valid-classic.example',times1:'0000-2400'});
  const dest=await launch(t,{},[],synced);
  assert.equal((await presentSync(dest,{source:'classic'})).syncSource,'classic');
  const backup=structuredClone(synced);
  await assert.rejects(editorOp(dest,'sync-read'),/access credential/);
  await assert.rejects(editorOp(dest,'sync-write',{base:dest.api.repo.revision()}),/Review/);
  assert.deepEqual(synced,backup);
  // A source which can read the backup replaces it with a valid, unprotected
  // configuration. The destination may now inspect it and upload; it need not
  // discard or repeat its independent successful Classic comparison.
  await presentSync(source,{source:'classic'});
  await source.classicSave({oa:'0',password:''});
  await editorOp(source,'sync-write',{base:source.api.repo.revision()});
  assert.equal((await presentSync(dest)).syncSource,'website');
  await editorOp(dest,'sync-write',{base:dest.api.repo.revision()});
  assert.equal(synced.sites1,'valid-classic.example');
});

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

const retirementProfile=extra=>profile({
  sites1:'unrelated.example',disable1:true,countAllowed2:false,countFocus2:false,limitMins2:'40',rollover2:false,
  timedata2:usage(900,0,0,2400),...extra
});
async function restoreVersion(p,revision) {
  const historical=p.api.repo.status(99,true).workspace.versions.find(v=>v.revision===revision).config;
  const draft=withCurrentAccess(historical,p.api.repo.config());
  await p.send({type:'website-settings',op:'commit',base:p.api.repo.revision(),draft,allowLossy:true},'website/settings.html');
}
async function openArticle(p) {
  p.records.set(1,tab());
  p.browser.tabs.onCreated.emit(tab());
  await p.tickClassic();
  await p.tickClassic(); // The first Classic poll recognizes the URL; the next opens its usage clock.
}

test('restoring a removed Classic-owned version reinstates lifetime and rollover counters after restart',async t=>{
  const time=clock(t),saved=retirementProfile({rollover2:true,timedata2:usage(900,600,120,1800)});
  let p=await launch(t,saved);
  assert.equal(p.context.gLegacySets.has(2),false);
  await p.classicSave({closeTab2:true});const classicVersion=p.api.repo.revision();
  assert.equal(p.context.gLegacySets.has(2),true);
  time.advance(180);await p.tickClassic();
  const tracked=(await p.stats()).options.timedata2;
  assert.equal(tracked[1],1080);
  assert.equal(tracked[3],780);
  await p.classicSave({numSets:'1'});
  assert.equal(p.context.gNumSets,1);
  await p.api.live.stop();p=await launch(t,saved,[]);
  await restoreVersion(p,classicVersion);
  const restored=await p.stats();
  assert.equal(restored.native[2],undefined);
  assert.deepEqual(Array.from(restored.options.timedata2),Array.from(tracked));
  // An ordinary save while Classic owns the row must not replay an older archive.
  await openArticle(p);time.advance(60);await p.tickClassic();
  await p.classicSave({setName2:'Restored Classic'});
  assert.equal((await p.stats()).options.timedata2[3],840);
});

for(const restore of ['live conversion','History after deletion']) test(`the current Classic hourly period supersedes a retired daily debit: ${restore}`,async t=>{
  const time=clock(t);
  const dailyOffset=legacyFixedStart({period:1440},date)+86_400_000 <= (periodStart+3900)*1000?12:0;
  const dayStart=legacyFixedStart({period:1440,offset:dailyOffset*60},date)/1000;
  const saved=retirementProfile({limitPeriod2:'86400',limitOffset2:String(dailyOffset),timedata2:[dayStart-86400,1800,dayStart,1200,0,0,1200,dayStart+86400,0]});
  const p=await launch(t,saved,[]);
  assert.equal(p.api.live.checkpoint().budgets[ruleId(2)].spent,1200_000);
  await p.classicSave({limitPeriod2:'3600',closeTab2:true});
  assert.equal(p.context.gLegacySets.has(2),true);
  const classicVersion=p.api.repo.revision();
  time.advance(periodStart+3600-time.now()/1000);
  await openArticle(p);time.advance(300);await p.tickClassic();
  assert.equal((await p.stats()).options.timedata2[3],300);
  if(restore==='History after deletion') {
    await p.classicSave({numSets:'1'});
    await restoreVersion(p,classicVersion);
    assert.equal((await p.stats()).options.timedata2[3],300,'Classic history keeps the sampled hourly debit');
  }
  await p.classicSave({closeTab2:false});
  const restored=await p.stats();
  assert.equal(restored.native[2].balance,2100,'the daily debit is not part of the current hour');
  assert.equal(restored.options.timedata2[1],2100);
});

test('a removed Classic block with no current allowance retains the known retired native debit conservatively',async t=>{
  const time=clock(t),p=await launch(t,retirementProfile({timedata2:usage(900,600,0,1800)}),[]);
  await p.classicSave({limitMins2:'',limitPeriod2:'',times2:'0000-0001',closeTab2:true});
  assert.equal(p.context.gLegacySets.has(2),true);
  await openArticle(p);time.advance(180);await p.tickClassic();
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  const restored=await p.stats();
  assert.equal(restored.native[2].balance,1800,'no current allowance sample can establish a replacement debit');
  assert.equal(restored.options.timedata2[1],1080);
});

test('History retains the sampled usage of a removed set that was always Classic-owned',async t=>{
  const time=clock(t),p=await launch(t,retirementProfile({closeTab2:true}),[]);
  assert.equal(p.context.gLegacySets.has(2),true);
  await openArticle(p);time.advance(180);await p.tickClassic();
  const tracked=(await p.stats()).options.timedata2;
  assert.equal(tracked[3],180);
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  assert.deepEqual(Array.from((await p.stats()).options.timedata2),Array.from(tracked));
});

for(const resetLifetime of [false,true]) test(`a second Classic-only deletion preserves its reached-hour debit and ${resetLifetime?'reset':'latest'} lifetime statistics`,async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true,rollover2:true,timedata2:usage(900,600,120,1800)});
  let p=await launch(t,saved,[]);
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  assert.equal((await p.stats()).options.timedata2[3],600);
  time.correct(-70*60);await p.api.live.flush(); // 13:00, after the archive reached 14:00.
  if(resetLifetime) await p.send({type:'restart',set:2},'stats.html');
  await openArticle(p);time.advance(300);await p.tickClassic();
  const sampled=(await p.stats()).options.timedata2;
  assert.equal(sampled[2],periodStart-3600);
  assert.equal(sampled[3],300);
  assert.equal(sampled[1],resetLifetime?300:1200);
  await p.browser.tabs.remove(1);await p.api.live.flush();
  time.correct(3600);await p.api.live.flush(); // 14:05, without another Classic visit.
  await p.classicSave({numSets:'1'});
  await p.api.live.stop();p=await launch(t,saved,[]);
  await restoreVersion(p,0);
  const restored=(await p.stats()).options.timedata2;
  assert.equal(restored[2],periodStart);
  assert.equal(restored[3],600);
  assert.equal(restored[5],120,'the reached-period rollover cannot be earned twice');
  assert.equal(restored[6],1800);
  assert.equal(restored[0],sampled[0]);
  assert.equal(restored[1],sampled[1]);
});

test('a second Classic-only deletion cannot replay rollover after a visit in a preceding hour',async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true,rollover2:true,timedata2:usage(900,0,0,2400)});
  const p=await launch(t,saved,[]);
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  time.correct(-70*60);await p.api.live.flush();
  await openArticle(p);time.advance(300);await p.tickClassic();
  await p.browser.tabs.remove(1);await p.api.live.flush();
  time.correct(3600);await p.api.live.flush();
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  const restored=(await p.stats()).options.timedata2;
  assert.equal(restored[2],periodStart);
  assert.equal(restored[3],0);
  assert.equal(restored[5],0,'the inferred rollover for the empty live period must not replace the archived reset');
  assert.equal(restored[1],1200);
});

for(const destination of ['corrected Classic','reached Classic','native','expired Classic']) test(`a second Classic-only deletion restores the debit for the ${destination} destination clock`,async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true,limitMins2:'1',timedata2:usage(900,90,0,0)});
  let p=await launch(t,saved,[]);
  await p.classicSave({numSets:'1'});
  // Also exercise the singleton archive used by previously installed versions.
  await p.api.live.stop();
  const old=saved.websiteSettingsV1.retired[ruleId(2)];
  old.classicBudget=old.classicBudgets?.[0] ?? old.classicBudget;
  delete old.classicBudgets;
  p=await launch(t,saved,[]);
  await restoreVersion(p,0);
  assert.equal((await p.stats()).options.timedata2[3],90);
  time.correct(-13*60);await p.api.live.flush(); // 13:57 after reaching 14:00.
  await openArticle(p);
  assert.equal(p.records.get(1).url,target);
  time.advance(60);await p.tickClassic();
  assert.equal(p.records.has(1),false,'the corrected hour is exhausted too');
  time.advance(60);await p.tickClassic(); // 13:59
  const sampled=(await p.stats()).options.timedata2;
  assert.equal(sampled[2],periodStart-3600);
  assert.equal(sampled[3],60);
  await p.classicSave({numSets:'1'});
  await p.api.live.stop();
  if(destination==='reached Classic') time.advance(60);
  if(destination==='expired Classic') time.advance(3660);
  p=await launch(t,saved,[]);
  await restoreVersion(p,0);
  const corrected=destination==='corrected Classic' || destination==='native', expired=destination==='expired Classic';
  const restored=(await p.stats()).options.timedata2;
  assert.equal(restored[2],periodStart+(corrected?-3600:expired?3600:0));
  assert.equal(restored[3],corrected?60:expired?0:90);
  assert.equal(restored[1],sampled[1]);
  if(destination==='native') {
    await p.classicSave({closeTab2:false});
    const budget=p.api.live.checkpoint().budgets[ruleId(2)];
    assert.equal(budget.legacyStart,periodStart*1000);
    assert.equal(budget.spent,90_000,'the native watermark selects the later reached hour');
    assert.equal((await p.stats()).native[2].balance,0);
  } else {
    await openArticle(p);
    assert.equal(p.records.has(1),expired,'only a genuinely expired period has fresh allowance');
  }
});

for(const expired of [false,true]) test(`a newer Classic rollover reset survives a larger archived debit ${expired?'through the next hour':'in the same hour'}`,async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true,limitMins2:'10',rollover2:true,timedata2:usage(900,120,600,480)});
  let p=await launch(t,saved,[]);
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  time.correct(-12*60);await p.api.live.flush(); // 13:58
  await openArticle(p);time.advance(60);await p.tickClassic();
  assert.equal((await p.stats()).options.timedata2[2],periodStart-3600);
  await p.browser.tabs.remove(1);await p.api.live.flush();
  time.advance(120);await p.api.live.flush(); // 14:01, then revisit the reached hour.
  await openArticle(p);time.advance(60);await p.tickClassic();
  await p.send({type:'reset-rollover'});
  const current=(await p.stats()).options.timedata2;
  assert.equal(current[2],periodStart);
  assert.equal(current[3],60);
  assert.equal(current[5],0);
  await p.browser.tabs.remove(1);await p.api.live.flush();
  await p.classicSave({numSets:'1'});
  await p.api.live.stop();
  if(expired) time.advance(periodStart+3600-time.now()/1000);
  p=await launch(t,saved,[]);
  await restoreVersion(p,0);
  const restored=(await p.stats()).options.timedata2;
  assert.equal(restored[2],periodStart+(expired?3600:0));
  assert.equal(restored[3],expired?0:120,'the larger valid debit is independent of the reset');
  assert.equal(restored[5],expired?480:0,'only genuinely new rollover may be earned');
  assert.equal(restored[6],expired?600:480);
  assert.equal(restored[1],current[1]);
  await openArticle(p);
  time.advance(expired?1080:480);await p.tickClassic();
  assert.equal(p.records.has(1),false,'the restored allowance must exhaust at the retained spend and carry');
});

test('a second Classic-only deletion retains a current explicit rollover reset and use in a newer period',async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true,rollover2:true,timedata2:usage(900,600,120,1800)});
  const p=await launch(t,saved,[]);
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  await openArticle(p);
  await p.send({type:'reset-rollover'});
  await p.browser.tabs.remove(1);await p.api.live.flush();
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  const reset=(await p.stats()).options.timedata2;
  assert.equal(reset[3],600);
  assert.equal(reset[5],0);
  time.advance(3600);
  await openArticle(p);time.advance(300);await p.tickClassic();
  const sampled=(await p.stats()).options.timedata2;
  assert.equal(sampled[2],periodStart+3600);
  assert.equal(sampled[3],300);
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  assert.deepEqual(Array.from((await p.stats()).options.timedata2),Array.from(sampled));
});

test('a second Classic-only deletion uses the newly configured accounting period',async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true,timedata2:usage(900,600,120,1800)});
  const p=await launch(t,saved,[]);
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  const offset=legacyFixedStart({period:1440},time.now())===periodStart*1000?1:0;
  await p.classicSave({limitPeriod2:'86400',limitOffset2:String(offset)});
  const version=p.api.repo.revision();
  await openArticle(p);time.advance(300);await p.tickClassic();
  const sampled=(await p.stats()).options.timedata2;
  assert.equal(sampled[2],legacyFixedStart({period:1440,offset:offset*60},time.now())/1000);
  assert.equal(sampled[3],300);
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,version);
  assert.deepEqual(Array.from((await p.stats()).options.timedata2),Array.from(sampled));
});

test('deleting a Classic allowance samples its current budget even after the native timer changed to a block',async t=>{
  const time=clock(t),p=await launch(t,retirementProfile(),[]);
  assert.equal(p.api.repo.config().rules.find(r=>r.id===ruleId(2)).kind,'budget');
  await p.classicSave({limitMins2:'',limitPeriod2:'',times2:'0000-0001'});
  assert.equal(p.api.repo.config().rules.find(r=>r.id===ruleId(2)).kind,'block');
  await p.classicSave({limitMins2:'40',limitPeriod2:'3600',times2:'',closeTab2:true});
  assert.equal(p.context.gLegacySets.has(2),true);
  await openArticle(p);time.advance(180);await p.tickClassic();
  assert.equal((await p.stats()).options.timedata2[3],180);
  await p.classicSave({numSets:'1'});
  await restoreVersion(p,0);
  const restored=await p.stats();
  assert.equal(restored.native[2].balance,2220);
  assert.equal(restored.options.timedata2[1],1080);
});

for(const state of ['active','removed','expired']) test(`History retains a native allowance when its timer becomes a schedule-only block: ${state}`,async t=>{
  const time=clock(t),saved=retirementProfile({timedata2:usage(900,600,120,1800)});
  let p=await launch(t,saved,[]);
  await p.classicSave({limitMins2:'',limitPeriod2:'',times2:'0000-0001'});
  assert.equal(p.api.repo.config().rules.find(r=>r.id===ruleId(2)).kind,'block');
  await openArticle(p);time.advance(5);await p.tickClassic();
  assert.equal((await p.stats()).options.timedata2[1],905);
  await p.browser.tabs.remove(1);await p.api.live.flush();
  if(state!=='active') await p.classicSave({numSets:'1'});
  await p.persist();await p.api.live.stop();
  if(state==='expired') time.advance(periodStart+3600-time.now()/1000);
  p=await launch(t,saved,[]);
  await restoreVersion(p,0);
  const budget=p.api.live.checkpoint().budgets[ruleId(2)];
  const expired=state==='expired';
  assert.equal(budget.legacyStart,(periodStart+(expired?3600:0))*1000);
  assert.equal(budget.spent,expired?0:600_000);
  assert.equal(budget.carry,expired?1800_000:120_000,'dormant carry is aged with the archived ledger');
  const view=await p.stats();
  assert.equal(view.native[2].balance,expired?2400:1800);
  assert.equal(view.options.timedata2[1],905,'the intervening block still tracks lifetime use');
});

test('History compares the archived native and Classic debits after both age to the reached period',async t=>{
  const time=clock(t),saved=retirementProfile({timedata2:usage(900,600,120,1800)});
  let p=await launch(t,saved,[]);
  await p.classicSave({closeTab2:true});
  time.correct(-70*60);await p.api.live.flush(); // Back to 13:00 after reaching the 14:00 period.
  await openArticle(p);time.advance(300);await p.tickClassic();
  const sampled=(await p.stats()).options.timedata2;
  assert.equal(sampled[2],periodStart-3600);assert.equal(sampled[3],300);
  await p.classicSave({numSets:'1'});
  await p.api.live.stop();p=await launch(t,saved,[]);
  await restoreVersion(p,0);
  const budget=p.api.live.checkpoint().budgets[ruleId(2)];
  assert.equal(budget.legacyStart,periodStart*1000);
  assert.equal(budget.spent,600_000,'the prior native period still has a debit');
  assert.equal(budget.carry,120_000);
  const view=await p.stats();
  assert.equal(view.native[2].balance,1800);
  assert.equal(view.options.timedata2[1],1200);
});

test('a Classic-only tab closed before a backward clock correction keeps its physical later-period debit on conversion',async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true,timedata2:usage(900,0,120,2400)});
  const p=await launch(t,saved,[]);
  assert.equal(p.context.gLegacySets.has(2),true);
  await openArticle(p);time.advance(600);await p.tickClassic();
  await p.browser.tabs.remove(1);await p.api.live.flush();
  const spent=(await p.stats()).options.timedata2;
  assert.equal(spent[2],periodStart);assert.equal(spent[3],600);
  time.correct(-25*60);await p.api.live.flush(); // 13:55, with no open tab to overwrite the 14:00 row.
  assert.equal((await p.stats()).options.timedata2[3],600);
  await p.classicSave({closeTab2:false});
  const budget=p.api.live.checkpoint().budgets[ruleId(2)];
  assert.equal(budget.legacyStart,periodStart*1000);
  assert.equal(budget.spent,600_000);
  assert.equal(budget.carry,120_000);
  assert.equal(budget.legacyTrackedCarry,1800_000);
  const view=await p.stats();
  assert.equal(view.native[2].balance,1800);
  assert.equal(view.options.timedata2[1],1500);
  time.advance(300);await p.tickClassic();
  assert.equal((await p.stats()).native[2].balance,1800,'crossing 14:00 again cannot reset its debit');
});


for(const [seconds,offset] of [[3600,15],[3600,-30],[86400,60]]) for(const classic of [false,true]) for(const exhausted of [false,true]) test(`editing a ${classic?'Classic':'migrated native'} ${seconds===3600?'hourly':'daily'} clock offset by ${offset} preserves ${exhausted?'exhausted':'partially used'} allowance`,async t=>{
  const time=clock(t);
  if(seconds===86400) time.correct((new Date(date).setHours(12,0,0,0)-date)/1000);
  const period=seconds/60,start=legacyFixedStart({period},time.now())/1000;
  const spent=exhausted?600:120;
  const saved=retirementProfile({closeTab2:classic,limitMins2:'10',limitPeriod2:String(seconds),rollover2:true,
    timedata2:[start-86400,900,start,spent,0,0,600-spent,start+seconds,0]});
  let p=await launch(t,saved,[]);
  assert.equal(p.context.gLegacySets.has(2),classic);
  await p.classicSave({clockOffset:String(offset)});
  assert.equal(p.context.gLegacySets.has(2),true);
  const shiftedStart=legacyFixedStart({period,classicClockShift:offset*60_000},time.now())/1000+offset*60;
  const edited=(await p.stats()).options.timedata2;
  assert.equal(edited[2],shiftedStart);
  assert.equal(edited[3],spent);
  assert.equal(edited[7],shiftedStart+seconds);
  await p.api.live.stop();p=await launch(t,saved,[]);
  await openArticle(p);
  if(exhausted && !classic) assert.match(p.records.get(1).url,/(?:^|\/)blocked\.html\?/);
  else if(exhausted) assert.equal(p.records.has(1),false);
  else assert.equal(p.records.get(1).url,target);
  if(!exhausted) {
    time.advance(60);await p.tickClassic();
    await p.browser.tabs.remove(1);await p.api.live.flush();
  }
  const counted=(await p.stats()).options.timedata2;
  assert.equal(counted[2],shiftedStart);
  assert.equal(counted[3],exhausted?600:180);
  assert.equal(counted[6],600-counted[3]);
  assert.equal(counted[7],shiftedStart+seconds);
  await p.classicSave({clockOffset:'0',closeTab2:false});
  const budget=p.api.live.checkpoint().budgets[ruleId(2)];
  assert.equal(budget.legacyStart,start*1000);
  assert.equal(budget.legacyRolloverEnd,(start+seconds)*1000);
  assert.equal(budget.spent,counted[3]*1000);
  assert.equal((await p.stats()).native[2].balance,600-counted[3]);
});

for(const corrected of [false,true]) test(`editing a Classic offset does not make a ${corrected?'future corrected':'past expired'} row into the active debit`,async t=>{
  const time=clock(t),p=await launch(t,retirementProfile({closeTab2:true,limitMins2:'10',timedata2:usage(900,600,0,0)}),[]);
  time.correct(corrected?-20*60:60*60);await p.api.live.flush();
  const offset=corrected?15:-30;
  await p.classicSave({clockOffset:String(offset)});
  const start=Math.floor((time.now()/1000+offset*60)/3600)*3600;
  const edited=(await p.stats()).options.timedata2;
  assert.equal(edited[2],start+(corrected?3600:-3600));
  assert.equal(edited[3],600);
  assert.equal(edited[7],edited[2]+3600);
  await openArticle(p);
  assert.equal(p.records.get(1).url,target);
  time.advance(60);await p.tickClassic();
  const counted=(await p.stats()).options.timedata2;
  assert.equal(counted[2],start);
  assert.equal(counted[3],60);
});
test('clearing an offset with a closed Classic-only tab does not charge its expired shifted hour on conversion',async t=>{
  const time=clock(t),shift=120*60;
  const saved=retirementProfile({closeTab2:true,clockOffset:'120',timedata2:[periodStart-86400,900,periodStart+shift,600,0,120,1800,periodStart+shift+3600,0]});
  let p=await launch(t,saved);
  assert.equal(p.context.gLegacySets.has(2),true);
  assert.equal((await p.stats()).options.timedata2[2],periodStart+shift);
  await p.browser.tabs.remove(1);await p.api.live.flush();
  await p.classicSave({clockOffset:'0'});
  assert.equal(p.context.gLegacySets.has(2),true);
  const carried=(await p.stats()).options.timedata2;
  assert.equal(carried[2],periodStart,'the same real hour still owns the debit');
  assert.equal(carried[3],600);
  assert.equal(carried[7],periodStart+3600);
  await p.api.live.stop();
  time.advance(3600); // 15:10 real time; the old 14:00-15:00 hour has expired.
  p=await launch(t,saved,[]);
  await p.classicSave({closeTab2:false});
  const budget=p.api.live.checkpoint().budgets[ruleId(2)];
  assert.equal(budget.legacyStart,(periodStart+3600)*1000);
  assert.equal(budget.spent,0);
  assert.equal(budget.carry,1800_000);
  assert.equal((await p.stats()).native[2].balance,2400);
});

test('a Classic visit in the preceding hour cannot recreate rollover already reset in the reached native hour',async t=>{
  const time=clock(t),saved=retirementProfile({rollover2:true,timedata2:usage(900,0,120,2400)});
  const p=await launch(t,saved);
  await p.send({type:'reset-rollover'});
  const native=p.api.live.checkpoint().budgets[ruleId(2)];
  assert.equal(native.spent,0);assert.equal(native.carry,0);
  assert.equal(native.balance,2400_000);
  await p.browser.tabs.remove(1);await p.api.live.flush();
  await p.classicSave({closeTab2:true});
  time.correct(-70*60);await p.api.live.flush();
  await openArticle(p);time.advance(300);await p.tickClassic();
  const sampled=(await p.stats()).options.timedata2;
  assert.equal(sampled[2],periodStart-3600);assert.equal(sampled[3],300);
  await p.classicSave({closeTab2:false});
  const budget=p.api.live.checkpoint().budgets[ruleId(2)];
  assert.equal(budget.legacyStart,periodStart*1000);
  assert.equal(budget.spent,0);
  assert.equal(budget.carry,0);
  assert.equal(budget.legacyTrackedCarry,2400_000);
  const view=await p.stats();
  assert.equal(view.native[2].balance,2400,'the earlier hour must not grant another 35 minutes of rollover');
  assert.equal(view.options.timedata2[1],1200);
});

for(const owner of ['Classic','native']) for(const expired of [false,true]) test(`a retired +30 minute Classic clock sample ${expired?'expires':'remains charged'} at the real half-hour when restored to ${owner}`,async t=>{
  const time=clock(t),saved=retirementProfile({rollover2:true,timedata2:usage(900,0,120,2400)});
  let p=await launch(t,saved,[]);
  await p.classicSave({clockOffset:'30',closeTab2:true});
  assert.equal(p.context.gLegacySets.has(2),true);
  const classicVersion=p.api.repo.revision();
  time.advance(600);await openArticle(p);time.advance(300);await p.tickClassic();
  const sampled=(await p.stats()).options.timedata2;
  assert.equal(sampled[2],periodStart);assert.equal(sampled[3],300);
  assert.equal(sampled[7],periodStart+3600);
  await p.classicSave({numSets:'1'});
  await p.api.live.stop();
  time.advance(expired?600:240); // 14:35 or 14:29 real time
  p=await launch(t,saved,[]);
  await restoreVersion(p,owner==='Classic'?classicVersion:0);
  const restored=await p.stats();
  assert.equal(restored.options.timedata2[1],1200);
  if(owner==='Classic') {
    assert.equal(restored.options.timedata2[2],expired?periodStart+3600:periodStart);
    assert.equal(restored.options.timedata2[3],expired?0:300);
    assert.equal(restored.options.timedata2[5],expired?2100:sampled[5]);
    assert.equal(restored.options.timedata2[6],expired?2400:2100);
    assert.equal(restored.options.timedata2[7],expired?periodStart+7200:periodStart+3600);
  } else {
    assert.equal(p.api.live.checkpoint().budgets[ruleId(2)].spent,expired?0:300_000);
  }
});

test('retiring a Classic daily debit does not charge it to a restored hourly allowance',async t=>{
  const time=clock(t),saved=retirementProfile({limitMins2:'10',closeTab2:true,timedata2:usage(900,0,0,600)});
  let p=await launch(t,saved,[]);
  const offset=legacyFixedStart({period:1440},date)===periodStart*1000?1:0;
  const dailyStart=legacyFixedStart({period:1440,offset:offset*60},date)/1000;
  await p.classicSave({limitMins2:'40',limitPeriod2:'86400',limitOffset2:String(offset)});
  await openArticle(p);time.advance(1200);await p.tickClassic();
  assert.equal((await p.stats()).options.timedata2[3],1200);
  await p.classicSave({numSets:'1'});
  await p.api.live.stop();p=await launch(t,saved,[]);
  await restoreVersion(p,0);
  const restored=(await p.stats()).options.timedata2;
  assert.equal(restored[2],dailyStart,'the archived debit retains its source period');
  assert.equal(restored[3],1200);
  await openArticle(p);
  assert.equal(p.records.get(1).url,target,'the hourly allowance is still available');
  time.advance(60);await p.tickClassic();
  assert.equal((await p.stats()).options.timedata2[3],60);
});

test('removing a whole two-hour Classic clock shift preserves earned rollover without lossy conversion',async t=>{
  clock(t);
  const shift=120*60_000,rule={period:120,classicClockShift:shift};
  const start=legacyFixedStart(rule,date)/1000+shift/1000;
  const saved=retirementProfile({clockOffset:'120',limitPeriod2:'7200',rollover2:true,
    timedata2:[start-86400,900,start,600,0,300,1800,start+7200,0]});
  const p=await launch(t,saved,[]);
  assert.equal(p.context.gLegacySets.has(2),true);
  const options={...p.context.gOptions,clockOffset:'0'};
  const review=await p.send({type:'website-settings',op:'classic-plan',base:p.api.repo.revision(),options},'options.html');
  assert.ok(!review.notices.some(notice=>notice.includes('accounting method')));
  await p.send({type:'website-settings',op:'classic-save',base:p.api.repo.revision(),options},'options.html');
  const view=await p.stats();
  assert.equal(view.native[2].balance,2100);
  assert.equal(view.native[2].rollover,300);
  assert.equal(p.api.live.checkpoint().budgets[ruleId(2)].legacyTrackedCarry,1800_000);
});

test('restoring a Classic timer with rollover switched off retains the credit for subsequent enablement',async t=>{
  clock(t);
  const saved=retirementProfile({limitMins2:'10',closeTab2:true,timedata2:usage(900,600,120,0)});
  let p=await launch(t,saved,[]);
  await p.classicSave({numSets:'1'});
  await p.api.live.stop();p=await launch(t,saved,[]);
  await restoreVersion(p,0);
  assert.equal((await p.stats()).options.timedata2[5],120);
  await p.classicSave({rollover2:true});
  await openArticle(p);
  assert.equal(p.records.get(1).url,target,'the restored credit can now pay for access');
  await p.classicSave({closeTab2:false});
  assert.equal((await p.stats()).native[2].balance,120);
});

test('migrated dormant rollover is only usable when its switch is enabled',async t=>{
  clock(t);
  const p=await launch(t,retirementProfile({limitMins2:'10',timedata2:usage(900,600,120,0)}),[]);
  assert.equal((await p.stats()).native[2].balance,0);
  await p.classicSave({rollover2:true});
  assert.equal((await p.stats()).native[2].balance,120);
  await p.classicSave({rollover2:false});
  assert.equal((await p.stats()).native[2].balance,0);
  await p.classicSave({rollover2:true});
  assert.equal((await p.stats()).native[2].balance,120);
});

for(const expired of [false,true]) test(`a retired Classic debit from a corrected clock ${expired?'expires':'remains charged'} at its actual hour`,async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true});
  let p=await launch(t,saved,[]);
  time.correct(-17*60);await p.api.live.flush();
  await openArticle(p);time.advance(300);await p.tickClassic();
  const sampled=(await p.stats()).options.timedata2;
  assert.equal(sampled[2],periodStart-3600);
  assert.equal(sampled[3],300);
  assert.ok(p.api.live.checkpoint().civilHighWater>=date);
  await p.classicSave({numSets:'1'});
  await p.api.live.stop();
  time.advance(expired?240:60);
  p=await launch(t,saved,[]);
  await restoreVersion(p,0);
  const restored=(await p.stats()).options.timedata2;
  assert.equal(restored[2],expired?periodStart:periodStart-3600);
  assert.equal(restored[3],expired?0:300);
});

test('restoring a retired Classic debit to a native timer after a backward clock correction preserves the reached period',async t=>{
  const time=clock(t),saved=retirementProfile({timedata2:usage(900,600,120,1800)});
  let p=await launch(t,saved,[]);
  await p.classicSave({closeTab2:true});
  await openArticle(p);time.advance(300);await p.tickClassic();
  const sampled=(await p.stats()).options.timedata2;
  assert.equal(sampled[2],periodStart);
  assert.equal(sampled[3],900);
  assert.equal(sampled[5],120);
  await p.classicSave({numSets:'1'});
  await p.api.live.stop();
  time.correct(-20*60); // Retreat into the preceding hour after the sample was archived.
  p=await launch(t,saved,[]);
  const clockState=p.api.live.checkpoint();
  assert.ok(clockState.time<periodStart*1000);
  assert.ok(clockState.civilHighWater>=periodStart*1000);
  await restoreVersion(p,0);
  const budget=p.api.live.checkpoint().budgets[ruleId(2)];
  assert.equal(budget.legacyStart,periodStart*1000);
  assert.equal(budget.spent,sampled[3]*1000);
  assert.equal(budget.carry,sampled[5]*1000,'dormant rollover credit is not erased or activated');
  assert.equal(budget.legacyTrackedCarry,sampled[6]*1000);
  assert.equal((await p.stats()).native[2].balance,1500);
});

test('a live Classic sample from an hour already passed natively cannot replace its current native debit',async t=>{
  const time=clock(t),saved=retirementProfile({timedata2:usage(900,600,120,1800)});
  const p=await launch(t,saved,[]);
  await p.classicSave({closeTab2:true});
  time.correct(-17*60);await p.api.live.flush();
  await openArticle(p);time.advance(300);await p.tickClassic();
  const sampled=(await p.stats()).options.timedata2;
  assert.equal(sampled[2],periodStart-3600);
  assert.equal(sampled[3],300);
  await p.classicSave({closeTab2:false});
  const checkpoint=p.api.live.checkpoint(),budget=checkpoint.budgets[ruleId(2)];
  assert.ok(checkpoint.time<periodStart*1000 && checkpoint.civilHighWater>=date);
  assert.equal(budget.legacyStart,periodStart*1000);
  assert.equal(budget.spent,600_000);
  assert.equal(budget.carry,120_000);
  assert.equal(budget.legacyTrackedCarry,1800_000);
  const view=await p.stats();
  assert.equal(view.native[2].balance,1800);
  assert.equal(view.options.timedata2[1],1200,'current Classic statistics still carry over');
});

test('an archived Classic allowance survives restoring, using and deleting the native repeat with the same timer identity',async t=>{
  const time=clock(t),saved=retirementProfile({timedata2:usage(900,0,120,2400)});
  let p=await launch(t,saved,[]);
  const draft=structuredClone(p.api.repo.config()),index=draft.rules.findIndex(r=>r.id===ruleId(2));
  const {amount,period,method,offset,rollover,legacyPeriod,combine,...repeat}=draft.rules[index];
  draft.rules[index]={...repeat,kind:'repeat',interval:15,waitSeconds:10,autoStart:false,requireFocus:false,autoContinue:true,
    schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}]};
  const plan=await editorOp(p,'inspect-import',{text:exportSettings(draft)});
  const {base,importId}=await editorOp(p,'accept-import',{candidate:plan.candidate});
  await editorOp(p,'commit',{base,importId,draft:plan.config});
  const repeatVersion=p.api.repo.revision(),site=plan.config.rules.find(r=>r.id===ruleId(2)).members[0];
  await openArticle(p);
  for(let i=0;i<168;i++) {time.advance(5);await p.api.live.flush();}
  assert.equal(p.api.live.snapshot()[site].repeats[0].countedMinutes,14);
  await p.classicSave({closeTab2:true});
  const classicVersion=p.api.repo.revision();
  await p.tickClassic();await p.tickClassic();
  time.advance(180);await p.tickClassic();
  const sampled=(await p.stats()).options.timedata2,classicSpent=sampled[3];
  assert.ok(classicSpent>=180);
  assert.equal(sampled[5],120);
  await p.classicSave({numSets:'1'});
  assert.ok(!p.api.repo.config().rules.some(r=>r.id===ruleId(2)));
  await p.api.live.stop();
  // Restore the native repeat first in the same profile; the independent
  // Classic debit must remain archived while a different accounting owns the ID.
  p=await launch(t,saved,[]);
  await restoreVersion(p,repeatVersion);
  assert.equal(p.api.live.snapshot()[site].repeats[0].countedMinutes,14);
  const trackingStart=time.now()/1000;
  await p.send({type:'restart',set:2},'stats.html');
  await openArticle(p);
  time.advance(5);await p.api.live.flush();
  const counted=p.api.live.checkpoint().sites[site].repeats[ruleId(2)].counted;
  assert.equal(counted,845_000);
  const renamed=structuredClone(p.api.repo.config());
  renamed.rules.find(r=>r.id===ruleId(2)).name='Restored repeat';
  await editorOp(p,'commit',{base:p.api.repo.revision(),draft:renamed});
  assert.equal(p.api.live.checkpoint().sites[site].repeats[ruleId(2)].counted,counted,'an active owner must not replay its retired repeat state');
  for(let i=0;i<10;i++) {time.advance(5);await p.api.live.flush();}
  assert.equal(p.records.get(1).url,target);
  time.advance(5);await p.api.live.flush();
  assert.equal(p.api.live.snapshot()[site].state,'click');
  assert.match(p.records.get(1).url,/website\/gate\.html/);
  const repeatStatistics=(await p.stats()).options.timedata2;
  assert.equal(repeatStatistics[0],trackingStart);
  assert.equal(repeatStatistics[1],60);
  await p.classicSave({numSets:'1'});
  assert.ok(!p.api.repo.config().rules.some(r=>r.id===ruleId(2)));
  await p.api.live.stop();
  p=await launch(t,saved,[]);
  await restoreVersion(p,classicVersion);
  assert.equal(p.context.gLegacySets.has(2),true);
  const restored=(await p.stats()).options.timedata2;
  assert.equal(restored[0],trackingStart,'restoring the allowance does not replay the archived lifetime statistics');
  assert.equal(restored[1],repeatStatistics[1]);
  for(const index of [2,3,5,6,7]) assert.equal(restored[index],sampled[index]);
  await p.classicSave({rollover2:true,closeTab2:false});
  assert.equal((await p.stats()).native[2].balance,2400+sampled[5]-classicSpent);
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
