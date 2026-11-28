import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { addDays, formatDate, formatMinutes, wallMinutes, type CalendarEvent, type CalendarResource, type TimeFormat } from './dates';

type EventDocument = components['schemas']['CalendarEventDocument'];
const editorTitles = {
  quick: 'New event', create: 'Event options', edit: 'Edit event', duplicate: 'Duplicate event', delete: 'Delete event?',
};
type Mode = keyof typeof editorTitles | 'details';
type Draft = {
  summary: string;
  calendar_id: string;
  allDay: boolean;
  start: string;
  end: string;
  timezone: string;
  location: string;
  url: string;
  description: string;
  availability: 'busy' | 'free';
  attendees: string;
};

function initialDraft(date: string, calendar: string, timezone: string, event?: EventDocument): Draft {
  const allDay = event?.start.length === 10;
  return {
    summary: event?.summary ?? '', calendar_id: event?.calendar_id ?? calendar,
    allDay, start: event?.wall_start || date + 'T09:00:00',
    end: event?.wall_end ?? '', timezone: !event || allDay ? timezone : event.timezone ?? '',
    location: event?.location ?? '', url: event?.url ?? '', description: event?.description ?? '',
    availability: event?.availability ?? 'busy', attendees: (event?.attendees ?? []).join(', '),
  };
}

function payload(draft: Draft, original?: Draft) {
  const attendees = draft.attendees.split(/[,\n]/).map((part) => part.trim()).filter(Boolean);
  return {
    ...(!original || original.calendar_id !== draft.calendar_id ? { calendar_id: draft.calendar_id } : {}),
    ...(!original || original.summary !== draft.summary ? { summary: draft.summary.trim() } : {}),
    ...(!original || original.start !== draft.start ? { start: draft.start } : {}),
    ...(!original || original.end !== draft.end ? { end: draft.end } : {}),
    ...(!original || original.timezone !== draft.timezone || original.allDay !== draft.allDay
      ? { timezone: draft.allDay ? '' : draft.timezone } : {}),
    ...(!original || original.location !== draft.location ? { location: draft.location } : {}),
    ...(!original || original.url !== draft.url ? { url: draft.url } : {}),
    ...(!original || original.description !== draft.description ? { description: draft.description } : {}),
    ...(!original || original.availability !== draft.availability ? { availability: draft.availability } : {}),
    ...(!original || original.attendees !== draft.attendees ? { attendees } : {}),
  };
}

function normalizeWall(value: string) {
  return value.length === 16 ? value + ':00' : value;
}

function meetingHref(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    // Imported events can have non-web or malformed URLs.
  }
}

function detailTime(value: string, format: TimeFormat, zone?: string) {
  const day = formatDate(value.slice(0, 10), { dateStyle: 'medium' });
  if (value.length === 10) return day;
  return [day, formatMinutes(wallMinutes(value), format), zone].filter(Boolean).join(' · ');
}

export function EventDialog({ selection, userID, calendars, date, timezone, timeZones, format, pending, error,
  onClose, onSaved, save, retryKey }: {
  selection: CalendarEvent | 'new';
  userID: string;
  calendars: CalendarResource[];
  date: string;
  timezone: string;
  timeZones: string[];
  format: TimeFormat;
  pending: boolean;
  error: string;
  onClose: () => void;
  onSaved: (event: EventDocument) => void;
  save: (action: () => Promise<void>) => Promise<void>;
  retryKey: (body: object) => string;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const calendarInput = useRef<HTMLSelectElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const cancelledDelete = useRef(false);
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const [mode, setMode] = useState<Mode>(selection === 'new' ? 'quick' : 'details');
  const [draft, setDraft] = useState(() => initialDraft(date, calendars[0]?.id ?? '', timezone));
  const [snapshot, setSnapshot] = useState<EventDocument>();
  const eventID = selection === 'new' ? '' : selection.id;
  const details = useQuery({
    queryKey: ['calendar', userID, 'event', eventID],
    enabled: !!eventID,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/calendar/events/{id}', {
      params: { path: { id: eventID } }, signal,
    })),
  });
  const event = details.data;
  const recurring = event?.recurring ?? false;
  const full = mode === 'create' || mode === 'edit';
  const title = mode === 'details'
    ? (event ?? (selection === 'new' ? undefined : selection))?.summary || 'Untitled event'
    : mode === 'duplicate' && snapshot?.recurring ? 'Duplicate series' : editorTitles[mode];

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useLayoutEffect(() => {
    const target = mode === 'details' ? (cancelledDelete.current ? deleteButton.current : heading.current)
      : mode === 'delete' ? cancelButton.current
        : mode === 'duplicate' ? calendarInput.current : titleInput.current;
    target?.focus();
    cancelledDelete.current = false;
  }, [mode]);
  useLayoutEffect(() => {
    if (error) errorMessage.current?.focus();
  }, [error]);

  function update<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function toggleAllDay(allDay: boolean) {
    setDraft((current) => {
      const startDay = current.start.slice(0, 10);
      const endDay = current.end.slice(0, 10);
      let end = '';
      if (endDay && allDay) {
        end = current.end.endsWith('T00:00:00') && endDay > startDay ? endDay : addDays(endDay, 1);
      } else if (endDay) {
        end = addDays(endDay, -1) + 'T10:00:00';
      }
      return {
        ...current, allDay, end,
        start: allDay || !startDay ? startDay : startDay + 'T09:00:00',
      };
    });
  }

  function openAction(next: 'edit' | 'duplicate' | 'delete') {
    if (!event) return;
    setSnapshot(event);
    setDraft(initialDraft(date, calendars[0]?.id ?? '', timezone, event));
    setMode(next);
  }

  function dismiss() {
    if (pending) return;
    if (mode === 'delete' && !error) {
      cancelledDelete.current = true;
      setMode('details');
    } else onClose();
  }

  function submit(formEvent: FormEvent<HTMLFormElement>) {
    formEvent.preventDefault();
    void save(async () => {
      if (mode === 'delete' && snapshot) {
        checkResponse(await apiClient.DELETE('/api/v1/calendar/events/{id}', {
          params: { path: { id: snapshot.id }, header: { 'If-Match': snapshot.etag } },
        }));
        return;
      }
      if (mode === 'duplicate' && snapshot) {
        const body = { calendar_id: draft.calendar_id };
        onSaved(requireData(await apiClient.POST('/api/v1/calendar/events/{id}/duplicate', {
          body, params: { path: { id: snapshot.id }, header: {
            'If-Match': snapshot.etag,
            'Idempotency-Key': retryKey({ ...body, id: snapshot.id, etag: snapshot.etag }),
          } },
        })));
        return;
      }
      if (mode === 'edit' && snapshot) {
        const body = payload(draft, initialDraft(date, draft.calendar_id, timezone, snapshot));
        if (Object.keys(body).length === 0) return;
        onSaved(requireData(await apiClient.PATCH('/api/v1/calendar/events/{id}', {
          body, params: { path: { id: snapshot.id }, header: { 'If-Match': snapshot.etag } },
        })));
        return;
      }
      const body = { ...payload(draft), calendar_id: draft.calendar_id };
      onSaved(requireData(await apiClient.POST('/api/v1/calendar/events', {
        body, params: { header: { 'Idempotency-Key': retryKey(body) } },
      })));
    });
  }

  const calendarField = (
    <label>Calendar<select ref={calendarInput} required value={draft.calendar_id} onChange={(change) => update('calendar_id', change.currentTarget.value)}>
      {calendars.map(({ id: value, name }) => <option key={value} value={value}>{name}</option>)}
    </select></label>
  );
  const dateType = draft.allDay ? 'date' : 'datetime-local';
  const join = meetingHref(event?.url);
  const importedZone = snapshot?.timezone;
  const zoneOptions = importedZone && !timeZones.includes(importedZone) ? [importedZone, ...timeZones] : timeZones;

  return (
    <dialog ref={dialog} className={full ? 'calendar-event-dialog calendar-event-dialog-full' : 'calendar-event-dialog'}
      aria-labelledby={id} onCancel={(event) => { event.preventDefault(); dismiss(); }}>
      <h2 id={id} ref={heading} tabIndex={-1}>{title}</h2>
      {error && <p role="alert" tabIndex={-1} ref={errorMessage}>{error}</p>}
      {mode === 'details' ? (
        <>
          {details.isPending && <p role="status">Loading event…</p>}
          {details.isError && <p role="alert">Could not load event details.</p>}
          {event && (
            <dl className="calendar-event-details">
              <dt>Calendar</dt><dd>{calendars.find((calendar) => calendar.id === event.calendar_id)?.name}</dd>
              <dt>Start</dt><dd><time dateTime={event.start}>{detailTime(event.wall_start, format, event.timezone)}</time></dd>
              {event.start.length === 10 ? event.end > addDays(event.start, 1) && <>
                <dt>Last day</dt><dd>{detailTime(addDays(event.end, -1), format)}</dd>
              </> : event.wall_end && <>
                <dt>End</dt><dd><time dateTime={event.end}>{detailTime(event.wall_end, format, event.end_timezone)}</time></dd>
              </>}
              {event.location && <><dt>Location</dt><dd>{event.location}</dd></>}
              {event.description && <><dt>Description</dt><dd className="calendar-event-description">{event.description}</dd></>}
              <dt>Availability</dt><dd>{event.availability === 'free' ? 'Free' : 'Busy'}</dd>
              {!!event.attendees?.length && <><dt>Attendees</dt><dd>{event.attendees.join(', ')}</dd></>}
              {recurring && <><dt>Repeats</dt><dd>Recurring series</dd></>}
            </dl>
          )}
          <div className="calendar-event-actions">
            {join && <a className="primary-button" href={join} target="_blank" rel="noopener noreferrer">Join meeting</a>}
            {event && !recurring && <button className="secondary-button" type="button" onClick={() => openAction('edit')}>Edit event</button>}
            {event && !!calendars.length && <button className="secondary-button" type="button" onClick={() => openAction('duplicate')}>
              {recurring ? 'Duplicate series' : 'Duplicate event'}
            </button>}
            {event && !recurring && <button ref={deleteButton} className="secondary-button" type="button" onClick={() => openAction('delete')}>Delete event</button>}
            <button className="secondary-button" type="button" onClick={onClose}>Close</button>
          </div>
        </>
      ) : (
        <form onSubmit={submit} aria-busy={pending}>
          <fieldset disabled={pending} className="calendar-event-fields">
            {mode === 'duplicate' ? calendarField : mode === 'delete' ? <p>{snapshot?.summary || 'Untitled event'}</p> : (
              <>
                <label>Event title<input ref={titleInput} required maxLength={255} value={draft.summary} onChange={(change) => update('summary', change.currentTarget.value)} /></label>
                {calendarField}
                <label className="calendar-event-all-day"><input type="checkbox" checked={draft.allDay}
                  onChange={(change) => toggleAllDay(change.currentTarget.checked)} /> All day</label>
                <div className="calendar-event-times">
                  <label>Start<input type={dateType} step={draft.allDay ? undefined : 1} required value={draft.start}
                    onChange={(change) => update('start', normalizeWall(change.currentTarget.value))} /></label>
                  {full && <label>End<input type={dateType} step={draft.allDay ? undefined : 1} value={draft.end}
                    aria-describedby={draft.allDay ? id + '-exclusive' : undefined}
                    onChange={(change) => update('end', normalizeWall(change.currentTarget.value))} /></label>}
                </div>
                {full && draft.allDay && <small id={id + '-exclusive'}>The end date is the first day after the event.</small>}
                {full && !draft.allDay && <label>Event time zone<select value={draft.timezone} onChange={(change) => update('timezone', change.currentTarget.value)}>
                  <option value="">Floating (local wall time)</option>
                  {zoneOptions.map((zone) => <option key={zone}>{zone}</option>)}
                </select></label>}
                <label>Location<input value={draft.location} onChange={(change) => update('location', change.currentTarget.value)} /></label>
                {full && <>
                  <label>Meeting URL<input inputMode="url" value={draft.url} onChange={(change) => update('url', change.currentTarget.value)} /></label>
                  <label>Description<textarea rows={3} value={draft.description} onChange={(change) => update('description', change.currentTarget.value)} /></label>
                  <label>Availability<select value={draft.availability} onChange={(change) => update('availability', change.currentTarget.value === 'free' ? 'free' : 'busy')}>
                    <option value="busy">Busy</option><option value="free">Free</option>
                  </select></label>
                  <label>Attendee addresses<textarea rows={2} spellCheck={false} value={draft.attendees} aria-describedby={id + '-attendees'}
                    onChange={(change) => update('attendees', change.currentTarget.value)} /></label>
                  <small id={id + '-attendees'}>Separate email addresses with commas or line breaks.</small>
                </>}
              </>
            )}
            <div className="calendar-event-actions">
              {mode === 'quick' && <button className="secondary-button" type="button" onClick={() => setMode('create')}>More options</button>}
              <button ref={cancelButton} className="secondary-button" type="button" onClick={dismiss}>Cancel</button>
              <button className="primary-button" type="submit">{mode === 'delete' ? 'Delete event'
                : mode === 'duplicate' ? title : 'Save event'}</button>
            </div>
          </fieldset>
        </form>
      )}
    </dialog>
  );
}
