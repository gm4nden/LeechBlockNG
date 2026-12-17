import test from 'node:test';
import assert from 'node:assert/strict';
import {migrateLegacy, parseImport, exportSettings, validateConfig} from '../website/migration.mjs';
import {classicDraft} from '../website/service.mjs';
import {createSyncTransfer} from '../website/sync.mjs';
import {createEngine} from '../prototype/simulation.mjs';
import {compileInstalledRules} from '../prototype/installed-rules.mjs';
import {matchesPage} from '../prototype/matching.mjs';
import {sampleConfig} from '../prototype/sample.mjs';
import {NOW, timerId, legacyFixture, profileFixture, asLegacyExport, asLegacyText} from './fixtures/website-legacy.mjs';

const bySet = (config, set) => config.rules.find(rule => rule.legacySet === set);
const ruleId = set => `legacy-rule-${timerId(set)}`;
const allDays = () => Array(7).fill(true);

function migration(options = profileFixture(), previous) {
  return migrateLegacy(options, {source:'profile',now:NOW,previous});
}

function optionsFor(n, sets, general = {}) {
  const options = {numSets:String(n),...general};
  sets.forEach((set,i) => {
    for (const [key,value] of Object.entries({days:allDays(),activeBlock:true,...set})) options[`${key}${i+1}`] = value;
  });
  return options;
}

function compileClassic(options, set) {
  const compiled = globalThis.LeechBlockLegacy.getRegExpSites(options[`sites${set}`], options.matchSubdomains);
  for (const key of ['block','allow','refer','keyword']) options[`${key}RE${set}`] = compiled[key];
}

test('fresh install is empty and unlocked, even when classic defaults have been initialized', () => {
  const first = migration({});
  assert.deepEqual(first.config.sites,[]);
  assert.deepEqual(first.config.rules,[]);
  assert.equal(first.config.protection.enabled,false);
  assert.deepEqual(first.legacySets,[]);
  assert.deepEqual(first.seeds,{});
  const classicDefaults = migration({numSets:'6'});
  assert.deepEqual(classicDefaults.config.sites,[]);
  assert.deepEqual(classicDefaults.config.rules,[]);
  assert.deepEqual(classicDefaults.legacySets,[]);
  assert.equal(classicDefaults.config.protection.enabled,false);
  assert.deepEqual(parseImport(exportSettings(first.config),{now:NOW}).config,first.config);
});

test('whitespace-only Classic names use numbered labels without changing the saved values or timer IDs', () => {
  const blank = ' \t ';
  const {config,notices} = migration(optionsFor(3,[
    {setName:blank,timerId:timerId(1),sites:'example.com',times:'0900-1700'},
    {setName:blank,timerId:timerId(2),sites:'advanced.example',times:'0900-1700',closeTab:true},
    {setName:blank}
  ]));
  const restored = parseImport(exportSettings(config),{now:NOW}).config;
  for (const cfg of [config,restored]) {
    validateConfig(cfg);
    for (const set of [1,2,3]) assert.equal(cfg.legacy.options[`setName${set}`],blank);
    const effective = compileInstalledRules(cfg);
    assert.deepEqual(effective.rules.map(({id,name})=>[id,name]),[
      [ruleId(1),'Block Set 1'],[ruleId(2),'Block Set 2']
    ]);
    const site = bySet(cfg,1).members[0], engine = createEngine(effective,{start:NOW});
    engine.apply({type:'open',site,url:'https://example.com/',focused:true});
    assert.equal(engine.snapshot()[site].state,'blocked');
  }
  assert.ok(notices.some(notice=>notice.startsWith('Block set 2 (Block Set 2):')));
});

test('only the previous editor’s decimal-zero allowance spelling is preserved in migrated archives', () => {
  const input=optionsFor(2,[
    {sites:'one.example',limitMins:'0.0',limitPeriod:'3600'},
    {sites:'two.example',limitMins:'0.00',limitPeriod:'3600',times:'0900-1700',conjMode:true},
  ]);
  const {config}=migration(input);
  assert.deepEqual(config.legacy.sets,[1,2]);
  const restored=parseImport(exportSettings(config),{now:NOW}).config;
  const effective=compileInstalledRules(restored);
  const openBoth=(start)=>{
    const engine=createEngine(effective,{start});
    for(const site of effective.sites.filter(site=>site.classicPolicy)) {
      engine.apply({type:'open',site:site.id,url:`https://${site.patterns[0]}/`,focused:true});
    }
    return effective.rules.map(rule=>engine.snapshot()[rule.members[0]].state);
  };
  assert.deepEqual(openBoth(NOW),['blocked','blocked']);
  assert.deepEqual(openBoth(new Date(2025,11,9,17).getTime()),['blocked','allowed']);
  const text=JSON.stringify(input);
  assert.throws(()=>parseImport(text,{now:NOW}),/Invalid value for limitMins1/);
  assert.throws(()=>parseImport(asLegacyText(input),{now:NOW}),/Invalid value for limitMins1/);
  const sync=parseImport(text,{now:NOW,classicSync:true});
  assert.deepEqual(sync.config,config);
  assert.deepEqual(sync.seeds,{});
  for(const limitMins1 of ['0','-0.0','00.0','0.0 ']) {
    assert.throws(()=>migration({...input,limitMins1}),/Invalid value for limitMins1/);
    assert.throws(()=>parseImport(JSON.stringify({...input,limitMins1}),{now:NOW,classicSync:true}),/Invalid value for limitMins1/);
  }
  assert.throws(()=>migration({...input,limitPeriod1:'0.0'}),/Invalid value for limitPeriod1/);
});

test('12 sets become four websites plus individually preserved restrictions and an incomplete Options set', () => {
  const {config,seeds,legacySets,notices} = migration();
  assert.equal(config.sites.length,4);
  assert.equal(config.rules.length,11);
  const youtube = config.sites.find(site => site.name === 'YouTube');
  const reddit = config.sites.find(site => site.name === 'Reddit');
  const discord = config.sites.find(site => site.name === 'Discord');
  const linkedin = config.sites.find(site => site.name === 'LinkedIn');
  assert.ok(youtube && reddit && discord && linkedin);
  assert.equal(youtube.basis,'audio');
  assert.deepEqual(bySet(config,1).members,[youtube.id]);
  assert.deepEqual(bySet(config,2).members,[youtube.id]);
  assert.deepEqual(bySet(config,3).members,[youtube.id]);
  assert.equal(bySet(config,1).seconds,60);
  assert.equal(bySet(config,1).requireFocus,false);
  assert.equal(bySet(config,1).autoStart,true);
  assert.equal(bySet(config,1).legacyEntry,true);
  assert.equal(bySet(config,2).amount,40);
  assert.equal(bySet(config,2).period,120);
  assert.equal(bySet(config,2).legacyPeriod,true);
  assert.equal(bySet(config,3).amount,180);
  assert.equal(bySet(config,4).seconds,45);
  assert.equal(bySet(config,4).autoContinue,false);
  assert.equal(bySet(config,4).requireFocus,true);
  assert.equal(bySet(config,5).period,30);
  assert.equal(reddit.basis,'focused');
  assert.equal(bySet(config,6).schedule[0].end,'14:00');
  for (const set of [7,8,9]) {
    assert.deepEqual(bySet(config,set).members,[discord.id]);
    assert.equal(bySet(config,set).enabled,false);
  }
  assert.equal(bySet(config,7).seconds,45);
  assert.equal(bySet(config,8).amount,30);
  assert.equal(bySet(config,9).amount,80);
  assert.deepEqual(bySet(config,10).members,[linkedin.id]);
  assert.equal(bySet(config,10).schedule[0].end,'24:00');
  assert.deepEqual(new Set(bySet(config,11).members),new Set([youtube.id,reddit.id]));
  assert.equal(bySet(config,11).shared,true);
  assert.equal(bySet(config,11).enabled,false);
  assert.equal(bySet(config,11).schedule[0].end,'12:00');
  assert.deepEqual(legacySets,[12]);
  assert.equal(config.protection.enabled,false);
  assert.ok(notices.some(notice => notice.includes('does not enable protection')));
  assert.deepEqual(config.legacy.order,Array.from({length:11},(_,i) => ruleId(i+1)));
  assert.deepEqual(bySet(config,2).timer,{id:timerId(2),visible:true,label:false,size:'2',anchor:'8',offsetX:'-17.5',offsetY:'-23',badge:false});
  assert.equal(seeds[ruleId(2)].spent,2103.5/60);
  assert.equal(seeds[ruleId(3)].spent,160);
  assert.equal(seeds[ruleId(9)].spent,100/60);
  assert.equal(seeds[ruleId(2)].legacyTimeData[1],6712.25);
  assert.equal(Object.hasOwn(config.legacy.options,'timedata2'),false);
});

test('retry is deterministic and options-only text/JSON supply no invented usage', () => {
  const input = profileFixture();
  const unchanged = structuredClone(input);
  const first = migration(input);
  assert.deepEqual(migration(input),first);
  assert.deepEqual(input,unchanged);
  // Current Classic exports are JSON or numbered CRLF text.
  const fromText = parseImport(asLegacyText(input),{previous:first.config,now:NOW});
  const fromJSON = parseImport(JSON.stringify(asLegacyExport(input)),{previous:first.config,now:NOW});
  for (const result of [fromText,fromJSON]) {
    assert.deepEqual(result.config,first.config);
    assert.deepEqual(result.seeds,{});
    assert.ok(result.notices.some(notice => notice.includes('Options-only')));
  }
  // Even a JSON file falsely containing runtime data is still an options file.
  const claimedUsage = asLegacyExport(input);
  claimedUsage.timedata2 = [0,0,0,1,0,0,0,0,0];
  assert.deepEqual(parseImport(JSON.stringify(claimedUsage),{now:NOW}).seeds,{});
});

test('Classic text and JSON decode multiline controls but preserve literal escapes in credentials and URLs', () => {
  const blockURL = 'https://redirect.example/?note=a%26b&link=%252F';
  const customMsg = 'First line with %0A.\nSecond line with 100%.';
  const password=String.raw`settings\npass`, perSite=String.raw`website\npass`, override=String.raw`override\npass`;
  const input = optionsFor(1,[{sites:'media.example',times:'0000-2400',blockURL,customMsg,passwordSetSpec:perSite}],
    {oa:'1',password,orp:override,customStyle:'p {\n  color: red;\n}'});
  for (const backup of [asLegacyText(input), JSON.stringify(asLegacyExport(input))]) {
    const result = parseImport(backup,{now:NOW,classicOnly:true});
    assert.deepEqual(result.legacySets,[1]);
    assert.equal(result.config.legacy.options.blockURL1,blockURL);
    assert.equal(result.config.legacy.options.customMsg1,customMsg);
    assert.equal(result.config.legacy.options.customStyle,input.customStyle);
    assert.equal(result.config.legacy.options.password,password);
    assert.equal(result.config.legacy.options.orp,override);
    assert.equal(result.config.legacy.options.passwordSetSpec1,perSite);
  }
});

test('manual Classic Sync exports restore multiline messages and CSS without decoding raw Sync escapes',async()=>{
  const password='literal\\ncredential', override='override\\ncredential', sitePassword='site\\ncredential';
  const message='First line.\nSecond line.', style='p {\n  color: red;\n}';
  const raw=optionsFor(1,[{sites:'media.example',times:'0000-2400',timerId:timerId(1),customMsg:message,passwordSetSpec:sitePassword}],
    {oa:'1',password,ora:'9',orp:override,customStyle:style});
  // Reproduce the released compileExportOptions(true) shape: every form
  // field is present, with no cached regexps or internal state fields.
  const options=migration(raw).config.legacy.options;
  const {PER_SET_OPTIONS,GENERAL_OPTIONS}=globalThis.LeechBlockLegacy;
  const form=Object.fromEntries([
    ...Object.keys(PER_SET_OPTIONS).map(key=>[key+1,options[key+1]]),
    ...Object.entries(GENERAL_OPTIONS).filter(([,definition])=>definition.id).map(([key])=>[key,options[key]]),
    ['sync',false],['autoExportSync',true],
  ]);
  const check=async(items,expectedMessage,expectedStyle)=>{
    const storage={async get(){return structuredClone(items);}};
    await createSyncTransfer(storage).read(1,(text,source)=>{
      assert.equal(source,'classic');
      const {config,seeds,legacySets}=parseImport(text,{now:NOW,classicSync:true});
      assert.deepEqual(seeds,{});
      assert.deepEqual(legacySets,[1]);
      for(const archive of [config.legacy.options,parseImport(exportSettings(config,{includePasswords:true}),{now:NOW}).config.legacy.options]) {
        assert.equal(archive.customMsg1,expectedMessage);
        assert.equal(archive.customStyle,expectedStyle);
        assert.equal(archive.password,password);
        assert.equal(archive.orp,override);
        assert.equal(archive.passwordSetSpec1,sitePassword);
      }
    });
  };
  await check(asLegacyExport(form),message,style);
  // An auto backup saves raw controls with compiler output and a live Sync
  // store can also carry counters. Literal CSS escapes must survive both.
  const literalMessage='First\\nSecond', literalStyle='p::after { content: "\\n"; }';
  const automatic={...form,simplified:true,customMsg1:literalMessage,customStyle:literalStyle};
  compileClassic(automatic,1);
  await check(automatic,literalMessage,literalStyle);
  await check({...automatic,sync:true,timedata1:[0,0,0,0,0,0,0,0,0]},literalMessage,literalStyle);
  await check({...raw,customMsg1:literalMessage,customStyle:literalStyle},literalMessage,literalStyle);
});

test('old files lacking timer UUIDs preserve identities across reorder and rename', () => {
  const input = legacyFixture({ids:false});
  const old = migration(input).config;
  const reordered = structuredClone(input);
  for (const key of Object.keys(input)) {
    const match = /^(\D+)(2|3)$/.exec(key);
    if (!match) continue;
    const other = `${match[1]}${match[2] === '2' ? 3 : 2}`;
    delete reordered[key];
    if (Object.hasOwn(input,other)) reordered[key] = input[other];
  }
  // Remove one-sided timer presentation keys and move those to their new set.
  for (const key of Object.keys(input)) {
    const match = /^(\D+)2$/.exec(key);
    if (match && !Object.hasOwn(input,`${match[1]}3`)) reordered[`${match[1]}3`] = input[key];
  }
  reordered.setName2 = 'Daily cap renamed';
  reordered.setName3 = 'Short cap renamed';
  const next = parseImport(asLegacyText(reordered),{previous:old,now:NOW}).config;
  assert.equal(bySet(next,2).id,bySet(old,3).id);
  assert.equal(bySet(next,3).id,bySet(old,2).id);
  assert.equal(bySet(next,2).timer.id,bySet(old,3).timer.id);
  assert.deepEqual(bySet(next,3).members,bySet(old,2).members);
  assert.equal(bySet(next,3).timer.offsetX,'-17.5');
  assert.equal(bySet(next,2).name,'Daily cap renamed');
  assert.equal(next.rules.length,old.rules.length);
});

test('otherwise identical pre-ID Advanced sets keep their identities across counting-mode reorders', () => {
  const fields = {sites:'limits.example',limitMins:'1',limitPeriod:'3600',closeTab:true};
  for (const [key,a,b] of [
    ['countAudio',false,true],['countFocus',false,true],['activeTabMode','1','2'],['countAllowed',false,true]
  ]) {
    const previous = migration(optionsFor(2,[
      {...fields,[key]:a,timerId:timerId(1)},{...fields,[key]:b,timerId:timerId(2)},
    ])).config;
    const backup = asLegacyText(optionsFor(2,[{...fields,[key]:b},{...fields,[key]:a}]));
    const {config} = parseImport(backup,{now:NOW,previous});
    const rules = compileInstalledRules(config).rules;
    assert.deepEqual(rules.map(rule=>[rule.timer.id,rule.classicPolicy[key]]),[
      [timerId(2),b],[timerId(1),a],
    ],key);
  }
});

test('versioned settings round trip without reactivating disabled rules or deleted converted slots', () => {
  const {config} = migration();
  const edited = structuredClone(config);
  bySet(edited,2).amount = 50;
  edited.rules = edited.rules.filter(rule => rule.legacySet !== 9);
  edited.rules.reverse();
  const imported = parseImport(exportSettings(edited),{previous:config,now:NOW});
  assert.equal(bySet(imported.config,2).amount,50);
  assert.equal(bySet(imported.config,7).enabled,false);
  assert.equal(bySet(imported.config,8).enabled,false);
  assert.equal(bySet(imported.config,9),undefined);
  assert.ok(imported.config.legacy.converted.includes(9));
  assert.deepEqual(imported.legacySets,[12]);
  assert.deepEqual(imported.config.rules.map(rule => rule.id),edited.rules.map(rule => rule.id));
  assert.deepEqual(imported.seeds,{});
  assert.equal(imported.config.protection.enabled,false);
});

test('legacy URL behavior agrees with the original compiler including prefixes, www, hash and exceptions', () => {
  const options = optionsFor(1,[{setName:'Pattern',sites:'media.example/path +media.example/path?public +media.example/path#!public',times:'0000-2400'}]);
  const {config} = migration(options);
  const site = config.sites[0];
  const urls = ['https://media.example/path','https://www.media.example/path/child','https://m.media.example/path','https://media.example/path?public',
    'https://media.example/path#!public','https://media.example/path#other','https://media.example/pathway','https://media.example.other/path'];
  const parsed = globalThis.LeechBlockLegacy.PARSE_URL;
  const compiled = globalThis.LeechBlockLegacy.getRegExpSites(options.sites1,false);
  const block = new RegExp(compiled.block,'i'), allow = new RegExp(compiled.allow,'i');
  for (const url of urls) {
    const parts = parsed.exec(url);
    const target = parts[1] + (parts[8] ?? '') + (parts[9]?.startsWith('#!') ? parts[9] : '');
    assert.equal(matchesPage(site,{url}),block.test(target) && !allow.test(target),url);
  }
  assert.equal(matchesPage(site,{url:'https://media.example/path?public'}),false);
  assert.equal(matchesPage(site,{url:'https://media.example/path#other'}),true);
  assert.equal(matchesPage({...site,matchSubdomains:true},{url:'https://m.media.example/path'}),true);
});

test('advanced behavior and explicit locks stay on original numbered engine; passive sites are discoverable', () => {
  const options = optionsFor(8,[
    {setName:'Protection',sites:'',times:'0000-1000',prevOpts:true,prevGenOpts:true,prevProfiles:true},
    {setName:'Filtered',sites:'filtered.example',times:'0000-2400',applyFilter:true,filterName:'custom',filterCustom:'brightness(10%)'},
    {setName:'Regex',sites:'regex.example',times:'0000-2400',regexpBlock:'^https?://regex\\.example/specific'},
    {setName:'Keywords',sites:'keyword.example ~example',times:'0000-2400',allowKeywords:true},
    {setName:'Referrer',sites:'ref.example >source.example',times:'0000-2400',allowRefers:true},
    {setName:'Passive',sites:'passive.example',limitMins:'15',limitPeriod:'1800',activeBlock:false},
    {setName:'Active lockdown',sites:'locked.example',times:'0000-2400'},
    {setName:'Simple offset rollover',sites:'budget.example',limitMins:'20',limitPeriod:'86400',limitOffset:'-1',rollover:true,countFocus:true,countAudio:true},
  ],{apt:'0000-1000'});
  const now = NOW / 1000;
  const start = globalThis.LeechBlockLegacy.getTimePeriodStart(now,'86400','-1');
  options.timedata7 = [now-100,50,0,0,now+3600,0,0,0,0];
  options.timedata8 = [now-10000,1234,start,450,0,300,750,start+86400,0];
  const {config,seeds,legacySets} = migration(options);
  assert.deepEqual(legacySets,[1,2,3,4,5,6,7]);
  assert.equal(config.rules.length,1);
  const rule = bySet(config,8);
  assert.equal(rule.offset,1380);
  assert.equal(rule.rollover,true);
  assert.equal(config.sites.find(site => rule.members.includes(site.id)).basis,'focused-audio');
  assert.equal(seeds[rule.id].carry,5);
  assert.equal(seeds[rule.id].spent,7.5);
  assert.equal(seeds[rule.id].balance,17.5);
  assert.equal(seeds[rule.id].trackedCarry,12.5);
  assert.equal(seeds[rule.id].rolloverEnd,(start+86400)*1000);
  assert.equal(config.legacy.options.apt,'0000-1000');
  assert.equal(config.legacy.options.prevOpts1,true);
  assert.equal(config.legacy.options.prevProfiles1,true);
  assert.equal(config.legacy.options.filterCustom2,'brightness(10%)');
  assert.equal(config.legacy.options.regexpBlock3,'^https?://regex\\.example/specific');
  assert.ok(config.sites.some(site => config.legacy.members[6]?.includes(site.id) && site.patterns.includes('passive.example')));
  assert.equal(config.legacy.members[3],undefined);
  assert.equal(config.protection.enabled,false);
  assert.deepEqual(parseImport(exportSettings(config),{now:NOW,previous:config}).legacySets,legacySets);
});

test('overlapping targets and differing basis are preserved conservatively', () => {
  const options = optionsFor(4,[
    {setName:'Website',sites:'example.com',limitMins:'10',limitPeriod:'1800',countFocus:false,countAudio:true},
    {setName:'Different basis',sites:'example.com',limitMins:'20',limitPeriod:'3600',countFocus:true,countAudio:true},
    {setName:'Narrower path',sites:'example.com/one',times:'0000-2400'},
    {setName:'Count permitted exceptions',sites:'other.example +other.example/allowed',limitMins:'15',limitPeriod:'3600',countAllowed:true},
  ]);
  const {config,legacySets} = migration(options);
  assert.deepEqual(bySet(config,1).members,bySet(config,2).members);
  assert.equal(bySet(config,2).basis,'focused-audio');
  assert.deepEqual(legacySets,[3,4]);
  assert.match(config.legacy.reasons[3],/Overlapping/);
  assert.equal(config.legacy.options.countAllowed4,true);
});

test('passwords require explicit export opt-in; omitted legacy secrets are preserved from the current identity', () => {
  const options = optionsFor(1,[{sites:'password.example',times:'0000-2400',blockURL:'password.html?$S&$U',passwordSetSpec:'synthetic-set-value'}],
    {oa:'1',password:'synthetic-options-value',ora:'9',orp:'synthetic-override-value',orcode:'synthetic-code-value'});
  const {config} = migration(options);
  const privateExport = exportSettings(config,{includePasswords:true});
  const safeExport = exportSettings(config);
  assert.doesNotMatch(safeExport,/synthetic-(?:set|options|override|code)-value/);
  assert.match(privateExport,/synthetic-set-value/);
  assert.match(privateExport,/synthetic-options-value/);
  assert.equal(parseImport(safeExport,{now:NOW,previous:config}).config.legacy.options.passwordSetSpec1,'synthetic-set-value');
  assert.equal(parseImport(safeExport,{now:NOW,previous:config}).config.legacy.options.password,'synthetic-options-value');
  assert.equal(parseImport(privateExport,{now:NOW}).config.legacy.options.orp,'synthetic-override-value');
  assert.deepEqual(parseImport(privateExport,{now:NOW}).seeds,{});
  assert.throws(() => parseImport(safeExport,{now:NOW}),/credential/);
  // A redacted historical snapshot can be validated without reviving a
  // deleted or retired password. Import candidates restore current secrets.
  assert.equal(validateConfig(JSON.parse(safeExport).config).legacy.options.passwordSetSpec1,undefined);
});

test('redacted access and override challenges cannot be imported over blank local defaults', () => {
  const sets = [{sites:'limits.example',times:'0000-2400',timerId:timerId(1)}];
  const previous = migration(optionsFor(1,sets)).config;
  for (const [mode,value,field] of [
    ['oa','1','password'],['ora','1','password'],['ora','9','orp'],['ora','8','orcode']
  ]) {
    const {config} = migration(optionsFor(1,sets,{[mode]:value,[field]:'source-credential'}));
    const safeExport = exportSettings(config);
    assert.throws(() => parseImport(safeExport,{now:NOW,previous}),/access credential/,`${mode}:${value}`);
    const destination = migration(optionsFor(1,sets,{[field]:'local-credential'})).config;
    const imported = parseImport(safeExport,{now:NOW,previous:destination}).config.legacy.options;
    assert.equal(imported[mode],value);
    assert.equal(imported[field],'local-credential');
  }
});

test('redacted password pages require the selected credential unless Close Tab or Apply Filter takes precedence', () => {
  const set = {sites:'limits.example',times:'0000-2400',timerId:timerId(1)};
  const previous = migration(optionsFor(1,[set])).config;
  for (const [mode,secret] of [['0','passwordSetSpec1'],['1','orp'],['2','password']]) {
    const options = optionsFor(1,[{...set,blockURL:'password.html?$S&$U',passwordRequire:mode}],{[secret]:'source-credential'});
    const backup = exportSettings(migration(options).config);
    assert.throws(() => parseImport(backup,{now:NOW,previous}),/Block set 1 requires a credential/);
    for (const [action,override] of [['close','closeTab1'],['filter','applyFilter1']]) {
      // The Advanced editor retains the previous Password Page URL and mode.
      const config = migration({...options,[override]:true}).config;
      const restored = parseImport(exportSettings(config),{now:NOW}).config;
      assert.equal(restored.legacy.options.blockURL1,options.blockURL1);
      assert.equal(restored.legacy.options.passwordRequire1,mode);
      assert.equal(compileInstalledRules(restored).sites.find(site=>site.classicPolicy).blockAction,action);
    }
  }
});

test('redacted Website rollback retains the allowance and identity after using a Classic Password Page', () => {
  const {config} = migration(optionsFor(1,[{sites:'limits.example',limitMins:'20',limitPeriod:'3600',timerId:timerId(1)}]));
  const saved = bySet(config,1);
  saved.amount = 15;
  const backup = exportSettings(config);
  const passwordSetSpec1 = 'local-credential';
  const {draft:passwordPage} = classicDraft(config,config.legacy.options,
    {...config.legacy.options,blockURL1:'password.html?$S&$U',passwordSetSpec1},compileClassic,NOW);
  assert.equal(bySet(passwordPage,1),undefined);
  const effective = compileInstalledRules(passwordPage);
  const classic = bySet(effective,1);
  assert.equal(classic.id,saved.id);
  assert.equal(classic.allowPassword,true);
  assert.equal(effective.sites.find(site=>site.id===classic.members[0]).blockAction,'password');

  const {config:restored} = parseImport(backup,{now:NOW,previous:passwordPage});
  assert.equal(restored.legacy.options.passwordSetSpec1,passwordSetSpec1);
  assert.deepEqual(bySet(restored,1),saved);
  assert.deepEqual(restored.sites,config.sites);

  const {draft,losses} = classicDraft(restored,restored.legacy.options,
    {...restored.legacy.options,setName1:'Renamed'},compileClassic,NOW);
  assert.deepEqual(losses,[]);
  assert.deepEqual(bySet(draft,1),{...saved,name:'Renamed'});
  assert.equal(draft.legacy.options.passwordSetSpec1,passwordSetSpec1);
});

test('new format preserves independent settings and all replenishment choices', () => {
  const config = sampleConfig();
  const short = config.rules.find(rule => rule.id === 'yt-short');
  Object.assign(short,{method:'rolling'});
  config.rules.push({...short,id:'another',method:'anchored',name:'First use'});
  config.rules.push({...short,id:'regen',method:'regen',earn:1,away:3,awayBasis:'left',name:'Earn'});
  config.rules.push({...short,id:'hybrid',method:'regen',earn:1,away:2,awayBasis:'inactive',minBreak:30,recoveryStart:'retroactive',name:'Earn after a break'});
  config.rules.push({...short,id:'delayed',method:'regen',earn:1,away:2,awayBasis:'left',minBreak:15,recoveryStart:'delayed',name:'Start earning later'});
  config.rules.push({...short,id:'reset',method:'break',awayBasis:'inactive',minBreak:80,name:'Full reset after a break'});
  config.rules.push({...short,id:'scheduled',method:'scheduled',grants:[{days:[1,2,3,4,5],time:'10:00',amount:20}],name:'Grant'});
  const next = parseImport(exportSettings(config),{now:NOW});
  assert.deepEqual(next.config,config);
  assert.deepEqual(next.seeds,{});
  assert.deepEqual(next.legacySets,[]);
});

test('website backups preserve repeat reset modes without copying a previous custom setting into an old file', () => {
  const config = sampleConfig();
  const repeat = settings => settings.rules.find(rule => rule.id === 'yt-repeat');
  const oldBackup = exportSettings(config);
  for (const seconds of [0, 86400]) {
    repeat(config).resetAfterSeconds = seconds;
    const imported = parseImport(exportSettings(config),{now:NOW});
    assert.equal(repeat(imported.config).resetAfterSeconds, seconds);
    const old = parseImport(oldBackup,{now:NOW,previous:imported.config});
    assert.equal(Object.hasOwn(repeat(old.config),'resetAfterSeconds'), false);
  }
  for (const value of [null, '', '0', 0.5]) {
    repeat(config).resetAfterSeconds = value;
    assert.throws(() => parseImport(exportSettings(config),{now:NOW}), /Minimum break/);
  }

  delete repeat(config).resetAfterSeconds;
  config.rules.find(rule => rule.id === 'yt-entry').resetAfterSeconds = 0;
  assert.throws(() => parseImport(exportSettings(config),{now:NOW}), /only applies to repeat interruptions/);
});

test('invalid files and forged legacy conversion metadata fail without mutating prior settings', () => {
  const config = migration().config;
  const old = structuredClone(config);
  const broken = [
    '', '{', '[]', '{}', '{"format":"leechblock-website-settings","version":999,"config":{}}',
    'unknown=1', 'numSets=12\ninvalid', 'numSets=1\ndisable1=maybe', 'numSets=1\ndays1=128',
    'numSets=1\ntimes1=2500-2700', 'numSets=1\nlimitMins1=bad', 'numSets=1\nregexpBlock1=[',
    `numSets=2\ntimerId1=${timerId(1)}\ntimerId2=${timerId(1)}`,
  ];
  for (const text of broken) assert.throws(() => parseImport(text,{now:NOW,previous:config}),undefined,text);
  const damaged = structuredClone(config);
  bySet(damaged,2).amount = -1;
  assert.throws(() => validateConfig(damaged));
  assert.throws(() => parseImport(exportSettings(damaged),{now:NOW,previous:config}));
  for (const id of ['__proto__','constructor','prototype']) {
    const candidate = sampleConfig();
    candidate.rules[0].id = id;
    assert.throws(() => validateConfig(candidate),/identity/);
    candidate.rules[0].id = 'yt-short';
    candidate.sites[0].id = id;
    assert.throws(() => validateConfig(candidate),/identity/);
  }
  const forged = structuredClone(config);
  forged.legacy.converted.push(12);
  forged.legacy.sets = [];
  assert.throws(() => parseImport(exportSettings(forged),{now:NOW,previous:config}),/conversion identity/);
  const untrustedList = structuredClone(config);
  untrustedList.legacy.sets = [];
  assert.deepEqual(parseImport(exportSettings(untrustedList),{now:NOW,previous:config}).legacySets,[12]);
  const badUsage = profileFixture(); badUsage.timedata2[3] = 'invalid';
  assert.throws(() => migration(badUsage),/usage data/);
  assert.deepEqual(config,old);
});

test('legacy AND and OR combinations preserve selected days and original offsets', () => {
  const input = optionsFor(3,[
    {setName:'Conjunction',sites:'and.example',times:'0900-1700',days:[false,true,true,true,true,true,false],limitMins:'20',limitPeriod:'7200',limitOffset:'1',conjMode:true},
    {setName:'Disjunction',sites:'or.example',times:'0900-1700',days:[false,true,true,true,true,true,false],limitMins:'30',limitPeriod:'7200',limitOffset:'1',conjMode:false},
    {setName:'Three-day anchor',sites:'long.example',limitMins:'120',limitPeriod:'259200'},
  ]);
  const {config,legacySets} = migration(input);
  assert.deepEqual(legacySets,[3]);
  assert.equal(bySet(config,1).combine,'and');
  assert.equal(bySet(config,2).combine,'or');
  for (const set of [1,2]) {
    assert.equal(bySet(config,set).offset,60);
    assert.deepEqual(bySet(config,set).schedule,[{days:[1,2,3,4,5],start:'09:00',end:'17:00'}]);
  }
});

test('a duplicate from an older file gets independent identity rather than reusing existing time', () => {
  const base = optionsFor(1,[{setName:'Original',sites:'media.example',limitMins:'10',limitPeriod:'1800'}]);
  const previous = migration(base).config;
  const duplicated = {...base,numSets:'2'};
  for (const [key,value] of Object.entries(base)) if (/1$/.test(key)) duplicated[key.replace(/1$/,'2')] = value;
  duplicated.setName2 = 'Copy';
  const {config,seeds} = parseImport(asLegacyText(duplicated),{previous,now:NOW});
  assert.equal(bySet(config,1).id,bySet(previous,1).id);
  assert.notEqual(bySet(config,2).id,bySet(config,1).id);
  assert.notEqual(bySet(config,2).timer.id,bySet(config,1).timer.id);
  assert.deepEqual(seeds,{});
});

test('a uniquely unnamed pre-ID set keeps its own usage even when it moves into a named duplicate slot', () => {
  const fields = {sites:'media.example',limitMins:'20',limitPeriod:'1800'};
  const previous = migration(optionsFor(2,[
    {...fields,setName:'Copy',timerId:timerId(1)},
    {...fields,timerId:timerId(2)},
  ])).config;
  const copy = bySet(previous,1), unnamed = bySet(previous,2);
  const engine = createEngine(previous,{start:NOW,seeds:{[copy.id]:{spent:12},[unnamed.id]:{spent:7}}});
  for (const name of [undefined,'']) {
    const input = optionsFor(1,[{...fields,...(name === undefined ? {} : {setName:name})}]);
    for (const backup of [asLegacyText(input),JSON.stringify(asLegacyExport(input))]) {
      const {config,seeds} = parseImport(backup,{previous,now:NOW});
      assert.deepEqual(seeds,{});
      assert.equal(bySet(config,1).id,unnamed.id);
      assert.equal(bySet(config,1).timer.id,unnamed.timer.id);
      assert.equal(engine.reconfigure(config).seeds()[unnamed.id].spent,7);
    }
  }
});

test('Classic saves retain spent identities for old backups resolved against actual local options', () => {
  const input = optionsFor(1,[{setName:'Media',sites:'media.example',limitMins:'10',limitPeriod:'1800',timerId:timerId(1)}]);
  const current = migration(input).config;
  const installed = {...current.legacy.options,timedata1:[NOW/1000-3600,600,NOW/1000-600,300,0,0,0,0,0]};
  const raw = {...input,setName1:'Renamed'};
  delete raw.timerId1;
  // The Classic picker resolves the same options-only input before the form
  // fills defaults. A raw save without ID must resolve it in the backend too.
  const picked = parseImport(asLegacyText(raw),{previous:{...current,legacy:{...current.legacy,options:installed}},now:NOW,classicOnly:true});
  for (const options of [picked.config.legacy.options,raw]) {
    const {draft,losses} = classicDraft(current,installed,options,compileClassic,NOW);
    assert.deepEqual(losses,[]);
    assert.equal(bySet(draft,1).id,ruleId(1));
    assert.equal(bySet(draft,1).name,'Renamed');
    assert.equal(bySet(draft,1).timer.id,installed.timerId1);
  }
});

test('effective Classic advance warnings fire before a migrated budget blocks', () => {
  const {config} = migration(optionsFor(1,[{sites:'media.example',limitMins:'2',limitPeriod:'1800'}],{warnSecs:'60',warnImmediate:true}));
  const site = config.sites[0].id;
  const engine = createEngine(config,{start:NOW});
  engine.apply({type:'open',site,url:'https://media.example/',focused:true});
  assert.equal(engine.snapshot()[site].warning,null);
  engine.apply({type:'advance',seconds:60});
  assert.equal(engine.snapshot()[site].warning?.seconds,60);
  engine.apply({type:'advance',seconds:60});
  assert.equal(engine.snapshot()[site].state,'blocked');
  assert.equal(engine.snapshot()[site].warning,null);
});

test('converted entry admissions are per tab and host, with explicit opener inheritance', () => {
  const {config} = migration();
  const [site] = bySet(config,1).members;
  let engine = createEngine(config,{start:NOW});
  const open = (tab, url, openerTab) => engine.apply({type:'open',site,tab,url,openerTab,audio:true});
  const tabs = () => Object.fromEntries(engine.snapshot()[site].tabs.map(tab=>[tab.id,tab.state]));
  open(1,'https://youtube.com/');
  engine.apply({type:'advance',seconds:60});
  open(2,'https://youtube.com/');
  open(3,'https://www.youtube.com:8443/',1);
  assert.deepEqual(tabs(),{1:'allowed',2:'waiting',3:'allowed'});
  engine.apply({type:'advance',seconds:10});
  assert.equal(engine.snapshot()[site].countedMinutes,1/6);
  engine = engine.reconfigure(config);
  assert.deepEqual(tabs(),{1:'allowed',2:'waiting',3:'allowed'});
  assert.equal(engine.snapshot()[site].tabs.find(tab=>tab.id===2).waitSeconds,50);
  engine.apply({type:'activity',site,tab:1,url:'https://youtu.be/video'});
  assert.equal(tabs()[1],'waiting');
  engine.apply({type:'activity',site,tab:3,url:'https://www.youtube.com/another'});
  assert.equal(tabs()[3],'allowed');
});

test('splitting Classic sets reserves the former domain for unchanged and native-only rules', () => {
  const {config} = migration(optionsFor(2,[
    {sites:'alpha.example',times:'0000-1200',timerId:timerId(1)},
    {sites:'alpha.example',limitMins:'20',limitPeriod:'3600',timerId:timerId(2)},
  ]));
  const [alpha] = bySet(config,1).members;
  config.rules.push({id:'native-alpha',name:'Native limit',kind:'budget',amount:10,period:60,method:'fixed',members:[alpha],enabled:true});
  const raw = {...config.legacy.options,sites1:'beta.example'};
  compileClassic(raw,1);
  const {draft} = classicDraft(config,config.legacy.options,raw,compileClassic,NOW);
  const [beta] = bySet(draft,1).members;
  assert.notEqual(beta,alpha);
  assert.deepEqual(bySet(draft,2).members,[alpha]);
  assert.deepEqual(draft.rules.find(rule=>rule.id==='native-alpha').members,[alpha]);
  assert.deepEqual(draft.sites.find(site=>site.id===alpha).patterns,['alpha.example']);
  assert.deepEqual(draft.sites.find(site=>site.id===beta).patterns,['beta.example']);
});

test('moving an edited website rule back to Classic carries representable values and previews losses', () => {
  const {config} = migration(optionsFor(1,[
    {setName:'Media budget',sites:'media.example',limitMins:'40',limitPeriod:'7200',timerId:timerId(1)},
  ]));
  const rule = bySet(config,1);
  rule.amount = 50;
  rule.schedule = [{days:[1,2,3,4,5],start:'09:00',end:'17:00'}];
  const raw = {...config.legacy.options,closeTab1:true};
  const result = classicDraft(config,config.legacy.options,raw,compileClassic,NOW);
  assert.deepEqual(result.losses,[]);
  assert.equal(bySet(result.draft,1),undefined);
  assert.deepEqual(result.draft.legacy.sets,[1]);
  assert.equal(result.draft.legacy.options.timerId1,timerId(1));
  assert.equal(result.draft.legacy.options.limitMins1,'50');
  assert.equal(result.draft.legacy.options.times1,'0900-1700');
  assert.deepEqual(result.draft.legacy.options.days1,[false,true,true,true,true,true,false]);
  assert.equal(result.draft.legacy.options.conjMode1,true);
  assert.equal(result.draft.legacy.options.closeTab1,true);
  rule.method = 'rolling';
  rule.legacyPeriod = false;
  const divergent = classicDraft(config,config.legacy.options,{...raw,limitMins1:'45'},compileClassic,NOW);
  assert.equal(divergent.draft.legacy.options.limitMins1,'45');
  assert.match(divergent.losses.join('\n'),/media budget.*replenishment method/i);
});
