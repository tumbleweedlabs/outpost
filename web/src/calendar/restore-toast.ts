import { closeToast } from '../components/ui/toast';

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
