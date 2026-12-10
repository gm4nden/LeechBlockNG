import test from 'node:test';
import assert from 'node:assert/strict';
import {migrateLegacy,parseImport,validateConfig,exportSettings} from '../website/migration.mjs';
import {classicDraft} from '../website/service.mjs';
import {createEngine} from '../prototype/simulation.mjs';
import {NOW,timerId,asLegacyText} from './fixtures/website-legacy.mjs';

const days=()=>Array(7).fill(true);
const ruleId=n=>`legacy-rule-${timerId(n)}`;
const byId=(config,id)=>config.rules.find(rule=>rule.id===id);
const patterns=(config,id)=>config.sites.find(site=>site.id===id).patterns;
const budget=(n,site,extra={})=>({setName:site,sites:site,timerId:timerId(n),limitMins:'10',limitPeriod:'3600',...extra});
function optionsFor(sets) {
  const options={numSets:String(sets.length)};
  sets.forEach((set,i)=>{
    for(const [key,value] of Object.entries({days:days(),activeBlock:true,countFocus:false,...set})) options[key+(i+1)]=value;
  });
  return options;
}
function compile(options,n) {
  const compiled=globalThis.LeechBlockLegacy.getRegExpSites(options['sites'+n],options.matchSubdomains);
  for(const name of ['block','allow','refer','keyword']) options[name+'RE'+n]=compiled[name];
}
function save(current,raw,previous=current.legacy.options,now=NOW) {
  const {draft,losses}=classicDraft(current,previous,raw,compile,now);
  assert.deepEqual(losses,[]);
  validateConfig(draft);
  return draft;
}
const usage=(spent,now=NOW)=>[now/1000-3600,spent,globalThis.LeechBlockLegacy.getTimePeriodStart(now/1000,'3600',''),spent,0,0,0,0,0];
const balance=(engine,site,id)=>engine.snapshot()[site].budgets.find(b=>b.id===id)?.balance;

test('an expired migrated lockdown or minimum remains assigned to Classic until that set is edited',()=>{
  for(const temporary of [4,8]) for(const reversed of [false,true]) {
    const protectedSet=budget(1,'locked.example'), unrelated=budget(2,'other.example');
    const raw=optionsFor([protectedSet,unrelated]);
    const timedata=usage(420);
    timedata[temporary]=NOW/1000+10;
    raw.timedata1=timedata;
    const {config:current}=migrateLegacy(raw,{now:NOW});
    const installed={...current.legacy.options,timedata1:timedata};
    const id=ruleId(1), beforeSite=current.legacy.members[1][0];
    assert.deepEqual(current.legacy.sets,[1]);
    assert.equal(byId(current,id),undefined);

    // The edit and possibly reorder happen after expiry. Both freshly
    // calculated native projections now include the formerly Classic set.
    unrelated.setName='Unrelated rename';
    const edited=optionsFor(reversed?[unrelated,protectedSet]:[protectedSet,unrelated]);
    const n=reversed?2:1, other=reversed?1:2, now=NOW+30_000;
    const next=save(current,edited,installed,now);
    assert.deepEqual(next.legacy.sets,[n]);
    assert.deepEqual(next.legacy.converted,[other]);
    assert.deepEqual(next.legacy.order,[ruleId(2)]);
    assert.equal(next.legacy.options['timerId'+n],timerId(1));
    assert.equal(next.legacy.options['limitMins'+n],'10');
    assert.equal(next.legacy.options['setName'+other],'Unrelated rename');
    assert.equal(byId(next,id),undefined,'do not claim native ownership while dropping the actual restriction');
    assert.match(next.legacy.reasons[n],/existing classic set retained in the original evaluator/i);
    assert.deepEqual(next.legacy.members[n],[beforeSite]);
    assert.deepEqual(patterns(next,beforeSite),['locked.example']);

    const explicit={...next.legacy.options,['limitMins'+n]:'12'};
    const converted=save(next,explicit,{...next.legacy.options,['timedata'+n]:timedata},now);
    assert.ok(!converted.legacy.sets.includes(n));
    assert.ok(converted.legacy.converted.includes(n));
    const rule=byId(converted,id);
    assert.equal(rule.amount,12);
    assert.equal(rule.legacySet,n);
    assert.equal(rule.timer.id,timerId(1));
    assert.deepEqual(rule.members,[beforeSite]);
  }
});

test('reintroduced Alpha never claims the retained ID or spent budget of renamed Beta',()=>{
  for(const reversed of [false,true]) for(const classicBeta of [false,true]) {
    const original=budget(1,'alpha.example');
    const {config:initial}=migrateLegacy(optionsFor([original]),{now:NOW});
    const originalSite=byId(initial,ruleId(1)).members[0];
    const renamed=budget(1,'beta.example');
    const current=save(initial,optionsFor([renamed]));
    assert.deepEqual(byId(current,ruleId(1)).members,[originalSite]);
    current.sites.find(site=>site.id===originalSite).name='My Beta';
    const native={id:'native-beta',name:'Website-authored Beta budget',kind:'budget',members:[originalSite],enabled:true,amount:5,period:60,method:'fixed',schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}]};
    current.rules.push(native);
    const engine=createEngine(current,{start:NOW,seeds:{[native.id]:{spent:3},[ruleId(1)]:{spent:4}}});
    const alpha=budget(2,'alpha.example');
    const beta={...renamed,closeTab:classicBeta};
    const draft=save(current,optionsFor(reversed?[beta,alpha]:[alpha,beta]));
    const alphaSite=byId(draft,ruleId(2)).members[0];
    assert.notEqual(alphaSite,originalSite);
    assert.deepEqual(patterns(draft,alphaSite),['alpha.example']);
    assert.deepEqual(patterns(draft,originalSite),['beta.example']);
    assert.equal(draft.sites.find(s=>s.id===originalSite).name,'My Beta');
    assert.deepEqual(byId(draft,native.id),native);
    if(classicBeta) {
      const n=reversed?1:2;
      assert.ok(draft.legacy.sets.includes(n));
      assert.deepEqual(draft.legacy.members[n],[originalSite]);
      assert.equal(byId(draft,ruleId(1)),undefined);
    } else assert.deepEqual(byId(draft,ruleId(1)).members,[originalSite]);
    const next=engine.reconfigure(draft);
    assert.equal(balance(next,originalSite,native.id),2);
    assert.equal(balance(next,alphaSite,native.id),undefined);
    assert.equal(balance(next,alphaSite,ruleId(2)),10);
    if(!classicBeta) assert.equal(balance(next,originalSite,ruleId(1)),6);
  }
});

test('renaming an unrelated Classic set leaves website-authored shared membership on Alpha',()=>{
  for(const reversed of [false,true]) {
    const alpha=budget(1,'alpha.example'), beta=budget(2,'beta.example'), gamma=budget(3,'gamma.example');
    const shared=budget(4,'beta.example gamma.example',{setName:'Shared allowance',limitMins:'20'});
    const sets=reversed?[beta,gamma,shared,alpha]:[alpha,beta,gamma,shared];
    const {config:current}=migrateLegacy(optionsFor(sets),{now:NOW});
    const alphaId=byId(current,ruleId(1)).members[0];
    const group=byId(current,ruleId(4));
    const oldMembers=[...group.members];
    assert.equal(group.shared,true);
    assert.ok(!oldMembers.includes(alphaId));
    group.members=[...oldMembers,alphaId];
    group.amount=18;
    const engine=createEngine(current,{start:NOW,seeds:{[group.id]:{spent:9}}});
    const delta={...alpha,sites:'delta.example'};
    const draft=save(current,optionsFor(reversed?[beta,gamma,shared,delta]:[delta,beta,gamma,shared]));
    const deltaId=byId(draft,ruleId(1)).members[0];
    assert.notEqual(deltaId,alphaId);
    assert.deepEqual(patterns(draft,alphaId),['alpha.example']);
    assert.deepEqual(patterns(draft,deltaId),['delta.example']);
    assert.deepEqual(byId(draft,group.id).members,group.members);
    assert.equal(byId(draft,group.id).amount,18);
    const next=engine.reconfigure(draft);
    assert.equal(balance(next,alphaId,group.id),9);
    assert.equal(balance(next,deltaId,group.id),undefined);
    next.apply({type:'open',site:alphaId,url:'https://alpha.example/',focused:true});
    next.apply({type:'advance',seconds:60});
    for(const member of group.members) assert.equal(balance(next,member,group.id),8);
    next.apply({type:'close',site:alphaId});
    next.apply({type:'open',site:deltaId,url:'https://delta.example/',focused:true});
    next.apply({type:'advance',seconds:60});
    assert.equal(balance(next,alphaId,group.id),8);
  }
});

test('reordering and editing Classic group membership applies only the actual membership delta',()=>{
  for(const removedByWebsite of [false,true]) {
    const alpha=budget(1,'alpha.example'), beta=budget(2,'beta.example'), gamma=budget(3,'gamma.example'), delta=budget(4,'delta.example');
    const shared=budget(5,'beta.example gamma.example',{setName:'Shared allowance',limitMins:'20'});
    const {config:current}=migrateLegacy(optionsFor([alpha,beta,gamma,delta,shared]),{now:NOW});
    const [alphaId,betaId,gammaId,deltaId]=[1,2,3,4].map(n=>byId(current,ruleId(n)).members[0]);
    const group=byId(current,ruleId(5));
    assert.deepEqual(group.members,[betaId,gammaId]);
    group.members=removedByWebsite?[betaId,alphaId]:[betaId,gammaId,alphaId];
    group.amount=18;
    const engine=createEngine(current,{start:NOW,seeds:{[group.id]:{spent:9}}});

    const reordered=save(current,optionsFor([alpha,gamma,beta,delta,shared]));
    assert.deepEqual(byId(reordered,group.id).members,group.members,'a slot reorder is not a membership edit');
    const edited=save(reordered,optionsFor([alpha,gamma,beta,delta,{...shared,sites:'gamma.example delta.example'}]));
    const members=removedByWebsite?[alphaId,deltaId]:[gammaId,alphaId,deltaId];
    assert.deepEqual(byId(edited,group.id).members,members,'remove Beta, add Delta, and keep untouched website membership edits');
    assert.equal(byId(edited,group.id).amount,18);
    const next=engine.reconfigure(reordered).reconfigure(edited);
    for(const member of members) assert.equal(balance(next,member,group.id),9);
    assert.equal(balance(next,betaId,group.id),undefined);
    if(removedByWebsite) assert.equal(balance(next,gammaId,group.id),undefined);
    next.apply({type:'open',site:alphaId,url:'https://alpha.example/',focused:true});
    next.apply({type:'advance',seconds:60});
    for(const member of members) assert.equal(balance(next,member,group.id),8);
  }
});

test('deleted scheduled delay stays deleted across evaluator changes, backups, and reorder',()=>{
  const delay={setName:'Scheduled delay',sites:'delay.example',timerId:timerId(1),times:'0900-1700',blockURL:'delayed.html?$S&$U',delaySecs:'30'};
  const unrelated=budget(2,'other.example');
  const {config:current}=migrateLegacy(optionsFor([delay,unrelated]),{now:NOW});
  assert.equal(byId(current,ruleId(1)).kind,'entry');
  current.rules=current.rules.filter(r=>r.id!==ruleId(1));

  const raw={...optionsFor([{...unrelated,setName:'Other renamed'},delay]),warnSecs:'60'};
  assert.ok(migrateLegacy(raw,{previous:current,now:NOW}).config.legacy.sets.includes(2),'advance warnings would normally return the scheduled delay to Classic');
  const {draft,losses,notices}=classicDraft(current,current.legacy.options,raw,compile,NOW);
  assert.deepEqual(losses,[]);
  assert.ok(!notices.some(notice=>notice.startsWith('Block set 2 (')));
  validateConfig(draft);
  for(const candidate of [draft,parseImport(exportSettings(draft),{previous:draft,now:NOW}).config]) {
    assert.deepEqual(candidate.legacy.sets,[]);
    assert.deepEqual(candidate.legacy.converted,[1,2]);
    assert.equal(candidate.legacy.options.timerId2,timerId(1));
    assert.equal(byId(candidate,ruleId(1)),undefined);
    assert.equal(byId(candidate,ruleId(2)).name,'Other renamed');
    assert.ok(!Object.hasOwn(candidate.legacy.reasons,2));
    assert.ok(!Object.hasOwn(candidate.legacy.members,2));

    const reopened=save(candidate,optionsFor([delay,unrelated]));
    assert.deepEqual(reopened.legacy.sets,[]);
    assert.equal(reopened.legacy.options.timerId1,timerId(1));
    assert.equal(byId(reopened,ruleId(1)),undefined,'the deleted timer must not become native again either');
    const replacement=save(reopened,optionsFor([{...delay,timerId:timerId(3)},unrelated]));
    assert.equal(byId(replacement,ruleId(3)).kind,'entry','a genuinely new timer can create a rule');
    assert.equal(byId(replacement,ruleId(1)),undefined);
  }
});

test('an unrelated Classic form save retains archived historical sync preferences',()=>{
  const {config:current}=migrateLegacy({...optionsFor([budget(1,'alpha.example')]),sync:true,autoExportSync:true},{now:NOW});
  const renamed=optionsFor([budget(1,'alpha.example',{setName:'Renamed'})]);
  const physical={...current.legacy.options,sync:false};
  const next=save(current,renamed,physical);
  assert.equal(next.legacy.options.sync,true);
  assert.equal(next.legacy.options.autoExportSync,true);
  assert.equal(byId(next,ruleId(1)).name,'Renamed');
});

test('pre-ID copies before and after Original preserve its installed spent counter through picker and raw Classic saves',()=>{
  const original={setName:'Original',sites:'media.example',limitMins:'10',limitPeriod:'3600'};
  const raw={...optionsFor([original]),timedata1:usage(540)};
  const {config:current,seeds}=migrateLegacy(raw,{now:NOW});
  const installed={...current.legacy.options,timedata1:raw.timedata1};
  const old=byId(current,current.legacy.order[0]);
  const engine=createEngine(current,{start:NOW,seeds});
  for(const reversed of [false,true]) {
    const copy={...original,setName:'Copy'};
    const backup=optionsFor(reversed?[original,copy]:[copy,original]);
    const picked=parseImport(asLegacyText(backup),{previous:current,now:NOW,classicOnly:true});
    assert.deepEqual(picked.seeds,{});
    for(const draft of [picked.config,save(current,picked.config.legacy.options,installed),save(current,backup,installed)]) {
      const orig=draft.rules.find(r=>r.name==='Original'), dup=draft.rules.find(r=>r.name==='Copy');
      assert.equal(orig.id,old.id);
      assert.equal(orig.timer.id,old.timer.id);
      assert.equal(orig.legacySet,reversed?1:2);
      assert.equal(draft.legacy.options['timerId'+orig.legacySet],old.timer.id);
      assert.notEqual(dup.id,old.id);
      assert.notEqual(dup.timer.id,old.timer.id);
      assert.equal(draft.legacy.options['timerId'+dup.legacySet],dup.timer.id);
      assert.deepEqual(orig.members,old.members);
      assert.deepEqual(dup.members,old.members);
      const next=engine.reconfigure(draft);
      assert.equal(balance(next,orig.members[0],orig.id),1);
      assert.equal(balance(next,dup.members[0],dup.id),10);
    }
  }
});
