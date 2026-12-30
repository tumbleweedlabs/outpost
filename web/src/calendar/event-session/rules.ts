import { isReceivedInvitation, isSoloCalendarEvent, type EventGuestSummary } from '../event-guests';
import { getWritableCalendars } from '../shared-rules';
import type {
  CalendarEvent,
  CalendarEventDocument,
  CalendarResource,
  EventStartAction,
  GridTimeChange,
  PreservedCalendarDraft,
  RecurrenceScope,
} from './types';

/** True when the calendar holding this event is read-only or not among writable calendars. */
export function isCalendarEventReadOnly(
  calendarID: string,
  calendars: readonly CalendarResource[],
): boolean {
  return !calendars.some((calendar) => calendar.id === calendarID && !calendar.read_only);
}

/** Whether the session may enter `action` given the event's read-only and writable-calendar rules. */
export function canStartEventAction(
  action: EventStartAction,
  rules: { readOnly: boolean; hasWritableCalendar: boolean },
): boolean {
  if (action === 'duplicate') return rules.hasWritableCalendar;
  return !rules.readOnly;
}

/**
 * Computes private session-level eligibility flags for an event on the given
 * calendar list (used by `details`, `editScope`, `duplicate`, and `delete`).
 */
export function getSessionEventRules(
  calendarID: string,
  calendars: readonly CalendarResource[],
): { readOnly: boolean; hasWritableCalendar: boolean; writable: CalendarResource[] } {
  const writable = getWritableCalendars(calendars);
  return {
    writable,
    readOnly: isCalendarEventReadOnly(calendarID, calendars),
    hasWritableCalendar: writable.length > 0,
  };
}

/**
 * Solo events (0 external guests, not a received invitation) and already-declined
 * non-recurring Received Invitations (with no following tasks) delete immediately
 * with an Undo toast. Non-declined Received Invitations prompt with Outlook-style
 * decline choices, recurring events ask for scope, Sent Invitations confirm first,
 * and events with following tasks ask whether to keep or delete them.
 */
export function canDeleteEventImmediately(
  event: EventGuestSummary & {
    recurring: boolean;
    following_task_count?: number;
  },
  extraSelfEmails?: readonly string[],
): boolean {
  const alreadyDeclinedReceived =
    isReceivedInvitation(event, extraSelfEmails) && event.participation === 'declined';
  return (
    !event.recurring &&
    (isSoloCalendarEvent(event, extraSelfEmails) || alreadyDeclinedReceived) &&
    !(event.following_task_count && event.following_task_count > 0)
  );
}

/** True when a recurring occurrence selection has a different ETag than its loaded snapshot. */
export function isStaleOccurrenceSelection(
  selection: Pick<CalendarEvent, 'etag' | 'recurrence_id'>,
  snapshot?: Pick<CalendarEventDocument, 'etag'>,
): boolean {
  return Boolean(selection.recurrence_id && snapshot && selection.etag !== snapshot.etag);
}

/**
 * A recurring grid drag can apply to the entire series only when shifting the
 * master is valid: the rule is a plain editable rule (not advanced/opaque), and
 * a move to another day does not leave the rule's fixed weekdays.
 */
export function isSeriesLockedForGridTimeChange(
  snapshot: Pick<CalendarEventDocument, 'recurrence'> | undefined,
  timeChange?: GridTimeChange,
): boolean {
  return Boolean(
    timeChange &&
    snapshot &&
    (!snapshot.recurrence ||
      (timeChange.kind === 'move' &&
        Boolean(timeChange.newDay) &&
        Boolean(snapshot.recurrence.weekdays?.length))),
  );
}

/**
 * Clears `preservedDraft` strictly when a delete/decline covers its target:
 * - Single-occurrence delete clears only that occurrence's draft (never a whole-series draft).
 * - Whole-series or non-recurring delete clears any draft on that event/series.
 * - "This and following" delete clears drafts on that series at or after the split
 *   (`recurrence_id >= split`) or on the whole series (`scope === 'series'`), leaving
 *   earlier occurrences and unrelated events intact.
 */
export function clearPreservedDraftForDelete(
  preserved: PreservedCalendarDraft | null,
  target: {
    eventID: string;
    scope?: RecurrenceScope;
    recurrenceID?: string;
  },
): PreservedCalendarDraft | null {
  if (!preserved || preserved.selection === 'new') return preserved;
  if (preserved.selection.id !== target.eventID) return preserved;

  // Non-recurring or whole-series delete covers any draft on this event/series.
  if (!target.scope || target.scope === 'series' || !target.recurrenceID) {
    return null;
  }

  if (target.scope === 'occurrence') {
    if (preserved.scope === 'series') return preserved;
    return preserved.selection.recurrence_id === target.recurrenceID ? null : preserved;
  }

  // target.scope === 'following'
  if (preserved.scope === 'series' || !preserved.selection.recurrence_id) {
    return null;
  }
  return preserved.selection.recurrence_id >= target.recurrenceID ? null : preserved;
}
