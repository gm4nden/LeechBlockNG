import '../common.js';

const {GENERAL_OPTIONS, PER_SET_OPTIONS, MAX_SETS, getRegExpSites, getMinPeriods, cleanTimePeriods,
  getTimePeriodStart, isLegacyZeroLimit, updateRolloverTime} = globalThis.LeechBlockLegacy;
const DERIVED = ['block','allow','refer','keyword'];
const PAGE_FLAGS = ['prevOpts','prevGenOpts','prevAddons','prevSupport','prevProfiles','prevDebugging','prevOverride'];
const compiled = new WeakMap();
const clone = value => Array.isArray(value) ? [...value] : value;
const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;
const clock = minutes => `${String(Math.floor(minutes/60)).padStart(2,'0')}:${String(minutes%60).padStart(2,'0')}`;
const mod = (x,n) => ((x%n)+n)%n;

export const legacyRuleId = timerId => `legacy-rule-${timerId.toLowerCase()}`;
export const legacySiteId = timerId => `legacy-site-${timerId.toLowerCase()}`;

export function classicPagePassword(policy) {
  const mode = Number(policy.passwordRequire);
  return mode === 1 ? policy.general.orp : mode === 2 ? policy.general.password : policy.passwordSetSpec;
}

function fields(definitions, options, suffix = '') {
  return Object.fromEntries(Object.entries(definitions).map(([key, {def}]) => [key, clone(options[key+suffix] ?? def)]));
}

function syntheticPolicy(options, archive, set, general, managed, managedKeys) {
  const policy = {...fields(PER_SET_OPTIONS,options,set), general, set, managed};
  let derived;
  // If the effective policy replaces a source list, an old archived compiled
  // expression is no longer evidence of the administrator's intended targets.
  // Otherwise preserve saved compiled expressions (notably hosted snapshots).
  const sourceChanged = archive && (policy.sites !== archive[`sites${set}`] || policy.sitesURL !== archive[`sitesURL${set}`] ||
    general.matchSubdomains !== archive.matchSubdomains);
  for (const name of DERIVED) {
    const key = `${name}RE`;
    const supplied = options[key+set];
    policy[key] = supplied === undefined || sourceChanged && supplied === archive[key+set] && !managedKeys.has(key+set)
      ? (derived ??= getRegExpSites(policy.sites,general.matchSubdomains))[name] : supplied;
  }
  return policy;
}

function materialize(policy, name) {
  const p = policy, g = p.general;
  const id = legacyRuleId(p.timerId), siteId = legacySiteId(p.timerId);
  const tokens = [...new Set(p.sites.trim().split(/\s+/).filter(token => token && !token.startsWith('#')))];
  const prefixed = prefix => tokens.filter(token => token.startsWith(prefix)).map(token => token.slice(1));
  const basis = p.countAudio ? (p.countFocus ? 'focused-audio' : 'audio') : p.countFocus ? 'focused' : 'open';
  const delay = !p.closeTab && !p.applyFilter && /^(?:\w+\/)?delayed\.html\?\$S&\$U$/.test(p.blockURL);
  const passwordPage = /^(?:\w+\/)?password\.html\?\$S&\$U$/.test(p.blockURL);
  // A password page without a saved credential stays blocked, including
  // profiles that already saved a redacted History restore.
  const password = passwordPage && classicPagePassword(p);
  const blocked = /^(?:\w+\/)?blocked\.html\?\$S&\$U$/.test(p.blockURL);
  const blockAction = p.closeTab ? 'close' : p.applyFilter ? 'filter' : password ? 'password' :
    blocked || delay || passwordPage ? 'block' : p.blockURL === 'about:blank' ? 'blank' : 'redirect';
  const site = {
    id:siteId, name, patterns:tokens.filter(token => !/^[+>~]/.test(token)), exceptions:prefixed('+'),
    basis, privacy:p.incogMode === '1' ? 'normal' : p.incogMode === '2' ? 'private' : 'any',
    tabScope:p.activeTabMode === '1' ? 'active' : p.activeTabMode === '2' ? 'background' : 'any',
    legacyMatch:true, matchSubdomains:g.matchSubdomains, ignoreHash:p.ignoreHash, legacyAllowLBWebsite:g.allowLBWebsite,
    regexBlock:p.regexpBlock || p.blockRE, regexAllow:p.regexpAllow || p.allowRE,
    referrers:prefixed('>'), referrerMode:p.allowRefers ? 'allow' : 'block',
    keywords:prefixed('~'), keywordMode:p.allowKeywords ? 'allow' : 'block', keywordScope:p.titleOnly ? 'title' : 'text',
    blockAction, classicPolicy:p,
  };
  if (p.sitesURL) site.remoteURL = p.sitesURL;
  if (blockAction === 'redirect') site.redirectUrl = p.blockURL;
  if (blockAction === 'filter') Object.assign(site,{filter:p.filterName,mute:p.filterMute});
  if (positive(g.warnSecs) && (!g.warnImmediate || p.activeBlock)) site.warningSeconds = Number(g.warnSecs);

  const hasBudget = (positive(p.limitMins) || isLegacyZeroLimit(p.limitMins)) && positive(p.limitPeriod);
  const windows = cleanTimePeriods(p.times);
  const days = [0,1,2,3,4,5,6].filter(day => p.days[day]);
  const times = p.conjMode ? (hasBudget ? windows : '') : hasBudget && !windows ? '0000-2400' : windows;
  const schedule = days.length ? getMinPeriods(times).map(({start,end}) => ({days:[...days],start:clock(start),end:clock(end)})) : [];
  const rule = {
    id,name,members:[siteId],enabled:!p.disable,kind:hasBudget ? 'budget' : delay ? 'entry' : 'block',
    legacySet:p.set,schedule,basis,classicPolicy:p,classicClockShift:(Number(g.clockOffset)||0)*60_000,
    allowOverride:p.allowOverride,allowPassword:blockAction === 'password',lockWhileBlocked:p.prevOpts,
    timer:{id:p.timerId,visible:p.timerVisible,label:p.timerLabel,size:p.timerSize,anchor:p.timerAnchor,
      offsetX:p.timerOffsetX,offsetY:p.timerOffsetY,badge:p.showTimer},
  };
  if (hasBudget) {
    const period = Number(p.limitPeriod)/60;
    Object.assign(rule,{amount:Number(p.limitMins),period,method:'fixed',legacyPeriod:true,rollover:p.rollover,
      offset:period>60?mod((Number(p.limitOffset)||0)*60,period):0});
    if (p.conjMode) rule.combine = 'and';
    else if (windows) rule.combine = 'or';
  }
  if (delay) Object.assign(rule,{seconds:Number(p.delaySecs),legacyEntry:true,autoStart:true,requireFocus:p.delayCancel,autoContinue:p.delayAutoLoad});
  return {site,rule};
}

/** Project the saved editor representation and effective Classic options into
 * the single installed kernel. Native editor settings remain authoritative;
 * a converted timer identity whose rule has been deleted is a tombstone.
 * The effective object (including credentials and hosted regex snapshots) is
 * transient, never a replacement for the editable settings archive. */
export function compileInstalledRules(config, options=config.legacy?.options, managedSets=[], managedOptionKeys=[]) {
  if (arguments[1] === undefined && arguments[2] === undefined && arguments[3] === undefined &&
      (compiled.has(config) || config.classicGeneral || config.rules.some(rule => rule.classicPolicy))) return config;
  // If explicitly recompiling an effective object in this realm, recover the
  // authored configuration before applying a new managed policy.
  const source = compiled.get(config) ?? config;
  const archive = source.legacy?.options;
  const effective = {...archive,...options};
  const managedKeys = new Set(managedOptionKeys);
  const managed = new Set(managedSets);
  const count = Math.min(MAX_SETS, Math.max(managedKeys.has('numSets') ? 0 : Math.max(0,...managed),Math.floor(Number(effective.numSets)||0)));
  if (!count && effective.numSets === undefined && !Object.keys(effective).length) return source;
  const general = fields(GENERAL_OPTIONS,effective);
  general.numSets = String(count);
  const archived = new Set(source.legacy?.sets);
  const converted = new Set((source.legacy?.converted ?? []).flatMap(set => archive?.[`timerId${set}`] ? [legacyRuleId(archive[`timerId${set}`])] : []));
  const rules = [], owners = new Map();
  for (const rule of source.rules) {
    if (rule.classicPolicy) continue;
    owners.set(rule.id,rule.legacySet);
    // A sparse options archive has no set-count limit. Only an explicit
    // count may hide an already converted rule, including a navigation delay.
    if (!rule.legacySet || !managed.has(rule.legacySet) && (effective.numSets === undefined || rule.legacySet <= count)) rules.push(rule);
  }
  // Reserve archived UUIDs even when their rule is hidden by the current
  // count or was deleted. Neither should change a managed slot's identity.
  for (let set=1;set<=Number(archive?.numSets || 0);set++) {
    const timer=archive[`timerId${set}`];
    if (!timer) continue;
    const id=legacyRuleId(timer);
    if (!owners.has(id)) owners.set(id,set);
  }
  const sites = source.sites.filter(site => !site.classicPolicy);
  const ids = new Set(rules.map(rule => rule.id));
  const siteIds = new Set(sites.map(site => site.id));
  const added = [];
  for (let set=1; set<=count; set++) {
    const p = syntheticPolicy(effective,archive,set,general,managed.has(set),managedKeys);
    // The importer assigns stable UUIDs to every normalized profile slot.
    // A partial policy supplied without a saved slot still gets a stable
    // identity for that numbered policy slot, not a random preview ID.
    if (!p.timerId) p.timerId = `00000000-0000-4000-8000-${String(set).padStart(12,'0')}`;
    const id = legacyRuleId(p.timerId);
    if (!p.managed && (ids.has(id) || converted.has(id))) continue;
    const named = p.setName.trim() !== '';
    const meaningful = named || p.sites || p.sitesURL || p.regexpBlock || p.blockRE || p.referRE || p.times ||
      p.limitMins || p.limitPeriod || PAGE_FLAGS.some(key=>p[key]);
    if (!managed.has(set) && !archived.has(set) && !meaningful) continue;
    const {site,rule} = materialize(p,named ? p.setName : `Block Set ${set}`);
    if (p.managed && (ids.has(id) || owners.has(id) && owners.get(id)!==set)) {
      const base=`${id}-managed-${set}`;
      rule.id=base;
      for (let n=1;ids.has(rule.id) || owners.has(rule.id);n++) rule.id=`${base}-${n}`;
      rule.timer.id=rule.id;
      site.id=`${site.id}-managed-${set}`;
    }
    // Native site IDs are independent of timer UUIDs. Even if an imported
    // authored site happens to use this string, do not alias its selector.
    const siteBase=site.id;
    for (let n=1;siteIds.has(site.id);n++) site.id=`${siteBase}-${n}`;
    rule.members = [site.id];
    siteIds.add(site.id); ids.add(rule.id);
    sites.push(site); added.push(rule);
  }
  // Keep authored relative order, interleaving advanced slots in the
  // corresponding Classic set order (the first applicable set won).
  for (const rule of added) {
    const i = rules.findIndex(other => other.legacySet > rule.legacySet);
    if (i < 0) rules.push(rule); else rules.splice(i,0,rule);
  }
  const shift = (Number(general.clockOffset)||0)*60_000;
  const warningSeconds = Number(general.warnSecs);
  // Only inherited warnings obey the General navigation-only suppression.
  const defaultWarning = warningSeconds > 0 && Number.isFinite(warningSeconds) &&
    {warningSeconds,warnImmediate:general.warnImmediate};
  const result = {...source,classicGeneral:general,sites:sites.map(site => {
    if (site.classicPolicy) return site;
    const warning = site.warningSeconds === undefined && defaultWarning;
    if (!site.legacyMatch && site.matchSubdomains === undefined && general.matchSubdomains)
      return {...site,...warning,matchSubdomains:true};
    if (site.legacyMatch && archive) {
      // A changed managed general option updates the inherited matcher flags,
      // not the authored domains or custom matching expressions.
      const subdomains = general.matchSubdomains !== archive.matchSubdomains && site.matchSubdomains === archive.matchSubdomains;
      const documentation = general.allowLBWebsite !== archive.allowLBWebsite && site.legacyAllowLBWebsite === archive.allowLBWebsite;
      if ((subdomains || documentation) && rules.some(rule=>rule.legacySet && !rule.classicPolicy && rule.members.includes(site.id))) {
        const inherited = {...site,...warning};
        if (subdomains) inherited.matchSubdomains=general.matchSubdomains;
        if (documentation) inherited.legacyAllowLBWebsite=general.allowLBWebsite;
        return inherited;
      }
    }
    return warning ? {...site,...warning} : site;
  }),rules:rules.map(rule => rule.classicPolicy || !rule.legacySet
    ? rule : {...rule,classicGeneral:general,classicClockShift:shift})};
  compiled.set(result,source);
  return result;
}

/** Seed only real in-profile usage, matched by physical UUID except when
 * a managed slot shares another timer's UUID. Counter amounts use minutes;
 * lifetime totals and deadlines use epoch milliseconds. */
export function installedUsageSeeds(effective, options, at, sets) {
  const selected = sets === undefined ? null : new Set(sets);
  const physical = new Map(), shared = new Map();
  for (const rule of effective.rules) {
    const p=rule.classicPolicy;
    if (p?.managed && rule.id!==legacyRuleId(p.timerId)) shared.set(p.set,rule);
  }
  for (let set=1;set<=Number(options.numSets || 0);set++) {
    const timer = options[`timerId${set}`], data=options[`timedata${set}`];
    if (typeof timer!=='string' || !timer || !Array.isArray(data)) continue;
    const id=legacyRuleId(timer), managed=shared.get(set);
    // A duplicate UUID's row in the managed slot belongs only to that slot.
    physical.set(managed && id===legacyRuleId(managed.classicPolicy.timerId)?managed.id:id,data);
  }
  const shift=(Number(options.clockOffset)||0)*60, now=Math.floor(at/1000)+shift;
  const deadline=value=>value>now?(value-shift)*1000:null;
  const result={};
  for (const rule of effective.rules) {
    if (!rule.legacySet || selected && !selected.has(rule.legacySet)) continue;
    const row=physical.get(rule.id);
    if (!row) continue;
    const data=[...row];
    while (data.length<9) data.push(0);
    const seed={legacyTimeData:data,statistics:{start:data[0]*1000,total:data[1]*1000},
      lockdownUntil:deadline(data[4]),minBlockUntil:deadline(data[8]),overrideUntil:deadline(options.oret),suspended:data[2]<0};
    if (rule.kind==='budget') {
      const period=rule.period*60, offset=(rule.offset||0)/60;
      const expected=getTimePeriodStart(now,period,offset), rolled=[...data];
      const validStart=value=>value>0 && (value===expected || getTimePeriodStart(value,period,offset)===value ||
        getTimePeriodStart(value+period-1,period,offset)===value);
      // A rollover deadline can outlive the period length that produced it.
      // Only a recorded usage period, not a projected deadline, establishes
      // that this installation has actually observed a later calendar period.
      const observed=validStart(data[2])?data[2]:0;
      const start=Math.max(expected,observed);
      if (observed) seed.observedStart=(observed-shift)*1000;
      if (rolled[7]-period>Math.max(now,start)) rolled[7]=start+period;
      // For Classic, the configured string "0.0" is still a limit. Numeric
      // zero means no limit to the rollover updater and erases earned credit.
      updateRolloverTime(rolled,rule.classicPolicy?.limitMins ?? rule.amount,period,start);
      seed.spent=data[2]===start?data[3]/60:0;
      seed.carry=rolled[5]/60;
      seed.trackedCarry=rolled[6]/60;
      seed.rolloverEnd=(rolled[7]-shift)*1000;
      seed.balance=Math.max(0,rule.amount+(rule.rollover?seed.carry:0)-seed.spent);
    }
    result[rule.id]=seed;
  }
  return result;
}
