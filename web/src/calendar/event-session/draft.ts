import { addCivilDays } from '../../lib/wall-clock';
import {
  ALARM_UNIT_MAX,
  alarmDraftToMinutes,
  minutesToAlarmValue,
  type AlarmDraft,
} from '../alarm-units';
import { selfAttendeeKey, splitEditableAttendees } from '../event-guests';
import type { CreateDraft, RecurrenceRule } from '../shared-rules';
import { convertWall, wallTime } from './timing';
import type {
  CalendarDraftMode,
  CalendarDraftTarget,
  CalendarEventDocument,
  CalendarEventDraftFields,
  CalendarEventEditSource,
  CalendarEventLinkedEmail,
  CalendarEventPatch,
  CreateCalendarEventBody,
  CreateEventSeed,
  NumericBoundsIssue,
  RecurrenceScope,
} from './types';

const WHOLE_NUMBER_RE = /^\d+$/;

function attendeeKey(email: string): string {
  const at = email.lastIndexOf('@') + 1;
  return email.slice(0, at) + email.slice(at).toLowerCase();
}

function splitAddresses(text: string): string[] {
  return text
    .split(/[,;\n]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function addAttendees(
  chosen: readonly string[],
  emails: readonly string[],
  excludedSelf: readonly string[] = [],
): string[] {
  const next = [...chosen];
  const seen = new Set(chosen.map(attendeeKey));
  const excludedKeys = new Set(excludedSelf.map(selfAttendeeKey).filter(Boolean));
  for (const email of emails) {
    if (excludedKeys.has(selfAttendeeKey(email))) continue;
    const key = attendeeKey(email);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(email);
  }
  return next;
}

function mergeAttendeesForPatch(
  guests: readonly string[],
  hiddenSelf: readonly string[],
  originalOrder?: readonly string[] | null,
): string[] {
  if (hiddenSelf.length === 0) return addAttendees([], guests);
  const hiddenByKey = new Map<string, string>();
  for (const email of hiddenSelf) {
    const key = selfAttendeeKey(email);
    if (key && !hiddenByKey.has(key)) hiddenByKey.set(key, email);
  }
  const wantedGuests = new Set(guests.map(attendeeKey));
  const merged: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (email: string) => {
    const key = attendeeKey(email);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(email);
  };
  for (const email of originalOrder ?? []) {
    const selfMatch = hiddenByKey.get(selfAttendeeKey(email));
    if (selfMatch) {
      pushUnique(selfMatch);
    } else if (wantedGuests.has(attendeeKey(email))) {
      pushUnique(email);
    }
  }
  for (const email of hiddenSelf) {
    pushUnique(email);
  }
  for (const email of guests) {
    if (hiddenByKey.has(selfAttendeeKey(email))) continue;
    pushUnique(email);
  }
  return merged;
}

export function createCalendarDraftFields(
  date: string,
  calendarID: string,
  timezone: string,
  event?: CalendarEventEditSource,
  alarmSource = event,
  linkedEmailSource?: CalendarEventLinkedEmail,
  attendeeStatuses = event?.attendee_statuses,
): CalendarEventDraftFields {
  const allDay = event?.start.length === 10;
  const linked = linkedEmailSource ?? event?.linked_email ?? alarmSource?.linked_email;
  const { guests, hiddenSelf } = splitEditableAttendees(event?.attendees, attendeeStatuses);
  return {
    summary: event?.summary ?? '',
    calendar_id: event?.calendar_id ?? calendarID,
    allDay,
    start: event?.wall_start || `${date}T09:00:00`,
    end: event?.wall_end ?? '',
    timezone: !event || allDay ? timezone : (event.timezone ?? ''),
    location: event?.location ?? '',
    conference_url: event?.conference_url ?? '',
    url: event?.url ?? '',
    description: event?.description ?? '',
    availability: event?.availability ?? 'busy',
    attendees: guests,
    hiddenSelfAttendees: hiddenSelf,
    attendeeText: '',
    alarms: (alarmSource?.alarm_offsets ?? []).map((alarm, index) => ({
      key: index + 1,
      position: alarm.position,
      ...minutesToAlarmValue(alarm.minutes_before),
    })),
    ...(linked
      ? {
          linkedEmail: {
            message_id: linked.message_id,
            subject: linked.subject,
            ...(linked.sender ? { sender: linked.sender } : {}),
            ...(linked.sent_at ? { sent_at: linked.sent_at } : {}),
            status: linked.status,
          },
        }
      : {}),
  };
}

/**
 * Builds the clean baseline used by Phone Back auto-save when creating a new
 * event. External Mail seeds are included so pressing Back without making edits
 * closes cleanly instead of creating an unconfirmed event; user-typed
 * quick-create text (`createDetails.summary` / `location`) is intentionally
 * omitted so expanding "More options" still auto-saves on Back.
 */
export function createPhoneCreateBaseline(
  dirtyBaseline: CalendarEventDraftFields,
  seed?: CreateEventSeed,
): CalendarEventDraftFields {
  if (!seed) return { ...dirtyBaseline };
  return {
    ...dirtyBaseline,
    ...(seed.title?.trim() ? { summary: seed.title.trim() } : {}),
    ...(seed.description?.trim() ? { description: seed.description.trim() } : {}),
    ...(seed.linkedEmail ? { linkedEmail: seed.linkedEmail } : {}),
    ...(seed.url?.trim() ? { url: seed.url.trim() } : {}),
    ...(seed.location?.trim() ? { location: seed.location.trim() } : {}),
  };
}

export function isSameCalendarDraftTarget(a: CalendarDraftTarget, b: CalendarDraftTarget): boolean {
  if (a === 'new' || b === 'new') return a === b;
  return a.id === b.id && (a.recurrence_id ?? '') === (b.recurrence_id ?? '');
}

export function areEditorFieldsDirty(
  fields: CalendarEventDraftFields,
  baseline: CalendarEventDraftFields,
): boolean {
  return (
    fields.summary !== baseline.summary ||
    fields.calendar_id !== baseline.calendar_id ||
    fields.allDay !== baseline.allDay ||
    fields.start !== baseline.start ||
    fields.end !== baseline.end ||
    fields.timezone !== baseline.timezone ||
    fields.location !== baseline.location ||
    fields.conference_url !== baseline.conference_url ||
    fields.url !== baseline.url ||
    fields.description !== baseline.description ||
    fields.availability !== baseline.availability ||
    fields.attendeeText.trim() !== baseline.attendeeText.trim() ||
    fields.attendees.join('\n') !== baseline.attendees.join('\n') ||
    JSON.stringify(fields.recurrence ?? null) !== JSON.stringify(baseline.recurrence ?? null) ||
    JSON.stringify(fields.alarms) !== JSON.stringify(baseline.alarms) ||
    (fields.linkedEmail?.message_id ?? '') !== (baseline.linkedEmail?.message_id ?? '')
  );
}

/**
 * Shell draft dirtiness for quickCreate: requires non-whitespace title/location
 * or a modified timing/calendar field so whitespace-only typing does not arm
 * the Navigation Rail dot or cross-Pillar unload guard.
 */
export function isQuickCreateShellDirty(draft: CreateDraft, before: CreateDraft): boolean {
  return (
    draft.summary.trim() !== '' ||
    (draft.location ?? '').trim() !== '' ||
    (draft.location ?? '') !== (before.location ?? '') ||
    draft.calendar_id !== before.calendar_id ||
    draft.day !== before.day ||
    draft.allDay !== before.allDay ||
    draft.start !== before.start ||
    draft.end !== before.end
  );
}

/**
 * Phone quick-create sheet close protection: also counts whitespace-only typed
 * text so stray outside taps and downward swipes do not discard in-progress input.
 */
export function isQuickCreatePhoneSheetDirty(draft: CreateDraft, before: CreateDraft): boolean {
  return (
    draft.summary.trim() !== '' ||
    draft.summary !== before.summary ||
    (draft.location ?? '').trim() !== '' ||
    (draft.location ?? '') !== (before.location ?? '') ||
    draft.day !== before.day ||
    draft.start !== before.start ||
    draft.end !== before.end ||
    draft.allDay !== before.allDay ||
    draft.calendar_id !== before.calendar_id
  );
}

/** Strict diff against initial values for quickEdit. */
export function isQuickEditDirty(draft: CreateDraft, before: CreateDraft): boolean {
  return (
    draft.summary !== before.summary ||
    (draft.location ?? '') !== (before.location ?? '') ||
    draft.calendar_id !== before.calendar_id ||
    draft.day !== before.day ||
    draft.allDay !== before.allDay ||
    draft.start !== before.start ||
    draft.end !== before.end
  );
}

export function isCalendarDraftDirty(
  fields: CalendarEventDraftFields,
  baseline: CalendarEventDraftFields,
  mode: CalendarDraftMode = 'quick',
  quick?: { draft: CreateDraft; before: CreateDraft },
  quickCreate?: { draft: CreateDraft; before: CreateDraft },
): boolean {
  if (mode === 'quickCreate' && quickCreate) {
    return isQuickCreateShellDirty(quickCreate.draft, quickCreate.before);
  }
  if (mode === 'quickEdit' && quick) {
    return isQuickEditDirty(quick.draft, quick.before);
  }
  return areEditorFieldsDirty(fields, baseline);
}

/**
 * Projects quick-edit form values back into full draft fields, moving edited
 * viewer clock times back into the event's original IANA timezone.
 */
export function quickEditToDraftFields(
  draft: CreateDraft,
  before: CreateDraft,
  original: CalendarEventDraftFields,
  viewerTimezone: string,
): CalendarEventDraftFields {
  const result: CalendarEventDraftFields = {
    ...original,
    summary: draft.summary,
    location: draft.location ?? '',
    calendar_id: draft.calendar_id,
  };
  const timingChanged =
    draft.day !== before.day ||
    draft.allDay !== before.allDay ||
    draft.start !== before.start ||
    draft.end !== before.end;
  if (!timingChanged) return result;
  if (draft.allDay) {
    return {
      ...result,
      allDay: true,
      start: draft.day,
      end: addCivilDays(draft.day, 1),
    };
  }
  const eventZone = original.allDay ? viewerTimezone : original.timezone;
  return {
    ...result,
    allDay: false,
    timezone: eventZone,
    start: convertWall(wallTime(draft.day, draft.start), viewerTimezone, eventZone),
    end: convertWall(wallTime(draft.day, draft.end), viewerTimezone, eventZone),
  };
}

/** Validates reminder offsets and recurrence numeric bounds in pure state. */
export function validateEditorNumericBounds(fields: {
  alarms: readonly AlarmDraft[];
  recurrence?: RecurrenceRule;
}): NumericBoundsIssue | undefined {
  const recurrence = fields.recurrence;
  if (recurrence && recurrence.frequency !== 'none') {
    if (recurrence.interval !== undefined) {
      if (
        !Number.isInteger(recurrence.interval) ||
        recurrence.interval < 1 ||
        recurrence.interval > 999
      ) {
        return {
          field: 'recurrence-interval',
          message: 'Repeat interval must be a whole number between 1 and 999.',
        };
      }
    }
    if (recurrence.count !== undefined) {
      if (!Number.isInteger(recurrence.count) || recurrence.count < 1 || recurrence.count > 10000) {
        return {
          field: 'recurrence-count',
          message: 'Occurrence count must be a whole number between 1 and 10,000.',
        };
      }
    }
  }
  for (const alarm of fields.alarms) {
    const trimmed = alarm.value.trim();
    const max = ALARM_UNIT_MAX[alarm.unit];
    if (!WHOLE_NUMBER_RE.test(trimmed)) {
      return {
        field: 'alarm',
        key: alarm.key,
        message: `Reminder must be a whole number between 0 and ${max}.`,
      };
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) {
      return {
        field: 'alarm',
        key: alarm.key,
        message: `Reminder must be a whole number between 0 and ${max}.`,
      };
    }
  }
  return undefined;
}

function buildDiffPayload(
  draft: CalendarEventDraftFields,
  original?: CalendarEventDraftFields,
  originalAttendeeOrder?: readonly string[] | null,
): Omit<CalendarEventPatch, 'linked_email_id'> {
  const visibleGuests = addAttendees(
    draft.attendees,
    splitAddresses(draft.attendeeText),
    draft.hiddenSelfAttendees,
  );
  const attendees = mergeAttendeesForPatch(
    visibleGuests,
    draft.hiddenSelfAttendees,
    originalAttendeeOrder,
  );
  const originalAttendees = original
    ? mergeAttendeesForPatch(
        original.attendees,
        original.hiddenSelfAttendees,
        originalAttendeeOrder,
      )
    : undefined;
  const alarmOffsets = draft.alarms.map(({ position, value, unit }) => ({
    ...(position !== undefined ? { position } : {}),
    minutes_before: alarmDraftToMinutes({ value, unit }),
  }));
  const originalAlarmOffsets = original?.alarms.map(({ position, value, unit }) => ({
    ...(position !== undefined ? { position } : {}),
    minutes_before: alarmDraftToMinutes({ value, unit }),
  }));
  const alarmsChanged = !original
    ? alarmOffsets.length > 0
    : JSON.stringify(alarmOffsets) !== JSON.stringify(originalAlarmOffsets);

  return {
    ...(alarmsChanged ? { alarm_offsets: alarmOffsets } : {}),
    ...(!original || original.calendar_id !== draft.calendar_id
      ? { calendar_id: draft.calendar_id }
      : {}),
    ...(!original || original.summary !== draft.summary ? { summary: draft.summary.trim() } : {}),
    ...(!original || original.start !== draft.start ? { start: draft.start } : {}),
    ...(!original || original.end !== draft.end ? { end: draft.end } : {}),
    ...(!original || original.timezone !== draft.timezone || original.allDay !== draft.allDay
      ? { timezone: draft.allDay ? '' : draft.timezone }
      : {}),
    ...(!original || original.location !== draft.location ? { location: draft.location } : {}),
    ...(!original || original.conference_url !== draft.conference_url
      ? { conference_url: draft.conference_url }
      : {}),
    ...(!original || original.url !== draft.url ? { url: draft.url } : {}),
    ...(!original || original.description !== draft.description
      ? { description: draft.description }
      : {}),
    ...(!original || original.availability !== draft.availability
      ? { availability: draft.availability }
      : {}),
    ...(!original || originalAttendees!.join('\n') !== attendees.join('\n') ? { attendees } : {}),
    ...(draft.recurrence ? { recurrence: draft.recurrence } : {}),
  };
}

export function buildCreateEventBody(draft: CalendarEventDraftFields): CreateCalendarEventBody {
  const base = buildDiffPayload(draft);
  return {
    ...base,
    calendar_id: draft.calendar_id,
    summary: draft.summary.trim(),
    start: draft.start,
    ...(draft.linkedEmail?.message_id ? { linked_email_id: draft.linkedEmail.message_id } : {}),
  };
}

export function buildEditPatchBody(
  draft: CalendarEventDraftFields,
  original: CalendarEventDraftFields,
  snapshot: Pick<CalendarEventDocument, 'attendees' | 'recurring'>,
  scope: RecurrenceScope,
  recurrenceID?: string,
): CalendarEventPatch {
  const base = buildDiffPayload(draft, original, snapshot.attendees);
  const scoped = Boolean(snapshot.recurring && recurrenceID);
  const wholeSeries = Boolean(snapshot.recurring && (!scoped || scope === 'series'));
  if (!scoped || wholeSeries) {
    const origID = original.linkedEmail?.message_id ?? '';
    const nextID = draft.linkedEmail?.message_id ?? '';
    if (origID !== nextID) {
      return { ...base, linked_email_id: nextID || null };
    }
  }
  return base;
}

export function hasNonEmptySeed(seed?: CreateEventSeed): boolean {
  if (!seed) return false;
  return Boolean(
    seed.title?.trim() ||
    seed.description?.trim() ||
    seed.linkedEmail ||
    seed.start?.trim() ||
    seed.url?.trim() ||
    seed.location?.trim() ||
    seed.locationSuggestion?.trim(),
  );
}

export function normalizeSeed(seed?: CreateEventSeed): CreateEventSeed | undefined {
  if (!seed) return undefined;
  const title = seed.title?.trim();
  const description = seed.description?.trim();
  const start = seed.start?.trim();
  const end = seed.end?.trim();
  const allDay = Boolean(start && seed.allDay);
  const timezone = start && !allDay ? seed.timezone?.trim() : undefined;
  const url = seed.url?.trim();
  const location = seed.location?.trim();
  const locationSuggestion = !location ? seed.locationSuggestion?.trim() : undefined;
  const normalized: CreateEventSeed = {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(seed.linkedEmail ? { linkedEmail: seed.linkedEmail } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(allDay ? { allDay: true } : {}),
    ...(timezone ? { timezone } : {}),
    ...(url ? { url } : {}),
    ...(location ? { location } : {}),
    ...(locationSuggestion ? { locationSuggestion } : {}),
    ...(seed.inferred ? { inferred: true } : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}
