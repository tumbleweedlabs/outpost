/*
 * RelativeTime: a <time> that reads "Just now", "5 minutes ago", "3 hours ago",
 * "Yesterday", a weekday within the last week, or a short date ("Mar 4", with
 * the year when it is not this year). Times in the future read "In 5 minutes",
 * "Tomorrow" and so on. Hovering shows the exact date and time, and the
 * element carries it as `datetime`.
 *
 *   <RelativeTime value={message.received_at} />
 *   <RelativeTime value={new Date()} className="muted" />
 *
 * `format="day"` reads by calendar day instead, for lists of files: "Today,
 * 8:16 AM", "Yesterday", then the same short date.
 *
 *   <RelativeTime value={item.modified_at} format="day" />
 *
 * `midSentence` keeps the words in lower case after other text:
 * "Last used <RelativeTime value={…} midSentence />" reads "Last used just now".
 *
 * Every RelativeTime on the page shares one 30-second clock, so a long list
 * re-renders together and costs one timer. `formatRelativeTime(date, now)` is
 * the pure formatter, for text that is not shown as an element.
 */
import { useSyncExternalStore } from 'react';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function capitalizeFirst(text: string) {
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

/**
 * The relative label for `date` as seen at `now`, in the browser's locale
 * unless one is given. `midSentence` leaves "just now", "yesterday" and
 * "5 minutes ago" in lower case, for "Last used just now".
 */
export function formatRelativeTime(date: Date, now: Date, locale?: string, midSentence = false): string {
  const diff = date.getTime() - now.getTime();
  const distance = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const capitalize = midSentence ? (text: string) => text : capitalizeFirst;
  if (distance < minute) return diff <= 0 || distance < 30_000 ? capitalize('just now') : capitalize(rtf.format(1, 'minute'));
  if (distance < hour) return capitalize(rtf.format(Math.trunc(diff / minute), 'minute'));
  const days = Math.round((startOfDay(date) - startOfDay(now)) / day);
  if (days === 0) return capitalize(rtf.format(Math.trunc(diff / hour), 'hour'));
  if (Math.abs(days) === 1) return capitalize(rtf.format(days, 'day'));
  if (days < 0 && days > -7) return date.toLocaleDateString(locale, { weekday: 'long' });
  return shortDate(date, now, locale);
}

function shortDate(date: Date, now: Date, locale?: string) {
  return date.toLocaleDateString(locale, date.getFullYear() === now.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
}

/** The calendar-day label for `date` as seen at `now`: "Today, 8:16 AM", "Yesterday" or "Mar 4". */
export function formatDayTime(date: Date, now: Date, locale?: string): string {
  const days = Math.round((startOfDay(date) - startOfDay(now)) / day);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (days === 0) return capitalizeFirst(rtf.format(0, 'day')) + ', ' + date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  if (Math.abs(days) === 1) return capitalizeFirst(rtf.format(days, 'day'));
  return shortDate(date, now, locale);
}

/** The exact time, as shown in the tooltip: "Tuesday, March 4, 2026 at 14:05". */
export function formatExactTime(date: Date, locale?: string): string {
  return date.toLocaleString(locale, { dateStyle: 'full', timeStyle: 'short' });
}

let now = Date.now();
const listeners = new Set<() => void>();
let timer: number | undefined;

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === undefined) {
    now = Date.now();
    timer = window.setInterval(() => {
      now = Date.now();
      for (const notify of listeners) notify();
    }, 30_000);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
}

function useNow() {
  return useSyncExternalStore(subscribe, () => now);
}

export function RelativeTime({ value, className, format = 'relative', midSentence = false }: {
  value: string | number | Date; className?: string; format?: 'relative' | 'day'; midSentence?: boolean;
}) {
  const current = useNow();
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  // The clock ticks every 30 seconds; a time that is newer than the last tick
  // still reads "Just now" rather than "In 1 minute".
  const reference = new Date(Math.max(current, Math.min(Date.now(), date.getTime())));
  return (
    <time className={className} dateTime={date.toISOString()} title={formatExactTime(date)} data-testid="relative-time">
      {format === 'day' ? formatDayTime(date, reference) : formatRelativeTime(date, reference, undefined, midSentence)}
    </time>
  );
}
