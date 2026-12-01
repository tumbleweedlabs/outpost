import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { MailFolder } from '../api';

/** Folder roles whose mail can be snoozed: not Sent, Drafts, Trash or Spam. */
export function snoozeAllowed(folderRole: string | undefined): boolean {
  return folderRole !== 'sent' && folderRole !== 'drafts' && folderRole !== 'trash' && folderRole !== 'spam';
}

export interface SnoozeRequest {
  /** Row IDs: thr_ for conversations, msg_ for single messages. */
  rowIDs: string[];
  /** When the mail comes back. */
  wakeAt: Date;
  folderID?: string;
  view?: string;
}

/** Snoozes conversations, or changes when snoozed ones come back. */
export function useMailSnooze(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (_req: SnoozeRequest) => {
      // Placeholder until the snooze endpoint lands.
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID] });
    },
  });
}

/** Brings snoozed conversations back to the Inbox now. */
export function useMailUnsnooze(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (_rowIDs: string[]) => {
      // Placeholder until the snooze endpoint lands.
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID] });
    },
  });
}

/**
 * The Snoozed view's total: snoozed conversations, or snoozed messages when
 * conversations are off, so it always matches the list.
 */
export function useSnoozedCount(_userID: string, folders: MailFolder[], _grouping: boolean): number {
  // Placeholder until the count endpoint lands: messages in Snoozed folders.
  return folders.filter((f) => f.role === 'snoozed').reduce((sum, f) => sum + f.total_count, 0);
}
