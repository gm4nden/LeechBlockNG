import {changes,changeLockReason,settingsKey,windowState,withCurrentAccess,protectionErrors} from '../prototype/workspace.mjs';
import {validateConfig as validate} from './migration.mjs';
import {passwordProofs,randomAccessCode} from '../prototype/demo-credentials.mjs';
import {createEngine,convertCheckpoint} from '../prototype/simulation.mjs';
import {Budget,sameAccounting} from '../prototype/simulation-budget.mjs';

export const STATE='websiteSettingsV1', USAGE='websiteUsageV1';
export function localSecond(epoch) {
  const d=new Date(epoch);
  return d.getDay()*86400+d.getHours()*3600+d.getMinutes()*60+d.getSeconds();
}
const fail=message=>{throw Error(message);};

// Writes from all extension surfaces (including live usage) go through one queue.
// The local record, current usage and classic compatibility fields change in one
// storage.local.set. Remote sync is never read as the running configuration.
export function createRepository({storage,live,initial,clock=Date.now,legacyPolicy=()=>({}),effectiveLegacyOptions=config=>config.legacy?.options,classicBudget=()=>null,classicStatistics=()=>null,project=()=>({}),applyClassic=()=>{},checkDraft=()=>{}}) {
  let record, loading, tail=Promise.resolve(), epoch=0, protectionRecovery='', durableRetired;
  const sessions=new Map(), challenges=new Map();
  const serial=fn=>{const task=tail.then(fn); tail=task.catch(()=>{}); return task;};
  const config=()=>record.workspace.config;
  const revision=()=>record.workspace.revision;
  const policy=()=>legacyPolicy(config(),clock()) || {};
  const recoveryFor=cfg=>protectionErrors(cfg.protection,{legacyOptions:effectiveLegacyOptions(cfg)})[0] || '';
  function validateCandidate(cfg) {
    validate(cfg,{effectiveLegacyOptions});
  }
  function credential() {
    const p=config().protection, legacy=config().legacy?.options;
    const native=settingsKey(p);
    if (native) return {key:native,mode:p.accessMode};
    if (legacy?.oa==='1' && legacy.password) return {key:'classic:'+legacy.password,mode:'password',classic:true};
    if (+legacy?.oa>1) return {key:'classic-code:'+legacy.oa,mode:'code',classic:true,size:Math.min(128,2**(+legacy.oa-2)*32)};
    return null;
  }
  function challenge(actor) {
    const cred=credential(); if (!cred || (actor!=null && sessions.get(actor)===cred.key)) return null;
    const legacy=config().legacy?.options, presentation=cred.classic ?
      cred.mode==='code' ? {asImage:legacy.accessCodeImage!==false,preventPaste:true} :
        {hidePassword:legacy.hpp!==false,preventPaste:legacy.prevPastePassword===true} : {};
    if (cred.mode!=='code' || actor==null) return {mode:cred.mode,...presentation};
    let existing=challenges.get(actor);
    if (!existing || existing.key!==cred.key) {
      let code=''; do {code+=randomAccessCode();} while(code.length<(cred.size || 8));
      existing={key:cred.key,code}; challenges.set(actor,existing);
    }
    return {mode:'code',code:existing.code,...presentation};
  }
  function denyAccess(actor) {
    const p=policy(); if(p.readReason) fail(p.readReason);
    if(challenge(actor)) fail('Unlock website settings before making this change.');
  }
  function lockedRules() {
    const bindings=new Set(policy().lockedRuleIds ?? []);
    const lockable=new Set(config().rules.filter(rule=>rule.lockWhileBlocked).map(rule=>rule.id));
    for (const site of Object.values(live.snapshot())) for (const binding of site.protectionBindings ?? []) if(lockable.has(binding.id)) bindings.add(binding.id);
    return bindings;
  }
  function authorize(actor,diff,{protectionRepair=false}={}) {
    denyAccess(actor);
    const current=config(), p=policy(), locked=lockedRules();
    const reason=changeLockReason(current,localSecond(clock()),protectionRepair?diff.filter(d=>d.entity!=='protection'):diff,{unlockedWith:settingsKey(current.protection),lockedRuleIds:locked});
    if(reason) fail(reason+' Your draft is retained.');
    if(diff.some(d=>p.generalLocked && (d.surfaces.includes('general') || d.surfaces.includes('protection')) || d.entity==='legacy' && p.lockedSets?.size && (d.id===null || p.lockedSets.has(+d.id)))) fail('A blocking classic set protects these settings. Your draft is retained.');
    if(diff.some(d=>d.entity==='sites' && [...p.lockedSets ?? []].some(n=>current.legacy?.members?.[n]?.includes(d.id)))) fail('This website belongs to a protected classic block set.');
    if (diff.some(d=>d.entity==='rules' && d.id===null) && current.rules.some(r=>r.lockWhileBlocked && locked.has(r.id))) fail('Locked restrictions cannot be reordered.');
  }
  function status(actor,includeData=false) {
    const capturedAt=clock(),second=localSecond(capturedAt), p=policy();
    const restriction=challenge(actor), blocked=p.readReason;
    const res={revision:revision(),clock:second,capturedAt,label:blocked || windowState(config().protection,second).label,lockedRuleIds:blocked || restriction?[]:[...lockedRules()],lockedSurfaces:p.generalLocked?['general','protection']:[]};
    res.lockedSiteIds=blocked || restriction?[]:[...new Set([...(p.lockedSets ?? [])].flatMap(n=>config().legacy?.members?.[n] ?? []))];
    if(!blocked && restriction) res.challenge=restriction;
    if(blocked) res.readReason=blocked;
    if(!blocked && !restriction && protectionRecovery) res.protectionRecovery=protectionRecovery;
    if(includeData) {
      res.workspace=restriction || blocked ? null : record.workspace;
      if(res.workspace) {
        const liveSites=Object.fromEntries(Object.entries(live.snapshot()).map(([id,{state,remainingMinutes,bindings,nextTime,gateName,budgets,repeats,tabCount,matchedTabCount}])=>[id,{state,remainingMinutes,bindings,nextTime,gateName,budgets,repeats,tabCount,matchedTabCount}]));
        Object.assign(res,{checkpoint:live.checkpoint(),seeds:live.seeds(),liveSites,notices:record.notices});
      }
    }
    return res;
  }
  async function init() {
    const existing=await storage.get([STATE,USAGE]);
    let saved=existing[STATE], usage=existing[USAGE];
    if(saved) {
      if(saved.schema!==1 || !saved.workspace || usage?.revision!==saved.workspace.revision || !usage.checkpoint) fail('Settings and usage do not match. Your stored data was left untouched.');
      // Older installed records can have valid structures but no overlap
      // between their native Protection windows and Classic editing access.
      // Keep the saved blocking configuration running; only new saves must
      // pass the stricter reachability check.
      validate(saved.workspace.config,{allowUnreachable:true});
      protectionRecovery=recoveryFor(saved.workspace.config);
    } else {
      if(usage) fail('Usage exists without its settings record. Stored data was left untouched.');
      const plan=await initial(), now=clock(); validateCandidate(plan.config);
      const baseline={revision:0,date:new Date(now).toISOString(),summary:[plan.config.sites.length || plan.config.legacy?.sets?.length?'Upgraded existing block sets':'Initial website settings'],config:withCurrentAccess(plan.config)};
      saved={schema:1,workspace:{format:2,revision:0,config:plan.config,versions:[baseline]},notices:plan.notices || [],retired:{}};
      usage={revision:0,checkpoint:createEngine(plan.config,{start:now,seeds:plan.seeds}).checkpoint()};
      await storage.set({...project(plan.config,null),[STATE]:saved,[USAGE]:usage});
    }
    await live.configure(saved.workspace.config,{checkpoint:usage.checkpoint});
    record=saved; durableRetired=saved.retired; applyClassic(config());
    return record;
  }
  function start() {return loading ??= init().catch(e=>{loading=null;throw e;});}
  function forget(actor) {sessions.delete(actor);challenges.delete(actor);}
  async function unlock(actor,value) {
    if(actor==null || typeof value!=='string') fail('Open the settings editor to unlock it.');
    if(policy().readReason) fail(policy().readReason);
    const cred=credential(); if(!cred) return status(actor,true);
    const correct=cred.mode==='code'?value===challenge(actor)?.code:cred.classic?value===config().legacy.options.password:(await passwordProofs(value,[config().protection.accessPassword])).length===1;
    if(!correct || credential()?.key!==cred.key) fail('The settings challenge did not match.');
    sessions.set(actor,cred.key);challenges.delete(actor);return status(actor,true);
  }
  function ageClassic(carried,time) {
    const budget=new Budget(carried.rule,time,undefined,carried.budget);
    budget.refreshClock(time);
    return {...carried,budget:budget.checkpoint(time)};
  }
  function ageRetired(old,cp) {
    const checkpoint=createEngine(old.config,{start:cp.civilHighWater ?? cp.time,startElapsed:cp.elapsedTime ?? cp.time,checkpoint:old.checkpoint}).checkpoint();
    return {...old,checkpoint};
  }
  function classicCheckpoint(rule,cp,time=cp.time) {
    const old=classicBudget(rule,cp.time);if(!old) return null;
    const budget=new Budget(old.rule,cp.time,old.seed);
    if(time!==cp.time) budget.refreshClock(time);
    return {rule:old.rule,budget:budget.checkpoint(time)};
  }
  function classicRules(cfg) {
    return (cfg.legacy?.sets ?? []).map(n=>({id:'legacy-rule-'+cfg.legacy.options['timerId'+n].toLowerCase(),legacySet:n,members:[],kind:'block'}));
  }
  function preferClassic(carried,previous,time) {
    // Two debits can be compared only when they describe the same current
    // period. On an accounting change the actual Classic period is authoritative.
    return !previous || !sameAccounting(carried.rule,previous,time) ||
      previous.legacyStart!==carried.budget.legacyStart || previous.reset!==carried.budget.reset ||
      previous.spent<=carried.budget.spent;
  }
  function conversion(draft,cp) {
    let restored=cp;
    const nativeTime=cp.civilHighWater ?? cp.time;
    const nativeIds=new Set(draft.rules.map(r=>r.id));
    const currentNative=new Set(config().rules.map(r=>r.id));
    const ownedClassic=new Set(classicRules(config()).map(r=>r.id));
    // A restored Classic timer has no native rule. Recover its archived data
    // for the compatibility projection, without replacing an extant owner's row.
    for(const rule of [...draft.rules,...classicRules(draft).filter(r=>!ownedClassic.has(r.id) && !nativeIds.has(r.id))]) {
      const old=Object.hasOwn(record.retired,rule.id) && record.retired[rule.id]; if(!old) continue;
      const native=nativeIds.has(rule.id), current=currentNative.has(rule.id);
      // A still-active owner already has the current native counters. Only
      // a change to an allowance can consume its separate Classic archive.
      if(native && current && (rule.kind!=='budget' || cp.budgets[rule.id] || !old.classicBudget)) continue;
      const archived=ageRetired(old,cp).checkpoint;
      if(restored===cp) restored=structuredClone(cp);
      // Age the sampled ledger directly to its destination clock. Aging
      // first at a corrected wall instant can erase the native period's debit.
      const budget=old.classicBudget
        ? ageClassic(old.classicBudget,rule.kind==='budget'?nativeTime:cp.time).budget
        : archived.budgets[rule.id];
      if(budget && !cp.budgets[rule.id]) restored.budgets[rule.id]=budget;
      if(!cp.statistics?.[rule.id] && archived.statistics?.[rule.id]) {
        restored.statistics ??= {};
        restored.statistics[rule.id]=archived.statistics[rule.id];
      }
      for(const [id,s] of Object.entries(archived.sites)) if(native && !current && s.repeats?.[rule.id]) {
        restored.sites[id] ??= {repeats:{}}; restored.sites[id].repeats[rule.id]=s.repeats[rule.id];
      }
    }
    // A formerly Classic set can become representable through an edit,
    // import or restore. Current profile counters take precedence over its
    // retired lifetime statistics (including an explicit tracking reset).
    // Never take usage from the imported settings.
    for(const rule of draft.rules) {
      if(!cp.statistics?.[rule.id]) {
        const stat=classicStatistics(rule);
        if(stat) {
          if(restored===cp) restored=structuredClone(cp);
          restored.statistics ??= {};
          restored.statistics[rule.id]=stat;
        }
      }
      if(rule.kind!=='budget' || cp.budgets[rule.id]) continue;
      // The live sample uses Classic's actual clock, but comparison with a
      // native debit only makes sense after both reach the native watermark.
      const carried=classicCheckpoint(rule,cp,nativeTime);if(!carried) continue;
      if(!preferClassic(carried,restored.budgets[rule.id],nativeTime)) continue;
      if(restored===cp) restored=structuredClone(cp);
      restored.budgets[rule.id]=carried.budget;
    }
    return convertCheckpoint(restored,draft);
  }
  function sampleLeavingClassic(draft,cp,retired,active) {
    const classicIds=new Set(classicRules(draft).map(r=>r.id));
    for(const rule of classicRules(config())) {
      const {id}=rule;
      if(active.get(id)?.kind==='budget' || classicIds.has(id)) continue;
      const old=Object.hasOwn(record.retired,id)?record.retired[id]:null;
      const source=old?.config.rules[0] ?? rule;
      const stat=classicStatistics(source), carried=classicCheckpoint(source,cp);
      if(!stat && !carried) continue;
      const archived=old?ageRetired(old,cp):{config:{sites:[],rules:[rule]},checkpoint:{time:cp.time,elapsedTime:cp.elapsedTime,civilHighWater:cp.civilHighWater,clockOffset:cp.clockOffset,budgets:{},statistics:{},sites:{}}};
      if(stat) archived.checkpoint.statistics[id]=stat;
      // A native repeat and the subsequent Classic allowance share a timer
      // identity but not accounting. Keep both without replacing the archived
      // native rule that makes its repeat counters recoverable.
      if(carried) {
        const prior=archived.classicBudget && ageClassic(archived.classicBudget,cp.time);
        if(preferClassic(carried,prior?.budget ?? archived.checkpoint.budgets[id],cp.time)) archived.classicBudget=carried;
      }
      retired[id]=archived;
    }
  }
  // The live queue owns this mutation, so a simultaneous settings commit
  // either includes it in its new record or runs before it. Persist it with
  // the same usage checkpoint as the active Statistics restart.
  function restartRetiredStatistics(ids,time) {
    let retired=record.retired;
    for(const id of ids) {
      const old=Object.hasOwn(retired,id) && retired[id];
      if(!old) continue;
      if(retired===record.retired) retired={...retired};
      retired[id]={...old,checkpoint:{...old.checkpoint,statistics:{...old.checkpoint.statistics,[id]:{start:time,total:0}}}};
    }
    if(retired!==record.retired) record={...record,retired};
  }
  async function commit({actor,base,draft,allowLossy=false,notices,imported=false}) {
    return serial(async()=>{
      if(base!==revision()) fail('A newer version was saved. Review the latest settings before saving your draft.');
      validateCandidate(draft); checkDraft(draft, config());
      const previous=config(),diff=changes(previous,draft);
      if(!diff.length) fail('Nothing to save.');
      // An unreachable saved schedule may be repaired outside its native
      // window, but never alongside other changes or a challenge change.
      // Both authorization checks still honor the actual Classic policy.
      const protectionRepair=!!protectionRecovery && !imported && diff.every(d=>d.entity==='protection') &&
        previous.protection.accessMode===draft.protection.accessMode && previous.protection.accessPassword===draft.protection.accessPassword;
      const authDiff=imported?[{entity:'general',surfaces:['general']},...diff]:diff;
      authorize(actor,authDiff,{protectionRepair});
      await live.transaction(async cp=>{
      const converted=conversion(draft,cp);
      if(converted.notices.length && !allowLossy) fail(converted.notices.join('\n')+' Confirm how existing usage will carry forward before saving.');
      const retired={...record.retired}, active=new Map(draft.rules.map(r=>[r.id,r]));
      sampleLeavingClassic(draft,cp,retired,active);
      for(const r of previous.rules) if(!active.has(r.id)) {
        const sites=Object.fromEntries(Object.entries(cp.sites).filter(([,s])=>s.repeats?.[r.id]).map(([id,s])=>[id,{repeats:{[r.id]:s.repeats[r.id]}}]));
        const stat=cp.statistics?.[r.id];
        if(cp.budgets[r.id] || stat || Object.keys(sites).length) retired[r.id]={
          config:{sites:previous.sites.filter(s=>r.members.includes(s.id)).map(({id,basis})=>({id,basis})),rules:[r]},
          checkpoint:{time:cp.time,elapsedTime:cp.elapsedTime,civilHighWater:cp.civilHighWater,clockOffset:cp.clockOffset,budgets:cp.budgets[r.id]?{[r.id]:cp.budgets[r.id]}:{},statistics:stat?{[r.id]:stat}:{},sites},
          ...(retired[r.id]?.classicBudget?{classicBudget:retired[r.id].classicBudget}:{})
        };
      }
      // A native non-budget owner consumes its native archive, but cannot
      // consume a separately sampled Classic allowance.
      for(const [id,rule] of active) if(rule.kind==='budget' || !retired[id]?.classicBudget) delete retired[id];
      // Recheck saved policy after async reconciliation, never the draft's schedule.
      authorize(actor,authDiff,{protectionRepair});
      const version={revision:base+1,date:new Date(clock()).toISOString(),summary:diff.map(d=>d.text),config:withCurrentAccess(draft)};
      const workspace={format:2,revision:version.revision,config:draft,versions:[...record.workspace.versions,version]};
      const next={...record,workspace,retired,notices:notices ?? record.notices};
      const physical=project(draft,previous,converted.checkpoint);
      await storage.set({...physical,[STATE]:next,[USAGE]:{revision:workspace.revision,checkpoint:converted.checkpoint}});
      ++epoch; record=next; durableRetired=next.retired; protectionRecovery=''; applyClassic(draft,physical,actor);
      return {config:draft,checkpoint:converted.checkpoint};
      });
      return status(actor,true);
    });
  }
  return {start,status,unlock,forget,authorize,denyAccess,commit,config,revision,restartRetiredStatistics,
    label:()=>windowState(config().protection,localSecond(clock())).label,
    inspect(actor,draft){denyAccess(actor);validateCandidate(draft);return {notices:conversion(draft,live.checkpoint()).notices};},
    persist(checkpoint){
      if(!record) return Promise.resolve();
      const expected=epoch, snapshot=record;
      return serial(async()=>{
        if(expected!==epoch) return;
        const patch={[USAGE]:{revision:revision(),checkpoint}};
        if(snapshot.retired!==durableRetired) patch[STATE]=snapshot;
        await storage.set(patch);
        durableRetired=snapshot.retired;
      });
    },
  };
}
