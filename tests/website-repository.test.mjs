import test from 'node:test';
import assert from 'node:assert/strict';
import {createRepository,STATE,USAGE} from '../website/repository.mjs';
import {createEngine} from '../prototype/simulation.mjs';
import {sampleConfig} from '../prototype/sample.mjs';
import {withCurrentAccess} from '../prototype/workspace.mjs';
import {createSyncTransfer} from '../website/sync.mjs';
import {migrateLegacy,parseImport,exportSettings} from '../website/migration.mjs';

const at=(h,m=0,s=0)=>new Date(2026,11,7,h,m,s).getTime();
async function profile(seed=sampleConfig(),saved={},classicBudget,{classicStatistics,seeds={'yt-short':{spent:35}}}={}){
  let instant=at(10,5),engine,refuse=false,delay=null;
  const storage={get:async()=>structuredClone(saved),set:async patch=>{if(refuse) throw Error('Disk full');Object.assign(saved,structuredClone(patch));}};
  const live={configure(c,{checkpoint}){engine=createEngine(c,{start:Math.max(instant,checkpoint.time),checkpoint});},snapshot:()=>engine.snapshot(),checkpoint:()=>engine.checkpoint(),seeds:()=>engine.seeds(),async transaction(work){engine.advanceTo(Math.max(instant,engine.time));if(delay) await delay();const next=await work(engine.checkpoint());engine=engine.reconfigure(next.config,next.checkpoint);}};
  const repo=createRepository({storage,live,classicBudget,classicStatistics,initial:()=>({config:seed,seeds}),clock:()=>instant});
  await repo.start();
  const api={repo,saved,set:t=>instant=t,error:v=>refuse=v,wait:f=>delay=f,draft:()=>structuredClone(repo.config()),save:(draft,extra)=>repo.commit({actor:7,base:repo.revision(),draft,...extra})};
  api.checkpoint=()=>engine.checkpoint();
  api.restartStatistics=async ids=>{
    engine.advanceTo(Math.max(instant,engine.time));
    engine.restartStatistics(ids);repo.restartRetiredStatistics(ids,instant);
    await repo.persist(engine.checkpoint());
  };
  return api;
}
function change(p,amount) {const c=p.draft();c.rules.find(r=>r.id==='yt-short').amount=amount;return c;}

test('authorization uses the saved schedule at the instant of commit, not the open editor or incoming protection',async()=>{
  const p=await profile(), states=[[at(9,59,59),false],[at(10),true],[at(10,19,59),true],[at(10,20),false],[at(12),true],[at(12,20),false]];
  for(const [i,[now,open]] of states.entries()) {
    p.set(now);const draft=change(p,41+i); if(!open)draft.protection.enabled=false;
    if(open) await p.save(draft);else await assert.rejects(p.save(draft),/Locked/);
  }
  assert.equal(p.repo.revision(),3);assert.equal(p.repo.config().protection.enabled,true);
  p.set(at(10,19,59));p.wait(()=>p.set(at(10,20)));await assert.rejects(p.save(change(p,50)),/Locked/);
  assert.equal(p.repo.revision(),3);
});

test('an accepted import still requires General permission when its edited draft commits',async()=>{
  const config=sampleConfig();
  config.protection.surfaces=['general'];
  const p=await profile(config),draft=change(p,50);
  p.set(at(10,19,59));
  p.wait(()=>p.set(at(10,20)));
  await assert.rejects(p.save(draft,{imported:true}),/Locked/);
  assert.equal(p.repo.revision(),0);
  p.wait(null);
  p.set(at(12));
  await p.save(draft,{imported:true});
  assert.equal(p.repo.config().rules.find(rule=>rule.id==='yt-short').amount,50);
});

test('concurrent edits conflict; failed writes do not publish a version or reset accounting on retry/restart',async()=>{
  const p=await profile(),draft=change(p,50),responses=await Promise.allSettled([p.save(draft,{base:0}),p.save(change(p,55),{base:0})]);
  assert.deepEqual(responses.map(r=>r.status),['fulfilled','rejected']);assert.match(responses[1].reason.message,/newer version/);
  p.error(true);await assert.rejects(p.save(change(p,60)),/Disk full/);assert.equal(p.repo.revision(),1);assert.equal(p.saved[STATE].workspace.revision,1);
  p.error(false);await p.save(change(p,60));const restored=await profile(undefined,p.saved);
  assert.equal(restored.repo.revision(),2);assert.equal(restored.repo.status(7,true).seeds['yt-short'].spent,35);
  await restored.save(change(restored,40));assert.equal(restored.repo.status(7,true).seeds['yt-short'].spent,35);assert.equal(restored.saved[USAGE].revision,3);
});

test('changing a spent fixed budget to rolling needs informed consent; restoring a removed rule keeps usage',async()=>{
  const p=await profile(),draft=p.draft(),rule=draft.rules.find(r=>r.id==='yt-short');rule.method='rolling';
  assert.ok(p.repo.inspect(7,draft).notices.length);await assert.rejects(p.save(draft),/Confirm/);await p.save(draft,{allowLossy:true});
  assert.equal(p.repo.status(7,true).seeds[rule.id].spent,35);
  const deleted=p.draft();deleted.rules=deleted.rules.filter(r=>r.id!==rule.id);await p.save(deleted);await p.save(draft,{allowLossy:true});
  assert.equal(p.repo.status(7,true).seeds[rule.id].spent,35);
});

test('newly representable classic budgets retain profile counters, without replacing an active native budget',async()=>{
  const p=await profile(undefined,{},rule=>({rule,seed:{spent:22}})),d=p.draft(),copy=structuredClone(d.rules.find(r=>r.id==='yt-short'));copy.id='from-classic';copy.name='Imported from classic';d.rules.push(copy);
  await p.save(d);
  const data=p.repo.status(7,true);assert.equal(data.seeds[copy.id].spent,22);assert.equal(data.seeds['yt-short'].spent,35);
  assert.ok(data.liveSites[copy.members[0]].budgets.some(b=>b.id===copy.id));assert.ok(!('tabs' in data.liveSites[copy.members[0]]));
});

test('deleting a formerly native budget while Classic owns it archives the last sampled usage by timer identity',async()=>{
  const start=at(10,5), days=Array(7).fill(true);
  const {config}=migrateLegacy({numSets:'2',
    sites1:'other.example',times1:'0000-2400',days1:days,activeBlock1:true,
    sites2:'budget.example',activeBlock2:true,days2:days,limitMins2:'40',limitPeriod2:'7200',rollover2:true},{now:start});
  const rule=config.rules.find(r=>r.legacySet===2);
  const initialStat={start:start-86_400_000,total:600_000};
  const seeds={[rule.id]:{spent:10,carry:2,statistics:initialStat}};
  let sample;
  const classicBudget=r=>sample && r.id===rule.id ? {rule:{...r,amount:40,period:120,method:'fixed',legacyPeriod:true,rollover:true},seed:sample.seed}:null;
  const classicStatistics=r=>sample && r.id===rule.id ? sample.stat:null;
  const p=await profile(config,{},classicBudget,{classicStatistics,seeds});
  const demoted=migrateLegacy({...config.legacy.options,countAllowed2:true},{previous:config,now:start}).config;
  assert.ok(demoted.legacy.sets.includes(2),'the original evaluator takes over this budget');
  await p.save(demoted);
  sample={seed:{spent:16,carry:2},stat:{...initialStat,total:960_000}};
  const moved=migrateLegacy({numSets:'1',timerId1:rule.timer.id,
    sites1:'budget.example',activeBlock1:true,days1:days,limitMins1:'40',limitPeriod1:'7200',rollover1:true,countAllowed1:true},{previous:demoted,now:start}).config;
  assert.deepEqual(moved.legacy.sets,[1]);
  await p.save(moved);

  // The live transaction samples old ownership immediately before the
  // numbered slot disappears, rather than trusting an earlier preview.
  p.set(at(10,6));
  const last={seed:{spent:17,carry:2,trackedCarry:23},stat:{...initialStat,total:1_020_000}};
  p.wait(()=>{sample=last;});
  await p.save(migrateLegacy({}).config);
  sample=null; // the Classic numbered slot is no longer available
  const restarted=await profile(config,p.saved,classicBudget,{classicStatistics,seeds});
  restarted.set(at(10,7));
  const historical=withCurrentAccess(restarted.repo.status(7,true).workspace.versions[0].config,restarted.repo.config());
  await restarted.save(historical);
  const restored=restarted.checkpoint();
  assert.deepEqual(restored.statistics[rule.id],last.stat);
  assert.equal(restored.budgets[rule.id].spent,17*60_000);
  assert.equal(restored.budgets[rule.id].carry,2*60_000);
  assert.equal(restored.budgets[rule.id].legacyTrackedCarry,23*60_000);
});

test('restarting one retired Statistics row is durable and leaves both allowances untouched',async()=>{
  const start=at(10,5), days=Array(7).fill(true);
  const {config}=migrateLegacy({numSets:'2',
    sites1:'one.example',activeBlock1:true,days1:days,limitMins1:'40',limitPeriod1:'7200',
    sites2:'two.example',activeBlock2:true,days2:days,limitMins2:'40',limitPeriod2:'7200'},{now:start});
  const [one,two]=config.rules;
  const seeds={
    [one.id]:{spent:10,statistics:{start:start-86_400_000,total:620_000}},
    [two.id]:{spent:15,statistics:{start:start-172_800_000,total:930_000}},
  };
  const p=await profile(config,{},undefined,{seeds});
  const removed=p.draft(); removed.rules=[];
  await p.save(removed);
  assert.equal(p.repo.config().legacy.options.numSets,'2','the numbered Statistics rows still exist');
  const resetAt=at(10,6);
  p.set(resetAt);
  await p.restartStatistics([one.id]);

  const restarted=await profile(config,p.saved,undefined,{seeds});
  restarted.set(at(10,7));
  const restored=withCurrentAccess(restarted.repo.status(7,true).workspace.versions[0].config,restarted.repo.config());
  await restarted.save(restored);
  const checkpoint=restarted.checkpoint();
  assert.deepEqual(checkpoint.statistics[one.id],{start:resetAt,total:0});
  assert.deepEqual(checkpoint.statistics[two.id],seeds[two.id].statistics);
  assert.equal(checkpoint.budgets[one.id].spent,10*60_000);
  assert.equal(checkpoint.budgets[two.id].spent,15*60_000);
});

test('one tab completing a challenge does not authorize a second tab, a context menu, or a locked surface',async()=>{
  const c=sampleConfig();c.protection.accessMode='code';const p=await profile(c);
  const locked=p.repo.status(7,true);assert.equal(locked.workspace,null);await assert.rejects(p.repo.unlock(7,'bad'),/did not match/);
  const open=await p.repo.unlock(7,locked.challenge.code);assert.equal(open.workspace.config.protection.enabled,true);
  assert.equal(p.repo.status(8,true).workspace,null);assert.throws(()=>p.repo.authorize(null,[{surfaces:['general']}]),/Unlock/);
  p.set(at(11));await assert.rejects(p.save(change(p,55)),/Locked/);p.repo.forget(7);assert.equal(p.repo.status(7,true).workspace,null);
});

test('history omits classic and native credentials; restorations retain active secrets by identity',()=>{
  const a=sampleConfig(),id='classic-A';a.protection.accessPassword='native-secret';a.legacy={options:{password:'old-settings',orp:'old-override',orcode:'old-code',timerId1:id,passwordSetSpec1:'old-site'}};
  const h=withCurrentAccess(a);assert.doesNotMatch(JSON.stringify(h),/native-secret|old-settings|old-override|old-code|old-site/);
  const b=structuredClone(a);b.legacy.options={timerId3:id,passwordSetSpec3:'current-site',password:'current-settings'};
  const restored=withCurrentAccess(h,b);assert.equal(restored.legacy.options.password,'current-settings');assert.equal(restored.legacy.options.passwordSetSpec1,'current-site');
});

test('history with an absent or empty archive preserves current Classic access without restoring sets',async()=>{
  for(const absent of [true,false]) for(const access of [{},{oa:'1',password:'sample-credential',prevPastePassword:true},{oa:'2',accessCodeImage:false}]) {
    const baseline=migrateLegacy({}).config;
    if(absent) delete baseline.legacy;
    const p=await profile(baseline);
    await p.save(migrateLegacy({numSets:'1',setName1:'Later set',sites1:'example.org',times1:'0000-2400',...access}).config);
    if(access.password) await p.repo.unlock(7,access.password);
    if(access.oa==='2') await p.repo.unlock(7,p.repo.status(7).challenge.code);
    const target=withCurrentAccess(p.repo.status(7,true).workspace.versions[0].config,p.repo.config());
    await p.save(target);
    assert.deepEqual(p.repo.config().sites,[]);
    assert.deepEqual(p.repo.config().legacy.sets,[]);
    assert.equal(p.repo.config().legacy.options.numSets,undefined);
    for(const [key,value] of Object.entries(access)) assert.equal(p.repo.config().legacy.options[key],value);
    const roundtrip=parseImport(exportSettings(target),{previous:target}).config;
    assert.deepEqual(roundtrip,target);
    if(access.password) {
      p.repo.forget(7);
      assert.equal(p.repo.status(7,true).workspace,null);
      assert.equal((await p.repo.unlock(7,access.password)).workspace.revision,2);
    }
  }
});

function syncArea(records={}) {
  return {get:async()=>structuredClone(records),set:async patch=>Object.assign(records,patch),remove:async keys=>{for(const key of keys) delete records[key];}};
}

test('sync stages complete documents and refuses unreviewed replacements',async()=>{
  const records={},area=syncArea(records);
  const a=createSyncTransfer(area),b=createSyncTransfer(area),one='a'.repeat(9010),two='second document';
  assert.equal(await a.write(1,one,()=>{}),true);await assert.rejects(b.write(7,two,()=>{}),/Review/);assert.equal(await b.read(7),one);
  await b.write(7,two,()=>{});await assert.rejects(a.write(1,one,()=>{}),/Review/);assert.equal(await a.read(1),two);
  assert.equal(Object.keys(records).length,2,'only the head and the one live chunk remain');
  await assert.rejects(a.write(1,'blocked',()=>{throw Error('Locked');}),/Locked/);assert.equal(await b.read(7),two);
});

test('flat Classic Sync backups are reviewable settings, not usage or stale numbered slots',async()=>{
  const records={numSets:'1',sites1:'restored.example',setName1:'Reading',activeBlock1:true,limitMins1:'20',limitPeriod1:'3600',
    sites2:'removed.example',passwordSetSpec2:'retired-password',blockRE1:'obsolete',timedata1:[0,999],unrelated:'keep'};
  const area=syncArea(records), transfer=createSyncTransfer(area);
  await assert.rejects(transfer.write(7,'replacement',()=>{}),/Review/);
  const text=await transfer.read(7), staged=parseImport(text);
  assert.ok(staged.config.sites.some(s=>s.patterns.includes('restored.example')));
  assert.doesNotMatch(text,/obsolete|timedata|retired-password|removed\.example|unrelated/);
  await assert.rejects(transfer.write(8,'replacement',()=>{}),/Review/);
  records.sites1='updated.example';
  await assert.rejects(transfer.write(7,'replacement',()=>{}),/Review/);
  assert.match(await transfer.read(7),/updated\.example/);
  const original=structuredClone(records), set=area.set;
  area.set=async()=>{throw Error('quota');};
  await assert.rejects(transfer.write(7,'replacement',()=>{}),/quota/);
  assert.deepEqual(records,original);
  area.set=set;
  await transfer.write(7,'replacement',()=>{});
  assert.equal(await transfer.read(3),'replacement');
  assert.equal(records.unrelated,'keep');
  assert.equal(Object.keys(records).length,3);
  await assert.rejects(createSyncTransfer(syncArea({sites5:'not a backup'})).read(3),/No website settings/);
});

test('shrinking an old sync document removes retired data only after the replacement succeeds',async()=>{
  const records={websiteSyncV1:{format:1,id:'old',parts:2},websiteSyncPart0:{id:'old',text:'old '},websiteSyncPart1:{id:'old',text:'domains'},websiteSyncPart9:{id:'older',text:'retired domains'},unrelated:'keep'};
  const area=syncArea(records),transfer=createSyncTransfer(area),set=area.set;
  assert.equal(await transfer.read(1),'old domains');
  area.set=async()=>{throw Error('quota');};
  await assert.rejects(transfer.write(1,'short',()=>{}),/quota/);
  assert.equal(await transfer.read(1),'old domains');
  area.set=set;
  await transfer.write(1,'short',()=>{});
  assert.equal(await transfer.read(1),'short');
  assert.equal(records.unrelated,'keep');
  assert.doesNotMatch(JSON.stringify(records),/domains/);
  assert.equal(Object.keys(records).length,3);
});

test('late sync cleanup cannot erase a later, longer publication',async()=>{
  const records={},first=syncArea(records),newer=createSyncTransfer(syncArea(records)),old=createSyncTransfer(first);
  await old.write(1,'a'.repeat(2500),()=>{});
  const remove=first.remove;
  first.remove=async keys=>{
    assert.equal(await newer.read(2),'short');
    await newer.write(2,'b'.repeat(3500),()=>{});
    await remove(keys);
  };
  await old.write(1,'short',()=>{});
  assert.equal(await old.read(1),'b'.repeat(3500));
  assert.equal(Object.keys(records).length,5);
});

test('a later Sync upload retires both independently published branches after Firefox merges their records',async()=>{
  const prior={};
  await createSyncTransfer(syncArea(prior)).write(1,'common head',()=>{});
  const left=structuredClone(prior), right=structuredClone(prior);
  for(const [records,text] of [[left,'removed.example '.repeat(180)],[right,'winning.example']]) {
    const transfer=createSyncTransfer(syncArea(records));
    await transfer.read(2);
    await transfer.write(2,text,()=>{});
  }
  const merged={...left,...right,unrelated:'keep'}, transfer=createSyncTransfer(syncArea(merged));
  assert.equal(await transfer.read(3),'winning.example');
  await transfer.write(3,'clean.example',()=>{});
  assert.equal(await transfer.read(3),'clean.example');
  assert.equal(merged.unrelated,'keep');
  assert.doesNotMatch(JSON.stringify(merged),/removed\.example|winning\.example/);
  assert.equal(Object.keys(merged).length,3);
});
