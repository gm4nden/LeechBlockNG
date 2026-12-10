import {createEngine} from '../prototype/simulation.mjs';
import {compileSchedule, scheduleActive, nextScheduleChange} from '../prototype/simulation-time.mjs';
import {matchesPage} from '../prototype/matching.mjs';
import {passwordProofs} from '../prototype/demo-credentials.mjs';

const MANAGEMENT = /^about:(addons|support|profiles|debugging)(?:[?#]|$)/i;
const webPage = url => typeof url === 'string' && /^https?:\/\//i.test(url);
const targetPage = url => webPage(url) || typeof url === 'string' && MANAGEMENT.test(url);
const gates = new Set(['click', 'waiting', 'continue']);
const fields = ['url', 'title', 'referrer', 'text', 'private', 'focused', 'audio', 'gated'];
const timeText = seconds => {
  const n = Math.max(0, Math.ceil(seconds));
  const m = Math.floor(n / 60), s = String(n % 60).padStart(2, '0');
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${s}` : `${m}:${s}`;
};
const dateText = time => new Date(time).toLocaleString(undefined, {weekday:'short', hour:'numeric', minute:'2-digit', second:'2-digit'});
const changed = (a, b) => fields.some(field => a[field] !== b[field]);
const ignoringKeywords = site => ({...site, keywords:[], remoteKeywords:[]});
const activeRemote = site => Boolean(site.remoteURL && site.remoteURL === site.remoteSnapshotURL);
const hasKeywords = site => site.keywords?.length || activeRemote(site) && site.remoteKeywords?.length;
const hasReferrers = site => site.referrers?.length || activeRemote(site) && site.remoteReferrers?.length;
const cleanMedia = entries => Array.isArray(entries) ? entries.filter(m => m && ['video', 'audio'].includes(m.kind) && Number.isInteger(m.index) && m.index >= 0 && Number.isFinite(m.seconds) && m.seconds >= 0).slice(0, 16).map(({kind,index,seconds,playing}) => ({kind,index,seconds,playing:Boolean(playing)})) : [];

function nativeConfig(config, classicOnlySets) {
  const legacy = new Set([...(config.legacy?.sets ?? []), ...classicOnlySets].map(Number));
  const rules = config.rules.filter(rule => !legacy.has(rule.legacySet));
  return {...config, rules};
}

/** A tab's gate address is its session state, not part of configuration history
 * or the usage checkpoint. Firefox restores it along with that specific tab. */
function decodeGate(gateURL, url) {
  if (!url?.startsWith(gateURL + '#')) return null;
  try {
    const gate = JSON.parse(decodeURIComponent(url.slice(gateURL.length + 1)));
    if (!targetPage(gate.url)) return null;
    return {url:gate.url, media:cleanMedia(gate.media)};
  } catch { return null; }
}

/** One event queue and one accounting engine for all windows and tabs. Events
 * advance the previous observations to their timestamp before replacing them.
 * A gap larger than the normal heartbeat is reconciled as idle, not playback. */
export function createEnforcement(browser, {clock = Date.now, persist = () => {}, moveTimer, classicOnlySets = [], tickMs = 1000, sleepCutoffMs = 5000, onError = error => console.warn('[LBNG website]', error)} = {}) {
  const gateURL = browser.runtime.getURL('website/gate.html');
  const records = new Map(), observed = new Map(), listeners = [];
  let config, engine, schedule, ruleMap, nativeSites = [], focusWindow = null;
  let accountedAt, running = false, interval, queue = Promise.resolve(), effectsChanged = false;
  let lastSnapshot = {}, owned = new Set(), protectionLabel = '';

  function enqueue(fn) {
    const result = queue.then(fn);
    queue = result.catch(onError);
    return result;
  }
  function record(id) {
    if (!records.has(id)) records.set(id, {id, url:'', title:'', text:'', referrer:'', active:false, windowId:null, audible:false, incognito:false, muted:false, metadata:false, gate:null, filter:null, resume:null, warning:null});
    return records.get(id);
  }
  function observeUrl(tab, url) {
    if (url == null || tab.url === url) return;
    const previousGate = tab.gate;
    const nextGate = decodeGate(gateURL, url);
    const sameTarget = (previousGate?.url ?? tab.url) === (nextGate?.url ?? url);
    if (!sameTarget) {
      tab.title = tab.text = tab.referrer = '';
      tab.metadata = false;
      tab.resume = null;
      tab.filterFailedTarget = null;
    }
    if (sameTarget && previousGate && !nextGate && previousGate.media.length) {
      tab.resume = {url,media:previousGate.media};
    }
    // Keep mute ownership across navigation, but reapply filters to new docs.
    if (tab.filter) tab.filter.documentUrl = null;
    effectsChanged = true;
    tab.url = url;
    tab.gate = nextGate;
    tab.warning = null;
  }
  function observeTab(raw) {
    if (raw?.id == null || raw.id < 0) return;
    const tab = record(raw.id);
    const pending = tab.navigation;
    // A process switch from the gate to a web page can report about:blank
    // before the new content script is ready. An actual navigation to blank
    // still goes through onNavigate and cancels the pending handoff.
    const url = raw.pendingUrl ?? raw.url;
    const switchingPlayer = tab.resume && url === 'about:blank';
    // An onUpdated notification may still describe the previous document
    // while tabs.update is switching to/from our gate. Do not undo our own
    // navigation on such a sample; the next commit or scan confirms it.
    if (!switchingPlayer && !(pending && raw.url === pending.from && clock() < pending.until)) {
      observeUrl(tab, url);
      if (pending && raw.url !== pending.from) tab.navigation = null;
      if (!tab.gate && raw.title !== undefined) tab.title = raw.title;
      if (raw.audible !== undefined) tab.audible = raw.audible;
      if (raw.status !== undefined) tab.status = raw.status;
    }
    for (const key of ['windowId', 'active', 'incognito']) if (raw[key] !== undefined) tab[key] = raw[key];
    if (raw.mutedInfo) tab.muted = raw.mutedInfo.muted;
    return tab;
  }
  function focused(tab) {
    return Boolean(tab.active && (focusWindow === null || tab.windowId === focusWindow));
  }
  function page(tab) {
    return {url:tab.gate?.url ?? tab.url, title:tab.title, text:tab.text, referrer:tab.referrer, private:tab.incognito, focused:focused(tab), audio:!tab.gate && tab.audible, gated:Boolean(tab.gate)};
  }
  function eligible(site, p) {
    return matchesPage(site, p) && !(site.privacy === 'private' && !p.private || site.privacy === 'normal' && p.private || site.tabScope === 'active' && !p.focused || site.tabScope === 'background' && p.focused);
  }
  function advance(at) {
    if (!engine) return;
    // A backwards civil-clock adjustment must not grant fresh time or rewind a
    // checkpoint. Protection itself always checks the actual local wall clock.
    const target = Math.max(at, accountedAt);
    engine.advanceTo(target, {idle:target - accountedAt > sleepCutoffMs});
    accountedAt = target;
  }
  function save() {
    if (!engine) return;
    // Parent serializes durable writes. Never await the configuration store from
    // its own configure callback (which may be called inside a commit).
    try { Promise.resolve(persist(engine.checkpoint())).catch(onError); }
    catch (error) { onError(error); }
  }
  async function send(id, message) {
    try { return await browser.tabs.sendMessage(id, message, {frameId:0}); }
    catch { return undefined; } // restricted, unloaded or vanished document
  }
  async function scanTabs() {
    const tabs = await browser.tabs.query({});
    const live = new Set(tabs.map(tab => tab.id));
    for (const id of records.keys()) if (!live.has(id)) records.delete(id);
    for (const raw of tabs) observeTab(raw);
    if (browser.windows?.getLastFocused) {
      try {
        const window = await browser.windows.getLastFocused();
        if (window) focusWindow = window.focused ? window.id : -1;
      } catch { /* Window can disappear during the query. */ }
    }
  }
  async function metadata() {
    const advanced = nativeSites.filter(site => hasKeywords(site) || hasReferrers(site));
    if (!advanced.length) return;
    await Promise.all([...records.values()].map(async tab => {
      if (tab.gate || !webPage(tab.url)) return;
      const url = tab.url;
      const p = page(tab);
      const referrerNeeded = !tab.metadata && advanced.some(hasReferrers);
      const textNeeded = advanced.some(site => hasKeywords(site) && site.keywordScope !== 'title' && matchesPage(ignoringKeywords(site), p));
      const titleNeeded = !tab.metadata && advanced.some(site => hasKeywords(site) && matchesPage(ignoringKeywords(site), p));
      if (!referrerNeeded && !textNeeded && !titleNeeded) return;
      let info = await send(tab.id, {type:'website-page-info', url, text:textNeeded});
      if (info?.url !== url || tab.url !== url) return;
      tab.title = info.title ?? tab.title;
      tab.referrer = info.referrer ?? '';
      if (textNeeded) tab.text = info.text ?? '';
      // Referrer-only targets may become candidates after the first metadata read.
      if (!textNeeded && advanced.some(site => hasKeywords(site) && site.keywordScope !== 'title' && matchesPage(ignoringKeywords(site), page(tab)))) {
        info = await send(tab.id, {type:'website-page-info', url, text:true});
        if (info?.url === url && tab.url === url) tab.text = info.text ?? '';
      }
      tab.metadata = true;
    }));
  }
  function reconcile() {
    const actions = [], desired = new Map();
    for (const site of nativeSites) {
      const prior = observed.get(site.id) ?? new Map(), next = new Map();
      for (const tab of records.values()) {
        const p = page(tab);
        // Keyword/referrer conditions need inspection of the actual document;
        // the initial navigation event cannot tell whether such an exception applies.
        if (!tab.metadata && (hasKeywords(site) || hasReferrers(site))) continue;
        if (!eligible(site, p)) continue;
        next.set(tab.id, p);
        const before = prior.get(tab.id);
        if (!before) actions.push({type:'open',site:site.id,tab:tab.id,...p});
        else if (changed(before,p)) actions.push({type:'activity',site:site.id,tab:tab.id,...p});
      }
      for (const id of prior.keys()) if (!next.has(id)) actions.push({type:'close',site:site.id,tab:id});
      desired.set(site.id, next);
    }
    for (const [site,prior] of observed) if (!desired.has(site)) {
      for (const id of prior.keys()) actions.push({type:'close',site,tab:id});
    }
    // Atomic observations avoid dropping focus between two matching tabs or
    // ending a visit when its last tab is replaced at the same instant.
    engine.applyAll(actions);
    lastSnapshot = engine.snapshot();
    observed.clear();
    for (const [site, tabs] of desired) {
      const accepted = new Set(lastSnapshot[site]?.tabs.map(tab => tab.id));
      observed.set(site, new Map([...tabs].filter(([id]) => accepted.has(id))));
    }
    return desired;
  }
  function protection(at) {
    const p = config.protection;
    if (!p?.enabled) return {open:true, nextTime:null, label:'No editing schedule', surfaces:[]};
    const open = scheduleActive(schedule, at), nextTime = nextScheduleChange(schedule, at);
    return {open,nextTime,label:`${open ? 'Editing open' : 'Editing locked'}${nextTime == null ? '' : ` until ${dateText(nextTime)}`}`,surfaces:p.surfaces ?? []};
  }
  function protectedPage(url, lock) {
    const name = MANAGEMENT.exec(url)?.[1]?.toLowerCase();
    return name && !lock.open && lock.surfaces.includes('about:' + name);
  }
  function siteStates(tab, desired) {
    return nativeSites.filter(site => desired.get(site.id)?.has(tab.id)).map(site => lastSnapshot[site.id]);
  }
  function stateFor(tab, at, desired, lock = protection(at)) {
    const target = tab.gate?.url ?? tab.url;
    if (protectedPage(target, lock)) return {state:'management',lock, target, name:target.split(/[?#]/)[0], sites:[]};
    if (MANAGEMENT.test(target) && tab.gate) return {state:'management-open',lock,target,name:target.split(/[?#]/)[0],sites:[]};
    const sites = siteStates(tab, desired), blocked = sites.filter(site => site.state === 'blocked' || site.response?.action === 'close');
    if (blocked.length) {
      // A password, filter or custom redirect for one site cannot supersede a
      // firmer rule on another site matching the same tab.
      const close = blocked.find(site => site.response?.action === 'close');
      const gate = blocked.find(site => ['block','password'].includes(site.response?.action));
      const redirect = blocked.find(site => ['blank','redirect'].includes(site.response?.action));
      return {state:'blocked', response:(close ?? gate ?? redirect ?? blocked[0]).response, target, name:blocked.map(site => config.sites.find(s => s.id === site.id).name).join(' / '), sites, blocked};
    }
    const pending = sites.filter(site => gates.has(site.state));
    if (pending.length) {
      const state = pending.some(site => site.state === 'click') ? 'click' : pending.some(site => site.state === 'waiting') ? 'waiting' : 'continue';
      return {state,target,name:pending.map(site => config.sites.find(s => s.id === site.id).name).join(' / '), sites,pending};
    }
    return {state:'allowed',target,sites};
  }
  async function navigate(tab, url) {
    try {
      const from = tab.url;
      await browser.tabs.update(tab.id, {url});
      observeUrl(tab, url);
      tab.navigation = {from,to:url,until:clock()+2000};
      tab.status = 'loading';
      tab.audible = false;
      return true;
    } catch { return false; }
  }
  async function gateTab(tab, state) {
    if (tab.gate) return;
    const captured = webPage(tab.url) ? cleanMedia(await send(tab.id, {type:'website-pause-media', url:tab.url})) : [];
    const media = !captured.some(m => m.playing || m.seconds > 0) && tab.resume?.url === state.target ? tab.resume.media : captured;
    const url = gateURL + '#' + encodeURIComponent(JSON.stringify({url:state.target, media}));
    if (!await navigate(tab, url)) {
      // Firefox may refuse navigation of a privileged page. Closing a selected
      // protected management tab is a separate supported browser operation.
      try { await browser.tabs.remove(tab.id); records.delete(tab.id); effectsChanged = true; }
      catch (error) { onError(new Error(`Firefox could not restrict tab ${tab.id}: ${error.message}`)); }
    }
  }
  async function restore(tab) {
    const gate = tab.gate;
    if (!gate) return false;
    if (!await navigate(tab, gate.url)) return false;
    if (gate.media.length) tab.resume = {url:gate.url, media:gate.media};
    return true;
  }
  async function handleResume(tab) {
    if (tab.resume?.url !== tab.url || tab.gate) return;
    const response = await send(tab.id, {type:'website-resume-media', ...tab.resume});
    if (response?.accepted) tab.resume = null;
  }
  async function clearFilter(tab) {
    if (!tab.filter) return;
    if (tab.filter.mutedByUs) {
      try { await browser.tabs.update(tab.id, {muted:false}); tab.muted = false; } catch { /* tab closed */ }
    }
    await send(tab.id, {type:'website-filter', filter:null});
    tab.filter = null;
  }
  async function filterTab(tab, response, state) {
    if (tab.gate && (tab.filterFailedTarget === state.target || !await restore(tab))) return;
    const name = response.filter ?? 'blur';
    if (tab.filter?.mutedByUs && !response.muted) await clearFilter(tab);
    tab.filter ??= {name:null,documentUrl:null,mutedByUs:false};
    if (tab.filter.name !== name || tab.filter.documentUrl !== tab.url) {
      const result = await send(tab.id, {type:'website-filter', filter:name});
      if (result?.accepted) Object.assign(tab.filter,{name,documentUrl:tab.url});
      else if (tab.status === 'complete') {
        // Some webpages do not allow content scripts. Falling back to the
        // ordinary gate is safer than claiming a filter has been installed.
        tab.filterFailedTarget = state.target;
        await clearFilter(tab);
        await gateTab(tab,state);
        return;
      }
    }
    if (response.muted && !tab.muted) {
      try { await browser.tabs.update(tab.id,{muted:true}); tab.muted = true; tab.filter.mutedByUs = true; }
      catch { /* tab closed */ }
    }
  }
  function countdowns(state, at) {
    const list = new Map();
    const add = (id, seconds, returning = false) => {
      const rule = ruleMap.get(id);
      if (!rule?.enabled || !Number.isFinite(seconds)) return;
      const timer = rule.timer ?? {};
      const existing = list.get(id);
      if (existing && !existing.returning && (returning || existing.secsLeft <= seconds)) return;
      list.set(id, {id:`website:${timer.id ?? id}`,ruleId:id,channel:'website',set:rule.order,name:rule.name,showLabel:timer.label !== false,text:returning ? 'Returning time' : timeText(seconds),secsLeft:seconds,size:timer.size ?? '1',anchor:timer.anchor ?? '0',x:Number(timer.offsetX ?? 2),y:Number(timer.offsetY ?? 2),visible:timer.visible === true,badge:!returning && timer.badge !== false,returning});
    };
    for (const site of state.sites) {
      for (const b of site.budgets) if (b.active) add(b.id,b.balance * 60,b.method === 'rolling' && b.balance === 0 && b.nextTime === at);
      for (const r of site.repeats) if (r.active) add(r.id,Math.max(0,(r.intervalMinutes-r.countedMinutes)*60));
      for (const rule of config.rules) if ((rule.kind === 'block' || rule.kind === 'budget' && rule.combine === 'or') && rule.enabled && rule.members.includes(site.id)) {
        const compiled = ruleMap.get(rule.id)?.compiled;
        if (!compiled) continue;
        if (scheduleActive(compiled, at)) add(rule.id,0);
        else {
          const next = nextScheduleChange(compiled, at);
          if (next != null) add(rule.id,(next-at)/1000);
        }
      }
    }
    return [...list.values()];
  }
  async function actionCall(name, details) {
    try { await browser.action?.[name]?.(details); } catch { /* no toolbar on this platform or tab disappeared */ }
  }
  async function feedback(tab, state, lock, wasOwned, frames) {
    const key = state.sites.map(site => site.id).join('\\0');
    if (!frames.has(key)) frames.set(key,countdowns(state,accountedAt));
    const rows = frames.get(key);
    const maxHours = Number(config.general?.timerMaxHours ?? config.legacy?.options?.timerMaxHours ?? 24);
    const badge = config.general?.timerBadge ?? config.legacy?.options?.timerBadge ?? true;
    const shown = state.state === 'allowed' ? rows.filter(row => row.visible && (!maxHours || row.secsLeft < maxHours*3600)) : [];
    tab.timerIds = new Set(shown.map(row => row.ruleId));
    if (!tab.gate && webPage(tab.url) && (wasOwned || state.sites.length)) await send(tab.id,{type:'website-timer',timers:shown});
    const warning = state.state === 'allowed' && state.sites.map(site => site.warning).filter(Boolean).sort((a,b) => a.time-b.time)[0];
    const warningKey = warning ? `${warning.ruleId}:${warning.time}` : null;
    if (tab.warning !== warningKey && !tab.gate) {
      const accepted = await send(tab.id,{type:'website-alert',text:warning ? `${warning.ruleName} will block access soon (${timeText(warning.seconds)} remaining).` : ''});
      if (accepted) tab.warning = warningKey;
    }
    const min = Math.min(...rows.filter(row => !row.returning).map(row => row.secsLeft));
    const badgeMin = Math.min(...rows.filter(row => row.badge).map(row => row.secsLeft));
    let status = state.state === 'management' ? 'Protected Firefox page' : state.state === 'blocked' ? 'Blocked' : gates.has(state.state) ? 'Waiting' : Number.isFinite(min) ? timeText(min) : rows.some(row => row.returning) ? 'Time returning' : '';
    if (!status && !lock.open) status = 'Editing locked';
    if (state.sites.length || tab.gate || state.state === 'management' || wasOwned) {
      await actionCall('setTitle',{tabId:tab.id,title:status ? `LeechBlock — ${status}\n${lock.label}` : lock.label});
      await actionCall('setBadgeText',{tabId:tab.id,text:state.state === 'blocked' || state.state === 'management' ? 'STOP' : gates.has(state.state) ? 'WAIT' : badge && badgeMin < 600 ? timeText(badgeMin) : ''});
    }
  }
  async function effects(desired, at) {
    effectsChanged = false;
    const oldOwned = owned;
    const lock = protection(at), frames = new Map();
    const entries = [...records.values()].map(tab => [tab,stateFor(tab,at,desired,lock)]);
    owned = new Set(entries.filter(([tab,state]) => state.sites.length || tab.gate || state.state === 'management').map(([tab]) => tab.id));
    if (lock.label !== protectionLabel) {
      protectionLabel = lock.label;
      await actionCall('setTitle',{title:`LeechBlock — ${lock.label}`});
    }
    await Promise.all(entries.map(async ([tab,state]) => {
      if (state.state === 'management') await gateTab(tab,state);
      else if (state.state === 'blocked') {
        const response = state.response;
        if (response?.action === 'close') {
          try { await browser.tabs.remove(tab.id); records.delete(tab.id); effectsChanged = true; }
          catch { /* tab already closed */ }
          return;
        }
        if (response?.action === 'filter') await filterTab(tab,response,state);
        else {
          await clearFilter(tab);
          if ((response?.action === 'blank' || response?.action === 'redirect') && response.redirectUrl && response.redirectUrl !== state.target) {
            if (!await navigate(tab,response.redirectUrl)) await gateTab(tab,state);
          } else await gateTab(tab,state);
        }
      } else if (gates.has(state.state)) {
        await clearFilter(tab);
        await gateTab(tab,state);
      } else if (state.state !== 'management-open') {
        await clearFilter(tab);
        tab.filterFailedTarget = null;
        if (tab.gate) await restore(tab);
        await handleResume(tab);
      }
      await feedback(tab,state,lock,oldOwned.has(tab.id),frames);
    }));
  }
  async function evaluate(at, mutate, fullScan = false, readMetadata = false, saveCheckpoint = true) {
    if (!engine) return;
    advance(at);
    if (mutate) mutate();
    if (fullScan) await scanTabs();
    if (readMetadata) await metadata();
    const desired = reconcile();
    await effects(desired, at);
    // Reconcile our own redirects before the next clock advance so physical
    // gate time does not count even before Firefox emits its tab events.
    const reconciled = effectsChanged ? reconcile() : desired;
    if (saveCheckpoint) save();
    return reconciled;
  }
  const event = (mutate, {scan = false, metadata = false} = {}) => {
    const at = clock();
    enqueue(() => evaluate(at,mutate,scan,metadata)).catch(() => {});
  };
  const listener = (source, fn) => {
    if (!source?.addListener) return;
    source.addListener(fn);
    listeners.push([source,fn]);
  };
  function onNavigate(detail, newDocument = false) {
    if (detail.frameId !== 0 || detail.tabId < 0) return;
    event(() => {
      const tab = record(detail.tabId);
      observeUrl(tab, detail.url);
      if (newDocument && !tab.gate) tab.audible = false;
    });
  }
  function gateInfo(tab, desired, at, notice = '') {
    const state = stateFor(tab,at,desired);
    const bindings = state.blocked?.flatMap(site => site.bindings.map(reason => ({...reason,siteId:site.id}))) ?? [];
    const nextTime = state.state === 'management' ? state.lock.nextTime : state.blocked?.some(site => site.nextTime == null) ? null : state.blocked?.length ? Math.max(...state.blocked.map(site => site.nextTime)) : null;
    const budgets = [...new Map(state.sites.flatMap(site => site.budgets.filter(b => b.enabled).map(b => [b.id,b]))).values()];
    return {state:state.state, name:state.name ?? config.sites.find(site => site.id === state.sites[0]?.id)?.name ?? 'Website', target:state.target,
      time:accountedAt, nextTime, bindings, budgets, gateNames:state.pending?.map(site => site.gateName).filter(Boolean) ?? [],
      waitSeconds:state.pending?.length ? Math.max(...state.pending.map(site => site.waitSeconds ?? 0)) : null,
      repeat:state.pending?.some(site => site.gate === 'repeat') ?? false,
      requireFocus:state.pending?.some(site => site.waitRequireFocus) ?? false,
      autoContinue:state.pending?.every(site => site.waitAutoContinue) ?? false,
      password:state.blocked?.some(site => site.passwordAvailable) ?? false, notice};
  }
  function gateSender(sender) {
    const tab = records.get(sender.tab?.id);
    return tab?.gate && (sender.url === tab.url || sender.url === gateURL) && sender.tab?.url === tab.url ? tab : null;
  }
  function messageHandler(message, sender) {
    if (message?.type === 'website-timer-position') {
      const tab = records.get(sender.tab?.id);
      if (!moveTimer || !tab?.timerIds?.has(message.ruleId) || sender.url !== tab.url || !/^[0-8]$/.test(String(message.anchor)) || !Number.isFinite(message.x) || !Number.isFinite(message.y) || Math.abs(message.x) > 1_000_000 || Math.abs(message.y) > 1_000_000) return Promise.resolve({saved:false});
      return Promise.resolve(moveTimer(message.ruleId,{anchor:String(message.anchor),offsetX:String(message.x),offsetY:String(message.y)},tab.id)).then(result => ({saved:result === true || result?.saved === true}), () => ({saved:false}));
    }
    if (message?.type !== 'website-gate') return undefined;
    const at = clock();
    return enqueue(async () => {
      if (!engine) return null;
      // Gate restored by the browser may message before its onUpdated event.
      // Only accept the actual sender tab's current extension page, never an
      // original URL or tab ID supplied by the action itself.
      let tab = gateSender(sender);
      if (!tab && (sender.tab?.url === sender.url || sender.url === gateURL) && decodeGate(gateURL,sender.tab?.url)) {
        await evaluate(at,undefined,true,true);
        tab = gateSender(sender);
      }
      if (!tab) return null;
      advance(at);
      let desired = reconcile();
      const state = stateFor(tab,at,desired);
      let notice = '';
      switch (message.action) {
        case 'status': break;
        case 'close':
          await browser.tabs.remove(tab.id);
          records.delete(tab.id);
          await evaluate(at);
          return null;
        case 'start':
          if (state.state === 'click') for (const site of state.pending) if (site.state === 'click') engine.apply({type:'click',site:site.id});
          break;
        case 'continue':
          if (state.state === 'continue') for (const site of state.pending) if (site.state === 'continue') engine.apply({type:'continue',site:site.id});
          break;
        case 'password':
          if (state.state === 'blocked' && typeof message.password === 'string' && message.password.length <= 4096) {
            const sites = state.blocked.filter(site => site.passwordAvailable);
            const proofs = await passwordProofs(message.password,config.sites.filter(site => sites.some(s => s.id === site.id)).map(site => site.blockPassword));
            for (const site of sites) engine.apply({type:'password',site:site.id,proofs});
            if (!proofs.length) notice = 'Password not accepted.';
          }
          break;
        case 'reopen':
          if (state.state === 'management-open') {
            if (await restore(tab)) return null;
            notice = 'Firefox does not allow this extension to reopen that management page. Enter its address in the address bar.';
          }
          break;
      }
      desired = reconcile();
      const info = gateInfo(tab,desired,at,notice);
      await effects(desired,at);
      if (effectsChanged) reconcile();
      save();
      return info;
    });
  }

  async function install(next, {checkpoint,seeds} = {}, at, scan) {
    const effective = nativeConfig(next,classicOnlySets);
    if (engine) engine = engine.reconfigure(effective,checkpoint);
    else {
      accountedAt = Math.max(at,checkpoint?.time ?? at);
      engine = createEngine(effective,{start:accountedAt,checkpoint,seeds});
    }
    config = next;
    schedule = compileSchedule(config.protection?.windows ?? []);
    ruleMap = new Map(effective.rules.map((rule,order) => [rule.id,{...rule,order,compiled:compileSchedule(rule.schedule)}]));
    nativeSites = effective.sites.filter(site => effective.rules.some(rule => rule.members.includes(site.id)));
    // The kernel retained live observations and admissions for unchanged
    // entry rules. Diff them against the new target selection.
    observed.clear();
    for (const [id,site] of Object.entries(engine.snapshot())) observed.set(id,new Map(site.tabs.map(tab => [tab.id,tab])));
    await evaluate(at,undefined,scan,true);
  }

  return {
    configure(next, options = {}) {
      const at = clock();
      return enqueue(async () => {
        advance(at);
        await install(next,options,at,running);
      });
    },
    transaction(callback) {
      const at = clock();
      return enqueue(async () => {
        await evaluate(at,undefined,true,true,false);
        const result = await callback(engine?.checkpoint());
        // The commit owns this accounting instant. Events that arrived during
        // the storage operation are replayed against the new configuration.
        if (result?.config) await install(result.config,result,accountedAt,false);
        return result;
      });
    },
    async start() {
      if (running) return queue;
      running = true;
      listener(browser.tabs.onCreated, raw => event(() => observeTab(raw)));
      listener(browser.tabs.onUpdated, (_id, change, raw) => {
        if (!['url','audible','status','title','mutedInfo','discarded'].some(key => key in change)) return;
        event(() => {
          const tab = observeTab(raw);
          if (tab && change.status === 'loading' && !tab.gate) {
            tab.metadata = false;
            if (tab.filter) tab.filter.documentUrl = null;
          }
        },{metadata:change.status === 'complete' || change.title !== undefined});
      });
      listener(browser.tabs.onActivated, ({tabId,windowId}) => event(() => {
        for (const tab of records.values()) if (tab.windowId === windowId) tab.active = tab.id === tabId;
        const tab = record(tabId); tab.windowId = windowId; tab.active = true;
      }));
      listener(browser.tabs.onRemoved, id => event(() => records.delete(id)));
      listener(browser.tabs.onDetached, () => event(undefined,{scan:true}));
      listener(browser.tabs.onAttached, () => event(undefined,{scan:true}));
      listener(browser.tabs.onReplaced, () => event(undefined,{scan:true}));
      listener(browser.windows?.onFocusChanged, id => event(() => { focusWindow = id; }));
      listener(browser.webNavigation?.onBeforeNavigate, detail => onNavigate(detail,true));
      listener(browser.webNavigation?.onCommitted, detail => onNavigate(detail,true));
      listener(browser.webNavigation?.onHistoryStateUpdated, detail => onNavigate(detail));
      listener(browser.webNavigation?.onReferenceFragmentUpdated, detail => onNavigate(detail));
      listener(browser.runtime.onMessage, messageHandler);
      interval = setInterval(() => event(undefined,{scan:true,metadata:true}),tickMs);
      interval.unref?.();
      return this.flush();
    },
    stop() {
      running = false;
      clearInterval(interval);
      for (const [source,fn] of listeners.splice(0)) source.removeListener(fn);
      return queue;
    },
    flush() {
      const at = clock();
      return enqueue(async () => { await evaluate(at,undefined,true,true); return engine?.checkpoint(); });
    },
    apply(action) {
      const at = clock();
      return enqueue(async () => {
        if (!engine) return;
        advance(at);
        engine.apply(action);
        await evaluate(at);
      });
    },
    ownsTab: id => owned.has(id),
    checkpoint: () => engine?.checkpoint(),
    seeds: () => engine?.seeds() ?? {},
    snapshot: () => lastSnapshot,
  };
}
