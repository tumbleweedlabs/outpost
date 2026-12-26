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
} from '../calendar/event-actions';
import { getCalendarEvent } from '../calendar/event-mutation';
import {
  calendarRestoreToastID,
  dismissCalendarRestoreToasts,
  trackCalendarRestoreToast,
  untrackCalendarRestoreToast,
} from '../calendar/restore-toast';
import { closeToast, showToast as showGlobalToast, type ToastOptions } from '../components/ui/toast';
import { formatSeriesTrashToast, formatSingleTrashToast } from '../components/ui/trash-toast';

export interface IdempotencyKeyTracker {
  getKey: (payload: unknown) => string;
  reset: () => void;
}

/**
 * Generates a stable UUID Idempotency-Key per serialized payload across retries
 * and clears it via `reset()` after success so subsequent declines never replay.
 */
export function createIdempotencyKeyTracker(generateKey: () => string = newIdempotencyKey): IdempotencyKeyTracker {
  let current: { serialized: string; key: string } | undefined;
  return {
    getKey(payload: unknown) {
      const serialized = JSON.stringify(payload);
      if (current?.serialized !== serialized) {
        current = { serialized, key: generateKey() };
      }
      return current.key;
    },
    reset() {
      current = undefined;
    },
  };
}

/** Shared toast ID matching Calendar's declined-restore RSVP toast so Mail & Calendar never stack duplicates. */
export const restoreToastID = calendarRestoreToastID;

/** Stable toast ID for a declined Mail invite Trash toast so Accept/Maybe or re-decline dismisses/replaces it cleanly. */
export function declineTrashToastID(trashID: string): string {
  return `mail-invite-decline-trash:${trashID}`;
}

export function dismissRestoreToastForEvent(eventID: string, recurrenceID?: string): void {
  dismissCalendarRestoreToasts(eventID, recurrenceID);
}

export function dismissDeclineTrashToast(trashID: string): void {
  closeToast(declineTrashToastID(trashID));
}

export function showMailDeclineTrashToast({
  title,
  isRecurringSeries,
  trashID,
  wasAlreadyTrashed = false,
  notify = true,
  showToast = showGlobalToast,
  onUndo,
}: {
  title: string;
  isRecurringSeries: boolean;
  trashID?: string;
  wasAlreadyTrashed?: boolean;
  notify?: boolean;
  showToast?: (options: ToastOptions) => string;
  onUndo: (trashID: string) => void;
}): string {
  if (wasAlreadyTrashed) {
    return showToast({
      message: notify ? 'Decline sent' : 'Declined',
    });
  }
  const trashCopy = isRecurringSeries
    ? formatSeriesTrashToast(title)
    : formatSingleTrashToast(title, 'event');
  return showToast({
    ...(trashID ? { id: declineTrashToastID(trashID) } : {}),
    ...trashCopy,
    ...(trashID
      ? {
          action: {
            label: 'Undo',
            run: () => onUndo(trashID),
          },
        }
      : {}),
  });
}

export function presentMailDeclineRestoreOutcome({
  restored,
  timezone,
  showToast = showGlobalToast,
  respondToRestored,
  newKey = newIdempotencyKey,
}: {
  restored: CalendarRestoreMetadata;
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
    fromUndo: true,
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
    const toastID = restoreToastID(restored.id, outcome.recurrenceID);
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
          run: () => respondToRestored(restored, 'accepted', outcome.scope, outcome.recurrenceID, acceptKey),
        },
        {
          label: 'Maybe',
          run: () => respondToRestored(restored, 'tentative', outcome.scope, outcome.recurrenceID, maybeKey),
        },
        {
          label: 'Keep private',
          variant: 'subtle',
          run: () => {},
        },
      ],
    });
  }
}

async function respondToRestoredEventFromMail(
  queryClient: QueryClient,
  userID: string,
  restored: CalendarRestoreMetadata,
  status: Exclude<EventResponseStatus, 'declined'>,
  scope: EventResponseScope | undefined,
  recurrenceID: string | undefined,
  idempotencyKey: string,
): Promise<void> {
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

    try {
      await sendWithETag(initialETag);
    } catch (firstFailure) {
      if (firstFailure instanceof APIError && firstFailure.status === 412) {
        const latest = await getCalendarEvent(restored.id, undefined, recurrenceID);
        await sendWithETag(latest.etag);
      } else {
        throw firstFailure;
      }
    }

    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['calendar', userID] }),
      queryClient.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
    ]);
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
 * Restores a Calendar Trash entry triggered by Undo on the Mail Invite Card
 * decline toast. Runs independently of the InviteCard's mount lifecycle so
 * switching emails or pillars while the toast is open still restores cleanly.
 */
export async function restoreDeclinedMailEvent({
  queryClient,
  userID,
  trashID,
  timezone,
}: {
  queryClient: QueryClient;
  userID: string;
  trashID: string;
  timezone?: string;
}): Promise<void> {
  try {
    const restored = requireData(
      await apiClient.POST('/api/v1/calendar/trash/{id}/restore', {
        params: { path: { id: trashID } },
      }),
    );
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['calendar', userID] }),
      queryClient.invalidateQueries({ queryKey: ['tasks', userID] }),
      queryClient.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
    ]);
    presentMailDeclineRestoreOutcome({
      restored,
      timezone,
      respondToRestored: (target, status, scope, recurrenceID, idempotencyKey) =>
        respondToRestoredEventFromMail(queryClient, userID, target, status, scope, recurrenceID, idempotencyKey),
    });
  } catch (failure) {
    showGlobalToast({
      message: 'Could not restore the event',
      detail: failure instanceof Error ? failure.message : undefined,
      tone: 'error',
    });
  }
}
