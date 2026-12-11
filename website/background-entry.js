/* Firefox adapter for the advanced settings form and pre-website profiles.
 * Runtime counters and blocking decisions come only from the website engine. */
let websiteStartup;
function websiteService() {
  return websiteStartup ??= bootWebsite().catch(error=>{startupEvents.length=0;websiteStartup=null;warn('Cannot initialize website settings: '+error);throw error;});
}
async function bootWebsite() {
  const {connectWebsite}=await import(browser.runtime.getURL('website/service.mjs'));
  const local=await browser.storage.local.get(null);
  const original=!local.websiteSettingsV1 && local.sync?await browser.storage.sync.get(null):local;
  let managed={};try{managed=await browser.storage.managed?.get() ?? {};}catch{/* No enterprise policy installed. */}
  function recognized(key) {
    const suffix=key.match(/^(.*?)(\d+)$/);
    return Object.hasOwn(GENERAL_OPTIONS,key) || /^timer(Visible|Size|Location)$/.test(key) ||
      suffix && +suffix[2]>0 && +suffix[2]<=MAX_SETS && (Object.hasOwn(PER_SET_OPTIONS,suffix[1]) || ['timedata','blockRE','allowRE','referRE','keywordRE'].includes(suffix[1]));
  }
  managed=Object.fromEntries(Object.entries(managed).filter(([key])=>recognized(key)));
  const managedSets=new Set(Object.keys(managed).flatMap(key=>{const n=key.match(/\d+$/);return n?[Number(n[0])]:[];}));
  const raw=Object.fromEntries(Object.entries(original).filter(([key])=>recognized(key)));
  const initial={...raw}, copied=new Set();
  // Older Firefox builds copied policy into local storage. A matching
  // physical value has no independent user provenance; keep it in the
  // effective profile, not in the editable archive or its exports.
  for(const [key,value] of Object.entries(managed)) if(Object.hasOwn(raw,key) && JSON.stringify(raw[key])===JSON.stringify(value)) {
    delete initial[key];copied.add(key);
  }
  for(let n=1;n<=MAX_SETS;n++) {
    const hostedCopy=copied.has('sitesURL'+n) && raw['sitesURL'+n];
    if(hostedCopy) delete initial['sites'+n];
    if(hostedCopy || copied.has('sites'+n) || copied.has('matchSubdomains')) {
      for(const name of ['blockRE','allowRE','referRE','keywordRE']) delete initial[name+n];
    }
  }
  if(copied.has('numSets')) {
    let count=Number(GENERAL_OPTIONS.numSets.def);
    for(const [key,value] of Object.entries(initial)) {
      const match=/^(.*?)(\d+)$/.exec(key),def=match && PER_SET_OPTIONS[match[1]];
      if(def && match[1]!=='timerId' && JSON.stringify(value)!==JSON.stringify(def.def)) count=Math.max(count,+match[2]);
    }
    initial.numSets=String(count);
  }
  cleanOptions(initial);
  const managedFloor=Object.hasOwn(managed,'numSets') ? 1 : Math.max(1,...managedSets);
  const managedCount=value=>String(Math.min(MAX_SETS,Math.max(managedFloor,Number.isFinite(+value)?Math.floor(+value):+initial.numSets)));
  const physical={...initial,...raw,...managed};
  physical.numSets=managedCount(physical.numSets);
  // A pre-ID or malformed slot gets one replacement identity, shared by
  // the imported rule and its existing physical usage sample.
  for(let n=1;n<=+initial.numSets;n++) if(!Object.hasOwn(managed,'timerId'+n)) physical['timerId'+n]=initial['timerId'+n];
  cleanOptions(physical,managedSets);
  let installed=initial,installedConfig;
  let hosted=local.websiteManagedHostedV1 ?? {};
  let managedRevision=Object.keys(managed).length?crypto.randomUUID():'';
  const ruleId=(data,n)=>'legacy-rule-'+data['timerId'+n].toLowerCase();
  const importing=!local.websiteSettingsV1 || local.websiteSettingsV1.schema===1;
  if(importing) for(const n of managedSets) {
    if(n>Number(physical.numSets)) continue;
    const url=physical['sitesURL'+n],sites=raw['sites'+n],id=ruleId(physical,n),existing=hosted[id];
    if(existing && existing.url===url && (!url.includes('$S') || existing.set===n) && typeof existing.sites==='string') continue;
    if(copied.has('sitesURL'+n) && url && typeof sites==='string' && !Object.hasOwn(managed,'sites'+n))
      hosted[id]={set:n,url,base:initial['sites'+n] ?? '',sites};
  }
  function compile(data,n) {
    const re=getRegExpSites(data['sites'+n],data.matchSubdomains);
    for(const key of ['block','allow','refer','keyword']) data[key+'RE'+n]=re[key];
  }
  function normalized(config,overlay) {
    const saved=config.legacy?.options ?? {},data={...saved,...overlay};
    data.numSets??=initial.numSets;
    if(overlay) data.numSets=managedCount(data.numSets);
    for(let n=1;n<=+data.numSets;n++) {
      const key='timerId'+n;
      if(overlay && Object.hasOwn(overlay,key)) data[key]=physical[key];
      else data[key]??=installed[key] ?? physical[key];
    }
    cleanOptions(data,overlay && managedSets);
    for(let n=1;n<=+data.numSets;n++) {
      const changed=data['sites'+n]!==saved['sites'+n] || data.matchSubdomains!==saved.matchSubdomains;
      let re;
      for(const key of ['block','allow','refer','keyword']) {
        const k=key+'RE'+n;
        if(data[k]==null || changed && !Object.hasOwn(overlay ?? {},k)) {
          re??=getRegExpSites(data['sites'+n],data.matchSubdomains);
          data[k]=re[key];
        }
      }
    }
    return data;
  }
  function effectiveOptions(config,cache) {
    if(config===installedConfig && cache===undefined) return installed;
    cache??=hosted;
    const data=normalized(config,managed);
    for(const n of managedSets) {
      if(n>+data.numSets) continue;
      const item=cache[ruleId(data,n)];
      if(item && item.url===data['sitesURL'+n] && (!item.url.includes('$S') || item.set===n) &&
          item.base===data['sites'+n] && typeof item.sites==='string') {
        data['sites'+n]=item.sites;compile(data,n);
        for(const field of ['blockRE','allowRE','referRE','keywordRE']) if(Object.hasOwn(managed,field+n)) data[field+n]=managed[field+n];
      }
    }
    return data;
  }
  function stageHosted(config,id,source,sites) {
    const n=source.set, data=effectiveOptions(config);
    if(!managedSets.has(n) || numberedRuleId(gWebsite,n)!==id || !source.url || data['sitesURL'+n]!==source.url ||
        data['sites'+n]!==source.sites || source.sites===sites) return null;
    const base=normalized(config,managed)['sites'+n];
    const cache={...hosted,[ruleId(data,n)]:{set:n,url:source.url,base,sites}};
    const options=effectiveOptions(config,cache);
    return {options,cache,publish:()=>{hosted=cache;managedRevision=crypto.randomUUID();publish(config,options);}};
  }
  // Fresh profiles have numbered slots in the advanced form even when no
  // rules exist. Persist only their identities, not a second time ledger.
  function project(config) {
    const data=effectiveOptions(config), patch={sync:false};
    for(let n=1;n<=+data.numSets;n++) patch['timerId'+n]=data['timerId'+n];
    if(importing && !installedConfig && Object.keys(hosted).length) patch.websiteManagedHostedV1=hosted;
    return patch;
  }
  function apply(config) { publish(config,effectiveOptions(config)); }
  function publish(config,data) {
    installed=data;installedConfig=config;
    invalidateHostedLists(installed);
    if(gWebsite) refreshMenus();
  }
  const epoch=(elapsed,cp)=>elapsed==null?null:elapsed+(cp.time-(cp.elapsedTime ?? cp.time));
  function options(cp=gWebsite?.live.checkpoint()) {
    const data={...installed,sync:false};
    const rules=gWebsite?.repo.effectiveConfig().rules ?? [];
    const bySet=new Map(rules.filter(rule=>rule.legacySet).map(rule=>[rule.legacySet,rule]));
    const shift=Number(data.clockOffset || 0)*60;
    const clockSec=(wall)=>wall==null?0:wall/1000+shift;
    const quota=cp?.overrideUsage;
    data.oret=clockSec(quota?.until);data.orlc=quota?.count ?? 0;data.orlps=quota?.periodStart ?? 0;
    for(let n=1;n<=+data.numSets;n++) {
      const rule=bySet.get(n),id=rule?.id,b=cp?.budgets[id],stat=cp?.statistics?.[id];
      const td=[(stat?.start ?? cp?.time ?? Date.now())/1000,(stat?.total ?? 0)/1000,0,0,0,0,0,0,0];
      if(b) {
        td[2]=clockSec(b.legacyStart);td[3]=b.spent/1000;td[5]=b.carry/1000;
        td[6]=(b.legacyTrackedCarry ?? 0)/1000;td[7]=clockSec(b.legacyRolloverEnd);
      }
      if(rule && cp) {
        td[4]=clockSec(epoch(cp.lockdowns?.[id],cp));
        if(rule.classicPolicy) {
          const state=cp.sites[rule.members[0]];
          td[8]=clockSec(epoch(state?.minBlockUntil,cp));
          if(state?.accountingSuspended) td[2]=-1;
        }
      }
      data['timedata'+n]=td;
    }
    return data;
  }
  function statisticsView(cp) {
    const data=options(cp),native={},rows=[];
    const view={numSets:data.numSets,theme:data.theme,clockOffset:data.clockOffset,clockTimeFormat:data.clockTimeFormat};
    for(let n=1;n<=+data.numSets;n++) {
      view['setName'+n]=data['setName'+n];view['timedata'+n]=data['timedata'+n];
    }
    // Statistics rows use wall time; the page applies the user's display
    // offset once. Numbered timers already store start on the Classic clock.
    const shift=Number(data.clockOffset || 0)*60000;
    const startTime=(stat,offset)=>stat?.start == null ? null : stat.start-offset;
    for(const rule of gWebsite.repo.effectiveConfig().rules) {
      const b=cp.budgets[rule.id],stat=cp.statistics?.[rule.id];
      const balance=b?b.balance/1000:null, rollover=b?.rollover?b.carry/1000:null;
      rows.push({id:rule.id,name:rule.name,start:startTime(stat,rule.legacySet ? shift : 0),total:(stat?.total ?? 0)/1000,balance,rollover,lockdownUntil:epoch(cp.lockdowns?.[rule.id],cp)});
      if(rule.legacySet) native[rule.legacySet]={name:rule.name,balance,rollover};
    }
    for(const stat of gWebsite.repo.retiredStatistics()) {
      const name=stat.name || (stat.legacySet ? `Block Set ${stat.legacySet}` : stat.id);
      rows.push({id:stat.id,name:`${name} (archived)`,start:startTime(stat,stat.clockShift),total:stat.total/1000});
    }
    return {options:view,rows,native};
  }
  function policy(config,instant) {
    const o=installed,date=new Date(instant+Number(o.clockOffset || 0)*60000),minute=date.getHours()*60+date.getMinutes();
    const readReason=getMinPeriods(o.apt).some(p=>p.start<=minute && minute<p.end)?'Classic access prevention is active. Try again outside its blocked hours.':'';
    const lockedSets=new Set(managedSets),lockedRuleIds=new Set();let generalLocked=false;
    for(const rule of gWebsite?.repo.effectiveConfig().rules ?? []) {
      const n=rule.legacySet;
      if(managedSets.has(n)) lockedRuleIds.add(rule.id);
      if(!n || !(o['prevOpts'+n] || o['prevGenOpts'+n]) || !gWebsite.live.protectsSettings(rule.id,instant)) continue;
      if(o['prevOpts'+n]) {lockedSets.add(n);lockedRuleIds.add(rule.id);}
      if(o['prevGenOpts'+n]) generalLocked=true;
    }
    return {readReason,generalLocked,lockedSets,lockedRuleIds};
  }
  function previewPolicy() {
    const overlay={...managed};
    for(const n of managedSets) {
      if(n>+installed.numSets) continue;
      overlay['timerId'+n]=installed['timerId'+n];
      if(hosted[ruleId(installed,n)]) for(const key of ['sites','blockRE','allowRE','referRE','keywordRE']) overlay[key+n]=installed[key+n];
    }
    return overlay;
  }
  function check(draft,current) {
    if(!Object.keys(managed).length) return;
    const before=normalized(current),after=normalized(draft);
    for(const key of Object.keys(managed)) {
      if(JSON.stringify(after[key])!==JSON.stringify(before[key])) throw Error('This setting is managed by your administrator.');
      const n=key.match(/\d+$/)?.[0];if(!n) continue;
      const old=current.rules.filter(r=>r.legacySet===+n),sites=new Set(old.flatMap(r=>r.members));
      if(JSON.stringify(old)!==JSON.stringify(draft.rules.filter(r=>r.legacySet===+n)) || current.sites.some(s=>sites.has(s.id) && JSON.stringify(s)!==JSON.stringify(draft.sites.find(d=>d.id===s.id)))) throw Error('This block set is managed by your administrator.');
    }
  }
  // Until schema 1 is retired the physical ledger still uses the previous
  // timer IDs and clock. Do not sample it through the new policy overlay.
  const priorPhysical=local.websiteSettingsV1?.schema===1 ? {...local.websiteSettingsV1.workspace?.config?.legacy?.options,...raw} : physical;
  const api=await connectWebsite(browser,{initial:()=>Object.keys(raw).length?initial:{},readLegacyProfile:()=>priorPhysical,options,compile,apply,policy,effectiveOptions,authoredOptions:normalized,stageHosted,previewPolicy,managedRevision:()=>managedRevision,check,project,managedSets,managedOptions:managed,prepareHosted:prepareHostedLists,statisticsView,handoffStartup});
  gWebsite=api;refreshMenus();loadSiteLists();return api;
}

// Firefox can load or wake the background without opening any extension
// page. Start discovery on each load, including an upgrade or session restore.
function startWebsite() { void websiteService().catch(() => {}); }
browser.runtime.onStartup?.addListener(startWebsite);
browser.runtime.onInstalled?.addListener(startWebsite);
// Register synchronously so an ordinary tab can wake a suspended Firefox
// event page before its asynchronous live listeners have been installed.
const wakeForTab = () => { if (!gWebsite) startWebsite(); };
browser.webNavigation.onCommitted.addListener(wakeForTab);
browser.tabs.onActivated.addListener(wakeForTab);
browser.tabs.onUpdated.addListener(wakeForTab);

// Discovery must distinguish the commit that woke Firefox from an already
// open document. Hand off the commit and subsequent route/scope changes in
// delivery order; the scan remains authoritative for which tabs still exist.
const startupEvents=[], startupListeners=[];
let tabScopeRevision=0, windowFocusRevision=0;
const {tabs,windows,webNavigation}=browser;
for(const source of [webNavigation.onCommitted,webNavigation.onHistoryStateUpdated,webNavigation.onReferenceFragmentUpdated,
    tabs.onActivated,tabs.onAttached,tabs.onDetached,tabs.onRemoved,tabs.onReplaced,windows?.onFocusChanged]) {
  if(!source) continue;
  const capture=(...args)=>{
    const [detail]=args;
    if(detail?.frameId!=null && detail.frameId!==0) return;
    if(source===webNavigation.onCommitted) {
      const early={at:Date.now()}, scope=tabScopeRevision, focus=windowFocusRevision;
      tabs.get?.(detail.tabId).then(tab=>{
        if(scope===tabScopeRevision) early.sample={windowId:tab.windowId,active:tab.active};
      },()=>{});
      windows?.getLastFocused?.().then(window=>{
        if(focus===windowFocusRevision) {
          early.focusSample=window.focused ? window.id : -1;
          early.lastFocusSample=window.id;
        }
      },()=>{});
      args.push(early);
    } else if(source===windows?.onFocusChanged) windowFocusRevision++;
    else if(source===tabs.onActivated || source===tabs.onAttached || source===tabs.onDetached) tabScopeRevision++;
    startupEvents.push([source,args]);
  };
  source.addListener(capture);
  startupListeners.push([source,capture]);
}
function handoffStartup(listeners) {
  for(const [source,capture] of startupListeners) source.removeListener(capture);
  startupListeners.length=0;
  if(startupEvents.length) {
    const handlers=new Map(listeners);
    for(const [source,args] of startupEvents) handlers.get(source)(...args);
    startupEvents.length=0;
  }
}
startWebsite();
