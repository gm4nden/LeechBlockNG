import {simulate} from './simulation.mjs';
import {usageSeed} from './sample.mjs';

// The editor uses a matching sample tab and saved sample usage, never a Preview visit.
export function savedBlockingRuleIds(saved, clock) {
  const rules = saved.rules.filter(rule => rule.enabled && rule.lockWhileBlocked);
  const binding = new Set();
  if (!rules.length) return binding;
  const protectedIds = new Set(rules.map(rule => rule.id));
  const members = new Set(rules.flatMap(rule => rule.members));
  const week = 7 * 86400;
  const start = new Date(2026, 11, 6, 0, 0, ((clock % week) + week) % week).getTime(); // Sunday of the sample week
  for (const site of saved.sites) {
    if (!members.has(site.id)) continue;
    const result = simulate(saved, {start, seeds: site.id === 'youtube' ? usageSeed(saved, 20) : {},
      actions: [{type: 'open', site: site.id, private: site.privacy === 'private', focused: site.tabScope !== 'background', audio: true}]});
    for (const rule of result.sites[site.id].protectionBindings) if (protectedIds.has(rule.id)) binding.add(rule.id);
  }
  return binding;
}
