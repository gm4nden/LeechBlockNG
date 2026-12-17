import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createEnforcement} from '../website/enforcement.mjs';

const gateURL = 'moz-extension://test/website/gate.html';
const target = 'https://news.example/article';
const settings = site => ({
  sites:[{id:'news',name:'News',patterns:['news.example'],exceptions:[],basis:'open',...site}],
  rules:[{id:'stop',name:'Stop',kind:'block',members:['news'],enabled:true,
    schedule:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'24:00'}]}],
  protection:{enabled:false,windows:[],surfaces:[]},
});

function fixture(t, privateTab = false) {
  let now = Date.UTC(2026,11,15,14), body = 'The Highlights are here.';
  const tabs = new Map((privateTab ? [1,2] : [1]).map(id => [id,{id,url:target,windowId:1,active:id===1,
    incognito:id===2,status:'complete',title:'Article',mutedInfo:{muted:false}}]));
  function event() {
    const listeners = new Set();
    return {addListener:fn=>listeners.add(fn),removeListener:fn=>listeners.delete(fn),emit:(...args)=>[...listeners].map(fn=>fn(...args))};
  }
  const onMessage = event(), onCommitted = event();
  const history = [], updates = [], filters = [], errors = [];
  const browser = {
    runtime:{getURL:path=>`moz-extension://test/${path}`,onMessage},
    history:{async addUrl({url}) { history.push(url); }},
    tabs:{query:async()=>Array.from(tabs.values(),tab=>({...tab})),
      async update(id,patch) {
        const tab = {...tabs.get(id),...patch};
        tabs.set(id,tab);
        updates.push({id,...patch});
        return {...tab};
      },
      async sendMessage(id,message) {
        if (message.type === 'website-page-info' && message.url === tabs.get(id).url)
          return {url:message.url,title:'Article',text:message.text ? body : '',referrer:''};
        if (message.type === 'website-filter') {
          filters.push(message);
          return {accepted:true};
        }
      }},
    windows:{getLastFocused:async()=>({id:1,focused:true})},
    webNavigation:{onCommitted},
  };
  const live = createEnforcement(browser,{clock:()=>now,tickMs:2**30,onError:error=>errors.push(error)});
  t.after(async()=>{await live.stop(); assert.deepEqual(errors,[]);});
  return {live,tabs,history,updates,filters,
    setBody(value) { body = value; },
    async step(delta) { now+=delta; await live.flush(); },
    commit(id) { onCommitted.emit({tabId:id,frameId:0,url:tabs.get(id).url}); },
    async gateInfo(id) {
      const tab=tabs.get(id);
      return (await Promise.all(onMessage.emit({type:'website-gate',action:'status',gateURL:tab.url},{tab,url:tab.url}))).find(Boolean);
    },
  };
}

test('a native regex-only keyword gate retries and reads fresh body text without recording private visits',async t=>{
  const f = fixture(t,true);
  const cfg = settings({regexKeyword:'\\bHighlights\\b',customMsg:'Take a break.\nCome back later.',reloadSecs:2,addHistory:true});
  cfg.general = {disableLink:true,customStyle:'#lbBlockingPage h1 { color: purple; }'};
  await f.live.configure(cfg);
  await f.live.start();
  const originalGate = f.tabs.get(1).url;
  assert.ok(originalGate.startsWith(`${gateURL}#`));
  assert.ok(f.tabs.get(2).url.startsWith(`${gateURL}#`));
  assert.deepEqual(f.history,[target]);
  const info = await f.gateInfo(1);
  assert.equal(info.customMessage,cfg.sites[0].customMsg);
  assert.equal(info.disableLink,true);
  assert.equal(info.customStyle,cfg.general.customStyle);
  assert.equal(info.reloadSeconds,2);

  f.setBody('The matching text has been removed.');
  await f.step(1999);
  assert.equal(f.tabs.get(1).url,originalGate);
  await f.step(1);
  assert.equal(f.tabs.get(1).url,target);
  assert.equal(f.tabs.get(2).url,target);
  f.commit(1);
  f.commit(2);
  await f.live.flush();
  assert.equal(f.tabs.get(1).url,target);
  assert.equal(f.tabs.get(2).url,target);
  assert.equal(f.updates.filter(({url})=>url===target).length,2);
  assert.deepEqual(f.history,[target]);
});

test('changing just native filter intensity reapplies the filter to the same document',async t=>{
  const f = fixture(t);
  const cfg = settings({blockAction:'filter',filter:'invert',filterIntensity:65});
  await f.live.configure(cfg);
  await f.live.start();
  assert.deepEqual(f.filters.at(-1),{type:'website-filter',filter:'invert',intensity:65});
  const updated = structuredClone(cfg);
  updated.sites[0].filterIntensity=0;
  await f.live.configure(updated);
  assert.deepEqual(f.filters.at(-1),{type:'website-filter',filter:'invert',intensity:0});
  assert.deepEqual(f.updates,[]);
});
