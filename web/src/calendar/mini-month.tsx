import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { addDays, addMonths, formatDate, monthDays, type WeekStart } from './dates';

const arrows: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

export function MiniMonth({ date, today, weekStart, onDate }: {
  date: string;
  today: string;
  weekStart: WeekStart;
  onDate: (date: string) => void;
}) {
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
    <div className="calendar-mini">
      <div className="calendar-mini-heading">
        <strong id="calendar-mini-heading" aria-live="polite">{title}</strong>
        <button type="button" className="icon-button" aria-label="Previous month in date picker"
          onClick={() => setBrowsing({ anchor: date, month: addMonths(first, -1) })}><ChevronLeft size={16} aria-hidden="true" /></button>
        <button type="button" className="icon-button" aria-label="Next month in date picker"
          onClick={() => setBrowsing({ anchor: date, month: addMonths(first, 1) })}><ChevronRight size={16} aria-hidden="true" /></button>
      </div>
      <table ref={grid} role="grid" aria-labelledby="calendar-mini-heading">
        <thead>
          <tr>{days.slice(0, 7).map((day) => <th scope="col" key={day} aria-label={formatDate(day, { weekday: 'long' })}>
            {formatDate(day, { weekday: 'narrow' })}
          </th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row) => <tr key={row[0]}>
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
          </tr>)}
        </tbody>
      </table>
    </div>
  );
}
