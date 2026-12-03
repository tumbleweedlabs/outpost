/*
 * Deletes that wait for their Undo toast to close.
 *
 * A deleted event leaves the grid at once, but the request is sent only when
 * the toast closes without Undo. Undo then puts back the very same event (the
 * same ID and UID, with its exceptions), and synced devices never see it go.
 * A page that closes first still sends the delete as it unloads.
 */
import { useSyncExternalStore } from 'react';
import { apiClient } from '../api/client';
import { checkResponse } from '../api/result';
import { showToast } from '../components/ui/toast';
import type { CalendarEvent } from './dates';
import type { RecurrenceScope } from './event-mutation';

export type PendingDelete = {
  id: string;
  etag: string;
  /** Present when only part of a series goes. */
  scope?: RecurrenceScope;
  recurrenceID?: string;
  sendFrom?: string;
  sendTo?: string[];
};

let pending: PendingDelete[] = [];
// Sent while the page unloaded; a page restored from the back-forward cache
// must not send them again when their toasts close.
const flushed = new WeakSet<PendingDelete>();
const listeners = new Set<() => void>();

function set(next: PendingDelete[]) {
  pending = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The deletes waiting on their toasts, for hiding their events. */
export function usePendingDeletes() {
  return useSyncExternalStore(subscribe, () => pending);
}

/** Whether a listed occurrence belongs to a delete that is waiting. */
export function deletePending(deletes: readonly PendingDelete[], item: Pick<CalendarEvent, 'id' | 'recurrence_id'>) {
  return deletes.some(({ id, scope, recurrenceID }) => {
    if (id !== item.id) return false;
    if (!scope || scope === 'series' || !recurrenceID) return true;
    if (!item.recurrence_id) return false;
    // Recurrence IDs of one series share a format, so they sort by time.
    return scope === 'occurrence' ? item.recurrence_id === recurrenceID : item.recurrence_id >= recurrenceID;
  });
}

function query({ scope, recurrenceID, sendFrom, sendTo }: PendingDelete) {
  return {
    ...(scope ? { scope } : {}),
    ...(scope && scope !== 'series' && recurrenceID ? { recurrence_id: recurrenceID } : {}),
    ...(sendFrom ? { send_invitations_from: sendFrom, send_invitations_to: sendTo ?? [] } : {}),
  };
}

async function send(item: PendingDelete) {
  checkResponse(await apiClient.DELETE('/api/v1/calendar/events/{id}', {
    params: { path: { id: item.id }, query: query(item), header: { 'If-Match': item.etag } },
  }));
}

const messages: Record<RecurrenceScope | 'event', string> = {
  event: 'Event deleted', occurrence: 'Event deleted', following: 'Following events deleted', series: 'Series deleted',
};

/**
 * Hides the event and offers Undo; the delete is sent when the toast closes.
 * `settled` runs after the server has it, to reload the Calendar.
 */
export function deleteWithUndo(item: PendingDelete, settled: () => Promise<void> | void) {
  set([...pending, item]);
  showToast({
    message: messages[item.scope ?? 'event'],
    action: { label: 'Undo', run: () => {} },
    onClose: (undone) => {
      if (undone) {
        set(pending.filter((entry) => entry !== item));
        return;
      }
      void (flushed.has(item) ? Promise.resolve() : send(item)).catch((failure: unknown) => {
        showToast({ message: 'Could not delete the event', detail: failure instanceof Error ? failure.message : undefined, tone: 'error' });
      }).then(async () => {
        // Reload before showing it again, so a deleted event never flashes back.
        await settled();
        set(pending.filter((entry) => entry !== item));
      });
    },
  });
}

// A page that unloads with an Undo toast still open finishes its deletes.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const item of pending) {
      flushed.add(item);
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(query(item))) {
        for (const part of Array.isArray(value) ? value : [value]) search.append(key, part);
      }
      void fetch('/api/v1/calendar/events/' + encodeURIComponent(item.id) + (search.size ? '?' + search : ''), {
        method: 'DELETE', keepalive: true, credentials: 'same-origin', headers: { 'If-Match': item.etag },
      }).catch(() => {});
    }
  });
}
