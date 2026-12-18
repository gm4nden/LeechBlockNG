import {createEngine, isLegacyEntry, navigationTargetFor, selectorIdentity} from '../prototype/simulation.mjs';
import {compileSchedule, scheduleActive, nextScheduleChange} from '../prototype/simulation-time.mjs';
import {matchesPage,classicPageMatch,cleanClassicURL as classicURL} from '../prototype/matching.mjs';
import {classicPagePassword,compileInstalledRules} from '../prototype/installed-rules.mjs';
import {passwordProofs} from '../prototype/demo-credentials.mjs';
import {filterUnavailableOnOpen, redirectCycle, redirectDestination} from '../prototype/page-response.mjs';

const MANAGEMENT = /^about:(addons|support|profiles|debugging)(?:[?#]|$)/i;
const MANUAL_FIREFOX_PAGE = /^about:config(?:[?#]|$)/i;
const webPage = url => typeof url === 'string' && /^https?:\/\//i.test(url);
const recoverableBalance = budget => Boolean(budget.recovery) && budget.balance > 0;
const scriptablePage = url => webPage(url) || typeof url === 'string' && /^file:\/\//i.test(url);
const canonicalURL = url => { try { return new URL(url).href; } catch { return url; } };
const sameAddressWithoutFragment = (a,b) => a.split('#',1)[0] === b.split('#',1)[0];
// Reader View is matched against the article, but the gate must restore the
// actual Firefox tab address rather than silently exit Reader View.
function matchingURL(url) {
  if (typeof url !== 'string' || !url.startsWith('about:reader?')) return url;
  const article = new URL(url).searchParams.get('url');
  return webPage(article) ? article : url;
}
const targetPage = url => {
  const target = classicURL(url);
  return typeof target === 'string' && (scriptablePage(target) || MANAGEMENT.test(target) || MANUAL_FIREFOX_PAGE.test(url));
};
const gateSessionKey = 'website-gate-match-v1', muteSessionKey = 'website-filter-mute-v1';
const customBlockSessionKey = 'website-custom-block-v1';
const gates = new Set(['click', 'waiting', 'continue']);
const fields = ['url', 'title', 'referrer', 'text', 'matchKey', 'metadataUnknown', 'visitPending', 'waitPending', 'private', 'active', 'browserActive', 'focused', 'classicFocused', 'scopeUnknown', 'loadedTime', 'audio', 'gated', 'waitGate', 'recoveryGate', 'filterUnavailable', 'classicMatch', 'redirectChain'];
const timeText = seconds => {
  const n = Math.max(0, Math.ceil(seconds));
  const m = Math.floor(n / 60), s = String(n % 60).padStart(2, '0');
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${s}` : `${m}:${s}`;
};
const dateText = time => new Date(time).toLocaleString(undefined, {weekday:'short', hour:'numeric', minute:'2-digit', second:'2-digit'});
const sameClassicMatch = (a,b) => a === b || a && b && a.matched === b.matched && a.countOnly === b.countOnly &&
  a.timerMatch === b.timerMatch && a.accounting === b.accounting && a.keyword === b.keyword && a.unknown === b.unknown;
const changed = (a,b) => fields.some(field => field === 'classicMatch'
  ? !sameClassicMatch(a[field],b[field]) : a[field] !== b[field]);
const activeRemote = site => Boolean(site.remoteURL && site.remoteURL === site.remoteSnapshotURL);
const hasKeywords = site => site.classicPolicy ? Boolean(site.classicPolicy.regexpKeyword || site.classicPolicy.keywordRE) :
  site.regexKeyword || site.keywords?.length || activeRemote(site) && site.remoteKeywords?.length;
const usesKeywords = site => !site.classicPolicy?.disable && hasKeywords(site);
const hasReferrers = site => site.classicPolicy ? Boolean(site.classicPolicy.referRE) : site.referrers?.length || activeRemote(site) && site.remoteReferrers?.length;
const scopedTabs = site => site.tabScope === 'active' || site.tabScope === 'background';
const inPrivacyScope = (site, isPrivate) => !(site.privacy === 'private' && !isPrivate || site.privacy === 'normal' && isPrivate);
const matchedKeyword = (site,match,keyword) =>
  match === true && usesKeywords(site) && typeof keyword === 'string' && keyword ? keyword : null;
const optedInKeyword = (site,match,keyword) =>
  site.classicPolicy?.showKeyword ? matchedKeyword(site,match,keyword) : null;
const keywordRedirectKey = site => site.redirectUrl?.includes('$K') ? site.redirectKey : null;
const matchesRedirectKey = (site,key) => key && (key === site.redirectKey || key === site.previousRedirectKey);
const savedRedirectKeyword = (site,match,entry) =>
  keywordRedirectKey(site) && matchesRedirectKey(site,entry?.[5]) ? matchedKeyword(site,match,entry[6]) : null;
function gateMatchEntry(site,match,refer,display,redirectKeyword) {
  const entry = [site.id,site.matchKey,match,refer];
  if (display || redirectKeyword) entry.push(display);
  if (redirectKeyword) entry.push(keywordRedirectKey(site),redirectKeyword);
  return entry;
}
const tracksNavigation = (rule, config) => isLegacyEntry(rule,config) ||
  Boolean(rule.classicPolicy && (!rule.classicPolicy.activeBlock || rule.classicPolicy.general.processActiveTabs));
// The immutable selectors are installed anew on a configuration change.
// Reuse their matching views across tab events and heartbeats.
const selectorViews = new WeakMap();
const classicReferrers = new WeakMap();
function views(site) {
  if (!selectorViews.has(site)) {
    const url = {...site,keywords:[],remoteKeywords:[],regexKeyword:undefined,referrers:[],remoteReferrers:[]};
    selectorViews.set(site,{
      url,
      referred:{...url,regexBlock:'.*'},
      keywords:{...site,referrers:[],remoteReferrers:[],regexBlock:'.*'},
      referrer:{...site,keywords:[],remoteKeywords:[],regexKeyword:undefined,patterns:[],remotePatterns:[],exceptions:[],remoteExceptions:[],regexBlock:'',regexAllow:'',referrerMode:'block'}
    });
  }
  return selectorViews.get(site);
}
// Fingerprint just the inputs to the matcher. A changed schedule or response
// is re-evaluated normally; a changed target cannot reuse an old match.
async function fingerprint(value) {
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest),byte => byte.toString(16).padStart(2,'0')).join('');
}
async function matchKeys(site) {
  if (!hasKeywords(site) && !hasReferrers(site)) return {matchKey:null};
  const canonical = selectorIdentity(site,{scope:false});
  const ordered = selectorIdentity(site,{scope:false,ordered:true});
  const matchKey = await fingerprint(canonical);
  // Match proofs written before list canonicalization used the exact array
  // order. Recognize them under the unchanged selector and store the new key.
  return {matchKey,orderedMatchKey:ordered === canonical ? matchKey : await fingerprint(ordered)};
}
async function redirectKeys(site) {
  const policy = site.classicPolicy;
  if (!policy || policy.disable || site.blockAction !== 'redirect') return {redirectKey:null};
  const {general,sortSites,showTimer,timerVisible,timerLabel,timerSize,timerAnchor,timerOffsetX,timerOffsetY,...set} = policy;
  // The custom page also displays this set's message and owns its retry
  // deadline. Its proof must cover more than the loop guard's redirect.
  const [redirectKey,previousRedirectKey,customBlockKey] = await Promise.all([
    fingerprint(JSON.stringify([site.redirectUrl,policy.set,selectorIdentity(site)])),
    // Older custom-page and gate proofs fingerprinted the entire policy.
    fingerprint(JSON.stringify(policy)),
    fingerprint(JSON.stringify([set,general.matchSubdomains,general.allowLBWebsite,general.disableLink,
      general.clockOffset,general.processActiveTabs,general.allFocused,general.useDocFocus])),
  ]);
  return {redirectKey,previousRedirectKey,customBlockKey};
}
const mediaIndex = index => Number.isSafeInteger(index) && index >= 0;
const mediaFrame = frame => Array.isArray(frame) && frame.length > 0 && frame.every(step =>
  step && mediaIndex(step.index) && typeof step.url === 'string' &&
  typeof step.id === 'string' && typeof step.name === 'string');
const cleanMedia = entries => Array.isArray(entries) ? entries.filter(m => m &&
  ['video', 'audio'].includes(m.kind) && mediaIndex(m.index) && Number.isFinite(m.seconds) && m.seconds >= 0 &&
  (m.sourceKey === undefined || typeof m.sourceKey === 'string' && m.sourceKey.length === 16 && /^[0-9a-f]{16}$/.test(m.sourceKey)) &&
  (m.frame === undefined || mediaFrame(m.frame))).slice(0,16).map(({kind,index,seconds,playing,frame,sourceKey}) =>
    ({kind,index,seconds,playing:Boolean(playing),...(sourceKey ? {sourceKey} : {}),
      ...(frame ? {frame:frame.map(({index,url,id,name}) => ({index,url,id,name}))} : {})})) : [];


/** A tab's gate address is its session state, not part of configuration history
 * or the usage checkpoint. Firefox restores it along with that specific tab. */
function decodeGate(gateURL, url) {
  if (typeof url !== 'string') return null;
  const validTarget = target => targetPage(target) && !target.startsWith(gateURL);
  if (!url.startsWith(gateURL + '#')) {
    const root = gateURL.slice(0,-'website/gate.html'.length);
    if (!url.startsWith(root)) return null;
    const legacy = /^(?:[\w-]+\/)?(?:blocked|delayed|password)\.html\?\d+&(.*)$/s.exec(url.slice(root.length));
    return legacy && validTarget(legacy[1]) && !MANUAL_FIREFOX_PAGE.test(legacy[1]) ? {url:legacy[1],media:[],legacy:true} : null;
  }
  try {
    const gate = JSON.parse(decodeURIComponent(url.slice(gateURL.length + 1)));
    if (!validTarget(gate.url)) return null;
    return {url:gate.url, media:cleanMedia(gate.media), filterFallback:gate.filterFallback === true,
      filterRejection:typeof gate.filterRejection === 'string' ? gate.filterRejection : null};
  } catch { return null; }
}

/** One event queue and one accounting engine for all windows and tabs. Events
 * advance the previous observations to their timestamp before replacing them.
 * A gap larger than the normal heartbeat is reconciled as idle, not playback. */
export function createEnforcement(browser, {clock = Date.now, monotonicClock = clock === Date.now ? () => performance.now() : clock, persist = () => {}, moveTimer, classic = {}, statisticsView, restartRetiredStatistics, tickMs = 1000, sleepCutoffMs = 5000, onError = error => console.warn('[LBNG website]', error)} = {}) {
  const gateURL = browser.runtime.getURL('website/gate.html');
  const records = new Map(), observed = new Map(), listeners = [];
  // Firefox can report the stopped load before the start of its replacement.
  // Only take over a stopped tab if it is still idle on the next heartbeat.
  const stoppedLoads = new Set();
  const confirmsRedirectDocuments = Boolean(browser.webNavigation?.onDOMContentLoaded?.addListener);
  // Firefox exposes contentTitle || the displayed tab label, not whether
  // the returned title belongs to the document. Learn the browser's actual
  // new-tab labels when available, with the default English label for a
  // cold start before any new tab has been observed.
  const emptyTabTitles = new Set(['New Tab']);
  let config, engine, schedule, ruleMap, nativeSites = [], referrerSites = [], keywordSites = [], enabledSiteIds, legacyEntrySites = new Set(), focusWindow = null, lastFocusedWindow = null;
  let redirectPolicies = new Map();
  let accountedAt, lastSample, running = false, interval, queue = Promise.resolve(), effectsChanged = false, checkpointPending = false;
  let scanEvery = 1000, saveEvery = 10000, lastScanAt = -Infinity, lastSaveAt = -Infinity;
  let overrideIcon = false;
  let lastSnapshot = {}, owned = new Set(), protectionLabel = '', breakOffer;
  let observationOrder = 0, browserVersion = 0, latestSample, refreshQueued = false, queryingTabs = false, hasScanned = false, warmScan, runGeneration = 0;
  // Retain scope evidence during discovery, not historical documents that
  // cannot safely be restored, read or redirected before the first scan.
  const coldActivations = new Map(), coldTopology = new Map();
  let coldScopeBaseline, coldFocusOrder = 0;
  const between = (order,a,b) => order > Math.min(a,b) && order <= Math.max(a,b);
  const movedBetween = (id,a,b = observationOrder) =>
    coldTopology.get(id)?.some(order => between(order,a,b));
  const switchedBetween = (window,a,b = observationOrder) =>
    coldActivations.get(window)?.some(entry => between(entry.order,a,b));
  let monotonicTicksDuringSleep = false, android = false, requiresDocumentFocus = false, tracksGrace = false;
  const readClock = () => ({wall:clock(),monotonic:Math.floor(monotonicClock()),browserVersion});
  const sampleClock = () => latestSample = readClock();

  function enqueue(fn) {
    const result = queue.then(fn);
    queue = result.catch(onError);
    return result;
  }
  function record(id) {
    if (!records.has(id)) records.set(id, {id, url:'', title:'', text:'', referrer:'', active:false, windowId:null, audible:false, incognito:false, muted:false, titleKnown:false, textKnown:false, referrerKnown:false, documentId:null, gate:null, gateProof:null, savedGateProof:null, pendingGateProof:null, gateSessionRead:false, muteSessionRead:false, muteSessionOwned:false, filter:null, resume:null, warning:null});
    return records.get(id);
  }
  function resetDocument(tab) {
    tab.title = tab.text = tab.referrer = '';
    tab.titleKnown = tab.textKnown = tab.referrerKnown = false;
    tab.metadataUnreadable = false;
    tab.documentId = tab.replacedDocumentId = tab.readerDocumentId = tab.readerKey = null;
    tab.gateProof = tab.pendingGateProof = null;
    tab.loadedTime = null;
    tab.documentFocused = undefined;
    tab.returnedFromGate = tab.handoff = false;
    tab.readerArticle = tab.readerSwitch = tab.resume = tab.filterFailure = null;
    tab.ownCommit = null;
    tab.readerPreviousTitle = null;
    if (tab.filter) tab.filter.documentUrl = null;
  }
  function clearRedirectChain(tab) {
    tab.redirectChain = null;
  }
  function retireRepeatGate(tab) {
    tab.repeatGateRetired = true;
    tab.repeatGateOwned = false;
    tab.restoredContinues = null;
  }
  function observeUrl(tab, url, sameDocument = false, extensionNavigation = false) {
    if (url == null) return;
    // A fragment change can be reported after the Tabs URL already moved.
    // The hold and its original playing state belong to that same document.
    if (sameDocument && tab.mediaHold &&
        (tab.mediaHold.url === tab.url || tab.mediaHold.url === tab.urlChangeObserved?.from))
      tab.mediaHold.url = url;
    if (tab.url === url) return;
    if (tab.url && tab.url !== 'about:blank') retireRepeatGate(tab);
    if (!extensionNavigation && (tab.redirectChain || tab.navigationFailure) && canonicalURL(tab.url) !== canonicalURL(url)) {
      clearRedirectChain(tab);
      tab.navigationFailure = null;
    }
    if (tab.manualReturn !== url) tab.manualReturn = null;
    if (tab.customBlock && canonicalURL(url) !== tab.customBlock.destination) tab.customBlock = tab.discardedCustomBlock = null;
    const previousGate = tab.gate;
    const nextGate = decodeGate(gateURL, url);
    const sameTarget = matchingURL(previousGate?.url ?? tab.url) === matchingURL(nextGate?.url ?? url);
    const wasReader = !previousGate && matchingURL(tab.url) !== tab.url;
    const isReader = !nextGate && matchingURL(url) !== url;
    const readerContinuity = wasReader && isReader && sameTarget;
    const webContinuity = sameDocument && !previousGate && !nextGate && !wasReader && !isReader;
    const previousTitle = sameTarget && !previousGate && tab.titleKnown ? null : tab.browserTitle;
    if (webContinuity) {
      // History changes can alter the selectors but not the document's
      // referrer. In particular, the restored document may not yet have
      // answered its first metadata request with a content token.
      tab.titleKnown = tab.textKnown = false;
    } else if (!sameTarget || wasReader && !isReader && !nextGate) {
      // A tabs URL update alone cannot establish document continuity. Hold
      // the proof until a receiver confirms its token, or the browser
      // confirms same-document history for a tokenless gate handoff.
      const pending = !previousGate && !nextGate && !wasReader && !isReader
        ? tab.pendingGateProof
          ?? (tab.gateProof && (tab.documentId || tab.returnedFromGate)
            ? {...tab.gateProof,documentId:tab.documentId,awaitingHistory:!tab.documentId} : null)
        : null;
      resetDocument(tab);
      tab.pendingGateProof = pending;
    }
    if (isReader && !readerContinuity) {
      // A toggle enters a different browser document for the same article.
      // Its proof must never be saved under the intermediate HTTP token.
      tab.documentId = tab.replacedDocumentId = tab.readerDocumentId = tab.readerKey = null;
      tab.documentFocused = undefined;
      tab.readerPreviousTitle = previousTitle;
      if (tab.readerSwitch && matchingURL(tab.readerSwitch) === matchingURL(url)) {
        tab.ownCommit = url;
        tab.readerSwitch = null;
      }
    }
    if (nextGate) {
      tab.mediaHold = null;
      tab.gateSessionRead = false;
      if (previousGate) tab.gateProof = null;
    }
    if (sameTarget && previousGate && !nextGate) {
      tab.documentId = tab.replacedDocumentId = tab.readerDocumentId = tab.readerKey = null;
      tab.documentFocused = undefined;
      tab.titleKnown = tab.textKnown = false;
      tab.handoff = true;
      tab.returnedFromGate = true;
      if (previousGate.media.length) tab.resume = {url,media:previousGate.media};
    } else if (!sameTarget) tab.handoff = false;
    if (nextGate) tab.gateLoadedAt = monotonicClock();
    tab.loadingDocument = null;
    // Keep mute ownership across navigation, but reapply filters to new docs.
    if (tab.filter) tab.filter.documentUrl = null;
    effectsChanged = true;
    tab.url = url;
    tab.gate = nextGate;
    if (nextGate) tab.warning = null;
  }
  function rememberEmptyTitle(raw) {
    // A transient about:blank during a process switch can retain any
    // document's label, even at startup. Learn only the browser's actual
    // new-tab label, after its navigation completes.
    if (raw.status === 'complete' && raw.title && raw.url === 'about:newtab') {
      emptyTabTitles.add(raw.title.trim());
    }
  }
  function observeTab(raw, order = Infinity, change) {
    if (raw?.id == null || raw.id < 0) return;
    const tab = record(raw.id);
    if (order < tab.navigationOrder && raw.url !== tab.url) return;
    rememberEmptyTitle(raw);
    const pending = tab.navigation;
    // A process switch from the gate to a web page can report about:blank
    // before the new content script is ready. An actual navigation to blank
    // still goes through onNavigate and cancels the pending handoff.
    const url = raw.url;
    const switchingPlayer = (pending || tab.resume || tab.handoff || tab.manualReturn) && url === 'about:blank';
    const restoringCustom = (tab.discardedCustomBlock || tab.customBlock?.waitingForLoad) && url === 'about:blank';
    // An onUpdated notification may still describe the previous document
    // while Firefox switches to our local gate. Do not undo that handoff
    // on an outgoing snapshot.
    if (tab.departure || tab.nextNavigation && (tab.customBlock || tab.redirectChain)) {
      // Tab.url can still describe the outgoing document, or can announce a
      // server redirect before its document commits. Neither is a new visit.
      if (url === tab.url && (!change || 'audible' in change) && raw.audible !== undefined)
        tab.audible = raw.audible;
      if (!change || 'url' in change || 'status' in change) {
        tab.navigationObservation = {raw,complete:change?.status === 'complete'};
        // A URL update can still carry the previous request's loading
        // status. Only a new loading event or fresh scan gives evidence
        // that the current request started after onBeforeNavigate.
        if (change?.status === 'loading' && tab.nextNavigation && !tab.departure?.failedAddress) stoppedLoads.delete(tab);
        if ((!change || 'status' in change) && raw.status === 'loading' &&
            (tab.departure?.started || tab.departure?.superseded)) tab.departure.loading = true;
      }
    } else if (restoringCustom) {
      if (raw.discarded === false) {
        tab.discarded = false;
        tab.status = 'loading';
      }
    } else if (!switchingPlayer && !(pending && raw.url === pending.from && monotonicClock() < pending.until)) {
      const urlChanged = url != null && tab.url !== url;
      if (urlChanged && tab.url) tab.urlChangeObserved = {url,from:tab.url,
        id:tab.documentId ?? tab.pendingGateProof?.documentId ?? null,focused:tab.documentFocused,loadedTime:tab.loadedTime};
      observeUrl(tab, url);
      if (urlChanged) {
        tab.metadataUnreadable = false;
        if (!tab.gate) tab.loadedTime = accountedAt;
      }
      if (raw.discarded !== undefined && (!change || 'discarded' in change || urlChanged)) {
        // Discard destroys the document; cached title/body evidence must not
        // be used for its replacement when Firefox activates the tab.
        if (!tab.gate && raw.discarded && !tab.discarded) {
          resetDocument(tab);
          markCustomDiscarded(tab);
        }
        if (tab.discarded && !raw.discarded) tab.metadataUnreadable = false;
        tab.discarded = raw.discarded;
      }
      if (pending && (url === pending.to ? raw.status !== 'loading' : url !== pending.from)) tab.navigation = null;
      // Reader View supplies an article title but has no content script.
      // On ordinary pages an updated Tab can still carry the old document's
      // title, so confirm it with the receiver before changing a match.
      if (!tab.gate && raw.title !== undefined && (!change || urlChanged || 'title' in change || change.status === 'complete')) {
        if (matchingURL(url) !== url) {
          // Firefox can set the article title at DOMContentLoaded, before
          // the shell completes. Do not permanently blacklist an ordinary
          // cold loading title. Reject known prior labels and URL fallbacks;
          // an unobserved localized previous label on a cold start cannot
          // be distinguished from a genuine title by the Tabs API.
          const article = matchingURL(url), title = raw.title.trim();
          // A distinct label (even Firefox's URL placeholder) ends any
          // ambiguity about a later article sharing the previous page's title.
          if (title && title !== tab.readerPreviousTitle?.trim()) tab.readerPreviousTitle = null;
          if (!tab.discarded && raw.status === 'complete' && title && title !== 'about:reader' &&
              title !== url && title !== article && title !== article.replace(/^https?:\/\//i,'') &&
              title !== article.replace(/^https?:\/\/(?:www\.)?/i,'') && title !== tab.readerPreviousTitle?.trim() &&
              (tab.titleKnown && tab.title.trim() === title || !emptyTabTitles.has(title))) {
            tab.title = raw.title;
            tab.titleKnown = true;
            tab.readerPreviousTitle = null;
          } else if (urlChanged || !tab.titleKnown || 'title' in (change ?? {})) {
            tab.title = '';
            tab.titleKnown = false;
          }
        } else if (raw.title !== tab.title || change?.title !== undefined) {
          tab.title = raw.title;
          tab.titleKnown = false;
        }
      }
      if (raw.title !== undefined) tab.browserTitle = raw.title;
      if (raw.isArticle !== undefined) tab.isArticle = raw.isArticle;
      if (raw.audible !== undefined) tab.audible = raw.audible;
      if (urlChanged && change && change.status === undefined) tab.status = 'loading';
      else if (raw.status !== undefined && (!change || urlChanged || 'status' in change)) {
        tab.status = raw.status;
        if (raw.status === 'complete') tab.handoff = false;
      }
      if (tab.status === 'loading') tab.metadataUnreadable = false;
    }
    // Activation events, not the incidental Tab in an unrelated update,
    // establish the active tab of a known window. Fresh scans also do so.
    if (raw.active !== undefined && (!change || !tab.scopeUnknown && (tab.windowId === null || raw.windowId !== tab.windowId))) {
      tab.active = raw.active;
      tab.scopeOrder = order === Infinity ? observationOrder : order;
      tab.scopeUnknown = false;
    }
    if (raw.windowId !== undefined && (!change || !tab.scopeUnknown)) tab.windowId = raw.windowId;
    if (raw.incognito !== undefined) tab.incognito = raw.incognito;
    // An unrelated onUpdated event carries a whole Tab snapshot which can
    // predate our own mute update. Only a mute change (or a fresh query /
    // update result) is authoritative about its attribution.
    observeMute(tab,change ? change.mutedInfo : raw.mutedInfo);
    return tab;
  }
  function observeMute(tab,mutedInfo) {
    if (mutedInfo) {
      tab.mutedInfo = mutedInfo;
      tab.muted = mutedInfo.muted;
      if (tab.filter?.mutedByUs && !ourMute(tab)) tab.filter.mutedByUs = false;
    }
  }
  function focused(tab) {
    return Boolean(tab.active && (focusWindow === null || tab.windowId === focusWindow));
  }
  function page(tab) {
    const gated = Boolean(tab.gate), focusedTab = focused(tab), general = config.classicGeneral ?? config.legacy?.options;
    return {url:matchingURL(tab.gate?.url ?? tab.url),title:tab.title,text:tab.text,referrer:tab.referrer,private:tab.incognito,
      scopeUnknown:Boolean(tab.scopeUnknown || tab.windowId == null),redirectChain:tab.redirectChain ?? null,
      active:Boolean(tab.active && (lastFocusedWindow == null || tab.windowId === lastFocusedWindow)), browserActive:Boolean(tab.active), focused:focusedTab,
      classicFocused:Boolean((general?.allFocused ? tab.active : focusedTab) && (!requiresDocumentFocus || tab.documentFocused === true)),
      loadedTime:tab.loadedTime ?? null,audio:!gated && tab.audible,gated,
      recoveryGate:gated && tab.gateProof?.recoveryGate === true,
      waitGate:gated && (tab.gateEffectiveMonotonic ?? -Infinity) <= lastSample.monotonic};
  }
  function proofEntry(site, tab, p) {
    return site.matchKey && inPrivacyScope(site,p.private) &&
      tab.gateProof?.matches.find(([id,key]) => id === site.id && key === site.matchKey);
  }
  function savedDecision(site, tab, p) {
    return tab.gateProof?.target === p.url ? proofEntry(site,tab,p) : undefined;
  }
  function referrerDecision(site, tab, p) {
    if (!hasReferrers(site)) return null;
    const saved = proofEntry(site,tab,p)?.[3];
    if (saved != null) return saved;
    if (site.classicPolicy && tab.referrerKnown) {
      if (!classicReferrers.has(site)) {
        let expression;
        try { expression = new RegExp(site.classicPolicy.referRE,'i'); } catch { /* Invalid compiled archive expression */ }
        classicReferrers.set(site,expression);
      }
      return Boolean(classicReferrers.get(site)?.test(p.referrer));
    }
    if (!tab.referrerKnown) return null;
    // Evaluate the referrer independently from the URL and keywords. This
    // preserves exemptions as well as referrer-only positive matches.
    return matchesPage(views(site).referrer,p);
  }
  function targetDecision(site, tab, p) {
    if (site.classicPolicy) {
      const refer = referrerDecision(site,tab,p);
      const test = referrerMatch => {
        const match = classicPageMatch(site,p,{ignoreKeywords:true,referrerMatch});
        return match.block || match.count;
      };
      if (!hasReferrers(site) || refer != null) return test(refer ?? undefined);
      const without = test(false), withReferrer = test(true);
      return without === withReferrer ? without : null;
    }
    const selector = views(site);
    const without = matchesPage(selector.url,p);
    if (!hasReferrers(site)) return without;
    const refer = referrerDecision(site,tab,p);
    if (refer === false) return without;
    const withReferrer = site.referrerMode !== 'allow' && matchesPage(selector.referred,p);
    return refer === true || without === withReferrer ? withReferrer : null;
  }
  function matchDecision(site, tab, p) {
    if (site.classicPolicy) {
      const evidence = classicObservation(site,tab,p);
      return evidence.unknown ? null : evidence.matched;
    }
    if (!site.matchKey) return matchesPage(site,p);
    const saved = savedDecision(site,tab,p)?.[2];
    if (tab.gate && saved != null) return saved;
    const target = targetDecision(site,tab,p);
    if (target === false || !hasKeywords(site)) return target;
    if (!tab.titleKnown || site.keywordScope !== 'title' && !tab.textKnown) {
      return tab.returnedFromGate && saved != null ? saved : null;
    }
    return matchesPage(views(site).keywords,p) ? target : false;
  }
  function classicObservation(site,tab,p) {
    const refer = referrerDecision(site,tab,p);
    const saved = site.classicPolicy.disable ? null : savedDecision(site,tab,p);
    const url = classicURL(p.url);
    const check = (referrerMatch,ignoreKeywords) => classicPageMatch(site,p,{referrerMatch,ignoreKeywords});
    const urlOnly = check(refer ?? false,true);
    const alternative = refer == null && hasReferrers(site) ? check(true,true) : urlOnly;
    const unresolvedBlockSource = urlOnly.block !== alternative.block;
    const unresolvedReferrer = unresolvedBlockSource || urlOnly.count !== alternative.count || urlOnly.countOnly !== alternative.countOnly;
    const keywords = usesKeywords(site);
    const unknownKeyword = keywords && (urlOnly.block || alternative.block) && !MANAGEMENT.test(url) &&
      (!tab.titleKnown || !site.classicPolicy.titleOnly && !tab.textKnown);
    const result = keywords ? check(refer ?? false,false) : urlOnly;
    const unknown = unresolvedReferrer || unknownKeyword;
    const proved = (tab.gate || tab.returnedFromGate && unknownKeyword) && saved?.[2] != null;
    const savedMatch = proved && saved[2];
    const keyword = proved ? tab.gate && optedInKeyword(site,savedMatch,saved[4]) || null : result.keyword ?? null;
    return {matched:proved ? savedMatch : !unknown && (result.block || result.countOnly),
      blockDecision:proved ? savedMatch && !result.countOnly : unresolvedBlockSource || unknownKeyword ? null : result.block,
      countOnly:result.countOnly === true,
      timerMatch:savedMatch || !unresolvedReferrer && (urlOnly.block || urlOnly.countOnly),
      accounting:scriptablePage(url) && Boolean(savedMatch || !unresolvedReferrer && result.count),
      keyword,unknown:!proved && unknown};
  }
  function eligible(site, p) {
    if (!inPrivacyScope(site,p.private)) return false;
    if (!scopedTabs(site)) return true;
    if (p.scopeUnknown) return false;
    const active = site.classicPolicy ? p.active ?? p.focused : p.focused;
    return site.tabScope === 'active' ? active : !active;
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
  function validatedMatches(proof,tab,gate = false) {
    const p = page(tab);
    return proof.matches.flatMap(entry => {
      if (!Array.isArray(entry)) return [];
      let [id,key,match,refer,keyword] = entry;
      const site = key && nativeSites.find(site => site.id === id && (site.matchKey === key || site.orderedMatchKey === key));
      if (!site || !inPrivacyScope(site,p.private)) return [];
      if (gate && entry.length === 2) {
        // The original format stored only positives. Infer a referrer
        // decision only when that positive was impossible without it.
        const selector = views(site);
        const without = matchesPage(selector.url,p);
        const withReferrer = site.referrerMode !== 'allow' && matchesPage(selector.referred,p);
        match = true;
        refer = hasReferrers(site) && without !== withReferrer ? withReferrer : null;
      } else if ((entry.length !== 4 && entry.length !== 5 && entry.length !== 7) ||
          ![true,false,null].includes(match) || ![true,false,null].includes(refer)) return [];
      if (!gate || site.classicPolicy?.disable) return refer == null ? [] : [[id,site.matchKey,null,refer]];
      return [gateMatchEntry(site,match,refer,optedInKeyword(site,match,keyword),savedRedirectKeyword(site,match,entry))];
    });
  }
  async function setGateMatches(tab,proof,matches,target = proof.target) {
    tab.gateProof = {...proof,matches,target};
    const saved = tab.savedGateProof;
    if (saved?.gateKey !== proof.gateKey || sameDecisions(matches,saved.matches)) return;
    const payload = {...saved,matches};
    if (await writeSession(tab,gateSessionKey,payload)) tab.savedGateProof = payload;
  }
  // Older gate proofs hashed omitted scope defaults as null instead of "any".
  // Upgrade only those spellings of the current selector, not changed scopes.
  const oldNavigationKeys = new WeakMap();
  async function upgradeNavigationKeys(obligations) {
    if (!Array.isArray(obligations)) return;
    for (const entry of obligations) {
      if (!Array.isArray(entry) || !Array.isArray(entry[2])) continue;
      for (const member of entry[2]) {
        if (!Array.isArray(member) || member.length !== 2) continue;
        const site = nativeSites.find(site => site.id === member[0]);
        if (!site?.navigationKey || member[1] === site.navigationKey) continue;
        if (!oldNavigationKeys.has(site)) {
          const privacy = site.privacy ?? 'any', tabScope = site.tabScope ?? 'any';
          const old = [];
          if (privacy === 'any') old.push(selectorIdentity(site,{privacy:null}));
          if (tabScope === 'any') old.push(selectorIdentity(site,{tabScope:null}));
          if (privacy === 'any' && tabScope === 'any') old.push(selectorIdentity(site,{privacy:null,tabScope:null}));
          oldNavigationKeys.set(site,Promise.all(old.map(fingerprint)));
        }
        if ((await oldNavigationKeys.get(site)).includes(member[1])) member[1] = site.navigationKey;
      }
    }
  }
  function validatedNavigationObligations(proof) {
    const saved = proof?.navigationObligations;
    // Missing evidence identifies an earlier gate, not a confirmed empty
    // obligation. Invalid or obsolete typed entries cannot use that fallback.
    if (saved === undefined) return undefined;
    if (!Array.isArray(saved)) return [];
    return saved.flatMap(entry => {
      if (!Array.isArray(entry)) return [];
      if (entry.length === 2) return [entry];
      if (entry.length !== 3 || !Array.isArray(entry[2])) return [];
      const [rule,expiry,members] = entry;
      const confirmed = members.flatMap(member => Array.isArray(member) && member.length === 2 &&
        nativeSites.some(site => site.id === member[0] && site.navigationKey && site.navigationKey === member[1]) ? [member[0]] : []);
      return confirmed.length ? [[rule,expiry,confirmed]] : [];
    });
  }
  function ownsRestoredRepeatGate(tab,proof) {
    // Issued gates already carry background membership evidence (possibly
    // empty). A copied address, a superseded gate, or two copies of the same
    // session gate cannot establish ownership of a completed countdown.
    if (tab.repeatGateRetired || !Array.isArray(proof.backgroundWaits)) return false;
    if (Array.isArray(proof.repeatContinues)) {
      for (const other of records.values()) if (other !== tab && other.url === tab.url) return false;
    }
    return true;
  }
  async function restoreSessions() {
    await Promise.all([...records.values()].map(async tab => {
      // Firefox restores tab values before replacing the initial about:blank.
      // Neither an empty snapshot nor that placeholder can disprove a gate.
      if (!tab.gateSessionRead && tab.url && tab.url !== 'about:blank') {
        tab.gateSessionRead = true;
        const proof = await readSession(tab,gateSessionKey);
        // Trust only the extension-owned value for this gate instance or
        // returned document. A matched keyword is retained only for display
        // or its exact redirect policy, never the raw URL, referrer, title or body.
        const gateProof = Array.isArray(proof?.matches) && tab.gate && proof.gateKey === await fingerprint(tab.url);
        if (tab.gate && MANUAL_FIREFOX_PAGE.test(tab.gate.url) && !(gateProof && proof.manualFirefoxGate === true)) tab.gate = null;
        if (gateProof && tab.gate) {
          await upgradeNavigationKeys(proof.navigationObligations);
          const matches = validatedMatches(proof,tab,true);
          tab.savedGateProof = proof;
          tab.repeatGateOwned = ownsRestoredRepeatGate(tab,proof);
          tab.restoredContinues = tab.repeatGateOwned && Array.isArray(proof.repeatContinues) ? proof.repeatContinues : null;
          // An older record identifies the gate but not who opened it.
          tab.gate.fileGate = proof.fileGate === true;
          tab.gate.manualFirefoxGate = proof.manualFirefoxGate === true;
          if (matches.length || proof.readerBack || proof.recoveryGate || proof.navigationObligations !== undefined ||
              tab.gate.fileGate && /^file:/i.test(tab.gate.url) || tab.gate.manualFirefoxGate) {
            await setGateMatches(tab,proof,matches,matchingURL(tab.gate.url));
          } else {
            // An earlier gate can have only obsolete selector keys. There
            // is no document evidence to carry back from it or to persist.
            tab.gateProof = null;
            if (await writeSession(tab,gateSessionKey,null)) tab.savedGateProof = null;
          }
        } else if (Array.isArray(proof?.matches) && !tab.gate &&
            (matchingURL(tab.url) !== tab.url ? proof.readerKey : scriptablePage(tab.url) && proof.documentId)) {
          // The content token (web) or top-frame identity (Reader) must
          // confirm the document before a restored decision can apply.
          const matches = validatedMatches(proof,tab).filter(([id]) => {
            const site = nativeSites.find(site => site.id === id);
            return !tab.coldHistoryRoutes?.some(route => navigationTargetFor(site,route) !== navigationTargetFor(site,matchingURL(tab.url)));
          });
          tab.pendingGateProof = {...proof,matches};
          tab.savedGateProof = proof;
        } else {
          tab.gateProof = tab.pendingGateProof = null;
          if (proof && await writeSession(tab,gateSessionKey,null)) tab.savedGateProof = null;
        }
      } else if (tab.gateSessionRead && !tab.gate && !tab.gateProof && !tab.pendingGateProof && tab.savedGateProof) {
        if (await writeSession(tab,gateSessionKey,null)) tab.savedGateProof = null;
      }
      tab.coldHistoryRoutes = null;
      if (!tab.muteSessionRead) {
        tab.muteSessionRead = true;
        tab.muteSessionOwned = await readSession(tab,muteSessionKey) === true;
        if (tab.muteSessionOwned && ourMute(tab)) tab.filter = {name:null,documentUrl:null,mutedByUs:true};
      }
      if (tab.muteSessionOwned && !tab.filter?.mutedByUs && await writeSession(tab,muteSessionKey,null)) tab.muteSessionOwned = false;
      if (!tab.customBlockSessionRead && (tab.customBlockSessionRetired || tab.url && tab.url !== 'about:blank')) {
        tab.customBlockSessionRead = true;
        const proof = await readSession(tab,customBlockSessionKey);
        tab.customBlockSessionSaved = Boolean(proof);
        const site = proof && nativeSites.find(site => site.id === proof.siteId && site.customBlockKey &&
          (proof.redirectKey === site.customBlockKey || proof.redirectKey === site.previousRedirectKey));
        if (!tab.customBlockSessionRetired && site && inPrivacyScope(site,tab.incognito) &&
            webPage(proof.destination) && canonicalURL(tab.url) === proof.destination &&
            typeof proof.target === 'string' && canonicalURL(proof.target) !== proof.destination &&
            (proof.keyword == null || typeof proof.keyword === 'string') &&
            (proof.displayKeyword == null || typeof proof.displayKeyword === 'string') &&
            targetDecision(site,{}, {url:matchingURL(proof.target)}) !== false &&
            Number.isFinite(proof.createdAt) &&
            canonicalURL(redirectTarget({action:'redirect',redirectUrl:site.redirectUrl,keyword:proof.keyword},
              {target:proof.target,classicPolicy:site.classicPolicy})) === proof.destination) {
          const migrate = proof.redirectKey !== site.customBlockKey;
          if (migrate) proof.redirectKey = site.customBlockKey;
          const block = tab.customBlock = {proof,destination:proof.destination,policy:site.classicPolicy,
            created:monotonicClock()-Math.max(0,clock()-proof.createdAt),waitingForLoad:tab.status === 'loading'};
          if (tab.discarded) markCustomDiscarded(tab);
          else if (proof.discarded && !tab.customRestoreCommitted) tab.discardedCustomBlock = block;
          else if (proof.discarded) clearCustomDiscarded(tab);
          if (proof.retryDocumentId) {
            const frame = await customFrame(tab);
            if (frame?.documentId === proof.retryDocumentId || !frame && block.waitingForLoad) {
              block.retryDue = true;
            } else {
              // This was a different document at the same address, not a
              // canceled link on the receiver that requested the retry.
              tab.customBlock = null;
            }
          }
          if (migrate) tab.customBlockWrite = proof;
        }
      }
      if (tab.customBlockWrite) {
        if (tab.customBlock && await writeSession(tab,customBlockSessionKey,tab.customBlockWrite)) tab.customBlockSessionSaved = true;
        tab.customBlockWrite = null;
      }
      if (tab.customBlockSessionSaved && !tab.customBlock && await writeSession(tab,customBlockSessionKey,null)) {
        tab.customBlockSessionSaved = false;
      }
    }));
  }
  function advance(sample) {
    if (!engine) return;
    const wallDelta = sample.wall - lastSample.wall;
    const monotonicDelta = Math.max(0, sample.monotonic - lastSample.monotonic);
    // Firefox's performance clock ticks during Windows sleep. Elsewhere a
    // large forward wall gap with little monotonic progress can be a sleep
    // during which the performance clock paused. Age elapsed deadlines but
    // never attribute that unobserved gap to a focused wait or page usage.
    const frozenGap = !monotonicTicksDuringSleep && wallDelta - monotonicDelta > sleepCutoffMs;
    const elapsed = frozenGap || wallDelta >= 0 && Math.abs(wallDelta - monotonicDelta) <= 2 ? wallDelta : monotonicDelta;
    engine.advanceTo(sample.wall, {elapsed, idle:elapsed > sleepCutoffMs});
    accountedAt = sample.wall;
    lastSample = sample;
  }
  function persistCheckpoint() {
    checkpointPending = false;
    lastSaveAt = lastSample.monotonic;
    return Promise.resolve(persist(engine.checkpoint()));
  }
  function save(force = false) {
    if (!engine || !force && !checkpointPending && lastSample.monotonic-lastSaveAt < saveEvery) return;
    // Parent serializes durable writes. Never await the configuration store from
    // its own configure callback (which may be called inside a commit).
    try { persistCheckpoint().catch(onError); }
    catch (error) { onError(error); }
  }
  async function send(id, message) {
    try { return await browser.tabs.sendMessage(id, message, {frameId:0}); }
    catch { return undefined; } // restricted, unloaded or vanished document
  }
  async function queryFocus() {
    try { return await browser.windows?.getLastFocused?.(); }
    catch { /* Window can disappear during the query. */ }
  }
  async function scanTabs(sample) {
    // A query made while replaying a queued event can see a later browser
    // state. Neither its document nor its focus belongs to that event.
    // Retry after the queued observations instead of combining them.
    if (sample.browserVersion !== browserVersion) {
      queueScan(true);
      return false;
    }
    const cold = !hasScanned && legacyEntrySites.size, order = observationOrder;
    const focus = coldFocusOrder;
    queryingTabs = true;
    let tabs, window;
    try {
      [tabs,window] = await Promise.all([
        browser.tabs.query({}).then(tabs => {
          // The two requests may finish at different times. Stable scope
          // information can remain useful even if the full scan is stale.
          if (cold && !coldScopeBaseline) {
            const stable = tabs.filter(({id,windowId}) => !movedBetween(id,order) && !switchedBetween(windowId,order));
            coldScopeBaseline = {order:observationOrder,tabs:new Map(stable.map(({id,active,windowId}) => [id,{active,windowId}]))};
          }
          return tabs;
        }),
        queryFocus().then(window => {
          if (cold && window && focus === coldFocusOrder) {
            lastFocusedWindow = window.id;
            focusWindow = window.focused ? window.id : -1;
          }
          return window;
        })
      ]);
    } finally {
      queryingTabs = false;
    }
    const current = readClock();
    const elapsed = current.wall !== sample.wall || current.monotonic !== sample.monotonic;
    if (current.browserVersion !== sample.browserVersion || elapsed && latestSample !== sample) {
      queueScan(true);
      return false;
    }
    // Without an intervening observation we can timestamp newly discovered
    // state at the actual scan, never at the earlier heartbeat request.
    // Do not advance past a queued operation whose sample predates it.
    if (elapsed) {
      advance(current);
      Object.assign(sample,current);
    }
    lastScanAt = sample.monotonic;
    installScan(tabs,window);
    return true;
  }
  function installScan(tabs,window) {
    const live = new Set(tabs.map(tab => tab.id));
    for (const [id,tab] of records) if (!live.has(id) && !tab.detached) records.delete(id);
    for (const raw of tabs) rememberEmptyTitle(raw);
    for (const raw of tabs) {
      const tab = records.get(raw.id);
      // A query can run between the move events, or still report the old
      // window just after attachment. Only resolve scope in the new window.
      if (!tab?.detached && (!tab?.scopeUnknown || raw.windowId === tab.windowId)) observeTab(raw);
    }
    if (window) {
      lastFocusedWindow = window.id;
      focusWindow = window.focused ? window.id : -1;
    }
    hasScanned = true;
  }
  // Once physical tabs are known, neither heartbeats nor OS events wait on
  // discovery to enforce deadlines. A completed scan is a fresh atomic
  // observation; if browser events crossed the scan, discard it and retry.
  function refreshKnownTabs() {
    if (warmScan) return warmScan;
    const generation = runGeneration;
    warmScan = (async () => {
      while (running && generation === runGeneration) {
        const version = browserVersion;
        lastScanAt = monotonicClock();
        const [tabs,window] = await Promise.all([browser.tabs.query({}),queryFocus()]);
        if (!running || generation !== runGeneration) break;
        const sample = sampleClock();
        const installed = await enqueue(async () => {
          if (!running || generation !== runGeneration || version !== browserVersion) return false;
          await evaluate(sample,()=>installScan(tabs,window),false,true);
          return true;
        });
        if (installed) break;
      }
    })().finally(() => { if (generation === runGeneration) warmScan = null; });
    return warmScan;
  }
  const sameDecisions = (a,b) => a.length === b.length && a.every((entry,i) => Array.isArray(b[i]) && entry.length === b[i].length && entry.every((value,j) => value === b[i][j]));
  const sameRepeatContinues = (a,b) => a === b || Array.isArray(b) && Array.isArray(a) && sameDecisions(a,b);
  async function saveDocumentProof(tab, readerKey) {
    if (!tab.gateProof || !readerKey && !tab.documentId && !tab.readerSwitch) return;
    const matches = tab.gateProof.matches.filter(([id,key,,refer]) =>
      refer != null && nativeSites.some(site => site.id === id && site.matchKey === key && inPrivacyScope(site,tab.incognito)))
      .map(([id,key,,refer]) => [id,key,null,refer]);
    const previous = tab.savedGateProof;
    if (!matches.length) {
      if (previous && await writeSession(tab,gateSessionKey,null)) tab.savedGateProof = null;
      return;
    }
    const payload = readerKey ? {readerKey,...(tab.readerDocumentId ? {readerDocumentId:tab.readerDocumentId} : {}),matches}
      : {...(tab.documentId ? {documentId:tab.documentId} : {}),...(tab.readerSwitch ? {readerKey:await fingerprint(matchingURL(tab.readerSwitch))} : {}),matches};
    if (previous && !previous.gateKey && previous.documentId === payload.documentId &&
        previous.readerKey === payload.readerKey && previous.readerDocumentId === payload.readerDocumentId &&
        sameDecisions(matches,previous.matches)) return;
    if (await writeSession(tab,gateSessionKey,payload)) tab.savedGateProof = payload;
  }
  async function discardPendingProof(tab) {
    tab.pendingGateProof = null;
    if (!tab.gateProof && await writeSession(tab,gateSessionKey,null)) tab.savedGateProof = null;
  }
  async function readerMetadata(tab,url) {
    if (!tab.gateProof && !tab.pendingGateProof) return;
    let frame;
    try { frame = await browser.webNavigation.getFrame({tabId:tab.id,frameId:0}); }
    catch { return; } // Still loading, discarded, or gone.
    const article = matchingURL(url);
    if (!frame?.url || matchingURL(frame.url) === frame.url || matchingURL(frame.url) !== article ||
        tab.url !== url || frame.tabId != null && frame.tabId !== tab.id) return;
    const identity = frame.documentId ?? null;
    const key = tab.readerKey ??= await fingerprint(article);
    if (tab.readerDocumentId && identity !== tab.readerDocumentId) {
      resetDocument(tab);
      await discardPendingProof(tab);
      return;
    }
    tab.readerDocumentId = identity;
    const pending = tab.pendingGateProof;
    if (pending) {
      // Older sessions hashed the outer Reader URL, including its fragment.
      // A matching verified document ID can establish continuity even when
      // neither the current nor the frame's URL carries the old fragment.
      const sameDocument = pending.readerDocumentId && pending.readerDocumentId === identity;
      const sameArticle = sameDocument || pending.readerKey === key || pending.readerKey === await fingerprint(url) ||
        pending.readerKey === await fingerprint(url.split('#')[0]) ||
        frame.url !== url && pending.readerKey === await fingerprint(frame.url);
      if (sameArticle && (!pending.readerDocumentId || !identity || sameDocument)) {
        // Firefox versions without documentId (and a restart during a
        // pending Reader toggle) cannot prove same-document continuity.
        // Retain restrictive evidence only: never inherit an exemption.
        const matches = sameDocument ? pending.matches
          : pending.matches.flatMap(([id,key,,refer]) => {
            const site = nativeSites.find(site => site.id === id && site.matchKey === key);
            return site?.referrerMode === 'allow' ? [[id,key,null,false]] : refer === true ? [[id,key,null,true]] : [];
          });
        tab.gateProof = {...pending,matches};
        tab.returnedFromGate = true;
      }
      await discardPendingProof(tab);
    }
    await saveDocumentProof(tab,key);
  }
  async function metadata() {
    await Promise.all([...records.values()].map(async tab => {
      const focus = tab.focusObservation;
      tab.focusObservation = null;
      if (tab.gate || tab.discarded || !scriptablePage(matchingURL(tab.url))) return;
      const url = tab.url, p = page(tab);
      if (matchingURL(url) !== url) {
        await readerMetadata(tab,url);
        return;
      }
      // A tokenless handoff whose URL changed cannot borrow a referrer
      // from the new receiver until history or a new commit settles it.
      if (tab.pendingGateProof?.awaitingHistory) return;
      const candidate = site => inPrivacyScope(site,p.private) && targetDecision(site,tab,p) !== false;
      const referrerNeeded = !tab.referrerKnown && referrerSites.some(site => inPrivacyScope(site,p.private));
      const textNeeded = keywordSites.some(site => !(site.classicPolicy ? site.classicPolicy.titleOnly : site.keywordScope === 'title') && candidate(site));
      const titleNeeded = !tab.titleKnown && keywordSites.some(candidate);
      const prior = tab.urlChangeObserved;
      const focusNeeded = requiresDocumentFocus && tab.documentFocused === undefined;
      const graceNeeded = tracksGrace && !tab.documentId;
      if (!referrerNeeded && !textNeeded && !titleNeeded && !focus && !focusNeeded && !graceNeeded &&
          !tab.pendingGateProof && !(tab.gateProof && !tab.documentId)) {
        await saveDocumentProof(tab);
        return;
      }
      const observedUrl = focus?.url ?? url;
      const info = await send(tab.id, {type:'website-page-info', url:observedUrl, text:observedUrl === url && textNeeded});
      // The content script is injected at document_start. A completed
      // document without a receiver (e.g. an excluded or restricted URL)
      // cannot supply evidence now. Retry on later observations, but do not
      // make every matching tab wait indefinitely for that receiver.
      if (observedUrl === url) tab.metadataUnreadable = !info && tab.status === 'complete';
      if (info?.url !== observedUrl || observedUrl !== url && info.documentId !== focus.documentId) return;
      if (info.documentId && info.documentId === tab.replacedDocumentId) return;
      if (tab.documentId && info.documentId && tab.documentId !== info.documentId) {
        const replaced = tab.documentId;
        resetDocument(tab);
        tab.replacedDocumentId = replaced;
        tab.loadedTime = accountedAt;
      }
      tab.documentId = info.documentId ?? tab.documentId;
      const sameDocument = info.documentId && prior?.url === url && prior.id === info.documentId;
      if (sameDocument && !tab.nextNavigation && !tab.loadingDocument) tab.loadedTime = prior.loadedTime;
      if (focus && focus.documentId === info.documentId) {
        if (focus.loaded) tab.loadedTime ??= accountedAt;
        tab.documentFocused = focus.focus;
      } else if (requiresDocumentFocus && tab.documentFocused === undefined) {
        if (typeof info.focus === 'boolean') tab.documentFocused = info.focus;
        else if (sameDocument) tab.documentFocused = prior.focused;
      }
      if (observedUrl !== url) return; // No selector evidence for this route yet.
      if (tab.pendingGateProof) {
        // Only a token actually returned by this receiver can settle a proof.
        if (!info.documentId) return;
        if (tab.pendingGateProof.documentId === info.documentId) {
          tab.gateProof = tab.pendingGateProof;
          // A pending toggle is useful only until its HTTP document is
          // confirmed or replaced; never treat its Reader key as an identity.
          tab.returnedFromGate = true;
        }
        await discardPendingProof(tab);
      }
      if (info.title !== undefined) {
        tab.title = info.title;
        tab.titleKnown = true;
      }
      if (info.referrer !== undefined && (!tab.returnedFromGate || !tab.referrerKnown)) {
        tab.referrer = info.referrer;
        tab.referrerKnown = true;
      }
      if (textNeeded && info.text !== undefined) {
        tab.text = info.text;
        tab.textKnown = true;
      }
      await saveDocumentProof(tab);
    }));
  }
  function coldNavigationScope(tab, navigation, classic = false) {
    const {order,windowId,active,sample} = navigation;
    // Use only evidence that can reach the commit without crossing a
    // change of its tab's window or that window's active tab.
    let baseline = coldScopeBaseline?.tabs.get(tab.id);
    if (baseline && (movedBetween(tab.id,order,coldScopeBaseline.order) ||
        switchedBetween(baseline.windowId,order,coldScopeBaseline.order))) baseline = undefined;
    const window = sample?.windowId ?? windowId ?? baseline?.windowId ??
      (!movedBetween(tab.id,order) ? tab.windowId : null);
    const activations = coldActivations.get(window) ?? [];
    const before = activations.findLast(entry => entry.order < order);
    const after = activations.find(entry => entry.order > order);
    let wasActive = sample?.active ?? active;
    if (wasActive == null && baseline?.windowId === window) wasActive = baseline.active;
    if (wasActive == null && before && !movedBetween(tab.id,before.order,order))
      wasActive = before.tabId === tab.id;
    if (wasActive == null && after?.previousTabId != null && !movedBetween(tab.id,order,after.order))
      wasActive = after.previousTabId === tab.id;
    if (wasActive == null && window != null && !movedBetween(tab.id,order) && !after) wasActive = tab.active;
    if (wasActive === false) return false;
    const focus = navigation.focusWindow ?? navigation.focusSample;
    if (classic) {
      if (window == null) return null;
      const selectedWindow = navigation.lastFocusedWindow ?? navigation.lastFocusSample ??
        (focus >= 0 ? focus : coldFocusOrder <= order ? lastFocusedWindow : null);
      if (selectedWindow != null && window !== selectedWindow) return false;
      return wasActive === true && selectedWindow != null ? true : null;
    }
    if (window == null || focus == null && coldFocusOrder > order) return null;
    const focusedWindow = focus ?? focusWindow;
    if (focusedWindow != null && window !== focusedWindow) return false;
    return wasActive === true ? true : null;
  }
  const navigationMatch = (site,tab,p) => site.classicPolicy ? classicObservation(site,tab,p).blockDecision : matchDecision(site,tab,p);

  function navigationSites(tab, p) {
    const navigation = tab.committedNavigation;
    if (navigation && tab.gate) {
      // A restored gate carries its own proof, not a generation inherited
      // from an unrelated cold document. A gate opened after our first
      // observation, however, belongs to the already-observed navigation.
      if (navigation.order != null) tab.documentGeneration = undefined;
      tab.committedNavigation = null;
    }
    if (!navigation || tab.gate) return {pendingSites:legacyEntrySites.size ? nativeSites.filter(site=>site.matchKey && legacyEntrySites.has(site.id) &&
      eligible(site,p) && navigationMatch(site,tab,p) == null).map(site=>site.id) : []};
    const matchingSites = [], pendingSites = [], navigationIntervals = navigation.ruleIntervals;
    if (navigation.order != null && tab.url !== navigation.documentURL) {
      tab.committedNavigation = null;
      return {matchingSites,pendingSites,navigationIntervals};
    }
    const wasFocused = 'focused' in navigation ? navigation.focused : coldNavigationScope(tab,navigation);
    const wasActive = 'activeScope' in navigation ? navigation.activeScope : coldNavigationScope(tab,navigation,true);
    const committedURL = matchingURL(navigation.url);
    // History may have changed the route since commit. Match the original
    // URL, without letting later mutable title/body evidence arm a delay.
    // An ignored ordinary fragment is the same effective target, but
    // this must be decided by each selector, not the tab as a whole.
    for (const site of nativeSites) {
      const scope = site.classicPolicy ? wasActive : wasFocused;
      if (!legacyEntrySites.has(site.id) || navigation.pending && !navigation.pending.has(site.id) ||
          (scope === null && (site.tabScope === 'active' || site.tabScope === 'background'))) continue;
      const originalTarget = navigationTargetFor(site,committedURL);
      const sameRoute = navigationTargetFor(site,p.url) === originalTarget &&
        !navigation.routes?.some(url => navigationTargetFor(site,url) !== originalTarget);
      if (!sameRoute && navigation.pending) continue;
      const target = sameRoute ? {...p,focused:wasFocused,active:wasActive,scopeUnknown:false} :
        {url:committedURL,title:'',text:'',referrer:'',private:p.private,focused:wasFocused,active:wasActive};
      if (!eligible(site,target)) continue;
      const decision = navigationMatch(site,sameRoute ? tab : {},target);
      if (decision === true) matchingSites.push(site.id);
      else if (decision === null && sameRoute) pendingSites.push(site.id);
    }
    if (pendingSites.length) {
      // Late metadata must settle the selectors that were eligible at the
      // commit, even if it arrives after the tab loses focus.
      tab.committedNavigation = {url:navigation.url,focused:wasFocused,activeScope:wasActive,pending:new Set(pendingSites)};
    } else tab.committedNavigation = null;
    return {matchingSites,pendingSites,navigationIntervals};
  }
  function restoredBackgroundWait(site,tab,p) {
    const proof = tab.gateProof;
    if (!p.gated || !site.backgroundWaitKey || proof?.target !== p.url || !Array.isArray(proof.backgroundWaits)) return null;
    const entry = proof.backgroundWaits.find(entry => Array.isArray(entry) &&
      entry[0] === site.id && entry[1] === site.backgroundWaitKey && Array.isArray(entry[2]));
    return entry?.[2].filter(id => {
      const rule = ruleMap.get(id);
      return rule?.enabled && !rule.classicPolicy && (rule.kind === 'entry' || rule.kind === 'repeat') &&
        rule.members.includes(site.id);
    }) ?? null;
  }

  function reconcile() {
    const actions = [], desired = new Map(), tracked = new Map();
    for (const site of nativeSites) {
      const prior = observed.get(site.id) ?? new Map(), next = new Map();
      const matched = new Map();
      const sharedWait = config.rules.some(rule => rule.enabled && rule.members.includes(site.id) &&
        (rule.kind === 'repeat' || rule.kind === 'entry' && !isLegacyEntry(rule,config)));
      for (const tab of records.values()) {
        const p = page(tab);
        if (!inPrivacyScope(site,p.private)) continue;
        if (site.blockAction === 'filter')
          p.filterUnavailable = filterNeedsGate(tab,tab.gate?.url ?? tab.url,site.id);
        const before = prior.get(tab.id);
        const evidence = site.classicPolicy ? classicObservation(site,tab,p) : null;
        const decision = evidence ? (evidence.unknown ? null : evidence.matched) : matchDecision(site,tab,p);
        const unresolvedScope = p.scopeUnknown && scopedTabs(site);
        const parkedGate = unresolvedScope && p.gated && before?.gated && before.url === p.url &&
          (evidence ? decision !== false : decision === true && !before.metadataUnknown);
        if (parkedGate || unresolvedScope && evidence) {
          // Moving gates keep their visit, but cannot start or advance a wait
          // until Firefox confirms that the destination is still in scope.
          p.waitGate = false;
        }
        if (unresolvedScope && evidence) {
          // Classic still accounts for open/audio use outside its effect scope.
          evidence.matched = evidence.timerMatch = false;
        }
        p.matchKey = decision === true ? site.matchKey : null;
        if (evidence) p.classicMatch = evidence;
        p.metadataUnknown = decision === null;
        const inScope = eligible(site,p);
        // A fresh candidate need not yet belong to the visit, but its
        // document must not remain visible during a shared wait. A discarded
        // tab or a completed webpage without a receiver cannot supply
        // metadata until another browser observation changes that state.
        // A Reader title can arrive after the shell completes; Firefox does
        // not expose the separate article fetch's completion/error state.
        // Its body and referrer cannot arrive, apart from a document proof.
        const pending = inScope && p.metadataUnknown && !tab.discarded &&
          (scriptablePage(tab.url) && !tab.metadataUnreadable ||
            !tab.gate && matchingURL(tab.url) !== tab.url &&
            (tab.pendingGateProof && tab.status === 'loading' ||
              hasKeywords(site) && site.keywordScope === 'title' && !tab.titleKnown && targetDecision(site,tab,p) === true));
        p.visitPending = Boolean(pending && before && (before.visitPending || before.matchKey === site.matchKey));
        p.waitPending = Boolean(sharedWait && pending);
        // Let the kernel settle an existing background-only wait or paid
        // entry visit on selection. This is not scope for new restrictions.
        let continuingBackground = false, restoredWait;
        if (!inScope && !unresolvedScope && site.tabScope === 'background' && decision === true) {
          if (before?.url === p.url) {
            const current = lastSnapshot[site.id]?.tabs.find(current => current.id === tab.id);
            continuingBackground = site.classicPolicy ? p.gated && current?.waitRequireFocus :
              current?.backgroundAdmission || p.gated && current?.backgroundWait?.length;
          } else if (!before && !site.classicPolicy) {
            restoredWait = restoredBackgroundWait(site,tab,p);
            continuingBackground = restoredWait?.length > 0;
          }
        }
        if ((inScope || continuingBackground) && decision === true || p.classicMatch?.accounting) matched.set(tab.id,p);
        else if (!parkedGate && !p.visitPending && !p.waitPending) continue;
        next.set(tab.id,p);
        if (!before) {
          const repeatContinue = !site.classicPolicy && decision === true && p.waitGate
            ? tab.restoredContinues?.find(entry => entry?.[0] === site.id)?.[1] : null;
          actions.push({type:'open',site:site.id,tab:tab.id,...p,...(restoredWait?.length && {backgroundWait:restoredWait}),
            ...(repeatContinue && {repeatContinue})});
        } else if (changed(before,p)) actions.push({type:'activity',site:site.id,tab:tab.id,...p});
      }
      for (const [id,previous] of prior) if (!next.has(id))
        actions.push({type:'close',site:site.id,tab:id,windowClosing:previous.windowClosing});
      desired.set(site.id,matched);
      tracked.set(site.id,next);
    }
    for (const [site,prior] of observed) if (!desired.has(site)) {
      for (const id of prior.keys()) actions.push({type:'close',site,tab:id});
    }
    // Atomic observations avoid dropping focus between two matching tabs or
    // ending a visit when its last tab is replaced at the same instant.
    engine.applyAll(actions,[...records.values()].map(tab => {
      const p = page(tab), scope = navigationSites(tab,p);
      tab.restoredContinues = null;
      return {id:tab.id,url:p.url,navigation:tab.documentGeneration ?? 0,gated:p.gated,
        navigationObligations:tab.gate ? validatedNavigationObligations(tab.gateProof) : undefined,...scope};
    }));
    if (hasScanned) {
      coldActivations.clear();
      coldTopology.clear();
      coldScopeBaseline = undefined;
    }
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
    return nativeSites.flatMap(site => {
      const observation = desired.get(site.id)?.get(tab.id);
      if (!observation) return [];
      const snapshot = lastSnapshot[site.id];
      const background = !site.classicPolicy && site.tabScope === 'background';
      if (!background && !site.classicPolicy && !legacyEntrySites.has(site.id)) return [snapshot];
      const current = snapshot.tabs.find(t => t.id === tab.id);
      if (background && observation.focused && (!current?.matched || !gates.has(current.state))) return [];
      if (!current) return site.classicPolicy ? [] : [snapshot];
      const perTab = {...snapshot,state:current.state,gate:current.gate,gateName:current.gateName,
        waitSeconds:current.waitSeconds,waitRequireFocus:current.waitRequireFocus,waitAutoContinue:current.waitAutoContinue,
        waitReady:current.waitReady,waitAutoStart:current.waitAutoStart,waitStartRequested:current.waitStartRequested,repeatContinue:current.repeatContinue,
        warning:'warning' in current ? current.warning : snapshot.warning,
        waitOnly:current.excludedReason !== null && Boolean(current.gate),
        ...(background ? {backgroundWait:current.backgroundWait,response:current.state === 'blocked' ? snapshot.response : null} : {})};
      if (site.classicPolicy) {
        if (!current.matched && !current.gate && !current.timerMatch && !current.waitPending && current.timerSeconds == null) return [];
        Object.assign(perTab,{classicPolicy:site.classicPolicy,response:current.response,passwordAvailable:current.passwordAvailable,
          countOnly:current.countOnly,timerSeconds:current.timerSeconds,timerOnly:!current.matched && !current.gate && !current.waitPending});
      }
      return [perTab];
    });
  }
  function stateFor(tab, at, desired, lock = protection(at)) {
    const target = tab.gate?.url ?? tab.readerArticle ?? tab.url;
    if (protectedPage(target, lock)) return {state:'management',lock, target, name:target.split(/[?#]/)[0], sites:[]};
    if (tab.gate && (tab.scopeUnknown || tab.windowId == null)) {
      const p = page(tab);
      // A move leaves active/background scope undecided. Keep this gate
      // rather than returning to its target or replacing it with an effect.
      if (nativeSites.some(site => scopedTabs(site) && enabledSiteIds.has(site.id) &&
          inPrivacyScope(site,p.private) && matchDecision(site,tab,p) !== false)) return {state:'scope-pending',target,sites:[]};
    }
    const sites = siteStates(tab, desired);
    const blocked = sites.filter(site => site.state === 'blocked' || site.response?.action === 'close');
    const classic = sites.filter(site => site.classicPolicy && (blocked.includes(site) || gates.has(site.state)))
      .sort((a,b) => a.classicPolicy.set-b.classicPolicy.set)[0];
    const native = blocked.filter(site => !site.classicPolicy);
    const close = native.find(site => site.response?.action === 'close');
    const gate = native.find(site => ['block','password'].includes(site.response?.action));
    const redirect = native.find(site => ['blank','redirect'].includes(site.response?.action));
    const filterFallback = native.find(site => site.response?.action === 'filter' && filterNeedsGate(tab,target,site.id));
    const blocking = close ?? gate ?? redirect ?? (filterFallback || null) ??
      (classic?.state === 'blocked' && (classic.response?.action !== 'filter' || filterNeedsGate(tab,target,classic.id)) ? classic : null);
    // A filter-only response must not hide an entry or repeat wait on an
    // overlapping site. A hard navigation/close response still wins.
    const blockedState = selected => {
      const {response} = selected;
      const state = {
        state:'blocked',response,target,classicPolicy:selected.classicPolicy,siteId:selected.id,
        name:blocked.filter(site => site.response?.action !== 'filter' || !blocking || filterNeedsGate(tab,target,site.id)).map(site => config.sites.find(s => s.id === site.id).name).join(' / '),
        sites,blocked,
      };
      if (response?.action === 'blank' || response?.action === 'redirect') {
        const site = selected.classicPolicy && response.action === 'redirect' ? config.sites.find(site => site.id === selected.id) : null;
        const display = site ? optedInKeyword(site,true,response.keyword) : null;
        const keyword = !site ? null : tab.gate ? savedRedirectKeyword(site,true,savedDecision(site,tab,page(tab)))
          : keywordRedirectKey(site) ? matchedKeyword(site,true,response.keyword) : null;
        const url = redirectTarget(site ? {...response,keyword} : response,state);
        if (url) {
          const destination = canonicalURL(url);
          if (redirectCycle(tab.redirectChain,selected.id,destination)) state.redirectLoop = true;
          else state.redirect = {url,destination,site,keyword,display};
        }
      }
      return state;
    };
    if (blocking) return blockedState(blocking);
    const pending = sites.filter(site => gates.has(site.state) && (!site.classicPolicy || site === classic));
    if (pending.length) {
      const state = pending.some(site => site.state === 'click') ? 'click' : pending.some(site => site.state === 'waiting') ? 'waiting' : 'continue';
      return {state,target,name:pending.map(site => config.sites.find(s => s.id === site.id).name).join(' / '), sites,pending,classicPolicy:classic?.classicPolicy};
    }
    if (tab.gate?.manualFirefoxGate) return {state:'privileged-open',target,sites};
    if (tab.gate && !scriptablePage(matchingURL(target))) return {state:'management-open',lock,target,name:target.split(/[?#]/)[0],sites};
    // Firefox prohibits tabs.update to filesystem URLs. Once no navigation
    // gate is due, let the user reopen the file through browser history or its
    // address instead of retrying a forbidden return on each heartbeat.
    if (tab.gate && /^file:/i.test(target)) return {state:'file-open',target,sites,blocked};
    // Returning automatically would spend the first seconds just earned.
    // This hold belongs to the interrupted tab, not to the whole website.
    if (tab.gate && tab.gateProof?.recoveryGate)
      return {state:'continue',target,sites,blocked,pending:[]};
    const filter = native.find(site => site.response?.action === 'filter') ?? (classic?.state === 'blocked' ? classic : null);
    if (filter) return blockedState(filter);
    return {state:'allowed',target,sites};
  }
  async function navigate(tab, url, departure = {}) {
    const gate = decodeGate(gateURL,url);
    if (!gate) {
      const to = canonicalURL(url), order = ++observationOrder;
      if (tab.departure) return false;
      try {
        // A completed gate is not a destination. Back must not replay a
        // previous interruption and its captured playback position.
        await browser.tabs.update(tab.id,departure.handoff ? {url,loadReplace:true} : {url});
        browserVersion++;
        tab.navigationOrder = order;
        tab.departure = {...departure,to,startedAt:monotonicClock()};
        return true;
      } catch {
        if (!departure.retry) tab.navigationFailure = {to,siteId:departure.redirect?.siteId};
        return false;
      }
    }
    try {
      const from = tab.url;
      const interrupted = !tab.gate && gate.url === from &&
        !(tab.ownCommit === from && tab.nextNavigation !== from) ? from : null;
      // Replace the interrupted web page in place on both legs. Keep the
      // original history entry for local files: Back is how users reopen them.
      const replace = gate.url === from && /^https?:/i.test(from);
      await browser.tabs.update(tab.id,replace ? {url,loadReplace:true} : {url});
      browserVersion++;
      // Firefox can queue snapshots of the old document while tabs.update
      // is pending. They predate this navigation even if processed after it.
      tab.navigationOrder = ++observationOrder;
      // The article may have committed before an earlier tabs URL event
      // triggered the gate. Keep that confirmation distinct from the
      // extension's own commit and from same-document history.
      tab.interruptedArticleCommit = interrupted;
      observeUrl(tab, url, false, true);
      // Effects can finish later than their queued observation. Do not start
      // a wait against a sample from before the gate navigation succeeded.
      tab.gateEffectiveMonotonic = tab.gate ? Math.floor(monotonicClock()) : null;
      tab.navigation = {from,to:url,until:monotonicClock()+2000};
      tab.ownCommit = url;
      tab.nextNavigation = tab.nextNavigationDocumentId = null;
      tab.status = 'loading';
      tab.audible = false;
      return true;
    } catch { return false; }
  }
  async function rememberGateMatches(tab,state,url,readerBack,owed,issuing = false) {
    const p = page(tab);
    const matches = nativeSites.filter(site => site.matchKey && inPrivacyScope(site,p.private))
      .map(site => {
        const refer = referrerDecision(site,tab,p);
        if (site.classicPolicy?.disable) return [site.id,site.matchKey,null,refer];
        const classic = site.classicPolicy && classicObservation(site,tab,p);
        const match = classic ? classic.unknown ? null : classic.matched : matchDecision(site,tab,p);
        const display = optedInKeyword(site,match,classic?.keyword);
        const redirectKeyword = tab.gate ? savedRedirectKeyword(site,match,savedDecision(site,tab,p))
          : keywordRedirectKey(site) ? matchedKeyword(site,match,classic?.keyword) : null;
        return gateMatchEntry(site,match,refer,display,redirectKeyword);
      })
      .filter(([, ,match,refer]) => match != null || refer != null);
    const navigationObligations = owed?.map(([rule,expiry,members]) => [rule,expiry,members.map(id =>
      [id,nativeSites.find(site => site.id === id).navigationKey])]) ??
      (Array.isArray(tab.gateProof?.navigationObligations) ? [] : undefined);
    // Only a gate issued by this extension can carry background membership.
    // Match evidence on a copied or old gate is not evidence of an owed wait.
    const backgroundWaits = issuing || Array.isArray(tab.gateProof?.backgroundWaits) ?
      state.sites.flatMap(({id,backgroundWait}) => backgroundWait?.length ?
        [[id,nativeSites.find(site => site.id === id).backgroundWaitKey,backgroundWait]] : []) : undefined;
    const repeatContinues = tab.repeatGateOwned && state.sites.some(site => site.repeatContinue) ?
      state.sites.flatMap(site => site.repeatContinue ? [[site.id,site.repeatContinue]] : []) : undefined;
    const previous = tab.savedGateProof;
    // A pre-existing wait can become a hard block, or vice versa. Remember
    // the interruption until Continue, including across background restarts.
    const recoveryGate = tab.gateProof?.recoveryGate || state.voluntaryBreak || (state.state === 'blocked' && !tab.departure &&
      state.blocked.some(site => site.bindings.some(binding => binding.recovery) &&
        (site.response?.action !== 'filter' || filterNeedsGate(tab,state.target,site.id)))) || undefined;
    const fileGate = /^file:/i.test(state.target) ? !tab.gate || tab.gate.fileGate === true : undefined;
    const manualFirefoxGate = MANUAL_FIREFOX_PAGE.test(state.target) ? !tab.gate || tab.gate.manualFirefoxGate === true : undefined;
    if (!issuing && previous?.gateKey && previous.gateKey === tab.gateProof?.gateKey && tab.gate && previous.readerBack === readerBack &&
        previous.fileGate === fileGate && previous.manualFirefoxGate === manualFirefoxGate && previous.recoveryGate === recoveryGate &&
        sameDecisions(matches,previous.matches) &&
        JSON.stringify(navigationObligations) === JSON.stringify(previous.navigationObligations) &&
        JSON.stringify(backgroundWaits) === JSON.stringify(previous.backgroundWaits) &&
        sameRepeatContinues(repeatContinues,previous.repeatContinues)) return;
    if (!matches.length && !readerBack && navigationObligations === undefined && backgroundWaits === undefined && !fileGate && !manualFirefoxGate && !recoveryGate) {
      tab.gateProof = null;
      if (previous && await writeSession(tab,gateSessionKey,null)) tab.savedGateProof = null;
      return;
    }
    const payload = {gateKey:await fingerprint(url),matches,readerBack,...(fileGate !== undefined ? {fileGate} : {}),
      ...(manualFirefoxGate !== undefined ? {manualFirefoxGate} : {}),
      ...(recoveryGate && {recoveryGate}),
      ...(navigationObligations !== undefined ? {navigationObligations} : {}),
      ...(backgroundWaits !== undefined ? {backgroundWaits} : {}),
      ...(repeatContinues && {repeatContinues})};
    if (issuing) return payload;
    await saveGateProof(tab,state.target,payload);
  }
  async function saveGateProof(tab,target,payload) {
    const before = tab.gateProof, priorBackground = before?.backgroundWaits, nextBackground = payload.backgroundWaits;
    tab.gateProof = {target:matchingURL(target),...payload};
    if (before?.recoveryGate !== payload.recoveryGate) effectsChanged = true;
    // Keep the durable debt in sync with its gate evidence rather than
    // waiting for the next periodic checkpoint.
    if ((priorBackground?.length || nextBackground?.length) && JSON.stringify(priorBackground) !== JSON.stringify(nextBackground) ||
        payload.repeatContinues && !sameRepeatContinues(payload.repeatContinues,before?.repeatContinues)) checkpointPending = true;
    if (await writeSession(tab,gateSessionKey,payload)) tab.savedGateProof = payload;
  }
  async function sendChildMediaHold(tabId, frameId, holdVersion, hold) {
    try { await browser.tabs.sendMessage(tabId,{type:'website-child-media-hold',holdVersion,hold},{frameId}); }
    catch { /* The child may have left or not allow a content script. */ }
  }
  async function pauseChildPlayback(tab, hold, childId) {
    const active = () => tab.mediaHold === hold && !hold.releasing;
    if (!active()) return;
    let frames;
    try { frames = await browser.webNavigation.getAllFrames({tabId:tab.id}); }
    catch { return; }
    const matches = ({frameId}) => frameId > 0 && (childId == null || childId === frameId);
    if (!frames?.some(matches) || !active()) return;
    // Take the frame snapshot first, then authenticate the exact live hold
    // in the current top document. Child frame IDs belong to that document's
    // tree, not to a subsequent top document at the same address.
    const {documentId,holdVersion} = hold;
    const current = await send(tab.id,{type:'website-check-media-hold',documentId,holdVersion});
    if (current !== true || !active()) return;
    const pending = [];
    for (const frame of frames) if (matches(frame)) {
      hold.children.add(frame.frameId);
      pending.push(sendChildMediaHold(tab.id,frame.frameId,holdVersion,true));
    }
    await Promise.all(pending);
  }
  function childMediaReady(message, sender) {
    if (message?.type !== 'website-child-media-ready' ||
        sender.id !== browser.runtime.id || !(sender.frameId > 0)) return;
    const tab = records.get(sender.tab?.id), hold = tab?.mediaHold;
    if (hold?.children) return pauseChildPlayback(tab,hold,sender.frameId);
  }
  async function pausePlayback(tab) {
    if (tab.gate) return tab.gate.media;
    if (!scriptablePage(tab.url)) return [];
    const {url,documentId} = tab;
    if (tab.mediaHold?.url === url && !tab.mediaHold.releasing &&
        (!documentId || tab.mediaHold.documentId === documentId))
      return tab.mediaHold.media;
    const held = await send(tab.id,{type:'website-pause-media',url,...(documentId ? {documentId} : {})});
    const captured = cleanMedia(held?.media);
    // A second restriction can win before a gate's return has initialized
    // the player. In that case its pending handoff is still the last capture.
    const media = captured.length ? captured : tab.resume?.url === url ? tab.resume.media : captured;
    if (typeof held?.documentId === 'string') {
      const hold = tab.mediaHold = {url,documentId:held.documentId,media};
      if (held.holdVersion > 0 && browser.webNavigation?.getAllFrames) {
        hold.holdVersion = held.holdVersion;
        hold.children = new Set();
        if (!listeners.some(([,fn]) => fn === childMediaReady)) listener(browser.runtime.onMessage,childMediaReady);
        await pauseChildPlayback(tab,hold);
      }
    }
    return media;
  }
  async function gateTab(tab, state, historyAdded = false, breakDocument, confirmBreakTab) {
    if (tab.gate && !tab.gate.legacy) return;
    const owed = engine.navigationObligations(tab.id) ?? [];
    // A URL-only restriction can reach this point on commit before the new
    // document's content script is available. Keep the original document
    // long enough to observe overlapping selectors, including exemptions.
    const p = page(tab);
    if (scriptablePage(tab.url) && tab.status === 'loading' && nativeSites.some(site =>
      enabledSiteIds.has(site.id) && site.matchKey && inPrivacyScope(site,p.private) && targetDecision(site,tab,p) !== false &&
      (matchDecision(site,tab,p) == null || hasReferrers(site) && referrerDecision(site,tab,p) == null))) return;
    if (!historyAdded && !state.voluntaryBreak) await addHistory(tab,state);
    const media = await pausePlayback(tab);
    const readerBack = matchingURL(state.target) !== state.target;
    // Never emit a gate whose target its own decoder would reject.
    if (targetPage(state.target)) {
      const url = gateURL + '#' + encodeURIComponent(JSON.stringify({url:state.target, media,
        ...(tab.filterFailure?.target === state.target ? {filterFallback:true,
          ...(tab.filterFailure.rejection ? {filterRejection:tab.filterFailure.rejection} : {})} : {}),
        visit:crypto.randomUUID()}));
      const proof = await rememberGateMatches(tab,state,url,readerBack,owed,true);
      // Playback capture can outlive the page that requested a break. Never
      // replace a different route or a reloaded copy of the same page.
      if (state.voluntaryBreak && (await send(tab.id,{type:'website-document-id',url:state.target}) !== breakDocument ||
          confirmBreakTab && !await confirmBreakTab())) return;
      if (await navigate(tab,url)) {
        tab.repeatGateOwned = true;
        tab.gate.fileGate = proof.fileGate === true;
        tab.gate.manualFirefoxGate = proof.manualFirefoxGate === true;
        await saveGateProof(tab,state.target,proof);
        tab.gateSessionRead = true;
        return;
      }
    }
    // A failed voluntary navigation leaves the page open. The command's
    // normal effects pass also releases any pending media hold.
    if (state.voluntaryBreak) return;
    // For a target that cannot be restored or a refused navigation, use
    // Firefox's separate tab-close operation instead of an unusable gate.
    try { await browser.tabs.remove(tab.id); records.delete(tab.id); effectsChanged = true; browserVersion++; }
    catch (error) { onError(new Error(`Firefox could not restrict tab ${tab.id}: ${error.message}`)); }
  }
  async function restore(tab) {
    const gate = tab.gate;
    if (!gate || MANUAL_FIREFOX_PAGE.test(gate.url)) return false;
    const article = matchingURL(gate.url);
    // A redirect issued while Reader View is loading can replace its history
    // entry. Load the article, then use Firefox's own Reader View operation.
    const reader = article !== gate.url && tab.gateProof?.readerBack;
    if (tab.navigationFailure?.to === canonicalURL(article)) return false;
    return navigate(tab,article,{handoff:true,reader:reader ? gate.url : null});
  }
  async function restoreReader(tab) {
    if (!tab.readerArticle || matchingURL(tab.readerArticle) !== tab.url || tab.status !== 'complete' || !tab.isArticle) return;
    tab.readerSwitch = tab.readerArticle;
    tab.readerArticle = null;
    // toggleReaderMode sends an asynchronous browser command. Preserve a
    // restrictive pending decision until the new Reader top frame can
    // authenticate its own document, even if the background stops here.
    await saveDocumentProof(tab);
    try { await browser.tabs.toggleReaderMode(tab.id); }
    catch {
      tab.readerSwitch = null;
      if (tab.documentId) await saveDocumentProof(tab);
      else if (tab.savedGateProof?.readerKey && await writeSession(tab,gateSessionKey,null)) tab.savedGateProof = null;
      // Firefox no longer considers this document readable; leave it open.
    }
  }
  async function handleResume(tab) {
    if (tab.gate) return;
    if (tab.mediaHold) {
      const hold = tab.mediaHold;
      hold.releasing = true;
      if (!scriptablePage(tab.url) || (await send(tab.id,{type:'website-release-media',documentId:hold.documentId}))?.accepted) {
        tab.mediaHold = null;
        if (hold.children) await Promise.all(Array.from(hold.children,frameId =>
          sendChildMediaHold(tab.id,frameId,hold.holdVersion,false)));
      }
    }
    if (tab.departure || tab.resume?.url !== tab.url) return;
    const response = await send(tab.id, {type:'website-resume-media', ...tab.resume});
    if (response?.accepted) tab.resume = null;
  }
  async function clearFilter(tab) {
    if (!tab.filter) return;
    if (tab.filter.mutedByUs && ourMute(tab)) {
      try {
        const raw = await browser.tabs.update(tab.id,{muted:false});
        browserVersion++;
        observeMute(tab,raw.mutedInfo);
      } catch { return; } // Tab disappeared; don't forget ownership before a successful update.
    }
    if (tab.muteSessionOwned && await writeSession(tab,muteSessionKey,null)) tab.muteSessionOwned = false;
    await send(tab.id, {type:'website-filter', filter:null});
    tab.filter = null;
  }
  function filterNeedsGate(tab,target,siteId) {
    const failure = tab.filterFailure?.target === target ? tab.filterFailure :
      tab.gate?.url === target && tab.gate.filterFallback ? tab.gate : null;
    if (!scriptablePage(target)) return true;
    if (!failure) return false;
    const rejection = failure.rejection ?? failure.filterRejection;
    return !rejection || config.sites.find(site => site.id === siteId)?.filterKey === rejection;
  }
  async function filterTab(tab, response, state) {
    if (tab.gate) {
      if (filterNeedsGate(tab,state.target,state.siteId)) return;
      if (!await restore(tab)) tab.filterFailure = {target:state.target};
      return; // Filter the article once the return actually commits.
    }
    if (filterNeedsGate(tab,state.target,state.siteId)) {
      await gateTab(tab,state);
      return;
    }
    const name = response.filter ?? 'blur', custom = response.filterCustom ?? null, intensity = response.filterIntensity;
    if (tab.filter?.mutedByUs && !response.muted) await clearFilter(tab);
    tab.filter ??= {name:null,documentUrl:null,mutedByUs:false};
    if (tab.filter.name !== name || tab.filter.custom !== custom || tab.filter.intensity !== intensity || tab.filter.documentUrl !== tab.url) {
      const result = await send(tab.id,{type:'website-filter',filter:name,
        ...(custom != null ? {custom} : {}), ...(intensity !== undefined ? {intensity} : {})});
      if (result?.accepted) {
        tab.filterFailure = null;
        Object.assign(tab.filter,{name,custom,intensity,documentUrl:tab.url});
      } else if (tab.status === 'complete') {
        // Some webpages do not allow content scripts. Falling back to the
        // ordinary gate is safer than claiming a filter has been installed.
        tab.filterFailure = {target:state.target,rejection:result?.accepted === false
          ? config.sites.find(site => site.id === state.siteId)?.filterKey : null};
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
        browserVersion++;
        observeMute(tab,raw.mutedInfo);
        tab.filter.mutedByUs = ourMute(tab);
      } catch { /* tab closed */ }
    }
    if (tab.filter.documentUrl === tab.url) await handleResume(tab);
  }
  function countdowns(state, at) {
    const list = new Map();
    const add = (id, seconds, returning = false, canTakeBreak = false) => {
      const rule = ruleMap.get(id);
      if (!rule?.enabled || !Number.isFinite(seconds)) return;
      const timer = rule.timer ?? {};
      const existing = list.get(id);
      if (existing && !existing.returning && (returning || existing.secsLeft <= seconds)) return;
      list.set(id, {id:`website:${timer.id ?? id}`,ruleId:id,channel:'website',set:rule.order,name:rule.name,showLabel:timer.label !== false,text:returning ? 'Returning time' : timeText(seconds),secsLeft:seconds,size:timer.size ?? '1',anchor:timer.anchor ?? '0',x:Number(timer.offsetX ?? 2),y:Number(timer.offsetY ?? 2),visible:timer.visible === true,badge:!returning && timer.badge !== false,returning,
        canTakeBreak:canTakeBreak || existing?.canTakeBreak === true});
    };
    for (const site of state.sites) {
      if (site.classicPolicy) {
        const rule = config.rules.find(rule => rule.classicPolicy?.set === site.classicPolicy.set);
        if (rule && site.timerSeconds != null) add(rule.id,site.timerSeconds);
        continue;
      }
      for (const b of site.budgets) if (b.active) add(b.id,b.balance * 60,
        b.method === 'rolling' && b.balance === 0 && b.nextTime === at,recoverableBalance(b));
      for (const r of site.repeats) if (r.active) add(r.id,Math.max(0,(r.intervalMinutes-r.countedMinutes)*60));
      for (const rule of config.rules) if ((rule.kind === 'block' || rule.kind === 'budget' && rule.combine === 'or') && rule.enabled && rule.members.includes(site.id)) {
        const compiled = ruleMap.get(rule.id)?.compiled;
        if (!compiled) continue;
        const shift = Number(rule.classicClockShift ?? Number(rule.classicPolicy?.general?.clockOffset || 0)*60_000);
        if (scheduleActive(compiled, at+shift)) add(rule.id,0);
        else {
          const next = nextScheduleChange(compiled, at+shift);
          if (next != null) add(rule.id,(next-at-shift)/1000);
        }
      }
    }
    return [...list.values()];
  }
  async function actionCall(name, details) {
    try { await browser.action?.[name]?.(details); } catch { /* no toolbar on this platform or tab disappeared */ }
  }
  async function deliverWarnings(entries) {
    // Pick one receiver across all matching tabs. Try the visible page first;
    // a navigation racing content-script injection is not a successful alert.
    const candidates = [];
    for (const [tab,state] of entries) {
      if (tab.departure || tab.gate) continue;
      let source, accounting;
      if (state.state === 'allowed') for (const site of state.sites) {
        if (!site.warning) continue;
        const exempt = Boolean(site.timerOnly || site.countOnly);
        if (!source || site.warning.time < source.warning.time ||
            site.warning.time === source.warning.time && accounting && !exempt) {
          source = site;
          accounting = exempt;
        }
      }
      const warning = source?.warning;
      if (tab.warning && (tab.warning !== warning?.ruleId || tab.accountingWarning !== accounting)) {
        await send(tab.id,{type:'website-alert',text:''});
        tab.warning = null;
      }
      if (warning && !engine.alreadyAnnounced(warning.ruleId,accounting)) {
        const priority = (accounting ? 0 : 4) + (focused(tab) ? 2 : 0) + (tab.audible ? 1 : 0);
        candidates.push({tab,siteId:source.id,warning,accounting,priority});
      }
    }
    candidates.sort((a,b) => b.priority - a.priority);
    for (const {tab,siteId,warning,accounting} of candidates) {
      if (engine.alreadyAnnounced(warning.ruleId,accounting)) continue;
      const text = accounting
        ? `${warning.ruleName}: ${timeText(warning.seconds)} remaining. This limit does not block this page.`
        : `${warning.ruleName} will block access soon (${timeText(warning.seconds)} remaining).`;
      if (await send(tab.id,{type:'website-alert',text})) {
        tab.warning = warning.ruleId;
        tab.accountingWarning = accounting;
        engine.markAnnounced(siteId,warning,accounting);
        checkpointPending = true;
      }
    }
  }
  async function feedback(tab, state, lock, wasOwned, frames) {
    const key = state.sites.map(site => site.id).join('\\0');
    let rows;
    if (state.sites.some(site => site.classicPolicy)) rows = countdowns(state,accountedAt);
    else {
      if (!frames.has(key)) frames.set(key,countdowns(state,accountedAt));
      rows = frames.get(key);
    }
    const maxHours = Number(config.general?.timerMaxHours ?? config.classicGeneral?.timerMaxHours ?? config.legacy?.options?.timerMaxHours ?? 24);
    const badge = config.general?.timerBadge ?? config.classicGeneral?.timerBadge ?? config.legacy?.options?.timerBadge ?? true;
    tab.breakRuleId = tab.active && webPage(tab.url) ? breakRuleFor(state) : null;
    const shown = state.state === 'allowed' ? rows.filter(row => row.visible && (!maxHours || row.secsLeft < maxHours*3600)) : [];
    tab.timerIds = new Set(shown.map(row => row.ruleId));
    if (!tab.gate && scriptablePage(tab.url) && (wasOwned || state.sites.length)) {
      // Firefox cannot navigate back to a local file.
      const timers = webPage(tab.url) ? shown : shown.map(row => ({...row,canTakeBreak:false}));
      await send(tab.id,{type:'website-timer',timers});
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
  function redirectTarget(response,state) {
    return redirectDestination(response,state.target,state.classicPolicy,
      path=>browser.runtime.getURL((browser.i18n?.getMessage('localePath') ?? '')+path));
  }
  async function addHistory(tab,state) {
    const target = classicURL(state.target);
    if (tab.gate || tab.incognito || state.response?.action === 'filter' ||
        !(state.response?.addHistory || state.classicPolicy?.addHistory) || !scriptablePage(target)) return;
    try { await browser.history?.addUrl({url:target}); } catch { /* unavailable history */ }
  }
  function reloadRemaining(tab,state) {
    if (!tab.gate || tab.gate.legacy || tab.gate.manualFirefoxGate || tab.gateProof?.recoveryGate || state.state !== 'blocked' || state.redirectLoop ||
        state.sites.some(site => !site.classicPolicy && gates.has(site.state))) return null;
    // An advanced set keeps its original retry behavior; it cannot
    // schedule a retry while a native blocker is also in force.
    if (state.classicPolicy && state.blocked.some(site => !site.classicPolicy)) return null;
    if (!state.classicPolicy && (!webPage(matchingURL(state.target)) || state.response?.action === 'filter')) return null;
    const seconds = state.classicPolicy ? Number(state.classicPolicy.reloadSecs) : state.response?.reloadSecs;
    return seconds > 0 ? seconds - (monotonicClock()-tab.gateLoadedAt)/1000 : null;
  }
  function markCustomDiscarded(tab) {
    const block = tab.discardedCustomBlock = tab.customBlock;
    if (!block) return;
    block.retryDue = false;
    block.documentId = null;
    delete block.proof.retryDocumentId;
    block.proof.discarded = true;
    tab.customBlockWrite = block.proof;
  }
  function clearCustomDiscarded(tab) {
    tab.discardedCustomBlock = null;
    const proof = tab.customBlock?.proof;
    if (proof?.discarded) {
      delete proof.discarded;
      tab.customBlockWrite = proof;
    }
  }
  async function customFrame(tab) {
    try {
      const frame = await browser.webNavigation?.getFrame?.({tabId:tab.id,frameId:0});
      if (canonicalURL(frame?.url) === tab.customBlock?.destination) return frame;
    } catch { /* Discarded or switching processes. */ }
  }
  async function customBlockFor(tab,url,documentId) {
    const block = tab?.customBlock;
    if (!block || canonicalURL(tab.url) !== block.destination) return null;
    if (documentId) {
      // Firefox can retain the receiver's initial sender.url on a fragment
      // change. Verify the native sender document and its live address.
      if (block.documentId && block.documentId !== documentId ||
          !sameAddressWithoutFragment(canonicalURL(url),block.destination) ||
          (await customFrame(tab))?.documentId !== documentId) return null;
      if (tab.discardedCustomBlock && !tab.discarded) clearCustomDiscarded(tab);
    } else if (canonicalURL(url) !== block.destination) return null;
    return block;
  }
  async function retryCustomPage(tab) {
    const block = tab.customBlock;
    if (!block?.retryDue || tab.departure || tab.nextNavigation || tab.discardedCustomBlock ||
        block.waitingForLoad && tab.status === 'loading') return false;
    const {proof} = block;
    if (proof.retryDocumentId) {
      // A suspended background could have missed a replacement before
      // observing the cancellation. Never spend the old receiver's retry.
      const frame = await customFrame(tab);
      if (!frame) return false;
      if (frame.documentId !== proof.retryDocumentId) {
        tab.customBlock = null;
        if (await writeSession(tab,customBlockSessionKey,null)) tab.customBlockSessionSaved = false;
        return false;
      }
      delete proof.retryDocumentId;
      await writeSession(tab,customBlockSessionKey,proof);
    }
    block.retryDue = false;
    // Retry is a fresh visit. Firefox only permits us to load the article;
    // switch back to Reader after the new document passes its restrictions.
    const article = matchingURL(proof.target);
    return navigate(tab,article,{retry:true,reader:article !== proof.target ? proof.target : null});
  }
  async function effects(desired, at) {
    effectsChanged = false;
    const oldOwned = owned;
    const lock = protection(at), frames = new Map();
    const entries = [...records.values()].map(tab => [tab,stateFor(tab,at,desired,lock)]);
    owned = new Set(entries.filter(([tab,state]) => state.sites.length || tab.gate || state.state === 'management').map(([tab]) => tab.id));
    const activeOverride = engine.overrideActive();
    if (!android && activeOverride !== overrideIcon) {
      overrideIcon = activeOverride;
      const suffix = activeOverride ? 'o' : '';
      await actionCall('setIcon',{path:{16:`icons/leechblock16${suffix}.png`,32:`icons/leechblock32${suffix}.png`}});
    }
    if (lock.label !== protectionLabel) {
      protectionLabel = lock.label;
      await actionCall('setTitle',{title:`LeechBlock — ${lock.label}`});
    }
    await Promise.all(entries.map(async ([tab,state]) => {
      if (tab.departure) {
        if (state.state === 'allowed' ||
            state.response?.action === 'filter' && !filterNeedsGate(tab,state.target,state.siteId)) {
          await handleResume(tab);
        } else if (tab.departure.redirect && !tab.gate && tab.mediaHold?.url !== tab.url) {
          // The first attempt may precede document_start. Once installed the
          // hold does not depend on audible edges or the pending request.
          await pausePlayback(tab);
        }
        return;
      }
      if (state.state === 'scope-pending') return;
      if (tab.customBlock?.retryDue && await retryCustomPage(tab)) return;
      const retained = tab.gate;
      if (state.state === 'management') await gateTab(tab,state);
      else if (state.state === 'blocked') {
        const response = state.response;
        if (response?.action === 'close') {
          try { await browser.tabs.remove(tab.id); records.delete(tab.id); effectsChanged = true; browserVersion++; }
          catch { /* tab already closed */ }
          return;
        }
        if (response?.action === 'filter') await filterTab(tab,response,state);
        else {
          await clearFilter(tab);
          const retry = reloadRemaining(tab,state);
          if (state.redirect) {
            const {url,destination,site,keyword,display} = state.redirect;
            if (tab.navigationFailure?.to === destination && tab.navigationFailure.siteId === state.siteId) {
              await gateTab(tab,state,true);
            } else {
              const custom = site?.customBlockKey && webPage(destination) ? {destination,target:state.target,siteId:site.id,
                redirectKey:site.customBlockKey,keyword,...(display && display !== keyword ? {displayKeyword:display} : {})} : null;
              await Promise.all([pausePlayback(tab),addHistory(tab,state)]);
              if (!await navigate(tab,url,{redirect:{siteId:state.siteId,target:state.target,key:redirectPolicies.get(state.siteId),custom}}))
                await gateTab(tab,state,true);
            }
          } else if (retry != null && retry <= 0) {
            // Retry re-observes the page; it does not grant admission.
            if (tab.gateProof) tab.gateProof.matches = tab.gateProof.matches.map(([id,key,,refer]) => [id,key,null,refer]);
            if (!await restore(tab)) tab.gateLoadedAt = monotonicClock();
          } else {
            await gateTab(tab,state);
          }
        }
      } else if (gates.has(state.state)) {
        await clearFilter(tab);
        await gateTab(tab,state);
      } else if (tab.gate?.legacy && (state.state === 'file-open' || state.state === 'management-open')) {
        await gateTab(tab,state);
      } else if (state.state !== 'management-open' && state.state !== 'file-open' && state.state !== 'privileged-open') {
        await clearFilter(tab);
        tab.filterFailure = null;
        if (tab.gate) await restore(tab);
        await restoreReader(tab);
        await handleResume(tab);
      }
      // Even when no gate navigation is needed, a late article commit or
      // completion of a wait can change what this existing gate owes.
      if (retained && tab.gate === retained) {
        // Firefox cannot perform this handoff itself. Authorize only the
        // first exact return from a real, now-open gate in this tab.
        tab.manualReturn = state.state === 'file-open' && retained.fileGate ||
          state.state === 'privileged-open' && retained.manualFirefoxGate ? retained.url : null;
        await rememberGateMatches(tab,state,tab.url,Boolean(tab.gateProof?.readerBack),engine.navigationObligations(tab.id));
      }
      await feedback(tab,state,lock,oldOwned.has(tab.id),frames);
    }));
    await deliverWarnings(entries);
  }
  async function evaluate(sample, mutate, fullScan = false, readMetadata = false, saveCheckpoint = true) {
    if (!engine) return;
    advance(sample);
    if (mutate) mutate();
    if (fullScan && !hasScanned) readMetadata = await scanTabs(sample) && readMetadata;
    if (running && !hasScanned) return new Map();
    await confirmNavigationObservations();
    await restoreSessions();
    if (readMetadata) await metadata();
    const desired = reconcile();
    await effects(desired, sample.wall);
    // The local extension gate is installed immediately. External loads
    // retain the outgoing observation until a new document is confirmed.
    const reconciled = effectsChanged ? reconcile() : desired;
    if (saveCheckpoint) save();
    return reconciled;
  }
  const event = (mutate, {scan = false, metadata = false} = {}) => {
    browserVersion++;
    const sample = sampleClock();
    enqueue(() => evaluate(sample,mutate,scan && !hasScanned,metadata)).catch(() => {});
    if (scan && hasScanned) refreshKnownTabs().catch(onError);
  };
  function queueScan(retry = false) {
    if (!running || refreshQueued || !retry && queryingTabs) return;
    if (hasScanned) {
      const sample = sampleClock();
      enqueue(() => evaluate(sample,settleStoppedLoads)).catch(() => {});
      // Deadlines and sleep accounting still tick without repeatedly
      // querying Firefox or reading every matching document's body.
      if (retry || sample.monotonic-lastScanAt >= scanEvery) refreshKnownTabs().catch(onError);
      return;
    }
    // A heartbeat is not a conflicting browser observation. Suppress ticks
    // during an outstanding query and coalesce queued refreshes. Stale
    // scans can still request one retry behind the events that invalidated them.
    refreshQueued = true;
    const sample = sampleClock();
    enqueue(() => {
      refreshQueued = false;
      return evaluate(sample,undefined,true,true);
    }).catch(() => {});
  }
  const listener = (source, fn) => {
    if (!source?.addListener) return;
    source.addListener(fn);
    listeners.push([source,fn]);
  };
  function settleStoppedLoads() {
    for (const tab of stoppedLoads) failDeparture(tab);
  }
  function clearDeparture(tab) {
    stoppedLoads.delete(tab);
    tab.departure = tab.navigationObservation = tab.loadingDocument = null;
    tab.nextNavigation = tab.nextNavigationDocumentId = null;
  }
  function failDeparture(tab) {
    const departure = tab.departure;
    if (departure && !departure.retry) tab.navigationFailure = {to:departure.to,siteId:departure.redirect?.siteId};
    clearDeparture(tab);
  }
  function finishDeparture(tab, departure, address, documentId) {
    const redirect = departure.redirect;
    if (departure.retry) clearRedirectChain(tab);
    if (!redirect || redirectPolicies.get(redirect.siteId) !== redirect.key) return;
    const sourceKey = canonicalURL(redirect.target);
    const previous = tab.redirectChain;
    const redirectedBy = new Set(previous?.redirectedBy);
    redirectedBy.add(redirect.siteId);
    let visitedKeys = previous?.visitedKeys;
    if (previous && previous.sourceKey !== sourceKey) {
      visitedKeys = new Set(visitedKeys);
      visitedKeys.add(sourceKey);
    }
    tab.redirectChain = {sourceKey:previous?.sourceKey ?? sourceKey,redirectedBy,visitedKeys};
    const custom = redirect.custom;
    if (custom?.destination === address) {
      const site = nativeSites.find(site => site.id === redirect.siteId);
      if (site?.customBlockKey === custom.redirectKey) {
        const proof = {...custom,createdAt:departure.commit?.createdAt ?? clock()};
        tab.customBlock = {proof,destination:custom.destination,policy:site.classicPolicy,documentId,
          created:departure.commit?.created ?? monotonicClock()};
        tab.customBlockSessionRetired = false;
        tab.customBlockSessionRead = true;
        tab.customBlockWrite = proof;
        // An existing fragment receiver, or a receiver already injected
        // before document confirmation, may have asked before proof existed.
        void send(tab.id,{type:'custom-block-refresh',url:custom.destination});
      }
    }
  }
  function confirmNavigationObservations() {
    let checks;
    for (const tab of records.values()) {
      const observation = tab.navigationObservation;
      if (!observation) continue;
      tab.navigationObservation = null;
      const check = confirmNavigationObservation(tab,observation);
      (checks ??= []).push(check);
    }
    if (checks) return Promise.all(checks);
  }
  async function confirmNavigationObservation(tab,{raw,complete}) {
    const pending = tab.departure, address = canonicalURL(raw.url), current = canonicalURL(tab.url);
    // A normal source-URL scan (including a stale "complete" snapshot)
    // cannot finish a slow request. Handle a completed load without a
    // commit, such as a 204, or fail closed if no terminal event arrives.
    const timedOut = pending && monotonicClock()-pending.startedAt >= 60_000 && raw.status !== 'loading';
    const stopped = complete && (!pending || pending.loading) || timedOut;
    const changedAddress = address && address !== current && (address !== 'about:blank' || pending?.to === address);
    if (!stopped && (!changedAddress || raw.status === 'loading')) return;
    let frameURL = raw.url;
    if (browser.webNavigation?.getFrame) {
      try { frameURL = (await browser.webNavigation.getFrame({tabId:tab.id,frameId:0}))?.url; }
      catch { return; } // Still switching processes, discarded, or gone.
    }
    const frame = canonicalURL(frameURL);
    if (changedAddress && frame === address) {
      // Firefox's neterror document can have the failed HTTP URL in both
      // tabs and getFrame. A redirect needs actual document/request evidence.
      if (pending?.failedAddress === address || pending?.commit ||
          pending?.redirect && confirmsRedirectDocuments && webPage(address) &&
          !pending.superseded && pending.provenAddress !== address) {
        if (timedOut && (!pending.superseded || pending.commit)) failDeparture(tab);
        return;
      }
      // Some destinations report a settled top frame without delivering
      // onCommitted. Confirm it independently of the Tab.url candidate.
      const extensionNavigation = pending && !pending.superseded && (address === pending.to || pending.started);
      commitNavigation(tab,{url:raw.url},observationOrder,undefined,undefined,extensionNavigation ? pending : null);
      tab.observedCommit = address;
      observeTab(raw);
    } else if (stopped && frame === current && address === current && !pending?.commit) {
      if (complete) stoppedLoads.add(tab);
      else failDeparture(tab); // No terminal event before the deadline.
    }
  }
  function onNavigationError(detail) {
    if (detail.frameId !== 0 || detail.tabId < 0) return;
    const order = ++observationOrder;
    event(() => {
      const tab = records.get(detail.tabId);
      if (!tab || order < tab.navigationOrder) return;
      const pending = tab.departure, address = canonicalURL(detail.url);
      const currentRequest = pending && (pending.to === address ||
        pending.commit && canonicalURL(pending.commit.detail.url) === address ||
        pending.started && !pending.superseded && address !== canonicalURL(tab.url));
      const aborted = /^(?:NS_BINDING_(?:ABORTED|REDIRECTED|RETARGETED)|Error code 215239885[0-2])$/.test(detail.error);
      if (currentRequest && !aborted) pending.failedAddress = address;
      // A process switch may start the same URL twice before reporting
      // the abort of the first channel. It hasn't canceled the second load.
      if (currentRequest && aborted && pending.restarted) {
        pending.restarted--;
        return;
      }
      if (currentRequest && (!pending.superseded || pending.commit) ||
          tab.nextNavigation && canonicalURL(tab.nextNavigation) === address) stoppedLoads.add(tab);
    });
  }
  function onRedirectDocument(detail) {
    if (detail.frameId !== 0 || detail.tabId < 0 || !records.get(detail.tabId)?.departure?.redirect) return;
    event(() => {
      const tab = records.get(detail.tabId), pending = tab?.departure;
      if (!pending?.redirect) return;
      const commit = pending.commit, address = canonicalURL(detail.url);
      // DOMContentLoaded reports DocumentURI, not the failed location.
      // onCompleted can positively identify navigations without a DOM event.
      if (/^about:(?:neterror|certerror|blocked)(?:[?#]|$)/.test(address)) {
        const failed = canonicalURL(new URL(address).searchParams.get('u'));
        if (commit && detail.documentId && detail.documentId === commit.detail.documentId ||
            failed && failed === (canonicalURL(commit?.detail.url) ?? pending.to) && !pending.superseded) {
          pending.failedAddress = canonicalURL(commit?.detail.url) ?? pending.to;
          stoppedLoads.add(tab);
        }
        return;
      }
      if (commit && canonicalURL(commit.detail.url) === address &&
          (!detail.documentId || !commit.detail.documentId || detail.documentId === commit.detail.documentId)) {
        if (pending.failedAddress !== address) commitNavigation(tab,commit.detail,commit.order,commit.early,commit.coldNavigation,pending);
      } else if (!commit && !pending.superseded && address === pending.to) {
        pending.provenAddress = address;
      }
    });
  }
  function onNavigate(detail, newDocument = false, before = false, early) {
    if (detail.frameId !== 0 || detail.tabId < 0) return;
    const order = ++observationOrder;
    // Capture the outgoing token at delivery, not after a queued loading
    // observation has already read metadata from the replacement document.
    const outgoing = before ? records.get(detail.tabId) : null;
    const outgoingDocumentId = outgoing?.documentId ?? outgoing?.pendingGateProof?.documentId ?? null;
    let coldNavigation;
    if (!hasScanned && legacyEntrySites.size && newDocument && !before) {
      coldNavigation = {order,url:detail.url,documentURL:detail.url,...early};
      const focus = coldFocusOrder;
      // Read only the scope at delivery, never a later document. If a
      // scope-changing event overtakes the request, disregard its answer.
      if (!coldNavigation.sample) browser.tabs.get?.(detail.tabId).then(raw => {
        if (!hasScanned && raw && !switchedBetween(raw.windowId,order) && !movedBetween(detail.tabId,order))
          coldNavigation.sample = {active:raw.active,windowId:raw.windowId};
      },() => {});
      if (coldNavigation.focusSample == null && focusWindow == null && !focus) queryFocus().then(window => {
        if (!hasScanned && window && focus === coldFocusOrder) {
          coldNavigation.focusSample = window.focused ? window.id : -1;
          coldNavigation.lastFocusSample = window.id;
        }
      });
    }
    event(() => {
      const tab = record(detail.tabId);
      if (newDocument && !before && tab.gate?.url === detail.url && tab.interruptedArticleCommit === detail.url) {
        tab.interruptedArticleCommit = null;
        tab.documentGeneration = order;
        return; // Preserve the article's navigation, not its obsolete browser URL.
      }
      if (order < tab.navigationOrder) return;
      if (tab.navigation && !before && detail.url === tab.navigation.from &&
          !(newDocument && tab.nextNavigation === detail.url) && monotonicClock() < tab.navigation.until) return;
      if (before) {
        tab.observedCommit = null;
        if (detail.url !== tab.url) tab.interruptedArticleCommit = null;
        const pending = tab.departure;
        if (pending) {
          // Firefox starts a switched channel before or after the older
          // channel reports an abort. Retain the redirect until its commit.
          const address = canonicalURL(detail.url);
          pending.startedAt = monotonicClock();
          pending.loading = false;
          if (!pending.superseded && address === pending.to) {
            if (pending.started && !stoppedLoads.has(tab)) pending.restarted = (pending.restarted ?? 0) + 1;
            pending.started = true;
            if (pending.failedAddress !== address) stoppedLoads.delete(tab);
            return;
          }
          pending.commit = null;
          pending.superseded = true;
        }
        stoppedLoads.delete(tab);
        if (!(tab.readerSwitch && matchingURL(tab.readerSwitch) === matchingURL(detail.url) && matchingURL(detail.url) !== detail.url) &&
            (tab.ownCommit !== detail.url || tab.documentId || tab.readerDocumentId || !tab.handoff)) {
          tab.nextNavigation = detail.url;
          tab.nextNavigationDocumentId = outgoingDocumentId;
        }
        tab.urlChangeObserved = null;
        return; // Destination has not committed yet.
      }
      if (newDocument) {
        const address = canonicalURL(detail.url), pending = tab.departure;
        const serverRedirect = detail.transitionQualifiers?.includes('server_redirect');
        const independent = detail.transitionType === 'reload' || detail.transitionQualifiers?.includes('from_address_bar');
        if (pending?.failedAddress === address && !independent &&
            (!pending.superseded || canonicalURL(tab.nextNavigation) !== address)) return;
        if (pending && !pending.superseded && !independent && !serverRedirect &&
            address !== pending.to && address === canonicalURL(tab.url)) return;
        if (tab.observedCommit === address && !independent && !pending) {
          tab.observedCommit = null;
          return;
        }
        const extensionNavigation = pending && !independent && (pending.superseded
          ? pending.started && serverRedirect && canonicalURL(tab.nextNavigation) === address
          : pending.to === address || pending.started || serverRedirect);
        if (extensionNavigation && pending.redirect && confirmsRedirectDocuments && webPage(address) &&
            pending.provenAddress !== address) {
          pending.commit = {detail,order,early,coldNavigation,createdAt:clock(),created:monotonicClock()};
          if (!pending.failedAddress) stoppedLoads.delete(tab);
          return;
        }
        commitNavigation(tab,detail,order,early,coldNavigation,extensionNavigation ? pending : null);
      } else {
        const prior = tab.urlChangeObserved;
        if (prior?.url === detail.url && (!tab.documentId || tab.documentId === prior.id)) {
          // The tabs URL can arrive before confirmation of the same document.
          tab.documentId = prior.id;
          tab.documentFocused ??= prior.focused;
          tab.loadedTime = prior.loadedTime;
        }
        // Hash changes have no document commit. Resolve an exact destination
        // here without replacing this document's token or starting a new visit.
        const pending = tab.departure;
        const arrived = (pending?.redirect || pending?.retry) && !pending.superseded &&
          pending.to === canonicalURL(detail.url) && !detail.transitionQualifiers?.includes('from_address_bar');
        observeUrl(tab, detail.url, true, arrived);
        if (arrived) {
          clearDeparture(tab);
          finishDeparture(tab,pending,pending.to,detail.documentId);
        }
        if (!hasScanned) (tab.coldHistoryRoutes ??= []).push(matchingURL(detail.url));
        if (tab.committedNavigation) {
          if (tab.committedNavigation.order != null) tab.committedNavigation.documentURL = detail.url;
          (tab.committedNavigation.routes ??= []).push(matchingURL(detail.url));
        }
        if (arrived && pending.retry) {
          tab.loadedTime = accountedAt;
          tab.documentGeneration = order;
          const p = page(tab);
          tab.committedNavigation = {url:detail.url,focused:p.scopeUnknown ? null : p.focused,activeScope:p.scopeUnknown ? null : p.active};
        }
        if (tab.pendingGateProof?.awaitingHistory) {
          const {awaitingHistory,documentId,...proof} = tab.pendingGateProof;
          tab.gateProof = proof;
          tab.pendingGateProof = null;
          tab.returnedFromGate = true;
        }
        tab.ownCommit = null;
      }
      tab.urlChangeObserved = null;
    },{metadata:!before});
  }
  function commitNavigation(tab,detail,order,early,coldNavigation,departure) {
    const address = canonicalURL(detail.url);
    const ownGate = tab.gate && address === canonicalURL(tab.url);
    if (!departure && !ownGate) clearRedirectChain(tab);
    if (!ownGate) tab.navigationFailure = null;
    stoppedLoads.delete(tab);
    tab.departure = tab.navigationObservation = tab.observedCommit = null;
    tab.interruptedArticleCommit = null;
    const target = matchingURL(detail.url), reader = target !== detail.url;
    const ownReader = reader && tab.readerSwitch && matchingURL(tab.readerSwitch) === target;
    const returning = departure?.handoff && address === departure.to;
    const ownHandoff = returning || ownReader || tab.manualReturn === detail.url || tab.ownCommit === detail.url && tab.nextNavigation !== detail.url;
    tab.manualReturn = null;
    const urlObservation = tab.urlChangeObserved?.url === detail.url ? tab.urlChangeObserved : null;
    const from = urlObservation?.from ?? tab.url;
    const entersReader = reader && from === target;
    const sameReaderArticle = reader && tab.url !== target && matchingURL(tab.url) === target;
    if (!tab.gate && (tab.url === detail.url || sameReaderArticle) && !ownHandoff && !entersReader) {
      const replaced = tab.nextNavigation === detail.url ? tab.nextNavigationDocumentId
        : tab.loadingDocument?.url === detail.url ? tab.loadingDocument.id
          : urlObservation ? urlObservation.id : tab.documentId;
      // Retain an early replacement sample only when the outgoing
      // token was known and the receiver has proved a different one.
      // A null outgoing token cannot authenticate anything.
      if (!replaced || !tab.documentId || tab.documentId === replaced || tab.pendingGateProof) {
        const readerPreviousTitle = sameReaderArticle ? tab.readerPreviousTitle : null;
        resetDocument(tab);
        // A tabs snapshot may have observed the Reader shell before
        // commit, but the retained previous label is still not a title.
        tab.readerPreviousTitle = readerPreviousTitle;
      }
      tab.replacedDocumentId = replaced;
    }
    if (!ownHandoff && !decodeGate(gateURL,detail.url)) {
      tab.documentGeneration = order;
      tab.coldHistoryRoutes = null;
      tab.committedNavigation = coldNavigation;
      if (coldNavigation) {
        if (tab.windowId != null && !movedBetween(tab.id,tab.scopeOrder ?? 0,order)) {
          coldNavigation.windowId = tab.windowId;
          coldNavigation.active = tab.active;
        }
        coldNavigation.focusWindow = focusWindow;
        coldNavigation.lastFocusedWindow = lastFocusedWindow;
        coldNavigation.ruleIntervals = new Map();
        const at = early?.at ?? accountedAt;
        for (const rule of ruleMap.values()) {
          if (!rule.enabled) continue;
          const shift = Number(rule.classicClockShift || 0);
          if (rule.classicPolicy) {
            if (tracksNavigation(rule,config) && !engine.classicOverrideAtNavigation(rule.id,target,early?.at) &&
                engine.protectsSettings(rule.id,at))
              coldNavigation.ruleIntervals.set(rule.id,engine.protectionEnd(rule.id,at));
          } else if (isLegacyEntry(rule,config) && config.legacy?.options?.[`activeBlock${rule.legacySet}`] === false &&
              scheduleActive(rule.compiled,at+shift)) {
            const end = nextScheduleChange(rule.compiled,at+shift);
            coldNavigation.ruleIntervals.set(rule.id,end == null ? null : end-shift);
          }
        }
      } else if (legacyEntrySites.size) {
        const p = page(tab);
        tab.committedNavigation = {url:detail.url,focused:p.scopeUnknown ? null : p.focused,activeScope:p.scopeUnknown ? null : p.active};
      }
    }
    tab.ownCommit = tab.urlChangeObserved = tab.loadingDocument = tab.navigation = null;
    tab.nextNavigation = tab.nextNavigationDocumentId = null;
    tab.status = 'loading';
    const block = tab.customBlock;
    const fromAddressBar = detail.transitionQualifiers?.includes('from_address_bar');
    // Cold replay can see the user commit before the tab's proof is read.
    if (fromAddressBar) {
      tab.customBlockSessionRetired = true;
      retireRepeatGate(tab);
    }
    const restoreCommit = detail.transitionQualifiers?.includes('forward_back') || detail.transitionType === 'reload';
    tab.customRestoreCommitted = restoreCommit && !fromAddressBar;
    // Firefox can first commit a restored placeholder at the saved address,
    // then commit the actual history load in a different process.
    if (!ownGate && !(block && tab.discardedCustomBlock === block && block.destination === address &&
        !departure && !fromAddressBar)) tab.customBlock = null;
    if (tab.customBlock && tab.customRestoreCommitted) tab.customBlock.documentId = detail.documentId;
    if (!tab.customBlock || tab.customRestoreCommitted) clearCustomDiscarded(tab);
    if (tab.mediaHold) tab.mediaHold.url = null;
    observeUrl(tab, detail.url, false, Boolean(departure));
    if (departure) finishDeparture(tab,departure,address,detail.documentId);
    if (departure?.reader && departure.to === address) tab.readerArticle = departure.reader;
    if (!ownHandoff && !tab.gate) tab.loadedTime = accountedAt;
    // A real commit to a different route cannot inherit unverified
    // proof from the old document, even if its first token was absent.
    if (!ownHandoff && !entersReader) tab.pendingGateProof = null;
    if (!tab.gate) tab.audible = false;
  }
  function gateInfo(tab, desired, at, notice = '') {
    const state = stateFor(tab,at,desired);
    if (state.state === 'scope-pending') return null;
    const bindings = [], filterBindings = [];
    for (const site of state.blocked ?? []) {
      const filter = site.response?.action === 'filter' ? site.response.filter : null;
      for (const reason of site.bindings) {
        const binding = {...reason,siteId:site.id};
        if (!filter) bindings.push(binding);
        else if (filterNeedsGate(tab,state.target,site.id)) bindings.push({...binding,filterFallback:filter});
        else filterBindings.push({...binding,filter,muted:site.response.muted});
      }
    }
    const bindingSites = state.sites.filter(site=>!site.timerOnly && !site.countOnly);
    const hardSites = bindingSites.filter(site=>!site.waitOnly);
    const hardIds = hardSites.map(site=>site.id);
    const filters = hardSites.filter(site=>site.blockAction === 'filter');
    const filterGates = new Set(filters.filter(site=>filterNeedsGate(tab,state.target,site.id)).map(site=>site.id));
    const nextTime = state.state === 'management' ? state.lock.nextTime : state.state === 'blocked'
      ? engine.nextAccessTime(hardIds,{filterGates,tabId:tab.id}) : null;
    // The outgoing document's receiver (including one surviving pushState)
    // says nothing about content-script injection into the return document.
    const filterCapabilityUnknown = filterGates.size !== filters.length;
    const filterMayDelayAccess = state.state === 'blocked' && nextTime != null && filterCapabilityUnknown &&
      engine.nextAccessTime(hardIds,{includeFilters:true,tabId:tab.id}) !== nextTime;
    const nextTimeIsLowerBound = state.state === 'blocked' && nextTime != null &&
      (filterMayDelayAccess || engine.waitMayDelayAccess(bindingSites.map(site=>site.id),tab.id,nextTime));
    const clicks = state.pending?.filter(site => site.state === 'click') ?? [];
    const pendingClassic = state.pending?.find(site => site.classicPolicy);
    const presentationPolicy = state.pending ? pendingClassic?.classicPolicy : state.classicPolicy;
    const legacyGeneral = presentationPolicy?.general ?? config.classicGeneral ?? config.legacy?.options;
    const budgets = [...new Map(state.sites.flatMap(site => site.budgets.filter(b => b.enabled).map(b => [b.id,b]))).values()];
    return {state:state.state, name:state.name ?? config.sites.find(site => site.id === state.sites[0]?.id)?.name ?? null, target:state.target,
      time:accountedAt, nextTime, nextTimeIsLowerBound, bindings, filterBindings, filterCapabilityUnknown, filterMayDelayAccess, budgets,
      gateNames:state.pending?.map(site => site.gateName).filter(Boolean) ?? [],
      waitReady:state.pending?.every(site => site.waitReady) ?? true,
      autoStart:clicks.length > 0 && clicks.every(site => site.waitAutoStart),
      startRequested:clicks.some(site => site.waitStartRequested) && clicks.every(site => site.waitAutoStart || site.waitStartRequested),
      waitSeconds:state.pending?.length ? Math.max(...state.pending.map(site => site.waitSeconds ?? 0)) : null,
      repeat:state.pending?.some(site => site.gate === 'repeat') ?? false,
      requireFocus:state.pending?.some(site => site.waitRequireFocus) ?? false,
      autoContinue:state.pending?.every(site => site.waitAutoContinue) ?? false,
      manualFirefoxGate:tab.gate?.manualFirefoxGate === true,
      recoveryGate:tab.gateProof?.recoveryGate === true,
      password:state.blocked?.some(site => site.passwordAvailable) ?? false,
      customMessage:presentationPolicy?.customMsg ?? state.response?.customMsg ?? '',
      customStyle:config.general?.customStyle ?? legacyGeneral?.customStyle ?? '',
      disableLink:config.general?.disableLink ?? legacyGeneral?.disableLink ?? false,
      keyword:presentationPolicy?.showKeyword ? (pendingClassic
        ? desired.get(pendingClassic.id)?.get(tab.id)?.classicMatch.keyword
        : state.response?.keyword) ?? null : null,
      reloadSeconds:reloadRemaining(tab,state) ?? 0,notice};
  }
  function gateSender(sender, documentURL) {
    const tab = records.get(sender.tab?.id);
    // Firefox keeps the document's original sender.url on fragment-only
    // navigation. Bind the action to the current, browser-reported tab URL.
    return tab?.gate && (sender.frameId ?? 0) === 0 &&
      sender.url?.split('#')[0] === gateURL && sender.tab.url === tab.url &&
      (documentURL ?? sender.url) === tab.url ? tab : null;
  }
  async function startVoluntaryBreak(tab,state,documentId,confirmBreakTab) {
    await gateTab(tab,{...state,voluntaryBreak:true},false,documentId,confirmBreakTab);
    return tab.gateProof?.recoveryGate === true && !!tab.gate;
  }
  function messageHandler(message, sender) {
    if (message?.type === 'website-loaded' || message?.type === 'website-focus') {
      if ((sender.frameId ?? 0) !== 0 || !sender.tab || !scriptablePage(sender.url)) return undefined;
      const loaded = message.type === 'website-loaded', {url,documentId,focus} = message;
      if (!loaded && !requiresDocumentFocus) return undefined;
      if (!scriptablePage(url) || typeof documentId !== 'string' || typeof focus !== 'boolean') return undefined;
      event(() => {
        const tab = records.get(sender.tab.id);
        if (!tab || tab.gate || documentId === tab.replacedDocumentId) return;
        const sameAddress = sameAddressWithoutFragment(url,tab.url);
        if (loaded && !sameAddress) return;
        const changingDocument = tab.nextNavigation || tab.loadingDocument;
        if (documentId === tab.documentId && !changingDocument) {
          // pushState can change the URL before either browser notification;
          // focus still belongs to this authenticated document, not its URL.
          if (loaded) tab.loadedTime ??= accountedAt;
          tab.documentFocused = focus;
        } else if (sameAddress || !tab.documentId && !changingDocument) {
          // The browser's sender URL can describe the original address.
          // Authenticate an unfamiliar token against the current receiver.
          tab.focusObservation = {url,documentId,focus,loaded};
        }
      },{metadata:true});
      return undefined;
    }
    if (message?.type === 'website-take-break') {
      const {url,documentId,ruleId} = message, id = sender.tab?.id;
      if (sender.id !== browser.runtime.id || sender.frameId !== 0 || id == null ||
          !webPage(sender.url) || !webPage(url) || typeof documentId !== 'string') return Promise.resolve({started:false});
      return command(async (sample,desired) => {
        const tab = records.get(id);
        if (!tab || tab.gate || tab.departure || tab.nextNavigation || tab.url !== url || !tab.timerIds?.has(ruleId)) return false;
        const state = stateFor(tab,sample.wall,desired);
        if (state.state !== 'allowed' || !state.sites.some(site => site.budgets.some(b =>
          b.id === ruleId && b.active && recoverableBalance(b)))) return false;
        if (await send(id,{type:'website-document-id',url}) !== documentId) return false;
        return startVoluntaryBreak(tab,state,documentId);
      }).then(started => ({started}));
    }
    if (message?.type === 'website-timer-position') {
      const {url,documentId,ruleId,x,y} = message, anchor = String(message.anchor), id = sender.tab?.id;
      if (!moveTimer || sender.frameId !== 0 || id == null || !scriptablePage(sender.url) || !scriptablePage(url) ||
          typeof documentId !== 'string' || !/^[0-8]$/.test(anchor) || !Number.isFinite(x) || !Number.isFinite(y) ||
          Math.abs(x) > 1_000_000 || Math.abs(y) > 1_000_000) return Promise.resolve({saved:false});
      // Firefox's sender URL can still be the original route, and a reload
      // can replace a document without changing its address. Ask the current
      // top-frame receiver to authenticate this token before saving.
      return enqueue(async () => records.get(id)?.timerIds?.has(ruleId) &&
        await send(id,{type:'website-document-id',url}) === documentId)
        // The repository can call back into the enforcement queue to commit.
        .then(current => current && moveTimer(ruleId,{anchor,offsetX:String(x),offsetY:String(y)},id))
        .then(result => ({saved:result === true || result?.saved === true}), () => ({saved:false}));
    }
    if (message?.type !== 'website-gate') return undefined;
    const sample = sampleClock();
    return enqueue(async () => {
      if (!engine) return null;
      // Gate restored by the browser may message before its onUpdated event.
      // Only accept the actual sender tab's current extension page, never an
      // original URL or tab ID supplied by the action itself.
      let tab = gateSender(sender,message.gateURL);
      if (!tab && !records.get(sender.tab?.id)?.url && sender.url?.split('#')[0] === gateURL && decodeGate(gateURL,sender.tab?.url)) {
        if (hasScanned) {
          const raw = await browser.tabs.get?.(sender.tab.id).catch(() => null);
          if (raw?.url === sender.tab.url) await evaluate(sample,() => observeTab(raw),false,true);
        } else await evaluate(sample,undefined,true,true);
        tab = gateSender(sender,message.gateURL);
      }
      if (!tab || running && !hasScanned) return null;
      advance(sample);
      const at = sample.wall;
      let desired = reconcile();
      const state = stateFor(tab,at,desired);
      let notice = '';
      switch (message.action) {
        case 'status': break;
        case 'close':
          if (tab.savedGateProof?.repeatContinues) {
            const {repeatContinues,...proof} = tab.savedGateProof;
            if (await writeSession(tab,gateSessionKey,proof)) tab.savedGateProof = proof;
          }
          await browser.tabs.remove(tab.id);
          records.delete(tab.id);
          browserVersion++;
          await evaluate(sample,undefined,false,false,false);
          save(true);
          return null;
        case 'start':
          if (state.state === 'click') for (const site of state.pending) if (site.state === 'click') engine.apply({type:'click',site:site.id,tab:tab.id});
          break;
        case 'continue':
          if (state.state === 'continue' && state.pending.every(site => site.waitReady)) {
            for (const site of state.pending) engine.apply({type:'continue',site:site.id,tab:tab.id});
            if (tab.gateProof) delete tab.gateProof.recoveryGate;
          }
          break;
        case 'password':
          if (state.state === 'blocked' && typeof message.password === 'string' && message.password.length <= 4096) {
            const sites = state.blocked.filter(site => site.passwordAvailable);
            const native = config.sites.filter(site => !site.classicPolicy && sites.some(s => s.id === site.id));
            const proofs = await passwordProofs(message.password,native.map(site => site.blockPassword));
            let accepted = proofs.length > 0;
            for (const site of sites) {
              const policy = config.sites.find(candidate => candidate.id === site.id).classicPolicy;
              if (!policy) engine.apply({type:'password',site:site.id,tab:tab.id,proofs});
              else {
                const password = classicPagePassword(policy);
                if (typeof password === 'string' && password === message.password) {
                  engine.apply({type:'password',site:site.id,tab:tab.id,classicVerified:true});
                  accepted = true;
                }
              }
            }
            if (!accepted) notice = 'PasswordRejected';
            else if (tab.gateProof) delete tab.gateProof.recoveryGate;
          }
          break;
        case 'reopen':
          if (state.state === 'management-open') {
            if (await restore(tab)) return null;
            notice = 'ManagementReopenDenied';
          }
          break;
      }
      desired = reconcile();
      const info = gateInfo(tab,desired,at,notice);
      await effects(desired,at);
      if (effectsChanged) reconcile();
      save(message.action !== 'status');
      return info;
    });
  }

  async function install(next, {checkpoint,seeds} = {}, sample, scan) {
    const installed = compileInstalledRules(next,classic.effectiveOptions?.(next),classic.managedSets);
    const effective = {...installed,sites:await Promise.all(installed.sites.map(async site => {
      const member = rule => rule.enabled && rule.members.includes(site.id);
      const navigation = installed.rules.some(rule => member(rule) &&
        (isLegacyEntry(rule,installed) || rule.classicPolicy && !rule.classicPolicy.activeBlock));
      const backgroundWait = !site.classicPolicy && site.tabScope === 'background' &&
        installed.rules.some(rule => member(rule) && (rule.kind === 'entry' || rule.kind === 'repeat'));
      const repeatContinue = !site.classicPolicy && installed.rules.some(rule => member(rule) && rule.kind === 'repeat');
      const key = navigation || backgroundWait || repeatContinue ? await fingerprint(selectorIdentity(site)) : null;
      const custom = site.classicPolicy?.filterCustom ?? site.filterCustom;
      const intensity = site.filterIntensity;
      const filterKey = site.blockAction !== 'filter' ? null : await fingerprint(JSON.stringify(
        intensity === undefined ? [site.filter,custom] : [site.filter,custom,intensity]));
      return {...site,...await matchKeys(site),navigationKey:navigation ? key : null,backgroundWaitKey:backgroundWait ? key : null,
        repeatContinueKey:repeatContinue ? key : null,filterKey,
        ...await redirectKeys(site)};
    }))};
    if (engine) engine = engine.reconfigure(effective,checkpoint);
    else {
      const platform = (await browser.runtime.getPlatformInfo?.())?.os;
      monotonicTicksDuringSleep = platform === 'win';
      android = platform === 'android';
      accountedAt = sample.wall;
      lastSample = sample;
      engine = createEngine(effective,{start:accountedAt,checkpoint,seeds,requireGate:true,extensionURL:browser.runtime.getURL(''),
        // Repeat debt belongs to the site, even when it has no tab session proof.
        onRepeatObligationChange:()=>{ checkpointPending = true; }});
    }
    config = effective;
    if (config.classicGeneral?.diagMode) console.info('[LBNG] Installed restrictions:', config.rules.length, 'Enabled:', config.rules.filter(rule=>rule.enabled).length);
    requiresDocumentFocus = android && (config.classicGeneral ?? config.legacy?.options)?.useDocFocus === true;
    scanEvery = Math.max(1, Number(config.classicGeneral?.processTabsSecs) || 1)*1000;
    saveEvery = Math.max(1, Number(config.classicGeneral?.saveSecs) || 10)*1000;
    schedule = compileSchedule(config.protection?.windows ?? []);
    ruleMap = new Map(effective.rules.map((rule,order) => [rule.id,{...rule,order,compiled:compileSchedule(rule.schedule)}]));
    enabledSiteIds = new Set(effective.rules.filter(rule=>rule.enabled).flatMap(rule=>rule.members));
    nativeSites = effective.sites.filter(site => effective.rules.some(rule => rule.members.includes(site.id)));
    const nextRedirectPolicies = new Map(nativeSites.filter(site => enabledSiteIds.has(site.id) &&
      (site.blockAction === 'redirect' || site.blockAction === 'blank')).map(site => [site.id,
        site.redirectKey ?? JSON.stringify([site.blockAction,site.redirectUrl,selectorIdentity(site)])]));
    const changedRedirect = id => redirectPolicies.get(id) !== nextRedirectPolicies.get(id);
    for (const tab of records.values()) {
      const block = tab.customBlock;
      if (block) {
        const site = nativeSites.find(site => site.id === block.proof.siteId && site.customBlockKey === block.proof.redirectKey);
        if (site) block.policy = site.classicPolicy;
        else tab.customBlock = tab.discardedCustomBlock = null;
      }
      // Dropping only the changed set ID would leave the old policy's
      // source and intermediate URLs in the guard.
      if (tab.redirectChain && [...tab.redirectChain.redirectedBy].some(changedRedirect) ||
          tab.departure?.redirect && changedRedirect(tab.departure.redirect.siteId)) clearRedirectChain(tab);
      if (changedRedirect(tab.navigationFailure?.siteId)) tab.navigationFailure = null;
    }
    redirectPolicies = nextRedirectPolicies;
    // Disabled converted allowances still need their full selectors. A
    // disabled Advanced set counts by URL and referrer, not by keyword.
    const accountingSiteIds = new Set(effective.rules.filter(rule => rule.classicPolicy ||
      rule.kind === 'budget' && rule.legacySet && rule.legacyPeriod && rule.method === 'fixed').flatMap(rule => rule.members));
    const metadataSites = nativeSites.filter(site => site.matchKey && (enabledSiteIds.has(site.id) || accountingSiteIds.has(site.id)));
    referrerSites = metadataSites.filter(hasReferrers);
    keywordSites = metadataSites.filter(usesKeywords);
    legacyEntrySites = new Set(effective.rules.filter(rule=>rule.enabled && tracksNavigation(rule,effective)).flatMap(rule=>rule.members));
    tracksGrace = effective.rules.some(rule => rule.enabled && Number(rule.classicPolicy?.waitSecs) > 0);
    const snapshot = engine.snapshot();
    // The kernel retained live observations and admissions for unchanged
    // entry rules. Diff them against the new target selection.
    observed.clear();
    for (const [id,site] of Object.entries(snapshot)) observed.set(id,new Map(site.tabs.map(tab => [tab.id,tab])));
    // Remove expired keyword evidence even if the gate is about to be
    // released or its tab scope is temporarily unresolved.
    await Promise.all([...records.values()].map(tab => {
      const proof = tab.gateProof;
      if (proof?.gateKey) return setGateMatches(tab,proof,validatedMatches(proof,tab,true));
    }));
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
      return {result,durable:persistCheckpoint()};
    }).then(async ({result,durable}) => {await durable;return result;});
  }

  async function activeToolbarTab() {
    // Background requests use Firefox's current browser window, just like
    // the other toolbar commands; the popup supplies no target.
    const [raw] = await browser.tabs.query({active:true,currentWindow:true}).catch(() => []);
    const tab = records.get(raw?.id);
    // loadingDocument records the prior receiver for a possible same-URL
    // commit. A late loading event can leave it set after Firefox is ready.
    if (!raw?.active || raw.discarded || raw.status === 'loading' || !tab?.active ||
        raw.windowId !== tab.windowId || tab.scopeUnknown || raw.url !== tab.url || !webPage(tab.url) ||
        tab.gate || tab.departure || tab.nextNavigation) return null;
    return tab;
  }
  function breakRuleFor(state, ruleId) {
    if (state.state !== 'allowed') return null;
    for (const site of state.sites) {
      if (site.classicPolicy) continue;
      for (const b of site.budgets) {
        if ((ruleId === undefined || b.id === ruleId) && b.active && recoverableBalance(b)) return b.id;
      }
    }
    return null;
  }
  function toolbarBreakToken() {
    return enqueue(async () => {
      const tab = await activeToolbarTab();
      if (tab?.breakRuleId) {
        const {id,windowId,url,breakRuleId:ruleId} = tab;
        const documentId = await send(id,{type:'website-document-id',url});
        if (typeof documentId === 'string' && (!tab.documentId || tab.documentId === documentId)) {
          // Polling must not invalidate an in-flight click on this document and rule.
          if (breakOffer?.id !== id || breakOffer.windowId !== windowId || breakOffer.url !== url ||
              breakOffer.documentId !== documentId || breakOffer.ruleId !== ruleId)
            breakOffer = {id,windowId,url,documentId,ruleId,token:crypto.randomUUID()};
          return breakOffer.token;
        }
      }
      breakOffer = null;
      return null;
    });
  }
  function takeToolbarBreak(token) {
    if (typeof token !== 'string' || breakOffer?.token !== token) return Promise.resolve(false);
    return command(async (sample,desired) => {
      const offer = breakOffer;
      if (offer?.token !== token) return false;
      breakOffer = null;
      const tab = await activeToolbarTab();
      if (tab?.id !== offer.id || tab.windowId !== offer.windowId || tab.url !== offer.url) return false;
      const state = stateFor(tab,sample.wall,desired);
      if (state.target !== offer.url || breakRuleFor(state,offer.ruleId) === null ||
          await send(tab.id,{type:'website-document-id',url:offer.url}) !== offer.documentId) return false;
      // Media capture and gate proof can take time. Recheck the selected tab
      // as well as the document immediately before requesting navigation.
      return startVoluntaryBreak(tab,state,offer.documentId,async () => await activeToolbarTab() === tab);
    });
  }

  function allowance(tabId, action) {
    return command(async (sample,desired) => {
      const tab = records.get(tabId);
      if (!tab) return false;
      const state = stateFor(tab,sample.wall,desired);
      let selected, shortest = Infinity, order = Infinity;
      for (const site of state.sites) for (const b of site.budgets) {
        const balance = site.classicPolicy && site.accountingSuspended ? b.capacity + (b.carry ?? 0) : b.balance;
        if (!b.active || action === 'discard-time' && balance <= 0) continue;
        const seconds = balance * 60, set = ruleMap.get(b.id).legacySet ?? Infinity;
        if (seconds < shortest || seconds === shortest && set < order) {
          selected = {id:b.id};shortest = seconds;order = set;
        }
      }
      if (!selected) return false;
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
        const result = await callback(engine?.checkpoint());
        if (result?.movedTimer) {
          // Placement affects only countdown feedback. Keep live visits and
          // accounting intact instead of reinstalling every rule on a drag.
          const rule = ruleMap.get(result.movedTimer);
          rule.timer = result.config.rules.find(r => r.id === rule.id).timer;
        } else if (result?.config) {
          // Replay events received during storage against the new configuration.
          await install(result.config,result,sample,false);
        }
        return result;
      });
    },
    async start(handoffStartup) {
      if (running) return queue;
      running = true;
      runGeneration++;
      hasScanned = false;
      coldActivations.clear();
      coldTopology.clear();
      coldScopeBaseline = undefined;
      coldFocusOrder = 0;
      listener(browser.tabs.onCreated, raw => {
        const order = ++observationOrder;
        event(() => {
          engine.createTab(raw.id,raw.openerTabId);
          observeTab(raw,order);
        },{metadata:true});
      });
      listener(browser.tabs.onUpdated, (_id, change, raw) => {
        if (!['url','audible','status','title','mutedInfo','discarded','isArticle'].some(key => key in change)) return;
        const order = ++observationOrder;
        const outgoing = records.get(raw.id);
        const loadingDocument = change.status === 'loading' && outgoing && raw.url === outgoing.url && !outgoing.gate
          ? {url:raw.url,id:outgoing.documentId ?? outgoing.pendingGateProof?.documentId ?? null} : null;
        event(() => {
          const tab = observeTab(raw,order,change);
          const navigation = tab?.committedNavigation;
          if (navigation?.order != null && navigation.active == null && navigation.sample?.active == null &&
              raw.active !== undefined && raw.windowId != null && !movedBetween(raw.id,navigation.order,order) &&
              !switchedBetween(raw.windowId,navigation.order,order)) {
            // A Tab notification immediately after the commit can supply
            // missing scope without replacing the committed URL.
            navigation.active = raw.active;
            navigation.windowId = raw.windowId;
          }
          if (tab && loadingDocument && tab.url === loadingDocument.url) tab.loadingDocument = loadingDocument;
          if (tab && !tab.gate && change.status === 'loading' && tab.filter) tab.filter.documentUrl = null;
        },{metadata:change.status !== undefined || change.title !== undefined || change.url !== undefined || change.discarded !== undefined});
      });
      listener(browser.tabs.onActivated, ({tabId,windowId,previousTabId}) => {
        const order = ++observationOrder;
        if (!hasScanned) {
          if (!coldActivations.has(windowId)) coldActivations.set(windowId,[]);
          coldActivations.get(windowId).push({order,tabId,previousTabId});
        }
        event(() => {
          for (const tab of records.values()) if (tab.windowId === windowId && !tab.scopeUnknown) {
            tab.active = tab.id === tabId;
            if (!movedBetween(tab.id,tab.scopeOrder ?? 0,order)) tab.scopeOrder = order;
          }
          const tab = record(tabId);
          if (!tab.scopeUnknown) { tab.windowId = windowId; tab.active = true; tab.scopeOrder = order; }
          // Firefox may activate a discarded tab before its loading update.
          // Count it as a live metadata candidate immediately, without
          // borrowing a later URL or title from a fresh browser query.
          if (tab.discarded) {
            tab.discarded = false;
            tab.status = 'loading';
            tab.metadataUnreadable = false;
          }
        });
        queueScan(true);
      });
      listener(browser.tabs.onRemoved, (id,info) => event(() => {
        // Carry the removal reason through the same atomic observation as
        // other tabs leaving or joining a site.
        if (info.isWindowClosing) for (const prior of observed.values()) {
          const previous = prior.get(id);
          if (previous) previous.windowClosing = true;
        }
        records.delete(id);
      }));
      const topologyChanged = (tabId,replacedTabId,mutate) => {
        const order = ++observationOrder;
        if (!hasScanned) {
          for (const id of [tabId,replacedTabId]) if (Number.isInteger(id)) {
            if (!coldTopology.has(id)) coldTopology.set(id,[]);
            coldTopology.get(id).push(order);
          }
        }
        event(()=>mutate(order),{scan:true});
      };
      listener(browser.tabs.onDetached,id => topologyChanged(id,null,() => {
        const tab = record(id);
        tab.active = undefined;
        tab.windowId = null;
        tab.scopeUnknown = true;
        tab.detached = true;
      }));
      listener(browser.tabs.onAttached,(id,{newWindowId}) => topologyChanged(id,null,order => {
        const tab = record(id);
        tab.windowId = newWindowId;
        tab.active = undefined;
        tab.scopeUnknown = true;
        tab.scopeOrder = order;
        tab.detached = false;
      }));
      listener(browser.tabs.onReplaced,(added,removed) => topologyChanged(added,removed,() => {
        records.delete(removed);
        retireRepeatGate(record(added));
      }));
      listener(browser.windows?.onFocusChanged, id => {
        if (!hasScanned) coldFocusOrder = ++observationOrder;
        event(() => { if (id >= 0) lastFocusedWindow = id; focusWindow = id; });
      });
      listener(browser.webNavigation?.onBeforeNavigate, detail => onNavigate(detail,true,true));
      listener(browser.webNavigation?.onCommitted, (detail,early) => onNavigate(detail,true,false,early));
      listener(browser.webNavigation?.onErrorOccurred, onNavigationError);
      listener(browser.webNavigation?.onDOMContentLoaded, onRedirectDocument);
      listener(browser.webNavigation?.onCompleted, onRedirectDocument);
      listener(browser.webNavigation?.onHistoryStateUpdated, detail => onNavigate(detail));
      listener(browser.webNavigation?.onReferenceFragmentUpdated, detail => onNavigate(detail));
      listener(browser.runtime.onMessage, messageHandler);
      listener(browser.runtime.onSuspend,() => save(true));
      handoffStartup?.(listeners);
      interval = setInterval(() => queueScan(),tickMs);
      interval.unref?.();
      await this.flush();
      // Events delivered during the cold scan are replayed before its
      // replacement. Do not report discovery complete before that scan.
      while (running && !hasScanned) {
        const pending = queue;
        await pending;
        if (queue === pending) break;
      }
      return engine?.checkpoint();
    },
    stop() {
      running = false;
      warmScan = null;
      clearInterval(interval);
      for (const [source,fn] of listeners.splice(0)) source.removeListener(fn);
      return queue;
    },
    flush() {
      const sample = sampleClock();
      const applied = enqueue(async () => { await evaluate(sample,settleStoppedLoads,!hasScanned,true); });
      if (!hasScanned) return applied.then(()=>engine?.checkpoint());
      return Promise.all([applied,refreshKnownTabs()]).then(()=>engine?.checkpoint());
    },
    apply(action) {
      return command(() => { engine.apply(action); });
    },
    statisticsView() {
      const sample = sampleClock();
      return enqueue(async () => {
        await evaluate(sample,undefined,true,true);
        const cp = engine.checkpoint();
        return statisticsView?.(cp) ?? cp.statistics;
      });
    },
    allowance,
    toolbarBreakToken,
    takeToolbarBreak,
    customBlockInfo(tabId,url,documentId) {
      const sample = sampleClock();
      return enqueue(async () => {
        await evaluate(sample);
        const tab = records.get(tabId), block = await customBlockFor(tab,url,documentId);
        if (!block) return null;
        const {policy,proof} = block;
        const {active,browserActive,focused,classicFocused,private:isPrivate} = page(tab);
        const revisit = {id:tabId,url:matchingURL(proof.target),active,browserActive,focused,classicFocused,private:isPrivate,
          blockedSite:proof.siteId,keyword:proof.keyword};
        // Project all restrictions on the fresh request. Only the rule
        // that produced the redirect can reuse the outgoing match proof.
        const next = engine.nextAccessTime([...enabledSiteIds],{revisit,includeFilters:filterUnavailableOnOpen(revisit.url)});
        return {blockedURL:classicURL(proof.target),blockedSet:policy.set,blockedSetName:policy.setName,
          disableLink:Boolean(policy.general.disableLink),keywordMatch:policy.showKeyword ? proof.displayKeyword ?? proof.keyword ?? null : null,
          customMsg:policy.customMsg ?? '',unblockTime:next == null ? null : dateText(next),
          reloadSecs:Number(policy.reloadSecs) ? Math.max(1,Math.ceil(Number(policy.reloadSecs)-(monotonicClock()-block.created)/1000)) : 0};
      });
    },
    retryCustomBlock(tabId,url,documentId) {
      return command(async () => {
        const tab = records.get(tabId), block = await customBlockFor(tab,url,documentId);
        if (!block || tab.discardedCustomBlock || tab.departure?.retry || !(Number(block.policy.reloadSecs) > 0) ||
            monotonicClock()-block.created < Number(block.policy.reloadSecs)*1000) return false;
        block.retryDue = true;
        if ((tab.nextNavigation || block.waitingForLoad && tab.status === 'loading') && !block.proof.retryDocumentId) {
          // The callback is one-shot. A cancellation can arrive after this
          // event page suspends, so save the obligation for this document.
          const id = documentId ?? (await customFrame(tab))?.documentId;
          if (id) {
            block.proof.retryDocumentId = id;
            tab.customBlockWrite = block.proof;
          }
        }
        return retryCustomPage(tab);
      });
    },
    restartStatistics(ids) {
      return command(async sample => {
        engine.restartStatistics(ids);
        await restartRetiredStatistics?.(ids,sample.wall);
      });
    },
    lockdown(ids,until,authorize) {
      return command(async sample => !authorize || await authorize(sample.wall) !== false ? engine.setLockdowns(ids,until) : false);
    },
    override(until,authorize) {
      return command(async sample => !authorize || await authorize(sample.wall) !== false ? engine.setOverride(until) : false);
    },
    protectsSettings: (ruleId,atWall = clock()) => engine?.protectsSettings(ruleId,atWall) ?? false,
    ownsTab: id => owned.has(id),
    get overrideCount() { return engine.overrideCount; },
    checkpoint: () => engine?.checkpoint(),
    seeds: () => engine?.seeds() ?? {},
    snapshot: () => lastSnapshot,
  };
}
