/*
 * Contacts adapter for the Shell Held-Delete Coordinator.
 *
 * A deleted Contact disappears at once, while the delete waits for its Undo
 * toast to close. Undo just forgets it, so nothing reaches the server and
 * phones syncing over CardDAV never see the Contact go and come back under a
 * new ID. Sign-out (`flush()`) and page unload (`flushSync()`) are owned by
 * the Shell Held-Delete Coordinator (`shell/held-deletes.ts`), so deleting a
 * Contact and immediately signing out completes the delete cleanly, and
 * back-forward-cache restores clear stale Undo toasts without double-sending.
 *
 * Counts drop at once too: each hold names the lists it shrinks (its Address
 * Book, and the Group it was deleted from), and useHeldCount takes the held
 * Contacts off their counts until the delete is sent and the counts reload.
 */
import { useSyncExternalStore } from 'react';
import { heldDeleteCoordinator, type HeldDeleteCoordinator } from '../shell/held-deletes';

let hidden: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
let count = 0;
// Holds not yet reflected in the server's counts, by the lists they shrink.
let pending: readonly { lists: string[]; size: number }[] = [];
const countListeners = new Set<() => void>();

function setPending(next: typeof pending) {
  pending = next;
  for (const listener of countListeners) listener();
}

function setHidden(next: ReadonlySet<string>) {
  hidden = next;
  for (const listener of listeners) listener();
}

export function subscribeHeldDeletes(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getHeldDeletes(): ReadonlySet<string> {
  return hidden;
}

/** The Contacts whose delete is waiting on its toast, to leave out of every list. */
export function useHeldDeletes() {
  return useSyncExternalStore(subscribeHeldDeletes, getHeldDeletes);
}

function subscribeCounts(listener: () => void) {
  countListeners.add(listener);
  return () => countListeners.delete(listener);
}

/** How many Contacts held deletes take off a list's count: list is 'book:<id>' or 'group:<id>'. */
export function useHeldCount() {
  const holds = useSyncExternalStore(subscribeCounts, () => pending);
  return (list: string) => holds.reduce((sum, hold) => hold.lists.includes(list) ? sum + hold.size : sum, 0);
}

export function holdDelete({ ids, lists = [], message, send, sent, failed, undone }: {
  ids: string[];
  /** The lists whose counts drop while the delete is held, as useHeldCount names them. */
  lists?: string[];
  message: string;
  /** Sends the delete with `keepalive`, so it outlives the page. Throws when it fails. */
  send: () => Promise<unknown>;
  /** Runs once the delete is sent; the counts stay lowered until its promise settles, so they reload first. */
  sent: () => unknown;
  failed: (error: unknown) => void;
  undone: () => void;
}, coordinator: HeldDeleteCoordinator = heldDeleteCoordinator) {
  const id = 'contact-delete-' + ++count;
  const hold = { lists, size: ids.length };
  const release = () => setPending(pending.filter((item) => item !== hold));
  const show = () => setHidden(new Set([...hidden].filter((item) => !ids.includes(item))));

  setHidden(new Set([...hidden, ...ids]));
  setPending([...pending, hold]);

  coordinator.hold({
    id,
    message,
    // A sent delete stays hidden: the Contact is gone.
    commit: () => send(),
    // Return the keepalive promise so a bfcache pageshow restore runs failed()
    // if the keepalive delete rejected instead of leaving the Contact hidden.
    commitSync: () => send(),
    onUndo: () => {
      release();
      show();
      undone();
    },
    onCommitted: async () => {
      try {
        await sent();
      } finally {
        release();
      }
    },
    onFlushed: release,
    onError: (error) => {
      release();
      show();
      failed(error);
    },
  });
}
