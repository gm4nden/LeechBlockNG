// The editor and history use the same names for the same stored choices.
export const methods = {
  fixed: ['Reset at fixed times', 'On a 2-hour cycle starting at midnight, your allowance refills at noon, 2 PM, 4 PM, and so on, no matter when you start.'],
  rolling: ['Return minutes one by one', 'With a 2-hour window, minutes spent from 1:10–1:20 PM come back from 3:10–3:20 PM.'],
  anchored: ['Reset after first use', 'On a 2-hour cycle, first use at 1:10 PM gives you a full refill at 3:10 PM.'],
  regen: ['Earn time while away', 'For example, earn 1 minute for every 3 minutes away, until your allowance is full.'],
  scheduled: ['Add time on a schedule', 'For example, add 20 minutes at 10 AM and 30 at 4 PM. Unused minutes stay, up to your limit.'],
};

export const bases = {
  open: ['Page is open', 'Even a silent tab in the background uses time.'],
  focused: ['Page is focused', 'Only the tab you’re looking at uses time. It can be silent.'],
  audio: ['Audio is playing', 'Listening in the background uses time. Pausing playback stops the count.'],
  'focused-audio': ['Page is focused and playing audio', 'Both conditions must hold. Background audio and silent tabs don’t use time.'],
};

export const awayBases = {
  left: ['All matching tabs are closed or left', 'Switching to another tab isn’t enough. Close each matching tab or navigate it to another site.'],
  inactive: ['No matching tab is using time', 'Tabs can stay open. For a site that counts audio, pausing playback in every matching tab is enough. A wait or block alone doesn’t count as time away.'],
};

export const kinds = {
  budget: ['Time limit', 'Give the site an allowance, such as 40 minutes every 2 hours. When it runs out, access stops until time returns.'],
  entry: ['Entry delay', 'Wait before starting a visit. Finishing the wait doesn’t give you extra minutes.'],
  repeat: ['Repeat interruption', 'Pause after a set amount of counted use. For example, wait again after every 15 minutes of playback.'],
  block: ['Scheduled block', 'Keep the site unavailable during chosen hours, even if you have time left.'],
};
