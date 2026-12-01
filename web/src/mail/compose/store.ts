import { create } from 'zustand';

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
  // An existing draft to reopen instead of starting a new one.
  draftID?: string;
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
  open: (seed?: ComposeSeed) => Promise<void>;
  close: () => void;
  setView: (view: ComposeView) => void;
  setFlush: (flush: (() => Promise<void>) | null) => void;
}

let nextKey = 0;

export const useCompose = create<ComposeState>((set, get) => ({
  session: null,
  view: 'docked',
  flush: null,
  open: async (seed = {}) => {
    const { session, flush } = get();
    if (session && flush) {
      // Only one message is open at a time: store the open one first.
      await flush().catch(() => undefined);
    }
    set({ session: { key: ++nextKey, seed }, view: 'docked' });
  },
  close: () => set({ session: null, view: 'docked', flush: null }),
  setView: (view) => set({ view }),
  setFlush: (flush) => set({ flush }),
}));

// openCompose is the one entry point other screens use: Mail's Compose
// button, the C shortcut, and later reply and forward.
export function openCompose(seed?: ComposeSeed) {
  return useCompose.getState().open(seed);
}
