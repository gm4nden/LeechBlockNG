import test from 'node:test';
import assert from 'node:assert/strict';
import {createRepository,STATE,USAGE} from '../website/repository.mjs';
import {migrateLegacy,validateConfig,parseImport,exportSettings} from '../website/migration.mjs';
import {createEngine} from '../prototype/simulation.mjs';
import {withCurrentAccess} from '../prototype/workspace.mjs';

const at=(h,m=0,s=0)=>new Date(2026,11,7,h,m,s).getTime(); // Monday
const everyDay=Array(7).fill(true), monday=[false,true,false,false,false,false,false];
const schedule=(start,end,days=[1])=>({days,start,end});
const protection=(windows,extra={})=>({enabled:true,surfaces:['sites','groups','general','protection','about:addons'],windows,...extra});

async function fixture({saved={},plan,now=at(9),legacyPolicy,effectiveLegacyOptions,checkDraft,project}) {
  let engine, instant=now, duringTransaction;
  const storage={get:async()=>structuredClone(saved),set:async data=>Object.assign(saved,structuredClone(data))};
  const live={
    configure(config,{checkpoint}) {engine=createEngine(config,{start:instant,checkpoint});},
    snapshot:()=>engine.snapshot(), checkpoint:()=>engine.checkpoint(), seeds:()=>engine.seeds(),
    async transaction(work) {
      engine.advanceTo(Math.max(instant,engine.time));
      duringTransaction?.();
      const result=await work(engine.checkpoint());
      engine=engine.reconfigure(result.config,result.checkpoint);
    },
  };
  const repo=createRepository({storage,live,initial:()=>plan,clock:()=>instant,legacyPolicy,effectiveLegacyOptions,checkDraft,project});
  await repo.start();
  return {repo,saved,live,set:t=>{instant=t;},during:f=>{duringTransaction=f;},
    open:(rule,url)=>engine.apply({type:'open',site:rule.members[0],tab:rule.id,url,focused:true}),
    advance:t=>{instant=t;engine.advanceTo(t);},draft:()=>structuredClone(repo.config()),
    commit:(draft,extra={})=>repo.commit({actor:7,base:repo.revision(),draft,...extra})};
}

function oldProfile(config,seeds={}) {
  const version={revision:0,date:new Date(at(9)).toISOString(),summary:['Old settings'],config:withCurrentAccess(config)};
  return {[STATE]:{schema:1,workspace:{format:2,revision:0,config,versions:[version]},notices:[],retired:{}},
    [USAGE]:{revision:0,checkpoint:createEngine(config,{start:at(9),seeds}).checkpoint()}};
}

test('Classic deterministic General locks and access windows are a union of selected weekly intervals',()=>{
  const {config}=migrateLegacy({numSets:'3',apt:'0950-1000',
    times1:'1000-1010',days1:monday,prevGenOpts1:true,
    times2:'1010-1020',days2:monday,prevOpts2:true,prevGenOpts2:true,
    times3:'1020-1030',days3:monday,prevOpts3:true},{now:at(9)});
  config.protection=protection([schedule('09:55:30','10:20')]);
  assert.throws(()=>validateConfig(config),/Classic.*General/);
  config.protection.windows=[schedule('09:55','09:59'),schedule('10:10','10:15')];
  assert.throws(()=>validateConfig(config),/Classic.*General/,'disjoint editing windows can both be unavailable');
  config.protection.windows.push(schedule('11:00','11:00:01'));
  assert.equal(validateConfig(config),config,'a disjoint accessible opening is sufficient');
  config.protection.windows=[schedule('09:55:30','10:20')];
  // A one-second overlap with actual editing access is sufficient. PrevOpts
  // alone restricts its set, not the native Protection surface.
  config.protection.windows[0].end='10:20:01';
  assert.equal(validateConfig(config),config);
  config.legacy.options.prevGenOpts3=true;
  assert.throws(()=>validateConfig(config),/Classic.*General/);
  config.legacy.options.disable3=true;
  assert.equal(validateConfig(config),config);
  config.legacy.options.disable3=false;
  config.legacy.options.conjMode3=true;
  config.legacy.options.limitMins3='10'; config.legacy.options.limitPeriod3='3600';
  assert.equal(validateConfig(config),config,'conjunctive allowance lock is not determined by the schedule alone');
  config.protection.windows=[schedule('10:00','10:10',[2])];
  assert.equal(validateConfig(config),config,'unselected Classic weekdays remain available');
  config.protection.windows=[schedule('10:00','10:10')];
  config.protection.surfaces=['sites','groups','general'];
  assert.equal(validateConfig(config),config,'Protection itself is editable outside its native schedule');

  const shifted=migrateLegacy({numSets:'1',clockOffset:'-60',times1:'2330-2400',days1:[true,false,false,false,false,false,false],prevGenOpts1:true},{now:at(9)}).config;
  shifted.protection=protection([schedule('00:30','01:00')]);
  assert.throws(()=>validateConfig(shifted),/Classic.*General/);
  shifted.protection.windows[0].end='01:00:01';
  assert.equal(validateConfig(shifted),shifted,'offset carry keeps the actual selected Classic weekday');
});

test('an imported General lock on a converted rule follows its Website schedule, including overnight edits and deletion',async()=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'study.example',days1:monday,times1:'0800-1200',
    activeBlock1:true},{source:'profile',now:at(9)});
  // A fresh migration keeps protected sets in Advanced. An already
  // converted rule in a Website backup can carry the archive flag.
  config.legacy.options.prevGenOpts1=true;
  const rule=config.rules[0];
  rule.schedule=[schedule('23:00','01:00',[6])];
  config.protection=protection([schedule('00:10','00:20',[0])]);
  assert.throws(()=>validateConfig(config),/Classic.*General/);
  const f=await fixture({saved:oldProfile(config)});
  assert.match(f.repo.status(7,true).protectionRecovery,/Classic.*General/);
  const repair=f.draft();
  repair.protection.windows=[schedule('09:00','10:00')];
  await f.commit(repair);
  assert.ok(!f.repo.status(7,true).protectionRecovery);
  rule.enabled=false;
  assert.equal(validateConfig(config),config);
  config.rules=[];
  config.protection.windows=[schedule('09:00','10:00')];
  assert.equal(validateConfig(config),config);
});

test('historical zero allowances cannot strand Protection inside an always-exhausted General lock',async()=>{
  for(const conjMode1 of [false,true]) {
    const {config}=migrateLegacy({numSets:'1',sites1:'study.example',days1:monday,times1:conjMode1?'1000-1100':'',
      limitMins1:'0.0',limitPeriod1:'3600',rollover1:false,prevOpts1:true,prevGenOpts1:true,conjMode1},
      {source:'profile',now:at(9)});
    config.protection=protection([schedule('10:00','11:00')]);
    assert.throws(()=>validateConfig(config),/Classic.*General/);
    const f=await fixture({saved:oldProfile(config),now:at(9)+86400000});
    assert.match(f.repo.status(7,true).protectionRecovery,/Classic.*General/);
    const repair=f.draft();
    repair.protection.windows.push(schedule('11:00','12:00',[conjMode1?1:2]));
    await f.commit(repair);
    assert.ok(!f.repo.status(7,true).protectionRecovery);
  }
});

test('older unreachable settings boot unchanged and permit only an authorized valid Protection repair',async()=>{
  const {config}=migrateLegacy({numSets:'2',apt:'1000-1010',
    sites1:'blocked.example',times1:'0000-2400',days1:everyDay,activeBlock1:true,
    sites2:'classic.example',times2:'1010-1020',days2:monday,prevOpts2:true,prevGenOpts2:true},{now:at(9)});
  config.protection=protection([schedule('10:00','10:20')],{accessMode:'code'});
  assert.throws(()=>validateConfig(config),/Classic.*General/);
  const saved=oldProfile(config), before=structuredClone(saved);
  const f=await fixture({saved,legacyPolicy:(_,now)=>({
    readReason:now>=at(10) && now<at(10,10)?'Classic access prevention is active.':'',
    generalLocked:now>=at(10,10) && now<at(10,20),
  })});
  assert.deepEqual(saved[STATE].workspace,before[STATE].workspace,'upgrading the usage schema must not change settings or add a version');
  const rule=config.rules.find(r=>r.legacySet===1);
  f.open(rule,'https://blocked.example/');
  assert.equal(f.live.snapshot()[rule.members[0]].state,'blocked','website enforcement starts despite unreachable editing windows');
  const repair=f.draft(); repair.protection.windows.push(schedule('11:00','11:30'));
  await assert.rejects(f.commit(repair),/Unlock/);
  const challenge=f.repo.status(7,true).challenge;
  const response=await f.repo.unlock(7,challenge.code);
  assert.match(response.protectionRecovery,/Classic.*General/);
  await assert.rejects(f.commit(repair,{actor:8}),/Unlock/);
  const mixed=structuredClone(repair); mixed.rules[0].name='Changed restriction';
  await assert.rejects(f.commit(mixed),/Locked/);
  const changedChallenge=structuredClone(repair); delete changedChallenge.protection.accessMode;
  await assert.rejects(f.commit(changedChallenge),/Locked/);
  await assert.rejects(f.commit(repair,{imported:true}),/Locked/);
  const invalid=f.draft(); invalid.protection.windows[0].end='10:19';
  await assert.rejects(f.commit(invalid),/Classic.*General/);
  f.during(()=>f.set(at(10,5)));
  await assert.rejects(f.commit(repair),/Classic access prevention/,'repair must recheck actual access after reconciliation');
  f.during(null);
  assert.equal(f.repo.status(7,true).workspace,null);
  await assert.rejects(f.commit(repair),/Classic access prevention/);
  f.set(at(10,15));
  assert.ok(f.repo.status(7,true).lockedSurfaces.includes('protection'));
  await assert.rejects(f.commit(repair),/blocking classic set/);
  assert.equal(f.repo.revision(),0);
  f.set(at(10,20));
  const repaired=await f.commit(repair);
  assert.equal(repaired.revision,1);
  assert.equal(repaired.protectionRecovery,undefined);
  assert.equal(validateConfig(repaired.workspace.config),repaired.workspace.config);
  assert.equal(repaired.workspace.config.protection.accessMode,'code');
  const locked=f.draft(); locked.rules[0].name='Cannot edit before the new opening';
  await assert.rejects(f.commit(locked),/Locked/);
  assert.equal(f.live.snapshot()[rule.members[0]].state,'blocked');
  f.set(at(11)); await f.commit(locked);
  assert.equal(f.repo.revision(),2);
});

test('managed Classic General policy determines reachability without changing the archive or admitting managed edits',async()=>{
  const {config}=migrateLegacy({numSets:'2',
    sites1:'blocked.example',times1:'0000-2400',days1:everyDay,activeBlock1:true,
    sites2:'managed.example',times2:'1000-1020',days2:monday,prevOpts2:true,prevGenOpts2:false},{now:at(9)});
  config.protection=protection([schedule('10:00','10:20')]);
  assert.equal(validateConfig(config),config,'the archived policy alone has a reachable opening');
  const saved=oldProfile(config), before=structuredClone(saved);
  const managed={prevGenOpts2:true};
  const effectiveLegacyOptions=cfg=>({...cfg.legacy.options,...managed});
  const legacyPolicy=(cfg,now)=>({generalLocked:effectiveLegacyOptions(cfg).prevGenOpts2 && now>=at(10) && now<at(10,20)});
  const checkDraft=(candidate,current)=>{
    if(candidate.legacy.options.prevGenOpts2!==current.legacy.options.prevGenOpts2) throw Error('This setting is managed by your administrator.');
  };
  const project=cfg=>({prevGenOpts2:effectiveLegacyOptions(cfg).prevGenOpts2});
  const f=await fixture({saved,effectiveLegacyOptions,legacyPolicy,checkDraft,project});
  assert.deepEqual(saved[STATE].workspace,before[STATE].workspace,'the overlay is not written back into saved settings or History');
  assert.match(f.repo.status(7,true).protectionRecovery,/Classic.*General/);
  const unreachable=f.draft(); unreachable.protection.windows=[schedule('10:05','10:10')];
  assert.throws(()=>f.repo.inspect(7,unreachable),/Classic.*General/);
  await assert.rejects(f.commit(unreachable),/Classic.*General/);
  const repaired=f.draft(); repaired.protection.windows.push(schedule('11:00','11:10'));
  f.set(at(10,10));
  await assert.rejects(f.commit(repaired),/blocking classic set/,'the managed General lock cannot be bypassed');
  f.set(at(9));
  const tampered=structuredClone(repaired); tampered.legacy.options.prevGenOpts2=true;
  await assert.rejects(f.commit(tampered),/managed by your administrator/);
  const reply=await f.commit(repaired);
  assert.equal(reply.protectionRecovery,undefined);
  assert.equal(reply.workspace.config.legacy.options.prevGenOpts2,false);
  assert.equal(saved.prevGenOpts2,true,'projection still enforces managed policy');
  f.set(at(10,10));
  assert.ok(f.repo.status(7,true).lockedSurfaces.includes('protection'));

  // Conversely, an archived lock overridden by managed policy is not active.
  const archivedClosed=structuredClone(config); archivedClosed.legacy.options.prevGenOpts2=true;
  assert.throws(()=>validateConfig(archivedClosed),/Classic.*General/);
  managed.prevGenOpts2=false;
  const lifted=await fixture({saved:oldProfile(archivedClosed),now:at(10,5),legacyPolicy,effectiveLegacyOptions,checkDraft,project});
  assert.equal(lifted.repo.status(7,true).protectionRecovery,undefined);
  const candidate=lifted.draft(); candidate.protection.windows[0].end='10:10';
  const file=exportSettings(candidate);
  assert.throws(()=>parseImport(file),/Classic.*General/);
  assert.deepEqual(parseImport(file,{effectiveLegacyOptions}).config.protection,candidate.protection);
  await lifted.commit(candidate);
  assert.equal(lifted.repo.config().legacy.options.prevGenOpts2,true,'only effective policy informs reachability; the stored value remains intact');
});

test('restoring deleted converted Classic identities preserves lifetime start, totals, allowance and repeat counters after restart',async()=>{
  const start=at(10,5), later=at(10,6), restoredAt=at(10,7);
  const {config}=migrateLegacy({numSets:'3',
    sites1:'budget.example',activeBlock1:true,days1:everyDay,limitMins1:'40',limitPeriod1:'7200',
    sites2:'repeat.example',activeBlock2:true,days2:everyDay,times2:'0000-2400',
    sites3:'block.example',activeBlock3:true,days3:everyDay,times3:'0000-2400'},{now:start});
  const [budget,repeat,block]=[1,2,3].map(n=>config.rules.find(r=>r.legacySet===n));
  Object.assign(repeat,{kind:'repeat',interval:15,waitSeconds:30,autoStart:false,autoContinue:true,requireFocus:false});
  const seeds=Object.fromEntries(config.rules.map((r,i)=>[r.id,{statistics:{start:start-(i+1)*86_400_000,total:(i+1)*240_000}}]));
  seeds[budget.id].spent=10;
  const f=await fixture({plan:{config,seeds},now:start});
  f.open(budget,'https://budget.example/'); f.open(repeat,'https://repeat.example/');
  f.advance(later);
  const counters=f.live.checkpoint();
  assert.equal(counters.budgets[budget.id].spent,660_000);
  assert.equal(counters.sites[repeat.members[0]].repeats[repeat.id].counted,60_000);
  assert.equal(counters.statistics[budget.id].total,seeds[budget.id].statistics.total+60_000);
  assert.equal(counters.statistics[repeat.id].total,seeds[repeat.id].statistics.total+60_000);
  const deleted=f.draft(); deleted.rules=[];
  await f.commit(deleted);
  f.advance(restoredAt);
  await f.repo.persist(f.live.checkpoint());
  const restarted=await fixture({saved:f.saved,now:restoredAt});
  assert.equal(restarted.repo.config().rules.length,0);
  const restored=withCurrentAccess(restarted.repo.status(7,true).workspace.versions[0].config,restarted.repo.config());
  await restarted.commit(restored);
  const checkpoint=restarted.live.checkpoint();
  for(const rule of [budget,repeat,block]) assert.deepEqual(checkpoint.statistics[rule.id],counters.statistics[rule.id]);
  assert.equal(checkpoint.budgets[budget.id].spent,counters.budgets[budget.id].spent);
  assert.deepEqual(checkpoint.sites[repeat.members[0]].repeats[repeat.id],counters.sites[repeat.members[0]].repeats[repeat.id]);
  assert.deepEqual(f.saved[USAGE].checkpoint.statistics,counters.statistics);
});
