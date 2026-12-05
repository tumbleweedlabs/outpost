/*
 * Held deletes: a deleted Contact disappears at once, but the delete is only
 * sent when its Undo toast closes. Undo just forgets it, so nothing reaches
 * the server and phones syncing over CardDAV never see the Contact go and
 * come back under a new ID. Closing the tab sends what is still held. Every
 * send uses keepalive, so a reload right after the toast closes keeps it.
 *
 * Counts drop at once too: each hold names the lists it shrinks (its Address
 * Book, and the Group it was deleted from), and useHeldCount takes the held
 * Contacts off their counts until the delete is sent and the counts reload.
 */
import { useSyncExternalStore } from 'react';
import { showToast } from '../components/ui/toast';

let hidden: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const held = new Map<string, () => void>();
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
}) {
  const id = 'contact-delete-' + ++count;
  let settled = false;
  const hold = { lists, size: ids.length };
  const release = () => setPending(pending.filter((item) => item !== hold));
  const show = () => setHidden(new Set([...hidden].filter((item) => !ids.includes(item))));
  const flush = () => {
    if (settled) return;
    settled = true;
    held.delete(id);
    // A sent delete stays hidden: the Contact is gone.
    send().then(async () => {
      try {
        await sent();
      } finally {
        release();
      }
    }, (error: unknown) => {
      release();
      show();
      failed(error);
    });
  };
  setHidden(new Set([...hidden, ...ids]));
  setPending([...pending, hold]);
  held.set(id, flush);
  showToast({
    id, message,
    action: {
      label: 'Undo', run: () => {
        if (settled) return;
        settled = true;
        held.delete(id);
        release();
        show();
        undone();
      },
    },
    onClose: ({ acted }) => {
      if (!acted) flush();
    },
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const flush of [...held.values()]) flush();
  });
}
