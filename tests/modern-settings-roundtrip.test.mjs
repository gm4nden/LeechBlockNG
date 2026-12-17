import test from 'node:test';
import assert from 'node:assert/strict';
import {addAdvancedSet, setAdvancedOption, setGeneralOption} from '../prototype/general-options.mjs';
import {matchesPage} from '../prototype/matching.mjs';
import {compileInstalledRules, legacyRuleId} from '../prototype/installed-rules.mjs';
import {exportSettings, migrateLegacy, parseImport, validateConfig} from '../website/migration.mjs';
import {classicDraft} from '../website/service.mjs';
import {NOW, timerId} from './fixtures/website-legacy.mjs';

const website = (id, name, pattern) => ({id,name,patterns:[pattern],exceptions:[],basis:'focused'});
const restore = (config, previous) => parseImport(exportSettings(config,{includePasswords:true}),{now:NOW,previous}).config;

function profile(...domains) {
  const options = {numSets:String(domains.length)};
  domains.forEach((domain,i) => Object.assign(options,{
    [`sites${i+1}`]:domain,[`times${i+1}`]:'0900-1700',[`activeBlock${i+1}`]:true,[`timerId${i+1}`]:timerId(i+1),
  }));
  return migrateLegacy(options,{now:NOW}).config;
}

test('general-only settings and retained access round trip without adding Classic slots', () => {
  const {config} = migrateLegacy({}, {now:NOW});
  config.sites.push(website('reader','Reader','reading.example'));
  setGeneralOption(config,'contextMenu',false);
  setGeneralOption(config,'customStyle','body {\n  color: blue;\n}');
  setGeneralOption(config,'clockOffset','15');
  setGeneralOption(config,'oa','1');
  setGeneralOption(config,'password','test-settings-credential');
  validateConfig(config);

  const redacted = exportSettings(config);
  assert.doesNotMatch(redacted,/test-settings-credential/);
  assert.throws(() => parseImport(redacted,{now:NOW}),/credential/);
  for (const restored of [restore(config),parseImport(redacted,{previous:config,now:NOW}).config]) {
    assert.deepEqual(restored.legacy.options,config.legacy.options);
    assert.deepEqual(restored.legacy.sets,[]);
    assert.deepEqual(restored.legacy.converted,[]);
    assert.deepEqual(restored.sites,config.sites);
    assert.equal(restored.legacy.options.numSets,undefined);
  }
});

test('the subdomain default reaches website rules without overwriting explicit exceptions', () => {
  const {config} = migrateLegacy({}, {now:NOW});
  const reader = website('reader','Reader','reading.example');
  config.sites.push(reader,{...website('work','Work','work.example'),matchSubdomains:false});
  setGeneralOption(config,'matchSubdomains',true);
  const restored = restore(config);
  const [inherited,explicit] = compileInstalledRules(restored).sites;
  assert.equal(matchesPage(inherited,{url:'https://news.reading.example/'}),true);
  assert.equal(matchesPage(explicit,{url:'https://news.work.example/'}),false);
  assert.equal(restored.sites[0].matchSubdomains,undefined);
  setGeneralOption(restored,'matchSubdomains',false);
  assert.equal(matchesPage(compileInstalledRules(restored).sites[0],{url:'https://news.reading.example/'}),false);
});

test('the first Advanced restriction stays Advanced and associated after independent matcher edits and repeated imports', () => {
  const {config: fresh} = migrateLegacy({}, {now:NOW});
  const reader = website('reader','Reader','reading.example');
  const videos = website('videos','Videos','videos.example');
  fresh.sites.push(reader,videos);
  setGeneralOption(fresh,'timerBadge',false);
  const config = restore(fresh);

  const first = addAdvancedSet(config,config.sites[0],timerId(1));
  assert.equal(first,1);
  validateConfig(config);
  const edited = restore(config);
  assert.equal(edited.legacy.options.numSets,'1');
  assert.equal(edited.legacy.options.disable1,true);
  assert.deepEqual(edited.legacy.members,{1:['reader']});
  assert.deepEqual(edited.rules,[]);

  edited.sites[0].patterns = ['new-reading.example'];
  setAdvancedOption(edited,first,'sites','other.example');
  setAdvancedOption(edited,first,'regexpKeyword','quiet[ -]time');
  setAdvancedOption(edited,first,'disable',false);
  const second = addAdvancedSet(edited,edited.sites[1],timerId(2));
  assert.equal(second,2);
  validateConfig(edited);

  const reimported = restore(edited,config);
  for (const candidate of [reimported,restore(reimported)]) {
    assert.deepEqual(candidate.sites,edited.sites);
    assert.deepEqual(candidate.rules,[]);
    assert.deepEqual(candidate.legacy.sets,[1,2]);
    assert.deepEqual(candidate.legacy.converted,[]);
    assert.deepEqual(candidate.legacy.members,{1:['reader'],2:['videos']});
    assert.equal(candidate.legacy.options.numSets,'2');
    assert.equal(candidate.legacy.options.timerBadge,false);
    const installed = compileInstalledRules(candidate);
    const rule = installed.rules.find(rule => rule.id === legacyRuleId(timerId(1)));
    assert.equal(rule.enabled,true);
    assert.equal(rule.classicPolicy.sites,'other.example');
    assert.equal(rule.classicPolicy.regexpKeyword,'quiet[ -]time');
    assert.deepEqual(installed.sites.find(site => site.id === rule.members[0]).patterns,['other.example']);
  }
});

test('shared general edits round trip without demoting installed owners or reviving their converted tombstones', () => {
  const config = profile('news.example','cdn.news.example','deleted.example');
  assert.deepEqual(config.legacy.converted,[1,2,3]);
  config.rules = config.rules.filter(rule => rule.legacySet !== 3);
  const [site] = config.sites;
  site.warningSeconds = 0;
  setGeneralOption(config,'clockOffset','15');
  setGeneralOption(config,'useDocFocus',false);
  setGeneralOption(config,'matchSubdomains',true);
  validateConfig(config);

  const older = structuredClone(config);
  delete older.legacy.partition;
  for (const restored of [restore(config),restore(older)]) {
    assert.deepEqual(restored.sites,config.sites);
    assert.deepEqual(restored.rules,config.rules);
    assert.deepEqual(restored.legacy.converted,[1,2,3]);
    assert.deepEqual(restored.legacy.sets,[]);
    assert.deepEqual(restored.legacy.reasons,{});
    assert.deepEqual(restored.legacy.members,{});
    assert.equal(restored.legacy.options.clockOffset,'15');
    assert.deepEqual(compileInstalledRules(restored).rules.map(rule => rule.legacySet),[1,2]);
  }
});

test('an explicit association cannot claim a converted tombstone or a nonexistent website', () => {
  const config = profile('converted.example');
  const [site] = config.sites;
  config.rules = [];
  const set = addAdvancedSet(config,site,timerId(2));
  const restored = restore(config);
  assert.deepEqual(restored.legacy.sets,[set]);
  assert.deepEqual(restored.legacy.converted,[1]);
  assert.deepEqual(restored.legacy.members,{[set]:[site.id]});
  assert.deepEqual(restored.rules,[]);

  const claimedTombstone = structuredClone(config);
  claimedTombstone.legacy.owners[timerId(1)] = site.id;
  claimedTombstone.legacy.sets.unshift(1);
  claimedTombstone.legacy.members[1] = [site.id];
  assert.throws(() => restore(claimedTombstone),/invalid advanced website association/i);

  const missingWebsite = structuredClone(config);
  missingWebsite.legacy.owners[timerId(2)] = 'missing';
  missingWebsite.legacy.members[set] = ['missing'];
  assert.throws(() => restore(missingWebsite),/invalid advanced website association/i);
});

test('a Classic edit moves the Advanced slot by timer identity without losing its website', () => {
  const config = profile('reading.example','deleted.example');
  const [reader] = config.sites;
  config.rules = config.rules.filter(rule => rule.legacySet === 1);
  addAdvancedSet(config,reader,timerId(3));
  const previous = config.legacy.options;
  // Remove the native owner and move the explicitly linked Advanced slot
  // into its old position. The independent converted tombstone is untouched.
  const raw = {};
  for (const [key,value] of Object.entries(previous)) {
    if (key.endsWith('1')) continue;
    raw[key.replace(/3$/,'1')] = value;
  }
  raw.numSets = '2';
  raw.setName1 = 'Renamed in Classic';
  const compile = (options,set) => {
    const patterns = globalThis.LeechBlockLegacy.getRegExpSites(options[`sites${set}`],options.matchSubdomains);
    for (const [key,expression] of Object.entries(patterns)) options[`${key}RE${set}`] = expression;
  };
  const {draft,losses} = classicDraft(config,previous,raw,compile,NOW);
  assert.deepEqual(losses,[]);
  const restored = restore(draft);
  assert.ok(restored.sites.some(site => site.id === reader.id));
  assert.deepEqual(restored.rules,[]);
  assert.deepEqual(restored.legacy.sets,[1]);
  assert.deepEqual(restored.legacy.converted,[2]);
  assert.deepEqual(restored.legacy.members,{1:[reader.id]});
  assert.equal(restored.legacy.options.timerId1,timerId(3));
  assert.equal(restored.legacy.options.setName1,'Renamed in Classic');
});

test('old archived membership alone does not bind a Classic-only set to an unrelated website', () => {
  const {config} = migrateLegacy({numSets:'1',sites1:'protected.example',prevOpts1:true,timerId1:timerId(1)},{now:NOW});
  const [original] = config.sites;
  config.sites.push(website('unrelated','Unrelated','other.example'));
  delete config.legacy.partition;
  config.legacy.members[1] = ['unrelated'];
  const restored = restore(config);
  assert.deepEqual(restored.legacy.members,{1:[original.id]});
  assert.deepEqual(restored.legacy.sets,[1]);
  assert.deepEqual(restored.rules,[]);
});
