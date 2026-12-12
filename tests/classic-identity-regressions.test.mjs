import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {migrateLegacy,parseImport,validateConfig,exportSettings} from '../website/migration.mjs';
import {classicDraft} from '../website/service.mjs';
import {createRepository} from '../website/repository.mjs';
import {createSyncTransfer} from '../website/sync.mjs';
import {createEngine} from '../prototype/simulation.mjs';
import {matchesPage} from '../prototype/matching.mjs';
import {legacyFixedStart} from '../prototype/simulation-time.mjs';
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

test('an expired migrated lockdown or minimum keeps its form and timer identity until that set is edited',()=>{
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
    assert.equal(byId(next,id),undefined,'an unrelated save must not change the advanced form representation');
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
  assert.ok(migrateLegacy(raw,{now:NOW}).config.legacy.sets.includes(2),'an undeleted scheduled delay with warnings would use advanced settings');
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

test('file and Sync restore the actual native and Classic ownership of overlapping older delays',async()=>{
  // Start with a real preceding-build export containing the grandfathered
  // navigation-only delay, its Website edits and a deleted converted delay.
  const {file}=JSON.parse(readFileSync(new URL('./fixtures/website-c85ed78.json',import.meta.url),'utf8'));
  const current=parseImport(JSON.stringify(file),{now:NOW}).config;
  const original=byId(current,ruleId(1));
  const raw={};
  for(const [key,value] of Object.entries(current.legacy.options)) {
    const match=/^(.+?)(\d+)$/.exec(key);
    if(match) {
      raw[match[1]+(Number(match[2])+1)]=value;
      if(match[2]==='1') raw[key]=value;
    } else raw[key]=value;
  }
  Object.assign(raw,{numSets:'5',timerId1:timerId(8),setName1:'Video navigation delay',sites1:'navigate.example/video'});
  compile(raw,1);
  const draft=save(current,raw);
  assert.deepEqual(byId(draft,original.id),{...original,legacySet:2});
  assert.deepEqual(draft.legacy.sets,[1]);
  assert.deepEqual(draft.legacy.converted,[2,3,4,5]);
  assert.equal(byId(draft,ruleId(8)),undefined);
  assert.equal(byId(draft,ruleId(4)),undefined);

  const backup=exportSettings(draft), items={};
  const storage={async get(){return structuredClone(items);},async set(values){Object.assign(items,structuredClone(values));}};
  await createSyncTransfer(storage).write(1,backup,()=>{});
  const check=source=>{
    for(const previous of [undefined,draft]) {
      const {config,seeds}=parseImport(source,{previous,now:NOW});
      assert.deepEqual(seeds,{});
      assert.deepEqual(config.rules,draft.rules);
      assert.deepEqual(config.sites,draft.sites);
      assert.deepEqual(config.legacy.sets,[1]);
      assert.deepEqual(config.legacy.converted,[2,3,4,5]);
      assert.equal(config.legacy.options.timerId1,timerId(8));
      assert.equal(config.legacy.options.sites1,'navigate.example/video');
      assert.equal(config.legacy.options.activeBlock1,false);
      assert.equal(config.legacy.options.timerId2,timerId(1));
      const engine=createEngine(config,{start:NOW,requireGate:true}), [site]=original.members;
      const url='https://navigate.example/article';
      engine.applyAll([{type:'open',site,tab:1,url,focused:true,gated:true,waitGate:true}],[{id:1,url,navigation:0,gated:true}]);
      assert.equal(engine.snapshot()[site].tabs[0].state,'waiting');
      assert.equal(engine.snapshot()[site].tabs[0].waitSeconds,45);
    }
  };
  check(backup);
  await createSyncTransfer(storage).read(2,(text,source)=>{
    assert.equal(source,'website');
    check(text);
  });

  // Claiming both overlapping native scopes is not an authentic mixture.
  const overlap=structuredClone(draft);
  overlap.legacy.converted.push(1);
  overlap.legacy.sets=[];
  overlap.legacy.reasons={};
  overlap.legacy.members={};
  overlap.rules.push({...original,id:ruleId(8),legacySet:1,timer:{...original.timer,id:timerId(8)}});
  assert.throws(()=>parseImport(exportSettings(overlap),{now:NOW}),/conversion identity/);
  const olderOverlap=structuredClone(overlap);
  delete olderOverlap.legacy.partition;
  assert.throws(()=>parseImport(exportSettings(olderOverlap),{now:NOW}),/conversion identity/);
  // A saved owner still needs a policy that could convert under the older writer.
  const unsupported=structuredClone(draft);
  unsupported.legacy.options.closeTab2=true;
  assert.throws(()=>parseImport(exportSettings(unsupported),{now:NOW}),/conversion identity/);
  const wrongTimer=structuredClone(draft);
  byId(wrongTimer,original.id).timer.id=timerId(9);
  assert.throws(()=>parseImport(exportSettings(wrongTimer),{now:NOW}),/migrated rule identity/);

  // A tombstone for an overlapping converted slot also must not win a scope
  // and displace an active native owner during import validation.
  overlap.rules.pop();
  const {config:deleted}=parseImport(exportSettings(overlap),{now:NOW});
  assert.deepEqual(deleted.rules,draft.rules);
  assert.deepEqual(deleted.legacy.sets,[]);
  assert.ok(deleted.legacy.converted.includes(1));
});

test('file and Sync retain shared website partitions after deletion of their original singleton rule',async()=>{
  const news=budget(1,'news.example'), shared=budget(2,'news.example video.example',{setName:'Shared News and Video'});
  const delay={setName:'News and Social navigation delay',sites:'news.example social.example',timerId:timerId(3),
    times:'0000-2400',blockURL:'delayed.html?$S&$U',delaySecs:'30'};
  const {config:current}=migrateLegacy(optionsFor([news,shared,delay]),{now:NOW});
  const newsId=byId(current,ruleId(1)).members[0], videoId=byId(current,ruleId(2)).members.find(id=>id!==newsId);
  const socialId=byId(current,ruleId(3)).members.find(id=>id!==newsId);
  // Format v1's earlier writer also converted navigation-only delays.
  current.legacy.options.activeBlock3=false;
  current.rules=current.rules.filter(rule=>rule.id!==ruleId(1));
  validateConfig(current);
  const backup=exportSettings(current), items={};
  const storage={async get(){return structuredClone(items);},async set(values){Object.assign(items,structuredClone(values));}};
  await createSyncTransfer(storage).write(1,backup,()=>{});
  const check=text=>{
    for(const previous of [undefined,current]) {
      const {config,seeds}=parseImport(text,{previous,now:NOW});
      assert.deepEqual(seeds,{});
      assert.deepEqual(config.rules,current.rules);
      assert.deepEqual(config.sites,current.sites);
      assert.deepEqual(config.legacy.converted,[1,2,3]);
      assert.deepEqual(config.legacy.sets,[]);
      assert.equal(config.legacy.options.activeBlock3,false);
      assert.deepEqual(byId(config,ruleId(2)).members,[newsId,videoId]);
      assert.deepEqual(byId(config,ruleId(3)).members,[newsId,socialId]);
      const engine=createEngine(config,{start:NOW,requireGate:true});
      assert.equal(balance(engine,newsId,ruleId(1)),undefined);
      assert.equal(balance(engine,newsId,ruleId(2)),10);
      assert.equal(balance(engine,videoId,ruleId(2)),10);
      assert.equal(balance(engine,socialId,ruleId(2)),undefined);
      const url='https://social.example/';
      const tab={id:1,site:socialId,url,navigation:0,gated:false};
      engine.applyAll([{type:'open',site:socialId,tab:1,url,focused:true}], [tab]);
      assert.equal(engine.snapshot()[socialId].tabs[0].state,'allowed','restore does not interrupt an already-open article');
      tab.navigation=1;
      engine.applyAll([],[tab]);
      assert.equal(engine.snapshot()[socialId].tabs[0].state,'click','a subsequent genuine navigation requires the saved delay');
      assert.equal(engine.snapshot()[socialId].tabs[0].waitSeconds,30);
    }
  };
  check(backup);
  await createSyncTransfer(storage).read(2,(text,source)=>{
    assert.equal(source,'website');
    check(text);
  });
});

test('removing a Classic singleton leaves archived shared scopes independent of Website aliases on file and Sync restore',async()=>{
  // Classic can remove the singleton altogether, unlike deleting its
  // Website restriction (which leaves the original numbered slot archived).
  const a=budget(1,'news.example');
  const ab=budget(2,'news.example video.example');
  const ac=budget(3,'news.example social.example');
  const unsupported=budget(4,'social.example/private',{closeTab:true});
  const retired=budget(5,'retired.example');
  // The original site ID also need not be the deterministic ID for its
  // current Classic domain: an earlier rename can have preserved it.
  const {config:initial}=migrateLegacy(optionsFor([{...a,sites:'former-news.example'}]),{now:NOW});
  const originalNews=byId(initial,ruleId(1)).members[0];
  const renamed=save(initial,optionsFor([a]));
  const current=save(renamed,optionsFor([a,ab,ac,unsupported,retired]));
  assert.equal(byId(current,ruleId(1)).members[0],originalNews);
  current.rules=current.rules.filter(rule=>rule.id!==ruleId(5));
  const ids=Object.fromEntries(current.sites.flatMap(site=>site.patterns.map(pattern=>[pattern,site.id])));
  const draft=save(current,optionsFor([ab,ac,unsupported,retired]));
  const news=ids['news.example'], video=ids['video.example'], social=ids['social.example'];
  assert.deepEqual(byId(draft,ruleId(2)).members,[news,video]);
  assert.deepEqual(byId(draft,ruleId(3)).members,[news,social]);
  assert.equal(byId(draft,ruleId(1)),undefined);
  assert.equal(byId(draft,ruleId(5)),undefined);
  draft.sites.find(site=>site.id===news).patterns.push('news-alias.example');
  draft.sites.find(site=>site.id===video).patterns.push('video-alias.example');
  validateConfig(draft);
  const backup=exportSettings(draft), items={};
  const storage={async get(){return structuredClone(items);},async set(values){Object.assign(items,structuredClone(values));}};
  await createSyncTransfer(storage).write(1,backup,()=>{});
  const check=text=>{
    const {config,seeds}=parseImport(text,{now:NOW});
    assert.deepEqual(seeds,{});
    assert.deepEqual(config.rules,draft.rules);
    assert.deepEqual(config.sites,draft.sites);
    assert.deepEqual(config.legacy.sets,[3]);
    assert.deepEqual(config.legacy.converted,[1,2,4]);
    assert.equal(byId(config,ruleId(1)),undefined);
    assert.equal(byId(config,ruleId(4)),undefined);
    assert.equal(byId(config,ruleId(5)),undefined);
    const engine=createEngine(config,{start:NOW});
    const checkAlias=(site,url,owner,unrelated)=>{
      assert.ok(matchesPage(config.sites.find(item=>item.id===site),{url}));
      engine.apply({type:'open',site,url,focused:true});
      engine.apply({type:'advance',seconds:60});
      assert.equal(balance(engine,site,owner),9);
      if(unrelated) assert.equal(balance(engine,site,unrelated),undefined);
      engine.apply({type:'close',site});
    };
    checkAlias(video,'https://video-alias.example/',ruleId(2),ruleId(3));
    assert.equal(balance(engine,news,ruleId(3)),10);
    assert.equal(balance(engine,social,ruleId(3)),10);
    assert.equal(balance(engine,social,ruleId(2)),undefined);
    engine.apply({type:'open',site:news,url:'https://news-alias.example/',focused:true});
    engine.apply({type:'advance',seconds:60});
    assert.equal(balance(engine,video,ruleId(2)),8);
    assert.equal(balance(engine,social,ruleId(3)),9);
    return config;
  };
  const restored=check(backup);
  await createSyncTransfer(storage).read(2,(text,source)=>{
    assert.equal(source,'website');
    check(text);
  });
  const reopened=save(restored,{...restored.legacy.options,setName1:'Renamed shared'});
  assert.deepEqual(reopened.sites,restored.sites,'another Classic save must not reproject from edited aliases');
  assert.deepEqual(byId(reopened,ruleId(3)),byId(restored,ruleId(3)));
  assert.deepEqual(reopened.legacy.sets,[3]);
  // Older format-v1 files have no explicit saved partition. The archived
  // Classic intersections alone are sufficient to validate these owners.
  const old=JSON.parse(backup);
  delete old.config.legacy.partition;
  const olderRestored=check(JSON.stringify(old));
  for(const [id,pattern] of [[news,'news.example'],[video,'video.example'],[social,'social.example']]) {
    assert.deepEqual(olderRestored.legacy.partition.find(site=>site.id===id)?.patterns,[pattern]);
  }
  const resaved=save(olderRestored,{...olderRestored.legacy.options,setName3:'Renamed unsupported set'});
  assert.deepEqual(resaved.sites,olderRestored.sites);
  assert.deepEqual(resaved.rules,olderRestored.rules);
  assert.deepEqual(resaved.legacy.sets,[3]);
  const roundTrip=parseImport(exportSettings(resaved),{now:NOW}).config;
  assert.deepEqual(roundTrip.sites,resaved.sites);
  assert.deepEqual(roundTrip.rules,resaved.rules);
});

test('broadening one Classic scope does not remove the untouched Website-edited shared allowance',()=>{
  for(const reversed of [false,true]) {
    const beta=budget(1,'beta.example',{limitMins:'60'});
    const shared=budget(2,'beta.example gamma.example',{setName:'Shared allowance'});
    const {config:current}=migrateLegacy(optionsFor([beta,shared]),{now:NOW});
    const betaId=byId(current,ruleId(1)).members[0], group=byId(current,ruleId(2));
    const gammaId=group.members.find(id=>id!==betaId);
    group.members=[gammaId]; // Remove Beta in Website settings.
    const engine=createEngine(current,{start:NOW,seeds:{[group.id]:{spent:9}}});
    const broadened={...beta,sites:'beta.example gamma.example'};
    const raw=optionsFor(reversed?[shared,broadened]:[broadened,shared]);
    const draft=save(current,raw);
    assert.deepEqual(draft.legacy.sets,[]);
    assert.deepEqual(draft.legacy.converted,[1,2]);
    assert.deepEqual(byId(draft,group.id).members,[gammaId]);
    assert.deepEqual(new Set(byId(draft,ruleId(1)).members),new Set([betaId,gammaId]));
    assert.deepEqual(patterns(draft,betaId),['beta.example']);
    assert.deepEqual(patterns(draft,gammaId),['gamma.example']);
    const next=engine.reconfigure(draft);
    assert.equal(balance(next,gammaId,group.id),1);
    assert.equal(balance(next,betaId,group.id),undefined);
    assert.equal(balance(next,betaId,ruleId(1)),60);
    assert.equal(balance(next,gammaId,ruleId(1)),60);
    next.apply({type:'open',site:gammaId,url:'https://gamma.example/',focused:true});
    next.apply({type:'advance',seconds:60});
    assert.equal(balance(next,gammaId,group.id),0);
    assert.equal(next.snapshot()[gammaId].state,'blocked');
    assert.equal(balance(next,betaId,ruleId(1)),59,'the broadened allowance charges once across both websites');
  }
});

test('extending a lone Classic website keeps its identity and Website block response',()=>{
  const initial=budget(1,'alpha.example');
  const {config:current}=migrateLegacy(optionsFor([initial]),{now:NOW});
  const [site]=current.sites;
  Object.assign(site,{name:'My website',blockAction:'filter',filter:'grayscale',mute:true});
  const engine=createEngine(current,{start:NOW,seeds:{[ruleId(1)]:{spent:9}}});
  const raw=optionsFor([{...initial,sites:'alpha.example beta.example'}]);
  const draft=save(current,raw);
  assert.deepEqual(draft.sites,[{...site,patterns:['alpha.example','beta.example']}]);
  assert.deepEqual(byId(draft,ruleId(1)).members,[site.id]);
  assert.ok(!byId(draft,ruleId(1)).shared);
  const next=engine.reconfigure(draft);
  assert.equal(balance(next,site.id,ruleId(1)),1);
  for(const url of ['https://alpha.example/','https://beta.example/']) {
    assert.ok(matchesPage(draft.sites[0],{url}));
    next.apply({type:'open',site:site.id,url,focused:true});
    next.apply({type:'advance',seconds:60});
    assert.deepEqual(next.snapshot()[site.id].response,{action:'filter',redirectUrl:null,filter:'grayscale',muted:true});
    assert.equal(next.snapshot()[site.id].state,'blocked');
    next.apply({type:'close',site:site.id});
  }
  // A Website-only restriction referring to the original website must
  // not silently acquire newly added Classic domains.
  current.rules.push({id:'native-alpha',name:'Alpha only',kind:'block',members:[site.id],enabled:true,
    schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}]});
  const split=save(current,raw);
  const beta=split.sites.find(item=>item.id!==site.id);
  assert.deepEqual(patterns(split,site.id),['alpha.example']);
  assert.deepEqual(beta.patterns,['beta.example']);
  assert.deepEqual(byId(split,'native-alpha').members,[site.id]);
  assert.deepEqual(new Set(byId(split,ruleId(1)).members),new Set([site.id,beta.id]));
});

test('extending a Classic scope preserves a separately protected Classic website',()=>{
  const initial=budget(1,'alpha.example');
  const protectedSet=budget(2,'alpha.example',{prevAddons:true});
  const {config:current}=migrateLegacy(optionsFor([initial,protectedSet]),{now:NOW});
  const alpha=byId(current,ruleId(1)).members[0];
  assert.deepEqual(current.legacy.members[2],[alpha]);
  const draft=save(current,optionsFor([{...initial,sites:'alpha.example beta.example'},protectedSet]));
  const beta=draft.sites.find(site=>site.id!==alpha).id;
  assert.deepEqual(patterns(draft,alpha),['alpha.example']);
  assert.deepEqual(patterns(draft,beta),['beta.example']);
  assert.deepEqual(draft.legacy.members[2],[alpha]);
  assert.deepEqual(new Set(byId(draft,ruleId(1)).members),new Set([alpha,beta]));
  draft.sites.find(site=>site.id===alpha).patterns.push('alpha-alias.example');
  const {config}=parseImport(exportSettings(draft),{now:NOW});
  assert.deepEqual(config.legacy.members[2],[alpha]);
  assert.deepEqual(config.legacy.sets,[2]);
  assert.equal(config.legacy.options.sites2,'alpha.example');
  assert.equal(config.legacy.options.prevAddons2,true);
});

test('older backups retain a protected Classic-only association after Website aliases and further saves',async()=>{
  const protectedSet=budget(1,'alpha.example',{prevOpts:true,times:'0000-2400'});
  const native=budget(2,'beta.example');
  const path=budget(3,'beta.example/private');
  const expression=budget(4,'advanced.example',{regexpBlock:'^https://advanced\\.example/'});
  const {config:current}=migrateLegacy(optionsFor([protectedSet,native,path,expression]),{now:NOW});
  const [site]=current.legacy.members[1], alpha=current.sites.find(s=>s.id===site);
  alpha.patterns.push('alpha-alias.example');
  const file=JSON.parse(exportSettings(current));
  delete file.config.legacy.partition;
  // An unrepresentable expression or ambiguous partial match must not be
  // associated even if the file supplies a stray website reference.
  file.config.legacy.members[3]=[site];
  file.config.legacy.members[4]=[site];
  const plan=parseImport(JSON.stringify(file),{now:NOW});
  assert.deepEqual(plan.config.legacy.sets,[1,3,4]);
  assert.deepEqual(plan.config.legacy.members,{1:[site]});
  assert.deepEqual(plan.config.sites,current.sites);
  let engine;
  const repo=createRepository({
    storage:{get:async()=>({}),set:async()=>{}},initial:()=>plan,clock:()=>NOW,
    // The original evaluator owns this all-day prevOpts protection.
    legacyPolicy:config=>({lockedSets:new Set(config.legacy.sets.filter(n=>config.legacy.options[`prevOpts${n}`]))}),
    live:{configure(config,{checkpoint}){engine=createEngine(config,{start:NOW,checkpoint});},
      snapshot:()=>engine.snapshot(),checkpoint:()=>engine.checkpoint(),seeds:()=>engine.seeds(),
      async transaction(work){const next=await work(engine.checkpoint());engine=engine.reconfigure(next.config,next.checkpoint);}},
  });
  await repo.start();
  assert.deepEqual(repo.status(7).lockedSiteIds,[site]);
  const draft=save(repo.config(),{...repo.config().legacy.options,setName2:'Renamed Beta'});
  await repo.commit({actor:7,base:repo.revision(),draft});
  assert.deepEqual(repo.status(7).lockedSiteIds,[site]);
  const forbidden=structuredClone(repo.config());
  forbidden.sites.find(s=>s.id===site).patterns.push('not-editable.example');
  await assert.rejects(repo.commit({actor:7,base:repo.revision(),draft:forbidden}),/protected classic block set/i);
  assert.deepEqual(patterns(repo.config(),site),['alpha.example','alpha-alias.example']);
  // An actually removed site is not recreated or locked by a stale member.
  file.config.sites=file.config.sites.filter(s=>s.id!==site);
  const deleted=parseImport(JSON.stringify(file),{now:NOW}).config;
  assert.ok(!deleted.sites.some(s=>s.id===site));
  assert.equal(deleted.legacy.members[1],undefined);
});

test('adding Classic-only Alpha and expanding its native rule in one save preserves the same split as separate saves',()=>{
  const alpha=budget(1,'alpha.example');
  const protectedSet=budget(2,'alpha.example',{prevAddons:true});
  const {config:current}=migrateLegacy(optionsFor([alpha]),{now:NOW});
  const [site]=current.sites;
  Object.assign(site,{name:'My Alpha',blockAction:'filter',filter:'grayscale',mute:true});
  const expanded={...alpha,sites:'alpha.example beta.example'};
  const simultaneous=save(current,optionsFor([expanded,protectedSet]));
  const intermediate=save(current,optionsFor([alpha,protectedSet]));
  const sequential=save(intermediate,optionsFor([expanded,protectedSet]));
  assert.deepEqual(simultaneous,sequential);
  const beta=simultaneous.sites.find(s=>s.id!==site.id);
  assert.deepEqual(simultaneous.sites.find(s=>s.id===site.id),site);
  assert.deepEqual(beta.patterns,['beta.example']);
  assert.deepEqual(byId(simultaneous,ruleId(1)).members,[site.id,beta.id]);
  assert.deepEqual(simultaneous.legacy.members[2],[site.id]);
  const restored=parseImport(exportSettings(simultaneous),{now:NOW}).config;
  const renamed=save(restored,{...restored.legacy.options,setName1:'Renamed allowance'});
  assert.deepEqual(renamed.sites,simultaneous.sites);
  assert.deepEqual(renamed.legacy.members[2],[site.id]);
});

test('moving a Classic-only restriction to the added domain in the same save preserves the sequential split',()=>{
  const alpha=budget(1,'alpha.example');
  const protectedSet=budget(2,'alpha.example',{prevAddons:true});
  const {config:current}=migrateLegacy(optionsFor([alpha,protectedSet]),{now:NOW});
  const [site]=current.sites;
  Object.assign(site,{name:'My Alpha',blockAction:'filter',filter:'grayscale',mute:true});
  const expanded={...alpha,sites:'alpha.example beta.example'};
  const moved={...protectedSet,sites:'beta.example'};
  const simultaneous=save(current,optionsFor([expanded,moved]));
  const sequential=save(save(current,optionsFor([expanded,protectedSet])),optionsFor([expanded,moved]));
  assert.deepEqual(simultaneous,sequential);
  const beta=simultaneous.sites.find(s=>s.id!==site.id);
  assert.deepEqual(simultaneous.sites.find(s=>s.id===site.id),site);
  assert.deepEqual(beta.patterns,['beta.example']);
  assert.deepEqual(byId(simultaneous,ruleId(1)).members,[site.id,beta.id]);
  assert.deepEqual(simultaneous.legacy.members,{2:[beta.id]});
  const restored=parseImport(exportSettings(simultaneous),{now:NOW}).config;
  assert.deepEqual(restored.legacy.members,{2:[beta.id]});
  const engine=createEngine(restored,{start:NOW,seeds:{[ruleId(1)]:{spent:8}}});
  for(const [id,url,remaining] of [[site.id,'https://alpha.example/',1],[beta.id,'https://beta.example/',0]]) {
    assert.ok(matchesPage(restored.sites.find(s=>s.id===id),{url}));
    engine.apply({type:'open',site:id,url,focused:true});
    engine.apply({type:'advance',seconds:60});
    assert.equal(balance(engine,site.id,ruleId(1)),remaining);
    assert.equal(balance(engine,beta.id,ruleId(1)),remaining);
    engine.apply({type:'close',site:id});
  }
});

test('removing and re-adding a Classic scope reuses the Website-authored rule’s customized website',()=>{
  const initial=budget(1,'alpha.example'), other=budget(2,'beta.example');
  const {config:current}=migrateLegacy(optionsFor([initial,other]),{now:NOW});
  const id=byId(current,ruleId(1)).members[0], site=current.sites.find(s=>s.id===id);
  Object.assign(site,{name:'My Alpha',patterns:['alpha.example','alpha-alias.example'],blockAction:'filter',filter:'grayscale',mute:true});
  const authored={id:'native-alpha-budget',name:'Website allowance',kind:'budget',members:[id],enabled:true,
    amount:5,period:60,method:'fixed',schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}]};
  current.rules.push(authored);
  const engine=createEngine(current,{start:NOW,seeds:{[authored.id]:{spent:4}}});
  const removed=save(current,optionsFor([other]));
  assert.equal(byId(removed,ruleId(1)),undefined);
  assert.deepEqual(removed.sites.find(s=>s.id===id),site);
  assert.deepEqual(removed.legacy.partition.find(s=>s.id===id)?.patterns,['alpha.example']);
  const restored=parseImport(exportSettings(removed),{now:NOW}).config;
  const readded=save(restored,optionsFor([other,{...initial,timerId:timerId(3)}]));
  assert.equal(readded.sites.length,2,'do not create another website for Alpha');
  assert.deepEqual(readded.sites.find(s=>s.id===id),site);
  assert.deepEqual(byId(readded,ruleId(3)).members,[id]);
  assert.deepEqual(byId(readded,authored.id),authored);
  const next=engine.reconfigure(removed).reconfigure(restored).reconfigure(readded);
  assert.equal(balance(next,id,authored.id),1);
  next.apply({type:'open',site:id,url:'https://alpha-alias.example/',focused:true});
  next.apply({type:'advance',seconds:60});
  assert.equal(next.snapshot()[id].state,'blocked');
  assert.deepEqual(next.snapshot()[id].response,{action:'filter',redirectUrl:null,filter:'grayscale',muted:true});
  assert.equal(balance(next,id,ruleId(3)),9);
});

test('disjoint Website and Classic membership removals preview a removed group, never resurrect either member',()=>{
  const beta=budget(1,'beta.example'), gamma=budget(2,'gamma.example');
  const shared=budget(3,'beta.example gamma.example',{setName:'Shared allowance',limitMins:'20'});
  const {config:current}=migrateLegacy(optionsFor([beta,gamma,shared]),{now:NOW});
  const betaId=byId(current,ruleId(1)).members[0],gammaId=byId(current,ruleId(2)).members[0];
  const group=byId(current,ruleId(3));
  assert.deepEqual(group.members,[betaId,gammaId]);
  group.members=[gammaId]; // Remove Beta through Website settings.
  const engine=createEngine(current,{start:NOW,seeds:{[group.id]:{spent:9}}});

  // Remove Gamma from the archived Beta/Gamma list and reorder the slot.
  const raw=optionsFor([{...shared,sites:'beta.example'},beta,gamma]);
  const {draft,losses,notices}=classicDraft(current,current.legacy.options,raw,compile,NOW);
  validateConfig(draft);
  assert.equal(losses.length,1);
  assert.match(losses[0],/membership conflict.*shared allowance.*saving will remove/i);
  assert.ok(notices.includes(losses[0]),'the Classic save preview must require confirmation');
  assert.deepEqual(group.members,[gammaId],'a cancelled preview leaves the installed membership alone');
  assert.equal(balance(engine,gammaId,group.id),11);
  assert.equal(byId(draft,group.id),undefined);
  assert.deepEqual(draft.legacy.converted,[1,2,3]);
  assert.deepEqual(draft.legacy.sets,[]);
  assert.deepEqual(draft.legacy.order,[ruleId(1),ruleId(2)]);

  for(const config of [draft,parseImport(exportSettings(draft),{now:NOW}).config,save(draft,raw)]) {
    assert.deepEqual(config.legacy.sets,[]);
    const next=engine.reconfigure(config);
    for(const [site,id] of [[betaId,ruleId(1)],[gammaId,ruleId(2)]]) {
      assert.equal(balance(next,site,group.id),undefined);
      assert.equal(balance(next,site,id),10,'both individual allowances are unaffected');
    }
  }
  // Cancelling and correcting the Classic scope is another usable resolution.
  const corrected=save(current,optionsFor([{...shared,sites:'gamma.example'},beta,gamma]));
  assert.deepEqual(byId(corrected,group.id).members,[gammaId]);
  assert.equal(balance(engine.reconfigure(corrected),gammaId,group.id),11);
});

test('a 90-minute Classic period carries exact modular reset offsets and only warns about genuinely unrepresentable ones',()=>{
  for(const [offset,hours] of [[60,'1'],[120,'2'],[180,''],[15,null]]) {
    const {config:current}=migrateLegacy(optionsFor([budget(1,'media.example',{limitPeriod:'86400'})]),{now:NOW});
    const rule=byId(current,ruleId(1));
    rule.offset=offset;
    const raw={...current.legacy.options,limitPeriod1:'5400',closeTab1:true};
    const {draft,losses}=classicDraft(current,current.legacy.options,raw,compile,NOW);
    validateConfig(draft);
    assert.deepEqual(draft.legacy.sets,[1]);
    assert.equal(byId(draft,rule.id),undefined);
    const options=draft.legacy.options;
    assert.equal(options.limitPeriod1,'5400');
    assert.equal(options.limitOffset1,hours??'');
    const desired={...rule,period:90,offset:offset%90},start=legacyFixedStart(desired,NOW);
    for(const time of [start-1000,start,start+5400000-1000,start+5400000]) {
      const observed=globalThis.LeechBlockLegacy.getTimePeriodStart(time/1000,options.limitPeriod1,options.limitOffset1)*1000;
      if(hours===null) assert.notEqual(observed,legacyFixedStart(desired,time));
      else assert.equal(observed,legacyFixedStart(desired,time));
    }
    if(hours===null) assert.match(losses.join('\n'),/reset offset/i);
    else assert.deepEqual(losses,[]);

    const explicit=classicDraft(current,current.legacy.options,{...raw,limitOffset1:'-1'},compile,NOW);
    assert.deepEqual(explicit.losses,[]);
    assert.equal(explicit.draft.legacy.options.limitOffset1,'-1','explicit Classic offset edits take priority');
  }
});

test('Classic preview and save after a website-only import preserve physical timer IDs',async()=>{
  const physical=migrateLegacy(optionsFor([{timerId:timerId(1)},{timerId:timerId(2)}]),{now:NOW}).config.legacy.options;
  const nativeSite={id:'website-only',name:'Website only',patterns:['website.example'],exceptions:[],basis:'open'};
  const nativeRule={id:'website-budget',name:'Website allowance',kind:'budget',members:[nativeSite.id],enabled:true,
    amount:5,period:60,method:'fixed',schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}]};
  const file=exportSettings({sites:[nativeSite],rules:[nativeRule],protection:{enabled:false,windows:[],surfaces:[]}});
  const imported=parseImport(file,{now:NOW});
  assert.equal(imported.config.legacy,undefined);
  const saved={};
  let engine;
  const repo=createRepository({
    storage:{get:async()=>structuredClone(saved),set:async patch=>Object.assign(saved,structuredClone(patch))},
    initial:()=>imported,clock:()=>NOW,
    live:{configure(config,{checkpoint}){engine=createEngine(config,{start:NOW,checkpoint});},
      snapshot:()=>engine.snapshot(),checkpoint:()=>engine.checkpoint(),seeds:()=>engine.seeds(),
      async transaction(work){const next=await work(engine.checkpoint());engine=engine.reconfigure(next.config,next.checkpoint);}},
  });
  await repo.start();
  const raw={...physical,sites1:'classic.example',limitMins1:'10',limitPeriod1:'3600'};
  compile(raw,1);
  // The unchanged empty slot can lack an ID in an older Classic import;
  // its physical identity is still available even without a legacy archive.
  delete raw.timerId2;
  const preview=classicDraft(repo.config(),physical,raw,compile,NOW);
  assert.deepEqual(preview.losses,[]);
  repo.inspect(7,preview.draft);
  assert.deepEqual(repo.config(),imported.config);
  assert.equal(repo.config().legacy,undefined);
  const draft=save(repo.config(),raw,physical);
  assert.deepEqual(draft,preview.draft);
  await repo.commit({actor:7,base:repo.revision(),draft});
  const current=repo.config(),rule=byId(current,ruleId(1));
  assert.equal(current.legacy.options.timerId1,timerId(1));
  assert.equal(current.legacy.options.timerId2,timerId(2));
  assert.equal(rule.timer.id,timerId(1));
  assert.deepEqual(byId(current,nativeRule.id),nativeRule);
  assert.deepEqual(current.sites.find(site=>site.id===nativeSite.id),nativeSite);
  const [site]=rule.members;
  engine.apply({type:'open',site,url:'https://classic.example/',focused:true});
  engine.apply({type:'advance',seconds:60});
  assert.equal(balance(engine,site,rule.id),9);
  assert.equal(balance(engine,nativeSite.id,nativeRule.id),5);
});

test('re-adding an audio-only Classic allowance preserves the retained open-basis website without charging silence',()=>{
  const alpha=budget(1,'alpha.example');
  const {config:current}=migrateLegacy(optionsFor([alpha]),{now:NOW});
  const [site]=current.sites;
  const authored={id:'website-alpha',name:'Website allowance',kind:'budget',members:[site.id],enabled:true,
    amount:20,period:60,method:'fixed',schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}]};
  current.rules.push(authored);
  const empty={timerId:timerId(2)};
  const removed=save(current,optionsFor([empty]));
  assert.deepEqual(removed.sites,[site]);
  assert.deepEqual(removed.rules,[authored]);
  const restored=parseImport(exportSettings(removed),{now:NOW}).config;
  const readded=save(restored,optionsFor([{...alpha,timerId:timerId(3),countAudio:true},empty]));
  assert.deepEqual(readded.sites,[site]);
  assert.deepEqual(byId(readded,ruleId(3)).members,[site.id]);
  assert.equal(byId(readded,ruleId(3)).basis,'audio');
  assert.deepEqual(byId(readded,authored.id),authored);
  const engine=createEngine(readded,{start:NOW});
  engine.apply({type:'open',site:site.id,url:'https://alpha.example/',focused:true,audio:false});
  engine.apply({type:'advance',seconds:60});
  assert.equal(balance(engine,site.id,authored.id),19);
  assert.equal(balance(engine,site.id,ruleId(3)),10);
  engine.apply({type:'activity',site:site.id,audio:true});
  engine.apply({type:'advance',seconds:60});
  assert.equal(balance(engine,site.id,authored.id),18);
  assert.equal(balance(engine,site.id,ruleId(3)),9);
  const renamed=save(readded,{...readded.legacy.options,setName1:'Audio allowance renamed'});
  assert.equal(byId(renamed,ruleId(3)).basis,'audio','an unrelated Classic edit retains the explicit basis');
  const open=save(renamed,{...renamed.legacy.options,countAudio1:false});
  assert.deepEqual(open.sites,[site]);
  assert.deepEqual(byId(open,authored.id),authored);
  const next=engine.reconfigure(renamed).reconfigure(open);
  next.apply({type:'activity',site:site.id,audio:false});
  next.apply({type:'advance',seconds:60});
  assert.equal(balance(next,site.id,ruleId(3)),8,'the explicit Classic change charges silent use again');
  assert.equal(balance(next,site.id,authored.id),17);

  const audio=save(open,{...open.legacy.options,countAudio1:true});
  assert.deepEqual(audio.sites,[site]);
  const changed=next.reconfigure(audio);
  changed.apply({type:'advance',seconds:60});
  assert.equal(balance(changed,site.id,ruleId(3)),8);
  assert.equal(balance(changed,site.id,authored.id),16,'enabling audio-only does not change the Website-authored allowance');
});

test('pre-partition restore retains a deleted shared restriction’s surviving website for its Classic association',()=>{
  const alpha=budget(1,'alpha.example');
  const shared=budget(2,'alpha.example beta.example');
  const protectedSet=budget(3,'alpha.example beta.example',{closeTab:true});
  const {config:current}=migrateLegacy(optionsFor([alpha,shared,protectedSet]),{now:NOW});
  const [a,b]=byId(current,ruleId(2)).members;
  assert.deepEqual(current.legacy.members[3],[a,b]);
  current.rules=current.rules.filter(r=>r.id!==ruleId(2));
  current.sites.find(s=>s.id===b).patterns.push('beta-alias.example');
  const file=JSON.parse(exportSettings(current));
  delete file.config.legacy.partition;

  const restored=parseImport(JSON.stringify(file),{now:NOW}).config;
  assert.deepEqual(restored.sites,current.sites);
  assert.deepEqual(restored.rules,current.rules);
  assert.deepEqual(restored.legacy.converted,[1,2]);
  assert.deepEqual(restored.legacy.sets,[3]);
  assert.deepEqual(restored.legacy.members[3],[a,b]);
  assert.deepEqual(restored.legacy.partition.find(s=>s.id===b)?.patterns,['beta.example']);
  const resaved=save(restored,{...restored.legacy.options,setName1:'Renamed Alpha'});
  assert.deepEqual(resaved.legacy.members[3],[a,b]);
  assert.equal(byId(resaved,ruleId(2)),undefined);
  const engine=createEngine(resaved,{start:NOW});
  assert.equal(balance(engine,a,ruleId(1)),10);
  assert.equal(balance(engine,a,ruleId(2)),undefined);
  assert.equal(balance(engine,b,ruleId(2)),undefined);
  assert.equal(resaved.legacy.options.closeTab3,true);
  assert.equal(resaved.legacy.options.sites3,'alpha.example beta.example');
  // Association recovery must not recreate an actually deleted website.
  file.config.sites=file.config.sites.filter(s=>s.id!==b);
  const deleted=parseImport(JSON.stringify(file),{now:NOW}).config;
  assert.ok(!deleted.sites.some(s=>s.id===b));
  assert.deepEqual(deleted.legacy.members[3],[a]);
  assert.equal(byId(deleted,ruleId(2)),undefined);
});

test('pre-partition restore keeps a verified Classic singleton ahead of an orphaned native group',async()=>{
  const protectedSet=budget(1,'alpha.example',{prevOpts:true,times:'0000-2400'});
  const shared=budget(2,'alpha.example beta.example');
  const {config:initial}=migrateLegacy(optionsFor([protectedSet]),{now:NOW});
  const [alpha]=initial.legacy.members[1];
  const current=save(initial,optionsFor([protectedSet,shared]));
  const beta=byId(current,ruleId(2)).members.find(id=>id!==alpha);
  assert.ok(beta);
  assert.deepEqual(current.legacy.members,{1:[alpha]});
  current.rules=current.rules.filter(r=>r.id!==ruleId(2));
  const file=JSON.parse(exportSettings(current));
  delete file.config.legacy.partition;
  const plan=parseImport(JSON.stringify(file),{now:NOW});
  assert.deepEqual(plan.config.sites,current.sites);
  assert.deepEqual(plan.config.rules,[]);
  assert.deepEqual(plan.config.legacy.converted,[2]);
  assert.deepEqual(plan.config.legacy.sets,[1]);
  assert.deepEqual(plan.config.legacy.members,{1:[alpha]});
  assert.deepEqual(plan.config.legacy.partition.find(s=>s.id===alpha)?.patterns,['alpha.example']);
  assert.deepEqual(plan.config.legacy.partition.find(s=>s.id===beta)?.patterns,['beta.example']);
  const resaved=save(plan.config,{...plan.config.legacy.options,setName2:'Renamed deleted allowance'});
  assert.deepEqual(resaved.legacy.members,{1:[alpha]});
  assert.deepEqual(resaved.rules,[]);

  let engine;
  const repo=createRepository({
    storage:{get:async()=>({}),set:async()=>{}},initial:()=>plan,clock:()=>NOW,
    legacyPolicy:config=>({lockedSets:new Set(config.legacy.sets.filter(n=>config.legacy.options[`prevOpts${n}`]))}),
    live:{configure(config,{checkpoint}){engine=createEngine(config,{start:NOW,checkpoint});},
      snapshot:()=>engine.snapshot(),checkpoint:()=>engine.checkpoint(),seeds:()=>engine.seeds(),
      async transaction(work){const next=await work(engine.checkpoint());engine=engine.reconfigure(next.config,next.checkpoint);}},
  });
  await repo.start();
  const status=repo.status(7,true);
  assert.deepEqual(status.workspace.config.legacy.members,{1:[alpha]});
  assert.deepEqual(status.lockedSiteIds,[alpha]);
  assert.equal(balance(engine,alpha,ruleId(2)),undefined);
  assert.equal(balance(engine,beta,ruleId(2)),undefined);
  const forbidden=structuredClone(repo.config());
  forbidden.sites.find(s=>s.id===alpha).patterns.push('not-editable.example');
  await assert.rejects(repo.commit({actor:7,base:repo.revision(),draft:forbidden}),/protected classic block set/i);
  const allowed=structuredClone(repo.config());
  allowed.sites.find(s=>s.id===beta).name='My Beta';
  await repo.commit({actor:7,base:repo.revision(),draft:allowed});
  assert.deepEqual(repo.status(7).lockedSiteIds,[alpha]);
  assert.deepEqual(repo.config().rules,[]);

  // The archived membership is not sufficient to manufacture an association
  // with a combined A+B website if there was never a verified singleton.
  const {config:ambiguous}=migrateLegacy(optionsFor([protectedSet,shared]),{now:NOW});
  assert.equal(ambiguous.legacy.members[1],undefined);
  const group=byId(ambiguous,ruleId(2)).members[0];
  ambiguous.rules=[];
  const stale=JSON.parse(exportSettings(ambiguous));
  delete stale.config.legacy.partition;
  stale.config.legacy.members[1]=[group];
  const rejected=parseImport(JSON.stringify(stale),{now:NOW}).config;
  assert.deepEqual(rejected.legacy.members,{});
  assert.deepEqual(rejected.rules,[]);
  assert.deepEqual(patterns(rejected,group),['alpha.example','beta.example']);
});

test('a verified archived Classic singleton association wins over the former website ID and new alias',()=>{
  const alpha=budget(1,'alpha.example');
  const {config:initial}=migrateLegacy(optionsFor([alpha]),{now:NOW});
  const [betaId]=byId(initial,ruleId(1)).members;
  const beta={...alpha,sites:'beta.example',setName:'Beta'};
  const renamed=save(initial,optionsFor([beta]));
  const protectedSet=budget(2,'alpha.example',{prevAddons:true});
  const current=save(renamed,optionsFor([beta,protectedSet]));
  const [alphaId]=current.legacy.members[2];
  assert.notEqual(alphaId,betaId);
  current.sites.find(s=>s.id===betaId).patterns.push('alpha.example');
  const file=JSON.parse(exportSettings(current));
  delete file.config.legacy.partition;
  const restored=parseImport(JSON.stringify(file),{now:NOW}).config;
  assert.deepEqual(restored.legacy.members[2],[alphaId]);
  assert.deepEqual(restored.legacy.partition.find(s=>s.id===alphaId)?.patterns,['alpha.example']);
  assert.deepEqual(restored.legacy.partition.find(s=>s.id===betaId)?.patterns,['beta.example']);
  const draft=save(restored,{...restored.legacy.options,setName2:'Renamed Classic Alpha'});
  assert.deepEqual(draft.sites,current.sites);
  assert.deepEqual(byId(draft,ruleId(1)).members,[betaId]);
  assert.deepEqual(draft.legacy.members[2],[alphaId]);
  assert.equal(draft.legacy.options.prevAddons2,true);
  assert.equal(byId(draft,ruleId(2)),undefined);
});

test('simultaneous native expansion and a Classic-only rule with the same entire scope keep one customized website',()=>{
  const alpha=budget(1,'alpha.example');
  const {config:current}=migrateLegacy(optionsFor([alpha]),{now:NOW});
  const [site]=current.sites;
  Object.assign(site,{name:'My Alpha',blockAction:'filter',filter:'grayscale',mute:true});
  const expanded={...alpha,sites:'alpha.example beta.example'};
  const protectedSet=budget(2,expanded.sites,{prevAddons:true});
  const simultaneous=save(current,optionsFor([expanded,protectedSet]));
  const sequential=save(save(current,optionsFor([expanded])),optionsFor([expanded,protectedSet]));
  assert.deepEqual(simultaneous,sequential);
  assert.deepEqual(simultaneous.sites,[{...site,patterns:['alpha.example','beta.example']}]);
  assert.deepEqual(byId(simultaneous,ruleId(1)).members,[site.id]);
  assert.deepEqual(simultaneous.legacy.members[2],[site.id]);
  const restored=parseImport(exportSettings(simultaneous),{now:NOW}).config;
  const engine=createEngine(restored,{start:NOW,seeds:{[ruleId(1)]:{spent:9}}});
  for(const url of ['https://alpha.example/','https://beta.example/']) {
    assert.ok(matchesPage(restored.sites[0],{url}));
    engine.apply({type:'open',site:site.id,url,focused:true});
    engine.apply({type:'advance',seconds:60});
    assert.equal(engine.snapshot()[site.id].state,'blocked');
    assert.deepEqual(engine.snapshot()[site.id].response,{action:'filter',redirectUrl:null,filter:'grayscale',muted:true});
    engine.apply({type:'close',site:site.id});
  }
});

test('reaffirming a rule-specific usage choice in the advanced form keeps it independent of site defaults',()=>{
  const raw=optionsFor([budget(1,'alpha.example')]);
  const {config}=migrateLegacy(raw,{now:NOW});
  const [rule]=config.rules,[site]=config.sites;
  rule.basis='audio';site.basis='audio';
  const reaffirmed=save(config,{...raw,countAudio1:true});
  reaffirmed.sites[0].basis='open';
  const engine=createEngine(reaffirmed,{start:NOW});
  engine.apply({type:'open',site:site.id,url:'https://alpha.example/',focused:true,audio:false});
  engine.apply({type:'advance',seconds:60});
  assert.equal(balance(engine,site.id,rule.id),10,'silent use must not spend this audio-only rule');
});

test('a deleted timer cannot split an expanded site away from its saved filter',()=>{
  const alpha=budget(1,'alpha.example'), beta=budget(2,'beta.example');
  const {config}=migrateLegacy(optionsFor([alpha,beta]),{now:NOW});
  const rule=byId(config,ruleId(1)), site=config.sites.find(s=>rule.members.includes(s.id));
  Object.assign(site,{blockAction:'filter',filter:'grayscale',mute:true});
  config.rules=[rule];config.sites=[site];
  const expanded=save(config,optionsFor([{...alpha,sites:'alpha.example beta.example'},{...beta,prevAddons:true}]));
  const engine=createEngine(expanded,{start:NOW,seeds:{[rule.id]:{spent:10}}});
  engine.apply({type:'open',site:site.id,url:'https://beta.example/',focused:true});
  assert.equal(engine.snapshot()[site.id].state,'blocked');
  assert.deepEqual(engine.snapshot()[site.id].response,{action:'filter',redirectUrl:null,filter:'grayscale',muted:true});
  assert.ok(!engine.checkpoint().statistics[ruleId(2)]);
});
