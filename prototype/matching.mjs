const patternParts = /^(?:(https?|\*):\/\/)?([a-z0-9*-]+(?:\.[a-z0-9*-]+)*)(?::(\d+))?([/?#].*)?$/i;
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const present = value => typeof value === 'string' && value.trim() !== '';
const list = value => Array.isArray(value) ? value : [];
const some = (local, remote, test) => list(local).some(test) || list(remote).some(test);
const hasEntries = (local, remote) => list(local).length > 0 || list(remote).length > 0;

// Production registers the classic URL compiler through its migration
// adapter. The isolated preview does not load the extension's classic files.
let legacyMatcher;
export function registerLegacyMatcher(matcher) { legacyMatcher = matcher; }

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

function matchesPattern(pattern, url) {
  if (!url) return false;
  const parts = parsePattern(pattern);
  if (!parts) return false;
  const {scheme, host, port, path} = parts;
  if (scheme && scheme !== '*' && url.protocol !== `${scheme}:`) return false;
  if (port && Number(port) !== Number(url.port || (url.protocol === 'https:' ? 443 : 80))) return false;
  // Unqualified domains include www by default, but not other subdomains.
  const hostname = url.hostname.toLowerCase();
  if (host !== '*') {
    if (host.includes('*')) {
      if (!new RegExp(`^(?:www\\.)?${globSource(host)}$`, 'i').test(hostname)) return false;
    } else if (hostname.replace(/^www\./, '') !== host.replace(/^www\./, '')) return false;
  }
  if (!path) return true;
  const target = url.pathname + url.search + url.hash;
  return path.includes('*') ? new RegExp(`^${globSource(path)}`, 'i').test(target) : target.toLowerCase().startsWith(path.toLowerCase());
}

function regex(text) {
  try { return new RegExp(text, 'i'); } catch { return null; }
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
  const legacy = site.legacyMatch === true;
  if (legacy && !legacyMatcher) throw Error('The legacy URL matcher has not been initialized.');
  const url = legacy ? legacyMatcher.url(site, page.url) : webURL(page.url);
  if (!url) return false;
  const remote = activeSnapshot(site);
  const blockRE = present(site.regexBlock) ? regex(site.regexBlock) : null;
  const allowRE = present(site.regexAllow) ? regex(site.regexAllow) : null;
  if (present(site.regexBlock) && !blockRE || present(site.regexAllow) && !allowRE) return false;

  // A custom regex replaces the generated regex for its respective list.
  const pageMatches = pattern => legacy ? legacyMatcher.pattern(site, pattern, url) : matchesPattern(pattern, url);
  const target = legacy ? url : url.href;
  if (allowRE ? allowRE.test(target) : some(site.exceptions, remote.remoteExceptions, pageMatches)) return false;
  const block = blockRE ? blockRE.test(target) : some(site.patterns, remote.remotePatterns, pageMatches);
  const referrer = legacy ? legacyMatcher.url(site, page.referrer) : webURL(page.referrer);
  const refer = referrer && some(site.referrers, remote.remoteReferrers, pattern =>
    legacy ? legacyMatcher.pattern(site, pattern, referrer) : matchesPattern(pattern, referrer));
  // Referrers can independently target a page, or exempt an otherwise targeted page.
  if (!(site.referrerMode === 'allow' ? block && !refer : block || refer)) return false;
  if (!hasEntries(site.keywords, remote.remoteKeywords)) return true;
  const text = (page.title || '') + (site.keywordScope === 'title' ? '' : `\n${page.text || ''}`);
  const keyword = some(site.keywords, remote.remoteKeywords, value => matchesKeyword(value, text));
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
  if (!patternList(site.patterns) || !positiveTarget) errors.push('Enter at least one domain or HTTP(S) URL pattern (one per line, no spaces), a block regex, or a blocking referrer.');
  if (!patternList(site.exceptions)) errors.push('Each exception must be a domain or HTTP(S) URL pattern (one per line, no spaces).');
  if (Array.isArray(site.patterns) && new Set(site.patterns).size !== site.patterns.length) errors.push('Remove duplicate match patterns.');
  for (const [field, name] of [['regexBlock', 'Block'], ['regexAllow', 'Allow']]) {
    if (site[field] !== undefined && (typeof site[field] !== 'string' || present(site[field]) && !regex(site[field]))) errors.push(`${name} regular expression is invalid.`);
  }
  if (!optionalList(site.keywords, keywordList)) errors.push('Enter one keyword or phrase per line, containing letters or numbers.');
  if (!allowedValue(site.keywordMode, ['block', 'allow'])) errors.push('Choose whether matching keywords block or allow pages.');
  if (!allowedValue(site.keywordScope, ['text', 'title'])) errors.push('Choose where to look for keywords.');
  if (!optionalList(site.referrers, patternList)) errors.push('Each referrer must be a domain or HTTP(S) URL pattern (one per line, no spaces).');
  if (!allowedValue(site.referrerMode, ['block', 'allow'])) errors.push('Choose whether matching referrers block or allow pages.');
  if (site.remoteURL !== undefined && site.remoteURL !== '' && !remoteListURL(site.remoteURL)) errors.push('Enter an HTTPS or same-origin URL for the hosted list.');
  if (present(site.remoteURL) || site.remoteSnapshotURL !== undefined || remoteFields.some(field => site[field] !== undefined)) {
    if (!present(site.remoteSnapshotURL) || site.remoteSnapshotURL !== site.remoteURL) errors.push('Load the hosted list from the selected URL, or clear its URL to remove it.');
    else if (remoteFields.some(field => !optionalList(site[field], field === 'remoteKeywords' ? keywordList : patternList)) ||
        !remoteFields.some(field => list(site[field]).length) ||
        remoteFields.reduce((count, field) => count + list(site[field]).length, 0) > MAX_REMOTE_ENTRIES) errors.push('The cached hosted list is invalid. Reload it.');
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
