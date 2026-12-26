import {
  isAPIError,
  newIdempotencyKey,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';

import {
  supportsCalendarRsvpV2,
  type CapabilitySource,
} from '@/auth/capabilities';
import { closeToast, showToast } from '@/surfaces';

export type CalendarTrashRestoreDocument = components['schemas']['CalendarTrashRestoreDocument'];
export type CalendarEventDocumentLike = components['schemas']['CalendarEventDocument'];

export interface LiveCalendarConnectionLike {
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
}

export interface HandleCalendarTrashRestoreOptions {
  readonly capabilities: CapabilitySource;
  readonly getLiveConnection: () => LiveCalendarConnectionLike;
  readonly onRsvpUpdated?: (updated: CalendarEventDocumentLike) => void | Promise<void>;
  readonly onInvalidate?: () => void | Promise<void>;
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

function isPreconditionFailed(error: unknown): boolean {
  if (isAPIError(error)) {
    return error.status === 412;
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    (error as { readonly status?: unknown }).status === 412
  );
}

/** Deterministic global toast ID for an event's persistent post-restore RSVP prompt. */
export function calendarRestoreRsvpToastId(eventId: string): string {
  return `calendar-restore-rsvp-${eventId}`;
}

/** Closes any open persistent post-restore RSVP toast for `eventId` (e.g. after answering or deleting elsewhere). */
export function dismissCalendarRestoreRsvpToast(eventId: string): void {
  if (!eventId) return;
  closeToast(calendarRestoreRsvpToastId(eventId));
}

/**
 * Handles structured restore reconciliation metadata returned by
 * `POST /api/v1/calendar/trash/{id}/restore` (Spec #1426):
 * - Gated cleanly on `calendar_rsvp_v2` so older Instances never emit false notices.
 * - If `organizer_cancelled` is true, displays a clear canceled notice (never
 *   `"Event restored"`) and skips the RSVP prompt toast.
 * - If `was_declined && !is_past && !organizer_cancelled`, displays a persistent
 *   multi-action `ToastHost` toast (`"Restored. You'd declined this."`) with
 *   `Accept`, `Maybe`, and `Keep private`, pre-generating one stable
 *   `Idempotency-Key` per action and retrying once after refetching ETag on HTTP 412.
 * - Preserves `reconciliation_incomplete` notices on past and non-declined restores.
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
      message: 'This event was canceled by the organizer.',
      detail: cleanTitle ? `"${cleanTitle}" was not restored.` : undefined,
    });
    return;
  }

  const incompleteDetail = restored.reconciliation_incomplete
    ? "Some newer organizer emails couldn't be checked."
    : undefined;

  if (!restored.was_declined || restored.is_past) {
    if (incompleteDetail) {
      showToast({
        id: `calendar-restore-incomplete-${restored.id}`,
        message: 'Event restored.',
        detail: incompleteDetail,
      });
    }
    return;
  }

  // Pre-generate one stable Idempotency-Key per action so retrying after a lost
  // response or 412 precondition conflict never emails the organizer twice.
  const actionKeys: Record<'accepted' | 'tentative', string> = {
    accepted: newIdempotencyKey(),
    tentative: newIdempotencyKey(),
  };
  let currentEtag: string | undefined = restored.etag || undefined;

  const sendUpdatedRsvp = async (status: 'accepted' | 'tentative') => {
    const live = options.getLiveConnection();
    if (!live.apiClient || live.isOffline) {
      throw new Error('Connect to update your RSVP.');
    }
    const idempotencyKey = actionKeys[status];
    const body = restored.recurrence_id
      ? {
          status,
          scope: 'occurrence' as const,
          recurrence_id: restored.recurrence_id,
        }
      : { status };

    const postResponse = async (etag: string | undefined) => {
      const res = await live.apiClient!.POST('/api/v1/calendar/events/{id}/response', {
        body,
        params: {
          path: { id: restored.id },
          header: {
            ...(etag ? { 'If-Match': etag } : {}),
            'Idempotency-Key': idempotencyKey,
          },
        },
      });
      return requireData(res);
    };

    let updated: CalendarEventDocumentLike;
    try {
      updated = await postResponse(currentEtag);
    } catch (err) {
      if (!isPreconditionFailed(err)) {
        throw err;
      }
      const freshRes = await live.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: {
          path: { id: restored.id },
          ...(restored.recurrence_id ? { query: { recurrence_id: restored.recurrence_id } } : {}),
        },
      });
      const fresh = requireData(freshRes);
      currentEtag = fresh.etag || undefined;
      updated = await postResponse(currentEtag);
    }

    currentEtag = updated.etag || currentEtag;
    await options.onRsvpUpdated?.(updated);
    await options.onInvalidate?.();
  };

  showToast({
    id: calendarRestoreRsvpToastId(restored.id),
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
