import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { mailFoldersKey } from './api';
import type { MailMessageAction } from './triage-api';

/** A message an action moved, and where it was before. */
export type MovedMessage = components['schemas']['MovedMessage'];

/**
 * The newest action to move each message. An older notice's Undo leaves out
 * mail a later action moved again, so it never pulls mail back out of where
 * the User put it since.
 */
const latestMove = new Map<string, number>();
let moveSequence = 0;

/** Records an action's moves; returns its token for {@link stillUndoable}. */
export function claimMoves(moved: MovedMessage[]): number {
  const token = ++moveSequence;
  for (const m of moved) latestMove.set(m.message_id, token);
  return token;
}

/** The moves no later action has superseded. */
export function stillUndoable(token: number, moved: MovedMessage[]): MovedMessage[] {
  return moved.filter((m) => latestMove.get(m.message_id) === token);
}

/** The most IDs one request takes (the API's maxItems). */
const MAX_IDS = 500;

function batches(ids: string[]): string[][] {
  const out: string[][] = [];
  for (let start = 0; start < ids.length; start += MAX_IDS) out.push(ids.slice(start, start + MAX_IDS));
  return out;
}

/**
 * Runs a request again while the server says a message is still on its way
 * to the folder it was just moved to. Undo often comes before that move
 * reaches the mail server; it goes through once the move has.
 */
async function whenMoveSettles<T>(run: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 30_000;
  let wait = 200;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof APIError && error.code === 'mail_message_moving') || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = Math.min(wait * 2, 2000);
    }
  }
}

/**
 * Puts each moved message back in the folder it came from, and marks the
 * ones that were unread unread again. A snooze is woken first, in place, so
 * the mail keeps its place in the list and gets no wake time.
 */
export async function undoMoves(queryClient: QueryClient, userID: string, moved: MovedMessage[], snoozed: boolean) {
  // Undo is a move too, so an older notice can't move this mail again.
  claimMoves(moved);
  try {
    const ids = moved.map((m) => m.message_id);
    if (snoozed) {
      for (const batch of batches(ids)) {
        await whenMoveSettles(async () => requireData(
          await apiClient.POST('/api/v1/mail/snoozes/wake', { body: { message_ids: batch, keep_position: true } }),
        ));
      }
    }
    const byFolder = new Map<string, string[]>();
    for (const m of moved) byFolder.set(m.from_folder_id, [...(byFolder.get(m.from_folder_id) ?? []), m.message_id]);
    for (const [folderID, folderIDs] of byFolder) {
      for (const batch of batches(folderIDs)) {
        await whenMoveSettles(async () => requireData(
          await apiClient.POST('/api/v1/mail/messages/actions', {
            body: { action: 'move', message_ids: batch, destination_folder_id: folderID },
          }),
        ));
      }
    }
    const unread = moved.filter((m) => m.was_unread).map((m) => m.message_id);
    for (const batch of batches(unread)) {
      requireData(await apiClient.POST('/api/v1/mail/messages/actions', { body: { action: 'mark_unread', message_ids: batch } }));
    }
  } finally {
    for (const kind of ['conversations', 'conversation', 'messages', 'message', 'search', 'snooze-counts']) {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, kind] });
    }
    void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
  }
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * What the notice says after an action moved mail: "Archived 1 conversation",
 * "Moved 6 messages to Trash".
 */
export function movedNotice(action: MailMessageAction | 'snooze', count: number, noun: string, destination?: string): string {
  const what = plural(count, noun);
  switch (action) {
    case 'archive': return `Archived ${what}`;
    case 'trash': return `Moved ${what} to Trash`;
    case 'spam': return `Moved ${what} to Spam`;
    case 'not_spam': return `Moved ${what} to Inbox`;
    case 'move': return `Moved ${what} to ${destination || 'another folder'}`;
    case 'snooze': return `Snoozed ${what}${destination ? ` until ${destination}` : ''}`;
    default: return `Moved ${what}`;
  }
}
