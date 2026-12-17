import test from 'node:test';
import assert from 'node:assert/strict';
import {connectWebsite} from '../website/service.mjs';
import {withCurrentAccess} from '../prototype/workspace.mjs';
import {makePasswordVerifier} from '../prototype/demo-credentials.mjs';
import {asLegacyText} from './fixtures/website-legacy.mjs';

const root='moz-extension://draft-test/';
const initialTime=new Date(2026,11,7,10,5).getTime();
const windows=[{days:[0,1,2,3,4,5,6],start:'10:00',end:'10:06'},{days:[0,1,2,3,4,5,6],start:'10:10',end:'11:00'}];
const protection={enabled:true,surfaces:['general'],windows};
const backup=(name='Alpha')=>({numSets:'1',oa:'0',setName1:name+' allowance',sites1:name.toLowerCase()+'.example',limitMins1:'30',limitPeriod1:'7200',activeBlock1:true});
const budget=config=>config.rules.find(rule=>rule.kind==='budget');
function signal(){const handlers=new Set();return {addListener:fn=>handlers.add(fn),removeListener:fn=>handlers.delete(fn),emit:(...args)=>[...handlers].map(fn=>fn(...args))};}
function storage(){const data={};return {async get(keys){return structuredClone(keys==null?data:Object.fromEntries(keys.filter(key=>Object.hasOwn(data,key)).map(key=>[key,data[key]])));},async set(patch){Object.assign(data,structuredClone(patch));}};}
async function setup(t,local=storage(),{initial=backup(),managedSets=new Set()}={}) {
  let now=initialTime;
  t.mock.method(Date,'now',()=>now);
  const browser={runtime:{id:'draft-test',getURL:path=>root+path,onMessage:signal()},
    tabs:{onCreated:signal(),onActivated:signal(),onUpdated:signal(),onRemoved:signal(),async query(){return [];}},storage:{local,sync:storage()}};
  const service=await connectWebsite(browser,{initial:async()=>initial,managedSets,policy:config=>({
    lockedSets:managedSets,lockedRuleIds:config.rules.filter(rule=>managedSets.has(rule.legacySet)).map(rule=>rule.id)
  })});
  t.after(()=>service.live.stop());
  const send=async(actor,op,fields={},page='website/settings.html')=>structuredClone(await service.request(structuredClone({op,...fields}),{id:browser.runtime.id,url:root+page,frameId:0,tab:{id:actor}}));
  const read=async actor=>(await send(actor,'load')).workspace;
  const commit=(actor,base,draft,importId)=>send(actor,'commit',{base,draft,importId});
  const inspect=(actor,name)=>send(actor,'inspect-import',{text:JSON.stringify(backup(name))});
  const accept=(actor,plan)=>send(actor,'accept-import',{candidate:plan.candidate});
  const review=(actor,importId,base,draft)=>send(actor,'review-retained-import',{importId,base,draft});
  const leave=actor=>browser.tabs.onUpdated.emit(actor,{url:'about:blank'},{id:actor,url:'about:blank',windowId:1,active:true});
  return {send,read,commit,inspect,accept,review,leave,browser,advance:minutes=>{now=initialTime+minutes*60_000;}};
}

test('only website settings can activate a saved rule; submitted drafts cannot piggyback and staged imports need fresh approval',async t=>{
  const f=await setup(t), original=await f.read(1), savedRule=budget(original.config);
  savedRule.enabled=false;
  original.config.protection={...protection,surfaces:['sites','general']};
  await f.commit(1,0,original.config);
  const plan=await f.inspect(1,'Beta'), approved=await f.accept(1,plan), pending=await f.inspect(1,'Gamma');
  budget(plan.config).amount=39;
  const fields={base:1,ruleId:savedRule.id,draft:plan.config,importId:approved.importId,allowLossy:true};
  f.advance(1);
  await assert.rejects(f.send(1,'enable-rule',fields,'options.html'),/Open website settings/);
  await assert.rejects(f.send(null,'enable-rule',fields),/Open website settings/);
  const {workspace,importApproval}=await f.send(1,'enable-rule',fields);
  assert.equal(workspace.revision,2);
  assert.equal(importApproval,undefined);
  savedRule.enabled=true;
  assert.deepEqual(workspace.config,original.config);
  await assert.rejects(f.accept(1,pending),/preview is no longer current/i);

  const rebased=withCurrentAccess(plan.config,workspace.config);
  const forged=structuredClone(rebased);
  forged.legacy.options.sites1='unreviewed.example';
  await assert.rejects(f.commit(1,2,rebased,approved.importId),/review the retained import/i);
  await assert.rejects(f.review(1,approved.importId,2,forged),/review changed classic/i);
  const reviewed=await f.review(1,approved.importId,2,rebased);
  await assert.rejects(f.accept(1,reviewed),/locked/i);
  f.advance(5);
  const renewed=await f.accept(1,reviewed);
  const {workspace:imported}=await f.commit(1,2,reviewed.config,renewed.importId);
  assert.equal(budget(imported.config).amount,39);
});

test('the activation message does not satisfy a saved settings challenge',async t=>{
  const f=await setup(t), {config}=await f.read(1), rule=budget(config);
  config.protection={...protection,surfaces:['sites'],accessMode:'code'};
  rule.enabled=false;
  await f.commit(1,0,config);
  f.advance(1);
  const fields={base:1,ruleId:rule.id}, challenge=(await f.send(1,'status')).challenge;
  await assert.rejects(f.send(1,'enable-rule',{...fields,unlockedWith:'code',value:challenge.code}),/Unlock website settings/);
  await f.send(1,'unlock',{value:challenge.code});
  assert.equal(budget((await f.send(1,'enable-rule',fields)).workspace.config).enabled,true);
});

test('an edited import can be explicitly re-reviewed after a concurrent save without replacing its edits or admitting a new archive',async t=>{
  const f=await setup(t), first=await f.inspect(1,'Beta');
  const {importId}=await f.accept(1,first);
  budget(first.config).amount=37;
  const previous=await f.read(2);
  previous.config.sites[0].name='Other editor';
  previous.config.protection=protection;
  await f.commit(2,previous.revision,previous.config);
  const latest=await f.read(1), rebased=withCurrentAccess(first.config,latest.config);
  assert.equal(latest.revision,1);
  await assert.rejects(f.commit(1,0,first.config,importId),/newer version/i);
  await assert.rejects(f.commit(1,1,rebased,importId),/review the retained import/i);
  const otherTab=await f.review(2,importId,1,rebased);
  assert.notEqual(otherTab.candidate,importId);
  await assert.rejects(f.commit(2,1,otherTab.config,importId),/review the retained import/i);
  const forged=structuredClone(rebased);forged.legacy.options.sites1='other.example';
  await assert.rejects(f.review(1,importId,1,forged),/review changed classic/i);

  const stalePreview=await f.review(1,importId,1,rebased);
  await f.send(1,'cancel-import',{candidate:stalePreview.candidate});
  await assert.rejects(f.accept(1,stalePreview),/preview is no longer current/i);
  assert.equal((await f.send(1,'status')).importApproval.importId,importId);
  assert.equal((await f.read(1)).revision,1,'canceling comparison did not save');

  f.advance(1); // General closed; even the legitimate archive needs authorization.
  const closedPreview=await f.review(1,importId,1,rebased);
  await assert.rejects(f.accept(1,closedPreview),/locked/i);
  f.advance(5);
  const reviewed=await f.review(1,importId,1,rebased), approved=await f.accept(1,reviewed);
  assert.equal(budget(reviewed.config).amount,37);
  await assert.rejects(f.commit(1,1,rebased,importId),/review the retained import/i);
  await assert.rejects(f.commit(1,1,forged,approved.importId),/review changed classic/i);
  const saved=await f.commit(1,1,reviewed.config,approved.importId);
  assert.equal(saved.workspace.revision,2);
  assert.equal(saved.workspace.config.legacy.options.sites1,'beta.example');
  assert.equal(budget(saved.workspace.config).amount,37);
});

for(const reopened of [false,true]) test(`a ${reopened?'reopened':'staged'} import can replace a missing set password after rebase without losing edits`,async t=>{
  const raw={...backup(),numSets:'2',sites2:'existing.example',times2:'0000-2400',
    blockURL2:'password.html?$S&$U',passwordSetSpec2:'current-set-password'};
  const f=await setup(t,storage(),{initial:raw});
  const added={...raw,numSets:'3',setName3:'Protected import',sites3:'protected.example',times3:'0000-2400',
    blockURL3:'password.html?$S&$U',passwordSetSpec3:'original-import-password'};
  const plan=await f.send(1,'inspect-import',{text:JSON.stringify(added)});
  const {importId}=await f.accept(1,plan);
  budget(plan.config).amount=37;
  const latest=await f.read(2);
  budget(latest.config).timer.size='2';
  const {workspace}=await f.commit(2,latest.revision,latest.config);
  const rebased=withCurrentAccess(plan.config,workspace.config);
  assert.equal(rebased.legacy.options.passwordSetSpec2,'current-set-password');
  assert.equal(rebased.legacy.options.passwordSetSpec3,undefined);

  if(reopened) f.leave(1);
  rebased.legacy.options.passwordSetSpec3='replacement-import-password';
  if(!reopened) {
    const forged=structuredClone(rebased);
    forged.legacy.options.passwordSetSpec2='unreviewed-rotation';
    await assert.rejects(f.review(1,importId,1,forged),/review changed classic/i);
    forged.legacy.options.passwordSetSpec2='current-set-password';
    forged.legacy.options.orp='unreviewed-shared-password';
    await assert.rejects(f.review(1,importId,1,forged),/review changed classic/i);
  }
  const reviewed=await f.review(1,importId,1,rebased);
  const approved=await f.accept(1,reviewed);
  await assert.rejects(f.commit(1,1,reviewed.config,importId),/review the retained import/i);
  const {workspace:saved}=await f.commit(1,1,reviewed.config,approved.importId);
  assert.equal(budget(saved.config).amount,37);
  assert.equal(saved.config.legacy.options.passwordSetSpec2,'current-set-password');
  assert.equal(saved.config.legacy.options.passwordSetSpec3,'replacement-import-password');
  assert.doesNotMatch(JSON.stringify(saved.versions),/current-set-password|original-import-password|replacement-import-password/);
});

test('cancel only clears its preview; a replacement or discard severs the staged approval even for the same archive',async t=>{
  const f=await setup(t), original=await f.read(1);
  original.config.protection=protection;
  await f.commit(1,0,original.config);
  const current=(await f.read(1)).config;
  async function websiteOnly(amount) {
    const source=JSON.parse(await f.send(1,'export',{includePasswords:true}));
    budget(source.config).amount=amount;
    const plan=await f.send(1,'inspect-import',{text:JSON.stringify(source)});
    assert.deepEqual(plan.config.legacy,current.legacy);
    return plan;
  }
  const a=await websiteOnly(40), approvedA=await f.accept(1,a);
  const b=await websiteOnly(45);
  await f.send(1,'cancel-import',{candidate:b.candidate});
  await assert.rejects(f.accept(1,b),/preview is no longer current/i);
  assert.deepEqual((await f.send(1,'status')).importApproval,approvedA);
  f.advance(1);
  await assert.rejects(f.commit(1,1,a.config,approvedA.importId),/locked/i);
  f.advance(5);
  const c=await websiteOnly(50), approvedC=await f.accept(1,c);
  await assert.rejects(f.commit(1,1,a.config,approvedA.importId),/review the retained import/i);
  await f.send(1,'discard-import',{importId:approvedA.importId});
  assert.deepEqual((await f.send(1,'status')).importApproval,approvedC,'late discard of A cannot revoke C');
  await f.send(1,'discard-import',{importId:approvedC.importId});
  assert.equal((await f.send(1,'status')).importApproval,undefined);
  const afterDiscard=await f.review(1,approvedC.importId,1,c.config);
  await assert.rejects(f.commit(1,1,afterDiscard.config,afterDiscard.candidate),/review the retained import/i);
  await assert.rejects(f.commit(1,1,c.config,approvedC.importId),/review the retained import/i);
  f.advance(55); // General is closed again; an ordinary website edit is still allowed.
  const ordinary=structuredClone(current);budget(ordinary).amount=31;
  const saved=await f.commit(1,1,ordinary);
  assert.equal(budget(saved.workspace.config).amount,31);
});

test('after leaving settings a recovered draft is inspected from scratch and needs fresh General authorization',async t=>{
  const f=await setup(t), initial=await f.read(1);
  initial.config.protection=protection; await f.commit(1,0,initial.config);
  const plan=await f.inspect(1,'Beta'), approval=await f.accept(1,plan);
  budget(plan.config).amount=39;
  f.leave(1);
  assert.equal((await f.send(1,'status')).importApproval,undefined);
  await assert.rejects(f.review(1,approval.importId,0,plan.config),/changed in another editor/i);
  const corrupt=structuredClone(plan.config);corrupt.rules[0].id='not-its-timer';
  await assert.rejects(f.review(1,approval.importId,1,corrupt),/identity/i);
  const fresh=await f.review(1,approval.importId,1,plan.config);
  assert.equal(budget(fresh.config).amount,39);
  assert.notEqual(fresh.candidate,approval.importId);
  await assert.rejects(f.commit(1,1,fresh.config,fresh.candidate),/review the retained import/i);
  f.advance(1);
  await assert.rejects(f.accept(1,fresh),/locked/i);
  f.advance(5);
  const renewed=await f.accept(1,fresh);
  const result=await f.commit(1,1,fresh.config,renewed.importId);
  assert.equal(budget(result.workspace.config).amount,39);
  assert.equal(result.workspace.config.legacy.options.sites1,'beta.example');
});

test('Sync replacements require valid local verifiers and restore both native challenges without exporting them',async t=>{
  const f=await setup(t), {config}=await f.read(1);
  const retired=await makePasswordVerifier('original');
  Object.assign(config.sites[0],{blockAction:'password',blockPassword:retired});
  Object.assign(config.protection,{accessMode:'password',accessPassword:retired});
  await f.commit(1,0,config);
  await f.send(1,'unlock',{value:'original'});
  await f.send(1,'sync-write',{base:1});
  const sync=await f.browser.storage.sync.get(null);
  assert.ok(!JSON.stringify(sync).includes(retired));
  const local=await f.read(1);
  delete local.config.protection.accessMode;
  delete local.config.protection.accessPassword;
  local.config.sites[0].blockAction='block';
  delete local.config.sites[0].blockPassword;
  await f.commit(1,1,local.config);
  const plan=await f.send(2,'sync-read');
  await f.send(2,'sync-presented',{candidate:plan.candidate});
  const accept=replacements=>f.send(2,'accept-import',{candidate:plan.candidate,replacements});
  const settings=await makePasswordVerifier('local settings'), website=await makePasswordVerifier('local website');
  const values=plan.missingPasswords.map(field=>field.kind==='settings'?settings:website);
  await assert.rejects(accept(values.map(()=>'')),/missing passwords/);
  await assert.rejects(accept(values.map(()=>'plaintext')),/Invalid protection settings/);
  await assert.rejects(accept(values.map(v=>v===website?'plaintext':v)),/Alpha: .*password/i);
  assert.deepEqual((await f.read(2)).config,local.config);
  const approved=await accept(values);
  assert.equal((await f.read(2)).revision,2);
  plan.config.protection.accessPassword=settings;
  plan.config.sites[0].blockPassword=website;
  await f.commit(2,2,plan.config,approved.importId);
  await assert.rejects(f.send(2,'unlock',{value:'original'}),/challenge did not match/);
  const restored=(await f.send(2,'unlock',{value:'local settings'})).workspace;
  assert.equal(restored.config.sites[0].blockPassword,website);
  assert.doesNotMatch(JSON.stringify(restored.versions),/pbkdf2-sha256/);
  assert.deepEqual(await f.browser.storage.sync.get(null),sync);
});

for(const format of ['txt','json'])
test(`an Advanced ${format} backup can be restored without the original settings password but cannot disable access control`,async t=>{
  const f=await setup(t), raw={...backup('Beta'),oa:'1'};
  const text=format==='txt'?asLegacyText(raw):JSON.stringify(raw);
  const plan=await f.send(1,'inspect-import',{text});
  await assert.rejects(f.accept(1,plan),/missing passwords/);
  const {importId}=await f.send(1,'accept-import',{candidate:plan.candidate,replacements:['local password']});
  plan.config.legacy.options.password='local password';
  await f.commit(1,0,plan.config,importId);
  assert.equal((await f.read(1)),null);
  const {workspace}=await f.send(1,'unlock',{value:'local password'});
  assert.equal(workspace.config.legacy.options.sites1,'beta.example');
  assert.doesNotMatch(await f.send(1,'export'),/local password/);
});

test('a recovered import keeps deliberate website password removal, unlike a redacted external file',async t=>{
  const f=await setup(t), original=await f.read(1);
  const verifier=await makePasswordVerifier('example website password');
  Object.assign(original.config.sites[0],{blockAction:'password',blockPassword:verifier});
  await f.commit(1,0,original.config);
  const text=await f.send(1,'export');
  assert.equal(JSON.parse(text).config.sites[0].blockPassword,undefined);
  const staged=await f.send(1,'inspect-import',{text});
  assert.equal(staged.config.sites[0].blockPassword,verifier,'external redaction preserves the saved credential');
  const {importId}=await f.accept(1,staged);
  staged.config.sites[0].blockAction='block';
  delete staged.config.sites[0].blockPassword;
  f.leave(1);
  const fresh=await f.review(1,importId,1,staged.config);
  assert.equal(fresh.config.sites[0].blockAction,'block');
  assert.equal(Object.hasOwn(fresh.config.sites[0],'blockPassword'),false);
  await assert.rejects(f.commit(1,1,fresh.config,importId),/review the retained import/i);
  const renewed=await f.accept(1,fresh);
  const saved=await f.commit(1,1,fresh.config,renewed.importId);
  assert.equal(saved.workspace.config.sites[0].blockAction,'block');
  assert.equal(Object.hasOwn(saved.workspace.config.sites[0],'blockPassword'),false);
});

for(const reopen of [false,true]) test(`an unmanaged restriction can be deleted from a staged import ${reopen?'after reopening':'before reopening'} with an unrelated managed set`,async t=>{
  const initial={...backup(),numSets:'2',setName2:'Managed allowance',sites2:'managed.example',limitMins2:'45',limitPeriod2:'7200',activeBlock2:true};
  const f=await setup(t,storage(),{initial,managedSets:new Set([2])});
  const original=await f.read(1);
  const staged=await f.send(1,'inspect-import',{text:await f.send(1,'export',{includePasswords:true})});
  const {importId}=await f.accept(1,staged);
  staged.config.rules=staged.config.rules.filter(rule=>rule.legacySet!==1);
  let approval={importId}, draft=staged.config;
  if(reopen) {
    f.leave(1);
    const forged=structuredClone(draft);
    forged.legacy.order.push('not-an-archived-timer');
    await assert.rejects(f.review(1,importId,0,forged),/order identity/i);
    forged.legacy.order=draft.legacy.order;
    forged.legacy.options.setName2='Changed managed set';
    const unauthorized=await f.review(1,importId,0,forged);
    await assert.rejects(f.accept(1,unauthorized),/classic set protects/i);
    const fresh=await f.review(1,importId,0,draft);
    assert.deepEqual(fresh.config.legacy.order,original.config.legacy.order);
    await assert.rejects(f.commit(1,0,fresh.config,importId),/review the retained import/i);
    approval=await f.accept(1,fresh);
    draft=fresh.config;
  }
  const saved=await f.commit(1,0,draft,approval.importId);
  assert.deepEqual(saved.workspace.config.rules,original.config.rules.filter(rule=>rule.legacySet!==1));
  assert.deepEqual(saved.workspace.config.legacy,original.config.legacy);
});

test('a background restart restores saved settings but does not restore import approval from a tab draft',async t=>{
  const local=storage(), first=await setup(t,local);
  const plan=await first.inspect(1,'Beta'), approval=await first.accept(1,plan);
  budget(plan.config).amount=44;
  const reopened=await setup(t,local);
  assert.equal((await reopened.send(1,'status')).importApproval,undefined);
  await assert.rejects(reopened.commit(1,0,plan.config,approval.importId),/review the retained import/i);
  const preview=await reopened.review(1,approval.importId,0,plan.config);
  assert.equal((await reopened.read(1)).revision,0);
  const fresh=await reopened.accept(1,preview);
  const saved=await reopened.commit(1,0,preview.config,fresh.importId);
  assert.equal(budget(saved.workspace.config).amount,44);
});

test('locking revokes approval and pending previews, requires a real challenge and re-review, and leaves the edited import intact',async t=>{
  const f=await setup(t), original=await f.read(1);
  original.config.protection.accessMode='code';
  await f.commit(1,0,original.config);
  const unlock=async()=>f.send(1,'unlock',{value:(await f.send(1,'status')).challenge.code});
  await unlock();
  const plan=await f.inspect(1,'Beta'), approved=await f.accept(1,plan);
  budget(plan.config).amount=43;
  const pending=await f.inspect(1,'Gamma');
  await f.send(1,'lock');
  await assert.rejects(f.review(1,approved.importId,1,plan.config),/unlock/i);
  await assert.rejects(f.send(1,'unlock',{value:'incorrect challenge'}),/did not match/i);
  await unlock();
  assert.equal((await f.send(1,'load')).importApproval,undefined);
  await assert.rejects(f.accept(1,pending),/preview is no longer current/i);
  await assert.rejects(f.commit(1,1,plan.config,approved.importId),/review the retained import/i);
  const reviewed=await f.review(1,approved.importId,1,plan.config), renewed=await f.accept(1,reviewed);
  const saved=await f.commit(1,1,reviewed.config,renewed.importId);
  assert.equal(saved.workspace.config.legacy.options.sites1,'beta.example');
  assert.equal(budget(saved.workspace.config).amount,43);
});
