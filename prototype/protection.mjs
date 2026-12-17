import {SURFACES, protectionErrors, windowState, advancedSettingsChallenge, advancedSettingsChallengeHelp} from './workspace.mjs';
import {element, button, switchTrack} from './controls.mjs';
import {createWindowPlanner} from './window-planner.mjs';
import {makePasswordVerifier} from './demo-credentials.mjs';
import {generalValue, setGeneralOption} from './general-options.mjs';

const fallbackModes = [
	['0','No fallback challenge'], ['1','Shared access password'], ['2','Random 32-character code'],
	['3','Random 64-character code'], ['4','Random 128-character code'],
];
const blackoutInterval = '(?:[01]\\d|2[0-3])[0-5]\\d-(?:(?:[01]\\d|2[0-3])[0-5]\\d|2400)';
const blackoutFormat = new RegExp(`^${blackoutInterval}(?:[, ]+${blackoutInterval})*$`);
const blackoutFormatHelp = 'Enter 24-hour ranges, for example 0900-1230,1330-1700. End times must be after start times.';
function blackoutProblem(text) {
	if (!text) return '';
	if (!blackoutFormat.test(text)) return blackoutFormatHelp;
	const periods=globalThis.LeechBlockLegacy.getMinPeriods(text);
	if (periods.some(({start,end})=>start>=end)) return blackoutFormatHelp;
	let covered=0;
	for (const {start,end} of periods.sort((a,b)=>a.start-b.start)) {
		if (start>covered) return '';
		covered=Math.max(covered,end);
	}
	return covered===1440 ? 'Leave at least one minute per day outside the blackout periods.' : '';
}
export function validateAccessOptions(draft, previous) {
	const text=generalValue(draft,'apt');
	if (previous && text===generalValue(previous,'apt')) return [];
	const issue=blackoutProblem(text);
	return issue ? [issue] : [];
}

export function list(items) {
	const ul = element('ul',undefined,'panel-list');
	ul.append(...items.map(v => element('li',v))); return ul;
}
function checkbox(text, checked, callback, {id, asSwitch = false, cls = 'ed-check'} = {}) {
	const label = element('label',undefined,cls), field = element('input'); field.type = 'checkbox'; field.checked = checked;
	if (id) field.id = id;
	field.addEventListener('change',() => callback(field.checked)); label.append(asSwitch ? switchTrack(field) : field,text); return label;
}
function detail(id, label, locked) {
	const disclosure = element('details',undefined,'ed-fact'), summary = element('summary');
	const name = element('span',label,'ed-fact-label'), value = element('span',undefined,'ed-fact-value');
	name.id=`${id}-label`; disclosure.id=id; summary.append(name,value);
	const body = element('fieldset',undefined,'ed-detail-body'); body.disabled=locked; body.setAttribute('aria-labelledby',name.id);
	disclosure.append(summary,body); return {disclosure,body,value};
}
function renderAdvancedAccess(access, {draft,get,managed,isCurrent,edited,generalLocked}) {
	const {body,value}=access;
	const locked = key => body.disabled || managed(key);
	const editable = key => !locked(key) && isCurrent();
	function identify(node,key) {
		node.id=`general-${key}`; node.dataset.editorKey=node.id; return node;
	}
	function control(tag,key) {
		const node=identify(element(tag),key);
		node.dataset.generalOption=key; node.disabled=locked(key); return node;
	}
	function hint(input,key,text) {
		const copy=[text,managed(key) && 'Managed by an administrator.'].filter(Boolean).join(' ');
		if (!copy) return null;
		const note=element('p',copy,'ed-hint'); note.id=`${input.id}-help`;
		input.setAttribute('aria-describedby',note.id); return note;
	}
	function field(input,key,title,shown=input,help) {
		const row=element('div',undefined,'ed-field'), label=element('label',title);
		label.htmlFor=input.id; row.append(label,shown);
		const note=hint(input,key,help);
		if (note) row.append(note);
		return row;
	}
	function stage(key,next) {
		if (!editable(key) || get(key)===next) return;
		setGeneralOption(draft,key,next);
		edited(key,key==='apt' || key==='oa' || key==='password' ? refresh() : '');
	}
	function toggle(key,title) {
		const input=control('input',key); input.type='checkbox'; input.checked=get(key);
		input.addEventListener('change',()=>stage(key,input.checked));
		const label=element('label',undefined,'ed-check');
		label.append(switchTrack(input),title);
		const note=hint(input,key);
		if (!note) return label;
		const row=element('div'); row.append(label,note); return row;
	}

	const mode=control('select','oa'), wrapper=element('span');
	wrapper.dataset.slot='native-select-wrapper'; wrapper.append(mode);
	for (const [v,label] of fallbackModes) {
		const option=element('option',label); option.value=v; mode.append(option);
	}
	mode.value=get('oa'); mode.addEventListener('change',()=>stage('oa',mode.value));

	const password=control('input','password'); password.type='password'; password.autocomplete='new-password'; password.spellcheck=false;
	const status=element('p',undefined,'ed-hint'); status.id='general-password-status'; status.setAttribute('role','status');
	const replace=identify(button('',()=>{
		if (!editable('password')) return;
		const next=password.value;
		password.value='';
		if (next) stage('password',next);
		else status.textContent='Enter a new password.';
		password.focus();
	}),'password-replace');
	const clear=identify(button('Clear password',()=>{
		if (!editable('password')) return;
		password.value=''; stage('password',''); password.focus();
	}),'password-clear');
	password.addEventListener('keydown',event=>{
		if (event.key==='Enter') {event.preventDefault(); replace.click();}
	});
	replace.disabled=password.disabled;
	const actions=element('div',undefined,'ed-actions'); actions.append(replace,clear);
	const passwordField=field(password,'password','New shared access password',password,
		'Separate from the built-in settings password. Also used by temporary overrides and website restrictions configured to use the access password.');
	password.setAttribute('aria-describedby',`${password.id}-help ${status.id}`); passwordField.append(actions,status);

	const blackout=control('input','apt'); blackout.type='text'; blackout.value=get('apt'); blackout.spellcheck=false;
	blackout.placeholder='0900-1230,1330-1700';
	blackout.addEventListener('input',()=>stage('apt',blackout.value.trim()));
	const blackoutField=field(blackout,'apt','Settings access blackout periods',blackout,
		'Blocks access daily, even with a password or code. Uses the clock offset in General settings. Leave blank for no blackout.');
	const error=element('p',undefined,'field-error'); error.id=`${blackout.id}-error`; error.setAttribute('aria-live','polite');
	blackout.setAttribute('aria-describedby',`${blackout.id}-help ${error.id}`); blackoutField.append(error);
	const precedence=managed('oa') || managed('password') ? 'A managed challenge can override the built-in challenge.' :
		'The built-in settings challenge takes precedence.';
	if (generalLocked) body.append(element('p','Read-only while General settings are locked.','ed-locked'));
	body.append(field(mode,'oa','Fallback settings challenge',wrapper,precedence),passwordField,
		toggle('hpp','Hide password characters in Advanced prompts'),
		toggle('prevPastePassword','Prevent password pasting'),
		toggle('accessCodeImage','Show random access codes as images'),blackoutField);

	function refresh() {
		const configured=Boolean(get('password')), checker=managed('apt') ? '' : blackoutProblem(get('apt'));
		const label=mode.value==='1' && !configured ? 'Shared password not set' : mode.selectedOptions[0]?.textContent;
		value.textContent=`${label ?? 'Fallback settings challenge'}${checker ? ' · Invalid blackout periods' : get('apt') ? ' · Blackout periods set' : ''}`;
		replace.textContent=configured ? 'Replace password' : 'Set password';
		clear.disabled=password.disabled || !configured;
		const statusText=configured ? 'Password set.' : 'No password set.';
		if (status.textContent!==statusText) status.textContent=statusText;
		if (error.textContent!==checker) error.textContent=checker;
		if (checker) blackout.setAttribute('aria-invalid','true'); else blackout.removeAttribute('aria-invalid');
		return checker;
	}
	return refresh();
}
export function renderProtection(root, {draft,clock,savedWindow,locked,changed,live = false,loadClosedPeriods,savedProtection,isCurrent=()=>true,pendingCredential=()=>{},recoveryReason,generalLocked=false,managedOptions={}}) {
	const p = draft.protection;
	const section = element('div',undefined,'ed-root');
	const setting = element('div',undefined,'stack');
	const toggle = checkbox('Protect settings on a schedule',p.enabled,v=>{p.enabled=v;update();},{id:'protection-enabled',asSwitch:true});
	const help = element('p',recoveryReason
		? 'New websites and rules cannot be added during recovery.'
		: 'Selected settings lock outside editing windows. New websites and rules can still be added, and saved rules can be enabled.','setting-help');
	help.id='protection-help';
	const toggleInput=toggle.querySelector('input'); toggleInput.disabled=locked; toggleInput.setAttribute('aria-describedby',help.id);
	const outcome=element('p',undefined,'protection-outcome'), errors=element('p',undefined,'field-error'); errors.setAttribute('aria-live','polite');
	setting.append(toggle,help,outcome);

	const windows=createWindowPlanner(p.windows,{getClock:()=>clock,locked,changed:update});

	const surfaces=detail('protection-surfaces','Protected settings',locked);
	const choices=element('div',undefined,'scopes');
	for (const [key,label] of Object.entries(SURFACES)) {
		const choice=checkbox(label,p.surfaces.includes(key),on => {membership(p.surfaces,key,on);update();});
		choice.querySelector('input').dataset.surface=key; choices.append(choice);
	}
	surfaces.body.append(choices,element('p',live?'Firefox may limit protection for its management pages. The extension can still be uninstalled.':'Preview only. Firefox pages and extension removal are unaffected.','setting-help'));

	const access=detail('protection-access','Settings access',locked || !!recoveryReason);
	const managed=key=>Object.hasOwn(managedOptions,key);
	const get=key=>managed(key) ? managedOptions[key] : generalValue(draft,key);
	const inheritedHelp=live && element('p',advancedSettingsChallengeHelp,'setting-help');
	const modeLabel=element('label','Settings challenge','ed-field'), select=element('select'), wrapper=element('span');
	wrapper.dataset.slot='native-select-wrapper'; select.id='settings-access-mode'; wrapper.append(select); modeLabel.append(wrapper);
	for (const [value,label] of [['none','No challenge'],['code','Random access code'],['password',live?'Settings password':'Sample password']]) {
		const opt=element('option',label); opt.value=value; select.append(opt);
	}
	select.value=p.accessMode ?? 'none';
	const passwordName=live?'password':'sample password';
	const passwordLabel=element('label',`New ${passwordName}`,'ed-field'), password=element('input');
	password.id='settings-new-password'; password.type='password'; password.autocomplete='new-password'; passwordLabel.append(password);
	const feedback=element('p',undefined,'setting-help'); feedback.setAttribute('role','status');
	const stage=button(`Set ${passwordName}`,async()=>{
		if(!password.value) { feedback.textContent=`Enter a ${passwordName}.`; password.focus(); return; }
		stage.disabled=true;
		pendingCredential(1);
		try {
			const pending=makePasswordVerifier(password.value); password.value='';
			const hash=await pending;
			if(!stage.isConnected || select.value!=='password' || access.body.disabled || !isCurrent()) return;
			p.accessPassword=hash; feedback.textContent='Password set in draft.'; update();
		} catch { feedback.textContent=live?'Could not set the password. Try again.':'Open the preview on localhost or HTTPS and try setting the password again.'; }
		finally { stage.disabled=false; pendingCredential(-1); }
	});
	const passwordRow=element('div',undefined,'row'); passwordRow.append(passwordLabel,stage);
	passwordRow.hidden=select.value!=='password';
	select.addEventListener('change',()=>{
		if(select.value==='none') delete p.accessMode; else p.accessMode=select.value;
		if(select.value!=='password') delete p.accessPassword;
		passwordRow.hidden=select.value!=='password'; password.value=''; feedback.textContent=''; update();
	});
	const accessHelp=element('p',live?'Passing the challenge lets you view settings but does not open an editing window.':'Passing the challenge does not open an editing window. Do not use a real password in the preview. Reloading or changing the preview clock locks settings again.','ed-hint');
	accessHelp.id='settings-access-mode-help'; select.setAttribute('aria-describedby',accessHelp.id);
	access.body.append(modeLabel,accessHelp,passwordRow,feedback);
	if(inheritedHelp) access.body.insertBefore(inheritedHelp,passwordRow);

	const advanced=live && detail('protection-advanced-access','Advanced access',locked || generalLocked || !!recoveryReason);
	let closedPeriods, policyError='', periodRequest=0, periodTimer;
	let blackoutIssue=advanced ? renderAdvancedAccess(advanced,{draft,get,managed,isCurrent,generalLocked,edited(key,issue){
		if (key==='apt') {blackoutIssue=issue; refreshClosedPeriods(180);}
		update();
	}}) : '';
	function summarize() {
		if (inheritedHelp) {
			const inherited=advancedSettingsChallenge({oa:get('oa'),password:get('password')});
			const label=inherited?.label ?? 'No challenge';
			if (select.options[0].textContent!==label) select.options[0].textContent=label;
			inheritedHelp.hidden=!inherited || select.value!=='none';
		}
		access.value.textContent=select.selectedOptions[0].textContent;
		const selected=Object.keys(SURFACES).filter(key=>p.surfaces.includes(key));
		surfaces.value.textContent=selected.length===Object.keys(SURFACES).length ? 'All settings and Firefox pages' :
			selected.map(key=>SURFACES[key]).join(', ') || 'None';
		const problems=protectionErrors(p,live?{closedPeriods}:{config:draft});
		if(policyError) problems.push(policyError);
		errors.textContent=problems.join(' ');
		const checking=loadClosedPeriods && closedPeriods===undefined && p.enabled && p.surfaces.includes('protection');
		const state=problems.length || blackoutIssue || checking ? null : windowState(p,clock);
		outcome.textContent=!state ? '' :
			!state.open && savedWindow.open ? `Saving locks the selected settings now. ${state.label}.` :
			state.label!==savedWindow.label ? `After saving: ${state.label}.` :
			!p.enabled ? 'The editing schedule is inactive.' : '';
	}
	function update() { summarize(); changed(); }
	function refreshClosedPeriods(delay=0) {
		if (!loadClosedPeriods) return;
		const request=++periodRequest;
		clearTimeout(periodTimer);
		closedPeriods=undefined; policyError='';
		if (blackoutIssue) return;
		const current=()=>section.isConnected && request===periodRequest;
		const load=async()=>{
			if (!current()) return;
			try {
				const periods=await loadClosedPeriods(draft);
				if (!current()) return;
				closedPeriods=periods;
			} catch (error) {
				if (!current()) return;
				policyError=error.message;
			}
			summarize();
		};
		if (delay) periodTimer=setTimeout(load,delay); else void load();
	}
	function membership(items,key,on) { const i = items.indexOf(key); if (on && i < 0) items.push(key); else if (!on && i >= 0) items.splice(i,1); }

	if (recoveryReason) section.append(element('p','Repair the editing windows or change which settings are protected. Save Protection separately. The settings challenge and website restrictions remain active.','setting-help'));
	if (locked) section.append(element('p','Read-only.','ed-locked'));
	section.append(setting,windows,surfaces.disclosure,access.disclosure);
	if (advanced) section.append(advanced.disclosure);
	section.append(errors); root.replaceChildren(section); summarize(); refreshClosedPeriods();
	return nextClock=>{clock=nextClock; if(savedProtection) savedWindow=windowState(savedProtection,clock); summarize();};
}
