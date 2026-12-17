import '../common.js';
import {targetErrors} from '../prototype/matching.mjs';
import {compileInstalledRules, installedUsageSeeds, legacyRuleId} from '../prototype/installed-rules.mjs';
import {validateRules} from '../prototype/editor.mjs';
import {protectionErrors, SURFACES} from '../prototype/workspace.mjs';
import {isPasswordVerifier} from '../prototype/demo-credentials.mjs';

const {PER_SET_OPTIONS, GENERAL_OPTIONS, MAX_SETS, LEECHBLOCK_URL,
  getRegExpSites, getTimePeriodStart, getMinPeriods, cleanTimePeriods,
  decodeDays, cleanOptions, isLegacyZeroLimit} = globalThis.LeechBlockLegacy;
const FORMAT = 'leechblock-website-settings';
const VERSION = 1;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const DERIVED = ['blockRE', 'allowRE', 'referRE', 'keywordRE'];
const RUNTIME_GENERAL = new Set(['oret', 'orlps', 'orlc']);
const PAGE_FLAGS = ['prevOpts', 'prevGenOpts', 'prevAddons', 'prevSupport', 'prevProfiles', 'prevDebugging', 'prevOverride'];
const NATIVE_GENERAL = ['clockOffset','allFocused','useDocFocus','processActiveTabs','ignoreJumpSecs','allowLBWebsite'];
const ADVANCED_REASON = 'This restriction is edited through advanced options.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALL_DAY = '0000-2400';
const own = (value, key) => Object.hasOwn(value, key);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => structuredClone(value);
const previousConfig = previous => previous?.config ?? previous;
const secretKey = key => ['password', 'orp', 'orcode'].includes(key) || /^passwordSetSpec\d+$/.test(key);
const timeKey = key => /^timedata\d+$/.test(key) || RUNTIME_GENERAL.has(key);
const generalOnly = options => Object.keys(options).every(key => key !== 'numSets' && own(GENERAL_OPTIONS,key));
const error = reason => { throw new Error(reason); };

function optionDefinition(key) {
  if (own(GENERAL_OPTIONS, key)) return GENERAL_OPTIONS[key];
  if (key === 'timerVisible') return {type:'boolean'};
  if (key === 'timerSize' || key === 'timerLocation') return {type:'string'};
  const match = /^([a-zA-Z]+)(\d+)$/.exec(key);
  if (!match) return null;
  const [, prefix, number] = match;
  if (Number(number) < 1 || Number(number) > MAX_SETS || String(Number(number)) !== number) return null;
  if (own(PER_SET_OPTIONS, prefix)) return PER_SET_OPTIONS[prefix];
  if (DERIVED.includes(prefix)) return {type:'string'};
  if (prefix === 'prevExts') return {type:'boolean'};
  if (prefix === 'timedata') return {type:'runtime'};
  return null;
}

// Manual Classic exports contain the form options, with multiline text
// escaped. The automatic/live writer also saves simplified and compiled
// matching state. Neither writer stamps a format, and Sync merges keys:
// when the payload is partial or still has raw-state markers, preserve
// literal text rather than guessing how it was written.
function manualClassicSync(items, keys) {
  const count = Number(items.numSets);
  if (!Number.isInteger(count) || count < 1 || count > MAX_SETS || own(items,'simplified') ||
    keys.some(key => timeKey(key) || DERIVED.some(prefix => key.startsWith(prefix)))) return false;
  // Older releases stored the timer controls in General instead of per set.
  const fields = Object.keys(PER_SET_OPTIONS).filter(key => !key.startsWith('timer'));
  for (let set = 1; set <= count; set++) if (!fields.every(key => own(items,key+set))) return false;
  return Object.entries(GENERAL_OPTIONS).every(([key,definition]) => !definition.id || own(items,key));
}

// Classic escapes line breaks when writing files and manual Sync backups.
// Only the multiline controls can contain a line break to restore.
const decodeClassicField = (key,value) => /^(?:customStyle|customMsg\d+)$/.test(key) ? value.replace(/\\n/g,'\n') : value;

// Classic Firefox Sync stored each option separately. Old saves merged keys,
// so a reduced set count can leave stale numbered slots in the same storage.
export function classicSyncBackup(items) {
  if (!own(items,'numSets') || !own(items,'sites1')) return null;
  const keys=Object.keys(items).filter(key=>optionDefinition(key)).sort();
  const options={};
  const escaped = manualClassicSync(items,keys);
  for (const key of keys) {
    const index=/\d+$/.exec(key);
    if (timeKey(key) || index && (+index[0]>Number(items.numSets) || DERIVED.includes(key.slice(0,index.index)))) continue;
    const value = items[key];
    options[key] = escaped && typeof value === 'string' ? decodeClassicField(key,value) : value;
  }
  return {text:JSON.stringify(options)};
}

function optionValue(value, key, definition, source) {
  const type = definition.type;
  if (type === 'array') {
    if (Array.isArray(value) && value.length === 7 && value.every(v => typeof v === 'boolean')) return [...value];
    if (source === 'options-only' && /^(?:0|[1-9]\d*)$/.test(String(value)) && Number(value) <= 127) return decodeDays(Number(value));
    return error(`Invalid day selection in ${key}.`);
  }
  if (typeof value !== type || type === 'number' && !Number.isFinite(value)) return error(`Invalid value for ${key}.`);
  return type === 'string' && source === 'options-only' ? decodeClassicField(key,value) : value;
}

function safeTimes(value, field) {
  if (!value) return '';
  if (!/^\d{4}-\d{4}(?:[, ]+\d{4}-\d{4})*$/.test(value) || getMinPeriods(value).some(({start,end}) =>
    start >= end || end > 1440) || value.split(/[, -]+/).some(clock => Number(clock.slice(2)) >= 60)) error(`Invalid time periods in ${field}.`);
  return cleanTimePeriods(value);
}

function validateLegacyOptions(options, allowLegacyZeroLimit = false) {
  safeTimes(options.apt, 'apt');
  if (options.oa !== undefined && !/^[0-4]$/.test(options.oa)) error('Invalid legacy settings access method.');
  if (options.ora !== undefined && !/^[0-489]$/.test(options.ora)) error('Invalid legacy override access method.');
  for (const key of ['clockOffset','ignoreJumpSecs','timerMaxHours','warnSecs','saveSecs','processTabsSecs','orm','orln','orlp']) {
    const value = options[key];
    if (value && (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || key !== 'clockOffset' && Number(value) < 0)) error(`Invalid value for ${key}.`);
  }
  for (let set = 1; set <= Number(options.numSets); set++) {
    safeTimes(options[`times${set}`], `times${set}`);
    for (const key of ['limitMins','limitPeriod','delaySecs','delayAllowMins','reloadSecs','minBlock','waitSecs','limitOffset']) {
      const value = options[`${key}${set}`];
      if (allowLegacyZeroLimit && key === 'limitMins' && isLegacyZeroLimit(value)) continue;
      if (value && (!/^-?\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)) || key !== 'limitOffset' && Number(value) <= 0)) error(`Invalid value for ${key}${set}.`);
    }
    for (const [key, flags] of [['regexpBlock','i'],['regexpAllow','i'],['regexpKeyword','iu'],['blockRE','i'],['allowRE','i'],['referRE','i'],['keywordRE','iu']]) {
      const expression = options[`${key}${set}`];
      if (expression) try { new RegExp(expression, flags); } catch { error(`Invalid regular expression in ${key}${set}.`); }
    }
  }
}

// A Classic edit may carry a previously accepted zero allowance with the
// same timer, but may not create one or change its spelling.
export function validateClassicZeroLimits(previous, input) {
  const prior = new Map();
  for (let set = 1; set <= Number(previous.numSets); set++) {
    const limit = previous[`limitMins${set}`], id = previous[`timerId${set}`];
    if (id && isLegacyZeroLimit(limit)) prior.set(id.toLowerCase(), limit);
  }
  for (const [key, limit] of Object.entries(input)) {
    const set = /^limitMins(\d+)$/.exec(key)?.[1];
    if (!set || !isLegacyZeroLimit(limit)) continue;
    const id = input[`timerId${set}`];
    if (typeof id !== 'string' || prior.get(id.toLowerCase()) !== limit) error(`Invalid value for ${key}.`);
  }
}

// Deterministic identifiers for genuinely old sets lacking the fork's stable
// timer UUID. Use set identity, not password, label, timer position or usage.
function hash(text, seed = 2166136261) {
  let result = seed;
  for (let i = 0; i < text.length; i++) result = Math.imul(result ^ text.charCodeAt(i), 16777619);
  return (result >>> 0).toString(16).padStart(8, '0');
}
function stableUUID(text) {
  const value = [2166136261, 73856093, 19349663, 83492791].map(seed => hash(text, seed)).join('');
  return `${value.slice(0,8)}-${value.slice(8,12)}-5${value.slice(13,16)}-8${value.slice(17,20)}-${value.slice(20)}`;
}
function targetList(text) {
  return [...new Set((text || '').trim().split(/\s+/).filter(Boolean).filter(token => !token.startsWith('#')).map(token => token.replace(/^www\./, '').toLowerCase()))].sort();
}
function fingerprint(options, set, exact = false) {
  const get = key => options[`${key}${set}`] ?? PER_SET_OPTIONS[key].def;
  return JSON.stringify([targetList(get('sites')), get('regexpBlock'), get('regexpAllow'), get('regexpKeyword'), get('sitesURL'),
    get('blockURL'), !!(get('limitMins') && get('limitPeriod')), !!get('times'), get('conjMode'),
    ...(exact ? [get('limitMins'), get('limitPeriod'), get('times'), get('days'), get('delaySecs'),
      get('incogMode'), get('activeTabMode'), get('countAudio'), get('countFocus'), get('countAllowed')] : [])]);
}
function priorSet(options, set, previous, used, exact, namedOnly) {
  const key = fingerprint(options, set, exact);
  const matches = [];
  for (let old = 1; old <= Number(previous?.numSets || 0); old++) {
    const id = previous[`timerId${old}`];
    if (UUID.test(id ?? '') && !used.has(id.toLowerCase()) && fingerprint(previous, old, exact) === key) matches.push(old);
  }
  const name = options[`setName${set}`] ?? '';
  const named = matches.filter(old => (previous[`setName${old}`] ?? '') === name);
  if (named.length === 1) return named[0];
  if (namedOnly) return null;
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    // An unchanged duplicate occupying the same original slot is safe to
    // retain; otherwise the file lacks enough information to identify it.
    if (exact && matches.includes(set)) return set;
    if (!exact) error(`Ambiguous older block set ${set}: include stable timer IDs or edit the current configuration instead.`);
  }
  return null;
}
function normalizeLegacy(input, source, previous, notices, missingPasswords) {
  if (!record(input)) error('Legacy settings must be an object.');
  const prior = previousConfig(previous)?.legacy?.options;
  const options = {};
  let highest = 0, recognized = 0;
  for (const [key,value] of Object.entries(input)) {
    const definition = optionDefinition(key);
    if (!definition) {
      if (source !== 'profile') error(`Unsupported legacy setting: ${key}.`);
      continue;
    }
    if (definition.type === 'runtime' || timeKey(key)) continue;
    if (source === 'options-only' && DERIVED.some(prefix => new RegExp(`^${prefix}\\d+$`).test(key))) continue;
    recognized++;
    if (/\d+$/.test(key)) highest = Math.max(highest, Number(/\d+$/.exec(key)[0]));
    options[key] = optionValue(value, key, definition, source);
  }
  if (!recognized && source !== 'profile' && source !== 'normalized') error('No recognized LeechBlock settings were found.');
  if (!recognized) return {};
  // Preserve local defaults for unused credentials, but do not treat a
  // blank default as a replacement for an omitted, required credential.
  const requireCredential = (key, reason) => {
    if (own(input,key) || options[key]) return;
    if (!missingPasswords) error(reason);
    if (!missingPasswords.some(field => field.key === key)) missingPasswords.push({kind:'advanced',key});
  };
  if (source !== 'profile') {
    if (prior) for (const key of ['password', 'orp', 'orcode']) if (!own(options,key) && own(prior,key)) options[key] = prior[key];
    const reason = 'Missing access credential. Import into the original profile or use an export that includes passwords.';
    if (options.oa === '1' || options.ora === '1') requireCredential('password',reason);
    if (options.ora === '9') requireCredential('orp',reason);
    if (options.ora === '8') requireCredential('orcode',reason);
  }
  // Website settings can have general preferences and access credentials
  // without any Classic slots. Only old Classic inputs imply six sets.
  if (source === 'normalized' && generalOnly(options)) {
    validateLegacyOptions(options);
    return options;
  }
  const count = options.numSets === undefined ? Math.max(6, highest) : Number(options.numSets);
  if (!Number.isInteger(count) || count < 1 || count > MAX_SETS || source !== 'profile' && highest > count) error('Invalid number of legacy block sets.');
  options.numSets = String(count);

  // Identify explicit UUIDs first, then match missing identifiers against the
  // previous configuration. Never reuse a UUID for the second copied set.
  const ids = new Set();
  for (let set = 1; set <= count; set++) {
    const key = `timerId${set}`, id = options[key];
    if (!id) continue;
    if (!UUID.test(id) || ids.has(id.toLowerCase())) {
      if (source !== 'profile') error(`Invalid or duplicate timer identity in set ${set}.`);
      delete options[key];
      notices.push(`Block set ${set}: replaced a missing or duplicate timer ID.`);
      continue;
    }
    ids.add(id.toLowerCase());
  }
  // Match unique names (including the default empty name) across the entire
  // backup before using an unnamed positional match.
  for (const [exact,namedOnly] of [[true,true],[false,true],[true,false]]) {
    for (let set = 1; set <= count; set++) {
      const key = `timerId${set}`;
      if (options[key]) continue;
      const match = priorSet(options, set, prior, ids, exact, namedOnly);
      if (match === null) continue;
      const id = prior[`timerId${match}`];
      options[key] = id;
      ids.add(id.toLowerCase());
    }
  }
  for (let set = 1; set <= count; set++) {
    const key = `timerId${set}`;
    if (!options[key]) {
      const match = priorSet(options, set, prior, ids, false);
      let id = match === null ? stableUUID(`set:${set}:${fingerprint(options,set)}`) : prior[`timerId${match}`];
      for (let n = 1; ids.has(id.toLowerCase()); n++) id = stableUUID(`set:${set}:${n}:${fingerprint(options,set)}`);
      options[key] = id;
      ids.add(id.toLowerCase());
    }
    if (source !== 'profile' && !own(options, `passwordSetSpec${set}`)) {
      for (let old = 1; old <= Number(prior?.numSets || 0); old++) {
        if (prior[`timerId${old}`]?.toLowerCase() === options[key].toLowerCase() && own(prior, `passwordSetSpec${old}`)) {
          options[`passwordSetSpec${set}`] = prior[`passwordSetSpec${old}`];
          break;
        }
      }
    }
    if (source !== 'profile' && !options[`closeTab${set}`] && !options[`applyFilter${set}`] &&
        /^(?:\w+\/)?password\.html\?\$S&\$U$/.test(options[`blockURL${set}`] ?? '')) {
      const mode = options[`passwordRequire${set}`] ?? '0';
      const key = mode === '1' ? 'orp' : mode === '2' ? 'password' : `passwordSetSpec${set}`;
      requireCredential(key,`Block set ${set} requires a credential missing from the export. Import into the original profile or include passwords in the export.`);
    }
    if (own(options, `prevExts${set}`)) {
      options[`prevAddons${set}`] = options[`prevExts${set}`];
      delete options[`prevExts${set}`];
    }
    // The profile cleaner intentionally repairs older display settings.
    // Reject malformed imported values before that repair could hide an error.
    if (source !== 'profile') {
      for (const [name,format] of [['timerSize',/^[0-3]$/],['timerAnchor',/^[0-8]$/]]) {
        const key = `${name}${set}`;
        if (own(options,key) && !format.test(options[key])) error(`Invalid value for ${key}.`);
      }
      for (const name of ['timerOffsetX','timerOffsetY']) {
        const key = `${name}${set}`;
        if (own(options,key) && (!options[key].trim() || !Number.isFinite(Number(options[key])) || Math.abs(Number(options[key])) > 1000000)) error(`Invalid value for ${key}.`);
      }
    }
  }
  cleanOptions(options);
  for (const key of RUNTIME_GENERAL) delete options[key];
  // Local storage can retain removed numbered keys after a resize. They are
  // not members of the current configuration and must not resurrect on export.
  for (const key of Object.keys(options)) {
    const number = /\d+$/.exec(key);
    if (number && Number(number[0]) > count) delete options[key];
  }
  // Keep an old decimal-zero budget available for upgrade, archive restore
  // and reviewing historical Sync settings, not for new Classic file input.
  validateLegacyOptions(options, source !== 'options-only');
  for (let set = 1; set <= count; set++) {
    const compiled = getRegExpSites(options[`sites${set}`], options.matchSubdomains);
    for (const [index, name] of DERIVED.entries()) {
      const key = `${name}${set}`;
      if (!own(options, key)) options[key] = compiled[['block','allow','refer','keyword'][index]];
    }
  }
  return options;
}

function daySelection(value) { return ALL_DAYS.filter(day => value[day]); }
function clock(minutes) { return `${String(Math.floor(minutes / 60)).padStart(2,'0')}:${String(minutes % 60).padStart(2,'0')}`; }
function schedule(times, days) {
  return getMinPeriods(times || ALL_DAY).map(({start,end}) => ({days:[...days],start:clock(start),end:clock(end)}));
}
function basis(options, set) {
  return options[`countAudio${set}`] ? (options[`countFocus${set}`] ? 'focused-audio' : 'audio') : options[`countFocus${set}`] ? 'focused' : 'open';
}
function getTimedata(input, set, now, options, source) {
  if (source !== 'profile' || !own(input, `timedata${set}`)) return null;
  const data = input[`timedata${set}`];
  if (!Array.isArray(data) || data.length < 4 || data.length > 9 || data.some((v,i) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 && i !== 2)) {
    error(`Invalid in-profile usage data for block set ${set}.`);
  }
  const result = [...data];
  while (result.length < 9) result.push(0);
  const current = Math.floor(now / 1000) + Number(options.clockOffset || 0) * 60;
  if (result[4] < current) result[4] = 0;
  if (result[8] < current) result[8] = 0;
  return result;
}
// Compare only the controls that changed the conversion decision between
// format-v1 writers. Unrelated Classic edits must not discard already
// installed website edits; a new change to these controls is reviewed afresh.
function earlierDelayPolicy(options, set) {
  if (!/^(?:\w+\/)?delayed\.html\?\$S&\$U$/.test(options[`blockURL${set}`])) return null;
  const active = options[`activeBlock${set}`], warning = Number(options.warnSecs || 0);
  const times = cleanTimePeriods(options[`times${set}`]), days = options[`days${set}`];
  if (active && !(warning > 0 && (times !== ALL_DAY || !days.every(Boolean)))) return null;
  return JSON.stringify([active,warning,options.warnImmediate,times,days]);
}
function projection(options, set, timedata, now, {previousDelays,installed,nativeGeneral} = {}) {
  const get = key => options[`${key}${set}`];
  const tokens = get('sites').trim().split(/\s+/).filter(token => token && !token.startsWith('#'));
  const patterns = [...new Set(tokens.filter(token => !/^[+>~]/.test(token)))];
  const exceptions = [...new Set(tokens.filter(token => token.startsWith('+')).map(token => token.slice(1)))];
  const days = daySelection(get('days'));
  const times = cleanTimePeriods(get('times'));
  const setName = get('setName'), named = setName.trim() !== '';
  const name = named ? setName : `Block Set ${set}`;
  const reason = text => ({name,reason:text});
  const hasLimit = !!(get('limitMins') && get('limitPeriod'));
  const delay = /^(?:\w+\/)?delayed\.html\?\$S&\$U$/.test(get('blockURL'));
  const block = /^(?:\w+\/)?blocked\.html\?\$S&\$U$/.test(get('blockURL'));
  if (PAGE_FLAGS.some(get)) return reason('Explicit settings or Firefox-page protection is edited through advanced options.');
  if (timedata?.[2] < 0) return reason('The usage counter is explicitly suspended; edit it through advanced options.');
  // An installed Website rule already owns its live lockdown by timer ID.
  // The Advanced form mirrors that deadline; it is not an ownership change.
  const clock = now / 1000 + Number(options.clockOffset) * 60;
  if ((!installed && timedata?.[4] > clock) || timedata?.[8] > clock) return reason('An active lockdown or minimum block is preserved with its original counter.');
  if (!tokens.length && !get('regexpBlock') && !get('sitesURL') && !get('blockRE') && !get('referRE')) {
    if (named || times || hasLimit) return reason('No website targets: retained as an incomplete legacy set; its name or schedule does not enable protection.');
    return {name,empty:true};
  }
  if (!nativeGeneral && (Number(options.clockOffset) || options.allFocused || !options.useDocFocus || options.processActiveTabs || options.ignoreJumpSecs)) return reason('Custom clock, focus or tab processing is configured in advanced options.');
  if (tokens.some(token => /^[>~]/.test(token)) || get('sitesURL') || get('regexpBlock') || get('regexpAllow') || get('regexpKeyword')) return reason('Custom expressions, keywords, referrers or hosted lists are edited through advanced options.');
  const compiled = getRegExpSites(get('sites'), options.matchSubdomains);
  if (DERIVED.some((key,index) => get(key) !== compiled[['block','allow','refer','keyword'][index]])) return reason('Saved matching expressions differ from the website list; the exact expressions are preserved in advanced options.');
  if (!nativeGeneral && options.allowLBWebsite && compiled.block && new RegExp(compiled.block,'i').test(LEECHBLOCK_URL) && !(compiled.allow && new RegExp(compiled.allow,'i').test(LEECHBLOCK_URL))) return reason('The legacy documentation exemption affects this target and its accounting.');
  if (get('countAllowed') || get('incogMode') !== '0' || get('activeTabMode') !== '0' || get('waitSecs')) return reason('Exception accounting or special tab scope is configured in advanced options.');
  // Only the Password Page uses a set password. Keep inactive values in
  // the archive without changing the owner of a normal block or delay.
  if (get('applyFilter') || get('closeTab') || get('minBlock') || get('reloadSecs') || get('addHistory') || get('customMsg') || get('allowOverride') || get('passwordRequire') !== '0' || (!block && !delay)) return reason('Custom block actions, password admission or override behavior are edited through advanced options.');
  if (!days.length || get('conjMode') && (!times || !hasLimit) || !times && !hasLimit) return reason('Inactive or incomplete blocking conditions are preserved in advanced options.');
  if (!!get('limitMins') !== !!get('limitPeriod')) return reason('Incomplete allowance fields are preserved in advanced options; configured hours still apply.');
  if (delay && (hasLimit || !get('delayFirst') || get('delayFirstMode') !== '0' || get('delayAllowMins'))) return reason('Per-page, per-set, limited-time or budget-triggered delay is configured in advanced options.');
  if (!get('activeBlock') && (!previousDelays || !delay)) return reason('Navigation-only (non-immediate) blocking is configured in advanced options.');
  if (!previousDelays && delay && Number(options.warnSecs) > 0 && (times !== '0000-2400' || days.length !== 7)) return reason('Advance warnings for scheduled delay are configured in advanced options.');
  const siteBasis = basis(options,set);
  const site = {patterns,exceptions,basis:siteBasis,legacyMatch:true,matchSubdomains:options.matchSubdomains,ignoreHash:get('ignoreHash'),legacyAllowLBWebsite:options.allowLBWebsite};
  if (targetErrors(site).length || tokens.some(token => token === 'FILE' || token === '+FILE' || token.includes('://'))) return reason('Targets require legacy URL syntax not supported by the website editor.');
  const rule = {id:`legacy-rule-${get('timerId').toLowerCase()}`,name,legacySet:set,enabled:!get('disable'),members:[],schedule:schedule(times,days),
    timer:{id:get('timerId'),visible:get('timerVisible'),label:get('timerLabel'),size:get('timerSize'),anchor:get('timerAnchor'),offsetX:get('timerOffsetX'),offsetY:get('timerOffsetY'),badge:get('showTimer')}};
  if (delay) {
    const seconds = Number(get('delaySecs'));
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) return reason('Delay value is outside the website editor range.');
    Object.assign(rule,{kind:'entry',seconds,autoStart:true,requireFocus:get('delayCancel'),autoContinue:get('delayAutoLoad'),legacyEntry:true});
  } else if (hasLimit) {
    const period = Number(get('limitPeriod')) / 60, amount = Number(get('limitMins'));
    // Multi-day and precision settings are kept in the advanced editor when
    // the website editor cannot represent their original period exactly.
    if (!Number.isInteger(period) || period < 1 || period > 10080 || period > 1440 && period !== 10080 || 1440 % period !== 0 && period !== 10080 || amount > period || amount < 0.01 || Math.abs(amount*100 - Math.round(amount*100)) > 1e-7) return reason('Budget period or precision is outside the website editor range.');
    const rawOffset = period > 60 ? Number(get('limitOffset') || 0) * 60 : 0;
    if (!Number.isInteger(rawOffset)) return reason('Fractional reset offset is outside the website editor range.');
    const offset = ((rawOffset % period) + period) % period;
    Object.assign(rule,{kind:'budget',amount,period,method:'fixed',offset,rollover:get('rollover'),legacyPeriod:true});
    if (times && !get('conjMode')) rule.combine = 'or';
    else if (times && get('conjMode')) rule.combine = 'and';
  } else rule.kind = 'block';
  return {name,site,rule,timedata};
}

function matchKey(site) {
  return JSON.stringify([targetList(site.patterns.join(' ')),targetList(site.exceptions.join(' ')),site.matchSubdomains,site.ignoreHash,site.legacyAllowLBWebsite]);
}
function exceptionKey(site) { return JSON.stringify([targetList(site.exceptions.join(' ')),site.matchSubdomains,site.ignoreHash,site.legacyAllowLBWebsite]); }
function patternOverlap(a, b, subdomains) {
  if (a === b || a.startsWith(b) || b.startsWith(a)) return true;
  const root = token => token.split(/[/?#]/,1)[0].replace(/^\*+\./,'').replace(/^www\./,'').split(':',1)[0];
  const x = root(a), y = root(b);
  if (x.includes('*') || y.includes('*')) return true;
  return (subdomains || a.includes('*') || b.includes('*')) && (x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`));
}
function siteName(candidate) {
  const first = candidate.site.patterns[0]?.replace(/^www\./i,'').replace(/^\*+\./,'').split(/[/:?#]/)[0];
  const name = first?.split('.')[0] ?? candidate.name;
  // Preserve user labels on rules. Derive the combined website title from its
  // actual domain, not potentially contradictory names of the numbered sets.
  if (candidate.name.toLowerCase().startsWith(name.toLowerCase()) && !/[a-z]/i.test(candidate.name.charAt(name.length))) return candidate.name.slice(0,name.length);
  return name.charAt(0).toUpperCase() + name.slice(1);
}
// Unlike the user-editable website matcher, this records the scopes that
// the Classic projection actually assigned. Keep it even if a website or
// restriction is subsequently edited or removed in Website settings.
function partitionSnapshot(sites) {
  return sites.map(({id,patterns,exceptions,legacyMatch,matchSubdomains,ignoreHash,legacyAllowLBWebsite}) =>
    ({id,patterns:[...patterns],exceptions:[...exceptions],legacyMatch,matchSubdomains,ignoreHash,legacyAllowLBWebsite}));
}
const previousPartition = old => old?.legacy?.partition ?? old?.sites ?? [];

// A renamed site can retain the deterministic ID of its former scope.
// Reserve all installed IDs before generating identities for new scopes,
// including scopes which will only be associated with a Classic rule.
function siteIdentity(previous) {
  const old = previousConfig(previous), sites = old?.sites ?? [];
  const names = new Map(sites.map(site => [site.id,site.name]));
  const partition = previousPartition(old);
  const previousSites = new Map(partition.filter(site => site.legacyMatch).map(site => [matchKey(site),site]));
  const reserved = new Set([...sites,...partition].map(site => site.id));
  const claimed = new Set();
  return site => {
    const key = matchKey(site), prior = previousSites.get(key);
    let id;
    if (prior && !claimed.has(prior.id)) id = prior.id;
    else {
      id = `legacy-site-${hash(key)}-${hash(key,83492791)}`;
      for (let n = 0; reserved.has(id) || claimed.has(id); n++) id = `legacy-site-${stableUUID(n ? `${key}:${n}` : key)}`;
    }
    claimed.add(id);
    return {id,name:names.get(prior?.id)};
  };
}

// Older format-v1 files did not archive the partition. The original
// matching lists still describe the exact scopes of the saved native
// owners. Group tokens by their participation in those scopes, not by
// mutable Website settings. partitionHints will reject non-disjoint
// intersections (including prefix/wildcard or different-exception overlaps).
function inferredPartition(candidates) {
  const groups = new Map();
  for (const {site,rule} of candidates) {
    const key = exceptionKey(site);
    if (!groups.has(key)) groups.set(key,{site,tokens:new Map()});
    const {tokens} = groups.get(key);
    for (const pattern of targetList(site.patterns.join(' '))) {
      if (!tokens.has(pattern)) tokens.set(pattern,[]);
      tokens.get(pattern).push(rule.legacySet);
    }
  }
  return [...groups.values()].flatMap(({site,tokens}) => {
    const atoms = new Map();
    for (const [pattern,sets] of tokens) {
      const key = sets.join(',');
      if (!atoms.has(key)) atoms.set(key,[]);
      atoms.get(key).push(pattern);
    }
    return [...atoms.values()].map(patterns => ({...site,patterns}));
  });
}

// Retain a previously saved split into exact, disjoint whole websites. A
// changed rule can reuse that split even if the smallest remaining Classic
// scope is now a group. Never seed an overlapping or partially matching
// website, or trust an edited site's custom matcher to justify a conversion.
function partitionHints(candidates, partition, previous, classicTargets, verifySavedScopes = false) {
  const scopes = candidates.map(({site,rule}) => ({site,rule,key:exceptionKey(site),patterns:targetList(site.patterns.join(' '))}));
  const hints = partition.flatMap(site => {
    if (!site?.legacyMatch || !Array.isArray(site.patterns) || !site.patterns.every(pattern => typeof pattern === 'string') ||
      !Array.isArray(site.exceptions) || !site.exceptions.every(pattern => typeof pattern === 'string') ||
      site.regexBlock || site.regexAllow || site.referrers?.length || site.keywords?.length || site.remoteURL) return [];
    const key = exceptionKey(site), patterns = targetList(site.patterns.join(' '));
    if (!patterns.length) return [];
    let used = false;
    for (const scope of scopes) {
      const whole = key === scope.key && patterns.every(pattern => scope.patterns.includes(pattern));
      const remaining = whole ? scope.patterns.filter(pattern => !patterns.includes(pattern)) : scope.patterns;
      if (remaining.some(a => patterns.some(b => patternOverlap(a,b,!verifySavedScopes && (site.matchSubdomains || scope.site.matchSubdomains))))) return [];
      used ||= whole;
    }
    return used ? [{site,id:site.id,key,patterns}] : [];
  });
  const old = previousConfig(previous);
  if (!old) return hints;
  const includes = (scope,hint) => scope.key === hint.key && hint.patterns.every(pattern => scope.patterns.includes(pattern));
  const classicScopes = classicTargets.map(site => ({key:exceptionKey(site),patterns:targetList(site.patterns.join(' '))}));
  return hints.filter(hint => {
    const owners = scopes.filter(scope => includes(scope,hint));
    // Extending a single, otherwise unshared website is an edit of its
    // domain list, not a split. Preserve the whole previous identity if
    // there is no other website or independent rule to keep separate.
    if (!owners.every(scope => scope.patterns.length > hint.patterns.length &&
        hints.filter(item => includes(scope,item)).length === 1 &&
        JSON.stringify(scope.patterns) === JSON.stringify(owners[0].patterns))) return true;
    const owner = owners[0];
    if (classicScopes.some(scope => !includes(scope,owner) && (includes(scope,hint) ||
        includes(owner,scope) && scope.patterns.every(pattern => !hint.patterns.some(item => patternOverlap(pattern,item,hint.site.matchSubdomains)))))) return true;
    const rules = old.rules.filter(rule => rule.members.includes(hint.id));
    return !rules.length || rules.some(rule => rule.members.length !== 1 || !owners.some(scope => scope.rule.id === rule.id));
  });
}

function assignSites(candidates, config, identifySite, reasons, partition, previous, classicTargets, verifySavedScopes) {
  const hints = partitionHints(candidates,partition,previous,classicTargets,verifySavedScopes);
  const identities = new Map();
  const makeSite = (candidate, patterns) => {
    const site = {...candidate.site,patterns};
    const {id,name} = identifySite(site);
    const value = {...site,id,name:name || siteName({...candidate,site})};
    config.sites.push(value);
    identities.set(value.id, {patterns:targetList(patterns.join(' ')),exceptions:exceptionKey(value)});
    return value;
  };
  // Smallest exact scopes first: a superset can then reuse whole sites as a
  // shared rule. Never split a group's scope across overlapping URL patterns.
  // Prefer installed native owners when equally sized scopes compete.
  const installed = new Set(previousConfig(previous)?.rules.map(rule => rule.id));
  for (const candidate of [...candidates].sort((a,b) => a.site.patterns.length - b.site.patterns.length ||
    Number(installed.has(b.rule.id)) - Number(installed.has(a.rule.id)) || a.rule.legacySet - b.rule.legacySet)) {
    const {site,rule} = candidate;
    const patterns = targetList(site.patterns.join(' '));
    const key = exceptionKey(site);
    const matched = [];
    const remaining = new Set(patterns);
    let ambiguous = false;
    for (const existing of config.sites) {
      const identity = identities.get(existing.id);
      if (identity.exceptions === key && identity.patterns.every(pattern => remaining.has(pattern))) {
        matched.push(existing);
        for (const pattern of identity.patterns) remaining.delete(pattern);
      } else if (patterns.some(a => identity.patterns.some(b => patternOverlap(a,b,!verifySavedScopes && (site.matchSubdomains || existing.matchSubdomains))))) {
        ambiguous = true;
        break;
      }
    }
    if (ambiguous) {
      reasons[rule.legacySet] = 'Overlapping or partially matching website groups are ambiguous; original URL scope and accounting are retained.';
      continue;
    }
    for (const hint of hints) {
      if (hint.key !== key || !hint.patterns.every(pattern => remaining.has(pattern))) continue;
      matched.push(makeSite(candidate,site.patterns.filter(token => hint.patterns.includes(targetList(token)[0]))));
      for (const pattern of hint.patterns) remaining.delete(pattern);
    }
    if (remaining.size) matched.push(makeSite(candidate,site.patterns.filter(token => remaining.has(targetList(token)[0]))));
    rule.members = matched.map(item => item.id);
    if (matched.length > 1) rule.shared = true;
    if (matched.some(item => item.basis !== site.basis)) rule.basis = site.basis;
    config.rules.push(rule);
  }
  config.rules.sort((a,b) => a.legacySet - b.legacySet);
  // Derive the everyday site's usage selector from its usage-bearing limits,
  // rather than a delay-only set whose counting flags were irrelevant.
  const requested = new Map(candidates.map(candidate => [candidate.rule.id,candidate.site.basis]));
  for (const site of config.sites) {
    const budgets = config.rules.filter(rule => rule.kind === 'budget' && rule.members.includes(site.id));
    if (budgets.length) {
      const counts = new Map();
      for (const rule of budgets) {
        const value = requested.get(rule.id);
        counts.set(value,(counts.get(value) ?? 0) + 1);
      }
      site.basis = [...counts].sort((a,b) => b[1] - a[1])[0][0];
    }
  }
  for (const rule of config.rules) {
    const value = requested.get(rule.id);
    if (rule.members.some(id => config.sites.find(site => site.id === id).basis !== value)) rule.basis = value;
    else delete rule.basis;
  }
}

// Reserve every exact scope (including sites associated with Classic-only
// rules) before assigning a former member's identity to a renamed scope.
function claimFallbackSites(config, previous, members) {
  const old = previousConfig(previous);
  if (!old) return;
  const partition = previousPartition(old);
  const exact = new Set(partition.filter(site => site.legacyMatch).map(matchKey));
  const claimed = new Set(config.sites.map(site => site.id));
  const previousRules = new Map(old.rules.map(rule => [rule.id,rule]));
  const authoredMembers = new Map();
  const priorOptions = old.legacy?.options ?? {};
  for (const rule of old.rules) {
    // Website-authored memberships can also belong to a migrated shared
    // rule. An unrelated Classic set must not move their website identity.
    const n = rule.legacySet;
    const targets = new Set(targetList(priorOptions[`sites${n}`]));
    const exceptions = exceptionKey({
      exceptions:[...targets].filter(token => token.startsWith('+')).map(token => token.slice(1)),
      matchSubdomains:priorOptions.matchSubdomains,ignoreHash:priorOptions[`ignoreHash${n}`],legacyAllowLBWebsite:priorOptions.allowLBWebsite,
    });
    for (const id of rule.members) {
      const site = partition.find(item => item.id === id);
      if (n && site?.legacyMatch && exceptionKey(site) === exceptions && targetList(site.patterns.join(' ')).every(pattern => targets.has(pattern))) continue;
      if (!authoredMembers.has(id)) authoredMembers.set(id,[]);
      authoredMembers.get(id).push(rule.id);
    }
  }
  for (const site of config.sites) {
    if (exact.has(matchKey(site))) continue;
    const rule = config.rules.find(rule => {
      const prior = previousRules.get(rule.id)?.members;
      return rule.members.length === 1 && rule.members[0] === site.id && prior?.length === 1 &&
        !claimed.has(prior[0]) && !authoredMembers.get(prior[0])?.some(id => id !== rule.id);
    });
    if (!rule) continue;
    const prior = old.sites.find(item => item.id === previousRules.get(rule.id).members[0]);
    if (!prior) continue;
    const former = site.id;
    site.id = prior.id;
    site.name = prior.name;
    claimed.add(site.id);
    for (const rule of config.rules) rule.members = rule.members.map(id => id === former ? site.id : id);
    for (const [set,ids] of Object.entries(members)) members[set] = ids.map(id => id === former ? site.id : id);
  }
}

// Extract the scope independently of the policy. Advanced scopes may have a
// website association even when the advanced editor preserves their settings.
function legacySite(options,set) {
  const get = key => options[`${key}${set}`];
  const tokens = get('sites').trim().split(/\s+/).filter(token => token && !token.startsWith('#'));
  if (tokens.some(token => /^[>~]/.test(token) || token === 'FILE' || token === '+FILE' || token.includes('://')) ||
      ['regexpBlock','regexpAllow','regexpKeyword','sitesURL'].some(get)) return null;
  const compiled = getRegExpSites(get('sites'),options.matchSubdomains);
  if (DERIVED.some((key,index) => get(key) !== compiled[['block','allow','refer','keyword'][index]])) return null;
  const site = {patterns:[...new Set(tokens.filter(token => !token.startsWith('+')))],
    exceptions:[...new Set(tokens.filter(token => token.startsWith('+')).map(token => token.slice(1)))],
    basis:basis(options,set),legacyMatch:true,matchSubdomains:options.matchSubdomains,ignoreHash:get('ignoreHash'),legacyAllowLBWebsite:options.allowLBWebsite};
  return targetErrors(site).length ? null : site;
}

// Give advanced restrictions a discoverable place on the website screen.
// Only exact, whole-site scopes get an association; ambiguous targets remain
// in the advanced editor.
function associateLegacySets(options, config, legacySets, {create=false,identifySite}={}) {
  const members = {};
  for (const set of legacySets) {
    const site = legacySite(options,set);
    if (!site) continue;
    const remaining = new Set(targetList(site.patterns.join(' ')));
    const matching = [];
    let ambiguous = false;
    for (const existing of config.sites) {
      if (!existing.legacyMatch || existing.regexBlock || existing.regexAllow || existing.referrers?.length || existing.keywords?.length || existing.remoteURL) continue;
      const patterns = targetList(existing.patterns.join(' '));
      if (exceptionKey(site) === exceptionKey(existing) && patterns.every(pattern => remaining.has(pattern))) {
        matching.push(existing.id);
        for (const pattern of patterns) remaining.delete(pattern);
      } else if ([...remaining].some(a => patterns.some(b => patternOverlap(a,b,site.matchSubdomains || existing.matchSubdomains)))) ambiguous = true;
    }
    if (!remaining.size) members[set] = matching;
    else if (create && !matching.length && !ambiguous) {
      const {id,name} = identifySite(site);
      config.sites.push({...site,id,name:name ?? siteName({site,name:options[`setName${set}`]})});
      members[set] = [id];
    } else if (matching.length) members[set] = matching;
  }
  return members;
}

// A surviving website can be associated solely with an advanced restriction
// after its original native owner was deleted. Recover that archived scope
// for association without letting the tombstone compete with live rules.
function recoverAssociatedSites(options,config,legacySets,old,classic,identifySite) {
  if (!old) return;
  const surviving=new Set(old.sites.map(site=>site.id));
  const scopeById=new Map(previousPartition(old).map(site=>[site.id,site]));
  for (const set of legacySets) {
    const prior=classic.get(options[`timerId${set}`].toLowerCase()), target=legacySite(options,set);
    if (!prior || !target) continue;
    const patterns=targetList(target.patterns.join(' ')), key=exceptionKey(target);
    for (const id of old.legacy.members?.[prior] ?? []) {
      const scope=scopeById.get(id);
      if (!surviving.has(id) || !scope || !scope.legacyMatch || exceptionKey(scope)!==key ||
          !targetList(scope.patterns.join(' ')).every(pattern=>patterns.includes(pattern))) continue;
      if (config.sites.some(site=>site.id===id || site.patterns.some(a=>
        scope.patterns.some(b=>patternOverlap(a,b,scope.matchSubdomains || site.matchSubdomains))))) continue;
      const site={...target,patterns:[...scope.patterns]};
      const identity=identifySite(site);
      config.sites.push({...site,id:identity.id,name:identity.name ?? siteName({site,name:options[`setName${set}`]})});
    }
  }
}

function initialConfig() {
  return {sites:[],rules:[],protection:{enabled:false,windows:[],surfaces:[]}};
}
function initialRolloverSeed(rule, options, now) {
  const shift=(Number(options.clockOffset)||0)*60;
  const period=rule.period*60, start=getTimePeriodStart(Math.floor(now/1000)+shift,period,(rule.offset||0)/60);
  return {spent:0,carry:rule.amount,trackedCarry:rule.amount,rolloverEnd:(start+period-shift)*1000,balance:rule.amount*2};
}

/** A pure, retryable projection. Only profile migration supplies usage seeds. */
export function migrateLegacy(input, {source='profile',now=Date.now(),previous}={}) {
  return projectLegacy(input,{source,now,previous});
}

function projectLegacy(input, {source,now,previous,restored,missingPasswords,owners}, savedNativeSets, partition, savedConvertedSets = savedNativeSets) {
  if (source === 'options' || source === 'import') source = 'options-only';
  if (!['profile','options-only','classic-sync','normalized'].includes(source) || !Number.isFinite(now)) error('Invalid migration source or time.');
  const notices = [];
  const options = normalizeLegacy(input,source,previous,notices,missingPasswords);
  const verifySavedScopes = source === 'normalized' && restored !== undefined;
  const config = initialConfig();
  const reasons = {}, candidates = [], meaningful = [], inferred = [], deleted = [];
  const authoredMembers = {}, authoredOwners = {};
  const physical = source === 'profile' ? {...options,oret:input.oret} : null;
  // Already installed website rules keep their projection across unrelated
  // Classic saves. Their archive supplies the original delay policy to the
  // native evaluator, without replacing any website-authored values.
  const old = previousConfig(previous), grandfathered = new Map(), classic = new Map(), tombstones = new Set();
  let present, unchangedGeneral;
  if (source === 'profile' && old?.legacy?.options) {
    owners = old.legacy.owners;
    unchangedGeneral = NATIVE_GENERAL.every(key => options[key] === (old.legacy.options[key] ?? GENERAL_OPTIONS[key].def));
    for (const rule of old.rules) {
      if (!rule.legacySet) continue;
      const policy = earlierDelayPolicy(old.legacy.options,rule.legacySet);
      if (policy !== null) grandfathered.set(rule.id,policy);
    }
    for (const set of old.legacy.sets ?? []) classic.set(old.legacy.options[`timerId${set}`].toLowerCase(),set);
    present = new Set(old.rules.map(rule=>rule.id));
    for (const set of old.legacy.converted ?? []) {
      const id=legacyRuleId(old.legacy.options[`timerId${set}`]);
      if (!present.has(id)) tombstones.add(id);
    }
  }
  const count = Number(options.numSets || 0);
  for (let set = 1; set <= count; set++) {
    const data = getTimedata(input,set,now,options,source);
    const timer = options[`timerId${set}`].toLowerCase();
    if (data) physical[`timedata${set}`] = data;
    // Deleted website restrictions must not participate in scope partitioning
    // on subsequent advanced saves, even if their Classic fields change.
    const id = legacyRuleId(timer);
    if (tombstones.has(id)) { deleted.push(set); continue; }
    const owner = owners?.[timer];
    if (owner) {
      meaningful.push(set);
      authoredMembers[set] = [owner];
      authoredOwners[timer] = owner;
      reasons[set] = ADVANCED_REASON;
      continue;
    }
    const oldPolicy = grandfathered.get(id), installed = present?.has(id);
    const previousDelay = savedConvertedSets?.has(set) || oldPolicy !== undefined && oldPolicy === earlierDelayPolicy(options,set);
    // Editing shared runtime preferences in Website settings does not
    // transfer its existing restrictions back to Advanced.
    const nativeGeneral = verifySavedScopes && savedConvertedSets?.has(set) || installed && unchangedGeneral;
    const candidate = projection(options,set,data,now,{previousDelays:previousDelay,installed,nativeGeneral});
    if (candidate.empty) continue;
    meaningful.push(set);
    if (savedConvertedSets?.has(set) && !candidate.reason) inferred.push(candidate);
    if (candidate.reason) reasons[set] = candidate.reason;
    else if (savedNativeSets && !savedNativeSets.has(set)) reasons[set] = ADVANCED_REASON;
    // An existing advanced slot must not displace a website-editor rule
    // merely because its number changed or a temporary lockdown expired.
    // Review its representation after an actual set edit.
    else if (classic.has(timer) && [...Object.keys(PER_SET_OPTIONS),...DERIVED].every(key =>
      JSON.stringify(options[`${key}${set}`] ?? PER_SET_OPTIONS[key]?.def) ===
      JSON.stringify(old.legacy.options[`${key}${classic.get(timer)}`] ?? PER_SET_OPTIONS[key]?.def)) &&
      !projection(old.legacy.options,classic.get(timer),null,now).reason)
      reasons[set] = 'Existing Classic set retained in advanced options; edit its settings to review its representation.';
    else candidates.push(candidate);
  }
  const identifySite = siteIdentity(previous);
  const inferredScopes = savedNativeSets && !partition ? inferredPartition(inferred) : null;
  // An orphan partition entry created solely by a deleted converted rule
  // cannot force a surviving site's expansion to split into new websites.
  // Keep real authored sites (even customized ones) and live shared scopes.
  const deletedScopes = source === 'profile' && old ? (old.legacy?.converted ?? []).filter(set =>
    tombstones.has(legacyRuleId(old.legacy.options[`timerId${set}`]))).map(set=>legacySite(old.legacy.options,set)).filter(Boolean) : [];
  const previousHints = source === 'profile' ? previousPartition(old).filter(site => old?.sites.some(item=>item.id===site.id) ||
    !deletedScopes.some(scope=>exceptionKey(scope)===exceptionKey(site) &&
      targetList(site.patterns.join(' ')).every(pattern=>targetList(scope.patterns.join(' ')).includes(pattern)))) : [];
  // Global subdomain matching can be enabled after these exact Classic
  // scopes became Website-owned. Check their partition for intrinsic
  // overlaps, independently of that later expansion.
  assignSites(candidates,config,identifySite,reasons,
    partition ?? inferredScopes ?? previousHints,
    source === 'profile' ? previous : undefined,
    Object.keys(reasons).filter(set => !own(authoredMembers,set)).map(set => legacySite(options,set)).filter(Boolean),
    verifySavedScopes);
  // A deleted native group can have left behind an independent website
  // that no surviving native rule covers. Recover its disjoint archived
  // scope for pre-partition restores without giving the deleted rule an
  // opportunity to compete with active owners.
  if (inferredScopes) for (const {site,patterns,key} of partitionHints(inferred,inferredScopes)) {
    if (config.sites.some(existing => targetList(existing.patterns.join(' ')).some(a =>
      patterns.some(b => patternOverlap(a,b,site.matchSubdomains || existing.matchSubdomains))))) continue;
    // A saved Classic singleton may have established an independent site
    // before the deleted native group was added. Verify its original scope
    // against the saved site's identity or matcher before subdividing that
    // orphan group; a stray membership is not evidence of a split.
    const scopes = meaningful.flatMap(set => {
      if (savedConvertedSets.has(set) || own(authoredMembers,set) || !Array.isArray(restored?.legacy.sets) || !restored.legacy.sets.includes(set)) return [];
      const members = restored.legacy.members?.[set];
      if (!Array.isArray(members) || members.length !== 1) return [];
      const target = legacySite(options,set), saved = restored.sites.find(item => item.id === members[0]);
      if (!target || !saved || exceptionKey(target) !== key) return [];
      const targets = targetList(target.patterns.join(' '));
      if (!targets.every(pattern => patterns.includes(pattern))) return [];
      const actual = targetList(saved.patterns.join(' '));
      // Do not use a former deterministic identity to override evidence
      // that this website still covers another part of the orphan group.
      if (patterns.some(pattern => !targets.includes(pattern) &&
          actual.some(item => patternOverlap(item,pattern,saved.matchSubdomains || site.matchSubdomains)))) return [];
      if (saved.id !== siteIdentity()(target).id &&
          (!saved.legacyMatch || exceptionKey(saved) !== key || !targets.every(pattern => actual.includes(pattern)) ||
           saved.regexBlock || saved.regexAllow || saved.referrers?.length || saved.keywords?.length || saved.remoteURL)) return [];
      return [{site:target,rule:{legacySet:set}}];
    });
    const parts = scopes.length ? inferredPartition([{site,rule:{legacySet:0}},...scopes]) : [site];
    for (const part of parts) {
      const {id,name} = identifySite(part);
      config.sites.push({...part,id,name:name ?? siteName({site:part,name:''})});
    }
  }
  const converted = [...config.rules.map(rule => rule.legacySet),...deleted].sort((a,b)=>a-b);
  const legacySets = meaningful.filter(set => !converted.includes(set));
  const inferredSets = legacySets.filter(set => !own(authoredMembers,set));
  recoverAssociatedSites(options,config,inferredSets,old,classic,identifySite);
  const members = associateLegacySets(options,config,inferredSets,{create:true,identifySite});
  claimFallbackSites(config,previous,members);
  Object.assign(members,authoredMembers);
  config.legacy = {options,sets:legacySets,converted,order: config.rules.map(rule => rule.id),reasons,members,partition:partitionSnapshot(config.sites),
    ...(Object.keys(authoredOwners).length ? {owners:authoredOwners} : {})};
  for (const set of legacySets) {
    const name = options[`setName${set}`];
    notices.push(`Block set ${set} (${name.trim() ? name : `Block Set ${set}`}): ${reasons[set]}`);
  }
  if (options.apt) notices.push('Settings blackout periods retained. Edit them in Protection → Advanced access.');
  if (options.oa && options.oa !== '0') notices.push('Classic access challenge retained. Editing locks still apply.');
  let seeds={};
  if (source === 'profile') {
    const effective=compileInstalledRules(config);
    seeds=installedUsageSeeds(effective,physical,now);
    for (const rule of effective.rules) if (!seeds[rule.id] && rule.kind==='budget' && rule.rollover)
      seeds[rule.id]=initialRolloverSeed(rule,options,now);
    if (Object.keys(seeds).length) notices.push('Usage and timer IDs retained. Classic totals lack timestamps for rolling limits.');
  } else if (count) notices.push('Options-only import: no usage history. Matching counters retain their current values.');
  validateConfig(config);
  return {config,seeds,notices,legacySets};
}

// Schema 1 sometimes projected the merged administrator options as if they
// were authored. Only scrub fields with evidence of a copy, and remove the
// copied inputs from both the Classic archive and its Website projection.
export function sanitizeSchemaOne(config,managed,now) {
  const legacy=config.legacy,original=legacy?.options;
  if(!original) return config;
  const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const copied=new Set(Object.entries(managed).filter(([key,value])=>own(original,key) && equal(original[key],value)).map(([key])=>key));
  if(!copied.size) return config;
  const options={...original}, count=Number(original.numSets || 0);
  const changedSets=new Set(), changedSelectors=new Set();
  for(const key of copied) {
    const set=Number(/\d+$/.exec(key)?.[0]);
    if(set) changedSets.add(set);
    delete options[key];
  }
  for(let set=1;set<=count;set++) {
    const hosted=copied.has(`sitesURL${set}`) && original[`sitesURL${set}`];
    if(hosted) delete options[`sites${set}`];
    const sources=hosted || ['sites','regexpBlock','regexpAllow','regexpKeyword','blockRE','allowRE','referRE','keywordRE'].some(field=>copied.has(field+set));
    if(sources) changedSelectors.add(set);
    if(sources || copied.has('matchSubdomains')) {
      const compiled=getRegExpSites(original[`sites${set}`],original.matchSubdomains);
      for(const [i,field] of DERIVED.entries()) if(hosted || equal(original[field+set],compiled[['block','allow','refer','keyword'][i]]))
        delete options[field+set];
    }
  }
  if(copied.has('numSets')) {
    let authoredCount=Number(GENERAL_OPTIONS.numSets.def);
    for(const [key,value] of Object.entries(options)) {
      const match=/^(.*?)(\d+)$/.exec(key), field=match?.[1],def=PER_SET_OPTIONS[field];
      if(def && field!=='timerId' && !equal(value,def.def)) authoredCount=Math.max(authoredCount,+match[2]);
    }
    for(const rule of config.rules) if(rule.legacySet && !changedSets.has(rule.legacySet)) authoredCount=Math.max(authoredCount,rule.legacySet);
    options.numSets=String(authoredCount);
  }
  const active=new Set(config.rules.flatMap(rule=>rule.legacySet?[rule.legacySet]:[]));
  const converted=new Set(legacy.converted);
  // History intentionally omitted passwords. Read it as an installed
  // archive, not as a new import that must present those credentials.
  const old=projectLegacy(original,{source:'profile',now},active,legacy.partition,converted).config;
  const next=projectLegacy(options,{source:'profile',now},active,legacy.partition,converted).config;
  const generalChanges=['clockOffset','matchSubdomains','allowLBWebsite','allFocused','useDocFocus','processActiveTabs','ignoreJumpSecs','warnSecs','warnImmediate']
    .some(key=>copied.has(key));
  const oldSites=new Map(old.sites.map(site=>[matchKey(site),site]));
  const scopes=new Map((legacy.partition ?? old.sites).map(site=>[site.id,site]));
  const selectors=new Map([...changedSelectors].map(set=>[set,legacySite(original,set)]));
  const membership=new Map();
  for(const [set,ids] of [...Object.entries(legacy.members),...config.rules.filter(rule=>rule.legacySet).map(rule=>[rule.legacySet,rule.members])])
    for(const id of ids) {
      if(!membership.has(id)) membership.set(id,new Set());
      membership.get(id).add(Number(set));
    }
  const cleanScopes=new Map();
  for(const set of new Set([...legacy.sets,...legacy.converted])) if(set<=Number(next.legacy.options.numSets))
    cleanScopes.set(set,legacySite(next.legacy.options,set));
  function sanitizeSite(site,scope) {
    if(!scope?.legacyMatch) return site;
    const baseline=oldSites.get(matchKey(scope));
    const owners=new Set(membership.get(site.id));
    // The archived partition also includes converted rules since deleted
    // from History; a copied scope must not survive as an orphan.
    for(const [set,selector] of selectors) if(selector && exceptionKey(scope)===exceptionKey(selector) &&
      scope.patterns.every(pattern=>targetList(selector.patterns.join(' ')).includes(targetList(pattern)[0]))) owners.add(set);
    if(!owners.size) return site;
    const cleaned=[...owners].flatMap(set=>cleanScopes.get(set) ?? []);
    const sources=[...owners].flatMap(set=>selectors.get(set) ?? []);
    const patternSet=(sites,field)=>new Set(sites.flatMap(s=>targetList(s[field].join(' '))));
    const fixed={...site};
    for(const field of ['patterns','exceptions']) {
      const tainted=patternSet(sources,field),independent=patternSet(cleaned,field);
      fixed[field]=site[field].filter(pattern=>!tainted.has(targetList(pattern)[0]) || independent.has(targetList(pattern)[0]));
    }
    if(!fixed.patterns.length && !site.regexBlock && !site.remoteURL) return null;
    if(baseline) {
      for(const [field,option] of [['matchSubdomains','matchSubdomains'],['legacyAllowLBWebsite','allowLBWebsite']])
        if(copied.has(option) && fixed[field]===baseline[field]) fixed[field]=next.legacy.options[option];
      const matching=next.sites.find(candidate=>targetList(candidate.patterns.join(' ')).some(pattern=>fixed.patterns.some(p=>targetList(p)[0]===pattern)));
      // Schema 1 stamped the then-effective warning on projected sites.
      // Remove only a value that matches that projection when sanitizing it.
      if((copied.has('warnSecs') || copied.has('warnImmediate')) && fixed.warningSeconds>0 &&
          fixed.warningSeconds<=86400 && fixed.warningSeconds===Number(original.warnSecs) &&
          old.rules.some(rule=>rule.members.includes(baseline.id) &&
            (!original.warnImmediate || original[`activeBlock${rule.legacySet}`]))) delete fixed.warningSeconds;
      if(matching) {
        if(fixed.basis===baseline.basis && [...owners].some(set=>copied.has(`countFocus${set}`) || copied.has(`countAudio${set}`)))
          fixed.basis=matching.basis;
        if(fixed.ignoreHash===baseline.ignoreHash && [...owners].some(set=>copied.has(`ignoreHash${set}`))) fixed.ignoreHash=matching.ignoreHash;
      }
      if(fixed.name===baseline.name && (fixed.patterns[0]!==site.patterns[0] || [...owners].some(set=>copied.has(`setName${set}`))))
        fixed.name=matching?.name ?? siteName({site:fixed,name:'Website'});
    }
    return fixed;
  }
  const sites=config.sites.flatMap(site=>sanitizeSite(site,scopes.get(site.id)) ?? []);
  const siteIDs=new Set(sites.map(site=>site.id));
  const rules=config.rules.flatMap(rule=>{
    const members=rule.members.filter(id=>siteIDs.has(id));
    if(!members.length) return [];
    const set=rule.legacySet;
    if(!set || !changedSets.has(set) && !generalChanges && set<=Number(next.legacy.options.numSets))
      return [members.length===rule.members.length?rule:{...rule,members}];
    const before=old.rules.find(item=>item.legacySet===set);
    const after=next.rules.find(item=>item.legacySet===set);
    if(!after) return [];
    const fixed={...rule,members};
    if(before) for(const key of new Set([...Object.keys(before),...Object.keys(after)])) {
      if(['members','shared','id','timer','legacySet'].includes(key)) continue;
      if(equal(rule[key],before[key])) {
        if(own(after,key)) fixed[key]=after[key]; else delete fixed[key];
      }
    }
    fixed.id=after.id;
    fixed.timer={...rule.timer,id:after.timer.id};
    for(const [field,value] of Object.entries(after.timer)) if(equal(rule.timer[field],before?.timer[field])) fixed.timer[field]=value;
    return [fixed];
  });
  const partition=partitionSnapshot((legacy.partition ?? old.legacy.partition).flatMap(scope=>sanitizeSite(scope,scope) ?? []));
  const installed=new Set(rules.flatMap(rule=>rule.legacySet?[rule.legacySet]:[]));
  const deleted=legacy.converted.filter(set=>!active.has(set) && set<=Number(next.legacy.options.numSets));
  const finalConverted=[...new Set([...installed,...deleted])].sort((a,b)=>a-b);
  const sets=[...new Set([...next.legacy.sets,...next.legacy.converted])].filter(set=>!finalConverted.includes(set)).sort((a,b)=>a-b);
  const reasons=Object.fromEntries(sets.map(set=>[set,!changedSets.has(set) && legacy.reasons[set] ||
    next.legacy.reasons[set] || 'This restriction is edited through advanced options.']));
  const members=associateLegacySets(next.legacy.options,{sites:partition.filter(site=>siteIDs.has(site.id))},sets);
  return {...config,sites,rules,legacy:{options:next.legacy.options,sets,converted:finalConverted,
    order:rules.filter(rule=>rule.legacySet).map(rule=>rule.id),reasons,members,partition}};
}

function readTextOptions(text) {
  const options = {};
  for (const line of text.split(/\r?\n|\r/)) {
    if (!line.trim()) continue;
    const match = /^(\w+)=(.*)$/.exec(line);
    if (!match) error('Invalid legacy settings line.');
    const [,key,value] = match;
    const definition = optionDefinition(key);
    if (!definition || own(options,key)) error('Unknown or duplicate legacy settings field.');
    if (definition.type === 'runtime' || timeKey(key)) continue;
    if (definition.type === 'boolean') {
      if (value !== 'true' && value !== 'false') error(`Invalid boolean in ${key}.`);
      options[key] = value === 'true';
    } else if (definition.type === 'number') {
      if (!/^\d+$/.test(value)) error(`Invalid number in ${key}.`);
      options[key] = Number(value);
    } else options[key] = value;
  }
  return options;
}

const SITE_KEYS = 'id name patterns exceptions basis privacy tabScope blockAction redirectUrl blockPassword customMsg reloadSecs addHistory filter filterCustom filterIntensity mute warningSeconds regexBlock regexAllow regexKeyword keywords keywordMode keywordScope referrers referrerMode remoteURL remoteSnapshotURL remotePatterns remoteExceptions remoteKeywords remoteReferrers legacyMatch matchSubdomains ignoreHash legacyAllowLBWebsite';
const RULE_KEYS = 'id name kind members enabled schedule shared basis amount period method offset rollover earn away awayBasis minBreak recoveryStart grants seconds interval waitSeconds resetAfterSeconds autoStart requireFocus autoContinue combine allowOverride allowOverLock allowPassword lockWhileBlocked timer legacySet legacyPeriod legacyEntry';
const validKeys = (value, allowed) => record(value) && Object.keys(value).every(key => allowed.split(' ').includes(key));
const safeID = value => typeof value === 'string' && value !== 'prototype' && !own(Object.prototype,value) && /^[A-Za-z0-9_.:-]{1,256}$/.test(value);
const validWindow = window => validKeys(window,'days start end') && Array.isArray(window.days);

function validatePartition(partition) {
  const ids = new Set();
  if (!Array.isArray(partition) || partition.some(site => {
    if (!validKeys(site,'id patterns exceptions legacyMatch matchSubdomains ignoreHash legacyAllowLBWebsite') ||
        !safeID(site.id) || ids.has(site.id) || site.legacyMatch !== true ||
        ['matchSubdomains','ignoreHash','legacyAllowLBWebsite'].some(key => typeof site[key] !== 'boolean') ||
        targetErrors(site).length) return true;
    ids.add(site.id);
    return false;
  })) error('Invalid archived website partition.');
}

// An explicit Website association belongs to an Advanced timer, never a
// native owner or a converted tombstone. The numbered member is only its
// display index; changing or reordering the timer slot cannot reassign it.
function validateOwners({owners,options,sets,converted,members}) {
  if (owners === undefined) return;
  if (!record(owners) || !Array.isArray(sets) || !record(members)) error('Invalid advanced website association.');
  const count = Number(options.numSets);
  if (!Number.isInteger(count) || count < 1 || count > MAX_SETS) error('Invalid advanced website association.');
  const slots = new Map();
  for (const set of sets) {
    if (!Number.isInteger(set) || set < 1 || set > count || converted.includes(set)) continue;
    const timer = options[`timerId${set}`];
    if (typeof timer === 'string') slots.set(timer.toLowerCase(),set);
  }
  for (const [timer,id] of Object.entries(owners)) {
    const set = slots.get(timer), ids = members[set];
    if (!UUID.test(timer) || !set || !safeID(id) || !Array.isArray(ids) || ids.length !== 1 || ids[0] !== id)
      error('Invalid advanced website association.');
  }
}

function validateArchive(legacy, rules) {
  if (!validKeys(legacy,'options sets converted order reasons members partition owners') || !record(legacy.options) ||
    !Array.isArray(legacy.sets) || !Array.isArray(legacy.converted) || !Array.isArray(legacy.order) ||
    !record(legacy.reasons) || !record(legacy.members)) error('Invalid legacy compatibility metadata.');
  const {options,sets,converted,order,reasons,members} = legacy;
  if (legacy.partition !== undefined) validatePartition(legacy.partition);
  const count = Number(options.numSets || 0);
  if (!Number.isInteger(count) || count < 0 || count > MAX_SETS ||
    (!count && !generalOnly(options))) error('Invalid legacy block set count.');
  for (const [key,value] of Object.entries(options)) {
    const definition = optionDefinition(key);
    if (!definition || definition.type === 'runtime' || timeKey(key)) error('Invalid legacy archived setting.');
    optionValue(value,key,definition,'normalized');
  }
  if (count) {
    const ids = new Set();
    for (let set = 1; set <= count; set++) {
      const id = options[`timerId${set}`];
      if (!UUID.test(id ?? '') || ids.has(id.toLowerCase())) error('Invalid archived timer identity.');
      ids.add(id.toLowerCase());
      for (const key of [...Object.keys(PER_SET_OPTIONS),...DERIVED]) if (key !== 'passwordSetSpec' && !own(options,`${key}${set}`)) error('Incomplete legacy archive.');
    }
  }
  validateLegacyOptions(options, true);
  const all = [...sets,...converted];
  if (new Set(all).size !== all.length || all.some(set => !Number.isInteger(set) || set < 1 || set > count) ||
    order.some(id => !safeID(id)) || new Set(order).size !== order.length ||
    Object.entries(reasons).some(([set,reason]) => !sets.includes(Number(set)) || typeof reason !== 'string') ||
    Object.entries(members).some(([set,ids]) => !sets.includes(Number(set)) || !Array.isArray(ids) || ids.some(id => !safeID(id)))) error('Invalid legacy compatibility identities.');
  validateOwners(legacy);
  const seen = new Set();
  for (const rule of rules) if (own(rule,'legacySet')) {
    const set = rule.legacySet, timer = options[`timerId${set}`];
    if (!converted.includes(set) || seen.has(set) || rule.id !== `legacy-rule-${timer?.toLowerCase()}` ||
      rule.timer?.id.toLowerCase() !== timer?.toLowerCase()) error('Invalid migrated rule identity.');
    seen.add(set);
  }
}

/** Validate a complete settings candidate without reading or writing storage. */
export function validateConfig(config, options) {
  return checkConfig(config,options);
}

// Only an interactive comparison may defer credentials absent from the backup.
// The completed candidate must pass normal validation before import approval.
function checkConfig(config, {allowUnreachable=false,effectiveLegacyOptions=cfg=>cfg.legacy?.options}={}, missingPasswords) {
  if (!validKeys(config,'sites rules protection legacy general') || !Array.isArray(config.sites) || !Array.isArray(config.rules) || !record(config.protection) ||
    config.sites.some(site => !record(site)) || config.rules.some(rule => !record(rule))) error('Invalid website settings structure.');
  const protection = config.protection;
  if (!validKeys(protection,'enabled windows surfaces accessMode accessPassword') || typeof protection.enabled !== 'boolean' || !Array.isArray(protection.windows) || !Array.isArray(protection.surfaces) ||
    protection.surfaces.some(surface => !own(SURFACES,surface)) || new Set(protection.surfaces).size !== protection.surfaces.length ||
    protection.windows.some(window => !validWindow(window)) ||
    own(protection,'accessPassword') && !isPasswordVerifier(protection.accessPassword)) error('Invalid protection settings.');
  if (config.general !== undefined) {
    const general = config.general;
    if (!validKeys(general,'timerBadge timerMaxHours') ||
      own(general,'timerBadge') && typeof general.timerBadge !== 'boolean' ||
      own(general,'timerMaxHours') && !(general.timerMaxHours === '' || ['number','string'].includes(typeof general.timerMaxHours) && /^(0|[1-9]\d*)$/.test(String(general.timerMaxHours)) && Number.isSafeInteger(Number(general.timerMaxHours)))) error('Invalid general settings.');
  }
  const timerIds = new Set();
  for (const site of config.sites) {
    if (!validKeys(site,SITE_KEYS) || !safeID(site.id)) error('Invalid website fields or identity.');
    for (const key of ['legacyMatch','matchSubdomains','ignoreHash','legacyAllowLBWebsite']) {
      if (own(site,key) && typeof site[key] !== 'boolean') error('Invalid legacy matching setting.');
    }
  }
  for (const rule of config.rules) {
    if (!validKeys(rule,RULE_KEYS) || !safeID(rule.id) || !Array.isArray(rule.schedule) ||
      rule.schedule.some(window => !validWindow(window)) ||
      rule.grants !== undefined && (!Array.isArray(rule.grants) || rule.grants.some(grant => !validKeys(grant,'days amount time') || !Array.isArray(grant.days))) ||
      ['shared','rollover','legacyPeriod','legacyEntry'].some(key => own(rule,key) && typeof rule[key] !== 'boolean') || rule.legacyEntry && !own(rule,'legacySet')) error('Invalid restriction fields or identity.');
    if (own(rule,'basis') && !['open','focused','audio','focused-audio'].includes(rule.basis)) error('Invalid usage basis exception.');
    if (rule.timer !== undefined) {
      const timer = rule.timer;
      if (!validKeys(timer,'id visible label size anchor offsetX offsetY badge') || !safeID(timer.id) || timerIds.has(timer.id.toLowerCase()) ||
        typeof timer.visible !== 'boolean' || typeof timer.label !== 'boolean' || typeof timer.size !== 'string' || !/^[0-3]$/.test(timer.size) || typeof timer.anchor !== 'string' || !/^[0-8]$/.test(timer.anchor) ||
        !['offsetX','offsetY'].every(key => typeof timer[key] === 'string' && timer[key].trim() !== '' && Number.isFinite(Number(timer[key])) && Math.abs(Number(timer[key])) <= 1000000) ||
        timer.badge !== undefined && typeof timer.badge !== 'boolean') error('Invalid or duplicate timer settings.');
      timerIds.add(timer.id.toLowerCase());
    }
  }
  if (config.legacy !== undefined) {
    validateArchive(config.legacy,config.rules);
  }
  else if (config.rules.some(rule => own(rule,'legacySet'))) error('Migrated rules require legacy identity metadata.');
  const access = !allowUnreachable && protection.enabled && protection.surfaces.includes('protection')
    ? {config,legacyOptions:effectiveLegacyOptions(config),missingPasswords} : {missingPasswords};
  let problems;
  try { problems = [...protectionErrors(protection,access),...validateRules(config,missingPasswords)]; }
  catch { error('Invalid rule, website or schedule structure.'); }
  if (problems.length) error(problems.join('\n'));
  return config;
}

function restoreAccess(config, previous) {
  const old = previousConfig(previous);
  if (!old) return;
  if (config.protection?.accessMode === 'password' && !own(config.protection,'accessPassword') && old.protection?.accessMode === 'password' && old.protection.accessPassword !== undefined) config.protection.accessPassword = old.protection.accessPassword;
  for (const site of config.sites ?? []) if (!own(site,'blockPassword')) {
    const existing = old.sites?.find(item => item.id === site.id);
    if (existing?.blockPassword !== undefined) site.blockPassword = existing.blockPassword;
  }
}

// Format-v1 files written before the partition was stored carry original
// Classic scopes and stable website IDs separately. Rebuild that partition
// from the archive, then bind the scopes to the file's own surviving sites.
// Do not use local-profile identities or mutable native rule memberships
// as evidence of an original match.
function restoredPartition(projected, imported) {
  const scopes = projected.legacy.partition, sites = imported.sites;
  const assigned = new Map(), claimed = new Set();
  const bindUnique = candidates => {
    const proposals = new Map(), counts = new Map();
    for (const scope of scopes) {
      if (assigned.has(scope.id)) continue;
      const ids = [...new Set(candidates(scope))].filter(id => !claimed.has(id));
      if (ids.length !== 1) continue;
      proposals.set(scope.id,ids[0]);
      counts.set(ids[0],(counts.get(ids[0]) ?? 0) + 1);
    }
    for (const [scope,id] of proposals) if (counts.get(id) === 1) {
      assigned.set(scope,id);
      claimed.add(id);
    }
  };
  const matchers = sites.filter(site => site.legacyMatch && !site.regexBlock && !site.regexAllow &&
    !site.referrers?.length && !site.keywords?.length && !site.remoteURL);
  const contains = (site,scope) => exceptionKey(site) === exceptionKey(scope) &&
    targetList(scope.patterns.join(' ')).every(pattern => targetList(site.patterns.join(' ')).includes(pattern));
  // Use a saved membership to break ties only when the site's matcher
  // or deterministic ID corroborates the original whole-site scope.
  bindUnique(scope => Object.entries(projected.legacy.members).flatMap(([set,ids]) => {
    const saved = imported.legacy.members?.[set];
    if (!Array.isArray(imported.legacy.sets) || !imported.legacy.sets.includes(Number(set)) ||
        ids.length !== 1 || ids[0] !== scope.id || !Array.isArray(saved) || saved.length !== 1) return [];
    const timer = projected.legacy.options[`timerId${set}`].toLowerCase();
    if (own(imported.legacy.owners ?? {},timer)) return [];
    const target = legacySite(projected.legacy.options,set);
    if (!target || matchKey(target) !== matchKey(scope)) return [];
    return sites.some(site => site.id === saved[0] && (site.id === scope.id ||
      matchers.includes(site) && contains(site,scope))) ? saved : [];
  }));
  bindUnique(scope => matchers.filter(site => site.id === scope.id && contains(site,scope)).map(site => site.id));
  bindUnique(scope => matchers.filter(site => matchKey(site) === matchKey(scope)).map(site => site.id));
  bindUnique(scope => matchers.filter(site => contains(site,scope)).map(site => site.id));
  // Only fall back to a deterministic ID after matching the actual scopes:
  // a past Classic rename may have kept an ID derived from another domain.
  bindUnique(scope => sites.filter(site => site.id === scope.id).map(site => site.id));
  // Keep unbound scopes reserved, without associating deleted or ambiguous
  // websites with a live Classic restriction.
  const identifyUnbound = siteIdentity({sites,legacy:{partition:[]}});
  return scopes.map(scope => ({...scope,id:assigned.get(scope.id) ?? identifyUnbound(scope).id}));
}

/** Versioned configuration imports are candidates, not commits or usage snapshots. */
export function parseImport(text, {previous,now=Date.now(),classicOnly=false,classicSync=false,effectiveLegacyOptions,missingPasswords}={}) {
  if (typeof text !== 'string' || !text.trim()) error('Choose a nonempty settings file.');
  const trimmed = text.trim().replace(/^\uFEFF/,'');
  let payload;
  if (/^[{[]/.test(trimmed)) {
    try { payload = JSON.parse(trimmed); } catch { error('Settings JSON is corrupt.'); }
    if (!record(payload)) error('Settings JSON must contain an object.');
  } else return projectLegacy(readTextOptions(text.replace(/^\uFEFF/,'')),{source:'options-only',previous,now,missingPasswords});
  if (!own(payload,'format') && !own(payload,'version')) return projectLegacy(payload,{source:classicSync?'classic-sync':'options-only',previous,now,missingPasswords});
  if (classicOnly) error('Open website settings to import a website settings file.');
  if (payload.format !== FORMAT || payload.version !== VERSION) error('Unsupported website settings format or version.');
  const config = clone(payload.config);
  if (!record(config) || !Array.isArray(config.sites) || !Array.isArray(config.rules) || !record(config.protection)) error('Missing or invalid website settings.');
  restoreAccess(config,previous);
  const notices = ['Matching rules keep their usage counters and pending waits.'];
  let legacySets = [];
  if (config.legacy !== undefined) {
    if (!record(config.legacy) || !record(config.legacy.options) || !Array.isArray(config.legacy.converted)) error('Invalid legacy compatibility metadata.');
    if (config.legacy.partition !== undefined) validatePartition(config.legacy.partition);
    validateOwners(config.legacy);
    const owners = config.legacy.owners;
    const original = projectLegacy(config.legacy.options,{source:'normalized',previous,now,missingPasswords,owners});
    const eligible = new Set(original.config.legacy.converted);
    const converted = new Set(config.legacy.converted);
    const active = new Set(config.rules.filter(rule => own(rule,'legacySet')).map(rule => rule.legacySet));
    // Format v1 was also written by a build that converted navigation-only
    // and warned scheduled entry delays. Check the saved native owners
    // together, without letting a Classic-owned overlapping set (or a
    // deleted native rule) compete for their website scopes. Deleting a
    // singleton may have removed the reason those groups were originally
    // split; use the saved partition rather than recombining the scopes.
    const saved = projectLegacy(original.config.legacy.options,{source:'normalized',now,restored:config,missingPasswords,owners},active,config.legacy.partition,converted).config;
    const retained = new Set(saved.legacy.converted);
    const count = Number(original.config.legacy.options.numSets || 0);
    if (converted.size !== config.legacy.converted.length || [...converted].some(set =>
      !Number.isInteger(set) || set < 1 || set > count ||
      (active.has(set) ? !retained.has(set) :
        !eligible.has(set) && (!Array.isArray(config.legacy.sets) || !record(config.legacy.reasons) || !record(config.legacy.members) ||
          config.legacy.sets.includes(set) || own(config.legacy.reasons,set) || own(config.legacy.members,set))))) error('Invalid legacy conversion identity.');
    const seen = new Set();
    for (const rule of config.rules) if (own(rule,'legacySet')) {
      const set = rule.legacySet;
      const timer = original.config.legacy.options[`timerId${set}`];
      if (!converted.has(set) || seen.has(set) || rule.id !== `legacy-rule-${timer?.toLowerCase()}` || rule.timer?.id.toLowerCase() !== timer?.toLowerCase()) error('Invalid migrated rule identity.');
      seen.add(set);
    }
    for (const set of active) if (!eligible.has(set) && earlierDelayPolicy(original.config.legacy.options,set) !== null)
      notices.push(`Block set ${set}: Existing website restriction retained with its original delay behavior.`);
    legacySets = [...new Set([...original.legacySets,...eligible].filter(set => !converted.has(set)))].sort((a,b) => a-b);
    const {options,owners:advancedOwners} = original.config.legacy;
    const reasons = Object.fromEntries(legacySets.map(set => [set,original.config.legacy.reasons[set] ?? ADVANCED_REASON]));
    // Classic associations come from the archived partition. An explicit
    // Website association is independent of both editable target lists and
    // is never evidence of a Classic conversion or partition.
    const siteIDs = new Set(config.sites.map(site => site.id));
    const partition = config.legacy.partition ?? restoredPartition(saved,config);
    const associatedSites = partition.filter(site => siteIDs.has(site.id));
    const ownerOf = set => advancedOwners?.[options[`timerId${set}`].toLowerCase()];
    const members = associateLegacySets(options,{sites:associatedSites},legacySets.filter(set => !ownerOf(set)));
    for (const set of legacySets) {
      const owner = ownerOf(set);
      if (owner) {
        if (!siteIDs.has(owner)) error('Invalid advanced website association.');
        members[set] = [owner];
      }
    }
    config.legacy = {options,sets:legacySets,converted:[...converted],order:config.rules.filter(rule => own(rule,'legacySet')).map(rule => rule.id),reasons,members,
      ...(config.legacy.partition !== undefined || partition.length ? {partition} : {}),
      ...(advancedOwners ? {owners:advancedOwners} : {})};
    for (const set of legacySets) notices.push(`Block set ${set}: ${reasons[set]}`);
  } else if (config.rules.some(rule => own(rule,'legacySet'))) error('Migrated rules require legacy identity metadata.');
  checkConfig(config,{effectiveLegacyOptions},missingPasswords);
  return {config,seeds:{},notices,legacySets};
}

/** Redact credentials by default. Configuration exports never include runtime usage. */
export function exportSettings(config, {includePasswords=false}={}) {
  const settings = clone(config);
  for (const key of ['seeds','usage','history','versions','notices']) delete settings[key];
  if (!includePasswords) {
    delete settings.protection.accessPassword;
    for (const site of settings.sites) delete site.blockPassword;
  }
  for (const [key] of Object.entries(settings.legacy?.options ?? {})) {
    if (timeKey(key) || !includePasswords && secretKey(key)) delete settings.legacy.options[key];
  }
  return JSON.stringify({format:FORMAT,version:VERSION,config:settings},null,2) + '\n';
}
