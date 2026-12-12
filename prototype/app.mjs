import {sampleConfig} from './sample.mjs';
import {renderEditor,siteErrors,validateRules} from './editor.mjs';
import {renderPreview} from './preview.mjs';
import {savedBlockingRuleIds} from './editor-locks.mjs';
import {matchingEditor} from './matching-editor.mjs';
import {compileInstalledRules} from './installed-rules.mjs';
import {makePasswordVerifier,passwordProofs,randomAccessCode} from './demo-credentials.mjs';
import {renderReview} from './review.mjs';
import {renderProtection,list} from './protection.mjs';
import {scheduleLabel} from './schedule-labels.mjs';
import {element as el,button} from './controls.mjs';
import {DAYS,SURFACES,initialClock,clockTime,dayNumber,timeValue,windowState,shared,changes,changeLockReason,settingsKey,advancedSettingsChallenge,advancedSettingsChallengeHelp,protectionErrors,current,openStore,nextVersion,withCurrentAccess,classicSetName,missingClassicPasswords,classicPasswordProblem,withReplacementPasswords} from './workspace.mjs';

const $ = id => document.getElementById(id);
const draftKey = 'leechblock-preview:draft:v1';
const live = document.documentElement.dataset.settings === 'extension';
const sessionKey = live ? 'leechblock-settings:draft:v1' : draftKey;
let syncAction = live && ['#review-sync','#upload-sync'].includes(location.hash) ? location.hash : null;
const request = (op, fields = {}) => browser.runtime.sendMessage({type:'website-settings',op,...fields});
let liveChallenge, liveReadReason, liveLabel, liveProtectionRecovery, liveNotices = [], liveSnapshot, liveLockedSurfaces = new Set(), liveLockedSites = new Set(), connectionError = '', refreshing = false, liveEpoch = 0, preparingSave = false, liveBusy = false;
let managedOptions={}, managedSets=[], managedRevision;
let updateViewClock, heldDraft, editorReview, credentialWrites=0;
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
const lockReason = diff => live && diff.some(d=>d.surfaces.some(s=>liveLockedSurfaces.has(s)) || d.entity==='sites' && liveLockedSites.has(d.id)) ? 'These settings are protected now.' : changeLockReason(saved(),clock,liveProtectionRecovery && diff.every(d=>d.entity==='protection') ? [] : diff,access());
const importDiff=diff=>[{entity:'general',surfaces:['general']},...diff];
const draftLockReason=diff=>lockReason(importId ? importDiff(diff) : diff);
const needsImportReview=()=>!!importId && (liveImportApproval?.importId!==importId || liveImportApproval.base!==base);
const locked = surface => challengeLocked() || liveLockedSurfaces.has(surface) || !(surface==='protection' && liveProtectionRecovery) && !windowState(saved().protection,clock).open && saved().protection.surfaces.includes(surface);
const siteLocked = id => liveLockedSites.has(id) || saved().rules.some(r=>lockedRuleIds.has(r.id) && r.members.includes(id));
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
	} catch { message('This tab cannot keep a draft across reload. Keep the tab open until you save.',true); }
}
function updateStatus() {
	if(challengeLocked()) { $('draft-bar').hidden=true; return; }
	const diff = changes(origin(),draft), modified = diff.length > 0, conflict = base !== workspace.revision;
	const blocked = modified && draftLockReason(changes(saved(),draft));
	$('draft-status').textContent = modified ? `Unsaved draft · ${diff.length} ${diff.length === 1 ? 'change' : 'changes'}` : '';
	$('draft-caption').textContent = conflict ? 'Another version was saved. Review the differences in History.' : connectionError ? 'Settings status unavailable. Saving requires a connection to the extension.' : blocked ? `${blocked} Draft retained; nothing auto-applies.` : needsImportReview() ? 'Review the retained import in History before saving.' : '';
	$('draft-bar').hidden = !modified;
	$('discard').disabled = !modified || saving || liveBusy; $('save').disabled = !modified || !!blocked || !!connectionError || saving || preparingSave || liveBusy || credentialWrites>0;
}
function pendingCredential(delta) {credentialWrites+=delta; updateStatus();}
function changed() {
	if (base!==workspace.revision && !changes(origin(),draft).length) {
		base=workspace.revision; draft=structuredClone(saved()); remember(); render();
		message('Loaded the latest saved version.');
		return;
	}
	message(''); remember(); updateStatus(); renderNav();
	if (route.type === 'group') { const group=draft.rules.find(r=>r.id===route.id); if(group) $('view-title').textContent=group.name; }
}
function navigate(type,id,view='Rules') { route={type,id,view}; $('browse').setAttribute('aria-expanded','false'); message(''); render(); $('view-title').focus({preventScroll:true}); if (matchMedia('(max-width:50rem)').matches) $('view-title').scrollIntoView({block:'start'}); }
function navitem(type,id,name) {
	const b = button('',() => navigate(type,id),'navitem');
	if (type === route.type && id === route.id) b.setAttribute('aria-current','page'); b.append(el('span',name,'name')); return b;
}
function renderNav(effective=installed(draft)) {
	const groups = editableGroups(draft,effective), advanced=advancedSites(effective);
	const key = JSON.stringify([route.type,route.id,draft.sites.map(s => [s.id,s.name]),groups.map(g => [g.id,g.name]),advanced.map(s=>[s.id,s.name]),locked('sites'),locked('groups')]);
	if (navKey === key) return; navKey=key;
	const make = (name,items,action) => { const section=el('section',undefined,'navgroup'), itemsEl=el('div',undefined,'navitems'); itemsEl.append(...items); if (action) itemsEl.append(action); section.append(el('h2',name),itemsEl); return section; };
	const addWebsite = button('+ Add website',addSite,'addlink'), addPool = button('+ Add pool',addGroup,'addlink'); addWebsite.disabled=locked('sites'); addPool.disabled=locked('groups');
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
function setClock(next) { clock=next; unlockedWith=null; render(); message(`${$('clock-now').textContent}. ${$('window-status').textContent}. No draft has been applied.`); }
function render() {
	updateViewClock=null;
	const gated=challengeLocked();
	if(gated && editorReview && $('confirm').open) $('confirm').close('cancel');
	$('sidebar').closest('aside').hidden=gated;
	if(gated) {
		clockRefresh(); navKey=null;
		$('view-title').textContent='Settings locked';
		$('domains').hidden=true; $('sections').replaceChildren(); $('draft-bar').hidden=true;
		$('sidebar').replaceChildren();
		$('content').replaceChildren(el('p',liveReadReason ? `${liveReadReason} This view will become available when access is permitted. Your unsaved draft is kept in this tab.` : 'Unlock settings above to view or edit this workspace. Any unsaved draft is kept in this tab.','setting-help'));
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
	if(type==='site') $('domains').textContent=`${locked('sites') || siteLocked(id) ? 'View' : 'Edit'} domains (${site.patterns.length})`;
	const sections=['site','advanced'].includes(type) ? ['Rules','Preview','History'] : type==='review' ? [] : ['Rules','History'];
	$('sections').replaceChildren(...sections.map(v => {const b=button(v==='Rules' && type==='protection' ? 'Editing windows' : v==='Rules' && type==='general' ? 'Settings files & advanced' : v,() => navigate(type,id,v)); if(v===view) b.setAttribute('aria-current','page'); return b;}));
	const root=$('content'); root.replaceChildren();
	const activeDraft=draft, isCurrent=()=>draft===activeDraft && route.type===type && route.id===id && route.view===view && !saving;
	if(type==='review') renderReview(root,navigate);
	else if(type==='general' && view!=='History') renderGeneral(root,effective);
	else if (view==='History') renderHistory(root);
	else if (view==='Preview') {
		const problems=validateRules(draft); if (problems.length) {root.append(el('h2','Fix the draft before previewing'),list(problems)); return;}
		const show=(pane,snapshot)=>renderPreview(pane,{draft:effective,saved:savedEffective,siteId:id,snapshot,live,refreshSnapshot:live ? reloadPreviewSnapshot : undefined,
			draftSyntheticSites:associatedSites(activeDraft,effective,id).map(s=>s.id),savedSyntheticSites:associatedSites(saved(),savedEffective,id).map(s=>s.id)});
		if(live && changes(saved(),draft).length) {
			const snapshot=liveSnapshot, pane=el('div','Preparing usage comparison…');
			root.append(pane);
			// Compare both versions at the captured time, including usage restored
			// from History. Never publish a late reply into a different view.
			request('inspect-conversion',{draft,checkpoint:snapshot.checkpoint}).then(projection=>{
				if(pane.isConnected && isCurrent()) show(pane,{...snapshot,projection});
			}).catch(error=>{if(pane.isConnected) pane.replaceChildren(el('p',`Could not prepare the usage comparison: ${error.message}`),button('Retry comparison',render));});
		} else show(root,liveSnapshot);
	} else if (type==='protection') updateViewClock=renderProtection(root,{draft,clock,savedWindow,savedProtection:saved().protection,locked:locked('protection'),changed,live,isCurrent,pendingCredential,recoveryReason:liveProtectionRecovery,
		loadClosedPeriods:live?({legacy,rules})=>request('protection-closed-periods',{
			options:legacy?.options,converted:legacy?.converted,rules:rules.filter(rule=>rule.legacySet)
		}):undefined});
	else {
		updateViewClock=renderEditor(root,{draft,siteId:['site','advanced'].includes(type)?id:null,groupId:type==='group'?id:null,locked:locked(type==='site'?'sites':'groups'),lockedSite:type==='site' && siteLocked(id),lockedRuleIds,changed,isCurrent,pendingCredential,minuteOfDay:Math.floor(clock%86400/60),dayOfWeek:dayNumber(clock),openGroup:gid => navigate('group',gid),live,snapshot:liveSnapshot,savedConfig:live?saved():undefined,refreshSnapshot:live ? reloadPreviewSnapshot : undefined,
			effective,savedEffective,advancedOnly:type==='advanced',advancedSites:associatedSites(draft,effective,id),savedAdvancedSites:associatedSites(saved(),savedEffective,id),
			openAdvanced:id=>navigate('advanced',id),openPreview:()=>navigate(type,id,'Preview')});
	}
	if(live && liveNotices.length && type!=='general') {
		const notice=el('p',undefined,'setting-help'), more=button('Review compatibility notices',()=>navigate('general','general'));
		notice.append('Some settings retain classic behavior. ',more); root.prepend(notice);
	}
	if(liveProtectionRecovery && (type!=='protection' || view==='History')) {
		const notice=el('p',undefined,'setting-help'), repair=button('Review Protection',()=>navigate('protection','protection'));
		notice.append('The saved editing windows need a correction. ',repair); root.prepend(notice);
	}
}
function recoverDraft() {
	try {
		const local=heldDraft || JSON.parse(sessionStorage.getItem(sessionKey)); heldDraft=null;
		if(local && workspace.versions.some(v=>v.revision===local.base)) {
			draft=local.format===2 ? local.draft : withCurrentAccess(local.draft,saved()); base=local.base; importId=live?local.importId ?? null:null; remember();
			message(local.format===2 ? 'Recovered your unsaved draft. Review it before saving.' : 'Recovered your draft with current credentials. Re-enter any intended password change before saving.');
		}
	} catch {message('The tab draft could not be recovered; your saved version is intact.',true);}
}
function applyLiveLoad(reply) {
	clock=reply.clock;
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
	if(saving || preparingSave || liveBusy) throw Error('Finish the current settings review before replacing the draft.');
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
			message(challengeLocked() ? 'Settings access is locked. Your unsaved draft is retained.' : hadDraft ? 'Saved settings changed. Your draft was kept; review History before saving.' : 'Loaded the latest settings.',!!hadDraft);
			return;
		}
		const priorReadReason=liveReadReason, priorSurfaces=liveLockedSurfaces, priorSites=liveLockedSites, priorChallenge=liveChallenge, priorRecovery=liveProtectionRecovery;
		clock=status.clock; liveChallenge=status.challenge; liveReadReason=status.readReason;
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
			message('Editing permissions changed. Your draft is retained; nothing auto-applies.');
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
	try {if(await executeLive('load')) message('Usage snapshot updated. Nothing was applied.');}
	catch(e) {visibleError(e);}
}
function replacementFields(box,config,missing) {
	const inputs=missing.map(({kind,id,key})=>{
		let label;
		if(kind==='website') label=`${config.sites.find(site=>site.id===id).name} · replacement website password`;
		else if(kind==='settings') label='New settings password';
		else {
			const options=config.legacy.options;
			const shared={password:'Advanced access control password',orp:'Advanced override password',orcode:'Advanced override code'};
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
		if(!unchanged()) throw Error('Settings or draft changed during import. Review the import again.');
		const {config,notices,missingPasswords}=preview, diff=changes(saved(),config), box=el('div');
		box.append(el('p',retained ? 'Review your edited import against the saved settings. Your draft edits will be kept; nothing is saved yet.' : 'Review how the backup differs from the saved settings. Applying it replaces your current draft; nothing is saved yet.'));
		if(preview.syncSource) box.append(el('p',preview.syncSource==='classic'?'Source: Classic Sync backup.':'Source: website settings backup.'));
		let readPasswords;
		if(missingPasswords) {
			box.append(el('p','This backup omits passwords or codes that aren’t saved here. Enter replacements to use it, or cancel to keep your current settings.'));
			readPasswords=replacementFields(box,config,missingPasswords);
		}
		if(notices.length) box.append(list(notices.map(compatibilityNotice)));
		box.append(diff.length ? list(diff.map(d=>d.text)) : el('p','No changes from the saved settings.'));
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
		message(retained?'Import comparison acknowledged. Your edits were kept; review and save explicitly.':'Settings staged as a draft. Review and save explicitly.');
	} catch(e) {
		comparison?.closest('dialog[open]')?.close('cancel');
		visibleError(e);
	}
	finally {
		importReviewing=false;
		if(candidate && !accepted) request('cancel-import',{candidate}).catch(visibleError);
	}
}
function renderGeneral(root,effective) {
	const readOnly=locked('general');
	if(readOnly) root.append(el('p','General settings are protected now. You can inspect saved settings but cannot apply changes.','ed-locked'));
	const notices=el('section',undefined,'card');
	if(liveNotices.length) {
		notices.append(el('h2','Compatibility notices'),list(liveNotices));
		root.append(notices);
	}
	const files=el('section',undefined,'card stack settings-transfer');
	files.append(el('h2','Import and export'),el('p','Imported settings replace the draft, not the saved settings. Review the differences before you save. Exports contain the saved configuration, not usage or browsing history.'));
	const input=el('input'); input.type='file'; input.accept='.json,.txt,application/json,text/plain'; input.disabled=readOnly;
	const fileLabel=el('label','Choose a settings file'); fileLabel.append(input);
	const text=el('textarea'); text.rows=4; text.placeholder='Paste website settings JSON or a classic LeechBlock export'; text.disabled=readOnly;
	const textLabel=el('label','Or paste settings'); textLabel.append(text);
	const inspect=button('Review import',async()=>{
		try {
			const content=input.files[0] ? await input.files[0].text() : text.value;
			if(!content.trim()) throw Error('Choose a settings file or paste settings first.');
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
			passwords.checked=false; message('Saved configuration exported.');
		} catch(e) {visibleError(e);}
	});
	files.append(fileLabel,textLabel,inspect,passwordLabel,exportButton); root.append(files);
	const sync=el('section',undefined,'card stack');
	sync.append(el('h2','Browser sync'),el('p','Review a synced configuration as a draft. Upload only the current saved settings; unsaved edits are not included. Classic backups remain available for older installations. If both backups exist, review each before uploading.'));
	const syncRead=button('Review synced settings',()=>reviewImport('sync-read',{},'Review synced settings'));
	const classicSyncRead=button('Review Classic synced settings',()=>reviewImport('sync-read',{source:'classic'},'Review Classic synced settings'));
	const syncWrite=button('Upload saved settings',async()=>{
		const revision=workspace?.revision;
		try {
			if(!await dialog('Upload saved settings to browser sync?',el('p','This replaces the website settings backup with your saved settings. Passwords, access codes and unsaved edits are not included. Other profiles may need replacement passwords. The Classic backup and its counters are kept.'),'Upload saved settings')) return;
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
	const advanced=el('section',undefined,'card stack'), classic=el('a','Open classic advanced settings');
	classic.href='/options.html';
	advanced.append(el('h2','Classic advanced settings'),el('p','Edit advanced block sets, the toolbar countdown threshold and other global settings in the Classic editor. All restrictions use the same enforcement engine. Saved settings are protected by the same authorization checks. Changes there are separate from this draft.'),classic);
	const sets=advancedSites(effective);
	if(sets.length) {
		const items=el('ul',undefined,'panel-list');
		for(const site of sets) {
			const row=el('li'), rule=effective.rules.find(r=>r.members.includes(site.id));
			row.append(button(site.name,()=>navigate('advanced',site.id)),el('p',`${site.classicPolicy.managed?'Managed by administrator · ':''}${rule?.enabled?'On':'Off'}`,'setting-help'));
			items.append(row);
		}
		advanced.append(el('h3','Advanced restrictions'),items);
	}
	root.append(advanced);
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

	let title='Save protection changes?', action='Save changes';
	if(toggled) {
		title=`Turn ${after.enabled?'on':'off'} scheduled editing protection?`;
		action=`Save and turn ${after.enabled?'on':'off'}`;
	} else if(windowsChanged && !added.length && !removed.length && !challengeChanged) {
		title='Save editing windows?'; action='Save windows';
	}
	if(locksNow) {
		box.append(el('p',`Saving will lock the selected settings now. ${state.label}.`));
		action='Save and lock now';
	} else if(toggled && after.enabled) {
		box.append(el('p',`Selected settings will lock outside your editing windows. ${state.label}.`));
	} else if(!after.enabled && (toggled || windowsChanged)) {
		box.append(el('p',after.windows.length
			?'Your editing windows stay saved, but won’t restrict when you can change settings. This schedule doesn’t change website blocking.'
			:'Editing windows will no longer restrict when you can change settings. This schedule doesn’t change website blocking.'));
	}
	if(challengeChanged && (key || inherited)) box.append(el('p','This tab will lock when you save. Complete this challenge to edit again.'));
	if(inherited) box.append(el('p',advancedSettingsChallengeHelp,'setting-help'));
	if(after.enabled || after.surfaces.some(s=>s.startsWith('about:'))) {
		box.append(el('p',after.enabled?'Outside the editing windows, the following settings and Firefox pages will be locked:':'The current protection selection is disabled. These settings and Firefox pages would be locked if protection were enabled:'),
			list(after.surfaces.map(s=>SURFACES[s])));
		if(live && after.surfaces.some(s=>s.startsWith('about:'))) box.append(el('p','Firefox controls access to its own management pages. Protection cannot make the extension uninstall-proof.','setting-help'));
	}
	if(facts.children.length) box.append(facts);
	else if(!toggled) box.append(el('p','Only the order or formatting changed. Your protection works the same way.'));
	if(otherChanges) box.append(el('small',`This also saves ${otherChanges} other ${otherChanges===1?'change':'changes'} in your draft.`));
	if(!challengeChanged || inherited?.mode!=='password') return dialog(title,box,action);

	box.append(el('p','Enter the current Advanced password before saving so you can unlock settings again.'));
	const password=field(box,'Current Advanced password',''), feedback=el('p',undefined,'field-error'), accept=$('dialog-accept');
	password.required=false; password.type='password'; password.autocomplete='off'; password.spellcheck=false;
	feedback.id='advanced-password-feedback'; feedback.setAttribute('role','status');
	password.setAttribute('aria-describedby',feedback.id);
	box.append(feedback);
	if(afterConfig.legacy.options.prevPastePassword) password.addEventListener('paste',event=>event.preventDefault());
	password.addEventListener('input',()=>{
		accept.disabled=password.value!==inherited.value;
		const hint=password.value && accept.disabled ? 'The Advanced password did not match.' : '';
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
				box.append(el('p','Type the code shown below to access settings:'));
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
			} else box.append(el('p',`Type this code to access settings: ${challenge.code}`));
		}
		const input=field(box,challenge.mode==='code' ? 'Access code' : 'Settings password','');
		input.type=challenge.mode==='password' && challenge.hidePassword!==false ? 'password' : 'text'; input.autocomplete='off'; input.spellcheck=false;
		if(challenge.preventPaste) input.addEventListener('paste',e=>e.preventDefault());
		const accepted=await dialog('Unlock settings',box,'Unlock'), value=input.value;
		input.value='';
		if (accepted) {
			if(!await executeLive('unlock',{value})) return;
			if (challengeLocked()) throw Error('Settings remain locked. The challenge did not match.');
			message('Settings challenge passed for this tab. Editing windows and active rule locks still apply.');
		}
		return;
	}
	if (!challengeLocked()) { unlockedWith=null; render(); message('Settings locked in this tab.'); return; }
	const p=saved().protection, key=settingsKey(p), box=el('div');
	const code=p.accessMode==='code' ? randomAccessCode() : null;
	if (code) box.append(el('p',`Type this code to edit settings: ${code}`));
	const input=field(box,code ? 'Access code' : 'Sample settings password','');
	input.type=code ? 'text' : 'password'; input.autocomplete='off'; input.spellcheck=false;
	const accepted=await dialog('Unlock settings',box,'Unlock');
	const value=input.value; input.value='';
	if (!accepted) return;
	const valid=code ? value===code : (await passwordProofs(value,[p.accessPassword])).length>0;
	if (!valid || key!==settingsKey(saved().protection)) { message('Settings remain locked. The challenge did not match.',true); return; }
	unlockedWith=key; render(); message('Settings challenge passed for this tab. Editing windows and active rule locks still apply.');
}
function field(box,name,placeholder) {
	const label=el('label',name), input=el('input'); input.required=true; input.placeholder=placeholder; label.append(input); box.append(label); return input;
}
async function editDomains() {
	if(!workspace || $('confirm').open) return;
	const site=draft.sites.find(s=>s.id===route.id), readOnly=locked('sites') || siteLocked(site.id), box=el('fieldset',undefined,'domain-fields');
	const name=field(box,'Website name',''); name.value=site.name; name.readOnly=readOnly;
	const multiline=(label,lines)=>{
		const wrapper=el('label',label), input=el('textarea'); input.rows=3; input.value=lines.join('\n'); input.readOnly=readOnly;
		input.setAttribute('aria-describedby','domain-format'); input.dataset.domainField=''; wrapper.append(input); box.append(wrapper); return input;
	};
	const patterns=multiline('Matching domains',site.patterns), exceptions=multiline('Exceptions',site.exceptions);
	const hint=el('small','One pattern per line. Use * for all websites. An exception such as example.org/work/* keeps those pages available.'); hint.id='domain-format';
	const error=el('p',undefined,'field-error'); error.setAttribute('aria-live','polite');
	const lines=input=>input.value.split(/\r?\n/).map(v=>v.trim()).filter(Boolean);
	box.append(hint);
	if(associatedSites(draft,installed(draft),site.id).length) {
		box.append(el('p','Associated advanced restrictions have their own matching settings in Classic advanced settings. Changing these domains only changes this website profile.','setting-help'));
	}
	const extra=matchingEditor(box,site,{readOnly,onChange:()=>{if(box.isConnected && $('confirm').open) validate();}});
	box.append(error);
	const values=()=>({name:name.value.trim(),patterns:lines(patterns),exceptions:lines(exceptions),...extra.read()});
	const keys=Object.keys(values()), sameFields=target=>keys.every(key=>JSON.stringify(site[key])===JSON.stringify(target[key])) && site.legacyMatch===target.legacyMatch;
	function check() {
		const target=draft?.sites.find(s=>s.id===site.id);
		const lockedNow=!workspace || challengeLocked() || locked('sites') || siteLocked(site.id);
		const patch=values();
		const problems=connectionError ? ['Settings status unavailable. Wait for the extension connection to recover.'] :
			lockedNow ? ['Domain editing is protected now. Your inputs are retained.'] :
			!target || !sameFields(target) ? ['This website changed while domains were open. Reopen domains to review the current version.'] :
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
	const problem=readOnly=>readOnly ? `${SURFACES[surface]} are protected now. Your inputs are retained.` :
		connectionError ? 'Settings status unavailable. Wait for the extension connection to recover.' :
		workspace.revision!==revision || draft!==activeDraft ? 'Settings changed while this form was open. Reopen it to review the current settings.' : '';
	if(!await dialog(title,box,accept,()=>{
		if(!box.isConnected || !$('confirm').open) return;
		box.disabled=locked(surface);
		const text=problem(box.disabled);
		if(error.textContent!==text) error.textContent=text;
		$('dialog-accept').disabled=!!text;
	})) return false;
	const text=problem(locked(surface));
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
	const box=el('fieldset'), name=field(box,'Pool name','Shared allowance'); box.append(el('p','Choose the websites that will spend from this balance.'));
	const selected=[];
	for(const site of draft.sites) {const label=el('label'), input=el('input'); input.type='checkbox'; input.value=site.id; selected.push(input); label.append(input,' '+site.name);box.append(label);}
	if(!await addDialog('Add a shared allowance',box,'Create pool','groups')) return;
	const members=selected.filter(input => input.checked).map(input => input.value);
	if(!members.length) {message('No pool created. Select at least one member.',true); return;}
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
		const link=el('a','Advanced options');
		link.href='/options.html';
		const tip=el('p','Without the shared password, the page blocks access without offering password entry. Set the password under General in ');
		tip.append(link,' (show full options if needed) and save there. Then return to History and ',
			always ? 'reopen the restore review.' : 'review the draft against the latest version.');
		box.append(tip);
	}
	const blocked=retained && sharedPasswords.length>0;
	const fields=blocked ? [] : [
		...missing.filter(({kind})=>kind==='set').map(({key})=>({kind:'advanced',key})),
		...websites.map(({id})=>({kind:'website',id})),
	];
	if(fields.length) box.append(el('p','Enter replacement passwords for rules that have no password in the saved version.'));
	const readPasswords=replacementFields(box,target,fields);
	if(!await dialog(title,box,blocked?null:accept)) return null;
	return fields.length ? withReplacementPasswords(target,fields,await readPasswords()) : target;
}
function renderHistory(root) {
	const info=el('details',undefined,'context-note'); info.append(el('summary','What does History keep?'),el('p','Restore keeps the current settings challenge and existing website passwords. Versions do not store passwords, usage, visited URLs or clock changes. A restored Advanced password page may require a replacement set password or a shared password configured in Advanced options. Nothing changes until you save.')); root.append(info);
	if (base !== workspace.revision || needsImportReview()) {
		const revision=workspace.revision, conflict=base!==revision, original=draft, retainedId=importId;
		const rebased=conflict?withCurrentAccess(draft,saved()):draft, card=el('section',undefined,'card'), diff=changes(saved(),rebased);
		const acknowledge=button(conflict?'Use this draft against the latest version':'Review retained import',async()=>{
			if($('confirm').open || saving || preparingSave || liveBusy || importReviewing) return;
			const reviewed=await reviewRestoredPasswords(rebased,diff,`Review draft against version ${revision}`,'Keep draft',{retained:!!retainedId});
			if(!reviewed) return;
			if(!workspace || workspace.revision!==revision || draft!==original || importId!==retainedId) {
				message('Settings or draft changed during review. Compare the current draft again.',true); return;
			}
			if(retainedId) {
				await reviewImport('review-retained-import',{importId:retainedId,base:revision,draft:reviewed},'Review retained import',true);
			} else {
				draft=structuredClone(reviewed); base=revision; remember(); render(); message('Comparison acknowledged. Review and save the draft explicitly.');
			}
		});
		acknowledge.disabled=!!importId && !!lockReason(importDiff(diff));
		card.append(el('h3',`Review draft against version ${revision}`));
		if(conflict) card.append(el('p','This keeps the current settings challenge and saved passwords. Review will ask for missing website or set passwords. Re-enter other intended password changes afterward.'));
		if(importId) card.append(el('p','Review this retained import to approve it for the current version without losing your edits.'));
		card.append(list(diff.map(d=>d.text)),acknowledge); root.append(card);
	}
	for (let i=workspace.versions.length-1;i>=0;i--) {
		const v=workspace.versions[i], revision=workspace.revision, target=withCurrentAccess(v.config,saved());
		const card=el('article',undefined,'card'), head=el('div',undefined,'version-head'), diff=changes(draft,target);
		head.append(el('h3',`Version ${v.revision}${v.revision===workspace.revision ? ' · Current' : ''}`),el('span',v.date ? new Date(v.date).toLocaleString() : live ? 'Initial configuration' : 'Sample baseline','muted'));
		card.append(head,list(v.summary));
		const info=el('details'), summary=el('summary','Compare with this draft'); info.append(summary, diff.length ? list(diff.map(d => d.text)) : el('p','Matches the draft.')); card.append(info);
		const restore=button('Restore as draft',async () => {
			const restored=await reviewRestoredPasswords(target,diff,`Restore version ${v.revision} as a draft?`,'Restore draft',{always:true});
			if(!restored) return;
			if(!workspace || workspace.revision!==revision) {message('A newer version was saved or settings are locked. Review the restore again.',true);return;}
			const reason=lockReason(diff); if(reason) {message(`Restore is locked. ${reason}`,true); return;}
			try {await replaceDraft(restored,revision); message('Version staged as a draft. Nothing changes until you save.');} catch(e) {visibleError(e);}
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
	render(); message(clean?'Loaded the latest saved version.':'Another editor saved a newer version. Your draft was kept; review the differences in History.',!clean);
}
async function save() {
	if (saving || preparingSave || liveBusy || credentialWrites>0 || !workspace || $('confirm').open) return;
	if(challengeLocked()) { message('Unlock settings before saving.',true); return; }
	if(connectionError) {message('Settings status is unavailable. Wait for the extension connection to recover before saving.',true);return;}
	const diff=changes(origin(),draft); if (!diff.length) return;
	if (base!==workspace.revision || needsImportReview()) {route.view='History'; render(); message(importId?'Review the retained import against the current version before saving.':'Review the newer version before saving.',true); return;}
	const proposed=structuredClone(draft), expected=base;
	preparingSave=true; updateStatus();
	try {
		const issues=[...protectionErrors(proposed.protection,live?undefined:{config:proposed}),...validateRules(proposed)]; if(issues.length) throw Error(issues.join('\n'));
		refreshRuleLocks();
		const reason=draftLockReason(diff); if(reason) throw Error(`${reason} Your draft is retained.`);
		const others=diff.reduce((count,d)=>count+Number(!d.surfaces.includes('protection')),0);
		if(others!==diff.length && !await confirmProtection(saved(),proposed,others)) return;
		let allowLossy=false;
		if(live) {
			if(!workspace || expected!==workspace.revision || changes(proposed,draft).length) throw Error('Settings changed during review. Review your draft again.');
			const inspection=await request('inspect-conversion',{draft:proposed});
			if(inspection.notices.length) {
				const explanation=el('div');
				explanation.append(el('p','The following accounting changes need your explicit approval. Known consumption will be carried forward conservatively where exact history is unavailable.'),list(inspection.notices.map(compatibilityNotice)));
				allowLossy=await dialog('Review accounting changes',explanation,'Confirm accounting conversion');
				if(!allowLossy) return;
			}
		}
		if(!workspace || expected!==workspace.revision || changes(proposed,draft).length) throw Error('Settings changed during review. Compare the current draft before saving again.');
		if(credentialWrites>0) throw Error('Wait for the password change to be staged, then review and save again.');
		const currentReason=draftLockReason(diff); if(currentReason) throw Error(`${currentReason} Your draft is retained.`);
		saving=true;
		for(const id of ['content','sidebar','sections']) $(id).inert=true;
		for(const id of ['domains','settings-access']) $(id).disabled=true;
		updateStatus();
		if(live) {
			liveEpoch++;
			const reply=await request('commit',{base:expected,draft:proposed,allowLossy,importId});
			try {sessionStorage.removeItem(sessionKey);} catch {/* The commit has already succeeded. */}
			heldDraft=null; importId=liveImportApproval=null;
			workspace=null; draft=null; base=null;
			applyLiveLoad(reply);
		} else {
			workspace=await store.save(ws=>nextVersion(ws,expected,proposed,clock,validateRules,new Date().toISOString(),access()));
			if(unlockedWith!==settingsKey(saved().protection)) unlockedWith=null;
			base=workspace.revision; remember(); bus?.postMessage(base);
		}
		render(); message(`Saved version${workspace ? ` ${workspace.revision}` : ''}. ${diff.length} ${diff.length===1?'change':'changes'} recorded in History.`);
	} catch(e) {saving=false; try{await refresh();}catch{/* Show the original write failure. */} visibleError(e);}
	finally {
		saving=false; preparingSave=false;
		for(const id of ['content','sidebar','sections']) $(id).inert=false;
		$('domains').disabled=false; clockRefresh(); updateStatus();
	}
}
async function start() {
	if(live) {
		if(syncAction) route={type:'general',id:'general',view:'Rules'};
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
		if(!await dialog('Discard your unsaved changes?',el('p','This returns the draft to the latest saved version. Saved versions are kept.'),'Discard draft') || !workspace) return;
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
