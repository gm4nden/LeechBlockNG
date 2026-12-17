import test from 'node:test';
import assert from 'node:assert/strict';
import {setGeneralOption} from '../prototype/general-options.mjs';
import {compileInstalledRules} from '../prototype/installed-rules.mjs';
import {createEngine} from '../prototype/simulation.mjs';
import {exportSettings,migrateLegacy,parseImport} from '../website/migration.mjs';

const blockTime = +new Date(2026, 11, 7, 14);
const days = [0, 1, 2, 3, 4, 5, 6];
const site = (id, warningSeconds) => ({id, name:id, patterns:[`${id}.example`], exceptions:[], basis:'open',
  ...(warningSeconds === undefined ? {} : {warningSeconds})});
const native = (...sites) => ({sites, rules:sites.map(({id})=>({id:`block-${id}`, name:id, members:[id], enabled:true,
  kind:'block', schedule:[{days, start:'14:00', end:'15:00'}]}))});

function openSites(config, secondsBeforeBlock) {
  const engine = createEngine(config,{start:blockTime-secondsBeforeBlock*1000});
  for (const {id,patterns} of config.sites) engine.apply({type:'open',site:id,url:`https://${patterns[0]}/`});
  return engine;
}

const warnings = (engine,config) => {
  const snapshot = engine.snapshot();
  return config.sites.map(({id})=>snapshot[id].warning?.seconds ?? null);
};

const durations = config => config.sites.map(({warningSeconds})=>warningSeconds);

test('sparse General settings warn for native websites without creating Classic block sets',()=>{
  const config = native(site('inherits'),site('disabled',0),site('custom',15));
  setGeneralOption(config,'warnSecs','45');
  setGeneralOption(config,'warnImmediate',true);
  assert.equal(config.legacy.options.numSets,undefined);

  const installed = compileInstalledRules(config);
  assert.equal(installed.classicGeneral.warnSecs,'45');
  assert.equal(installed.classicGeneral.warnImmediate,true);
  assert.deepEqual(durations(installed),[45,0,15]);
  assert.deepEqual(durations(config),[undefined,0,15]);

  for (const input of [config,installed]) {
    const engine = openSites(input,46);
    assert.deepEqual(warnings(engine,config),[null,null,null]);
    engine.advanceTo(blockTime-45_000);
    assert.deepEqual(warnings(engine,config),[45,null,null]);
    engine.advanceTo(blockTime-15_000);
    assert.deepEqual(warnings(engine,config),[15,null,15]);
    engine.advanceTo(blockTime);
    assert.deepEqual(warnings(engine,config),[null,null,null]);
    assert.equal(engine.snapshot().inherits.state,'blocked');
  }
});

test('a zero or blank General warning disables inheritance, not website-specific warnings',()=>{
  const config = native(site('inherits'),site('custom',30));
  for (const seconds of ['0','']) {
    setGeneralOption(config,'warnSecs',seconds);
    assert.deepEqual(warnings(openSites(config,25),config),[null,25]);
  }
});

test('profiles with no Classic archive or General setting retain their site-specific warnings',()=>{
  const config = native(site('unset'),site('custom',30));
  assert.equal(compileInstalledRules(config),config);
  assert.deepEqual(warnings(openSites(config,25),config),[null,25]);
});

test('newly converted Classic websites inherit current General defaults without saving copies',()=>{
  const raw = {numSets:'2',warnSecs:'45',warnImmediate:true};
  for (let set=1;set<=2;set++) Object.assign(raw,{
    [`sites${set}`]:`converted-${set}.example`, [`times${set}`]:'1400-1500',
    [`days${set}`]:days.map(()=>true), [`activeBlock${set}`]:true,
  });
  const {config} = migrateLegacy(raw,{now:blockTime-120_000});
  assert.deepEqual(config.legacy.converted,[1,2]);
  assert.ok(config.sites.every(site=>!Object.hasOwn(site,'warningSeconds')));
  assert.deepEqual(durations(compileInstalledRules(config)),[45,45]);
  assert.deepEqual(warnings(openSites(config,45),config),[45,45]);

  config.sites[1].warningSeconds = 45;
  const effective = compileInstalledRules(config,{...config.legacy.options,warnSecs:'90'});
  assert.deepEqual(durations(effective),[90,45]);
  assert.deepEqual(warnings(openSites(effective,60),config),[60,null]);

  setGeneralOption(config,'warnSecs','90');
  assert.deepEqual(warnings(openSites(config,60),config),[60,null]);
  assert.deepEqual(durations(config),[undefined,45]);

  // General values are not subject to the per-website maximum.
  setGeneralOption(config,'warnSecs','90000');
  const {config:restored} = parseImport(exportSettings(config),{now:blockTime-120_000});
  assert.deepEqual(restored.legacy.converted,[1,2]);
  assert.deepEqual(durations(restored),[undefined,45]);
  assert.deepEqual(warnings(openSites(restored,120),restored),[120,null]);
});
