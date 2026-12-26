import { newIdempotencyKey } from '@outpost/api-client';

import {
  supportsCalendarRsvpV2,
  type CapabilitySource,
} from '@/auth/capabilities';
import { showToast } from '@/surfaces';

import {
  isReceivedInvitation,
  selfAttendeeKey,
  type EventGuestSummary,
} from './calendar-event-guests';
import {
  respondToCalendarEvent,
  type CalendarEventDocument,
  type CalendarLocalSmtpStatus,
  type CalendarTrashRestoreDocument,
  type LiveCalendarConnection,
} from './calendar-queries';

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

/**
 * True when an already-declined non-recurring Received Invitation has no
 * following Tasks and should move straight to Calendar Trash on Delete without
 * re-prompting to decline (Spec #1426).
 */
export function canDeleteAlreadyDeclinedImmediately(
  event: EventGuestSummary & {
    readonly recurring?: boolean;
    readonly following_task_count?: number;
  },
  extraSelfEmails?: readonly string[],
): boolean {
  return (
    !event.recurring &&
    isReceivedInvitation(event, extraSelfEmails) &&
    event.participation === 'declined' &&
    !(event.following_task_count && event.following_task_count > 0)
  );
}

/**
 * Reports whether a local emailed Received Invitation cannot notify the organizer
 * because no outbound SMTP Mail Account is configured (or the receiving account
 * lacks SMTP). Returns `false` if the accounts check has not completed so callers
 * never block notifications falsely.
 */
export function isLocalInviteSmtpUnavailable(
  smtpStatus: CalendarLocalSmtpStatus | null | undefined,
  selfEmails: readonly string[],
): boolean {
  if (!smtpStatus || !smtpStatus.checked) {
    return false;
  }
  if (!smtpStatus.hasOutboundSmtp) {
    return true;
  }
  const normalizedSelf = new Set(
    selfEmails.map((email) => selfAttendeeKey(email)).filter(Boolean),
  );
  if (normalizedSelf.size === 0) {
    return false;
  }
  const matchingAccounts = smtpStatus.accounts.filter((acc) =>
    normalizedSelf.has(selfAttendeeKey(acc.email)),
  );
  if (matchingAccounts.length === 0) {
    return false;
  }
  return !matchingAccounts.some((acc) => acc.has_smtp && acc.state === 'ready');
}

export interface HandleCalendarTrashRestoreOptions {
  readonly capabilities: CapabilitySource;
  readonly getLiveConnection: () => LiveCalendarConnection;
  readonly onRsvpUpdated?: (updated: CalendarEventDocument) => void | Promise<void>;
  readonly onInvalidate?: () => void | Promise<void>;
}

/**
 * Handles structured restore reconciliation metadata returned by
 * `POST /api/v1/calendar/trash/{id}/restore` (Spec #1426):
 * - Gated cleanly on `calendar_rsvp_v2` so older Instances never emit false notices.
 * - If `organizer_cancelled` is true, displays a clear canceled notice (never
 *   `"Event restored"`) and skips the RSVP prompt toast.
 * - If `was_declined && !is_past && !organizer_cancelled`, displays a persistent
 *   multi-action `ToastHost` toast (`"Restored. You'd declined this."`) with
 *   `Accept`, `Maybe`, and `Keep private`.
 * - If `is_past` is true, restores normally and skips the RSVP toast.
 */
export function handleCalendarTrashRestoreResult(
  restored: CalendarTrashRestoreDocument | null | undefined,
  options: HandleCalendarTrashRestoreOptions,
): void {
  if (!restored || !supportsCalendarRsvpV2(options.capabilities)) {
    return;
  }

  if (restored.organizer_cancelled) {
    const cleanTitle = restored.summary?.trim();
    showToast({
      id: `calendar-restore-cancelled-${restored.id}`,
      message: 'The organizer canceled this event.',
      detail: cleanTitle ? `"${cleanTitle}" was not restored.` : undefined,
    });
    return;
  }

  const incompleteDetail = restored.reconciliation_incomplete
    ? "Some newer organizer emails couldn't be checked."
    : undefined;

  if (!restored.was_declined) {
    return;
  }

  if (restored.is_past) {
    if (incompleteDetail) {
      showToast({
        id: `calendar-restore-past-${restored.id}`,
        message: 'Event restored.',
        detail: incompleteDetail,
      });
    }
    return;
  }

  const sendUpdatedRsvp = async (status: 'accepted' | 'tentative') => {
    const live = options.getLiveConnection();
    if (!live.apiClient || live.isOffline) {
      throw new Error('Connect to update your RSVP.');
    }
    const body = restored.recurrence_id
      ? {
          status,
          scope: 'occurrence' as const,
          recurrence_id: restored.recurrence_id,
        }
      : { status };
    const updated = await respondToCalendarEvent(live.apiClient, restored.id, body, {
      ifMatch: restored.etag || undefined,
      idempotencyKey: newIdempotencyKey(),
    });
    await options.onRsvpUpdated?.(updated);
    await options.onInvalidate?.();
  };

  showToast({
    id: `calendar-restore-rsvp-${restored.id}-${restored.recurrence_id || 'all'}`,
    message: "Restored. You'd declined this.",
    detail: incompleteDetail,
    persistent: true,
    duration: 0,
    actions: [
      {
        id: 'accept',
        label: 'Accept',
        tone: 'accent',
        run: () => sendUpdatedRsvp('accepted'),
        onError: (err) => {
          showToast({
            message: getErrorMessage(err, 'Could not update RSVP.'),
            tone: 'error',
          });
        },
      },
      {
        id: 'maybe',
        label: 'Maybe',
        tone: 'accent',
        run: () => sendUpdatedRsvp('tentative'),
        onError: (err) => {
          showToast({
            message: getErrorMessage(err, 'Could not update RSVP.'),
            tone: 'error',
          });
        },
      },
      {
        id: 'keep-private',
        label: 'Keep private',
        tone: 'secondary',
        run: () => {
          // Intentionally sends nothing to the organizer and leaves "You declined" beside Edit RSVP.
        },
      },
    ],
  });
}
