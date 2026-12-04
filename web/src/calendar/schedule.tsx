import { Link } from '@tanstack/react-router';
import { useLayoutEffect, useRef, type CSSProperties, type PointerEvent, type RefObject } from 'react';
import { Popover } from '../components/ui/popover';
import {
  addDays, compactTimeRange, eventCardTime, eventRange, eventDayLabel, eventTimeLabel, formatDate, formatMinutes, layoutDayStrips, layoutTimedEvents, wallMinutes,
  type CalendarEvent, type ScheduledEvent, type ScheduleItem, type TimeFormat,
} from './dates';
import type { GridCreateTime, GridTimeChange } from './event-timing';
import { useTimeGridDrag } from './time-grid-drag';

/** A new event on the grid: minutes after midnight on its day, and its calendar's colour. */
export type GridDraft = { day: string; start: number; end: number; allDay: boolean; summary: string; color?: string };

type ScheduleProps = {
  days: string[];
  events: ScheduleItem[];
  today: string;
  format: TimeFormat;
  busy: boolean;
  /** Opens an event; `edit` opens it straight into editing, as a double-click does. */
  onEvent: (event: CalendarEvent, options?: { edit?: boolean }) => void;
  /** The event last opened or created, shown highlighted: an event ID, or ID/recurrence ID for one occurrence. */
  selected?: string;
};

function occurrenceKey(item: ScheduleItem) {
  if ('contactID' in item) return item.contactID + '/' + item.firstDay;
  const { event } = item;
  return event.recurrence_id ? event.id + '/' + event.recurrence_id : event.id;
}

export function calendarColor(value: string): CSSProperties {
  return { '--calendar-color': value } as CSSProperties;
}

function EventButton({ item, format, busy, onEvent, selected, style, showTime = false, showRepeats = true, nested = false, short = false, onDrag }: {
  item: ScheduleItem;
  format: TimeFormat;
  busy: boolean;
  onEvent: ScheduleProps['onEvent'];
  selected?: string;
  style?: CSSProperties;
  showTime?: boolean;
  showRepeats?: boolean;
  nested?: boolean;
  /** Under 45 minutes on the time grid: one line, the title only. */
  short?: boolean;
  onDrag?: (event: PointerEvent<HTMLButtonElement>) => void;
}) {
  const name = item.event.summary || 'Untitled event';
  const time = eventTimeLabel(item, format);
  const sourceZone = item.event.start_zone || item.event.end_zone;
  const recurring = !('contactID' in item) && item.event.recurring;
  const readOnly = 'contactID' in item || item.calendar.read_only;
  const description = [item.calendar.name, eventDayLabel(item), time, sourceZone, recurring && 'Repeats', readOnly && 'Read only'].filter(Boolean).join(', ');
  const content = <><span className="calendar-event-title">{name}</span>
    {showTime && <span className="calendar-event-time">{eventCardTime(item, format)}</span>}
    {recurring && showRepeats && <span className="calendar-event-time">Repeats</span>}</>;
  const props = {
    className: 'calendar-event',
    'data-nested': nested || undefined,
    'data-short': short || undefined,
    'data-selected': !('contactID' in item) && (item.event.id === selected || occurrenceKey(item) === selected) || undefined,
    'data-occurrence': !('contactID' in item) && item.event.recurrence_id || undefined,
    style: { ...calendarColor(item.calendar.color), ...style },
    title: [name, description].join(' · '),
  };
  if ('contactID' in item) return (
    <Popover label={name} title={name} side="right" className="calendar-event-popover" testID="calendar-birthday-popover"
      trigger={<button {...props} type="button" disabled={busy} aria-label={name} aria-description={description}>{content}</button>}>
      <p className="calendar-event-when"><span>{eventRange(item.firstDay, addDays(item.lastDay, 1), format).day}</span></p>
      <p className="calendar-event-line">
        <span className="calendar-swatch" style={calendarColor(item.calendar.color)} aria-hidden="true" />
        <span>{item.calendar.name} · Read only</span>
      </p>
      <div className="calendar-event-actions">
        <Link className="primary-button" to="/contacts" search={{ contact: item.contactID }}>View contact</Link>
      </div>
    </Popover>
  );
  return <button {...props} type="button" disabled={busy} aria-label={name} aria-description={description}
    data-draggable={!!onDrag || undefined} onPointerDown={onDrag}
    onClick={() => onEvent(item.event)}
    onDoubleClick={readOnly ? undefined : () => onEvent(item.event, { edit: true })}>{content}
    {onDrag && <span className="calendar-resize-handle" aria-hidden="true" />}
  </button>;
}

// "9 AM" on a 12-hour clock, "09:00" on a 24-hour one.
function hourLabel(hour: number, format: TimeFormat) {
  return format === '12h' ? compactTimeRange(hour * 60, hour * 60, format) : formatMinutes(hour * 60, format);
}

// The grid opens an hour before now, kept between 7 AM and 6 PM.
function openingHour(now: string) {
  return Math.min(18, Math.max(7, Math.floor(wallMinutes(now) / 60) - 1));
}

export function TimeGrid({ days, events, today, format, busy, onEvent, selected, now, scroll, onDay, canCreate, onCreate, onChange, draft }: ScheduleProps & {
  now: string;
  /** Where the grid was scrolled, kept by the page so paging keeps the visible hours. */
  scroll: RefObject<number | undefined>;
  onDay: (date: string) => void;
  canCreate: boolean;
  onCreate: (timing: GridCreateTime) => void;
  /** A new event being placed, before it is saved. */
  draft?: GridDraft;
  onChange: (item: ScheduledEvent, change: GridTimeChange) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const dayCount = days.length;
  // Scrolling an event or a focused card into view keeps it clear of the sticky day headings.
  useLayoutEffect(() => {
    const target = header.current;
    if (!target || !scroller.current) return;
    const observer = new ResizeObserver(() => {
      scroller.current?.style.setProperty('scroll-padding-block-start', target.offsetHeight + 'px');
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!scroller.current || !grid.current) return;
    scroller.current.scrollTop = scroll.current ?? grid.current.offsetHeight * openingHour(now) / 24;
    // Only the first layout picks the opening hour; later ones keep the user's place.
  }, []);

  const strips = layoutDayStrips(events, days);
  const { handlers, start: startDrag, preview } = useTimeGridDrag({ enabled: !busy, canCreate, onCreate, onChange });
  function handleFor(item: ScheduleItem) {
    if ('contactID' in item || item.calendar.read_only || item.event.start_zone || item.event.end_zone ||
      (item.event.recurring && !item.event.recurrence_id)) return;
    return (event: PointerEvent<HTMLButtonElement>) => {
      const resize = event.target instanceof Element && event.target.closest('.calendar-resize-handle');
      startDrag(event, { kind: resize ? 'resize' : 'move', item });
    };
  }
  return (
    <div className="calendar-time-scroll" ref={scroller} style={{ '--day-count': dayCount } as CSSProperties}
      onScroll={(event) => { scroll.current = event.currentTarget.scrollTop; }}>
      <div className="calendar-time-header" ref={header}>
        <div className="calendar-grid-tracks calendar-day-headings">
          {days.map((day, index) => <button key={day} type="button" style={{ gridColumn: index + 2 }}
            aria-label={formatDate(day, { dateStyle: 'full' })} aria-current={day === today ? 'date' : undefined}
            onClick={() => onDay(day)}>
            <span className="calendar-day-weekday">{formatDate(day, { weekday: 'short' })}</span>
            <span className="calendar-day-number">{formatDate(day, { day: 'numeric' })}</span>
          </button>)}
        </div>
        <section className="calendar-grid-tracks calendar-day-strips" aria-label="All-day and multi-day events">
          <span className="calendar-hour-label" style={{ gridArea: '1 / 1' }}>All day</span>
          {strips.map(({ item, row, start, end }) => <EventButton key={occurrenceKey(item)} {...{ item, format, busy, onEvent, selected }}
            style={{ gridColumn: `${start + 2} / ${end + 3}`, gridRow: row + 1 }} />)}
          {draft?.allDay && days.includes(draft.day) && <div className="calendar-draft" style={{
            ...calendarColor(draft.color ?? 'var(--accent)'),
            gridColumn: days.indexOf(draft.day) + 2, gridRow: Math.max(0, ...strips.map(({ row }) => row)) + 2,
          }}><span className="calendar-event-title">{draft.summary || 'New event'}</span></div>}
        </section>
      </div>
      <section className="calendar-grid-tracks calendar-timed" aria-label="Timed events" ref={grid} {...handlers}>
        <div aria-hidden="true" className="calendar-hours">
          {Array.from({ length: 24 }, (_, hour) => <div key={hour} className="calendar-hour-label">{hourLabel(hour, format)}</div>)}
        </div>
        {days.map((day) => {
          const blocks = layoutTimedEvents(events.filter((item) => item.firstDay === day && item.lastDay === day && !item.allDay));
          return (
            <div key={day} className="calendar-time-column" role="group" aria-label={formatDate(day, { dateStyle: 'full' })}
              data-calendar-day={day} data-can-create={canCreate && !busy || undefined} data-today={day === today || undefined}
              onPointerDown={(event) => {
                if (canCreate && event.target === event.currentTarget) startDrag(event, { kind: 'create' });
              }}>
              {blocks.map(({ item, start, end, column, columns, indent }) => <EventButton key={occurrenceKey(item)}
                {...{ item, format, busy, onEvent, selected }} onDrag={handleFor(item)} showTime={end - start >= 45}
                short={end - start < 45} showRepeats={end - start >= 75} style={{
                  '--indent': indent,
                  insetBlockStart: `${start / 14.4}%`,
                  blockSize: `${(end - start) / 14.4}%`,
                  insetInlineStart: `calc(var(--indent) * 0.75rem + (100% - var(--indent) * 0.75rem) * ${column / columns} + 2px)`,
                  inlineSize: `calc((100% - var(--indent) * 0.75rem) / ${columns} - 4px)`,
                  zIndex: indent || undefined,
                } as CSSProperties} nested={indent > 0} />)}
              {draft && !draft.allDay && draft.day === day && <div className="calendar-draft" style={{
                ...calendarColor(draft.color ?? 'var(--accent)'),
                insetBlockStart: `${draft.start / 14.4}%`,
                blockSize: `${(draft.end - draft.start) / 14.4}%`,
              }}>
                <span className="calendar-event-title">{draft.summary || 'New event'}</span>
                <span className="calendar-event-time">{formatMinutes(draft.start, format)} – {formatMinutes(draft.end % 1440, format)}</span>
              </div>}
              {preview?.day === day && <div className="calendar-drag-preview" aria-hidden="true" style={{
                ...(preview.color ? calendarColor(preview.color) : {}),
                insetBlockStart: `${preview.start / 14.4}%`,
                blockSize: `${Math.max(15, preview.end - preview.start) / 14.4}%`,
              }}>{formatMinutes(preview.start, format)} – {formatMinutes(preview.end, format)}</div>}
              {day === today && <time className="calendar-now" dateTime={now}
                style={{ insetBlockStart: `${wallMinutes(now) / 14.4}%` }} title={formatMinutes(wallMinutes(now), format)}>
                <span className="sr-only">Current time</span>
              </time>}
            </div>
          );
        })}
      </section>
    </div>
  );
}

function onDayItems(events: ScheduleItem[], day: string) {
  return events.filter((item) => item.firstDay <= day && item.lastDay >= day);
}

function eventCount(count: number) {
  return count === 0 ? 'No events' : count === 1 ? '1 event' : count + ' events';
}

// On a phone a month day is too narrow for titles: a coloured bar per event,
// up to three, then "+N". The picked day's events show in full below.
function DayMarks({ items }: { items: ScheduleItem[] }) {
  if (!items.length) return null;
  const shown = items.length > 3 ? 2 : 3;
  return (
    <span className="calendar-month-marks" aria-hidden="true">
      {items.slice(0, shown).map((item) => <span key={occurrenceKey(item)} className="calendar-month-mark" style={calendarColor(item.calendar.color)} />)}
      {items.length > shown && <span className="calendar-month-more">+{items.length - shown}</span>}
    </span>
  );
}

export function MonthGrid({ days, events, today, format, busy, onEvent, selected, date, onDay, picked }: ScheduleProps & {
  date: string;
  onDay: (date: string) => void;
  /** On a phone, the day whose events show under the month. */
  picked?: string;
}) {
  return (
    <div className="calendar-month-grid">
      {days.slice(0, 7).map((day) => (
        <div key={day} className="calendar-month-weekday">{formatDate(day, { weekday: 'short' })}</div>
      ))}
      {days.map((day) => (
        <div className="calendar-month-day" key={day} role="group" aria-label={formatDate(day, { dateStyle: 'full' })}
          data-outside={day.slice(0, 7) !== date.slice(0, 7) || undefined} data-picked={day === picked || undefined}
          onClick={picked === undefined ? undefined : (event) => {
            // On a phone a tap anywhere in the day picks it, as its date button does.
            if (!(event.target instanceof Element && event.target.closest('button'))) onDay(day);
          }}>
          <button className="calendar-date-button" type="button" aria-label={formatDate(day, { dateStyle: 'full' })}
            aria-current={day === today ? 'date' : undefined} aria-pressed={picked === undefined ? undefined : day === picked}
            aria-description={picked === undefined ? undefined : eventCount(onDayItems(events, day).length)}
            onClick={() => onDay(day)}>{Number(day.slice(-2))}</button>
          {picked === undefined
            ? onDayItems(events, day).map((item) => <EventButton key={occurrenceKey(item)} {...{ item, format, busy, onEvent, selected }} />)
            : <DayMarks items={onDayItems(events, day)} />}
        </div>
      ))}
    </div>
  );
}

// An agenda day heading: "Thursday, December 3", with the year only when it
// is not this year's.
function agendaDay(day: string, today: string) {
  return formatDate(day, { weekday: 'long', month: 'long', day: 'numeric', ...(day.slice(0, 4) !== today.slice(0, 4) && { year: 'numeric' }) });
}

export function AgendaList({ days, events, today, format, busy, onEvent, selected, loading, empty = 'No events in this period.' }: ScheduleProps & {
  loading?: boolean;
  /** What shows when the period has no events. */
  empty?: string;
}) {
  const from = days[0]!;
  const to = days.at(-1)!;
  const entries = new Map<string, ScheduleItem[]>();
  for (const item of events) {
    if (item.firstDay > to || item.lastDay < from) continue;
    const day = item.firstDay < from ? from : item.firstDay;
    const group = entries.get(day);
    if (group) group.push(item);
    else entries.set(day, [item]);
  }
  if (!entries.size) return loading ? null : <p className="calendar-empty">{empty}</p>;
  return (
    <div className="calendar-agenda">
      {[...entries].map(([day, items]) => (
        <div key={day}>
          <h3 aria-current={day === today ? 'date' : undefined}>
            {day === today && <span className="calendar-agenda-today">Today</span>}
            <time dateTime={day}>{agendaDay(day, today)}</time>
          </h3>
          <ul className="agenda-events">
            {items.map((item) => (
              <li key={occurrenceKey(item)} style={calendarColor(item.calendar.color)}>
                {!item.allDay && <time dateTime={item.event.start}>{eventCardTime(item, format)}</time>}
                <EventButton {...{ item, format, busy, onEvent, selected }} />
                <span>{item.allDay ? 'All day · ' : ''}{item.calendar.name}</span>
                {(item.event.start_zone || item.event.end_zone) && <span>{item.event.start_zone || item.event.end_zone}</span>}
                {item.allDay && item.firstDay !== item.lastDay && <span>{eventDayLabel(item)}</span>}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
