import { create } from 'zustand';
import { fieldsFromDraft, getDraft, type DraftRef } from './drafts';

export type ComposeView = 'docked' | 'minimized' | 'expanded';

// What a caller hands the composer when it opens. Reply and forward fill the
// recipients, subject, quoted body and threading headers; a new message
// passes nothing.
export interface ComposeSeed {
  accountID?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  bodyHTML?: string;
  // The stored draft these fields came from, when reopening one.
  draft?: DraftRef;
}

export interface ComposeSession {
  // Changes every time a new message opens, so the sheet remounts cleanly.
  key: number;
  seed: ComposeSeed;
}

interface ComposeState {
  session: ComposeSession | null;
  view: ComposeView;
  // Saves the open message before the next one replaces it. The open sheet
  // registers this; it resolves once the draft is stored.
  flush: (() => Promise<void>) | null;
  // The Outbox entry the last send created, shown until it is delivered.
  sending: string | null;
  open: (seed?: ComposeSeed) => Promise<void>;
  // Closes the sheet for session `key` only, so a send that finishes after
  // another message opened never closes the newer one.
  close: (key: number) => void;
  setView: (view: ComposeView) => void;
  setFlush: (flush: (() => Promise<void>) | null) => void;
  setSending: (outboxID: string | null) => void;
}

let nextKey = 0;

export const useCompose = create<ComposeState>((set, get) => ({
  session: null,
  view: 'docked',
  flush: null,
  sending: null,
  open: async (seed = {}) => {
    const { session, flush } = get();
    if (session && flush) {
      // Only one message is open at a time: store the open one first. When
      // that fails the open message stays, showing why, instead of being lost.
      try {
        await flush();
      } catch {
        set({ view: 'docked' });
        return;
      }
    }
    set({ session: { key: ++nextKey, seed }, view: 'docked', flush: null });
  },
  close: (key) => {
    if (get().session?.key === key) set({ session: null, view: 'docked', flush: null });
  },
  setView: (view) => set({ view }),
  setFlush: (flush) => set({ flush }),
  setSending: (sending) => set({ sending }),
}));

// openCompose is the one entry point other screens use: Mail's Compose
// button, the C shortcut, and later reply and forward.
export function openCompose(seed?: ComposeSeed) {
  return useCompose.getState().open(seed);
}

// openDraft reopens a stored draft in the docked sheet.
export async function openDraft(id: string) {
  const draft = await getDraft(id);
  return openCompose({ ...fieldsFromDraft(draft), draft: { id: draft.id, etag: draft.etag } });
}

// A popped-out window tells the tab that opened it when it sends, so the
// sending notice shows where the user is.
const sentChannel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('outpost-compose-sent');

export function announceSent(outboxID: string) {
  sentChannel?.postMessage(outboxID);
}

sentChannel?.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (typeof event.data === 'string') useCompose.getState().setSending(event.data);
});
