import { skipToken, useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { HighlightedTextView } from '../drive/search';
import { addDays, formatDate, type CalendarResource, type CalendarSearch as CalendarLocation } from './dates';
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

export function CalendarSearchPanel({ userID, timezone, calendars, initialQuery, location, project, close, onSelect }: {
  userID: string;
  timezone: string;
  calendars: CalendarResource[];
  initialQuery: string;
  location: CalendarLocation;
  project: (start: string) => string;
  close: () => void;
  onSelect: () => void;
}) {
  const [draft, setDraft] = useState(initialQuery);
  const [calendarID, setCalendarID] = useState('');
  const [start, setStart] = useState('');
  const [through, setThrough] = useState('');
  const q = draft.trim();
  const [settled, setSettled] = useState(q);
  const rangeError = Boolean(start && through && (through < start || addDays(through, 1) > addDays(start, 93)));
  const needsDate = Boolean(start) !== Boolean(through);
  const active = !!(q || calendarID || start && through);
  const ready = active && settled === q && !rangeError && !needsDate;
  const input = useRef<HTMLInputElement>(null);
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

  useEffect(() => input.current?.focus(), []);

  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), 180);
    return () => window.clearTimeout(timer);
  }, [q]);

  const pages = ready ? results.data?.pages : undefined;
  // Events deleted a moment ago stay out while their Undo toasts are open.
  const deletes = usePendingDeletes();
  const hits = (pages?.flatMap(({ items }) => items ?? []) ?? []).filter((hit) => !deletePending(deletes, hit));
  return (
    <search aria-labelledby={title} className="calendar-search">
      <header>
        <h2 id={title}>Search Calendar Agenda</h2>
        <button type="button" className="secondary-button" onClick={close}>Close search</button>
      </header>
      <form onSubmit={(event) => { event.preventDefault(); setSettled(q); }}>
        <div className="calendar-search-query">
          <label htmlFor="pillar-filter">Search events</label>
          <input ref={input} id="pillar-filter" type="search" name="q" value={draft} maxLength={1024}
            autoComplete="off" spellCheck={false} onChange={(event) => setDraft(event.currentTarget.value)} />
        </div>
        <div>
          <label htmlFor={title + '-calendar'}>Calendar</label>
          <select id={title + '-calendar'} value={calendarID} onChange={(event) => setCalendarID(event.currentTarget.value)}>
            <option value="">All Calendars</option>
            {calendars.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor={title + '-from'}>From</label>
          <input id={title + '-from'} type="date" value={start} onChange={(event) => setStart(event.currentTarget.value)} />
        </div>
        <div>
          <label htmlFor={title + '-through'}>Through</label>
          <input id={title + '-through'} type="date" value={through} onChange={(event) => setThrough(event.currentTarget.value)} />
        </div>
      </form>
      {needsDate && <p role="status">Choose both dates to filter by date.</p>}
      {rangeError && <p role="alert">Choose a date range of 1 to 93 days.</p>}
      {active && !needsDate && !rangeError && (!ready || results.isPending) && <p role="status">Searching Calendar…</p>}
      {ready && results.isError && <p role="alert">
        {results.error instanceof APIError ? results.error.message : 'Could not search Calendar.'}
      </p>}
      {pages?.some((page) => page.incomplete) && <p role="status">Some imported series may be incomplete in this period.</p>}
      {pages && hits.length === 0 && <p role="status">No matching events</p>}
      {hits.length > 0 && <ul aria-label="Matching events">
        {hits.map((hit) => (
          <li key={hit.id + '/' + (hit.recurrence_id ?? '')}>
            <Link to="/calendar" search={calendarResultLocation(hit, location)} onClick={onSelect}>
              <bdi>{hit.summary_highlight.text ? <HighlightedTextView value={hit.summary_highlight} /> : 'Untitled event'}</bdi>
              <small><span className="calendar-swatch" style={calendarColor(calendars.find(({ id }) => id === hit.calendar_id)?.color ?? 'transparent')} aria-hidden="true" />
                <bdi>{hit.calendar}</bdi> · {formatDate(project(hit.start).slice(0, 10), { dateStyle: 'medium' })}</small>
              {hit.snippet && <small><bdi><HighlightedTextView value={hit.snippet} /></bdi></small>}
            </Link>
          </li>
        ))}
      </ul>}
      {ready && results.hasNextPage && <button type="button" className="secondary-button" disabled={results.isFetchingNextPage}
        onClick={() => void results.fetchNextPage()}>Load more matches</button>}
    </search>
  );
}
