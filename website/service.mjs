import {withCurrentAccess} from '../prototype/workspace.mjs';
import {migrateLegacy,parseImport,exportSettings} from './migration.mjs';
import {createRepository} from './repository.mjs';
import {createSyncTransfer} from './sync.mjs';
import {createEnforcement} from './enforcement.mjs';

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
// A classic edit must not reset already edited website rules just because the
// classic projection still contains their original defaults. Reconcile by ID
// and only copy fields actually changed in that editor.
function mergeClassic(before,after,current) {
  const merge=(a,b,c)=>{
    if(same(a,b)) return c;
    if(!a || !b || !c || typeof b!=='object' || Array.isArray(b)) return b;
    const out={...c};for(const k of new Set([...Object.keys(a),...Object.keys(b)])) if(!same(a[k],b[k])) {if(k in b) out[k]=merge(a[k],b[k],c[k]);else delete out[k];}
    return out;
  };
  const config={...current,legacy:after.legacy};
  for(const k of ['sites','rules']) {
    const old=new Map(before[k].map(item=>[item.id,item])),next=new Map(after[k].map(item=>[item.id,item])),existing=new Map(current[k].map(item=>[item.id,item]));
    const remaining=current[k].filter(item=>!old.has(item.id) || next.has(item.id)).map(item=>next.has(item.id)?merge(old.get(item.id),next.get(item.id),item):item);
    const added=after[k].filter(item=>!old.has(item.id) && !existing.has(item.id));
    config[k]=[...remaining,...added];
    if(k==='rules' && !same(before.legacy?.order,after.legacy?.order)) {
      const byId=new Map(config.rules.map(r=>[r.id,r]));
      const ordered=after.rules.filter(r=>byId.has(r.id)).map(r=>byId.get(r.id));
      config.rules=config.rules.map(r=>next.has(r.id)?ordered.shift():r);
    }
    if(k==='sites') for(const site of current.sites) if(!config.sites.some(s=>s.id===site.id) && current.rules.some(r=>!r.legacySet && r.members.includes(site.id))) config.sites.push(site);
  }
  return config;
}
export async function connectWebsite(browser,classic) {
  let repo;
  const live=createEnforcement(browser,{classicOnlySets:classic.managedSets,persist:cp=>repo.persist(cp),moveTimer:async(id,placement,tab)=>{
    const current=repo.config(), target=current.rules.find(r=>r.id===id),actor=null;
    if(!target || !target.timer?.visible) return {saved:false};
    const draft={...current,rules:current.rules.map(r=>r===target?{...r,timer:{...r.timer,...placement}}:r)};
    try{await repo.commit({actor,draft,base:repo.revision()});return {saved:true};}catch{return {saved:false};}
  }});
  repo=createRepository({storage:browser.storage.local,live,initial:async()=>migrateLegacy(await classic.initial(),{source:'profile'}),project:classic.project,applyClassic:classic.apply,legacyPolicy:classic.policy,classicBudget:classic.budget,checkDraft:classic.check});
  await repo.start();await live.start();
  const sync=createSyncTransfer(browser.storage.sync), imported=new Map();
  const root=browser.runtime.getURL(''), settings=root+'website/settings.html', advanced=root+'options.html';
  function actorOf(sender){return sender?.tab?.id ?? null;}
  function forget(id){repo.forget(id);sync.forget(id);imported.delete(id);}
  browser.tabs.onRemoved.addListener(forget);
  browser.tabs.onUpdated.addListener((id,change)=>{if(change.url && ![settings,advanced].includes(change.url.split(/[?#]/)[0])) forget(id);});
  async function inspectImport(actor,text){
    repo.denyAccess(actor);
    const plan=await parseImport(text,{previous:repo.config(),now:Date.now()});
    imported.set(actor,{base:repo.revision(),notices:plan.notices,config:plan.config});
    return {config:plan.config,notices:plan.notices};
  }
  async function classicSave(actor,base,raw,{inspect=false,allowLossy=false}={}) {
    repo.denyAccess(actor);
    if(base!==repo.revision()) throw Error('Settings changed in another editor. Reopen Classic settings to review them.');
    const current=repo.config(), previous=classic.options();
    const effective={...raw};
    const usage=new Map(Object.entries(previous).filter(([key])=>/^timerId\d+$/.test(key)).map(([key,id])=>[id,previous['timedata'+key.slice(7)]]));
    for(let n=1;n<=+raw.numSets;n++) if(usage.has(raw['timerId'+n])) effective['timedata'+n]=usage.get(raw['timerId'+n]);
    const after=await migrateLegacy(effective,{previous:current,source:'profile'}),before=await migrateLegacy(previous,{previous:current,source:'profile'});
    const draft=mergeClassic(before.config,after.config,current);
    return inspect?repo.inspect(actor,draft):repo.commit({actor,base,draft,notices:after.notices,allowLossy});
  }
  function targets(actor) {
    repo.denyAccess(actor);
    const c=repo.config(),raw=c.legacy?.options ?? {};
    return {base:repo.revision(),targets:[...c.sites.map(s=>({id:s.id,name:s.name})),...(c.legacy?.sets ?? []).map(n=>({id:'classic:'+n,name:raw['setName'+n] || 'Classic block set '+n}))]};
  }
  async function addTargets(actor,target,text,base=repo.revision()) {
    const list=targets(actor).targets;
    if(!list.some(t=>t.id===target)) throw Error('Choose an existing website or classic set.');
    const tokens=String(text).trim().split(/\s+/).filter(Boolean);
    if(!tokens.length || tokens.some(t=>/^[+#~>]/.test(t))) throw Error('Enter domains or addresses; edit exceptions and keywords in settings.');
    const current=repo.config(),unique=xs=>Array.from(new Set([...xs,...tokens]));
    if(target.startsWith('classic:')) {
      const n=+target.slice(8),raw=classic.options();
      raw['sites'+n]=unique(raw['sites'+n].split(/\s+/).filter(Boolean)).join(' ');classic.compile(raw,n);
      await classicSave(actor,base,raw);
    } else {
      await repo.commit({actor,base,draft:{...current,sites:current.sites.map(s=>s.id===target?{...s,patterns:unique(s.patterns)}:s)}});
    }
    return true;
  }
  async function request(msg,sender) {
    const page=sender?.url?.split(/[?#]/)[0],actor=actorOf(sender);
    if(sender?.id!==browser.runtime.id || !page?.startsWith(root) || sender.frameId>0) throw Error('This operation requires an extension page.');
    if(msg.op==='override-targets' && page===root+'override.html') {
      const c=repo.config(),fallback=new Set([...(c.legacy?.sets ?? []),...classic.managedSets]),o=classic.options();
      return [...c.rules.filter(r=>r.enabled && r.allowOverride && !fallback.has(r.legacySet)).map(r=>r.name),...[...fallback].filter(n=>!o['disable'+n] && o['allowOverride'+n]).map(n=>o['setName'+n] || 'Block Set '+n)];
    }
    if(msg.op==='toolbar-status' && /\/popup\.html$/.test(page)) return {label:repo.status(null).label};
    if(msg.op==='classic-read' && page===advanced) {repo.denyAccess(actor);return {base:repo.revision(),options:classic.options()};}
    if((msg.op==='classic-save' || msg.op==='classic-plan') && page===advanced) return classicSave(actor,msg.base,msg.options,{inspect:msg.op==='classic-plan',allowLossy:msg.allowLossy===true});
    if(msg.op==='classic-sync' && page===advanced){repo.authorize(actor,[{surfaces:['general'],entity:'general'}]);return sync.write(actor,await exportSettings(repo.config()),()=>repo.authorize(actor,[{surfaces:['general'],entity:'general'}]));}
    if(msg.op==='classic-sync-read' && page===advanced){const plan=await inspectImport(actor,await sync.read(actor));if(!plan.config.legacy?.options)throw Error('Review website settings in General → Import.');return plan.config.legacy.options;}
    if(page!==settings || actor==null) throw Error('Open website settings to perform this operation.');
    switch(msg.op){
      case 'status':return repo.status(actor);
      case 'load':return repo.status(actor,true);
      case 'unlock':return repo.unlock(actor,msg.value);
      case 'lock':forget(actor);return repo.status(actor,true);
      case 'inspect-import':return inspectImport(actor,msg.text);
      case 'inspect-conversion':return repo.inspect(actor,msg.draft);
      case 'export':repo.denyAccess(actor);return exportSettings(repo.config(),{includePasswords:msg.includePasswords===true});
      case 'sync-read':return inspectImport(actor,await sync.read(actor));
      case 'sync-write':{
        const authorize=()=>{if(msg.base!==repo.revision()) throw Error('Settings changed. Review them before syncing.');repo.authorize(actor,[{entity:'general',surfaces:['general']}]);};
        authorize();return sync.write(actor,await exportSettings(repo.config()),authorize);
      }
      case 'commit':{
        const plan=imported.get(actor), inspected=plan?.base===msg.base && same(plan.config.legacy,msg.draft.legacy);
        if(!same(repo.config().legacy,msg.draft.legacy) && !inspected) {
          const history=repo.status(actor,true).workspace?.versions ?? [];
          if(!history.some(v=>same(withCurrentAccess(v.config,repo.config()).legacy,msg.draft.legacy))) throw Error('Review changed classic settings through Import or the advanced editor.');
        }
        const notices=inspected?plan.notices:undefined;
        const reply=await repo.commit({actor,base:msg.base,draft:msg.draft,allowLossy:msg.allowLossy===true,notices});imported.delete(actor);return reply;
      }
      default:throw Error('Unknown website settings operation.');
    }
  }
  return {request,repo,live,classicSave,targets,addTargets,forget};
}
