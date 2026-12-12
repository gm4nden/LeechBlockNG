import test from 'node:test';
import assert from 'node:assert/strict';
import { sampleConfig } from '../prototype/sample.mjs';
import { validateRules } from '../prototype/editor.mjs';
import { makePasswordVerifier } from '../prototype/demo-credentials.mjs';

const get = (config, id) => config.rules.find(rule => rule.id === id);
const hasError = (config, pattern) => assert.ok(validateRules(config).some(message => pattern.test(message)), `Expected ${pattern}: ${validateRules(config).join('; ')}`);

test('synthetic settings are valid and edits are isolated between rules and fresh drafts', () => {
  const draft = sampleConfig();
  const before = sampleConfig();
  const short = get(draft, 'yt-short');
  short.amount = 50;
  short.schedule[0].days.splice(0, 1);
  get(draft, 'dc-daily').enabled = true;
  get(draft, 'entertainment').members.splice(0, 1);
  assert.deepEqual(validateRules(draft), []);
  assert.deepEqual(get(draft, 'yt-daily'), get(before, 'yt-daily'));
  assert.deepEqual(get(draft, 'yt-repeat'), get(before, 'yt-repeat'));
  assert.deepEqual(get(draft, 'dc-hourly'), get(before, 'dc-hourly'));
  assert.deepEqual(draft.protection, before.protection);
  assert.deepEqual(sampleConfig(), before);
});

test('invalid numeric drafts and incompatible period settings are rejected', () => {
  const config = sampleConfig();
  const rule = get(config, 'yt-short');
  for (const value of [null, 0, -1, .001, 2.555, Infinity, 129601, '2.5']) {
    rule.amount = value;
    hasError(config, /Allowance: enter/);
  }
  for (const value of [.01, 2.5, 119.99]) {
    rule.amount = value;
    assert.deepEqual(validateRules(config), []);
  }
  rule.amount = 130;
  hasError(config, /allowance cannot exceed the duration/);
  rule.amount = 40;
  rule.offset = null;
  hasError(config, /clock offset/i);
  rule.offset = 120;
  hasError(config, /clock offset/i);
  rule.offset = 119;
  assert.deepEqual(validateRules(config), []);
  rule.period = 129600;
  rule.amount = 129599.99;
  rule.offset = 129599;
  assert.deepEqual(validateRules(config), []);
  rule.amount = 129600.01;
  hasError(config, /allowance cannot exceed the duration/);
  rule.amount = 129600;
  rule.period = 129601;
  hasError(config, /Period: enter a whole number from 1 to 129600/);
  rule.period = 129600;
  rule.offset = 129600;
  hasError(config, /clock offset/i);
});

test('switching replenishment methods validates only the chosen method', () => {
  const config = sampleConfig();
  const rule = get(config, 'yt-short');
  Object.assign(rule, { method: 'rolling', offset: 120, period: 120, earn: null, grants: [] });
  assert.deepEqual(validateRules(config), []);
  rule.method = 'anchored';
  assert.deepEqual(validateRules(config), []);
  rule.method = 'regen';
  hasError(config, /Time earned/);
  Object.assign(rule, { earn: 1, away: 3, awayBasis: 'left' });
  assert.deepEqual(validateRules(config), []);
  rule.method = 'scheduled';
  hasError(config, /at least one scheduled grant/);
  rule.grants = [{ days: [1, 5], time: '24:00', amount: 20 }];
  hasError(config, /Grant 1: Enter a time/);
  rule.grants[0].time = '10:00';
  rule.grants.push({ days: [0, 1, 2, 3, 4, 5, 6], time: '16:00', amount: 30 });
  assert.deepEqual(validateRules(config), []);
});

test('overnight and overlapping schedules are legal; incomplete schedules are not', () => {
  const config = sampleConfig();
  const rule = get(config, 'yt-short');
  rule.schedule = [
    { days: [5], start: '22:00', end: '02:00' },
    { days: [6], start: '01:00', end: '03:00' },
    { days: [1, 2, 3, 4], start: '16:00', end: '24:00' },
  ];
  assert.deepEqual(validateRules(config), []);
  rule.schedule[1].days = [];
  hasError(config, /Interval 2: Select at least one weekday/);
  rule.schedule[1].days = [6];
  rule.schedule[1].start = '24:00';
  hasError(config, /Interval 2: Enter local times/);
  rule.schedule[1].start = rule.schedule[1].end;
  hasError(config, /Start and end must differ/);
  rule.schedule = [];
  hasError(config, /Add at least one schedule interval/);
});

test('linked re-entry waits can use disabled entry rules; removing the entry requires choosing an independent wait', () => {
  const config = sampleConfig();
  const repeat = get(config, 'yt-repeat');
  get(config, 'yt-entry').enabled = false;
  assert.deepEqual(validateRules(config), []);
  config.rules = config.rules.filter(rule => rule.id !== 'yt-entry');
  hasError(config, /linked re-entry wait needs a configured entry delay/);
  repeat.waitSeconds = 75;
  assert.deepEqual(validateRules(config), []);
});

test('shared scope cannot be empty, duplicate, or refer to a missing site; site patterns cannot be invalid', () => {
  const config = sampleConfig();
  const pool = get(config, 'entertainment');
  for (const members of [[], ['youtube', 'youtube'], ['unknown']]) {
    pool.members = members;
    hasError(config, /Entertainment: Select one or more distinct websites/);
  }
  pool.members = ['youtube'];
  assert.deepEqual(validateRules(config), []);
  const site = config.sites.find(site => site.id === 'youtube');
  site.patterns = [];
  hasError(config, /YouTube: Enter at least one domain/);
  site.patterns = ['https://*.youtube.com/watch*', 'youtu.be'];
  site.exceptions = ['not a URL'];
  hasError(config, /Each exception must be a domain/);
  site.exceptions = ['youtube.com/education/*'];
  assert.deepEqual(validateRules(config), []);
});

test('the OR combination alone permits budget-only schedules; explicit modes and rule flags must be valid', () => {
  const config = sampleConfig();
  const rule = get(config, 'yt-short');
  rule.schedule = [];
  for (const combine of ['scheduled', 'and']) {
    rule.combine = combine;
    hasError(config, /Add at least one schedule interval/);
  }
  rule.combine = 'or';
  Object.assign(rule, {allowOverride: true, allowPassword: false, lockWhileBlocked: true});
  assert.deepEqual(validateRules(config), []);
  rule.combine = 'xor';
  hasError(config, /active hours and the allowance combine/);
  rule.combine = 'or';
  Object.assign(rule, {allowOverride: 'yes', allowPassword: null, lockWhileBlocked: 1});
  hasError(config, /Temporary override: choose on or off/);
  hasError(config, /Password admission: choose on or off/);
  hasError(config, /Lock while blocking: choose on or off/);
});

test('optional site responses and context fields validate without exposing password data', async () => {
  const config = sampleConfig();
  const site = config.sites.find(site => site.id === 'youtube');
  Object.assign(site, {privacy: 'private', tabScope: 'background', blockAction: 'redirect', redirectUrl: 'https://example.com/', warningSeconds: 12});
  assert.deepEqual(validateRules(config), []);
  for (const url of ['javascript:alert(1)', '/blocked', 'https://']) {
    site.redirectUrl = url;
    hasError(config, /valid HTTP\(S\) redirect URL/);
  }
  site.redirectUrl = 'http://example.com/';
  Object.assign(site, {blockAction: 'filter', filter: 'grayscale', mute: true});
  assert.deepEqual(validateRules(config), []);
  Object.assign(site, {filter: 'unknown', mute: 1, warningSeconds: -5, privacy: 'other', tabScope: 'hidden'});
  hasError(config, /supported page filter/);
  hasError(config, /filtered pages are muted/);
  hasError(config, /Advance warning/);
  hasError(config, /browsing windows to restrict/);
  hasError(config, /which tabs to restrict/);
  Object.assign(site, {filter: 'fade', mute: false, warningSeconds: 0, privacy: 'normal', tabScope: 'active', blockAction: 'password'});
  hasError(config, /Set a password/);
  const password = 'sample-only-admission';
  site.blockPassword = password;
  hasError(config, /Set a password/);
  assert.ok(validateRules(config).every(error => !error.includes(password)));
  site.blockPassword = await makePasswordVerifier(password);
  assert.deepEqual(validateRules(config), []);
  site.blockAction = 'unexpected';
  hasError(config, /response when blocked/);
});

test('countdown offsets preserve legacy string encodings and reject incomplete or out-of-range input',()=>{
  const config=sampleConfig(), rule=get(config,'yt-short');
  rule.timer={id:'independent-countdown',visible:true,label:true,size:'2',anchor:'8',offsetX:'-2.5',offsetY:'2'};
  assert.deepEqual(validateRules(config),[]);
  for(const offset of ['', 'Infinity','1000000.1','-1000000.1','NaN',2]) {
    rule.timer.offsetX=offset;
    hasError(config,/Countdown timer offsets/);
  }
  rule.timer.offsetX='1e3';
  assert.deepEqual(validateRules(config),[]);
  rule.timer.anchor='9';
  hasError(config,/countdown timer presentation/);
});
