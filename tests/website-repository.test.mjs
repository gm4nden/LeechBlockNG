import test from 'node:test';
import assert from 'node:assert/strict';
import {createRepository,STATE,USAGE} from '../website/repository.mjs';
import {createEngine} from '../prototype/simulation.mjs';
import {legacyFixedStart} from '../prototype/simulation-time.mjs';
import {compileInstalledRules} from '../prototype/installed-rules.mjs';
import {sampleConfig} from '../prototype/sample.mjs';
import {withCurrentAccess} from '../prototype/workspace.mjs';
import {createSyncTransfer} from '../website/sync.mjs';
import {migrateLegacy,parseImport,exportSettings} from '../website/migration.mjs';

const at=(h,m=0,s=0)=>new Date(2026,11,7,h,m,s).getTime();
async function profile(seed=sampleConfig(),saved={},{
  seeds={'yt-short':{spent:35}},readLegacyProfile,managedSets,managedOptions,managedValues,effectiveLegacyOptions,legacyPolicy,start=true,refuse:initialRefuse=false
}={}){
  let instant=at(10,5),engine,refuse=initialRefuse,delay=null;
  const storage={get:async()=>structuredClone(saved),set:async patch=>{if(refuse) throw Error('Disk full');Object.assign(saved,structuredClone(patch));}};
  const live={
    configure(c,{checkpoint}){engine=createEngine(c,{start:Math.max(instant,checkpoint.time),checkpoint});},
    snapshot:()=>engine.snapshot(),checkpoint:()=>engine.checkpoint(),seeds:()=>engine.seeds(),
    async transaction(work){engine.advanceTo(Math.max(instant,engine.time));if(delay) await delay();const next=await work(engine.checkpoint());if(next) engine=engine.reconfigure(next.config,next.checkpoint);return next;}
  };
  const repo=createRepository({storage,live,readLegacyProfile,managedSets,managedOptions,managedValues,effectiveLegacyOptions,legacyPolicy,initial:()=>({config:seed,seeds}),clock:()=>instant});
  if(start) await repo.start();
  const api={repo,saved,set:t=>instant=t,error:v=>refuse=v,wait:f=>delay=f,draft:()=>structuredClone(repo.config()),save:(draft,extra)=>repo.commit({actor:7,base:repo.revision(),draft,...extra})};
  api.checkpoint=()=>engine.checkpoint();
  api.open=(rule,url,site=rule.members[0],tab=rule.id)=>engine.apply({type:'open',site,tab,url,focused:true});
  api.advance=(t,options)=>{instant=t;engine.advanceTo(t,options);};
  api.snapshot=()=>engine.snapshot();
  api.setLockdowns=(ids,until)=>engine.setLockdowns(ids,until);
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

test('reviewed locked additions take effect together without resetting existing usage or unlocking their owners',async()=>{
  const p=await profile(), draft=p.draft(), reviewed={additionsOnly:true};
  p.set(at(10,20));
  draft.sites.push({id:'news',name:'News',patterns:['news.example'],exceptions:[],basis:'focused'});
  draft.rules.push({...draft.rules.find(r=>r.id==='li-block'),id:'quiet',name:'Quiet hours',members:['news','youtube'],shared:true});
  await assert.rejects(p.save(draft),/Locked until/);
  const {workspace}=await p.save(draft,reviewed);
  assert.deepEqual(workspace.config,draft);
  assert.equal(p.saved[USAGE].checkpoint.budgets['yt-short'].spent,35*60_000);
  p.open(draft.rules.at(-1),'https://news.example/');
  p.open(draft.rules[0],'https://youtube.com/');
  for(const id of ['news','youtube']) assert.ok(p.snapshot()[id].bindings.some(b=>b.id==='quiet'));
  const edit=p.draft();
  edit.rules.at(-1).enabled=false;
  await assert.rejects(p.save(edit,reviewed),/Locked until/);
  await assert.rejects(p.save(edit),/Locked until/);
  const restarted=await profile(sampleConfig(),p.saved);
  assert.deepEqual(restarted.repo.config(),draft);
});

test('additions consent rejects mixed edits, imported drafts, stale versions and changes in permissions during commit',async()=>{
  const p=await profile(), reviewed={additionsOnly:true}, draft=p.draft();
  p.set(at(10,20));
  draft.rules.push({...draft.rules[0],id:'another',name:'Additional limit'});
  const saved=structuredClone(p.saved);
  for(const change of [
    d=>d.sites[0].exceptions.push('youtube.com/watch*'),
    d=>d.sites.reverse(),d=>d.rules.reverse(),d=>d.rules.pop() && d.rules.shift(),
    d=>d.rules[0].amount++, d=>d.rules.at(-2).members.pop(), d=>d.protection.enabled=false,
    d=>d.general={timerBadge:false}, d=>d.rules.at(-1).id='legacy-rule-aliased'
  ]) {
    const mixed=structuredClone(draft);
    change(mixed);
    await assert.rejects(p.save(mixed,reviewed),/Locked until/);
  }
  await assert.rejects(p.save(draft,{...reviewed,imported:true}),/during the lock/);
  p.wait(()=>p.set(at(12)));
  await assert.rejects(p.save(draft,reviewed),/window changed/);
  assert.deepEqual(p.saved,saved);
  p.wait(null);
  p.set(at(12,20));
  await p.save(draft,reviewed);
  await assert.rejects(p.save(draft,{...reviewed,base:0}),/newer version/);
});

test('locked activation changes only the saved switch, preserves debit and installs shared enforcement',async()=>{
  const cfg=sampleConfig(), id='yt-short';
  cfg.rules.find(rule=>rule.id===id).enabled=false;
  const shared=cfg.rules.find(rule=>rule.id==='morning');
  delete shared.shared; // Multiple saved members also make this a shared rule.
  const p=await profile(cfg),enable=(base,ruleId)=>p.repo.enableRule(7,base,ruleId);

  p.set(at(10,20));
  const desired=p.draft();
  desired.rules.find(rule=>rule.id===id).enabled=true;
  await assert.rejects(p.save(desired),/Locked until/);
  await assert.rejects(p.save(desired,{imported:true}),/Locked until/);
  const {workspace}=await enable(0,id);
  assert.deepEqual(workspace.config,desired);
  assert.deepEqual(workspace.versions.at(-1).summary,['Short-term limit (YouTube) · Status: Off → On']);
  assert.equal(p.saved[USAGE].revision,workspace.revision);
  assert.equal(p.saved[USAGE].checkpoint.budgets[id].spent,35*60_000);
  await assert.rejects(enable(1,id),/already on/);
  await assert.rejects(p.save(withCurrentAccess(workspace.versions[0].config,workspace.config)),/Locked until/);

  p.open(shared,'https://reddit.com/','reddit');
  assert.notEqual(p.snapshot().reddit.state,'blocked');
  const {workspace:second}=await enable(1,shared.id);
  assert.equal(second.config.rules.find(rule=>rule.id===shared.id).enabled,true);
  assert.equal(p.snapshot().reddit.state,'blocked');
  const restarted=await profile(cfg,p.saved);
  assert.equal(restarted.repo.revision(),2);
  assert.equal(restarted.repo.config().rules.find(rule=>rule.id===shared.id).enabled,true);
  assert.equal(restarted.repo.status(7,true).seeds[id].spent,35);
});

test('locked activation rechecks a reopening window and serializes revisions without partial writes',async()=>{
  const p=await profile(), enable=(base,id)=>p.repo.enableRule(7,base,id);
  p.set(at(10,20));
  const stored=structuredClone(p.saved);
  p.wait(()=>p.set(at(12)));
  await assert.rejects(enable(0,'dc-daily'),/not locked by a scheduled editing window/);
  assert.deepEqual(p.saved,stored);
  assert.equal(p.repo.revision(),0);

  p.wait(null);
  p.set(at(12,20));
  p.error(true);
  await assert.rejects(enable(0,'dc-daily'),/Disk full/);
  assert.deepEqual(p.saved,stored);
  assert.equal(p.repo.config().rules.find(rule=>rule.id==='dc-daily').enabled,false);
  p.error(false);
  const [first,stale]=await Promise.allSettled([enable(0,'dc-daily'),enable(0,'dc-entry')]);
  assert.equal(first.status,'fulfilled');
  assert.equal(stale.status,'rejected');
  assert.match(stale.reason.message,/newer version/);
  assert.equal(p.repo.config().rules.find(rule=>rule.id==='dc-entry').enabled,false);
  assert.equal(p.saved[USAGE].revision,1);
});

test('a closed window cannot activate restrictions locked by another policy or on unprotected surfaces',async()=>{
  const cfg=sampleConfig();
  cfg.protection.surfaces=['sites'];
  let policy={readReason:'Classic access prevention is active.'};
  const p=await profile(cfg,{}, {legacyPolicy:()=>policy});
  const enable=(id)=>p.repo.enableRule(7,0,id);
  p.set(at(10,20));
  await assert.rejects(enable('dc-daily'),/Classic access prevention/);
  policy={lockedRuleIds:new Set(['dc-daily'])};
  await assert.rejects(enable('dc-daily'),/blocking/);
  policy={};
  await assert.rejects(enable('morning'),/not locked by a scheduled editing window/);
  await assert.rejects(enable('discord'),/existing website restriction/);
  assert.equal(p.saved[STATE].workspace.revision,0);
});

test('managed replacements and Classic-only sets are not editable saved activation targets',async()=>{
  const config=migrateLegacy({numSets:'2',sites1:'native.example',sites2:'classic.example',
    days1:days,days2:days,times1:'0000-2400',times2:'0000-2400',activeBlock1:true,activeBlock2:true,
    disable1:true,disable2:true,closeTab2:true},{now:at(10,5)}).config;
  config.protection=sampleConfig().protection;
  const p=await profile(config,{}, {managedSets:[1]});
  p.set(at(10,20));
  await assert.rejects(p.repo.enableRule(7,0,ruleId(config,1)),/current Classic or managed settings/);
  await assert.rejects(p.repo.enableRule(7,0,ruleId(config,2)),/existing website restriction/);
  assert.equal(p.saved[STATE].workspace.revision,0);
});

test('moving a locked countdown saves only placement, without unlocking settings or resetting usage',async()=>{
  const config=sampleConfig(), id='yt-short';
  config.protection.accessMode='code';
  const timer={id:'short',visible:true,label:true,size:'1',anchor:'0',offsetX:'2',offsetY:'2'};
  config.rules.find(r=>r.id===id).timer=timer;
  config.rules.find(r=>r.id==='yt-daily').timer={...timer,id:'daily',visible:false};
  const p=await profile(config), position={anchor:'8',offsetX:'-2',offsetY:'-2'};
  p.set(at(10,20));
  assert.equal(await p.repo.moveTimer('yt-daily',position),false);
  assert.equal(await p.repo.moveTimer('removed',position),false);
  assert.equal(await p.repo.moveTimer(id,{...position,offsetX:'Infinity'}),false);
  assert.equal(p.repo.revision(),0);
  const expected=p.draft();
  Object.assign(expected.rules.find(r=>r.id===id).timer,position);
  await assert.rejects(p.save(expected),/Unlock website settings/);
  assert.equal(await p.repo.moveTimer(id,{...position,visible:false,size:'3',badge:false,enabled:false}),true);
  assert.deepEqual(p.repo.config(),expected);
  assert.equal(p.repo.status(7,true).workspace,null);
  await p.repo.unlock(7,p.repo.status(7).challenge.code);
  await assert.rejects(p.save(change(p,60)),/Locked until/);
  const restarted=await profile(config,p.saved);
  assert.deepEqual(restarted.repo.config(),expected);
  assert.equal(restarted.checkpoint().budgets[id].spent,35*60_000);
});

test('an advanced countdown moves under access prevention without editing the other numbered settings',async()=>{
  const config=migrateLegacy({numSets:'2',sites1:'one.example',sites2:'two.example',days1:days,days2:days,
    activeBlock1:true,activeBlock2:true,timerVisible1:true,timerVisible2:true,limitMins1:'30',limitMins2:'60',
    limitPeriod1:'7200',limitPeriod2:'7200',countAllowed2:true},{now:start}).config;
  const p=await profile(config,{}, {legacyPolicy:()=>({readReason:'Access prevention'})});
  const expected=p.draft(), id=ruleId(config,2), position={anchor:'4',offsetX:'35.5',offsetY:'-74'};
  Object.assign(expected.legacy.options,{timerAnchor2:'4',timerOffsetX2:'35.5',timerOffsetY2:'-74'});
  await assert.rejects(p.save(expected),/Access prevention/);
  assert.equal(await p.repo.moveTimer(id,position),true);
  assert.deepEqual(p.repo.config(),expected);
  const restarted=await profile(config,p.saved);
  const timer=restarted.repo.effectiveConfig().rules.find(r=>r.id===id).timer;
  assert.equal(timer.anchor,'4');
  assert.equal(timer.offsetX,'35.5');
  assert.equal(timer.offsetY,'-74');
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

test('restoring a deleted allowance after a break keeps its recovery start and minimum duration',async()=>{
  const config=sampleConfig();
  config.protection.enabled=false;
  const rule=config.rules.find(r=>r.id==='yt-short');
  Object.assign(rule,{method:'regen',earn:1,away:2,awayBasis:'left',minBreak:30,recoveryStart:'delayed'});
  const p=await profile(config);
  p.advance(at(10,15));
  const draft=p.draft();
  draft.rules=draft.rules.filter(r=>r.id!==rule.id);
  await p.save(draft);
  p.advance(at(10,40));
  await p.save(config);
  assert.equal(p.checkpoint().budgets[rule.id].balance,7.5*60_000,
    '35 uninterrupted minutes away, but only five minutes earn credit');
});

test('draft projection uses its captured native usage instead of a later live reset',async()=>{
  const p=await profile(),draft=change(p,38);
  const frozen=p.repo.status(7,true).checkpoint,before=structuredClone(frozen);
  p.advance(at(12));
  const preview=p.repo.inspect(7,draft,frozen).checkpoint;
  assert.equal(preview.time,at(10,5));
  assert.equal(preview.budgets['yt-short'].balance,3*60_000);
  assert.deepEqual(frozen,before,'preview must not change the comparison baseline');

  const live=p.checkpoint(),current=p.repo.inspect(7,draft,live).checkpoint;
  assert.equal(current.budgets['yt-short'].balance,38*60_000);
  assert.deepEqual(p.checkpoint(),live,'preview must not install the draft');
  await p.save(draft);
  assert.deepEqual(p.saved[USAGE].checkpoint,current);
});

test('History restores omitted repeat members independently across a restart',async()=>{
  const makeSite=id=>({id,name:id,patterns:[`${id}.example`],exceptions:[],basis:'open'});
  const rule={id:'shared-repeat',name:'Shared repeat',kind:'repeat',shared:true,enabled:true,members:['owed','partial','remaining'],
    schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}],interval:1,waitSeconds:30,autoStart:false,autoContinue:true,requireFocus:false};
  const config={sites:rule.members.map(makeSite),rules:[rule],protection:{enabled:false,windows:[],surfaces:[]}};
  const p=await profile(config),open=(profile,site)=>profile.open(rule,`https://${site}.example/`,site,site);
  const time=seconds=>at(10,5)+seconds*1000;
  open(p,'owed');
  p.advance(time(30));open(p,'partial');
  p.advance(time(45));open(p,'remaining');
  p.advance(time(60));
  const longer=p.draft();
  longer.rules[0].interval=2;
  await p.save(longer);
  assert.equal(p.snapshot().owed.state,'click','raising the interval does not clear the pending wait');

  for(const site of ['owed','partial']) {
    const draft=p.draft();
    draft.rules[0].members=draft.rules[0].members.filter(id=>id!==site);
    await p.save(draft);
    assert.equal(p.snapshot()[site].state,'allowed');
  }
  p.advance(time(80));
  await p.repo.persist(p.checkpoint());

  const restarted=await profile(config,p.saved,{start:false});
  restarted.set(time(80));
  await restarted.repo.start();
  const prior=restarted.repo.status(7,true).workspace.versions[1].config;
  const draft=withCurrentAccess(prior,restarted.repo.config()),frozen=restarted.checkpoint();
  const {checkpoint}=restarted.repo.inspect(7,draft,frozen);
  const preview=createEngine(draft,{checkpoint});
  preview.apply({type:'open',site:'owed',tab:'owed',url:'https://owed.example/',focused:true});
  assert.equal(preview.snapshot().owed.state,'click','Current usage must include the retired wait');
  assert.deepEqual(restarted.checkpoint(),frozen,'preview leaves the active repeat membership untouched');
  await restarted.save(draft);
  assert.deepEqual(restarted.saved[USAGE].checkpoint,checkpoint);
  for(const site of rule.members) open(restarted,site);
  assert.equal(restarted.snapshot().owed.state,'click','the member still owes its full wait');
  assert.equal(restarted.snapshot().partial.state,'allowed');
  assert.equal(restarted.snapshot().remaining.state,'allowed');
  restarted.advance(time(165));
  assert.equal(restarted.snapshot().remaining.state,'click','the uninterrupted member kept accruing while the others were absent');
  assert.equal(restarted.snapshot().partial.state,'allowed');
  restarted.advance(time(170));
  assert.equal(restarted.snapshot().partial.state,'click','the restored member kept exactly its pre-removal progress');
});

const days=Array(7).fill(true), start=at(10,5);
const ruleId=(config,n)=>'legacy-rule-'+config.legacy.options['timerId'+n].toLowerCase();

function previousProfile(config,checkpoint,retired={}) {
  return {[STATE]:{schema:1,workspace:{format:2,revision:7,config,versions:[{
    revision:7,date:new Date(start).toISOString(),summary:['Saved before single-engine upgrade'],config:withCurrentAccess(config)}]},notices:[],retired},
    [USAGE]:{revision:7,checkpoint}};
}

test('a hybrid profile upgrades once, with physical usage keyed by timer identity and native usage kept intact',async()=>{
  const config=migrateLegacy({numSets:'4',
    sites1:'native.example',activeBlock1:true,days1:days,limitMins1:'40',limitPeriod1:'7200',
    sites2:'retained.example',activeBlock2:true,days2:days,limitMins2:'10',limitPeriod2:'7200',countAllowed2:true,rollover2:true,
    sites3:'authored.example',activeBlock3:true,days3:days,limitMins3:'40',limitPeriod3:'7200',
    sites4:'suspended.example',activeBlock4:true,days4:days,limitMins4:'40',limitPeriod4:'7200',countAllowed4:true},{now:start}).config;
  const [native,retained,managed,suspended]=[1,2,3,4].map(n=>ruleId(config,n));
  const nativeConfig={...config,legacy:undefined,rules:config.rules.filter(r=>r.id===native)};
  const nativeStatistics={start:start-86_400_000,total:123_000};
  const checkpoint=createEngine(nativeConfig,{start,seeds:{[native]:{spent:35,statistics:nativeStatistics}}}).checkpoint();
  // Use distinct physical slots to ensure the old numbered order is not
  // accidentally used as a usage identity.
  const boundary=legacyFixedStart({period:120},start)/1000;
  const lifetime=start/1000-86400;
  const physical={...config.legacy.options,
    timerId1:config.legacy.options.timerId2,timerId2:config.legacy.options.timerId1,
    timedata1:[lifetime,970,boundary,780,start/1000+120,120,0,boundary+7200,start/1000+180],
    timedata2:[lifetime,9999,boundary,9999,0,0,0,boundary+7200,0],
    timedata3:[lifetime,800,boundary,900,0,0,0,boundary+7200,0],
    timedata4:[lifetime,500,-1,400,0,0,0,boundary+7200,0],
    oret:start/1000+60,orlps:boundary,orlc:2};
  const effectiveLegacyOptions=c=>({...c.legacy?.options,sites3:'managed.example',limitMins3:'10'});
  let reads=0;
  const saved=previousProfile(config,checkpoint);
  const originalWorkspace=structuredClone(saved[STATE].workspace);
  const options={managedSets:[3],effectiveLegacyOptions,readLegacyProfile:()=>{reads++;return physical;}};
  const p=await profile(config,saved,options),cp=p.checkpoint();
  assert.equal(saved[STATE].schema,2);
  assert.deepEqual(saved[STATE].workspace,originalWorkspace);
  assert.equal(reads,1);
  assert.deepEqual(cp.statistics[native],nativeStatistics);
  assert.equal(cp.budgets[native].spent,35*60_000);
  assert.deepEqual(cp.statistics[retained],{start:lifetime*1000,total:970_000});
  assert.equal(cp.budgets[retained].spent,780_000);
  assert.equal(cp.budgets[retained].carry,120_000);
  assert.equal(cp.budgets[retained].balance,0);
  assert.equal(cp.lockdowns[retained],start+120_000);
  assert.deepEqual(cp.overrideUsage,{until:start+60_000,periodStart:boundary,count:2});
  const effective=p.repo.effectiveConfig();
  const byId=id=>effective.rules.find(rule=>rule.id===id),site=id=>byId(id).members[0];
  assert.equal(cp.sites[site(retained)].minBlockUntil,start+180_000);
  assert.equal(cp.sites[site(suspended)].accountingSuspended,true);
  assert.equal(cp.budgets[managed].capacity,600_000);
  assert.equal(cp.budgets[managed].balance,0);
  p.open(byId(retained),'https://retained.example/');
  p.open(byId(managed),'https://managed.example/');
  assert.equal(p.snapshot()[site(retained)].state,'blocked');
  assert.equal(p.snapshot()[site(managed)].state,'blocked');
  p.advance(at(10,9));
  assert.equal(p.snapshot()[site(retained)].state,'blocked','expiry of temporary holds does not refill the exhausted budget');
  await p.repo.persist(p.checkpoint());
  const restarted=await profile(config,saved,{...options,readLegacyProfile:()=>assert.fail('schema2 must never sample physical usage')});
  assert.equal(restarted.repo.revision(),7);
  assert.equal(restarted.repo.status(7,true).workspace.versions.length,1);
  assert.equal(restarted.checkpoint().budgets[retained].spent,saved[USAGE].checkpoint.budgets[retained].spent);
  assert.equal(restarted.checkpoint().sites[site(suspended)].accountingSuspended,true);
});

test('rejected storage leaves the schema1 profile intact and the upgrade can be retried',async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'advanced.example',activeBlock1:true,days1:days,limitMins1:'10',limitPeriod1:'7200',countAllowed1:true}).config;
  const id=ruleId(config,1),boundary=legacyFixedStart({period:120},start)/1000;
  const saved=previousProfile(config,createEngine({sites:config.sites,rules:[]},{start}).checkpoint());
  const original=structuredClone(saved);
  const physical={...config.legacy.options,timedata1:[start/1000-900,800,boundary,600,0,0,0,boundary+7200,0]};
  const p=await profile(config,saved,{start:false,refuse:true,readLegacyProfile:()=>physical});
  await assert.rejects(p.repo.start(),/Disk full/);
  assert.deepEqual(saved,original);
  p.error(false);
  await p.repo.start();
  assert.equal(saved[STATE].schema,2);
  assert.equal(p.checkpoint().budgets[id].balance,0);
  assert.equal(saved[STATE].workspace.versions.length,1);
});

test('schema1 managed copies cannot resurface through History or settings export after withdrawal',async()=>{
  const policy={sites1:'admin-only.example',setName1:'Administrator budget',limitMins1:'15',limitPeriod1:'3600',
    sitesURL2:'https://administrator.example/list',passwordSetSpec2:'admin-credential',
    sites4:'managed-password.example',blockURL4:'password.html?$S&$U',passwordSetSpec4:'other-admin-credential',
    setName5:'Copied label'};
  const imported=migrateLegacy({numSets:'5',activeBlock1:true,days1:days,sites2:'hosted-copy.example',
    sites3:'work.example',activeBlock3:true,days3:days,limitMins3:'40',limitPeriod3:'3600',
    activeBlock4:true,days4:days,sites5:'deleted.example',activeBlock5:true,days5:days,times5:'0000-0100',...policy},{now:start}).config;
  assert.ok(imported.legacy.converted.includes(5));
  const deleted=imported.rules.find(rule=>rule.legacySet===5);
  imported.rules=imported.rules.filter(rule=>rule!==deleted);
  imported.legacy.order=imported.legacy.order.filter(id=>id!==deleted.id);
  imported.sites.find(s=>s.patterns.includes('admin-only.example')).patterns.push('independent-alias.example');
  const authored=imported.rules.find(rule=>rule.legacySet===3);
  authored.name='My work allowance'; authored.amount=27;
  const checkpoint=createEngine({...imported,legacy:undefined,rules:[authored]},{start}).checkpoint();
  const saved=previousProfile(imported,checkpoint);
  const prior=migrateLegacy({numSets:'3',sites1:'authored-earlier.example',activeBlock1:true,days1:days,
    limitMins1:'20',limitPeriod1:'3600'},{now:start}).config;
  saved[STATE].workspace.versions.unshift({revision:0,date:new Date(start).toISOString(),summary:['Authored before policy'],config:withCurrentAccess(prior)});
  const options={managedSets:[1,2,4,5],managedOptions:Object.keys(policy),managedValues:policy,
    effectiveLegacyOptions:c=>({...c.legacy.options,...policy})};
  const managed=await profile(imported,saved,options);
  assert.equal(managed.repo.effectiveConfig().rules.find(rule=>rule.legacySet===1).classicPolicy.sites,policy.sites1);
  const leaks=/admin-only|Administrator budget|administrator\.example|hosted-copy\.example|admin-credential|managed-password\.example|Copied label/i;
  assert.doesNotMatch(JSON.stringify(saved[STATE].workspace),leaks);
  const withdrawn=await profile(imported,saved);
  assert.equal(withdrawn.repo.effectiveConfig().rules.some(rule=>rule.legacySet===1),false);
  assert.equal(withdrawn.repo.effectiveConfig().rules.some(rule=>rule.legacySet===5),false);
  assert.equal(withdrawn.repo.config().legacy.options.sites5,'deleted.example');
  assert.equal(withdrawn.repo.config().rules.find(rule=>rule.id===authored.id).amount,27);
  assert.ok(withdrawn.repo.config().sites.some(site=>site.patterns.includes('independent-alias.example')));
  const [authoredHistory,cleanHistory]=withdrawn.repo.status(7,true).workspace.versions;
  assert.equal(authoredHistory.config.legacy.options.sites1,'authored-earlier.example');
  const edited=withdrawn.draft();
  edited.rules.find(rule=>rule.id===authored.id).name='Temporary name';
  await withdrawn.save(edited);
  await withdrawn.save(withCurrentAccess(cleanHistory.config,withdrawn.repo.config()));
  const text=exportSettings(withdrawn.repo.config(),{includePasswords:true});
  assert.doesNotMatch(text,leaks);
  const restored=parseImport(text).config;
  assert.equal(restored.rules.find(rule=>rule.id===authored.id).name,'My work allowance');
  assert.ok(restored.sites.some(site=>site.patterns.includes('independent-alias.example')));
});

test('a converted Classic lockdown changes owner without erasing independent website lockdowns',async()=>{
  const {config}=migrateLegacy({numSets:'2',sites1:'converted.example independent.example',activeBlock1:true,days1:days,times1:'0000-0100',
    sites2:'independent.example',activeBlock2:true,days2:days,times2:'0000-0100'},{now:start});
  const [one,two]=config.rules, id=one.id;
  const projected=one.members.find(site=>!two.members.includes(site)), independent=two.members[0];
  const timerUntil=at(10,20),siteUntil=at(10,25);
  const cp=createEngine({...config,legacy:undefined},{start,seeds:{[id]:{statistics:{start,total:0}}}}).checkpoint();
  cp.sites[projected].lockdownUntil=timerUntil; cp.sites[independent].lockdownUntil=siteUntil;
  const physical={...config.legacy.options,timedata1:[start/1000,0,0,0,timerUntil/1000,0,0,0,0]};
  const p=await profile(config,previousProfile(config,cp),{readLegacyProfile:()=>physical});
  assert.equal(p.checkpoint().lockdowns[id],timerUntil);
  assert.equal(p.checkpoint().sites[projected].lockdownUntil,null);
  assert.equal(p.checkpoint().sites[independent].lockdownUntil,siteUntil);
  p.setLockdowns([id],null);
  p.open({...one,members:[projected]},'https://converted.example/');
  p.open(two,'https://independent.example/');
  assert.equal(p.snapshot()[projected].state,'allowed');
  assert.equal(p.snapshot()[independent].state,'blocked');
});

for(const previouslyClassic of [false,true]) test(`schema1 usage follows the previous ${previouslyClassic?'managed Classic':'native'} owner`,async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'handoff.example',activeBlock1:true,days1:days,
    limitMins1:'30',limitPeriod1:'3600'},{now:start}).config;
  const id=ruleId(config,1),nativeStat={start:at(8),total:640_000},classicStat={start:at(7),total:990_000};
  const cp=createEngine({...config,legacy:undefined,rules:previouslyClassic?[]:config.rules},
    {start,seeds:{[id]:{spent:24,statistics:nativeStat}}}).checkpoint();
  const raw={...config.legacy.options,timedata1:[classicStat.start/1000,classicStat.total/1000,
    legacyFixedStart({period:60},start)/1000,18*60,0,0,0,0,0]};
  const management=previouslyClassic?{}:{managedSets:[1],effectiveLegacyOptions:c=>({...c.legacy.options,limitMins1:'20'})};
  const p=await profile(config,previousProfile(config,cp),{...management,readLegacyProfile:()=>raw});
  assert.equal(p.checkpoint().budgets[id].spent,(previouslyClassic?18:24)*60_000);
  assert.deepEqual(p.checkpoint().statistics[id],previouslyClassic?classicStat:nativeStat);
});

test('schema1 upgrade credits a scheduled grant crossed during downtime only once',async()=>{
  const site={id:'grant',name:'Grant',patterns:['grant.example'],exceptions:[],basis:'open'};
  const rule={id:'scheduled-grant',name:'Scheduled grant',kind:'budget',enabled:true,members:[site.id],
    schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}],method:'scheduled',amount:5,
    grants:[{days:[0,1,2,3,4,5,6],time:'12:00',amount:1}]};
  const config={sites:[site],rules:[rule],protection:{enabled:false,windows:[],surfaces:[]}};
  const checkpoint=createEngine(config,{start:at(11,55)}).checkpoint();
  delete checkpoint.elapsedTime;
  delete checkpoint.civilHighWater;
  const saved=previousProfile(config,checkpoint);
  const p=await profile(config,saved,{start:false});
  p.set(at(12,5));
  await p.repo.start();
  assert.equal(p.checkpoint().budgets[rule.id].balance,60_000);

  p.advance(at(11,55),{elapsed:0});
  await p.repo.persist(p.checkpoint());
  const restarted=await profile(config,saved,{start:false});
  restarted.set(at(11,55));
  await restarted.repo.start();
  restarted.advance(at(12));
  assert.equal(restarted.checkpoint().budgets[rule.id].balance,60_000,'rewinding and restarting cannot credit noon a second time');
});

test('schema1 upgrade imports a live physical override after a backward wall clock correction',async()=>{
  const now=at(10,3),until=at(10,12),oldTime=at(11);
  const config=migrateLegacy({numSets:'2',sites1:'native-override.example',activeBlock1:true,days1:days,times1:'0000-2400',
    sites2:'classic-override.example',activeBlock2:true,days2:days,times2:'0000-2400',allowOverride2:true},{now}).config;
  config.rules[0].allowOverride=true;
  config.legacy.options.clockOffset='15';
  const cp=createEngine({sites:[],rules:[]},{start:oldTime}).checkpoint();
  delete cp.overrideUsage;
  const physical={...config.legacy.options,oret:until/1000+15*60,orlps:at(10)/1000,orlc:2};
  const p=await profile(config,previousProfile(config,cp),{start:false,readLegacyProfile:()=>physical});
  p.set(now);
  await p.repo.start();
  assert.deepEqual(p.checkpoint().overrideUsage,{until,periodStart:physical.orlps,count:2});
  const [native,classic]=p.repo.effectiveConfig().rules;
  const states=()=>[native,classic].map(rule=>p.snapshot()[rule.members[0]].state);
  p.open(native,'https://native-override.example/');
  p.open(classic,'https://classic-override.example/');
  assert.deepEqual(states(),['allowed','allowed']);
  p.advance(until-1000);
  assert.deepEqual(states(),['allowed','allowed']);
  p.advance(until);
  assert.deepEqual(states(),['blocked','blocked']);
});

test('schema1 physical lockdown and minimum block last until their current wall deadlines after a rewind',async()=>{
  const now=at(10,3),oldTime=at(11),lock=at(10,8),minimum=at(10,12);
  const config=migrateLegacy({numSets:'2',
    sites1:'native-hold.example',activeBlock1:true,days1:days,times1:'0000-0100',
    sites2:'classic-hold.example',activeBlock2:true,days2:days,times2:'0000-0100',minBlock2:'1'},{now}).config;
  config.legacy.options.clockOffset='15';
  const cp=createEngine({...config,legacy:undefined},{start:oldTime}).checkpoint();
  const physical={...config.legacy.options,
    timedata1:[at(8,15)/1000,0,0,0,lock/1000+900,0,0,0,0],
    timedata2:[at(8,15)/1000,0,0,0,lock/1000+900,0,0,0,minimum/1000+900]};
  const p=await profile(config,previousProfile(config,cp),{start:false,readLegacyProfile:()=>physical});
  p.set(now);
  await p.repo.start();
  const [native,classic]=p.repo.effectiveConfig().rules;
  p.open(native,'https://native-hold.example/');
  p.open(classic,'https://classic-hold.example/');
  const states=()=>[native,classic].map(rule=>p.snapshot()[rule.members[0]].state);
  assert.deepEqual(states(),['blocked','blocked']);
  p.advance(lock-1000);
  assert.deepEqual(states(),['blocked','blocked']);
  p.advance(lock);
  assert.deepEqual(states(),['allowed','blocked']);
  p.advance(minimum-1000);
  assert.deepEqual(states(),['allowed','blocked']);
  p.advance(minimum);
  assert.deepEqual(states(),['allowed','allowed']);
});

test('schema1 upgrade preserves native repeat waits and progress and recovers missing Statistics from Classic',async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'pending.example',activeBlock1:true,days1:days,times1:'0000-2400'},{now:start}).config;
  const [pending]=config.sites,progress={...pending,id:'progress',name:'Progress',patterns:['progress.example']},[rule]=config.rules;
  config.sites.push(progress);
  rule.members.push(progress.id);
  Object.assign(rule,{kind:'repeat',interval:2,waitSeconds:30,autoStart:false,autoContinue:true,requireFocus:false});
  const cp=createEngine(config,{start}).checkpoint();
  delete cp.statistics;
  // The pending site already owed a wait when the interval was increased.
  cp.sites[pending.id].repeats[rule.id]={counted:60_000,due:true};
  cp.sites[progress.id].repeats[rule.id]={counted:90_000,due:false};
  const physical={...config.legacy.options,timedata1:[at(8)/1000,540,0,0,0,0,0,0,0]};
  const p=await profile(config,previousProfile(config,cp),{readLegacyProfile:()=>physical});
  assert.deepEqual(p.checkpoint().statistics[rule.id],{start:at(8),total:540_000});
  p.open(rule,'https://pending.example/');
  p.open(rule,'https://progress.example/',progress.id,'progress-tab');
  assert.equal(p.snapshot()[pending.id].state,'click');
  assert.equal(p.snapshot()[progress.id].state,'allowed');
  p.advance(start+29_000);
  assert.equal(p.snapshot()[progress.id].state,'allowed');
  p.advance(start+30_000);
  assert.equal(p.snapshot()[progress.id].state,'click');
});

test('schema1 upgrade recovers missing Statistics without replacing native budget debit',async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'native-budget.example',activeBlock1:true,days1:days,
    limitMins1:'30',limitPeriod1:'3600'},{now:start}).config;
  const [rule]=config.rules;
  const cp=createEngine(config,{start,seeds:{[rule.id]:{spent:12}}}).checkpoint();
  delete cp.statistics[rule.id];
  const physical={...config.legacy.options,timedata1:[at(8)/1000,540,at(10)/1000,27*60,0,0,0,0,0]};
  const p=await profile(config,previousProfile(config,cp),{readLegacyProfile:()=>physical});
  assert.deepEqual(p.checkpoint().statistics[rule.id],{start:at(8),total:540_000});
  assert.equal(p.checkpoint().budgets[rule.id].balance,18*60_000);
});

test('a removed managed non-budget retains its lockdown and shifted Statistics across restarts',async()=>{
  const config=migrateLegacy({}).config, timer='12345678-1234-4567-89ab-123456789abc',id='legacy-rule-'+timer;
  const shift=15*60_000,until=at(10,20),stat={start:at(8)+shift,total:987_000};
  const policy={numSets:'1',timerId1:timer,setName1:'Administrators only',sites1:'schedule.example',times1:'0000-0100',clockOffset:'15'};
  const managed={managedSets:[1],managedOptions:Object.keys(policy),effectiveLegacyOptions:()=>policy,
    seeds:{[id]:{statistics:stat,lockdownUntil:until}}};
  const first=await profile(config,{},managed);
  assert.equal(first.repo.effectiveConfig().rules[0].kind,'block');
  const removed=await profile(config,first.saved);
  assert.deepEqual([...removed.repo.retiredStatistics()],[{id,...stat,clockShift:shift,legacySet:1,name:undefined}]);
  assert.equal(removed.checkpoint().lockdowns[id],undefined);
  assert.doesNotMatch(JSON.stringify(removed.saved[STATE]),/Administrators only|schedule\.example/);
  const resetAt=at(10,6);
  removed.set(resetAt);await removed.restartStatistics([id]);
  const stillRemoved=await profile(config,first.saved);
  assert.deepEqual([...stillRemoved.repo.retiredStatistics()],[{id,start:resetAt+shift,total:0,clockShift:shift,legacySet:1,name:undefined}]);
  const reinstalled=await profile(config,first.saved,managed);
  assert.deepEqual([...reinstalled.repo.retiredStatistics()],[]);
  assert.equal(reinstalled.checkpoint().lockdowns[id],until);
  assert.deepEqual(reinstalled.checkpoint().statistics[id],{start:resetAt+shift,total:0});
});

for(const resetInPhysical of [true,false]) test(`schema1 rollover merges two observed samples, including the ${resetInPhysical?'physical':'archived'} zero reset`,async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'rollover.example',activeBlock1:true,days1:days,
    limitMins1:'30',limitPeriod1:'3600',rollover1:true,countAllowed1:true},{now:start}).config;
  const id=ruleId(config,1),{classicGeneral,classicPolicy,...source}=compileInstalledRules(config).rules[0];
  const rule={...source,members:[]};
  const archive=createEngine({sites:[],rules:[rule]},{start,seeds:{[id]:{spent:14,carry:resetInPhysical?9:0,trackedCarry:5}}}).checkpoint();
  const empty=createEngine({sites:[],rules:[]},{start}).checkpoint();
  const retired={[id]:{config:{sites:[],rules:[rule]},checkpoint:archive}};
  const boundary=legacyFixedStart(rule,start)/1000;
  const physical={...config.legacy.options,timedata1:[start/1000,0,boundary,600,0,resetInPhysical?0:300,720,boundary+3600,0]};
  const p=await profile(config,previousProfile(config,empty,retired),{readLegacyProfile:()=>physical});
  const budget=p.checkpoint().budgets[id];
  assert.equal(budget.spent,14*60_000);
  assert.equal(budget.carry,0);
  assert.equal(budget.legacyTrackedCarry,5*60_000);
  assert.equal(budget.balance,16*60_000);
});

test('a fresh physical profile keeps advanced usage, whereas an options-only import cannot seed any usage',async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'advanced.example',activeBlock1:true,days1:days,limitMins1:'10',limitPeriod1:'7200',countAllowed1:true}).config;
  const id=ruleId(config,1),boundary=legacyFixedStart({period:120},start)/1000;
  const physical={...config.legacy.options,timedata1:[start/1000-900,800,boundary,600,start/1000+120,0,0,boundary+7200,start/1000+180]};
  const local=await profile(config,{}, {readLegacyProfile:()=>physical});
  assert.equal(local.checkpoint().budgets[id].balance,0);
  assert.equal(local.checkpoint().lockdowns[id],start+120_000);
  const other=await profile(migrateLegacy({}).config);
  const imported=migrateLegacy(physical,{source:'options-only',now:start}).config;
  await other.save(imported);
  assert.equal(other.checkpoint().budgets[id].spent,0);
  assert.equal(other.checkpoint().statistics[id].total,0);
  assert.equal(other.checkpoint().lockdowns[id],undefined);
  assert.ok(!/timedata\d|classicPolicy|classicGeneral/.test(JSON.stringify(other.saved[STATE].workspace.versions)));
});

test('first Classic import archives lifetime Statistics from a cleared slot without installing a restriction',async()=>{
  const physical={numSets:'1',timerId1:'01010101-0101-4101-8101-010101010101',clockOffset:'15',
    sites1:'',timedata1:[at(8,15)/1000,540,0,0,0,0,0,0,0]};
  const {config,seeds}=migrateLegacy(physical,{now:start});
  const p=await profile(config,{}, {seeds,readLegacyProfile:()=>physical});
  const id=ruleId(config,1),expected={id,start:at(8,15),total:540_000,clockShift:15*60_000,legacySet:1,name:'Block Set 1'};
  const assertArchived=profile=>{
    assert.deepEqual(profile.repo.effectiveConfig().rules,[]);
    assert.deepEqual(profile.checkpoint().budgets,{});
    assert.deepEqual(profile.checkpoint().statistics,{});
    assert.deepEqual([...profile.repo.retiredStatistics()],[expected]);
  };
  assertArchived(p);
  const restarted=await profile(config,p.saved,{readLegacyProfile:()=>assert.fail('the archived Statistics must not require another Classic import')});
  assertArchived(restarted);
});

test('schema1 recovers cleared-slot Statistics without installing rules or undoing an archived restart',async()=>{
  const config=migrateLegacy({numSets:'2',clockOffset:'15'},{now:start}).config;
  const [first,second]=[1,2].map(n=>ruleId(config,n));
  const offset=15*60_000,reset={start:at(10,15),total:0};
  const physical={...config.legacy.options,
    timerId1:config.legacy.options.timerId2,timerId2:config.legacy.options.timerId1,
    timedata1:[at(7,15)/1000,800,at(10)/1000,600,0,0,0,0,0],
    timedata2:[at(8,15)/1000,540,at(10)/1000,600,0,0,0,0,0]};
  const checkpoint=createEngine(config,{start}).checkpoint();
  const saved=previousProfile(config,checkpoint,{[second]:{
    config:{sites:[],rules:[{id:second,legacySet:2,classicClockShift:offset}]},
    checkpoint:{...checkpoint,statistics:{[second]:reset}}
  }});
  const expectArchived=p=>{
    assert.deepEqual(p.repo.effectiveConfig().rules,[]);
    assert.deepEqual(p.checkpoint().budgets,{});
    assert.deepEqual(p.checkpoint().statistics,{});
    const rows=new Map([...p.repo.retiredStatistics()].map(row=>[row.id,row]));
    assert.deepEqual(rows,new Map([
      [first,{id:first,start:at(8,15),total:540_000,clockShift:offset,legacySet:1,name:'Block Set 1'}],
      [second,{id:second,...reset,clockShift:offset,legacySet:2,name:'Block Set 2'}]
    ]));
  };
  expectArchived(await profile(config,saved,{managedSets:new Set(),readLegacyProfile:()=>physical}));
  expectArchived(await profile(config,saved,{readLegacyProfile:()=>assert.fail('cleared Statistics should survive without the physical row')}));
});

test('a removed advanced allowance is archived by native identity and restored without a physical sample',async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'budget.example',activeBlock1:true,days1:days,limitMins1:'40',limitPeriod1:'7200',rollover1:true,countAllowed1:true},{now:start}).config;
  const id=ruleId(config,1),initialStat={start:start-86_400_000,total:600_000};
  const seeds={[id]:{spent:17,carry:2,trackedCarry:23,statistics:initialStat}};
  const p=await profile(config,{}, {seeds});
  const moved=migrateLegacy({...config.legacy.options,limitMins1:'',limitPeriod1:'',times1:'0000-0100'},{now:start}).config;
  await p.save(moved);
  assert.equal(p.checkpoint().budgets[id],undefined);
  await p.save(migrateLegacy({}).config);
  const restarted=await profile(config,p.saved,{readLegacyProfile:()=>assert.fail('removed timer must not trigger a physical read')});
  const draft=withCurrentAccess(restarted.repo.status(7,true).workspace.versions[0].config,restarted.repo.config());
  const preview=restarted.repo.inspect(7,draft,restarted.checkpoint()).checkpoint;
  assert.equal(preview.budgets[id].balance,25*60_000);
  await restarted.save(draft);
  assert.deepEqual(restarted.saved[USAGE].checkpoint,preview);
  const restored=restarted.checkpoint();
  assert.deepEqual(restored.statistics[id],initialStat);
  assert.equal(restored.budgets[id].spent,17*60_000);
  assert.equal(restored.budgets[id].carry,2*60_000);
  assert.equal(restored.budgets[id].legacyTrackedCarry,23*60_000);
  assert.ok(!/classicBudget|classicPolicy|classicGeneral/.test(JSON.stringify(restarted.saved[STATE].retired)));
});

test('a schema1 Classic-only archive restores its saved allowance and Statistics after the timer is gone',async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'retired.example',activeBlock1:true,days1:days,limitMins1:'40',limitPeriod1:'7200',rollover1:true,countAllowed1:true},{now:start}).config;
  const id=ruleId(config,1),rule=compileInstalledRules(config).rules.find(r=>r.id===id);
  const {classicPolicy,classicGeneral,...oldRule}=rule;
  oldRule.members=[];
  const statistics={start:start-86_400_000,total:1_020_000};
  const sampled=createEngine({sites:[],rules:[oldRule]},{start,seeds:{[id]:{spent:17,carry:2,trackedCarry:23}}}).checkpoint();
  const deleted=migrateLegacy({}).config,checkpoint=createEngine(deleted,{start}).checkpoint();
  const old={config:{sites:[],rules:[{...oldRule,kind:'block'}]},checkpoint:{...checkpoint,statistics:{[id]:statistics}},
    classicBudget:{rule:oldRule,budget:sampled.budgets[id],sourceStart:sampled.budgets[id].legacyStart}};
  const saved=previousProfile(deleted,checkpoint,{[id]:old});
  saved[STATE].workspace.versions.unshift({revision:0,date:new Date(start).toISOString(),summary:['Deleted set'],config:withCurrentAccess(config)});
  const p=await profile(deleted,saved);
  assert.ok(!/classicBudget|classicPolicy|classicGeneral/.test(JSON.stringify(saved[STATE].retired)));
  await p.save(withCurrentAccess(p.repo.status(7,true).workspace.versions[0].config,p.repo.config()));
  assert.equal(p.checkpoint().budgets[id].spent,17*60_000);
  assert.equal(p.checkpoint().budgets[id].carry,2*60_000);
  assert.equal(p.checkpoint().budgets[id].legacyTrackedCarry,23*60_000);
  assert.deepEqual(p.checkpoint().statistics[id],statistics);
});

test('schema1 upgrades an exhausted converted hourly allowance after a +15-minute Advanced clock handoff',async()=>{
  const original=migrateLegacy({numSets:'1',sites1:'hourly.example',activeBlock1:true,days1:days,
    limitMins1:'10',limitPeriod1:'3600',rollover1:true},{now:start}).config;
  const [rule]=original.rules, {id}=rule, lifetime=legacyFixedStart({period:60},start)-86_400_000;
  const native=createEngine({...original,legacy:undefined},{start,seeds:{
    [id]:{statistics:{start:lifetime,total:900_000},spent:10,carry:0,trackedCarry:0}
  }}).checkpoint();
  const shift=15*60_000;
  const advanced=migrateLegacy({...original.legacy.options,clockOffset:'15'},{now:start}).config;
  const currentPeriod=legacyFixedStart({period:60,classicClockShift:shift},start);
  // The hybrid writer kept the retired native checkpoint on its old clock
  // but projected the reached debit into the new Classic period.
  const retired={[id]:{config:{sites:original.sites.map(({id,basis})=>({id,basis})),rules:[rule]},
    checkpoint:{...native,sites:{}}}};
  const physical={...advanced.legacy.options,timedata1:[lifetime/1000,900,(currentPeriod+shift)/1000,600,0,0,0,
    (currentPeriod+shift)/1000+3600,0]};
  const saved=previousProfile(advanced,native,retired);
  saved[STATE].workspace.versions.unshift({
    revision:6,date:new Date(start-60_000).toISOString(),summary:['Converted hourly allowance'],config:withCurrentAccess(original)
  });
  const p=await profile(advanced,saved,{readLegacyProfile:()=>physical});
  const [installed]=p.repo.effectiveConfig().rules;
  assert.equal(saved[STATE].schema,2);
  assert.equal(p.checkpoint().budgets[id].spent,600_000);
  assert.equal(p.checkpoint().budgets[id].balance,0);
  assert.equal(p.checkpoint().budgets[id].reset,currentPeriod+3_600_000);
  p.open(installed,'https://hourly.example/');
  assert.equal(p.snapshot()[installed.members[0]].state,'blocked');
  p.advance(currentPeriod+3_600_000);
  assert.equal(p.snapshot()[installed.members[0]].state,'allowed');
});

test('schema1 retired Advanced Statistics use their owning version’s offset, not the cleared slot’s current offset',async()=>{
  const original=migrateLegacy({numSets:'1',clockOffset:'60',sites1:'advanced.example',activeBlock1:true,
    closeTab1:true,days1:days,times1:'0000-0100'},{now:start}).config;
  const id=ruleId(original,1),actualStart=at(8),total=720_000;
  const cleared=migrateLegacy({numSets:'1',timerId1:original.legacy.options.timerId1,clockOffset:'15'},{now:start}).config;
  const checkpoint=createEngine(cleared,{start}).checkpoint();
  const row={config:{sites:[],rules:[{id,kind:'block',legacySet:1,members:[]}]},
    checkpoint:{...checkpoint,statistics:{[id]:{start:at(9),total}}}};
  const saved=previousProfile(cleared,checkpoint,{[id]:row});
  saved[STATE].workspace.versions.unshift({
    revision:6,date:new Date(start-60_000).toISOString(),summary:['Advanced set'],config:withCurrentAccess(original)
  });
  await profile(cleared,saved);
  const p=await profile(cleared,saved,{readLegacyProfile:()=>assert.fail('archived offset must not depend on Classic storage')});
  const [archived]=p.repo.retiredStatistics();
  assert.equal(archived.start-archived.clockShift,actualStart);
  assert.equal(archived.total,total);

  const draft=withCurrentAccess(p.repo.status(7,true).workspace.versions[0].config,p.repo.config());
  draft.legacy.options.clockOffset='15';
  await p.save(draft);
  assert.deepEqual(p.checkpoint().statistics[id],{start:at(8,15),total});
});

for(const [description,restarted,removedAt,clockOffset='60',currentOffset=clockOffset] of [
  ['Restart All',true],
  ['an unused Advanced set in a cleared slot',false],
  ['an unused Advanced set whose slot was removed',false,at(10)],
  ['Restart All before removing a cleared slot',true,at(10,4)],
  ['an unused Advanced set whose cleared slot was removed later',false,at(11)],
  ['Restart All after turning off a negative clock offset',true,null,'-60',''],
  ['an unused Advanced set after turning off a positive clock offset',false,null,'60','']
]) test(`schema1 retired Statistics keep the start of ${description}`,async()=>{
  const createdAt=at(9,55),clearedAt=at(10),wallStart=restarted?at(10,2,7)+345:createdAt;
  const shift=Number(clockOffset)*60_000,physicalShift=Number(currentOffset)*60_000;
  const original=migrateLegacy({numSets:'2',clockOffset,sites2:'cleared.example',activeBlock2:true,
    closeTab2:true,days2:days,times2:'0000-0100'},{now:createdAt}).config;
  const {timerId1,timerId2}=original.legacy.options;
  const cleared=migrateLegacy({numSets:'2',timerId1,timerId2,clockOffset},{now:clearedAt}).config;
  const changedAt=removedAt ?? (currentOffset!==clockOffset?at(10,1):clearedAt);
  const current=removedAt?migrateLegacy({numSets:'1',timerId1,clockOffset:currentOffset},{now:changedAt}).config:
    currentOffset===clockOffset?cleared:migrateLegacy({...cleared.legacy.options,clockOffset:currentOffset},{now:changedAt}).config;
  const id=ruleId(original,2),checkpoint=createEngine(current,{start:clearedAt}).checkpoint();
  const retired={[id]:{config:{sites:[],rules:[{id,legacySet:2,members:[],kind:'block'}]},checkpoint:{
    ...checkpoint,statistics:{[id]:{start:wallStart+(restarted?0:shift),total:0}}
  }}};
  // Removing slot 2 leaves these old keys in storage, outside numSets.
  const physical={...current.legacy.options,timerId2:timerId2.toUpperCase(),
    timedata2:[Math.floor((wallStart+(restarted?physicalShift:shift))/1000),0,0,0,0,0,0,0,0]};
  const saved=previousProfile(current,checkpoint,retired),versions=saved[STATE].workspace.versions;
  versions[0].date=new Date(changedAt).toISOString();
  if(changedAt>clearedAt) versions.unshift({
    revision:6,date:new Date(clearedAt).toISOString(),summary:['Cleared Advanced set'],config:withCurrentAccess(cleared)
  });
  versions.unshift({
    revision:5,date:new Date(createdAt).toISOString(),summary:['Advanced set'],config:withCurrentAccess(original)
  });
  const currentTime=Math.max(start,changedAt+60_000);
  const first=await profile(current,saved,{start:false,readLegacyProfile:()=>physical});
  first.set(currentTime);
  await first.repo.start();
  const p=await profile(current,saved,{start:false,readLegacyProfile:()=>assert.fail('the upgraded row must not need the Classic slot')});
  p.set(currentTime);
  await p.repo.start();
  const [archived]=p.repo.retiredStatistics();
  assert.equal(archived.id,id);
  assert.equal(archived.start-archived.clockShift,wallStart);
  assert.equal(archived.total,0);
  const draft=withCurrentAccess(p.repo.status(7,true).workspace.versions[0].config,p.repo.config());
  await p.save(draft);
  assert.deepEqual(p.checkpoint().statistics[id],{start:wallStart+shift,total:0});
});

test('a schema1 sample in an already reached period survives a correction into the preceding period',async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'clock.example',activeBlock1:true,days1:days,limitMins1:'10',limitPeriod1:'3600',countAllowed1:true},{now:start}).config;
  const id=ruleId(config,1),effectiveRule=compileInstalledRules(config).rules.find(r=>r.id===id),
    {classicPolicy,classicGeneral,...rule}=effectiveRule;
  rule.members=[];
  const sample=(time,spent)=> {
    const budget=createEngine({sites:[],rules:[rule]},{start:time,seeds:{[id]:{spent}}}).checkpoint().budgets[id];
    return {rule,budget,sourceStart:budget.legacyStart};
  };
  const checkpoint=createEngine({sites:[],rules:[]},{start}).checkpoint();
  const retired={config:{sites:[],rules:[{id,kind:'block',members:[],legacySet:1}]},checkpoint,
    classicBudgets:[sample(start,10),sample(at(11,5),10)]};
  const saved=previousProfile(config,checkpoint,{[id]:retired});
  const physical={...config.legacy.options,timedata1:[start/1000-3600,1000,legacyFixedStart({period:60},start)/1000,600,0,0,0,0,0]};
  const p=await profile(config,saved,{readLegacyProfile:()=>physical});
  const installed=p.repo.effectiveConfig().rules.find(r=>r.id===id);
  p.open(installed,'https://clock.example/');
  assert.equal(p.snapshot()[installed.members[0]].state,'blocked');
  p.advance(at(11,5));
  assert.equal(p.snapshot()[installed.members[0]].state,'blocked');
  p.advance(at(12,5));
  assert.equal(p.snapshot()[installed.members[0]].state,'allowed');
});

test('schema1 cannot refill another hourly budget from a retired timer’s projected rollover end',async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'exhausted.example',activeBlock1:true,days1:days,
    limitMins1:'10',limitPeriod1:'3600'},{now:start}).config;
  const [active]=config.rules;
  const cp=createEngine(config,{start,seeds:{[active.id]:{spent:10}}}).checkpoint();
  const former=migrateLegacy({numSets:'1',timerId1:'01010101-0101-4101-8101-010101010101',
    sites1:'former.example',activeBlock1:true,closeTab1:true,days1:days,limitMins1:'10',limitPeriod1:'3600',
    rollover1:true},{now:start}).config;
  const {classicPolicy,classicGeneral,...rule}=compileInstalledRules(former).rules[0];
  rule.members=[];
  const midnight=at(24),budget=createEngine({sites:[],rules:[rule]},{start,
    seeds:{[rule.id]:{spent:10,rolloverEnd:midnight}}}).checkpoint().budgets[rule.id];
  // Older builds captured an hourly debit but also reported midnight minus
  // one hour as observed, even though the rollover was still from a daily cap.
  const retired={[rule.id]:{config:{sites:[],rules:[{id:rule.id,kind:'block',legacySet:1,members:[]}]},
    checkpoint:createEngine({sites:[],rules:[]},{start}).checkpoint(),
    classicBudget:{rule,budget,sourceStart:midnight-60*60_000}}};
  const p=await profile(config,previousProfile(config,cp,retired));
  p.open(active,'https://exhausted.example/');
  assert.equal(p.snapshot()[active.members[0]].state,'blocked');
  p.advance(cp.budgets[active.id].reset);
  assert.equal(p.snapshot()[active.members[0]].state,'allowed');
});

test('removing and reapplying a managed allowance during downtime retains its debit but not its policy',async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'authored.example',activeBlock1:true,days1:days,times1:'0000-0100'},{now:start}).config;
  const id=ruleId(config,1),managedConfig=c=>({...c.legacy.options,sites1:'managed.example',limitMins1:'40',
    limitPeriod1:'7200',clockOffset:'15',passwordSetSpec1:'managed-only-password'});
  const managed={managedSets:[1],managedOptions:['sites1','limitMins1','limitPeriod1','clockOffset','passwordSetSpec1'],
    effectiveLegacyOptions:managedConfig,seeds:{[id]:{spent:17}}};
  const first=await profile(config,{},managed);
  assert.equal(first.checkpoint().budgets[id].balance,23*60_000);
  const workspace=structuredClone(first.saved[STATE].workspace);
  const uninstalled=await profile(config,first.saved,{readLegacyProfile:()=>assert.fail('no raw usage read after upgrade')});
  assert.equal(uninstalled.checkpoint().budgets[id],undefined);
  assert.deepEqual(uninstalled.saved[STATE].workspace,workspace);
  assert.doesNotMatch(JSON.stringify(uninstalled.saved[STATE]),/managed\.example|managed-only-password|classicPolicy|classicGeneral/);
  const reinstalled=await profile(config,first.saved,{...managed,readLegacyProfile:()=>assert.fail('no physical refill')});
  assert.equal(reinstalled.checkpoint().budgets[id].balance,23*60_000);
  assert.deepEqual(reinstalled.saved[STATE].workspace,workspace);
});

test('managed access is authoritative even when a native credential is configured',async()=>{
  const config=migrateLegacy({oa:'1',password:'archived-password'}).config;
  config.protection.accessMode='code';
  const effectiveLegacyOptions=c=>({...c.legacy?.options,oa:'1',password:'managed-password',hpp:false,prevPastePassword:true});
  const p=await profile(config,{}, {managedOptions:['oa','password'],effectiveLegacyOptions});
  assert.deepEqual(p.repo.status(7).challenge,{mode:'password',hidePassword:false,preventPaste:true});
  await assert.rejects(p.repo.unlock(7,'archived-password'),/did not match/);
  const unlocked=await p.repo.unlock(7,'managed-password');
  assert.equal(unlocked.workspace.config.legacy.options.password,'archived-password');
  assert.equal(p.repo.status(8,true).workspace,null);
  assert.doesNotMatch(JSON.stringify(p.saved[STATE]),/managed-password/);
});

test('a managed hosted update atomically swaps effective settings without changing the authored version',async()=>{
  const config=migrateLegacy({numSets:'1',sites1:'old.example',activeBlock1:true,days1:days,limitMins1:'40',limitPeriod1:'7200'}).config;
  const id=ruleId(config,1),options={managedSets:[1],seeds:{[id]:{spent:10}}};
  const p=await profile(config,{}, options),original=structuredClone(p.saved);
  const next=compileInstalledRules(config,{...config.legacy.options,sites1:'new.example'},[1]);
  let published=0;
  const stage=()=>({config:next,cache:{source:'managed hosted'},publish:()=>published++});
  p.error(true);
  await assert.rejects(p.repo.refreshManagedHosted(stage),/Disk full/);
  assert.deepEqual(p.saved,original);
  assert.equal(published,0);
  assert.equal(p.repo.effectiveConfig().rules.find(r=>r.id===id).classicPolicy.sites,'old.example');
  p.error(false);
  assert.equal(await p.repo.refreshManagedHosted(()=>null),false);
  assert.equal(await p.repo.refreshManagedHosted(stage),true);
  assert.equal(published,1);
  assert.equal(p.repo.effectiveConfig().rules.find(r=>r.id===id).classicPolicy.sites,'new.example');
  assert.deepEqual(p.saved[STATE],original[STATE]);
  assert.equal(p.saved[USAGE].checkpoint.budgets[id].spent,600_000);
  assert.deepEqual(p.saved.websiteManagedHostedV1,{source:'managed hosted'});
});

test('restarting one retired Statistics row is durable and leaves both allowances untouched',async()=>{
  const start=at(10,5), days=Array(7).fill(true);
  const {config}=migrateLegacy({numSets:'2',
    setName1:'Personal timer',sites1:'one.example',activeBlock1:true,days1:days,limitMins1:'40',limitPeriod1:'7200',
    sites2:'two.example',activeBlock2:true,days2:days,limitMins2:'40',limitPeriod2:'7200'},{now:start});
  const [one,two]=config.rules;
  const seeds={
    [one.id]:{spent:10,statistics:{start:start-86_400_000,total:620_000}},
    [two.id]:{spent:15,statistics:{start:start-172_800_000,total:930_000}},
  };
  const p=await profile(config,{}, {seeds});
  const removed=p.draft(); removed.rules=[];
  await p.save(removed);
  const first=[...p.repo.retiredStatistics()].find(row=>row.id===one.id);
  assert.deepEqual(first,{id:one.id,...seeds[one.id].statistics,clockShift:0,legacySet:1,name:'Personal timer'});
  assert.equal(p.repo.config().legacy.options.numSets,'2','the numbered Statistics rows still exist');
  const resetAt=at(10,6);
  p.set(resetAt);
  await p.restartStatistics([one.id]);

  const restarted=await profile(config,p.saved,{seeds});
  restarted.set(at(10,7));
  const restored=withCurrentAccess(restarted.repo.status(7,true).workspace.versions[0].config,restarted.repo.config());
  await restarted.save(restored);
  const checkpoint=restarted.checkpoint();
  assert.deepEqual(checkpoint.statistics[one.id],{start:resetAt,total:0});
  assert.deepEqual(checkpoint.statistics[two.id],seeds[two.id].statistics);
  assert.equal(checkpoint.budgets[one.id].spent,10*60_000);
  assert.equal(checkpoint.budgets[two.id].spent,15*60_000);
});

test('live clock offset edits preserve the absolute Statistics start for active and restored numbered rules',async()=>{
  const config=migrateLegacy({numSets:'2',sites1:'native.example',activeBlock1:true,days1:days,times1:'0000-0100',
    sites2:'advanced.example',activeBlock2:true,days2:days,times2:'0000-0100',closeTab2:true},{now:start}).config;
  config.legacy.options.clockOffset='60';
  const native=ruleId(config,1),advanced=ruleId(config,2),actualStart=at(8),totals={[native]:60_000,[advanced]:120_000};
  const seeds=Object.fromEntries([native,advanced].map(id=>[id,{statistics:{start:at(9),total:totals[id]}}]));
  const p=await profile(config,{}, {seeds});
  const expectActive=(profile,offset,ids=[native,advanced])=>{
    for(const id of ids) assert.deepEqual(profile.checkpoint().statistics[id],{start:actualStart+offset*60_000,total:totals[id]});
  };
  const shifted=p.draft();
  shifted.legacy.options.clockOffset='15';
  await p.save(shifted);
  expectActive(p,15);

  const removed=p.draft();
  removed.rules=[];
  removed.legacy.options.clockOffset='-30';
  await p.save(removed);
  expectActive(p,-30,[advanced]);
  const [archived]=p.repo.retiredStatistics();
  assert.equal(archived.start-archived.clockShift,actualStart);
  assert.equal(archived.total,totals[native]);

  const restored=p.draft();
  restored.rules=shifted.rules;
  await p.save(restored);
  expectActive(p,-30);
  const restarted=await profile(config,p.saved);
  expectActive(restarted,-30);
});

test('one tab completing a challenge does not authorize a second tab, a context menu, or a locked surface',async()=>{
  const c=sampleConfig();c.protection.accessMode='code';const p=await profile(c);
  const locked=p.repo.status(7,true);assert.equal(locked.workspace,null);await assert.rejects(p.repo.unlock(7,'bad'),/did not match/);
  const open=await p.repo.unlock(7,locked.challenge.code);assert.equal(open.workspace.config.protection.enabled,true);
  assert.equal(p.repo.status(8,true).workspace,null);assert.throws(()=>p.repo.authorize(null,[{surfaces:['general']}]),/Unlock/);
  assert.throws(()=>p.repo.inspect(8,change(p,55),open.checkpoint),/Unlock/);
  p.set(at(11));await assert.rejects(p.save(change(p,55)),/Locked/);p.repo.forget(7);assert.equal(p.repo.status(7,true).workspace,null);
});

test('history omits classic and native credentials; restorations retain active secrets by UUID regardless of casing or slot',()=>{
  const a=sampleConfig(),id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';a.protection.accessPassword='native-secret';a.legacy={options:{password:'old-settings',orp:'old-override',orcode:'old-code',timerId1:id,passwordSetSpec1:'old-site'}};
  const h=withCurrentAccess(a);assert.doesNotMatch(JSON.stringify(h),/native-secret|old-settings|old-override|old-code|old-site/);
  const b=structuredClone(a);b.legacy.options={timerId3:id.toUpperCase(),passwordSetSpec3:'current-site',password:'current-settings'};
  const restored=withCurrentAccess(h,b);assert.equal(restored.legacy.options.password,'current-settings');assert.equal(restored.legacy.options.passwordSetSpec1,'current-site');
});

test('History cannot activate a deleted Advanced set without its omitted password',async()=>{
  const passwordPage='password.html?$S&$U';
  const original=migrateLegacy({numSets:'1',setName1:'Protected site',sites1:'protected.example',times1:'0000-2400',
    blockURL1:passwordPage,passwordSetSpec1:'removed-password'}).config;
  const p=await profile(original);
  await p.save(migrateLegacy({numSets:'1',sites1:'other.example',times1:'0000-2400',
    blockURL1:passwordPage,passwordSetSpec1:'other-set-password'}).config);
  const target=withCurrentAccess(p.repo.status(7,true).workspace.versions[0].config,p.repo.config());
  assert.throws(()=>p.repo.inspect(7,target),/Protected site.*missing its set password/);
  await assert.rejects(p.save(target),/Protected site.*missing its set password/);
  target.legacy.options.passwordSetSpec1='';
  await assert.rejects(p.save(target),/Protected site.*missing its set password/);
  assert.equal(p.repo.revision(),1);
  assert.doesNotMatch(JSON.stringify(p.saved[STATE]),/removed-password/);
  assert.doesNotMatch(JSON.stringify(p.saved[STATE].workspace.versions),/other-set-password/);
});

for(const [mode,key,label] of [['1','orp','override'],['2','password','access control']]) {
  const missing=new RegExp(`Protected site.*missing its ${label} password`);
  const raw={numSets:'1',oa:'0',setName1:'Protected site',sites1:'protected.example',times1:'0000-2400',
    days1:days,activeBlock1:true,blockURL1:'password.html?$S&$U',passwordRequire1:mode};
  test(`History requires a configured ${label} password before restoring its password page`,async()=>{
    const p=await profile(migrateLegacy({...raw,[key]:'retired-shared-password'}).config);
    await p.save(migrateLegacy({numSets:'1',sites1:'other.example',times1:'0000-2400',[key]:''}).config);
    const old=p.repo.status(7,true).workspace.versions[0].config;
    const target=withCurrentAccess(old,p.repo.config());
    assert.equal(target.legacy.options[key],'');
    assert.throws(()=>p.repo.inspect(7,target),missing);
    await assert.rejects(p.save(target),missing);
    assert.equal(p.repo.revision(),1);

    const configured=p.draft();
    configured.legacy.options[key]='new-shared-password';
    await p.save(configured);
    await p.save(withCurrentAccess(target,p.repo.config()));
    assert.equal(p.repo.config().legacy.options[key],'new-shared-password');
    assert.equal(p.repo.effectiveConfig().sites.find(site=>site.classicPolicy).blockAction,'password');
    assert.doesNotMatch(JSON.stringify(p.saved[STATE].workspace.versions),/retired-shared-password|new-shared-password/);
  });

  test(`an installed password page with a missing ${label} password stays blocked without preventing an unrelated save`,async()=>{
    const p=await profile(migrateLegacy({...raw,[key]:''}).config);
    const rule=p.repo.effectiveConfig().rules.find(rule=>rule.classicPolicy);
    const site=p.repo.effectiveConfig().sites.find(site=>site.id===rule.members[0]);
    p.open(rule,'https://protected.example/');
    assert.equal(p.snapshot()[site.id].state,'blocked');
    assert.equal(site.blockAction,'block');

    const edited=p.draft();
    edited.general={...edited.general,timerMaxHours:'3'};
    await p.save(edited);
    const restarted=await profile(undefined,p.saved);
    restarted.open(rule,'https://protected.example/');
    assert.equal(restarted.snapshot()[site.id].state,'blocked');
    assert.equal(restarted.repo.config().general.timerMaxHours,'3');
  });
}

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
  const bytes=(key,value)=>Buffer.byteLength(key)+Buffer.byteLength(JSON.stringify(value));
  return {
    get:async()=>structuredClone(records),
    set:async patch=>{
      const next={...records,...patch}, entries=Object.entries(next);
      if(entries.length>512 || entries.some(([key,value])=>bytes(key,value)>8192) ||
         entries.reduce((sum,[key,value])=>sum+bytes(key,value),0)>102400) throw Error('Firefox Sync quota');
      Object.assign(records,structuredClone(patch));
    },
    remove:async keys=>{for(const key of keys) delete records[key];}
  };
}
const readText=(transfer,actor,source)=>transfer.read(actor,(text,_kind,presented)=>{presented();return text;},source);
const readSettings=(transfer,actor,source)=>transfer.read(actor,(text,kind,presented)=>{
  const plan=parseImport(text,{classicSync:kind==='classic'});presented();return plan;
},source);

test('sync stages complete documents and refuses unreviewed replacements',async()=>{
  const records={},area=syncArea(records);
  const a=createSyncTransfer(area),b=createSyncTransfer(area),one='a'.repeat(9010),two='second document';
  assert.equal(await a.write(1,one,()=>{}),true);await assert.rejects(b.write(7,two,()=>{}),/Review/);assert.equal(await readText(b,7),one);
  await b.write(7,two,()=>{});await assert.rejects(a.write(1,one,()=>{}),/Review/);assert.equal(await readText(a,1),two);
  assert.equal(Object.keys(records).length,2,'only the head and the one live chunk remain');
  await assert.rejects(a.write(1,'blocked',()=>{throw Error('Locked');}),/Locked/);assert.equal(await readText(b,7),two);
});

test('flat Classic Sync backups are reviewable settings, not usage or stale numbered slots',async()=>{
  const records={numSets:'1',sites1:'restored.example',setName1:'Reading',activeBlock1:true,limitMins1:'20',limitPeriod1:'3600',
    sites2:'removed.example',passwordSetSpec2:'retired-password',blockRE1:'obsolete',timedata1:[0,999],unrelated:'keep'};
  const area=syncArea(records), transfer=createSyncTransfer(area);
  await assert.rejects(transfer.write(7,'replacement',()=>{}),/Review/);
  const text=await readText(transfer,7), staged=await readSettings(transfer,7);
  assert.ok(staged.config.sites.some(s=>s.patterns.includes('restored.example')));
  assert.doesNotMatch(text,/obsolete|timedata|retired-password|removed\.example|unrelated/);
  await assert.rejects(transfer.write(8,'replacement',()=>{}),/Review/);
  records.sites1='updated.example';
  await assert.rejects(transfer.write(7,'replacement',()=>{}),/Review/);
  assert.match(await readText(transfer,7),/updated\.example/);
  const original=structuredClone(records), set=area.set;
  area.set=async()=>{throw Error('quota');};
  await assert.rejects(transfer.write(7,'replacement',()=>{}),/quota/);
  assert.deepEqual(records,original);
  area.set=set;
  await transfer.write(7,'replacement',()=>{});
  assert.equal(await readText(transfer,3),'replacement');
  assert.match(await readText(transfer,3,'classic'),/updated\.example/);
  assert.deepEqual(Object.fromEntries(Object.keys(original).map(k=>[k,records[k]])),original);
  assert.equal(Object.keys(records).length,Object.keys(original).length+2);
  await assert.rejects(readText(createSyncTransfer(syncArea({sites5:'not a backup'})),3),/No website settings/);
});

test('both Classic and website generations need review; later Classic edits and usage have distinct effects',async()=>{
  const records={numSets:'1',sites1:'flat.example',times1:'0000-2400',timedata1:[0,999]};
  const first=createSyncTransfer(syncArea(records));
  await readSettings(first,1);
  const one='first website settings',two='updated website settings';
  await first.write(1,one,()=>{});
  // Live usage changes do not change the reviewed settings digest.
  records.timedata1=[0,1234];await first.write(1,two,()=>{});
  // A still-Classic device with local storage now automatically saves edits.
  records.sites1='newer-classic.example';
  const next=createSyncTransfer(syncArea(records));
  assert.equal(await readText(next,1),two);
  await assert.rejects(first.write(1,'stale upload',()=>{}),/Review/);
  await assert.rejects(next.write(1,'stale upload',()=>{}),/Review/);
  const classic=await readSettings(next,1,'classic');
  assert.ok(classic.config.sites.some(s=>s.patterns.includes('newer-classic.example')));
  assert.equal(await readText(next,2),two);
  await assert.rejects(next.write(2,'not reviewed in this tab',()=>{}),/Review/);
  const flat={numSets:records.numSets,sites1:records.sites1,times1:records.times1,timedata1:records.timedata1};
  await next.write(1,'reviewed both',()=>{});
  assert.equal(await readText(next,2),'reviewed both');
  assert.deepEqual(Object.fromEntries(Object.keys(flat).map(k=>[k,records[k]])),flat);
});

function sevenSetBackup() {
  const {PER_SET_OPTIONS,GENERAL_OPTIONS}=globalThis.LeechBlockLegacy;
  const records=Object.fromEntries(Object.entries(GENERAL_OPTIONS).filter(([,def])=>def.id!==null).map(([key,def])=>[key,def.def]));
  Object.assign(records,{simplified:true,numSets:'7',sync:false,autoExportSync:true});
  for(let n=1;n<=7;n++) {
    for(const [key,def] of Object.entries(PER_SET_OPTIONS)) records[key+n]=def.def;
    for(const key of ['blockRE','allowRE','referRE','keywordRE']) records[key+n]='';
    Object.assign(records,{['sites'+n]:`set${n}.example`,['times'+n]:'0000-2400'});
  }
  return records;
}

test('seven-set Classic backup leaves room for a real multi-item website export; publication failure preserves settings',async()=>{
  const records=sevenSetBackup();
  assert.equal(Object.keys(records).length,499);
  const area=syncArea(records),transfer=createSyncTransfer(area),original=structuredClone(records);
  // Include escapes and multi-byte characters so estimating by string length
  // alone would either waste items or exceed the real per-item quota.
  const plan=await readSettings(transfer,1);
  plan.config.sites[0].name='Reading "雪" 😀';
  const publication=exportSettings(plan.config);
  assert.ok(publication.length>13000);
  const set=area.set;
  area.set=async()=>{throw Error('quota');};
  await assert.rejects(transfer.write(1,publication,()=>{}),/quota/);
  assert.deepEqual(records,original);
  area.set=set;
  await transfer.write(1,publication,()=>{});
  assert.equal(await readText(transfer,1),publication);
  assert.deepEqual(Object.fromEntries(Object.keys(original).map(k=>[k,records[k]])),original);
  const update=exportSettings({...plan.config,sites:plan.config.sites.map(s=>({...s,name:s.name+' revised'}))});
  await transfer.write(1,update,()=>{});
  assert.equal(await readText(transfer,1),update);
  assert.deepEqual(Object.fromEntries(Object.keys(original).map(k=>[k,records[k]])),original);
  const seven='a'.repeat(53_000);
  const edited='b'+seven.slice(1);
  await transfer.write(1,seven,()=>{});
  assert.equal(records.websiteSyncV1.parts,7);
  const stable=structuredClone(records);
  area.set=async()=>{throw Error('publication failed');};
  await assert.rejects(transfer.write(1,edited,()=>{}),/publication failed/);
  assert.deepEqual(records,stable);
  area.set=set;
  await transfer.write(1,edited,()=>{});
  const restarted=createSyncTransfer(area);
  assert.equal(await readText(restarted,1),edited);
  await readSettings(restarted,1,'classic');
  await restarted.write(1,seven,()=>{});
  assert.equal(await readText(transfer,1),seven);
  assert.deepEqual(Object.fromEntries(Object.keys(original).map(k=>[k,records[k]])),original);
});

test('a same-size Sync edit fits when a Classic namespace leaves neither spare slots nor manifest bytes',async()=>{
  const records=sevenSetBackup();
  const area=syncArea(records),first=createSyncTransfer(area);
  await readSettings(first,1);
  const original='a'.repeat(90000), edited='b'+original.slice(1);
  await first.write(1,original,()=>{});
  // Fill the remaining bytes without changing the number of items.
  const used=Object.entries(records).reduce((n,[k,v])=>n+Buffer.byteLength(k)+Buffer.byteLength(JSON.stringify(v)),0);
  let remaining=102400-used;
  for(let i=1;remaining>0;i++) {
    const growth=Math.min(remaining,7000);
    records['customMsg'+i]+='x'.repeat(growth);
    remaining-=growth;
  }
  await readSettings(first,1,'classic');
  const other=createSyncTransfer(area);
  assert.equal(await readText(other,2),original);
  await readSettings(other,2,'classic');
  await first.write(1,edited,()=>{});
  await assert.rejects(other.write(2,original,()=>{}),/Review/);
  assert.equal(await readText(other,2),edited);
  await other.write(2,original,()=>{});
  assert.equal(await readText(first,1),original);
  const slot=Object.keys(records).find(k=>k.startsWith('websiteSyncPart'));
  records[slot].id='stale';
  await assert.rejects(readText(other,2),/incomplete/);
});

test('an older explicit-slot Sync backup is readable regardless of slot names or storage order',async()=>{
  const slots=['websiteSyncPart:old:1','websiteSyncPart0'];
  const records={websiteSyncV1:{format:3,id:'reviewed',parts:2,slots},
    [slots[1]]:{id:'reviewed',text:'two'},[slots[0]]:{id:'reviewed',text:'one '}};
  const transfer=createSyncTransfer(syncArea(records));
  assert.equal(await readText(transfer,1),'one two');
  await transfer.write(1,'replacement',()=>{});
  assert.equal(await readText(transfer,2),'replacement');
});

test('quota pressure frees only unreferenced website chunks, keeping the reviewed head intact on failed publication',async()=>{
  const records={numSets:'1',sites1:'flat.example',times1:'0000-2400'},area=syncArea(records),transfer=createSyncTransfer(area);
  await readSettings(transfer,7);
  const original='a'.repeat(12000);
  await transfer.write(7,original,()=>{});
  const current=structuredClone(records);
  for(let n=0;Object.keys(records).length<511;n++) records[`websiteSyncPart:retired:${n}`]=null;
  const set=area.set; area.set=async()=>{throw Error('temporary quota');};
  await assert.rejects(transfer.write(7,'b'.repeat(14000),()=>{}),/temporary quota/);
  assert.deepEqual(records,current);
  assert.equal(await readText(transfer,7),original);
  area.set=set; await transfer.write(7,'b'.repeat(14000),()=>{});
  assert.equal(await readText(transfer,7),'b'.repeat(14000));
});

test('near-byte-quota replacements never stage both website payloads and refuse oversized documents without loss',async()=>{
  const records={},transfer=createSyncTransfer(syncArea(records));
  const old='a'.repeat(90000),replacement=('\\"雪'.repeat(11000));
  await transfer.write(7,old,()=>{});
  await transfer.write(7,replacement,()=>{});
  assert.equal(await readText(transfer,7),replacement);
  const stored=structuredClone(records);
  await assert.rejects(transfer.write(7,'z'.repeat(103000),()=>{}),/Not enough Firefox Sync storage/);
  assert.deepEqual(records,stored);
});

test('a full Classic namespace cannot be sacrificed to make room for a website upload',async()=>{
  const records={numSets:'1',sites1:'flat.example',times1:'0000-2400',timedata1:[0,999]};
  for(let n=0;Object.keys(records).length<512;n++) records['classic-other'+n]=false;
  const transfer=createSyncTransfer(syncArea(records)),original=structuredClone(records);
  await readSettings(transfer,7);
  await assert.rejects(transfer.write(7,'website settings',()=>{}),/Not enough Firefox Sync storage/);
  assert.deepEqual(records,original);
});

test('shrinking an old sync document removes retired data only after the replacement succeeds',async()=>{
  const records={websiteSyncV1:{format:1,id:'old',parts:2},websiteSyncPart0:{id:'old',text:'old '},websiteSyncPart1:{id:'old',text:'domains'},websiteSyncPart9:{id:'older',text:'retired domains'},unrelated:'keep'};
  const area=syncArea(records),transfer=createSyncTransfer(area),set=area.set;
  assert.equal(await readText(transfer,1),'old domains');
  area.set=async()=>{throw Error('quota');};
  await assert.rejects(transfer.write(1,'short',()=>{}),/quota/);
  assert.equal(await readText(transfer,1),'old domains');
  area.set=set;
  await transfer.write(1,'short',()=>{});
  assert.equal(await readText(transfer,1),'short');
  assert.equal(records.unrelated,'keep');
  assert.doesNotMatch(JSON.stringify(records),/domains/);
  assert.equal(Object.keys(records).length,3);
});

test('late sync cleanup cannot erase a later, longer publication',async()=>{
  const records={},first=syncArea(records),newer=createSyncTransfer(syncArea(records)),old=createSyncTransfer(first);
  await old.write(1,'a'.repeat(23000),()=>{});
  const remove=first.remove;
  first.remove=async keys=>{
    assert.equal(await readText(newer,2),'short');
    await newer.write(2,'b'.repeat(30000),()=>{});
    await remove(keys);
  };
  await old.write(1,'short',()=>{});
  assert.equal(await readText(old,1),'b'.repeat(30000));
  assert.equal(Object.keys(records).length,5);
});

test('a later Sync upload retires both independently published branches after Firefox merges their records',async()=>{
  const prior={};
  await createSyncTransfer(syncArea(prior)).write(1,'common head',()=>{});
  const left=structuredClone(prior), right=structuredClone(prior);
  for(const [records,text] of [[left,'removed.example '.repeat(180)],[right,'winning.example']]) {
    const transfer=createSyncTransfer(syncArea(records));
    await readText(transfer,2);
    await transfer.write(2,text,()=>{});
  }
  const merged={...left,...right,unrelated:'keep'}, transfer=createSyncTransfer(syncArea(merged));
  assert.equal(await readText(transfer,3),'winning.example');
  await transfer.write(3,'clean.example',()=>{});
  assert.equal(await readText(transfer,3),'clean.example');
  assert.equal(merged.unrelated,'keep');
  assert.doesNotMatch(JSON.stringify(merged),/removed\.example|winning\.example/);
  assert.equal(Object.keys(merged).length,3);
});
