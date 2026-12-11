/* Classic WebExtension background globals: authoritative website settings and
 * compatibility for legacy sets whose behavior cannot be converted exactly. */
let websiteStartup;
function websiteService() {
  return websiteStartup ??= bootWebsite().catch(error=>{websiteStartup=null;warn('Cannot initialize website settings: '+error);throw error;});
}
async function bootWebsite() {
  const {connectWebsite}=await import(browser.runtime.getURL('website/service.mjs'));
  const local=await browser.storage.local.get(null);
  const original=!local.websiteSettingsV1 && local.sync?await browser.storage.sync.get(null):local;
  let managed={};try{managed=await browser.storage.managed?.get() ?? {};}catch{/* Firefox has no policy for this extension. */}
  const managedSets=new Set(Object.keys(managed).flatMap(key=>{const n=key.match(/\d+$/);return n?[Number(n[0])]:[];}));
  const raw={};
  for(const [key,value] of Object.entries({...original,...managed})) {
    const field=key.match(/^(.*?)(\d+)$/)?.[1];
    if(Object.hasOwn(GENERAL_OPTIONS,key) || /^timer(Visible|Size|Location)$/.test(key) || field && (Object.hasOwn(PER_SET_OPTIONS,field) || ['timedata','blockRE','allowRE','referRE','keywordRE'].includes(field))) raw[key]=value;
  }
  const initial={...raw};cleanOptions(initial);cleanTimeData(initial);
  const runtime=['orlps','orlc','oret','lockdownHours','lockdownMins'];
  const ids=()=>new Map(Array.from({length:gNumSets || 0},(_,i)=>[gOptions['timerId'+(i+1)].toLowerCase(),i+1]));
  const options=()=>{
    const result={...gOptions};for(let i=1;i<=gNumSets;i++) result['timedata'+i]=gOptions['timedata'+i].slice();
    return result;
  };
  const ruleId=(data,n)=>'legacy-rule-'+data['timerId'+n].toLowerCase();
  function statistics() {
    const data=gGotOptions?gOptions:initial;
    return Object.fromEntries(Array.from({length:+data.numSets},(_,i)=>{
      const n=i+1, td=data['timedata'+n];
      return [ruleId(data,n),{start:td[0]*1000,total:td[1]*1000}];
    }));
  }
  function statisticsView(checkpoint) {
    const result=options(), native={};
    const rules=new Map(gWebsite.repo.config().rules.map(r=>[r.id,r]));
    for(let n=1;n<=gNumSets;n++) {
      if(gLegacySets.has(n)) continue;
      const id=ruleId(result,n),rule=rules.get(id),stat=checkpoint.statistics?.[id];
      if(!rule) continue;
      const td=result['timedata'+n],b=checkpoint.budgets[id];
      if(stat) {td[0]=stat.start/1000;td[1]=stat.total/1000;}
      native[n]={name:rule.name,balance:b?b.balance/1000:null,rollover:b?.rollover?b.carry/1000:null};
    }
    return {options:result,native};
  }
  function lockdowns(config,at) {
    const data=gGotOptions?gOptions:initial,legacy=new Set([...(config.legacy?.sets ?? []),...managedSets]);
    return classicLockdownExpiries(config,at,data,legacy);
  }
  function compile(data,i) {
    const re=getRegExpSites(data['sites'+i],data.matchSubdomains);
    for(const key of ['block','allow','keyword','refer']) data[key+'RE'+i]=re[key];
  }
  function effectiveOptions(config) {
    const data={...config.legacy?.options,...managed};
    for(let i=1;i<=+(data.numSets ?? initial.numSets);i++) data['timerId'+i] ??= (gGotOptions?gOptions:initial)['timerId'+i];
    cleanOptions(data);
    return data;
  }
  function compat(config,previous,checkpoint) {
    const data=effectiveOptions(config);
    // Pre-upgrade keys remain for the classic tools. Local policy is the
    // authority; remote settings are imported through review, never auto-run.
    data.sync=false;
    for(const key of runtime) data[key]=gGotOptions?gOptions[key]:initial[key];
    const byId=ids();
    for(let i=1;i<=+data.numSets;i++) {
      const id=data['timerId'+i].toLowerCase(),oldSet=byId.get(id);
      data['timedata'+i]=oldSet?gOptions['timedata'+oldSet]:!gGotOptions && id===initial['timerId'+i]?.toLowerCase()?initial['timedata'+i]:undefined;
    }
    cleanTimeData(data);
    for(let i=1;i<=+data.numSets;i++) {
      const re=getRegExpSites(data['sites'+i],data.matchSubdomains);
      for(const key of ['block','allow','keyword','refer']) data[key+'RE'+i] ??= re[key];
    }
    const shift=(+data.clockOffset || 0)*60;
    const shiftDelta=gGotOptions?shift-gClockOffset*60:0;
    // Translate by the distance between the two clocks' current period
    // starts. Adding the raw offset would turn 14:00 into a non-boundary
    // like 14:15, which Classic treats as an unused period.
    function boundaryDelta(period,offset,from,to) {
      const now=Math.floor(checkpoint.time/1000);
      return getTimePeriodStart(now+to,period,offset)-getTimePeriodStart(now+from,period,offset);
    }
    for(let n=1;n<=+data.numSets;n++) {
      const id=ruleId(data,n),stat=checkpoint?.statistics?.[id],b=checkpoint?.budgets[id];
      if(!stat && !b && !shiftDelta) continue;
      const td=data['timedata'+n].slice();
      const oldSet=byId.get(data['timerId'+n].toLowerCase());
      if(stat) {td[0]=stat.start/1000;td[1]=stat.total/1000;}
      const period=+data['limitPeriod'+n],amount=+data['limitMins'+n]*60;
      if(b && period>0 && amount>0) {
        let physicalShift=shift;
        if(b.legacyPeriod && shiftDelta && oldSet && !gLegacySets.has(oldSet)) {
          // The departing native budget, not the shadow Classic row, owns
          // both boundaries. Use its period even if this save also edits it.
          const sourceShift=(b.classicClockShift ?? 0)/1000;
          physicalShift=sourceShift+boundaryDelta(b.period/1000,b.offset/3600000,sourceShift,shift);
        }
        // Classic only charges a debit when its stored period identity
        // matches the current start. Do not relabel an archived daily (or
        // differently aligned) row as today's hourly consumption.
        td[2]=b.legacyPeriod?b.legacyStart/1000+physicalShift:getTimePeriodStart(Math.floor(checkpoint.time/1000)+shift,period,+data['limitOffset'+n]);
        td[3]=b.spent/1000;
        td[5]=b.legacyPeriod || data['rollover'+n]?b.carry/1000:0;
        td[6]=b.legacyTrackedCarry!=null?b.legacyTrackedCarry/1000:Math.max(0,amount-td[3]);
        td[7]=b.legacyRolloverEnd!=null?b.legacyRolloverEnd/1000+physicalShift:td[2]+period;
      } else if(shiftDelta && oldSet) {
        const sourcePeriod=+gOptions['limitPeriod'+oldSet];
        if(sourcePeriod>0) {
          const delta=boundaryDelta(sourcePeriod,+gOptions['limitOffset'+oldSet],shift-shiftDelta,shift);
          if(td[2]>0) td[2]+=delta;
          if(td[7]>0) td[7]+=delta;
        }
      }
      data['timedata'+n]=td;
    }
    return data;
  }
  function apply(config,physical) {
    gOptions=physical ?? compat(config);gStorage=browser.storage.local;gNumSets=+gOptions.numSets;
    gLegacySets=new Set([...(config.legacy?.sets ?? []),...managedSets]);
    gGotOptions=true;gDiagMode=gOptions.diagMode;gClockOffset=+gOptions.clockOffset;gIgnoreJumpSecs=+gOptions.ignoreJumpSecs;gAllFocused=gOptions.allFocused;gUseDocFocus=gOptions.useDocFocus;
    createRegExps();refreshMenus();refreshTicker();updateIcon();
    for(let n=1;n<=gNumSets;n++) gSavedTimeData[n]=gOptions['timedata'+n].toString();
    invalidateHostedLists(gOptions);
    if(gWebsite) processTabs(false);
  }
  function fallbackSet(rule) {
    if(!rule.legacySet || !gGotOptions) return;
    for(const n of gLegacySets) if('legacy-rule-'+gOptions['timerId'+n]?.toLowerCase()===rule.id) return n;
  }
  function classicStatistics(rule) {
    const n=fallbackSet(rule);
    if(n===undefined) return null;
    const td=gOptions['timedata'+n];
    return {start:td[0]*1000,total:td[1]*1000};
  }
  async function restartStatistics(ids,time) {
    await restartClassicStatistics(ids,time);
    gWebsite.repo.restartRetiredStatistics(ids,time);
  }
  function budget(rule,time) {
    const n=fallbackSet(rule);
    if(n===undefined) return null;
    const amount=Number(gOptions['limitMins'+n]),seconds=Number(gOptions['limitPeriod'+n]);
    if(!(amount>0 && seconds>0)) return null;
    const period=seconds/60,offset=Number(gOptions['limitOffset'+n] || 0);
    const shift=gClockOffset*60;
    let start=getTimePeriodStart(Math.floor(time/1000)+shift,seconds,offset);
    const td=gOptions['timedata'+n].slice();
    // Include the last period actually observed by Classic. A sample aged
    // into an unobserved hour must not supersede rollover already tracked
    // there, whereas a real rollover reset in that hour should.
    const sourceStart=(Math.max(+td[2],+td[7]-seconds)-shift)*1000;
    // Snapshot the observed debit before aging it to the destination. A
    // closed tab can still hold an earlier or later period's actual use;
    // a rollover already tracked in a newer period is not that debit's row.
    if(td[2]>0 && (td[2]>start || td[7]<=td[2]+seconds) && getTimePeriodStart(+td[2],seconds,offset)===+td[2]) {
      if(td[2]!==start) time=(td[2]-shift)*1000;
      start=+td[2];
    }
    updateRolloverTime(td,amount,seconds,start);
    // For short epoch-aligned periods, whole periods of clock shift are
    // equivalent (the longer periods also use the shifted instant's timezone).
    const realShift=seconds<=3600?((shift%seconds)+seconds)%seconds:shift;
    return {rule:{...rule,kind:'budget',amount,period,method:'fixed',legacyPeriod:true,rollover:gOptions['rollover'+n],offset:period>60?((offset*60%period)+period)%period:0,classicClockShift:realShift*1000},
      time,sourceStart,seed:{spent:td[2]===start?td[3]/60:0,carry:td[5]/60,trackedCarry:td[6]/60,rolloverEnd:(td[7]-shift)*1000}};
  }
  function policy(config,instant) {
    const o=gOptions, now=Math.floor(instant/1000)+(+o.clockOffset || 0)*60, date=new Date(now*1000), minute=date.getHours()*60+date.getMinutes();
    const inside=s=>getMinPeriods(s).some(p=>p.start<=minute && minute<p.end);
    const readReason=inside(o.apt)?'Classic access prevention is active. Try again outside its blocked hours.':'';
    let generalLocked=false;const lockedSets=new Set(managedSets),lockedRuleIds=new Set(config.rules.filter(rule=>managedSets.has(rule.legacySet)).map(r=>r.id));
    for(let n=1;n<=gNumSets;n++) {
      if(o['disable'+n] || !o['prevOpts'+n] && !o['prevGenOpts'+n]) continue;
      const td=o['timedata'+n], selected=o['days'+n][date.getDay()], scheduled=selected && inside(o['times'+n]), mins=+o['limitMins'+n],period=+o['limitPeriod'+n];
      const spent=selected && mins>0 && period>0 && td[2]===getTimePeriodStart(now,period,+o['limitOffset'+n]) && td[3]>=mins*60+(o['rollover'+n]?td[5]:0);
      if(td[4]>now || td[8]>now || (o['conjMode'+n]?scheduled && spent:scheduled || spent)) {
        if(o['prevOpts'+n]) {lockedSets.add(n);for(const r of config.rules) if(r.legacySet===n) lockedRuleIds.add(r.id);}
        if(o['prevGenOpts'+n]) generalLocked=true;
      }
    }
    return {readReason,generalLocked,lockedSets,lockedRuleIds};
  }
  function check(draft,current) {
    for(const key of Object.keys(managed)) {
      if(JSON.stringify(draft.legacy?.options?.[key])!==JSON.stringify(current.legacy?.options?.[key])) throw Error('This setting is managed by your administrator.');
      const n=key.match(/\d+$/)?.[0];if(!n) continue;
      const old=current.rules.filter(r=>r.legacySet===+n), sites=new Set(old.flatMap(r=>r.members));
      if(JSON.stringify(old)!==JSON.stringify(draft.rules.filter(r=>r.legacySet===+n)) || current.sites.some(s=>sites.has(s.id) && JSON.stringify(s)!==JSON.stringify(draft.sites.find(d=>d.id===s.id)))) throw Error('This block set is managed by your administrator.');
    }
  }
  const api=await connectWebsite(browser,{initial:()=>Object.keys(raw).length?initial:{},options,compile,apply,policy,effectiveOptions,budget,check,project:compat,managedSets,prepareHosted:prepareHostedLists,
    classicStatistics,statistics,statisticsView,lockdowns,sample:sampleClassicTime,timers:classicTimerRows,refreshAllowance:refreshClassicAllowance,changeAllowance:changeClassicAllowance,restartStatistics});
  gWebsite=api;refreshMenus();loadSiteLists();return api;
}
websiteService().catch(()=>{});
