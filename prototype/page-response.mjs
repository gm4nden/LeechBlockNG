import {cleanClassicURL} from './matching.mjs';

const canonical = url => { try { return new URL(url).href; } catch { return url; } };
const localPage = path => globalThis.browser?.runtime?.getURL((globalThis.browser.i18n?.getMessage('localePath') ?? '') + path) ?? path;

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

// Preview opens a fresh document. Firefox's manifest excludes lb-custom web
// paths (including the query, not the fragment) from the filter receiver.
// Other web/file documents still depend on the browser permitting injection.
export function filterUnavailableOnOpen(url) {
  if (!url) return false; // Synthetic page.
  try {
    const {protocol,pathname,search} = new URL(url);
    if (protocol === 'file:') return false;
    return !['http:', 'https:'].includes(protocol) || pathname.includes('lb-custom') || search.includes('lb-custom');
  } catch { return true; }
}

export function effectivePageResponse(response, url, policy) {
  if (response?.action === 'filter' && filterUnavailableOnOpen(url)) return {action:'block',filterUnavailable:true};
  if (response?.action !== 'redirect' && response?.action !== 'blank') return response;
  const redirectUrl = redirectDestination(response,url,policy);
  return !redirectUrl ? {action:'block'} : redirectUrl === response.redirectUrl ? response : {...response,redirectUrl};
}
