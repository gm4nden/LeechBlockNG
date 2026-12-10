import test from 'node:test';
import assert from 'node:assert/strict';
import {savedBlockingRuleIds} from '../prototype/editor-locks.mjs';
import {scenarioFor,detachSnapshot} from '../prototype/preview-scenario.mjs';
import {simulate} from '../prototype/simulation.mjs';

const monday = 86400;
const at = (hour, min = 0, sec = 0) => monday + hour * 3600 + min * 60 + sec;
const allDay = [{days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00'}];
const visit = id => ({id, name: id, basis: 'open', patterns: ['example.com'], exceptions: []});
const block = (id, site, fields = {}) => ({id, name: id, kind: 'block', enabled: true, members: [site], schedule: allDay, lockWhileBlocked: true, ...fields});
const check = (config, clock) => [...savedBlockingRuleIds(config, clock)];

test('protects a saved blocking schedule before any preview, including private/background scope', () => {
  const site = {...visit('baseline'), tabScope: 'background', privacy: 'private'};
  const config = {sites: [site], rules: [
    block('morning', site.id, {schedule: [{days: [1], start: '10:00', end: '11:00'}]}),
    block('unprotected', site.id, {lockWhileBlocked: false}),
  ]};
  assert.deepEqual(check(config, at(10, 5)), ['morning']);
  assert.deepEqual(check(config, at(11)), []);
});

test('exhausting a budget or granting an override in Preview cannot lock the editor', () => {
  const site = visit('measured-budget');
  const config = {sites: [site], rules: [block('minutes', site.id, {
    kind: 'budget', amount: 1, period: 120, method: 'fixed', offset: 0, rollover: false, allowOverride: true,
  })]};
  const scenario = scenarioFor(site.id, config);
  const state = () => simulate(config, {start: `${scenario.date}T${scenario.time}`, ...scenario}).sites[site.id].state;
  scenario.actions.push({type: 'advance', seconds: 120});
  assert.equal(state(), 'blocked');
  assert.deepEqual(check(config, at(13, 2)), []);
  scenario.actions.push({type: 'override', site: site.id, minutes: 30});
  assert.equal(state(), 'allowed');
  assert.deepEqual(check(config, at(13, 2)), []);
});

test('preview navigation, closing a tab and changing the start time cannot unlock a saved blocking rule', () => {
  const site = visit('scope-change');
  const config = {sites: [site], rules: [block('scope-change-block', site.id)]};
  const scenario = scenarioFor(site.id, config);
  scenario.time = '10:00:00';
  scenario.actions.push({type: 'open', site: site.id, url: 'https://unrelated.example/'});
  const result = simulate(config, {start: `${scenario.date}T${scenario.time}`, actions:scenario.actions});
  assert.equal(result.sites[site.id].state, 'allowed');
  assert.deepEqual(check(config, at(10, 5)), ['scope-change-block']);
  scenario.actions.push({type: 'close', site: site.id});
  assert.deepEqual(check(config, at(10, 5)), ['scope-change-block']);
});

test('password admission of a saved blocking rule does not make its settings editable', () => {
  const verifier = `pbkdf2-sha256:600000:${'0'.repeat(32)}:${'1'.repeat(64)}`;
  const site = {...visit('password-demo'), blockAction: 'password', blockPassword: verifier};
  const config = {sites: [site], rules: [block('password-rule', site.id, {allowPassword: true})]};
  const scenario = scenarioFor(site.id, config);
  scenario.actions.push({type: 'password', site: site.id, proofs: [verifier]});
  assert.deepEqual(check(config, at(13)), ['password-rule']);
});

test('extension preview starts at captured usage rather than demo balances and never mutates the captured history',()=>{
  const site=visit('youtube');
  const rule=block('cap',site.id,{kind:'budget',amount:40,period:120,method:'rolling'});
  const config={sites:[site],rules:[rule]};
  const capturedAt=new Date(2026,11,10,13,15,5).getTime();
  const snapshot={capturedAt,seeds:{cap:{spent:7,balance:33,history:[{start:capturedAt-7*60000,end:capturedAt}]}}};
  const scenario=scenarioFor(site.id,config,{live:true,snapshot});
  assert.equal(scenario.preset,'snapshot');
  assert.equal(scenario.date,'2026-12-10');
  assert.equal(scenario.time,'13:15:05');
  assert.equal(simulate(config,{start:capturedAt,seeds:scenario.seeds,actions:scenario.actions}).sites.youtube.budgets[0].balance,33);
  detachSnapshot(scenario);
  scenario.seeds.cap.spent=35;
  assert.equal(scenario.preset,'custom');
  assert.equal(scenario.seeds.cap.history,undefined);
  assert.equal(snapshot.seeds.cap.spent,7);
  assert.equal(snapshot.seeds.cap.history.length,1);
  const newer={capturedAt:capturedAt+60000,seeds:{cap:{spent:8,balance:32}}};
  const refreshed=scenarioFor(site.id,config,{live:true,snapshot:newer});
  assert.equal(refreshed.preset,'snapshot');
  assert.equal(refreshed.seeds.cap.spent,8);
  assert.equal(refreshed.time,'13:16:05');
});
