import test from 'node:test';
import assert from 'node:assert/strict';
import {createEngine} from '../prototype/simulation.mjs';
import {windowState} from '../prototype/workspace.mjs';
import {createEnforcement} from '../website/enforcement.mjs';
import {migrateLegacy,validateConfig} from '../website/migration.mjs';
import {createRepository} from '../website/repository.mjs';

const time = text => new Date(`2026-12-07T${text}`).getTime();
const minute = 60_000;
const allDay = [{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}];
const site = id => ({id,name:id,basis:'open',patterns:[`${id}.example`],exceptions:[]});
const rule = (id,kind,details) => ({id,name:id,kind,enabled:true,members:[id],schedule:allDay,...details});
const config = (rules,protection={enabled:false,windows:[],surfaces:[]}) => ({sites:rules.map(r=>site(r.id)),rules,protection});
const open = (engine,id) => engine.apply({type:'open',site:id,tab:id,url:`https://${id}.example/`,focused:true});
const gateURL = 'moz-extension://test/website/gate.html';
function clockFixture(wall,urls,os='linux') {
  let monotonic = 0;
  const tabs = new Map(urls.map((url,index) => [index+1,{id:index+1,url,title:'Test page',windowId:1,active:index===0,audible:false,incognito:false,status:'complete',mutedInfo:{muted:false}}]));
  const handlers = new Set(), commits = new Set(), sessions = new Map();
  const browser = {
    runtime:{getURL:path=>`moz-extension://test/${path}`,getPlatformInfo:async()=>({os}),onMessage:{addListener:fn=>handlers.add(fn),removeListener:fn=>handlers.delete(fn)}},
    sessions:{
      async getTabValue(id,key){return structuredClone(sessions.get(id)?.get(key));},
      async setTabValue(id,key,value){
        if (!sessions.has(id)) sessions.set(id,new Map());
        sessions.get(id).set(key,structuredClone(value));
      },
      async removeTabValue(id,key){sessions.get(id)?.delete(key);},
    },
    webNavigation:{onCommitted:{addListener:fn=>commits.add(fn),removeListener:fn=>commits.delete(fn)}},
    tabs:{query:async()=>[...tabs.values()].map(t=>({...t})),update:async(id,change)=>{
      const next={...tabs.get(id),...change}; tabs.set(id,next);return {...next};
    },sendMessage:async()=>undefined,remove:async id=>tabs.delete(id)},
    windows:{getLastFocused:async()=>({id:1,focused:true})},
  };
  return {browser,tabs,options:{clock:()=>wall,monotonicClock:()=>monotonic,sleepCutoffMs:6*60*minute,tickMs:2**30,onError:error=>{throw error;}},
    step(delta,adjustment=0){monotonic+=delta;wall+=delta+adjustment;},
    navigate(id,url){
      tabs.get(id).url=url;
      for (const fn of commits) fn({tabId:id,frameId:0,url});
    },
    async gateAction(id,action){ const tab=tabs.get(id); return Promise.all([...handlers].map(fn=>fn({type:'website-gate',action},{tab,url:tab.url}))).then(replies=>replies.find(Boolean)); },
  };
}

test('a migrated Classic access-prevention window cannot permanently hide Protection itself',async()=>{
  const initial=migrateLegacy({numSets:'1',apt:'1000-1020'},{now:time('12:00')});
  const cfg=structuredClone(initial.config);
  cfg.protection={enabled:true,surfaces:['protection'],windows:[{days:[1],start:'10:00:30',end:'10:20'}]};
  assert.throws(()=>validateConfig(cfg),/Classic access prevention/);

  // Half a minute of actual overlap remains reachable; touching endpoints do not.
  cfg.protection.windows[0].end='10:20:30';
  assert.equal(validateConfig(cfg),cfg);
  cfg.protection.windows[0].end='10:19:30';
  cfg.protection.surfaces=['sites'];
  assert.equal(validateConfig(cfg),cfg);
  cfg.protection.surfaces=['protection'];

  // The Classic offset shifts *its* restricted hours, not the native window.
  cfg.legacy.options.clockOffset='60';
  assert.equal(validateConfig(cfg),cfg);
  cfg.protection.windows[0]={days:[1],start:'09:00:30',end:'09:20'};
  assert.throws(()=>validateConfig(cfg),/Classic access prevention/);
  cfg.legacy.options.apt='0030-0100';
  cfg.protection.windows[0]={days:[6],start:'23:30',end:'00:00'};
  assert.throws(()=>validateConfig(cfg),/Classic access prevention/);
  cfg.protection.windows[0].end='00:00:30';
  assert.equal(validateConfig(cfg),cfg);
  cfg.protection.windows[0]={days:[0],start:'00:30',end:'01:00'};
  cfg.legacy.options.apt='2330-2400';
  cfg.legacy.options.clockOffset='-60';
  assert.throws(()=>validateConfig(cfg),/Classic access prevention/);
  cfg.protection.windows[0].start='00:29:30';
  assert.equal(validateConfig(cfg),cfg);

  // The background transaction must reject a candidate before storage changes.
  const f=clockFixture(time('12:00'),[]), live=createEnforcement(f.browser,f.options);
  const saved={};
  const storage={get:async keys=>Object.fromEntries(keys.map(k=>[k,saved[k]])),set:async data=>Object.assign(saved,structuredClone(data))};
  const repo=createRepository({storage,live,clock:f.options.clock,initial:()=>initial});
  await repo.start();
  const draft=structuredClone(repo.config());
  draft.protection={enabled:true,surfaces:['protection'],windows:[{days:[1],start:'10:00',end:'10:20'}]};
  await assert.rejects(repo.commit({actor:1,base:0,draft}),/Classic access prevention/);
  assert.equal(repo.revision(),0);
  draft.protection.windows[0].end='10:21';
  await repo.commit({actor:1,base:0,draft});
  assert.equal(repo.revision(),1);
});

test('Settings and the Firefox management gate share exact second boundaries',async t=>{
  const protection={enabled:true,surfaces:['about:addons','protection'],windows:[{days:[1],start:'10:00:30',end:'10:20:30'}]};
  const f=clockFixture(time('10:00:29'),['about:addons']);
  const live=createEnforcement(f.browser,f.options);
  t.after(()=>live.stop());
  await live.configure(config([],protection));await live.start();
  const monday=24*3600;
  assert.equal(windowState(protection,monday+10*3600+29).open,false);
  assert.equal((await f.gateAction(1,'status')).nextTime,time('10:00:30'));
  f.step(1000);await live.flush();
  assert.equal(windowState(protection,monday+10*3600+30).open,true);
  assert.equal((await f.gateAction(1,'status')).state,'management-open');
  await f.gateAction(1,'reopen');
  assert.equal(f.tabs.get(1).url,'about:addons');
  f.step(20*minute-1000);await live.flush();
  assert.equal(f.tabs.get(1).url,'about:addons');
  f.step(1000);await live.flush();
  assert.equal(windowState(protection,monday+10*3600+20*60+30).open,false);
  assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#'));
});

test('live waits and rolling usage continue across a backwards wall correction and use the corrected schedule',async t=>{
  const cfg=config([
    rule('wait','entry',{seconds:60,autoStart:true,autoContinue:true,requireFocus:false}),
    rule('usage','budget',{method:'rolling',period:60,amount:10}),
    rule('schedule','block',{schedule:[{days:[1],start:'09:00',end:'10:00'}]}),
  ]);
  const f=clockFixture(time('10:05'),['https://wait.example/','https://usage.example/','https://schedule.example/']);
  const live=createEnforcement(f.browser,f.options); t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  assert.equal(live.snapshot().wait.waitSeconds,60);
  f.step(20_000);await live.flush();
  f.step(10_000,-60*minute);await live.flush();
  assert.equal(live.snapshot().wait.waitSeconds,30);
  assert.equal(live.snapshot().usage.budgets[0].spent,0.5);
  assert.equal(live.snapshot().schedule.state,'blocked');
  f.step(30_000);await live.flush();
  assert.equal(live.snapshot().wait.state,'allowed');
  assert.equal(f.tabs.get(1).url,'https://wait.example/');
  assert.equal(live.snapshot().usage.budgets[0].spent,1);
  const checkpoint=live.checkpoint();
  assert.equal(checkpoint.time,time('09:06'));
  assert.equal(checkpoint.elapsedTime,time('10:06'));
  await live.stop();

  // A restored background may begin with a wall clock earlier than its saved
  // checkpoint. Its rolling intervals still age in the elapsed coordinate.
  const restoredClock=clockFixture(time('08:06'),['https://usage.example/','https://wait.example/']);
  const restored=createEnforcement(restoredClock.browser,restoredClock.options);t.after(()=>restored.stop());
  await restored.configure(cfg,{checkpoint});await restored.start();
  restoredClock.step(30_000);await restored.flush();
  assert.equal(restored.snapshot().usage.budgets[0].spent,1.5);
  assert.equal(restored.snapshot().wait.waitSeconds,30);
  assert.deepEqual(restored.checkpoint().budgets.usage.history,[[time('10:05'),time('10:06:30')]]);
  restoredClock.step(30_000);await restored.flush();
  assert.equal(restored.snapshot().wait.state,'allowed');
  assert.equal(restored.snapshot().usage.budgets[0].spent,2);
});

test('restoring at an earlier wall time cannot grant the same fixed reset or scheduled credit twice',()=>{
  const cfg=config([
    rule('fixed','budget',{method:'fixed',period:60,amount:2}),
    rule('grant','budget',{method:'scheduled',amount:2,grants:[{days:[1],time:'10:00',amount:1},{days:[1],time:'11:00',amount:1}]}),
  ]);
  let engine=createEngine(cfg,{start:time('09:59')});
  engine.advanceTo(time('10:00'));open(engine,'fixed');open(engine,'grant');
  engine.advanceTo(time('10:00:30'));
  const checkpoint=engine.checkpoint();
  // The installed checkpoint format predating the two-clock ledger has no
  // separate clock fields. Restoring one still must not repeat its grants.
  delete checkpoint.elapsedTime;
  delete checkpoint.civilHighWater;
  engine=createEngine(cfg,{start:time('09:59:30'),checkpoint});
  open(engine,'fixed');open(engine,'grant');
  engine.advanceTo(time('10:00'));
  const snap=engine.snapshot();
  assert.equal(snap.fixed.budgets[0].balance,1);
  assert.equal(snap.grant.budgets[0].balance,0);
  assert.equal(snap.grant.nextTime,time('11:00'));
  assert.equal(snap.fixed.budgets[0].nextTime,time('11:00'));
  engine.advanceTo(time('11:00'),{idle:true});
  assert.equal(engine.snapshot().grant.budgets[0].balance,1);
  assert.equal(engine.snapshot().fixed.budgets[0].balance,2);
});

test('elapsed rolling releases and first-use expiry keep their timing after clock correction and restart',()=>{
  const cfg=config([
    rule('anchored','budget',{method:'anchored',period:2,amount:2}),
    rule('rolling','budget',{method:'rolling',period:2,amount:2}),
  ]);
  let engine=createEngine(cfg,{start:time('10:00')});
  for(const id of ['anchored','rolling']) open(engine,id);
  engine.advanceTo(time('10:00:30'));
  for(const id of ['anchored','rolling']) engine.apply({type:'close',site:id,tab:id});
  engine.advanceTo(time('09:00'),{elapsed:10_000});
  engine=createEngine(cfg,{start:time('08:00'),checkpoint:engine.checkpoint()});
  engine.advanceTo(time('08:01:19'));
  assert.equal(engine.snapshot().anchored.budgets[0].balance,1.5);
  assert.equal(engine.snapshot().rolling.budgets[0].balance,1.5);
  engine.advanceTo(time('08:01:20'));
  assert.equal(engine.snapshot().anchored.budgets[0].balance,2);
  engine.advanceTo(time('08:01:50'));
  assert.equal(engine.snapshot().rolling.budgets[0].balance,2);
});

test('saved scan and persistence intervals do not postpone a known deadline or an explicit command',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const cfg=config([rule('usage','budget',{method:'fixed',period:60,amount:3/60})]);
  cfg.classicGeneral={processTabsSecs:'5',saveSecs:'7'};
  const f=clockFixture(time('10:00'),['https://usage.example/']);
  const query=f.browser.tabs.query, writes=[];
  let scans=0;
  f.browser.tabs.query=async()=>{scans++;return query();};
  const live=createEnforcement(f.browser,{...f.options,tickMs:1000,persist:cp=>writes.push(cp)});
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const initialScans=scans,initialWrites=writes.length;
  async function tick(seconds) {
    for(let i=0;i<seconds;i++) {f.step(1000);t.mock.timers.tick(1000);await new Promise(setImmediate);}
  }
  await tick(4);
  // Gate proof hashing is asynchronous. Wait for the actual tab update
  // without advancing the fake clock to the five-second discovery scan.
  await t.waitFor(()=>assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#'),'expected a gate before the next discovery scan'));
  assert.equal(scans,initialScans);assert.equal(writes.length,initialWrites);
  await tick(1);assert.equal(scans,initialScans+1);
  await tick(2);assert.equal(writes.length,initialWrites+1);
  await live.restartStatistics(['usage']);
  assert.equal(writes.length,initialWrites+2);assert.equal(writes.at(-1).statistics.usage.total,0);
  await live.configure({...cfg,classicGeneral:{processTabsSecs:'2',saveSecs:'3'}});
  const before=scans;await tick(3);
  assert.ok(scans>before);assert.equal(writes.length,initialWrites+3);
});

test('a one-second heartbeat delivers the pending gate when an inactive-earned allowance exhausts halfway through',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const cfg=config([rule('usage','budget',{method:'regen',amount:1,earn:1,away:1,awayBasis:'inactive'})]);
  const original='https://usage.example/';
  const f=clockFixture(time('10:00'),[original]);
  const live=createEnforcement(f.browser,{...f.options,tickMs:1000});
  t.after(()=>live.stop());
  await live.configure(cfg,{seeds:{usage:{balance:0.5/60}}});
  await live.start();
  assert.equal(f.tabs.get(1).url,original);
  f.step(1000);
  t.mock.timers.tick(1000);
  await t.waitFor(()=>assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#')));
  assert.equal((await f.gateAction(1,'status'))?.state,'blocked');
  assert.equal(live.snapshot().usage.budgets[0].balance,0);
});

for (const pause of [false,true]) test(`a slow tab scan counts audible time${pause?' but not a real sleep':''}`,async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const cfg=config([rule('usage','budget',{method:'fixed',period:60,amount:10})]);
  cfg.sites[0].basis='audio';
  const f=clockFixture(time('10:00'),['https://usage.example/']);
  f.tabs.get(1).audible=true;
  const live=createEnforcement(f.browser,{...f.options,sleepCutoffMs:5000,tickMs:1000});
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const query=f.browser.tabs.query;
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  f.browser.tabs.query=async()=>{
    entered.resolve();
    await release.promise;
    return query();
  };
  const scanning=live.flush();
  await entered.promise;
  for (let i=0;i<8;i++) {
    f.step(pause && i===3?60_000:1000);
    t.mock.timers.tick(1000);
  }
  release.resolve();
  await scanning;
  assert.equal(live.checkpoint().budgets.usage.spent,(pause?7:8)*1000);
});

test('an observed audible tab is physically blocked at its deadline before a stalled discovery returns',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const cfg=config([rule('usage','budget',{method:'fixed',period:60,amount:2/60})]);
  cfg.sites[0].basis='audio';
  const f=clockFixture(time('10:00'),['https://usage.example/']);
  f.tabs.get(1).audible=true;
  const paused=[];
  f.browser.tabs.sendMessage=async(id,message)=>{
    if (message.type==='website-pause-media') paused.push(id);
  };
  const live=createEnforcement(f.browser,{...f.options,sleepCutoffMs:5000,tickMs:1000});
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const query=f.browser.tabs.query;
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let first=true;
  f.browser.tabs.query=async()=>{
    const snapshot=await query();
    if (first) { first=false; entered.resolve(); await release.promise; }
    return snapshot;
  };
  const scanning=live.flush();
  await entered.promise;
  try {
    for (let i=0;i<8;i++) {
      f.step(1000);
      t.mock.timers.tick(1000);
      await new Promise(setImmediate);
    }
    await t.waitFor(()=>assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#'),'the stalled scan must not hold up the gate'));
    assert.deepEqual(paused,[1]);
    assert.equal(live.checkpoint().budgets.usage.spent,2000);
  } finally { release.resolve(); }
  await scanning;
  assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#'),'stale tab snapshot cannot undo the physical gate');
});

test('slow scans charge heartbeats on the correct side of a tab navigating away',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const cfg=config([rule('usage','budget',{method:'fixed',period:60,amount:10})]);
  const f=clockFixture(time('10:00'),['https://usage.example/']);
  const live=createEnforcement(f.browser,{...f.options,sleepCutoffMs:5000,tickMs:1000});
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const query=f.browser.tabs.query;
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  f.browser.tabs.query=async()=>{
    const snapshot=await query();
    entered.resolve();
    await release.promise;
    return snapshot;
  };
  const scanning=live.flush();
  await entered.promise;
  for (let i=0;i<9;i++) {
    f.step(1000);
    t.mock.timers.tick(1000);
    if (i===5) f.navigate(1,'https://elsewhere.example/');
  }
  release.resolve();
  await scanning;
  await live.flush();
  assert.equal(live.checkpoint().budgets.usage.spent,6000);
});

test('sleep with a paused monotonic clock expires rolling usage and cancels a focused wait',async t=>{
  const cfg=config([
    rule('wait','entry',{seconds:60,requireFocus:true,autoStart:false,autoContinue:true}),
    rule('usage','budget',{method:'rolling',period:2,amount:1}),
  ]);
  const f=clockFixture(time('10:00'),['https://wait.example/','https://usage.example/']);
  const live=createEnforcement(f.browser,{...f.options,sleepCutoffMs:5000});
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  assert.equal((await f.gateAction(1,'start')).state,'waiting');
  f.step(1000);await live.flush();
  assert.equal(live.snapshot().wait.waitSeconds,59);
  assert.equal(live.snapshot().usage.budgets[0].spent,1/60);

  // On a platform where performance.now pauses during sleep, the first
  // post-wake heartbeat may report only one second of monotonic progress.
  f.step(1000,60*minute);await live.flush();
  const info=await f.gateAction(1,'status');
  assert.equal(info.state,'click');
  assert.equal(info.waitSeconds,60);
  assert.equal(live.snapshot().usage.budgets[0].balance,1);
  assert.equal(live.snapshot().usage.countedMinutes,1/60,'sleep is not attributed to the open page');
  assert.equal(live.checkpoint().budgets.usage.history.length,0);

  // Live accounting resumes without charging the missing gap.
  f.step(1000);await live.flush();
  assert.equal(live.snapshot().usage.budgets[0].spent,1/60);
  assert.equal(live.snapshot().usage.countedMinutes,2/60);
});

test('Windows uses monotonic elapsed time for a large forward wall correction, but still detects sleep',async t=>{
  const cfg=config([
    rule('wait','entry',{seconds:60,requireFocus:true,autoStart:false,autoContinue:true}),
    rule('usage','budget',{method:'rolling',period:2,amount:1}),
    rule('schedule','block',{schedule:[{days:[1],start:'11:00',end:'12:00'}]}),
  ]);
  const f=clockFixture(time('10:00'),['https://wait.example/','https://usage.example/','https://schedule.example/'],'win');
  const live=createEnforcement(f.browser,{...f.options,sleepCutoffMs:5000});
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  await f.gateAction(1,'start');
  f.step(1000);await live.flush();
  f.step(1000,60*minute);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,58);
  assert.equal(live.snapshot().usage.budgets[0].spent,2/60);
  assert.equal(live.snapshot().schedule.state,'blocked','civil schedules still use the corrected clock');
  assert.equal(live.checkpoint().elapsedTime,time('10:00:02'));

  f.step(60*minute);await live.flush();
  assert.equal((await f.gateAction(1,'status')).state,'click','Windows monotonic sleep cancels the focused wait');
  assert.equal(live.snapshot().usage.budgets[0].spent,0);
  assert.equal(live.snapshot().usage.countedMinutes,2/60);
});

test('small forward and backward clock corrections retain elapsed usage and correct civil schedules',async t=>{
  const cfg=config([
    rule('wait','entry',{seconds:60,autoStart:true,autoContinue:true,requireFocus:true}),
    rule('usage','budget',{method:'rolling',period:2,amount:1}),
    rule('schedule','block',{schedule:[{days:[1],start:'10:00:03',end:'11:00'}]}),
  ]);
  const f=clockFixture(time('10:00'),['https://wait.example/','https://usage.example/','https://schedule.example/']);
  const live=createEnforcement(f.browser,{...f.options,sleepCutoffMs:5000});
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  f.step(1000,3000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,59);
  assert.equal(live.snapshot().usage.budgets[0].spent,1/60);
  assert.equal(live.snapshot().schedule.state,'blocked');
  f.step(1000,-3000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,58);
  assert.equal(live.snapshot().usage.budgets[0].spent,2/60);
  assert.equal(live.snapshot().schedule.state,'allowed');
});

function overlapConfig(rules) {
  const cfg=config(rules);
  for (const site of cfg.sites) site.patterns=['shared.example'];
  return cfg;
}
const sharedURL='https://shared.example/';
const band=(start,end)=>({days:[0,1,2,3,4,5,6],start,end});

test('common gate opening considers replenishment and a website that is not yet blocking',async t=>{
  const cfg=overlapConfig([
    rule('first','block',{schedule:[band('09:00','10:00'),band('10:15','11:00')]}),
    rule('second','budget',{method:'fixed',period:60,offset:30,amount:1}),
    rule('later','block',{schedule:[band('10:45','11:30')]}),
  ]);
  const f=clockFixture(time('09:30'),[sharedURL]),live=createEnforcement(f.browser,f.options);
  t.after(()=>live.stop());
  await live.configure(cfg,{seeds:{second:{spent:1}}});await live.start();
  assert.equal(live.snapshot().later.state,'allowed');
  const initial=await f.gateAction(1,'status');
  assert.equal(initial.nextTime,time('11:30'));
  assert.equal(initial.nextTimeIsLowerBound,false);
  f.step(120*minute-1000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).state,'blocked');
  f.step(1000);await live.flush();
  assert.equal(f.tabs.get(1).url,sharedURL);
});

for (const sameSite of [false,true]) test(`a common hard-block opening is a lower bound with a pending ${sameSite?'same-site':'overlapping'} entry wait`,async t=>{
  const cfg=overlapConfig([
    rule('block','block',{schedule:[band('09:00','10:00')]}),
    rule('entry','entry',{seconds:60,autoStart:false,autoContinue:true}),
  ]);
  if (sameSite) cfg.rules[1].members=['block'];
  const f=clockFixture(time('09:30'),[sharedURL]),live=createEnforcement(f.browser,f.options);
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const blocked=await f.gateAction(1,'start');
  assert.equal(blocked.state,'blocked');
  assert.equal(blocked.nextTime,time('10:00'));
  assert.equal(blocked.nextTimeIsLowerBound,true);
  f.step(30*minute);await live.flush();
  const click=await f.gateAction(1,'status');
  assert.equal(click.state,'click');
  assert.equal(click.waitSeconds,60);
  await f.gateAction(1,'start');
  f.step(59_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,1);
  f.step(1000);await live.flush();
  assert.equal(f.tabs.get(1).url,sharedURL);
});

test('an overlapping future cosmetic filter does not delay document return after a hard block',async t=>{
  const cfg=overlapConfig([
    rule('hard','block',{schedule:[band('09:00','10:00')]}),
    rule('cosmetic','block',{schedule:[band('09:45','11:00')]}),
  ]);
  Object.assign(cfg.sites[1],{blockAction:'filter',filter:'grayscale'});
  const f=clockFixture(time('09:30'),[sharedURL]);
  const filters=[];
  f.browser.tabs.sendMessage=async(_id,message)=>{
    if(message.type==='website-filter' && message.filter){filters.push(message.filter);return {accepted:true};}
  };
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const info=await f.gateAction(1,'status');
  assert.equal(info.nextTime,time('10:00'));
  assert.equal(info.nextTimeIsLowerBound,true,'the future filter may require a fallback gate until its capability is tested');
  f.step(30*minute);await live.flush();
  assert.equal(f.tabs.get(1).url,sharedURL);
  assert.equal(live.snapshot().cosmetic.state,'blocked');
  assert.deepEqual(filters,['grayscale']);
});

test('the installed gate forecasts the higher Advanced filter taking over a later all-day block',async t=>{
  const cfg={sites:[],rules:[],legacy:{sets:[1,2],options:{numSets:'2',
    sites1:'share.example',sites2:'share.example',days1:Array(7).fill(true),days2:Array(7).fill(true),
    activeBlock1:true,activeBlock2:true,applyFilter1:true,filterName1:'grayscale',
    times1:'1430-1500',times2:'0000-2400'}}};
  const url='https://share.example/article',f=clockFixture(time('14:20'),[url]), filters=[];
  f.browser.tabs.sendMessage=async(_id,msg)=>{
    if (msg.type==='website-filter' && msg.filter) {filters.push(msg.filter);return {accepted:true};}
  };
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const gate=await f.gateAction(1,'status');
  assert.equal(gate.state,'blocked');
  assert.equal(gate.nextTime,time('14:30'));
  assert.equal(gate.nextTimeIsLowerBound,true);
  f.step(10*minute);await live.flush();
  assert.equal(f.tabs.get(1).url,url);
  assert.deepEqual(filters,['grayscale']);
});

test('an unavailable filter that has fallen back to a navigation gate remains in the common-opening forecast',async t=>{
  const cfg=overlapConfig([
    rule('hard','block',{schedule:[band('09:15','10:00')]}),
    rule('cosmetic','block',{schedule:[band('09:00','11:00')]}),
  ]);
  cfg.sites[1].blockAction='filter';
  // One document cannot receive the filter while the other can. Forecasts
  // must distinguish the physical fallback gate from a cosmetic response.
  const f=clockFixture(time('09:05'),[sharedURL,sharedURL]);
  f.browser.tabs.sendMessage=async(id,message)=>id===2 && message.type==='website-filter'?{accepted:true}:undefined;
  let live=createEnforcement(f.browser,f.options);
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  assert.equal((await f.gateAction(1,'status')).nextTime,time('11:00'));
  assert.equal(f.tabs.get(2).url,sharedURL);
  const gate=f.tabs.get(1).url, checkpoint=live.checkpoint();
  await live.stop();
  live=createEnforcement(f.browser,f.options);
  await live.configure(cfg,{checkpoint});await live.start();
  assert.equal(f.tabs.get(1).url,gate,'a restored fallback gate does not reopen an unfilterable page');
  assert.equal((await f.gateAction(1,'status')).nextTime,time('11:00'));
  f.step(10*minute);await live.flush();
  assert.equal((await f.gateAction(1,'status')).nextTime,time('11:00'));
  assert.equal((await f.gateAction(2,'status')).nextTime,time('10:00'));
  const knownFailure=await f.gateAction(1,'status'), knownSupport=await f.gateAction(2,'status');
  assert.deepEqual(knownFailure.bindings.map(binding=>[binding.id,binding.filterFallback]),[['hard',undefined],['cosmetic','blur']]);
  assert.deepEqual(knownFailure.filterBindings,[]);
  assert.equal(knownFailure.nextTimeIsLowerBound,false);
  assert.deepEqual(knownSupport.bindings.map(binding=>binding.id),['hard']);
  assert.deepEqual(knownSupport.filterBindings.map(binding=>[binding.id,binding.nextTime]),[['cosmetic',time('11:00')]]);
  assert.equal(knownSupport.nextTimeIsLowerBound,true,'the returned document must confirm filter support again');
  f.step(45*minute);await live.flush();
  assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#'));
  assert.equal(f.tabs.get(2).url,sharedURL);
  f.step(60*minute);await live.flush();
  assert.equal(f.tabs.get(1).url,sharedURL);
});

test('a navigation-only filter renews across two bands when its minimum bridges their gap',async t=>{
  const cfg=overlapConfig([rule('hard','block',{schedule:[band('14:02','14:13')]})]);
  cfg.legacy={sets:[1],options:{numSets:'1',sites1:'shared.example',days1:Array(7).fill(true),
    activeBlock1:false,applyFilter1:true,waitSecs1:'10',minBlock1:'5',times1:'1400-1406,1407-1412'}};
  const f=clockFixture(time('13:59'),['https://away.example/','https://away.example/']);
  f.browser.tabs.sendMessage=async(id,message)=>id===2 && message.type==='website-filter'?{accepted:true}:undefined;
  const live=createEnforcement(f.browser,f.options);
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();

  f.step(minute);
  f.navigate(1,sharedURL);
  f.navigate(2,sharedURL);
  await live.flush();
  assert.equal(f.tabs.get(1).url,sharedURL,'the initial post-load grace has not elapsed');
  f.step(10_000);await live.flush();
  assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#'));
  assert.equal(f.tabs.get(2).url,sharedURL);
  const release=time('14:15:10');
  assert.equal((await f.gateAction(1,'status')).nextTime,release,'the initial forecast spans both bands');

  f.step(110_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).nextTime,release);
  const supported=await f.gateAction(2,'status');
  assert.equal(supported.nextTime,time('14:13'));
  assert.equal(supported.filterMayDelayAccess,true);
  f.step(11*minute);await live.flush();
  assert.equal(f.tabs.get(2).url,sharedURL);
  assert.equal((await f.gateAction(1,'status')).nextTime,release,'the second band has renewed the same obligation');
  f.step(129_000);await live.flush();
  assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#'));
  f.step(1000);await live.flush();
  assert.equal(f.tabs.get(1).url,sharedURL);
});

test('a running Advanced wait can hand ownership to a filter before the native gate opens',async t=>{
  const cfg=overlapConfig([rule('hard','block',{schedule:[band('14:00','14:07')]})]);
  cfg.legacy={sets:[1,2],options:{numSets:'2',sites1:'shared.example',sites2:'shared.example',
    days1:Array(7).fill(true),days2:Array(7).fill(true),activeBlock1:true,activeBlock2:true,
    times1:'1400-1405',blockURL1:'delayed.html?$S&$U',delaySecs1:'60',delayCancel1:false,delayAutoLoad1:true,
    times2:'1400-1406',applyFilter2:true,minBlock2:'5'}};
  const f=clockFixture(time('14:00'),[sharedURL]), live=createEnforcement(f.browser,f.options);
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  await live.flush();
  const initial=await f.gateAction(1,'status');
  assert.equal(initial.nextTime,time('14:07'));
  assert.equal(initial.filterMayDelayAccess,false,'the filter minimum expires at 14:06, not 14:10');
  f.step(minute);await live.flush();
  const filter=Object.values(live.snapshot()).find(view=>view.blockAction==='filter');
  assert.equal(filter.minBlockUntil,time('14:06'));
  f.step(6*minute);await live.flush();
  assert.equal(f.tabs.get(1).url,sharedURL);
});

for (const lateTab of [false,true]) test(`an automatic wait ${lateTab?'pauses for a newly opened matching tab':'starts only after every matching tab is gated'}`,async t=>{
  const cfg=overlapConfig([
    rule('wait','entry',{seconds:60,autoStart:true,autoContinue:true}),
    rule('keyword','block'),
  ]);
  Object.assign(cfg.sites[1],{keywords:['forbidden'],keywordScope:'text'});
  const f=clockFixture(time('09:30'),lateTab?[sharedURL]:[sharedURL,sharedURL]);
  const loadingTab={...f.tabs.get(1),id:2,active:false,status:'loading'};
  if(!lateTab) f.tabs.set(2,loadingTab);
  f.browser.tabs.sendMessage=async(id,message)=>{
    const raw=f.tabs.get(id);
    if(message.type==='website-page-info') return {url:raw.url,documentId:String(id),referrer:'',
      ...(raw.status==='complete'?{title:raw.title,text:'Ordinary article'}:{})};
  };
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#'));
  if(lateTab){
    f.step(10_000);await live.flush();
    f.tabs.set(2,loadingTab);await live.flush();
  }
  const remaining=lateTab?50:60;
  assert.equal(f.tabs.get(2).url,sharedURL);
  assert.equal(live.snapshot().wait.waitSeconds,remaining);
  f.step(120_000);await live.flush();
  assert.equal(f.tabs.get(2).url,sharedURL,'body evidence is still being collected');
  assert.equal(live.snapshot().wait.waitSeconds,remaining,'visible access is not credited as waiting');
  f.tabs.get(2).status='complete';await live.flush();
  assert.ok(f.tabs.get(2).url.startsWith(gateURL+'#'));
  assert.equal((await f.gateAction(1,'status')).waitSeconds,remaining);
  f.step(remaining*1000-1000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,1);
  f.step(1000);await live.flush();
  assert.equal(f.tabs.get(1).url,sharedURL);
  assert.equal(f.tabs.get(2).url,sharedURL);
});

for (const legacyEntry of [false,true]) test(`${legacyEntry?'converted Classic':'native'} automatic waits cannot count an unfinished gate navigation`,async t=>{
  const cfg=config([rule('wait','entry',{legacyEntry,seconds:60,autoStart:true,autoContinue:true})]);
  const target='https://wait.example/';
  const f=clockFixture(time('09:30'),[target]);
  const update=f.browser.tabs.update;
  f.browser.tabs.update=async(id,patch)=>{
    // The browser only interrupts access once tabs.update succeeds. The
    // event that requested it can have a much earlier timestamp.
    if(patch.url?.startsWith(gateURL+'#')) f.step(120_000);
    return update(id,patch);
  };
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#'));
  const info=await f.gateAction(1,'status');
  assert.equal(info.state,'waiting');
  assert.equal(info.waitSeconds,60);
  f.step(59_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,1);
  f.step(1000);await live.flush();
  assert.equal(f.tabs.get(1).url,target);
});

test('the gate reports unknown access if the combined schedules have no common opening',async t=>{
  const cfg=overlapConfig([
    rule('morning','block',{schedule:[band('00:00','12:00')]}),
    rule('afternoon','block',{schedule:[band('12:00','24:00')]}),
  ]);
  const f=clockFixture(time('09:30'),[sharedURL]),live=createEnforcement(f.browser,f.options);
  t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const info=await f.gateAction(1,'status');
  assert.equal(info.nextTime,null);
  assert.equal(info.bindings[0].nextTime,time('12:00'),'individual openings remain available');
});

test('a blocked page earns time but waits for the overlapping schedule and Continue before returning',async t=>{
  const cfg=overlapConfig([
    rule('schedule','block',{schedule:[band('09:00','10:00')]}),
    rule('budget','budget',{method:'regen',amount:1,earn:1,away:2,awayBasis:'left'}),
  ]);
  const f=clockFixture(time('09:30'),[sharedURL]),live=createEnforcement(f.browser,f.options);
  t.after(()=>live.stop());
  await live.configure(cfg,{seeds:{budget:{spent:1}}});await live.start();
  const info=await f.gateAction(1,'status');
  assert.equal(info.nextTime,time('10:00'));
  assert.equal(info.bindings.find(b=>b.id==='schedule').nextTime,time('10:00'));
  assert.equal(info.bindings.find(b=>b.id==='budget').nextTime,time('09:30:02'));
  f.step(minute);
  const blocked=await f.gateAction(1,'continue');
  assert.equal(blocked.state,'blocked');
  assert.equal(blocked.budgets[0].balance,0.5);
  assert.deepEqual(blocked.bindings.map(b=>b.id),['schedule']);
  f.step(29*minute);await live.flush();
  const ready=await f.gateAction(1,'status');
  assert.equal(ready.state,'continue');
  assert.equal(ready.budgets[0].balance,1);
  await f.gateAction(1,'continue');
  assert.equal(f.tabs.get(1).url,sharedURL);
});

for (const method of ['break','regen']) test(`${method} recovery survives a background restart without spending the restored allowance`,async t=>{
  const cfg=config([rule('reading','budget',{method,amount:30,earn:1,away:2,minBreak:10,awayBasis:'left',recoveryStart:'delayed'})]);
  const original='https://reading.example/';
  const f=clockFixture(time('09:30'),[original]);
  let live=createEnforcement(f.browser,f.options);
  t.after(()=>live.stop());
  await live.configure(cfg,{seeds:{reading:{spent:30}}});await live.start();
  f.step(5*minute);
  const halfway=await f.gateAction(1,'status');
  assert.equal(halfway.budgets[0].recovery.elapsedSeconds,300);
  assert.equal(halfway.budgets[0].balance,0);
  f.step(5*minute);
  const threshold=await f.gateAction(1,'status');
  assert.equal(threshold.budgets[0].balance,method==='break'?30:0);
  assert.equal(threshold.state,method==='break'?'continue':'blocked');
  f.step(2*minute);await live.flush();
  assert.equal((await f.gateAction(1,'status')).state,'continue');
  const checkpoint=live.checkpoint();await live.stop();
  live=createEnforcement(f.browser,f.options);
  await live.configure(cfg,{checkpoint});await live.start();
  f.step(2*minute);await live.flush();
  const restored=await f.gateAction(1,'status');
  assert.equal(restored.state,'continue');
  assert.equal(restored.budgets[0].balance,method==='break'?30:2);
  await f.gateAction(1,'continue');
  assert.equal(f.tabs.get(1).url,original);
});

for (const returning of [true,false]) test(`discard action skips a ${returning?'returning':'empty'} rolling allowance and exhausts the fixed allowance`,async t=>{
  const cfg=overlapConfig([
    rule('rolling','budget',{method:'rolling',period:2,amount:1}),
    rule('fixed','budget',{method:'fixed',period:60,amount:5}),
  ]);
  const f=clockFixture(time('10:00'),[sharedURL]),live=createEnforcement(f.browser,f.options);
  t.after(()=>live.stop());
  const history=returning?{start:time('09:58'),end:time('09:59')}:{start:time('09:59'),end:time('10:00')};
  await live.configure(cfg,{seeds:{rolling:{spent:1,history:[history]}}});await live.start();
  assert.equal(live.snapshot().rolling.state,returning?'allowed':'blocked');
  assert.equal(live.snapshot().rolling.budgets[0].balance,0);
  assert.equal(await live.allowance(1,'discard-time'),true);
  assert.equal(live.checkpoint().budgets.fixed.balance,0);
  assert.deepEqual(live.checkpoint().budgets.rolling.discarded,[]);
  assert.equal((await f.gateAction(1,'status')).state,'blocked');
  assert.equal(await live.allowance(1,'discard-time'),false,'no positive allowance remains to discard');
});

for (const lateMatches of [true,false]) test(`a body-dependent shared wait pauses for a fresh unresolved article until ${lateMatches?'it is gated':'its non-match is established'}`,async t=>{
  const cfg=config([rule('wait','entry',{seconds:60,autoStart:true,autoContinue:true})]);
  Object.assign(cfg.sites[0],{keywords:['matchphrase'],keywordScope:'text'});
  const original='https://wait.example/one', late='https://wait.example/two';
  const f=clockFixture(time('09:30'),[original]), template={...f.tabs.get(1)};
  f.browser.tabs.sendMessage=async(id,message)=>{
    const raw=f.tabs.get(id);
    if (message.type==='website-page-info' && raw.status==='complete') return {url:raw.url,documentId:String(id),title:'Article',text:id===2&&!lateMatches?'Unrelated topic':'matchphrase',referrer:''};
  };
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  assert.ok(f.tabs.get(1).url.startsWith(gateURL+'#'));
  f.step(10_000);await live.flush();
  f.tabs.set(3,{...template,id:3,url:'https://unrelated.example/',active:false,status:'loading'});
  await live.flush();
  f.step(10_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,40,'an unrelated loading tab does not pause the timer');
  f.tabs.set(2,{...template,id:2,url:late,active:false,status:'loading'});
  await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitReady,false);
  f.step(120_000);await live.flush();
  const paused=await f.gateAction(1,'status');
  assert.equal(paused.state,'waiting');
  assert.equal(paused.waitSeconds,40);
  assert.equal(f.tabs.get(2).url,late);
  f.tabs.get(2).status='complete';await live.flush();
  assert.equal(f.tabs.get(2).url.startsWith(gateURL+'#'),lateMatches);
  assert.equal((await f.gateAction(1,'status')).waitReady,true);
  f.step(39_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,1);
  f.step(1000);await live.flush();
  assert.equal(f.tabs.get(1).url,original);
  assert.equal(f.tabs.get(2).url,late);
});

for (const discarded of [true,false]) test(`a ${discarded?'discarded':'completed, unreadable'} candidate cannot hold a shared wait indefinitely`,async t=>{
  const cfg=config([rule('wait','entry',{seconds:60,autoStart:true,autoContinue:true})]);
  Object.assign(cfg.sites[0],{keywords:['matchphrase'],keywordScope:'text'});
  const original='https://wait.example/one', unavailable=discarded?'https://wait.example/two':'https://wait.example/lb-custom';
  const f=clockFixture(time('09:30'),[original,unavailable]);
  Object.assign(f.tabs.get(2),{status:'loading',discarded});
  f.browser.tabs.sendMessage=async(id,message)=>{
    const raw=f.tabs.get(id);
    if (message.type==='website-page-info') {
      if (id===2) throw Error('Receiving end does not exist.');
      return {url:raw.url,documentId:String(id),title:'Article',text:'matchphrase',referrer:''};
    }
  };
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  if (!discarded) {
    assert.equal((await f.gateAction(1,'status')).waitReady,false);
    f.step(120_000);await live.flush();
    assert.equal((await f.gateAction(1,'status')).waitSeconds,60);
    f.tabs.get(2).status='complete';await live.flush();
  }
  assert.equal((await f.gateAction(1,'status')).waitReady,true);
  f.step(59_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,1);
  f.step(1000);await live.flush();
  assert.equal(f.tabs.get(1).url,original);
  assert.equal(f.tabs.get(2).url,unavailable);
});

for (const automatic of [false,true]) test(`a ${automatic?'automatic':'manual'} shared wait cannot start before a fresh article's body is resolved`,async t=>{
  const cfg=config([rule('wait','entry',{seconds:60,autoStart:automatic,autoContinue:true})]);
  Object.assign(cfg.sites[0],{keywords:['matchphrase'],keywordScope:'text'});
  const original='https://wait.example/one', late='https://wait.example/two';
  const f=clockFixture(time('09:30'),[original,late]);
  f.tabs.get(2).status='loading';
  f.browser.tabs.sendMessage=async(id,message)=>{
    const raw=f.tabs.get(id);
    if (message.type==='website-page-info'&&raw.status==='complete') return {url:raw.url,documentId:String(id),title:'Article',text:'matchphrase',referrer:''};
  };
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const initial=await f.gateAction(1,'status');
  assert.equal(initial.state,'click');
  assert.equal(initial.waitReady,false);
  assert.equal(initial.autoStart,automatic);
  if (!automatic) {
    const requested=await f.gateAction(1,'start');
    assert.equal(requested.state,'click');
    assert.equal(requested.startRequested,true,'a Start action concurrent with a loading observation is retained');
  }
  f.step(120_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,60);
  f.tabs.get(2).status='complete';await live.flush();
  assert.ok(f.tabs.get(2).url.startsWith(gateURL+'#'));
  assert.equal((await f.gateAction(1,'status')).state,'waiting');
  f.step(59_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,1);
  f.step(1000);await live.flush();
  assert.equal(f.tabs.get(1).url,original);
  assert.equal(f.tabs.get(2).url,late);
});

for (const lateMatches of [true,false]) test(`a Reader shell finishing before its article title does not release a shared wait until ${lateMatches?'the article is gated':'its non-match arrives'}`,async t=>{
  const cfg=config([rule('wait','entry',{seconds:60,autoStart:true,autoContinue:true})]);
  Object.assign(cfg.sites[0],{keywords:['matchphrase'],keywordScope:'title'});
  const original='https://wait.example/one', reader='about:reader?url='+encodeURIComponent('https://wait.example/two');
  const f=clockFixture(time('09:30'),[original]), template={...f.tabs.get(1)};
  f.browser.tabs.sendMessage=async(id,message)=>{
    const raw=f.tabs.get(id);
    if (message.type==='website-page-info'&&raw.status==='complete') return {url:raw.url,documentId:String(id),title:'matchphrase',referrer:''};
  };
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  f.step(10_000);await live.flush();
  f.tabs.set(2,{...template,id:2,url:reader,title:'New Tab',active:false,status:'loading'});
  await live.flush();
  f.step(60_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,50);
  assert.equal(f.tabs.get(2).url,reader);
  f.tabs.get(2).status='complete';
  await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitReady,false);
  f.step(120_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,50);
  assert.equal(f.tabs.get(2).url,reader);
  f.tabs.get(2).title=lateMatches?'matchphrase in Reader':'Other article';
  await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitReady,true);
  if (lateMatches) assert.equal(JSON.parse(decodeURIComponent(f.tabs.get(2).url.slice(gateURL.length+1))).url,reader);
  else assert.equal(f.tabs.get(2).url,reader);
  f.step(50_000);await live.flush();
  assert.equal(f.tabs.get(1).url,original);
});

test('Reader can confirm the same title as the previous page after a URL placeholder',async t=>{
  const cfg=config([rule('wait','block',{})]);
  Object.assign(cfg.sites[0],{keywords:['report'],keywordScope:'title'});
  const article='https://wait.example/report', reader='about:reader?url='+encodeURIComponent(article);
  const f=clockFixture(time('09:30'),['https://other.example/']);
  f.tabs.get(1).title='Report';
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  Object.assign(f.tabs.get(1),{url:reader,status:'complete'});
  await live.flush();
  assert.equal(f.tabs.get(1).url,reader,'the carried-over title is not evidence');
  f.tabs.get(1).title=article;await live.flush();
  assert.equal(f.tabs.get(1).url,reader,'the keyword in the placeholder URL is not an article title');
  f.tabs.get(1).title='Report';await live.flush();
  assert.equal((await f.gateAction(1,'status')).target,reader);
});

test('a different unreadable Reader article cannot freeze an already-running repeat wait',async t=>{
  const cfg=config([rule('wait','repeat',{interval:1,waitSeconds:60,autoStart:true,autoContinue:true})]);
  Object.assign(cfg.sites[0],{keywords:['matchphrase'],keywordScope:'text'});
  const original='https://wait.example/one', second='https://wait.example/two', reader='about:reader?url='+encodeURIComponent('https://wait.example/another');
  const f=clockFixture(time('09:30'),[original,second]);
  f.browser.tabs.sendMessage=async(id,message)=>{
    const raw=f.tabs.get(id);
    if (message.type==='website-page-info'&&raw.status==='complete'&&!raw.url.startsWith('about:reader?')) return {url:raw.url,documentId:String(id),title:'Article',text:'matchphrase',referrer:''};
  };
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  f.step(60_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).repeat,true);
  f.step(10_000);await live.flush();
  Object.assign(f.tabs.get(2),{url:reader,title:'Different Reader article',status:'complete'});
  await live.flush();
  const info=await f.gateAction(1,'status');
  assert.equal(info.waitReady,true,'missing body evidence cannot arrive inside Reader View');
  assert.equal(info.waitSeconds,50);
  f.step(50_000);await live.flush();
  assert.equal(f.tabs.get(1).url,original);
  assert.equal(f.tabs.get(2).url,reader);
});

test('a migrated file allowance displays its remaining time and clears the overlay when disabled',async t=>{
  const {config:cfg}=migrateLegacy({numSets:'1',sites1:'share.example',limitMins1:'10',limitPeriod1:'3600',activeBlock1:true,timerVisible1:true},{now:time('09:30')});
  const url='file://share.example/archive/article.html', f=clockFixture(time('09:30'),[url]);
  let timers;
  f.browser.tabs.sendMessage=async(id,message)=>{if (id===1 && message.type==='website-timer') timers=message.timers;};
  const live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  assert.equal(timers?.[0].text,'10:00');
  f.step(minute);await live.flush();
  assert.equal(timers[0].text,'9:00');
  const disabled=structuredClone(cfg);disabled.rules[0].enabled=false;
  await live.configure(disabled);await live.flush();
  assert.deepEqual(timers,[]);
  assert.equal(f.tabs.get(1).url,url);
});

test('a migrated host filters accessible files and offers manual return from a fallback file gate',async t=>{
  const {config:cfg}=migrateLegacy({numSets:'1',sites1:'share.example',times1:'0900-1000',days1:Array(7).fill(true),activeBlock1:true},{now:time('09:30')});
  Object.assign(cfg.sites[0],{blockAction:'filter',filter:'grayscale'});
  const url='file://share.example/archive/article.html', f=clockFixture(time('09:30'),[url,url]), attempts=[];
  const update=f.browser.tabs.update,attemptedFileReturns=[];
  f.browser.tabs.update=async(id,change)=>{
    if(change.url?.startsWith('file:')) {attemptedFileReturns.push(change.url);throw Error('URL not allowed');}
    return update(id,change);
  };
  f.browser.tabs.sendMessage=async(id,message)=>{
    if (message.type==='website-filter'&&message.filter) {
      attempts.push(id);
      return id===1 ? {accepted:true} : undefined;
    }
  };
  let live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  assert.deepEqual([...new Set(attempts)].sort(),[1,2]);
  assert.equal(f.tabs.get(1).url,url);
  const blocked=await f.gateAction(2,'status');
  assert.equal(blocked.target,url);
  assert.equal(blocked.state,'blocked');
  assert.equal(blocked.nextTime,time('10:00'));
  assert.equal(blocked.bindings[0].filterFallback,'grayscale');
  const gate=f.tabs.get(2).url, checkpoint=live.checkpoint();
  await live.stop();
  live=createEnforcement(f.browser,f.options);
  await live.configure(cfg,{checkpoint});await live.start();
  assert.equal(f.tabs.get(2).url,gate);
  assert.equal((await f.gateAction(2,'status')).target,url);
  f.step(30*minute);await live.flush();
  assert.equal(f.tabs.get(1).url,url);
  assert.equal(f.tabs.get(2).url,gate);
  assert.equal((await f.gateAction(2,'status')).state,'file-open');
  assert.equal((await f.gateAction(2,'status')).target,url);
  assert.deepEqual(attemptedFileReturns,[]);
});

for (const earlyTabUpdate of [false,true]) test(`a completed file delay admits one exact manual return after restart (${earlyTabUpdate?'URL before commit':'commit first'})`,async t=>{
  const {config:cfg}=migrateLegacy({numSets:'1',sites1:'share.example',times1:'0900-1000',days1:Array(7).fill(true),activeBlock1:true,
    blockURL1:'delayed.html?$S&$U',delaySecs1:'30',delayFirst1:true,delayFirstMode1:'0',delayCancel1:false,delayAutoLoad1:true},{now:time('09:30')});
  // This delay was converted while immediate blocking was enabled.
  cfg.legacy.options.activeBlock1=false;
  const url='file://share.example/archive/article.html', f=clockFixture(time('09:30'),['about:blank']);
  const update=f.browser.tabs.update,attemptedFileReturns=[];
  f.browser.tabs.update=async(id,change)=>{
    if (change.url?.startsWith('file:')) {attemptedFileReturns.push(change.url);throw Error('URL not allowed');}
    return update(id,change);
  };
  let live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  f.navigate(1,url);await live.flush();
  const gate=f.tabs.get(1).url;
  assert.equal((await f.gateAction(1,'status')).waitSeconds,30);
  f.step(30_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).state,'file-open');
  assert.equal(f.tabs.get(1).url,gate);
  const checkpoint=live.checkpoint();
  await live.stop();
  live=createEnforcement(f.browser,f.options);
  await live.configure(cfg,{checkpoint});await live.start();
  const ready=await f.gateAction(1,'status');
  assert.equal(ready.state,'file-open');
  assert.equal(ready.target,url);
  assert.equal(f.tabs.get(1).url,gate);
  assert.deepEqual(attemptedFileReturns,[]);
  if (earlyTabUpdate) {f.tabs.get(1).url=url;await live.flush();}
  f.navigate(1,url);await live.flush();
  assert.equal(f.tabs.get(1).url,url,'manual return must open the article');
  f.navigate(1,url);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,30,'the next reload is a new navigation');
});

test('a file gate saved before origin tracking rechecks the next file navigation',async t=>{
  const {config:cfg}=migrateLegacy({numSets:'1',sites1:'share.example',times1:'0900-1000',days1:Array(7).fill(true),activeBlock1:true,
    blockURL1:'delayed.html?$S&$U',delaySecs1:'30',delayFirst1:true,delayFirstMode1:'0',delayCancel1:false,delayAutoLoad1:true},{now:time('09:30')});
  cfg.legacy.options.activeBlock1=false;
  const url='file://share.example/archive/article.html', f=clockFixture(time('09:30'),['about:blank']);
  let live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  f.navigate(1,url);await live.flush();
  f.step(30_000);await live.flush();
  assert.equal((await f.gateAction(1,'status')).state,'file-open');
  const checkpoint=live.checkpoint();await live.stop();
  const key='website-gate-match-v1';
  const proof=await f.browser.sessions.getTabValue(1,key);
  delete proof.fileGate;
  await f.browser.sessions.setTabValue(1,key,proof);
  live=createEnforcement(f.browser,f.options);
  await live.configure(cfg,{checkpoint});await live.start();
  f.navigate(1,url);await live.flush();
  assert.equal((await f.gateAction(1,'status')).waitSeconds,30);
});

test('opening a file gate address manually does not grant a return to its target',async t=>{
  const {config:cfg}=migrateLegacy({numSets:'1',sites1:'share.example',times1:'0900-1000',days1:Array(7).fill(true),activeBlock1:true,
    blockURL1:'delayed.html?$S&$U',delaySecs1:'30',delayFirst1:true,delayFirstMode1:'0',delayCancel1:false,delayAutoLoad1:true},{now:time('09:30')});
  cfg.legacy.options.activeBlock1=false;
  const url='file://share.example/archive/article.html', f=clockFixture(time('09:30'),['https://unrelated.example/']);
  let live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const fabricated=gateURL+'#'+encodeURIComponent(JSON.stringify({url,media:[],fileGate:true,navigationObligations:[]}));
  f.navigate(1,fabricated);await live.flush();
  const checkpoint=live.checkpoint();await live.stop();
  live=createEnforcement(f.browser,f.options);
  await live.configure(cfg,{checkpoint});await live.start();
  f.navigate(1,url);await live.flush();
  const gate=await f.gateAction(1,'status');
  assert.equal(gate.target,url);
  assert.equal(gate.waitSeconds,30);
});

test('file-target gate support does not decode unsafe or unsupported privileged destinations',async t=>{
  const targets=['javascript:void(0)','data:text/plain,example','about:config','moz-extension://unrelated/settings.html',
    'about:reader?url='+encodeURIComponent('javascript:void(0)')];
  const addresses=targets.map(url=>gateURL+'#'+encodeURIComponent(JSON.stringify({url,media:[]})));
  const f=clockFixture(time('09:30'),addresses),live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(config([]));await live.start();
  for (const [index,address] of addresses.entries()) {
    assert.equal(await f.gateAction(index+1,'status'),undefined);
    assert.equal(f.tabs.get(index+1).url,address,'the unrecognized gate must not navigate to its target');
  }
});

test('an untested active cosmetic filter is a separate reason and can make the hard-block reopening time a lower bound',async t=>{
  const cfg=overlapConfig([
    rule('hard','block',{schedule:[band('09:00','10:00')]}),
    rule('cosmetic','block',{schedule:[band('09:00','11:00')]}),
  ]);
  Object.assign(cfg.sites[1],{blockAction:'filter',filter:'grayscale'});
  const f=clockFixture(time('09:30'),[sharedURL]),live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const initial=await f.gateAction(1,'status');
  assert.deepEqual(initial.bindings.map(binding=>[binding.id,binding.nextTime]),[['hard',time('10:00')]]);
  assert.deepEqual(initial.filterBindings.map(binding=>[binding.filter,binding.nextTime]),[['grayscale',time('11:00')]]);
  assert.equal(initial.nextTime,time('10:00'));
  assert.equal(initial.filterCapabilityUnknown,true);
  assert.equal(initial.filterMayDelayAccess,true);
  assert.equal(initial.nextTimeIsLowerBound,true);
  f.step(30*minute);await live.flush();
  // The restored document's complete observation proves that its receiver is unavailable.
  await live.flush();
  const unavailable=await f.gateAction(1,'status');
  assert.equal(unavailable.nextTime,time('11:00'));
  assert.equal(unavailable.nextTimeIsLowerBound,false);
  assert.deepEqual(unavailable.filterBindings,[]);
  assert.deepEqual(unavailable.bindings.map(binding=>[binding.id,binding.filterFallback]),[['cosmetic','grayscale']]);
  f.step(60*minute);await live.flush();
  assert.equal(f.tabs.get(1).url,sharedURL);
});

test('an untested filter that clears before the hard block does not make the reopening time uncertain',async t=>{
  const cfg=overlapConfig([
    rule('hard','block',{schedule:[band('09:00','11:00')]}),
    rule('cosmetic','block',{schedule:[band('09:00','10:00')]}),
  ]);
  Object.assign(cfg.sites[1],{blockAction:'filter',filter:'grayscale'});
  const f=clockFixture(time('09:30'),[sharedURL]),live=createEnforcement(f.browser,f.options);t.after(()=>live.stop());
  await live.configure(cfg);await live.start();
  const info=await f.gateAction(1,'status');
  assert.equal(info.filterCapabilityUnknown,true);
  assert.equal(info.filterMayDelayAccess,false);
  assert.equal(info.nextTimeIsLowerBound,false);
  assert.equal(info.nextTime,time('11:00'));
  assert.deepEqual(info.filterBindings.map(binding=>binding.nextTime),[time('10:00')]);
  f.step(90*minute);await live.flush();
  assert.equal(f.tabs.get(1).url,sharedURL);
});
