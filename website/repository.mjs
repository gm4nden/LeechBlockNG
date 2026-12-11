import {changes,changeLockReason,settingsKey,windowState,withCurrentAccess,protectionErrors} from '../prototype/workspace.mjs';
import {validateConfig as validate} from './migration.mjs';
import {passwordProofs,randomAccessCode} from '../prototype/demo-credentials.mjs';
import {createEngine,convertCheckpoint} from '../prototype/simulation.mjs';
import {sameAccounting} from '../prototype/simulation-budget.mjs';
import {compileInstalledRules,installedUsageSeeds} from '../prototype/installed-rules.mjs';

export const STATE='websiteSettingsV1', USAGE='websiteUsageV1';
export function localSecond(epoch) {
  const d=new Date(epoch);
  return d.getDay()*86400+d.getHours()*3600+d.getMinutes()*60+d.getSeconds();
}
const fail=message=>{throw Error(message);};

const wallHigh=cp=>cp.civilHighWater ?? cp.time;
const elapsed=cp=>cp.elapsedTime ?? cp.time;
const clockFields=cp=>({time:cp.time,elapsedTime:elapsed(cp),civilHighWater:wallHigh(cp),clockOffset:cp.clockOffset});
const nativeArchive=(old,id)=>old?.checkpoint?.budgets[id]?old:old?.nativeBudget;

function ageRetired(old,cp) {
  // Age the inactive allowance to the reached civil clock, not the current
  // (possibly corrected) wall time. Elapsed deadlines retain their own clock.
  const engine=createEngine(old.config,{start:wallHigh(cp),startElapsed:elapsed(cp),checkpoint:old.checkpoint});
  engine.advanceTo(cp.time,{elapsed:0,idle:true});
  return engine.checkpoint();
}

// Store only accounting settings needed to restore a retired checkpoint.
// Never archive a transient policy's credentials or matching expressions.
const accountingRule=rule=>Object.fromEntries(['id','kind','legacySet','members','amount','period','method','offset',
  'legacyPeriod','classicClockShift','rollover','grants','earn','away','awayBasis'].filter(key=>rule[key]!==undefined).map(key=>[key,rule[key]]));
const accountingSites=sites=>sites.map(({id,basis})=>({id,basis}));

function budgetArchive(old,id) {
  const rule=accountingRule({...old.config.rules.find(r=>r.id===id),members:[]});
  return {config:{sites:[],rules:[rule]},checkpoint:{...clockFields(old.checkpoint),budgets:{[id]:old.checkpoint.budgets[id]},
    statistics:{},sites:{}}};
}

function archiveRule(rule,config,cp,next) {
  const id=rule.id;
  const sites=accountingSites(config.sites.filter(s=>rule.members.includes(s.id)));
  const states=Object.fromEntries(sites.filter(s=>cp.sites[s.id]).map(({id:site})=>{
    const {repeats,...runtime}=cp.sites[site];
    const removed=!next.sites.some(s=>s.id===site);
    return [site,{...(removed?runtime:{}),repeats:repeats?.[id]?{[id]:repeats[id]}:{}}];
  }));
  const stat=cp.statistics?.[id],budget=cp.budgets[id],lock=cp.lockdowns?.[id];
  return {config:{sites,rules:[accountingRule(rule)]},checkpoint:{...clockFields(cp),sites:states,
    budgets:budget?{[id]:budget}:{},statistics:stat?{[id]:stat}:{},lockdowns:lock?{[id]:lock}:{}}};
}

function restoreRetired(retired,config,previous,cp,seeded={}) {
  let restored=cp;
  const write=()=>restored===cp?restored=structuredClone(cp):restored;
  for(const rule of config.rules) {
    const id=rule.id,old=Object.hasOwn(retired,id) && retired[id];
    if(!old || seeded[id]) continue;
    if(rule.kind==='budget' && !restored.budgets[id]) {
      const archive=nativeArchive(old,id);
      if(archive) write().budgets[id]=ageRetired(archive,cp).budgets[id];
    }
    // A current owner (including an explicit Statistics restart) takes
    // precedence over previously retired lifetime data.
    const stat=old.checkpoint.statistics?.[id];
    if(stat && !restored.statistics?.[id]) {
      (write().statistics ??= {})[id]=stat;
    }
    const wasInstalled=previous.has(id);
    const lock=old.checkpoint.lockdowns?.[id];
    if(!wasInstalled && lock>elapsed(cp)) {
      (write().lockdowns ??= {})[id]=lock;
    }
    for(const site of rule.members) {
      const prior=old.checkpoint.sites[site];
      if(!prior) continue;
      if(rule.kind==='repeat' && prior.repeats?.[id] && !restored.sites[site]?.repeats?.[id]) {
        ((write().sites[site] ??= {repeats:{}}).repeats ??= {})[id]=prior.repeats[id];
      }
      if(wasInstalled) continue;
      const state=write().sites[site] ??= {repeats:{}};
      // Restore still-live deadlines only for the same site identity.
      for(const field of ['lockdownUntil','overrideUntil','minBlockUntil']) if(prior[field]>elapsed(cp))
        state[field]=Math.max(state[field] ?? 0,prior[field]);
      if(prior.accountingSuspended) state.accountingSuspended=true;
    }
  }
  return convertCheckpoint(restored,config);
}

function pruneRetired(retired,config) {
  // A different rule kind may temporarily replace a budget or periodic
  // repeat without deleting its identity. Keep only the dormant counters.
  for(const rule of config.rules) {
    const id=rule.id,old=Object.hasOwn(retired,id) && retired[id];
    if(!old) continue;
    const archive=rule.kind!=='budget' && nativeArchive(old,id);
    const sites=Object.fromEntries(Object.entries(old.checkpoint.sites).filter(([,site])=>rule.kind!=='repeat' && site.repeats?.[id])
      .map(([site,state])=>[site,{repeats:{[id]:state.repeats[id]}}]));
    if(!Object.keys(sites).length) {
      if(archive) retired[id]=budgetArchive(archive,id);
      else delete retired[id];
    } else {
      retired[id]={config:{rules:[],sites:[]},checkpoint:{...clockFields(old.checkpoint),budgets:{},statistics:{},sites}};
      if(archive) retired[id].nativeBudget=budgetArchive(archive,id);
    }
  }
}

function retireRules(rows,previous,next,cp) {
  const retired={...rows},active=new Map(next.rules.map(r=>[r.id,r]));
  for(const rule of previous.rules) if(active.get(rule.id)?.kind!==rule.kind) {
    const id=rule.id,old=Object.hasOwn(retired,id)?retired[id]:null,row=archiveRule(rule,previous,cp,next),allowance=!cp.budgets[id] && nativeArchive(old,id);
    if(allowance) row.nativeBudget=budgetArchive(allowance,id);
    // A different kind has no live repeat row; it must not erase a dormant
    // repeat when this identity is used, then deleted or changed again.
    for(const [site,state] of Object.entries(old?.checkpoint.sites ?? {})) if(state.repeats?.[id] && !row.checkpoint.sites[site]?.repeats?.[id])
      ((row.checkpoint.sites[site] ??= {repeats:{}}).repeats ??= {})[id]=state.repeats[id];
    retired[id]=row;
  }
  pruneRetired(retired,next);
  return retired;
}

// Management may replace or remove a budget while the browser is stopped.
// Its fixed-period accounting identity is fully described by the durable
// checkpoint; no saved copy of the administrator's policy is required.
function reconcilePolicy(saved,cp,effective) {
  const active=new Map(effective.rules.map(r=>[r.id,r]));
  const removed=Object.entries(cp.budgets).filter(([id])=>active.get(id)?.kind!=='budget');
  const restoring=effective.rules.some(r=>{
    const old=Object.hasOwn(saved.retired,r.id) && saved.retired[r.id];
    return old && (r.kind==='budget' && !cp.budgets[r.id] && nativeArchive(old,r.id) ||
      old.checkpoint.statistics?.[r.id] && !cp.statistics?.[r.id] ||
      r.kind==='repeat' && r.members.some(site=>old.checkpoint.sites[site]?.repeats?.[r.id] && !cp.sites[site]?.repeats?.[r.id]));
  });
  if(!removed.length && !restoring) return {checkpoint:convertCheckpoint(cp,effective).checkpoint,retired:saved.retired};
  const retired={...saved.retired};
  for(const [id,budget] of removed) {
    const authored=saved.workspace.config.rules.find(r=>r.id===id);
    const rule={...authored,id,kind:'budget',members:[],amount:budget.capacity/60_000,method:budget.method,
      period:budget.period/60_000,offset:budget.offset/60_000,legacyPeriod:budget.legacyPeriod,rollover:budget.rollover,classicClockShift:budget.classicClockShift};
    const row=archiveRule(rule,{sites:[]},cp,effective),old=Object.hasOwn(retired,id) && retired[id];
    if(old) row.checkpoint.sites=old.checkpoint.sites;
    retired[id]=row;
  }
  const previous=new Set([...Object.keys(cp.budgets),...Object.keys(cp.statistics ?? {})]);
  const converted=restoreRetired(retired,effective,previous,cp).checkpoint;
  const checkpoint=createEngine(effective,{start:cp.time,checkpoint:converted}).checkpoint();
  pruneRetired(retired,effective);
  return {checkpoint,retired};
}

// Schema 1 could hold a sampled allowance alongside a retired native
// checkpoint. Fold the reached period into ONE native allowance on upgrade,
// conservatively retaining observed debit and never recreating allowance.
function mergeHistoricalDebit(rule,current,older,time,currentObserved,olderObserved) {
  if(!current || !older || !current.legacyPeriod || !sameAccounting(rule,older,time) ||
      current.legacyStart!==older.legacyStart || current.reset!==older.reset) return current;
  const spent=Math.max(current.spent,older.spent);
  // A rollover inferred while aging an obsolete checkpoint cannot undo
  // an actual observation in the reached period (or vice versa).
  const rollover=olderObserved>=current.legacyStart && currentObserved<current.legacyStart?older:current;
  const carry=Math.min(current.capacity,rollover.carry);
  return {...current,spent,carry,balance:Math.max(0,current.capacity+(current.rollover?carry:0)-spent),
    legacyTrackedCarry:Math.min(rollover.legacyTrackedCarry,Math.max(0,current.capacity-spent))};
}

const legacySamples=row=>row.classicBudgets ?? (row.classicBudget?[row.classicBudget]:[]);
const observedAt=sample=>sample.sourceStart ?? sample.budget.legacyStart;
function archiveWatermark(rows,time) {
  for(const row of Object.values(rows ?? {})) for(const sample of legacySamples(row)) time=Math.max(time,observedAt(sample));
  return time;
}

function upgradeRetired(rows,cp) {
  const retired={},observed=new Map();
  for(const [id,row] of Object.entries(rows ?? {})) {
    const {classicBudget,classicBudgets,...old}=row;
    old.config={sites:accountingSites(old.config.sites),rules:old.config.rules.map(accountingRule)};
    const samples=legacySamples(row);
    // Prefer a truly observed reached period to an age-inferred future
    // sample. Consolidate any other reached debit before discarding it.
    const sample=samples.reduce((latest,s)=>!latest || observedAt(s)>observedAt(latest) ||
      observedAt(s)===observedAt(latest) && s.budget.legacyStart>latest.budget.legacyStart?s:latest,null);
    if(sample) {
      const sampleAt=s=>{
        const rule=accountingRule({...s.rule,members:[]}),time=s.budget.legacyStart;
        return {config:{sites:[],rules:[rule]},checkpoint:{
          ...clockFields(old.checkpoint),time,civilHighWater:time,budgets:{[id]:s.budget},sites:{},statistics:{}}};
      };
      const allowance=sampleAt(sample),rule=allowance.config.rules[0],checkpoint=ageRetired(allowance,cp);
      const previous=nativeArchive(old,id);
      let source=observedAt(sample);
      for(const [other,otherSource] of [...samples.filter(s=>s!==sample).map(s=>[sampleAt(s),observedAt(s)]),
        ...(previous?[[previous,previous.checkpoint.budgets[id].legacyStart]]:[])]) {
        const aged=ageRetired(other,cp).budgets[id];
        const merged=mergeHistoricalDebit(rule,checkpoint.budgets[id],aged,wallHigh(cp),source,otherSource);
        if(merged!==checkpoint.budgets[id]) source=Math.max(source,otherSource);
        checkpoint.budgets[id]=merged;
      }
      observed.set(id,source);
      old.nativeBudget=budgetArchive({config:allowance.config,checkpoint},id);
      if(old.checkpoint.budgets[id]) old.checkpoint={...old.checkpoint,budgets:{}};
    }
    if(old.nativeBudget) old.nativeBudget=budgetArchive(old.nativeBudget,id);
    retired[id]=old;
  }
  return {retired,observed};
}

function overrideUsage(raw,at) {
  const until=(Number(raw.oret || 0)-(Number(raw.clockOffset)||0)*60)*1000;
  return {until:until>at?until:null,periodStart:Number(raw.orlps)||0,count:Number(raw.orlc)||0};
}

function seedWatermark(seeds,time) {
  return Object.values(seeds).reduce((water,seed)=>Math.max(water,seed.observedStart ?? water),time);
}

function mergeCalendarSeeds(seeds,effective,raw,at,highWater,sets) {
  if(highWater<=at) return;
  const calendarSeeds=installedUsageSeeds(effective,raw,highWater,sets);
  for(const [id,seed] of Object.entries(seeds)) if(calendarSeeds[id]) {
    const {spent,carry,trackedCarry,rolloverEnd}=calendarSeeds[id];
    // The corrected wall may be in a preceding period. Do not refill an
    // actually observed debit while consolidating the two old calendars.
    if(spent!==undefined) Object.assign(seed,{spent:Math.max(seed.spent,spent),
      carry:Math.min(seed.carry,carry),trackedCarry:Math.min(seed.trackedCarry,trackedCarry),rolloverEnd});
  }
}

function upgradeUsage(saved,usage,effective,raw,at) {
  // Native checkpoints already own their counters. Only formerly Classic
  // and managed identities may consume physical usage at this boundary.
  const sets=effective.rules.filter(r=>r.classicPolicy).map(r=>r.legacySet);
  const seeds=installedUsageSeeds(effective,raw,at,sets);
  const source=usage.checkpoint;
  const existing=new Set(effective.rules.filter(r=>!r.classicPolicy ||
    !seeds[r.id] && (source.budgets[r.id] || source.statistics?.[r.id])).map(r=>r.id));
  const converted=convertCheckpoint(source,effective).checkpoint;
  const engine=createEngine(effective,{start:at,checkpoint:converted});
  let runtime=engine.checkpoint();
  const highWater=archiveWatermark(saved.retired,seedWatermark(seeds,wallHigh(runtime)));
  if(highWater>wallHigh(runtime)) {
    engine.advanceTo(highWater,{idle:true,elapsed:0});
    engine.advanceTo(at,{idle:true,elapsed:0});
    runtime=engine.checkpoint();
  }
  const {retired,observed}=upgradeRetired(saved.retired,runtime);
  // Use the budget watermark for allowances, but the actual wall instant
  // for lockdown, minimum block and override deadlines.
  mergeCalendarSeeds(seeds,effective,raw,at,wallHigh(runtime),sets);
  // The synthetic site is new. An empty checkpoint row must not shadow a
  // physical lockdown, minimum block, override or suspended-accounting seed.
  for(const rule of effective.rules) if(!existing.has(rule.id)) {
    delete runtime.budgets[rule.id];
    delete runtime.statistics[rule.id];
    delete runtime.lockdowns?.[rule.id];
    for(const id of rule.members) delete runtime.sites[id];
  }
  const restored=restoreRetired(retired,effective,existing,runtime,seeds).checkpoint;
  restored.overrideUsage=overrideUsage(raw,at);
  const checkpoint=createEngine(effective,{start:at,checkpoint:restored,seeds}).checkpoint();
  for(const rule of effective.rules) if(seeds[rule.id]) {
    const archive=nativeArchive(retired[rule.id],rule.id);
    if(archive && checkpoint.budgets[rule.id]) checkpoint.budgets[rule.id]=mergeHistoricalDebit(
      rule,checkpoint.budgets[rule.id],ageRetired(archive,checkpoint).budgets[rule.id],wallHigh(checkpoint),
      seeds[rule.id].observedStart ?? at,observed.get(rule.id) ?? archive.checkpoint.budgets[rule.id].legacyStart);
  }
  pruneRetired(retired,effective);
  return {retired,checkpoint};
}

// Writes from all extension surfaces (including live usage) go through one queue.
// The local record, current usage and classic compatibility fields change in one
// storage.local.set. Remote sync is never read as the running configuration.
export function createRepository({storage,live,initial,clock=Date.now,legacyPolicy=()=>({}),effectiveLegacyOptions=config=>config.legacy?.options,managedSets=[],managedOptions=[],readLegacyProfile=()=>({}),project=()=>({}),applyClassic=()=>{},checkDraft=()=>{}}) {
  let record, effective, loading, tail=Promise.resolve(), epoch=0, protectionRecovery='', durableRetired;
  const sessions=new Map(), challenges=new Map();
  const serial=fn=>{const task=tail.then(fn); tail=task.catch(()=>{}); return task;};
  const config=()=>record.workspace.config;
  const revision=()=>record.workspace.revision;
  const effectiveConfig=()=>effective;
  const compile=cfg=>compileInstalledRules(cfg,effectiveLegacyOptions(cfg),managedSets,managedOptions);
  const managed=new Set(managedOptions);
  const legacyAccess=()=>effectiveLegacyOptions(config());
  const policy=()=>legacyPolicy(config(),clock()) || {};
  const recoveryFor=cfg=>protectionErrors(cfg.protection,{legacyOptions:effectiveLegacyOptions(cfg)})[0] || '';
  function validateCandidate(cfg) {
    validate(cfg,{effectiveLegacyOptions});
  }
  function credential() {
    const p=config().protection, legacy=legacyAccess(),archived=config().legacy?.options;
    const classic=legacy?.oa==='1' && legacy.password ? {key:'classic:'+legacy.password,mode:'password',classic:true} :
      +legacy?.oa>1 ? {key:'classic-code:'+legacy.oa,mode:'code',classic:true,size:Math.min(128,2**(+legacy.oa-2)*32)} : null;
    if(classic && (managed.has('oa') || managed.has('password') ||
      legacy.oa!==archived?.oa || legacy.oa==='1' && legacy.password!==archived?.password)) return classic;
    const native=settingsKey(p);
    return native ? {key:native,mode:p.accessMode} : classic;
  }
  function challenge(actor) {
    const cred=credential(); if (!cred || (actor!=null && sessions.get(actor)===cred.key)) return null;
    const legacy=legacyAccess(), presentation=cred.classic ?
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
    const lockable=new Set(effectiveConfig().rules.filter(rule=>rule.lockWhileBlocked).map(rule=>rule.id));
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
    let saved=existing[STATE], usage=existing[USAGE],nextEffective;
    if(saved) {
      if(![1,2].includes(saved.schema) || !saved.workspace || usage?.revision!==saved.workspace.revision || !usage.checkpoint) fail('Settings and usage do not match. Your stored data was left untouched.');
      // Older installed records can have valid structures but no overlap
      // between their native Protection windows and Classic editing access.
      // Keep the saved blocking configuration running; only new saves must
      // pass the stricter reachability check.
      validate(saved.workspace.config,{allowUnreachable:true});
      protectionRecovery=recoveryFor(saved.workspace.config);
      nextEffective=compile(saved.workspace.config);
      if(saved.schema===1) {
        const raw=await readLegacyProfile(),now=clock();
        const {retired,checkpoint}=upgradeUsage(saved,usage,nextEffective,raw,now);
        saved={...saved,schema:2,retired};
        usage={revision:saved.workspace.revision,checkpoint};
        // Upgrade and installing its configuration are one storage transaction:
        // the old record, history and counters remain intact on any failure.
        await storage.set({...project(saved.workspace.config),[STATE]:saved,[USAGE]:usage});
      } else {
        // Administrator policy can change between browser sessions. Preserve
        // the known usage even when the resulting accounting identity differs.
        const {checkpoint,retired}=reconcilePolicy(saved,usage.checkpoint,nextEffective);
        usage={...usage,checkpoint};
        if(retired!==saved.retired) {
          saved={...saved,retired};
          await storage.set({[STATE]:saved,[USAGE]:usage});
        }
      }
    } else {
      if(usage) fail('Usage exists without its settings record. Stored data was left untouched.');
      const plan=await initial(),raw=await readLegacyProfile(),now=clock(); validateCandidate(plan.config);
      nextEffective=compile(plan.config);
      const baseline={revision:0,date:new Date(now).toISOString(),summary:[plan.config.sites.length || plan.config.legacy?.sets?.length?'Upgraded existing block sets':'Initial website settings'],config:withCurrentAccess(plan.config)};
      saved={schema:2,workspace:{format:2,revision:0,config:plan.config,versions:[baseline]},notices:plan.notices || [],retired:{}};
      const physicalSeeds=installedUsageSeeds(nextEffective,raw,now),highWater=seedWatermark(physicalSeeds,now);
      mergeCalendarSeeds(physicalSeeds,nextEffective,raw,now,highWater);
      const seeds={...plan.seeds,...physicalSeeds};
      const checkpoint=createEngine(nextEffective,{start:now,seeds,checkpoint:{
        time:now,elapsedTime:now,civilHighWater:highWater,budgets:{},sites:{},statistics:{},overrideUsage:overrideUsage(raw,now)}}).checkpoint();
      usage={revision:0,checkpoint};
      await storage.set({...project(plan.config),[STATE]:saved,[USAGE]:usage});
    }
    await live.configure(nextEffective,{checkpoint:usage.checkpoint});
    record=saved; effective=nextEffective; durableRetired=saved.retired; applyClassic(config());
    return record;
  }
  function start() {return loading ??= init().catch(e=>{loading=null;throw e;});}
  function forget(actor) {sessions.delete(actor);challenges.delete(actor);}
  async function unlock(actor,value) {
    if(actor==null || typeof value!=='string') fail('Open the settings editor to unlock it.');
    if(policy().readReason) fail(policy().readReason);
    const cred=credential(); if(!cred) return status(actor,true);
    const correct=cred.mode==='code'?value===challenge(actor)?.code:cred.classic?value===legacyAccess().password:(await passwordProofs(value,[config().protection.accessPassword])).length===1;
    if(!correct || credential()?.key!==cred.key) fail('The settings challenge did not match.');
    sessions.set(actor,cred.key);challenges.delete(actor);return status(actor,true);
  }
  function conversion(draft,cp) {
    const next=compile(draft);
    return {...restoreRetired(record.retired,next,new Set(effective.rules.map(r=>r.id)),cp),config:next};
  }
  // The live queue owns this mutation, so a simultaneous settings commit
  // either includes it in its new record or runs before it. Persist it with
  // the same usage checkpoint as the active Statistics restart.
  function restartRetiredStatistics(ids,time) {
    let retired=record.retired;
    for(const id of ids) {
      const old=Object.hasOwn(retired,id) && retired[id];
      if(!old) continue;
      if(effective.rules.some(rule=>rule.id===id)) continue;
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
      const retired=retireRules(record.retired,effective,converted.config,cp);
      // Recheck saved policy after async reconciliation, never the draft's schedule.
      authorize(actor,authDiff,{protectionRepair});
      // Conversion retains historical rows for accounting comparison; the
      // durable checkpoint must describe only the installed rule set.
      const checkpoint=createEngine(converted.config,{start:cp.time,checkpoint:converted.checkpoint}).checkpoint();
      const version={revision:base+1,date:new Date(clock()).toISOString(),summary:diff.map(d=>d.text),config:withCurrentAccess(draft)};
      const workspace={format:2,revision:version.revision,config:draft,versions:[...record.workspace.versions,version]};
      const next={...record,workspace,retired,notices:notices ?? record.notices};
      await storage.set({...project(draft),[STATE]:next,[USAGE]:{revision:workspace.revision,checkpoint}});
      ++epoch; record=next; effective=converted.config; durableRetired=next.retired; protectionRecovery=''; applyClassic(draft);
      return {config:effective,checkpoint};
      });
      return status(actor,true);
    });
  }
  function refreshManagedHosted(stage) {
    return serial(async()=>{
      const result=await live.transaction(async cp=>{
        const plan=stage(config(),effective);
        if(!plan) return null;
        const converted=restoreRetired(record.retired,plan.config,new Set(effective.rules.map(r=>r.id)),cp);
        const checkpoint=createEngine(plan.config,{start:cp.time,checkpoint:converted.checkpoint}).checkpoint();
        const retired=retireRules(record.retired,effective,plan.config,cp),next={...record,retired};
        const patch={websiteManagedHostedV1:plan.cache,[USAGE]:{revision:revision(),checkpoint}};
        if(Object.keys(retired).length || Object.keys(record.retired).length || record.retired!==durableRetired) patch[STATE]=next;
        await storage.set(patch);
        ++epoch; record=next; effective=plan.config; durableRetired=record.retired;
        plan.publish();
        return {config:effective,checkpoint};
      });
      return !!result?.config;
    });
  }
  return {start,status,unlock,forget,authorize,denyAccess,commit,config,effectiveConfig,revision,restartRetiredStatistics,refreshManagedHosted,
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
