import {changes,changeLockReason,settingsKey,windowState,withCurrentAccess,protectionErrors,classicSetName,missingClassicPasswords,classicPasswordProblem,prepareRuleActivation} from '../prototype/workspace.mjs';
import {sanitizeSchemaOne,validateConfig as validate} from './migration.mjs';
import {passwordProofs,randomAccessCode} from '../prototype/demo-credentials.mjs';
import {createEngine,convertCheckpoint} from '../prototype/simulation.mjs';
import {sameAccounting} from '../prototype/simulation-budget.mjs';
import {compileInstalledRules,installedUsageSeeds,legacyRuleId} from '../prototype/installed-rules.mjs';

const {MAX_SETS,checkTimerOffsetFormat}=globalThis.LeechBlockLegacy;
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
const statisticsShift=rule=>Number(rule?.classicClockShift ?? (Number(rule?.classicPolicy?.general?.clockOffset)||0)*60_000)||0;
function accountingRule(rule) {
  const accounting={classicClockShift:statisticsShift(rule)};
  for(const key of ['id','kind','legacySet','members','basis','amount','period','method','offset',
    'legacyPeriod','rollover','grants','earn','away','awayBasis','minBreak','recoveryStart']) if(rule[key]!==undefined) accounting[key]=rule[key];
  return accounting;
}
// Keep enough information to retire a former administrator-owned rule even
// when its policy is no longer available, without persisting that policy.
const installedAccounting=config=>config.rules.map(accountingRule);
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

function restoreRetired(retired,config,previous,cp) {
  let restored=cp;
  const write=()=>restored===cp?restored=structuredClone(cp):restored;
  for(const rule of config.rules) {
    const id=rule.id,old=Object.hasOwn(retired,id) && retired[id];
    if(!old) continue;
    if(rule.kind==='budget' && !restored.budgets[id]) {
      const archive=nativeArchive(old,id);
      if(archive) write().budgets[id]=ageRetired(archive,cp).budgets[id];
    }
    // A current owner (including an explicit Statistics restart) takes
    // precedence over previously retired lifetime data.
    const stat=old.checkpoint.statistics?.[id];
    if(stat && !restored.statistics?.[id]) {
      (write().statistics ??= {})[id]=shiftStatistics(stat,statisticsShift(old.config.rules.find(r=>r.id===id)),statisticsShift(rule));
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
    const sites=Object.fromEntries(Object.entries(old.checkpoint.sites)
      .filter(([site,state])=>state.repeats?.[id] && (rule.kind!=='repeat' || !rule.members.includes(site)))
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

function retireRules(rows,previous,next,cp,prune=true) {
  const retired={...rows},active=new Map(next.rules.map(r=>[r.id,r]));
  for(const rule of previous.rules) {
    const id=rule.id,nextRule=active.get(id),old=Object.hasOwn(retired,id)?retired[id]:null;
    if(nextRule?.kind===rule.kind) {
      if(rule.kind!=='repeat') continue;
      let sites;
      for(const site of rule.members) {
        if(nextRule.members.includes(site)) continue;
        const repeat=cp.sites[site]?.repeats?.[id];
        if(!repeat?.counted && !repeat?.due) continue;
        (sites ??= {...old?.checkpoint.sites})[site]={repeats:{[id]:repeat}};
      }
      if(sites) retired[id]={
        ...old,config:old?.config ?? {sites:[],rules:[]},
        checkpoint:{...clockFields(cp),budgets:{},statistics:{},...old?.checkpoint,sites}
      };
      continue;
    }
    const row=archiveRule(rule,previous,cp,next),allowance=!cp.budgets[id] && nativeArchive(old,id);
    if(allowance) row.nativeBudget=budgetArchive(allowance,id);
    // A different kind has no live repeat row; it must not erase a dormant
    // repeat when this identity is used, then deleted or changed again.
    for(const [site,state] of Object.entries(old?.checkpoint.sites ?? {})) if(state.repeats?.[id] && !row.checkpoint.sites[site]?.repeats?.[id])
      ((row.checkpoint.sites[site] ??= {repeats:{}}).repeats ??= {})[id]=state.repeats[id];
    retired[id]=row;
  }
  if(prune) pruneRetired(retired,next);
  return retired;
}

function shiftStatistics(stat,from,to) {
  return from===to?stat:{...stat,start:stat.start+to-from};
}

function shiftActiveStatistics(checkpoint,activeStatistics,previous,rules) {
  for(const rule of rules) {
    const id=rule.id,old=previous.get(id);
    // Restored rows have already been shifted from their archived clock.
    if(!old || !activeStatistics?.[id]) continue;
    const delta=statisticsShift(rule)-statisticsShift(old);
    if(delta) checkpoint.statistics[id].start+=delta;
  }
}

// Reconcile against the previous owner, never against the current managed
// options. Older schema-2 records may lack metadata, but still name the
// durable rule identities in the accounting rows.
function reconcilePolicy(saved,cp,effective) {
  const active=new Map(effective.rules.map(rule=>[rule.id,rule]));
  const authored=new Map(saved.workspace.config.rules.map(rule=>[rule.id,rule]));
  const options=saved.workspace.config.legacy?.options;
  const numbered=new Map();
  for(let n=1;n<=Number(options?.numSets);n++) numbered.set(legacyRuleId(options['timerId'+n]),n);
  const previous=new Map((saved.installed ?? []).map(rule=>[rule.id,rule]));
  const sites=new Map(Object.keys(cp.sites).map(id=>[id,{id,basis:'open'}]));
  for(const [site,state] of Object.entries(cp.sites)) for(const id of Object.keys(state.repeats ?? {})) {
    if(!previous.has(id)) previous.set(id,{id,kind:'repeat',members:[]});
    const rule=previous.get(id);
    if(!rule.members.includes(site)) previous.set(id,{...rule,members:[...rule.members,site]});
  }
  for(const id of new Set([...Object.keys(cp.budgets),...Object.keys(cp.statistics ?? {}),...Object.keys(cp.lockdowns ?? {})])) {
    if(previous.has(id)) continue;
    const budget=cp.budgets[id],rule=authored.get(id);
    previous.set(id,{...rule,id,legacySet:rule?.legacySet ?? numbered.get(id),
      kind:budget?'budget':rule?.kind ?? 'block',members:rule?.members ?? [],
      ...(budget && {amount:budget.capacity/60_000,method:budget.method,period:budget.period/60_000,
        offset:budget.offset/60_000,legacyPeriod:budget.legacyPeriod,rollover:budget.rollover}),
      classicClockShift:budget?.classicClockShift ?? (numbered.has(id)?(Number(options.clockOffset)||0)*60_000:0)});
  }
  const removed=[...previous.values()].filter(rule=>{
    const next=active.get(rule.id);
    return next?.kind!==rule.kind || rule.kind==='repeat' && rule.members.some(site=>!next.members.includes(site));
  });
  const restoring=effective.rules.some(({id})=>Object.hasOwn(saved.retired,id));
  let retired=saved.retired;
  if(removed.length || restoring) retired=retireRules(retired,{rules:removed,sites:[...sites.values()]},effective,cp,false);
  const converted=restoreRetired(retired,effective,previous,cp).checkpoint;
  shiftActiveStatistics(converted,cp.statistics,previous,effective.rules);
  const checkpoint=createEngine(effective,{start:cp.time,checkpoint:converted}).checkpoint();
  if(retired!==saved.retired) pruneRetired(retired,effective);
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
  const currentSeen=currentObserved>=current.legacyStart, olderSeen=olderObserved>=current.legacyStart;
  const rollover=olderSeen && !currentSeen?older:current;
  const carry=Math.min(current.capacity,currentSeen===olderSeen?Math.min(current.carry,older.carry):rollover.carry);
  const tracked=currentSeen===olderSeen?Math.min(current.legacyTrackedCarry,older.legacyTrackedCarry):rollover.legacyTrackedCarry;
  return {...current,spent,carry,balance:Math.max(0,current.capacity+(current.rollover?carry:0)-spent),
    legacyRolloverEnd:currentSeen===olderSeen?Math.max(current.legacyRolloverEnd,older.legacyRolloverEnd):rollover.legacyRolloverEnd,
    legacyTrackedCarry:Math.min(tracked,Math.max(0,current.capacity-spent))};
}

const legacySamples=row=>row.classicBudgets ?? (row.classicBudget?[row.classicBudget]:[]);
function observedAt({sourceStart,budget:{legacyStart,spent}}) {
  const reported=sourceStart ?? legacyStart;
  // Schema 1 used the later of the debit period and the rollover deadline
  // minus the period length. After shortening a limit the latter could be
  // in the future. A real newer debit would have dated the sample itself.
  return reported<=legacyStart?reported:spent>0?legacyStart:-Infinity;
}
function archiveWatermark(rows,time) {
  for(const row of Object.values(rows ?? {})) for(const sample of legacySamples(row)) time=Math.max(time,observedAt(sample));
  return time;
}

function historicStatisticsShift(versions,id) {
  for(let i=versions.length-1;i>=0;i--) {
    const {rules,legacy}=versions[i].config;
    const rule=rules.find(rule=>rule.id===id);
    if(rule || legacy?.sets.some(set=>{
      const timer=legacy.options['timerId'+set];
      return timer && legacyRuleId(timer)===id;
    }))
      return rule?.classicClockShift ?? (Number(legacy?.options.clockOffset)||0)*60_000;
  }
  return 0;
}

function hasNumberedSlot(options,id) {
  for(let n=1;n<=Number(options?.numSets);n++) {
    const timer=options['timerId'+n];
    if(timer && legacyRuleId(timer)===id) return true;
  }
  return false;
}

function schemaOneStatisticsShift(rule,stat,versions,archivedAt,physical,physicalShift,priorSettings) {
  if(rule.classicClockShift!=null || rule.classicPolicy?.general?.clockOffset!=null) return statisticsShift(rule);
  const shift=historicStatisticsShift(versions,rule.id);
  if(!shift || stat.total!==0) return shift;
  // The old retired restart wrote wall time, while the same Restart All
  // wrote shifted whole seconds to the numbered storage slot. An unused
  // Classic sample also has zero total, but already matches the slot.
  if(physical?.[1]===0) {
    const start=stat.start/1000;
    // Without a current shift, matching seconds can also indicate a restart.
    // An unused sample has no fractional seconds and predates retirement.
    if(physical[0]===start && (physicalShift || stat.start-shift<=archivedAt)) return shift;
    if(physical[0]===Math.floor(start)+physicalShift/1000) return 0;
  }
  // Restart All could only reset the IDs in numbered slots. A positive
  // shift can put an unused sample after retirement even when its slot was
  // removed in that same save. Check History as well for a slot that was
  // cleared and could still be restarted before it was later removed.
  if(stat.start<archivedAt) return shift;
  if(hasNumberedSlot(priorSettings,rule.id)) return 0;
  const version=versions.findLast(({date})=>{
    const savedAt=Date.parse(date);
    return savedAt>=archivedAt && savedAt<=stat.start;
  });
  return hasNumberedSlot(version?.config.legacy?.options,rule.id)?0:shift;
}

function upgradeRetired(rows,versions,cp,physical,physicalShift,priorSettings) {
  const retired={},observed=new Map();
  for(const [id,row] of Object.entries(rows ?? {})) {
    const {classicBudget,classicBudgets,...old}=row;
    const rule=old.config.rules.find(rule=>rule.id===id),stat=old.checkpoint.statistics?.[id];
    if(rule?.legacySet && stat) {
      const shift=schemaOneStatisticsShift(rule,stat,versions,old.checkpoint.time,physical.get(id),physicalShift,priorSettings);
      // Rebase Statistics alone. Changing the archived rule's clock would
      // reinterpret its fixed allowance boundaries and invalidate aging.
      const rebased=shiftStatistics(stat,shift,statisticsShift(rule));
      if(rebased!==stat) old.checkpoint={...old.checkpoint,statistics:{...old.checkpoint.statistics,[id]:rebased}};
    }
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

function* numberedUsage(raw,identities=raw) {
  for(let n=1;n<=Number(identities?.numSets);n++) {
    const timer=identities['timerId'+n],data=raw['timedata'+n];
    if(timer && Array.isArray(data)) yield [legacyRuleId(timer),n,data];
  }
}

const physicalStatistics=data=>({start:data[0]*1000,total:data[1]*1000});

function archiveClearedStatistics(config,effective,raw,cp,managedSets,retired={}) {
  const archive=config.legacy;
  if(!archive) return retired;
  const installed=new Set(effective.rules.map(rule=>rule.id));
  const occupied=new Set([...archive.sets,...archive.converted,...managedSets]);
  const cleared=new Map();
  for(let n=1;n<=Number(archive.options.numSets);n++) {
    const timer=archive.options['timerId'+n];
    if(timer && !occupied.has(n)) cleared.set(legacyRuleId(timer),n);
  }
  const managed=managedSets instanceof Set?managedSets:new Set(managedSets);
  if(!cleared.size) return retired;
  const classicClockShift=(Number(raw.clockOffset ?? archive.options.clockOffset)||0)*60_000;
  for(const [id,slot,data] of numberedUsage(raw,{...archive.options,...raw})) {
    const legacySet=cleared.get(id);
    if(!legacySet || !(data[1]>0) || installed.has(id) || managed.has(slot)) continue;
    const row=retired[id];
    if(row?.checkpoint.statistics?.[id]) continue;
    const source=row?.config.rules.find(rule=>rule.id===id);
    const stat=shiftStatistics(physicalStatistics(data),classicClockShift,source?statisticsShift(source):classicClockShift);
    retired[id]={...row,config:source?row.config:{
      sites:row?.config.sites ?? [],rules:[...row?.config.rules ?? [],{id,legacySet,classicClockShift}]},checkpoint:{
      ...(row?.checkpoint ?? {...clockFields(cp),sites:{},budgets:{}}),statistics:{...row?.checkpoint.statistics,[id]:stat}}};
  }
  return retired;
}

function transferLegacyLockdowns(cp,native,classic,physical,shift,original) {
  const wallOffset=cp.time-elapsed(cp),oldOffset=original.time-elapsed(original);
  const projected=new Map();
  for(const rule of [...native,...classic]) {
    const wall=physical.get(rule.id)?.[4]*1000-shift;
    if(!(wall>cp.time)) continue;
    cp.lockdowns[rule.id]=Math.max(cp.lockdowns[rule.id] ?? 0,wall-wallOffset);
    if(!rule.classicPolicy && rule.enabled) for(const site of rule.members)
      projected.set(site,Math.max(projected.get(site) ?? 0,wall-oldOffset));
  }
  for(const [site,until] of projected) if(cp.sites[site]?.lockdownUntil===until)
    cp.sites[site].lockdownUntil=null;
}

function upgradeUsage(saved,usage,effective,raw,at,authored,managedSets) {
  const original=usage.checkpoint, old=saved.workspace.config;
  // A schema-1 native owner has a native accounting row. An archived
  // Classic owner (including a managed converted timer) instead has a
  // physical row. The newly installed policy cannot select that source.
  const native=old.rules.filter(rule=>!rule.legacySet || original.budgets[rule.id] || original.statistics?.[rule.id] ||
    rule.kind==='repeat' && rule.members.some(site=>original.sites[site]?.repeats?.[rule.id]));
  const nativeIds=new Set(native.map(rule=>rule.id)), tombstones=new Set(old.legacy?.converted?.flatMap(n=>{
    const id=legacyRuleId(old.legacy.options['timerId'+n]);
    return old.rules.some(rule=>rule.id===id)?[]:[id];
  }));
  const priorSettings={...old.legacy?.options,...raw};
  const missingNative=new Set(old.rules.filter(rule=>!nativeIds.has(rule.id)).map(rule=>rule.id));
  const fallbackSets=[],physical=new Map();
  for(const [id,n,data] of numberedUsage(priorSettings)) {
    physical.set(id,data);
    if(!nativeIds.has(id) && !tombstones.has(id) && (missingNative.has(id) ||
      old.legacy?.sets.some(set=>legacyRuleId(old.legacy.options['timerId'+set])===id))) fallbackSets.push(n);
  }
  const classic=compileInstalledRules({sites:old.sites,rules:[]},priorSettings,fallbackSets);
  const classicRules=classic.rules.filter(rule=>!nativeIds.has(rule.id) && !tombstones.has(rule.id));
  const seeds=installedUsageSeeds({...classic,rules:classicRules},priorSettings,at);
  const previous={...old,classicGeneral:classic.classicGeneral ?? {},
    sites:[...old.sites,...classic.sites.filter(site=>site.classicPolicy && classicRules.some(rule=>seeds[rule.id] && rule.members.includes(site.id)))],
    rules:[...native,...classicRules.filter(rule=>seeds[rule.id])]};
  const highWater=archiveWatermark(saved.retired,seedWatermark(seeds,Math.max(wallHigh(original),at)));
  const nativeConfig={...previous,sites:old.sites,rules:native};
  // Process crossed grants and resets before physical samples establish a
  // later civil watermark. That extra reach is not elapsed downtime.
  const engine=createEngine(nativeConfig,{start:at,checkpoint:convertCheckpoint(original,nativeConfig).checkpoint});
  if(highWater>Math.max(wallHigh(original),at)) {
    engine.advanceTo(highWater,{elapsed:0,idle:true});
    engine.advanceTo(at,{elapsed:0,idle:true});
  }
  const source=engine.checkpoint(),shift=(Number(priorSettings.clockOffset)||0)*60_000;
  for(const rule of native) {
    const data=rule.legacySet && physical.get(rule.id);
    if(data && !original.statistics?.[rule.id])
      source.statistics[rule.id]=shiftStatistics(physicalStatistics(data),shift,statisticsShift(rule));
  }
  // Physical holds and overrides were sampled against today's wall clock,
  // not the older wall-to-elapsed mapping in the native checkpoint.
  transferLegacyLockdowns(source,native,classicRules,physical,shift,original);
  source.overrideUsage=overrideUsage(priorSettings,at);
  mergeCalendarSeeds(seeds,previous,priorSettings,at,highWater);
  const checkpoint=createEngine(previous,{start:at,seeds,checkpoint:source}).checkpoint();
  // A resize could leave the timer ID and sample of a removed slot in
  // storage. Use this evidence only for retired Statistics, not accounting.
  const count=Math.max(0,Math.floor(Number(priorSettings.numSets)||0));
  for(let n=count+1;saved.retired && n<=MAX_SETS;n++) {
    const timer=raw['timerId'+n],data=raw['timedata'+n];
    if(typeof timer!=='string' || !Array.isArray(data) || data[1]!==0) continue;
    const id=legacyRuleId(timer);
    if(Object.hasOwn(saved.retired,id) && !physical.has(id)) physical.set(id,data);
  }
  const {retired,observed}=upgradeRetired(saved.retired,saved.workspace.versions,checkpoint,physical,shift,priorSettings);
  archiveClearedStatistics(old,effective,raw,checkpoint,managedSets,retired);
  for(const rule of classicRules) if(seeds[rule.id] && checkpoint.budgets[rule.id]) {
    const archive=nativeArchive(retired[rule.id],rule.id);
    if(archive) checkpoint.budgets[rule.id]=mergeHistoricalDebit(
      rule,checkpoint.budgets[rule.id],ageRetired(archive,checkpoint).budgets[rule.id],wallHigh(checkpoint),
      seeds[rule.id].observedStart ?? -Infinity,observed.get(rule.id) ?? archive.checkpoint.budgets[rule.id].legacyStart);
  }
  return reconcilePolicy({...saved,workspace:{...saved.workspace,config:authored},retired,installed:installedAccounting(previous)},checkpoint,effective);
}

// Writes from all extension surfaces (including live usage) go through one queue.
// The local record, current usage and classic compatibility fields change in one
// storage.local.set. Remote sync is never read as the running configuration.
export function createRepository({storage,live,initial,clock=Date.now,legacyPolicy=()=>({}),effectiveLegacyOptions=config=>config.legacy?.options,managedSets=[],managedOptions=[],managedValues={},readLegacyProfile=()=>({}),project=()=>({}),applyClassic=()=>{},checkDraft=()=>{}}) {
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
  const recoveryFor=cfg=>protectionErrors(cfg.protection,{config:cfg,legacyOptions:effectiveLegacyOptions(cfg)})[0] || '';
  function validateCandidate(cfg) {
    validate(cfg,{effectiveLegacyOptions});
    const options=cfg.legacy?.options;
    const problems=missingClassicPasswords(options,config().legacy?.options).map(problem=>`${classicPasswordProblem(options,problem)} ${
      problem.kind==='set'?'Enter a replacement in History or set the password in Advanced restrictions.':'Set the password in the Classic editor under General before saving.'}`);
    if(problems.length) fail(problems.join('\n'));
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
    return p;
  }
  function lockedRules(p=policy()) {
    const bindings=new Set(p.lockedRuleIds ?? []);
    const lockable=new Set(effectiveConfig().rules.filter(rule=>rule.lockWhileBlocked).map(rule=>rule.id));
    for (const site of Object.values(live.snapshot())) for (const binding of site.protectionBindings ?? []) if(lockable.has(binding.id)) bindings.add(binding.id);
    return bindings;
  }
  function authorize(actor,diff,{protectionRepair=false,additions}={}) {
    denyAccess(actor);
    const current=config(), p=policy(), locked=lockedRules();
    const reason=changeLockReason(current,localSecond(clock()),protectionRepair?diff.filter(d=>d.entity!=='protection'):diff,{unlockedWith:settingsKey(current.protection),lockedRuleIds:locked,additions});
    if(reason) fail(reason+' Your draft is retained.');
    if(diff.some(d=>{
      if(p.generalLocked && (d.surfaces.includes('general') || d.surfaces.includes('protection'))) return true;
      if(d.entity!=='legacy' || !p.lockedSets?.size) return false;
      // Both General and whole-set ordering changes have no set number.
      // Only the latter touches the locked sets.
      return d.id===null ? d.surfaces.includes('sites') : p.lockedSets.has(+d.id);
    })) fail('A blocking classic set protects these settings. Your draft is retained.');
    if(diff.some(d=>d.entity==='sites' && [...p.lockedSets ?? []].some(n=>current.legacy?.members?.[n]?.includes(d.id)))) fail('This website belongs to a protected classic block set.');
    if (diff.some(d=>d.entity==='rules' && d.id===null) && current.rules.some(r=>r.lockWhileBlocked && locked.has(r.id))) fail('Locked restrictions cannot be reordered.');
  }
  function authorizeActivation(activation,p) {
    const {rule}=activation;
    if (p.lockedSets?.has(rule.legacySet) ||
        !effectiveConfig().rules.some(r=>r.id===rule.id && !r.classicPolicy && r.enabled===false))
      fail('This restriction is not an editable website restriction under the current Classic or managed settings.');
    const access={unlockedWith:settingsKey(config().protection),lockedRuleIds:lockedRules(p)};
    const reason=activation.lockReason(localSecond(clock()),access);
    if(reason) fail(reason+' Your draft is retained.');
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
      if(saved.schema===1) {
        const raw=await readLegacyProfile(),now=clock(),migrate=cfg=>sanitizeSchemaOne(cfg,managedValues,now);
        const config=migrate(saved.workspace.config);
        const versions=saved.workspace.versions.map(version=>{
          const sanitized=migrate(version.config);
          return sanitized===version.config?version:{...version,config:withCurrentAccess(sanitized),summary:['Saved website settings']};
        });
        if(config!==saved.workspace.config) validate(config,{allowUnreachable:true});
        nextEffective=compile(config);
        const {retired,checkpoint}=upgradeUsage(saved,usage,nextEffective,raw,now,config,managedSets);
        const workspace={...saved.workspace,config,versions};
        const notices=saved.notices.filter(notice=>{
          const set=/^Block set (\d+) \(/.exec(notice)?.[1],key='setName'+set;
          return !set || config.legacy?.options[key]===saved.workspace.config.legacy?.options[key];
        });
        saved={...saved,schema:2,workspace,retired,installed:installedAccounting(nextEffective),notices};
        usage={revision:saved.workspace.revision,checkpoint};
        // Upgrade the authored settings, history and usage atomically.
        await storage.set({...project(config),[STATE]:saved,[USAGE]:usage});
      } else {
        nextEffective=compile(saved.workspace.config);
        const installed=installedAccounting(nextEffective);
        if(JSON.stringify(installed)!==JSON.stringify(saved.installed)) {
          const {checkpoint,retired}=reconcilePolicy(saved,usage.checkpoint,nextEffective);
          usage={...usage,checkpoint};
          saved={...saved,retired,installed};
          await storage.set({[STATE]:saved,[USAGE]:usage});
        }
      }
      protectionRecovery=recoveryFor(saved.workspace.config);
    } else {
      if(usage) fail('Usage exists without its settings record. Stored data was left untouched.');
      const plan=await initial(),raw=await readLegacyProfile(),now=clock(); validate(plan.config,{effectiveLegacyOptions});
      nextEffective=compile(plan.config);
      const baseline={revision:0,date:new Date(now).toISOString(),summary:[plan.config.sites.length || plan.config.legacy?.sets?.length?'Upgraded existing block sets':'Initial website settings'],config:withCurrentAccess(plan.config)};
      const physicalSeeds=installedUsageSeeds(nextEffective,raw,now),highWater=seedWatermark(physicalSeeds,now);
      mergeCalendarSeeds(physicalSeeds,nextEffective,raw,now,highWater);
      const seeds={...plan.seeds,...physicalSeeds};
      const checkpoint=createEngine(nextEffective,{start:now,seeds,checkpoint:{
        time:now,elapsedTime:now,civilHighWater:highWater,budgets:{},sites:{},statistics:{},overrideUsage:overrideUsage(raw,now)}}).checkpoint();
      const retired=archiveClearedStatistics(plan.config,nextEffective,raw,checkpoint,managedSets);
      saved={schema:2,workspace:{format:2,revision:0,config:plan.config,versions:[baseline]},notices:plan.notices || [],retired,installed:installedAccounting(nextEffective)};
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
    const next=compile(draft),previous=new Map(effective.rules.map(rule=>[rule.id,rule]));
    const converted=restoreRetired(record.retired,next,previous,cp);
    shiftActiveStatistics(converted.checkpoint,cp.statistics,previous,next.rules);
    return {...converted,config:next};
  }
  // Conversion keeps historical rows while comparing accounting. Project to
  // just the candidate's installed rules for both Save and snapshot preview.
  function installedCheckpoint({config,checkpoint}) {
    return createEngine(config,{start:checkpoint.time,checkpoint}).checkpoint();
  }
  function* retiredStatistics() {
    const installed=new Set(effective.rules.map(rule=>rule.id));
    for(const [id,row] of Object.entries(record.retired)) {
      const stat=row.checkpoint.statistics?.[id];
      if(!stat || installed.has(id)) continue;
      const rule=row.config.rules.find(rule=>rule.id===id);
      let name, legacySet=rule?.legacySet;
      for(let n=record.workspace.versions.length-1;n>=0 && name===undefined;n--) {
        const config=record.workspace.versions[n].config;
        const authored=config.rules.find(rule=>rule.id===id);
        if(authored) { name=authored.name; legacySet??=authored.legacySet; break; }
        const options=config.legacy?.options;
        for(let set=1;set<=Number(options?.numSets);set++) if(legacyRuleId(options['timerId'+set])===id) {
          legacySet??=set;
          name=classicSetName(options['setName'+set],set);
          break;
        }
      }
      yield {id,...stat,clockShift:statisticsShift(rule),legacySet,name};
    }
  }
  // The live queue owns this mutation, so a simultaneous settings commit
  // either includes it in its new record or runs before it. Persist it with
  // the same usage checkpoint as the active Statistics restart.
  function restartRetiredStatistics(ids,time) {
    let retired=record.retired;
    for(const id of ids) {
      if(!Object.hasOwn(retired,id)) continue;
      const old=retired[id];
      if(!old.checkpoint.statistics?.[id]) continue;
      if(effective.rules.some(rule=>rule.id===id)) continue;
      if(retired===record.retired) retired={...retired};
      const clockShift=statisticsShift(old.config.rules.find(rule=>rule.id===id));
      retired[id]={...old,checkpoint:{...old.checkpoint,statistics:{...old.checkpoint.statistics,[id]:{start:time+clockShift,total:0}}}};
    }
    if(retired!==record.retired) record={...record,retired};
  }
  // Called inside both queues. Keep History, the settings revision and usage
  // checkpoint atomic even for a presentation-only change.
  async function writeVersion({draft,summary,nextEffective,checkpoint,retired=record.retired,installed=record.installed,notices,activation,actor}) {
    const revision=record.workspace.revision+1;
    const version={revision,date:new Date(clock()).toISOString(),summary,config:withCurrentAccess(draft)};
    const workspace={format:2,revision,config:draft,versions:[...record.workspace.versions,version]};
    const next={...record,workspace,retired,installed,notices:notices ?? record.notices};
    const patch={...project(draft),[STATE]:next,[USAGE]:{revision,checkpoint}};
    if(activation) authorizeActivation(activation,denyAccess(actor));
    await storage.set(patch);
    ++epoch; record=next; effective=nextEffective; durableRetired=retired; applyClassic(draft);
  }
  // The overlay can move a visible timer without settings access. Never take
  // a draft here: resolve its current owner and write only the three coordinates.
  function moveTimer(id,{anchor,offsetX,offsetY}) {
    return serial(async()=>{
      if(typeof anchor!=='string' || !/^[0-8]$/.test(anchor) || !checkTimerOffsetFormat(offsetX) || !checkTimerOffsetFormat(offsetY)) return false;
      const rule=effective.rules.find(r=>r.id===id);
      if(!rule?.enabled || !rule.timer?.visible || rule.classicPolicy?.managed) return false;
      const current=config(), {timer}=rule;
      if(timer.anchor===anchor && timer.offsetX===offsetX && timer.offsetY===offsetY) return true;
      let draft;
      if(rule.classicPolicy) {
        const n=rule.legacySet, legacy=current.legacy;
        if(legacy?.options['timerId'+n]!==timer.id) return false;
        const options={...legacy.options,['timerAnchor'+n]:anchor,['timerOffsetX'+n]:offsetX,['timerOffsetY'+n]:offsetY};
        draft={...current,legacy:{...legacy,options}};
      } else {
        const rules=current.rules.map(r=>r.id===id ? {...r,timer:{...r.timer,anchor,offsetX,offsetY}} : r);
        draft={...current,rules};
      }
      checkDraft(draft,current);
      const nextEffective=compile(draft);
      await live.transaction(async checkpoint=>{
        await writeVersion({draft,summary:[`Moved countdown for ${rule.name}`],nextEffective,checkpoint});
        return {config:nextEffective,checkpoint,movedTimer:id};
      });
      return true;
    });
  }
  const commit=args=>saveVersion(args);
  const enableRule=(actor,base,ruleId)=>saveVersion({actor,base},{ruleId});
  async function saveVersion({actor,base,draft,allowLossy=false,notices,imported=false,classicBefore,additionsOnly=false}, activationTarget) {
    return serial(async()=>{
      if(base!==revision()) fail('A newer version was saved. Review the latest settings before saving your draft.');
      const previous=config();
      const p=activationTarget && denyAccess(actor);
      const activation=activationTarget && prepareRuleActivation(previous,activationTarget.ruleId);
      if(activation) {authorizeActivation(activation,p);draft=activation.draft;}
      validateCandidate(draft); checkDraft(draft, previous);
      const diff=changes(previous,draft,{classicBefore});
      if(!diff.length) fail('Nothing to save.');
      // An unreachable saved schedule may be repaired outside its native
      // window, but never alongside other changes or a challenge change.
      // Both authorization checks still honor the actual Classic policy.
      const protectionRepair=!!protectionRecovery && !imported && diff.every(d=>d.entity==='protection') &&
        previous.protection.accessMode===draft.protection.accessMode && previous.protection.accessPassword===draft.protection.accessPassword;
      const authDiff=imported?[{entity:'general',surfaces:['general']},...diff]:diff;
      if(additionsOnly && (imported || classicBefore || protectionRecovery)) fail('Only new website settings can be saved during the lock.');
      const permissions={protectionRepair,additions:additionsOnly ? draft : undefined};
      if(!activation) authorize(actor,authDiff,permissions);
      await live.transaction(async cp=>{
        const converted=conversion(draft,cp);
        if(converted.notices.length && !allowLossy) fail(converted.notices.join('\n')+' Confirm how existing usage will carry forward before saving.');
        const retired=retireRules(record.retired,effective,converted.config,cp);
        // Recheck saved policy after async reconciliation, never the draft's schedule.
        if(!activation) authorize(actor,authDiff,permissions);
        const checkpoint=installedCheckpoint(converted);
        await writeVersion({draft,summary:diff.map(d=>d.text),nextEffective:converted.config,checkpoint,retired,
          installed:installedAccounting(converted.config),notices,activation,actor});
        protectionRecovery='';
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
        const retired=retireRules(record.retired,effective,plan.config,cp),installed=installedAccounting(plan.config);
        const next={...record,retired,installed};
        const patch={websiteManagedHostedV1:plan.cache,[USAGE]:{revision:revision(),checkpoint}};
        if(Object.keys(retired).length || Object.keys(record.retired).length || record.retired!==durableRetired ||
            JSON.stringify(installed)!==JSON.stringify(record.installed)) patch[STATE]=next;
        await storage.set(patch);
        ++epoch; record=next; effective=plan.config; durableRetired=record.retired;
        plan.publish();
        return {config:effective,checkpoint};
      });
      return !!result?.config;
    });
  }
  return {start,status,unlock,forget,authorize,denyAccess,commit,enableRule,moveTimer,config,effectiveConfig,revision,retiredStatistics,restartRetiredStatistics,refreshManagedHosted,
    label:()=>windowState(config().protection,localSecond(clock())).label,
    inspect(actor,draft,checkpoint){
      denyAccess(actor);validateCandidate(draft);
      const converted=conversion(draft,checkpoint ?? live.checkpoint());
      return checkpoint==null?{notices:converted.notices}:{notices:converted.notices,checkpoint:installedCheckpoint(converted)};
    },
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
