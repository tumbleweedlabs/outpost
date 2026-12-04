import { skipToken, useInfiniteQuery } from '@tanstack/react-query';
import { ChevronDown, ListFilter, Search, X } from 'lucide-react';
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { HighlightedTextView } from '../drive/search';
import { addDays, compactTimeRange, formatDate, wallMinutes, type CalendarResource, type CalendarSearch as CalendarLocation, type TimeFormat } from './dates';
import { calendarColor } from './schedule';
import { deletePending, usePendingDeletes } from './pending-deletes';

type SearchQuery = NonNullable<operations['searchCalendar']['parameters']['query']>;
export type CalendarSearchHit = components['schemas']['CalendarSearchHit'];

export async function searchCalendarRequest(query: SearchQuery, signal: AbortSignal) {
  return requireData(await apiClient.GET('/api/v1/calendar/search', { params: { query }, signal }));
}

export function calendarResultLocation(hit: CalendarSearchHit, previous: CalendarLocation): CalendarLocation {
  const date = hit.start.slice(0, 10);
  return {
    ...previous,
    event: hit.id,
    occurrence: hit.recurrence_id,
    occurrenceDate: hit.recurrence_id ? date : undefined,
  };
}

/** The key a picked result selects on the grid: the event, or one occurrence of it. */
export function hitKey(hit: CalendarSearchHit) {
  return hit.recurrence_id ? hit.id + '/' + hit.recurrence_id : hit.id;
}

/** The search field in the Calendar toolbar. `/` focuses it. */
export function CalendarSearchField({ value, inputRef, open, onChange, onOpen, onClose }: {
  value: string;
  inputRef: RefObject<HTMLInputElement | null>;
  open: boolean;
  onChange: (value: string) => void;
  onOpen: () => void;
  onClose: () => void;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (open) document.querySelector<HTMLElement>('.calendar-search-pick')?.focus();
      else if (value.trim()) onOpen();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      onOpen();
    } else if (event.key === 'Escape') {
      // The panel closes first, keeping the text for the next search. With
      // no panel open, Escape leaves the field so the Calendar keys work again.
      event.preventDefault();
      if (open) onClose();
      else event.currentTarget.blur();
    }
  }
  return (
    <search className="calendar-search-field" aria-label="Calendar events">
      <Search size={16} aria-hidden="true" />
      <input ref={inputRef} id="pillar-filter" type="search" name="q" value={value} maxLength={1024}
        placeholder="Search events" aria-label="Search events" autoComplete="off" spellCheck={false}
        aria-controls={open ? 'calendar-search-results' : undefined} aria-expanded={open}
        onChange={(event) => {
          onChange(event.currentTarget.value);
          if (event.currentTarget.value.trim()) onOpen();
        }}
        onClick={() => { if (value.trim()) onOpen(); }}
        onKeyDown={onKeyDown} />
    </search>
  );
}

type Group = { id: string; hits: CalendarSearchHit[] };

// One row per repeating event: a series with its moved occurrences, or events
// with the same title, calendar and time of day, like a standup entered daily.
function groupHits(hits: CalendarSearchHit[], key: (hit: CalendarSearchHit) => string) {
  const groups = new Map<string, Group>();
  for (const hit of hits) {
    const id = key(hit);
    const group = groups.get(id);
    if (group) group.hits.push(hit);
    else groups.set(id, { id, hits: [hit] });
  }
  for (const group of groups.values()) group.hits.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  return [...groups.values()];
}

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function weekday(day: string) {
  return new Date(day + 'T00:00:00Z').getUTCDay();
}

// "weekdays", "every Tuesday" or "repeats", read from the dates found.
function repeatLabel(days: string[]) {
  const seen = new Set(days.map(weekday));
  if (days.length >= 5 && [...seen].every((day) => day >= 1 && day <= 5) && seen.size === 5) return 'Weekdays';
  if (seen.size === 1) return 'Every ' + weekdays[[...seen][0]!];
  return 'Repeats';
}

export function CalendarSearchPanel({ userID, timezone, calendars, query, format, today, project, picked, side = 'end', close, onPick }: {
  userID: string;
  timezone: string;
  calendars: CalendarResource[];
  query: string;
  format: TimeFormat;
  today: string;
  project: (start: string) => string;
  /** The key of the result last picked. */
  picked?: string;
  /** Which edge of the grid the panel floats over; it moves when the picked event is under it. */
  side?: 'start' | 'end';
  close: () => void;
  onPick: (hit: CalendarSearchHit) => void;
}) {
  const [calendarID, setCalendarID] = useState('');
  const [start, setStart] = useState('');
  const [through, setThrough] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const q = query.trim();
  const [settled, setSettled] = useState(q);
  const rangeError = Boolean(start && through && (through < start || addDays(through, 1) > addDays(start, 93)));
  const needsDate = Boolean(start) !== Boolean(through);
  const active = !!(q || calendarID || start && through);
  const ready = active && settled === q && !rangeError && !needsDate;
  const title = useId();
  const results = useInfiniteQuery({
    queryKey: ['calendar', userID, 'search', q, calendarID, start, through, timezone],
    initialPageParam: undefined as string | undefined,
    queryFn: ready ? ({ pageParam, signal }) => searchCalendarRequest({
      q, calendar_id: calendarID || undefined, start: start || undefined,
      end: through ? addDays(through, 1) : undefined, timezone, cursor: pageParam,
    }, signal) : skipToken,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });

  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), 180);
    return () => window.clearTimeout(timer);
  }, [q]);

  const pages = ready ? results.data?.pages : undefined;
  // Events deleted a moment ago stay out while their Undo toasts are open.
  const deletes = usePendingDeletes();
  const hits = (pages?.flatMap(({ items }) => items ?? []) ?? []).filter((hit) => !deletePending(deletes, hit));
  const calendarName = calendars.find(({ id }) => id === calendarID)?.name;

  const wall = (hit: CalendarSearchHit) => project(hit.start);
  const day = (hit: CalendarSearchHit) => wall(hit).slice(0, 10);
  // The grid's compact style: "3 PM", "9:30 AM". The results carry no end time.
  const time = (hit: CalendarSearchHit) => {
    const minutes = wall(hit).length > 10 ? wallMinutes(wall(hit)) : undefined;
    return minutes === undefined ? 'All day' : compactTimeRange(minutes, minutes, format);
  };
  const dateLabel = (value: string) => formatDate(value, {
    weekday: 'short', month: 'short', day: 'numeric', ...(value.slice(0, 4) !== today.slice(0, 4) && { year: 'numeric' }),
  });
  const groups = groupHits(hits, (hit) => hit.recurrence_id ? 'series\0' + hit.id
    : ['same', hit.calendar_id, hit.summary_highlight.text, time(hit)].join('\0'));
  const rangeLabel = start && through && (start === through ? dateLabel(start) : dateLabel(start) + ' – ' + dateLabel(through));

  // Up and Down move between results, so checking the next match is one key.
  function onListKey(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const picks = [...event.currentTarget.querySelectorAll<HTMLElement>('.calendar-search-pick')];
    const at = picks.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && at === 0) document.getElementById('pillar-filter')?.focus();
    else picks[Math.min(picks.length - 1, Math.max(0, at + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  }

  // A repeating row reads "Weekdays 9 AM · next Thu, Dec 3", with "next" kept beside its date.
  function pick(hit: CalendarSearchHit, repeat?: { label: string; withTime: boolean }) {
    const key = hitKey(hit);
    const date = <time dateTime={day(hit)}>{dateLabel(day(hit))}</time>;
    return (
      <button type="button" className="calendar-search-pick" aria-current={picked === key || undefined}
        onClick={() => onPick(hit)}>
        <span className="calendar-search-title"><bdi>{hit.summary_highlight.text ? <HighlightedTextView value={hit.summary_highlight} /> : 'Untitled event'}</bdi></span>
        {repeat
          ? <span className="calendar-search-when">{repeat.label} · <span className="calendar-search-next">next {date}{repeat.withTime && <> · {time(hit)}</>}</span></span>
          : <span className="calendar-search-when">{date} · {time(hit)}</span>}
      </button>
    );
  }

  function meta(hit: CalendarSearchHit, single = true) {
    return <small className="calendar-search-meta">
      <span className="calendar-swatch" style={calendarColor(calendars.find(({ id }) => id === hit.calendar_id)?.color ?? 'transparent')} aria-hidden="true" />
      <bdi>{hit.calendar}</bdi>
      {single && hit.recurrence_id && <> · Repeats</>}
      {hit.snippet && <> · <bdi><HighlightedTextView value={hit.snippet} /></bdi></>}
    </small>;
  }

  return (
    <section id="calendar-search-results" className="calendar-search-panel" data-side={side} aria-labelledby={title}>
      <header>
        <h2 id={title}>Matching events</h2>
        <button type="button" className={'icon-button calendar-search-filter-button'} aria-expanded={filtersOpen}
          aria-label="Filter" title="Filter by calendar or dates" onClick={() => setFiltersOpen((open) => !open)}>
          <ListFilter size={16} aria-hidden="true" />
        </button>
        <button type="button" className="icon-button" aria-label="Close search" title="Close search" onClick={close}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      {filtersOpen && <div className="calendar-search-filters">
        <label>Calendar
          <select value={calendarID} onChange={(event) => setCalendarID(event.currentTarget.value)}>
            <option value="">All calendars</option>
            {calendars.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <label>From<input type="date" value={start} onChange={(event) => setStart(event.currentTarget.value)} /></label>
        <label>Through<input type="date" value={through} onChange={(event) => setThrough(event.currentTarget.value)} /></label>
      </div>}
      {(calendarName || rangeLabel) && <ul className="calendar-search-chips" aria-label="Filters">
        {calendarName && <li><button type="button" className="calendar-search-chip" aria-label={'Remove filter: ' + calendarName}
          onClick={() => setCalendarID('')}>{calendarName}<X size={12} aria-hidden="true" /></button></li>}
        {rangeLabel && <li><button type="button" className="calendar-search-chip" aria-label={'Remove filter: ' + rangeLabel}
          onClick={() => { setStart(''); setThrough(''); }}>{rangeLabel}<X size={12} aria-hidden="true" /></button></li>}
      </ul>}
      {needsDate && <p role="status">Choose both dates to filter by date.</p>}
      {rangeError && <p role="alert">Choose a date range of 1 to 93 days.</p>}
      {!active && <p role="status">Type to search event titles, places, people and notes.</p>}
      {active && !needsDate && !rangeError && (!ready || results.isPending) && <p role="status">Searching…</p>}
      {ready && results.isError && <p role="alert">
        {results.error instanceof APIError ? results.error.message : 'Could not search Calendar.'}
      </p>}
      {pages?.some((page) => page.incomplete) && <p role="status">Some imported series may be incomplete in this period.</p>}
      {pages && hits.length === 0 && <p role="status">No matching events</p>}
      {groups.length > 0 && <ul className="calendar-search-results" aria-label="Matching events" onKeyDown={onListKey}>
        {groups.map(({ id, hits: [first, ...rest] }) => {
          if (rest.length === 0) return <li key={hitKey(first!)}>{pick(first!)}{meta(first!)}</li>;
          const series = [first!, ...rest];
          const next = series.find((hit) => day(hit) >= today) ?? series.at(-1)!;
          const times = new Set(series.map(time));
          const open = expanded.has(id);
          const repeat = repeatLabel(series.map(day)) + (times.size === 1 ? ' ' + time(next) : '');
          return <li key={id} className="calendar-search-series">
            {pick(next, { label: repeat, withTime: times.size > 1 })}
            {meta(next, false)}
            <button type="button" className="calendar-search-expand" aria-expanded={open}
              onClick={() => setExpanded((current) => {
                const updated = new Set(current);
                if (open) updated.delete(id);
                else updated.add(id);
                return updated;
              })}>
              {open ? 'Hide dates' : `Show all ${series.length} dates`}<ChevronDown size={14} aria-hidden="true" />
            </button>
            {open && <ul aria-label={'Dates of ' + (next.summary_highlight.text || 'Untitled event')}>
              {series.map((hit) => <li key={hitKey(hit)}>{pick(hit)}</li>)}
            </ul>}
          </li>;
        })}
      </ul>}
      {ready && results.hasNextPage && <button type="button" className="secondary-button" disabled={results.isFetchingNextPage}
        onClick={() => void results.fetchNextPage()}>Load more matches</button>}
    </section>
  );
}
