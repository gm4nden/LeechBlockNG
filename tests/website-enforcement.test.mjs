import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createEnforcement} from '../website/enforcement.mjs';
import {sampleConfig} from '../prototype/sample.mjs';

const minute = 60_000;
const now = () => new Date(2026,11,10,14,10).getTime();
const gateURL = 'moz-extension://test/website/gate.html';
const yt = 'https://www.youtube.com/watch?v=one';
const other = 'https://www.youtube.com/watch?v=two';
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
  const updates = [], messages = [], badge = new Map();
  const api = {
    runtime:{getURL:path=>`moz-extension://test/${path}`,onMessage:signal()},
    tabs:{onCreated:signal(),onUpdated:signal(),onRemoved:signal(),onActivated:signal(),onDetached:signal(),onAttached:signal(),onReplaced:signal(),
      async query() { return [...tabs.values()].map(t=>structuredClone(t)); },
      async update(id,patch) {
        const before = tabs.get(id);
        if (!before) throw Error('tab gone');
        if (patch.url && api.refuseReopen && patch.url.startsWith('about:')) throw Error('privileged page');
        updates.push({id,...patch});
        const change = {...patch};
        if (patch.url) change.audible = false;
        if ('muted' in patch) { delete change.muted; change.mutedInfo={muted:patch.muted}; }
        const next = {...before,...change}; tabs.set(id,next);
        api.tabs.onUpdated.emit(id,change,structuredClone(next));
        return structuredClone(next);
      },
      async remove(id) { tabs.delete(id); api.tabs.onRemoved.emit(id,{}); },
      async sendMessage(id,message) {
        const t = tabs.get(id);
        if (!t || t.url.startsWith(gateURL)) throw Error('no receiver');
        messages.push({id,...structuredClone(message)});
        if (message.type==='website-pause-media' && t.url===message.url) return [{kind:'video',index:0,seconds:id*37,playing:t.audible}];
        if (message.type==='website-resume-media' || message.type==='website-filter') return {accepted:true};
        if (message.type==='website-page-info') return {url:t.url,title:t.title,text:t.text??'',referrer:t.referrer??''};
      },
    },
    windows:{onFocusChanged:signal(),async getLastFocused() { return {id:1,focused:api.focused}; }},
    webNavigation:{onBeforeNavigate:signal(),onCommitted:signal(),onHistoryStateUpdated:signal(),onReferenceFragmentUpdated:signal()},
    action:{async setTitle(){},async setBadgeText({text,tabId}){badge.set(tabId,text);}},
    focused:true,refuseReopen:false,tabsById:tabs,updates,messages,badge,
    change(id,patch) {
      const t = {...tabs.get(id),...patch}; tabs.set(id,t);
      api.tabs.onUpdated.emit(id,patch,structuredClone(t));
    },
    open(t) { tabs.set(t.id,t); api.tabs.onCreated.emit(structuredClone(t)); },
    activate(id) {
      for (const t of tabs.values()) if (t.windowId===tabs.get(id).windowId) t.active=t.id===id;
      api.tabs.onActivated.emit({tabId:id,windowId:tabs.get(id).windowId});
    },
    focus(value) { api.focused=value; api.windows.onFocusChanged.emit(value?1:-1); },
    navigate(id,url,history=false) {
      const t={...tabs.get(id),url}; tabs.set(id,t);
      (history?api.webNavigation.onHistoryStateUpdated:api.webNavigation.onBeforeNavigate).emit({tabId:id,frameId:0,url});
    },
    async gateAction(id,action,extra={},senderId=id) {
      const t=tabs.get(id);
      const sender={tab:structuredClone(tabs.get(senderId)),url:t.url};
      return Promise.all(api.runtime.onMessage.emit({type:'website-gate',action,...extra},sender)).then(replies=>replies.find(reply=>reply!==undefined));
    },
  };
  return api;
}

async function setup(t,config,api,{start=now(),cutoff=48*60*minute,checkpoint,moveTimer,classicOnlySets}={}) {
  let clock=start;
  const errors=[], saved=[];
  const live=createEnforcement(api,{clock:()=>clock, sleepCutoffMs:cutoff,tickMs:2**30,persist:cp=>saved.push(cp),moveTimer,classicOnlySets,onError:error=>errors.push(error)});
  t.after(async()=>{await live.stop(); assert.deepEqual(errors,[]);});
  await live.configure(config,{checkpoint});
  await live.start();
  return {live,saved,async step(seconds){clock+=seconds*1000; await live.flush();},async flush(){await live.flush();},clock:()=>clock};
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
  await step(10*60);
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
  assert.match((await api.gateAction(1,'reopen')).notice,/Firefox does not allow/);
  assert.equal(gate(api.tabsById.get(1).url).url,'about:addons');
  assert.equal(api.tabsById.get(3).url,'https://example.invalid');
});

test('visible countdowns, badge eligibility and authorized position changes are independent',async t=>{
  const config=fixture(); config.rules=config.rules.filter(r=>r.kind==='budget');
  const [short,daily]=config.rules;
  short.amount=5; short.timer={id:'short-display',visible:true,label:true,size:'3',anchor:'8',offsetX:'-10',offsetY:'-12',badge:false};
  daily.timer={id:'daily-display',visible:true,label:false,size:'1',anchor:'0',offsetX:'3',offsetY:'4'};
  config.legacy={sets:[9]};
  config.rules.push({...short,id:'classic-only',legacySet:9,amount:1});
  const api=browserFixture([tab(1,yt),tab(2,'https://example.invalid')]);
  const moves=[];
  const {live}=await setup(t,config,api,{moveTimer:(...args)=>{moves.push(args); return true;}});
  const rows=api.messages.findLast(m=>m.id===1&&m.type==='website-timer').timers;
  assert.deepEqual(rows.map(r=>[r.id,r.secsLeft,r.size,r.anchor,r.showLabel]),[['website:short-display',300,'3','8',true],['website:daily-display',10800,'1','0',false]]);
  assert.equal(api.badge.get(1),'');
  assert(!live.snapshot().youtube.budgets.some(b=>b.id==='classic-only'));
  const move={type:'website-timer-position',ruleId:short.id,anchor:'4',x:8,y:12};
  const request=async id=>Promise.all(api.runtime.onMessage.emit(move,{tab:api.tabsById.get(id),url:api.tabsById.get(id).url})).then(v=>v[0]);
  assert.deepEqual(await request(2),{saved:false});
  assert.deepEqual(await request(1),{saved:true});
  assert.deepEqual(moves,[[short.id,{anchor:'4',offsetX:'8',offsetY:'12'},1]]);
});

test('managed classic sets cannot impose an additional native gate',async t=>{
  const config=fixture();
  config.rules=config.rules.filter(rule=>rule.kind==='budget');
  const block={id:'classic-managed',kind:'block',name:'Managed classic block',legacySet:2,enabled:true,members:['youtube'],schedule:config.rules[0].schedule};
  config.rules.push(block,{...block,id:'classic-unsupported',legacySet:3});
  config.legacy={sets:[3]};
  const api=browserFixture([tab(1,yt,{audible:true})]);
  const {live,step}=await setup(t,config,api,{classicOnlySets:[2]});
  await step(60);
  assert.equal(api.tabsById.get(1).url,yt);
  assert.equal(live.snapshot().youtube.state,'allowed');
  assert.deepEqual(balances(live),[39,179]);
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
