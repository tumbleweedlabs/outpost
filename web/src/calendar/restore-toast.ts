import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import {
  buildEventResponseBody,
  classifyCalendarRestoreOutcome,
  type CalendarRestoreMetadata,
  type EventResponseScope,
  type EventResponseStatus,
} from './event-actions';
import { getCalendarEvent } from './event-mutation';
import {
  closeToast,
  showToast as showGlobalToast,
  type ToastOptions,
} from '../components/ui/toast';

const activeRestoreToasts = new Map<string, Set<string>>();

/**
 * Shared deterministic toast ID for the persistent "Restored. You'd declined this."
 * toast across Calendar and Mail so cross-pillar responses or deletes dismiss it.
 */
export function calendarRestoreToastID(eventID: string, recurrenceID?: string): string {
  return `calendar-restore-declined:${eventID}:${recurrenceID ?? 'series'}`;
}

export function trackCalendarRestoreToast(eventID: string, toastID: string): void {
  let ids = activeRestoreToasts.get(eventID);
  if (!ids) {
    ids = new Set();
    activeRestoreToasts.set(eventID, ids);
  }
  ids.add(toastID);
}

export function untrackCalendarRestoreToast(eventID: string, toastID: string): void {
  const ids = activeRestoreToasts.get(eventID);
  if (!ids) return;
  ids.delete(toastID);
  if (ids.size === 0) activeRestoreToasts.delete(eventID);
}

/**
 * Dismisses any open declined-restore toast for `eventID` (series or occurrence)
 * regardless of whether it was opened from Calendar or Mail.
 */
export function dismissCalendarRestoreToasts(eventID: string, recurrenceID?: string): void {
  const ids = activeRestoreToasts.get(eventID);
  if (ids) {
    activeRestoreToasts.delete(eventID);
    for (const toastID of ids) {
      closeToast(toastID);
    }
  }
  closeToast(calendarRestoreToastID(eventID));
  if (recurrenceID) {
    closeToast(calendarRestoreToastID(eventID, recurrenceID));
  }
}

/**
 * Sends Accept / Maybe from a persistent post-restore RSVP toast with 412
 * ETag refresh retry and invalidates BOTH Calendar and Mail invitation caches.
 */
export async function respondToRestoredCalendarEvent({
  queryClient,
  userID,
  restored,
  status,
  scope,
  recurrenceID,
  idempotencyKey,
  onResponded,
}: {
  queryClient: QueryClient;
  userID: string;
  restored: CalendarRestoreMetadata;
  status: Exclude<EventResponseStatus, 'declined'>;
  scope: EventResponseScope | undefined;
  recurrenceID: string | undefined;
  idempotencyKey: string;
  onResponded?: (updated: components['schemas']['CalendarEventDocument']) => void;
}): Promise<components['schemas']['CalendarEventDocument']> {
  const body = buildEventResponseBody(status, scope, recurrenceID);
  const sendWithETag = async (etag: string) =>
    requireData(
      await apiClient.POST('/api/v1/calendar/events/{id}/response', {
        params: {
          path: { id: restored.id },
          header: {
            'If-Match': etag,
            'Idempotency-Key': idempotencyKey,
          },
        },
        body,
      }),
    );

  try {
    const cachedOccurrence = recurrenceID
      ? queryClient.getQueryData<components['schemas']['CalendarEventDocument']>([
          'calendar',
          userID,
          'event',
          restored.id,
          recurrenceID,
        ])
      : undefined;
    const cachedEvent = queryClient.getQueryData<components['schemas']['CalendarEventDocument']>([
      'calendar',
      userID,
      'event',
      restored.id,
    ]);
    const initialETag = cachedOccurrence?.etag ?? cachedEvent?.etag ?? restored.etag;

    let updated: components['schemas']['CalendarEventDocument'];
    try {
      updated = await sendWithETag(initialETag);
    } catch (firstFailure) {
      if (firstFailure instanceof APIError && firstFailure.status === 412) {
        const latest = await getCalendarEvent(restored.id, undefined, recurrenceID);
        updated = await sendWithETag(latest.etag);
      } else {
        throw firstFailure;
      }
    }

    onResponded?.(updated);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['calendar', userID] }),
      queryClient.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
    ]);
    return updated;
  } catch (failure) {
    showGlobalToast({
      message: 'Could not update your RSVP',
      detail: failure instanceof Error ? failure.message : undefined,
      tone: 'error',
    });
    throw failure;
  }
}

/**
 * Shared post-restore toast presenter for both Calendar and Mail so canceled
 * notices, persistent declined-restore Accept/Maybe/Keep private toasts, and
 * incomplete-reconciliation notices stay identical across pillars.
 */
export function presentCalendarRestoreOutcome({
  restored,
  fromUndo = false,
  timezone,
  showToast = showGlobalToast,
  respondToRestored,
  newKey = newIdempotencyKey,
}: {
  restored: CalendarRestoreMetadata;
  fromUndo?: boolean;
  timezone?: string;
  showToast?: (options: ToastOptions) => string;
  respondToRestored: (
    restored: CalendarRestoreMetadata,
    status: Exclude<EventResponseStatus, 'declined'>,
    scope: EventResponseScope | undefined,
    recurrenceID: string | undefined,
    idempotencyKey: string,
  ) => Promise<void>;
  newKey?: () => string;
}): void {
  const outcome = classifyCalendarRestoreOutcome(restored, {
    fromUndo,
    timezone,
  });
  if (outcome.kind === 'organizer_cancelled') {
    showToast({
      message: 'This event was canceled by the organizer',
      detail: restored.summary
        ? `"${restored.summary}" was not restored to your Calendar.`
        : 'It was not restored to your Calendar.',
    });
    return;
  }
  if (outcome.kind === 'declined_prompt') {
    const toastID = calendarRestoreToastID(restored.id, outcome.recurrenceID);
    const acceptKey = newKey();
    const maybeKey = newKey();
    trackCalendarRestoreToast(restored.id, toastID);
    showToast({
      id: toastID,
      message: "Restored. You'd declined this.",
      detail: outcome.reconciliationIncomplete
        ? 'Could not check all recent emails for organizer updates.'
        : undefined,
      duration: 0,
      onClose: () => untrackCalendarRestoreToast(restored.id, toastID),
      actions: [
        {
          label: 'Accept',
          run: () =>
            respondToRestored(restored, 'accepted', outcome.scope, outcome.recurrenceID, acceptKey),
        },
        {
          label: 'Maybe',
          run: () =>
            respondToRestored(restored, 'tentative', outcome.scope, outcome.recurrenceID, maybeKey),
        },
        {
          label: 'Keep private',
          variant: 'subtle',
          run: () => {},
        },
      ],
    });
    return;
  }
  if (!outcome.silent) {
    showToast({
      message: 'Event restored',
      detail: outcome.reconciliationIncomplete
        ? 'Could not check all recent emails for organizer updates.'
        : undefined,
    });
  }
}
