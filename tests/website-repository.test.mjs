import test from 'node:test';
import assert from 'node:assert/strict';
import {createRepository,STATE,USAGE} from '../website/repository.mjs';
import {createEngine} from '../prototype/simulation.mjs';
import {sampleConfig} from '../prototype/sample.mjs';
import {withCurrentAccess} from '../prototype/workspace.mjs';
import {createSyncTransfer} from '../website/sync.mjs';

const at=(h,m=0,s=0)=>new Date(2026,11,7,h,m,s).getTime();
async function profile(seed=sampleConfig(),saved={},classicBudget){
  let instant=at(10,5),engine,refuse=false,delay=null;
  const storage={get:async()=>structuredClone(saved),set:async patch=>{if(refuse) throw Error('Disk full');Object.assign(saved,structuredClone(patch));}};
  const live={configure(c,{checkpoint}){engine=createEngine(c,{start:Math.max(instant,checkpoint.time),checkpoint});},snapshot:()=>engine.snapshot(),checkpoint:()=>engine.checkpoint(),seeds:()=>engine.seeds(),async transaction(work){engine.advanceTo(Math.max(instant,engine.time));if(delay) await delay();const next=await work(engine.checkpoint());engine=engine.reconfigure(next.config,next.checkpoint);}};
  const repo=createRepository({storage,live,classicBudget,initial:()=>({config:seed,seeds:{'yt-short':{spent:35}}}),clock:()=>instant});
  await repo.start();
  const api={repo,saved,set:t=>instant=t,error:v=>refuse=v,wait:f=>delay=f,draft:()=>structuredClone(repo.config()),save:(draft,extra)=>repo.commit({actor:7,base:repo.revision(),draft,...extra})};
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

test('sync stages complete documents and refuses unreviewed replacements',async()=>{
  const records={},area={get:async key=>key==null?records:{[key]:records[key]},set:async patch=>Object.assign(records,patch)};
  const a=createSyncTransfer(area),b=createSyncTransfer(area),one='a'.repeat(9010),two='second document';
  assert.equal(await a.write(1,one,()=>{}),true);await assert.rejects(b.write(7,two,()=>{}),/Review/);assert.equal(await b.read(7),one);
  await b.write(7,two,()=>{});await assert.rejects(a.write(1,one,()=>{}),/Review/);assert.equal(await a.read(1),two);
  await assert.rejects(a.write(1,'blocked',()=>{throw Error('Locked');}),/Locked/);assert.equal(await b.read(7),two);
});
