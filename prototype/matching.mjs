import '../common.js';

const {PARSE_URL, LEECHBLOCK_URL, getRegExpSites} = globalThis.LeechBlockLegacy;
const regexCache = new Map();
function cachedRegex(source, flags = 'i') {
  if (!source) return null;
  const key = `${flags}:${source}`;
  if (!regexCache.has(key)) {
    if (regexCache.size >= 2048) regexCache.clear();
    regexCache.set(key, new RegExp(source, flags));
  }
  return regexCache.get(key);
}

// Reader View and View Source are matched against their underlying page.
// Keep the actual tab address outside this matcher for navigation/restoration.
export function cleanClassicURL(url) {
  if (typeof url !== 'string') return url;
  if (url.startsWith('view-source:')) url=url.slice(12);
  if (url.startsWith('about:reader?')) {
    const article=new URL(url).searchParams.get('url');
    if (article && /^https?:\/\//i.test(article)) return article;
  }
  return url;
}

function classicTarget(url, ignoreHash) {
  const parts = PARSE_URL.exec(url);
  if (!parts) return null;
  return parts[1] + (parts[8] || '') + (parts[9] && (!ignoreHash || parts[9].startsWith('#!')) ? parts[9] : '');
}

function legacyTarget(site, url) {
  url=cleanClassicURL(url);
  return typeof url !== 'string' || site.legacyAllowLBWebsite !== false && url.startsWith(LEECHBLOCK_URL)
    ? null : classicTarget(url,site.ignoreHash);
}

const legacyPatternCache = new Map();
function legacyPattern(site, pattern, url) {
  const key = `${!!site.matchSubdomains}:${pattern}`;
  if (!legacyPatternCache.has(key)) {
    const expression = getRegExpSites(pattern, !!site.matchSubdomains).block;
    if (legacyPatternCache.size >= 2048) legacyPatternCache.clear();
    legacyPatternCache.set(key, cachedRegex(expression));
  }
  return !!legacyPatternCache.get(key)?.test(url);
}

// The compiled list is authoritative, including the snapshot of a hosted
// list. A custom expression replaces just its respective compiled expression.
// Classic distinguishes blocking from accounting: keywords, documentation
// exemptions and active-tab scope do not exclude use from the lifetime total
// or allowance, and an explicitly allowed URL only counts if it would
// otherwise match the set.
export function classicPageMatch(site, page, {ignoreKeywords=false,ignoreReferrer=false,referrerMatch}={}) {
  const policy = site.classicPolicy;
  const url = cleanClassicURL(page.url);
  const empty = {block:false,count:false,countOnly:false,keyword:null};
  if (typeof url !== 'string' || !/^(http|file|about|moz-extension)/i.test(url) || url === 'about:blank') return empty;
  const target = classicTarget(url, policy.ignoreHash);
  const blockRE = cachedRegex(policy.regexpBlock || policy.blockRE);
  const allowRE = cachedRegex(policy.regexpAllow || policy.allowRE);
  const referRE = cachedRegex(policy.referRE);
  const keywordRE = cachedRegex(policy.regexpKeyword || policy.keywordRE,'iu');
  const blockedURL = !!blockRE?.test(target);
  const allowedURL = !!allowRE?.test(target);
  const referred = !!referRE && (referrerMatch ?? (!ignoreReferrer && referRE.test(page.referrer ?? '')));
  const positive = policy.allowRefers ? blockedURL && !referred : blockedURL || referred;
  const matchedURL = positive && !allowedURL;
  const countOnly = positive && allowedURL && policy.countAllowed;
  const count = /^(http|file)/i.test(url) && (matchedURL || countOnly);
  const result = {block:false,count:!!count,countOnly:!!countOnly,keyword:null};

  if (policy.general.allowLBWebsite && url.startsWith(LEECHBLOCK_URL)) return {...result,countOnly:false};
  const internal = /^about:(addons|support|profiles|debugging)/i.exec(target);
  const internalMatch = internal && {
    addons:policy.prevAddons,support:policy.prevSupport,profiles:policy.prevProfiles,debugging:policy.prevDebugging,
  }[internal[1].toLowerCase()];
  if (countOnly || !internalMatch && !matchedURL) return result;
  if (referRE && policy.allowRefers && page.beforeNav) return result;
  if (!internal && keywordRE && !ignoreKeywords) {
    if (page.beforeNav || page.metadataUnknown) return result;
    result.keyword = keywordRE.exec((page.title || '') + (policy.titleOnly ? '' : `\n${page.text || ''}`))?.[0] ?? null;
    result.block = policy.allowKeywords ? result.keyword === null : result.keyword !== null;
  } else result.block = true;
  return result;
}

const patternParts = /^(?:(https?|\*):\/\/)?([a-z0-9*-]+(?:\.[a-z0-9*-]+)*)(?::(\d+))?([/?#].*)?$/i;
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const present = value => typeof value === 'string' && value.trim() !== '';
const list = value => Array.isArray(value) ? value : [];
const some = (local, remote, test) => list(local).some(test) || list(remote).some(test);
const hasEntries = (local, remote) => list(local).length > 0 || list(remote).length > 0;


function parsePattern(text) {
  if (!present(text) || /\s/.test(text)) return null;
  const match = patternParts.exec(text);
  if (!match) return null;
  const [, scheme, host, port, path] = match;
  if (host.split('.').some(label => label.startsWith('-') || label.endsWith('-')) ||
      !host.includes('.') && !host.includes('*') && host.toLowerCase() !== 'localhost' ||
      port && (Number(port) < 1 || Number(port) > 65535)) return null;
  return {scheme: scheme?.toLowerCase(), host: host.toLowerCase(), port, path};
}

// Ordinary paths use a prefix match as in LeechBlock: * stays in a segment,
// ** crosses segments, and *+ matches one or more characters.
function globSource(text) {
  return text.split(/(\*\+|\*{2,}|\*)/).map(part => {
    if (part === '*+') return '.+';
    if (part === '*') return '[^/]*';
    if (part.startsWith('**')) return '.*';
    return escape(part);
  }).join('');
}

function webURL(text) {
  if (!present(text)) return null;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch { return null; }
}

function matchesPattern(pattern, url, matchSubdomains) {
  if (!url) return false;
  const parts = parsePattern(pattern);
  if (!parts) return false;
  const {scheme, host, port, path} = parts;
  if (scheme && scheme !== '*' && url.protocol !== `${scheme}:`) return false;
  if (port && Number(port) !== Number(url.port || (url.protocol === 'https:' ? 443 : 80))) return false;
  const hostname = url.hostname.toLowerCase();
  if (host !== '*') {
    if (host.includes('*')) {
      if (!new RegExp(`^(?:www\\.)?${globSource(host)}$`, 'i').test(hostname)) return false;
    } else {
      // Treat www as optional. Expand only literal hosts, on a label boundary.
      const domain = host.replace(/^www\./, '');
      if (matchSubdomains ? hostname !== domain && !hostname.endsWith(`.${domain}`) :
          hostname.replace(/^www\./, '') !== domain) return false;
    }
  }
  if (!path) return true;
  const target = url.pathname + url.search + url.hash;
  return path.includes('*') ? new RegExp(`^${globSource(path)}`, 'i').test(target) : target.toLowerCase().startsWith(path.toLowerCase());
}

function regex(text, flags) {
  try { return cachedRegex(text, flags); } catch { return null; }
}

const validKeyword = text => present(text) && /[\p{L}\p{N}]/u.test(text) && !/[\r\n]/.test(text);
function matchesKeyword(keyword, text) {
  if (!validKeyword(keyword)) return false;
  const word = '[\\p{L}\\p{N}]';
  const source = keyword.trim().split(/(\*+|[_\s]+)/).map(part => {
    if (part.startsWith('*')) return `${word}*`;
    if (/^[_\s]+$/.test(part)) return '\\s+';
    return escape(part);
  }).join('');
  return new RegExp(`(?<!${word})${source}(?!${word})`, 'iu').test(text);
}

const remoteFields = ['remotePatterns', 'remoteExceptions', 'remoteReferrers', 'remoteKeywords'];
const activeSnapshot = site => present(site.remoteURL) && site.remoteURL === site.remoteSnapshotURL ? site : {};

/** Evaluate only synthetic page metadata; no requests to pages are made. */
export function matchesPage(site, page) {
  if (site.classicPolicy) return classicPageMatch(site,page).block;
  const legacy = site.legacyMatch === true;
  const url = legacy ? legacyTarget(site,page.url) : webURL(page.url);
  if (!url) return false;
  const remote = activeSnapshot(site);
  const blockRE = present(site.regexBlock) ? regex(site.regexBlock) : null;
  const allowRE = present(site.regexAllow) ? regex(site.regexAllow) : null;
  if (present(site.regexBlock) && !blockRE || present(site.regexAllow) && !allowRE) return false;

  // A custom regex replaces the generated regex for its respective list.
  const matchSubdomains = site.matchSubdomains === true;
  const pageMatches = pattern => legacy ? legacyPattern(site, pattern, url) : matchesPattern(pattern, url, matchSubdomains);
  const target = legacy ? url : url.href;
  if (allowRE ? allowRE.test(target) : some(site.exceptions, remote.remoteExceptions, pageMatches)) return false;
  const block = blockRE ? blockRE.test(target) : some(site.patterns, remote.remotePatterns, pageMatches);
  const referrer = legacy ? legacyTarget(site,page.referrer) : webURL(page.referrer);
  const refer = referrer && some(site.referrers, remote.remoteReferrers, pattern =>
    legacy ? legacyPattern(site, pattern, referrer) : matchesPattern(pattern, referrer, matchSubdomains));
  // Referrers can independently target a page, or exempt an otherwise targeted page.
  if (!(site.referrerMode === 'allow' ? block && !refer : block || refer)) return false;
  if (!site.regexKeyword && !hasEntries(site.keywords, remote.remoteKeywords)) return true;
  const keywordRE = site.regexKeyword ? regex(site.regexKeyword, 'iu') : null;
  if (site.regexKeyword && !keywordRE) return false;
  const text = (page.title || '') + (site.keywordScope === 'title' ? '' : `\n${page.text || ''}`);
  const keyword = keywordRE ? keywordRE.test(text) :
    some(site.keywords, remote.remoteKeywords, value => matchesKeyword(value, text));
  return site.keywordMode === 'allow' ? !keyword : keyword;
}

const patternList = value => Array.isArray(value) && value.every(parsePattern);
const keywordList = value => Array.isArray(value) && value.every(validKeyword);
const optionalList = (value, test) => value === undefined || test(value);
const allowedValue = (value, choices) => value === undefined || choices.includes(value);

/** The same validator is used for manual edits, imported configuration and saves. */
export function targetErrors(site) {
  const errors = [];
  const remote = activeSnapshot(site);
  const positiveTarget = present(site.regexBlock) || hasEntries(site.patterns, remote.remotePatterns) ||
      site.referrerMode !== 'allow' && hasEntries(site.referrers, remote.remoteReferrers);
  if (!patternList(site.patterns) || !positiveTarget) errors.push('Provide a domain or HTTP(S) URL pattern, a block regular expression, or a blocking referrer. Use one pattern per line without spaces.');
  if (!patternList(site.exceptions)) errors.push('Use domains or HTTP(S) URL patterns for exceptions, one per line without spaces.');
  if (Array.isArray(site.patterns) && new Set(site.patterns).size !== site.patterns.length) errors.push('Remove duplicate match patterns.');
  for (const [field, name] of [['regexBlock', 'block'], ['regexAllow', 'exception']]) {
    if (site[field] !== undefined && (typeof site[field] !== 'string' || present(site[field]) && !regex(site[field]))) errors.push(`Enter a valid ${name} regular expression.`);
  }
  if (site.regexKeyword !== undefined && (typeof site.regexKeyword !== 'string' ||
      site.regexKeyword && !regex(site.regexKeyword, 'iu'))) errors.push('Enter a valid keyword regular expression.');
  if (site.matchSubdomains !== undefined && typeof site.matchSubdomains !== 'boolean') errors.push('Select a subdomain matching option.');
  if (!optionalList(site.keywords, keywordList)) errors.push('Enter one keyword or phrase per line. Include at least one letter or number per entry.');
  if (!allowedValue(site.keywordMode, ['block', 'allow'])) errors.push('Select a keyword match action.');
  if (!allowedValue(site.keywordScope, ['text', 'title'])) errors.push('Select a keyword scope.');
  if (!optionalList(site.referrers, patternList)) errors.push('Use domains or HTTP(S) URL patterns for referrers, one per line without spaces.');
  if (!allowedValue(site.referrerMode, ['block', 'allow'])) errors.push('Select a referrer match action.');
  if (site.remoteURL !== undefined && site.remoteURL !== '' && !remoteListURL(site.remoteURL)) errors.push('Enter an HTTPS or same-origin URL for the hosted list.');
  if (present(site.remoteURL) || site.remoteSnapshotURL !== undefined || remoteFields.some(field => site[field] !== undefined)) {
    if (!present(site.remoteSnapshotURL) || site.remoteSnapshotURL !== site.remoteURL) errors.push('Load the hosted list from this URL or clear the URL to remove the list.');
    else if (remoteFields.some(field => !optionalList(site[field], field === 'remoteKeywords' ? keywordList : patternList)) ||
        !remoteFields.some(field => list(site[field]).length) ||
        remoteFields.reduce((count, field) => count + list(site[field]).length, 0) > MAX_REMOTE_ENTRIES) errors.push('Refresh the hosted list to replace its invalid snapshot.');
  }
  return errors;
}

// A hosted list is a separate, explicitly loaded resource. Relative URLs are
// resolved against the prototype only; cross-origin requests must use HTTPS.
export function remoteListURL(source, base = globalThis.location?.href) {
  if (!present(source) || /\s/.test(source)) return null;
  try {
    const url = new URL(source, base);
    if (url.username || url.password || url.hash) return null;
    if (url.protocol === 'https:' || url.protocol === 'http:' && base && url.origin === new URL(base).origin) return url;
  } catch { /* Invalid URL. */ }
  return null;
}

export const MAX_REMOTE_BYTES = 64 * 1024;
const MAX_REMOTE_ENTRIES = 2048;

/** Parse legacy list tokens (+exception, >referrer, ~keyword) as plain data. */
export function parseRemoteList(text) {
  if (new TextEncoder().encode(text).byteLength > MAX_REMOTE_BYTES) throw new Error('Hosted list exceeds 64 KiB.');
  const entries = Object.fromEntries(remoteFields.map(field => [field, new Set()]));
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    const content = line.trim().replace(/(^|\s)#.*$/, '').trim();
    if (!content) continue;
    for (const token of content.split(/\s+/)) {
      const field = ({'+': 'remoteExceptions', '>': 'remoteReferrers', '~': 'remoteKeywords'})[token[0]] || 'remotePatterns';
      const value = field === 'remotePatterns' ? token : token.slice(1);
      const valid = field === 'remoteKeywords' ? validKeyword(value) : parsePattern(value);
      if (!valid) throw new Error(`Invalid hosted list entry: ${token.slice(0, 80)}`);
      if (++count > MAX_REMOTE_ENTRIES) throw new Error('Hosted list exceeds 2,048 entries.');
      entries[field].add(value);
    }
  }
  if (!count) throw new Error('Hosted list contains no entries.');
  return Object.fromEntries(remoteFields.map(field => [field, [...entries[field]]]));
}

/** Fetch and validate the entire list before returning any replacement state. */
export async function loadRemoteList(source, {base, fetcher = globalThis.fetch, signal} = {}) {
  const url = remoteListURL(source, base);
  if (!url) throw new Error('Enter an HTTPS or same-origin URL for the hosted list.');
  const response = await fetcher(url.href, {mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal});
  if (response.status !== 200) throw new Error(`Hosted list request failed (${response.status}).`);
  if (Number(response.headers.get('Content-Length')) > MAX_REMOTE_BYTES) {
    await response.body?.cancel();
    throw new Error('Hosted list exceeds 64 KiB.');
  }
  if (!response.body) throw new Error('Hosted list contains no entries.');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', {fatal: true});
  let bytes = 0, text = '';
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_REMOTE_BYTES) throw new Error('Hosted list exceeds 64 KiB.');
      text += decoder.decode(value, {stream: true});
    }
    text += decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  const snapshot = parseRemoteList(text);
  return {remoteURL: source, remoteSnapshotURL: source, ...snapshot};
}
