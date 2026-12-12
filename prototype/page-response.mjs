import {cleanClassicURL} from './matching.mjs';

const canonical = url => { try { return new URL(url).href; } catch { return url; } };
const localPage = path => globalThis.browser?.runtime?.getURL((globalThis.browser.i18n?.getMessage('localePath') ?? '') + path) ?? path;

// URL keys are canonical. visitedKeys can also include intermediate documents.
export function redirectCycle(chain, siteId, destination) {
  return Boolean(chain && (chain.sourceKey === destination || chain.redirectedBy.has(siteId) || chain.visitedKeys?.has(destination)));
}

// A null destination uses the ordinary gate, including for a self-redirect.
export function redirectDestination(response, url, policy, resolveLocal = localPage) {
  let target = response.redirectUrl ?? (response.action === 'blank' ? 'about:blank' : null);
  if (!target) return null;
  if (policy) {
    target = target.replace(/\$[KSU]/g, token => token === '$K' ? response.keyword ?? '' :
      token === '$S' ? String(policy.set) : cleanClassicURL(url));
    if (/^(?:(?:[\w-]+\/)?(?:blocked|delayed|password)\.html\?|javascript:)/i.test(target)) return null;
    if (!/^[\w-]+:/.test(target)) target = resolveLocal(target);
  }
  const destination = canonical(target);
  return /^file:/i.test(destination) || destination === canonical(url) ? null : target;
}

const webProtocol = protocol => protocol === 'http:' || protocol === 'https:';
const customBlockPath = ({pathname,search}) => pathname.includes('lb-custom') || search.includes('lb-custom');

// Firefox's custom receiver matches web paths including the query, not the fragment.
export function customBlockPage(url) {
  try {
    const address = new URL(url);
    return webProtocol(address.protocol) && customBlockPath(address);
  } catch { return false; }
}

// Preview opens a fresh document. Firefox excludes custom block pages from
// the filter receiver; other web/file pages still depend on injection.
export function filterUnavailableOnOpen(url) {
  if (!url) return false; // Synthetic page.
  try {
    const address = new URL(url);
    return address.protocol !== 'file:' && (!webProtocol(address.protocol) || customBlockPath(address));
  } catch { return true; }
}

export function effectivePageResponse(response, url, policy) {
  if (response?.action === 'filter' && filterUnavailableOnOpen(url)) return {action:'block',filterUnavailable:true};
  if (response?.action !== 'redirect' && response?.action !== 'blank') return response;
  const redirectUrl = redirectDestination(response,url,policy);
  return !redirectUrl ? {action:'block'} : redirectUrl === response.redirectUrl ? response : {...response,redirectUrl};
}
