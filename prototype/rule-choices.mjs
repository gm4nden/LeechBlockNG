// The editor and history use the same names for the same stored choices.
export const methods = {
  fixed: ['Reset at fixed times', 'For example, reset every 2 hours from midnight, regardless of first use.'],
  rolling: ['Return minutes one by one', 'With a 2-hour window, minutes used from 1:10–1:20 PM return from 3:10–3:20 PM.'],
  anchored: ['Reset after first use', 'A 2-hour period starting at first use at 1:10 PM resets at 3:10 PM.'],
  regen: ['Earn time while away', 'For example, earn 1 minute per 3 minutes away, up to the allowance.'],
  break: ['Reset after an uninterrupted break', 'For example, reset after one 80-minute break, even if time remains.'],
  scheduled: ['Add time on a schedule', 'For example, add 20 minutes at 10 AM and 30 at 4 PM, up to the allowance.'],
};

export const bases = {
  open: ['Page is open', 'Silent tabs and background tabs count.'],
  focused: ['Page is focused', 'A focused tab counts even when silent.'],
  audio: ['Audio is playing', 'Background playback counts. Pausing stops the count.'],
  'focused-audio': ['Page is focused and playing audio', 'Background audio and silent tabs do not count.'],
};

export const awayBases = {
  left: ['All matching tabs are closed or left', 'Close each matching tab or navigate away. Switching tabs is not enough.'],
  inactive: ['No matching tab is using time', 'For audio-based rules, pausing playback in every matching tab is enough.'],
};

export const recoveryStarts = {
  retroactive: 'At the start of the break',
  delayed: 'After the minimum break',
};

export const kinds = {
  budget: ['Time limit', 'Block when the allowance runs out.'],
  entry: ['Entry delay', 'Wait before access. Waiting does not add time.'],
  repeat: ['Repeat interruption', 'Wait again after a set amount of counted use.'],
  block: ['Scheduled block', 'Block during scheduled hours, even if time remains.'],
};
