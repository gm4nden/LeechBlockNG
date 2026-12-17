import test from 'node:test';
import assert from 'node:assert/strict';
import {targetErrors, matchesPage, parseRemoteList, remoteListURL, loadRemoteList, MAX_REMOTE_BYTES} from '../prototype/matching.mjs';

const site = fields => ({patterns: ['example.org'], exceptions: [], ...fields});
const matches = (target, url, page = {}) => matchesPage(target, {url, ...page});

test('ordinary domains match safely by hostname and respect schemes, ports and path globs', () => {
  const target = site({patterns: ['example.org', 'https://*.example.net:444/video/*/watch', 'example.com/news/**/page']});
  assert.deepEqual(targetErrors(target), []);
  assert.equal(matches(target, 'https://example.org/a'), true);
  assert.equal(matches(target, 'http://www.example.org/a'), true);
  assert.equal(matches(target, 'https://notexample.org/a'), false);
  assert.equal(matches(target, 'https://example.org.evil.test/a'), false);
  assert.equal(matches(target, 'https://example.org@evil.test/a'), false);
  assert.equal(matches(target, 'https://sub.example.org/a'), false);
  assert.equal(matches(target, 'https://a.b.example.net:444/VIDEO/123/watch?v=1'), true);
  assert.equal(matches(target, 'http://a.example.net:444/video/123/watch'), false);
  assert.equal(matches(target, 'https://a.example.net/video/123/watch'), false);
  assert.equal(matches(target, 'https://a.example.net:444/video/a/b/watch'), false);
  assert.equal(matches(target, 'https://example.com/news/a/b/page'), true);
});

test('subdomain matching expands literal hosts on label boundaries without weakening URL constraints', () => {
  const target = site({patterns: ['www.example.org', 'https://example.net:444/video/'], matchSubdomains: true});
  assert.deepEqual(targetErrors(target), []);
  assert.equal(matches(target, 'https://example.org'), true);
  assert.equal(matches(target, 'https://deep.sub.example.org'), true);
  assert.equal(matches(target, 'https://notexample.org'), false);
  assert.equal(matches(target, 'https://example.org.evil.test'), false);
  assert.equal(matches(target, 'https://sub.example.net:444/video/clip'), true);
  assert.equal(matches(target, 'http://sub.example.net:444/video/clip'), false);
  assert.equal(matches(target, 'https://sub.example.net/video/clip'), false);
  assert.equal(matches(target, 'https://sub.example.net:444/news/clip'), false);
  assert.equal(matches({...target, matchSubdomains: false}, 'https://sub.example.org'), false);
  assert.equal(matches({...target, matchSubdomains: false}, 'https://www.example.org'), true);
});

test('subdomain matching applies to exceptions and referrers from both local and hosted lists', () => {
  const remoteURL = 'https://lists.example/list.txt';
  const target = site({
    exceptions: ['learn.example.org'], referrers: ['publisher.example'],
    remoteURL, remoteSnapshotURL: remoteURL, remotePatterns: ['hosted.example'],
    remoteExceptions: ['learn.hosted.example'], remoteReferrers: ['source.example'],
  });
  const expanded = {...target, matchSubdomains: true};
  assert.equal(matches(expanded, 'https://news.hosted.example'), true);
  assert.equal(matches(target, 'https://news.hosted.example'), false);
  for (const host of ['learn.example.org', 'learn.hosted.example']) {
    const url = `https://course.${host}/`, page = {referrer: 'https://publisher.example'};
    assert.equal(matches(expanded, url, page), false);
    assert.equal(matches(target, url, page), true);
  }
  for (const host of ['publisher.example', 'source.example']) {
    const page = {referrer: `https://news.${host}/`};
    assert.equal(matches(expanded, 'https://unrelated.example', page), true);
    assert.equal(matches(target, 'https://unrelated.example', page), false);
    assert.equal(matches({...expanded, referrerMode: 'allow'}, 'https://example.org', page), false);
  }
});

test('subdomain matching does not broaden hostname wildcard patterns', () => {
  const target = site({patterns: ['my*.example.org', '*.example.net'], matchSubdomains: true});
  assert.equal(matches(target, 'https://www.mynews.example.org'), true);
  assert.equal(matches(target, 'https://deep.mynews.example.org'), false);
  assert.equal(matches(target, 'https://deep.sub.example.net'), true);
  assert.equal(matches(target, 'https://example.net'), false);
});

test('all-web catchall does not target non-web URLs and exceptions take precedence', () => {
  const target = site({patterns: ['*'], exceptions: ['*.example.org', 'example.com/learning/']});
  assert.deepEqual(targetErrors(target), []);
  assert.equal(matches(target, 'https://anything.example'), true);
  assert.equal(matches(target, 'http://anything.example'), true);
  assert.equal(matches(target, 'https://www.example.org/'), false);
  assert.equal(matches(target, 'https://example.com/learning/video'), false);
  assert.equal(matches(target, 'https://example.com/fun/video'), true);
  for (const url of ['about:addons', 'file:///test.html', 'chrome://extensions/', 'invalid']) assert.equal(matches(target, url), false);
});

test('custom block and allow regexes replace respective domain lists', () => {
  const target = site({regexBlock: '^https://[^/]+/watch(?:\\?|/|$)', regexAllow: 'topic=education'});
  assert.deepEqual(targetErrors(target), []);
  assert.equal(matches(target, 'https://video.example/WATCH?id=1'), true);
  assert.equal(matches(target, 'https://video.example/watch?topic=EDUCATION'), false);
  assert.equal(matches(target, 'https://example.org/news'), false);
  assert.deepEqual(targetErrors(site({patterns: [], regexBlock: '^https:'})), []);
  assert.ok(targetErrors(site({regexBlock: '['})).some(error => /valid block regular expression/.test(error)));
  assert.ok(targetErrors(site({regexAllow: '('})).some(error => /valid exception regular expression/.test(error)));
});

test('keywords apply whole-word, phrase and wildcard checks after URL selection', () => {
  const target = site({keywords: ['game*', 'social_media', '日本語']});
  assert.deepEqual(targetErrors(target), []);
  assert.equal(matches(target, 'https://example.org', {title: 'Latest GAMES'}), true);
  assert.equal(matches(target, 'https://example.org', {text: 'Play a video game online'}), true);
  assert.equal(matches(target, 'https://example.org', {text: 'A social\nmedia article'}), true);
  assert.equal(matches(target, 'https://example.org', {text: '日本語 について'}), true);
  assert.equal(matches(target, 'https://example.org', {text: 'An endgame'}), false);
  assert.equal(matches(target, 'https://unrelated.example', {title: 'Games'}), false);
  assert.equal(matches({...target, keywordScope: 'title'}, 'https://example.org', {text: 'Games'}), false);
  assert.equal(matches({...target, keywordScope: 'title'}, 'https://example.org', {title: 'Games'}), true);
  assert.equal(matches({...target, keywordMode: 'allow'}, 'https://example.org', {title: 'Games'}), false);
  assert.equal(matches({...target, keywordMode: 'allow'}, 'https://example.org'), true);
});

test('a Unicode keyword regex replaces both keyword lists and respects scope and allow mode', () => {
  const remoteURL = 'https://lists.example/list.txt';
  const target = site({
    regexKeyword: '(?:^|\\n)é\\p{Script=Greek}+', keywords: ['local marker'],
    remoteURL, remoteSnapshotURL: remoteURL, remoteKeywords: ['hosted marker'],
  });
  const url = 'https://example.org';
  assert.deepEqual(targetErrors(target), []);
  assert.equal(matches(target, url, {title: 'Éβ'}), true);
  assert.equal(matches(target, url, {title: 'Article', text: 'Éβ'}), true);
  assert.equal(matches(target, url, {title: 'local marker hosted marker'}), false);
  assert.equal(matches(target, 'https://unrelated.example', {title: 'Éβ'}), false);
  assert.equal(matches({...target, keywordScope: 'title'}, url, {text: 'Éβ'}), false);
  assert.equal(matches({...target, keywordMode: 'allow'}, url, {title: 'Éβ'}), false);
  assert.equal(matches({...target, keywordMode: 'allow'}, url, {title: 'local marker'}), true);
  assert.equal(matches({...target, regexKeyword: ''}, url, {title: 'local marker'}), true);
  assert.equal(matches({...target, regexKeyword: undefined}, url, {title: 'hosted marker'}), true);
});

test('a standalone keyword regex preserves significant spaces and can match empty text', () => {
  const url = 'https://example.org';
  const title = site({regexKeyword: ' ', keywordScope: 'title'});
  assert.equal(matches(title, url, {title: 'one word'}), true);
  assert.equal(matches(title, url, {title: 'oneword'}), false);
  assert.equal(matches({...title, regexKeyword: '^$'}, url), true);
  assert.equal(matches({...title, regexKeyword: '^$', keywordMode: 'allow'}, url), false);
});

test('keyword regex validation rejects Unicode syntax errors and non-string values', () => {
  for (const regexKeyword of ['[', '\\q', 42, null]) {
    assert.ok(targetErrors(site({regexKeyword})).some(error => /valid keyword regular expression/.test(error)));
  }
  const invalid = site({regexKeyword: '\\q', keywords: ['q']});
  assert.equal(matches(invalid, 'https://example.org', {title: 'q'}), false);
  assert.equal(matches({...invalid, keywordMode: 'allow'}, 'https://example.org', {title: 'other'}), false);
});

test('referrer block mode adds targets and allow mode exempts targets, without bypassing exceptions', () => {
  const target = site({referrers: ['source.example/path/'], exceptions: ['exempt.example']});
  const page = {referrer: 'https://source.example/path/entry'};
  assert.deepEqual(targetErrors(site({patterns: [], referrers: target.referrers})), []);
  assert.notEqual(targetErrors(site({patterns: [], referrers: target.referrers, referrerMode: 'allow'})).length, 0);
  assert.equal(matches(target, 'https://unrelated.example', page), true);
  assert.equal(matches(target, 'https://exempt.example', page), false);
  assert.equal(matches(target, 'https://unrelated.example'), false);
  assert.equal(matches({...target, referrerMode: 'allow'}, 'https://example.org', page), false);
  assert.equal(matches({...target, referrerMode: 'allow'}, 'https://example.org'), true);
  assert.equal(matches({...target, referrerMode: 'allow'}, 'https://unrelated.example', page), false);
  assert.equal(matches({...target, keywords: ['gaming']}, 'https://unrelated.example', page), false);
});

test('target validation also rejects malformed local match data and remote caches', () => {
  for (const pattern of ['not a URL', 'invalid', 'ftp://example.org', 'https://-example.org', 'example.org:65536']) {
    assert.ok(targetErrors(site({patterns: [pattern]})).some(error => /Provide a domain or HTTP\(S\) URL pattern/.test(error)));
  }
  assert.ok(targetErrors(site({exceptions: ['not a URL']})).some(error => /Use domains or HTTP\(S\) URL patterns for exceptions/.test(error)));
  assert.ok(targetErrors(site({keywordMode: 'ignore'})).some(error => /keyword match action/.test(error)));
  assert.ok(targetErrors(site({matchSubdomains: 'false'})).some(error => /subdomain matching option/.test(error)));
  assert.ok(targetErrors(site({remoteURL: 'https://lists.example/new.txt'})).some(error => /Load the hosted list/.test(error)));
  assert.ok(targetErrors(site({remoteURL: 'https://lists.example/new.txt', remoteSnapshotURL: 'https://lists.example/old.txt', remotePatterns: ['*']})).some(error => /Load the hosted list/.test(error)));
  assert.ok(targetErrors(site({remoteURL: 'https://lists.example/list.txt', remoteSnapshotURL: 'https://lists.example/list.txt', remotePatterns: ['not a listing']})).some(error => /Refresh the hosted list/.test(error)));
});

test('hosted list parses and validates all legacy token types before matching', () => {
  const snapshot = parseRemoteList('# list\n*.example.net +learn.example.net\n>source.example ~time_waster # more\n*.example.net\n');
  assert.deepEqual(snapshot, {remotePatterns: ['*.example.net'], remoteExceptions: ['learn.example.net'], remoteReferrers: ['source.example'], remoteKeywords: ['time_waster']});
  const remoteURL = 'https://lists.example/list.txt';
  const target = site({...snapshot, remoteURL, remoteSnapshotURL: remoteURL});
  const page = {text: 'A time waster'};
  assert.deepEqual(targetErrors(target), []);
  assert.equal(matches(target, 'https://video.example.net', page), true);
  assert.equal(matches(target, 'https://learn.example.net', page), false);
  assert.equal(matches(target, 'https://unrelated.example', {...page, referrer: 'https://source.example'}), true);
  assert.equal(matches(target, 'https://example.org', page), true);
  assert.equal(matches({...target, remoteURL: 'https://lists.example/other.txt'}, 'https://video.example.net', page), false);
  assert.throws(() => parseRemoteList('valid.example\n<invalid>'), /Invalid hosted list entry/);
  assert.throws(() => parseRemoteList('# empty'), /no entries/);
  assert.throws(() => parseRemoteList('example.org/' + 'x'.repeat(MAX_REMOTE_BYTES)), /exceeds 64 KiB/);
  assert.throws(() => parseRemoteList('example.org\n'.repeat(2049)), /2,048 entries/);
});

test('hosted list accepts relative/same-origin URLs or HTTPS without credentials', () => {
  const base = 'http://localhost:8080/prototype/index.html';
  assert.equal(remoteListURL('./example.txt', base).href, 'http://localhost:8080/prototype/example.txt');
  assert.equal(remoteListURL('http://localhost:8080/list.txt', base).href, 'http://localhost:8080/list.txt');
  assert.equal(remoteListURL('https://lists.example/list.txt', base).href, 'https://lists.example/list.txt');
  for (const source of ['http://other.example/list.txt', 'https://name:password@lists.example/list.txt', 'file:///list.txt', 'data:text/plain,test', 'https://lists.example/#fragment']) {
    assert.equal(remoteListURL(source, base), null);
  }
});

test('explicit hosted loads omit credentials/referrer and leave last good state intact after failed refresh', async () => {
  const remoteURL = 'https://lists.example/list.txt';
  let fetchCount = 0;
  const config = site(await loadRemoteList(remoteURL, {fetcher: async (url, options) => {
    fetchCount++;
    assert.equal(url, remoteURL);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.mode, 'cors');
    assert.equal(options.redirect, 'error');
    return new Response('hosted.example\n+allowed.example');
  }}));
  assert.equal(matches(config, 'https://hosted.example'), true);
  assert.equal(fetchCount, 1);
  await assert.rejects(async () => Object.assign(config, await loadRemoteList(remoteURL, {fetcher: async () => new Response('replacement.example\n<invalid>')})), /Invalid hosted list entry/);
  assert.equal(matches(config, 'https://hosted.example'), true);
  assert.equal(matches(config, 'https://replacement.example'), false);
  await assert.rejects(loadRemoteList(remoteURL, {fetcher: async () => new Response('not found', {status: 404})}), /404/);
  await assert.rejects(loadRemoteList(remoteURL, {fetcher: async () => new Response('x'.repeat(MAX_REMOTE_BYTES + 1))}), /exceeds 64 KiB/);
  await assert.rejects(loadRemoteList(remoteURL, {fetcher: async () => new Response(new Uint8Array([0xff]))}), /encoding/i);
});
