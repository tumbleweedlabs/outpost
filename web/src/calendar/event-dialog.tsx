import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { addDays, formatDate, formatMinutes, wallMinutes, type CalendarEvent, type CalendarResource, type TimeFormat } from './dates';
import { changeEventTiming, getCalendarEvent, patchCalendarEvent, type RecurrenceScope } from './event-mutation';
import type { GridCreateTime, GridTimeChange } from './event-timing';

import { AlarmEditor, type AlarmDraft } from './alarm-editor';
import { AttendeeField } from './attendee-field';
import { addAttendees, splitAddresses } from './attendees';
import { RecurrenceEditor, type RecurrenceRule } from './recurrence-editor';
import { ComposeLink, ComposeLinks } from '../mail/people/compose-link';
import { defaultSender, invitationPlan, InvitationStep, NoSenderNotice, planIsEmpty, planRecipients, useInvitationSenders, type InvitationPlan } from './invitation-step';

type EventDocument = components['schemas']['CalendarEventDocument'];
const editorTitles = {
  quick: 'New event', create: 'Event options', edit: 'Edit event', duplicate: 'Duplicate event', delete: 'Delete event?',
};
type Mode = keyof typeof editorTitles | 'details' | 'editScope' | 'invite';

/** What the grid's quick create carries into the full editor. */
export type CreateDetails = { summary: string; calendar_id: string; allDay: boolean };
type SavingMode = 'quick' | 'create' | 'edit' | 'delete';
// Changes attendees are told about: when, where, what, and who.
const noticedChanges = ['summary', 'start', 'end', 'timezone', 'location', 'url', 'recurrence', 'attendees'];
const scopeOptions: [RecurrenceScope, string][] = [
  ['occurrence', 'This occurrence'],
  ['following', 'This and following occurrences'],
  ['series', 'Entire series'],
];

function RecurrenceScopeField({ scope, onChange, seriesLocked }: {
  scope: RecurrenceScope;
  onChange: (scope: RecurrenceScope) => void;
  seriesLocked?: boolean;
}) {
  return (
    <fieldset className="calendar-recurrence-scope">
      <legend>Apply to</legend>
      {scopeOptions.map(([value, label]) => (
        <label className="calendar-event-all-day" key={value}>
          <input type="radio" name="recurrence-scope" value={value} checked={scope === value}
            disabled={value === 'series' && seriesLocked} onChange={() => onChange(value)} />
          {label}
        </label>
      ))}
    </fieldset>
  );
}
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
  attendees: string[];
  attendeeText: string;
  recurrence?: RecurrenceRule;
  alarms: AlarmDraft[];
};

type EventEditSource = Pick<CalendarEvent, 'start' | 'summary' | 'calendar_id'> & components['schemas']['Details'];

// Seconds show only for a time that has them, such as one synced from elsewhere.
function secondsStep(allDay: boolean, value: string) {
  return allDay || /T\d\d:\d\d(:00)?$/.test(value) ? undefined : 1;
}

function initialDraft(date: string, calendar: string, timezone: string, event?: EventEditSource, alarmSource = event): Draft {
  const allDay = event?.start.length === 10;
  return {
    summary: event?.summary ?? '', calendar_id: event?.calendar_id ?? calendar,
    allDay, start: event?.wall_start || date + 'T09:00:00',
    end: event?.wall_end ?? '', timezone: !event || allDay ? timezone : event.timezone ?? '',
    location: event?.location ?? '', url: event?.url ?? '', description: event?.description ?? '',
    availability: event?.availability ?? 'busy', attendees: event?.attendees ?? [], attendeeText: '',
    alarms: (alarmSource?.alarm_offsets ?? []).map((alarm, index) => ({
      key: index + 1, position: alarm.position, minutes: String(alarm.minutes_before),
    })),
  };
}

function payload(draft: Draft, original?: Draft) {
  const attendees = addAttendees(draft.attendees, splitAddresses(draft.attendeeText));
  const alarmOffsets = draft.alarms.map(({ position, minutes }) => ({ position, minutes_before: Number(minutes) }));
  const alarmsChanged = JSON.stringify(draft.alarms) !== JSON.stringify(original?.alarms ?? []);
  return {
    ...(alarmsChanged ? { alarm_offsets: alarmOffsets } : {}),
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
    ...(!original || original.attendees.join('\n') !== attendees.join('\n') ? { attendees } : {}),
    ...(draft.recurrence ? { recurrence: draft.recurrence } : {}),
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

type Participation = NonNullable<EventDocument['participation']>;
type Answer = Exclude<Participation, 'needs_action'>;

const answers: { status: Answer; label: string }[] = [
  { status: 'accepted', label: 'Accept' },
  { status: 'tentative', label: 'Maybe' },
  { status: 'declined', label: 'Decline' },
];

/**
 * The synced account's answer to an invitation. The provider sends the
 * response to the organizer, as it would from its own app.
 */
function InvitationResponse({ event, pending, respond }: { event: EventDocument; pending: boolean; respond: (status: Answer) => void }) {
  const id = useId();
  return <div className="calendar-event-response">
    <p id={id}>{event.participation === 'needs_action' ? 'You have not answered this invitation.' : 'Your answer'}
      {event.recurring && ' · applies to every occurrence'}</p>
    <div role="group" aria-labelledby={id} className="calendar-event-actions">
      {answers.map(({ status, label }) => <button key={status} type="button" className="secondary-button"
        aria-pressed={event.participation === status} aria-disabled={pending || undefined}
        onClick={() => { if (!pending && event.participation !== status) respond(status); }}>{label}</button>)}
    </div>
  </div>;
}

export function EventDialog({ selection, createTime, createDetails, timeChange, userID, calendars, date, timezone, timeZones, format, pending, error,
  onClose, onSaved, save, retryKey }: {
  selection: CalendarEvent | 'new';
  createTime?: GridCreateTime;
  createDetails?: CreateDetails;
  timeChange?: GridTimeChange;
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
  save: (action: () => Promise<void>, scope?: 'response') => Promise<void>;
  retryKey: (body: object) => string;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const calendarInput = useRef<HTMLSelectElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const cancelledAction = useRef<'edit' | 'delete' | null>(null);
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const writable = calendars.filter((calendar) => !calendar.read_only);
  const defaultCalendar = writable.find((calendar) => !calendar.hidden)?.id ?? writable[0]?.id ?? '';
  const [mode, setMode] = useState<Mode>(selection === 'new' ? (createDetails ? 'create' : 'quick') : timeChange ? 'editScope' : 'details');
  const [draft, setDraft] = useState(() => ({
    ...initialDraft(date, defaultCalendar, timezone), ...createTime,
    ...(createDetails && { summary: createDetails.summary, calendar_id: createDetails.calendar_id || defaultCalendar, allDay: createDetails.allDay }),
  }));
  const [snapshot, setSnapshot] = useState<EventDocument>();
  const [original, setOriginal] = useState<Draft>();
  const [scope, setScope] = useState<RecurrenceScope>('occurrence');
  const [sendStep, setSendStep] = useState<{ from: SavingMode; plan: InvitationPlan }>();
  const [senderID, setSenderID] = useState('');
  const sendButton = useRef<HTMLButtonElement>(null);
  const eventID = selection === 'new' ? '' : selection.id;
  const details = useQuery({
    queryKey: ['calendar', userID, 'event', eventID],
    enabled: !!eventID,
    queryFn: ({ signal }) => getCalendarEvent(eventID, signal),
  });
  const event = details.data;
  const recurring = event?.recurring ?? false;
  const occurrence = selection === 'new' ? undefined : selection.occurrence_details;
  const shown = occurrence && selection !== 'new' ? { ...selection, ...occurrence } : event;
  const recurrenceID = selection === 'new' ? undefined : selection.recurrence_id;
  const scoped = !!snapshot?.recurring && !!recurrenceID;
  const wholeSeries = !!snapshot?.recurring && (!scoped || scope === 'series');
  const alarmEditSource = wholeSeries || scope === 'following' ? snapshot : shown;
  const advancedSummary = wholeSeries && !snapshot?.recurrence ? snapshot?.recurrence_summary : undefined;
  const timingLocked = !!advancedSummary && !draft.recurrence;
  const full = mode === 'create' || mode === 'edit';
  const staleSelection = !!recurrenceID && selection !== 'new' && !!event && selection.etag !== event.etag;
  const readOnly = selection !== 'new' && !writable.some(({ id }) => id === (event?.calendar_id ?? selection.calendar_id));
  // Edits to a synced Calendar go to the provider account too.
  const eventCalendarID = selection === 'new' ? '' : event?.calendar_id ?? selection.calendar_id;
  const targetCalendarID = full || mode === 'duplicate' ? draft.calendar_id : eventCalendarID;
  const providerSynced = !!writable.find(({ id }) => id === targetCalendarID)?.sync_connection_id;
  // A grid change can apply to the series only when shifting the master is
  // valid: the rule is a plain one without detached occurrences, and a move
  // to another day does not leave the rule's fixed weekdays.
  const seriesLocked = !!timeChange && !!event && (!event.recurrence ||
    (timeChange.kind === 'move' && !!timeChange.newDay && !!event.recurrence.weekdays?.length));
  // Only the organizer emails attendees, and only from a local Calendar: a
  // synced Calendar's provider sends its own invitations.
  // Until the sending addresses load, an event that names its organizer
  // may be the User's own, so the save still asks.
  const organizer = mode === 'create' || mode === 'quick' ? undefined : snapshot?.organizer;
  const { senders, failed: sendersFailed } = useInvitationSenders(userID, organizer);
  const organizes = !providerSynced && (!organizer || senders?.length !== 0);
  const draftAttendees = addAttendees(draft.attendees, splitAddresses(draft.attendeeText));
  const noSender = full && organizes && senders?.length === 0 && draftAttendees.length > 0;
  const chosenSender = senders?.some(({ id }) => id === senderID) ? senderID : senders && defaultSender(senders)?.id || '';
  const title = mode === 'invite' ? 'Email the attendees?' : mode === 'details'
    ? (shown ?? (selection === 'new' ? undefined : selection))?.summary || 'Untitled event'
    : mode === 'editScope' ? 'Edit recurring event'
      : mode === 'duplicate' && readOnly ? (snapshot?.recurring ? 'Copy series to Calendar' : 'Copy to Calendar')
        : mode === 'duplicate' && snapshot?.recurring ? 'Duplicate series'
          : mode === 'delete' && scoped ? 'Delete recurring event?'
            : mode === 'edit' && wholeSeries ? 'Edit series' : editorTitles[mode];

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useLayoutEffect(() => {
    const action = cancelledAction.current === 'delete' ? deleteButton.current
      : cancelledAction.current === 'edit' ? editButton.current : null;
    const target = mode === 'details' ? (action ?? heading.current)
      : mode === 'editScope' ? heading.current
        : mode === 'delete' ? cancelButton.current
        : mode === 'invite' ? sendButton.current
        : mode === 'duplicate' ? calendarInput.current : titleInput.current;
    target?.focus();
    cancelledAction.current = null;
  }, [mode]);
  useLayoutEffect(() => {
    if (error) errorMessage.current?.focus();
  }, [error]);

  function update<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function updateRecurrence(recurrence?: RecurrenceRule) {
    if (recurrence || !advancedSummary || !snapshot) {
      update('recurrence', recurrence);
      return;
    }
    const original = initialDraft(date, snapshot.calendar_id, timezone, snapshot);
    setDraft((current) => ({
      ...current, recurrence, start: original.start, allDay: original.allDay, timezone: original.timezone,
      end: current.allDay === original.allDay ? current.end : original.end,
    }));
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

  function prepareEdit(source?: EventEditSource, alarmSource = source) {
    const next = initialDraft(date, defaultCalendar, timezone, source, alarmSource);
    setOriginal(next);
    setDraft(next);
    setMode('edit');
  }

  function openAction(next: 'edit' | 'duplicate' | 'delete') {
    if (!event || (readOnly && next !== 'duplicate')) return;
    setSnapshot(event);
    setScope(recurrenceID ? 'occurrence' : 'series');
    if (next === 'edit') {
      if (recurrenceID) setMode('editScope');
      else prepareEdit(event);
      return;
    }
    const draft = initialDraft(date, event.calendar_id, timezone, event);
    // A read-only source can only be copied, so start in a writable Calendar.
    if (readOnly) draft.calendar_id = defaultCalendar;
    setDraft(draft);
    setMode(next);
  }

  function dismiss() {
    if (pending) return;
    if (mode === 'invite' && sendStep) {
      setMode(sendStep.from);
      return;
    }
    if ((mode === 'delete' || mode === 'editScope') && !error && !timeChange) {
      cancelledAction.current = mode === 'delete' ? 'delete' : 'edit';
      setMode('details');
    } else onClose();
  }

  function submit(formEvent: FormEvent<HTMLFormElement>) {
    formEvent.preventDefault();
    if (readOnly && mode !== 'duplicate') return;
    if (mode === 'editScope') {
      if (timeChange) {
        if (selection !== 'new' && event && !staleSelection && (!seriesLocked || scope !== 'series')) {
          void save(async () => { await changeEventTiming(selection, event, timeChange, timezone, scope); });
        }
        return;
      }
      prepareEdit(scope === 'series' ? snapshot : shown, alarmEditSource);
      return;
    }
    if (mode === 'invite') {
      if (sendStep && chosenSender) commit(sendStep.from, { from: chosenSender, to: planRecipients(sendStep.plan) });
      return;
    }
    if (mode === 'duplicate') {
      commit(mode);
      return;
    }
    if (mode === 'details') return;
    const plan = invitationAsk(mode);
    // Without a sending address the event saves quietly, as the editor's
    // notice says. While the addresses load, the question waits for them.
    if (plan && senders?.length !== 0) {
      setSendStep({ from: mode, plan });
      setMode('invite');
      return;
    }
    commit(mode);
  }

  // Who this save would email, or undefined when it emails nobody.
  function invitationAsk(action: SavingMode): InvitationPlan | undefined {
    if (!organizes) return undefined;
    const before = action === 'edit' || action === 'delete' ? snapshot?.attendees ?? [] : [];
    const body: Record<string, unknown> = action === 'delete' ? {} : payload(draft, action === 'edit' ? original : undefined);
    const plan = invitationPlan(before, draftAttendees, {
      changed: noticedChanges.some((key) => key in body) || (action === 'delete' && !wholeSeries),
      deleting: action === 'delete' && (!snapshot?.recurring || wholeSeries),
    });
    return planIsEmpty(plan) ? undefined : plan;
  }

  // sending names the Sending Identity that emails the attendees, and the
  // attendees the User was shown, or is undefined to email nobody.
  function commit(action: SavingMode | 'duplicate', sending?: { from: string; to: string[] }) {
    const invitations = sending ? { send_invitations_from: sending.from, send_invitations_to: sending.to } : {};
    const query = { ...(!snapshot?.recurring ? {} : wholeSeries
      ? { scope: 'series' as const } : { scope, recurrence_id: recurrenceID }), ...invitations };
    void save(async () => {
      if (action === 'delete' && snapshot) {
        checkResponse(await apiClient.DELETE('/api/v1/calendar/events/{id}', {
          params: { path: { id: snapshot.id }, query, header: { 'If-Match': snapshot.etag } },
        }));
        return;
      }
      if (action === 'duplicate' && snapshot) {
        const body = { calendar_id: draft.calendar_id };
        onSaved(requireData(await apiClient.POST('/api/v1/calendar/events/{id}/duplicate', {
          body, params: { path: { id: snapshot.id }, header: {
            'If-Match': snapshot.etag,
            'Idempotency-Key': retryKey({ ...body, id: snapshot.id, etag: snapshot.etag }),
          } },
        })));
        return;
      }
      if (action === 'edit' && snapshot) {
        const body = payload(draft, original);
        if (Object.keys(body).length === 0) return;
        const edited = await patchCalendarEvent(snapshot, body, query);
        if (!snapshot.recurring) onSaved(edited);
        return;
      }
      const body = { ...payload(draft), calendar_id: draft.calendar_id };
      onSaved(requireData(await apiClient.POST('/api/v1/calendar/events', {
        body, params: { query: invitations, header: { 'Idempotency-Key': retryKey({ ...body, ...invitations }) } },
      })));
    });
  }

  const calendarField = (
    <label>Calendar<select ref={calendarInput} required value={draft.calendar_id} onChange={(change) => update('calendar_id', change.currentTarget.value)}>
      {writable.map(({ id: value, name }) => <option key={value} value={value}>{name}</option>)}
    </select></label>
  );
  const dateType = draft.allDay ? 'date' : 'datetime-local';
  const join = meetingHref(shown?.url);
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
          {staleSelection && <p role="status">This series changed. Close these details and select the occurrence again.</p>}
          {shown && (
            <dl className="calendar-event-details">
              <dt>Calendar</dt><dd>{calendars.find((calendar) => calendar.id === shown.calendar_id)?.name}{readOnly && ' · Read only'}</dd>
              <dt>Start</dt><dd><time dateTime={shown.start}>{detailTime(shown.wall_start, format, shown.timezone)}</time></dd>
              {shown.start.length === 10 ? shown.end > addDays(shown.start, 1) && <>
                <dt>Last day</dt><dd>{detailTime(addDays(shown.end, -1), format)}</dd>
              </> : shown.wall_end && <>
                <dt>End</dt><dd><time dateTime={shown.end}>{detailTime(shown.wall_end, format, shown.end_timezone)}</time></dd>
              </>}
              {shown.location && <><dt>Location</dt><dd>{shown.location}</dd></>}
              {shown.description && <><dt>Description</dt><dd className="calendar-event-description">{shown.description}</dd></>}
              <dt>Availability</dt><dd>{shown.availability === 'free' ? 'Free' : 'Busy'}</dd>
              {shown.organizer && <><dt>Organizer</dt><dd><ComposeLink address={shown.organizer} onOpen={onClose} /></dd></>}
              {!!shown.attendees?.length && <><dt>Attendees</dt><dd><ComposeLinks addresses={shown.attendees} onOpen={onClose} /></dd></>}
              {!!shown.alarm_offsets?.length && <><dt>Reminders</dt><dd>{shown.alarm_offsets
                .map(({ minutes_before }) => minutes_before === 0 ? 'At start' : minutes_before + ' min before start').join(', ')}</dd></>}
              {recurring && <><dt>Repeats</dt><dd>{event?.recurrence_summary || 'Recurring series'}</dd></>}
              {event?.sync_state && <><dt>Sync</dt><dd role="status">{event.sync_state === 'failed'
                ? 'Not sent to the provider yet. Outpost will retry' + (event.sync_detail ? ': ' + event.sync_detail : '.')
                : 'Waiting to send to the provider'}</dd></>}
            </dl>
          )}
          {shown && providerSynced && <p className="text-xs">Edits and deletes here also change this event on the provider.</p>}
          {event?.participation && !readOnly && !staleSelection && <InvitationResponse event={event} pending={pending}
            respond={(status) => void save(async () => {
              checkResponse(await apiClient.POST('/api/v1/calendar/events/{id}/response', {
                params: { path: { id: event.id }, header: { 'If-Match': event.etag } }, body: { status },
              }));
            }, 'response')} />}
          <div className="calendar-event-actions">
            {join && <a className="primary-button" href={join} target="_blank" rel="noopener noreferrer">Join meeting</a>}
            {event && !readOnly && <button className="secondary-button" type="button" ref={editButton} disabled={staleSelection} onClick={() => openAction('edit')}>
              Edit event
            </button>}
            {event && !!writable.length && <button className="secondary-button" type="button" onClick={() => openAction('duplicate')}>
              {readOnly ? (recurring ? 'Copy series to Calendar' : 'Copy to Calendar') : (recurring ? 'Duplicate series' : 'Duplicate event')}
            </button>}
            {event && <a className="secondary-button" href={`/api/v1/calendar/events/${event.id}/export`} download>
              {recurring ? 'Export series' : 'Export event'}
            </a>}
            {event && !readOnly && <button className="secondary-button" type="button" ref={deleteButton} disabled={staleSelection} onClick={() => openAction('delete')}>
              Delete event
            </button>}
            <button className="secondary-button" type="button" onClick={onClose}>Close</button>
          </div>
        </>
      ) : (
        <form onSubmit={submit} aria-busy={pending}>
          <fieldset disabled={pending} className="calendar-event-fields" aria-label={title}>
            {timeChange && <>
              <p>{timeChange.kind === 'move' ? 'New start' : 'New end'} · {detailTime(
                timeChange.kind === 'move' ? timeChange.start : timeChange.end, format, timezone,
              )}</p>
              {details.isPending && <p role="status">Loading series…</p>}
              {details.isError && <p role="alert">Could not load the series.</p>}
              {staleSelection && <p role="status">This series changed. Close this dialog and try again.</p>}
              {readOnly && <p role="status">This Calendar is read only.</p>}
              {seriesLocked && <small>To change the entire series, use the event editor.</small>}
            </>}
            {(mode === 'editScope' || (mode === 'delete' && scoped)) &&
              <RecurrenceScopeField scope={scope} onChange={setScope} seriesLocked={seriesLocked} />}
            {mode === 'invite' && sendStep ? <InvitationStep plan={sendStep.plan} senders={senders} failed={sendersFailed}
              senderID={chosenSender} onSender={setSenderID} />
              : mode === 'duplicate' ? calendarField : mode === 'delete' ? <>
              <p>{shown?.summary || 'Untitled event'}</p>
              {wholeSeries && <p>This deletes every occurrence in the series.</p>}
            </> : mode !== 'editScope' && (
              <>
                <label>Event title<input ref={titleInput} required maxLength={255} value={draft.summary} onChange={(change) => update('summary', change.currentTarget.value)} /></label>
                {(!scoped || scope !== 'occurrence') && calendarField}
                <label className="calendar-event-all-day"><input type="checkbox" checked={draft.allDay} disabled={timingLocked}
                  onChange={(change) => toggleAllDay(change.currentTarget.checked)} /> All day</label>
                <div className="calendar-event-times">
                  <label>Start<input type={dateType} step={secondsStep(draft.allDay, draft.start)} required value={draft.start} disabled={timingLocked}
                    onChange={(change) => update('start', normalizeWall(change.currentTarget.value))} /></label>
                  {(full || createTime?.end) && <label>End<input type={dateType} step={secondsStep(draft.allDay, draft.end)} value={draft.end}
                    aria-describedby={draft.allDay ? id + '-exclusive' : undefined}
                    onChange={(change) => update('end', normalizeWall(change.currentTarget.value))} /></label>}
                </div>
                {(full || createTime?.end) && draft.allDay && <small id={id + '-exclusive'}>The end date is the first day after the event.</small>}
                {full && !draft.allDay && <label>Event time zone<select value={draft.timezone} disabled={timingLocked} onChange={(change) => update('timezone', change.currentTarget.value)}>
                  <option value="">Floating (local wall time)</option>
                  {zoneOptions.map((zone) => <option key={zone}>{zone}</option>)}
                </select></label>}
                <label>Location<input value={draft.location} onChange={(change) => update('location', change.currentTarget.value)} /></label>
                {full && <>
                  {(!scoped || scope !== 'occurrence') && <RecurrenceEditor original={wholeSeries ? snapshot?.recurrence : undefined}
                    advancedSummary={scoped && scope === 'following' ? 'The remaining recurrence stays in effect.' : advancedSummary}
                    preserveLabel={scoped && scope === 'following' ? 'Keep remaining schedule' : undefined} start={draft.start}
                    onChange={updateRecurrence} />}
                  <AlarmEditor alarms={draft.alarms} otherAlarms={alarmEditSource?.other_alarms ?? 0}
                    onChange={(alarms) => update('alarms', alarms)} />
                  {mode === 'edit' && (wholeSeries || scope === 'following') && <p>Occurrences with their own reminders keep those reminders.</p>}
                  <label>Meeting URL<input inputMode="url" value={draft.url} onChange={(change) => update('url', change.currentTarget.value)} /></label>
                  <label>Description<textarea rows={3} value={draft.description} onChange={(change) => update('description', change.currentTarget.value)} /></label>
                  <label>Availability<select value={draft.availability} onChange={(change) => update('availability', change.currentTarget.value === 'free' ? 'free' : 'busy')}>
                    <option value="busy">Busy</option><option value="free">Free</option>
                  </select></label>
                  <AttendeeField userID={userID} attendees={draft.attendees} text={draft.attendeeText}
                    setAttendees={(change) => setDraft((current) => ({ ...current, attendees: change(current.attendees) }))}
                    setText={(attendeeText) => update('attendeeText', attendeeText)} />
                  {noSender && <NoSenderNotice />}
                </>}
              </>
            )}
            {providerSynced && <small>Saving sends this change to the provider account.</small>}
            {mode === 'invite' && sendStep ? <div className="calendar-event-actions">
              <button className="secondary-button" type="button" onClick={dismiss}>Back</button>
              <button className="secondary-button" type="button" onClick={() => commit(sendStep.from)}>Don't send</button>
              <button ref={sendButton} className="primary-button" type="submit" disabled={!chosenSender}>Send</button>
            </div> : <div className="calendar-event-actions">
              {mode === 'quick' && <button className="secondary-button" type="button" onClick={() => setMode('create')}>More options</button>}
              <button ref={cancelButton} className="secondary-button" type="button" onClick={dismiss}>Cancel</button>
              <button className="primary-button" type="submit"
                disabled={(readOnly && mode !== 'duplicate') || (!!timeChange && (!event || staleSelection || (seriesLocked && scope === 'series')))}>
                {timeChange ? 'Save changes' : mode === 'editScope' ? 'Continue' : mode === 'delete' ? wholeSeries ? 'Delete series' : 'Delete event'
                : mode === 'duplicate' ? title : wholeSeries ? 'Save series' : 'Save event'}</button>
            </div>}
          </fieldset>
        </form>
      )}
    </dialog>
  );
}
