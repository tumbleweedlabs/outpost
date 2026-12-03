/*
 * Held deletes: a deleted Contact disappears at once, but the delete is only
 * sent when its Undo toast closes. Undo just forgets it, so nothing reaches
 * the server and phones syncing over CardDAV never see the Contact go and
 * come back under a new ID. Closing the tab sends what is still held. Every
 * send uses keepalive, so a reload right after the toast closes keeps it.
 */
import { useSyncExternalStore } from 'react';
import { showToast } from '../components/ui/toast';

let hidden: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const held = new Map<string, () => void>();
let count = 0;

function setHidden(next: ReadonlySet<string>) {
  hidden = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The Contacts whose delete is waiting on its toast, to leave out of every list. */
export function useHeldDeletes() {
  return useSyncExternalStore(subscribe, () => hidden);
}

export function holdDelete({ ids, message, send, sent, failed, undone }: {
  ids: string[];
  message: string;
  /** Sends the delete with `keepalive`, so it outlives the page. Throws when it fails. */
  send: () => Promise<unknown>;
  sent: () => void;
  failed: (error: unknown) => void;
  undone: () => void;
}) {
  const id = 'contact-delete-' + ++count;
  let settled = false;
  const show = () => setHidden(new Set([...hidden].filter((item) => !ids.includes(item))));
  const flush = () => {
    if (settled) return;
    settled = true;
    held.delete(id);
    // A sent delete stays hidden: the Contact is gone.
    send().then(sent, (error: unknown) => {
      show();
      failed(error);
    });
  };
  setHidden(new Set([...hidden, ...ids]));
  held.set(id, flush);
  showToast({
    id, message,
    action: {
      label: 'Undo', run: () => {
        if (settled) return;
        settled = true;
        held.delete(id);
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
