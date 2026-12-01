import { create } from 'zustand';
import { fieldsFromDraft, getDraft, type DraftRef, type MailDraft } from './drafts';

export type ComposeView = 'docked' | 'minimized' | 'expanded';

// Where the open message shows: the docked sheet in the corner, or inline at
// the top of the conversation it answers.
export type ComposePlacement = 'docked' | 'inline';

export type ReplyKind = 'reply' | 'reply_all' | 'forward';

// The message a reply or forward answers. The server reads it to set the
// threading headers, so the client never sends them itself.
export interface ReplySource {
  messageID: string;
  kind: ReplyKind;
  // The conversation the reply opens in, while it is inline.
  threadID: string;
}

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
  // The original message, quoted below the reply until the user quotes it
  // inline or removes it.
  quoteHTML?: string;
  reply?: ReplySource;
  // The stored draft these fields came from, when reopening one.
  draft?: DraftRef;
}

export interface ComposeSession {
  // Changes every time a new message opens, so the sheet remounts cleanly.
  key: number;
  seed: ComposeSeed;
  placement: ComposePlacement;
}

interface ComposeState {
  session: ComposeSession | null;
  view: ComposeView;
  // Saves the open message before the next one replaces it. The open sheet
  // registers this; it resolves once the draft is stored.
  flush: (() => Promise<void>) | null;
  // The Outbox entry the last send created, shown until it is delivered.
  sending: string | null;
  open: (seed?: ComposeSeed, placement?: ComposePlacement) => Promise<void>;
  // Moves an inline reply to the docked sheet, carrying what was typed, when
  // the user leaves its conversation.
  dock: (key: number, seed: ComposeSeed) => void;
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
  open: async (seed = {}, placement = 'docked') => {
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
    set({ session: { key: ++nextKey, seed, placement }, view: 'docked', flush: null });
  },
  dock: (key, seed) => {
    const { session } = get();
    if (session?.key !== key || session.placement === 'docked') return;
    set({ session: { key, seed, placement: 'docked' }, view: 'docked' });
  },
  close: (key) => {
    if (get().session?.key === key) set({ session: null, view: 'docked', flush: null });
  },
  setView: (view) => set({ view }),
  setFlush: (flush) => set({ flush }),
  setSending: (sending) => set({ sending }),
}));

// openCompose is the one entry point other screens use: Mail's Compose
// button, the C shortcut, and reply and forward (inline).
export function openCompose(seed?: ComposeSeed, placement?: ComposePlacement) {
  return useCompose.getState().open(seed, placement);
}

// seedFromDraft reopens a stored draft with everything it holds, including
// the message it answers.
export function seedFromDraft(draft: MailDraft): ComposeSeed {
  const { source, ...fields } = fieldsFromDraft(draft);
  return {
    ...fields,
    reply: source ? { messageID: source.messageID, kind: source.kind, threadID: '' } : undefined,
    draft: { id: draft.id, etag: draft.etag },
  };
}

// openDraft reopens a stored draft in the docked sheet.
export async function openDraft(id: string) {
  return openCompose(seedFromDraft(await getDraft(id)));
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
