import { addDays, formatMinutes, wallMinutes, type TimeFormat } from './dates';

const dayMinutes = 1440;

// parseClockTime reads a typed time such as "13:00", "1pm", "1:30 PM",
// "0930" or "9" as minutes after midnight, or undefined when it is not one.
export function parseClockTime(text: string): number | undefined {
  const match = text.trim().toLowerCase().replace(/\./g, '')
    .match(/^(\d{1,2})(?:[:h]?(\d{2}))?\s*(am|pm|a|p)?$/);
  if (!match) return;
  let hours = Number(match[1]);
  const minutes = Number(match[2] ?? 0);
  const meridiem = match[3]?.[0];
  if (minutes > 59) return;
  if (meridiem) {
    if (hours < 1 || hours > 12) return;
    hours = (hours % 12) + (meridiem === 'p' ? 12 : 0);
  } else if (hours > 24 || (hours === 24 && minutes > 0)) {
    return;
  }
  return hours * 60 + minutes;
}

// durationLabel names a length the way the end-time suggestions show it.
export function durationLabel(minutes: number) {
  if (minutes < 60) return minutes + ' min';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
}

// The times offered under the start field: every half hour of the day.
export function startSuggestions(format: TimeFormat) {
  return Array.from({ length: 48 }, (_, index) => ({ value: formatMinutes(index * 30, format), label: '' }));
}

// The times offered under the end field: every 15 minutes for four hours
// after the start, each with its length ("12:15 PM · 1 hr").
export function endSuggestions(start: number, format: TimeFormat) {
  const options = [];
  for (let length = 15; length <= 240 && start + length <= dayMinutes; length += 15) {
    options.push({ value: formatMinutes((start + length) % dayMinutes, format), label: durationLabel(length) });
  }
  return options;
}

// wallTime is the editor API's wall-clock value for a time on a day. The end
// of the day is midnight on the next one.
export function wallTime(day: string, minutes: number) {
  if (minutes >= dayMinutes) return addDays(day, 1) + 'T00:00:00';
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  return `${day}T${hh}:${mm}:00`;
}

// nextWholeHourRange returns the next whole hour after `wallNow` (in the user's
// preferred calendar clock) with a 1-hour duration, crossing midnight cleanly.
export function nextWholeHourRange(wallNow: string): { start: string; end: string } {
  const day = wallNow.slice(0, 10);
  const next = Math.floor(wallMinutes(wallNow) / 60) * 60 + 60;
  const startDay = next >= dayMinutes ? addDays(day, 1) : day;
  const startMinutes = next % dayMinutes;
  return {
    start: wallTime(startDay, startMinutes),
    end: wallTime(startDay, startMinutes + 60),
  };
}
