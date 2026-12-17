import {sampleConfig} from './sample.mjs';
import {renderEditor,siteErrors,validateRules} from './editor.mjs';
import {renderPreview} from './preview.mjs';
import {savedBlockingRuleIds} from './editor-locks.mjs';
import {matchingEditor} from './matching-editor.mjs';
import {compileInstalledRules} from './installed-rules.mjs';
import {makePasswordVerifier,passwordProofs,randomAccessCode} from './demo-credentials.mjs';
import {renderReview} from './review.mjs';
import {renderProtection,list,validateAccessOptions} from './protection.mjs';
import {renderGeneralEditor} from './general-editor.mjs';
import {addAdvancedSet,generalErrors} from './general-options.mjs';
import {renderAdvancedEditor,validateAdvancedOptions} from './advanced-editor.mjs';
import {scheduleLabel} from './schedule-labels.mjs';
import {element as el,button} from './controls.mjs';
import {DAYS,SURFACES,initialClock,clockTime,dayNumber,timeValue,windowState,shared,changes,changeLockReason,onlyAdditions,settingsKey,advancedSettingsChallenge,advancedSettingsChallengeHelp,protectionErrors,current,openStore,nextVersion,enableRuleVersion,withCurrentAccess,classicSetName,missingClassicPasswords,classicPasswordProblem,withReplacementPasswords} from './workspace.mjs';

const $ = id => document.getElementById(id);
const draftKey = 'leechblock-preview:draft:v1';
const live = document.documentElement.dataset.settings === 'extension';
const sessionKey = live ? 'leechblock-settings:draft:v1' : draftKey;
let syncAction = live && ['#review-sync','#upload-sync'].includes(location.hash) ? location.hash : null;
const request = (op, fields = {}) => browser.runtime.sendMessage({type:'website-settings',op,...fields});
let liveChallenge, liveReadReason, liveLabel, liveProtectionRecovery, liveNotices = [], liveSnapshot, liveLockedSurfaces = new Set(), liveLockedSites = new Set(), connectionError = '', refreshing = false, liveEpoch = 0, preparingSave = false, liveBusy = false;
let managedOptions={}, managedSets=[], managedRevision;
let updateViewClock, heldDraft, editorReview, credentialWrites=0, overrideCount, updateOverrideCount;
let store, workspace, draft, base, clock = live ? 0 : initialClock, route = live ? {type:'site',id:null,view:'Rules'} : {type:'site',id:'youtube',view:'Rules'}, saving = false, navKey;
let bus, unlockedWith = null, lockedRuleIds = new Set();
let importId=null, liveImportApproval=null, importReviewing=false;
const saved = () => current(workspace);
const installed = config => live ? compileInstalledRules(config,{...config.legacy?.options,...managedOptions},managedSets,Object.keys(managedOptions)) : config;
const advancedSites = config => config.sites.filter(site=>site.classicPolicy);
function associatedSites(config,effective,siteId) {
	return advancedSites(effective).filter(site=>{
		const set=site.classicPolicy.set;
		return config.legacy?.members?.[set]?.includes(siteId) || config.rules.some(rule=>rule.legacySet===set && rule.members.includes(siteId));
	});
}
// Existing format-v1 profiles may still carry notices written before the
// single-engine cutover. Keep their feature-specific explanations.
const compatibilityNotice = text => text.replace(/\b(?:the )?original (?:(?:delay|period) )?(?:engine|evaluator)\b/gi,'advanced settings');
const editableGroups = (config,effective) => config.rules.filter(rule=>shared(rule) && !advancedSites(effective).some(site=>site.classicPolicy.managed && site.classicPolicy.set===rule.legacySet));
const origin = () => base === workspace.revision ? saved() : withCurrentAccess(workspace.versions.find(v => v.revision === base).config,saved());
const challengeLocked = () => live ? !workspace : settingsKey(saved().protection) !== null && unlockedWith !== settingsKey(saved().protection);
const access = () => ({unlockedWith:live && workspace ? settingsKey(saved().protection) : unlockedWith,lockedRuleIds});
const lockReason = diff => live && diff.some(d=>d.surfaces.some(s=>liveLockedSurfaces.has(s)) || d.entity==='sites' && liveLockedSites.has(d.id)) ? 'These settings are locked.' : changeLockReason(saved(),clock,liveProtectionRecovery && diff.every(d=>d.entity==='protection') ? [] : diff,access());
const importDiff=diff=>[{entity:'general',surfaces:['general']},...diff];
const canAdd = surface => !challengeLocked() && !liveLockedSurfaces.has(surface) && !liveProtectionRecovery;
const reviewAdditions = diff => !importId && diff.some(d=>d.surfaces.some(s=>(s==='sites' || s==='groups') && locked(s) && canAdd(s))) && onlyAdditions(saved(),draft);
const draftLockReason = diff => reviewAdditions(diff) ? '' : lockReason(importId ? importDiff(diff) : diff);
const needsImportReview=()=>!!importId && (liveImportApproval?.importId!==importId || liveImportApproval.base!==base);
const locked = surface => challengeLocked() || liveLockedSurfaces.has(surface) || !(surface==='protection' && liveProtectionRecovery) && !windowState(saved().protection,clock).open && saved().protection.surfaces.includes(surface);
const siteLocked = id => liveLockedSites.has(id) || saved().rules.some(r=>lockedRuleIds.has(r.id) && r.members.includes(id));
const domainsLocked = id => siteLocked(id) || locked('sites') && (!canAdd('sites') || saved().sites.some(site=>site.id===id));
function refreshRuleLocks() {
	if (!live) lockedRuleIds = savedBlockingRuleIds(saved(),clock);
}
function message(text, error = false) { $('notice').textContent=text; $('notice').dataset.error=String(error); }
function visibleError(e) { message(e.message || String(e),true); }
function clearImportDraft() {
	const id=importId;
	importId=liveImportApproval=null;
	if(id) return request('discard-import',{importId:id});
}
function remember() {
	if (!workspace) return;
	try {
		if (changes(origin(),draft).length) sessionStorage.setItem(sessionKey,JSON.stringify({format:2,base,draft,importId}));
		else {clearImportDraft()?.catch(visibleError); sessionStorage.removeItem(sessionKey);}
	} catch { message('Reloading will discard the draft. Save before closing this tab.',true); }
}
function updateStatus() {
	if(challengeLocked()) { $('draft-bar').hidden=true; return; }
	const diff = changes(origin(),draft), modified = diff.length > 0, conflict = base !== workspace.revision;
	const blocked = modified && draftLockReason(conflict ? changes(saved(),draft) : diff);
	$('draft-status').textContent = modified ? `${diff.length} unsaved ${diff.length === 1 ? 'change' : 'changes'}` : '';
	$('draft-caption').textContent = conflict ? 'Another version was saved. Compare in History.' : connectionError ? 'Reconnect to the extension to save.' : blocked ? `${blocked} Save manually after unlocking.` : needsImportReview() ? 'Review the import in History before saving.' : '';
	$('draft-bar').hidden = !modified;
	$('discard').disabled = !modified || saving || liveBusy; $('save').disabled = !modified || !!blocked || !!connectionError || saving || preparingSave || liveBusy || credentialWrites>0;
}
function pendingCredential(delta) {credentialWrites+=delta; updateStatus();}
function changed() {
	if (base!==workspace.revision && !changes(origin(),draft).length) {
		base=workspace.revision; draft=structuredClone(saved()); remember(); render();
		message('Loaded the latest settings.');
		return;
	}
	message(''); remember(); updateStatus(); renderNav();
	if (route.type === 'group') { const group=draft.rules.find(r=>r.id===route.id); if(group) $('view-title').textContent=group.name; }
	if (route.type === 'advanced') $('view-title').textContent=$('sidebar').querySelector('[aria-current="page"] .name').textContent;
}
function navigate(type,id,view='Rules') { route={type,id,view}; $('browse').setAttribute('aria-expanded','false'); message(''); render(); $('view-title').focus({preventScroll:true}); if (matchMedia('(max-width:50rem)').matches) $('view-title').scrollIntoView({block:'start'}); }
function navitem(type,id,name) {
	const b = button('',() => navigate(type,id),'navitem');
	if (type === route.type && id === route.id) b.setAttribute('aria-current','page'); b.append(el('span',name,'name')); return b;
}
function renderNav(effective=installed(draft)) {
	const groups = editableGroups(draft,effective), advanced=advancedSites(effective);
	const key = JSON.stringify([route.type,route.id,draft.sites.map(s => [s.id,s.name]),groups.map(g => [g.id,g.name]),advanced.map(s=>[s.id,s.name]),canAdd('sites'),canAdd('groups')]);
	if (navKey === key) return; navKey=key;
	const make = (name,items,action) => { const section=el('section',undefined,'navgroup'), itemsEl=el('div',undefined,'navitems'); itemsEl.append(...items); if (action) itemsEl.append(action); section.append(el('h2',name),itemsEl); return section; };
	const addWebsite = button('+ Add website',addSite,'addlink'), addPool = button('+ Add pool',addGroup,'addlink'); addWebsite.disabled=!canAdd('sites'); addPool.disabled=!canAdd('groups');
	$('sidebar').replaceChildren(
		make('Websites',draft.sites.map(s => navitem('site',s.id,s.name)),addWebsite),
		make('Shared rules',groups.map(r => navitem('group',r.id,r.name)),addPool),
		...(advanced.length ? [make('Advanced restrictions',advanced.map(s=>navitem('advanced',s.id,s.name)))] : []),
		make('Workspace',[navitem('protection','protection','Protection'),live ? navitem('general','general','General settings') : navitem('review','review','Review guide')])
	);
}
function clockRefresh() {
	const state=workspace ? windowState(saved().protection,clock) : null;
	const time=`${DAYS[dayNumber(clock)]} · ${clockTime(clock,clock%60 !== 0)}`;
	const gated=challengeLocked(), partialLock=liveLockedSurfaces.size>0 || liveLockedSites.size>0 || lockedRuleIds.size>0;
	let label=liveLabel || state?.label;
	if (connectionError) label='Settings status unavailable';
	else if (gated) label=liveReadReason || 'Settings locked';
	else if (!saved().protection.enabled) label=partialLock ? 'Some settings locked' : 'Settings unlocked';
	if ($('clock-now').textContent!==time) $('clock-now').textContent=time;
	if ($('window-status').textContent!==label) $('window-status').textContent=label;
	$('window-status').closest('section').dataset.locked=String(!!connectionError || gated || !state?.open || partialLock);
	if (!live) {
		$('clock-day').value=dayNumber(clock); $('clock-time').value=clockTime(clock,true);
		$('next-boundary').textContent=state.open ? 'Move to closing' : 'Move to next opening'; $('next-boundary').disabled=state.next === null;
	}
	const classicAccess=workspace?.config.legacy?.options?.oa;
	const key=workspace && (settingsKey(saved().protection) || live && classicAccess && classicAccess!=='0');
	$('settings-access').hidden=!!liveReadReason || !(liveChallenge || key);
	$('settings-access').textContent=challengeLocked() ? 'Unlock settings' : 'Lock settings';
	$('settings-access').disabled=!!connectionError || saving || liveBusy;
	return state;
}
function setClock(next) { clock=next; unlockedWith=null; render(); message(''); }
function render() {
	updateViewClock=updateOverrideCount=null;
	const gated=challengeLocked();
	if(gated && editorReview && $('confirm').open) $('confirm').close('cancel');
	$('sidebar').closest('aside').hidden=gated;
	if(gated) {
		clockRefresh(); navKey=null;
		$('view-title').textContent='Settings locked';
		$('domains').hidden=true; $('sections').replaceChildren(); $('draft-bar').hidden=true;
		$('sidebar').replaceChildren();
		$('content').replaceChildren(el('p',liveReadReason ? 'Unsaved changes remain in this tab.' : 'Unlock to view or edit settings. Unsaved changes remain in this tab.','setting-help'));
		return;
	}
	refreshRuleLocks();
	editorReview?.();
	const savedWindow=clockRefresh();
	const effective=installed(draft), savedEffective=installed(saved());
	let site = (route.type==='advanced' ? advancedSites(effective) : draft.sites).find(s => s.id === route.id), group = editableGroups(draft,effective).find(r => r.id === route.id);
	if ((['site','advanced'].includes(route.type) && !site) || (route.type==='group' && !group)) {
		site=draft.sites[0] || advancedSites(effective)[0];
		route=site ? {type:site.classicPolicy?'advanced':'site',id:site.id,view:'Rules'} : {type:'protection',id:'protection',view:'Rules'};
	}
	renderNav(effective); updateStatus();
	const {type,id,view}=route;
	$('view-title').textContent=['site','advanced'].includes(type) ? site.name : type==='group' ? group.name : type==='review' ? 'Review guide' : type==='general' ? 'General settings' : 'Protection';
	$('domains').hidden=type!=='site';
	if(type==='site') $('domains').textContent=`${domainsLocked(id) ? 'View' : 'Edit'} domains (${site.patterns.length})`;
	const sections=type==='general' ? ['Rules','Advanced','Import & export','History'] :
		['site','advanced'].includes(type) ? ['Rules','Preview','History'] : type==='review' ? [] : ['Rules','History'];
	const firstLabel=type==='general' ? 'General' : type==='protection' ? 'Editing windows' : 'Rules';
	$('sections').replaceChildren(...sections.map(v => {const b=button(v==='Rules' ? firstLabel : v,() => navigate(type,id,v)); if(v===view) b.setAttribute('aria-current','page'); return b;}));
	const root=$('content'); root.replaceChildren();
	const activeDraft=draft, isCurrent=()=>draft===activeDraft && route.type===type && route.id===id && route.view===view && !saving;
	if(type==='review') renderReview(root,navigate);
	else if(type==='general' && view!=='History') renderGeneral(root,effective);
	else if (view==='History') renderHistory(root);
	else if (view==='Preview') {
		const problems=validateRules(draft); if (problems.length) {root.append(el('h2','Resolve draft errors before previewing'),list(problems)); return;}
		const show=(pane,snapshot)=>renderPreview(pane,{draft:effective,saved:savedEffective,siteId:id,snapshot,live,refreshSnapshot:live ? reloadPreviewSnapshot : undefined,
			draftSyntheticSites:associatedSites(activeDraft,effective,id).map(s=>s.id),savedSyntheticSites:associatedSites(saved(),savedEffective,id).map(s=>s.id)});
		if(live && changes(saved(),draft).length) {
			const snapshot=liveSnapshot, pane=el('div','Comparing usage…');
			root.append(pane);
			// Compare both versions at the captured time, including usage restored
			// from History. Never publish a late reply into a different view.
			request('inspect-conversion',{draft,checkpoint:snapshot.checkpoint}).then(projection=>{
				if(pane.isConnected && isCurrent()) show(pane,{...snapshot,projection});
			}).catch(error=>{if(pane.isConnected) pane.replaceChildren(el('p',`Usage comparison failed: ${error.message}`),button('Retry comparison',render));});
		} else show(root,liveSnapshot);
	} else if (type==='protection') updateViewClock=renderProtection(root,{draft,clock,savedWindow,savedProtection:saved().protection,locked:locked('protection'),changed,live,isCurrent,pendingCredential,recoveryReason:liveProtectionRecovery,
		generalLocked:locked('general') || !!importId,managedOptions,
		loadClosedPeriods:live?({legacy,rules})=>request('protection-closed-periods',{
			options:legacy?.options,converted:legacy?.converted,rules:rules.filter(rule=>rule.legacySet)
		}):undefined});
	else {
		const surface=type==='group'?'groups':'sites';
		const advancedLocked=locked('sites') || locked('groups') || !!importId;
		updateViewClock=renderEditor(root,{draft,siteId:['site','advanced'].includes(type)?id:null,groupId:type==='group'?id:null,locked:locked(surface),lockedSite:type==='site' && siteLocked(id),lockedRuleIds,changed,isCurrent,pendingCredential,minuteOfDay:Math.floor(clock%86400/60),dayOfWeek:dayNumber(clock),openGroup:gid => navigate('group',gid),live,snapshot:liveSnapshot,savedConfig:saved(),refreshSnapshot:live ? reloadPreviewSnapshot : undefined,
			addOnly:canAdd(surface) && !savedWindow.open,
			enableRule:base===workspace.revision && !savedWindow.open && !liveLockedSurfaces.has(surface) ? enableLockedRule : undefined,
			effective,savedEffective,advancedOnly:type==='advanced',advancedSites:associatedSites(draft,effective,id),savedAdvancedSites:associatedSites(saved(),savedEffective,id),
			renderAdvanced:(panel,site,rule)=>{
				const readOnly=advancedLocked || lockedRuleIds.has(rule.id);
				if(readOnly) panel.append(el('p',importId?'Save or discard the import to edit advanced restrictions.':'This restriction is locked.','ed-locked'));
				renderAdvancedEditor(panel,{draft,site,rule,readOnly,changed});
			},
			addAdvanced:!advancedLocked && !locked('general') && !siteLocked(id) ? addAdvanced : undefined,
			openAdvanced:id=>navigate('advanced',id),openPreview:()=>navigate(type,id,'Preview')});
	}
	if(live && liveNotices.length && type!=='general') {
		const notice=el('p',undefined,'setting-help'), more=button('Review compatibility notices',()=>navigate('general','general','Advanced'));
		notice.append(more); root.prepend(notice);
	}
	if(liveProtectionRecovery && (type!=='protection' || view==='History')) {
		const notice=el('p',undefined,'setting-help'), repair=button('Review Protection',()=>navigate('protection','protection'));
		notice.append('No editing window is accessible. ',repair); root.prepend(notice);
	}
}
function recoverDraft() {
	try {
		const local=heldDraft || JSON.parse(sessionStorage.getItem(sessionKey)); heldDraft=null;
		if(local && workspace.versions.some(v=>v.revision===local.base)) {
			draft=local.format===2 ? local.draft : withCurrentAccess(local.draft,saved()); base=local.base; importId=live?local.importId ?? null:null; remember();
			message(local.format===2 ? 'Unsaved draft recovered.' : 'Draft recovered with current credentials. Re-enter any password changes.');
		}
	} catch {message('Draft recovery failed. Saved settings are unchanged.',true);}
}
function applyLiveLoad(reply) {
	clock=reply.clock;
	overrideCount=reply.overrideCount;
	liveChallenge=reply.challenge;
	liveReadReason=reply.readReason;
	liveLabel=reply.label;
	liveProtectionRecovery=reply.protectionRecovery;
	lockedRuleIds=new Set(reply.lockedRuleIds);
	liveLockedSurfaces=new Set(reply.lockedSurfaces);
	liveLockedSites=new Set(reply.lockedSiteIds);
	liveNotices=(reply.notices ?? []).map(compatibilityNotice);
	managedOptions=reply.managedOptions ?? {};
	managedSets=reply.managedSets ?? [];
	managedRevision=reply.managedRevision;
	connectionError='';
	liveImportApproval=reply.importApproval ?? null;
	if(!reply.workspace) {
		remember();
		if(workspace && changes(origin(),draft).length) heldDraft={format:2,base,draft,importId};
		workspace=draft=base=liveSnapshot=null;
		return;
	}
	const previous=workspace, wasDirty=previous && changes(origin(),draft).length>0;
	workspace=reply.workspace;
	liveSnapshot={capturedAt:reply.checkpoint?.time ?? reply.capturedAt,seeds:reply.seeds,checkpoint:reply.checkpoint,sites:reply.liveSites};
	if(!previous || !wasDirty) {
		base=workspace.revision;
		importId=null;
		draft=structuredClone(saved());
		if(!previous) recoverDraft();
	}
}
function cancelReview() {
	if($('confirm').open && (!editorReview || challengeLocked())) $('confirm').close('cancel');
}
async function executeLive(op,fields) {
	if(liveBusy || saving) return false;
	liveBusy=true; liveEpoch++;
	clockRefresh(); updateStatus();
	try {
		applyLiveLoad(await request(op,fields));
		render();
		return true;
	} finally {liveBusy=false; liveEpoch++; clockRefresh(); updateStatus();}
}
async function withStableDraft(action) {
	liveBusy=true; liveEpoch++; updateStatus(); clockRefresh(); $('workspace').inert=$('sidebar').inert=true;
	try {return await action();}
	finally {liveBusy=false; liveEpoch++; $('workspace').inert=$('sidebar').inert=false; updateStatus(); clockRefresh();}
}
async function replaceDraft(config,revision) {
	if(saving || preparingSave || liveBusy) throw Error('Finish the review before replacing the draft.');
	await withStableDraft(async()=>{
		if(importId) await request('discard-import',{importId});
		importId=liveImportApproval=null;
		draft=structuredClone(config); base=revision; remember(); render();
	});
}
async function refreshLive() {
	if(refreshing || saving || liveBusy) return;
	refreshing=true;
	const epoch=liveEpoch;
	try {
		const status=await request('status');
		if(epoch!==liveEpoch || saving || liveBusy) return;
		const gating=!!(status.challenge || status.readReason);
		const windowWasOpen=workspace && windowState(saved().protection,clock).open;
		const wasLocked=lockedRuleIds;
		const oldClock=clock, hadError=!!connectionError;
		if(gating!==challengeLocked() || (!gating && (workspace?.revision!==status.revision || managedRevision!==status.managedRevision))) {
			const hadDraft=workspace && changes(origin(),draft).length>0;
			const reply=await request('load');
			if(epoch!==liveEpoch || saving || liveBusy) return;
			applyLiveLoad(reply); cancelReview(); render();
			message(challengeLocked() ? '' : hadDraft ? 'Draft retained. Review changes in History.' : 'Loaded the latest settings.',!!hadDraft && !challengeLocked());
			return;
		}
		const priorReadReason=liveReadReason, priorSurfaces=liveLockedSurfaces, priorSites=liveLockedSites, priorChallenge=liveChallenge, priorRecovery=liveProtectionRecovery;
		clock=status.clock; liveChallenge=status.challenge; liveReadReason=status.readReason;
		if(overrideCount!==status.overrideCount) {
			overrideCount=status.overrideCount;
			updateOverrideCount?.(overrideCount);
		}
		liveProtectionRecovery=status.protectionRecovery;
		liveLockedSurfaces=new Set(status.lockedSurfaces);
		liveLockedSites=new Set(status.lockedSiteIds);
		const approvalChanged=liveImportApproval?.importId!==status.importApproval?.importId || liveImportApproval?.base!==status.importApproval?.base;
		liveImportApproval=status.importApproval ?? null;
		liveLabel=status.label; lockedRuleIds=new Set(status.lockedRuleIds);
		connectionError='';
		const windowChanged=workspace && windowWasOpen!==windowState(saved().protection,clock).open;
		const rulesChanged=wasLocked.size!==lockedRuleIds.size || [...wasLocked].some(id=>!lockedRuleIds.has(id));
		const surfacesChanged=priorSurfaces.size!==liveLockedSurfaces.size || [...priorSurfaces].some(surface=>!liveLockedSurfaces.has(surface));
		const sitesChanged=priorSites.size!==liveLockedSites.size || [...priorSites].some(site=>!liveLockedSites.has(site));
		if(windowChanged || rulesChanged || surfacesChanged || sitesChanged || approvalChanged || priorReadReason!==liveReadReason || priorRecovery!==liveProtectionRecovery || JSON.stringify(priorChallenge)!==JSON.stringify(liveChallenge)) {
			cancelReview(); render();
			message('Editing permissions changed. Unsaved changes remain in this tab.');
		} else {
			clockRefresh();
			if(hadError) {updateStatus(); editorReview?.(); message('Settings connection restored.');}
			if(Math.floor(oldClock/60)!==Math.floor(clock/60)) updateViewClock?.(clock);
		}
	} catch(e) {
		if(epoch===liveEpoch && !saving) {
			const first=!connectionError;
			connectionError=e.message || String(e); clockRefresh(); updateStatus();
			editorReview?.();
			if(first) message(`Could not refresh settings status. ${connectionError}`,true);
		}
	} finally {refreshing=false;}
}
async function reloadPreviewSnapshot() {
	try {if(await executeLive('load')) message('Usage snapshot updated.');}
	catch(e) {visibleError(e);}
}
function replacementFields(box,config,missing) {
	const inputs=missing.map(({kind,id,key})=>{
		let label;
		if(kind==='website') label=`${config.sites.find(site=>site.id===id).name} · replacement website password`;
		else if(kind==='settings') label='New settings password';
		else {
			const options=config.legacy.options;
			const shared={password:'Shared access password',orp:'Override password',orcode:'Override code'};
			const set=key.slice('passwordSetSpec'.length);
			label=shared[key] ?? `${classicSetName(options['setName'+set],set)} · replacement set password`;
		}
		const input=field(box,label,'');
		input.type='password'; input.autocomplete='new-password';
		return input;
	});
	return async()=>{
		const values=inputs.map(input=>{const value=input.value; input.value=''; return value;});
		for(const [i,{kind}] of missing.entries()) {
			if(kind!=='advanced') values[i]=await makePasswordVerifier(values[i]);
		}
		return values;
	};
}
async function reviewImport(op,fields,title,retained=false) {
	if(importReviewing || locked('general') || !workspace || liveBusy || saving || preparingSave) return;
	importReviewing=true;
	const revision=workspace.revision, original=structuredClone(draft), originalImportId=importId;
	const unchanged=()=>workspace && workspace.revision===revision && importId===originalImportId && !saving && !preparingSave && !liveBusy && !changes(original,draft).length;
	let candidate, comparison, accepted=false;
	try {
		const preview=await request(op,fields);
		({candidate}=preview);
		if(!unchanged()) throw Error('Settings or draft changed. Review the import again.');
		const {config,notices,missingPasswords}=preview, diff=changes(saved(),config), box=el('div');
		box.append(el('p',retained ? 'Changes since the last save, including draft edits:' : 'This import replaces the draft, not the saved settings.'));
		if(preview.syncSource) box.append(el('p',preview.syncSource==='classic'?'Source: Classic Sync backup.':'Source: website settings backup.'));
		let readPasswords;
		if(missingPasswords) {
			box.append(el('p','Enter replacements for missing passwords or codes.'));
			readPasswords=replacementFields(box,config,missingPasswords);
		}
		if(notices.length) box.append(list(notices.map(compatibilityNotice)));
		box.append(diff.length ? list(diff.map(d=>d.text)) : el('p','Matches saved settings.'));
		const decision=dialog(title,box,retained?'Keep edited draft':'Use as draft');
		comparison=box;
		if(preview.syncSource && box.closest('dialog[open]')) {
			$('dialog-accept').disabled=true;
			await request('sync-presented',{candidate});
			if(box.closest('dialog[open]')) $('dialog-accept').disabled=false;
		}
		if(!await decision) return;
		if(!unchanged() || locked('general')) throw Error('Settings or editing permissions changed. Review the import again.');
		const reason=lockReason(importDiff(diff)); if(reason) throw Error(reason);
		await withStableDraft(async()=>{
			const replacements=await readPasswords?.();
			liveImportApproval=await request('accept-import',{candidate,replacements});
			accepted=true; importId=liveImportApproval.importId;
			draft=missingPasswords ? withReplacementPasswords(config,missingPasswords,replacements) : config;
			base=revision; remember(); render();
		});
		message(retained?'Import reviewed. Draft edits retained.':'Settings staged as a draft.');
	} catch(e) {
		comparison?.closest('dialog[open]')?.close('cancel');
		visibleError(e);
	}
	finally {
		importReviewing=false;
		if(candidate && !accepted) request('cancel-import',{candidate}).catch(visibleError);
	}
}
function addAdvanced(site) {
	try {
		const set=addAdvancedSet(draft,site);
		const added=advancedSites(installed(draft)).find(s=>s.classicPolicy.set===set);
		remember();
		navigate('advanced',added.id);
		message('Restriction added but disabled. Check matching rules and schedule before enabling.');
	} catch(error) { visibleError(error); }
}
function renderGeneral(root,effective) {
	const readOnly=locked('general');
	if(readOnly) root.append(el('p','General settings are locked.','ed-locked'));
	if(route.view==='Import & export') return renderTransfers(root,readOnly);
	if(importId) root.append(el('p','Save or discard the import to edit general settings.','ed-locked'));
	const advanced=route.view==='Advanced';
	updateOverrideCount=renderGeneralEditor(root,{draft,effective,saved:saved(),overrideCount,readOnly:readOnly || !!importId,
		managedOptions,changed,advanced,openProtection:()=>navigate('protection','protection'),
		openSite:id=>navigate(draft.sites.some(s=>s.id===id)?'site':'advanced',id)});
	if(!advanced) return;
	const notices=el('section',undefined,'card');
	if(liveNotices.length) {
		notices.append(el('h2','Compatibility notices'),list(liveNotices));
		root.append(notices);
	}
	const compatibility=el('section',undefined,'card stack'), classic=el('a','Open Classic editor');
	classic.href='/options.html';
	compatibility.append(el('h2','Block sets and hosted lists'),el('p','Use Classic to reorder block sets or maintain hosted lists. Save first; drafts are not shared.'),classic);
	root.append(compatibility);
}
function renderTransfers(root,readOnly) {
	const files=el('section',undefined,'card stack settings-transfer');
	files.append(el('h2','Settings file'),el('p','Imports replace the draft. Exports include only saved settings, not usage or browsing history.'));
	const input=el('input'); input.type='file'; input.accept='.json,.txt,application/json,text/plain'; input.disabled=readOnly;
	const fileLabel=el('label','Import file'); fileLabel.append(input);
	const text=el('textarea'); text.rows=4; text.placeholder='Settings JSON or Classic export'; text.disabled=readOnly;
	const textLabel=el('label','Or paste settings'); textLabel.append(text);
	const inspect=button('Review import',async()=>{
		try {
			const content=input.files[0] ? await input.files[0].text() : text.value;
			if(!content.trim()) throw Error('Select a file or paste settings.');
			await reviewImport('inspect-import',{text:content},'Review imported settings');
		} catch(e) {visibleError(e);}
	});
	inspect.disabled=readOnly;
	const passwords=el('input'); passwords.type='checkbox';
	const passwordLabel=el('label',undefined,'ed-check'); passwordLabel.append(passwords,'Include passwords in export');
	const exportButton=button('Download saved settings',async()=>{
		try {
			const value=await request('export',{includePasswords:passwords.checked});
			const url=URL.createObjectURL(new Blob([value],{type:'application/json'}));
			const link=el('a'); link.href=url; link.download='leechblock-settings.json'; link.click();
			setTimeout(()=>URL.revokeObjectURL(url),1000);
			passwords.checked=false; message('Saved settings exported.');
		} catch(e) {visibleError(e);}
	});
	files.append(fileLabel,textLabel,inspect,passwordLabel,exportButton); root.append(files);
	const sync=el('section',undefined,'card stack');
	sync.append(el('h2','Browser sync'),el('p','Synced settings open as a draft. If both website and Classic backups exist, review both before uploading.'));
	const syncRead=button('Review synced settings',()=>reviewImport('sync-read',{},'Review synced settings'));
	const classicSyncRead=button('Review Classic synced settings',()=>reviewImport('sync-read',{source:'classic'},'Review Classic synced settings'));
	const syncWrite=button('Upload saved settings',async()=>{
		const revision=workspace?.revision;
		try {
			if(!await dialog('Upload saved settings to browser sync?',el('p','This replaces the website backup only. Passwords, access codes, and unsaved changes are excluded. Other profiles may require new passwords. Classic settings and counters are preserved.'),'Upload saved settings')) return;
			if(!workspace || workspace.revision!==revision || locked('general')) throw Error('Settings or editing permissions changed. Review sync again.');
			await request('sync-write',{base:revision}); message('Saved settings uploaded to browser sync.');
		} catch(e) {visibleError(e);}
	});
	syncRead.disabled=classicSyncRead.disabled=syncWrite.disabled=readOnly;
	sync.append(syncRead,classicSyncRead,syncWrite); root.append(sync);
	if(syncAction) {
		const control=syncAction==='#review-sync'?syncRead:syncWrite;
		syncAction=null; history.replaceState(null,'',location.pathname+location.search);
		queueMicrotask(()=>{sync.scrollIntoView({block:'center'}); if(!control.disabled){control.focus();control.click();}});
	}
}
function dialog(title,content,accept,refreshEditor) {
	const d=$('confirm'); if(d.open) return Promise.resolve(false);
	$('dialog-title').textContent=title; $('dialog-body').replaceChildren(content);
	$('dialog-accept').textContent=accept || ''; $('dialog-accept').hidden=!accept; $('dialog-accept').disabled=!accept;
	d.querySelector('[value=cancel]').textContent=accept ? 'Cancel' : 'Close';
	editorReview=refreshEditor;
	d.returnValue='cancel'; return new Promise(resolve => {
		d.addEventListener('close',() => {const accepted=d.returnValue==='ok'; editorReview=null; $('dialog-body').replaceChildren(); resolve(accepted);},{once:true});
		d.showModal();
		editorReview?.();
	});
}
async function confirmProtection(beforeConfig, afterConfig, otherChanges) {
	const before=beforeConfig.protection, after=afterConfig.protection;
	const toggled=before.enabled!==after.enabled, state=windowState(after,clock);
	const added=after.surfaces.filter(s=>!before.surfaces.includes(s)), removed=before.surfaces.filter(s=>!after.surfaces.includes(s));
	const locksNow=!state.open && (windowState(before,clock).open || added.length>0);
	const beforeKey=settingsKey(before), key=settingsKey(after);
	const beforeInherited=live && !beforeKey ? advancedSettingsChallenge(beforeConfig.legacy?.options) : null;
	const inherited=live && !key ? advancedSettingsChallenge(afterConfig.legacy?.options) : null;
	const challengeChanged=key!==beforeKey || inherited?.mode!==beforeInherited?.mode || inherited?.value!==beforeInherited?.value;
	const box=el('div',undefined,'protection-confirm'), facts=el('dl');
	const fact=(label,value)=>facts.append(el('dt',label),el('dd',value));
	// Compare individual windows as a multiset: reordering is not an edit.
	const windows=new Map();
	for (const [schedule,sign] of [[before.windows,-1],[after.windows,1]]) for (const w of schedule) {
		const label=scheduleLabel([w]);
		windows.set(label,(windows.get(label) || 0)+sign);
	}
	for (const [label,count] of windows) if(count) {
		fact(count>0?'Window added':'Window removed',Math.abs(count)===1?label:`${label} (×${Math.abs(count)})`);
	}
	const windowsChanged=facts.childElementCount>0;
	if(added.length) fact('Added to protection',added.map(s=>SURFACES[s]).join(', '));
	if(removed.length) fact('Removed from protection',removed.map(s=>SURFACES[s]).join(', '));
	if(challengeChanged) fact('Settings access',inherited?`${inherited.label} required`:!key?'Challenge removed':after.accessMode==='code'?'Random access code required':'New settings password required');
	const blackout=afterConfig.legacy?.options?.apt || '';
	if(blackout!==(beforeConfig.legacy?.options?.apt || '')) fact('Settings unavailable daily',blackout || 'No blackout periods');

	let title='Save protection changes?', action='Save changes';
	if(toggled) {
		title=`Turn ${after.enabled?'on':'off'} scheduled editing protection?`;
		action=`Save and turn ${after.enabled?'on':'off'}`;
	} else if(windowsChanged && !added.length && !removed.length && !challengeChanged) {
		title='Save editing windows?'; action='Save windows';
	}
	if(locksNow) {
		box.append(el('p',`Saving will lock the selection immediately. ${state.label}.`));
		action='Save and lock now';
	} else if(toggled && after.enabled) {
		box.append(el('p',`${state.label}.`));
	} else if(!after.enabled && (toggled || windowsChanged)) {
		box.append(el('p',after.windows.length
			?'Editing windows remain saved but inactive. This does not affect website blocking.'
			:'Disabling the editing schedule does not affect website blocking.'));
	}
	if(challengeChanged && (key || inherited)) box.append(el('p','This tab will lock when you save.'));
	if(inherited) box.append(el('p',advancedSettingsChallengeHelp,'setting-help'));
	if(after.enabled || after.surfaces.some(s=>s.startsWith('about:'))) {
		box.append(el('p',after.enabled?'Locked outside editing windows:':'Selected but not locked by this schedule:'),
			list(after.surfaces.map(s=>SURFACES[s])));
		if(live && after.surfaces.some(s=>s.startsWith('about:'))) box.append(el('p','Firefox limits access to management pages. LeechBlock cannot prevent removal.','setting-help'));
	}
	if(facts.children.length) box.append(facts);
	else if(!toggled) box.append(el('p','Settings access will change.'));
	if(otherChanges) box.append(el('small',`Also saves ${otherChanges} other ${otherChanges===1?'change':'changes'}.`));
	if(!challengeChanged || inherited?.mode!=='password') return dialog(title,box,action);

	const password=field(box,importId?'Confirm imported access password':'Confirm shared access password',''), feedback=el('p',undefined,'field-error'), accept=$('dialog-accept');
	password.required=false; password.type='password'; password.autocomplete='off'; password.spellcheck=false;
	feedback.id='advanced-password-feedback'; feedback.setAttribute('role','status');
	password.setAttribute('aria-describedby',feedback.id);
	box.append(feedback);
	if(afterConfig.legacy.options.prevPastePassword) password.addEventListener('paste',event=>event.preventDefault());
	password.addEventListener('input',()=>{
		accept.disabled=password.value!==inherited.value;
		const hint=password.value && accept.disabled ? 'The access password did not match.' : '';
		if(feedback.textContent!==hint) feedback.textContent=hint;
	});
	const decision=dialog(title,box,action);
	accept.disabled=true;
	try { return await decision; }
	finally { password.value=''; }
}
async function toggleAccess() {
	if (live) {
		if (!challengeLocked()) {
			if(await executeLive('lock')) message('Settings locked in this tab.');
			return;
		}
		const challenge=liveChallenge, box=el('div');
		if (!challenge) throw Error('The settings challenge is unavailable. Reload settings.');
		if (challenge.mode==='code') {
			if(challenge.asImage) {
				box.append(el('p','Enter the code below:'));
				const canvas=el('canvas'), ctx=canvas.getContext('2d'), lines=challenge.code.match(/.{1,32}/g);
				canvas.setAttribute('role','img'); canvas.setAttribute('aria-label','Access code image');
				const ratio=devicePixelRatio, font='16px monospace';
				ctx.font=font;
				const width=Math.ceil(ctx.measureText(lines[0]).width)+16, height=lines.length*22+16;
				canvas.width=Math.ceil(width*ratio); canvas.height=Math.ceil(height*ratio);
				canvas.style.width=`${width}px`; canvas.style.maxWidth='100%'; canvas.style.height='auto';
				ctx.scale(ratio,ratio); ctx.fillStyle='#fff'; ctx.fillRect(0,0,width,height);
				ctx.font=font; ctx.fillStyle='#000';
				for(const [i,line] of lines.entries()) ctx.fillText(line,8,22*(i+1));
				box.append(canvas);
			} else box.append(el('p',`Enter this code: ${challenge.code}`));
		}
		const input=field(box,challenge.mode==='code' ? 'Access code' : 'Settings password','');
		input.type=challenge.mode==='password' && challenge.hidePassword!==false ? 'password' : 'text'; input.autocomplete='off'; input.spellcheck=false;
		if(challenge.preventPaste) input.addEventListener('paste',e=>e.preventDefault());
		const accepted=await dialog('Unlock settings',box,'Unlock'), value=input.value;
		input.value='';
		if (accepted) {
			if(!await executeLive('unlock',{value})) return;
			if (challengeLocked()) throw Error('The password or code did not match.');
			message('Tab unlocked. Editing windows and rule locks still apply.');
		}
		return;
	}
	if (!challengeLocked()) { unlockedWith=null; render(); message('Settings locked in this tab.'); return; }
	const p=saved().protection, key=settingsKey(p), box=el('div');
	const code=p.accessMode==='code' ? randomAccessCode() : null;
	if (code) box.append(el('p',`Enter this code: ${code}`));
	const input=field(box,code ? 'Access code' : 'Sample settings password','');
	input.type=code ? 'text' : 'password'; input.autocomplete='off'; input.spellcheck=false;
	const accepted=await dialog('Unlock settings',box,'Unlock');
	const value=input.value; input.value='';
	if (!accepted) return;
	const valid=code ? value===code : (await passwordProofs(value,[p.accessPassword])).length>0;
	if (!valid || key!==settingsKey(saved().protection)) { message('The password or code did not match.',true); return; }
	unlockedWith=key; render(); message('Tab unlocked. Editing windows and rule locks still apply.');
}
function field(box,name,placeholder) {
	const label=el('label',name), input=el('input'); input.required=true; input.placeholder=placeholder; label.append(input); box.append(label); return input;
}
async function editDomains() {
	if(!workspace || $('confirm').open) return;
	const site=draft.sites.find(s=>s.id===route.id), readOnly=domainsLocked(site.id), box=el('fieldset',undefined,'domain-fields');
	const name=field(box,'Website name',''); name.value=site.name; name.readOnly=readOnly;
	const multiline=(label,lines)=>{
		const wrapper=el('label',label), input=el('textarea'); input.rows=3; input.value=lines.join('\n'); input.readOnly=readOnly;
		input.setAttribute('aria-describedby','domain-format'); input.dataset.domainField=''; wrapper.append(input); box.append(wrapper); return input;
	};
	const patterns=multiline('Matching domains',site.patterns), exceptions=multiline('Exceptions',site.exceptions);
	const hint=el('small','One pattern per line. * matches all websites. Example exception: example.org/work/*'); hint.id='domain-format';
	const error=el('p',undefined,'field-error'); error.setAttribute('aria-live','polite');
	const lines=input=>input.value.split(/\r?\n/).map(v=>v.trim()).filter(Boolean);
	box.append(hint);
	if(associatedSites(draft,installed(draft),site.id).length) {
		box.append(el('p','Domain changes do not affect associated advanced restrictions.','setting-help'));
	}
	const extra=matchingEditor(box,site,{readOnly,onChange:()=>{if(box.isConnected && $('confirm').open) validate();}});
	box.append(error);
	const values=()=>({name:name.value.trim(),patterns:lines(patterns),exceptions:lines(exceptions),...extra.read()});
	const keys=Object.keys(values()), sameFields=target=>keys.every(key=>JSON.stringify(site[key])===JSON.stringify(target[key])) && site.legacyMatch===target.legacyMatch;
	function check() {
		const target=draft?.sites.find(s=>s.id===site.id);
		const lockedNow=!workspace || challengeLocked() || domainsLocked(site.id);
		const patch=values();
		const problems=connectionError ? ['Extension disconnected. Wait for reconnection.'] :
			lockedNow ? ['Domain editing is locked. Entries retained.'] :
			!target || !sameFields(target) ? ['Website settings changed. Reopen the domain editor.'] :
			siteErrors({...target,...patch});
		return {target,patch,problems,lockedNow};
	}
	function validate() {
		if(!box.isConnected || !$('confirm').open || readOnly) return;
		const {problems,lockedNow}=check();
		box.disabled=lockedNow;
		error.textContent=problems.join(' '); $('dialog-accept').disabled=problems.length>0;
	}
	if(!readOnly) box.addEventListener('input',validate);
	if(!await dialog(`Domains for ${site.name}`,box,readOnly ? null : 'Apply to draft',validate) || readOnly) return;
	const {target,patch,problems}=check();
	if(problems.length) {message(problems.join(' '),true);return;}
	for(const key of Object.keys(patch)) if(patch[key]===undefined) delete target[key]; else target[key]=patch[key];
	changed(); render();
}
async function addDialog(title,box,accept,surface) {
	const revision=workspace.revision, activeDraft=draft;
	const error=el('p',undefined,'field-error'); error.setAttribute('aria-live','polite'); box.append(error);
	const problem=readOnly=>readOnly ? `${SURFACES[surface]} are locked. Entries retained.` :
		connectionError ? 'Extension disconnected. Wait for reconnection.' :
		workspace.revision!==revision || draft!==activeDraft ? 'Settings changed. Reopen this form.' : '';
	if(!await dialog(title,box,accept,()=>{
		if(!box.isConnected || !$('confirm').open) return;
		box.disabled=!canAdd(surface);
		const text=problem(box.disabled);
		if(error.textContent!==text) error.textContent=text;
		$('dialog-accept').disabled=!!text;
	})) return false;
	const text=problem(!canAdd(surface));
	if(text) {message(text,true); return false;}
	return true;
}
async function addSite() {
	const box=el('fieldset'), name=field(box,'Website name','Example'), pattern=field(box,'Domain or URL pattern','example.org');
	if(!await addDialog('Add a website',box,'Add website','sites')) return;
	const site={id:crypto.randomUUID(),name:name.value.trim(),patterns:[pattern.value.trim()],exceptions:[],basis:'focused'};
	draft.sites.push(site); changed(); navigate('site',site.id);
}
async function addGroup() {
	const box=el('fieldset'), name=field(box,'Pool name','Shared allowance'); box.append(el('p','Select websites to share this allowance.'));
	const selected=[];
	for(const site of draft.sites) {const label=el('label'), input=el('input'); input.type='checkbox'; input.value=site.id; selected.push(input); label.append(input,' '+site.name);box.append(label);}
	if(!await addDialog('Add a shared allowance',box,'Create pool','groups')) return;
	const members=selected.filter(input => input.checked).map(input => input.value);
	if(!members.length) {message('Select at least one website to create a pool.',true); return;}
	const rule={id:crypto.randomUUID(),name:name.value.trim(),shared:true,members,kind:'budget',enabled:true,schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}],amount:240,period:1440,method:'fixed',offset:0,rollover:false,earn:1,away:3,awayBasis:'left',grants:[]};
	draft.rules.push(rule); changed(); navigate('group',rule.id);
}
async function reviewRestoredPasswords(target, diff, title, accept, {always=false, retained=false}={}) {
	const options=target.legacy?.options, missing=missingClassicPasswords(options,saved().legacy?.options);
	const websites=target.sites.filter(site=>site.blockAction==='password' && !site.blockPassword);
	if(!always && !missing.length && !websites.length) return target;
	const box=el('div');
	box.append(list(diff.map(d=>d.text)));
	const sharedPasswords=missing.filter(({kind})=>kind!=='set');
	if(sharedPasswords.length) {
		box.append(list(sharedPasswords.map(problem=>classicPasswordProblem(options,problem))));
		const link=el('a','Classic editor');
		link.href='/options.html';
		const tip=el('p','Password entry is unavailable until the missing passwords are set. Save them in ');
		tip.append(link,' → General (Show Full Options if needed). Return to History and ',
			always ? 'retry the restore.' : 'review the draft again.');
		box.append(tip);
	}
	const blocked=retained && sharedPasswords.length>0;
	const fields=blocked ? [] : [
		...missing.filter(({kind})=>kind==='set').map(({key})=>({kind:'advanced',key})),
		...websites.map(({id})=>({kind:'website',id})),
	];
	if(fields.length) box.append(el('p','Enter replacements for missing passwords.'));
	const readPasswords=replacementFields(box,target,fields);
	if(!await dialog(title,box,blocked?null:accept)) return null;
	return fields.length ? withReplacementPasswords(target,fields,await readPasswords()) : target;
}
function renderHistory(root) {
	const info=el('details',undefined,'context-note'); info.append(el('summary','Version contents'),el('p','Versions exclude passwords, usage, browsing history, and clock changes. Restoring a draft keeps the current access challenge and passwords. Missing passwords must be set before saving.')); root.append(info);
	if (base !== workspace.revision || needsImportReview()) {
		const revision=workspace.revision, conflict=base!==revision, original=draft, retainedId=importId;
		const rebased=conflict?withCurrentAccess(draft,saved()):draft, card=el('section',undefined,'card'), diff=changes(saved(),rebased);
		const acknowledge=button(conflict?'Keep draft for latest version':'Review retained import',async()=>{
			if($('confirm').open || saving || preparingSave || liveBusy || importReviewing) return;
			const reviewed=await reviewRestoredPasswords(rebased,diff,`Review draft against version ${revision}`,'Keep draft',{retained:!!retainedId});
			if(!reviewed) return;
			if(!workspace || workspace.revision!==revision || draft!==original || importId!==retainedId) {
				message('Settings or draft changed. Compare again.',true); return;
			}
			if(retainedId) {
				await reviewImport('review-retained-import',{importId:retainedId,base:revision,draft:reviewed},'Review retained import',true);
			} else {
				draft=structuredClone(reviewed); base=revision; remember(); render(); message('Draft retained for the latest version. Changes remain unsaved.');
			}
		});
		acknowledge.disabled=!!importId && !!lockReason(importDiff(diff));
		card.append(el('h3',`Review draft against version ${revision}`));
		if(conflict) card.append(el('p','Saving this draft overwrites the differences below. The current access challenge and saved passwords are retained. Re-enter any password changes after review.'));
		if(importId) card.append(el('p','Review the import again to keep draft edits.'));
		card.append(list(diff.map(d=>d.text)),acknowledge); root.append(card);
	}
	for (let i=workspace.versions.length-1;i>=0;i--) {
		const v=workspace.versions[i], revision=workspace.revision, target=withCurrentAccess(v.config,saved());
		const card=el('article',undefined,'card'), head=el('div',undefined,'version-head'), diff=changes(draft,target);
		head.append(el('h3',`Version ${v.revision}${v.revision===workspace.revision ? ' · Current' : ''}`),el('span',v.date ? new Date(v.date).toLocaleString() : live ? 'Initial configuration' : 'Sample baseline','muted'));
		card.append(head,list(v.summary));
		const info=el('details'), summary=el('summary','Compare with draft'); info.append(summary, diff.length ? list(diff.map(d => d.text)) : el('p','Matches the draft.')); card.append(info);
		const restore=button('Restore as draft',async () => {
			const restored=await reviewRestoredPasswords(target,diff,`Restore version ${v.revision} as a draft?`,'Restore draft',{always:true});
			if(!restored) return;
			if(!workspace || workspace.revision!==revision) {message('Settings changed or locked. Review the restore again.',true);return;}
			const reason=lockReason(diff); if(reason) {message(reason,true); return;}
			try {await replaceDraft(restored,revision); message('Version staged as a draft.');} catch(e) {visibleError(e);}
		}); restore.disabled=!diff.length || !!lockReason(diff); card.append(restore); root.append(card);
	}
}
async function refresh() {
	if(live) return refreshLive();
	if (!store || !workspace) return;
	const latest=await store.load(); if(latest.revision<=workspace.revision) return;
	const clean=!changes(origin(),draft).length; workspace=latest;
	if(clean) {base=latest.revision;draft=structuredClone(current(latest));}
	if(unlockedWith!==settingsKey(saved().protection)) unlockedWith=null;
	render(); message(clean?'Loaded the latest settings.':'Draft retained. Review changes in History.',!clean);
}
function nextOpening() {
	const {next}=windowState(saved().protection,clock);
	return next===null ? 'the next editing window' : `${DAYS[dayNumber(next)]} at ${clockTime(next,next%60!==0)}`;
}
function confirmAdditions(diff) {
	const box=el('div',undefined,'protection-confirm');
	box.append(el('p',`Enabled restrictions take effect immediately. Protected additions cannot be edited or removed until ${nextOpening()}.`),
		list(diff.map(change=>change.text)));
	return dialog('Save while settings are locked?',box,'Save additions');
}
async function enableLockedRule(rule,summary,members) {
	if(saving || preparingSave || liveBusy || importReviewing || credentialWrites || $('confirm').open) return;
	if(connectionError) {message('Extension disconnected. Wait for reconnection.',true);return;}
	const expected=base, original=draft;
	const opening=nextOpening();
	const box=el('div',undefined,'protection-confirm');
	box.append(el('p',`${members} · ${summary}`,'setting-help'),
		el('p',`This restriction takes effect immediately and cannot be turned off until ${opening}.`));
	if(changes(saved(),draft).length) box.append(el('p','Only the saved rule applies. Draft changes remain unsaved.','setting-help'));
	if(!await dialog(`Turn on “${rule.name}”?`,box,'Turn on')) return;
	try {
		if(connectionError || !workspace || expected!==workspace.revision || original!==draft) throw Error('Settings changed. Review the restriction and try again.');
		await withStableDraft(async()=>{
			if(live) applyLiveLoad(await request('enable-rule',{base:expected,ruleId:rule.id}));
			else {
				workspace=await store.save(ws=>enableRuleVersion(ws,expected,rule.id,clock,validateRules,new Date().toISOString(),access()));
				bus?.postMessage(workspace.revision);
			}
			if(workspace) {
				// The transaction changed only this switch. Keep all other draft edits.
				draft.rules.find(r=>r.id===rule.id).enabled=true;
				base=workspace.revision;
				remember();
			}
			render();
		});
		$('content').querySelector(`[data-editor-key="${CSS.escape(rule.id)}-options"]`)?.focus({preventScroll:true});
		message(`“${rule.name}” is on.`);
	} catch(e) {try{await refresh();}catch{/* Show the original write failure. */} visibleError(e);}
}
async function save() {
	if (saving || preparingSave || liveBusy || credentialWrites>0 || !workspace || $('confirm').open) return;
	if(challengeLocked()) { message('Unlock settings before saving.',true); return; }
	if(connectionError) {message('Extension disconnected. Wait for reconnection.',true);return;}
	const diff=changes(origin(),draft); if (!diff.length) return;
	if (base!==workspace.revision || needsImportReview()) {route.view='History'; render(); message(importId?'Review the import again before saving.':'Review the newer version before saving.',true); return;}
	const proposed=structuredClone(draft), expected=base;
	preparingSave=true; updateStatus();
	try {
		const issues=[...protectionErrors(proposed.protection,live?undefined:{config:proposed}),...validateRules(proposed)];
		if(live && !importId) issues.push(...generalErrors(proposed,saved()),...validateAccessOptions(proposed,saved()),...validateAdvancedOptions(proposed,saved()));
		if(issues.length) throw Error(issues.join('\n'));
		refreshRuleLocks();
		const additionsOnly=reviewAdditions(diff);
		const reason=additionsOnly ? changeLockReason(saved(),clock,diff,{...access(),additions:proposed}) : draftLockReason(diff);
		if(reason) throw Error(`${reason} The draft is retained.`);
		if(additionsOnly && !await confirmAdditions(diff)) return;
		const others=diff.reduce((count,d)=>count+Number(!d.surfaces.includes('protection')),0);
		if(others!==diff.length && !await confirmProtection(saved(),proposed,others)) return;
		let allowLossy=false;
		if(live) {
			if(!workspace || expected!==workspace.revision || changes(proposed,draft).length) throw Error('Settings changed. Review the draft again.');
			const inspection=await request('inspect-conversion',{draft:proposed});
			if(inspection.notices.length) {
				allowLossy=await dialog('Review usage conversion',list(inspection.notices.map(compatibilityNotice)),'Confirm conversion');
				if(!allowLossy) return;
			}
		}
		if(!workspace || expected!==workspace.revision || changes(proposed,draft).length) throw Error('Settings changed. Review the draft again.');
		if(credentialWrites>0) throw Error('Wait for the password update before saving.');
		if(additionsOnly!==reviewAdditions(diff)) throw Error('Editing permissions changed. Review the draft again.');
		const currentReason=draftLockReason(diff); if(currentReason) throw Error(`${currentReason} The draft is retained.`);
		saving=true;
		for(const id of ['content','sidebar','sections']) $(id).inert=true;
		for(const id of ['domains','settings-access']) $(id).disabled=true;
		updateStatus();
		if(live) {
			liveEpoch++;
			const reply=await request('commit',{base:expected,draft:proposed,allowLossy,importId,additionsOnly});
			try {sessionStorage.removeItem(sessionKey);} catch {/* The commit has already succeeded. */}
			heldDraft=null; importId=liveImportApproval=null;
			workspace=null; draft=null; base=null;
			applyLiveLoad(reply);
		} else {
			workspace=await store.save(ws=>nextVersion(ws,expected,proposed,clock,validateRules,new Date().toISOString(),{...access(),additionsOnly}));
			if(unlockedWith!==settingsKey(saved().protection)) unlockedWith=null;
			base=workspace.revision; remember(); bus?.postMessage(base);
		}
		render(); message(`Saved version${workspace ? ` ${workspace.revision}` : ''}.`);
	} catch(e) {saving=false; try{await refresh();}catch{/* Show the original write failure. */} visibleError(e);}
	finally {
		saving=false; preparingSave=false;
		for(const id of ['content','sidebar','sections']) $(id).inert=false;
		$('domains').disabled=false; clockRefresh(); updateStatus();
	}
}
async function start() {
	if(live) {
		if(syncAction) route={type:'general',id:'general',view:'Import & export'};
		applyLiveLoad(await request('load'));
	} else {
		store=await openStore(sampleConfig); workspace=await store.load();base=workspace.revision;draft=structuredClone(saved());
		recoverDraft();
		DAYS.forEach((day,i)=>{const o=el('option',day);o.value=i;$('clock-day').append(o);});
		$('apply-clock').onclick=()=>{const s=timeValue($('clock-time').value); if(!Number.isFinite(s)){message('Enter a valid local time.',true);return;}setClock(Number($('clock-day').value)*86400+s);};
		$('next-boundary').onclick=()=>{const next=windowState(saved().protection,clock).next;if(next!==null)setClock(next);};
		if ('BroadcastChannel' in window) {bus=new BroadcastChannel(draftKey);bus.onmessage=()=>refresh().catch(visibleError);}
	}
	$('browse').onclick=() => $('browse').setAttribute('aria-expanded',String($('browse').getAttribute('aria-expanded') !== 'true'));
	$('domains').onclick=editDomains;
	$('settings-access').onclick=()=>toggleAccess().catch(visibleError);
	$('discard').onclick=async()=>{
		if(!await dialog('Discard unsaved changes?',el('p','The latest saved version will reload.'),'Discard draft') || !workspace) return;
		try {await replaceDraft(saved(),workspace.revision); message('Draft discarded.');} catch(e) {visibleError(e);}
	};
	$('save').onclick=save;
	$('confirm').querySelector('button[value=cancel]').onclick=()=>$('confirm').close('cancel');
	document.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault(); if(!$('confirm').open)save();}});
	if(live) setInterval(()=>refreshLive().catch(visibleError),1000);
	window.addEventListener('focus',()=>refresh().catch(visibleError)); $('workspace').hidden=false;render();
}
start().catch(e=>{
	$('workspace').before($('notice'));
	visibleError(e);
	$('notice').append(' ',button('Retry loading',()=>location.reload()));
});
