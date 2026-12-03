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
import { closeToast, showToast } from '../components/ui/toast';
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
// Deletes already on their way, so nothing sends one twice: the page that
// unloads skips them, and a page restored from the back-forward cache knows
// their Undo can no longer work.
const sent = new WeakSet<PendingDelete>();
// The open Undo toast of each waiting delete.
const toasts = new Map<PendingDelete, string>();
// The last delete sent for each event, so deletes of one series go in turn.
const queues = new Map<string, Promise<boolean>>();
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

/*
 * Sends one delete. Two occurrences of one series deleted close together both
 * hold the series version they saw; the second goes after the first and uses
 * the version the first one left, so it is not refused as a conflicting edit.
 */
function send(item: PendingDelete): Promise<void> {
  sent.add(item);
  const before = queues.get(item.id);
  const request = (async () => {
    let etag = item.etag;
    if (before && await before) {
      const current = await apiClient.GET('/api/v1/calendar/events/{id}', { params: { path: { id: item.id } } });
      if (current.data) etag = current.data.etag;
    }
    checkResponse(await apiClient.DELETE('/api/v1/calendar/events/{id}', {
      params: { path: { id: item.id }, query: query(item), header: { 'If-Match': etag } },
    }));
  })();
  const done = request.then(() => true, () => false);
  queues.set(item.id, done);
  void done.then(() => {
    if (queues.get(item.id) === done) queues.delete(item.id);
  });
  return request;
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
  toasts.set(item, showToast({
    message: messages[item.scope ?? 'event'],
    action: { label: 'Undo', run: () => {} },
    onClose: ({ acted: undone }) => {
      toasts.delete(item);
      // A delete sent as the page unloaded is done; Undo can no longer bring it back.
      if (undone && !sent.has(item)) {
        set(pending.filter((entry) => entry !== item));
        return;
      }
      void (sent.has(item) ? Promise.resolve() : send(item)).catch((failure: unknown) => {
        showToast({ message: 'Could not delete the event', detail: failure instanceof Error ? failure.message : undefined, tone: 'error' });
      }).then(async () => {
        // Reload before showing it again, so a deleted event never flashes back.
        await settled();
        set(pending.filter((entry) => entry !== item));
      });
    },
  }));
}

/**
 * Sends every waiting delete now, before signing out ends the session that
 * could send them. Their toasts close as the workspace goes.
 */
export async function sendPendingDeletes() {
  const waiting = pending.filter((item) => !sent.has(item));
  await Promise.allSettled(waiting.map(send));
  set([]);
}

// A page that unloads with an Undo toast still open finishes its deletes.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const item of pending) {
      if (sent.has(item)) continue;
      sent.add(item);
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(query(item))) {
        for (const part of Array.isArray(value) ? value : [value]) search.append(key, part);
      }
      void fetch('/api/v1/calendar/events/' + encodeURIComponent(item.id) + (search.size ? '?' + search : ''), {
        method: 'DELETE', keepalive: true, credentials: 'same-origin', headers: { 'If-Match': item.etag },
      }).catch(() => {});
    }
  });
  // Back from the back-forward cache, the deletes sent on the way out are
  // final: their toasts close and the Calendar reloads without them.
  window.addEventListener('pageshow', (shown) => {
    if (!shown.persisted) return;
    for (const item of pending) {
      const toast = toasts.get(item);
      if (sent.has(item) && toast) closeToast(toast);
    }
  });
}
