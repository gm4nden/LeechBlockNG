import {createEngine, legacyEntryHost, isLegacyEntry} from '../prototype/simulation.mjs';
import {compileSchedule, scheduleActive, nextScheduleChange} from '../prototype/simulation-time.mjs';
import {matchesPage} from '../prototype/matching.mjs';
import {passwordProofs} from '../prototype/demo-credentials.mjs';

const MANAGEMENT = /^about:(addons|support|profiles|debugging)(?:[?#]|$)/i;
const webPage = url => typeof url === 'string' && /^https?:\/\//i.test(url);
// Reader View is matched against the article, but the gate must restore the
// actual Firefox tab address rather than silently exit Reader View.
function matchingURL(url) {
  if (typeof url !== 'string' || !url.startsWith('about:reader?')) return url;
  const article = new URL(url).searchParams.get('url');
  return webPage(article) ? article : url;
}
const targetPage = url => webPage(matchingURL(url)) || typeof url === 'string' && MANAGEMENT.test(url);
const gateSessionKey = 'website-gate-match-v1', muteSessionKey = 'website-filter-mute-v1';
const gates = new Set(['click', 'waiting', 'continue']);
const fields = ['url', 'title', 'referrer', 'text', 'matchKey', 'metadataUnknown', 'private', 'focused', 'audio', 'gated'];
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
// Fingerprint just the inputs to the matcher. A changed schedule or response
// is re-evaluated normally; a changed target cannot reuse an old match.
const selectorFields = ['patterns','exceptions','regexBlock','regexAllow','legacyMatch','legacyAllowLBWebsite','matchSubdomains','ignoreHash','keywords','keywordMode','keywordScope','referrers','referrerMode','remoteURL','remoteSnapshotURL','remotePatterns','remoteExceptions','remoteKeywords','remoteReferrers'];
async function fingerprint(value) {
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest),byte => byte.toString(16).padStart(2,'0')).join('');
}
const selectorKey = site => fingerprint(JSON.stringify(selectorFields.map(field => site[field])));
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
export function createEnforcement(browser, {clock = Date.now, monotonicClock = clock === Date.now ? () => performance.now() : clock, persist = () => {}, moveTimer, classicOnlySets = [], classic = {}, tickMs = 1000, sleepCutoffMs = 5000, onError = error => console.warn('[LBNG website]', error)} = {}) {
  const gateURL = browser.runtime.getURL('website/gate.html');
  const records = new Map(), observed = new Map(), listeners = [];
  let config, engine, schedule, ruleMap, nativeSites = [], legacyEntrySites = new Set(), focusWindow = null;
  let accountedAt, lastSample, running = false, interval, queue = Promise.resolve(), effectsChanged = false;
  let lastSnapshot = {}, owned = new Set(), protectionLabel = '';
  let observationOrder = 0;
  const sampleClock = () => ({wall:clock(), monotonic:Math.floor(monotonicClock())});

  function enqueue(fn) {
    const result = queue.then(fn);
    queue = result.catch(onError);
    return result;
  }
  function record(id) {
    if (!records.has(id)) records.set(id, {id, url:'', title:'', text:'', referrer:'', active:false, windowId:null, audible:false, incognito:false, muted:false, metadata:false, metadataPending:false, gate:null, gateProof:null, savedGateProof:null, gateSessionRead:false, muteSessionRead:false, muteSessionOwned:false, filter:null, resume:null, warning:null});
    return records.get(id);
  }
  function observeUrl(tab, url) {
    if (url == null || tab.url === url) return;
    const previousGate = tab.gate;
    const nextGate = decodeGate(gateURL, url);
    if (!nextGate && tab.openerTabId != null) {
      const host = legacyEntryHost(matchingURL(url));
      if (host && !tab.openerHost) tab.openerHost = host;
      else if (host && host !== tab.openerHost) tab.openerTabId = null;
    }
    const sameTarget = matchingURL(previousGate?.url ?? tab.url) === matchingURL(nextGate?.url ?? url);
    if (!sameTarget) {
      tab.readerArticle = null;
      tab.title = tab.text = tab.referrer = '';
      tab.metadata = false;
      tab.metadataPending = false;
      tab.gateProof = null;
      tab.returnedFromGate = false;
      tab.resume = null;
      tab.filterFailedTarget = null;
    }
    if (nextGate) {
      tab.gateSessionRead = false;
      if (previousGate) tab.gateProof = null;
    }
    if (sameTarget && previousGate && !nextGate) {
      tab.metadataPending = true;
      tab.handoff = true;
      tab.returnedFromGate = true;
      if (previousGate.media.length) tab.resume = {url,media:previousGate.media};
    } else if (!sameTarget) tab.handoff = false;
    // Keep mute ownership across navigation, but reapply filters to new docs.
    if (tab.filter) tab.filter.documentUrl = null;
    effectsChanged = true;
    tab.url = url;
    tab.gate = nextGate;
    tab.warning = null;
  }
  function observeTab(raw, order = Infinity) {
    if (raw?.id == null || raw.id < 0) return;
    const tab = record(raw.id);
    if (order < tab.navigationOrder && raw.url !== tab.url) return;
    if (tab.openerTabId === undefined && raw.openerTabId != null) tab.openerTabId = raw.openerTabId;
    const pending = tab.navigation;
    // A process switch from the gate to a web page can report about:blank
    // before the new content script is ready. An actual navigation to blank
    // still goes through onNavigate and cancels the pending handoff.
    const url = raw.url;
    const switchingPlayer = (pending || tab.resume || tab.handoff) && url === 'about:blank';
    // An onUpdated notification may still describe the previous document
    // while tabs.update is switching to/from our gate. Do not undo our own
    // navigation on such a sample; the next commit or scan confirms it.
    if (!switchingPlayer && !(pending && raw.url === pending.from && monotonicClock() < pending.until)) {
      observeUrl(tab, url);
      if (pending && (url === pending.to ? raw.status !== 'loading' : url !== pending.from)) tab.navigation = null;
      if (!tab.gate && !tab.metadata && raw.title !== undefined) tab.title = raw.title;
      if (raw.isArticle !== undefined) tab.isArticle = raw.isArticle;
      if (raw.audible !== undefined) tab.audible = raw.audible;
      if (raw.status !== undefined) {
        tab.status = raw.status;
        if (raw.status === 'complete') tab.handoff = false;
      }
    }
    for (const key of ['windowId', 'active', 'incognito']) if (raw[key] !== undefined) tab[key] = raw[key];
    if (raw.mutedInfo) {
      tab.mutedInfo = raw.mutedInfo;
      tab.muted = raw.mutedInfo.muted;
      if (tab.filter?.mutedByUs && !ourMute(tab)) tab.filter.mutedByUs = false;
    }
    return tab;
  }
  function focused(tab) {
    return Boolean(tab.active && (focusWindow === null || tab.windowId === focusWindow));
  }
  function page(tab) {
    return {url:matchingURL(tab.gate?.url ?? tab.url), title:tab.title, text:tab.text, referrer:tab.referrer, private:tab.incognito, focused:focused(tab), audio:!tab.gate && tab.audible, gated:Boolean(tab.gate)};
  }
  function hasProof(site,tab,p) {
    return site.matchKey && tab.gateProof && matchingURL(tab.gateProof.target) === p.url && tab.gateProof.matches.some(([id,key]) => id === site.id && key === site.matchKey);
  }
  function provenMatch(site, tab, p) {
    if (!hasProof(site,tab,p)) return false;
    if (tab.gate || !tab.metadata || tab.metadataPending) return true;
    // A return from the gate has the extension page as its referrer. Preserve
    // the original referrer decision for that visit but recheck fresh keywords.
    return hasReferrers(site) && matchesPage({...site,regexBlock:'.*',referrers:[],remoteReferrers:[]},p);
  }
  function targetMatches(site, tab, p) {
    return provenMatch(site,tab,p) || (!site.matchKey || tab.metadata) && matchesPage(site,p);
  }
  function eligible(site, p) {
    return !(site.privacy === 'private' && !p.private || site.privacy === 'normal' && p.private || site.tabScope === 'active' && !p.focused || site.tabScope === 'background' && p.focused);
  }
  function ourMute(tab) {
    return tab.muted && tab.mutedInfo?.reason === 'extension' && tab.mutedInfo.extensionId === browser.runtime.id;
  }
  async function readSession(tab,key) {
    try { return await browser.sessions.getTabValue(tab.id,key); }
    catch { return undefined; } // Tab may be gone or a private session.
  }
  async function writeSession(tab,key,value) {
    try {
      if (value == null) await browser.sessions.removeTabValue(tab.id,key);
      else await browser.sessions.setTabValue(tab.id,key,value);
      return true;
    } catch { return false; }
  }
  async function restoreSessions() {
    await Promise.all([...records.values()].map(async tab => {
      if (tab.gate && !tab.gateSessionRead) {
        tab.gateSessionRead = true;
        const proof = await readSession(tab,gateSessionKey);
        // Trust only Firefox's extension-owned value for this tab and this
        // gate instance. The value contains no URL, referrer or page text.
        if (Array.isArray(proof?.matches) && proof.gateKey === await fingerprint(tab.url)) {
          tab.gateProof = tab.savedGateProof = {...proof,target:tab.gate.url};
        } else if (proof) await writeSession(tab,gateSessionKey,null);
      } else if (!tab.gate && !tab.navigation && tab.savedGateProof) {
        if (await writeSession(tab,gateSessionKey,null)) tab.savedGateProof = null;
      }
      if (!tab.muteSessionRead) {
        tab.muteSessionRead = true;
        tab.muteSessionOwned = await readSession(tab,muteSessionKey) === true;
        if (tab.muteSessionOwned && ourMute(tab)) tab.filter = {name:null,documentUrl:null,mutedByUs:true};
      }
      if (tab.muteSessionOwned && !tab.filter?.mutedByUs && await writeSession(tab,muteSessionKey,null)) tab.muteSessionOwned = false;
    }));
  }
  function advance(sample) {
    if (!engine) return;
    const wallDelta = sample.wall - lastSample.wall;
    const monotonicDelta = Math.max(0, sample.monotonic - lastSample.monotonic);
    // Date.now and performance.now can differ by a millisecond due to
    // sampling/rounding. Preserve the existing aligned epoch clock until an
    // actual adjustment occurs; after a jump keep charging real elapsed time.
    const elapsed = wallDelta >= 0 && Math.abs(wallDelta - monotonicDelta) <= 2 ? wallDelta : monotonicDelta;
    engine.advanceTo(sample.wall, {elapsed, idle:elapsed > sleepCutoffMs});
    accountedAt = sample.wall;
    lastSample = sample;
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
      if (tab.gate || !webPage(matchingURL(tab.url))) return;
      const url = tab.url;
      const p = page(tab);
      const needsMetadata = !tab.metadata || tab.metadataPending;
      const candidate = site => hasProof(site,tab,p) || matchesPage(ignoringKeywords(site), p);
      const referrerNeeded = needsMetadata && advanced.some(hasReferrers);
      const textNeeded = advanced.some(site => hasKeywords(site) && site.keywordScope !== 'title' && candidate(site));
      const titleNeeded = needsMetadata && advanced.some(site => hasKeywords(site) && candidate(site));
      if (!referrerNeeded && !textNeeded && !titleNeeded) return;
      let info = await send(tab.id, {type:'website-page-info', url, text:textNeeded});
      if (info?.url !== url || tab.url !== url) return;
      tab.title = info.title ?? tab.title;
      if (!tab.returnedFromGate) tab.referrer = info.referrer ?? '';
      if (textNeeded) tab.text = info.text ?? '';
      // Referrer-only targets may become candidates after the first metadata read.
      if (!textNeeded && advanced.some(site => hasKeywords(site) && site.keywordScope !== 'title' && matchesPage(ignoringKeywords(site), page(tab)))) {
        info = await send(tab.id, {type:'website-page-info', url, text:true});
        if (info?.url === url && tab.url === url) tab.text = info.text ?? '';
      }
      tab.metadata = true;
      tab.metadataPending = false;
      tab.handoff = false;
    }));
  }
  function reconcile() {
    const actions = [], desired = new Map(), tracked = new Map();
    for (const site of nativeSites) {
      const prior = observed.get(site.id) ?? new Map(), next = new Map();
      const legacyEntry = legacyEntrySites.has(site.id);
      const matched = legacyEntry ? new Map() : next;
      for (const tab of records.values()) {
        const p = page(tab);
        const before = prior.get(tab.id);
        const proof = provenMatch(site,tab,p);
        p.matchKey = proof ? site.matchKey : null;
        p.metadataUnknown = Boolean(site.matchKey && !tab.metadata && !proof);
        if (eligible(site,p) && (proof || !p.metadataUnknown && matchesPage(site,p))) {
          matched.set(tab.id,p);
        } else {
          // A Classic delay stays admitted when a tab visits an excluded
          // path on the very same host. Keep it tracked, but not matching.
          if (!legacyEntry || !before) continue;
          const host = legacyEntryHost(p.url);
          if (!host || host !== legacyEntryHost(before.url)) continue;
        }
        next.set(tab.id,p);
        if (!before) actions.push({type:'open',site:site.id,tab:tab.id,openerTab:tab.openerTabId,...p});
        else if (changed(before,p)) actions.push({type:'activity',site:site.id,tab:tab.id,...p});
      }
      for (const id of prior.keys()) if (!next.has(id)) actions.push({type:'close',site:site.id,tab:id});
      desired.set(site.id,matched);
      tracked.set(site.id,next);
    }
    for (const [site,prior] of observed) if (!desired.has(site)) {
      for (const id of prior.keys()) actions.push({type:'close',site,tab:id});
    }
    // Atomic observations avoid dropping focus between two matching tabs or
    // ending a visit when its last tab is replaced at the same instant.
    engine.applyAll(actions);
    lastSnapshot = engine.snapshot();
    observed.clear();
    for (const [site, tabs] of tracked) {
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
    return nativeSites.filter(site => desired.get(site.id)?.has(tab.id)).map(site => {
      const snapshot = lastSnapshot[site.id];
      if (!legacyEntrySites.has(site.id)) return snapshot;
      const current = snapshot.tabs.find(t => t.id === tab.id);
      // Classic entry waits are tab/host-specific; native waits are shared.
      if (!current) return snapshot; // Close responses have already removed the tab in the kernel.
      return {...snapshot,state:current.state,gate:current.gate,gateName:current.gateName,waitSeconds:current.waitSeconds,waitRequireFocus:current.waitRequireFocus,waitAutoContinue:current.waitAutoContinue};
    });
  }
  function stateFor(tab, at, desired, lock = protection(at)) {
    const target = tab.gate?.url ?? tab.url;
    if (protectedPage(target, lock)) return {state:'management',lock, target, name:target.split(/[?#]/)[0], sites:[]};
    if (MANAGEMENT.test(target) && tab.gate) return {state:'management-open',lock,target,name:target.split(/[?#]/)[0],sites:[]};
    const sites = siteStates(tab, desired), blocked = sites.filter(site => site.state === 'blocked' || site.response?.action === 'close');
    const close = blocked.find(site => site.response?.action === 'close');
    const gate = blocked.find(site => ['block','password'].includes(site.response?.action));
    const redirect = blocked.find(site => ['blank','redirect'].includes(site.response?.action));
    const blocking = close ?? gate ?? redirect;
    // A filter-only response must not hide an entry or repeat wait on an
    // overlapping site. A hard navigation/close response still wins.
    const blockedState = response => ({state:'blocked',response,target,name:blocked.map(site => config.sites.find(s => s.id === site.id).name).join(' / '),sites,blocked});
    if (blocking) return blockedState(blocking.response);
    const pending = sites.filter(site => gates.has(site.state));
    if (pending.length) {
      const state = pending.some(site => site.state === 'click') ? 'click' : pending.some(site => site.state === 'waiting') ? 'waiting' : 'continue';
      return {state,target,name:pending.map(site => config.sites.find(s => s.id === site.id).name).join(' / '), sites,pending};
    }
    if (blocked.length) return blockedState(blocked[0].response);
    return {state:'allowed',target,sites};
  }
  async function navigate(tab, url) {
    try {
      const from = tab.url;
      await browser.tabs.update(tab.id, {url});
      // Firefox can queue snapshots of the old document while tabs.update
      // is pending. They predate this navigation even if processed after it.
      tab.navigationOrder = ++observationOrder;
      observeUrl(tab, url);
      tab.navigation = {from,to:url,until:monotonicClock()+2000};
      tab.status = 'loading';
      tab.audible = false;
      return true;
    } catch { return false; }
  }
  async function rememberGateMatches(tab,state,url,readerBack) {
    const p = page(tab);
    const matches = nativeSites.filter(site => site.matchKey && targetMatches(site,tab,p)).map(site => [site.id,site.matchKey]);
    const previous = tab.savedGateProof;
    if (previous && previous === tab.gateProof && tab.gate && previous.readerBack === readerBack &&
        matches.length === previous.matches.length &&
        matches.every(([id,key],i) => previous.matches[i][0] === id && previous.matches[i][1] === key)) return;
    if (!matches.length && !readerBack) {
      tab.gateProof = null;
      if (previous && await writeSession(tab,gateSessionKey,null)) tab.savedGateProof = null;
      return;
    }
    const payload = {gateKey:await fingerprint(url),matches,readerBack};
    const proof = {target:state.target,...payload};
    tab.gateProof = proof;
    if (await writeSession(tab,gateSessionKey,payload)) tab.savedGateProof = proof;
  }
  async function gateTab(tab, state) {
    if (tab.gate) {
      await rememberGateMatches(tab,state,tab.url,Boolean(tab.gateProof?.readerBack));
      return;
    }
    const captured = webPage(tab.url) ? cleanMedia(await send(tab.id, {type:'website-pause-media', url:tab.url})) : [];
    const media = !captured.some(m => m.playing || m.seconds > 0) && tab.resume?.url === state.target ? tab.resume.media : captured;
    const readerBack = matchingURL(tab.url) !== tab.url;
    const url = gateURL + '#' + encodeURIComponent(JSON.stringify({url:state.target, media, ...(readerBack || nativeSites.some(site => site.matchKey) ? {visit:crypto.randomUUID()} : {})}));
    await rememberGateMatches(tab,state,url,readerBack);
    if (await navigate(tab,url)) {
      tab.gateSessionRead = true;
    } else {
      // Firefox may refuse navigation of a privileged page. Closing a selected
      // protected management tab is a separate supported browser operation.
      try { await browser.tabs.remove(tab.id); records.delete(tab.id); effectsChanged = true; }
      catch (error) { onError(new Error(`Firefox could not restrict tab ${tab.id}: ${error.message}`)); }
    }
  }
  async function restore(tab) {
    const gate = tab.gate;
    if (!gate) return false;
    const article = matchingURL(gate.url);
    // A redirect issued while Reader View is loading can replace its history
    // entry. Load the article, then use Firefox's own Reader View operation.
    const reader = article !== gate.url && tab.gateProof?.readerBack;
    if (!await navigate(tab,article)) return false;
    if (reader) tab.readerArticle = article;
    return true;
  }
  async function restoreReader(tab) {
    if (!tab.readerArticle || tab.readerArticle !== tab.url || tab.status !== 'complete' || !tab.isArticle) return;
    tab.readerArticle = null;
    try { await browser.tabs.toggleReaderMode(tab.id); }
    catch { /* Firefox no longer considers this document readable; leave the article open. */ }
  }
  async function handleResume(tab) {
    if (tab.resume?.url !== tab.url || tab.gate) return;
    const response = await send(tab.id, {type:'website-resume-media', ...tab.resume});
    if (response?.accepted) tab.resume = null;
  }
  async function clearFilter(tab) {
    if (!tab.filter) return;
    if (tab.filter.mutedByUs && ourMute(tab)) {
      try {
        const raw = await browser.tabs.update(tab.id,{muted:false});
        observeTab(raw);
      } catch { return; } // Tab disappeared; don't forget ownership before a successful update.
    }
    if (tab.muteSessionOwned && await writeSession(tab,muteSessionKey,null)) tab.muteSessionOwned = false;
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
      // Store ownership before applying the mute so even a restart between
      // the update and the next event can recover our own effect.
      tab.muteSessionOwned = await writeSession(tab,muteSessionKey,true);
      try {
        const raw = await browser.tabs.update(tab.id,{muted:true});
        observeTab(raw);
        tab.filter.mutedByUs = ourMute(tab);
      } catch { /* tab closed */ }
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
    const classicRows = classic.timers?.(tab.id,state.target) ?? [];
    const min = Math.min(...rows.filter(row => !row.returning).map(row => row.secsLeft), ...classicRows.map(row => row.secsLeft));
    const badgeMin = Math.min(...rows.filter(row => row.badge).map(row => row.secsLeft), ...classicRows.filter(row => row.badgeEligible).map(row => row.secsLeft));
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
        await restoreReader(tab);
        await handleResume(tab);
      }
      await feedback(tab,state,lock,oldOwned.has(tab.id),frames);
    }));
  }
  async function evaluate(sample, mutate, fullScan = false, readMetadata = false, saveCheckpoint = true) {
    if (!engine) return;
    advance(sample);
    if (mutate) mutate();
    if (fullScan) await scanTabs();
    await restoreSessions();
    if (readMetadata) await metadata();
    const desired = reconcile();
    await effects(desired, sample.wall);
    // Reconcile our own redirects before the next clock advance so physical
    // gate time does not count even before Firefox emits its tab events.
    const reconciled = effectsChanged ? reconcile() : desired;
    if (saveCheckpoint) save();
    return reconciled;
  }
  const event = (mutate, {scan = false, metadata = false} = {}) => {
    const sample = sampleClock();
    enqueue(() => evaluate(sample,mutate,scan,metadata)).catch(() => {});
  };
  const listener = (source, fn) => {
    if (!source?.addListener) return;
    source.addListener(fn);
    listeners.push([source,fn]);
  };
  function onNavigate(detail, newDocument = false, before = false) {
    if (detail.frameId !== 0 || detail.tabId < 0) return;
    const order = ++observationOrder;
    event(() => {
      const tab = record(detail.tabId);
      if (order < tab.navigationOrder) return;
      if (tab.navigation && !before && detail.url === tab.navigation.from && monotonicClock() < tab.navigation.until) return;
      if (newDocument) tab.status = 'loading';
      if (before && detail.url !== tab.url) return; // Destination has not committed yet.
      if (before && !tab.gate && !tab.handoff && detail.url === tab.url && tab.navigation?.to !== detail.url) {
        tab.gateProof = null;
        tab.returnedFromGate = false;
        if (newDocument) tab.metadataPending = true;
      }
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
      time:accountedAt, nextTime, nextTimeIsLowerBound:nextTime != null && state.state === 'blocked' && state.sites.length > 1, bindings, budgets, gateNames:state.pending?.map(site => site.gateName).filter(Boolean) ?? [],
      waitSeconds:state.pending?.length ? Math.max(...state.pending.map(site => site.waitSeconds ?? 0)) : null,
      repeat:state.pending?.some(site => site.gate === 'repeat') ?? false,
      requireFocus:state.pending?.some(site => site.waitRequireFocus) ?? false,
      autoContinue:state.pending?.every(site => site.waitAutoContinue) ?? false,
      password:state.blocked?.some(site => site.passwordAvailable) ?? false, notice};
  }
  function gateSender(sender, documentURL) {
    const tab = records.get(sender.tab?.id);
    // Firefox keeps the document's original sender.url on fragment-only
    // navigation. Bind the action to the current, browser-reported tab URL.
    return tab?.gate && (sender.frameId ?? 0) === 0 &&
      sender.url?.split('#')[0] === gateURL && sender.tab.url === tab.url &&
      (documentURL ?? sender.url) === tab.url ? tab : null;
  }
  function messageHandler(message, sender) {
    if (message?.type === 'website-timer-position') {
      const tab = records.get(sender.tab?.id);
      if (!moveTimer || !tab?.timerIds?.has(message.ruleId) || sender.url !== tab.url || !/^[0-8]$/.test(String(message.anchor)) || !Number.isFinite(message.x) || !Number.isFinite(message.y) || Math.abs(message.x) > 1_000_000 || Math.abs(message.y) > 1_000_000) return Promise.resolve({saved:false});
      return Promise.resolve(moveTimer(message.ruleId,{anchor:String(message.anchor),offsetX:String(message.x),offsetY:String(message.y)},tab.id)).then(result => ({saved:result === true || result?.saved === true}), () => ({saved:false}));
    }
    if (message?.type !== 'website-gate') return undefined;
    const sample = sampleClock(), at = sample.wall;
    return enqueue(async () => {
      if (!engine) return null;
      // Gate restored by the browser may message before its onUpdated event.
      // Only accept the actual sender tab's current extension page, never an
      // original URL or tab ID supplied by the action itself.
      let tab = gateSender(sender,message.gateURL);
      if (!tab && sender.url?.split('#')[0] === gateURL && decodeGate(gateURL,sender.tab?.url)) {
        await evaluate(sample,undefined,true,true);
        tab = gateSender(sender,message.gateURL);
      }
      if (!tab) return null;
      advance(sample);
      let desired = reconcile();
      const state = stateFor(tab,at,desired);
      let notice = '';
      switch (message.action) {
        case 'status': break;
        case 'close':
          await browser.tabs.remove(tab.id);
          records.delete(tab.id);
          await evaluate(sample);
          return null;
        case 'start':
          if (state.state === 'click') for (const site of state.pending) if (site.state === 'click') engine.apply({type:'click',site:site.id,tab:tab.id});
          break;
        case 'continue':
          if (state.state === 'continue') for (const site of state.pending) if (site.state === 'continue') engine.apply({type:'continue',site:site.id,tab:tab.id});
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

  async function install(next, {checkpoint,seeds} = {}, sample, scan) {
    const effective = nativeConfig(next,classicOnlySets);
    effective.sites = await Promise.all(effective.sites.map(async site => ({
      ...site,matchKey:hasKeywords(site) || hasReferrers(site) ? await selectorKey(site) : null,
    })));
    if (classic.statistics) {
      const baseline = classic.statistics(), statistics = {};
      const prior = checkpoint ?? engine?.checkpoint();
      for (const rule of effective.rules) if (rule.legacySet) {
        statistics[rule.id] = prior?.statistics?.[rule.id] ?? baseline[rule.id] ?? {start:sample.wall,total:0};
      }
      if (prior) checkpoint = {...prior,statistics};
      else {
        seeds = {...seeds};
        for (const [id,stat] of Object.entries(statistics)) seeds[id] = {...seeds[id],statistics:stat};
      }
    }
    if (engine) engine = engine.reconfigure(effective,checkpoint);
    else {
      accountedAt = sample.wall;
      lastSample = sample;
      engine = createEngine(effective,{start:accountedAt,checkpoint,seeds});
    }
    config = next;
    schedule = compileSchedule(config.protection?.windows ?? []);
    ruleMap = new Map(effective.rules.map((rule,order) => [rule.id,{...rule,order,compiled:compileSchedule(rule.schedule)}]));
    nativeSites = effective.sites.filter(site => effective.rules.some(rule => rule.members.includes(site.id)));
    legacyEntrySites = new Set(effective.rules.filter(rule => rule.enabled && isLegacyEntry(rule,effective)).flatMap(rule => rule.members));
    let snapshot = engine.snapshot();
    if (classic.lockdowns) {
      const expiries = classic.lockdowns(next,sample.wall);
      let changed = false;
      for (const {id} of nativeSites) {
        const until = expiries.get(id) ?? null;
        if (snapshot[id].lockdownUntil === until) continue;
        engine.apply({type:'set-lockdown',site:id,until});
        changed = true;
      }
      if (changed) snapshot = engine.snapshot();
    }
    // The kernel retained live observations and admissions for unchanged
    // entry rules. Diff them against the new target selection.
    observed.clear();
    for (const [id,site] of Object.entries(snapshot)) observed.set(id,new Map(site.tabs.map(tab => [tab.id,tab])));
    await evaluate(sample,undefined,scan,true);
  }

  // Return the durable write separately from the live queue. A repository
  // commit may already own its storage queue and be waiting for our next
  // transaction, which must include the command's mutation.
  function command(operation) {
    const sample = sampleClock();
    return enqueue(async () => {
      const desired = await evaluate(sample,undefined,true,true,false);
      const result = await operation(sample,desired);
      await evaluate(sample,undefined,false,false,false);
      return {result,durable:Promise.resolve(persist(engine.checkpoint()))};
    }).then(async ({result,durable}) => {await durable;return result;});
  }

  function allowance(tabId, action) {
    return command(async (sample,desired) => {
      const tab = records.get(tabId);
      if (!tab) return false;
      const state = stateFor(tab,sample.wall,desired);
      let selected, shortest = Infinity, order = Infinity;
      for (const site of state.sites) for (const b of site.budgets) {
        if (!b.active) continue;
        const seconds = b.balance * 60, set = ruleMap.get(b.id).legacySet ?? Infinity;
        if (seconds < shortest || seconds === shortest && set < order) {
          selected = {id:b.id};shortest = seconds;order = set;
        }
      }
      const classicRows = classic.refreshAllowance?.(tabId,state.target,sample.wall) ?? classic.timers?.(tabId,state.target) ?? [];
      for (const row of classicRows) if (Number.isFinite(row.budgetSecsLeft) &&
          (row.budgetSecsLeft < shortest || row.budgetSecsLeft === shortest && row.set < order)) {
        selected = {row};shortest = row.budgetSecsLeft;order = row.set;
      }
      if (!selected) return false;
      if (selected.row) return classic.changeAllowance(tabId,selected.row,action,sample.wall);
      return engine.allowanceCommand(selected.id,action);
    });
  }

  return {
    configure(next, options = {}) {
      const sample = sampleClock();
      return enqueue(async () => {
        advance(sample);
        await install(next,options,sample,running);
      });
    },
    transaction(callback) {
      const sample = sampleClock();
      return enqueue(async () => {
        await evaluate(sample,undefined,true,true,false);
        classic.sample?.(sample.wall);
        const result = await callback(engine?.checkpoint());
        // The commit owns this accounting instant. Events that arrived during
        // the storage operation are replayed against the new configuration.
        if (result?.config) await install(result.config,result,sample,false);
        return result;
      });
    },
    async start() {
      if (running) return queue;
      running = true;
      listener(browser.tabs.onCreated, raw => {
        const order = ++observationOrder;
        event(() => observeTab(raw,order));
      });
      listener(browser.tabs.onUpdated, (_id, change, raw) => {
        if (!['url','audible','status','title','mutedInfo','discarded'].some(key => key in change)) return;
        const order = ++observationOrder;
        event(() => {
          const tab = observeTab(raw,order);
          if (tab && !tab.gate && (change.status !== undefined || change.title !== undefined)) {
            tab.metadataPending = true;
            if (change.status === 'loading' && tab.filter) tab.filter.documentUrl = null;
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
      listener(browser.webNavigation?.onBeforeNavigate, detail => onNavigate(detail,true,true));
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
      const sample = sampleClock();
      return enqueue(async () => { await evaluate(sample,undefined,true,true); return engine?.checkpoint(); });
    },
    apply(action) {
      const sample = sampleClock();
      return enqueue(async () => {
        if (!engine) return;
        advance(sample);
        engine.apply(action);
        await evaluate(sample);
      });
    },
    statisticsView() {
      const sample = sampleClock();
      return enqueue(async () => {
        await evaluate(sample,undefined,true,true);
        classic.sample?.(sample.wall);
        return classic.statisticsView(engine.checkpoint());
      });
    },
    allowance,
    restartStatistics(ids) {
      return command(async sample => {
        classic.sample?.(sample.wall);
        engine.restartStatistics(ids);
        await classic.restartStatistics?.(ids,sample.wall);
      });
    },
    ownsTab: id => owned.has(id),
    checkpoint: () => engine?.checkpoint(),
    seeds: () => engine?.seeds() ?? {},
    snapshot: () => lastSnapshot,
  };
}
