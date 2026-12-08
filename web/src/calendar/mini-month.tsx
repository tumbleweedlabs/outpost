import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { IconButton } from '../components/ui/icon-button';
import { addDays, addMonths, formatDate, monthDays, type WeekStart } from './dates';
import './mini-month.css';

const arrows: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

/** ISO-8601 week number (1..53) for a civil YYYY-MM-DD date. */
export function isoWeekNumber(date: string): number {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const target = new Date(Date.UTC(year, month - 1, day));
  const isoDay = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - isoDay);
  const yearStart = Date.UTC(target.getUTCFullYear(), 0, 1);
  return Math.ceil(((target.getTime() - yearStart) / 86_400_000 + 1) / 7);
}

/**
 * Computes the browsing override that jumps the mini calendar straight back
 * to `today`'s month: clears browsing when `date` is already in today's month,
 * or pins browsing to `today` when `date` belongs to a different month.
 */
export function browsingForTodayMonth(date: string, today: string): { anchor: string; month: string } | undefined {
  return date.slice(0, 7) === today.slice(0, 7) ? undefined : { anchor: date, month: today };
}

export function MiniMonth({ date, today, weekStart, onDate, showWeekNumbers = false, showTodayButton = false }: {
  date: string;
  today: string;
  weekStart: WeekStart;
  onDate: (date: string) => void;
  showWeekNumbers?: boolean;
  showTodayButton?: boolean;
}) {
  const headingId = useId();
  const [browsing, setBrowsing] = useState<{ anchor: string; month: string }>();
  const [focused, setFocused] = useState<string>();
  const grid = useRef<HTMLTableElement>(null);
  const nextFocus = useRef<string>(undefined);
  const month = browsing?.anchor === date ? browsing.month : date;
  const days = monthDays(month, weekStart);
  const rows = Array.from({ length: Math.ceil(days.length / 7) }, (_, index) => days.slice(index * 7, index * 7 + 7));
  const title = formatDate(month, { month: 'long', year: 'numeric' });
  const first = month.slice(0, 8) + '01';
  const tabbable = focused && days.includes(focused) ? focused : days.includes(date) ? date : first;

  useLayoutEffect(() => {
    const day = nextFocus.current;
    if (!day) return;
    nextFocus.current = undefined;
    grid.current?.querySelector<HTMLButtonElement>(`[data-date="${day}"]`)?.focus();
  }, [month]);

  function navigateFocus(event: KeyboardEvent<HTMLButtonElement>, day: string) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key;
    const index = days.indexOf(day);
    let next: string | undefined;
    if (key === 'PageUp' || key === 'PageDown') {
      next = addMonths(day, (key === 'PageUp' ? -1 : 1) * (event.shiftKey ? 12 : 1));
    } else if (!event.shiftKey) {
      if (key === 'Home') next = days[index - index % 7];
      else if (key === 'End') next = days[index - index % 7 + 6];
      else if (arrows[key]) next = addDays(day, arrows[key]);
    }
    if (!next || next === day) return;
    // Keep focus navigation inside the picker. Selecting a date changes the view.
    event.stopPropagation();
    event.preventDefault();
    const cell = grid.current?.querySelector<HTMLButtonElement>(`[data-date="${next}"]`);
    if (cell) {
      cell.focus();
    } else {
      nextFocus.current = next;
      setBrowsing({ anchor: date, month: next });
      setFocused(next);
    }
  }

  return (
    <div className="calendar-mini" data-week-numbers={showWeekNumbers || undefined}>
      <div className="calendar-mini-heading">
        <strong id={headingId} aria-live="polite">{title}</strong>
        <div className="calendar-mini-nav">
          <IconButton icon={ChevronLeft} label="Previous month in date picker"
            onClick={() => setBrowsing({ anchor: date, month: addMonths(first, -1) })} />
          {showTodayButton && (
            <button
              type="button"
              className="calendar-mini-today"
              onClick={() => {
                setBrowsing(browsingForTodayMonth(date, today));
                setFocused(today);
              }}
            >
              Today
            </button>
          )}
          <IconButton icon={ChevronRight} label="Next month in date picker"
            onClick={() => setBrowsing({ anchor: date, month: addMonths(first, 1) })} />
        </div>
      </div>
      <table ref={grid} role="grid" aria-labelledby={headingId}>
        <thead>
          <tr>
            {showWeekNumbers && (
              <th scope="col" className="calendar-mini-week-head" aria-label="Week">W</th>
            )}
            {days.slice(0, 7).map((day) => <th scope="col" key={day} aria-label={formatDate(day, { weekday: 'long' })}>
              {formatDate(day, { weekday: 'narrow' })}
            </th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            // Index 3 is Wed (Sunday-start) or Thu (Monday-start): always in the row's Mon–Sat ISO week.
            const week = showWeekNumbers ? isoWeekNumber(row[3] ?? row[0]!) : undefined;
            return (
              <tr key={row[0]}>
                {showWeekNumbers && (
                  <th scope="row" className="calendar-mini-week" aria-label={`Week ${week}`}>
                    {week}
                  </th>
                )}
                {row.map((day) => (
                  <td key={day} aria-selected={date === day}>
                    <button type="button" className="calendar-date-button" data-date={day}
                      data-outside={day.slice(0, 7) !== first.slice(0, 7) || undefined}
                      aria-label={formatDate(day, { dateStyle: 'full' })} aria-current={day === today ? 'date' : undefined}
                      tabIndex={day === tabbable ? 0 : -1} onFocus={() => setFocused(day)}
                      onKeyDown={(event) => navigateFocus(event, day)} onClick={() => { setBrowsing(undefined); onDate(day); }}>
                      {Number(day.slice(-2))}
                    </button>
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
