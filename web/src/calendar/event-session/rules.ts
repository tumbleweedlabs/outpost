import {
  isReceivedInvitation,
  isSoloCalendarEvent,
  selfAttendeeKey,
  type AttendeeStatusEntry,
  type EventGuestSummary,
} from '../event-guests';
import { getWritableCalendars } from '../shared-rules';
import type {
  CalendarEvent,
  CalendarEventDocument,
  CalendarMailAccount,
  CalendarResource,
  CalendarSenderIdentity,
  EventResponseScope,
  EventStartAction,
  GridTimeChange,
  LocalDeclineNotifyCapability,
  PreservedCalendarDraft,
  RecurrenceScope,
} from './types';

/** Scope choices for answering or declining a recurring Received Invitation. */
export const RECEIVED_RESPONSE_SCOPE_OPTIONS: readonly [EventResponseScope, string][] = [
  ['occurrence', 'This event only'],
  ['series', 'All events'],
];

/**
 * True when answering an invitation must ask whether to answer
 * "This event only" or "All events" (never "This and following").
 */
export function needsRecurringResponseScope(
  event: { recurring: boolean },
  recurrenceID?: string,
): boolean {
  return Boolean(event.recurring && recurrenceID);
}

/**
 * True when deleting an event must present the Outlook-style decline prompt
 * (Decline & send / Decline with a note… / Decline without notifying):
 * applies to Received Invitations whose status is not already `declined`.
 */
export function needsDeclinePromptOnDelete(
  event: EventGuestSummary,
  extraSelfEmails?: readonly string[],
): boolean {
  return isReceivedInvitation(event, extraSelfEmails) && event.participation !== 'declined';
}

/**
 * Scope-aware decline prompt check for deleting a recurring or single Received
 * Invitation. When deleting the whole series from an opened occurrence, checks
 * the series-level participation (treating unknown/loading series participation
 * as needing the prompt so a non-declined series is never silently dropped).
 */
export function needsDeclinePromptForScope(
  event: EventGuestSummary,
  {
    scoped,
    scope,
    seriesParticipation,
    extraSelfEmails,
  }: {
    scoped?: boolean;
    scope?: EventResponseScope | 'following';
    seriesParticipation?: string;
    extraSelfEmails?: readonly string[];
  } = {},
): boolean {
  if (!isReceivedInvitation(event, extraSelfEmails)) return false;
  if (scoped && scope === 'series') {
    return seriesParticipation !== 'declined';
  }
  return event.participation !== 'declined';
}

/**
 * Checks whether a local emailed Received Invitation has an outbound SMTP Mail
 * Account capable of emailing the organizer a decline reply. Synced calendars
 * notify through their provider and always allow notify choices.
 */
export function canNotifyOnLocalDecline({
  providerSynced,
  attendeeStatuses,
  accounts,
  identities,
  counterBlockedReason,
}: {
  providerSynced: boolean;
  attendeeStatuses?: readonly AttendeeStatusEntry[] | null;
  accounts?: readonly CalendarMailAccount[];
  identities?: readonly CalendarSenderIdentity[];
  counterBlockedReason?: string;
}): LocalDeclineNotifyCapability {
  if (providerSynced) {
    return { canNotify: true };
  }
  // Trust the server's exact receiving-account SMTP check first so a second
  // Mail Account sharing the same address never overrides a missing-SMTP guard.
  if (counterBlockedReason && /^Set up sending for /i.test(counterBlockedReason)) {
    const reason = counterBlockedReason.replace(
      /to propose a new time\.$/i,
      'to notify the organizer.',
    );
    return {
      canNotify: false,
      disabledReason: `${reason} You can still decline without notifying to move this event to Trash.`,
    };
  }
  if (accounts === undefined) {
    return { canNotify: true };
  }

  const selfEmails = new Set(
    (attendeeStatuses ?? [])
      .filter((entry) => entry.is_self)
      .map((entry) => selfAttendeeKey(entry.email))
      .filter(Boolean),
  );

  if (selfEmails.size > 0) {
    const accountByID = new Map(accounts.map((account) => [account.id, account]));
    const matchedAccounts: CalendarMailAccount[] = [];
    const seen = new Set<string>();
    const pushAccount = (account: CalendarMailAccount | undefined) => {
      if (!account || seen.has(account.id)) return;
      seen.add(account.id);
      matchedAccounts.push(account);
    };
    for (const identity of identities ?? []) {
      if (selfEmails.has(selfAttendeeKey(identity.email))) {
        pushAccount(accountByID.get(identity.account_id));
      }
    }
    for (const account of accounts) {
      if (selfEmails.has(selfAttendeeKey(account.email))) {
        pushAccount(account);
      }
    }

    if (matchedAccounts.length > 0) {
      const canSendMatched = matchedAccounts.some(
        (account) => account.has_smtp && account.state !== 'reauthorization_required',
      );
      if (!canSendMatched) {
        const primary = matchedAccounts[0]!;
        if (!primary.has_smtp) {
          return {
            canNotify: false,
            disabledReason: `Set up sending for ${primary.email} in Mail settings to notify the organizer. You can still decline without notifying to move this event to Trash.`,
          };
        }
        return {
          canNotify: false,
          disabledReason: `Reconnect ${primary.email} in Mail settings to notify the organizer. You can still decline without notifying to move this event to Trash.`,
        };
      }
      return { canNotify: true };
    }
  }

  const hasAnySMTP = accounts.some(
    (account) => account.has_smtp && account.state !== 'reauthorization_required',
  );
  if (!hasAnySMTP) {
    return {
      canNotify: false,
      disabledReason:
        'No outbound SMTP Mail Account is configured to notify the organizer. You can still decline without notifying to move this event to Trash.',
    };
  }

  return { canNotify: true };
}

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
