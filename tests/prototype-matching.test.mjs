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
  assert.ok(targetErrors(site({regexBlock: '['})).some(error => /Block regular expression/.test(error)));
  assert.ok(targetErrors(site({regexAllow: '('})).some(error => /Allow regular expression/.test(error)));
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
    assert.ok(targetErrors(site({patterns: [pattern]})).some(error => /Enter at least one domain/.test(error)));
  }
  assert.ok(targetErrors(site({exceptions: ['not a URL']})).some(error => /Each exception must be a domain/.test(error)));
  assert.ok(targetErrors(site({keywordMode: 'ignore'})).some(error => /matching keywords/.test(error)));
  assert.ok(targetErrors(site({remoteURL: 'https://lists.example/new.txt'})).some(error => /Load the hosted list/.test(error)));
  assert.ok(targetErrors(site({remoteURL: 'https://lists.example/new.txt', remoteSnapshotURL: 'https://lists.example/old.txt', remotePatterns: ['*']})).some(error => /Load the hosted list/.test(error)));
  assert.ok(targetErrors(site({remoteURL: 'https://lists.example/list.txt', remoteSnapshotURL: 'https://lists.example/list.txt', remotePatterns: ['not a listing']})).some(error => /cached hosted list is invalid/.test(error)));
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
