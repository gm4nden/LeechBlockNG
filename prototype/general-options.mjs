import '../common.js';

const {GENERAL_OPTIONS, PER_SET_OPTIONS, MAX_SETS, getRegExpSites} = globalThis.LeechBlockLegacy;
const editable = new Set(['theme','customStyle','oa','password','hpp','apt','timerMaxHours','timerBadge',
  'orm','orln','orlp','ora','orcode','orp','orc','warnSecs','warnImmediate','contextMenu','matchSubdomains',
  'disableLink','clockTimeFormat','saveSecs','clockOffset','ignoreJumpSecs','allFocused','useDocFocus',
  'processTabsSecs','processActiveTabs','prevPastePassword','accessCodeImage','allowLBWebsite','diagMode']);
const optionStore = draft => (draft.legacy ??= {options:{},sets:[],converted:[],order:[],reasons:{},members:{}}).options;
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);

export function generalValue(config,key) {
  return config.general?.[key] ?? config.legacy?.options?.[key] ?? GENERAL_OPTIONS[key].def;
}
function compile(options,set) {
  const patterns=getRegExpSites(options['sites'+set],options.matchSubdomains);
  for(const name of ['block','allow','refer','keyword']) options[name+'RE'+set]=patterns[name];
}
export function setGeneralOption(draft,key,value) {
  if(!editable.has(key)) throw Error('Unknown general setting.');
  const options=optionStore(draft), before=generalValue(draft,key);
  if(Object.hasOwn(draft.general ?? {},key)) draft.general[key]=value;
  options[key]=value;
  if(key==='matchSubdomains') for(let n=1;n<=Number(options.numSets);n++) compile(options,n);
  // Migrated sites store the defaults they inherited at conversion. Keep
  // site-specific exceptions and independently authored selectors intact.
  if(key==='matchSubdomains' || key==='allowLBWebsite') {
    const field=key==='matchSubdomains' ? key : 'legacyAllowLBWebsite';
    for(const list of [draft.sites,draft.legacy.partition ?? []]) for(const site of list)
      if(site.legacyMatch && site[field]===before) site[field]=value;
  }
}
function editableSetField(options,set,key) {
  return Object.hasOwn(PER_SET_OPTIONS,key) && !['timerId','sitesURL','sortSites'].includes(key) &&
    !(key==='sites' && options['sitesURL'+set]);
}
export function setAdvancedOption(draft,set,key,value) {
  const options=draft.legacy.options;
  if(!draft.legacy.sets.includes(set) || !editableSetField(options,set,key))
    throw Error('This advanced option is not editable.');
  options[key+set]=value;
  if(key==='sites') compile(options,set);
}
export function addAdvancedSet(draft,site,timer=crypto.randomUUID()) {
  const options=optionStore(draft), n=Number(options.numSets || 0)+1;
  if(n>MAX_SETS) throw Error(`Cannot exceed ${MAX_SETS} Classic block sets.`);
  const {sets,members}=draft.legacy;
  options.numSets=String(n);
  sets.push(n);
  members[n]=[site.id];
  (draft.legacy.owners ??= {})[timer.toLowerCase()]=site.id;
  for(const [key,{def}] of Object.entries(PER_SET_OPTIONS)) options[key+n]=Array.isArray(def) ? [...def] : def;
  options['timerId'+n]=timer;
  options['setName'+n]=`${site.name} · Advanced`;
  options['disable'+n]=true;
  options['activeBlock'+n]=true;
  options['times'+n]='0000-2400';
  options['days'+n]=Array(7).fill(true);
  options['sites'+n]=[...site.patterns,...site.exceptions.map(pattern=>'+'+pattern)].join(' ');
  compile(options,n);
  return n;
}

export function generalErrors(draft,previous) {
  const errors=[], value=key=>generalValue(draft,key);
  const changed=(...keys)=>keys.some(key=>value(key)!==generalValue(previous,key));
  if(changed('oa','password') && value('oa')==='1' && !value('password')) errors.push('Set the shared access password in Protection → Advanced access or select a different settings challenge.');
  const key={'1':'password','8':'orcode','9':'orp'}[value('ora')];
  if(key && changed('ora',key) && !value(key)) errors.push(key==='password'
    ? 'Set the shared access password in Protection → Advanced access before requiring it for overrides.'
    : `Set the ${key==='orp'?'override password':'predefined access code'} in General settings or select a different override credential.`);
  return errors;
}

// The settings page may edit named fields, not replace the imported archive,
// move identities, resurrect deleted rules or supply its own compiled regexes.
// Replay edits against a trusted baseline, then compare all derived metadata.
export function matchesEditorChanges(before,draft) {
  const submitted=draft.legacy;
  if(!submitted?.options || !submitted.members || !Array.isArray(submitted.sets)) return false;
  const options=submitted.options, count=Number(options.numSets || 0);
  if(!Number.isInteger(count) || count>MAX_SETS) return false;
  const copy={legacy:structuredClone(before.legacy),sites:[],general:{...before.general}};
  const expected=optionStore(copy);
  for(const key of editable) if(Object.hasOwn(options,key) && options[key]!==expected[key]) setGeneralOption(copy,key,options[key]);
  for(let n=Number(expected.numSets || 0)+1;n<=count;n++) {
    const site=draft.sites.find(site=>site.id===submitted.members[n]?.[0]);
    if(!site || typeof options['timerId'+n]!=='string') return false;
    addAdvancedSet(copy,site,options['timerId'+n]);
  }
  for(const n of copy.legacy.sets) for(const key of Object.keys(PER_SET_OPTIONS)) {
    const name=key+n;
    if(same(expected[name],options[name])) continue;
    if(!editableSetField(expected,n,key) || !Object.hasOwn(options,name)) return false;
    setAdvancedOption(copy,n,key,options[name]);
  }
  return Object.keys(expected).length===Object.keys(options).length &&
    Object.keys(expected).every(key=>same(expected[key],options[key])) &&
    same({...copy.legacy,options:null},{...submitted,options:null});
}
