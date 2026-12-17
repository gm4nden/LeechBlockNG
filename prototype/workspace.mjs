import '../common.js';
import { allowanceUnit, durationText, refillText } from './refill.mjs';
import { methods, kinds, bases, awayBases, recoveryStarts } from './rule-choices.mjs';
import { clockLabel, dayLabel, scheduleLabel } from './schedule-labels.mjs';
import {isPasswordVerifier} from './demo-credentials.mjs';

// The preview clock is a local weekday and wall time. It never reads the system clock.
export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const SURFACES = {sites:'Website rules', groups:'Shared rules and allowances', general:'General settings', protection:'Protection settings', 'about:addons':'Add-ons Manager (about:addons)', 'about:support':'Troubleshooting information (about:support)', 'about:profiles':'Profile manager (about:profiles)', 'about:debugging':'Extension debugging (about:debugging)'};
const DAY = 86400, WEEK = 7 * DAY;
export const initialClock = DAY + 10 * 3600 + 5 * 60;
export function clockTime(second, seconds = false) {
	const val = new Date(((second % DAY + DAY) % DAY) * 1000).toISOString();
	return val.slice(11, seconds ? 19 : 16);
}
export function dayNumber(second) { return (Math.floor(second / DAY) % 7 + 7) % 7; }
export function timeValue(text, end = false) {
	if (end && text === '24:00') return DAY;
	if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(text)) return NaN;
	const [h,m,s = 0] = text.split(':').map(Number); return h * 3600 + m * 60 + s;
}
function ranges(windows) {
	const intervals = [];
	for (const w of windows) {
		const start = timeValue(w.start), end = timeValue(w.end, true);
		if (!Number.isFinite(start + end) || start === end || !w.days.length || w.days.some(d => !Number.isInteger(d) || d < 0 || d > 6)) throw Error('Select at least one day and valid start and end times. Use 00:00–24:00 for a full day.');
		for (const d of w.days) {
			const a = d * DAY + start, b = d * DAY + end + (end < start ? DAY : 0);
			for (const shift of [-WEEK, 0, WEEK]) intervals.push([a + shift, b + shift]);
		}
	}
	return intervals.sort((a,b) => a[0] - b[0]).reduce((out, next) => {
		const last = out.at(-1);
		if (last && last[1] >= next[0]) last[1] = Math.max(last[1], next[1]); else out.push(next);
		return out;
	}, []);
}
export function classicClosedPeriods(options, config) {
	const {getMinPeriods, isLegacyZeroLimit} = globalThis.LeechBlockLegacy;
	const closed = [], shift = (Number(options.clockOffset || 0) % 10080) * 60;
	function close(day, start, end) {
		const a = ((day * DAY + start - shift) % WEEK + WEEK) % WEEK;
		const b = a + end - start + (end < start ? DAY : 0);
		closed.push([a,b]);
		if (b > WEEK) closed.push([a-WEEK,b-WEEK]);
	}
	function add(periods, days) {
		for (const {start,end} of getMinPeriods(periods)) for (let d = 0; d < 7; d++) {
			if (!days || days[d]) close(d,start*60,end*60);
		}
	}
	add(options.apt);
	// Converted slots keep the General lock flag but no longer run the
	// archived schedule. Deleted, disabled and delay-only rules don't lock.
	const converted = new Set(config?.legacy?.converted);
	if (converted.size) for (const rule of config.rules) {
		const n = rule.legacySet;
		if (!converted.has(n) || n > Number(options.numSets) || !options[`prevGenOpts${n}`] || !rule.enabled) continue;
		if (rule.kind !== 'block' && !(rule.kind === 'budget' && rule.combine === 'or')) continue;
		for (const {days,start,end} of rule.schedule) for (const d of days) close(d,timeValue(start),timeValue(end,true));
	}
	for (let n = 1; n <= Number(options.numSets); n++) {
		// Only General protection also locks the native Protection surface.
		if (converted.has(n) || options[`disable${n}`] || !options[`prevGenOpts${n}`]) continue;
		// Positive allowances depend on future use. A historical zero allowance
		// is exhausted on every selected day, even without any browsing.
		const zero = isLegacyZeroLimit(options[`limitMins${n}`]) && Number(options[`limitPeriod${n}`]) > 0;
		const and = options[`conjMode${n}`];
		if (!and || zero) add(zero && !and ? '0000-2400' : options[`times${n}`],options[`days${n}`]);
	}
	return closed.sort((a,b) => a[0] - b[0]);
}
function classicReachable(openings, closed) {
	return openings.some(([start,end]) => {
		let cursor = Math.max(0,start);
		end = Math.min(end,WEEK);
		if (cursor >= end) return false;
		for (const [a,b] of closed) {
			if (b <= cursor) continue;
			if (a > cursor) return true;
			cursor = b;
			if (cursor >= end) return false;
		}
		return cursor < end;
	});
}
export function protectionErrors(p, {config,legacyOptions=config?.legacy?.options,closedPeriods,missingPasswords} = {}) {
	if (!['none','code','password'].includes(p.accessMode ?? 'none')) return ['Choose a settings access method.'];
	if (p.accessMode === 'password' && p.accessPassword === undefined && missingPasswords) missingPasswords.push({kind:'settings'});
	else if (p.accessMode === 'password' && !isPasswordVerifier(p.accessPassword)) return ['Set a settings password before saving.'];
	try {
		const openings = ranges(p.windows);
		if (!openings.length && p.enabled) return ['Add a reachable editing window before enabling protection.'];
		if (p.enabled && p.surfaces.includes('protection') && (closedPeriods || legacyOptions) && !classicReachable(openings,closedPeriods ?? classicClosedPeriods(legacyOptions,config)))
			return ['Schedule an editing window outside Classic access prevention periods and Classic General locks.'];
	} catch (e) { return [e.message]; }
	if (p.enabled && !p.surfaces.length) return ['Select a setting or Firefox page to protect, or disable protection.'];
	return [];
}
export function windowState(p, second) {
	if (!p.enabled) return {open:true, next:null, label:'No editing schedule'};
	const t = ((second % WEEK) + WEEK) % WEEK;
	const hit = ranges(p.windows).find(([,end]) => end > t);
	const open = !!hit && hit[0] <= t;
	const delta = hit && ((open ? hit[1] : hit[0]) - t);
	const next = delta && delta < WEEK ? second + delta : null;
	const day = next !== null && Math.floor(next / DAY) !== Math.floor(second / DAY) ? DAYS[dayNumber(next)] + ' ' : '';
	return {open, next, label: (open ? 'Editing open' : 'Locked') + (next === null ? '' : ` until ${day}${clockTime(next, next % 60 !== 0)}`)};
}
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
export function shared(rule) { return !!rule && (rule.shared || rule.members.length > 1); }
const names = {
	name:'Name', kind:'Restriction type', basis:'Time tracking', patterns:'Domains and URL patterns', exceptions:'Exceptions',
	amount:'Allowance (minutes)', period:'Allowance period', method:'Reset pattern', offset:'Reset time',
	rollover:'Unused time at reset', earn:'Time recovered', away:'Required time away', awayBasis:'Time away criteria', grants:'Scheduled additions',
	minBreak:'Minimum uninterrupted break', recoveryStart:'Recovery starts',
	seconds:'Entry delay (seconds)', interval:'Interruption interval', waitSeconds:'Re-entry wait', resetAfterSeconds:'Reset after a break',
	autoStart:'Wait start', requireFocus:'On focus loss', autoContinue:'After the wait',
	enabled:'Status', shared:'Shared rule', members:'Websites', schedule:'Schedule', windows:'Editing windows', surfaces:'Protected settings and pages',
	privacy:'Browser windows', tabScope:'Tab activity', blockAction:'Block response', redirectUrl:'Redirect URL', filter:'Page filter', mute:'Mute filtered tab', warningSeconds:'Advance warning (seconds)',
	combine:'Schedule and allowance', allowOverride:'Allow temporary override', allowPassword:'Allow password entry', lockWhileBlocked:'Lock editing while blocking',
	accessMode:'Settings access', accessPassword:'Settings password', blockPassword:'Website access password',
	regexBlock:'Blocked URL expression', regexAllow:'Allowed URL expression', keywords:'Page keywords', keywordMode:'Keyword action', keywordScope:'Keyword scope', referrers:'Referring websites', referrerMode:'Referrer action',
	remoteURL:'Blocklist source', remoteSnapshotURL:'Loaded list source', remotePatterns:'Loaded patterns', remoteExceptions:'Loaded exceptions', remoteKeywords:'Loaded keywords', remoteReferrers:'Loaded referrers',
	customMsg:'Blocked-page message', reloadSecs:'Automatic retry (seconds)', addHistory:'Add blocked visits to history',
	filterCustom:'Custom page filter', filterIntensity:'Filter intensity', regexKeyword:'Keyword expression', allowOverLock:'Override during lockdown',
	timerBadge:'Toolbar countdown', timerMaxHours:'Countdown threshold (hours)', matchSubdomains:'Match subdomains', legacyAllowLBWebsite:'Allow LeechBlock documentation',
	timer:'Countdown display', legacyMatch:'Legacy address matching', legacySet:'Original block set',
};
const generalLabels = {
	orm:'Override duration',orln:'Maximum overrides',orlp:'Override period',ora:'Override access',orcode:'Override code',orp:'Override password',orc:'Override confirmation',
	oa:'Advanced access challenge',password:'Shared access password',hpp:'Hide passwords',apt:'Access blackout periods',prevPastePassword:'Prevent password pasting',accessCodeImage:'Show codes as images',
	warnSecs:'Default advance warning',warnImmediate:'Warn only before immediate blocking',theme:'Theme',customStyle:'Custom CSS',disableLink:'Remove link to blocked address',
	contextMenu:'Context menu',clockTimeFormat:'Clock format',clockOffset:'Clock offset',ignoreJumpSecs:'Ignore time jumps',useDocFocus:'Document focus',allFocused:'Treat windows as focused',
	processTabsSecs:'Tab check interval',saveSecs:'Usage save interval',processActiveTabs:'Check only active tabs',diagMode:'Diagnostic logging',allowLBWebsite:'Allow LeechBlock documentation',
};
const accessFields = new Set(['oa','password','hpp','apt','prevPastePassword','accessCodeImage']);
const choices = {
	enabled:['Off','On'], shared:['No','Yes'], rollover:['Discard unused time','Carry unused time forward'],
	autoStart:['Click to start','Start automatically'], requireFocus:['Keep waiting','Cancel the wait'], autoContinue:['Click Continue','Continue automatically'],
	mute:['No','Yes'], allowOverride:['No','Yes'], allowPassword:['No','Yes'], lockWhileBlocked:['No','Yes'],
};
function show(item, key, config) {
	const value = item[key];
	if (key === 'waitSeconds' && value === null) return 'Same as entry delay';
	if (key === 'resetAfterSeconds' && !Object.hasOwn(item, key)) return 'Same as re-entry wait (default)';
	if (key === 'shared') return choices.shared[value ? 1 : 0];
	if (key === 'offset' && value === undefined) return `Not set (defaults to ${refillText({...item, method:'fixed', offset:0, rollover:false})})`;
	if (item.method === 'regen' && value === undefined) {
		if (key === 'minBreak') return 'No minimum (default)';
		if (key === 'recoveryStart') return `${recoveryStarts.retroactive} (default)`;
	}
	if (value == null) return 'Not set';
	if (Object.hasOwn(choices, key)) return choices[key][value ? 1 : 0];
	switch (key) {
		case 'combine': return ({scheduled:'Only apply during scheduled hours',and:'Scheduled hours AND allowance exhausted',or:'Scheduled hours OR allowance exhausted'})[value];
		case 'privacy': return ({any:'Any window',normal:'Non-private windows',private:'Private windows'})[value];
		case 'tabScope': return ({any:'Any tab',active:'Active tab',background:'Background tabs'})[value];
		case 'accessMode': return ({none:'No challenge',code:'Random access code',password:'Settings password'})[value];
		case 'basis': return bases[value]?.[0] || 'Choose when time counts';
		case 'kind': return kinds[value]?.[0] || 'Unknown restriction type';
		case 'method': return methods[value]?.[0] || 'Choose how time returns';
		case 'period':
			if (item.method === 'fixed' && value === 1440) return 'One local calendar day';
			if (item.method === 'fixed' && value === 10080) return 'One local calendar week';
			return durationText(value);
		case 'offset': return refillText({...item, method:'fixed', rollover:false});
		case 'interval': return durationText(value);
		case 'resetAfterSeconds': if (value === 0) return 'Never reset';
		case 'waitSeconds': return `${value} ${value===1?'second':'seconds'}`;
		case 'earn':
		case 'away': return durationText(value);
		case 'minBreak': return value === 0 ? 'No minimum' : durationText(value);
		case 'recoveryStart': return Object.hasOwn(recoveryStarts, value) ? recoveryStarts[value] : 'Choose when recovery starts';
		case 'awayBasis': return awayBases[value]?.[0] || 'Choose what counts as time away';
		case 'grants': return value.map(g => `${durationText(g.amount)} at ${clockLabel(g.time)}, ${dayLabel(g.days)}`).join('; ') || 'No time additions';
		case 'schedule':
		case 'windows': return value.length ? scheduleLabel(value) : 'None';
		case 'members': return value.map(id => config.sites.find(s => s.id === id)?.name || id).join(', ') || 'No websites selected';
		case 'surfaces': return value.map(s => SURFACES[s] || s).join(', ') || 'None';
		case 'timer': return `${value.visible ? 'Shown' : 'Hidden'} · ${value.label === false ? 'no label' : 'labeled'} · size ${value.size ?? 1} · position ${value.anchor ?? 0} (${value.offsetX ?? 2}, ${value.offsetY ?? 2}) · toolbar ${value.badge === false ? 'off' : 'on'}`;
	}
	return Array.isArray(value) ? value.join(', ') || 'None' : String(value);
}
export function changes(old, draft, {classicBefore} = {}) {
	const out = [];
	const compare = (before, after, title, surfaces, entity, id) => {
		const add = text => out.push({surfaces, entity, id, text});
		if (!before || !after) return add(`${before ? 'Removed' : 'Added'} ${title}`);
		for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) if (!same(before[k], after[k])) {
			let label = names[k] || k;
			if (k === 'accessPassword' || k === 'blockPassword') {
				add(`${title} · ${label}: ${!after[k] ? 'Removed' : !before[k] ? 'Set' : 'Replaced'}`);
				continue;
			}
			if (k === 'amount') {
				const unit = allowanceUnit(after);
				if (unit && unit === allowanceUnit(before)) label = unit === 'maximum' ? 'Maximum time (minutes)' : `Allowance (minutes ${unit})`;
			}
			add(`${title} · ${label}: ${show(before,k,old)} → ${show(after,k,draft)}`);
		}
	};
	for (const k of ['sites','rules']) {
		const previous = new Map(old[k].map(v => [v.id,v])), next = new Map(draft[k].map(v => [v.id,v]));
		for (const id of new Set([...previous.keys(), ...next.keys()])) {
			const a = previous.get(id), b = next.get(id), item = b || a;
			const title = k === 'sites' ? item.name : `${item.name} (${item.members.map(m => (draft.sites.find(s => s.id === m) || old.sites.find(s => s.id === m))?.name || m).join(', ')})`;
			const surfaces = new Set([a,b].filter(Boolean).map(v => k === 'rules' && shared(v) ? 'groups' : 'sites'));
			compare(a,b,title,[...surfaces],k,id);
		}
		// Adding or removing another item must not hide a reorder of saved rules.
		let index = 0;
		if (draft[k].some(item => {
			if (!previous.has(item.id)) return false;
			while (index < old[k].length && !next.has(old[k][index].id)) index++;
			return old[k][index++]?.id !== item.id;
		})) {
			out.push({surfaces:k==='sites'?['sites']:['sites','groups'],entity:k,id:null,text:`Changed ${k==='sites'?'website':'restriction'} order`});
		}
	}
	compare(old.protection, draft.protection, 'Protection', ['protection'],'protection',null);
	compare(old.general ?? {}, draft.general ?? {}, 'General settings', ['general'],'general',null);
	// Include classic settings in authorization and history, but never stringify
	// opaque definitions or credentials into a version summary.
	if (!same(old.legacy,draft.legacy)) {
		// Only an Advanced save supplies the background's numbered form
		// baseline. The first save can archive already-installed defaults
		// and timer identities without changing their settings.
		const saved=old.legacy?.options, initializing=classicBefore && !saved?.numSets;
		const a=(initializing ? classicBefore : saved) ?? {}, b=draft.legacy?.options ?? {};
		for (const k of new Set([...Object.keys(a),...Object.keys(b)])) if (!same(a[k],b[k])) {
			const set=/(\d+)$/.exec(k)?.[1];
			if(set) {
				const key=k.slice(0,-set.length);
				const label=names[key] || key.replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase();
				out.push({surfaces:['sites','groups'],entity:'legacy',id:set,text:`${classicSetName(b['setName'+set] ?? a['setName'+set],set)}: ${label} changed`});
			} else {
				const access=accessFields.has(k) && (a[k] ?? globalThis.LeechBlockLegacy.GENERAL_OPTIONS[k].def)!==(b[k] ?? globalThis.LeechBlockLegacy.GENERAL_OPTIONS[k].def);
				out.push({surfaces:access?['general','protection']:['general'],entity:'legacy',id:null,text:`General settings: ${generalLabels[k] || names[k] || k} changed`});
			}
		}
		if (!classicBefore) {
			if (!same(old.legacy?.order ?? [],draft.legacy?.order ?? []) || !same(old.legacy?.sets ?? [],draft.legacy?.sets ?? []))
				out.push({surfaces:['sites','groups','general'],entity:'legacy',id:null,text:'Changed Classic block set order or enforcement'});
		} else if (!same(old.legacy?.sets,draft.legacy?.sets)) {
			// Advanced derives order from the numbered timer IDs compared
			// above. Changing a set's enforcement mode affects that set,
			// not General or a different, protected slot.
			const prior=new Set(old.legacy?.sets), next=new Set(draft.legacy?.sets);
			for (const set of new Set([...prior,...next])) if (prior.has(set)!==next.has(set))
				out.push({surfaces:['sites','groups'],entity:'legacy',id:String(set),text:`Classic block set ${set}: enforcement changed`});
		}
	}
	return out;
}
export const classicAccessFields = ['oa','ora','password','orp','orcode','hpp','prevPastePassword','accessCodeImage'];
export const classicSetName = (name, set) => name?.trim() ? name : `Block Set ${set}`;
export function missingClassicPasswords(options, previous) {
	const missing = [];
	for (let set = 1; set <= Number(options?.numSets); set++) {
		if (options[`closeTab${set}`] || options[`applyFilter${set}`] ||
			!/^(?:\w+\/)?password\.html\?\$S&\$U$/.test(options[`blockURL${set}`])) continue;
		const mode = options[`passwordRequire${set}`];
		const [kind,key] = mode === '1' ? ['override','orp'] : mode === '2' ? ['access control','password'] : ['set',`passwordSetSpec${set}`];
		if (!options[key]) missing.push({set,key,kind});
	}
	if (!previous || !missing.length) return missing;
	// A profile may already have a fail-closed password page. Do not prevent
	// unrelated saves or slot moves, but require a credential for a new page,
	// a changed password source, or a re-enabled restriction.
	const prior = missingClassicPasswords(previous);
	return missing.filter(({set,kind}) => !prior.some(old =>
		old.kind === kind && previous[`timerId${old.set}`].toLowerCase() === options[`timerId${set}`].toLowerCase() &&
		(!previous[`disable${old.set}`] || options[`disable${set}`])));
}
export function classicPasswordProblem(options, {set,kind}) {
	return `“${classicSetName(options[`setName${set}`],set)}” is missing its ${kind} password.`;
}
// Only the review that identified the omissions chooses which fields can be
// filled. Native settings use salted verifiers; Advanced uses its own format.
export function withReplacementPasswords(config, missing, values) {
	if (!Array.isArray(values) || values.length !== missing.length) throw Error('Enter all missing passwords and codes.');
	let {protection,sites,legacy}=config;
	for (const [i,{kind,id,key}] of missing.entries()) {
		const value=values[i];
		if (typeof value!=='string' || !value) throw Error('Enter all missing passwords and codes.');
		if (kind==='settings') protection={...protection,accessPassword:value};
		else if (kind==='website') {
			if (sites===config.sites) sites=sites.slice();
			const index=sites.findIndex(site=>site.id===id);
			sites[index]={...sites[index],blockPassword:value};
		} else {
			if (legacy===config.legacy) legacy={...legacy,options:{...legacy.options}};
			legacy.options[key]=value;
		}
	}
	return {...config,protection,sites,...(legacy && {legacy})};
}
// With no access source this is a history snapshot. With a source it restores
// settings without restoring the settings challenge or a retired site password.
export function withCurrentAccess(config, active) {
	const {accessPassword, accessMode, ...protection} = config.protection;
	if (active?.protection.accessMode !== undefined) protection.accessMode = active.protection.accessMode;
	if (active?.protection.accessPassword !== undefined) protection.accessPassword = active.protection.accessPassword;
	const passwords = new Map();
	for (const site of active?.sites ?? []) if (site.blockPassword !== undefined) passwords.set(site.id,site.blockPassword);
	const sites = config.sites.map(site => {
		const password = passwords.get(site.id);
		if (site.blockPassword === password) return site;
		const {blockPassword, ...settings} = site;
		if (password !== undefined) settings.blockPassword = password;
		return settings;
	});
	const live=active?.legacy?.options ?? {};
	if (config.legacy || classicAccessFields.some(key=>Object.hasOwn(live,key))) {
		const legacy=config.legacy ?? {sets:[],converted:[],order:[],reasons:{},members:{}};
		const options={...legacy.options};
		for (const key of classicAccessFields) {
			delete options[key];
			if (Object.hasOwn(live,key)) options[key]=live[key];
		}
		const byTimer=new Map();
		for (const [k,id] of Object.entries(live)) if (/^timerId\d+$/.test(k) && id && live['passwordSetSpec'+k.slice(7)] !== undefined) byTimer.set(id.toLowerCase(),live['passwordSetSpec'+k.slice(7)]);
		for (const k of Object.keys(options)) if (/^passwordSetSpec\d+$/.test(k)) delete options[k];
		for (const [k,id] of Object.entries(options)) if (/^timerId\d+$/.test(k) && id && byTimer.has(id.toLowerCase())) options['passwordSetSpec'+k.slice(7)]=byTimer.get(id.toLowerCase());
		config={...config,legacy:{...legacy,options}};
	}
	return {...config, sites, protection};
}
function upgradeWorkspace(workspace) {
	const config = workspace.versions.at(-1).config;
	return {...workspace, format:2, config, versions:workspace.versions.map(v => ({...v, config:withCurrentAccess(v.config)}))};
}
export function newWorkspace(config) {
	return {format:2, revision:0, config, versions:[{revision:0, date:null, summary:['Initial preview settings'], config:withCurrentAccess(config)}]};
}
export const current = workspace => workspace.config;
export function settingsKey(p) {
	return !p.accessMode || p.accessMode === 'none' ? null : p.accessMode === 'password' ? `password:${p.accessPassword}` : 'code';
}
export const advancedSettingsChallengeHelp = 'Change or disable this challenge in Protection → Advanced access.';
export function advancedSettingsChallenge(options) {
	if (options?.oa === '1' && options.password) return {mode:'password',label:'Password from Advanced settings',value:options.password};
	if (+options?.oa > 1) return {mode:'code',label:'Random access code from Advanced settings',value:options.oa};
	return null;
}
function settingsLockReason(config, unlockedWith) {
	const key = settingsKey(config.protection);
	return key && key !== unlockedWith ? 'Unlock settings before editing.' : '';
}
const blockingLockReason = rule => `“${rule.name}” is blocking. Its settings and website matching are locked.`;

// Check the actual candidate, not just the human-readable change summary.
// A new item must not replace an existing identity or change its precedence.
export function onlyAdditions(config, draft) {
	if (draft.sites.length + draft.rules.length <= config.sites.length + config.rules.length ||
		!same(config.protection,draft.protection) || !same(config.general,draft.general) || !same(config.legacy,draft.legacy)) return false;
	for (const key of ['sites','rules']) {
		if (!config[key].every((item,i) => same(item,draft[key][i]))) return false;
		for (let i=config[key].length; i<draft[key].length; i++) {
			const item=draft[key][i];
			if (item.legacySet != null || item.classicPolicy || /^legacy-(site|rule)-/i.test(item.id)) return false;
		}
	}
	return true;
}

// A repeat takes precedence over a visit's entry wait. Linked repeats use
// the longest active entry, falling back to all entries when none is active.
// Neither interaction may turn an addition into a shorter saved wait.
function addedWaitConflict(config, draft) {
	const spans=rule=>{
		const intervals=ranges(rule.schedule);
		const shift=rule.legacySet ? (Number(config.legacy?.options?.clockOffset) || 0)*60 % WEEK : 0;
		return shift ? intervals.map(([a,b])=>[a-shift,b-shift]) : intervals;
	};
	for (let i=config.rules.length; i<draft.rules.length; i++) {
		const added=draft.rules[i];
		if (added.kind!=='repeat' && added.kind!=='entry') continue;
		for (const id of added.members) {
			const entries=config.rules.filter(r=>r.kind==='entry' && r.members.includes(id));
			if (!entries.length) continue;
			const intervals=ranges(added.schedule).filter(([a,b])=>a<WEEK && b>0);
			if (added.kind==='repeat') {
				for (const entry of entries) {
					if (entry.legacyEntry || !spans(entry).some(([a,b])=>intervals.some(([c,d])=>a<d && c<b))) continue;
					if (added.waitSeconds != null && added.waitSeconds<entry.seconds || entry.requireFocus && !added.requireFocus ||
						!entry.autoStart && added.autoStart || !entry.autoContinue && added.autoContinue)
						return `“${added.name}” could replace “${entry.name}” with an easier wait. Match its duration, start, focus, and continuation settings or wait for the next editing window.`;
				}
			} else if (entries.some(entry=>entry.seconds>added.seconds)) {
				const active=entries.filter(r=>r.enabled).flatMap(spans).sort((a,b)=>a[0]-b[0]);
				for (const repeat of config.rules) {
					if (repeat.kind!=='repeat' || repeat.waitSeconds!=null || !repeat.members.includes(id)) continue;
					for (const [a,b] of spans(repeat)) for (const [c,d] of intervals) {
						let start=Math.max(0,a,c);
						const end=Math.min(WEEK,b,d);
						if (start>=end) continue;
						for (const [from,to] of active) {
							if (from>start) break;
							start=Math.max(start,to);
						}
						if (start<end) return `“${added.name}” could shorten the linked wait for “${repeat.name}”. Increase the delay or wait for the next editing window.`;
					}
				}
			}
		}
	}
	return '';
}

export function changeLockReason(config, second, diff, {unlockedWith = null, lockedRuleIds, additions} = {}) {
	if (!diff.length) return '';
	const challenge = settingsLockReason(config, unlockedWith);
	if (challenge) return challenge;
	const state = windowState(config.protection, second);
	const scheduled = !state.open && diff.some(change => change.surfaces.some(s => config.protection.surfaces.includes(s)));
	if (additions) {
		if (!scheduled) return 'The editing window changed. Review the draft again.';
		if (!onlyAdditions(config,additions)) return `${state.label}. Only new websites and restrictions can be saved.`;
		const conflict=addedWaitConflict(config,additions);
		if (conflict) return conflict;
	} else if (scheduled) return state.label + '.';
	if (lockedRuleIds?.size) {
		const rule = config.rules.find(r => r.lockWhileBlocked && lockedRuleIds.has(r.id) && diff.some(d =>
			d.entity === 'rules' && d.id === r.id || d.entity === 'sites' && r.members.includes(d.id)));
		if (rule) return blockingLockReason(rule);
	}
	return '';
}

// The dedicated activation path never accepts a draft. Its window check
// must still pass when the new version is about to be persisted.
export function prepareRuleActivation(config, ruleId) {
	const index = config.rules.findIndex(rule => rule.id === ruleId);
	const rule = config.rules[index];
	if (!rule || rule.classicPolicy) throw Error('Choose an existing website restriction.');
	if (rule.enabled !== false) throw Error('This restriction is already on.');
	const surface = shared(rule) ? 'groups' : 'sites';
	const rules = config.rules.slice();
	rules[index] = {...rule, enabled:true};
	return {
		rule, draft:{...config, rules},
		lockReason(second, {unlockedWith = null, lockedRuleIds} = {}) {
			const challenge = settingsLockReason(config, unlockedWith);
			if (challenge) return challenge;
			if (lockedRuleIds?.has(ruleId)) return blockingLockReason(rule);
			if (!config.protection.surfaces.includes(surface) || windowState(config.protection, second).open)
				return 'This restriction is not locked by a scheduled editing window. Use Save changes.';
			return '';
		},
	};
}

function requireBase(workspace, base) {
	if (workspace.revision !== base) throw Error('A newer version was saved. Compare the draft in History before saving.');
}
function saveVersion(workspace, draft, diff, validate, date) {
	const errors = [...protectionErrors(draft.protection), ...validate(draft)];
	if (errors.length) throw Error(errors.join('\n'));
	if (!diff.length) throw Error('Nothing to save.');
	const revision = workspace.revision + 1;
	const config = structuredClone(draft);
	return {...workspace, revision, config, versions:[...workspace.versions, {revision, date, summary:diff.map(d => d.text), config:withCurrentAccess(config)}]};
}

// Called inside the same read/write transaction that reads the current revision.
export function nextVersion(workspace, base, draft, second, validate, date, access) {
	requireBase(workspace, base);
	const old = current(workspace), diff = changes(old,draft);
	const reason = changeLockReason(old, second, diff, {...access, additions:access?.additionsOnly ? draft : undefined});
	if (reason) throw Error(`${reason} The draft is retained.`);
	return saveVersion(workspace, draft, diff, validate, date);
}

export function enableRuleVersion(workspace, base, ruleId, second, validate, date, access) {
	requireBase(workspace, base);
	const old = current(workspace);
	const activation = prepareRuleActivation(old, ruleId);
	const reason = activation.lockReason(second, access);
	if (reason) throw Error(`${reason} The draft is retained.`);
	return saveVersion(workspace, activation.draft, changes(old, activation.draft), validate, date);
}

// Only called on the prototype's own origin. A single readwrite transaction serializes saves across tabs.
export function openStore(seed) {
	return new Promise((resolve,reject) => {
		const request = indexedDB.open('leechblock-isolated-design-preview-v1',2);
		let blocked = false;
		request.onblocked = () => { blocked=true; reject(Error('Close older settings preview tabs and reload. Saved settings are unchanged.')); };
		request.onupgradeneeded = ({oldVersion}) => {
			if (!oldVersion) { request.result.createObjectStore('demo'); return; }
			const store = request.transaction.objectStore('demo'), read = store.get('workspace');
			read.onsuccess = () => { if (read.result) store.put(upgradeWorkspace(read.result),'workspace'); };
		};
		request.onerror = () => reject(request.error);
		request.onsuccess = () => {
			const db = request.result;
			if (blocked) { db.close(); return; }
			db.onversionchange = () => db.close();
			function transact(mode, update) {
				return new Promise((done,fail) => {
					const tx = db.transaction('demo',mode), store = tx.objectStore('demo');
					const get = store.get('workspace'); let result, error;
					get.onsuccess = () => { try {
						result = get.result ?? newWorkspace(seed());
						if (update) { result = update(result); store.put(result,'workspace'); }
					} catch (e) { error = e; tx.abort(); } };
					tx.oncomplete = () => done(result);
					tx.onabort = () => fail(error || tx.error || Error('Preview storage transaction aborted.'));
				});
			}
			resolve({load:() => transact('readonly'), save:fn => transact('readwrite',fn)});
		};
	});
}
