import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { preferencesQuery } from '../api/queries';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { PillarLayout } from '../shell/pillar-frame';
import type { Pillar } from '../shell/pillars';
import { useShellState } from '../shell/state';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { configuredShortcuts } from '../shortcuts/registry';

type Calendar = components['schemas']['CalendarResource'];
type Event = components['schemas']['CalendarEventResource'];
type Page<T> = { items: T[] | null; next_cursor: string | null };

function newRetryKey() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // getRandomValues also works on private Instances served over plain HTTP.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

async function loadPages<T>(load: (after?: string) => Promise<Page<T>>) {
  const items: T[] = [];
  let after: string | undefined;
  do {
    const page = await load(after);
    items.push(...(page.items ?? []));
    after = page.next_cursor ?? undefined;
  } while (after);
  return items;
}

function localStart(start: string) {
  if (!start.endsWith('Z')) return start;
  const instant = new Date(start);
  const wallClock = new Date(instant.getTime() - instant.getTimezoneOffset() * 60_000);
  return wallClock.toISOString().slice(0, 19);
}

function agendaStartTime(start: string) {
  return new Date(start.length === 10 ? start + 'T00:00:00' : start).getTime();
}

export function Agenda({ pillar, userID }: { pillar: Pillar; userID: string }) {
  const client = useQueryClient();
  const overlay = useShellState((state) => state.overlay);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const agendaShortcuts = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ id }) => id === 'calendar.newEvent'), [prefs?.shortcuts]);
  const calendars = useQuery({
    queryKey: ['calendar', userID, 'calendars'],
    queryFn: ({ signal }) => loadPages<Calendar>(async (after) =>
      requireData(await apiClient.GET('/api/v1/calendars', { signal, params: { query: { after } } }))),
  });
  const events = useQuery({
    queryKey: ['calendar', userID, 'events'],
    queryFn: ({ signal }) => loadPages<Event>(async (after) =>
      requireData(await apiClient.GET('/api/v1/calendar/events', { signal, params: { query: { after } } }))),
  });
  const [calendarForm, setCalendarForm] = useState<Calendar | 'new'>();
  const [eventForm, setEventForm] = useState<Event | 'new'>();
  const [allDay, setAllDay] = useState(false);
  const [eventStart, setEventStart] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const confirmation = useRef<HTMLDialogElement>(null);
  const retry = useRef<{ body: string; key: string } | undefined>(undefined);
  const busy = useRef(false);

  function openEvent(event: Event | 'new') {
    retry.current = undefined;
    setEventForm(event);
    setCalendarForm(undefined);
    setAllDay(event !== 'new' && event.start.length === 10);
    setEventStart(event === 'new' ? '' : localStart(event.start));
    setError('');
  }

  function openCalendar(calendar: Calendar | 'new') {
    retry.current = undefined;
    setCalendarForm(calendar);
    setEventForm(undefined);
    setError('');
  }

  const canCreate = !!calendars.data?.length;
  useShortcuts(() => openEvent('new'), pending || overlay !== null || !canCreate || !!eventForm || !!calendarForm, agendaShortcuts);

  async function save(action: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      await action();
      setCalendarForm(undefined);
      setEventForm(undefined);
      await client.invalidateQueries({ queryKey: ['calendar', userID] });
    } catch (failure) {
      if (failure instanceof APIError && failure.status === 412) {
        await client.invalidateQueries({ queryKey: ['calendar', userID] });
      }
      setError(failure instanceof Error ? failure.message : 'Could not save. Try again.');
    } finally {
      setPending(false);
      busy.current = false;
    }
  }

  function retryKey(body: object) {
    const serialized = JSON.stringify(body);
    if (retry.current?.body !== serialized) retry.current = { body: serialized, key: newRetryKey() };
    return retry.current.key;
  }

  function submitCalendar(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = { name: String(new FormData(event.currentTarget).get('name')).trim() };
    void save(async () => {
      if (!calendarForm || calendarForm === 'new') {
        requireData(await apiClient.POST('/api/v1/calendars', { body, params: { header: { 'Idempotency-Key': retryKey(body) } } }));
      } else {
        requireData(await apiClient.PATCH('/api/v1/calendars/{id}', {
          body, params: { path: { id: calendarForm.id }, header: { 'If-Match': calendarForm.etag } },
        }));
      }
    });
  }

  function submitEvent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const summary = String(data.get('summary')).trim();
    const value = String(data.get('start') ?? '');
    const start = value.length === 16 ? value + ':00' : value;
    const editing = eventForm && eventForm !== 'new' ? eventForm : undefined;
    void save(async () => {
      if (editing) {
        requireData(await apiClient.PATCH('/api/v1/calendar/events/{id}', {
          body: { summary, ...(editing.editable_start && start !== editing.start && { start }) },
          params: { path: { id: editing.id }, header: { 'If-Match': editing.etag } },
        }));
      } else {
        const body = { summary, start, calendar_id: String(data.get('calendar')) };
        requireData(await apiClient.POST('/api/v1/calendar/events', {
          body, params: { header: { 'Idempotency-Key': retryKey(body) } },
        }));
      }
    });
  }

  const editing = eventForm && eventForm !== 'new' ? eventForm : undefined;
  const displayedStart = allDay ? eventStart.slice(0, 10)
    : eventStart.length === 10 ? eventStart + 'T09:00' : eventStart;
  const agendaEvents = useMemo(() => (events.data ?? [])
    .map((event) => ({ event, sortTime: agendaStartTime(event.start) }))
    .sort((a, b) => a.sortTime - b.sortTime)
    .map(({ event }) => event), [events.data]);
  const calendarNames = new Map(calendars.data?.map(({ id, name }) => [id, name]));
  return (
    <PillarLayout pillar={pillar} sidebar={
      <>
        <button type="button" className="section-link" disabled={pending} onClick={() => openCalendar('new')}>New calendar</button>
        <ul>
          {calendars.data?.map((calendar) => (
            <li key={calendar.id}>
              <button type="button" className="section-link" disabled={pending} onClick={() => openCalendar(calendar)}>
                Rename {calendar.name}
              </button>
            </li>
          ))}
        </ul>
      </>
    }>
      <section className="work-surface agenda" aria-labelledby="agenda-heading">
        <header>
          <h2 id="agenda-heading">Agenda</h2>
          <button type="button" className="secondary-button" disabled={!canCreate || pending} onClick={() => openEvent('new')}>New event</button>
          {!canCreate && calendars.isSuccess && (
            <button type="button" className="secondary-button" disabled={pending} onClick={() => openCalendar('new')}>Create calendar</button>
          )}
        </header>
        {(calendars.isError || events.isError) && <p role="alert">Could not load Calendar.</p>}
        {(calendars.isPending || events.isPending) && <p role="status">Loading Calendar…</p>}
        {error && <p role="alert">{error}</p>}
        {calendarForm && (
          <form key={calendarForm === 'new' ? 'new' : calendarForm.id} onSubmit={submitCalendar}>
            <fieldset disabled={pending}>
              <legend>{calendarForm === 'new' ? 'New calendar' : 'Rename calendar'}</legend>
              <label>Calendar name<input name="name" required maxLength={128} autoFocus defaultValue={calendarForm === 'new' ? '' : calendarForm.name} /></label>
              <button className="primary-button" type="submit">Save calendar</button>
              <button className="secondary-button" type="button" onClick={() => { setCalendarForm(undefined); setError(''); }}>Cancel</button>
            </fieldset>
          </form>
        )}
        {eventForm && (
          <form key={editing?.id ?? 'new-event'} onSubmit={submitEvent}>
            <fieldset disabled={pending}>
              <legend>{editing ? 'Edit event' : 'New event'}</legend>
              <label>Event title<input name="summary" required maxLength={255} autoFocus defaultValue={editing?.summary} /></label>
              {!editing && (
                <label>Calendar<select name="calendar" required>
                  {calendars.data?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select></label>
              )}
              <label><input type="checkbox" checked={allDay} disabled={editing?.editable_start === false} onChange={(change) => setAllDay(change.currentTarget.checked)} /> All day</label>
              <label>Start<input key={allDay ? 'date' : 'date-time'} name="start" type={allDay ? 'date' : 'datetime-local'} step={allDay ? undefined : 1} required disabled={editing?.editable_start === false} value={displayedStart} onChange={(change) => setEventStart(change.currentTarget.value)} /></label>
              {editing?.editable_start === false && <p>Changing this start requires the full event editor.</p>}
              <button className="primary-button" type="submit">Save event</button>
              {editing && <button className="secondary-button" type="button" onClick={() => {
                const dialog = confirmation.current;
                if (!dialog) return;
                dialog.returnValue = '';
                dialog.showModal();
              }}>Delete event</button>}
              <button className="secondary-button" type="button" onClick={() => { setEventForm(undefined); setError(''); }}>Cancel</button>
            </fieldset>
          </form>
        )}
        {editing && (
          <dialog ref={confirmation} className="agenda-confirm" aria-labelledby="agenda-delete-heading" onClose={(closeEvent) => {
            if (closeEvent.currentTarget.returnValue !== 'delete') return;
            void save(async () => checkResponse(await apiClient.DELETE('/api/v1/calendar/events/{id}', {
              params: { path: { id: editing.id }, header: { 'If-Match': editing.etag } },
            })));
          }}>
            <h2 id="agenda-delete-heading">Delete event?</h2>
            <p>{editing.summary || 'Untitled event'}</p>
            <form method="dialog">
              <button type="submit" className="secondary-button" value="cancel" autoFocus>Cancel</button>
              <button type="submit" className="primary-button" value="delete">Delete event</button>
            </form>
          </dialog>
        )}
        {events.isSuccess && !events.data.length && <p>No events yet.</p>}
        <ul className="agenda-events">
          {agendaEvents.map((event) => (
            <li key={event.id}>
              <time dateTime={event.start}>{localStart(event.start).replace('T', ' ').replace(/:00$/, '')}</time>
              {event.start_zone && <span>{event.start_zone}</span>}
              <span>{event.start.length === 10 ? 'All day · ' : ''}{calendarNames.get(event.calendar_id)}</span>
              {event.recurring ? <span>{event.summary || 'Untitled event'} · Repeats</span> : (
                <button type="button" className="section-link" disabled={pending} onClick={() => openEvent(event)}>
                  {event.summary || 'Untitled event'}
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>
    </PillarLayout>
  );
}
