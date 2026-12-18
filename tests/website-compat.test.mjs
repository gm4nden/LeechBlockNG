import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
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
const currentRoot=fileURLToPath(new URL('../',import.meta.url));
const classicRevision='74010bc6af20c4a12e919968efe8c52e73bd6bfd';
const hybridRevision='b455bc359cb5a939f3c02f03afaae0be3f761b7d';
const classicScripts=['common.js','background.js'].map(file=>execFileSync('git',['show',`${classicRevision}:${file}`],{cwd:currentRoot,encoding:'utf8'})).join('\n');
function hybridSource(t) {
  const dir=mkdtempSync(join(tmpdir(),'leechblock-hybrid-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const archive=execFileSync('git',['archive','--format=tar',hybridRevision,'common.js','background.js','manifest.json','website','prototype'],{cwd:currentRoot});
  execFileSync('tar',['-xf','-','-C',dir],{input:archive});
  return dir;
}

// Run the manifest's actual background, with only WebExtension observations
// and effects substituted. A redirect updates the physical tab; a close
// removes it, and messages to content scripts record their rendered effects.
async function launch(t,saved,tabs=[tab()],synced={}, {managed={},sourceRoot=currentRoot,classic=false,time,duringStartup}={}) {
  const records=new Map(tabs.map(raw=>[raw.id,structuredClone(raw)]));
  const badges=new Map(), titles=new Map(), messages=[], requests=[], warnings=[], history=[], intervals=new Map();
  let intervalId=0;
  const area=store=>({async get(keys){if(keys==null)return structuredClone(store);const selected=typeof keys==='string'?[keys]:keys;return Object.fromEntries(selected.filter(k=>Object.hasOwn(store,k)).map(k=>[k,structuredClone(store[k])]));},async set(patch){Object.assign(store,structuredClone(patch));},async remove(keys){for(const key of keys)delete store[key];}});
  const browser={
    runtime:{id:'compat-test',getURL:path=>path.endsWith('.mjs')?pathToFileURL(join(sourceRoot,path)).href:root+path,onMessage:signal(),async getPlatformInfo(){return {os:'win'};}},
    storage:{local:area(saved),sync:area(synced),managed:{async get(){return structuredClone(managed);}},onChanged:signal()},
    history:{async addUrl(entry){history.push(entry.url);}},
    i18n:{getMessage:()=>''}, action:{setPopup(){},setIcon(){},setBadgeBackgroundColor(){},setBadgeText({tabId,text}){badges.set(tabId,text);},setTitle({tabId,title}){titles.set(tabId,title);}},
    tabs:{onCreated:signal(),onUpdated:signal(),onActivated:signal(),onRemoved:signal(),onDetached:signal(),onAttached:signal(),onReplaced:signal(),
      async query(filter){return [...records.values()].filter(raw=>(!filter?.active || raw.active) && (filter?.windowId==null || raw.windowId===filter.windowId)).map(raw=>structuredClone(raw));},
      async get(id){if(!records.has(id))throw Error('Tab gone');return structuredClone(records.get(id));},
      async update(id,patch){const old=records.get(id);if(!old)throw Error('Tab gone');const next={...old,...patch};if(patch.url && !/^\w[\w+.-]*:/.test(patch.url))next.url=new URL(patch.url,root).href;if('muted'in patch)next.mutedInfo={muted:patch.muted};records.set(id,next);browser.tabs.onUpdated.emit(id,{...patch,...(patch.url?{url:next.url}:{}),...('muted'in patch?{mutedInfo:next.mutedInfo}:{})},structuredClone(next));return structuredClone(next);},
      async remove(id){records.delete(id);browser.tabs.onRemoved.emit(id,{});},
      async sendMessage(id,message){if(!records.has(id))throw Error('Tab gone');messages.push({id,...structuredClone(message)});if(message.type==='website-page-info')return {url:records.get(id).url,title:records.get(id).title,text:records.get(id).text??'',referrer:records.get(id).referrer??''};if(message.type==='website-pause-media')return [];if(message.type==='keyword'){const raw=records.get(id);return (message.titleOnly?raw.title:`${raw.title} ${raw.text??''}`).match(new RegExp(message.keywordRE,'iu'))?.[0]??null;}return {accepted:true};}},
    windows:{onFocusChanged:signal(),async getLastFocused(){return {id:1,focused:true};}},
    webNavigation:{onBeforeNavigate:signal(),onCommitted:signal(),onHistoryStateUpdated:signal(),onReferenceFragmentUpdated:signal()},
    commands:{onCommand:signal()}, alarms:{create(){},onAlarm:signal()},
  };
  const context=createContext({browser,Date,crypto:webcrypto,console:{log(){},warn(...args){warnings.push(args.join(' '));}},window:{setInterval(handler){const id=++intervalId;intervals.set(id,handler);return id;},clearInterval(id){intervals.delete(id);}},
    fetch:url=>new Promise(resolve=>requests.push({url,reply:(text,status=200)=>resolve({status,async text(){return text;}})}))});
  const scripts=classic?classicScripts:JSON.parse(readFileSync(join(sourceRoot,'manifest.json'),'utf8')).background.scripts.map(name=>readFileSync(join(sourceRoot,name),'utf8')).join('\n');
  runInContext(scripts,context,{importModuleDynamically:constants.USE_MAIN_CONTEXT_DEFAULT_LOADER});
  if(duringStartup) await duringStartup(browser,records);
  // Baseline persisted options normally include regexes from its editor.
  // Construct those using the baseline's own option compiler, not our matcher.
  if(classic) {
    await new Promise(setImmediate);
    for(let n=1;n<=+(saved.numSets??1);n++) {
      const re=context.getRegExpSites(saved['sites'+n]??'',saved.matchSubdomains!==false);
      for(const key of ['block','allow','refer','keyword']) saved[key+'RE'+n]=re[key];
    }
    await context.retrieveOptions(false);
  }
  // Await startup already initiated by the manifest, never start the current
  // build from the test. The historical build exposes its own bootstrap.
  const api=classic?null:sourceRoot===currentRoot?await runInContext('websiteStartup',context):await context.websiteService();
  if(!classic) assert.ok(api,'the installed background starts without a tool or editor request');
  if(api)t.after(()=>api.live.stop());
  const send=(message,page='popup.html',id=99)=>{
    const sender={id:browser.runtime.id,url:root+page,frameId:0,tab:{id,url:root+page}};
    let response;
    return Promise.resolve(browser.runtime.onMessage.emit(message,sender,value=>{response=value;}).find(value=>value!==undefined)??response);
  };
  const stats=()=>send({type:'website-settings',op:'statistics'},'stats.html');
  const readOptions=async(id=99)=>{return (await send({type:'website-settings',op:'classic-read'},'options.html',id)).options;};
  const classicSave=async(patch,id=99)=>send({type:'website-settings',op:'classic-save',base:api.repo.revision(),options:{...await readOptions(id),...patch},allowLossy:true},'options.html',id);
  async function flush(){
    // The installed engine uses one monotonic event queue. The Classic oracle
    // uses its original polling timer and is never loaded in production.
    for(const interval of intervals.values())interval();
    await new Promise(setImmediate);
    if(api)await api.live.flush();
  }
  async function visit(raw) {
    records.set(raw.id,structuredClone(raw));
    browser.tabs.onCreated.emit(raw);
    browser.webNavigation.onBeforeNavigate.emit({tabId:raw.id,frameId:0,url:raw.url});
    if(records.get(raw.id)?.url===raw.url) {
      browser.webNavigation.onCommitted.emit({tabId:raw.id,frameId:0,url:raw.url});
      browser.tabs.onUpdated.emit(raw.id,{url:raw.url,status:'complete'},raw);
      const sender={id:browser.runtime.id,url:raw.url,frameId:0,tab:raw};
      await Promise.all(browser.runtime.onMessage.emit({type:'loaded',url:raw.url},sender,()=>{}));
    }
    await flush();
  }
  if(classic || sourceRoot!==currentRoot) {
    for(const raw of [...records.values()])if(raw.url.startsWith('http'))await visit(raw);
  }
  await flush();
  return {api,context,browser,records,badges,titles,messages,requests,warnings,history,send,stats,readOptions,classicSave,flush,legacyGates:classic||sourceRoot!==currentRoot,
    async visit(raw=tab()){await visit(raw);},
    async elapse(seconds,clock=time){for(let remaining=seconds;remaining>0;){const step=Math.min(remaining,5);clock.advance(step);remaining-=step;await flush();}},
    async flushHosted(){await new Promise(setImmediate);if(runInContext('typeof gSiteListUpdates',context)!=='undefined')await runInContext('gSiteListUpdates',context);await flush();},
    async persist(){if(classic||sourceRoot!==currentRoot)await context.saveTimeData();if(api)await api.repo.persist(api.live.checkpoint());}};
}

const editorOp=(profile,op,fields={})=>profile.send({type:'website-settings',op,...fields},'website/settings.html');
async function presentSync(p,fields) {
  const preview=await editorOp(p,'sync-read',fields);
  await editorOp(p,'sync-presented',{candidate:preview.candidate});
  return preview;
}

for(const generalLocked of [false,true])
test(`a protected block set ${generalLocked?'also locks':'does not lock'} General when General protection is ${generalLocked?'on':'off'}`,async t=>{
  clock(t);
  const p=await launch(t,{numSets:'1',timerId1:timerIds[0],sites1:'limits.example',days1:dayNames,
    times1:'0000-2400',activeBlock1:true,prevOpts1:true,prevGenOpts1:generalLocked},[]);
  const change={orp:'updated override password'};
  if(generalLocked) await assert.rejects(p.classicSave(change),/protect/i);
  else await p.classicSave(change);
  await assert.rejects(p.classicSave({setName1:'Renamed',prevOpts1:false}),/protect/i);
  const options=await p.readOptions();
  assert.equal(options.orp,generalLocked?'':change.orp);
  assert.equal(options.prevOpts1,true);
  await p.visit();
  assert.equal(outcome(p,1),'blocked');
});

test('a blocking set can protect itself and General without preventing a different set from switching to Close Tab',async t=>{
  clock(t);
  const p=await launch(t,{numSets:'2',timerId1:timerIds[0],timerId2:timerIds[1],
    sites1:'protected.example',times1:'0000-2400',activeBlock1:true,days1:dayNames,prevOpts1:true,prevGenOpts1:true,
    sites2:'limits.example',times2:'0000-2400',activeBlock2:true,days2:dayNames},[]);
  assert.deepEqual(p.api.repo.config().legacy.converted,[2]);
  await assert.rejects(p.classicSave({closeTab2:true,prevOpts1:false}),/protect/i);
  await assert.rejects(p.classicSave({closeTab2:true,theme:'dark'}),/protect/i);
  await p.classicSave({closeTab2:true});
  await p.visit();
  assert.equal(outcome(p,1),'closed');
  await p.visit({...tab(2),url:'https://protected.example/'});
  assert.equal(outcome(p,2),'blocked');
  await assert.rejects(p.classicSave({theme:'dark'}),/protect/i);
});

function protectAdvancedSurface(p,surface) {
  const protection={enabled:true,surfaces:[surface],windows:[{days:[(new Date(date).getDay()+1)%7],start:'10:00',end:'11:00'}]};
  return editorOp(p,'commit',{base:p.api.repo.revision(),draft:{...p.api.repo.config(),protection}});
}

test('an Advanced theme change during lockdown keeps the protected Website rule and exact expiry',async t=>{
  const time=clock(t);
  const p=await launch(t,{numSets:'1',timerId1:timerIds[0],sites1:'limits.example',
    limitMins1:'40',limitPeriod1:'3600',activeBlock1:true,days1:dayNames,timedata1:usage(1200,600,0,0)});
  const before=p.api.repo.config().rules[0],until=time.now()+60_000;
  await protectAdvancedSurface(p,'sites');
  await p.send({type:'lockdown',set:1,until},'lockdown.html');
  await p.flush();
  assert.equal(outcome(p,1),'blocked');
  await assert.rejects(p.classicSave({theme:'dark',disable1:true}),/Locked/);
  await p.classicSave({theme:'dark'});
  assert.deepEqual(p.api.repo.config().rules,[before]);
  assert.equal((await p.readOptions()).theme,'dark');
  assert.equal(p.api.live.checkpoint().lockdowns[before.id],until);
  assert.equal(p.api.live.checkpoint().budgets[before.id].spent,600_000);
  await p.elapse(59,time);
  assert.equal(outcome(p,1),'blocked');
  await p.elapse(1,time);
  assert.equal(outcome(p,1),'allowed');
});

test('scheduled General protection permits naming an unused Advanced slot but not access control or import',async t=>{
  clock(t);
  const p=await launch(t,{numSets:'2',timerId1:timerIds[0],timerId2:timerIds[1],setName1:'Existing set'},[]);
  await protectAdvancedSurface(p,'general');
  await assert.rejects(p.classicSave({oa:'1',password:'new settings challenge'}),/Locked/);
  const preview=await editorOp(p,'inspect-import',{text:JSON.stringify({numSets:'2',setName2:'Imported set'})});
  await assert.rejects(editorOp(p,'accept-import',{candidate:preview.candidate}),/Locked/);
  await p.classicSave({setName2:'New set'});
  const options=await p.readOptions();
  assert.equal(options.setName2,'New set');
  assert.equal(options.oa,'0');
});

for(const surface of ['sites','groups']) test(`scheduled ${surface} protection permits the first Advanced General edit but not changing empty slot identities`,async t=>{
  clock(t);
  const p=await launch(t,{},[]);
  await protectAdvancedSurface(p,surface);
  const form=await p.readOptions(),{timerId1,timerId2}=form;
  await assert.rejects(p.classicSave({timerMaxHours:'8',timerId1:timerId2,timerId2:timerId1}),/Locked/);
  await assert.rejects(p.classicSave({timerMaxHours:'8',setName1:'Protected set'}),/Locked/);
  const identities=Object.fromEntries(Object.entries(form).filter(([key])=>/^timerId\d+$/.test(key)));
  const preview=await editorOp(p,'inspect-import',{text:JSON.stringify({numSets:form.numSets,...identities,timerMaxHours:'8'})});
  await assert.rejects(editorOp(p,'accept-import',{candidate:preview.candidate}),/Locked/);
  await p.classicSave({timerMaxHours:'8'});
  const options=await p.readOptions();
  assert.equal(options.timerMaxHours,'8');
  assert.equal(options.timerId1,timerId1);
  assert.equal(options.timerId2,timerId2);
  assert.equal(options.setName1,'');
});

test('scheduled General protection permits creating the first Advanced restriction, while set protection prevents reordering it',async t=>{
  clock(t);
  const p=await launch(t,{},[]);
  await protectAdvancedSurface(p,'general');
  const sites1='limits.example',blockRE1=p.context.getRegExpSites(sites1,false).block;
  const restriction={sites1,blockRE1,times1:'0000-2400',days1:dayNames,activeBlock1:true};
  await assert.rejects(p.classicSave({...restriction,oa:'1',password:'new settings challenge'}),/Locked/);
  await p.classicSave(restriction);
  await p.visit();
  assert.equal(outcome(p,1),'blocked');
  await protectAdvancedSurface(p,'groups');
  const options=await p.readOptions();
  const swap=Object.fromEntries(Object.keys(options).flatMap(key=>{
    const slot=/^(.+)([12])$/.exec(key);
    return slot?[[key,options[slot[1]+(slot[2]==='1'?2:1)]]]:[];
  }));
  await assert.rejects(p.classicSave(swap),/Locked/);
  assert.equal((await p.readOptions()).sites1,sites1);
});

test('a commit that wakes Firefox arms only the newly navigated matching tab',async t=>{
  clock(t);
  const saved={numSets:'1',sites1:'limits.example',times1:'0000-2400',days1:dayNames,activeBlock1:false};
  const p=await launch(t,saved,[tab(1),tab(2),tab(3)],{}, {duringStartup(browser){
    browser.webNavigation.onCommitted.emit({tabId:1,frameId:0,url:target});
    browser.webNavigation.onCommitted.emit({tabId:2,frameId:1,url:target});
  }});
  assert.ok(p.records.get(1).url.startsWith(root+'website/gate.html#'),'waking top-level navigation must be gated');
  assert.equal(p.records.get(2).url,target,'subframe commit is not a page visit');
  assert.equal(p.records.get(3).url,target,'an already open matching page is not a new visit');
});

test('a live Classic Sync store remains the startup source with counters when a second profile upgrades after a website upload',async t=>{
  clock(t);
  const synced=profile({sync:true}),initial=structuredClone(synced);
  const first=await launch(t,{sync:true},[],synced);
  await assertBudget(first,1,2100,1200);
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
  await assertBudget(second,1,1950,1450);
  await assertBudget(second,2,20,1000);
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

test('an incomplete or unpresented comparison cannot authorize replacement or invalidate an already inspected Classic version',async t=>{
  clock(t);
  const synced={},source=await launch(t,profile({oa:'1',password:'source-password'}),[],synced);
  await editorOp(source,'unlock',{value:'source-password'});
  await editorOp(source,'sync-write',{base:source.api.repo.revision()});
  Object.assign(synced,{numSets:'1',sites1:'valid-classic.example',times1:'0000-2400'});
  const dest=await launch(t,{numSets:'1',sites1:'existing.example',times1:'0000-2400'},[],synced);
  assert.equal((await presentSync(dest,{source:'classic'})).syncSource,'classic');
  const backup=structuredClone(synced);
  const part=Object.keys(synced).find(key=>key.startsWith('websiteSyncPart'));
  delete synced[part];
  await assert.rejects(editorOp(dest,'sync-read'),/incomplete/);
  synced[part]=backup[part];
  const unseen=await editorOp(dest,'sync-read');
  await assert.rejects(editorOp(dest,'accept-import',{candidate:unseen.candidate}),/missing passwords/);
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

test('a new Sync profile supplies missing shared and per-set credentials once, without changing the backup or the active settings before Save',async t=>{
  clock(t);
  const synced={},source=await launch(t,profile({
    oa:'1',password:'old-access',ora:'9',orp:'old-override',
    blockURL1:'password.html?$S&$U',passwordRequire1:'2',
    blockURL2:'password.html?$S&$U',passwordRequire2:'0',passwordSetSpec2:'old-local',
  }),[],synced);
  await editorOp(source,'unlock',{value:'old-access'});
  await editorOp(source,'sync-write',{base:source.api.repo.revision()});
  const backup=structuredClone(synced);
  assert.doesNotMatch(JSON.stringify(backup),/old-access|old-override|old-local/);
  const dest=await launch(t,{},[],synced), plan=await presentSync(dest);
  const replacements={password:'new-access',orp:'new-override',passwordSetSpec2:'new-local'};
  const keys=plan.missingPasswords.map(field=>field.key);
  assert.deepEqual(keys.slice().sort(),Object.keys(replacements).sort());
  const values=keys.map(key=>replacements[key]);
  const approve=replacements=>editorOp(dest,'accept-import',{candidate:plan.candidate,replacements});
  await assert.rejects(approve(values.map((v,i)=>i?v:'')),/missing passwords/);
  assert.equal(dest.api.repo.revision(),0);
  const {importId,base}=await approve(values);
  assert.equal(dest.api.repo.revision(),0);
  const draft=plan.config;
  await assert.rejects(editorOp(dest,'commit',{base,draft,importId}),/Review changed classic/);
  Object.assign(draft.legacy.options,replacements);
  await editorOp(dest,'commit',{base,draft,importId});
  await assert.rejects(editorOp(dest,'unlock',{value:'old-access'}),/challenge did not match/);
  const {workspace}=await editorOp(dest,'unlock',{value:'new-access'});
  assert.equal(workspace.config.legacy.options.orp,'new-override');
  assert.equal(workspace.config.legacy.options.passwordSetSpec2,'new-local');
  assert.doesNotMatch(JSON.stringify(workspace.versions),/new-access|new-override|new-local/);
  assert.deepEqual(synced,backup);
});

test('canceling a presented redacted comparison permits replacing that backup without staging it',async t=>{
  clock(t);
  const synced={},source=await launch(t,profile({ora:'8',orcode:'private-code'}),[],synced);
  await editorOp(source,'sync-write',{base:source.api.repo.revision()});
  const dest=await launch(t,{numSets:'1',sites1:'new.example',times1:'0000-2400'},[],synced);
  const plan=await presentSync(dest);
  assert.equal(plan.missingPasswords[0].key,'orcode');
  await editorOp(dest,'cancel-import',{candidate:plan.candidate});
  await editorOp(dest,'sync-write',{base:dest.api.repo.revision()});
  const updated=await presentSync(source);
  assert.equal(updated.config.legacy.options.sites1,'new.example');
  assert.equal(updated.config.legacy.options.ora,'0');
});

test('a redacted import with local credentials preserves both settings and override challenges',async t=>{
  clock(t);
  const source=await launch(t,profile({oa:'1',password:'source-password',ora:'8',orcode:'source-code',allowOverride1:true}),[]);
  await editorOp(source,'unlock',{value:'source-password'});
  const text=await editorOp(source,'export');
  const p=await launch(t,profile({password:'local-password',orcode:'local-code'}),[]);
  const plan=await editorOp(p,'inspect-import',{text});
  const {importId,base}=await editorOp(p,'accept-import',{candidate:plan.candidate});
  await editorOp(p,'commit',{base,draft:plan.config,importId});
  await editorOp(p,'lock');
  assert.equal((await editorOp(p,'load')).challenge.mode,'password');
  await assert.rejects(editorOp(p,'unlock',{value:'source-password'}),/challenge did not match/);
  await editorOp(p,'unlock',{value:'local-password'});
  const override=(type,fields)=>p.send({type,...fields},'override.html');
  assert.equal((await override('tool-options')).challenge.code,'local-code');
  await assert.rejects(override('override',{minutes:5}),/Confirm access/);
  assert.equal(await override('override-authorize',{value:'source-code'}),false);
  assert.equal(await override('override-authorize',{value:'local-code'}),true);
  assert.equal((await override('override',{minutes:5})).until,date+300_000);
});

test('reviewing a historical zero-minute Classic backup unblocks uploads, not the settings challenge',async t=>{
  clock(t);
  const password='current-access-password',synced=profile({sync:true,limitMins1:'0.0',oa:'1',password});
  const p=await launch(t,{sync:true},[],synced);
  const read=()=>editorOp(p,'sync-read',{source:'classic'});
  const write=()=>editorOp(p,'sync-write',{base:p.api.repo.revision()});
  await assert.rejects(read(),/Unlock/);
  await assert.rejects(write(),/Unlock/);
  await editorOp(p,'unlock',{value:password});

  await p.classicSave({limitMins1:'4'});
  await assert.rejects(p.classicSave({limitMins1:'0.0'}),/Invalid value for limitMins1/);
  const comparison=await read();
  assert.equal(comparison.config.legacy.options.limitMins1,'0.0');
  assert.equal((await p.readOptions()).limitMins1,'4');
  await assert.rejects(write(),/Review/);
  await editorOp(p,'sync-presented',{candidate:comparison.candidate});
  synced.setName1='Classic update after review';
  await assert.rejects(write(),/Review/);
  await presentSync(p,{source:'classic'});

  await editorOp(p,'lock');
  await assert.rejects(write(),/Unlock/);
  await editorOp(p,'unlock',{value:password});
  await assert.rejects(write(),/Review/);
  await presentSync(p,{source:'classic'});
  await write();
  assert.equal(synced.limitMins1,'0.0','upload must not overwrite the historical backup');
  const website=await editorOp(p,'sync-read',{source:'website'});
  assert.equal(website.config.legacy.options.limitMins1,'4');
});

function outcome(p,id=1) {
  const raw=p.records.get(id);
  if(!raw)return 'closed';
  if(/\/website\/gate\.html#/.test(raw.url))return 'blocked';
  if(p.legacyGates && /\/blocked\.html(?:[?#]|$)/.test(raw.url))return 'blocked';
  if(p.legacyGates && /\/delayed\.html(?:[?#]|$)/.test(raw.url))return 'waiting';
  const filter=p.messages.findLast(m=>m.id===id && (m.type==='filter'||m.type==='website-filter'));
  if(filter?.filterName||filter?.filter)return 'filtered';
  return raw.url===target?'allowed':raw.url;
}
async function assertBudget(p,n,balance,total) {
  const view=await p.stats();
  assert.equal(view.native[n].balance,balance,`remaining time for set ${n}`);
  if(total!==undefined)assert.equal(view.options['timedata'+n][1],total,`lifetime use for set ${n}`);
  return view;
}
test('decimal-zero Classic limits already on disk enforce immediately and survive a Classic save and restart',async t=>{
  const time=clock(t);
  const saved={numSets:'3',timerId1:timerIds[0],timerId2:timerIds[1],timerId3:timerIds[2],
    sites1:'limits.example',limitMins1:'0.0',limitPeriod1:'3600',days1:dayNames,activeBlock1:true,
    sites2:'conjunction.example',limitMins2:'0.00',limitPeriod2:'3600',times2:'0000-2400',conjMode2:true,days2:dayNames,activeBlock2:true,
    sites3:'unrelated.example',times3:'0000-2400',days3:dayNames,activeBlock3:true};
  let p=await launch(t,saved,[],{}, {time});
  async function assertRestrictions() {
    for(const [id,url] of [[1,target],[2,'https://conjunction.example/'],[3,'https://unrelated.example/']]) {
      await p.visit({...tab(id),url});
      assert.equal(outcome(p,id),'blocked',url);
    }
    await assertBudget(p,1,0);
    await assertBudget(p,2,0);
  }
  await assertRestrictions();
  await assert.rejects(p.classicSave({limitMins3:'0.00',limitPeriod3:'3600'}),/Invalid value for limitMins3/);
  await p.classicSave({setName3:'Renamed website'});
  assert.equal((await p.readOptions()).setName3,'Renamed website');
  await p.api.live.stop();
  p=await launch(t,saved,[],{}, {time});
  await assertRestrictions();
});

test('a migrated decimal-zero Classic allowance spends earned rollover only until its saved expiry',async t=>{
  const time=clock(t);
  time.advance(2995); // Start five seconds before the rollover deadline.
  const saved={numSets:'1',timerId1:timerIds[0],sites1:'limits.example',limitMins1:'0.0',limitPeriod1:'3600',
    countFocus1:false,days1:dayNames,activeBlock1:true,rollover1:true,timedata1:usage(120,120,600,0)};
  const p=await launch(t,saved,[],{}, {time});
  await assertBudget(p,1,480,120);
  await p.visit(tab());
  assert.equal(outcome(p),'allowed');
  await p.elapse(4);
  await assertBudget(p,1,476,124);
  assert.equal(outcome(p),'allowed');
  await p.elapse(1);
  await assertBudget(p,1,0,125);
  assert.equal(outcome(p),'blocked');
});

test('reordered pre-ID imports preserve normal and private Advanced balances on their own browser scopes',async t=>{
  const time=clock(t);
  const raw={numSets:'2',sites1:'limits.example',sites2:'limits.example',limitMins1:'0.05',limitMins2:'0.05',
    limitPeriod1:'3600',limitPeriod2:'3600',incogMode1:'1',incogMode2:'2',activeBlock1:true,activeBlock2:true,
    days1:dayNames,days2:dayNames,countFocus1:false,countFocus2:false};
  const p=await launch(t,{...raw,timerId1:timerIds[0],timerId2:timerIds[1]},[tab()],{}, {time});
  await p.elapse(3);
  await assertBudget(p,1,0,3);
  await assertBudget(p,2,3,0);
  const candidate=await editorOp(p,'inspect-import',{text:JSON.stringify({...raw,incogMode1:'2',incogMode2:'1'})});
  const approved=await editorOp(p,'accept-import',{candidate:candidate.candidate});
  await editorOp(p,'commit',{base:approved.base,draft:candidate.config,importId:approved.importId});
  await assertBudget(p,1,3,0);
  await assertBudget(p,2,0,3);
  await p.visit({...tab(2),incognito:true});
  await p.visit(tab(3));
  assert.equal(outcome(p,2),'allowed');
  assert.equal(outcome(p,3),'blocked');
});

test('a reordered pre-ID backup cannot give silent browsing the budget of an audio-only Advanced set',async t=>{
  const time=clock(t);
  const raw={numSets:'2',sites1:'limits.example',sites2:'limits.example',limitMins1:'1',limitMins2:'1',
    limitPeriod1:'3600',limitPeriod2:'3600',activeTabMode1:'1',activeTabMode2:'1',activeBlock1:true,activeBlock2:true,
    days1:dayNames,days2:dayNames,countFocus1:false,countFocus2:false,countAudio2:true};
  const p=await launch(t,{...raw,timerId1:timerIds[0],timerId2:timerIds[1]},[tab()],{}, {time});
  await p.elapse(50);
  await assertBudget(p,1,10,50);
  await assertBudget(p,2,60,0);
  const candidate=await editorOp(p,'inspect-import',{text:JSON.stringify({...raw,countAudio1:true,countAudio2:false})});
  const approved=await editorOp(p,'accept-import',{candidate:candidate.candidate});
  await editorOp(p,'commit',{base:approved.base,draft:candidate.config,importId:approved.importId});
  await assertBudget(p,1,60,0);
  await assertBudget(p,2,10,50);
  assert.equal(outcome(p),'allowed');
  await p.elapse(10);
  assert.equal(outcome(p),'blocked');
});

test('Add Sites and archived Statistics distinguish blank labels and target only the selected set',async t=>{
  clock(t);
  const saved=profile({setName1:' ',setName2:' \t ',sites1:'first.example',sites2:'second.example',closeTab1:true,closeTab2:true});
  const p=await launch(t,saved,[]);
  const menu=await p.send({type:'website-targets'},'add-sites.html');
  assert.deepEqual(menu.targets.filter(item=>item.id.startsWith('classic/')),[
    {id:`classic/${timerIds[0]}`,name:'Block Set 1'},{id:`classic/${timerIds[1]}`,name:'Block Set 2'},
  ]);
  await p.send({type:'add-sites',set:`classic/${timerIds[1]}`,sites:'added.example',base:menu.base},'add-sites.html');
  const options=await p.readOptions();
  assert.equal(options.sites1,'first.example');
  assert.equal(options.sites2,'second.example added.example');
  await p.classicSave({numSets:'1',timerId1:timerIds[2],setName1:'Remaining set',sites1:'remaining.example'});
  const archived=async()=>(await p.stats()).rows.filter(row=>[ruleId(1),ruleId(2)].includes(row.id));
  const [first,second]=await archived();
  assert.deepEqual([first.name,second.name],['Block Set 1 (archived)','Block Set 2 (archived)']);
  assert.deepEqual([first.total,second.total],[1200,900]);
  await p.send({type:'restart',id:second.id},'stats.html');
  assert.deepEqual(Array.from(await archived(),row=>row.total),[1200,0]);
});

test('Add Sites rejects a deleted timer and follows a live Classic target after a reorder',async t=>{
  clock(t);
  const p=await launch(t,{
    numSets:'2',timerId1:timerIds[0],timerId2:timerIds[1],sites1:'deleted.example',sites2:'live.example',
    limitMins1:'5',limitPeriod1:'3600',activeBlock1:true,days1:dayNames,
    times2:'0000-2400',closeTab2:true,activeBlock2:true,days2:dayNames,
  },[]);
  const current=p.api.repo.config();
  assert.ok(current.rules.some(rule=>rule.id===ruleId(1)));
  await editorOp(p,'commit',{base:p.api.repo.revision(),draft:{...current,rules:current.rules.filter(rule=>rule.id!==ruleId(1))}});
  const menu=await p.send({type:'website-targets'},'add-sites.html');
  const dead=`classic/${timerIds[0]}`, live=`classic/${timerIds[1]}`;
  assert.deepEqual(menu.targets.filter(target=>target.id.startsWith('classic/')).map(target=>target.id),[live]);
  await assert.rejects(p.send({type:'add-sites',set:dead,sites:'discarded.example',base:menu.base},'add-sites.html'),/Choose an existing/);

  const before=await p.readOptions();
  const reordered=Object.fromEntries(Object.entries(before).flatMap(([key,value])=>/[12]$/.test(key) ?
    [[key.slice(0,-1)+(key.endsWith('1')?'2':'1'),value]] : []));
  await p.classicSave(reordered);
  const message={type:'add-sites',set:live,sites:'added.example'};
  await assert.rejects(p.send({...message,base:menu.base},'add-sites.html'),/Settings changed/);
  // Context-menu commands are resolved against the current saved version.
  await p.api.addTargets(null,live,'added.example');
  const options=await p.readOptions();
  assert.equal(options.timerId1,timerIds[1]);
  assert.equal(options.sites1,'live.example added.example');
  assert.equal(options.timerId2,timerIds[0]);
  assert.equal(options.sites2,'deleted.example');
  assert.ok(!p.api.repo.config().rules.some(rule=>rule.id===ruleId(1)));
});

test('an installed History commit allows a missing set password to be replaced but no other Advanced edit',async t=>{
  clock(t);
  const p=await launch(t,profile({sites1:'retained.example',blockURL2:'password.html?$S&$U',passwordSetSpec2:'deleted-password'}),[]);
  await p.classicSave({numSets:'1'});
  const old=p.api.repo.status(99,true).workspace.versions[0].config;
  const target=withCurrentAccess(old,p.api.repo.config()),base=p.api.repo.revision();
  await assert.rejects(editorOp(p,'commit',{base,draft:target}),/missing its set password/);
  target.legacy.options.passwordSetSpec2='';
  await assert.rejects(editorOp(p,'commit',{base,draft:target}),/Review changed classic settings/);
  target.legacy.options.passwordSetSpec2='replacement-password';
  const forged=structuredClone(target);
  forged.legacy.options.customMsg2='Unreviewed change';
  await assert.rejects(editorOp(p,'commit',{base,draft:forged}),/Review changed classic settings/);
  assert.equal(p.api.repo.revision(),base);
  await editorOp(p,'commit',{base,draft:target});
  const {workspace}=p.api.repo.status(99,true);
  assert.equal(workspace.revision,base+1);
  assert.doesNotMatch(JSON.stringify(workspace.versions),/deleted-password|replacement-password/);
});

test('toolbar, overlay and allowance commands use the same limiting restriction',async t=>{
  const time=clock(t),p=await launch(t,profile(),[tab()],{}, {time});
  assert.equal(p.badges.get(1),'0:30');
  assert.match(p.titles.get(1),/0:30/);
  assert.equal(p.messages.findLast(m=>m.type==='website-timer').timers.length,1,'only the visible overlay is rendered');
  await p.classicSave({showTimer2:false});await p.flush();
  assert.equal(p.badges.get(1),'','the eligible alternative timer exceeds the badge threshold');
  await p.classicSave({showTimer2:true});await p.flush();
  await p.send({type:'reset-rollover'});
  await assertBudget(p,2,20,900);await assertBudget(p,1,2100,1200);
  await Promise.all(p.browser.commands.onCommand.emit('lb-discard-time'));
  await assertBudget(p,2,0,900);await assertBudget(p,1,2100,1200);
  await p.classicSave({disable2:true});await p.visit();
  await Promise.all(p.browser.commands.onCommand.emit('lb-reset-rollover'));
  await assertBudget(p,1,1800,1200);
  await p.send({type:'discard-time'});await p.flush();
  await assertBudget(p,1,0,1200);assert.equal(outcome(p),'blocked');
  await p.send({type:'restart',set:1},'stats.html');await assertBudget(p,1,0,0);
  time.advance(periodStart+3600-time.now()/1000);await p.flush();
  await assertBudget(p,1,2400,0);
});

test('lifetime and balance survive native and advanced edits, restart, and statistics reset',async t=>{
  const time=clock(t),saved=profile({disable2:true});
  let p=await launch(t,saved,[tab(),tab(2)],{}, {time});
  await p.elapse(4);await assertBudget(p,1,2096,1204); // Matching open tabs charge the rule once.
  const draft=structuredClone(p.api.repo.config());draft.rules.find(r=>r.id===ruleId(1)).amount=50;
  await editorOp(p,'commit',{base:p.api.repo.revision(),draft});
  await p.elapse(3);await assertBudget(p,1,2693,1207);
  await p.persist();await p.api.live.stop();
  p=await launch(t,saved,[tab(),tab(2)],{}, {time});
  await assertBudget(p,1,2693,1207);
  await p.classicSave({closeTab1:true});assert.equal((await p.readOptions()).limitMins1,'50');
  await assertBudget(p,1,2693,1207);
  await p.elapse(2);await assertBudget(p,1,2691,1209);
  await p.classicSave({closeTab1:false});await assertBudget(p,1,2691,1209);
  await p.classicSave({closeTab1:true});
  const trackingStart=time.now()/1000;
  await p.send({type:'restart',set:1},'stats.html');await p.elapse(2);
  assert.equal((await assertBudget(p,1,2689,2)).options.timedata1[0],trackingStart);
  await p.classicSave({closeTab1:false});
  assert.equal((await assertBudget(p,1,2689,2)).options.timedata1[0],trackingStart);
});

const retirementProfile=extra=>profile({
  sites1:'unrelated.example',disable1:true,countAllowed2:false,countFocus2:false,limitMins2:'40',rollover2:false,
  timedata2:usage(900,0,0,2400),...extra
});
async function restoreVersion(p,revision) {
  const historical=p.api.repo.status(99,true).workspace.versions.find(v=>v.revision===revision).config;
  await editorOp(p,'commit',{base:p.api.repo.revision(),draft:withCurrentAccess(historical,p.api.repo.config()),allowLossy:true});
}
const openArticle=p=>p.visit(tab());
async function closeArticle(p) {
  if(p.records.has(1))await p.browser.tabs.remove(1);
  await p.flush();
}

test('the toolbar shows one shared recovery after leaving and removes it on interruption or refill',async t=>{
  const time=clock(t),p=await launch(t,{numSets:'1',oa:'0'},[],{},{time});
  const draft=structuredClone(p.api.repo.config());
  draft.sites.push({id:'article',name:'Articles',patterns:['limits.example'],exceptions:[],basis:'open'},
    {id:'other',name:'Other',patterns:['other.example'],exceptions:[],basis:'open'});
  draft.rules.push({id:'shared',kind:'budget',name:'Reading',members:['other','article'],shared:true,enabled:true,
    schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}],method:'regen',awayBasis:'left',amount:5,earn:1,away:2});
  await editorOp(p,'commit',{base:p.api.repo.revision(),draft});
  const recoveries=async()=> (await p.send({type:'website-settings',op:'toolbar-status'})).recoveries;
  await openArticle(p);await p.elapse(30);
  assert.deepEqual(await recoveries(),[]);
  await closeArticle(p);await p.elapse(20);
  const rows=await recoveries();
  assert.deepEqual(rows.map(b=>[b.name,b.shared,b.balance*60,b.recovery.earnedSeconds]),[['Reading',true,280,10]]);
  await p.visit({...tab(),url:'https://other.example/'});
  assert.deepEqual(await recoveries(),[]);
  await closeArticle(p);await p.elapse(40);
  assert.deepEqual(await recoveries(),[]);
});

test('the localized toolbar popup alone can start a break, without supplying a target',async t=>{
  const time=clock(t),p=await launch(t,{numSets:'1',oa:'0'},[tab(),tab(2)],{},{time});
  const send=p.browser.tabs.sendMessage;
  t.mock.method(p.browser.tabs,'sendMessage',async (id,message,...options)=>{
    if(message.type==='website-document-id') return p.records.get(id)?.url===message.url ? `document-${id}` : undefined;
    return send(id,message,...options);
  });
  const draft=structuredClone(p.api.repo.config());
  draft.sites.push({id:'article',name:'Articles',patterns:['limits.example'],exceptions:[],basis:'open'});
  draft.rules.push({id:'reading',kind:'budget',name:'Reading',members:['article'],enabled:true,
    schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}],method:'regen',awayBasis:'left',amount:5,earn:1,away:2});
  await editorOp(p,'commit',{base:p.api.repo.revision(),draft});
  const request=(op,fields={},page='de/popup.html')=>p.send({type:'website-settings',op,...fields},page);
  const {takeBreak:token}=await request('toolbar-status');
  assert.ok(token);
  await assert.rejects(request('toolbar-take-break',{token},'website/settings.html'),/Unknown website settings operation/);
  assert.deepEqual(await request('toolbar-take-break',{tabId:2}),{started:false});
  assert.deepEqual(await request('toolbar-take-break',{token,tabId:2}),{started:true});
  assert.match(p.records.get(1).url,/^moz-extension:\/\/compat-test\/website\/gate\.html#/);
  assert.equal(p.records.get(2).url,target);
  assert.equal((await request('toolbar-status')).takeBreak,null);
});

for(const all of [false,true]) test(`Statistics resets an archived numbered row via ${all?'Restart All':'its own button'} without refunding spending`,async t=>{
  const time=clock(t),saved=retirementProfile({timedata2:usage(900,600,0,1800)});
  const p=await launch(t,saved,[],{}, {time});
  await p.classicSave({numSets:'1'});
  const row=(await p.stats()).rows.find(row=>row.id===ruleId(2));
  assert.equal(row.total,900);assert.match(row.name,/archived/i);
  await p.send({type:'restart',...(all?{set:0}:{id:row.id})},'stats.html');
  assert.equal((await p.stats()).rows.find(r=>r.id===row.id).total,0);
  await restoreVersion(p,0);await assertBudget(p,2,1800,0);
});

test('Statistics applies a numbered timer clock offset once, including after reset',async t=>{
  const time=clock(t),shift=60*60_000;
  const saved=profile({clockOffset:'60',timedata2:[(date+shift)/1000,600,0,0,0,0,0,0]});
  const p=await launch(t,saved,[],{}, {time});
  const start=async()=>(await p.stats()).rows.find(row=>row.id===ruleId(2)).start;
  assert.equal(await start(),date);
  time.advance(120);await p.send({type:'restart',set:2},'stats.html');
  assert.equal(await start(),time.now());
  await p.classicSave({numSets:'1'});await p.classicSave({clockOffset:'15'});
  assert.equal(await start(),time.now(),'archived row retains its own clock reference');
  time.advance(60);await p.send({type:'restart',id:ruleId(2)},'stats.html');
  assert.equal(await start(),time.now());
});

test('a managed slot sharing a converted timer UUID has independent Statistics, lockdown and hosted list ownership',async t=>{
  const time=clock(t),saved=retirementProfile({setName2:'Personal',sites2:'personal.example',timedata2:usage(900,600,0,1800)});
  let p=await launch(t,saved,[],{}, {time});
  await p.persist();await p.api.live.stop();
  const managed={timerId1:timerIds[1],setName1:'Managed',disable1:false,sites1:'managed.example',
    sitesURL1:'https://lists.example/managed',times1:'0000-2400',limitMins1:'',limitPeriod1:''};
  p=await launch(t,saved,[],{}, {time,managed});
  const installed=p.api.repo.effectiveConfig().rules, admin=installed.find(r=>r.legacySet===1), user=installed.find(r=>r.legacySet===2);
  assert.notEqual(admin.id,user.id);assert.equal(user.id,ruleId(2));
  const until=time.now()+60000;
  await p.send({type:'lockdown',set:1,until},'lockdown.html');
  const options=await p.readOptions();
  assert.equal(options.timedata1[4],until/1000);assert.equal(options.timedata2[4],0);
  await p.send({type:'restart',set:1},'stats.html');
  assert.equal((await p.stats()).rows.find(row=>row.id===user.id).total,900);
  p.requests.find(req=>req.url===managed.sitesURL1).reply('updated.example');
  await p.flushHosted();await p.visit({...tab(),url:'https://updated.example/'});
  assert.equal(outcome(p),'blocked');assert.equal(p.api.repo.effectiveConfig().rules.find(r=>r.id===admin.id).classicPolicy.sites,'updated.example');
});

for(const advanced of [false,true]) test(`History restores a removed ${advanced?'advanced':'native'} allowance after restart without replaying counters`,async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:advanced,rollover2:true,timedata2:usage(900,600,120,1800)});
  let p=await launch(t,saved,[],{}, {time});
  await openArticle(p);await p.elapse(180);await assertBudget(p,2,1740,1080);
  await p.classicSave({numSets:'1'});await p.persist();await p.api.live.stop();
  p=await launch(t,saved,[],{}, {time});
  await restoreVersion(p,0);await assertBudget(p,2,1740,1080);
  await openArticle(p);await p.elapse(60);await p.classicSave({setName2:'Restored allowance'});
  await assertBudget(p,2,1680,1140);
});

for(const restore of ['live edit','History after deletion']) test(`the new hourly accounting period supersedes the old daily debit: ${restore}`,async t=>{
  const time=clock(t);
  const dailyOffset=legacyFixedStart({period:1440},date)+86_400_000 <= (periodStart+3900)*1000?12:0;
  const dayStart=legacyFixedStart({period:1440,offset:dailyOffset*60},date)/1000;
  const p=await launch(t,retirementProfile({limitPeriod2:'86400',limitOffset2:String(dailyOffset),timedata2:[dayStart-86400,1800,dayStart,1200,0,0,1200,dayStart+86400,0]}),[],{}, {time});
  await assertBudget(p,2,1200,1800);await p.classicSave({limitPeriod2:'3600',closeTab2:true});
  const version=p.api.repo.revision();
  time.advance(periodStart+3600-time.now()/1000);await p.flush();
  await openArticle(p);await p.elapse(300);await assertBudget(p,2,2100,2100);
  if(restore==='History after deletion') {
    await p.classicSave({numSets:'1'});await restoreVersion(p,version);await assertBudget(p,2,2100,2100);
  }
  await p.classicSave({closeTab2:false});await assertBudget(p,2,2100,2100);
});

for(const state of ['active','removed','expired']) for(const advanced of [false,true]) test(`History preserves debit and lifetime through a ${advanced?'advanced':'native'} schedule-only block: ${state}`,async t=>{
  const time=clock(t),saved=retirementProfile({timedata2:usage(900,600,120,1800)});
  let p=await launch(t,saved,[],{}, {time});
  await p.classicSave({limitMins2:'',limitPeriod2:'',times2:'0000-0001',closeTab2:advanced});
  await openArticle(p);await p.elapse(5);await closeArticle(p);
  assert.equal((await p.stats()).options.timedata2[1],905);
  if(state!=='active')await p.classicSave({numSets:'1'});
  await p.persist();await p.api.live.stop();
  if(state==='expired')time.advance(periodStart+3600-time.now()/1000);
  p=await launch(t,saved,[],{}, {time});await restoreVersion(p,0);
  await assertBudget(p,2,state==='expired'?2400:1800,905);
  await p.classicSave({rollover2:true});await assertBudget(p,2,state==='expired'?4200:1920,905);
});

for(const resetLifetime of [false,true]) test(`a second deletion keeps the reached-hour debit and ${resetLifetime?'reset':'latest'} lifetime after backward correction`,async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true,rollover2:true,timedata2:usage(900,600,120,1800)});
  let p=await launch(t,saved,[],{}, {time});
  await p.classicSave({numSets:'1'});await restoreVersion(p,0);await assertBudget(p,2,1920,900);
  time.correct(-70*60);await p.flush();
  if(resetLifetime)await p.send({type:'restart',set:2},'stats.html');
  await openArticle(p);await p.elapse(300);await closeArticle(p);
  await assertBudget(p,2,1620,resetLifetime?300:1200);
  time.correct(3600);await p.flush(); // Wall time retreats; accounting never repeats a reached hour.
  await p.classicSave({numSets:'1'});await p.persist();await p.api.live.stop();
  p=await launch(t,saved,[],{}, {time});await restoreVersion(p,0);
  await assertBudget(p,2,1620,resetLifetime?300:1200);
});

for(const expired of [false,true]) test(`repeated deletion and restart of a spent cap ${expired?'reopens only in a new hour':'does not reopen during a clock retreat'}`,async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true,limitMins2:'1',timedata2:usage(900,90,0,0)});
  let p=await launch(t,saved,[],{}, {time});
  await p.classicSave({numSets:'1'});await restoreVersion(p,0);
  time.correct(-13*60);await p.flush();await openArticle(p);assert.equal(outcome(p),'closed');
  await assertBudget(p,2,0,900);
  await p.classicSave({numSets:'1'});await p.persist();await p.api.live.stop();
  if(expired)time.advance(periodStart+3600-time.now()/1000);
  p=await launch(t,saved,[],{}, {time});await restoreVersion(p,0);await openArticle(p);
  assert.equal(outcome(p),expired?'allowed':'closed');await assertBudget(p,2,expired?60:0,900);
});

for(const expired of [false,true]) test(`explicit rollover reset survives repeated deletion ${expired?'through the next hour':'and backward correction'}`,async t=>{
  const time=clock(t),saved=retirementProfile({closeTab2:true,limitMins2:'10',rollover2:true,timedata2:usage(900,120,600,480)});
  let p=await launch(t,saved,[],{}, {time});
  await p.classicSave({numSets:'1'});await restoreVersion(p,0);
  time.correct(-12*60);await p.flush();
  await openArticle(p);await p.elapse(60);await p.send({type:'reset-rollover'});
  await assertBudget(p,2,420,960);await closeArticle(p);
  time.advance(120);await p.flush();
  await openArticle(p);await p.elapse(60);await closeArticle(p);await assertBudget(p,2,360,1020);
  await p.classicSave({numSets:'1'});await p.persist();await p.api.live.stop();
  if(expired)time.advance(periodStart+3600-time.now()/1000);
  p=await launch(t,saved,[],{}, {time});await restoreVersion(p,0);
  const remaining=expired?960:360;await assertBudget(p,2,remaining,1020);
  await openArticle(p);await p.elapse(remaining);assert.equal(outcome(p),'closed');
  await assertBudget(p,2,0,1020+remaining);
});

test('a second deletion retains reset carry and new-period consumption',async t=>{
  const time=clock(t),p=await launch(t,retirementProfile({closeTab2:true,rollover2:true,timedata2:usage(900,600,120,1800)}),[],{}, {time});
  await p.classicSave({numSets:'1'});await restoreVersion(p,0);
  await openArticle(p);await p.send({type:'reset-rollover'});await closeArticle(p);
  await p.classicSave({numSets:'1'});await restoreVersion(p,0);await assertBudget(p,2,1800,900);
  time.advance(3600);await p.flush();await openArticle(p);await p.elapse(300);await assertBudget(p,2,3900,1200);
  await p.classicSave({numSets:'1'});await restoreVersion(p,0);await assertBudget(p,2,3900,1200);
});

test('a second deletion restores the newly configured accounting period',async t=>{
  const time=clock(t),p=await launch(t,retirementProfile({closeTab2:true,timedata2:usage(900,600,120,1800)}),[],{}, {time});
  await p.classicSave({numSets:'1'});await restoreVersion(p,0);
  const offset=legacyFixedStart({period:1440},time.now())===periodStart*1000?1:0;
  await p.classicSave({limitPeriod2:'86400',limitOffset2:String(offset)});
  const version=p.api.repo.revision();await assertBudget(p,2,2400,900);
  await openArticle(p);await p.elapse(300);await assertBudget(p,2,2100,1200);
  await p.classicSave({numSets:'1'});await restoreVersion(p,version);await assertBudget(p,2,2100,1200);
});

test('deletion after a block becomes an allowance retains the active debit',async t=>{
  const time=clock(t),p=await launch(t,retirementProfile(),[],{}, {time});
  await p.classicSave({limitMins2:'',limitPeriod2:'',times2:'0000-0001'});
  await p.classicSave({limitMins2:'40',limitPeriod2:'3600',times2:'',closeTab2:true});
  await openArticle(p);await p.elapse(180);await assertBudget(p,2,2220,1080);
  await p.classicSave({numSets:'1'});await restoreVersion(p,0);await assertBudget(p,2,2220,1080);
});

test('debit from a closed tab survives backward clock correction and an advanced action edit',async t=>{
  const time=clock(t),p=await launch(t,retirementProfile({closeTab2:true,timedata2:usage(900,0,120,2400)}),[],{}, {time});
  await openArticle(p);await p.elapse(600);await closeArticle(p);await assertBudget(p,2,1800,1500);
  time.correct(-25*60);await p.flush();await p.classicSave({closeTab2:false});await assertBudget(p,2,1800,1500);
  time.advance(300);await p.flush();await assertBudget(p,2,1800,1500);
});

for(const [seconds,offset] of [[3600,15],[3600,-30],[86400,60]]) for(const advanced of [false,true]) for(const exhausted of [false,true]) test(`editing a ${advanced?'advanced':'native'} ${seconds===3600?'hourly':'daily'} clock offset by ${offset} preserves ${exhausted?'exhausted':'partially used'} allowance`,async t=>{
  const time=clock(t);
  if(seconds===86400)time.correct((new Date(date).setHours(12,0,0,0)-date)/1000);
  const period=seconds/60,start=legacyFixedStart({period},time.now())/1000,spent=exhausted?600:120;
  const saved=retirementProfile({closeTab2:advanced,limitMins2:'10',limitPeriod2:String(seconds),rollover2:true,
    timedata2:[start-86400,900,start,spent,0,0,600-spent,start+seconds,0]});
  let p=await launch(t,saved,[],{}, {time});
  await p.classicSave({clockOffset:String(offset)});await assertBudget(p,2,600-spent,900);
  await p.persist();await p.api.live.stop();p=await launch(t,saved,[],{}, {time});
  await openArticle(p);assert.equal(outcome(p),exhausted?(advanced?'closed':'blocked'):'allowed');
  if(!exhausted){await p.elapse(60);await closeArticle(p);}
  const counted=exhausted?600:180,total=exhausted?900:960;
  await assertBudget(p,2,600-counted,total);
  await p.classicSave({clockOffset:'0',closeTab2:false});await assertBudget(p,2,600-counted,total);
});

for(const corrected of [false,true]) test(`offset edits preserve a ${corrected?'reached':'expired'} debit according to the monotonic accounting period`,async t=>{
  const time=clock(t),p=await launch(t,retirementProfile({closeTab2:true,limitMins2:'10',timedata2:usage(900,600,0,0)}),[],{}, {time});
  time.correct(corrected?-20*60:60*60);await p.flush();await p.classicSave({clockOffset:String(corrected?15:-30)});
  await openArticle(p);assert.equal(outcome(p),corrected?'closed':'allowed');
  if(!corrected)await p.elapse(60);await assertBudget(p,2,corrected?0:540,corrected?900:960);
});

test('clearing an offset ages the old shifted hour without replaying debit',async t=>{
  const time=clock(t),shift=120*60,saved=retirementProfile({closeTab2:true,clockOffset:'120',timedata2:[periodStart-86400,900,periodStart+shift,600,0,120,1800,periodStart+shift+3600,0]});
  let p=await launch(t,saved,[],{}, {time});
  await p.classicSave({clockOffset:'0'});await assertBudget(p,2,1800,900);
  await p.persist();await p.api.live.stop();time.advance(3600);
  p=await launch(t,saved,[],{}, {time});await p.classicSave({closeTab2:false});
  await assertBudget(p,2,2400,900);await p.classicSave({rollover2:true});await assertBudget(p,2,4200,900);
});

test('a visit during a retreat cannot recreate reset carry or erase new consumption',async t=>{
  const time=clock(t),p=await launch(t,retirementProfile({rollover2:true,timedata2:usage(900,0,120,2400)}),[],{}, {time});
  await openArticle(p);await p.send({type:'reset-rollover'});await closeArticle(p);await assertBudget(p,2,2400,900);
  await p.classicSave({closeTab2:true});time.correct(-70*60);await p.flush();
  await openArticle(p);await p.elapse(300);await p.classicSave({closeTab2:false});await assertBudget(p,2,2100,1200);
  time.correct(3600);await p.flush();await assertBudget(p,2,2100,1200);
});

for(const restore of ['shifted','unshifted']) for(const expired of [false,true]) test(`retired +30 minute allowance ${expired?'expires':'remains charged'} at the actual half-hour before restoring ${restore} settings`,async t=>{
  const time=clock(t),saved=retirementProfile({rollover2:true,timedata2:usage(900,0,120,2400)});
  let p=await launch(t,saved,[],{}, {time});
  await p.classicSave({clockOffset:'30',closeTab2:true});const shifted=p.api.repo.revision();
  time.advance(600);await openArticle(p);await p.elapse(300);await closeArticle(p);await assertBudget(p,2,2220,1200);
  await p.classicSave({numSets:'1'});await p.persist();await p.api.live.stop();
  time.advance(expired?600:240); // Actual 14:35 or 14:29.
  p=await launch(t,saved,[],{}, {time});await restoreVersion(p,restore==='shifted'?shifted:0);
  await assertBudget(p,2,expired?4500:2220,1200);
});

test('retiring a daily debit does not charge it to a restored hourly allowance',async t=>{
  const time=clock(t),saved=retirementProfile({limitMins2:'10',closeTab2:true,timedata2:usage(900,0,0,600)});
  let p=await launch(t,saved,[],{}, {time});
  const offset=legacyFixedStart({period:1440},date)===periodStart*1000?1:0;
  await p.classicSave({limitMins2:'40',limitPeriod2:'86400',limitOffset2:String(offset)});
  await openArticle(p);await p.elapse(1200);await assertBudget(p,2,1200,2100);
  await p.classicSave({numSets:'1'});await p.persist();await p.api.live.stop();
  p=await launch(t,saved,[],{}, {time});await restoreVersion(p,0);await assertBudget(p,2,600,2100);
  await openArticle(p);assert.equal(outcome(p),'allowed');await p.elapse(60);await assertBudget(p,2,540,2160);
});

test('removing a whole two-hour clock shift preserves earned rollover without lossy conversion',async t=>{
  clock(t);
  const shift=120*60_000,rule={period:120,classicClockShift:shift},start=legacyFixedStart(rule,date)/1000+shift/1000;
  const p=await launch(t,retirementProfile({clockOffset:'120',limitPeriod2:'7200',rollover2:true,
    timedata2:[start-86400,900,start,600,0,300,1800,start+7200,0]}),[]);
  const options={...await p.readOptions(),clockOffset:'0'};
  const review=await p.send({type:'website-settings',op:'classic-plan',base:p.api.repo.revision(),options},'options.html');
  assert.ok(!review.notices.some(notice=>notice.includes('accounting method')));
  await p.send({type:'website-settings',op:'classic-save',base:p.api.repo.revision(),options},'options.html');
  assert.equal((await assertBudget(p,2,2100,900)).native[2].rollover,300);
});

for(const advanced of [false,true]) test(`dormant rollover for a ${advanced?'advanced':'native'} rule survives History and is only usable when enabled`,async t=>{
  const time=clock(t),saved=retirementProfile({limitMins2:'10',closeTab2:advanced,timedata2:usage(900,600,120,0)});
  let p=await launch(t,saved,[],{}, {time});await assertBudget(p,2,0,900);
  await p.classicSave({numSets:'1'});await p.persist();await p.api.live.stop();
  p=await launch(t,saved,[],{}, {time});await restoreVersion(p,0);await assertBudget(p,2,0,900);
  await p.classicSave({rollover2:true});await openArticle(p);assert.equal(outcome(p),'allowed');await assertBudget(p,2,120,900);
  await closeArticle(p);await p.classicSave({rollover2:false});await assertBudget(p,2,0,900);
  await p.classicSave({rollover2:true});await assertBudget(p,2,120,900);
});

test('restoring a retired debit after a retreat preserves reached debit and dormant rollover',async t=>{
  const time=clock(t),saved=retirementProfile({timedata2:usage(900,600,120,1800)});
  let p=await launch(t,saved,[],{}, {time});
  await p.classicSave({closeTab2:true});await openArticle(p);await p.elapse(300);await assertBudget(p,2,1500,1200);
  await p.classicSave({numSets:'1'});await p.persist();await p.api.live.stop();time.correct(-20*60);
  p=await launch(t,saved,[],{}, {time});await restoreVersion(p,0);
  await assertBudget(p,2,1500,1200);await p.classicSave({rollover2:true});await assertBudget(p,2,1620,1200);
});

test('an archived allowance survives restoring, using and deleting a native repeat with the same timer identity',async t=>{
  const time=clock(t),saved=retirementProfile({timedata2:usage(900,0,120,2400)});
  let p=await launch(t,saved,[],{}, {time});
  const draft=structuredClone(p.api.repo.config()),index=draft.rules.findIndex(r=>r.id===ruleId(2));
  const {amount,period,method,offset,rollover,legacyPeriod,combine,...repeat}=draft.rules[index];
  draft.rules[index]={...repeat,kind:'repeat',interval:15,waitSeconds:10,autoStart:false,requireFocus:false,autoContinue:true,
    schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}]};
  const plan=await editorOp(p,'inspect-import',{text:exportSettings(draft)});
  const {base,importId}=await editorOp(p,'accept-import',{candidate:plan.candidate});
  await editorOp(p,'commit',{base,importId,draft:plan.config});
  const repeatVersion=p.api.repo.revision(),site=plan.config.rules.find(r=>r.id===ruleId(2)).members[0];
  await openArticle(p);await p.elapse(840);
  assert.equal(p.api.live.snapshot()[site].repeats[0].countedMinutes,14);
  await p.classicSave({closeTab2:true});
  const allowanceVersion=p.api.repo.revision();
  await p.elapse(180);
  await assertBudget(p,2,2220,1920);
  await p.classicSave({numSets:'1'});
  await p.persist();await p.api.live.stop();
  p=await launch(t,saved,[],{}, {time});await restoreVersion(p,repeatVersion);
  assert.equal(p.api.live.snapshot()[site].repeats[0].countedMinutes,14);
  const trackingStart=time.now()/1000;
  await p.send({type:'restart',set:2},'stats.html');await openArticle(p);await p.elapse(5);
  const renamed=structuredClone(p.api.repo.config());renamed.rules.find(r=>r.id===ruleId(2)).name='Restored repeat';
  await editorOp(p,'commit',{base:p.api.repo.revision(),draft:renamed});
  await p.elapse(50);assert.equal(outcome(p),'allowed');
  await p.elapse(5);assert.equal(outcome(p),'blocked');
  assert.equal(p.api.live.snapshot()[site].state,'click');
  const repeatStatistics=(await p.stats()).options.timedata2;
  assert.equal(repeatStatistics[0],trackingStart);assert.equal(repeatStatistics[1],60);
  await p.classicSave({numSets:'1'});await p.persist();await p.api.live.stop();
  p=await launch(t,saved,[],{}, {time});await restoreVersion(p,allowanceVersion);
  const restored=await assertBudget(p,2,2220,60);
  assert.equal(restored.options.timedata2[0],trackingStart,'History does not replay archived lifetime use');
  await p.classicSave({rollover2:true,closeTab2:false});await assertBudget(p,2,2340,60);
});

// Compare actual legacy decisions, not two independently hand-coded policies.
// The Classic oracle is the pre-redesign commit; its timedata was the
// statistics page's input. Its rows are never used to run the new engine.
function oracleBalance(p,n) {
  const raw=p.context.gOptions,row=raw['timedata'+n],cap=+raw['limitMins'+n]*60;
  const now=Math.floor(Date.now()/1000)+ +raw.clockOffset*60;
  const start=p.context.getTimePeriodStart(now,raw['limitPeriod'+n],raw['limitOffset'+n]);
  return Math.max(0,cap+(raw['rollover'+n]?row[5]:0)-(row[2]===start?row[3]:0));
}
for(const scenario of ['budget','close spent cap','active lockdown','managed cap','filter spent cap','custom redirect spent cap']) test(`installed actions and balance agree with ${classicRevision.slice(0,7)}: ${scenario}`,async t=>{
  const time=clock(t),raw=profile({numSets:'1',limitMins1:'10',rollover1:false,timedata1:usage(1200,580,0,20)});
  let managed={};
  if(scenario==='close spent cap')Object.assign(raw,{closeTab1:true,timedata1:usage(1200,600,0,0)});
  if(scenario==='active lockdown'){raw.timedata1[4]=date/1000+120;raw.addHistory1=true;}
  if(scenario==='filter spent cap')Object.assign(raw,{applyFilter1:true,filterName1:'blur',filterMute1:true,timedata1:usage(1200,600,0,0)});
  if(scenario==='custom redirect spent cap')Object.assign(raw,{blockURL1:'https://redirect.example/end',timedata1:usage(1200,600,0,0)});
  if(scenario==='managed cap'){raw.limitMins1='40';managed={limitMins1:'10',closeTab1:true};}
  const oldSaved=structuredClone(raw),newSaved=structuredClone(raw);
  let old=await launch(t,oldSaved,[],{}, {classic:true,managed,time});
  let installed=await launch(t,newSaved,[],{}, {managed,time});
  await old.visit();await installed.visit();
  const expected={'close spent cap':'closed','active lockdown':'blocked','filter spent cap':'filtered','custom redirect spent cap':'https://redirect.example/end'}[scenario]??'allowed';
  const compare=async()=>{
    assert.equal(outcome(installed),outcome(old),'same navigation action');
    const view=await installed.stats();
    assert.equal(view.native[1].balance,oracleBalance(old,1),'same remaining allowance');
  };
  assert.equal(outcome(old),expected,'oracle is exercising the intended policy');
  await compare();
  if(scenario==='active lockdown'){
    assert.ok(old.history.includes(target));assert.ok(installed.history.includes(target),'the blocked address appears in browser history');
  }
  if(scenario==='filter spent cap'){
    assert.equal(old.records.get(1).mutedInfo.muted,true);assert.equal(installed.records.get(1).mutedInfo.muted,true);
  }
  if(expected==='allowed') {
    for(let i=0;i<2;i++){time.advance(5);await old.flush();await installed.flush();}
    await compare();assert.equal((await installed.stats()).native[1].balance,10);
  }
  await old.persist();await installed.persist();await installed.api.live.stop();
  old=await launch(t,oldSaved,[...old.records.values()],{}, {classic:true,managed,time});
  installed=await launch(t,newSaved,[...installed.records.values()],{}, {managed,time});
  await compare();
  if(expected==='allowed') {
    // Continue using the same tab until the cap is spent.
    for(let i=0;i<2;i++){time.advance(5);await old.flush();await installed.flush();}
    await compare();assert.equal(outcome(installed),scenario==='managed cap'?'closed':'blocked');
  } else if(scenario==='active lockdown') {
    time.advance(120);await old.visit();await installed.visit();await compare();
    assert.equal(outcome(installed),'allowed','expired lockdown does not consume the remaining cap');
  }
});

test('upgrading Classic on the same live tab and stored profile retains its debit, then spends it only once',async t=>{
  const time=clock(t),saved=profile({numSets:'1',closeTab1:true,rollover1:false,limitMins1:'10',timedata1:usage(1200,570,0,30)});
  const old=await launch(t,saved,[],{}, {classic:true,time});
  await old.visit();await old.elapse(10);assert.equal(oracleBalance(old,1),20);
  await old.persist();
  const p=await launch(t,saved,[...old.records.values()],{}, {time});
  assert.equal(outcome(p),'allowed');await assertBudget(p,1,20,1210);
  await p.elapse(15);await assertBudget(p,1,5,1225);assert.equal(outcome(p),'allowed');
  await p.elapse(5);assert.equal(outcome(p),'closed');await assertBudget(p,1,0,1230);
});

for(const retired of [false,true]) test(`schema-1 hybrid upgrade retains native and advanced usage${retired?' including an older singleton History archive':' on the same tab'}`,async t=>{
  const time=clock(t),sourceRoot=hybridSource(t);
  const saved=profile({closeTab2:true,countAllowed2:false,countFocus2:false,rollover2:false,timedata2:usage(900,570,0,30)});
  const old=await launch(t,saved,[],{}, {sourceRoot,time});
  await old.visit();await old.elapse(10);
  const stats=await old.stats(),nativeBalance=stats.native[1].balance,advancedBalance=600-stats.options.timedata2[3];
  assert.equal(nativeBalance,2090);assert.equal(advancedBalance,20);
  await closeArticle(old);
  if(retired)await old.classicSave({numSets:'1'});
  else await old.visit();
  await old.persist();await old.api.live.stop();
  if(retired) {
    const archive=saved.websiteSettingsV1.retired[ruleId(2)];
    archive.classicBudget=archive.classicBudgets[0];delete archive.classicBudgets;
  }
  else assert.equal(saved.timedata2[3],580,'the old hybrid actually saved its Classic debit before installing the update');
  const p=await launch(t,saved,[...old.records.values()],{}, {time});
  if(retired){await restoreVersion(p,0);await openArticle(p);}
  assert.equal(outcome(p),'allowed');
  await assertBudget(p,1,nativeBalance,1210);await assertBudget(p,2,advancedBalance,910);
  await p.elapse(20);assert.equal(outcome(p),'closed');await assertBudget(p,2,0,930);
});

test('Classic → schema-1 under policy → installed upgrade separates administrator rules from History, export and Sync',async t=>{
  const time=clock(t),sourceRoot=hybridSource(t),synced={};
  const managed={setName1:'Administration only',sites1:'policy-only.example',disable1:false,
    times1:'0000-2400',limitMins1:'',limitPeriod1:''};
  const saved=retirementProfile({sites1:'',sites2:'personal.example',setName2:'Personal'});
  const original=await launch(t,saved,[],synced,{classic:true,managed,time});await original.persist();
  const old=await launch(t,saved,[],synced,{sourceRoot,managed,time});
  const draft=structuredClone(old.api.repo.config());
  assert.match(JSON.stringify(draft),/policy-only\.example/,'historical build actually copied policy into its workspace');
  const personal='personal-website';
  draft.sites.push({id:personal,name:'My own label',patterns:['mine.example'],exceptions:[],basis:'focused'});
  await editorOp(old,'commit',{base:0,draft});await old.persist();await old.api.live.stop();
  let p=await launch(t,saved,[],synced,{time,managed});
  const safe=text=>assert.doesNotMatch(text,/policy-only\.example|Administration only/);
  const state=await editorOp(p,'load');
  safe(JSON.stringify(state.workspace));safe(await editorOp(p,'export'));
  assert.equal(state.workspace.config.sites.find(site=>site.id===personal).name,'My own label');
  assert.equal(state.workspace.versions.length,2);
  await editorOp(p,'sync-write',{base:state.workspace.revision});safe(JSON.stringify(synced));
  const address='https://policy-only.example/';
  await p.visit({...tab(),url:address});assert.equal(outcome(p),'blocked');
  await p.persist();await p.api.live.stop();p=await launch(t,saved,[],synced,{time});
  await restoreVersion(p,0);
  safe(await editorOp(p,'export'));assert.equal(p.api.repo.config().legacy.options.sites2,'personal.example');
  await p.visit({...tab(),url:address});assert.equal(outcome(p),address);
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
  const saved=profile({numSets:'1',sites1:'old.example',sitesURL1:'https://lists.example/a',times1:'0000-2400',
    oa:mode==='password'?'1':'2',password:'fixture-password'});
  const editorTab={...tab(99),url:root+'options.html',active:true};
  const p=await launch(t,saved,[editorTab]);
  const auth=await p.send({type:'website-settings',op:'load'},'website/settings.html');
  await p.send({type:'website-settings',op:'unlock',value:mode==='password'?'fixture-password':auth.challenge.code},'website/settings.html');
  await p.classicSave({setName1:'Renamed'});
  assert.equal(p.requests.length,1,'unrelated saves do not fetch the hosted list');
  const editor=optionsEditor(p),base=p.api.repo.revision();
  const options={...await p.readOptions(),sitesURL1:'https://lists.example/b'};
  let pending=editor.context.commitClassicOptions(options,true);
  await new Promise(setImmediate);
  assert.deepEqual(p.requests.map(r=>r.url),['https://lists.example/a','https://lists.example/b']);
  assert.equal(editor.form.inert,true);
  assert.equal(editor.state.disabled,true);
  assert.equal((await p.readOptions()).sitesURL1,'https://lists.example/a');
  assert.equal((await p.readOptions()).sites1,'old.example');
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
  assert.equal((await p.readOptions()).sitesURL1,'https://lists.example/a');
  assert.equal((await p.readOptions()).sites1,'old.example');

  // Retry the very same editor draft; no stale source commit or new unlock.
  pending=editor.context.commitClassicOptions(options,false);
  await new Promise(setImmediate);
  assert.equal(p.requests[2].url,'https://lists.example/b');
  p.requests[0].reply('stale.example');await p.flushHosted();
  assert.equal((await p.readOptions()).sites1,'old.example','stale startup response cannot replace the draft');
  p.requests[2].reply('fresh.example');await pending;
  const reload=await editor.getReload();
  assert.equal(reload.options.sitesURL1,'https://lists.example/b');
  assert.equal(reload.options.sites1,'fresh.example');
  assert.equal((await p.readOptions()).sites1,'fresh.example');
  assert.equal(p.api.repo.revision(),base+1,'source and contents have one settings revision');
  assert.equal(p.records.has(99),true,'Save leaves the editor open');
  await p.visit({...tab(2),url:'https://fresh.example/'});assert.equal(outcome(p,2),'blocked');
  await p.visit({...tab(3),url:'https://old.example/'});assert.equal(outcome(p,3),'https://old.example/');
  assert.equal(p.requests.length,3,'committing the new list does not fetch it again');

  // Save & Close also waits for a successful empty response, then releases
  // the authorization by closing the actual tab.
  pending=editor.context.commitClassicOptions({...reload.options,sitesURL1:'https://lists.example/empty'},true);
  await new Promise(setImmediate);
  assert.equal(p.records.has(99),true);
  p.requests[3].reply('  ');await pending;
  assert.equal(p.api.repo.config().legacy.options.sitesURL1,'https://lists.example/empty');
  assert.equal(p.api.repo.config().legacy.options.sites1,'');
  await p.visit({...tab(4),url:'https://fresh.example/'});assert.equal(outcome(p,4),'https://fresh.example/');
  assert.equal(p.api.repo.revision(),base+2);
  assert.equal(p.records.has(99),false);
  assert.equal(p.api.repo.status(99).challenge.mode,mode);
});

for(const mode of ['password','code']) test(`authorized Classic ${mode} session can refresh an unchanged list without a second revision for identical contents`,async t=>{
  clock(t);
  const url='https://lists.example/saved',saved=profile({numSets:'1',sites1:'old.example',sitesURL1:url,times1:'0000-2400',
    oa:mode==='password'?'1':'2',password:'fixture-password'});
  const p=await launch(t,saved,[]);
  p.requests[0].reply('unattended.example');await p.flushHosted();
  assert.equal(p.api.repo.config().legacy.options.sites1,'old.example');
  const refresh=()=>p.send({type:'website-settings',op:'classic-save',base:p.api.repo.revision(),options:p.api.repo.config().legacy.options,refreshIds:[timerIds[0]]},'options.html');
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
    assert.equal((await p.readOptions()).sites1,'refreshed.example');
    await p.visit({...tab(i),url:'https://refreshed.example/'});assert.equal(outcome(p,i),'blocked');
  }
});

test('hosted list save rechecks authorization when the protected editor locks during fetch',async t=>{
  clock(t);
  const saved=profile({numSets:'1',sites1:'old.example',sitesURL1:'https://lists.example/a',oa:'1',password:'fixture-password'}),p=await launch(t,saved,[]);
  await p.send({type:'website-settings',op:'unlock',value:'fixture-password'},'website/settings.html');
  await assert.rejects(p.send({type:'website-settings',op:'classic-save',base:p.api.repo.revision(),options:{...await p.readOptions(),sitesURL1:'https://lists.example/protected'},allowLossy:true},'options.html',100),/Unlock website settings/);
  assert.equal(p.requests.length,1,'a locked editor cannot start a list fetch');
  const pending=p.classicSave({sitesURL1:'https://lists.example/protected'});
  const rejected=assert.rejects(pending,/Unlock website settings/);
  await new Promise(setImmediate);
  await p.send({type:'website-settings',op:'lock'},'website/settings.html');
  p.requests[1].reply('unauthorized.example');await rejected;
  assert.equal(p.api.repo.config().legacy.options.sitesURL1,'https://lists.example/a');
  assert.equal(p.api.repo.config().legacy.options.sites1,'old.example');
});

test('a newly hosted list replaces native-edited scope even when it matches the archived list',async t=>{
  clock(t);
  const saved=profile({numSets:'1',times1:'0000-2400'}),p=await launch(t,saved,[]);
  const draft=structuredClone(p.api.repo.config());
  const site=draft.sites.find(s=>draft.rules[0].members.includes(s.id));
  site.patterns=['native-edit.example'];
  await p.send({type:'website-settings',op:'commit',base:p.api.repo.revision(),draft},'website/settings.html');
  const pending=p.classicSave({sitesURL1:'https://lists.example/remote'});
  await new Promise(setImmediate);
  p.requests[0].reply('limits.example');await pending;
  assert.equal((await p.readOptions()).sitesURL1,'https://lists.example/remote');
  assert.equal((await p.readOptions()).sites1,'limits.example');
  await openArticle(p);assert.equal(outcome(p),'blocked');
  await p.visit({...tab(2),url:'https://native-edit.example/'});assert.equal(outcome(p,2),'https://native-edit.example/');
});

test('managed hosted scope refresh changes real blocking without revising authored settings, including offline restart',async t=>{
  const time=clock(t),url='https://administrator.example/managed-list',managed={sitesURL1:url};
  const saved=profile({sites1:'authored.example',times1:'0000-2400',sites2:'unrelated.example',disable2:true});
  let p=await launch(t,saved,[],{}, {time,managed});
  const authored=async(revision)=>{
    const state=await editorOp(p,'load');
    assert.equal(state.workspace.revision,revision);
    const backup=await editorOp(p,'export');
    for(const text of [JSON.stringify(state.workspace),backup]) {
      for(const policy of [url,'first-policy.example','second-policy.example'])assert.ok(!text.includes(policy),'administrator policy stays out of authored settings and History');
    }
  };
  const visit=async(id,host,expected)=>{
    const url=`https://${host}/`;
    await p.visit({...tab(id),url});assert.equal(outcome(p,id),expected?'blocked':url);
  };
  assert.equal(p.requests[0].url,url);
  p.requests[0].reply('first-policy.example');await p.flushHosted();
  await visit(1,'first-policy.example',true);await visit(2,'second-policy.example',false);
  await assertBudget(p,1,2100,1200);await authored(0);
  await p.classicSave({setName2:'Renamed unrelated restriction'});
  await authored(1);
  assert.equal((await p.readOptions()).setName2,'Renamed unrelated restriction');
  await assert.rejects(p.classicSave({sites1:'unauthorized.example'}),/managed|administrator/i);
  await authored(1);
  await p.persist();await p.api.live.stop();
  p=await launch(t,saved,[...p.records.values()],{}, {time,managed});
  await visit(3,'first-policy.example',true);await visit(4,'second-policy.example',false);
  p.requests[0].reply('second-policy.example');await p.flushHosted();
  assert.equal(outcome(p,4),'blocked','new managed snapshot covers an already-open document');
  await visit(5,'first-policy.example',false);await visit(6,'second-policy.example',true);
  await assertBudget(p,1,2100,1200);await authored(1);
  await p.persist();await p.api.live.stop();
  p=await launch(t,saved,[],{}, {time,managed});
  p.requests[0].reply('',503);await p.flushHosted();
  await visit(1,'first-policy.example',false);await visit(2,'second-policy.example',true);
  await assertBudget(p,1,2100,1200);await authored(1);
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
