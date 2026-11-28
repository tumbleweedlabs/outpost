import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Pencil, Plus } from 'lucide-react';
import { preferencesQuery } from '../api/queries';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { PillarLayout } from '../shell/pillar-frame';
import type { Pillar } from '../shell/pillars';
import { ShellShortcutActions } from '../shell/shortcut-actions';
import { useShellState } from '../shell/state';
import { savePreferences } from '../settings/save-preferences';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { configuredShortcuts, type ShortcutActionId } from '../shortcuts/registry';
import {
  calendarViews, createCalendarClock, formatDate, scheduleEvents, stepDate, visibleDays,
  type CalendarEvent as Event, type CalendarResource as Calendar, type CalendarSearch, type CalendarView,
} from './dates';
import { MiniMonth } from './mini-month';
import { AgendaList, calendarColor, MonthGrid, TimeGrid } from './schedule';

type Page<T> = { items: T[] | null; next_cursor: string | null };
const viewNames = { day: 'Day', week: 'Week', month: 'Month', agenda: 'Agenda' };
const narrowQuery = '(width < 768px)';

function subscribeToWidth(notify: () => void) {
  const media = window.matchMedia(narrowQuery);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
}

function narrowScreen() {
  return window.matchMedia(narrowQuery).matches;
}

function rangeLabel(date: string, view: CalendarView, days: string[]) {
  if (view === 'day') return formatDate(date, { dateStyle: 'full' });
  if (view === 'month') return formatDate(date, { month: 'long', year: 'numeric' });
  const compact = { month: 'short', day: 'numeric' } as const;
  return formatDate(days[0]!, compact) + ' – ' + formatDate(days.at(-1)!, { ...compact, year: 'numeric' });
}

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

export function CalendarPage({ pillar, userID, search, onNavigate }: {
  pillar: Pillar;
  userID: string;
  search: CalendarSearch;
  onNavigate: (search: CalendarSearch) => void;
}) {
  const client = useQueryClient();
  const overlay = useShellState((state) => state.overlay);
  const shellAction = useContext(ShellShortcutActions);
  const { data: prefs, isError: preferencesError } = useQuery(preferencesQuery(userID));
  const shortcuts = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ scope }) => scope !== 'Drive'), [prefs?.shortcuts]);
  const narrow = useSyncExternalStore(subscribeToWidth, narrowScreen);
  const view: CalendarView = narrow ? 'agenda' : search.view ?? 'week';
  const browserZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, []);
  const zone = prefs?.calendar_timezone || browserZone;
  const clock = useMemo(() => {
    try {
      return { ...createCalendarClock(zone), zone };
    } catch {
      return { ...createCalendarClock(browserZone), zone: browserZone };
    }
  }, [zone, browserZone]);
  const [instant, setInstant] = useState(() => new Date());
  useEffect(() => {
    const interval = window.setInterval(() => setInstant(new Date()), 30_000);
    const refresh = () => { if (!document.hidden) setInstant(new Date()); };
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  const now = clock.wallClock(instant);
  const today = now.slice(0, 10);
  const date = search.date ?? today;
  const weekStart = prefs?.calendar_week_start ?? 'sunday';
  const format = prefs?.calendar_time_format ?? '12h';
  const days = useMemo(() => visibleDays(date, view, weekStart), [date, view, weekStart]);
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
  const returnFocus = useRef<HTMLElement | null>(null);
  const newEventButton = useRef<HTMLButtonElement>(null);
  const retry = useRef<{ body: string; key: string } | undefined>(undefined);
  const busy = useRef(false);

  const openEvent = useCallback((event: Event | 'new') => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    retry.current = undefined;
    setEventForm(event);
    setCalendarForm(undefined);
    setAllDay(event !== 'new' && event.start.length === 10);
    setEventStart(event === 'new' ? date + 'T09:00' : clock.project(event.start));
    setError('');
  }, [clock, date]);

  function openCalendar(calendar: Calendar | 'new') {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    retry.current = undefined;
    setCalendarForm(calendar);
    setEventForm(undefined);
    setError('');
  }

  function closeForms() {
    setCalendarForm(undefined);
    setEventForm(undefined);
    setError('');
    const target = returnFocus.current;
    returnFocus.current = null;
    requestAnimationFrame(() => {
      if (target?.isConnected && target !== document.body) target.focus();
      else newEventButton.current?.focus();
    });
  }

  const canCreate = !!calendars.data?.length;
  const goToDate = useCallback((next: string) => onNavigate({ view: search.view, date: next }), [onNavigate, search.view]);
  const goToView = useCallback((next: CalendarView, nextDate = date) => onNavigate({ view: next, date: nextDate }), [onNavigate, date]);
  const onShortcut = useCallback((action: ShortcutActionId) => {
    if (!action.startsWith('calendar.')) {
      shellAction(action);
      return;
    }
    if (pending || eventForm || calendarForm) return;
    switch (action) {
      case 'calendar.newEvent': if (canCreate) openEvent('new'); break;
      case 'calendar.today': goToDate(today); break;
      case 'calendar.previous': goToDate(stepDate(date, view, -1)); break;
      case 'calendar.next': goToDate(stepDate(date, view, 1)); break;
      case 'calendar.day': if (!narrow) goToView('day'); break;
      case 'calendar.week': if (!narrow) goToView('week'); break;
      case 'calendar.month': if (!narrow) goToView('month'); break;
      case 'calendar.agenda': goToView('agenda'); break;
    }
  }, [shellAction, pending, eventForm, calendarForm, canCreate, openEvent, goToDate, goToView, today, date, view, narrow]);
  useShortcuts(onShortcut, overlay !== null, shortcuts);

  async function save(action: () => Promise<void>, scope: 'editor' | 'calendar' | 'preferences' = 'editor') {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      await action();
      if (scope !== 'preferences') await client.invalidateQueries({ queryKey: ['calendar', userID] });
      if (scope === 'editor') closeForms();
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

  const currentCalendar = calendarForm && calendarForm !== 'new'
    ? calendars.data?.find(({ id }) => id === calendarForm.id)
    : undefined;
  // Visibility changes share the Calendar ETag but do not change the fields
  // in this form. Concurrent edits to name or color require an explicit reload.
  const calendarFieldsChanged = currentCalendar && calendarForm && calendarForm !== 'new' &&
    (currentCalendar.name !== calendarForm.name || currentCalendar.color !== calendarForm.color);

  function submitCalendar(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (calendarFieldsChanged) return;
    const data = new FormData(event.currentTarget);
    const body = { name: String(data.get('name')).trim() };
    void save(async () => {
      if (!calendarForm || calendarForm === 'new') {
        requireData(await apiClient.POST('/api/v1/calendars', { body, params: { header: { 'Idempotency-Key': retryKey(body) } } }));
      } else {
        requireData(await apiClient.PATCH('/api/v1/calendars/{id}', {
          body: { ...body, color: String(data.get('color')) },
          params: { path: { id: calendarForm.id }, header: { 'If-Match': currentCalendar?.etag ?? calendarForm.etag } },
        }));
      }
    });
  }

  function setVisibility(calendar: Calendar, hidden: boolean) {
    void save(async () => {
      requireData(await apiClient.PATCH('/api/v1/calendars/{id}', {
        body: { hidden }, params: { path: { id: calendar.id }, header: { 'If-Match': calendar.etag } },
      }));
    }, 'calendar');
  }

  function submitPreferences(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!prefs) return;
    const data = new FormData(event.currentTarget);
    const body: components['schemas']['PreferencePatch'] = {
      calendar_week_start: data.get('week-start') === 'monday' ? 'monday' : 'sunday',
      calendar_time_format: data.get('time-format') === '24h' ? '24h' : '12h',
      calendar_timezone: String(data.get('time-zone')),
    };
    void save(async () => {
      await savePreferences(client, userID, await apiClient.PATCH('/api/v1/me/preferences', {
        body, params: { header: { 'If-Match': prefs.etag } },
      }), 'Preferences changed in another session. Try again.');
    }, 'preferences');
  }

  function submitEvent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const summary = String(data.get('summary')).trim();
    const value = String(data.get('start') ?? '');
    const start = value.length === 16 ? value + ':00' : value;
    const editing = eventForm && eventForm !== 'new' ? eventForm : undefined;
    void save(async () => {
      let saved: components['schemas']['CalendarEventDocument'];
      if (editing) {
        saved = requireData(await apiClient.PATCH('/api/v1/calendar/events/{id}', {
          body: { summary, ...(editing.editable_start && start !== editing.start && { start }) },
          params: { path: { id: editing.id }, header: { 'If-Match': editing.etag } },
        }));
      } else {
        const body = { summary, start, calendar_id: String(data.get('calendar')) };
        saved = requireData(await apiClient.POST('/api/v1/calendar/events', {
          body, params: { header: { 'Idempotency-Key': retryKey(body) } },
        }));
      }
      const savedDay = clock.project(saved.start).slice(0, 10);
      if (saved.start !== editing?.start && !days.includes(savedDay)) goToDate(savedDay);
    });
  }

  const editing = eventForm && eventForm !== 'new' ? eventForm : undefined;
  const displayedStart = allDay ? eventStart.slice(0, 10)
    : eventStart.length === 10 ? eventStart + 'T09:00' : eventStart;
  const scheduled = useMemo(() => scheduleEvents(events.data ?? [], calendars.data ?? [], clock.project),
    [events.data, calendars.data, clock]);
  const timeZones = useMemo(() => [...new Set([
    'UTC', browserZone, ...(prefs?.calendar_timezone ? [prefs.calendar_timezone] : []), ...Intl.supportedValuesOf('timeZone'),
  ])].sort(), [browserZone, prefs?.calendar_timezone]);
  const schedule = { days, events: scheduled, today, format, busy: pending, onEvent: openEvent };
  const onDay = (day: string) => goToView('day', day);

  return (
    <PillarLayout pillar={pillar} sidebar={
      <>
        <MiniMonth {...{ date, today, weekStart }} onDate={goToDate} />
        <div className="calendar-collection">
          <div className="calendar-sidebar-heading">
            <h2>Local calendars</h2>
            <button type="button" className="icon-button" aria-label="New calendar" disabled={pending}
              onClick={() => openCalendar('new')}><Plus size={16} aria-hidden="true" /></button>
          </div>
          {calendars.data?.map((calendar) => (
            <div className="calendar-collection-row" key={calendar.id}>
              <label>
                <input type="checkbox" aria-label={'Show ' + calendar.name} checked={!calendar.hidden} disabled={pending}
                  onChange={(event) => setVisibility(calendar, !event.currentTarget.checked)} />
                <span className="calendar-swatch" style={calendarColor(calendar.color)} aria-hidden="true" />
                <span>{calendar.name}</span>
              </label>
              <button type="button" className="icon-button" disabled={pending} onClick={() => openCalendar(calendar)}
                aria-label={'Edit ' + calendar.name} title={'Edit ' + calendar.name}><Pencil size={14} aria-hidden="true" /></button>
            </div>
          ))}
        </div>
        <details className="calendar-preferences">
          <summary>Calendar preferences</summary>
          {preferencesError && <p role="alert">Could not load Calendar preferences.</p>}
          {prefs && <form onSubmit={submitPreferences} key={prefs.etag}>
            <fieldset disabled={pending}>
              <label>Week starts on<select name="week-start" defaultValue={weekStart}>
                <option value="sunday">Sunday</option><option value="monday">Monday</option>
              </select></label>
              <label>Time format<select name="time-format" defaultValue={format}>
                <option value="12h">12 hour</option><option value="24h">24 hour</option>
              </select></label>
              <label>Time zone<select name="time-zone" defaultValue={prefs.calendar_timezone}>
                <option value="">Browser ({browserZone})</option>
                {timeZones.map((timeZone) => <option key={timeZone}>{timeZone}</option>)}
              </select></label>
              <button className="secondary-button" type="submit">Save preferences</button>
            </fieldset>
          </form>}
        </details>
      </>
    }>
      <section className="work-surface calendar-workspace" aria-labelledby="calendar-view-heading">
        <header className="calendar-toolbar">
          <div className="calendar-period" role="group" aria-label="Calendar period">
            <button type="button" className="icon-button" aria-label="Previous period" onClick={() => goToDate(stepDate(date, view, -1))}>
              <ChevronLeft size={18} aria-hidden="true" />
            </button>
            <button type="button" className="secondary-button" onClick={() => goToDate(today)}>Today</button>
            <button type="button" className="icon-button" aria-label="Next period" onClick={() => goToDate(stepDate(date, view, 1))}>
              <ChevronRight size={18} aria-hidden="true" />
            </button>
          </div>
          {!narrow && <div className="calendar-views" role="group" aria-label="Calendar view">
            {calendarViews.map((option) => (
              <button key={option} type="button" aria-pressed={view === option}
                onClick={() => goToView(option)}>{viewNames[option]}</button>
            ))}
          </div>}
          <button type="button" className="primary-button calendar-new-event" ref={newEventButton}
            disabled={!canCreate || pending} onClick={() => openEvent('new')}><Plus size={16} aria-hidden="true" />New event</button>
          {!canCreate && calendars.isSuccess && (
            <button type="button" className="secondary-button" disabled={pending} onClick={() => openCalendar('new')}>Create calendar</button>
          )}
        </header>
        <div className="calendar-range">
          <h2 id="calendar-view-heading">{viewNames[view]}</h2>
          <p aria-live="polite">{rangeLabel(date, view, days)}</p>
          <span>{clock.zone}</span>
        </div>
        {(calendars.isError || events.isError) && <p role="alert">Could not load Calendar.</p>}
        {(calendars.isPending || events.isPending) && <p role="status">Loading Calendar…</p>}
        {error && <p role="alert">{error}</p>}
        {calendarForm && (
          <form className="calendar-editor" key={calendarForm === 'new' ? 'new' : JSON.stringify([calendarForm.id, calendarForm.name, calendarForm.color])} onSubmit={submitCalendar}>
            <fieldset disabled={pending}>
              <legend>{calendarForm === 'new' ? 'New calendar' : 'Edit calendar'}</legend>
              <label>Calendar name<input name="name" required maxLength={128} autoFocus defaultValue={calendarForm === 'new' ? '' : calendarForm.name} /></label>
              {calendarForm !== 'new' && <label>Calendar color<input type="color" name="color" defaultValue={calendarForm.color} /></label>}
              {calendarFieldsChanged && <p role="status">The Calendar name or color changed. Reload the Calendar before saving.</p>}
              {calendarFieldsChanged && currentCalendar && <button className="secondary-button" type="button" onClick={() => {
                setCalendarForm(currentCalendar);
                setError('');
              }}>Reload Calendar</button>}
              <button className="primary-button" type="submit" disabled={!!calendarFieldsChanged}>Save calendar</button>
              <button className="secondary-button" type="button" onClick={closeForms}>Cancel</button>
            </fieldset>
          </form>
        )}
        {eventForm && (
          <form className="calendar-editor" key={editing?.id ?? 'new-event'} onSubmit={submitEvent}>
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
              <button className="secondary-button" type="button" onClick={closeForms}>Cancel</button>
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
        {calendars.isSuccess && events.isSuccess && (
          view === 'agenda' ? <AgendaList {...schedule} />
            : view === 'month' ? <MonthGrid {...schedule} {...{ date, onDay }} />
            : <TimeGrid {...schedule} {...{ now, onDay }} />
        )}
      </section>
    </PillarLayout>
  );
}
