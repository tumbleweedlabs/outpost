import type { components } from '../api/schema';
import {
  addCivilDays,
  formatWallDateTimeUTC,
  parseCivilDateUTC,
  parseWallDateTimeUTC,
  toStrictWallClock,
} from '../lib/wall-clock';

type CalendarResource = components['schemas']['CalendarResource'];

export type EventResponseStatus = 'accepted' | 'tentative' | 'declined';
export type EventResponseScope = 'occurrence' | 'series';

export interface EventDeclineOptions {
  notify: boolean;
  comment?: string;
}

export interface CalendarRestoreMetadata {
  id: string;
  etag: string;
  summary: string;
  start: string;
  end: string;
  recurring: boolean;
  recurrence_id?: string;
  occurrence_details?: {
    wall_start?: string;
    wall_end?: string;
  };
  was_declined: boolean;
  is_past: boolean;
  organizer_cancelled: boolean;
  reconciliation_incomplete?: boolean;
}

export type GridTimeChange =
  | { kind: 'move'; start: string; newDay?: boolean }
  | { kind: 'resize'; end: string };

export type GridCreateTime = { start: string; end?: string };

/** A new event being placed on the time grid, before it is saved. */
export type CreateDraft = {
  day: string;
  /** Minutes after midnight. The end can be 1440, midnight after the day. */
  start: number;
  end: number;
  allDay: boolean;
  summary: string;
  location?: string;
  /** Dismissed title-to-location keys carried forward when expanding to Full editor. */
  dismissedTitleLocations?: string[];
  calendar_id: string;
};

export type RecurrenceRule = components['schemas']['RecurrenceRule'];

interface EventResponseBody {
  status: EventResponseStatus;
  scope?: EventResponseScope;
  recurrence_id?: string;
  notify?: boolean;
  comment?: string;
}

type CalendarRestoreOutcome =
  | { kind: 'organizer_cancelled' }
  | {
      kind: 'declined_prompt';
      scope?: EventResponseScope;
      recurrenceID?: string;
      reconciliationIncomplete: boolean;
    }
  | {
      kind: 'restored';
      silent: boolean;
      reconciliationIncomplete: boolean;
    };

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Returns calendars the current user can create or edit events in. */
export function getWritableCalendars(calendars: readonly CalendarResource[]): CalendarResource[] {
  return calendars.filter((calendar) => !calendar.read_only);
}

/**
 * Picks the User's Default Calendar when it is writable, otherwise falls back
 * to the first visible writable calendar, then any writable calendar.
 */
export function getDefaultCalendarID(
  calendars: readonly CalendarResource[],
  preferredID?: string,
): string {
  const writable = getWritableCalendars(calendars);
  if (preferredID) {
    const preferred = writable.find((calendar) => calendar.id === preferredID);
    if (preferred) return preferred.id;
  }
  return writable.find((calendar) => !calendar.hidden)?.id ?? writable[0]?.id ?? '';
}

/** Returns local, writable calendars that can save emailed invitations. */
export function getInvitationCalendars(calendars: readonly CalendarResource[]): CalendarResource[] {
  return calendars.filter((calendar) => !calendar.read_only && !calendar.sync_connection_id);
}

/**
 * Resolves the calendar for answering an emailed invitation:
 * 1. Explicit pick for this message (if eligible)
 * 2. User's Default Calendar (if writable and local)
 * 3. Last picked invitation calendar (if writable and local)
 * 4. First local writable calendar
 */
export function resolveInvitationCalendarID(
  calendars: readonly CalendarResource[],
  options: { picked?: string; defaultID?: string; lastPickedID?: string } = {},
): string {
  const choices = getInvitationCalendars(calendars);
  for (const candidate of [options.picked, options.defaultID, options.lastPickedID]) {
    if (candidate && choices.some((calendar) => calendar.id === candidate)) {
      return candidate;
    }
  }
  return choices[0]?.id ?? '';
}

/** True when the User has already answered a Received Invitation (collapses to `<status> · Edit RSVP`). */
export function isAnsweredParticipation(
  status?: EventResponseStatus | 'needs_action' | string,
): status is EventResponseStatus {
  return status === 'accepted' || status === 'tentative' || status === 'declined';
}

/** Compact Event Detail status label shown beside "Edit RSVP" for answered Received Invitations. */
export function selfParticipationStatusLabel(
  status?: EventResponseStatus | 'needs_action' | string,
): string {
  switch (status) {
    case 'accepted':
      return "You're going";
    case 'tentative':
      return 'Maybe';
    case 'declined':
      return 'You declined';
    default:
      return '';
  }
}

/**
 * Builds the POST /api/v1/calendar/events/{id}/response request body.
 * Series and non-recurring answers omit recurrence_id because the backend
 * rejects recurrence_id unless scope is 'occurrence'.
 */
export function buildEventResponseBody(
  status: EventResponseStatus,
  scope?: EventResponseScope,
  recurrenceID?: string,
  decline?: EventDeclineOptions,
): EventResponseBody {
  const base: EventResponseBody =
    scope === 'occurrence' && recurrenceID
      ? { status, scope: 'occurrence', recurrence_id: recurrenceID }
      : scope === 'series'
        ? { status, scope: 'series' }
        : { status };

  if (status === 'declined' && decline) {
    base.notify = decline.notify;
    const trimmed = decline.notify ? decline.comment?.trim() : '';
    if (trimmed) {
      base.comment = trimmed;
    }
  }
  return base;
}

function isRestoredEventPastByClock(
  restored: Pick<CalendarRestoreMetadata, 'start' | 'end'>,
  nowMs: number,
  timezone?: string,
): boolean {
  const end = restored.end || restored.start;
  if (!end) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    try {
      const today = timezone
        ? toStrictWallClock(nowMs, timezone).slice(0, 10)
        : new Date(nowMs).toISOString().slice(0, 10);
      return end <= today;
    } catch {
      return end <= new Date(nowMs).toISOString().slice(0, 10);
    }
  }
  if (/(?:Z|[+-]\d{2}:\d{2})$/.test(end)) {
    const endMs = Date.parse(end);
    return !Number.isNaN(endMs) && endMs <= nowMs;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(end)) {
    const normalized = end.length === 16 ? `${end}:00` : end.slice(0, 19);
    try {
      const nowWall = timezone
        ? toStrictWallClock(nowMs, timezone).slice(0, 19)
        : new Date(nowMs).toISOString().slice(0, 19);
      return normalized <= nowWall;
    } catch {
      return normalized <= new Date(nowMs).toISOString().slice(0, 19);
    }
  }
  return false;
}

/**
 * Classifies the UI response to POST /api/v1/calendar/trash/{id}/restore:
 * - Organizer-canceled events inform the user and never show a false restore or RSVP toast.
 * - Non-past declined events show the persistent "Restored. You'd declined this." RSVP toast.
 * - Past or non-declined events skip the RSVP toast.
 */
export function classifyCalendarRestoreOutcome(
  restored: CalendarRestoreMetadata,
  options: { fromUndo?: boolean; nowMs?: number; timezone?: string } = {},
): CalendarRestoreOutcome {
  if (restored.organizer_cancelled) {
    return { kind: 'organizer_cancelled' };
  }
  const isPast =
    Boolean(restored.is_past) ||
    isRestoredEventPastByClock(restored, options.nowMs ?? Date.now(), options.timezone);
  if (restored.was_declined && !isPast) {
    return {
      kind: 'declined_prompt',
      scope: restored.recurrence_id ? 'occurrence' : restored.recurring ? 'series' : undefined,
      recurrenceID: restored.recurrence_id || undefined,
      reconciliationIncomplete: Boolean(restored.reconciliation_incomplete),
    };
  }
  return {
    kind: 'restored',
    silent: Boolean(options.fromUndo),
    reconciliationIncomplete: Boolean(restored.reconciliation_incomplete),
  };
}

/**
 * Returns the positive duration of a valid Start/End pair (in civil days for
 * all-day events, or milliseconds for timed events), or `undefined` when either
 * endpoint is missing, invalid, or End is at/before Start.
 */
export function validEventDuration(
  start: string,
  end: string,
  allDay: boolean,
): number | undefined {
  if (!start || !end) return undefined;
  if (allDay) {
    const startMs = parseCivilDateUTC(start);
    const endMs = parseCivilDateUTC(end);
    if (startMs === undefined || endMs === undefined) return undefined;
    const days = Math.round((endMs - startMs) / DAY_MS);
    return days > 0 ? days : undefined;
  }
  const startMs = parseWallDateTimeUTC(start);
  const endMs = parseWallDateTimeUTC(end);
  if (startMs === undefined || endMs === undefined) return undefined;
  const diff = endMs - startMs;
  return diff > 0 ? diff : undefined;
}

/**
 * Shifts `prevEnd` by the event's current duration when `Start` changes so
 * `End` moves with `Start` and never ends up before `Start`.
 *
 * - Keeps empty `prevEnd` empty (no explicit end).
 * - Leaves `prevEnd` unchanged when `nextStart` is empty or partial/invalid.
 * - Uses civil-day arithmetic for all-day events (DST-safe).
 * - Uses wall-clock arithmetic for timed events.
 * - Falls back to `preservedDuration` when `prevStart` was temporarily cleared
 *   while typing, or to 1 day / 1 hour when `prevEnd` was manually placed at or
 *   before `prevStart`.
 */
export function shiftEndForStartChange(
  prevStart: string,
  prevEnd: string,
  nextStart: string,
  allDay: boolean,
  preservedDuration?: number,
): string {
  if (!prevEnd) return '';
  if (allDay) {
    if (parseCivilDateUTC(nextStart) === undefined) return prevEnd;
    const prevStartMs = parseCivilDateUTC(prevStart);
    const prevEndMs = parseCivilDateUTC(prevEnd);
    let days: number;
    if (prevStartMs !== undefined && prevEndMs !== undefined) {
      const diff = Math.round((prevEndMs - prevStartMs) / DAY_MS);
      days = diff > 0 ? diff : 1;
    } else if (preservedDuration !== undefined && preservedDuration > 0) {
      days = Math.round(preservedDuration);
    } else {
      days = 1;
    }
    return addCivilDays(nextStart, days);
  }
  const nextStartMs = parseWallDateTimeUTC(nextStart);
  if (nextStartMs === undefined) return prevEnd;
  const prevStartMs = parseWallDateTimeUTC(prevStart);
  const prevEndMs = parseWallDateTimeUTC(prevEnd);
  let durationMs: number;
  if (prevStartMs !== undefined && prevEndMs !== undefined) {
    const diff = prevEndMs - prevStartMs;
    durationMs = diff > 0 ? diff : HOUR_MS;
  } else if (preservedDuration !== undefined && preservedDuration > 0) {
    durationMs = preservedDuration;
  } else {
    durationMs = HOUR_MS;
  }
  return formatWallDateTimeUTC(nextStartMs + durationMs) ?? prevEnd;
}
