import {SURFACES, protectionErrors, windowState, advancedSettingsChallenge, advancedSettingsChallengeHelp} from './workspace.mjs';
import {element, button, switchTrack} from './controls.mjs';
import {createWindowPlanner} from './window-planner.mjs';
import {makePasswordVerifier} from './demo-credentials.mjs';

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
export function renderProtection(root, {draft,clock,savedWindow,locked,changed,live = false,loadClosedPeriods,savedProtection,isCurrent=()=>true,pendingCredential=()=>{},recoveryReason}) {
	const p = draft.protection;
	const section = element('div',undefined,'ed-root');
	const setting = element('div',undefined,'stack');
	const toggle = checkbox('Protect settings on a schedule',p.enabled,v=>{p.enabled=v;update();},{id:'protection-enabled',asSwitch:true});
	const help = element('p','When protection is on, the selected settings are locked outside editing windows. Website access is unchanged.','setting-help');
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
	surfaces.body.append(choices,element('p',live?'Selected Firefox management pages will be restricted when Firefox permits it. This cannot make an extension uninstall-proof.':'Simulation only. This preview cannot block Firefox pages or prevent uninstalling an extension.','setting-help'));

	const access=detail('protection-access','Unlock settings with',locked || !!recoveryReason);
	const inherited=live ? advancedSettingsChallenge(draft.legacy?.options) : null;
	const inheritedHelp=inherited && element('p',advancedSettingsChallengeHelp,'setting-help');
	const modeLabel=element('label','Settings challenge','ed-field'), select=element('select'), wrapper=element('span');
	wrapper.dataset.slot='native-select-wrapper'; select.id='settings-access-mode'; wrapper.append(select); modeLabel.append(wrapper);
	for (const [value,label] of [['none',inherited?.label ?? 'No challenge'],['code','Random access code'],['password',live?'Settings password':'Sample password']]) {
		const opt=element('option',label); opt.value=value; select.append(opt);
	}
	select.value=p.accessMode ?? 'none';
	const passwordName=live?'password':'sample password';
	const passwordLabel=element('label',`New ${passwordName}`,'ed-field'), password=element('input');
	password.id='settings-new-password'; password.type='password'; password.autocomplete='new-password'; passwordLabel.append(password);
	const feedback=element('p',undefined,'setting-help'); feedback.setAttribute('role','status');
	const stage=button(`Set ${passwordName}`,async()=>{
		if(!password.value) { feedback.textContent=`Enter a ${passwordName} first.`; password.focus(); return; }
		stage.disabled=true;
		pendingCredential(1);
		try {
			const pending=makePasswordVerifier(password.value); password.value='';
			const hash=await pending;
			if(!stage.isConnected || select.value!=='password' || access.body.disabled || !isCurrent()) return;
			p.accessPassword=hash; feedback.textContent='Password staged.'; update();
		} catch { feedback.textContent=live?'Could not set this password. Try again.':'Could not set this password. Open the preview on localhost or HTTPS and try again.'; }
		finally { stage.disabled=false; pendingCredential(-1); }
	});
	const passwordRow=element('div',undefined,'row'); passwordRow.append(passwordLabel,stage);
	passwordRow.hidden=select.value!=='password';
	select.addEventListener('change',()=>{
		if(select.value==='none') delete p.accessMode; else p.accessMode=select.value;
		if(select.value!=='password') delete p.accessPassword;
		passwordRow.hidden=select.value!=='password'; password.value=''; feedback.textContent=''; update();
	});
	access.body.append(modeLabel,element('p',live?'A challenge adds a step before viewing or editing settings. Passing it never opens a closed editing window.':'A challenge adds a step before editing. It never opens a closed editing window. Use a sample password, not a real one. Reloading or moving the editing clock locks settings again.','ed-hint'),passwordRow,feedback);
	if(inheritedHelp) access.body.insertBefore(inheritedHelp,passwordRow);

	let closedPeriods, policyError='';
	function summarize() {
		access.value.textContent=select.selectedOptions[0].textContent;
		if(inheritedHelp) inheritedHelp.hidden=select.value!=='none';
		const selected=Object.keys(SURFACES).filter(key=>p.surfaces.includes(key));
		surfaces.value.textContent=selected.length===Object.keys(SURFACES).length ? 'All settings (including browser pages)' :
			selected.map(key=>SURFACES[key]).join(', ') || 'None';
		const problems=protectionErrors(p,live?{closedPeriods}:{config:draft});
		if(policyError) problems.push(policyError);
		errors.textContent=problems.join(' ');
		const state=problems.length ? null : windowState(p,clock);
		outcome.textContent=state && state.label!==savedWindow.label ? `After saving: ${state.label}.` : '';
		if(state && !state.open && savedWindow.open) outcome.textContent+=' Saving will lock the selected settings now.';
		else if(state && !p.enabled && !outcome.textContent) outcome.textContent='Editing windows are off. These times do not restrict when you can change settings.';
	}
	function update() { summarize(); changed(); }
	function membership(items,key,on) { const i = items.indexOf(key); if (on && i < 0) items.push(key); else if (!on && i >= 0) items.splice(i,1); }

	if (recoveryReason) section.append(element('p',`${recoveryReason} Repair the editing windows or their protected settings, then save Protection separately. The settings challenge and all website restrictions remain in force.`,'setting-help'));
	if (locked) section.append(element('p','Read-only. Unlock settings or return during an editing window to make changes.','ed-locked'));
	section.append(setting,windows,surfaces.disclosure,access.disclosure,errors); root.replaceChildren(section); summarize();
	if(loadClosedPeriods) loadClosedPeriods(draft).then(periods=>{
		if(section.isConnected) {closedPeriods=periods; summarize();}
	},error=>{
		if(section.isConnected) {policyError=error.message; summarize();}
	});
	return nextClock=>{clock=nextClock; if(savedProtection) savedWindow=windowState(savedProtection,clock); summarize();};
}
