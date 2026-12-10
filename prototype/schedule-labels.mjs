const presets = {daily: [0, 1, 2, 3, 4, 5, 6], weekdays: [1, 2, 3, 4, 5], weekends: [0, 6]};
const labels = {daily: 'Every day', weekdays: 'Weekdays', weekends: 'Weekends'};
const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const presetDays = preset => [...presets[preset]];
export const dayPreset = days => Object.keys(presets).find(key => days?.length === presets[key].length && presets[key].every(d => days.includes(d))) || 'custom';
export function dayLabel(days) {
  return labels[dayPreset(days)] || [1, 2, 3, 4, 5, 6, 0].filter(d => days?.includes(d)).map(d => names[d]).join(', ') || 'No days selected';
}
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
const fullClock = time => time.length === 5 ? `${time}:00` : time;
export function clockLabel(time) {
  if (time === '24:00') return 'Midnight';
  if (!timePattern.test(time)) return 'Choose a time';
  const [hours, minutes, seconds] = time.split(':');
  if (+minutes === 0 && !Number(seconds)) {
    if (+hours === 0) return 'Midnight';
    if (+hours === 12) return 'Noon';
  }
  return `${+hours % 12 || 12}:${minutes}${Number(seconds) ? ':' + seconds : ''} ${+hours < 12 ? 'AM' : 'PM'}`;
}
export function scheduleLabel(windows) {
  if (!windows?.length) return 'No hours set';
  const parts = [];
  for (const {days, start, end} of windows) {
    if (!days?.length || days.some(d => !Number.isInteger(d) || d < 0 || d > 6) || new Set(days).size !== days.length || !timePattern.test(start) || !(timePattern.test(end) || end === '24:00')) return 'Incomplete schedule';
    const from = fullClock(start), until = fullClock(end), on = dayLabel(days);
    if (from === until) return 'Incomplete schedule';
    const allDay = from === '00:00:00' && end === '24:00';
    parts.push(allDay ? (on === 'Every day' ? 'All day, every day' : `${on}, all day`) : `${on}, ${clockLabel(start)}–${clockLabel(end)}${until < from ? ' (next day)' : ''}`);
  }
  return parts.join(' · ');
}
