import assert from 'node:assert/strict';
import test from 'node:test';
import {changes,newWorkspace,current,nextVersion,windowState,initialClock,protectionErrors,withCurrentAccess} from '../prototype/workspace.mjs';
import {makePasswordVerifier,passwordProofs,isPasswordVerifier} from '../prototype/demo-credentials.mjs';

const daily={days:[0,1,2,3,4,5,6],start:'10:00',end:'10:20'};
const config=()=>({sites:[{id:'yt',name:'YouTube'}],rules:[{id:'short',name:'Short limit',members:['yt'],amount:40}],protection:{enabled:true,surfaces:['sites','protection'],windows:[daily,{...daily,start:'12:00',end:'12:20'}]}});
const update=(state,rev,draft,time,validate=()=>[])=>nextVersion(state,rev,draft,time,validate,'2026-12-07T10:05:00Z');
const at=(h,m,s=0)=>86400+h*3600+m*60+s;

test('the same draft survives both exclusive closing boundaries, including protection-only drafts without any sites',()=>{
	for(const siteFree of [false,true]) {
		const cfg=config(); if(siteFree){cfg.rules=[];cfg.sites=[];}
		let state=newWorkspace(cfg); const draft=structuredClone(cfg);
		if(siteFree) draft.protection.surfaces.push('about:support'); else draft.rules[0].amount=50;
		for(const [hour,min,sec,open] of [[9,59,59,false],[10,0,0,true],[10,19,59,true],[10,20,0,false],[12,0,0,true],[12,19,59,true],[12,20,0,false]]) {
			const clock=at(hour,min,sec); assert.equal(windowState(cfg.protection,clock).open,open);
			if(open) assert.deepEqual(current(update(state,0,draft,clock)),draft);
			else assert.throws(()=>update(state,0,draft,clock),/Locked until/);
		}
		assert.equal(state.versions.length,1);
		state=update(state,0,draft,at(10,19,59));assert.equal(state.revision,1);assert.throws(()=>update(state,0,draft,at(10,19,59)),/newer version/);
	}
});
test('saved protection, not proposed windows or enablement, authorizes a change',()=>{
	const cfg=config(), draft=structuredClone(cfg), state=newWorkspace(cfg);draft.protection.enabled=false;
	assert.throws(()=>update(state,0,draft,at(11,0)),/Locked until 12:00/);
	draft.protection.enabled=true;draft.protection.windows[0].end='11:30';assert.throws(()=>update(state,0,draft,at(11,0)),/Locked/);
	assert.equal(windowState(cfg.protection,at(12,20)).label,'Locked until Tuesday 10:00');
});
test('overnight wrap, touching and overlapping windows have one effective closing time',()=>{
	const p={enabled:true,windows:[{days:[6],start:'22:00',end:'02:00'},{days:[0],start:'01:00',end:'03:00'},{days:[0],start:'03:00',end:'04:00'}]};
	assert.equal(windowState(p,23*3600+6*86400).label,'Editing open until Sunday 04:00');
	assert.equal(windowState(p,0).label,'Editing open until 04:00');assert.equal(windowState(p,4*3600).label,'Locked until Saturday 22:00');
	assert.equal(windowState({...p,windows:[{...daily,start:'00:00',end:'24:00'}]},at(11,20)).next,null);
});
test('unreachable/invalid protection or an unrelated invalid rule cannot be partially saved',()=>{
	const state=newWorkspace(config()), draft=structuredClone(current(state));draft.protection.windows=[];
	assert.throws(()=>update(state,0,draft,initialClock),/reachable/);draft.protection.windows=[{...daily,days:[]}];assert.match(protectionErrors(draft.protection)[0],/valid start/);
	for(const end of ['10:00','25:00','12:78','']) assert.notEqual(protectionErrors({...draft.protection,windows:[{...daily,end}]}).length,0);
	draft.protection.enabled=false;draft.protection.windows=[];assert.throws(()=>update(state,0,draft,initialClock,()=>['Amount required']),/Amount required/);assert.deepEqual(current(state),config());
});
test('history restores configuration through a new save; older tabs and no-op saves cannot append versions',()=>{
	const state=newWorkspace(config()), draft=structuredClone(current(state)); draft.rules[0].amount=50;
	const first=update(state,0,draft,initialClock); assert.deepEqual(first.versions[1].summary,['Short limit (YouTube) · Allowance (minutes): 40 → 50']);
	assert.throws(()=>update(first,0,config(),initialClock),/newer version/);assert.throws(()=>update(first,1,draft,initialClock),/Nothing to save/);
	const restored=update(first,1,withCurrentAccess(first.versions[0].config,current(first)),initialClock);assert.deepEqual(current(restored),config());assert.equal(restored.versions[1].config.rules[0].amount,50);
});
test('a shared-to-private scope change still needs permission for the original group',()=>{
	const old=config();old.protection.surfaces=['groups'];old.rules[0].members=['yt','reddit'];const draft=structuredClone(old);draft.rules[0].members=['yt'];
	assert.deepEqual(changes(old,draft)[0].surfaces.sort(),['groups','sites']);assert.throws(()=>update(newWorkspace(old),0,draft,at(11,0)),/Locked/);
});

test('a settings challenge cannot unlock a closed window or hide its own removal in a draft',async()=>{
	const old=config(), hash=await makePasswordVerifier('sample only');
	old.protection.accessMode='password';old.protection.accessPassword=hash;
	assert.ok(isPasswordVerifier(hash));
	assert.deepEqual(await passwordProofs('wrong',[hash]),[]);
	assert.deepEqual(await passwordProofs('sample only',[undefined,hash,hash]),[hash]);
	const ws=newWorkspace(old), draft=structuredClone(old);
	draft.protection.accessMode='code';delete draft.protection.accessPassword;
	const save=(clock,unlockedWith)=>nextVersion(ws,0,draft,clock,()=>[],'2026-12-07',{unlockedWith});
	assert.throws(()=>save(at(10,5),'code'),/Unlock settings/);
	assert.throws(()=>save(at(11,0),`password:${hash}`),/Locked until/);
	const result=save(at(10,5),`password:${hash}`);
	assert.equal(current(result).protection.accessMode,'code');
	assert.doesNotMatch(result.versions.at(-1).summary.join(' '),/pbkdf2|sample only/);
	assert.match(result.versions.at(-1).summary.join(' '),/Settings password: Removed/);
});

test('restoring a limit keeps rotated credentials by site ID and never revives a removed credential', () => {
	const hash = n => `pbkdf2-sha256:600000:${'0'.repeat(32)}:${n.repeat(64)}`;
	const before=config();
	before.protection.accessMode='password'; before.protection.accessPassword=hash('1');
	before.sites[0].blockPassword=hash('2');
	before.sites.push({id:'removed',name:'Removed',blockPassword:hash('3')});
	const first=newWorkspace(before), next=structuredClone(before);
	next.protection.accessPassword=hash('4');
	next.sites=[{id:'replacement',name:'Removed',blockPassword:hash('5')},{...next.sites[0],blockPassword:hash('6')}];
	next.rules[0].amount=50;
	const save=(ws,draft) => nextVersion(ws,ws.revision,draft,initialClock,()=>[],'2026-12-07',{unlockedWith:`password:${current(ws).protection.accessPassword}`});
	const rotated=save(first,next);
	const restored=save(rotated,withCurrentAccess(rotated.versions[0].config,current(rotated)));
	assert.equal(current(restored).rules[0].amount,40);
	assert.equal(current(restored).protection.accessPassword,hash('4'));
	assert.equal(current(restored).sites.find(s=>s.id==='yt').blockPassword,hash('6'));
	assert.equal(current(restored).sites.find(s=>s.id==='removed').blockPassword,undefined);
	assert.doesNotMatch(JSON.stringify(restored.versions),/pbkdf2|accessPassword|blockPassword/);
	for(const mode of ['code','none']) {
		const removed=structuredClone(current(restored));
		removed.protection.accessMode=mode; delete removed.protection.accessPassword; delete removed.sites[0].blockPassword;
		const ws=save(restored,removed), target=withCurrentAccess(ws.versions[0].config,current(ws));
		assert.equal(target.protection.accessMode,mode);
		assert.equal(target.protection.accessPassword,undefined);
		assert.equal(target.sites[0].blockPassword,undefined);
	}
});

test('a blocking saved rule protects itself and its sites, not other rules or sites',()=>{
	const cfg=config(), lockedRuleIds=new Set(['short']);
	cfg.rules[0].lockWhileBlocked=true;
	cfg.sites.push({id:'other',name:'Other'});
	cfg.rules.push({id:'extra',name:'Independent rule',members:['yt'],amount:30});
	const ws=newWorkspace(cfg);
	const save=change=>{
		const draft=structuredClone(cfg);change(draft);
		return nextVersion(ws,0,draft,initialClock,()=>[],'2026-12-07',{lockedRuleIds});
	};
	for(const change of [d=>{d.rules[0].lockWhileBlocked=false;},d=>{d.rules.shift();},d=>{d.rules[0].members=['other'];},d=>{d.sites[0].exceptions=['*'];}])
		assert.throws(()=>save(change),/Short limit.*blocking/);
	assert.equal(current(save(d=>{d.rules[1].amount=15;})).rules[1].amount,15);
	assert.equal(current(save(d=>{d.sites[1].name='Other site';})).sites[1].name,'Other site');
});
