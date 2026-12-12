import {usageSeed} from './sample.mjs';

// Visit data and actions live only in memory, independently for each selected
// website. Neither the draft nor configuration history references this map.
const scenarios = new Map();
export const exampleDate = '2026-12-07';
export const exampleTime = '13:00:00';

const pad = value => String(value).padStart(2,'0');
const timestampFields = timestamp => {
  const date = new Date(timestamp);
  return {date:`${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}`,
    time:`${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`};
};
export function useSnapshot(scenario, siteId, snapshot) {
  Object.assign(scenario,timestampFields(snapshot.capturedAt),{
    preset:'snapshot',capture:snapshot.capturedAt,seeds:structuredClone(snapshot.seeds),
    actions:[{type:'open',site:siteId,focused:true,audio:true}]
  });
}
export function detachSnapshot(scenario) {
  if(scenario.preset==='snapshot') {
    // A manually edited scenario is not a faithful live checkpoint. Keep
    // known consumption, but don't pretend exact historical timestamps apply.
    scenario.seeds=Object.fromEntries(Object.entries(scenario.seeds).map(([id,seed])=>[id,{spent:seed.spent}]));
  }
  scenario.preset='custom';
}
export function scenarioFor(siteId, saved, {live=false,snapshot}={}) {
  const key=`${live?'extension':'demo'}:${siteId}`;
  if (!scenarios.has(key)) {
    const scenario={
      date: live ? undefined : exampleDate, time: live ? undefined : exampleTime,
      preset: !live && siteId === 'youtube' ? 'twenty' : 'clean',
      seeds: !live && siteId === 'youtube' ? usageSeed(saved, 20) : {},
      actions: [{type: 'open', site: siteId, focused: true, audio: true}],
    };
    if(live) useSnapshot(scenario,siteId,snapshot);
    scenarios.set(key,scenario);
  }
  const scenario=scenarios.get(key);
  if(live && snapshot.capturedAt!==scenario.capture) useSnapshot(scenario,siteId,snapshot);
  return scenario;
}
