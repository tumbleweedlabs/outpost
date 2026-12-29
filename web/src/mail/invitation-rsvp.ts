import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { requireData } from '../api/result';
import type {
  CalendarRestoreMetadata,
  EventResponseScope,
  EventResponseStatus,
} from '../calendar/event-actions';
import {
  calendarRestoreToastID,
  dismissCalendarRestoreToasts,
  presentCalendarRestoreOutcome,
  respondToRestoredCalendarEvent,
} from '../calendar/restore-toast';
import {
  closeToast,
  showToast as showGlobalToast,
  type ToastOptions,
} from '../components/ui/toast';
import { formatSeriesTrashToast, formatSingleTrashToast } from '../components/ui/trash-toast';

export interface IdempotencyKeyTracker {
  getKey: (payload: unknown) => string;
  reset: () => void;
}

/**
 * Generates a stable UUID Idempotency-Key per serialized payload across retries
 * and clears it via `reset()` after success so subsequent declines never replay.
 */
export function createIdempotencyKeyTracker(
  generateKey: () => string = newIdempotencyKey,
): IdempotencyKeyTracker {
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
  presentCalendarRestoreOutcome({
    restored,
    fromUndo: true,
    timezone,
    showToast,
    respondToRestored,
    newKey,
  });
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
      respondToRestored: async (target, status, scope, recurrenceID, idempotencyKey) => {
        await respondToRestoredCalendarEvent({
          queryClient,
          userID,
          restored: target,
          status,
          scope,
          recurrenceID,
          idempotencyKey,
        });
      },
    });
  } catch (failure) {
    showGlobalToast({
      message: 'Could not restore the event',
      detail: failure instanceof Error ? failure.message : undefined,
      tone: 'error',
    });
  }
}
