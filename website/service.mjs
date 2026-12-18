import {changes,withCurrentAccess,classicClosedPeriods,classicSetName,missingClassicPasswords,withReplacementPasswords,windowState} from '../prototype/workspace.mjs';
import {migrateLegacy,parseImport,exportSettings,validateConfig,validateClassicZeroLimits} from './migration.mjs';
import {createRepository,localSecond} from './repository.mjs';
import {createSyncTransfer} from './sync.mjs';
import {createEnforcement} from './enforcement.mjs';
import {compileSchedule,DAY,MINUTE} from '../prototype/simulation-time.mjs';
import {compileInstalledRules} from '../prototype/installed-rules.mjs';
import {matchesEditorChanges,generalErrors} from '../prototype/general-options.mjs';
import {validateAdvancedOptions} from '../prototype/advanced-editor.mjs';
import {validateAccessOptions} from '../prototype/protection.mjs';
import {diagnose} from './diagnostics.mjs';

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
// History and conflict review may supply replacements for missing set
// passwords, but cannot change the settings challenge or the reviewed archive.
function sameArchiveWithReplacementPasswords(expected, submitted, current) {
  if(same(expected,submitted)) return true;
  if(!expected || !submitted?.options) return false;
  const replacements=missingClassicPasswords(expected.options,current?.options).filter(({kind,key})=>
    kind==='set' && typeof submitted.options[key]==='string' && submitted.options[key]);
  if(!replacements.length) return false;
  const options={...submitted.options};
  for(const {key} of replacements) {
    if(Object.hasOwn(expected.options,key)) options[key]=expected.options[key];
    else delete options[key];
  }
  return same(expected,{...submitted,options});
}
// Advanced stores one weekday mask for all hours. Website settings can
// independently change the hours, including giving each day its own bands.
function mergeSchedule(prior,projected,installed,merged,hoursChanged,losses) {
  const before=prior.schedule, after=projected.schedule, current=installed.schedule;
  const days=after[0].days, daysChanged=!same(before[0].days,days);
  if(hoursChanged===daysChanged || same(before,current)) return;
  if(hoursChanged) {
    // Empty hours and explicit all-day blocks project to the same interval.
    // Keep the Website weekday selection, even when the encoded hours match.
    const selected=current.length ? [...new Set(current.flatMap(w=>w.days))].sort() : [0,1,2,3,4,5,6];
    merged.schedule=after.map(w=>({...w,days:selected}));
    return;
  }
  if(!current.length) {
    // Keep the allowance, without turning the entire day into a hard block.
    merged.combine='and';
    merged.schedule=[{days,start:'00:00',end:'24:00'}];
    return;
  }
  const retained=current.map(w=>({...w,days:w.days.filter(d=>days.includes(d))})).filter(w=>w.days.length);
  if(days.every(d=>current.some(w=>w.days.includes(d)))) {
    merged.schedule=retained;
    return;
  }
  const patterns=new Map();
  for(const {days,start,end} of retained.length ? retained : current) for(const d of days) {
    if(!patterns.has(d)) patterns.set(d,[]);
    patterns.get(d).push({start,end});
  }
  const [hours,...others]=patterns.values();
  if(others.some(pattern=>!same(hours,pattern))) {
    losses.push(`${installed.name}: Website hours vary by day. Saving will replace them with the days and hours shown in Advanced settings. Cancel to choose hours for the new days in Website settings.`);
    return;
  }
  merged.schedule=hours.map(w=>({...w,days}));
}
// A classic edit must not reset already edited website rules just because the
// classic projection still contains their original defaults. Reconcile by ID
// and only copy fields actually changed in that editor.
function mergeClassic(before,after,current,losses) {
  const mergeMembers=(a,b,c)=>{
    const previous=new Set(a), next=new Set(b);
    if(previous.size===next.size && a.every(id=>next.has(id))) return c;
    return [...c.filter(id=>!previous.has(id) || next.has(id)),...b.filter(id=>!previous.has(id) && !c.includes(id))];
  };
  const merge=(a,b,c)=>{
    if(same(a,b)) return c;
    if(!a || !b || !c || typeof b!=='object' || Array.isArray(b)) return b;
    const out={...c};for(const k of new Set([...Object.keys(a),...Object.keys(b)])) if(k!=='basis' && !same(a[k],b[k])) {
      if(k==='members') out[k]=mergeMembers(a[k],b[k],c[k]);
      else if(k in b) out[k]=merge(a[k],b[k],c[k]);else delete out[k];
    }
    return out;
  };
  // Preserve the chosen editor representation across unrelated saves. A
  // deleted restriction stays deleted even if its archived slot is present.
  const classic=new Map((current.legacy?.sets ?? []).map(n=>['legacy-rule-'+current.legacy.options['timerId'+n].toLowerCase(),n]));
  const present=new Set(current.rules.map(r=>r.id));
  const deleted=new Set((current.legacy?.converted ?? []).map(n=>'legacy-rule-'+current.legacy.options['timerId'+n].toLowerCase()).filter(id=>!present.has(id)));
  const suppressed=new Set();
  if(deleted.size) for(let n=1;n<=+after.legacy.options.numSets;n++) {
    if(deleted.has('legacy-rule-'+after.legacy.options['timerId'+n].toLowerCase())) suppressed.add(n);
  }
  if(suppressed.size) {
    const legacy={...after.legacy,sets:after.legacy.sets.filter(n=>!suppressed.has(n)),reasons:{...after.legacy.reasons},members:{...after.legacy.members}};
    for(const n of suppressed) {
      delete legacy.reasons[n];
      delete legacy.members[n];
    }
    legacy.converted=[...new Set([...legacy.converted,...suppressed])].sort((a,b)=>a-b);
    legacy.order=legacy.order.filter(id=>!deleted.has(id));
    after={...after,legacy,rules:after.rules.filter(rule=>!deleted.has(rule.id))};
  }
  const config={...current,legacy:after.legacy};
  const advancedOwners=new Set(Object.values(after.legacy.owners ?? {}));
  const removed=new Set();
  for(const k of ['rules','sites']) {
    const old=new Map(before[k].map(item=>[item.id,item])),next=new Map(after[k].map(item=>[item.id,item])),existing=new Map(current[k].map(item=>[item.id,item]));
    const referenced=id=>advancedOwners.has(id) || config.rules.some(r=>r.members.includes(id));
    const remaining=current[k].filter(item=>next.has(item.id) || (k==='rules'?!item.legacySet:!old.has(item.id) || referenced(item.id))).map(item=>{
      if(!next.has(item.id)) return item;
      if(k==='sites' && (!old.has(item.id) || !after.rules.some(r=>r.members.includes(item.id)) && referenced(item.id))) return item;
      const prior=old.get(item.id), projected=next.get(item.id), merged=merge(prior,projected,item);
      if(k==='rules' && prior && merged!==item) {
        const hoursChanged=before.legacy.options['times'+prior.legacySet]!==after.legacy.options['times'+projected.legacySet];
        mergeSchedule(prior,projected,item,merged,hoursChanged,losses);
      }
      return merged;
    }).filter(item=>{
      if(k!=='rules' || item.members.length) return true;
      removed.add(item.id);
      losses.push(`Membership conflict: ${item.name} has no websites left after combining Website and Classic edits. Saving will remove this restriction. Cancel to choose its websites in Website settings or revise the Classic list.`);
      return false;
    });
    const added=after[k].filter(item=>!existing.has(item.id) && (!old.has(item.id) || (k==='rules'?classic.has(item.id):referenced(item.id))));
    config[k]=[...remaining,...added];
    if(k==='rules' && !same(before.legacy?.order,after.legacy?.order)) {
      const byId=new Map(config.rules.map(r=>[r.id,r]));
      const ordered=after.rules.filter(r=>byId.has(r.id)).map(r=>byId.get(r.id));
      config.rules=config.rules.map(r=>next.has(r.id)?ordered.shift():r);
    }
  }
  // Site and rule bases in the Classic projection are derived together from
  // all the sets sharing a scope. A different projection default is not
  // itself an edit of an installed Website usage preference. Apply counting
  // controls to their own rule, including newly converted or re-added sets.
  const oldSlots=new Map(), installedRules=new Map(current.rules.map(rule=>[rule.id,rule]));
  for(let n=1;n<=+before.legacy.options.numSets;n++) {
    oldSlots.set('legacy-rule-'+before.legacy.options['timerId'+n].toLowerCase(),n);
  }
  config.rules=config.rules.map(rule=>{
    const projected=after.rules.find(r=>r.id===rule.id);
    if(!projected) return rule;
    const installed=installedRules.get(rule.id), oldN=oldSlots.get(rule.id), n=projected.legacySet;
    const changed=['countFocus','countAudio'].some(key=>before.legacy.options[key+oldN]!==after.legacy.options[key+n]);
    const basis=projected.basis ?? after.sites.find(site=>site.id===projected.members[0]).basis;
    if(installed && !changed && !(rule.kind==='budget' && installed.kind!==rule.kind)) {
      // A newly added member should count the same way as the original
      // members, unless Website settings already chose a different basis.
      if(installed.basis || same(installed.members,rule.members) ||
          installed.members.some(id=>current.sites.find(site=>site.id===id).basis!==basis)) return rule;
    }
    if(installed?.basis===basis && rule.basis===basis) return rule;
    if(rule.members.some(id=>config.sites.find(site=>site.id===id).basis!==basis)) return {...rule,basis};
    if(!rule.basis) return rule;
    const {basis:_,...inherited}=rule;
    return inherited;
  });
  if(removed.size) config.legacy={...config.legacy,order:config.legacy.order.filter(id=>!removed.has(id))};
  // A Website-authored rule may outlive every Classic set that originally
  // referenced its site. Retain that site's original scope so a later
  // matching Classic set reuses the same website instead of duplicating it.
  const projected=new Set(config.legacy.partition.map(site=>site.id));
  const retained=current.legacy?.partition?.filter(site=>!projected.has(site.id) &&
    config.sites.some(s=>s.id===site.id) && config.rules.some(rule=>rule.members.includes(site.id)));
  if(retained?.length) config.legacy={...config.legacy,partition:[...config.legacy.partition,...retained]};
  return config;
}

const clockText=minutes=>`${String(Math.floor(minutes/60)).padStart(2,'0')}${String(minutes%60).padStart(2,'0')}`;
const CLASSIC_PERIODS=new Set([5,10,15,20,30,60,90,120,180,240,360,480,720,1440,2880,4320,5760,10080,20160,43200,86400,129600]);
function classicSchedule(rule,selected) {
  if(!rule) return {};
  const days=Array.from({length:7},()=>[]);
  for(const [from,to] of compileSchedule(rule.schedule)) {
    for(let d=Math.floor(from/DAY);d<7 && d*DAY<to;d++) days[d].push([Math.max(from-d*DAY,0)/MINUTE,Math.min(to-d*DAY,DAY)/MINUTE]);
  }
  const or=rule.kind==='budget' && rule.combine==='or';
  if(!days.some(day=>day.length)) return {times:or?'':null,days:Array(7).fill(or),conjMode:false};
  // An explicit Classic day edit supersedes the website's day selection.
  // Where it leaves just one daily pattern, its hours can still be carried.
  const active=days.filter(day=>day.length), retained=selected && days.filter((day,d)=>selected[d] && day.length);
  const patterns=retained?.length?retained:active, periods=patterns[0];
  const uniform=patterns.every(day=>same(day,periods)) && periods.every(([a,b])=>Number.isInteger(a) && Number.isInteger(b));
  const allDay=uniform && same(periods,[[0,1440]]);
  return {times:!uniform?null:rule.kind==='budget' && allDay && !or?'':periods.map(([a,b])=>`${clockText(a)}-${clockText(b)}`).join(','),
    days:days.map(day=>day.length>0),conjMode:rule.kind==='budget' && !allDay && !or,allDay};
}

// The advanced form edits numbered settings. When a restriction needs that
// representation, retain website edits unless the same control was changed.
function carryClassicValues(before,after,current,options,compile) {
  const losses=[], migrated=new Map(before.rules.map(r=>[r.id,r]));
  const activeSites=r=>r.members.map(id=>current.sites.find(s=>s.id===id));
  const priorSites=r=>r?.members.map(id=>before.sites.find(s=>s.id===id)) ?? [];
  const uniform=(sites,read)=>sites.length && sites.every(s=>same(read(s),read(sites[0])))?read(sites[0]):undefined;
  const list=(sites,key)=>[...new Set(sites.flatMap(s=>s[key]))].sort();
  for(const rule of current.rules) {
    if(!rule.legacySet || after.rules.some(r=>r.id===rule.id)) continue;
    const old=migrated.get(rule.id), id=rule.timer.id.toLowerCase();
    const n=after.legacy.sets.find(n=>after.legacy.options['timerId'+n]?.toLowerCase()===id);
    if(n===undefined) continue; // Removal, not a change of representation.
    const oldN=old?.legacySet ?? rule.legacySet;
    const sites=activeSites(rule), prior=priorSites(old), lost=new Set();
    const unchanged=keys=>keys.every(key=>same(options[key+n],before.legacy.options[key+oldN]));
    const carry=(label,keys,value,base,fields)=>{
      if(same(value,base) || !unchanged(keys)) return;
      if(!fields) {lost.add(label);return;}
      for(const [key,value] of Object.entries(fields)) options[key+n]=value;
    };
    const field=(label,key,value,base,encoded=value)=>carry(label,[key],value,base,{[key]:encoded});
    field('Name','setName',rule.name,old?.name);
    field('Enabled state','disable',rule.enabled,old?.enabled,!rule.enabled);
    if(rule.kind!=='repeat') {
      const schedule=classicSchedule(rule,unchanged(['days'])?undefined:options['days'+n]), previous=classicSchedule(old);
      // All-day AND budgets can have explicit hours or none in Classic.
      // Retain the archived encoding when equivalent, but never confuse
      // all-day allowance hours with an OR budget's empty hard-block hours.
      const previousTimes=previous.times==='' && previous.allDay && before.legacy.options['times'+oldN]?'0000-2400':previous.times;
      const times=schedule.times==='' && schedule.allDay && (previousTimes==='0000-2400' || !unchanged(['conjMode']))?'0000-2400':schedule.times;
      carry('Schedule hours',['times'],times,previousTimes,times===null?null:{times});
      field('Schedule days','days',schedule.days,previous.days);
      const intersection=r=>r?.kind==='budget' && r.combine!=='or';
      carry('Schedule conjunction',['conjMode'],[schedule.conjMode,intersection(rule)],[previous.conjMode,intersection(old)],
        {conjMode:Boolean(options['times'+n] && intersection(rule))});
    }
    if(rule.kind==='budget') {
      field('Allowance','limitMins',rule.amount,old?.amount,String(rule.amount));
      carry('Allowance period',['limitPeriod'],rule.period,old?.period,CLASSIC_PERIODS.has(rule.period)?{limitPeriod:String(rule.period*60)}:null);
      const period=Number(options['limitPeriod'+n])/60;
      if(period>60) {
        // The same archived offset can reset at a different instant after
        // a period edit. Compare offsets modulo the resulting Classic period.
        const normalize=offset=>((offset%period)+period)%period;
        const offset=normalize(rule.offset??0), archived=normalize(Number(options['limitOffset'+n] || 0)*60);
        if(offset!==archived && unchanged(['limitOffset'])) {
          // A whole-hour shift can reduce to a fractional hour, for example
          // +2h is 30 minutes modulo a 90-minute period. At most 60 period
          // shifts are needed to find an equivalent whole-hour encoding.
          let fields=null;
          for(let i=0;i<60;i++) {
            const minutes=offset+i*period;
            if(minutes%60===0) {fields={limitOffset:minutes?String(minutes/60):''};break;}
          }
          carry('Reset offset',['limitOffset'],offset,archived,fields);
        }
      }
      field('Rollover','rollover',Boolean(rule.rollover),Boolean(old?.rollover));
      if(rule.method!=='fixed' || Boolean(rule.legacyPeriod)!==Boolean(old?.legacyPeriod) || rule.grants?.length) lost.add('Replenishment method and grants');
    } else if(old?.kind==='budget' && rule.kind!=='repeat') {
      carry('Allowance',['limitMins','limitPeriod'],rule.kind,old.kind,{limitMins:'',limitPeriod:''});
    }
    if(rule.kind==='entry') {
      field('Delay length','delaySecs',rule.seconds,old?.seconds,String(rule.seconds));
      field('Focus during delay','delayCancel',Boolean(rule.requireFocus),Boolean(old?.requireFocus));
      field('Continue after delay','delayAutoLoad',Boolean(rule.autoContinue),Boolean(old?.autoContinue));
      if(!rule.autoStart || !rule.legacyEntry && old?.kind!=='entry') lost.add('Entry admission mode');
      if(old?.kind!=='entry' && unchanged(['blockURL','closeTab','applyFilter'])) options['blockURL'+n]='delayed.html?$S&$U';
      else if(options['closeTab'+n] || options['applyFilter'+n] || !/delayed\.html\?\$S&\$U$/.test(options['blockURL'+n])) lost.add('Entry delay');
    } else if(rule.kind==='repeat') lost.add('Repeat interruption');
    else if(old?.kind==='entry' && unchanged(['blockURL'])) options['blockURL'+n]='blocked.html?$S&$U';
    field('Temporary override','allowOverride',Boolean(rule.allowOverride),Boolean(old?.allowOverride));
    field('Override during lockdown','allowOverLock',rule.allowOverLock!==false,before.legacy.options['allowOverLock'+oldN]);
    field('Lock while blocking','prevOpts',Boolean(rule.lockWhileBlocked),Boolean(old?.lockWhileBlocked));
    if(rule.allowPassword!==old?.allowPassword && rule.allowPassword) lost.add('Website password admission');
    for(const [key,legacy] of Object.entries({visible:'timerVisible',label:'timerLabel',size:'timerSize',anchor:'timerAnchor',offsetX:'timerOffsetX',offsetY:'timerOffsetY',badge:'showTimer'})) {
      if(rule.timer[key]!==undefined) field('Countdown timer',legacy,rule.timer[key],old?.timer[key]);
    }
    const scope=ss=>ss.length?[list(ss,'patterns'),ss.map(s=>[...s.exceptions].sort())]:null;
    const exceptions=uniform(sites,s=>[...s.exceptions].sort());
    const patterns=list(sites,'patterns');
    const representable=exceptions && [...patterns,...exceptions].every(s=>!s.includes('://'));
    carry('Website scope',['sites','sitesURL'],scope(sites),scope(prior),representable?{sites:[...patterns,...exceptions.map(s=>'+'+s)].join(' ')}:null);
    const readBasis=(r,ss)=>r?.basis ?? uniform(ss,s=>s.basis);
    const basis=readBasis(rule,sites);
    carry('Usage basis',['countFocus','countAudio'],basis,readBasis(old,prior),basis?{countFocus:basis.includes('focused'),countAudio:basis.includes('audio')}:null);
    const siteField=(label,legacy,read,encode=v=>v)=>{
      const value=uniform(sites,read);
      carry(label,[legacy],sites.map(read),prior.map(read),value===undefined?null:{[legacy]:encode(value)});
    };
    siteField('Browser windows','incogMode',s=>s.privacy??'any',v=>({any:'0',normal:'1',private:'2'})[v]);
    const tabScope=s=>s.tabScope??'any', tabMode={any:'0',active:'1',background:'2'};
    siteField('Tab activity','activeTabMode',tabScope,v=>tabMode[v]);
    const scopeMode=uniform(sites,tabScope);
    // Classic tests just the last active tab, without requiring its window
    // to be focused. It also charges usage independently of activeTabMode.
    if(tabMode[scopeMode]===options['activeTabMode'+n]) {
      if(scopeMode==='active') lost.add('Firefox-window focus for tab-scope blocking (Classic can still block the last active tab while Firefox is unfocused)');
      if(scopeMode==='background') lost.add('Firefox-window focus for tab-scope blocking (Classic can leave the last active tab unblocked while Firefox is unfocused)');
      if(scopeMode==='background' || scopeMode==='active' && (!options['countFocus'+n] || options.allFocused)) lost.add('Tab-scope usage accounting');
    }
    siteField('Hash matching','ignoreHash',s=>s.ignoreHash??false);
    for(const [label,legacy,key] of [['Block expression','regexpBlock','regexBlock'],['Allow expression','regexpAllow','regexAllow']]) {
      const read=s=>s[key]??'';
      const value=uniform(sites,read);
      carry(label,[legacy],sites.map(read),prior.map(read),value===undefined || sites.some(s=>!s.legacyMatch)?null:{[legacy]:value});
    }
    const regexKeyword=s=>s.regexKeyword??'';
    siteField('Keyword expression','regexpKeyword',regexKeyword);
    const keyword=uniform(sites,regexKeyword);
    if(keyword && options['regexpKeyword'+n]) {
      siteField('Keyword mode','allowKeywords',s=>regexKeyword(s)?s.keywordMode==='allow':undefined);
      siteField('Keyword scope','titleOnly',s=>regexKeyword(s)?s.keywordScope==='title':undefined);
      // Classic uses the expression when blocking, but still accounts for
      // every page matching the URL, including pages excluded by keywords.
      if(keyword===options['regexpKeyword'+n]) lost.add('Keyword usage accounting');
    }
    const response=s=>[s.blockAction??'block',s.redirectUrl??''];
    const choice=uniform(sites,response);
    let action=null;
    if(choice && rule.kind!=='entry') {
      const [type,url]=choice;
      if(type!=='password') action={closeTab:type==='close',applyFilter:type==='filter',
        blockURL:type==='redirect'?url:type==='blank'?'about:blank':'blocked.html?$S&$U'};
    }
    carry('Block response',['closeTab','applyFilter','blockURL'],sites.map(response),prior.map(response),action);
    siteField('Blocked-page message','customMsg',s=>s.customMsg??'');
    siteField('Automatic retry','reloadSecs',s=>s.reloadSecs??0,v=>v?String(v):'');
    siteField('Blocked-visit history','addHistory',s=>s.addHistory??false);
    const filter=s=>{
      const name=s.filter??'blur', strength=s.filterIntensity??(name==='blur'?16:name==='fade'?90:100);
      let filterName=name, filterCustom=s.filterCustom??'';
      if(name==='blur' && [1,2,4,8,16,32].includes(strength)) filterName=`blur (${strength}px)`;
      else if(name==='fade' && [80,90,100].includes(strength)) filterName=`fade (${strength}%)`;
      else if(name==='blur' || name==='fade' || strength!==100) {
        // Classic's custom filter preserves strengths between its presets.
        filterName='custom';
        filterCustom=name==='blur'?`blur(${strength}px)`:name==='fade'?`opacity(${100-strength}%)`:`${name}(${strength}%)`;
      }
      return filterName==='custom' || filterCustom?{filterName,filterCustom}:{filterName};
    };
    // A newly selected Website filter uses its native default (blur), not
    // the latent Classic preset (grayscale unless previously changed).
    const selectingFilter=sites.some(s=>s.blockAction==='filter') && !prior.some(s=>s.blockAction==='filter');
    carry('Page filter',['filterName','filterCustom'],sites.map(filter),selectingFilter?[]:prior.map(filter),uniform(sites,filter));
    const muted=s=>Boolean(s.mute), mute=uniform(sites,muted);
    carry('Mute filtered tab',['filterMute'],sites.map(muted),selectingFilter?[]:prior.map(muted),mute===undefined?null:{filterMute:mute});
    // Classic has only a global warning control; even an explicit zero
    // cannot be carried without changing the warning for unrelated sets.
    if(sites.some(s=>s.warningSeconds!==undefined)) lost.add('Website-specific advance warning');
    for(const [label,read] of [
      ['Website-specific matching',s=>[s.legacyMatch,s.matchSubdomains,s.legacyAllowLBWebsite]],
      ['Custom website matching',s=>[s.keywords,s.regexKeyword?undefined:s.keywordMode,s.regexKeyword?undefined:s.keywordScope,s.referrers,s.referrerMode,s.remoteURL,s.remoteSnapshotURL,s.remotePatterns,s.remoteExceptions,s.remoteKeywords,s.remoteReferrers]],
    ]) if(!same([...new Set(sites.map(s=>JSON.stringify(read(s))))],[...new Set(prior.map(s=>JSON.stringify(read(s))))])) lost.add(label);
    if(lost.size) losses.push(`${rule.name}: the advanced form cannot represent ${[...lost].join(', ').toLowerCase()}. Review the resulting settings before saving.`);
    compile(options,n);
  }
  return losses;
}

const withClassicIdentities=(config,options)=>({...config,legacy:{...config.legacy,options}});

function classicDraft(current,previous,raw,compile,now) {
  const identities=withClassicIdentities(current,previous);
  // Resolve missing IDs before looking up usage; imported runtime data is
  // never a source of counters, even if a caller includes it in raw options.
  const input=Object.fromEntries(Object.entries(raw).filter(([key])=>!/^timedata\d+$/.test(key)));
  validateClassicZeroLimits(previous,input);
  // The Advanced form has no Sync or last-used Lockdown duration inputs.
  // Preserve the saved values, not the physical Sync switch (always off).
  for(const key of ['sync','autoExportSync','lockdownHours','lockdownMins']) {
    if(!(key in input)) {
      const archived=current.legacy?.options ?? previous;
      if(key in archived) input[key]=archived[key];
      else if(key in previous) input[key]=previous[key];
    }
  }
  const effective={...migrateLegacy(input,{previous:identities,source:'profile',now}).config.legacy.options};
  const usage=new Map(Object.entries(previous).filter(([key])=>/^timerId\d+$/.test(key)).map(([key,id])=>[id.toLowerCase(),previous['timedata'+key.slice(7)]]));
  for(let n=1;n<=+effective.numSets;n++) {
    const data=usage.get(effective['timerId'+n].toLowerCase());
    if(data) effective['timedata'+n]=data;
  }
  const before=migrateLegacy(previous,{previous:current,source:'profile',now});
  let after=migrateLegacy(effective,{previous:current,source:'profile',now});
  const losses=carryClassicValues(before.config,after.config,current,effective,compile);
  if(losses.length || current.rules.some(r=>r.legacySet && !after.config.rules.some(a=>a.id===r.id))) after=migrateLegacy(effective,{previous:current,source:'profile',now});
  const draft=mergeClassic(before.config,after.config,current,losses);
  const notices=after.notices.filter(notice=>{
    const set=/^Block set (\d+) \(/.exec(notice)?.[1];
    return !set || draft.legacy.sets.includes(Number(set));
  });
  return {draft,losses,notices:[...notices,...losses],classicBefore:before.config.legacy.options};
}

export {classicDraft};
export async function connectWebsite(browser,classic) {
  let repo;
  const live=createEnforcement(browser,{statisticsView:classic.statisticsView,restartRetiredStatistics:(ids,at)=>repo.restartRetiredStatistics(ids,at),
    persist:cp=>repo.persist(cp),moveTimer:(id,placement)=>repo.moveTimer(id,placement)});
  repo=createRepository({storage:browser.storage.local,live,initial:async()=>migrateLegacy(await classic.initial(),{source:'profile'}),project:classic.project,applyClassic:classic.apply,legacyPolicy:classic.policy,effectiveLegacyOptions:classic.effectiveOptions,readLegacyProfile:classic.readLegacyProfile ?? classic.initial,managedSets:classic.managedSets,managedOptions:Object.keys(classic.managedOptions ?? {}),managedValues:classic.managedOptions,checkDraft:classic.check});
  await repo.start();await live.start(classic.handoffStartup);
  const sync=createSyncTransfer(browser.storage.sync), imported=new Map(), previews=new Map();
  const root=browser.runtime.getURL(''), settings=root+'website/settings.html', advanced=root+'options.html', diagnostics=root+'diagnostics.html';
  function actorOf(sender){return sender?.tab?.id ?? null;}
  // Keep the inspected archive as provenance for a retained draft, not as
  // authorization. A locked tab must explicitly approve a new preview.
  function revokeImport(id){previews.delete(id);const plan=imported.get(id);if(plan) plan.approved=false;}
  function lock(id){repo.forget(id);sync.forget(id);revokeImport(id);}
  function forget(id){lock(id);imported.delete(id);}
  function importStatus(actor,status) {
    status.managedRevision=classic.managedRevision?.() ?? '';
    if(status.challenge || status.readReason) revokeImport(actor);
    else status.overrideCount=live.overrideCount;
    const plan=imported.get(actor);
    if(plan?.approved) status.importApproval={importId:plan.candidate,base:plan.base};
    if(status.workspace) {
      status.managedOptions=classic.previewPolicy?.(repo.config()) ?? {...classic.managedOptions};
      status.managedSets=[...classic.managedSets ?? []];
      if(!classic.previewPolicy && status.managedSets.length) {
        const options=classic.effectiveOptions?.(repo.config()) ?? repo.config().legacy?.options ?? {};
        for(const n of status.managedSets) status.managedOptions['timerId'+n]=options['timerId'+n];
      }
    }
    return status;
  }
  browser.tabs.onRemoved.addListener(forget);
  browser.tabs.onUpdated.addListener((id,change)=>{if(change.url && ![settings,advanced,diagnostics].includes(change.url.split(/[?#]/)[0])) forget(id);});
  function previewImport(actor,base,config,notices,retainedId) {
    repo.denyAccess(actor);
    const candidate=crypto.randomUUID();
    previews.set(actor,{candidate,base,config,notices,retainedId});
    return {candidate,config,notices};
  }
  function inspectImport(actor,text,source){
    repo.denyAccess(actor);
    const missingPasswords=[];
    const base=repo.revision(), plan=parseImport(text,{previous:repo.config(),now:Date.now(),classicSync:source==='classic',effectiveLegacyOptions:classic.effectiveOptions,missingPasswords});
    const preview=previewImport(actor,base,plan.config,plan.notices);
    if(missingPasswords.length) {
      previews.get(actor).missingPasswords=missingPasswords;
      preview.missingPasswords=missingPasswords;
    }
    return preview;
  }
  function reviewRetainedImport(actor,importId,base,draft) {
    repo.denyAccess(actor);
    const plan=imported.get(actor);
    if(plan && plan.candidate!==importId) throw Error('A different import is staged. Review the current draft again.');
    if(base!==repo.revision()) throw Error('Settings changed in another editor. Review the retained import again.');
    // Session storage survives leaving Settings or restarting the background.
    // A retained draft is complete, not a redacted external export. The old
    // ID grants nothing: validate and reinspect without restoring credentials
    // from the saved configuration.
    if(!plan) {
      const effectiveLegacyOptions=classic.effectiveOptions;
      validateConfig(draft,{effectiveLegacyOptions});
      const checked=parseImport(exportSettings(draft,{includePasswords:true}),{now:Date.now(),effectiveLegacyOptions});
      if(draft.legacy) {
        // Deleting a website restriction does not edit the Classic archive's
        // order. Retain these identities (including deleted native rules)
        // only after validating the archive and its conversion metadata.
        const {options,converted}=checked.config.legacy;
        const ids=new Set(converted.map(n=>'legacy-rule-'+options['timerId'+n].toLowerCase()));
        if(draft.legacy.order.some(id=>!ids.has(id))) throw Error('Invalid archived Classic order identity.');
        checked.config.legacy.order=draft.legacy.order;
      }
      return previewImport(actor,base,checked.config,checked.notices);
    }
    // A conflict uses current access. Allow replacement passwords only where
    // that rebase leaves a password page without a credential.
    const latest=repo.config(), rebasing=base!==plan.base;
    const reviewed=rebasing?withCurrentAccess(plan.config,latest).legacy:plan.config.legacy;
    const matches=rebasing?sameArchiveWithReplacementPasswords(reviewed,draft.legacy,latest.legacy):same(reviewed,draft.legacy);
    if(!matches) throw Error('Review changed classic settings through Import or the advanced editor.');
    return previewImport(actor,base,draft,plan.notices,importId);
  }
  function acceptImport(actor,candidate,replacements) {
    const plan=previews.get(actor);
    if(!plan || plan.candidate!==candidate || plan.base!==repo.revision() ||
       plan.retainedId && imported.get(actor)?.candidate!==plan.retainedId) throw Error('The import preview is no longer current. Review the import again.');
    let config=plan.config;
    if(plan.missingPasswords) {
      config=withReplacementPasswords(config,plan.missingPasswords,replacements);
      validateConfig(config,{effectiveLegacyOptions:classic.effectiveOptions});
    }
    repo.authorize(actor,[{entity:'general',surfaces:['general']},...changes(repo.config(),config)]);
    plan.config=config;
    plan.approved=true; imported.set(actor,plan); previews.delete(actor);
    return {importId:candidate,base:plan.base};
  }
  async function classicSave(actor,base,raw,{inspect=false,allowLossy=false,refreshHosted=false,refreshIds=[]}={}) {
    repo.denyAccess(actor);
    const reviewBase=()=>{if(base!==repo.revision()) throw Error('Settings changed in another editor. Reopen Classic settings to review them.');};
    reviewBase();
    function planFor(values) {
      const current=repo.config(), previous=classic.options(), managed=classic.managedOptions ?? {};
      if(!Object.keys(managed).length) return classicDraft(current,previous,values,classic.compile,Date.now());
      const input={...values}, saved=classic.authoredOptions?.(current) ?? current.legacy?.options ?? {};
      // The form displays administrator overrides. Saving another control
      // must neither edit the policy nor bake its value into the user backup.
      const keys=Object.keys(managed),affected=new Set(keys),scopeSlots=new Set();
      for(const key of Object.keys(previous)) {
        const match=/^(.+?)(\d+)$/.exec(key);
        if(!match || !classic.managedSets?.has(+match[2]) || match[1]==='timedata') continue;
        if(!/^(block|allow|keyword|refer)RE$/.test(match[1]) && Object.hasOwn(input,key) && !same(input[key],previous[key])) throw Error('This block set is managed by your administrator.');
        affected.add(key);
      }
      if(previous.numSets!==saved.numSets && input.numSets===previous.numSets) affected.add('numSets');
      for(const key of keys) {
        // The form regenerates derived expressions; policy supplies the
        // authoritative expression regardless of what the form submitted.
        if(!/^(?:block|allow|keyword|refer)RE\d+$/.test(key) && Object.hasOwn(values,key) && !same(values[key],previous[key])) throw Error('This setting is managed by your administrator.');
        if(key==='matchSubdomains' || /^sites\d+$/.test(key)) {
          const slots=key==='matchSubdomains'?Array.from({length:+previous.numSets},(_,i)=>i+1):[key.slice(5)];
          for(const n of slots) {
            scopeSlots.add(Number(n));
            for(const expr of ['blockRE','allowRE','keywordRE','referRE']) affected.add(expr+n);
          }
        }
      }
      for(const key of affected) for(const target of [previous,input]) {
        if(Object.hasOwn(saved,key)) target[key]=saved[key];else delete target[key];
      }
      for(const n of scopeSlots) if(input['sites'+n]!==previous['sites'+n]) classic.compile(input,n);
      return classicDraft(current,previous,input,classic.compile,Date.now());
    }
    let plan=planFor(raw);
    if(inspect) return {notices:[...plan.losses,...repo.inspect(actor,plan.draft).notices]};
    const reviewLosses=()=>{if(plan.losses.length && !allowLossy) throw Error(plan.losses.join('\n')+'\nConfirm this conversion before saving.');};
    const plannedChanges=()=>changes(repo.config(),plan.draft,{classicBefore:plan.classicBefore});
    reviewLosses();
    if(refreshHosted) {
      const pending=classic.prepareHosted?.(plan.draft.legacy.options,sets=>repo.authorize(actor,[
        ...plannedChanges(),...sets.map(n=>({entity:'legacy',id:String(n),surfaces:['sites','groups']}))
      ]),refreshIds);
      if(pending) {
        const patch=await pending;
        reviewBase();
        repo.denyAccess(actor);
        plan=planFor({...raw,...patch});
        reviewLosses();
        if(!plannedChanges().length) return true; // Downloaded list is already current.
      }
    }
    const {draft,notices,classicBefore}=plan;
    return repo.commit({actor,base,draft,notices,allowLossy,classicBefore});
  }
  // A menu can outlive a reorder. Use the timer identity instead of the
  // slot number; "/" separates these targets from authored website IDs.
  const classicTarget=(legacy,n)=>'classic/'+legacy.options['timerId'+n].toLowerCase();
  function menuTargets() {
    const {sites,legacy}=repo.config();
    return [...sites.map(s=>({id:s.id,name:s.name})),...(legacy?.sets ?? []).map(n=>({id:classicTarget(legacy,n),name:classicSetName(legacy.options['setName'+n],n)}))];
  }
  function targets(actor) {
    repo.denyAccess(actor);
    return {base:repo.revision(),targets:menuTargets()};
  }
  async function addTargets(actor,target,text,base=repo.revision()) {
    repo.denyAccess(actor);
    if(base!==repo.revision()) throw Error('Settings changed. Choose a current Add Sites target.');
    const current=repo.config(),legacy=current.legacy;
    const n=(legacy?.sets ?? []).find(n=>classicTarget(legacy,n)===target);
    if(n===undefined && !current.sites.some(site=>site.id===target)) throw Error('Choose an existing website or classic set.');
    const tokens=String(text).trim().split(/\s+/).filter(Boolean);
    if(!tokens.length || tokens.some(t=>/^[+#~>]/.test(t))) throw Error('Enter domains or addresses; edit exceptions and keywords in settings.');
    const unique=xs=>Array.from(new Set([...xs,...tokens]));
    if(n!==undefined) {
      const raw=classic.options();
      raw['sites'+n]=unique(raw['sites'+n].split(/\s+/).filter(Boolean)).join(' ');classic.compile(raw,n);
      await classicSave(actor,base,raw);
    } else {
      await repo.commit({actor,base,draft:{...current,sites:current.sites.map(s=>s.id===target?{...s,patterns:unique(s.patterns)}:s)}});
    }
    return true;
  }
  async function request(msg,sender) {
    const page=sender?.url?.split(/[?#]/)[0],actor=actorOf(sender);
    if(sender?.id!==browser.runtime.id || !page?.startsWith(root) || sender.frameId>0) throw Error('This operation requires an extension page.');
    if(msg.op==='override-targets' && page===root+'override.html') {
      return repo.effectiveConfig().rules.filter(r=>r.enabled && r.allowOverride).map(r=>r.name);
    }
    if(msg.op==='diagnose' && page===diagnostics && actor!=null) {
      repo.denyAccess(actor);
      return diagnose(repo.effectiveConfig(),msg.url);
    }
    if(msg.op==='toolbar-take-break' && /\/popup\.html$/.test(page)) {
      return {started:await live.takeToolbarBreak(msg.token)};
    }
    if(msg.op==='toolbar-status' && /\/popup\.html$/.test(page)) {
      const takeBreak=await live.toolbarBreakToken();
      const {label}=repo.status(null), snapshot=live.snapshot(), recoveries=[];
      // Shared balances appear on every member. Project only the current
      // recovery, never tab data, page addresses or settings.
      for(const site of repo.effectiveConfig().sites) {
        for(const b of snapshot[site.id]?.budgets ?? []) {
          if(!b.enabled || !b.recovery?.earning || b.balance>=b.capacity || b.members[0]!==site.id) continue;
          const {name,active,balance,capacity,method,recovery,nextFullTime}=b;
          const shared=b.members.length>1;
          recoveries.push({name:shared || name===site.name ? name : `${site.name} · ${name}`,
            shared,active,balance,capacity,method,recovery,nextFullTime});
        }
      }
      return {label,recoveries,takeBreak};
    }
    if(msg.op==='statistics' && page===root+'stats.html') return live.statisticsView();
    if((msg.op==='classic-read' || msg.op==='classic-locks') && page===advanced) {
      repo.denyAccess(actor);
      const current=repo.config(),now=Date.now(),policy=classic.policy?.(current,now);
      // Advanced set fields affect both website and shared rules. Refresh
      // this small projection without reading passwords or resetting drafts.
      const scheduled=windowState(current.protection,localSecond(now)).open ? [] : current.protection.surfaces;
      const locks={base:repo.revision(),lockedSets:[...policy?.lockedSets ?? []],
        setsProtected:scheduled.includes('sites') || scheduled.includes('groups'),
        generalLocked:!!policy?.generalLocked || scheduled.includes('general')};
      if(msg.op==='classic-locks') return locks;
      const options=classic.options();
      const cutoff=now/1000+Number(options.clockOffset || 0)*60,activeLockdownSets=[];
      const owners=new Set(current.rules.map(rule=>rule.legacySet));
      const deletedTimerIds=(current.legacy?.converted ?? []).filter(n=>!owners.has(n))
        .map(n=>current.legacy.options['timerId'+n].toLowerCase());
      let watchLocks=current.protection.enabled;
      for(let n=1;n<=+options.numSets;n++) {
        if(options['timedata'+n]?.[4]>cutoff) activeLockdownSets.push(n);
        if(options['prevOpts'+n] || options['prevGenOpts'+n]) watchLocks=true;
      }
      const authoredOptions={};
      if(classic.authoredOptions && Object.keys(classic.managedOptions ?? {}).length) {
        const saved=classic.authoredOptions(current);
        for(const [key,value] of Object.entries(options)) {
          if(!/^(?:timedata\d+|oret|orlps|orlc|sync|autoExportSync)$/.test(key) && !same(value,saved[key])) authoredOptions[key]=saved[key] ?? null;
        }
      }
      return {...locks,watchLocks,options,authoredOptions,activeLockdownSets,deletedTimerIds};
    }
    if((msg.op==='classic-save' || msg.op==='classic-plan') && page===advanced) return classicSave(actor,msg.base,msg.options,{inspect:msg.op==='classic-plan',allowLossy:msg.allowLossy===true,refreshHosted:true,refreshIds:msg.refreshIds});
    if(msg.op==='classic-import' && page===advanced) {
      repo.denyAccess(actor);
      if(msg.base!==repo.revision()) throw Error('Settings changed in another editor. Reopen Classic settings to review them.');
      return parseImport(msg.text,{previous:withClassicIdentities(repo.config(),classic.options()),classicOnly:true}).config.legacy.options;
    }
    if(page!==settings || actor==null) throw Error('Open website settings to perform this operation.');
    switch(msg.op){
      case 'status':return importStatus(actor,repo.status(actor));
      case 'load':return importStatus(actor,repo.status(actor,true));
      case 'unlock':return importStatus(actor,await repo.unlock(actor,msg.value));
      case 'lock':lock(actor);return repo.status(actor,true);
      case 'inspect-import':return inspectImport(actor,msg.text);
      case 'review-retained-import':return reviewRetainedImport(actor,msg.importId,msg.base,msg.draft);
      case 'accept-import':return acceptImport(actor,msg.candidate,msg.replacements);
      case 'cancel-import':if(previews.get(actor)?.candidate===msg.candidate) previews.delete(actor);return;
      case 'discard-import':
        if(!msg.importId) return;
        if(imported.get(actor)?.candidate===msg.importId) imported.delete(actor);
        if(previews.get(actor)?.retainedId===msg.importId) previews.delete(actor);
        return;
      case 'protection-closed-periods': {
        repo.denyAccess(actor);
        const options=classic.effectiveOptions ? classic.effectiveOptions({legacy:{options:msg.options}}) : msg.options;
        return options ? classicClosedPeriods(options,{legacy:{converted:msg.converted},rules:msg.rules}) : [];
      }
      case 'inspect-conversion':return repo.inspect(actor,msg.draft,msg.checkpoint);
      case 'export':repo.denyAccess(actor);return exportSettings(repo.config(),{includePasswords:msg.includePasswords===true});
      case 'sync-read':return sync.read(actor,(text,source,markPresented)=>{
        const preview=inspectImport(actor,text,source);
        previews.get(actor).markSyncPresented=markPresented;
        return {...preview,syncSource:source};
      },msg.source);
      case 'sync-presented':{
        repo.denyAccess(actor);
        const preview=previews.get(actor);
        if(!preview?.markSyncPresented || preview.candidate!==msg.candidate || preview.base!==repo.revision()) throw Error('The Sync comparison is no longer current. Review it again.');
        preview.markSyncPresented();
        delete preview.markSyncPresented;
        return;
      }
      case 'sync-write':{
        const authorize=()=>{if(msg.base!==repo.revision()) throw Error('Settings changed. Review them before syncing.');repo.authorize(actor,[{entity:'general',surfaces:['general']}]);};
        authorize();return sync.write(actor,await exportSettings(repo.config()),authorize);
      }
      case 'enable-rule':{
        const reply=await repo.enableRule(actor,msg.base,msg.ruleId);
        // The new revision invalidates approval, not the retained draft's archive.
        const plan=imported.get(actor);
        if(plan?.base<reply.revision) plan.approved=false;
        if(previews.get(actor)?.base<reply.revision) previews.delete(actor);
        return importStatus(actor,reply);
      }
      case 'commit':{
        const plan=imported.get(actor), inspected=msg.importId!==undefined && msg.importId!==null;
        if(inspected) {
          if(!plan?.approved || plan.candidate!==msg.importId || plan.base!==msg.base) throw Error('Review the retained import again before saving.');
          if(!same(plan.config.legacy,msg.draft.legacy)) throw Error('Review changed classic settings through Import or the advanced editor.');
        }
        if(!same(repo.config().legacy,msg.draft.legacy) && !inspected) {
          repo.denyAccess(actor);
          const latest=repo.config();
          if(matchesEditorChanges(latest,msg.draft)) {
            const issues=[...generalErrors(msg.draft,latest),...validateAccessOptions(msg.draft,latest),...validateAdvancedOptions(msg.draft,latest)];
            if(issues.length) throw Error(issues.join('\n'));
          } else {
            const history=repo.status(actor,true).workspace.versions;
            if(!history.some(v=>sameArchiveWithReplacementPasswords(withCurrentAccess(v.config,latest).legacy,msg.draft.legacy,latest.legacy)))
              throw Error('Review changed classic settings through Import or the advanced editor.');
          }
        }
        const notices=inspected?plan.notices:undefined;
        const reply=await repo.commit({actor,base:msg.base,draft:msg.draft,imported:inspected,additionsOnly:msg.additionsOnly===true,allowLossy:msg.allowLossy===true,notices});imported.delete(actor);previews.delete(actor);return importStatus(actor,reply);
      }
      default:throw Error('Unknown website settings operation.');
    }
  }
  const refreshManagedHosted=(id,source,sites)=>repo.refreshManagedHosted((config,effective)=>{
    if(!effective.rules.some(r=>r.id===id && r.classicPolicy?.managed)) return null;
    const stage=classic.stageHosted(config,id,source,sites);
    return stage && {...stage,config:compileInstalledRules(config,stage.options,classic.managedSets,Object.keys(classic.managedOptions))};
  });
  return {request,repo,live,classicSave,refreshManagedHosted,menuTargets,targets,addTargets,forget,options:classic.options};
}
