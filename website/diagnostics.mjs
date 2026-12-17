import {classicPageMatch, matchesPage} from '../prototype/matching.mjs';

function address(url) {
  if (typeof url === 'string') {
    const text = url.trim();
    if (/^(?:https?|file):\/\//i.test(text)) {
      try { return new URL(text).href; } catch { /* Report the same validation error without echoing the input. */ }
    }
  }
  throw Error('Enter a complete HTTP, HTTPS, or file URL.');
}

function websiteMatch(site, page) {
  const remote = site.remoteURL && site.remoteURL === site.remoteSnapshotURL;
  const hasKeywords = site.regexKeyword || site.keywords?.length || remote && site.remoteKeywords?.length;
  const hasReferrers = site.referrers?.length || remote && site.remoteReferrers?.length;
  const selector = hasKeywords ? {...site, regexKeyword: undefined, keywords: undefined, remoteKeywords: undefined} : site;
  const without = matchesPage(selector, page);
  const withReferrer = !hasReferrers ? without : site.referrerMode !== 'allow' &&
    (without || matchesPage({...selector, regexBlock: '.*'}, page));
  const referrer = without !== withReferrer ? site.referrerMode ?? 'block' : null;
  const keyword = hasKeywords && (without || withReferrer) ? {mode: site.keywordMode ?? 'block', scope: site.keywordScope ?? 'text'} : null;
  return {result: referrer || keyword ? 'conditional' : without ? 'match' : 'no-match', referrer, keyword};
}

function advancedMatch(site, page) {
  const policy = site.classicPolicy;
  const without = classicPageMatch(site, page, {ignoreKeywords: true, referrerMatch: false});
  const withReferrer = policy.referRE ? classicPageMatch(site, page, {ignoreKeywords: true, referrerMatch: true}) : without;
  const changesTarget = without.block !== withReferrer.block || without.countOnly !== withReferrer.countOnly;
  const referrer = changesTarget || without.count !== withReferrer.count ? policy.allowRefers ? 'allow' : 'block' : null;
  const keyword = (policy.regexpKeyword || policy.keywordRE) && (without.block || withReferrer.block)
    ? {mode: policy.allowKeywords ? 'allow' : 'block', scope: policy.titleOnly ? 'title' : 'text'} : null;
  return {result: changesTarget || keyword ? 'conditional' : without.block ? 'match' : without.countOnly ? 'count-only' : 'no-match', referrer, keyword};
}

/** Test only the saved selectors. Never read usage state or return the policy objects. */
export function diagnose(config, url) {
  const page = {url: address(url)};
  const sites = new Map(config.sites.map(site => [site.id, site]));
  const matches = new Map();
  const rows = [];
  for (const rule of config.rules) for (const id of rule.members) {
    const site = sites.get(id);
    if (rule.enabled && !matches.has(id)) matches.set(id, site.classicPolicy ? advancedMatch(site, page) : websiteMatch(site, page));
    rows.push({ruleName: rule.name, siteName: site.name, source: rule.classicPolicy ? 'advanced' : 'website', enabled: rule.enabled,
      privacy: site.privacy ?? 'any', tabScope: site.tabScope ?? 'any', ...(rule.enabled ? matches.get(id) : {})});
  }
  return {rows};
}
