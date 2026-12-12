const all = () => [0, 1, 2, 3, 4, 5, 6];
const window = (start = '00:00', end = '24:00') => ({ days: all(), start, end });
const common = (id, name, kind, members, enabled = true, schedule = [window()]) => ({ id, name, kind, members, enabled, schedule });
const budget = (id, name, members, amount, period, enabled = true) => ({ ...common(id, name, 'budget', members, enabled), amount, period, method: 'fixed', offset: 0, rollover: false });
const entry = (id, members, seconds, enabled = true, autoContinue = true) => ({ ...common(id, 'Entry delay', 'entry', members, enabled), seconds, autoStart: false, requireFocus: false, autoContinue });
const block = (id, name, members, end, enabled = true) => common(id, name, 'block', members, enabled, [window('00:00', end)]);

export function usageSeed(saved, dailyLeft) {
  const daily = saved.rules.find(rule => rule.id === 'yt-daily');
  return {'yt-short': {spent: 35}, 'yt-daily': {spent: Math.max(0, (daily?.amount ?? 180) - dailyLeft)}};
}

export function sampleConfig() {
  return {
    sites: [
      { id: 'youtube', name: 'YouTube', patterns: ['youtube.com', '*.youtube.com', 'youtu.be'], exceptions: [], basis: 'audio' },
      { id: 'reddit', name: 'Reddit', patterns: ['reddit.com', '*.reddit.com'], exceptions: [], basis: 'focused' },
      { id: 'discord', name: 'Discord', patterns: ['discord.com', 'discord.gg'], exceptions: [], basis: 'open' },
      { id: 'linkedin', name: 'LinkedIn', patterns: ['linkedin.com', '*.linkedin.com'], exceptions: [], basis: 'open' },
    ],
    rules: [
      budget('yt-short', 'Short-term limit', ['youtube'], 40, 120),
      budget('yt-daily', 'Daily limit', ['youtube'], 180, 1440),
      entry('yt-entry', ['youtube'], 60),
      { ...common('yt-repeat', 'Repeat interruption', 'repeat', ['youtube']), interval: 15, waitSeconds: null, autoStart: false, requireFocus: false, autoContinue: true },
      budget('reddit-short', 'Short-term limit', ['reddit'], 15, 30),
      entry('reddit-entry', ['reddit'], 45, true, false),
      block('dc-block', 'Morning block', ['discord'], '14:00'),
      budget('dc-daily', 'Daily limit', ['discord'], 80, 1440, false),
      entry('dc-entry', ['discord'], 45, false),
      budget('dc-hourly', 'Hourly limit', ['discord'], 30, 60, false),
      block('li-block', 'All-day block', ['linkedin'], '24:00'),
      { ...block('morning', 'Shared morning rule', ['youtube', 'reddit'], '12:00', false), shared: true },
      { ...budget('entertainment', 'Entertainment', ['youtube', 'reddit', 'discord'], 240, 1440), shared: true },
    ],
    protection: {
      enabled: true,
      windows: [window('10:00', '10:20'), window('12:00', '12:20')],
      surfaces: ['sites', 'groups', 'general', 'protection', 'about:addons', 'about:support', 'about:profiles', 'about:debugging'],
    },
  };
}
