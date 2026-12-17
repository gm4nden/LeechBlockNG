import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createEngine} from '../prototype/simulation.mjs';
import {compileInstalledRules} from '../prototype/installed-rules.mjs';
import {withCurrentAccess} from '../prototype/workspace.mjs';
import {migrateLegacy,parseImport,exportSettings} from '../website/migration.mjs';
import {createRepository,STATE,USAGE} from '../website/repository.mjs';
import {classicDraft} from '../website/service.mjs';
import {createSyncTransfer} from '../website/sync.mjs';

// Captured using the migration, file exporter, Sync writer and engine from
// c85ed78. The four numbered sets include two old converted delay modes,
// a surviving limit with usage, and a deleted converted delay.
const fixture=JSON.parse(readFileSync(new URL('./fixtures/website-c85ed78.json',import.meta.url),'utf8'));
const before=fixture.file.config;
const now=fixture.checkpoint.time;
const rule=(config,n)=>config.rules.find(r=>r.legacySet===n);
const site=(config,n)=>config.sites.find(s=>s.id===rule(config,n).members[0]);
const navigation=site(before,1), scheduled=site(before,2);

function expectRestored(plan) {
  assert.deepEqual(plan.config.sites,before.sites);
  assert.deepEqual(plan.config.rules,before.rules);
  assert.deepEqual(plan.config.protection,before.protection);
  assert.deepEqual(plan.config.legacy.converted,[1,2,3,4]);
  assert.deepEqual(plan.config.legacy.sets,[]);
  assert.deepEqual(plan.config.legacy.reasons,{});
  assert.deepEqual(plan.legacySets,[]);
  assert.deepEqual(plan.seeds,{});
  assert.ok(plan.notices.some(n=>n.includes('Block set 1:') && n.includes('original delay behavior')));
  assert.ok(plan.notices.some(n=>n.includes('Block set 2:') && n.includes('original delay behavior')));
}

test('the preceding-build file restores Website edits and never revives a deleted delay',()=>{
  // This is not an export generated using the now-corrected projection.
  const fresh=migrateLegacy(before.legacy.options,{source:'normalized',now});
  assert.deepEqual(fresh.legacySets,[1,2,4]);
  const plan=parseImport(JSON.stringify(fixture.file),{now});
  expectRestored(plan);
  expectRestored(parseImport(exportSettings(plan.config),{previous:plan.config,now}));
});

test('the preceding-build synced document restores the same rules and retains matching local balances',async()=>{
  const sync=createSyncTransfer({get:async()=>structuredClone(fixture.sync)});
  const restored=await sync.read(7,text=>parseImport(text,{previous:before,now}));
  expectRestored(restored);
  const engine=createEngine(before,{start:now,checkpoint:fixture.checkpoint}).reconfigure(restored.config);
  assert.equal(engine.seeds()[rule(before,3).id].spent,12.5);
  assert.equal(engine.seeds()['native-budget'].spent,4);
  assert.equal(engine.checkpoint().statistics[rule(before,1).id].total,123000);
});

test('an unrelated Classic edit retains previously converted delays and their Website-authored changes',()=>{
  const old=before.legacy.options;
  const compile=(options,n)=>{
    const expressions=globalThis.LeechBlockLegacy.getRegExpSites(options[`sites${n}`],options.matchSubdomains);
    for (const key of ['block','allow','refer','keyword']) options[`${key}RE${n}`]=expressions[key];
  };
  const {draft,losses}=classicDraft(before,old,{...old,setName3:'Renamed budget'},compile,now);
  assert.deepEqual(losses,[]);
  for (const n of [1,2]) {
    assert.deepEqual(rule(draft,n),rule(before,n));
    assert.deepEqual(site(draft,n),site(before,n));
  }
  assert.equal(rule(draft,3).name,'Renamed budget');
  assert.equal(rule(draft,3).amount,35);
  assert.equal(rule(draft,4),undefined);
  assert.ok(draft.legacy.converted.includes(4));
  assert.ok(!draft.legacy.sets.includes(4));
});

test('only unchanged preceding-build delay policies remain grandfathered on Classic saves',()=>{
  const {options}=before.legacy;
  const changed=migrateLegacy({...options,activeBlock2:false,times1:'1000-1100'},{source:'profile',previous:before,now});
  assert.deepEqual(changed.legacySets,[1,2]);
  assert.ok(changed.config.legacy.converted.includes(4));
  assert.equal(rule(changed.config,4),undefined,'deleted delay remains a tombstone');
  assert.equal(rule(compileInstalledRules(changed.config),4),undefined);
  const initiallyEligible=migrateLegacy({...options,activeBlock1:true,warnSecs:'0'},{source:'profile',now}).config;
  assert.ok(rule(initiallyEligible,1));
  assert.ok(rule(initiallyEligible,2));
  const newWarning=migrateLegacy({...initiallyEligible.legacy.options,warnSecs:'60'},{source:'profile',previous:initiallyEligible,now});
  assert.ok(newWarning.legacySets.includes(1));
  assert.ok(newWarning.legacySets.includes(2));
});

// Select the next full warning interval using the browser's local clock, even
// if this fixture was recorded in a different time zone.
function nextStart(time) {
  const start=new Date(time);
  start.setHours(13,10,0,0);
  if (+start-120000<time) start.setDate(start.getDate()+1);
  return +start;
}

async function storedProfile() {
  const persisted={
    [STATE]:{schema:1,workspace:{format:2,revision:7,config:structuredClone(before),versions:[{revision:7,date:new Date(now).toISOString(),summary:['Edited delays'],config:withCurrentAccess(before)}]},notices:[],retired:{}},
    [USAGE]:{revision:7,checkpoint:structuredClone(fixture.checkpoint)},
  };
  const storage={get:async()=>structuredClone(persisted),set:async patch=>Object.assign(persisted,structuredClone(patch))};
  let engine;
  const live={configure(config,{checkpoint}){engine=createEngine(config,{start:now,checkpoint,requireGate:true});},snapshot:()=>engine.snapshot(),checkpoint:()=>engine.checkpoint(),seeds:()=>engine.seeds()};
  const repo=createRepository({storage,live,initial:()=>assert.fail('a stored profile must not be initialized as raw Classic settings'),clock:()=>now});
  await repo.start();
  return {repo,engine};
}

test('a stored preceding-build profile restores counters, warns before scheduled delays, and gates only genuine navigation for a navigation-only delay',async()=>{
  const {repo,engine}=await storedProfile();
  assert.equal(repo.revision(),7);
  assert.deepEqual(repo.config(),before);
  assert.equal(engine.seeds()[rule(before,3).id].spent,12.5);
  assert.equal(engine.seeds()['native-budget'].spent,4);
  const statistics=engine.checkpoint().statistics;
  for(const [id,entry] of Object.entries(fixture.checkpoint.statistics)) assert.deepEqual(statistics[id],entry);
  for(const [id,entry] of Object.entries(statistics)) if(!fixture.checkpoint.statistics[id]) assert.equal(entry.total,0,'a newly tracked rule cannot acquire historical usage');

  const start=nextStart(engine.time);
  engine.advanceTo(start-120000,{idle:true});
  const tabs=[
    {id:1,site:navigation.id,url:'https://website-edited.example/',navigation:0,gated:false},
    {id:2,site:scheduled.id,url:'https://scheduled.example/',navigation:0,gated:false},
    {id:3,site:navigation.id,url:'https://navigate.example/',navigation:0,gated:false},
  ];
  const observe=actions=>engine.applyAll(actions,tabs);
  const open=({id,site,url,gated})=>({type:'open',site,tab:id,url,focused:true,gated,waitGate:gated});
  const tab=(s,id)=>engine.snapshot()[s.id].tabs.find(t=>t.id===id);
  observe(tabs.map(open));
  assert.equal(tab(navigation,1).warning,null);
  assert.equal(tab(scheduled,2).warning,null);
  engine.advanceTo(start-90000);
  assert.equal(tab(navigation,1).warning?.seconds,90,'the Website-edited warning lead time survives');
  assert.equal(tab(scheduled,2).warning,null);
  engine.advanceTo(start-60000);
  assert.equal(tab(scheduled,2).warning?.seconds,60);
  assert.equal(tab(scheduled,2).warning?.ruleId,rule(before,2).id);
  engine.advanceTo(start);
  assert.equal(tab(navigation,1).state,'allowed','already-open pages are not interrupted');
  assert.equal(tab(navigation,3).state,'allowed');
  assert.equal(tab(navigation,1).warning,null);
  assert.equal(tab(scheduled,2).state,'click','a scheduled immediate delay requires a real gate');
  assert.equal(tab(scheduled,2).waitSeconds,20,'the Website-edited duration survives');

  // Even a same-URL genuine reload is a new Classic navigation; an ordinary
  // repeat sample of another tab must not interrupt that tab.
  tabs[0].navigation=1;
  observe([]);
  assert.equal(tab(navigation,1).state,'click');
  assert.equal(tab(navigation,1).waitSeconds,45);
  assert.equal(engine.waitMayDelayAccess([navigation.id],1,start+1000),true);
  assert.equal(engine.waitMayDelayAccess([navigation.id],1,start+24*60*60*1000),false);
  assert.equal(engine.waitMayDelayAccess([navigation.id],3,start+1000),false);
  assert.equal(tab(navigation,3).state,'allowed');
  observe([]);
  assert.equal(tab(navigation,3).state,'allowed');

  tabs[1].gated=true;
  observe([{type:'activity',site:scheduled.id,tab:2,gated:true,waitGate:true}]);
  assert.equal(tab(scheduled,2).state,'waiting');
  engine.advanceTo(start+20000);
  assert.equal(tab(scheduled,2).state,'allowed');
  tabs[1].gated=false;
  observe([{type:'activity',site:scheduled.id,tab:2,gated:false,waitGate:false}]);

  // The outstanding but unobserved navigation delay expires with its period;
  // without another navigation it must not recur at tomorrow's start.
  engine.advanceTo(start+600000);
  assert.equal(tab(navigation,1).state,'allowed');
  const another={id:4,site:scheduled.id,url:'https://scheduled.example/',navigation:2,gated:false};
  tabs.push(another);
  observe([open(another)]);
  const following=nextStart(engine.time);
  engine.advanceTo(following-60000);
  assert.equal(tab(scheduled,2).warning,null,'a completed host admission is not warned again');
  assert.equal(tab(scheduled,4).warning?.seconds,60,'an independently unadmitted tab still receives its warning');
  engine.advanceTo(following);
  assert.equal(tab(navigation,1).state,'allowed');
  assert.equal(tab(navigation,3).state,'allowed');
  assert.equal(tab(scheduled,2).state,'allowed');
  assert.equal(tab(scheduled,4).state,'click');
});

test('restoring a pending navigation-only gate while its schedule is active does not bypass the delay',()=>{
  const start=nextStart(now);
  const engine=createEngine(before,{start,requireGate:true});
  const url='https://navigate.example/';
  engine.applyAll([{type:'open',site:navigation.id,tab:1,url,focused:true,gated:true,waitGate:true}], [{id:1,url,navigation:0,gated:true}]);
  assert.equal(engine.snapshot()[navigation.id].tabs[0].state,'waiting');
  assert.equal(engine.snapshot()[navigation.id].tabs[0].waitSeconds,45);
});

test('warn-immediate suppresses an inherited warning for a converted navigation-only delay, not an explicit one',()=>{
  const config=structuredClone(before);
  const start=nextStart(now);
  const warnings=()=>{
    const engine=createEngine(config,{start:start-60000});
    engine.apply({type:'open',site:navigation.id,url:'https://navigate.example/'});
    engine.apply({type:'open',site:scheduled.id,url:'https://scheduled.example/'});
    return [navigation,scheduled].map(site=>engine.snapshot()[site.id].warning?.seconds ?? null);
  };
  delete site(config,2).warningSeconds;
  config.legacy.options.warnImmediate=true;
  assert.deepEqual(warnings(),[60,60]);
  delete site(config,1).warningSeconds;
  assert.deepEqual(warnings(),[null,60]);
  config.legacy.options.warnImmediate=false;
  assert.deepEqual(warnings(),[60,60]);
});
