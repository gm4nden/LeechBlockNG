import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createEnforcement} from '../website/enforcement.mjs';
import {sampleConfig} from '../prototype/sample.mjs';
import {convertCheckpoint} from '../prototype/simulation.mjs';
import {makePasswordVerifier} from '../prototype/demo-credentials.mjs';
import {compileInstalledRules} from '../prototype/installed-rules.mjs';
import {migrateLegacy} from '../website/migration.mjs';
import {legacyFixture} from './fixtures/website-legacy.mjs';

const minute = 60_000;
const now = () => new Date(2026,11,10,14,10).getTime();
const gateURL = 'moz-extension://test/website/gate.html';
const yt = 'https://www.youtube.com/watch?v=one';
const other = 'https://www.youtube.com/watch?v=two';
const thirdRoute = 'https://www.youtube.com/watch?v=three';
const gateSessionKey = 'website-gate-match-v1';
const customBlockSessionKey = 'website-custom-block-v1';
const fullPolicyRedirectKey = policy => createHash('sha256').update(JSON.stringify(policy)).digest('hex');
const tab = (id,url,options={}) => ({id,url,title:'Test page',windowId:1,active:id===1,audible:false,incognito:false,mutedInfo:{muted:false},...options});
const gate = url => JSON.parse(decodeURIComponent(url.slice(gateURL.length+1)));
const fixture = () => {
  const config = sampleConfig();
  config.sites = config.sites.filter(site => site.id === 'youtube');
  config.rules = config.rules.filter(rule => rule.id.startsWith('yt-'));
  config.protection.enabled = false;
  return config;
};

// Only browser observations and tab effects are simulated here. The production
// enforcement layer and the same durable rule engine used by Firefox are real.
function signal() {
  const handlers = new Set();
  return {addListener:fn=>handlers.add(fn),removeListener:fn=>handlers.delete(fn),emit:(...args)=>[...handlers].map(fn=>fn(...args))};
}
function browserFixture(initial) {
  const tabs = new Map(initial.map(t=>[t.id,structuredClone(t)]));
  let documentSequence=0;
  const documentIds=new Map(initial.map(t=>[t.id,String(++documentSequence)]));
  const sessionValues=new Map();
  const tabValues=id=>{
    if (!sessionValues.has(id)) sessionValues.set(id,new Map());
    return sessionValues.get(id);
  };
  const updates = [], messages = [], history = [], badge = new Map();
  const api = {
    runtime:{id:'test-extension',getURL:path=>`moz-extension://test/${path}`,onMessage:signal()},
    history:{async addUrl({url}) { history.push(url); }},
    sessions:{
      async getTabValue(id,key){return structuredClone(tabValues(id).get(key));},
      async setTabValue(id,key,value){tabValues(id).set(key,structuredClone(value));},
      async removeTabValue(id,key){tabValues(id).delete(key);},
    },
    tabs:{onCreated:signal(),onUpdated:signal(),onRemoved:signal(),onActivated:signal(),onDetached:signal(),onAttached:signal(),onReplaced:signal(),
      async query({active}={}) { return [...tabs.values()].filter(t=>!active || t.active).map(t=>structuredClone(t)); },
      async get(id) { return structuredClone(tabs.get(id)); },
      async update(id,patch) {
        const before = tabs.get(id);
        if (!before) throw Error('tab gone');
        if (patch.url && api.refuseReopen && patch.url.startsWith('about:')) throw Error('privileged page');
        if (patch.url?.startsWith('about:reader?')) throw Error('Firefox refuses direct Reader View navigation');
        updates.push({id,...patch});
        const change = {...patch};
        if (patch.url) {
          documentIds.set(id,String(++documentSequence));
          if (before.url.startsWith(gateURL)) change.referrer='';
          change.audible = false;
          if (api.loadingNavigation) change.status='loading';
        }
        if ('muted' in patch) {
          delete change.muted;
          change.mutedInfo={muted:patch.muted,reason:'extension',extensionId:api.runtime.id};
        }
        const next = {...before,...change}; tabs.set(id,next);
        api.tabs.onUpdated.emit(id,change,structuredClone(next));
        return structuredClone(next);
      },
      async toggleReaderMode(id) {
        const t=tabs.get(id);
        if (!t.isArticle) throw Error('Not a readable article');
        api.change(id,{url:'about:reader?url='+encodeURIComponent(t.url),status:'complete',isArticle:false});
      },
      async remove(id) { tabs.delete(id); sessionValues.delete(id); documentIds.delete(id); api.tabs.onRemoved.emit(id,{}); },
      async sendMessage(id,message) {
        const t = tabs.get(id);
        if (!t || t.url.startsWith(gateURL) || t.url.startsWith('about:reader?')) throw Error('no receiver');
        messages.push({id,...structuredClone(message)});
        if (message.type==='website-pause-media' && t.url===message.url &&
            (!message.documentId || message.documentId===documentIds.get(id))) return {
          documentId:documentIds.get(id), media:t.media ?? [{kind:'video',index:0,seconds:id*37,playing:t.audible}],
        };
        if (['website-release-media','website-resume-media','website-filter'].includes(message.type)) return {accepted:true};
        if (message.type==='website-alert') return true;
        if (message.type==='website-document-id' && t.url===message.url) return documentIds.get(id);
        if (message.type==='website-page-info' && t.status!=='loading') return {url:t.url,documentId:documentIds.get(id),
          title:t.title,text:message.text ? t.text??'' : '',referrer:t.referrer??'',focus:t.documentFocused};
      },
    },
    windows:{onFocusChanged:signal(),async getLastFocused() { return {id:1,focused:api.focused}; }},
    webNavigation:{onBeforeNavigate:signal(),onCommitted:signal(),onErrorOccurred:signal(),onHistoryStateUpdated:signal(),onReferenceFragmentUpdated:signal(),
      async getFrame({tabId,frameId}) {
        if (frameId!==0 || !tabs.has(tabId)) throw Error('no frame');
        return {url:tabs.get(tabId).url,tabId,...(api.noFrameDocumentId ? {} : {documentId:'frame-'+documentIds.get(tabId)})};
      },
    },
    action:{async setTitle(){},async setBadgeText({text,tabId}){badge.set(tabId,text);}},
    focused:true,refuseReopen:false,loadingNavigation:false,tabsById:tabs,sessionValues,updates,messages,historyAdded:history,badge,
    documentId:id=>documentIds.get(id),
    change(id,patch,newDocument=patch.url && patch.url!==tabs.get(id).url) {
      if (newDocument) documentIds.set(id,String(++documentSequence));
      const t = {...tabs.get(id),...patch}; tabs.set(id,t);
      api.tabs.onUpdated.emit(id,patch,structuredClone(t));
    },
    open(t) { documentIds.set(t.id,String(++documentSequence)); tabs.set(t.id,t); api.tabs.onCreated.emit(structuredClone(t)); },
    activate(id,reportPrevious=false) {
      const {windowId}=tabs.get(id);
      const previousTabId=[...tabs.values()].find(t=>t.windowId===windowId && t.active)?.id;
      for (const t of tabs.values()) if (t.windowId===windowId) t.active=t.id===id;
      api.tabs.onActivated.emit({tabId:id,windowId,...(reportPrevious?{previousTabId}:{})});
    },
    focus(value) { api.focused=value; api.windows.onFocusChanged.emit(value?1:-1); },
    navigate(id,url,history=false) {
      if (!history) documentIds.set(id,String(++documentSequence));
      const t={...tabs.get(id),url}; tabs.set(id,t);
      (history?api.webNavigation.onHistoryStateUpdated:api.webNavigation.onBeforeNavigate).emit({tabId:id,frameId:0,url});
      if (!history) api.webNavigation.onCommitted.emit({tabId:id,frameId:0,url});
    },
    async gateAction(id,action,extra={},senderId=id) {
      const t=tabs.get(id);
      const sender={tab:structuredClone(tabs.get(senderId)),url:t.url};
      return Promise.all(api.runtime.onMessage.emit({type:'website-gate',action,...extra},sender)).then(replies=>replies.find(reply=>reply!==undefined));
    },
  };
  return api;
}

async function prepare(t,config,api,{start=now(),cutoff=48*60*minute,checkpoint,moveTimer,classic,tickMs=2**30}={}) {
  let clock=start;
  const errors=[], saved=[];
  const live=createEnforcement(api,{clock:()=>clock, sleepCutoffMs:cutoff,tickMs,persist:cp=>saved.push(cp),moveTimer,classic,onError:error=>errors.push(error)});
  t.after(async()=>{await live.stop(); assert.deepEqual(errors,[]);});
  await live.configure(config,{checkpoint});
  return {live,saved,advance(seconds){clock+=seconds*1000;},async step(seconds){clock+=seconds*1000; await live.flush();},async flush(){await live.flush();},clock:()=>clock};
}
async function setup(t,config,api,options) {
  const prepared=await prepare(t,config,api,options);
  await prepared.live.start();
  return prepared;
}
function holdFirstRead(owner,key) {
  let enter,release,calls=0;
  const entered=new Promise(resolve=>{enter=resolve;});
  const held=new Promise(resolve=>{release=resolve;});
  const read=owner[key];
  owner[key]=async (...args)=>{
    if (++calls===1) {
      enter();
      await held;
    }
    return read(...args);
  };
  return {entered,release,calls:()=>calls};
}
function navigationDelayFixture() {
  const config=fixture();
  config.sites[0].tabScope='active';
  config.rules=[{...config.rules.find(rule=>rule.kind==='entry'),legacyEntry:true,legacySet:1,seconds:30,autoStart:true}];
  config.legacy={options:{activeBlock1:false}};
  return config;
}
const balances = live => live.snapshot().youtube.budgets.map(b=>b.balance);

test('entry, background audio, overlap, repeat waits and a winning cap share the same live ledger',async t=>{
  const api=browserFixture([tab(1,yt),tab(2,other)]);
  const {live,step,flush}=await setup(t,fixture(),api);
  assert.equal(live.snapshot().youtube.state,'click');
  assert.equal(gate(api.tabsById.get(1).url).url,yt);
  assert.equal(gate(api.tabsById.get(2).url).url,other);
  await step(5*60);
  assert.equal((await api.gateAction(1,'status')).waitSeconds,60);
  await api.gateAction(1,'start');
  await step(20);
  await api.gateAction(2,'start'); // Cannot shorten or restart the same site wait.
  assert.equal(live.snapshot().youtube.waitSeconds,40);
  await step(40);
  assert.deepEqual(balances(live),[40,180]);
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(2).url,other);
  api.change(1,{audible:true}); await flush();
  await step(8*60);
  api.change(1,{audible:false}); await flush();
  await step(59);
  api.change(2,{audible:true}); await flush();
  await step(7*60);
  assert.deepEqual(balances(live),[25,165]);
  assert.equal(live.snapshot().youtube.state,'click');
  assert.equal(gate(api.tabsById.get(2).url).media[0].seconds,74);
  await step(5*60);
  assert.equal((await api.gateAction(2,'status')).waitSeconds,60);
  await api.gateAction(1,'start'); await step(60);
  assert.deepEqual(balances(live),[25,165]);
  assert(api.messages.some(m=>m.id===2&&m.type==='website-resume-media'&&m.url===other&&m.media[0].seconds===74));
  assert(!api.messages.some(m=>m.id===1&&m.type==='website-resume-media'&&m.url===other));
  api.change(1,{audible:true}); api.change(2,{audible:true}); await flush();
  await step(15*60);
  assert.deepEqual(balances(live),[10,150]);
  await api.gateAction(2,'start'); await step(60);
  api.change(2,{audible:true}); await flush(); await step(10*60);
  const hard=await api.gateAction(1,'status');
  assert.equal(hard.state,'blocked');
  assert.deepEqual(hard.bindings.map(reason=>reason.id),['yt-short']);
  assert.deepEqual(balances(live),[0,140]);
  await api.gateAction(1,'start');
  assert.equal(live.snapshot().youtube.state,'blocked');
  assert(!JSON.stringify(live.checkpoint()).includes('youtube.com'));
});

test('the playback countdown resets after a full break across all matching tabs',async t=>{
  const config=fixture(), repeat=config.rules.find(r=>r.kind==='repeat');
  config.rules=[{...repeat,waitSeconds:60,timer:{visible:true}}];
  const api=browserFixture([tab(1,yt,{audible:true}),tab(2,other,{audible:true})]);
  const {step,flush}=await setup(t,config,api);
  const seconds=()=>api.messages.findLast(m=>m.id===1&&m.type==='website-timer').timers[0].secsLeft;
  await step(13*60);
  api.change(1,{audible:false}); await flush();
  await step(60);
  assert.equal(seconds(),60,'background playback keeps the same interval running');
  api.change(2,{audible:false}); await flush();
  await step(59);
  assert.equal(seconds(),60);
  await step(1);
  assert.equal(seconds(),900);
  api.change(1,{audible:true}); await flush();
  await step(60);
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(seconds(),840);
  await step(14*60);
  assert.equal((await api.gateAction(1,'status')).repeat,true);
});

test('a transient blank tab snapshot preserves playback, but navigating away cancels it',async t=>{
  const config=fixture();config.rules=[];
  const media=[{kind:'video',index:0,seconds:21.85,playing:true}];
  const stored=url=>gateURL+'#'+encodeURIComponent(JSON.stringify({url,media}));
  const api=browserFixture([tab(1,stored(yt)),tab(2,stored(other))]);
  const send=api.tabs.sendMessage;
  let ready=false;
  api.tabs.sendMessage=(id,message)=>message.type==='website-resume-media' && !ready ? undefined : send(id,message);
  const {flush}=await setup(t,config,api);
  api.change(1,{url:'about:blank',status:'loading'});
  api.navigate(2,'about:blank');
  await flush();
  ready=true;
  api.change(1,{url:yt,status:'complete'});
  api.navigate(2,other);
  await flush();
  assert.deepEqual(api.messages.filter(m=>m.type==='website-resume-media'),[
    {id:1,type:'website-resume-media',url:yt,media}
  ]);
});

test('a browser restart preserves a pending repeat and each redirected tab’s target',async t=>{
  const config=fixture();
  config.rules.find(r=>r.kind==='entry').enabled=false;
  const api=browserFixture([tab(1,yt,{audible:true}),tab(2,other,{audible:true})]);
  const first=await setup(t,config,api);
  await first.step(15*60);
  const saved=first.live.checkpoint();
  await first.live.stop();
  const next=await setup(t,config,api,{start:first.clock()+10*minute,checkpoint:saved});
  assert.equal(next.live.snapshot().youtube.state,'click');
  assert.equal((await api.gateAction(2,'status')).waitSeconds,60);
  // A forged sender, or an alternate tab ID in the message, cannot use a gate
  // associated with a different tab.
  assert.equal(await api.gateAction(1,'start',{},2),null);
  await api.gateAction(1,'start',{tabId:999,url:'https://wrong.invalid/'});
  await next.step(60);
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(2).url,other);
  assert.deepEqual(balances(next.live),[25,165]);
});

for (const completion of [null,'heartbeat','status'])
test(`a shared repeat ${completion ? 'paid by '+completion : 'not yet started'} survives a prompt restart`,async t=>{
  const config=fixture(), repeat=config.rules.find(r=>r.kind==='repeat');
  config.classicGeneral={saveSecs:'60'};
  config.rules=[repeat];
  Object.assign(repeat,{interval:1,waitSeconds:30,autoStart:false,requireFocus:false,autoContinue:true});
  const api=browserFixture([tab(1,yt),tab(2,other)]);
  const first=await setup(t,config,api);

  // Start playback between checkpoints so the interruption lands five seconds
  // after the last periodic write, not on another scheduled save.
  await first.step(5);
  api.change(2,{audible:true});
  await first.flush();
  await first.step(55);
  assert.equal(first.saved.at(-1)?.time,first.clock());
  const before=first.saved.length;
  await first.step(4);
  assert.equal(api.tabsById.get(2).url,other);
  assert.equal(first.saved.length,before);
  await first.step(1);
  assert.equal(gate(api.tabsById.get(1).url).url,yt);
  assert.equal(gate(api.tabsById.get(2).url).url,other);
  assert.equal(first.saved.length,before+1);

  if (completion) {
    api.activate(2);
    await first.flush();
    assert.equal((await api.gateAction(2,'start')).state,'waiting');
    api.focus(false);
    await first.flush();
    const started=first.saved.length;
    await first.step(10);
    await first.step(19);
    assert.equal((await api.gateAction(1,'status')).waitSeconds,1);
    assert.equal(first.saved.length,started);
    if (completion==='status') {
      first.advance(1);
      assert.equal((await api.gateAction(2,'status')).state,'allowed');
    } else await first.step(1);
    assert.equal(api.tabsById.get(1).url,yt);
    assert.equal(api.tabsById.get(2).url,other);
    assert.equal(first.saved.length,started+1);
  }

  const checkpoint=first.saved.at(-1);
  await first.live.stop();
  await setup(t,config,api,{start:first.clock()+1000,checkpoint});
  if (completion) {
    assert.equal(api.tabsById.get(1).url,yt);
    assert.equal(api.tabsById.get(2).url,other);
  } else {
    for (const id of [1,2]) {
      const status=await api.gateAction(id,'status');
      assert.equal(status.state,'click');
      assert.equal(status.repeat,true);
      assert.equal(status.waitSeconds,30);
    }
  }
});

for (const close of ['last tab','one of two tabs','sibling leaves','sibling excluded by late title','window'])
test(`Undo Close Tab retains Continue only for a continuing visit (${close})`,async t=>{
  const config=fixture(), repeat=config.rules.find(r=>r.kind==='repeat');
  config.rules=[repeat];
  config.sites[0].basis='open';
  Object.assign(repeat,{interval:1,waitSeconds:30,autoStart:false,requireFocus:false,autoContinue:false});
  const late=close==='sibling excluded by late title';
  if (late) Object.assign(config.sites[0],{keywords:['Test'],keywordScope:'title'});
  const shared=close==='one of two tabs' || close==='sibling leaves' || late;
  const api=browserFixture(shared ? [tab(1,yt),tab(2,other)] : [tab(1,yt)]);
  const first=await setup(t,config,api);
  await first.step(60);
  assert.equal((await api.gateAction(1,'start')).state,'waiting');
  await first.step(30);
  assert.equal((await api.gateAction(1,'status')).state,'continue');
  const address=api.tabsById.get(1).url;
  const proof=await api.sessions.getTabValue(1,gateSessionKey);
  api.tabsById.delete(1);
  api.sessionValues.delete(1);
  api.tabs.onRemoved.emit(1,{isWindowClosing:close==='window'});
  await first.flush();
  if (shared) assert.equal((await api.gateAction(2,'status')).state,'continue');
  if (close==='sibling leaves') {
    api.change(2,{url:'https://outside.invalid/'});
    await first.flush();
  }
  if (late) {
    api.change(2,{url:thirdRoute,status:'loading',title:''});
    await first.flush();
    api.change(2,{status:'complete',title:'Unrelated article'});
    await first.flush();
    assert.equal(api.tabsById.get(2).url,thirdRoute);
  }
  const checkpoint=first.saved.at(-1);
  await first.live.stop();
  api.open(tab(3,address,{active:true}));
  await api.sessions.setTabValue(3,gateSessionKey,proof);
  await setup(t,config,api,{start:first.clock(),checkpoint});
  const status=await api.gateAction(3,'status');
  const abandoned=close==='last tab' || close==='sibling leaves' || late;
  assert.equal(status.state,abandoned ? 'click' : 'continue');
  assert.equal(status.waitSeconds,abandoned ? 30 : 0);
  if (abandoned) assert.equal((await api.gateAction(3,'continue')).state,'click');
});

for (const restore of ['shared gates','focused background gate','fresh visit','copied gate','changed gate address','changed selector','changed duration','changed focus'])
test(`a repeat at Continue resumes only on its authenticated gate (${restore})`,async t=>{
  const config=fixture(), repeat=config.rules.find(r=>r.kind==='repeat');
  config.rules=[repeat];
  config.sites[0].basis='open';
  const background=restore==='focused background gate';
  if (background) config.sites[0].tabScope='background';
  Object.assign(repeat,{interval:1,waitSeconds:30,autoStart:false,requireFocus:true,autoContinue:false});
  const shared=restore==='shared gates', outside='https://outside.invalid/';
  const api=browserFixture([tab(1,yt,{active:!background}),
    ...(shared || background ? [tab(2,shared ? other : outside,{active:background})] : [])]);
  const first=await setup(t,config,api);
  await first.step(60);
  if (background) {
    api.activate(1);
    await first.flush();
  }
  const address=api.tabsById.get(1).url;
  const sibling=shared && api.tabsById.get(2).url;
  assert.equal(gate(address).url,yt);
  assert.equal((await api.gateAction(1,'start')).state,'waiting');
  if (shared) {
    await first.step(15);
    api.focus(false);
    await first.flush();
    const canceled=await api.gateAction(2,'status');
    assert.equal(canceled.state,'click');
    assert.equal(canceled.waitSeconds,30);
    api.focus(true);
    api.activate(2);
    await first.flush();
    assert.equal((await api.gateAction(2,'start')).state,'waiting');
  }
  first.advance(30);
  assert.equal((await api.gateAction(1,'status')).state,'continue');
  const proof=shared && await api.sessions.getTabValue(1,gateSessionKey);
  if (restore==='fresh visit') await api.gateAction(1,'close');
  const checkpoint=first.saved.at(-1);
  const debt=checkpoint.sites.youtube.repeats[repeat.id];
  assert.equal(debt.due,true);
  assert.equal(debt.counted,minute);
  await first.live.stop();

  let id=1;
  if (restore==='fresh visit' || restore==='copied gate') {
    if (restore==='copied gate') await api.tabs.remove(1);
    id=3;
    api.open(tab(id,restore==='fresh visit' ? yt : address,{active:true}));
  } else if (restore==='changed gate address') {
    api.change(id,{url:gateURL+'#'+encodeURIComponent(JSON.stringify({...gate(address),visit:'different'}))});
  } else if (restore==='changed selector') {
    config.sites[0].patterns.push('new.example.com');
  } else if (restore==='changed duration') {
    repeat.waitSeconds=45;
  } else if (restore==='changed focus') {
    repeat.requireFocus=false;
  }

  const next=await setup(t,config,api,{start:first.clock()+10*minute,checkpoint});
  const restored=await api.gateAction(id,'status');
  assert.equal(restored.repeat,true);
  assert.deepEqual(next.live.checkpoint().sites.youtube.repeats[repeat.id],debt);
  if (!shared && !background) {
    assert.equal(restored.state,'click');
    assert.equal(restored.waitSeconds,repeat.waitSeconds);
    assert.equal((await api.gateAction(id,'continue')).state,'click');
    assert.equal(gate(api.tabsById.get(id).url).url,yt);
    return;
  }

  assert.equal(api.tabsById.get(id).url,address,'restart must not admit the tab');
  assert.equal(restored.state,'continue');
  assert.equal(restored.waitSeconds,0);
  if (shared) {
    assert.equal(api.tabsById.get(2).url,sibling);
    assert.equal((await api.gateAction(2,'status')).state,'continue');
  }
  await next.step(30);
  assert.equal((await api.gateAction(shared ? 2 : id,'continue')).state,'allowed');
  await next.flush();
  assert.equal(api.tabsById.get(id).url,yt);
  assert.deepEqual(next.saved.at(-1).sites.youtube.repeats[repeat.id],{counted:0,due:false});
  if (!shared) return;
  assert.equal(api.tabsById.get(2).url,other);
  await next.step(60);
  const dueAgain=next.live.checkpoint();
  assert.equal(dueAgain.sites.youtube.repeats[repeat.id].due,true);
  await next.live.stop();

  // Even if an old SessionStore value survives, it cannot pay the next debt.
  await api.tabs.remove(2);
  api.change(1,{url:address,active:true});
  await api.sessions.setTabValue(1,gateSessionKey,proof);
  await setup(t,config,api,{start:next.clock(),checkpoint:dueAgain});
  const again=await api.gateAction(1,'status');
  assert.equal(again.state,'click');
  assert.equal(again.waitSeconds,30);
});

for (const restore of ['real gate','copied gate','changed gate address','changed selector','no outstanding repeat'])
test(`a focused background interruption survives restart only with its own pending gate (${restore})`,async t=>{
  const config=fixture(), repeat=config.rules.find(r=>r.kind==='repeat');
  config.sites[0].tabScope='background';
  config.rules=config.rules.filter(r=>r.kind!=='entry');
  Object.assign(repeat,{interval:1,waitSeconds:60,requireFocus:true,autoStart:false});
  const api=browserFixture([tab(1,yt,{active:false,audible:true}),tab(2,'https://outside.invalid/',{active:true})]);
  const first=await setup(t,config,api);
  const before=first.live.checkpoint();
  await first.step(59);
  await first.step(1);
  api.activate(1);
  await first.flush();
  const address=api.tabsById.get(1).url;
  assert.equal((await api.gateAction(1,'status')).waitSeconds,60);
  const pending=first.saved.at(-1);
  await first.live.stop();

  let id=1;
  if (restore==='copied gate') {
    await api.tabs.remove(1);
    id=3;
    api.open(tab(id,address,{active:true}));
  } else if (restore==='changed gate address') {
    api.change(id,{url:gateURL+'#'+encodeURIComponent(JSON.stringify({...gate(address),visit:'different'}))});
  } else if (restore==='changed selector') {
    config.sites[0].patterns.push('new.example.com');
  }
  const next=await setup(t,config,api,{start:first.clock()+10*minute,
    checkpoint:restore==='no outstanding repeat' ? before : pending});
  if (restore!=='real gate') {
    assert.equal(api.tabsById.get(id).url,yt);
    return;
  }
  assert.equal(api.tabsById.get(id).url,address);
  await next.step(90);
  const waitingForStart=await api.gateAction(id,'status');
  assert.equal(waitingForStart.state,'click');
  assert.equal(waitingForStart.repeat,true);
  assert.equal(waitingForStart.waitSeconds,60);
  await api.gateAction(id,'start');
  await next.step(59);
  assert.equal((await api.gateAction(id,'status')).waitSeconds,1);
  await next.step(1);
  assert.equal(api.tabsById.get(id).url,yt);
  assert.deepEqual(balances(next.live),[39,179]);

  const paid=next.saved.at(-1);
  await next.live.stop();
  api.activate(2);
  await setup(t,config,api,{start:next.clock(),checkpoint:paid});
  assert.equal(api.tabsById.get(id).url,yt,'a completed wait must not be owed again after restart');
});

test('focus-required waits cancel on window blur but not switching between matching gate tabs',async t=>{
  const config=fixture();
  Object.assign(config.rules.find(r=>r.kind==='entry'),{requireFocus:true,autoContinue:false});
  const api=browserFixture([tab(1,yt),tab(2,other)]);
  const {live,step,flush}=await setup(t,config,api);
  await api.gateAction(1,'start'); await step(20);
  api.activate(2); await flush();
  assert.equal(live.snapshot().youtube.waitSeconds,40);
  api.focus(false); await flush();
  assert.equal(live.snapshot().youtube.state,'click');
  assert.equal(live.snapshot().youtube.waitSeconds,60);
  api.focus(true); await flush();
  await api.gateAction(2,'start'); await step(60);
  assert.equal(live.snapshot().youtube.state,'continue');
  await api.gateAction(2,'continue');
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(2).url,other);
  assert.deepEqual(balances(live),[40,180]);
});

test('queued tab activations debit only the intervals when a matching tab had focus',async t=>{
  const config=fixture();
  config.sites[0].basis='focused';
  config.rules=[{...config.rules.find(rule=>rule.id==='yt-short'),amount:2,period:2}];
  const api=browserFixture([tab(1,yt),tab(2,'https://outside.invalid/')]);
  const {live,step,advance}=await setup(t,config,api);
  await step(10);
  api.activate(2);
  advance(30);
  api.activate(1);
  await step(20);
  assert.deepEqual(balances(live),[1.5]);
});

test('queued tab activations reset a focus-required wait even if focus has already returned',async t=>{
  const config=fixture();
  config.rules=[{...config.rules.find(rule=>rule.kind==='entry'),requireFocus:true,autoStart:false,autoContinue:false}];
  const api=browserFixture([tab(1,yt),tab(2,'https://outside.invalid/')]);
  const {step,advance,flush}=await setup(t,config,api);
  await api.gateAction(1,'start');
  await step(20);
  assert.equal((await api.gateAction(1,'status')).waitSeconds,40);
  api.activate(2);
  advance(10);
  api.activate(1);
  await flush();
  const reset=await api.gateAction(1,'status');
  assert.equal(reset.state,'click');
  assert.equal(reset.waitSeconds,60);
  await api.gateAction(1,'start');
  await step(60);
  assert.equal((await api.gateAction(1,'status')).state,'continue');
});

test('a queued activation cannot close a tab that redirects only after losing focus',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{tabScope:'active',blockAction:'close'});
  config.rules=[{id:'active-close',kind:'block',name:'Active tab block',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  const outside='https://outside.invalid/';
  const api=browserFixture([tab(1,outside),tab(2,outside+'other')]);
  const {live,advance,flush}=await setup(t,config,api);
  for (const inFlight of [false,true]) {
    let entered,release;
    const ready=new Promise(resolve=>{entered=resolve;});
    const held=new Promise(resolve=>{release=resolve;});
    let transaction;
    if (inFlight) {
      const query=api.tabs.query;
      api.tabs.query=async () => {
        api.tabs.query=query;
        entered(); await held;
        return query();
      };
      api.activate(2);
      await ready;
    } else {
      transaction=live.transaction(async()=>{entered(); await held;});
      await ready;
      api.activate(2);
    }
    advance(1);
    api.activate(1);
    advance(1);
    api.change(2,{url:yt,status:'complete'});
    release();
    if (transaction) await transaction;
    await flush();
    assert.equal(api.tabsById.get(2)?.url,yt);
    assert.equal(api.tabsById.get(1)?.url,outside);
    if (!inFlight) {
      api.change(2,{url:outside+'other'});
      await flush();
    }
  }
  // The rule must still work once the restricted document really is active.
  api.activate(2);
  await flush();
  assert(!api.tabsById.has(2));
  assert(api.tabsById.has(1));
});

test('a heartbeat queued before a focus wait deadline cannot backdate a later blur',async t=>{
  const config=fixture();
  config.rules=[{...config.rules.find(rule=>rule.kind==='entry'),seconds:30,requireFocus:true,autoStart:false,autoContinue:false}];
  const api=browserFixture([tab(1,yt)]);
  const {live,advance,flush}=await setup(t,config,api);
  for (const timing of ['queued','query pending','focus event late']) {
    assert.equal((await api.gateAction(1,'start')).state,'waiting');
    let entered,release;
    const ready=new Promise(resolve=>{entered=resolve;});
    const held=new Promise(resolve=>{release=resolve;});
    let transaction;
    if (timing==='queued') {
      transaction=live.transaction(async()=>{entered(); await held;});
      await ready;
    } else {
      const getLastFocused=api.windows.getLastFocused;
      api.windows.getLastFocused=async () => {
        api.windows.getLastFocused=getLastFocused;
        entered(); await held;
        return getLastFocused();
      };
    }
    advance(29);
    const heartbeat=live.flush(); // The periodic tick uses the same scan path.
    if (!transaction) await ready;
    advance(1.5);
    if (timing==='focus event late') api.focused=false;
    else api.focus(false);
    release();
    if (transaction) await transaction;
    await heartbeat;
    if (timing==='focus event late') api.focus(false);
    await flush();
    assert.equal((await api.gateAction(1,'status')).state,'continue',timing);
    api.focus(true);
    await api.gateAction(1,'continue');
    assert.equal(api.tabsById.get(1).url,yt);
    if (timing!=='focus event late') {
      api.navigate(1,'https://outside.invalid/');
      await flush();
      api.navigate(1,yt);
      await flush();
    }
  }
});

for (const [owner,key] of [['tabs','query'],['windows','getLastFocused']]) test(`slow first ${key} survives multiple heartbeats without duplicate discovery`,async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const api=browserFixture([tab(1,yt)]);
  const held=holdFirstRead(api[owner],key);
  const {live,advance}=await prepare(t,fixture(),api,{tickMs:1000});
  const starting=live.start();
  await held.entered;
  for (let tick=0;tick<5;tick++) {
    advance(1);
    t.mock.timers.tick(1000);
  }
  held.release();
  await starting;
  assert.equal(held.calls(),1,'heartbeat requests must not invalidate or queue behind discovery');
  assert.equal(gate(api.tabsById.get(1).url).url,yt);
  assert.equal(live.snapshot().youtube.state,'click');
});

for (const activationFirst of [false,true]) test(`cold ${activationFirst?'active':'background'} navigation retains its scope despite delayed discovery`,async t=>{
  const config=navigationDelayFixture();
  const outside='https://outside.invalid/';
  const api=browserFixture([tab(1,outside),tab(2,outside)]);
  const held=holdFirstRead(api.tabs,'query');
  const {live,advance,flush}=await prepare(t,config,api);
  const starting=live.start();
  await held.entered;
  if (activationFirst) api.activate(2);
  api.navigate(2,yt);
  advance(1);
  if (!activationFirst) api.activate(2);
  held.release();
  await starting;
  if (activationFirst) {
    assert.equal(gate(api.tabsById.get(2).url).url,yt);
    assert.equal((await api.gateAction(2,'status')).waitSeconds,30);
  } else {
    assert.equal(api.tabsById.get(2).url,yt,'later activation did not owe a navigation delay');
    api.navigate(2,outside); await flush();
    api.navigate(2,yt); await flush();
    assert.equal(gate(api.tabsById.get(2).url).url,yt,'a genuine active navigation still owes the delay');
  }
});

for (const id of [1,2]) test(`cold commit scope survives the first switch away and back using previousTabId (tab ${id})`,async t=>{
  const config=navigationDelayFixture();
  const outside='https://outside.invalid/';
  const api=browserFixture([tab(1,outside),tab(2,outside)]);
  const query=holdFirstRead(api.tabs,'query'), lookup=holdFirstRead(api.tabs,'get');
  const {live,flush}=await prepare(t,config,api);
  const starting=live.start();
  await query.entered;
  api.navigate(id,yt);
  await lookup.entered;
  api.activate(2,true);
  api.activate(1,true);
  lookup.release();
  query.release();
  await starting;
  if (id===1) {
    assert.equal(gate(api.tabsById.get(id).url).url,yt);
    assert.equal((await api.gateAction(id,'status')).waitSeconds,30);
  } else {
    api.activate(id,true);
    await flush();
    assert.equal(api.tabsById.get(id).url,yt,'an initially background navigation was not eligible');
    api.navigate(id,other);
    await flush();
    assert.equal(gate(api.tabsById.get(id).url).url,other);
  }
});

test('a cold background navigation retains the earlier tab baseline despite an unrelated move',async t=>{
  const config=navigationDelayFixture();
  config.sites[0].tabScope='background';
  const outside='https://outside.invalid/';
  const api=browserFixture([tab(1,outside),tab(2,outside),tab(3,outside)]);
  const window=holdFirstRead(api.windows,'getLastFocused'), lookup=holdFirstRead(api.tabs,'get');
  const {live}=await prepare(t,config,api);
  const starting=live.start();
  await window.entered;
  await new Promise(setImmediate); // The tab baseline completed, independently of the window query.
  api.navigate(2,yt);
  await lookup.entered;
  api.tabs.onDetached.emit(3,{oldWindowId:1,oldPosition:2});
  Object.assign(api.tabsById.get(3),{windowId:2,active:true});
  api.tabs.onAttached.emit(3,{newWindowId:2,newPosition:0});
  window.release();
  try {
    await starting; // The direct lookup is still pending: only the baseline proves scope at commit.
    assert.equal(gate(api.tabsById.get(2).url).url,yt);
    assert.equal((await api.gateAction(2,'status')).waitSeconds,30);
  } finally {
    lookup.release();
  }
});

for (const [owner,key] of [['tabs','query'],['windows','getLastFocused']]) test(`a cold active navigation remains owed when the tab later loses focus (${key} held)`,async t=>{
  const config=navigationDelayFixture();
  const outside='https://outside.invalid/';
  const api=browserFixture([tab(1,outside),tab(2,outside)]);
  // If the window request is slow, the independently completed tab query
  // can prove scope even when a direct tabs.get cannot supply it.
  if (owner==='windows') delete api.tabs.get;
  const held=holdFirstRead(api[owner],key);
  const {live,advance,flush}=await prepare(t,config,api);
  const starting=live.start();
  await held.entered;
  await new Promise(setImmediate);
  api.navigate(1,yt);
  // The independent scope observation settles while the full query is held.
  await new Promise(setImmediate);
  advance(1);
  api.activate(2);
  api.focus(false);
  held.release();
  await starting;
  assert.equal(api.tabsById.get(1).url,yt,'no historical gate while the tab is backgrounded');
  api.activate(1);
  api.focus(true);
  await flush();
  assert.equal(gate(api.tabsById.get(1).url).url,yt);
  assert.equal((await api.gateAction(1,'status')).waitSeconds,30);
});

test('focusing a cold window does not arm an earlier unfocused navigation delay',async t=>{
  const config=navigationDelayFixture();
  const api=browserFixture([tab(1,'https://outside.invalid/')]);
  api.focused=false;
  const held=holdFirstRead(api.windows,'getLastFocused');
  const {live,flush}=await prepare(t,config,api);
  const starting=live.start();
  await held.entered;
  api.navigate(1,yt);
  await new Promise(setImmediate);
  api.focus(true);
  held.release();
  await starting;
  assert.equal(api.tabsById.get(1).url,yt);
  api.navigate(1,other); await flush();
  assert.equal(gate(api.tabsById.get(1).url).url,other);
});

test('cold history cannot arm a navigation-only delay for a URL reached only by history',async t=>{
  const config=navigationDelayFixture();
  config.sites[0].patterns=['www.youtube.com/watch'];
  const api=browserFixture([tab(1,'https://outside.invalid/')]);
  const held=holdFirstRead(api.tabs,'query');
  const {live,flush}=await prepare(t,config,api);
  const starting=live.start();
  await held.entered;
  api.navigate(1,'https://www.youtube.com/public');
  api.navigate(1,yt,true);
  held.release();
  await starting;
  assert.equal(api.tabsById.get(1).url,yt);
  api.navigate(1,other); await flush();
  assert.equal(gate(api.tabsById.get(1).url).url,other);
});

for (const crossed of [false,true]) test(`cold late title ${crossed?'after an intervening route':'on an ignored fragment'} ${crossed?'does not arm':'arms'} a navigation delay`,async t=>{
  const config=navigationDelayFixture();
  Object.assign(config.sites[0],{patterns:['www.youtube.com/watch'],keywords:['Special'],keywordScope:'title',legacyMatch:true,ignoreHash:true});
  const outside='https://outside.invalid/';
  const article='https://www.youtube.com/watch';
  const api=browserFixture([tab(1,outside,{status:'loading'})]);
  const query=api.tabs.query;
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let first=true;
  api.tabs.query=async()=>{
    const snapshot=await query();
    if (first) { first=false; entered.resolve(); await release.promise; }
    return snapshot;
  };
  const {live}=await prepare(t,config,api);
  const starting=live.start();
  await entered.promise;
  api.navigate(1,article);
  if (crossed) api.navigate(1,'https://www.youtube.com/other',true);
  api.navigate(1,article+'#section',true);
  api.change(1,{status:'complete',title:'Special article'});
  release.resolve();
  await starting;
  if (crossed) assert.equal(api.tabsById.get(1).url,article+'#section');
  else {
    assert.equal(gate(api.tabsById.get(1).url).url,article+'#section');
    assert.equal((await api.gateAction(1,'status')).waitSeconds,30);
  }
});

test('cold loading observation in a moved tab retains its precommit background scope',async t=>{
  const config=navigationDelayFixture();
  config.sites[0].tabScope='background';
  const outside='https://outside.invalid/';
  const api=browserFixture([tab(1,outside),tab(2,outside,{windowId:2,active:true}),tab(3,outside,{windowId:2})]);
  const query=holdFirstRead(api.tabs,'query'),lookup=holdFirstRead(api.tabs,'get');
  const {live}=await prepare(t,config,api);
  const starting=live.start();
  await query.entered;
  api.tabs.onDetached.emit(1,{oldWindowId:1});
  api.tabs.onAttached.emit(1,{newWindowId:2});
  api.change(1,{status:'loading',windowId:2,active:false});
  api.navigate(1,yt);
  await lookup.entered;
  await api.tabs.remove(2);
  api.activate(3);
  query.release();
  try {
    await starting;
    assert.equal(gate(api.tabsById.get(1).url).url,yt);
    assert.equal((await api.gateAction(1,'status')).waitSeconds,30);
  } finally { lookup.release(); }
});

test('a physical gate restored during slow cold discovery starts with its full wait',async t=>{
  const config=navigationDelayFixture();
  const restored=gateURL+'#'+encodeURIComponent(JSON.stringify({url:yt,media:[]}));
  const api=browserFixture([tab(1,restored)]);
  const query=holdFirstRead(api.tabs,'query');
  const {live,advance,step}=await prepare(t,config,api);
  const starting=live.start();
  await query.entered;
  advance(8);
  query.release();
  await starting;
  assert.equal((await api.gateAction(1,'status')).waitSeconds,30);
  await step(30);
  assert.equal(api.tabsById.get(1).url,yt);
});

const dailyBand = (start,end) => ({days:[0,1,2,3,4,5,6],start,end});
for (const [name,schedule,wait] of [
  ['before opening',[dailyBand('14:11','15:00')],false],
  ['before closing and reopening',[dailyBand('14:00','14:11'),dailyBand('14:12','15:00')],false],
  ['within one active interval',[dailyBand('14:00','15:00')],true],
]) for (const delayed of [false,true]) test(`cold navigation ${name} uses its commit interval (${delayed?'late keyword':'immediate URL'})`,async t=>{
  const config=navigationDelayFixture();
  config.rules[0].schedule=schedule;
  if (delayed) Object.assign(config.sites[0],{keywords:['Special'],keywordScope:'title'});
  const outside='https://outside.invalid/';
  const api=browserFixture([tab(1,outside),tab(2,outside)]);
  const held=holdFirstRead(api.tabs,'query');
  const {live,advance,flush}=await prepare(t,config,api);
  const starting=live.start();
  await held.entered;
  api.navigate(1,yt);
  if (delayed) api.change(1,{status:'loading'});
  await new Promise(setImmediate);
  api.activate(2);
  advance(121);
  held.release();
  await starting;
  assert.equal(api.tabsById.get(1).url,yt);
  if (delayed) {
    api.change(1,{status:'complete',title:'Special article'});
    await flush();
  }
  api.activate(1);
  await flush();
  if (wait) {
    assert.equal(gate(api.tabsById.get(1).url).url,yt);
    assert.equal((await api.gateAction(1,'status')).waitSeconds,30);
  } else {
    assert.equal(api.tabsById.get(1).url,yt,'the now-active rule did not apply at the original commit interval');
    api.navigate(1,other);
    await flush();
    assert.equal(gate(api.tabsById.get(1).url).url,other,'a new navigation in this interval owes the delay');
  }
});

test('rules sharing one cold target keep separate commit schedule eligibility',async t=>{
  const config=navigationDelayFixture();
  config.rules[0].schedule=[dailyBand('14:00','15:00')];
  config.rules.push({...config.rules[0],id:'later-entry',legacySet:2,seconds:90,schedule:[dailyBand('14:11','15:00')]});
  config.legacy.options.activeBlock2=false;
  const api=browserFixture([tab(1,'https://outside.invalid/')]);
  const held=holdFirstRead(api.tabs,'query');
  const {live,advance}=await prepare(t,config,api);
  const starting=live.start();
  await held.entered;
  api.navigate(1,yt);
  advance(121);
  held.release();
  await starting;
  assert.equal(gate(api.tabsById.get(1).url).url,yt);
  assert.equal((await api.gateAction(1,'status')).waitSeconds,30,'only the rule active at commit is owed');
});

test('late cold metadata cannot rearm a wait after the commit interval expires',async t=>{
  const config=navigationDelayFixture();
  config.rules[0].schedule=[dailyBand('14:00','14:11'),dailyBand('14:12','15:00')];
  Object.assign(config.sites[0],{keywords:['Special'],keywordScope:'title'});
  const api=browserFixture([tab(1,'https://outside.invalid/')]);
  const held=holdFirstRead(api.tabs,'query');
  const {live,step,flush}=await prepare(t,config,api);
  const starting=live.start();
  await held.entered;
  api.navigate(1,yt);
  api.change(1,{status:'loading'});
  held.release();
  await starting;
  assert.equal(api.tabsById.get(1).url,yt);
  await step(121);
  api.change(1,{status:'complete',title:'Special article'});
  await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  api.navigate(1,other);
  await flush();
  assert.equal(gate(api.tabsById.get(1).url).url,other);
});

test('cold event replay never closes a tab for a historical active document',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{tabScope:'active',blockAction:'close'});
  config.rules=[{id:'active-close',kind:'block',name:'Active tab block',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  const outside='https://outside.invalid/';
  const api=browserFixture([tab(1,outside),tab(2,outside)]);
  const held=holdFirstRead(api.tabs,'query');
  const {live,flush}=await prepare(t,config,api);
  const starting=live.start();
  await held.entered;
  api.activate(2);
  api.navigate(2,yt);
  api.activate(1);
  held.release();
  await starting;
  assert.equal(api.tabsById.get(2)?.url,yt);
  api.activate(2);
  await flush();
  assert(!api.tabsById.has(2),'the current active restricted tab must still close');
});

test('cold replay preserves restored document proofs and a shared repeat wait',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{patterns:[],referrers:['source.invalid'],basis:'open'});
  config.rules=[{...config.rules.find(rule=>rule.kind==='repeat'),interval:1,waitSeconds:30}];
  const source='https://source.invalid/article';
  const api=browserFixture([tab(1,yt,{referrer:source}),tab(2,other,{referrer:source})]);
  const first=await setup(t,config,api);
  await first.step(60);
  const restored=api.tabsById.get(1).url, sibling=api.tabsById.get(2).url;
  assert.equal(gate(restored).url,yt);
  assert.equal(gate(sibling).url,other);
  await first.live.stop();
  Object.assign(api.tabsById.get(1),{url:'about:blank',status:'loading',referrer:''});
  Object.assign(api.tabsById.get(2),{referrer:''});
  const held=holdFirstRead(api.tabs,'query');
  const next=await prepare(t,config,api,{start:first.clock(),checkpoint:first.live.checkpoint()});
  const starting=next.live.start();
  await held.entered;
  api.navigate(1,'https://startup.invalid/');
  api.navigate(1,restored);
  api.change(1,{status:'complete'});
  api.activate(2);
  held.release();
  await starting;
  assert.equal(api.tabsById.get(1).url,restored);
  assert.equal(api.tabsById.get(2).url,sibling);
  assert.equal((await api.gateAction(1,'status')).waitSeconds,30);
  await api.gateAction(1,'start');
  await next.step(30);
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(2).url,other);
});

test('metadata settling after cold discovery preserves the scope of the pending navigation',async t=>{
  const config=navigationDelayFixture();
  Object.assign(config.sites[0],{keywords:['Special'],keywordScope:'title'});
  const outside='https://outside.invalid/';
  const api=browserFixture([tab(1,outside),tab(2,outside)]);
  const held=holdFirstRead(api.tabs,'query');
  const {live,flush}=await prepare(t,config,api);
  const starting=live.start();
  await held.entered;
  api.navigate(1,yt);
  api.change(1,{status:'loading'});
  await new Promise(setImmediate);
  api.activate(2);
  held.release();
  await starting;
  assert.equal(api.tabsById.get(1).url,yt);
  api.change(1,{status:'complete',title:'Special article'});
  await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  api.activate(1);
  await flush();
  assert.equal(gate(api.tabsById.get(1).url).url,yt);
});

for (const [name,selector,ignoreHash,fragment,wait] of [
  ['keyword',{keywords:['Special'],keywordScope:'title'},true,'#section',true],
  ['referrer',{patterns:[],referrers:['source.invalid']},true,'#section',true],
  ['sensitive fragment',{keywords:['Special'],keywordScope:'title'},false,'#section',false],
  ['hashbang',{keywords:['Special'],keywordScope:'title'},true,'#!section',false],
]) test(`cold ${name} metadata settles only on its committed effective target`,async t=>{
  const config=navigationDelayFixture();
  Object.assign(config.sites[0],{legacyMatch:true,ignoreHash,...selector});
  if (wait) {
    // Both selectors match the settled page, but only the one ignoring
    // ordinary fragments can use that metadata to establish an obligation.
    config.sites.push({...config.sites[0],id:'sensitive',name:'Sensitive',ignoreHash:false});
    config.rules.push({...config.rules[0],id:'sensitive-entry',legacySet:2,seconds:90,members:['sensitive']});
    config.legacy.options.activeBlock2=false;
  }
  const api=browserFixture([tab(1,'https://outside.invalid/')]);
  const held=holdFirstRead(api.tabs,'query');
  const {live,flush}=await prepare(t,config,api);
  const starting=live.start();
  await held.entered;
  api.navigate(1,yt);
  api.change(1,{status:'loading'});
  const changed=yt+fragment;
  api.tabsById.get(1).url=changed;
  api.webNavigation.onReferenceFragmentUpdated.emit({tabId:1,frameId:0,url:changed});
  held.release();
  await starting;
  assert.equal(api.tabsById.get(1).url,changed,'metadata is still unresolved');
  api.change(1,{status:'complete',title:'Special article',referrer:'https://source.invalid/previous'});
  await flush();
  if (wait) {
    assert.equal(gate(api.tabsById.get(1).url).url,changed);
    assert.equal((await api.gateAction(1,'status')).waitSeconds,30,'the sensitive selector did not establish an obligation');
  } else {
    assert.equal(api.tabsById.get(1).url,changed);
    api.navigate(1,changed);
    await flush();
    assert.equal(gate(api.tabsById.get(1).url).url,changed,'a real commit of the changed route owes the delay');
  }
});

test('audible and navigation observations charge only the preceding interval; sleep never charges phantom playback',async t=>{
  const config=fixture(); config.rules=config.rules.filter(r=>r.kind==='budget');
  const api=browserFixture([tab(1,yt,{audible:true})]);
  const {live,step,flush}=await setup(t,config,api,{cutoff:5000});
  await step(2);
  api.change(1,{audible:false}); await flush();
  await step(2);
  api.change(1,{audible:true}); await flush();
  await step(1500); // Suspended browser, not real playback.
  assert.equal(live.snapshot().youtube.countedMinutes,2/60);
  await step(3);
  api.navigate(1,yt+'&t=20',true); await flush();
  await step(2); // Same-document navigation keeps audible state.
  api.navigate(1,'https://example.invalid'); await flush();
  await step(2);
  assert.equal(live.snapshot().youtube.countedMinutes,7/60);
  assert.equal(live.snapshot().youtube.tabCount,0);
});

test('a configuration transaction retains active visit admission and accounts tab events arriving during storage',async t=>{
  const config=fixture();
  const api=browserFixture([tab(1,yt)]);
  const context=await setup(t,config,api);
  await api.gateAction(1,'start'); await context.step(60);
  api.change(1,{audible:true}); await context.flush();
  await context.step(60);
  const updated=structuredClone(config); updated.rules.find(r=>r.id==='yt-short').amount=50;
  let entered, release;
  const ready=new Promise(resolve=>{entered=resolve;});
  const wait=new Promise(resolve=>{release=resolve;});
  const transaction=context.live.transaction(async checkpoint=>{
    entered(); await wait;
    return {config:updated,checkpoint};
  });
  await ready;
  const pending=context.step(120); // No await: queued while storage is held.
  api.change(1,{audible:false});
  release(); await transaction; await pending; await context.flush();
  assert.equal(context.live.snapshot().youtube.state,'allowed');
  assert.deepEqual(balances(context.live),[47,177]);
  assert.equal(api.tabsById.get(1).url,yt);
});

test('site-free protection redirects selected management pages at the boundary and reports a privileged reopen refusal',async t=>{
  const config=fixture(); config.sites=[]; config.rules=[];
  config.protection={enabled:true,windows:[{days:[0,1,2,3,4,5,6],start:'10:00',end:'10:20'},{days:[0,1,2,3,4,5,6],start:'12:00',end:'12:20'}],surfaces:['about:addons','about:debugging']};
  const api=browserFixture([tab(1,'about:addons'),tab(2,'about:support'),tab(3,'https://example.invalid')]);
  const start=new Date(2026,11,10,10,19,59).getTime();
  const {step,flush}=await setup(t,config,api,{start});
  assert.equal(api.tabsById.get(1).url,'about:addons');
  await step(1);
  assert.equal((await api.gateAction(1,'status')).state,'management');
  assert.equal(api.tabsById.get(2).url,'about:support');
  api.open(tab(4,'about:debugging#/runtime/this-firefox')); await flush();
  assert.equal((await api.gateAction(4,'status')).state,'management');
  await step(100*60);
  assert.equal((await api.gateAction(1,'status')).state,'management-open');
  api.refuseReopen=true;
  assert.equal((await api.gateAction(1,'reopen')).notice,'ManagementReopenDenied');
  assert.equal(gate(api.tabsById.get(1).url).url,'about:addons');
  assert.equal(api.tabsById.get(3).url,'https://example.invalid');
});

test('one rolling warning survives audio changes, page changes, new tabs and background restart until the balance recovers',async t=>{
  const config=fixture();
  const site=config.sites[0], rule=config.rules[0];
  Object.assign(site,{basis:'audio',warningSeconds:240});
  Object.assign(rule,{amount:40,method:'rolling',period:120});
  config.rules=[rule];
  const api=browserFixture([tab(1,yt,{audible:true})]);
  const alerts=()=>api.messages.filter(m=>m.type==='website-alert' && m.text);
  const {live,step,flush,clock}=await setup(t,config,api);
  await step(36*60);
  assert.equal(alerts().length,1);
  assert.match(alerts()[0].text,/4:00 remaining/);
  api.change(1,{audible:false});
  await step(10);
  api.change(1,{audible:true});
  await step(5);
  api.navigate(1,other,true);
  api.navigate(1,thirdRoute);
  api.navigate(1,thirdRoute);
  api.open(tab(2,yt,{audible:true}));
  api.activate(2);
  await flush();
  assert.equal(alerts().length,1);
  api.change(1,{audible:false});
  api.change(2,{audible:false});
  await flush();
  const checkpoint=live.checkpoint();
  await live.stop();

  const restarted=await setup(t,config,api,{start:clock(),checkpoint});
  api.change(2,{audible:true});
  await restarted.step(5);
  assert.equal(alerts().length,1,'restoring an event page cannot redisplay a delivered warning');
  api.change(2,{audible:false});
  await restarted.flush();
  // All prior use has now fallen outside the rolling window.
  await restarted.step(120*60);
  api.change(2,{audible:true});
  await restarted.step(36*60);
  assert.deepEqual(alerts().map(m=>m.id),[1,2],'only the focused matching tab receives the next warning');
});

test('credit equal to the warning threshold is not enough to rearm it, and another restriction can still warn',async t=>{
  const config=fixture(), [short,daily]=config.rules.filter(r=>r.kind==='budget');
  Object.assign(config.sites[0],{basis:'audio',warningSeconds:30});
  Object.assign(short,{amount:1,method:'regen',earn:1,away:1,awayBasis:'inactive'});
  Object.assign(daily,{amount:2,method:'fixed',period:1440});
  config.rules=[short,daily];
  const api=browserFixture([tab(1,yt,{audible:true})]);
  const {step,flush}=await setup(t,config,api);
  const messages=()=>api.messages.filter(m=>m.type==='website-alert' && m.text).map(m=>m.text.split(' will')[0]);
  await step(40);
  assert.deepEqual(messages(),[short.name]);
  api.change(1,{audible:false});
  await step(10);
  api.change(1,{audible:true});
  await flush();
  assert.deepEqual(messages(),[short.name]);
  api.change(1,{audible:false});
  await step(30);
  api.change(1,{audible:true});
  await step(30);
  assert.deepEqual(messages(),[short.name,short.name]);
  api.change(1,{audible:false});
  await step(30);
  api.change(1,{audible:true});
  await step(20);
  assert.deepEqual(messages(),[short.name,short.name,daily.name]);
});

test('a background-only warning follows the allowance when its tab moves in and out of scope',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{tabScope:'background',warningSeconds:30});
  config.rules=[{...config.rules[0],amount:1}];
  const api=browserFixture([tab(1,'https://elsewhere.example/'),tab(2,yt,{audible:true})]);
  const {step,flush}=await setup(t,config,api);
  await step(35);
  api.activate(2);
  await flush();
  api.activate(1);
  await step(1);
  assert.deepEqual(api.messages.filter(m=>m.type==='website-alert' && m.text).map(m=>m.id),[2]);
});

test('a missing warning receiver does not consume the warning for the next document',async t=>{
  const config=fixture();
  config.sites[0].warningSeconds=30;
  config.rules=[{...config.rules[0],amount:1,method:'fixed',period:120}];
  const api=browserFixture([tab(1,yt,{audible:true})]);
  const deliver=api.tabs.sendMessage;
  let ready=false;
  api.tabs.sendMessage=(id,message)=>message.type==='website-alert' && !ready ? undefined : deliver(id,message);
  const {step,flush}=await setup(t,config,api);
  await step(31);
  ready=true;
  api.navigate(1,other);
  await flush();
  assert.equal(api.messages.filter(m=>m.type==='website-alert' && m.text).length,1);
});

test('an accounting warning changes to a block warning when the title starts matching',async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'example.test ~News',titleOnly1:true,days1:Array(7).fill(true),
    activeBlock1:true,countFocus1:true,limitMins1:'1',limitPeriod1:'3600',warnSecs:'30',timerVisible1:true},
    {source:'profile',now:now()});
  const api=browserFixture([tab(1,'https://example.test/article',{status:'complete',title:'Lesson'})]);
  const {step,flush}=await setup(t,config,api);
  await step(35);
  const alert=()=>api.messages.findLast(m=>m.type==='website-alert')?.text;
  assert.match(alert(),/0:25.*does not block/);
  api.change(1,{title:'News'});
  await flush();
  assert.match(alert(),/will block access soon.*0:25/);
});

function requestBreak(api,ruleId,documentId=api.documentId(1),frameId=0) {
  const page=api.tabsById.get(1);
  return Promise.all(api.runtime.onMessage.emit({type:'website-take-break',ruleId,url:page.url,documentId},
    {id:api.runtime.id,frameId,tab:page,url:page.url})).then(replies=>replies.find(Boolean));
}

test('a voluntary break parks only its tab and still enforces a block that starts during recovery',async t=>{
  const config=fixture();
  config.rules=config.rules.filter(r=>r.kind==='budget');
  const [short,daily]=config.rules;
  Object.assign(short,{method:'regen',amount:10,earn:1,away:2,awayBasis:'left',timer:{visible:true}});
  daily.timer={visible:true};
  config.rules.push({id:'meeting',name:'Meeting',kind:'block',members:['youtube'],enabled:true,
    schedule:[{days:[0,1,2,3,4,5,6],start:'14:12',end:'14:13'}]});
  const api=browserFixture([tab(1,yt,{audible:true}),tab(2,other)]);
  const {step,flush}=await setup(t,config,api);
  await step(60);
  const rows=api.messages.findLast(m=>m.id===1 && m.type==='website-timer').timers;
  assert.deepEqual(rows.map(r=>[r.ruleId,r.canTakeBreak]),[[short.id,true],[daily.id,false]]);
  assert.deepEqual(await requestBreak(api,daily.id),{started:false});
  assert.deepEqual(await requestBreak(api,short.id,'stale'),{started:false});
  assert.deepEqual(await requestBreak(api,short.id,api.documentId(1),1),{started:false});
  assert.equal(api.tabsById.get(1).url,yt);
  assert.deepEqual(await requestBreak(api,short.id),{started:true});
  const parked=api.tabsById.get(1).url;
  assert.equal(gate(parked).url,yt);
  assert.equal(gate(parked).media[0].seconds,37);
  assert.equal(api.tabsById.get(2).url,other);
  const waiting=await api.gateAction(1,'status');
  assert.equal(waiting.state,'continue');
  assert.equal(waiting.budgets[0].recovery.earning,false,'another matching tab is still open');
  await api.tabs.remove(2);await flush();
  await step(60);
  const blocked=await api.gateAction(1,'continue');
  assert.equal(blocked.state,'blocked');
  assert.equal(blocked.budgets[0].recovery.earnedSeconds,30);
  assert.equal(api.tabsById.get(1).url,parked);
  await step(60);
  const ready=await api.gateAction(1,'status');
  assert.equal(ready.state,'continue');
  assert.equal(ready.budgets[0].balance,10);
  assert.equal(ready.budgets[0].recovery.earnedSeconds,60);
  assert.equal(ready.budgets[1].balance,179);
  await api.gateAction(1,'continue');await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  assert.ok(api.messages.some(m=>m.type==='website-resume-media' && m.media[0].seconds===37));
});

test('a refused voluntary break releases playback instead of closing the page',async t=>{
  const config=fixture();
  config.rules=[{...config.rules[0],method:'break',minBreak:5,awayBasis:'left',timer:{visible:true}}];
  const api=browserFixture([tab(1,yt,{audible:true})]);
  const {step,live}=await setup(t,config,api);
  api.tabs.update=async()=>{throw Error('navigation refused');};
  assert.deepEqual(await requestBreak(api,config.rules[0].id),{started:false});
  assert.equal(api.tabsById.get(1).url,yt);
  assert.ok(api.messages.some(m=>m.type==='website-release-media' && m.documentId===api.documentId(1)));
  await step(60);
  assert.equal(live.snapshot().youtube.budgets[0].balance,39);
});

for (const hidden of ['disabled','above the threshold'])
test(`toolbar break parks only the active tab when the countdown is ${hidden}`,async t=>{
  const config=fixture();
  const rule={...config.rules[0],method:'break',amount:90,minBreak:5,awayBasis:'left',timer:{visible:hidden!=='disabled'}};
  config.rules=[rule];
  config.general={timerMaxHours:1};
  const api=browserFixture([tab(1,yt,{audible:true}),tab(2,other),tab(3,'https://unrelated.example/')]);
  const {live,flush}=await setup(t,config,api);
  assert.deepEqual(api.messages.findLast(m=>m.id===1 && m.type==='website-timer').timers,[]);
  assert.deepEqual(await requestBreak(api,rule.id),{started:false},'the on-page action still requires its visible timer');
  api.activate(3);
  assert.equal(await live.toolbarBreakToken(),null,'an unrelated active page cannot offer a background tab’s break');
  api.activate(1);
  // Firefox can deliver both status events after the top-frame commit.
  api.change(1,{status:'loading'});
  assert.equal(await live.toolbarBreakToken(),null);
  api.change(1,{status:'complete'});
  await flush();
  const token=await live.toolbarBreakToken();
  assert.equal(typeof token,'string');
  assert.equal(await live.toolbarBreakToken(),token,'normal polling preserves the click authorization');
  assert.deepEqual(await Promise.all([live.takeToolbarBreak(token),live.takeToolbarBreak(token)]),[true,false]);
  const parked=gate(api.tabsById.get(1).url);
  assert.equal(parked.url,yt);
  assert.equal(parked.media[0].seconds,37);
  assert.equal(api.tabsById.get(2).url,other);
  assert.equal(await live.toolbarBreakToken(),null,'a recovery gate does not offer a second break');
});

for (const change of ['active tab changed','active tab closed','same-address reload','rule no longer recovers','another rule still recovers','active tab changed during capture'])
test(`a toolbar break cannot park a stale or ineligible page (${change})`,async t=>{
  const config=fixture();
  const rule={...config.rules[0],method:'break',minBreak:5,awayBasis:'left'};
  config.rules=[rule];
  const api=browserFixture([tab(1,yt,{audible:true}),tab(2,other)]);
  const {live,flush}=await setup(t,config,api);
  const token=await live.toolbarBreakToken();
  assert.equal(typeof token,'string');
  const replacement={...rule,id:'another-allowance'};
  switch (change) {
    case 'active tab changed':
      api.activate(2);
      break;
    case 'active tab closed':
      await api.tabs.remove(1);
      break;
    case 'same-address reload':
      api.change(1,{status:'complete'},true);
      break;
    case 'rule no longer recovers':
    case 'another rule still recovers': {
      const next={...config,rules:[{...rule,method:'fixed',period:1440}]};
      if (change==='another rule still recovers') next.rules.push(replacement);
      const {checkpoint}=convertCheckpoint(live.checkpoint(),next);
      await live.configure(next,{checkpoint});
      break;
    }
    case 'active tab changed during capture': {
      const send=api.tabs.sendMessage;
      t.mock.method(api.tabs,'sendMessage',async (id,message,...options)=>{
        if (id===1 && message.type==='website-pause-media') api.activate(2);
        return send(id,message,...options);
      });
      break;
    }
  }
  assert.equal(await live.takeToolbarBreak(token),false);
  assert.equal(api.tabsById.get(1)?.url,change==='active tab closed' ? undefined : yt);
  assert.equal(api.tabsById.get(2).url,other);
  await flush();
  if (change==='active tab closed' || change==='rule no longer recovers') assert.equal(await live.toolbarBreakToken(),null);
  if (change==='another rule still recovers') {
    const nextToken=await live.toolbarBreakToken();
    assert.equal(typeof nextToken,'string');
    assert.notEqual(nextToken,token);
  }
  if (change==='active tab changed during capture') assert.ok(api.messages.some(m=>
    m.id===1 && m.type==='website-release-media' && m.documentId===api.documentId(1)));
  else assert.ok(!api.messages.some(m=>m.type==='website-pause-media'));
});

test('visible countdowns, badge eligibility and authorized position changes are independent',async t=>{
  const config=fixture(); config.rules=config.rules.filter(r=>r.kind==='budget');
  const [short,daily]=config.rules;
  short.amount=5; short.timer={id:'short-display',visible:true,label:true,size:'3',anchor:'8',offsetX:'-10',offsetY:'-12',badge:false};
  daily.timer={id:'daily-display',visible:true,label:false,size:'1',anchor:'0',offsetX:'3',offsetY:'4'};
  const api=browserFixture([tab(1,yt),tab(2,'https://example.invalid')]);
  const moves=[];
  const {live}=await setup(t,config,api,{moveTimer:(...args)=>{moves.push(args); return true;}});
  const rows=api.messages.findLast(m=>m.id===1&&m.type==='website-timer').timers;
  assert.deepEqual(rows.map(r=>[r.id,r.secsLeft,r.size,r.anchor,r.showLabel]),[['website:short-display',300,'3','8',true],['website:daily-display',10800,'1','0',false]]);
  assert.equal(api.badge.get(1),'');
  const move={type:'website-timer-position',ruleId:short.id,anchor:'4',x:8,y:12};
  const request=async id=>{
    const {url}=api.tabsById.get(id);
    const sender={frameId:0,tab:api.tabsById.get(id),url};
    return Promise.all(api.runtime.onMessage.emit({...move,url,documentId:api.documentId(id)},sender)).then(v=>v[0]);
  };
  assert.deepEqual(await request(2),{saved:false});
  assert.deepEqual(await request(1),{saved:true});
  assert.deepEqual(moves,[[short.id,{anchor:'4',offsetX:'8',offsetY:'12'},1]]);
});

test('timer moves follow hash and SPA routes only for the current top-frame document',async t=>{
  const config=fixture();
  const rule=config.rules.find(r=>r.kind==='budget');
  rule.timer={visible:true};
  config.rules=[rule];
  const api=browserFixture([tab(1,yt)]);
  const moves=[];
  const {flush}=await setup(t,config,api,{moveTimer:(_id,position)=>{moves.push(position.offsetX);return true;}});
  const original=api.documentId(1);
  const request=(url,documentId,frameId=0,x=1)=>Promise.all(api.runtime.onMessage.emit({
    type:'website-timer-position',ruleId:rule.id,anchor:'4',x,y:12,url,documentId,
  },{frameId,url:yt,tab:structuredClone(api.tabsById.get(1))})).then(([reply])=>reply);
  const fragment=yt+'#chapter';
  api.tabsById.get(1).url=fragment;
  assert.deepEqual(await request(fragment,original),{saved:true},'the URL can change before Firefox reports it');
  api.webNavigation.onReferenceFragmentUpdated.emit({tabId:1,frameId:0,url:fragment});
  api.navigate(1,other,true);
  await flush();
  assert.deepEqual(await request(other,original,0,2),{saved:true},'sender.url still names the original route');
  assert.deepEqual(await request(other,original,3,3),{saved:false});
  api.change(1,{status:'complete'},true);
  assert.deepEqual(await request(other,original,0,4),{saved:false},'a replacement at the same URL cannot save the outgoing timer');
  assert.deepEqual(await request(other,api.documentId(1),0,5),{saved:true});
  assert.deepEqual(moves,['1','2','5']);
});

test('managed Classic and authored firm rules are evaluated together',async t=>{
  const config=fixture();
  config.rules=config.rules.filter(rule=>rule.kind==='budget');
  const options={numSets:'2',sites2:'youtube.com',setName2:'Managed block',times2:'0000-2400',days2:Array(7).fill(true),activeBlock2:true,closeTab2:false};
  const api=browserFixture([tab(1,yt,{audible:true})]);
  const {live,step}=await setup(t,config,api,{classic:{managedSets:[2],effectiveOptions:()=>options}});
  assert.equal(gate(api.tabsById.get(1).url).url,yt);
  const managed=Object.values(live.snapshot()).find(site=>site.legacySet===2);
  assert.equal(managed.state,'blocked');
  await step(60);
  assert.deepEqual(balances(live),[40,180]);
});

function redirectRules(routes) {
  const sites=routes.map(([url,redirectUrl],i)=>({
    id:`redirect-${i}`,name:`Redirect ${i}`,basis:'open',patterns:[new URL(url).hostname],blockAction:'redirect',redirectUrl,
  }));
  const rules=sites.map(({id,name},i)=>({id,name,kind:'block',enabled:true,members:[id],
    schedule:[dailyBand(routes[i][2] ?? '00:00','24:00')]}));
  return {sites,rules};
}

function trackRedirects(api,limit) {
  const destinations=[], update=api.tabs.update;
  api.tabs.update=async (id,patch)=>{
    if (patch.url?.startsWith('https://') && destinations.push(patch.url)>limit) throw Error('redirect did not stop');
    return update(id,patch);
  };
  return destinations;
}

// tabs.update accepts a load without replacing the top-level document.
// Firefox may report either the old URL or a provisional URL before commit.
function deferNavigation(api,urls,{interrupt=false}={}) {
  const requests=[], {update}=api.tabs, {getFrame}=api.webNavigation;
  let pending;
  api.tabs.update=async (id,patch)=>{
    if (!urls.includes(patch.url)) return update(id,patch);
    requests.push(patch.url);
    if (requests.length>3) throw Error('navigation did not settle');
    const old=structuredClone(api.tabsById.get(id));
    pending={id,from:old.url,to:patch.url};
    const start={tabId:id,frameId:0,url:patch.url};
    if (interrupt) {
      api.change(id,{status:'loading'},false);
      api.webNavigation.onErrorOccurred.emit({...start,url:old.url,error:'NS_BINDING_ABORTED'});
      api.change(id,{status:'complete'},false);
      api.webNavigation.onBeforeNavigate.emit(start);
    }
    api.webNavigation.onBeforeNavigate.emit(start);
    return old;
  };
  api.webNavigation.getFrame=details=>pending?.id===details.tabId
    ? Promise.resolve({url:pending.from,tabId:pending.id}) : getFrame(details);
  return {
    requests,
    announce(url=pending.to){api.change(pending.id,{url},false);},
    status(status){api.change(pending.id,{status},false);},
    commit(url=pending.to,qualifiers=[]){
      const {id}=pending;
      pending=null;
      api.change(id,{url,status:'loading'},true);
      api.webNavigation.onCommitted.emit({tabId:id,frameId:0,url,transitionQualifiers:qualifiers});
      api.change(id,{status:'complete'});
    },
    fragment(){
      const {id,to:url}=pending;
      pending=null;
      api.change(id,{url},false);
      api.webNavigation.onReferenceFragmentUpdated.emit({tabId:id,frameId:0,url});
    },
    fail(error){
      const {id,from,to}=pending;
      pending=null;
      api.change(id,{url:from},false);
      if (error) api.webNavigation.onErrorOccurred.emit({tabId:id,frameId:0,url:to,error});
      else api.change(id,{status:'complete'});
    },
  };
}

test('a slow redirect pauses the capped player before commit and preserves playback on fallback',async t=>{
  const destination='https://break.example/';
  const config=fixture();
  config.rules=[{...config.rules.find(rule=>rule.id==='yt-daily'),amount:1}];
  Object.assign(config.sites[0],{blockAction:'redirect',redirectUrl:destination});
  const media=[{kind:'video',index:0,seconds:37,playing:true,
    frame:[{index:1,url:'https://www.youtube.com/embed/one',id:'player',name:''}]}];
  const api=browserFixture([tab(1,yt,{audible:true,status:'complete',media})]);
  const load=deferNavigation(api,[destination]);
  const {live,step,flush}=await setup(t,config,api);
  const pauses=()=>api.messages.filter(m=>m.type==='website-pause-media' && m.url===yt);
  await step(59);
  assert.equal(pauses().length,0);
  await step(1);
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(pauses().length,1);
  // Firefox leaves its audible indicator set after the installed pause. A
  // rapid replay is enforced by the same receiver, not a new audio edge.
  api.change(1,{media:[{...media[0],playing:false}]});
  await step(1);
  assert.equal(api.tabsById.get(1).audible,true);
  assert.equal(pauses().length,1);
  load.fail('NS_ERROR_CONNECTION_REFUSED');
  await flush();
  assert.deepEqual(gate(api.tabsById.get(1).url).media,media);
  await live.configure({...config,rules:[]});
  await flush();
  assert.deepEqual(api.messages.filter(m=>m.type==='website-resume-media'),[
    {id:1,type:'website-resume-media',url:yt,media},
  ]);
  assert.deepEqual(load.requests,[destination]);
});

test('an outgoing document becomes playable when a stalled redirect no longer binds',async t=>{
  const source='https://source.example/article', destination='https://break.example/', next='https://allowed.example/';
  const config=redirectRules([[source,destination]]);
  config.rules[0].schedule=[dailyBand('00:00','14:11')];
  const api=browserFixture([tab(1,source,{status:'complete',media:[]})]);
  const outgoing=api.documentId(1);
  const load=deferNavigation(api,[destination]);
  const {flush,step}=await setup(t,config,api);
  load.status('loading');
  api.webNavigation.onBeforeNavigate.emit({tabId:1,frameId:0,url:next});
  api.change(1,{status:'loading'});
  await step(59);
  assert(!api.messages.some(m=>m.type==='website-release-media'));
  await step(1);
  assert.deepEqual(api.messages.filter(m=>m.type==='website-release-media'),[
    {id:1,type:'website-release-media',documentId:outgoing},
  ]);
  api.change(1,{url:next,status:'loading'},true);
  api.webNavigation.onCommitted.emit({tabId:1,frameId:0,url:next,transitionQualifiers:['from_address_bar']});
  await flush();
  assert(!api.messages.some(m=>m.type==='website-resume-media'));
});

test('a link from a redirect landing keeps accounting for the outgoing player until commit',async t=>{
  const source='https://source.example/article', link='https://slow.example/';
  const config=redirectRules([[source,yt]]), counted=fixture();
  config.sites.push(counted.sites[0]);
  config.rules.push(counted.rules.find(rule=>rule.id==='yt-daily'));
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  const {step,flush,live}=await setup(t,config,api);
  await flush();
  api.change(1,{audible:true});
  await step(60);
  const detail={tabId:1,frameId:0,url:link};
  api.webNavigation.onBeforeNavigate.emit(detail);
  api.change(1,{status:'loading'});
  await step(30);
  api.change(1,{audible:false});
  await step(90);
  api.webNavigation.onErrorOccurred.emit({...detail,error:'NS_BINDING_ABORTED'});
  api.change(1,{status:'complete'});
  await flush();
  assert.deepEqual(balances(live),[178.5]);
  assert.equal(api.tabsById.get(1).url,yt);
});

for (const order of ['abort first','start first','numeric abort']) test(`a replacement address wins over a stalled redirect (${order})`,async t=>{
  const source='https://source.example/article', destination='https://break.example/', next='https://allowed.example/';
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  const load=deferNavigation(api,[destination]);
  const {flush,step}=await setup(t,redirectRules([[source,destination]]),api);
  load.status('loading');
  await flush();
  const start=()=>api.webNavigation.onBeforeNavigate.emit({tabId:1,frameId:0,url:next});
  if (order==='start first') start();
  load.fail(order==='numeric abort'?'Error code 2152398850':'NS_BINDING_ABORTED');
  api.change(1,{status:'complete'});
  if (order!=='start first') start();
  api.change(1,{status:'loading'});
  await step(5);
  assert.equal(api.tabsById.get(1).url,source);
  assert.deepEqual(api.updates,[],'the fallback must not replace the slow user navigation');
  api.change(1,{url:next,status:'loading'},true);
  api.webNavigation.onCommitted.emit({tabId:1,frameId:0,url:next,transitionQualifiers:['from_address_bar']});
  await flush();
  assert.equal(api.tabsById.get(1).url,next);
  assert.deepEqual(load.requests,[destination]);
});

test('a hash redirect gates a loop on the same document and returns the original playback',async t=>{
  const source='https://source.example/article', destination=source+'#break';
  const config=redirectRules([[source,destination]]);
  config.rules[0].schedule=[dailyBand('00:00','14:11')];
  const media=[{kind:'video',index:0,seconds:37,playing:true}];
  const api=browserFixture([tab(1,source,{status:'loading',audible:true})]);
  const load=deferNavigation(api,[destination]);
  const {live,flush}=await setup(t,config,api);
  api.change(1,{audible:false});
  load.announce();
  api.webNavigation.onReferenceFragmentUpdated.emit({tabId:1,frameId:0,url:destination});
  await flush();
  assert.deepEqual(gate(api.tabsById.get(1).url).media,media);
  assert.equal(gate(api.tabsById.get(1).url).url,destination);
  assert.deepEqual(load.requests,[destination]);
  await live.configure({...config,rules:[]});
  load.commit(destination);
  await flush();
  assert.deepEqual(api.messages.filter(m=>m.type==='website-resume-media'),[
    {id:1,type:'website-resume-media',url:destination,media},
  ]);
});

test('a slow redirect from an already-open tab survives scans and only counts its destination after commit',async t=>{
  const source='https://source.example/article', destination='https://www.youtube.com/watch?v=break';
  const config=redirectRules([[source,destination,'14:11']]);
  const counted=fixture();
  config.sites.push({...counted.sites[0],basis:'open'});
  config.rules.push(counted.rules.find(rule=>rule.id==='yt-daily'));
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  const load=deferNavigation(api,[destination]);
  const {live,step}=await setup(t,config,api);
  await step(60);
  for (let i=0;i<5;i++) await step(1);
  assert.deepEqual(load.requests,[destination],'an old complete Tab.url cannot restart the request');
  load.announce();
  await step(5);
  assert.deepEqual(balances(live),[180],'a provisional Tabs URL is not an open destination');
  assert.deepEqual(load.requests,[destination]);
  load.commit();
  await step(60);
  assert.deepEqual(balances(live),[179]);
});

for (const commits of [false,true]) test(`a slow ordinary gate return never counts before ${commits?'commit':'an aborted load'}`,async t=>{
  const config=fixture();
  config.sites[0].basis='open';
  config.rules=[config.rules.find(rule=>rule.id==='yt-daily'),
    {id:'blocked-now',name:'Temporary block',kind:'block',enabled:true,members:['youtube'],schedule:[dailyBand('00:00','14:11')]}];
  const api=browserFixture([tab(1,yt,{status:'complete'})]);
  const load=deferNavigation(api,[yt]);
  const {live,step}=await setup(t,config,api);
  const blocked=api.tabsById.get(1).url;
  assert.equal(gate(blocked).url,yt);
  await step(60);
  for (let i=0;i<5;i++) await step(1);
  assert.equal(api.tabsById.get(1).url,blocked);
  load.status('loading');
  load.announce();
  await step(60);
  assert.deepEqual(load.requests,[yt]);
  assert.deepEqual(balances(live),[180],'the gate time never belongs to the article');
  if (commits) load.commit();
  else load.fail('NS_BINDING_ABORTED');
  await step(60);
  assert.equal(api.tabsById.get(1).url,commits?yt:blocked);
  assert.deepEqual(load.requests,[yt],'a canceled automatic return does not restart');
  assert.deepEqual(balances(live),[commits?179:180]);
});

for (const outcome of ['NS_BINDING_ABORTED','NS_ERROR_CONNECTION_REFUSED','204','no terminal event']) test(`a redirect ending in ${outcome} falls back without repeating the failed request`,async t=>{
  const source='https://source.example/article', destination='https://break.example/';
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  const load=deferNavigation(api,[destination]);
  const {flush,step}=await setup(t,redirectRules([[source,destination]]),api);
  if (outcome==='no terminal event') await step(60);
  else {
    load.status('loading');
    await flush();
    load.fail(outcome==='204'?null:outcome);
    await flush();
  }
  assert.equal(gate(api.tabsById.get(1).url).url,source);
  await step(3);
  await step(60);
  assert.deepEqual(load.requests,[destination]);
  api.navigate(1,source);
  await flush();
  assert.deepEqual(load.requests,[destination,destination],'a different visit may try the destination again');
});

for (const order of ['error first','commit first','error document only','replacement']) test(`a redirect's network error preserves its fallback (${order})`,async t=>{
  const source='https://source.example/article', destination='https://break.example/lb-custom';
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  api.webNavigation.onDOMContentLoaded=signal();
  const load=deferNavigation(api,[destination]);
  const {config}=migrateLegacy({numSets:'1',sites1:'source.example',times1:'0000-2400',days1:Array(7).fill(true),
    activeBlock1:true,blockURL1:destination},{source:'profile',now:now()});
  const {live,flush,step}=await setup(t,config,api);
  const detail={tabId:1,frameId:0,url:destination};
  const error=()=>api.webNavigation.onErrorOccurred.emit({...detail,error:'Error code 2152398861'});
  if (order==='error first' || order==='replacement') {
    error();
    load.status('loading');
    if (order==='error first') {
      api.webNavigation.onBeforeNavigate.emit(detail);
      load.announce('about:blank');
      load.status('complete');
    }
  }
  if (order==='replacement') {
    const replacement={...detail,url:'https://elsewhere.example/',transitionQualifiers:['from_address_bar']};
    api.webNavigation.onBeforeNavigate.emit(replacement);
    api.webNavigation.onCommitted.emit(detail); // Late location notification for the failed redirect.
    load.commit(replacement.url,replacement.transitionQualifiers);
    await flush();
    assert.equal(api.tabsById.get(1).url,replacement.url);
  } else {
    load.commit();
    if (order!=='error first') {
      await flush();
      assert.equal(api.tabsById.get(1).url,destination);
      assert.equal(await live.customBlockInfo(1,destination),null,'the location alone does not prove a custom page');
      if (order==='commit first') error();
      else api.webNavigation.onDOMContentLoaded.emit({...detail,url:'about:neterror?u='+encodeURIComponent(destination)});
    }
    await step(1);
    assert.equal(gate(api.tabsById.get(1).url).url,source);
  }
  assert.equal(await api.sessions.getTabValue(1,customBlockSessionKey),undefined);
  assert.deepEqual(load.requests,[destination]);
});

test('a process-switch abort after the new start does not replace a live redirect',async t=>{
  const source='https://source.example/article', destination='https://break.example/';
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  api.webNavigation.onDOMContentLoaded=signal();
  const load=deferNavigation(api,[destination]);
  const {step,flush}=await setup(t,redirectRules([[source,destination]]),api);
  const detail={tabId:1,frameId:0,url:destination};
  api.webNavigation.onBeforeNavigate.emit(detail);
  api.webNavigation.onErrorOccurred.emit({...detail,error:'Error code 2152398850'});
  load.status('loading');
  await step(3);
  assert.deepEqual(api.updates,[],'a process switch did not fail the destination');
  load.commit();
  api.webNavigation.onDOMContentLoaded.emit(detail);
  await flush();
  await step(3);
  assert.equal(api.tabsById.get(1).url,destination);
  assert.deepEqual(load.requests,[destination]);
});

for (const order of ['commit first','Tabs URL first','process switch','aborted endpoint']) test(`a server redirect preserves the loop guard (${order})`,async t=>{
  const source='https://source.example/article', endpoint='https://break.example/', landing='https://landing.example/';
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  const redirects=trackRedirects(api,4);
  const load=deferNavigation(api,[endpoint],{interrupt:order==='Tabs URL first'});
  const {flush,step}=await setup(t,redirectRules([[source,endpoint],[landing,source]]),api);
  if (order==='aborted endpoint') {
    load.status('loading');
    api.webNavigation.onErrorOccurred.emit({tabId:1,frameId:0,url:endpoint,error:'Error code 2152398850'});
  }
  if (order==='process switch' || order==='aborted endpoint')
    api.webNavigation.onBeforeNavigate.emit({tabId:1,frameId:0,url:landing});
  if (order!=='commit first') {
    load.announce(landing);
    await step(5);
    assert.deepEqual(redirects,[],'provisional restricted landing must not react yet');
    assert.deepEqual(load.requests,[endpoint]);
  }
  load.commit(landing,['server_redirect']);
  await flush();
  assert.equal(gate(api.tabsById.get(1).url).url,landing);
  assert.deepEqual(redirects,[]);
  await step(5);
  assert.deepEqual(load.requests,[endpoint]);
  api.navigate(1,source);
  await flush();
  assert.deepEqual(load.requests,[endpoint,endpoint],'a genuine visit starts a fresh guard');
});

test('Firefox gates a reciprocal redirect and a fresh navigation gets its own chain',async t=>{
  const source='https://source.example/article', breakPage='https://break.example/';
  const config=redirectRules([[source,breakPage],[breakPage,'https://SOURCE.example:443/article','14:11']]);
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  api.loadingNavigation=true;
  const redirects=trackRedirects(api,4);
  const {flush,step}=await setup(t,config,api);
  assert.equal(api.tabsById.get(1).url,breakPage);
  const commit={tabId:1,frameId:0,url:breakPage};
  api.webNavigation.onBeforeNavigate.emit(commit);
  api.webNavigation.onCommitted.emit(commit);
  api.change(1,{status:'complete'});
  await step(60);
  const fallback=api.tabsById.get(1).url;
  assert.equal(gate(fallback).url,breakPage);
  assert.deepEqual(redirects,[breakPage]);

  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  await step(1);
  assert.equal(api.tabsById.get(1).url,fallback,'polls keep the same gate');
  api.navigate(1,breakPage);
  await flush();
  api.webNavigation.onCommitted.emit({tabId:1,frameId:0,url:'https://SOURCE.example:443/article'});
  await flush();
  assert.equal(new URL(gate(api.tabsById.get(1).url).url).href,source);
  assert.deepEqual(redirects,[breakPage,'https://SOURCE.example:443/article']);
});

for (const [name,returnTo] of [['source','source'],['intermediate page','break'],['no earlier page',null]]) {
  test(`Firefox follows two distinct redirects before ${returnTo ? `gating a return to the ${name}` : 'letting the final page open'}`,async t=>{
    const source='https://source.example/article', breakPage='https://break.example/', last='https://third.example/';
    const routes=[[source,breakPage],[breakPage,last]];
    if (returnTo) routes.push([last,returnTo==='source' ? source : breakPage]);
    const api=browserFixture([tab(1,source)]);
    const redirects=trackRedirects(api,3);
    const {flush}=await setup(t,redirectRules(routes),api);
    await flush();
    assert.deepEqual(redirects,[breakPage,last]);
    const address=api.tabsById.get(1).url;
    if (returnTo) assert.equal(gate(address).url,last);
    else assert.equal(address,last);
  });
}

test('Firefox gates a repeated redirect by the same Advanced set without polling the redirects again',async t=>{
  const source='https://redirect.example/article', destination=`https://redirect.example/break?from=${source}`;
  const {config}=migrateLegacy({
    numSets:'1',sites1:'redirect.example',days1:Array(7).fill(true),times1:'0000-2400',
    activeBlock1:true,blockURL1:'https://redirect.example/break?from=$U',reloadSecs1:'5',
  },{source:'profile',now:now()});
  const api=browserFixture([tab(1,source)]);
  const redirects=trackRedirects(api,2);
  const {live,flush,step}=await setup(t,config,api);
  await flush();
  const fallback=api.tabsById.get(1).url;
  assert.equal(gate(fallback).url,destination);
  await step(6);
  const info=await api.gateAction(1,'status');
  assert.equal(info.state,'blocked');
  assert.equal(info.reloadSeconds,0);
  assert.equal(api.tabsById.get(1).url,fallback);
  assert.deepEqual(redirects,[destination]);

  await live.configure(structuredClone(config));
  await flush();
  assert.equal(api.tabsById.get(1).url,fallback,'an unchanged redirect policy retains the guard');
  const corrected='https://safe.example/';
  const next=structuredClone(config);
  next.legacy.options.blockURL1=corrected;
  await live.configure(next);
  await flush();
  assert.equal(api.tabsById.get(1).url,corrected);
  assert.deepEqual(redirects,[destination,corrected]);
});

test('a custom-page retry starts its full grace at commit',async t=>{
  const source='https://source.example/article', destination='https://break.example/lb-custom';
  const {config}=migrateLegacy({numSets:'1',sites1:'source.example',times1:'0000-2400',days1:Array(7).fill(true),
    waitSecs1:'10',activeBlock1:true,blockURL1:destination,reloadSecs1:'5'},{source:'profile',now:now()});
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  const load=deferNavigation(api,[source]);
  const {live,step,flush}=await setup(t,config,api);
  await step(10);
  assert.equal(api.tabsById.get(1).url,destination);
  await step(5);
  assert.equal(await live.retryCustomBlock(1,destination),true);
  await step(12);
  assert.equal(api.tabsById.get(1).url,destination);
  assert.deepEqual(load.requests,[source]);
  load.commit();
  await flush();
  await step(9);
  assert.equal(api.tabsById.get(1).url,source);
  await step(1);
  assert.equal(api.tabsById.get(1).url,destination);
});

test('custom-page retry rechecks the article before returning to Reader View',async t=>{
  const source='https://source.example/article', destination='https://break.example/lb-custom';
  const reader='about:reader?url='+encodeURIComponent(source);
  const {config}=migrateLegacy({numSets:'1',sites1:'source.example',times1:'0000-1411',days1:Array(7).fill(true),
    activeBlock1:true,blockURL1:destination,reloadSecs1:'5'},{source:'profile',now:now()});
  const api=browserFixture([tab(1,reader,{status:'complete',title:'A readable article'})]);
  const load=deferNavigation(api,[source]);
  const {live,step,flush}=await setup(t,config,api);
  await flush();
  assert.equal(api.tabsById.get(1).url,destination);
  await step(5);
  assert.equal(await live.retryCustomBlock(1,destination),true);
  load.commit();
  await flush();
  assert.equal(api.tabsById.get(1).url,destination,'the first retry does not bypass the current restriction');
  await step(55);
  assert.equal(await live.retryCustomBlock(1,destination),true);
  load.commit();
  await flush();
  assert.equal(api.tabsById.get(1).url,source,'Firefox loads the article, not its privileged Reader address');
  api.change(1,{isArticle:true});
  await flush();
  assert.equal(api.tabsById.get(1).url,reader);
  assert.deepEqual(load.requests,[source,source]);
});

for (const outcome of ['Escape','204','commit','replacement']) test(`a due custom-page retry waits for a link ending in ${outcome}`,async t=>{
  const source='https://source.example/article', destination='https://break.example/lb-custom', link='https://elsewhere.example/';
  const {config}=migrateLegacy({numSets:'1',sites1:'source.example',times1:'0000-2400',days1:Array(7).fill(true),
    activeBlock1:true,blockURL1:destination,reloadSecs1:'5'},{source:'profile',now:now()});
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  const retry=deferNavigation(api,[source]);
  const {live,step,flush}=await setup(t,config,api);
  await flush();
  const proof=await api.sessions.getTabValue(1,customBlockSessionKey);
  assert.equal(proof?.target,source);
  await step(2);
  const detail={tabId:1,frameId:0,url:link};
  api.webNavigation.onBeforeNavigate.emit(detail);
  api.change(1,{status:'loading'});
  await step(3);
  assert.deepEqual(await api.sessions.getTabValue(1,customBlockSessionKey),proof,'starting a link is not leaving the custom document');
  assert.equal(await live.retryCustomBlock(1,destination),false,'the one callback is due but cannot take over the link');
  await step(1);
  assert.deepEqual(retry.requests,[]);
  if (outcome==='Escape' || outcome==='replacement')
    api.webNavigation.onErrorOccurred.emit({...detail,error:'NS_BINDING_ABORTED'});
  if (outcome==='replacement') {
    detail.url='https://replacement.example/';
    api.webNavigation.onBeforeNavigate.emit({...detail});
    api.change(1,{status:'loading'});
    await flush();
    assert.deepEqual(retry.requests,[],'the older link abort must not displace the new request');
  }
  const leavesPage=outcome==='commit' || outcome==='replacement';
  if (leavesPage) {
    api.change(1,{url:detail.url,status:'loading'},true);
    api.webNavigation.onCommitted.emit(detail);
  }
  api.change(1,{status:'complete'});
  await flush();
  if (leavesPage) {
    assert.equal(api.tabsById.get(1).url,detail.url);
    assert.equal(await api.sessions.getTabValue(1,customBlockSessionKey),undefined);
    api.navigate(1,destination);
    await flush();
    assert.equal(await live.retryCustomBlock(1,destination),false,'returning directly does not recover old proof');
    assert.deepEqual(retry.requests,[]);
  } else {
    assert.deepEqual(retry.requests,[source],'cancellation replays the original callback without another page message');
    assert.deepEqual(await api.sessions.getTabValue(1,customBlockSessionKey),proof);
    assert.equal((await live.customBlockInfo(1,destination)).blockedURL,source);
    retry.commit();
    await flush();
    assert.equal(api.tabsById.get(1).url,destination,'the retry still observes the restriction');
    assert.equal((await live.customBlockInfo(1,destination)).reloadSecs,5);
    assert.deepEqual(retry.requests,[source]);
  }
});

for (const replacement of [false,true]) test(`a suspended custom retry ${replacement?'never follows a replacement':'survives cancellation'}`,async t=>{
  const source='https://source.example/article', destination='https://break.example/lb-custom', link='https://elsewhere.example/';
  const {config}=migrateLegacy({numSets:'1',sites1:'source.example',times1:'0000-2400',days1:Array(7).fill(true),
    activeBlock1:true,blockURL1:destination,reloadSecs1:'5',processTabsSecs:'90',saveSecs:'90'},{source:'profile',now:now()});
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  const retry=deferNavigation(api,[source]);
  const first=await setup(t,config,api);
  await first.flush();
  const id='frame-'+api.documentId(1), detail={tabId:1,frameId:0,url:link};
  await first.step(2);
  api.webNavigation.onBeforeNavigate.emit(detail);
  api.change(1,{status:'loading'});
  await first.step(3);
  assert.equal(await first.live.retryCustomBlock(1,destination,id),false);
  await first.live.stop();
  if (replacement) api.change(1,{url:destination,status:'complete'},true);
  const second=await setup(t,config,api,{start:first.clock()+30_000,checkpoint:first.live.checkpoint()});
  await second.flush();
  assert.deepEqual(retry.requests,[],'discovery alone cannot take over a pending link or a different document');
  if (!replacement) {
    api.webNavigation.onErrorOccurred.emit({...detail,error:'NS_BINDING_ABORTED'});
    api.change(1,{status:'complete'});
    await second.flush();
    assert.deepEqual(retry.requests,[source],'no second message from the paused receiver is needed');
  } else {
    assert.equal(await second.live.retryCustomBlock(1,destination,id),false,'the old document ID cannot act on the replacement');
    assert.equal(await second.live.customBlockInfo(1,destination,'frame-'+api.documentId(1)),null,'the replacement cannot inherit the old target');
    assert.deepEqual(retry.requests,[]);
  }
});

for (const discard of [false,true]) test(`cold commit ${discard?'keeps a discarded custom return':'retires a typed custom destination'}`,async t=>{
  const source='https://source.example/article', destination='https://break.example/lb-custom';
  const {config}=migrateLegacy({numSets:'1',sites1:'source.example',times1:'0000-2400',days1:Array(7).fill(true),
    activeBlock1:true,blockURL1:destination,reloadSecs1:'5'},{source:'profile',now:now()});
  const api=browserFixture([tab(1,'about:blank'),tab(2,source,{status:'complete'})]);
  const first=await setup(t,config,api);
  await first.flush();
  await first.step(2);
  if (discard) {
    api.change(2,{discarded:true,status:'unloaded'});
    await first.flush();
  }
  await first.live.stop();
  const final={tabId:2,frameId:0,url:destination,transitionQualifiers:[discard?'forward_back':'from_address_bar']};
  api.change(2,{url:destination,discarded:false,status:'complete'},true);
  const second=await prepare(t,config,api,{start:first.clock(),checkpoint:first.live.checkpoint()});
  await second.live.start(listeners=>{
    const commit=new Map(listeners).get(api.webNavigation.onCommitted);
    if (discard) commit({...final,transitionQualifiers:[]});
    commit(final);
  });
  const info=await second.live.customBlockInfo(2,destination);
  if (discard) {
    assert.equal(info.blockedURL,source);
    assert.equal(info.reloadSecs,3,'the restore retains the original deadline');
  } else {
    assert.equal(info,null,'a cold same-URL visit has no prior target');
    assert.equal(await api.sessions.getTabValue(2,customBlockSessionKey),undefined);
    await second.step(5);
    assert.equal(await second.live.retryCustomBlock(2,destination),false);
    assert.equal(api.tabsById.get(2).url,destination);
  }
});

test('a fragment-only custom redirect initializes its existing receiver and retries in place',async t=>{
  const source='https://break.example/lb-custom', destination=source+'#break';
  const {config}=migrateLegacy({numSets:'1',regexpBlock1:'^https://break[.]example/lb-custom$',ignoreHash1:false,
    times1:'1411-1412',days1:Array(7).fill(true),activeBlock1:true,blockURL1:destination,reloadSecs1:'5',
    customMsg1:'Take a break'},{source:'profile',now:now()});
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  const load=deferNavigation(api,[source,destination]);
  const {live,step,flush}=await setup(t,config,api);
  const id='frame-'+api.documentId(1), receiver=signal();
  const label={innerText:''}, section={style:{}};
  const location={protocol:'https:',get href(){return api.tabsById.get(1).url;}};
  let reply, timer;
  runInNewContext(readFileSync(new URL('../blocked.js',import.meta.url),'utf8'),{
    document:{location,getElementById:key=>({lbCustomMsg:label,lbCustomMsgDiv:section})[key]},
    window:{clearTimeout(){timer=undefined;},setTimeout(fn,delay){timer={fn,delay};}},
    browser:{runtime:{onMessage:receiver,sendMessage:({type})=>reply=type==='custom-block-info'
      ? live.customBlockInfo(1,source,id) : live.retryCustomBlock(1,source,id)}},
  });
  await reply;
  assert.equal(label.innerText,'');
  assert.equal(timer,undefined);
  const send=api.tabs.sendMessage;
  api.tabs.sendMessage=(id,message,options)=>{
    if (id===1 && options.frameId===0 && message.type==='custom-block-refresh') receiver.emit(message);
    return send(id,message,options);
  };
  await step(116);
  assert.deepEqual(load.requests,[destination]);
  load.fragment();
  await flush();
  await reply;
  assert.equal(label.innerText,'Take a break');
  assert.equal(timer?.delay,5000);
  assert.equal(await live.customBlockInfo(1,source,'other document'),null);
  // The same document is allowed again at the retry deadline.
  await step(5);
  await timer.fn();
  assert.equal(await reply,true);
  load.fragment();
  await flush();
  assert.equal(api.tabsById.get(1).url,source);
  assert.equal('frame-'+api.documentId(1),id);
  assert.deepEqual(load.requests,[destination,source]);
  assert.equal(await api.sessions.getTabValue(1,customBlockSessionKey),undefined);
});

test('a settings save outside the redirect policy keeps a custom page and its original retry deadline',async t=>{
  const source='https://source.example/article', destination='https://break.example/lb-custom';
  const {config}=migrateLegacy({numSets:'2',sites1:'source.example',times1:'0000-2400',days1:Array(7).fill(true),
    activeBlock1:true,blockURL1:destination,reloadSecs1:'5',customMsg1:'Take a break',
    sites2:'elsewhere.example',setName2:'Another website'},{source:'profile',now:now()});
  const api=browserFixture([tab(1,source,{status:'complete'})]);
  const retry=deferNavigation(api,[source]);
  const {live,step,flush}=await setup(t,config,api);
  await flush();
  assert.equal(api.tabsById.get(1).url,destination);
  const proof=await api.sessions.getTabValue(1,customBlockSessionKey);
  await step(2);
  const edited=structuredClone(config);
  Object.assign(edited.legacy.options,{setName2:'Renamed website',theme:'dark',timerOffsetX1:'25'});
  await live.configure(edited);
  assert.deepEqual(await api.sessions.getTabValue(1,customBlockSessionKey),proof);
  const info=await live.customBlockInfo(1,destination);
  assert.equal(info.blockedURL,source);
  assert.equal(info.customMsg,'Take a break');
  assert.equal(info.reloadSecs,3);
  await step(2);
  assert.equal(await live.retryCustomBlock(1,destination),false);
  assert.deepEqual(retry.requests,[]);
  await step(1);
  assert.equal(await live.retryCustomBlock(1,destination),true);
  assert.deepEqual(retry.requests,[source]);
  retry.commit();
  await flush();
  assert.equal(api.tabsById.get(1).url,destination);
});

for (const restart of [false,true]) test(`a discarded custom page keeps its target and retry on restore${restart?' after startup':''}`,async t=>{
  const source='https://source.example/article', destination='https://break.example/lb-custom';
  const {config}=migrateLegacy({numSets:'1',sites1:'source.example',times1:'0000-2400',days1:Array(7).fill(true),
    activeBlock1:true,blockURL1:destination,reloadSecs1:'5',customMsg1:'Take a break'},{source:'profile',now:now()});
  const api=browserFixture([tab(1,'about:blank'),tab(2,source,{status:'complete',discarded:false})]);
  let active=await setup(t,config,api);
  await active.flush();
  assert.equal(api.tabsById.get(2).url,destination);
  const proof=await api.sessions.getTabValue(2,customBlockSessionKey);
  await active.step(2);
  if (restart) await active.live.stop();
  api.change(2,{discarded:true,status:'unloaded'});
  if (restart) active=await setup(t,config,api,{start:active.clock(),checkpoint:active.live.checkpoint()});
  await active.flush();
  assert.equal((await active.live.customBlockInfo(2,destination)).reloadSecs,3);
  api.tabsById.get(2).discarded=false;
  api.activate(2);
  const restored={tabId:2,frameId:0,url:destination,transitionType:'reload'};
  api.webNavigation.onBeforeNavigate.emit(restored);
  api.change(2,{status:'loading'},true);
  api.webNavigation.onCommitted.emit(restored);
  api.change(2,{status:'complete'});
  await active.flush();
  assert.deepEqual(await api.sessions.getTabValue(2,customBlockSessionKey),proof);
  const info=await active.live.customBlockInfo(2,destination);
  assert.equal(info.blockedURL,source);
  assert.equal(info.customMsg,'Take a break');
  assert.equal(info.reloadSecs,3);
  await active.step(3);
  const retry=deferNavigation(api,[source]);
  assert.equal(await active.live.retryCustomBlock(2,destination),true);
  assert.deepEqual(retry.requests,[source]);
  retry.commit();
  await active.flush();
  assert.equal(api.tabsById.get(2).url,destination);
  api.navigate(2,destination);
  await active.flush();
  assert.equal(await active.live.customBlockInfo(2,destination),null,'a separate visit to the same address does not inherit proof');
  assert.equal(await api.sessions.getTabValue(2,customBlockSessionKey),undefined);
});

test('advanced custom filter, history and redirects retain their selected effects',async t=>{
  const filterTarget='https://filter.example/';
  const redirectTarget='https://redirect.example/path#section';
  const migrated=migrateLegacy({
    numSets:'2',days1:Array(7).fill(true),days2:Array(7).fill(true),times1:'0000-2400',times2:'0000-2400',
    activeBlock1:true,activeBlock2:true,sites1:'filter.example',applyFilter1:true,filterName1:'custom',filterCustom1:'contrast(150%)',filterMute1:true,
    sites2:'redirect.example ~Special',titleOnly2:true,blockURL2:'https://elsewhere.example/lb-custom?set=$S&keyword=$K&target=$U',addHistory2:true,
    reloadSecs2:'5',customMsg2:'Custom redirect message',
  },{source:'profile',now:now()});
  const destination=`https://elsewhere.example/lb-custom?set=2&keyword=Special&target=${redirectTarget}`;
  const api=browserFixture([tab(1,filterTarget),tab(2,redirectTarget,{status:'complete',title:'Special report'}),tab(3,destination)]);
  const first=await setup(t,migrated.config,api);
  assert.equal(api.tabsById.get(1).url,filterTarget);
  assert.equal(api.tabsById.get(1).mutedInfo.muted,true);
  assert.deepEqual(api.messages.find(message=>message.id===1&&message.type==='website-filter'),{id:1,type:'website-filter',filter:'custom',custom:'contrast(150%)'});
  assert.equal(api.tabsById.get(2).url,destination);
  assert.deepEqual(api.historyAdded,[redirectTarget]);
  const info=await first.live.customBlockInfo(2,destination);
  assert.equal(info.blockedURL,redirectTarget);
  assert.equal(info.blockedSet,2);
  assert.equal(info.keywordMatch,'Special');
  assert.equal(info.customMsg,'Custom redirect message');
  assert.equal(info.reloadSecs,5);
  assert.equal(await first.live.customBlockInfo(3,destination),null,'visiting a custom page directly cannot claim an original target');
  await first.step(2);
  await first.live.stop();
  const {live,step,flush}=await setup(t,migrated.config,api,{start:first.clock(),checkpoint:first.live.checkpoint()});
  assert.deepEqual(await live.customBlockInfo(2,destination),{...info,reloadSecs:3});
  assert.equal(await live.customBlockInfo(3,destination),null,'restart must not reconstruct proof from a directly visited URL');
  assert.equal(await live.retryCustomBlock(3,destination),false);
  assert.equal(await live.retryCustomBlock(2,destination),false,'the configured retry deadline has not passed');
  await step(3);
  assert.equal(await live.retryCustomBlock(2,destination),true);
  await flush();
  assert.equal(api.tabsById.get(2).url,destination,'retry is a real new restriction check, not admission');
  await step(5);
  assert.equal(await live.retryCustomBlock(2,destination),true);
  await flush();
  assert.equal(api.tabsById.get(2).url,destination,'retry in the same live session starts a new redirect chain');
  await live.configure({...migrated.config,legacy:{...migrated.config.legacy,options:{...migrated.config.legacy.options,customMsg2:'Changed settings'}}});
  assert.equal(await live.customBlockInfo(2,destination),null,'a configuration edit retires the old redirect proof');
  api.navigate(2,redirectTarget);
  await flush();
  assert.equal((await live.customBlockInfo(2,destination)).customMsg,'Changed settings');
  api.navigate(2,'https://outside.invalid/');
  await flush();
  assert.equal(await live.customBlockInfo(2,destination),null);
  api.navigate(2,destination);
  await flush();
  assert.equal(await live.customBlockInfo(2,destination),null,'a new direct visit in the same tab has no redirect proof');
});

for (const invalid of [null,'selector','redirect template','destination','privacy']) test(`custom block migration validates an old proof (${invalid ? 'mismatched '+invalid : 'unchanged settings'})`,async t=>{
  const target='https://redirect.example/report';
  const template='https://elsewhere.example/lb-custom?keyword=$K';
  const {config}=migrateLegacy({
    numSets:'1',sites1:'redirect.example ~RedirectMarker',titleOnly1:true,showKeyword1:false,incogMode1:'2',
    days1:Array(7).fill(true),times1:'0000-2400',activeBlock1:true,blockURL1:template,reloadSecs1:'5',
    customMsg1:'Custom redirect message',
  },{source:'profile',now:now()});
  const site=compileInstalledRules(config).sites.find(site=>site.classicPolicy?.set===1);
  const redirectKey=fullPolicyRedirectKey(site.classicPolicy);
  const keyword='RedirectMarker';
  const destination=template.replace('$K',invalid==='destination' ? 'DifferentMarker' : keyword);
  const old={destination,target,siteId:site.id,redirectKey,keyword,createdAt:now()-2000};
  const api=browserFixture([tab(1,destination,{status:'complete',title:keyword,incognito:invalid!=='privacy'})]);
  await api.sessions.setTabValue(1,customBlockSessionKey,old);
  if (invalid==='selector') config.legacy.options.regexpKeyword1='ReplacementMarker';
  if (invalid==='redirect template') config.legacy.options.blockURL1='https://different.example/lb-custom?keyword=$K';

  const {live,step}=await setup(t,config,api);
  const info=await live.customBlockInfo(1,destination);
  const saved=await api.sessions.getTabValue(1,customBlockSessionKey);
  if (invalid) {
    assert.equal(info,null);
    assert.equal(saved,undefined);
    assert.equal(await live.retryCustomBlock(1,destination),false);
  } else {
    assert.equal(info.blockedURL,target);
    assert.equal(info.customMsg,'Custom redirect message');
    assert.equal(info.keywordMatch,null);
    assert.equal(info.reloadSecs,3);
    assert.notEqual(saved.redirectKey,redirectKey);
    assert.deepEqual(saved,{...old,redirectKey:saved.redirectKey});
    await step(2);
    assert.equal(await live.retryCustomBlock(1,destination),false);
    await step(1);
    assert.equal(await live.retryCustomBlock(1,destination),true);
    assert.ok(api.updates.some(update=>update.id===1 && update.url===target));
  }
});

test('Classic rules also restrict the underlying URL of Firefox source-view tabs',async t=>{
  const target='view-source:https://source.example/article';
  const advanced='view-source:https://advanced.example/article';
  const migrated=migrateLegacy({
    numSets:'2',days1:Array(7).fill(true),days2:Array(7).fill(true),times1:'0000-2400',times2:'0000-2400',
    activeBlock1:true,sites1:'source.example',activeBlock2:true,sites2:'advanced.example',customMsg2:'Advanced restriction',
  },{source:'profile',now:now()});
  const api=browserFixture([tab(1,target),tab(2,'view-source:https://outside.invalid/'),tab(3,advanced)]);
  await setup(t,migrated.config,api);
  assert.equal(gate(api.tabsById.get(1).url).url,target);
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  assert.equal(gate(api.tabsById.get(3).url).url,advanced);
  assert.equal((await api.gateAction(3,'status')).customMessage,'Advanced restriction');
  assert.equal(api.tabsById.get(2).url,'view-source:https://outside.invalid/');
});

for (const showKeyword of [true,false]) test(`an Advanced delay shows only the selected set's keyword (${showKeyword ? 'shown' : 'hidden'})`,async t=>{
  const target='https://delay.example/';
  const customStyle='#lbDelayingPage h1 { font-size: 3rem; }';
  const {config}=migrateLegacy({
    numSets:'2',customStyle,
    days1:Array(7).fill(true),days2:Array(7).fill(true),times1:'0000-2400',times2:'0000-2400',
    activeBlock1:true,activeBlock2:true,sites1:'delay.example ~Firstmarker',sites2:'delay.example ~Secondmarker',
    titleOnly1:true,titleOnly2:true,showKeyword1:showKeyword,showKeyword2:true,
    blockURL1:'delayed.html?$S&$U',blockURL2:'delayed.html?$S&$U',delaySecs1:'3',delaySecs2:'8',
    delayCancel1:true,delayAutoLoad1:false,
  },{source:'profile',now:now()});
  const api=browserFixture([tab(1,'https://outside.invalid/'),
    tab(2,target,{status:'complete',title:'Private title: Secondmarker and Firstmarker',text:'Private body'})]);
  const first=await setup(t,config,api);
  const check=async state=>{
    const info=await api.gateAction(2,'status');
    if (state) assert.equal(info.state,state);
    assert.equal(info.keyword,showKeyword ? 'Firstmarker' : null);
    assert.equal(info.customStyle,customStyle);
  };
  await check('click');
  api.activate(2);
  await first.flush();
  await check('waiting');
  await first.step(3);
  await check('continue');
  const address=api.tabsById.get(2).url;
  const checkpoint=first.live.checkpoint(), start=first.clock();
  const session=()=>JSON.stringify(api.sessionValues.get(2).get(gateSessionKey));
  assert.equal(session().includes('Firstmarker'),showKeyword);
  for (const secret of ['Private title','Private body',target]) assert.equal(session().includes(secret),false);
  assert.doesNotMatch(decodeURIComponent(address),/Private title|Private body|Firstmarker|Secondmarker/);
  await first.live.stop();
  const restarted=await setup(t,config,api,{start,checkpoint});
  assert.equal(api.tabsById.get(2).url,address);
  await check();
  await restarted.live.stop();
  Object.assign(api.tabsById.get(2),{url:'about:blank',status:'loading',title:'New Tab',text:''});
  const restored=await setup(t,config,api,{start,checkpoint});
  api.change(2,{url:address,status:'complete'});
  await restored.flush();
  assert.equal(api.tabsById.get(2).url,address);
  await check();
  const edited=structuredClone(config);
  edited.legacy.options.sites1='delay.example ~Changedmarker';
  delete edited.legacy.options.keywordRE1;
  await restored.live.configure(edited);
  assert.equal(api.tabsById.get(2).url,address,'the second matching set still gates the same visit');
  assert.equal((await api.gateAction(2,'status')).keyword,'Secondmarker');
  assert.equal(session().includes('Firstmarker'),false);
});

for (const previousPolicy of [false,true])
for (const change of ['none','appearance','destination','selector','privacy'])
test(`a hidden keyword binds to its custom redirect (${previousPolicy?'old full-policy proof, ':''}${change} edit)`,async t=>{
  const target='https://delay.example/';
  const redirect='https://redirect.example/lb-custom?keyword=$K';
  const unrelated='https://different.example/lb-custom?keyword=$K', fallback='https://unused.example/';
  const {config}=migrateLegacy({
    numSets:'3',sites1:'delay.example',regexpBlock1:'^https://delay\\.example/',
    sites2:'delay.example ~RedirectMarker',titleOnly2:true,showKeyword2:false,blockURL2:redirect,
    sites3:'delay.example ~OtherMarker',titleOnly3:true,showKeyword3:false,blockURL3:fallback,
    activeBlock1:true,activeBlock2:true,activeBlock3:true,
    days1:Array(7).fill(true),days2:Array(7).fill(true),days3:Array(7).fill(true),
    times1:'0000-1411',times2:'0000-2400',times3:'0000-2400',
  },{source:'profile',now:now()});
  const api=browserFixture([tab(1,target,{status:'complete',title:'Private title with RedirectMarker and OtherMarker'})]);
  const first=await setup(t,config,api);
  const address=api.tabsById.get(1).url;
  assert.equal(gate(address).url,target);
  assert.equal((await api.gateAction(1,'status')).keyword,null);
  const proof=()=>api.sessionValues.get(1).get(gateSessionKey);
  assert.match(JSON.stringify(proof()),/RedirectMarker/);
  assert.doesNotMatch(JSON.stringify(proof()),/Private title|OtherMarker/);
  assert.doesNotMatch(decodeURIComponent(address),/RedirectMarker|OtherMarker/);
  await first.live.stop();
  const edited=structuredClone(config), options=edited.legacy.options;
  if (change === 'appearance') Object.assign(options,{theme:'dark',customStyle:'body { color: blue; }',customMsg2:'New message'});
  if (change === 'destination') options.blockURL2=unrelated;
  if (change === 'selector') options.regexpKeyword2='ReplacementMarker';
  if (change === 'privacy') options.incogMode2='2';
  const destinationEntry=proof().matches.find(entry=>entry[6]==='RedirectMarker');
  const redirectKey=destinationEntry[5];
  if (previousPolicy) {
    const site=compileInstalledRules(config).sites.find(site=>site.id===destinationEntry[0]);
    destinationEntry[5]=fullPolicyRedirectKey(site.classicPolicy);
  }
  const restarted=await setup(t,previousPolicy ? edited : config,api,{start:first.clock(),checkpoint:first.live.checkpoint()});
  assert.equal(api.tabsById.get(1).url,address);
  assert.equal((await api.gateAction(1,'status')).keyword,null);
  if (!previousPolicy && change!=='none') await restarted.live.configure(edited);
  const stays = change === 'none' || change === 'appearance' && !previousPolicy;
  assert.equal(JSON.stringify(proof()).includes('RedirectMarker'),stays);
  if (previousPolicy && stays) assert.equal(proof().matches.find(entry=>entry[0]===destinationEntry[0])[5],redirectKey);
  await restarted.step(60);
  const destination=change==='selector' || change==='privacy' ? fallback
    : (change==='destination' ? unrelated : redirect).replace('$K',stays ? 'RedirectMarker' : '');
  assert.equal(api.tabsById.get(1).url,destination);
  const info=await restarted.live.customBlockInfo(1,destination);
  assert.equal(info.blockedSet,destination === fallback ? 3 : 2);
  assert.equal(info.keywordMatch,null);
});

test('a normal tab gate does not store private-only keyword redirect or display evidence',async t=>{
  const {config}=migrateLegacy({
    numSets:'3',sites1:'youtube.com',sites2:'youtube.com ~PrivateRedirectMarker',sites3:'youtube.com ~PrivateDisplayMarker',
    incogMode2:'2',incogMode3:'2',blockURL2:'https://redirect.example/lb-custom?keyword=$K',showKeyword3:true,
    activeBlock1:true,activeBlock2:true,activeBlock3:true,
    days1:Array(7).fill(true),days2:Array(7).fill(true),days3:Array(7).fill(true),
    times1:'0000-2400',times2:'0000-2400',times3:'0000-2400',
  },{now:now()});
  const document={status:'complete',text:'Sensitive text: PrivateRedirectMarker and PrivateDisplayMarker'};
  const api=browserFixture([tab(1,yt,document),tab(2,yt,{...document,incognito:true,windowId:2,active:true})]);
  await setup(t,config,api);
  assert.equal(gate(api.tabsById.get(1).url).url,yt);
  assert.equal(gate(api.tabsById.get(2).url).url,yt);
  const proof=id=>JSON.stringify(api.sessionValues.get(id).get(gateSessionKey)) ?? '';
  assert.doesNotMatch(proof(1),/PrivateRedirectMarker|PrivateDisplayMarker/);
  assert.match(proof(2),/PrivateRedirectMarker/);
  assert.match(proof(2),/PrivateDisplayMarker/);
  assert.equal(api.messages.some(message=>message.id===1 && message.type==='website-page-info' && message.text),false);
  assert.equal(api.messages.some(message=>message.id===2 && message.type==='website-page-info' && message.text),true);
});

test('Classic password admission is an extension gate action for that set only',async t=>{
  const target='https://password.example/';
  const second='https://second.example/';
  const customStyle='#lbPasswordPage body { color: navy; }';
  const migrated=migrateLegacy({
    numSets:'2',customStyle,days1:Array(7).fill(true),days2:Array(7).fill(true),times1:'0000-2400',times2:'0000-2400',
    activeBlock1:true,activeBlock2:true,sites1:'password.example',sites2:'second.example',
    blockURL1:'password.html?$S&$U',passwordRequire1:'3',passwordSetSpec1:'first secret',customMsg1:'First set message',
    blockURL2:'password.html?$S&$U',passwordRequire2:'3',passwordSetSpec2:'second secret',
  },{source:'profile',now:now()});
  const api=browserFixture([tab(1,target),tab(2,second),tab(3,'https://outside.invalid/')]);
  const {live}=await setup(t,migrated.config,api);
  const originalGate=api.tabsById.get(1).url;
  const initial=await api.gateAction(1,'status');
  assert.equal(initial.customMessage,'First set message');
  assert.equal(initial.customStyle,customStyle);
  assert.equal(await api.gateAction(1,'status',{},3),null,'matched or unrelated websites do not receive the stylesheet');
  await live.configure({...migrated.config,legacy:{...migrated.config.legacy,options:{...migrated.config.legacy.options,customStyle:''}}});
  assert.equal(api.tabsById.get(1).url,originalGate);
  assert.equal((await api.gateAction(1,'status')).customStyle,'');
  assert.equal(await api.gateAction(1,'password',{password:'first secret'},3),null);
  assert.equal((await api.gateAction(1,'password',{password:'second secret'})).notice,'PasswordRejected');
  await api.gateAction(1,'password',{password:'first secret'});
  assert.equal(api.tabsById.get(1).url,target);
  assert.equal(gate(api.tabsById.get(2).url).url,second);
});

test('a shared allowance stops both websites while individual limits still have time',async t=>{
  const config=sampleConfig();
  config.protection.enabled=false;
  config.sites=config.sites.filter(site=>['youtube','reddit'].includes(site.id));
  config.rules=config.rules.filter(rule=>['yt-short','reddit-short','entertainment'].includes(rule.id));
  const pool=config.rules.find(rule=>rule.id==='entertainment');
  pool.members=['youtube','reddit']; pool.amount=1;
  const api=browserFixture([tab(1,yt,{audible:true,active:false}),tab(2,'https://www.reddit.com/r/example',{active:true})]);
  const {live,step}=await setup(t,config,api);
  await step(60);
  for (const id of ['youtube','reddit']) {
    const site=live.snapshot()[id];
    assert.equal(site.state,'blocked');
    assert.deepEqual(site.bindings.map(reason=>reason.id),['entertainment']);
    assert(site.budgets.some(budget=>budget.id!=='entertainment'&&budget.balance>0));
  }
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  assert.equal((await api.gateAction(2,'status')).state,'blocked');
});

test('private and combined focus/audio observations do not charge excluded tabs',async t=>{
  const config=fixture();
  config.rules=config.rules.filter(rule=>rule.kind==='budget');
  Object.assign(config.sites[0],{privacy:'private',basis:'focused-audio'});
  const api=browserFixture([tab(1,yt,{incognito:true,audible:true}),tab(2,other,{audible:true})]);
  const {live,step,flush}=await setup(t,config,api);
  await step(60);
  api.activate(2); await flush(); await step(60);
  api.activate(1); api.change(1,{audible:false}); await flush(); await step(60);
  assert.deepEqual(balances(live),[39,179]);
});

test('firm hard rules still bind during a legacy override, and close/filter responses stay site-specific',async t=>{
  const config=fixture();
  const block={id:'legacy-block',kind:'block',name:'Legacy exception',enabled:true,members:['youtube'],schedule:config.rules[0].schedule,allowOverride:true};
  config.rules=[block,{...block,id:'firm-block',name:'Firm block',allowOverride:false}];
  const api=browserFixture([tab(1,yt),tab(2,'https://example.invalid')]);
  const {live,flush}=await setup(t,config,api);
  await live.apply({type:'override',site:'youtube',minutes:5});
  assert.deepEqual((await api.gateAction(1,'status')).bindings.map(binding=>binding.id),['firm-block']);
  assert.equal(gate(api.tabsById.get(1).url).url,yt);
  const filtered=structuredClone(config);
  Object.assign(filtered.sites[0],{blockAction:'filter',filter:'blur',mute:true});
  await live.configure(filtered);
  await flush(); // Wait for the article's return, not just the tabs.update request.
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(1).mutedInfo.muted,true);
  assert(api.messages.some(message=>message.id===1&&message.type==='website-filter'&&message.filter==='blur'));
  api.navigate(1,'https://example.invalid/left'); await flush();
  assert.equal(api.tabsById.get(1).mutedInfo.muted,false);
  const close=structuredClone(config);
  close.sites[0].blockAction='close';
  await live.configure(close);
  api.navigate(1,yt); await flush();
  assert(!api.tabsById.has(1));
  assert(api.tabsById.has(2));
});

test('automatic entry wait and pending repeat across a full site exit require only one re-entry wait',async t=>{
  const config=fixture();
  config.rules.find(rule=>rule.kind==='entry').autoStart=true;
  const api=browserFixture([tab(1,yt)]);
  const {live,step,flush}=await setup(t,config,api);
  assert.equal(live.snapshot().youtube.state,'waiting');
  await step(60);
  api.change(1,{audible:true}); await flush(); await step(15*60);
  assert.equal(live.snapshot().youtube.gate,'repeat');
  await api.gateAction(1,'close');
  api.open(tab(2,other,{active:true})); await flush();
  assert.equal(live.snapshot().youtube.gate,'repeat');
  await api.gateAction(2,'start'); await step(60);
  assert.equal(live.snapshot().youtube.state,'allowed');
  assert.deepEqual(balances(live),[25,165]);
});

test('overlapping cosmetic blocks do not hide an entry or repeat gate and restore captured media',async t=>{
  const config=fixture();
  const [site]=config.sites;
  config.sites.push({...site,id:'cosmetic',name:'Cosmetic block',blockAction:'filter',filter:'blur',mute:true});
  site.basis='open';
  config.rules.find(rule=>rule.kind==='repeat').interval=1;
  config.rules.push({id:'cosmetic-block',kind:'block',name:'Filter only',enabled:true,members:['cosmetic'],schedule:config.rules[0].schedule});
  const api=browserFixture([tab(1,yt,{audible:true})]);
  const {live,step}=await setup(t,config,api);
  assert.equal((await api.gateAction(1,'status')).state,'click');
  assert.equal(api.tabsById.get(1).mutedInfo.muted,false);
  await step(30);
  assert.deepEqual(balances(live),[40,180]);
  await api.gateAction(1,'start'); await step(60);
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(1).mutedInfo.muted,true);
  assert(api.messages.some(m=>m.type==='website-filter'&&m.filter==='blur'));
  assert.deepEqual(api.messages.filter(m=>m.type==='website-resume-media'),[
    {id:1,type:'website-resume-media',url:yt,media:[{kind:'video',index:0,seconds:37,playing:true}]}
  ]);
  api.change(1,{audible:true});
  await step(60);
  assert.equal((await api.gateAction(1,'status')).repeat,true);
  assert.equal(api.tabsById.get(1).mutedInfo.muted,false);
  await step(30);
  assert.deepEqual(balances(live),[39,179]);
  await api.gateAction(1,'start'); await step(60);
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(1).mutedInfo.muted,true);
  assert.deepEqual(api.messages.filter(m=>m.type==='website-resume-media').at(-1),
    {id:1,type:'website-resume-media',url:yt,media:[{kind:'video',index:0,seconds:37,playing:true}]});
  assert.equal(api.messages.filter(m=>m.type==='website-resume-media').length,2);
});

test('keyword admission survives the gate-to-article loading and complete events',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{keywords:['article'],keywordScope:'title',basis:'open'});
  config.rules=config.rules.filter(rule=>rule.kind==='entry'||rule.id==='yt-short');
  const api=browserFixture([tab(1,yt,{title:'An article',status:'complete'})]);
  api.loadingNavigation=true;
  const send=api.tabs.sendMessage;
  api.tabs.sendMessage=(id,message)=>message.type==='website-pause-media' ? [] : send(id,message);
  const {live,step,flush}=await setup(t,config,api);
  await api.gateAction(1,'start'); await step(60);
  api.change(1,{status:'loading',title:'LeechBlock'});
  await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(live.snapshot().youtube.state,'allowed');
  api.change(1,{status:'complete',title:'An article'});
  await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  await step(30);
  assert.equal(live.snapshot().youtube.budgets[0].balance,39.5);
  // Fresh content still wins when the page is no longer a match.
  api.change(1,{title:'Different subject'});
  await flush();
  assert.equal(live.snapshot().youtube.tabCount,0);
});

test('a referrer-only gate restores its decision from the owning tab session and revalidates changed targets',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{patterns:[],referrers:['referrer.invalid'],basis:'open'});
  config.rules=[{id:'referrer-block',kind:'block',name:'Referrer block',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  const target='https://article.invalid/read';
  const api=browserFixture([tab(1,target,{referrer:'https://referrer.invalid/start'})]);
  const first=await setup(t,config,api);
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  const original=api.tabsById.get(1).url;
  const saved=first.live.checkpoint();
  await first.live.stop();
  api.tabsById.get(1).referrer='';
  assert(!JSON.stringify([...api.sessionValues.get(1)]).includes('referrer.invalid'));
  assert(!JSON.stringify([...api.sessionValues.get(1)]).includes('article.invalid'));
  assert(!JSON.stringify(saved).includes('article.invalid'));
  // Even a matching site/key copied into a gate fragment isn't a trusted
  // observation; only the original Firefox tab has the session value.
  const proof=[...api.sessionValues.get(1).values()][0];
  const copied=gateURL+'#'+encodeURIComponent(JSON.stringify({...gate(original),matches:proof.matches}));
  api.open(tab(2,copied));
  const second=await setup(t,config,api,{checkpoint:saved});
  assert.equal(api.tabsById.get(1).url,original);
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  assert.equal(api.tabsById.get(2).url,target);
  const updated=structuredClone(config);
  updated.sites[0].referrers=['different.invalid'];
  await second.live.configure(updated);
  await second.flush();
  assert.equal(api.tabsById.get(1).url,target);
  assert.equal(second.live.snapshot().youtube.tabCount,0);
  assert.equal(api.sessionValues.get(1).size,0);
});

for (const invalid of [null,'gate fingerprint','selector key','restored destination']) test(`a legacy two-field gate proof survives a restore placeholder${invalid ? ' but not a different '+invalid : ''}`,async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{patterns:[],referrers:['referrer.invalid'],basis:'open'});
  config.rules=[{id:'referrer-block',kind:'block',name:'Referrer block',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  const target='https://article.invalid/read';
  const api=browserFixture([tab(1,target,{referrer:'https://referrer.invalid/start',title:'Private article title',text:'Private article body'})]);
  const first=await setup(t,config,api);
  const original=api.tabsById.get(1).url;
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  await first.live.stop();
  const values=api.sessionValues.get(1);
  const old=structuredClone(values.get(gateSessionKey));
  old.matches=old.matches.filter(entry=>entry[2]===true).map(entry=>entry.slice(0,2));
  delete old.navigationObligations;
  assert.equal(old.matches.length,1);
  if (invalid==='gate fingerprint') old.gateKey='a different gate';
  if (invalid==='selector key') old.matches[0][1]='a different selector';
  values.set(gateSessionKey,old);
  Object.assign(api.tabsById.get(1),{url:'about:blank',referrer:'',status:'loading'});
  const second=await setup(t,config,api,{checkpoint:first.live.checkpoint()});
  assert.deepEqual(values.get(gateSessionKey),old);
  assert.equal(api.tabsById.get(1).url,'about:blank');
  api.change(1,{url:invalid==='restored destination' ? other : original,status:'complete'});
  await second.flush();
  if (invalid) {
    assert.equal(api.tabsById.get(1).url,invalid==='restored destination' ? other : target);
    assert.equal(second.live.snapshot().youtube.matchedTabCount,0);
    assert.equal(values.size,0);
  } else {
    assert.equal(api.tabsById.get(1).url,original);
    assert.equal((await api.gateAction(1,'status')).state,'blocked');
    assert.deepEqual(values.get(gateSessionKey).matches[0].slice(2),[true,true]);
    const storage=JSON.stringify([...values]);
    for (const raw of [target,'referrer.invalid','Private article title','Private article body']) assert(!storage.includes(raw));
    const updated=structuredClone(config);
    updated.rules=fixture().rules.filter(rule=>rule.id==='yt-short');
    await second.live.configure(updated);
    await second.flush();
    assert.equal(api.tabsById.get(1).url,target);
    assert.equal(second.live.snapshot().youtube.matchedTabCount,1);
    await second.step(30);
    assert.equal(second.live.snapshot().youtube.budgets[0].balance,39.5);
  }
});

test('the underlying article counts in Firefox Reader View and the gate returns to Reader View',async t=>{
  const config=fixture();
  config.sites[0].basis='open';
  config.rules=config.rules.filter(rule=>rule.id==='yt-short');
  Object.assign(config.rules[0],{amount:1,period:2});
  const reader='about:reader?url='+encodeURIComponent(yt);
  const api=browserFixture([tab(1,yt,{status:'complete',isArticle:true})]);
  const {live,step,flush}=await setup(t,config,api);
  await step(30);
  api.navigate(1,reader); await flush();
  assert.equal(live.snapshot().youtube.tabs[0].url,yt);
  assert.equal(live.snapshot().youtube.budgets[0].balance,.5);
  await step(30);
  assert.equal(gate(api.tabsById.get(1).url).url,reader);
  api.loadingNavigation=true;
  await step(60);
  assert.equal(api.tabsById.get(1).url,yt);
  api.change(1,{status:'complete',isArticle:true}); await flush();
  assert.equal(api.tabsById.get(1).url,reader);
  assert.equal(live.snapshot().youtube.budgets[0].balance,1);
});

test('filter mute ownership survives restart without unmuting user or Classic-owned tabs',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{blockAction:'filter',filter:'blur',mute:true});
  config.rules=[{id:'filter-only',kind:'block',name:'Filter only',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  const elsewhere='https://example.invalid/';
  const api=browserFixture([tab(1,yt),tab(2,other,{mutedInfo:{muted:true,reason:'user'}}),tab(3,elsewhere,{mutedInfo:{muted:true,reason:'extension',extensionId:'test-extension'}})]);
  const first=await setup(t,config,api);
  assert.equal(api.tabsById.get(1).mutedInfo.muted,true);
  await first.live.stop();
  const second=await setup(t,config,api,{checkpoint:first.live.checkpoint()});
  api.navigate(1,elsewhere); api.navigate(2,elsewhere);
  await second.flush();
  assert.equal(api.tabsById.get(1).mutedInfo.muted,false);
  assert.equal(api.tabsById.get(2).mutedInfo.muted,true);
  assert.equal(api.tabsById.get(3).mutedInfo.muted,true);
  assert.equal(api.sessionValues.get(1).size,0);
});

test('overlapping schedules report the first common opening, not the latest individual opening',async t=>{
  const config=fixture();
  config.sites.push({...config.sites[0],id:'overlap',name:'Overlapping website'});
  const band=(start,end)=>({days:[0,1,2,3,4,5,6],start,end});
  config.rules=[
    {id:'first',kind:'block',name:'First schedule',enabled:true,members:['youtube'],schedule:[band('09:00','10:00'),band('10:15','11:00')]},
    {id:'second',kind:'block',name:'Second schedule',enabled:true,members:['overlap'],schedule:[band('09:00','10:30')]},
  ];
  const api=browserFixture([tab(1,yt)]);
  const date=(hour,minute)=>new Date(2026,11,10,hour,minute).getTime();
  const {step}=await setup(t,config,api,{start:date(9,30)});
  const info=await api.gateAction(1,'status');
  assert.equal(info.nextTime,date(11,0));
  assert.equal(info.nextTimeIsLowerBound,false);
  await step(60*60);
  const stillBlocked=await api.gateAction(1,'status');
  assert.equal(stillBlocked.state,'blocked');
  assert.equal(stillBlocked.nextTime,date(11,0));
  await step(30*60);
  assert.equal(api.tabsById.get(1).url,yt);
});

test('password admission covers follow-up matching navigation and tabs, not a new visit',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{blockAction:'password',blockPassword:await makePasswordVerifier('test password')});
  config.rules=[{id:'password-block',kind:'block',name:'Password block',enabled:true,allowPassword:true,members:['youtube'],schedule:config.rules[0].schedule}];
  const api=browserFixture([tab(1,yt)]);
  const {live,flush}=await setup(t,config,api);
  await api.gateAction(1,'password',{password:'test password'});
  assert.equal(api.tabsById.get(1).url,yt);
  api.navigate(1,other);
  api.open(tab(2,yt));
  await flush();
  assert.equal(api.tabsById.get(1).url,other);
  assert.equal(api.tabsById.get(2).url,yt);
  assert.equal(live.snapshot().youtube.passwordGranted,true);
  api.navigate(1,'https://example.invalid/'); api.navigate(2,'https://example.invalid/');
  await flush();
  api.navigate(1,yt); await flush();
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  assert.equal(live.snapshot().youtube.passwordGranted,false);
});

test('a converted entry delay without a focus requirement admits only the tab and host that completed it',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{basis:'open',exceptions:['www.youtube.com/excluded']});
  config.rules=config.rules.filter(rule=>rule.kind==='entry'||rule.id==='yt-short');
  Object.assign(config.rules.find(rule=>rule.kind==='entry'),{legacyEntry:true,requireFocus:false});
  const api=browserFixture([tab(1,yt)]);
  const {live,step,flush}=await setup(t,config,api);
  await api.gateAction(1,'start'); await step(60);
  api.open(tab(2,other)); await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal((await api.gateAction(2,'status')).state,'click');
  await step(60);
  assert.equal(live.snapshot().youtube.budgets[0].balance,39);
  api.navigate(1,other); await flush();
  assert.equal(api.tabsById.get(1).url,other);
  const excluded='https://www.youtube.com/excluded';
  api.navigate(1,excluded); await flush();
  assert.equal(api.tabsById.get(1).url,excluded);
  api.navigate(1,other); await flush();
  assert.equal(api.tabsById.get(1).url,other);
  api.open(tab(3,yt,{openerTabId:1})); await flush();
  assert.equal(api.tabsById.get(3).url,yt);
  await api.tabs.remove(3); await flush();
  const differentHost='https://youtu.be/example';
  api.navigate(1,differentHost); await flush();
  assert.equal((await api.gateAction(1,'status')).state,'click');
  await api.gateAction(2,'start'); await step(60);
  assert.equal(api.tabsById.get(2).url,other);
  assert.equal(gate(api.tabsById.get(1).url).url,differentHost);
  await api.gateAction(1,'start'); await step(60);
  assert.equal(api.tabsById.get(1).url,differentHost);
});

test('the converted Reddit background delay waits in focus and admits only this tab on this host',async t=>{
  const {config}=migrateLegacy(legacyFixture(),{source:'profile',now:now()});
  const entry=config.rules.find(rule=>rule.kind==='entry' && rule.legacySet===4);
  const reddit=config.sites.find(site=>site.id===entry.members[0]);
  Object.assign(reddit,{basis:'open',tabScope:'background'});
  const budget=config.rules.find(rule=>rule.legacySet===5);
  budget.basis='open';
  config.rules=[entry,budget];
  config.sites=[reddit];
  const article='https://www.reddit.com/r/example', sameHost='https://reddit.com/r/other', otherHost='https://old.reddit.com/r/example';
  const api=browserFixture([tab(1,article,{active:false}),tab(2,'https://outside.invalid/',{active:true})]);
  const {live,step,flush}=await setup(t,config,api);
  const status=(id=1)=>api.gateAction(id,'status');
  const address=api.tabsById.get(1).url;
  assert.equal(gate(address).url,article);
  assert.equal((await status()).waitSeconds,45);
  api.activate(1);
  await flush();
  assert.equal(api.tabsById.get(1).url,address);
  assert.equal((await status()).state,'waiting');
  await step(44);
  assert.equal((await status()).waitSeconds,1);
  await step(1);
  assert.equal((await status()).state,'continue');
  await api.gateAction(1,'continue');
  await flush();
  assert.equal(api.tabsById.get(1).url,article);
  const balance=live.snapshot()[reddit.id].budgets[0].balance;
  await step(60);
  assert.equal(live.snapshot()[reddit.id].budgets[0].balance,balance);

  api.activate(2);
  await flush();
  api.navigate(1,sameHost);
  api.open(tab(3,article));
  await flush();
  assert.equal(api.tabsById.get(1).url,sameHost);
  assert.equal((await status(3)).waitSeconds,45);
  await step(5);
  assert.ok(live.snapshot()[reddit.id].budgets[0].balance<balance);
  api.navigate(1,otherHost);
  await flush();
  assert.equal(gate(api.tabsById.get(1).url).url,otherHost);
  assert.equal((await status()).waitSeconds,45);
});

test('an overlapping referrer-only hard block observes the original document before a URL-only wait can replace it',async t=>{
  const config=fixture();
  const [site]=config.sites;
  config.sites.push({...site,id:'source',name:'Referrer block',patterns:[],referrers:['referrer.invalid']});
  config.rules=config.rules.filter(rule=>rule.kind==='entry');
  config.rules.push({id:'source-block',kind:'block',name:'Referrer block',enabled:true,members:['source'],schedule:config.rules[0].schedule});
  const api=browserFixture([tab(1,'about:blank')]);
  const {flush}=await setup(t,config,api);
  // In Firefox, URL/status changes and commit can precede injection of the
  // new document's content script. No referrer response is available yet.
  const detail={tabId:1,frameId:0,url:yt};
  api.webNavigation.onBeforeNavigate.emit(detail);
  api.change(1,{url:yt,status:'loading',referrer:'https://referrer.invalid/article'});
  api.webNavigation.onCommitted.emit(detail);
  await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  api.change(1,{status:'complete'});
  await flush();
  assert.deepEqual((await api.gateAction(1,'status')).bindings.map(b=>b.siteId),['source']);
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
});

test('an overlapping referrer exemption survives a gate and restart, but not a new navigation to the same article',async t=>{
  const config=fixture();
  const [site]=config.sites;
  config.sites.push({...site,id:'exempt',name:'Referrer exemption',referrers:['referrer.invalid'],referrerMode:'allow'});
  config.rules=config.rules.filter(rule=>rule.kind==='entry');
  config.rules.push({id:'exempt-block',kind:'block',name:'Except referrals',enabled:true,members:['exempt'],schedule:config.rules[0].schedule});
  const api=browserFixture([tab(1,'about:blank')]);
  const first=await setup(t,config,api);
  const detail={tabId:1,frameId:0,url:yt};
  api.webNavigation.onBeforeNavigate.emit(detail);
  api.change(1,{url:yt,status:'loading',referrer:'https://referrer.invalid/article'});
  api.webNavigation.onCommitted.emit(detail);
  await first.flush();
  assert.equal(api.tabsById.get(1).url,yt);
  api.change(1,{status:'complete'}); await first.flush();
  assert.equal((await api.gateAction(1,'status')).state,'click');
  await first.live.stop();
  const second=await setup(t,config,api,{checkpoint:first.live.checkpoint()});
  await api.gateAction(1,'start'); await second.step(60); await second.flush();
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(1).referrer,'');
  assert.equal(second.live.snapshot().exempt.tabCount,0);
  api.navigate(1,other,true);
  api.navigate(1,thirdRoute,true);
  await second.flush();
  assert.equal(api.tabsById.get(1).url,thirdRoute);
  assert.equal(second.live.snapshot().exempt.tabCount,0);
  const updated=structuredClone(config);
  updated.rules.find(rule=>rule.kind==='entry').enabled=false;
  await second.live.configure(updated);
  await second.live.stop();
  const third=await setup(t,updated,api,{start:second.clock(),checkpoint:second.live.checkpoint()});
  assert.equal(api.tabsById.get(1).url,thirdRoute);
  assert.equal(third.live.snapshot().exempt.tabCount,0);
  api.navigate(1,thirdRoute); await third.flush();
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  assert.equal(third.live.snapshot().exempt.tabCount,1);
});

for (const ordering of ['late old reply','early new reply','loading without before notification']) test(`a same-address reload accepts the new body metadata and rejects the replaced document (${ordering})`,async t=>{
  const early=ordering!=='late old reply';
  const config=fixture();
  Object.assign(config.sites[0],{keywords:['matchphrase'],keywordScope:'text',basis:'open'});
  config.rules=config.rules.filter(rule=>rule.id==='yt-short');
  const api=browserFixture([tab(1,yt,{status:'complete',title:'Original',text:'not selected'})]);
  const {live,flush,step}=await setup(t,config,api);
  const send=api.tabs.sendMessage;
  const old=await send(1,{type:'website-page-info',url:yt,text:true});
  let replyOld=!early;
  api.tabs.sendMessage=(id,message)=>replyOld&&message.type==='website-page-info' ? old : send(id,message);
  assert.equal(live.snapshot().youtube.matchedTabCount,0);
  const detail={tabId:1,frameId:0,url:yt};
  if (ordering!=='loading without before notification') api.webNavigation.onBeforeNavigate.emit(detail);
  api.change(1,{status:'loading',title:'Loading'},true);
  // The new receiver is already ready when the queued loading notification
  // requests metadata, even though the commit callback has not run yet.
  Object.assign(api.tabsById.get(1),{status:'complete',title:'Replacement',text:'matchphrase'});
  if (early) {
    await flush();
    assert.equal(live.snapshot().youtube.matchedTabCount,1);
  }
  api.webNavigation.onCommitted.emit(detail);
  await flush();
  assert.equal(live.snapshot().youtube.matchedTabCount,early?1:0);
  replyOld=false;
  api.change(1,{status:'complete'});
  await flush();
  assert.equal(live.snapshot().youtube.matchedTabCount,1);
  replyOld=true;
  await flush();
  assert.equal(live.snapshot().youtube.matchedTabCount,1);
  replyOld=false;
  await step(30);
  assert.equal(live.snapshot().youtube.budgets[0].balance,39.5);
  api.change(1,{text:'different content',title:'Changed'});
  await flush();
  assert.equal(live.snapshot().youtube.matchedTabCount,0);
});

for (const before of [true,false]) for (const firstReply of ['old','replacement']) test(`a reload resamples an initially unknown outgoing document (${before?'before and loading':'loading only'}, ${firstReply} reply)`,async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{patterns:[],referrers:['referrer.invalid'],basis:'open'});
  config.rules=config.rules.filter(rule=>rule.id==='yt-short');
  const api=browserFixture([tab(1,yt,{status:'complete',referrer:'https://referrer.invalid/original'})]);
  const send=api.tabs.sendMessage;
  let ready,release,requests=0;
  const waiting=new Promise(resolve=>{ready=resolve;});
  const reply=new Promise(resolve=>{release=resolve;});
  api.tabs.sendMessage=async (id,message)=>{
    if (message.type==='website-page-info' && ++requests===1) {
      const old=await send(id,message);
      ready();
      await reply;
      return firstReply==='old' ? old : send(id,message);
    }
    return send(id,message);
  };
  const starting=setup(t,config,api);
  await waiting;
  const detail={tabId:1,frameId:0,url:yt};
  if (before) api.webNavigation.onBeforeNavigate.emit(detail);
  // Both notifications capture a null token while the first response is
  // outstanding. A later non-null token is not itself a replacement proof.
  api.change(1,{status:'loading'},true);
  Object.assign(api.tabsById.get(1),{status:'complete',referrer:''});
  release();
  const {live,flush}=await starting;
  await flush();
  assert.equal(live.snapshot().youtube.matchedTabCount,firstReply==='old'?1:0);
  const priorRequests=requests;
  api.webNavigation.onCommitted.emit(detail);
  await flush();
  assert(requests>priorRequests);
  assert.equal(live.snapshot().youtube.matchedTabCount,0);
});

for (const reloadWhileStopped of [false,true]) test(`a returned referrer match retains its budget after restart and expires on ${reloadWhileStopped?'an offline':'a live'} same-URL reload`,async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{patterns:[],referrers:['referrer.invalid'],basis:'open'});
  config.rules=config.rules.filter(rule=>rule.id==='yt-short');
  config.rules.push({id:'source-block',kind:'block',name:'Referrer block',enabled:true,members:['youtube'],
    schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'14:11'}]});
  const api=browserFixture([tab(1,yt,{referrer:'https://referrer.invalid/article',status:'complete'})]);
  const first=await setup(t,config,api);
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  await first.step(60); await first.flush();
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(1).referrer,'');
  // The first reply already describes the second route, so the token must
  // stay pending until a reply matches the latest address.
  api.navigate(1,other,true);
  api.navigate(1,thirdRoute,true);
  await first.flush();
  assert.equal(first.live.snapshot().youtube.matchedTabCount,1);
  await first.live.stop();
  const second=await setup(t,config,api,{start:first.clock(),checkpoint:first.live.checkpoint()});
  assert.equal(second.live.snapshot().youtube.matchedTabCount,1);
  await second.step(30);
  assert.equal(second.live.snapshot().youtube.budgets[0].balance,39.5);
  if (reloadWhileStopped) await second.live.stop();
  api.navigate(1,thirdRoute);
  const third=reloadWhileStopped
    ? await setup(t,config,api,{start:second.clock(),checkpoint:second.live.checkpoint()})
    : second;
  await third.flush();
  assert.equal(third.live.snapshot().youtube.matchedTabCount,0);
  assert.equal(api.tabsById.get(1).url,thirdRoute);
  assert.equal(api.sessionValues.get(1).size,0);
  if (!reloadWhileStopped) {
    // Firefox can still answer from the replaced document at the same URL
    // while the new content script starts. Do not cache that stale sample.
    const send=api.tabs.sendMessage;
    const stale=await send(1,{type:'website-page-info',url:thirdRoute,text:false});
    let switching=true;
    api.tabs.sendMessage=(id,message)=>switching&&message.type==='website-page-info' ? stale : send(id,message);
    api.tabsById.get(1).referrer='https://referrer.invalid/new';
    api.navigate(1,thirdRoute); await third.flush();
    assert.equal(third.live.snapshot().youtube.matchedTabCount,0);
    switching=false;
    api.change(1,{status:'complete'}); await third.flush();
    assert.equal(third.live.snapshot().youtube.matchedTabCount,1);
  }
});

for (const sameDocument of [true,false]) for (const tabsFirst of [true,false]) test(`a tokenless gate handoff ${sameDocument?'survives history':'expires on a new commit'} (${tabsFirst?'tabs URL first':'navigation event first'})`,async t=>{
  const config=fixture();
  const [site]=config.sites;
  config.sites.push({...site,id:'exempt',referrers:['referrer.invalid'],referrerMode:'allow',basis:'open'});
  Object.assign(site,{patterns:[],referrers:['referrer.invalid'],basis:'open'});
  config.rules=config.rules.filter(rule=>rule.id==='yt-short');
  config.rules.push({...config.rules[0],id:'exempt-budget',members:['exempt']},
    {id:'source-block',kind:'block',name:'Referrer block',enabled:true,members:['youtube'],
      schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'14:11'}]});
  const api=browserFixture([tab(1,yt,{status:'complete',referrer:'https://referrer.invalid/article'})]);
  const {live,step,flush}=await setup(t,config,api);
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  api.loadingNavigation=true;
  await step(60); await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(1).referrer,'');
  const returned={tabId:1,frameId:0,url:yt};
  api.webNavigation.onBeforeNavigate.emit(returned);
  api.webNavigation.onCommitted.emit(returned);
  await flush();
  assert.equal(live.snapshot().youtube.matchedTabCount,1);
  assert.equal(live.snapshot().exempt.matchedTabCount,0);
  // Before any content token returns, the restored page changes its route.
  if (tabsFirst) {
    if (!sameDocument) api.webNavigation.onBeforeNavigate.emit({tabId:1,frameId:0,url:other});
    api.change(1,{url:other},!sameDocument);
    await flush();
    const event=sameDocument?'onHistoryStateUpdated':'onCommitted';
    api.webNavigation[event].emit({tabId:1,frameId:0,url:other});
  } else {
    api.navigate(1,other,sameDocument);
    await flush();
    api.change(1,{url:other},false);
  }
  await flush();
  assert.equal(live.snapshot().youtube.matchedTabCount,sameDocument?1:0);
  api.change(1,{status:'complete'});
  await flush();
  assert.equal(live.snapshot().youtube.matchedTabCount,sameDocument?1:0);
  assert.equal(live.snapshot().exempt.matchedTabCount,sameDocument?0:1);
  await step(30);
  assert.equal(live.snapshot().youtube.budgets[0].balance,sameDocument?39.5:40);
  if (sameDocument) {
    // A later genuine reload must invalidate the now-confirmed proof.
    api.navigate(1,other);
    await flush();
    assert.equal(live.snapshot().youtube.matchedTabCount,0);
    assert.equal(live.snapshot().exempt.matchedTabCount,1);
  }
});

for (const status of ['loading','complete']) for (const matches of [true,false]) test(`a cold ${status} Reader title establishes its ${matches?'match':'non-match'} independently of unavailable body and referrer metadata`,async t=>{
  const config=fixture();
  const [site]=config.sites;
  Object.assign(site,{keywords:['article'],keywordScope:'title',basis:'open'});
  config.sites.push({...site,id:'body',keywords:['unseen'],keywordScope:'text',keywordMode:'allow'},
    {...site,id:'referrer',keywords:[],patterns:[],referrers:['referrer.invalid']});
  config.rules=config.rules.filter(rule=>rule.id==='yt-short');
  Object.assign(config.rules[0],{amount:1,period:2});
  for (const id of ['body','referrer']) config.rules.push({id:id+'-block',kind:'block',name:'Unknown '+id,enabled:true,members:[id],schedule:config.rules[0].schedule});
  const reader='about:reader?url='+encodeURIComponent(yt);
  const api=browserFixture([tab(1,reader,{status,title:matches?'An article':'Different subject'})]);
  // Reader initialization can set the genuine title before the shell completes.
  // No distinct title event is required after that cold observation.
  const {live,step,flush}=await setup(t,config,api);
  if (status==='loading') {
    assert.equal(live.snapshot().youtube.matchedTabCount,0);
    api.change(1,{status:'complete'});
    await flush();
  }
  assert.equal(live.snapshot().youtube.matchedTabCount,matches?1:0);
  assert.equal(live.snapshot().body.matchedTabCount,0);
  assert.equal(live.snapshot().referrer.matchedTabCount,0);
  await step(30);
  assert.equal(live.snapshot().youtube.budgets[0].balance,matches ? .5 : 1);
  await step(30);
  if (matches) assert.equal(gate(api.tabsById.get(1).url).url,reader);
  else assert.equal(api.tabsById.get(1).url,reader);
});

test('a cold blank tab retaining an unrelated document label cannot suppress a Reader title match',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{keywords:['report'],keywordScope:'title'});
  config.rules=[{id:'report-block',kind:'block',name:'Reports',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  const reader='about:reader?url='+encodeURIComponent(yt);
  const api=browserFixture([tab(1,'about:blank',{status:'complete',title:'Report'}),tab(2,reader,{status:'complete',title:'Report'})]);
  const {live}=await setup(t,config,api);
  assert.equal(api.tabsById.get(1).url,'about:blank');
  assert.equal(live.snapshot().youtube.matchedTabCount,1);
  assert.equal(gate(api.tabsById.get(2).url).url,reader);
  assert.equal((await api.gateAction(2,'status')).state,'blocked');
});

for (const matches of [true,false]) test(`activating a discarded candidate rejoins the countdown until its ${matches?'match is gated':'non-match is confirmed'}`,async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{keywords:['article'],keywordScope:'text',basis:'open'});
  config.rules=[{...config.rules.find(rule=>rule.kind==='entry'),seconds:60,autoStart:true,autoContinue:true,requireFocus:false}];
  const api=browserFixture([tab(1,yt,{status:'complete',text:'An article'}),
    tab(2,other,{status:'loading',discarded:true})]);
  const {step}=await setup(t,config,api);
  assert.equal((await api.gateAction(1,'status')).waitReady,true);
  await step(10);
  assert.equal((await api.gateAction(1,'status')).waitSeconds,50);
  // Activation can precede a separate discarded/status onUpdated event.
  // The next observation must already account for the restored live tab.
  Object.assign(api.tabsById.get(2),{discarded:false});
  api.activate(2);
  assert.equal((await api.gateAction(1,'status')).waitReady,false);
  await step(120);
  assert.equal((await api.gateAction(1,'status')).waitSeconds,50);
  api.change(2,{status:'complete',text:matches?'Another article':'Unrelated topic'});
  assert.equal((await api.gateAction(1,'status')).waitReady,true);
  assert.equal(api.tabsById.get(2).url.startsWith(gateURL+'#'),matches);
  await step(50);
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(2).url,other);
});

for (const [status,label] of [['loading','New Tab'],['loading','Nouvel onglet'],['complete',yt],['complete',yt.replace(/^https?:\/\//,'')],['complete',yt.replace(/^https?:\/\/www\./,'')],['complete','']]) test(`a cold Reader ${status} label ${JSON.stringify(label)} cannot override a title exemption`,async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{keywords:['article'],keywordMode:'allow',keywordScope:'title'});
  config.rules=[{id:'keyword-block',kind:'block',name:'Non-articles',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  const reader='about:reader?url='+encodeURIComponent(yt);
  const api=browserFixture([tab(1,reader,{status,title:label})]);
  if (label==='Nouvel onglet') api.open(tab(2,'about:newtab',{status:'complete',title:label}));
  const {live,flush}=await setup(t,config,api);
  assert.equal(api.tabsById.get(1).url,reader);
  assert.equal(live.snapshot().youtube.matchedTabCount,0);
  // An unchanged empty-tab label at shell completion is not article evidence.
  api.change(1,{status:'complete'}); await flush();
  assert.equal(api.tabsById.get(1).url,reader);
  assert.equal(live.snapshot().youtube.matchedTabCount,0);
  api.change(1,{status:'complete',title:'An article'});
  await flush();
  assert.equal(api.tabsById.get(1).url,reader);
  api.change(1,{title:'Different subject'});
  await flush();
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
});

for (const tabsFirst of [true,false]) for (const titleFirst of [true,false]) test(`Reader rejects a previous localized tab label (${tabsFirst?'tabs URL first':'commit first'}, ${titleFirst?'title before complete':'complete before title'})`,async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{keywords:['article'],keywordMode:'allow',keywordScope:'title'});
  config.rules=[{id:'keyword-block',kind:'block',name:'Non-articles',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  const reader='about:reader?url='+encodeURIComponent(yt);
  const api=browserFixture([tab(1,'about:newtab',{status:'complete',title:'Nouvel onglet'})]);
  const {live,flush}=await setup(t,config,api);
  const detail={tabId:1,frameId:0,url:reader};
  if (tabsFirst) {
    api.webNavigation.onBeforeNavigate.emit(detail);
    api.change(1,{url:reader,status:'loading'});
    await flush();
    if (!titleFirst) {
      api.change(1,{status:'complete'}); await flush();
      assert.equal(api.tabsById.get(1).url,reader);
    }
    api.webNavigation.onCommitted.emit(detail);
  } else {
    api.navigate(1,reader); // Commit can already present the retained complete label.
    await flush();
    api.change(1,{url:reader,status:'loading'},false);
  }
  await flush();
  assert.equal(api.tabsById.get(1).url,reader);
  assert.equal(live.snapshot().youtube.matchedTabCount,0);
  if (titleFirst) {
    api.change(1,{title:'An article'}); await flush();
    api.change(1,{status:'complete'});
  } else {
    api.change(1,{status:'complete'}); await flush();
    assert.equal(api.tabsById.get(1).url,reader);
    assert.equal(live.snapshot().youtube.matchedTabCount,0);
    api.change(1,{title:'An article'});
  }
  await flush();
  assert.equal(api.tabsById.get(1).url,reader);
  api.change(1,{title:'Different subject'}); await flush();
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
});

for (const identity of ['document ID','legacy Firefox','pending toggle','old Reader key','old fragment Reader key']) test(`returned Reader referrer decisions survive restart using ${identity}`,async t=>{
  const config=fixture();
  const [site]=config.sites;
  config.sites.push({...site,id:'except',name:'Referral exemption',basis:'open',referrers:['referrer.invalid'],referrerMode:'allow'});
  Object.assign(site,{patterns:[],referrers:['referrer.invalid'],basis:'open'});
  config.rules=config.rules.filter(rule=>rule.id==='yt-short');
  Object.assign(config.rules[0],{amount:1,period:2});
  config.rules.push({...config.rules[0],id:'except-budget',members:['except'],amount:40});
  const reader='about:reader?url='+encodeURIComponent(yt);
  const api=browserFixture([tab(1,yt,{status:'complete',isArticle:true,title:'Private article',text:'Private body',referrer:'https://referrer.invalid/private'})]);
  api.noFrameDocumentId=identity==='legacy Firefox';
  const first=await setup(t,config,api);
  api.navigate(1,reader);
  await first.flush();
  assert.equal(first.live.snapshot().youtube.matchedTabCount,1);
  assert.equal(first.live.snapshot().except.matchedTabCount,0);
  await first.step(60);
  assert.equal(gate(api.tabsById.get(1).url).url,reader);
  api.loadingNavigation=true;
  await first.step(60);
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(1).referrer,'');
  api.change(1,{status:'complete',isArticle:true});
  // Stop before any Reader observation if the asynchronous toggle was the
  // last effect. The saved handoff must not silently drop the restriction.
  if (identity!=='pending toggle') await first.flush();
  if (identity==='old fragment Reader key') {
    api.change(1,{url:reader+'#first-section'},false);
    await first.flush();
  }
  await first.live.stop();
  assert.equal(api.tabsById.get(1).url,reader+(identity==='old fragment Reader key'?'#first-section':''));
  const values=api.sessionValues.get(1);
  const proof=values.get(gateSessionKey);
  assert(proof.readerKey);
  const verified=identity==='document ID'||identity==='old Reader key'||identity==='old fragment Reader key';
  assert.equal(Boolean(proof.readerDocumentId),verified);
  assert.equal(Boolean(proof.documentId),identity==='pending toggle');
  const storage=JSON.stringify([...values]);
  for (const raw of [reader,yt,'referrer.invalid','Private article','Private body']) assert(!storage.includes(raw));
  // The outer Reader fragment changes independently of the encoded
  // article address and of the top-frame document identity. The frame may
  // even continue to report the original URL on restart.
  if (identity==='old Reader key'||identity==='old fragment Reader key') {
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(api.tabsById.get(1).url));
    proof.readerKey=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
  }
  const section=reader+'#second-section';
  api.change(1,{url:section},false);
  const getFrame=api.webNavigation.getFrame;
  api.webNavigation.getFrame=async detail=>{
    const frame=await getFrame(detail);
    if (frame.url===section) frame.url=reader;
    return frame;
  };
  // An identical Reader URL in a different tab does not confer its proof.
  api.open(tab(2,reader,{status:'complete',title:'Private article'}));
  const second=await setup(t,config,api,{start:first.clock(),checkpoint:first.live.checkpoint()});
  assert.deepEqual(second.live.snapshot().youtube.tabs.map(t=>t.id),[1]);
  assert.equal(second.live.snapshot().except.matchedTabCount,verified?0:1);
  // Live fragment links must also keep that decision, regardless of whether
  // Firefox delivers the tabs URL or fragment notification first.
  for (const tabsFirst of [true,false]) {
    const next=reader+(tabsFirst?'#third-section':'#fourth-section');
    const fragment=()=>api.webNavigation.onReferenceFragmentUpdated.emit({tabId:1,frameId:0,url:next});
    if (tabsFirst) {
      api.change(1,{url:next},false); await second.flush();
      fragment();
    } else {
      api.tabsById.get(1).url=next;
      fragment(); await second.flush();
      api.change(1,{url:next},false);
    }
    await second.flush();
    assert.deepEqual(second.live.snapshot().youtube.tabs.map(t=>t.id),[1]);
    assert.equal(second.live.snapshot().except.matchedTabCount,verified?0:1);
  }
  const lastSection=api.tabsById.get(1).url;
  await second.step(30);
  assert.equal(second.live.snapshot().youtube.budgets[0].balance,.5);
  if (verified) {
    // A same-address replacement while the background is stopped has a
    // different browser document identity. Do not reuse that prior proof.
    await second.live.stop();
    api.navigate(1,lastSection);
    const third=await setup(t,config,api,{start:second.clock(),checkpoint:second.live.checkpoint()});
    assert.equal(third.live.snapshot().youtube.matchedTabCount,0);
    assert.equal(values.size,0);
  } else if (identity==='legacy Firefox') {
    // On old Firefox, the live navigation event is the only definitive
    // same-address replacement signal.
    api.navigate(1,lastSection);
    await second.flush();
    assert.equal(second.live.snapshot().youtube.matchedTabCount,0);
    assert.equal(values.size,0);
  } else {
    api.navigate(1,'about:reader?url='+encodeURIComponent(other));
    await second.flush();
    assert.equal(second.live.snapshot().youtube.matchedTabCount,0);
    assert.equal(values.size,0);
  }
});

for (const ordering of ['history event only','tabs URL only','tabs URL then history','history then tabs URL','reference fragment']) test(`a navigation-only Classic delay does not interrupt a same-document route update (${ordering})`,async t=>{
  const config=fixture();
  const [site]=config.sites;
  site.basis='open';
  const entry=config.rules.find(rule=>rule.kind==='entry');
  config.legacy={options:{activeBlock1:false}};
  config.rules=[{...entry,legacySet:1,legacyEntry:true,schedule:[{days:[0,1,2,3,4,5,6],start:'14:11',end:'15:00'}]}];
  const api=browserFixture([tab(1,yt,{status:'complete'})]);
  const {live,step,flush}=await setup(t,config,api);
  await step(60);
  assert.equal(api.tabsById.get(1).url,yt);
  const route=ordering==='reference fragment'?yt+'#section':'https://www.youtube.com/watch';
  const tabs=()=>api.change(1,{url:route},false);
  const history=()=>api.navigate(1,route,true);
  if (ordering==='reference fragment') {
    api.tabsById.get(1).url=route;
    api.webNavigation.onReferenceFragmentUpdated.emit({tabId:1,frameId:0,url:route});
  } else if (ordering.startsWith('tabs URL')) {
    tabs(); await flush();
    if (ordering.includes('then')) history();
  } else {
    history(); await flush();
    if (ordering.includes('then')) tabs();
  }
  await flush();
  assert.equal(api.tabsById.get(1).url,route);
  assert.equal(live.snapshot().youtube.tabs[0].state,'allowed');
  // A genuine reload at the exact same address still starts the delay.
  api.navigate(1,route);
  await flush();
  assert.equal(gate(api.tabsById.get(1).url).url,route);
  assert.equal((await api.gateAction(1,'status')).state,'click');
});

for (const corroborate of ['content token','history event']) test(`a tabs URL update does not restart the Advanced grace confirmed by ${corroborate}`,async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',regexpBlock1:'^https://www\\.youtube\\.com/',
    times1:'0000-2400',days1:Array(7).fill(true),waitSecs1:'10',activeBlock1:true},{source:'profile',now:now()});
  const api=browserFixture([tab(1,yt,{status:'complete'}),tab(2,yt,{status:'complete'})]);
  const waitingForHistory=corroborate==='history event';
  const send=api.tabs.sendMessage;
  if (waitingForHistory) api.tabs.sendMessage=(id,message,...args)=>
    id===1 && message.type==='website-page-info' && message.url===other ? undefined : send(id,message,...args);
  const {live,advance,step,flush}=await setup(t,config,api);
  await step(8);
  assert.equal(api.tabsById.get(1).url,yt);
  api.change(1,{url:other},false);
  api.navigate(2,other);
  api.change(2,{status:'complete'});
  await flush();
  assert.equal(api.tabsById.get(1).url,other,'the original grace still has two seconds left');
  const history=()=>api.webNavigation.onHistoryStateUpdated.emit({tabId:1,frameId:0,url:other});
  if (waitingForHistory) history();
  advance(2);
  await live.customBlockInfo(1,other); // Evaluate without a scan or a delayed history event.
  assert.equal(gate(api.tabsById.get(1).url).url,other);
  if (!waitingForHistory) history();
  assert.equal(api.tabsById.get(2).url,other,'a new document gets a fresh grace period');
  await step(8);
  assert.equal(gate(api.tabsById.get(2).url).url,other);
});

test('a late article commit adds a navigation delay to an existing filter fallback gate across restart',async t=>{
  const config=fixture();
  config.legacy={options:{activeBlock1:false}};
  const [site]=config.sites;
  config.sites.push({...site,id:'cosmetic',name:'Unavailable filter',blockAction:'filter',filter:'blur'});
  config.rules=[{...config.rules.find(rule=>rule.kind==='entry'),legacySet:1,legacyEntry:true,requireFocus:false,autoStart:false},
    {id:'filter-block',kind:'block',name:'Filter',enabled:true,members:['cosmetic'],schedule:[{days:[0,1,2,3,4,5,6],start:'14:00',end:'14:11'}]}];
  const api=browserFixture([tab(1,'about:blank',{status:'complete'})]);
  const send=api.tabs.sendMessage;
  api.tabs.sendMessage=(id,message)=>message.type==='website-filter' && message.filter ? undefined : send(id,message);
  const first=await setup(t,config,api);
  const commit={tabId:1,frameId:0,url:yt};
  api.webNavigation.onBeforeNavigate.emit(commit);
  api.change(1,{url:yt,status:'complete'});
  await first.flush();
  const gateURL=api.tabsById.get(1).url;
  assert.equal(gate(gateURL).filterFallback,true);
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  // The article committed after the filter fallback was already installed.
  api.webNavigation.onCommitted.emit(commit);
  await first.flush();
  await first.live.stop();
  const second=await setup(t,config,api,{start:first.clock(),checkpoint:first.live.checkpoint()});
  assert.equal(api.tabsById.get(1).url,gateURL);
  await second.step(60);
  assert.equal(api.tabsById.get(1).url,gateURL);
  assert.equal((await api.gateAction(1,'status')).state,'click');
  await api.gateAction(1,'start');
  await second.step(60);
  assert.equal(api.tabsById.get(1).url,yt);
});

for (const admission of ['entry','password']) test(`${admission} admission survives unresolved metadata only until a confirmed exit`,async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{keywords:['article'],keywordScope:'title',basis:'open'});
  config.rules=config.rules.filter(rule=>rule.id==='yt-short'||admission==='entry'&&rule.kind==='entry');
  if (admission==='password') {
    Object.assign(config.sites[0],{blockAction:'password',blockPassword:await makePasswordVerifier('test password')});
    config.rules.push({id:'password-block',kind:'block',name:'Password block',enabled:true,allowPassword:true,members:['youtube'],schedule:config.rules[0].schedule});
  }
  const api=browserFixture([tab(1,yt,{title:'An article',status:'complete'})]);
  const {live,step,flush}=await setup(t,config,api);
  if (admission==='entry') {
    await api.gateAction(1,'start'); await step(60);
  } else await api.gateAction(1,'password',{password:'test password'});
  await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  const loading=async url=>{
    const detail={tabId:1,frameId:0,url};
    api.webNavigation.onBeforeNavigate.emit(detail);
    api.change(1,{url,status:'loading'});
    api.webNavigation.onCommitted.emit(detail);
    await flush();
    assert.equal(api.tabsById.get(1).url,url);
    assert.equal(live.snapshot().youtube.matchedTabCount,0);
  };
  await loading(other);
  const balance=live.snapshot().youtube.budgets[0].balance;
  await step(30);
  assert.equal(live.snapshot().youtube.budgets[0].balance,balance);
  api.change(1,{title:'Another article',status:'complete'}); await flush();
  assert.equal(api.tabsById.get(1).url,other);
  assert.equal(live.snapshot().youtube.matchedTabCount,1);
  await step(30);
  assert.equal(live.snapshot().youtube.budgets[0].balance,balance-.5);
  await loading(yt);
  api.change(1,{title:'Unrelated',status:'complete'}); await flush();
  assert.equal(live.snapshot().youtube.matchedTabCount,0);
  api.change(1,{title:'An article'}); await flush();
  assert.equal((await api.gateAction(1,'status')).state,admission==='entry'?'click':'blocked');
});

test('a title snapshot queued during a filter mute cannot erase attribution, while an explicit user mute does',async t=>{
  const config=fixture();
  Object.assign(config.sites[0],{blockAction:'filter',filter:'blur',mute:true,keywords:['article'],keywordScope:'title'});
  config.rules=[{id:'filter-only',kind:'block',name:'Filter only',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  const api=browserFixture([tab(1,yt,{title:'An article'}),tab(2,other,{title:'An article'})]);
  const update=api.tabs.update;
  api.tabs.update=async (id,patch)=>{
    if (id===1&&patch.muted===true) api.change(1,{title:'Different subject'});
    return update(id,patch);
  };
  const {flush}=await setup(t,config,api);
  await flush();
  assert.equal(api.tabsById.get(1).mutedInfo.muted,false);
  assert.equal(api.sessionValues.get(1).size,0);
  assert.equal(api.tabsById.get(2).mutedInfo.muted,true);
  api.change(2,{mutedInfo:{muted:true,reason:'user'}});
  api.change(2,{title:'Different subject'});
  await flush();
  assert.deepEqual(api.tabsById.get(2).mutedInfo,{muted:true,reason:'user'});
  assert.equal(api.sessionValues.get(2).size,0);
});

for (const classic of [false,true]) test(`unknown moved tab scope cannot trigger ${classic?'Advanced':'authored'} background Close before rescan`,async t=>{
  let config;
  if (classic) {
    ({config}=migrateLegacy({numSets:'1',sites1:'youtube.com',times1:'0000-2400',days1:Array(7).fill(true),
      activeBlock1:true,closeTab1:true,activeTabMode1:'2'},{now:now()}));
  } else {
    config=fixture();
    Object.assign(config.sites[0],{tabScope:'background',blockAction:'close'});
    config.rules=[{id:'background',kind:'block',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  }
  const api=browserFixture([tab(1,yt),tab(2,'about:blank',{windowId:2})]);
  const {live,flush}=await setup(t,config,api);
  const query=holdFirstRead(api.tabs,'query');
  api.tabs.onDetached.emit(1,{oldWindowId:1});
  await query.entered;
  // A status notification can still carry the old window's inactive tab.
  api.tabs.onUpdated.emit(1,{status:'complete'},tab(1,yt,{active:false,status:'complete'}));
  await live.customBlockInfo(1,yt);
  const survivedDetach=api.tabsById.has(1);
  if (survivedDetach) api.tabsById.get(1).windowId=2;
  api.tabs.onAttached.emit(1,{newWindowId:2});
  api.windows.getLastFocused=async()=>({id:2,focused:true});
  api.windows.onFocusChanged.emit(2);
  await live.customBlockInfo(1,yt);
  const survivedAttach=api.tabsById.has(1);
  query.release();
  await flush();
  assert.equal(survivedDetach,true);
  assert.equal(survivedAttach,true);
  assert.equal(api.tabsById.get(1).url,yt);
  api.activate(2);
  await flush();
  assert.equal(api.tabsById.has(1),false,'the actual background tab is closed');
});

for (const [scope,classic] of [['background',false],['active',true]]) test(`an existing ${scope}-only gate stays in place until moved tab scope is known`,async t=>{
  const active=scope==='active', outside='https://outside.invalid/';
  const config=classic ? migrateLegacy({numSets:'1',sites1:'youtube.com',times1:'0000-2400',days1:Array(7).fill(true),
    activeBlock1:true,activeTabMode1:'1'},{now:now()}).config : fixture();
  if (!classic) {
    Object.assign(config.sites[0],{tabScope:scope,blockAction:'block'});
    config.rules=[{id:'background',kind:'block',enabled:true,members:['youtube'],schedule:config.rules[0].schedule}];
  }
  const api=browserFixture([tab(1,yt,{active}),tab(2,outside,{active:!active}),tab(3,outside,{windowId:2,active:!active})]);
  const {live,flush}=await setup(t,config,api);
  const address=api.tabsById.get(1).url;
  assert.equal(gate(address).url,yt);
  const query=holdFirstRead(api.tabs,'query');
  api.tabs.onDetached.emit(1,{oldWindowId:1});
  await query.entered;
  try {
    await live.customBlockInfo(1,yt); // Drain effects without completing the scan.
    assert.equal(api.tabsById.get(1).url,address);
    Object.assign(api.tabsById.get(1),{windowId:2,active});
    api.tabs.onAttached.emit(1,{newWindowId:2});
    api.windows.getLastFocused=async()=>({id:2,focused:true});
    api.windows.onFocusChanged.emit(2);
    assert.equal(await api.gateAction(1,'status'),null,'unresolved scope cannot grant access');
    assert.equal(api.tabsById.get(1).url,address);
  } finally {
    query.release();
  }
  await flush();
  assert.equal(api.tabsById.get(1).url,address,'the restriction still applies in the new window');
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  api.activate(active ? 3 : 1);
  await flush();
  assert.equal(api.tabsById.get(1).url,yt,'confirmed out-of-scope tabs can return');
});

for (const stage of ['waiting','continue']) test(`an active-only Advanced delay preserves ${stage} across a window move`,async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',times1:'0000-2400',days1:Array(7).fill(true),
    activeBlock1:true,activeTabMode1:'1',blockURL1:'delayed.html?$S&$U',delaySecs1:'8',delayCancel1:true,delayAutoLoad1:false},
  {source:'profile',now:now()});
  const api=browserFixture([tab(1,yt,{status:'complete'}),tab(2,'https://outside.invalid/',{windowId:2,active:true})]);
  const {live,step,flush}=await setup(t,config,api);
  await step(stage==='waiting'?3:8);
  const address=api.tabsById.get(1).url, status=()=>api.gateAction(1,'status');
  assert.equal((await status()).state,stage);
  const moved=api.tabsById.get(1);
  api.tabsById.delete(1);
  api.tabs.onDetached.emit(1,{oldWindowId:1});
  await step(4); // A scan during detachment need not list the tab.
  const query=holdFirstRead(api.tabs,'query');
  api.tabsById.set(1,{...moved,windowId:2});
  api.tabs.onAttached.emit(1,{newWindowId:2});
  await query.entered;
  try {
    api.activate(1); // Activation may arrive before the new window focus.
    assert.equal(await status(),null);
    assert.equal(await api.gateAction(1,'continue'),null);
    assert.equal(api.tabsById.get(1).url,address);
    api.windows.getLastFocused=async()=>({id:2,focused:true});
    api.windows.onFocusChanged.emit(2);
    await live.customBlockInfo(1,yt);
  } finally {
    query.release();
  }
  await flush();
  assert.equal(api.tabsById.get(1).url,address);
  assert.equal((await status()).state,stage);
  if (stage==='waiting') {
    assert.equal((await status()).waitSeconds,5,'the move neither charges nor restarts the countdown');
    await step(5);
    assert.equal((await status()).state,'continue');
  }
  await api.gateAction(1,'continue');
  await flush();
  assert.equal(api.tabsById.get(1).url,yt);
});

for (const kind of ['entry','repeat']) test(`a background-only Website ${kind} wait can be started and continued in focus`,async t=>{
  const config=fixture(), wait=config.rules.find(rule=>rule.kind===kind);
  config.rules=[config.rules.find(rule=>rule.id==='yt-short'),wait];
  config.sites[0].tabScope='background';
  Object.assign(wait,{autoStart:false,requireFocus:true,autoContinue:false},
    kind==='repeat' ? {interval:0.1,waitSeconds:8} : {seconds:8});
  const outside='https://outside.invalid/';
  const api=browserFixture([tab(1,yt,{audible:true}),tab(2,outside)]);
  const {live,step,flush}=await setup(t,config,api);
  const status=()=>api.gateAction(1,'status');
  await step(10);
  assert.equal(api.tabsById.get(1).url,yt,'a focused tab does not acquire a new background wait');
  assert.equal(balances(live)[0],40);

  api.activate(2);
  await flush();
  if (kind==='repeat') await step(6);
  const address=api.tabsById.get(1).url;
  assert.equal(gate(address).url,yt);
  assert.equal((await status()).state,'click');
  const balance=balances(live)[0];

  api.activate(1);
  await flush();
  assert.equal(api.tabsById.get(1).url,address,'selecting the gate must not return to the website');
  assert.equal((await api.gateAction(1,'start')).state,'waiting');
  await step(3);
  assert.equal((await status()).waitSeconds,5);
  api.activate(2);
  await flush();
  await step(10);
  assert.equal((await status()).state,'click','the wait still resets when focus is lost');
  api.activate(1);
  await flush();
  assert.equal((await api.gateAction(1,'start')).waitSeconds,8);
  await step(8);
  assert.equal((await status()).state,'continue');
  api.activate(2);
  await flush();
  api.activate(1);
  await flush();
  assert.equal((await status()).state,'continue','reselecting the tab can still reach Continue');
  await api.gateAction(1,'continue');
  await flush();
  assert.equal(api.tabsById.get(1).url,yt);

  api.change(1,{audible:true});
  await flush();
  await step(10);
  assert.equal(balances(live)[0],balance,'focused use still does not count');
  api.activate(2);
  await flush();
  await step(5);
  assert.equal(api.tabsById.get(1).url,yt,'returning to background preserves admission to this visit');
  assert.ok(balances(live)[0]<balance,'background audio counts again');
  if (kind==='repeat') {
    await step(1);
    assert.equal((await status()).state,'click','a new interruption takes a full interval');
  } else {
    api.activate(1);
    await flush();
    api.activate(2);
    await flush();
    assert.equal((await status()).state,'click','the normal entry delay still applies to the next visit');
  }
});

test('a selected background gate keeps its surviving delay and Continue across a schedule boundary',async t=>{
  const start=new Date(2026,11,7,12,59,50).getTime();
  const config=fixture(), entry=config.rules.find(rule=>rule.kind==='entry');
  Object.assign(entry,{name:'Surviving delay',seconds:60,requireFocus:true,autoStart:false,autoContinue:false});
  config.sites[0].tabScope='background';
  config.rules=[entry,
    {...entry,id:'expiring',name:'Ending delay',schedule:[{days:[1],start:'00:00',end:'13:00'}]},
    {...entry,id:'later',name:'New delay',seconds:180,schedule:[{days:[1],start:'13:00',end:'14:00'}]},
  ];
  const api=browserFixture([tab(1,yt,{active:false}),tab(2,'https://outside.invalid/',{active:true})]);
  const {step,flush}=await setup(t,config,api,{start});
  const address=api.tabsById.get(1).url, status=()=>api.gateAction(1,'status');
  assert.equal(gate(address).url,yt);
  api.activate(1);
  await flush();
  assert.deepEqual((await api.gateAction(1,'start')).gateNames,['Surviving delay + Ending delay']);
  await step(10);
  assert.equal(api.tabsById.get(1).url,address);
  const surviving=await status();
  assert.equal(surviving.state,'waiting');
  assert.deepEqual(surviving.gateNames,['Surviving delay']);
  assert.equal(surviving.waitSeconds,50);
  await step(49);
  assert.equal((await status()).waitSeconds,1);
  await step(1);
  assert.equal((await status()).state,'continue');
  await api.gateAction(1,'continue');
  assert.equal(api.tabsById.get(1).url,yt);
});

for (const blockAction of ['block','close'])
test(`a scoped sibling's ${blockAction} does not release the selected background wait`,async t=>{
  const start=new Date(2026,11,7,12,59,50).getTime();
  const config=fixture(), entry=config.rules.find(rule=>rule.kind==='entry');
  Object.assign(entry,{seconds:60,requireFocus:true,autoStart:false,autoContinue:false});
  Object.assign(config.sites[0],{tabScope:'background',blockAction});
  config.rules=[entry,{id:'hours',kind:'block',name:'Hours',enabled:true,members:['youtube'],
    schedule:[{days:[1],start:'13:00',end:'14:00'}]}];
  const api=browserFixture([tab(1,yt,{active:false}),tab(2,other),tab(3,'https://outside.invalid/',{active:true})]);
  const {step,flush}=await setup(t,config,api,{start});
  const status=id=>api.gateAction(id,'status'), address=api.tabsById.get(1).url;
  api.activate(1);
  await flush();
  assert.equal((await api.gateAction(1,'start')).waitSeconds,60);
  await step(10);
  assert.equal(api.tabsById.get(1).url,address);
  assert.equal((await status(1)).waitSeconds,50);
  if (blockAction==='block') assert.equal((await status(2)).state,'blocked');
  else assert.equal(api.tabsById.has(2),false);
  await step(49);
  assert.equal((await status(1)).waitSeconds,1);
  await step(1);
  assert.equal((await status(1)).state,'continue');
  await api.gateAction(1,'continue');
  assert.equal(api.tabsById.get(1).url,yt);
  if (blockAction==='block') assert.equal((await status(2)).state,'blocked');
});

for (const scope of ['any','background'])
test(`an expiring delay preserves the surviving ${scope==='any'?'all-tabs':'background'} wait policy`,async t=>{
  const start=new Date(2026,11,7,12,59,50).getTime(), background=scope==='background';
  const config=fixture(), entry=config.rules.find(rule=>rule.kind==='entry');
  config.sites[0].tabScope=scope;
  Object.assign(entry,{name:'Surviving delay',seconds:background?8:60,requireFocus:true,autoStart:false,autoContinue:background});
  config.rules=[entry,{...entry,id:'expiring',name:'Ending delay',autoContinue:false,
    schedule:[{days:[1],start:'00:00',end:'13:00'}]}];
  const api=browserFixture([tab(1,yt,{active:!background}),tab(2,'https://outside.invalid/',{active:background})]);
  const {step,flush}=await setup(t,config,api,{start});
  const status=()=>api.gateAction(1,'status');
  if (background) {api.activate(1); await flush();}
  await api.gateAction(1,'start');
  if (background) {
    await step(8);
    assert.equal((await status()).state,'continue');
    await step(2);
    assert.equal(api.tabsById.get(1).url,yt,'the surviving rule does not require Continue');
  } else {
    await step(10);
    assert.equal((await status()).state,'waiting');
    assert.equal((await status()).waitSeconds,50);
    await step(50);
    assert.equal((await status()).state,'continue');
  }
});

for (const editedWait of [false,true]) test(`a settings save ${editedWait?'replaces a changed wait':'retains a paid background visit in focus'}`,async t=>{
  const config=fixture(), entry=config.rules.find(rule=>rule.kind==='entry'), allowance=config.rules.find(rule=>rule.id==='yt-short');
  config.sites.push({...config.sites[0],id:'all-tabs',name:'All tabs',basis:'open'});
  config.sites[0].tabScope='background';
  Object.assign(entry,{seconds:8,requireFocus:true,autoStart:true,autoContinue:false});
  Object.assign(allowance,{members:['all-tabs'],timer:{visible:true,anchor:'0',offsetX:'2',offsetY:'2'}});
  config.rules=[entry,allowance];
  const api=browserFixture([tab(1,yt,{active:false}),tab(2,'https://outside.invalid/',{active:true})]);
  const {live,step,flush}=await setup(t,config,api);
  api.activate(1);
  await flush();
  await step(8);
  assert.equal((await api.gateAction(1,'status')).state,'continue');
  await api.gateAction(1,'continue');
  assert.equal(api.tabsById.get(1).url,yt);

  const next=structuredClone(config);
  Object.assign(next.rules[1].timer,{anchor:'4',offsetX:'8',offsetY:'12'});
  if (editedWait) next.rules[0].seconds=12;
  await live.configure(next);
  assert.equal(api.tabsById.get(1).url,yt,'settings do not start an out-of-scope wait');
  api.activate(2);
  await flush();
  if (editedWait) assert.equal((await api.gateAction(1,'status')).waitSeconds,12);
  else assert.equal(api.tabsById.get(1).url,yt,'the original visit remains admitted in the background');
});

test('the live gate forecasts the hard opening without extending background scope',async t=>{
  const start=new Date(2026,11,7,13).getTime(), opening=start+120_000;
  const config=fixture(), entry=config.rules.find(rule=>rule.kind==='entry');
  config.sites.push({...config.sites[0],id:'active',name:'Active tabs',tabScope:'active'});
  config.sites[0].tabScope='background';
  Object.assign(entry,{seconds:90,requireFocus:true,autoStart:true,autoContinue:true});
  config.rules=[entry,
    {id:'background-hours',name:'Background hours',kind:'block',enabled:true,members:['youtube'],
      schedule:[{days:[1],start:'13:01',end:'14:00'}]},
    {id:'active-hours',name:'Active hours',kind:'block',enabled:true,members:['active'],
      schedule:[{days:[1],start:'13:00',end:'13:02'}]},
  ];
  const api=browserFixture([tab(1,yt,{active:false}),tab(2,'https://outside.invalid/',{active:true})]);
  const {step,flush}=await setup(t,config,api,{start});
  const status=()=>api.gateAction(1,'status');
  assert.equal((await status()).state,'click');
  api.activate(1);
  await flush();
  assert.equal((await status()).state,'blocked');
  assert.equal((await status()).nextTime,opening);
  await step(89);
  assert.equal((await status()).nextTime,opening);
  await step(30);
  assert.equal((await status()).state,'blocked');
  await step(1);
  assert.equal(api.tabsById.get(1).url,yt);
});

test('installing a later Advanced delay gate does not end an earlier filter’s post-load grace',async t=>{
  const {config}=migrateLegacy({numSets:'2',sites1:'youtube.com',sites2:'youtube.com',days1:Array(7).fill(true),days2:Array(7).fill(true),
    times1:'0000-2400',times2:'0000-2400',activeBlock1:true,activeBlock2:true,applyFilter1:true,waitSecs1:'120',
    blockURL2:'delayed.html?$S&$U',delaySecs2:'60',delayCancel2:false,delayAutoLoad2:true,delayFirst2:false},
    {source:'profile',now:now()});
  const api=browserFixture([tab(1,yt,{status:'complete'})]);
  const {step,flush}=await setup(t,config,api);
  await flush();
  const address=api.tabsById.get(1).url;
  assert.equal(gate(address).url,yt);
  assert.equal((await api.gateAction(1,'status')).state,'waiting');
  await step(30);
  assert.equal((await api.gateAction(1,'status')).waitSeconds,30);
  await step(29);
  assert.equal(api.tabsById.get(1).url,address);
  await step(1);
  assert.equal(api.tabsById.get(1).url,yt);
});

for (const activeTabMode1 of ['0','2']) test(`an Advanced Continue survives a settings save and renews after expiry (tab mode ${activeTabMode1})`,async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',times1:'0000-2400',days1:Array(7).fill(true),
    activeBlock1:true,activeTabMode1,blockURL1:'delayed.html?$S&$U',delaySecs1:'8',delayCancel1:true,
    delayAutoLoad1:false,delayFirst1:true,delayFirstMode1:'0',delayAllowMins1:'1'}, {source:'profile',now:now()});
  const api=browserFixture([tab(1,yt),tab(2,'https://outside.invalid/')]);
  const {live,step,flush}=await setup(t,config,api);
  api.activate(2);
  await flush();
  const address=api.tabsById.get(1).url, status=()=>api.gateAction(1,'status');
  assert.equal(gate(address).url,yt);
  api.activate(1);
  await flush();
  await step(8);
  assert.equal((await status()).state,'continue');
  api.activate(2);
  await flush();
  const renamed=structuredClone(config);
  renamed.legacy.options.setName1='Renamed';
  await live.configure(renamed);
  await flush();
  assert.equal(api.tabsById.get(1).url,address);
  assert.equal((await status()).state,'continue');
  api.activate(1);
  await flush();
  await step(60);
  assert.equal(api.tabsById.get(1).url,address);
  assert.equal((await status()).state,'waiting');
  assert.equal((await status()).waitSeconds,8);
  await step(8);
  await api.gateAction(1,'continue');
  assert.equal(api.tabsById.get(1).url,yt);
});

test('selecting an inactive-only Advanced delay permits its focus check and Continue',async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',times1:'0000-2400',days1:Array(7).fill(true),
    activeBlock1:true,activeTabMode1:'2',blockURL1:'delayed.html?$S&$U',delaySecs1:'8',delayCancel1:true,
    delayAutoLoad1:false,delayFirst1:true,delayFirstMode1:'0',delayAllowMins1:'1'}, {source:'profile',now:now()});
  const api=browserFixture([tab(1,yt),tab(2,'https://outside.invalid/')]);
  const {live,step,flush}=await setup(t,config,api);
  assert.equal(api.tabsById.get(1).url,yt,'a foreground tab does not acquire a new inactive-only delay');
  api.activate(2);
  await flush();
  const address=api.tabsById.get(1).url, status=()=>api.gateAction(1,'status');
  assert.equal(gate(address).url,yt);
  assert.equal((await status()).state,'click');
  api.activate(1);
  await flush();
  assert.equal(api.tabsById.get(1).url,address);
  assert.equal((await status()).state,'waiting');
  await step(3);
  assert.equal((await status()).waitSeconds,5);
  await live.configure(structuredClone(config));
  assert.equal((await status()).waitSeconds,5,'an unchanged policy preserves the running focused delay');
  api.activate(2);
  await flush();
  await step(4);
  assert.equal((await status()).state,'click');
  api.activate(1);
  await flush();
  assert.equal((await status()).waitSeconds,8);
  await step(7);
  assert.equal((await status()).waitSeconds,1);
  await step(1);
  assert.equal((await status()).state,'continue');
  await api.gateAction(1,'continue');
  assert.equal(api.tabsById.get(1).url,yt);
  api.activate(2);
  await flush();
  assert.equal(api.tabsById.get(1).url,yt,'switching away preserves the earned admission');
});

for (const variant of ['Website entry','Website repeat','converted entry']) for (const stage of ['waiting','continue'])
test(`a scoped ${variant} wait preserves ${stage} across a window move without requiring focus`,async t=>{
  const repeat=variant==='Website repeat', outside='https://outside.invalid/';
  const config=fixture(), rule=config.rules.find(rule=>rule.kind===(repeat?'repeat':'entry'));
  config.rules=[rule];
  Object.assign(config.sites[0],{basis:'open',tabScope:repeat?'background':'active'});
  Object.assign(rule,{autoContinue:false,requireFocus:false},repeat ? {interval:0.1,waitSeconds:8} : {
    seconds:8,legacyEntry:variant==='converted entry',
  });
  const api=browserFixture([tab(1,yt,{active:!repeat}),tab(2,outside,{active:repeat}),tab(3,outside,{windowId:2,active:repeat})]);
  const {live,advance,step,flush}=await setup(t,config,api);
  if (repeat) await step(6);
  const status=()=>api.gateAction(1,'status'), address=api.tabsById.get(1).url;
  assert.equal(gate(address).url,yt);
  assert.equal((await status()).repeat,repeat);
  await api.gateAction(1,'start');
  await step(stage==='waiting' ? 3 : 8);
  assert.equal((await status()).state,stage);
  const moved=api.tabsById.get(1);
  api.tabsById.delete(1);
  api.tabs.onDetached.emit(1,{oldWindowId:1});
  await step(4);
  const query=holdFirstRead(api.tabs,'query');
  api.tabsById.set(1,{...moved,windowId:2});
  api.tabs.onAttached.emit(1,{newWindowId:2});
  await query.entered;
  try {
    api.activate(repeat ? 3 : 1);
    api.windows.getLastFocused=async()=>({id:2,focused:true});
    api.windows.onFocusChanged.emit(2);
    advance(2);
    assert.equal(await api.gateAction(1,'continue'),null,'a move does not grant access before scope is known');
    assert.equal(api.tabsById.get(1).url,address);
  } finally {
    query.release();
  }
  await flush();
  assert.equal(api.tabsById.get(1).url,address);
  assert.equal((await status()).state,stage);
  if (stage==='waiting') {
    assert.equal((await status()).waitSeconds,5,'unknown scope pauses the running wait without restarting it');
    await step(5);
    assert.equal((await status()).state,'continue');
  }
  await api.gateAction(1,'continue');
  assert.equal(api.tabsById.get(1).url,yt);
});

for (const requireFocus of [false,true]) test(`a moved Website wait ${requireFocus?'does not assume focus':'ends when the destination is out of scope'}`,async t=>{
  const config=fixture(), rule=config.rules.find(rule=>rule.kind==='entry');
  config.rules=[rule];
  Object.assign(config.sites[0],{tabScope:'active'});
  Object.assign(rule,{seconds:8,requireFocus,autoContinue:false});
  const api=browserFixture([tab(1,yt),tab(2,'https://outside.invalid/',{windowId:2,active:!requireFocus})]);
  const {step,flush}=await setup(t,config,api);
  await api.gateAction(1,'start');
  await step(3);
  assert.equal((await api.gateAction(1,'status')).waitSeconds,5);
  api.tabs.onDetached.emit(1,{oldWindowId:1});
  Object.assign(api.tabsById.get(1),{windowId:2,active:requireFocus});
  api.tabs.onAttached.emit(1,{newWindowId:2});
  api.windows.getLastFocused=async()=>({id:2,focused:true});
  api.windows.onFocusChanged.emit(2);
  await flush();
  if (!requireFocus) {
    assert.equal(api.tabsById.get(1).url,yt);
    api.activate(1);
    await flush();
  }
  const status=await api.gateAction(1,'status');
  assert.equal(status.state,'click');
  assert.equal(status.waitSeconds,8);
});

test('an Advanced URL regex gates about:config and only offers a manual return',async t=>{
  const {config}=migrateLegacy({numSets:'1',regexpBlock1:'^about:config$',times1:'1400-1411',days1:Array(7).fill(true),
    activeBlock1:true,blockURL1:'blocked.html?$S&$U',reloadSecs1:'1'},{now:now()});
  const url='about:config';
  const api=browserFixture([tab(1,url)]);
  const first=await setup(t,config,api);
  const address=api.tabsById.get(1)?.url;
  assert.equal(gate(address).url,url);
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  await first.live.stop();
  api.open(tab(2,address)); // Exact copied fragment, but not the original tab.
  const {step,flush}=await setup(t,config,api,{start:first.clock(),checkpoint:first.live.checkpoint()});
  assert.equal(await api.gateAction(2,'reopen'),null);
  await step(1);
  assert.equal(api.tabsById.get(1).url,address,'blocked retry cannot reopen about:config');
  await step(59);
  assert.equal((await api.gateAction(1,'reopen',{url:'https://unrelated.example/'})).state,'privileged-open');
  assert.equal(api.tabsById.get(1).url,address);
  assert(!api.updates.some(update=>update.url===url||update.url==='https://unrelated.example/'));
  api.navigate(1,url);
  await flush();
  assert.equal(api.tabsById.get(1).url,url);
});

for (const status of ['loading','complete']) test(`a disabled Advanced keyword does not delay an enabled block or read its body (${status})`,async t=>{
  const {config}=migrateLegacy({numSets:'2',sites1:'youtube.com',sites2:'youtube.com ~BodyMarker',times1:'0000-2400',times2:'0000-2400',
    days1:Array(7).fill(true),days2:Array(7).fill(true),disable2:true,showKeyword2:true,activeBlock1:true,activeBlock2:true,
    blockURL2:'https://redirect.example/lb-custom?keyword=$K'},{now:now()});
  const api=browserFixture([tab(1,yt,{status,text:'Private text with BodyMarker'})]);
  await setup(t,config,api);
  assert.equal(gate(api.tabsById.get(1).url).url,yt);
  assert.equal((await api.gateAction(1,'status')).state,'blocked');
  assert.equal(api.messages.some(message=>message.type==='website-page-info' && message.text),false);
  const session=await api.sessions.getTabValue(1,gateSessionKey);
  assert.doesNotMatch(JSON.stringify(session ?? null),/Private text|BodyMarker/);
});

test('saving or restarting a disabled Advanced set keeps only its referrer decision in an overlapping gate',async t=>{
  const {config}=migrateLegacy({
    numSets:'2',sites1:'youtube.com ~GateMarker',sites2:'youtube.com >source.invalid ~DisabledMarker',
    showKeyword1:true,showKeyword2:true,blockURL2:'https://redirect.example/lb-custom?keyword=$K',
    activeBlock1:true,activeBlock2:true,times1:'0000-2400',times2:'0000-2400',days1:Array(7).fill(true),days2:Array(7).fill(true),
  },{now:now()});
  const document={status:'complete',text:'Private body with GateMarker and DisabledMarker',referrer:'https://source.invalid/ref'};
  const api=browserFixture([tab(1,yt,document)]);
  const first=await setup(t,config,api);
  const address=api.tabsById.get(1).url;
  const old=await api.sessions.getTabValue(1,gateSessionKey);
  const evidence=old.matches.find(entry=>entry[6]==='DisabledMarker');
  assert.equal(evidence[4],'DisabledMarker');
  const check=async (id,target)=>{
    assert.equal(gate(api.tabsById.get(id).url).url,target);
    assert.equal((await api.gateAction(id,'status')).keyword,'GateMarker');
    const proof=await api.sessions.getTabValue(id,gateSessionKey);
    assert.deepEqual(proof.matches.find(entry=>entry[0]===evidence[0]),[evidence[0],evidence[1],null,true]);
    assert.doesNotMatch(JSON.stringify(proof),/DisabledMarker|Private body|source\.invalid/);
  };
  const disabled=structuredClone(config);
  disabled.legacy.options.disable2=true;
  await first.live.transaction(()=>({config:disabled}));
  assert.equal(api.tabsById.get(1).url,address);
  await check(1,yt);
  api.open(tab(2,other,document));
  await first.flush();
  assert.ok(api.messages.some(message=>message.id===2 && message.type==='website-page-info' && message.text),
    'the enabled selector still reads the new document');
  await check(2,other);

  await first.live.stop();
  await api.sessions.setTabValue(1,gateSessionKey,old);
  await setup(t,disabled,api,{checkpoint:first.live.checkpoint()});
  assert.equal(api.tabsById.get(1).url,address);
  await check(1,yt);
});

test('disabled Advanced referrer decisions count already-open tabs on restart without holding enabled blocks',async t=>{
  const {config}=migrateLegacy({numSets:'2',sites1:'>source.invalid ~CountingMarker',limitMins1:'10',limitPeriod1:'3600',disable1:true,
    sites2:'youtube.com',times2:'0000-2400',days1:Array(7).fill(true),days2:Array(7).fill(true),
    activeBlock1:true,activeBlock2:true},{now:now()});
  const first=await setup(t,config,browserFixture([]));
  await first.live.stop();
  const article='https://article.invalid/read';
  const api=browserFixture([tab(1,article,{status:'complete',referrer:'https://source.invalid/previous'}),
    tab(2,yt,{status:'loading'})]);
  const {live,step}=await setup(t,config,api,{checkpoint:first.live.checkpoint()});
  assert.equal(gate(api.tabsById.get(2).url).url,yt,'unavailable accounting metadata must not hold the enabled block');
  const request=api.messages.find(message=>message.id===1 && message.type==='website-page-info');
  assert.equal(request?.text,false,'disabled Advanced accounting requests the referrer but not the body');
  await step(3);
  const tracked=Object.values(live.snapshot()).find(site=>site.legacySet===1);
  assert.equal(api.tabsById.get(1).url,article);
  assert.equal(tracked.statistics.total,3000);
  assert.equal(Math.round(tracked.budgets[0].balance*60),597);
});

test('disabled converted fixed allowances count body and referrer matches without gating the page',async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',limitMins1:'0.05',limitPeriod1:'3600',
    days1:Array(7).fill(true),activeBlock1:true,countFocus1:false,disable1:true},{now:now()});
  const [rule]=config.rules, site=config.sites.find(site=>site.id===rule.members[0]);
  Object.assign(site,{keywords:['BodyAllowanceMarker'],keywordScope:'text',referrers:['source.invalid'],referrerMode:'allow'});
  const article={status:'complete',text:'BodyAllowanceMarker'};
  const api=browserFixture([tab(1,yt,article)]);
  const {live,step,flush}=await setup(t,config,api);
  assert.ok(api.messages.some(message=>message.type==='website-page-info' && message.text));
  await step(3);
  assert.equal(api.tabsById.get(1).url,yt,'exhaustion cannot enable the disabled rule');
  assert.equal(live.snapshot()[site.id].budgets[0].balance,0);
  const counted=()=>live.checkpoint().statistics[rule.id].total;
  assert.equal(counted(),3000);
  api.change(1,{...article,url:other,referrer:'https://source.invalid/previous'});
  await flush();
  await step(2);
  assert.equal(counted(),3000,'a referrer exemption still applies when disabled');
  api.change(1,{...article,url:thirdRoute,text:'No match',referrer:''});
  await flush();
  await step(2);
  assert.equal(counted(),3000,'the URL alone does not qualify');
  api.change(1,{...article,url:yt,referrer:''});
  await flush();
  const enabled=structuredClone(config);
  enabled.rules.find(candidate=>candidate.id===rule.id).enabled=true;
  await live.configure(enabled);
  assert.equal(gate(api.tabsById.get(1).url).url,yt,'enabling the rule preserves the exhausted allowance');
});

test('a custom page forecasts all overlapping restrictions on a fresh navigation',async t=>{
  const destination='https://break.example/lb-custom';
  const start=now()-15*minute;
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',times1:'1400-1500',days1:Array(7).fill(true),
    activeBlock1:false,blockURL1:destination},{now:start});
  config.sites.push({...fixture().sites[0],id:'overlap',name:'Overlapping block',blockAction:'block'});
  config.rules.push({id:'overlap-block',name:'Overlapping block',kind:'block',enabled:true,members:['overlap'],
    schedule:[{days:[0,1,2,3,4,5,6],start:'14:30',end:'16:00'}]});
  const api=browserFixture([tab(1,yt),tab(2,'about:blank')]);
  const {live,step,flush}=await setup(t,config,api,{start});
  await step(10*60);
  api.navigate(2,other);
  await flush();
  assert.equal(api.tabsById.get(1).url,yt,'the existing document does not owe the navigation-only redirect');
  assert.equal(api.tabsById.get(2).url,destination);
  const info=await live.customBlockInfo(2,destination);
  const release=new Date(2026,11,10,16,0);
  assert.equal(info.unblockTime,release.toLocaleString(undefined,{weekday:'short',hour:'numeric',minute:'2-digit',second:'2-digit'}));
  await step(55*60);
  api.navigate(2,other);
  await flush();
  assert.equal(gate(api.tabsById.get(2).url).url,other);
  assert.equal((await api.gateAction(2,'status')).nextTime,release.getTime());
  await step(60*60);
  assert.equal(api.tabsById.get(2).url,other);
});

test('the gate forecast ignores a Classic password restriction admitted on this tab only',async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',times1:'1400-1500',days1:Array(7).fill(true),activeBlock1:true,
    blockURL1:'password.html?$S&$U',passwordRequire1:'3',passwordSetSpec1:'tab password'},{now:now()});
  config.sites.push({...fixture().sites[0],id:'overlap',name:'Overlapping block',blockAction:'block'});
  config.rules.push({id:'overlap-block',name:'Overlapping block',kind:'block',enabled:true,members:['overlap'],
    schedule:[{days:[0,1,2,3,4,5,6],start:'14:11',end:'14:20'}]});
  const api=browserFixture([tab(1,yt),tab(2,other)]);
  const {step,flush}=await setup(t,config,api);
  await api.gateAction(1,'password',{password:'tab password'});
  await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal((await api.gateAction(2,'status')).state,'blocked');
  await step(60);
  const [admitted,restricted]=await Promise.all([api.gateAction(1,'status'),api.gateAction(2,'status')]);
  assert.equal(admitted.state,'blocked');
  assert.equal(admitted.nextTime,now()+10*minute);
  assert.equal(restricted.nextTime,now()+50*minute);
});

for (const route of [yt+'#section','https://www.youtube.com/feed/subscriptions?sort=new'])
for (const order of ['history event first','tabs event first','blur before URL events']) test(`Android counts the current document's focus after ${route.includes('#') ? 'a fragment' : 'pushState'} (${order})`,async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',regexpBlock1:'^https://www\\.youtube\\.com/',
    limitMins1:'10',limitPeriod1:'3600',days1:Array(7).fill(true),countFocus1:true,useDocFocus:true},{now:now()});
  const api=browserFixture([tab(1,yt,{status:'complete'})]);
  api.runtime.getPlatformInfo=async()=>({os:'android'});
  const {live,step,flush,advance}=await setup(t,config,api);
  const focus=(type,url,senderURL,documentId,value)=>api.runtime.onMessage.emit({type,url,documentId,focus:value},
    {frameId:0,url:senderURL,tab:{...api.tabsById.get(1),url:senderURL}});
  const original=api.documentId(1), fragment=route.includes('#');
  const remaining=()=>Math.round(Object.values(live.snapshot()).find(site=>site.legacySet===1).budgets[0].balance*60);
  focus('website-loaded',yt,yt,original,true);
  await step(2);
  assert.equal(remaining(),598);
  if (order==='blur before URL events') {
    api.tabsById.get(1).url=route;
    focus('website-focus',route,yt,original,false);
    advance(2);
    await live.customBlockInfo(1,route); // Drain the blur without a scan or history event.
    assert.equal(remaining(),598,'focus stops counting before the browser reports the route');
  }
  if (order!=='history event first') api.change(1,{url:route,status:'complete'},false);
  else api.tabsById.get(1).url=route;
  if (order==='blur before URL events') {
    advance(2);
    await live.customBlockInfo(1,route);
    assert.equal(remaining(),598,'a tabs URL update must not lose the confirmed blur');
  }
  (fragment ? api.webNavigation.onReferenceFragmentUpdated : api.webNavigation.onHistoryStateUpdated).emit({tabId:1,frameId:0,url:route});
  if (order!=='blur before URL events') focus('website-focus',route,yt,original,false);
  await flush();
  await step(2);
  assert.equal(remaining(),598,'a blur is valid despite the sender retaining its original address');
  api.navigate(1,route);
  api.change(1,{status:'complete'});
  await flush();
  focus('website-focus',route,route,original,false);
  await flush();
  await step(2);
  assert.equal(remaining(),598,'a replacement document does not inherit the old focus');
  focus('website-loaded',route,route,api.documentId(1),true);
  focus('website-focus',route,route,original,false);
  await flush();
  await step(2);
  assert.equal(remaining(),596,'a late blur from the replaced document cannot stop accounting');
});

test('Android samples actual document focus after the background has restarted',async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',regexpBlock1:'^https://www\\.youtube\\.com/',
    limitMins1:'10',limitPeriod1:'3600',days1:Array(7).fill(true),countFocus1:true,useDocFocus:true},{source:'profile',now:now()});
  const api=browserFixture([tab(1,yt,{status:'complete', documentFocused:true})]);
  api.runtime.getPlatformInfo=async()=>({os:'android'});
  const remaining=live=>Math.round(Object.values(live.snapshot()).find(site=>site.legacySet===1).budgets[0].balance*60);
  const first=await setup(t,config,api);
  await first.step(2);
  assert.equal(remaining(first.live),598);
  await first.live.stop();
  const current=api.tabsById.get(1);
  current.documentFocused=false; // The blur happened before the new listener existed.
  const {live,step}=await setup(t,config,api,{start:first.clock(),checkpoint:first.live.checkpoint()});
  await step(3);
  assert.equal(remaining(live),598,'the selected tab is not necessarily focused on Android');
  current.documentFocused=true;
  api.runtime.onMessage.emit({type:'website-focus',url:yt,documentId:api.documentId(1),focus:true},{frameId:0,url:yt,tab:current});
  await step(2);
  assert.equal(remaining(live),596);
});

test('Android requires observed focus for a converted allowance, including after entering Reader View',async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',limitMins1:'10',limitPeriod1:'3600',
    days1:Array(7).fill(true),activeBlock1:true,countFocus1:true,useDocFocus:true},{now:now()});
  const api=browserFixture([tab(1,yt,{status:'complete'})]);
  api.runtime.getPlatformInfo=async()=>({os:'android'});
  const {live,step,flush}=await setup(t,config,api);
  const remaining=()=>Math.round(live.snapshot()[config.rules[0].members[0]].budgets[0].balance*60);
  await step(2);
  assert.equal(remaining(),600,'the selected tab has not yet reported focus');
  api.runtime.onMessage.emit({type:'website-focus',url:yt,documentId:api.documentId(1),focus:true},
    {frameId:0,url:yt,tab:api.tabsById.get(1)});
  await flush();
  await step(2);
  assert.equal(remaining(),598);
  const reader='about:reader?url='+encodeURIComponent(yt);
  api.change(1,{url:reader,status:'complete'});
  await flush();
  await step(3);
  assert.equal(api.tabsById.get(1).url,reader);
  assert.equal(remaining(),598,'Reader has no receiver to establish its own focus');
});

test('correcting rejected custom CSS releases its gate but not an unavailable receiver',async t=>{
  const {config}=migrateLegacy({numSets:'1',sites1:'youtube.com',times1:'0000-2400',days1:Array(7).fill(true),activeBlock1:true,
    applyFilter1:true,filterName1:'custom',filterCustom1:'not a CSS filter'},{now:now()});
  const api=browserFixture([tab(1,yt,{status:'complete'}),tab(2,other,{status:'complete'})]);
  const send=api.tabs.sendMessage, attempts=[];
  api.tabs.sendMessage=(id,message)=>{
    if (message.type!=='website-filter'||!message.filter) return send(id,message);
    attempts.push([id,message.custom]);
    return id===1 ? {accepted:message.custom==='contrast(150%)'} : undefined;
  };
  const first=await setup(t,config,api);
  const rejected=api.tabsById.get(1).url, unavailable=api.tabsById.get(2).url;
  assert.equal(gate(rejected).url,yt);
  assert.equal(gate(unavailable).url,other);
  await first.live.stop();
  const {live,flush}=await setup(t,config,api,{start:first.clock(),checkpoint:first.live.checkpoint()});
  await live.configure({...config,legacy:{...config.legacy,options:{...config.legacy.options,filterCustom1:'contrast(150%)'}}});
  await flush();
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(api.tabsById.get(2).url,unavailable);
  assert.deepEqual(attempts,[[1,'not a CSS filter'],[2,'not a CSS filter'],[1,'contrast(150%)']]);
});
