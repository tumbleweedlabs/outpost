import { Link } from '@tanstack/react-router';
import { useLayoutEffect, useRef, type CSSProperties, type PointerEvent } from 'react';
import {
  eventDayLabel, eventTimeLabel, formatDate, formatMinutes, layoutDayStrips, layoutTimedEvents, wallMinutes,
  type CalendarEvent, type ScheduledEvent, type ScheduleItem, type TimeFormat,
} from './dates';
import type { GridCreateTime, GridTimeChange } from './event-timing';
import { useTimeGridDrag } from './time-grid-drag';

type ScheduleProps = {
  days: string[];
  events: ScheduleItem[];
  today: string;
  format: TimeFormat;
  busy: boolean;
  onEvent: (event: CalendarEvent) => void;
};

function occurrenceKey(item: ScheduleItem) {
  if ('contactID' in item) return item.contactID + '/' + item.firstDay;
  const { event } = item;
  return event.recurrence_id ? event.id + '/' + event.recurrence_id : event.id;
}

export function calendarColor(value: string): CSSProperties {
  return { '--calendar-color': value } as CSSProperties;
}

function EventButton({ item, format, busy, onEvent, style, showTime = false, onDrag }: {
  item: ScheduleItem;
  format: TimeFormat;
  busy: boolean;
  onEvent: ScheduleProps['onEvent'];
  style?: CSSProperties;
  showTime?: boolean;
  onDrag?: (event: PointerEvent<HTMLButtonElement>) => void;
}) {
  const name = item.event.summary || 'Untitled event';
  const time = eventTimeLabel(item, format);
  const sourceZone = item.event.start_zone || item.event.end_zone;
  const recurring = !('contactID' in item) && item.event.recurring;
  const readOnly = 'contactID' in item || item.calendar.read_only;
  const description = [item.calendar.name, eventDayLabel(item), time, sourceZone, recurring && 'Repeats', readOnly && 'Read only'].filter(Boolean).join(', ');
  const content = <><span>{name}</span>{showTime && <span className="calendar-event-time">{time}</span>}
    {recurring && <span className="calendar-event-time">Repeats</span>}</>;
  const props = {
    className: 'calendar-event',
    style: { ...calendarColor(item.calendar.color), ...style },
    title: [name, description].join(' · '),
  };
  if ('contactID' in item) return (
    <Link {...props} to="/contacts" search={{ contact: item.contactID }} disabled={busy}
      aria-label={name} aria-description={description}>{content}</Link>
  );
  return <button {...props} type="button" disabled={busy} aria-label={name} aria-description={description}
    data-draggable={!!onDrag || undefined} onPointerDown={onDrag}
    onClick={() => onEvent(item.event)}>{content}
    {onDrag && <span className="calendar-resize-handle" aria-hidden="true" />}
  </button>;
}

export function TimeGrid({ days, events, today, format, busy, onEvent, now, onDay, canCreate, onCreate, onChange }: ScheduleProps & {
  now: string;
  onDay: (date: string) => void;
  canCreate: boolean;
  onCreate: (timing: GridCreateTime) => void;
  onChange: (item: ScheduledEvent, change: GridTimeChange) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const dayCount = days.length;
  useLayoutEffect(() => {
    if (scroller.current && grid.current) scroller.current.scrollTop = grid.current.offsetHeight * 7 / 24;
  }, [dayCount]);

  const strips = layoutDayStrips(events, days);
  const options = { weekday: 'short', day: 'numeric' } as const;
  const { handlers, start: startDrag, preview, clickSlot } = useTimeGridDrag({ enabled: !busy, canCreate, onCreate, onChange });
  function handleFor(item: ScheduleItem) {
    if ('contactID' in item || item.calendar.read_only || item.event.start_zone || item.event.end_zone ||
      (item.event.recurring && !item.event.recurrence_id)) return;
    return (event: PointerEvent<HTMLButtonElement>) => {
      const resize = event.target instanceof Element && event.target.closest('.calendar-resize-handle');
      startDrag(event, { kind: resize ? 'resize' : 'move', item });
    };
  }
  return (
    <div className="calendar-time-scroll" ref={scroller} style={{ '--day-count': dayCount } as CSSProperties}>
      <div className="calendar-time-header">
        <div className="calendar-grid-tracks calendar-day-headings">
          {days.map((day, index) => <button key={day} type="button" style={{ gridColumn: index + 2 }}
            aria-label={formatDate(day, { dateStyle: 'full' })} aria-current={day === today ? 'date' : undefined}
            onClick={() => onDay(day)}>{formatDate(day, options)}</button>)}
        </div>
        <section className="calendar-grid-tracks calendar-day-strips" aria-label="All-day and multi-day events">
          <span className="calendar-hour-label" style={{ gridArea: '1 / 1' }}>All day</span>
          {strips.map(({ item, row, start, end }) => <EventButton key={occurrenceKey(item)} {...{ item, format, busy, onEvent }}
            style={{ gridColumn: `${start + 2} / ${end + 3}`, gridRow: row + 1 }} />)}
        </section>
      </div>
      <section className="calendar-grid-tracks calendar-timed" aria-label="Timed events" ref={grid} {...handlers}>
        <div aria-hidden="true" className="calendar-hours">
          {Array.from({ length: 24 }, (_, hour) => <div key={hour} className="calendar-hour-label">{formatMinutes(hour * 60, format)}</div>)}
        </div>
        {days.map((day) => {
          const blocks = layoutTimedEvents(events.filter((item) => item.firstDay === day && item.lastDay === day && !item.allDay));
          return (
            <div key={day} className="calendar-time-column" role="group" aria-label={formatDate(day, { dateStyle: 'full' })}
              data-calendar-day={day} data-can-create={canCreate && !busy || undefined}
              onPointerDown={(event) => {
                if (canCreate && event.target === event.currentTarget) startDrag(event, { kind: 'create' });
              }}
              onClick={clickSlot}>
              {blocks.map(({ item, start, end, column, columns }) => <EventButton key={occurrenceKey(item)}
                {...{ item, format, busy, onEvent }} onDrag={handleFor(item)} showTime={end - start >= 45} style={{
                  insetBlockStart: `${start / 14.4}%`,
                  blockSize: `${(end - start) / 14.4}%`,
                  insetInlineStart: `calc(${column / columns * 100}% + 2px)`,
                  inlineSize: `calc(${100 / columns}% - 4px)`,
                }} />)}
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

export function MonthGrid({ days, events, today, format, busy, onEvent, date, onDay }: ScheduleProps & {
  date: string;
  onDay: (date: string) => void;
}) {
  return (
    <div className="calendar-month-grid">
      {days.slice(0, 7).map((day) => (
        <div key={day} className="calendar-month-weekday">{formatDate(day, { weekday: 'short' })}</div>
      ))}
      {days.map((day) => (
        <div className="calendar-month-day" key={day} role="group" aria-label={formatDate(day, { dateStyle: 'full' })}
          data-outside={day.slice(0, 7) !== date.slice(0, 7) || undefined}>
          <button className="calendar-date-button" type="button" aria-label={formatDate(day, { dateStyle: 'full' })}
            aria-current={day === today ? 'date' : undefined} onClick={() => onDay(day)}>{Number(day.slice(-2))}</button>
          {events.filter((item) => item.firstDay <= day && item.lastDay >= day).map((item) => (
            <EventButton key={occurrenceKey(item)} {...{ item, format, busy, onEvent }} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function AgendaList({ days, events, format, busy, onEvent, loading }: ScheduleProps & { loading?: boolean }) {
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
  if (!entries.size) return loading ? null : <p className="calendar-empty">No events in this period.</p>;
  return (
    <div className="calendar-agenda">
      {[...entries].map(([day, items]) => (
        <div key={day}>
          <h3><time dateTime={day}>{formatDate(day, { dateStyle: 'full' })}</time></h3>
          <ul className="agenda-events">
            {items.map((item) => (
              <li key={occurrenceKey(item)} style={calendarColor(item.calendar.color)}>
                {!item.allDay && <time dateTime={item.event.start}>{eventTimeLabel(item, format)}</time>}
                <EventButton {...{ item, format, busy, onEvent }} />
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
