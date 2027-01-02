import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { DragEvent } from 'react';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { mailAccountsKey, type MailAccount } from './accounts-query';
import { mailFoldersKey, type MailFolder } from './api';
import { beginDiscardOpenDrafts, closeDiscardedCompose } from './compose/store';
import { clearCachedMoveSuggestions } from './move-suggestions-api';

export type EmptyMailFolderResult = components['schemas']['EmptyMailFolderResult'];

/** The drag type message rows carry; the rows themselves stay in page state. */
export const MAIL_ROWS_DRAG_TYPE = 'application/x-outpost-mail-rows';

/**
 * Distinct drag MIME type for dragging custom Mail Folders to nest or promote
 * them in the sidebar. Separate from `MAIL_ROWS_DRAG_TYPE` and
 * `MAIL_ACCOUNT_DRAG_TYPE` so folder drags never collide with message moves or
 * account reordering.
 */
export const MAIL_FOLDER_DRAG_TYPE = 'application/x-outpost-mail-folder';

export function isMailFolderDrag(event: Pick<DragEvent, 'dataTransfer'>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes(MAIL_FOLDER_DRAG_TYPE);
}

/** Whether the Mail Account is backed by Gmail / Google Workspace IMAP. */
export function isGmailMailAccount(
  account?: Pick<MailAccount, 'provider' | 'imap_host'> | null,
): boolean {
  if (!account) return false;
  if (account.provider?.trim().toLowerCase() === 'gmail') return true;
  const host = account.imap_host?.trim().toLowerCase().replace(/\.+$/, '');
  return host === 'imap.gmail.com' || host === 'imap.googlemail.com';
}

function isGmailSystemPath(imapName: string, delimiter?: string): boolean {
  const upper = imapName.toUpperCase();
  if (upper === '[GMAIL]' || upper === '[GOOGLE MAIL]') return true;
  const delim = delimiter || '/';
  const idx = imapName.indexOf(delim);
  if (idx <= 0) return false;
  const root = imapName.slice(0, idx).toUpperCase();
  return root === '[GMAIL]' || root === '[GOOGLE MAIL]';
}

/**
 * True for legacy Gmail labels created directly beneath `INBOX/` (such as
 * `INBOX/TW Labs`) so moving/dropping them onto `Inbox` stays available to
 * clean up the `INBOX/` prefix (`RENAME "INBOX/TW Labs" "TW Labs"`).
 */
export function isLegacyGmailInboxFolder(
  folder: MailFolder,
  account?: Pick<MailAccount, 'provider' | 'imap_host'> | null,
): boolean {
  if (!isGmailMailAccount(account) || !folder.delimiter) return false;
  const prefix = `INBOX${folder.delimiter}`;
  if (folder.imap_name.length <= prefix.length) return false;
  if (folder.imap_name.slice(0, prefix.length).toUpperCase() !== prefix.toUpperCase()) return false;
  return !folder.imap_name.slice(prefix.length).includes(folder.delimiter);
}

/** Reports whether `candidate` is a descendant of `ancestor` in the same account. */
export function isFolderDescendant(
  ancestor: MailFolder,
  candidate: MailFolder,
  allFolders: readonly MailFolder[],
): boolean {
  if (candidate.account_id !== ancestor.account_id || candidate.id === ancestor.id) return false;
  if (
    ancestor.delimiter &&
    candidate.imap_name.startsWith(ancestor.imap_name + ancestor.delimiter)
  ) {
    return true;
  }
  const byID = new Map(allFolders.map((f) => [f.id, f]));
  const seen = new Set<string>([candidate.id]);
  let cur = candidate.parent_id ? byID.get(candidate.parent_id) : undefined;
  while (cur && !seen.has(cur.id)) {
    if (cur.id === ancestor.id) return true;
    seen.add(cur.id);
    cur = cur.parent_id ? byID.get(cur.parent_id) : undefined;
  }
  return false;
}

export type FolderNestDropVerdict =
  | {
      status: 'valid';
      parentFolderID: string | null;
      destinationLabel: string;
      isInboxCleanup?: boolean;
    }
  | { status: 'noop' }
  | {
      status: 'invalid';
      reason:
        | 'self'
        | 'descendant'
        | 'other-account'
        | 'protected-destination'
        | 'protected-source';
      message: string;
      detail: string;
    };

/**
 * Evaluates dragging a custom Mail Folder onto another folder row in the
 * sidebar (same-account custom folder to nest, Inbox to promote to top-level /
 * clean up legacy Gmail `INBOX/...` labels, or invalid feedback otherwise).
 */
export function evaluateFolderNestDrop(
  source: MailFolder,
  target: MailFolder,
  allFolders: readonly MailFolder[],
  accountsByID: ReadonlyMap<string, Pick<MailAccount, 'id' | 'name' | 'provider' | 'imap_host'>>,
): FolderNestDropVerdict {
  if (folderIsProtected(source, allFolders)) {
    return {
      status: 'invalid',
      reason: 'protected-source',
      message: 'Can’t move folder',
      detail: 'System folders can’t be moved.',
    };
  }
  if (target.id === source.id) {
    return {
      status: 'invalid',
      reason: 'self',
      message: 'Can’t move folder',
      detail: 'A folder can’t be moved into itself.',
    };
  }
  if (target.account_id !== source.account_id) {
    return {
      status: 'invalid',
      reason: 'other-account',
      message: 'Can’t move folder',
      detail: 'Folders can’t move between Mail Accounts.',
    };
  }

  const account = accountsByID.get(source.account_id);
  const targetIsInbox = target.role === 'inbox' || target.imap_name.toUpperCase() === 'INBOX';
  if (targetIsInbox) {
    const legacyCleanup = isLegacyGmailInboxFolder(source, account);
    const alreadyTopLevel = (!source.parent_id || source.parent_id === target.id) && !legacyCleanup;
    if (alreadyTopLevel) return { status: 'noop' };
    return {
      status: 'valid',
      parentFolderID: null,
      destinationLabel: 'Inbox',
      isInboxCleanup: legacyCleanup,
    };
  }

  if (
    target.role ||
    target.detected_role ||
    (isGmailMailAccount(account) && isGmailSystemPath(target.imap_name, target.delimiter))
  ) {
    return {
      status: 'invalid',
      reason: 'protected-destination',
      message: 'Can’t move folder',
      detail: 'Folders can’t be moved inside Sent, Drafts, Archive, Trash, Spam, or Snoozed.',
    };
  }

  if (!target.selectable) {
    return {
      status: 'invalid',
      reason: 'protected-destination',
      message: 'Can’t move folder',
      detail: 'Folders can’t be moved inside this container.',
    };
  }

  if (isFolderDescendant(source, target, allFolders)) {
    return {
      status: 'invalid',
      reason: 'descendant',
      message: 'Can’t move folder',
      detail: 'A folder can’t be moved into one of its own subfolders.',
    };
  }

  if (source.parent_id === target.id) {
    return { status: 'noop' };
  }

  return {
    status: 'valid',
    parentFolderID: target.id,
    destinationLabel: target.display_name,
  };
}

export interface FolderReparentDestination {
  key: string;
  /** `null` moves the folder to top-level under Inbox (personal NAMESPACE prefix). */
  parentFolderID: string | null;
  label: string;
  isInbox: boolean;
  folder?: MailFolder;
}

function customFolderPath(folder: MailFolder, byID: ReadonlyMap<string, MailFolder>): string {
  const parts = [folder.display_name];
  const seen = new Set<string>([folder.id]);
  let cur = folder.parent_id ? byID.get(folder.parent_id) : undefined;
  while (cur && !seen.has(cur.id) && !cur.role) {
    seen.add(cur.id);
    parts.unshift(cur.display_name);
    cur = cur.parent_id ? byID.get(cur.parent_id) : undefined;
  }
  return parts.join(' / ');
}

/**
 * Builds the destination list for moving a custom Mail Folder: `Inbox (top level)`
 * (when the folder is nested or is a legacy Gmail `INBOX/...` label) followed by
 * all valid custom folders in the same account sorted A–Z, excluding self,
 * descendants, and the folder's current parent.
 */
export function buildFolderReparentDestinations(
  source: MailFolder,
  allFolders: readonly MailFolder[],
  account?: Pick<MailAccount, 'provider' | 'imap_host'> | null,
  query = '',
): FolderReparentDestination[] {
  const acctFolders = allFolders.filter((f) => f.account_id === source.account_id);
  const byID = new Map(acctFolders.map((f) => [f.id, f]));
  const inbox = acctFolders.find(
    (f) => f.role === 'inbox' || f.imap_name.toUpperCase() === 'INBOX',
  );
  const q = query.trim().toLocaleLowerCase();
  const matchesQuery = (label: string) => !q || label.toLocaleLowerCase().includes(q);

  const out: FolderReparentDestination[] = [];
  const legacyCleanup = isLegacyGmailInboxFolder(source, account);
  const isNestedBelowCustomParent = Boolean(source.parent_id && source.parent_id !== inbox?.id);
  if (isNestedBelowCustomParent || legacyCleanup) {
    const label = 'Inbox (top level)';
    if (matchesQuery(label)) {
      out.push({
        key: 'inbox-top-level',
        parentFolderID: null,
        label,
        isInbox: true,
        folder: inbox,
      });
    }
  }

  const gmail = isGmailMailAccount(account);
  const custom = acctFolders
    .filter(
      (f) =>
        f.selectable &&
        !f.role &&
        !f.detected_role &&
        f.imap_name.toUpperCase() !== 'INBOX' &&
        !(gmail && isGmailSystemPath(f.imap_name, f.delimiter)) &&
        f.id !== source.id &&
        f.id !== source.parent_id &&
        !isFolderDescendant(source, f, acctFolders),
    )
    .map((f) => ({
      key: f.id,
      parentFolderID: f.id,
      label: customFolderPath(f, byID),
      isInbox: false,
      folder: f,
    }))
    .filter((entry) => matchesQuery(entry.label))
    .sort((a, b) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: 'base', numeric: true }),
    );

  out.push(...custom);
  return out;
}

/**
 * Whether Outpost lets the User rename or delete a folder. Inbox, the
 * folders holding a role, and folders that hold one of those stay put; the
 * server checks the same and answers 409 folder_protected.
 */
export function folderIsProtected(folder: MailFolder, all: readonly MailFolder[]): boolean {
  if (folder.imap_name.toUpperCase() === 'INBOX' || folder.role || folder.detected_role)
    return true;
  if (!folder.delimiter) return false;
  const prefix = folder.imap_name + folder.delimiter;
  return all.some(
    (f) =>
      f.account_id === folder.account_id &&
      f.imap_name.startsWith(prefix) &&
      (f.role || f.detected_role),
  );
}

export type FolderDialogState =
  | { kind: 'create'; accountID: string; parent?: MailFolder }
  | { kind: 'rename'; folder: MailFolder }
  | { kind: 'move'; folder: MailFolder }
  | { kind: 'delete'; folder: MailFolder }
  | { kind: 'empty'; folder: MailFolder; accountName?: string };

export interface CreateFolderRequest {
  accountID: string;
  name: string;
  parentFolderID?: string;
  /** One key per dialog, so a retried Create makes the folder once. */
  retryKey: string;
}

export function useCreateMailFolder(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (req: CreateFolderRequest): Promise<MailFolder> =>
      requireData(
        await apiClient.POST('/api/v1/mail/folders', {
          params: { header: { 'Idempotency-Key': req.retryKey } },
          body: {
            account_id: req.accountID,
            name: req.name,
            parent_folder_id: req.parentFolderID || undefined,
          },
        }),
      ),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) }),
  });
}

export function useRenameMailFolder(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }): Promise<MailFolder> =>
      requireData(
        await apiClient.PATCH('/api/v1/mail/folders/{id}', {
          params: { path: { id } },
          body: { name },
        }),
      ),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) }),
  });
}

export function useMoveMailFolder(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      parentFolderID,
    }: {
      id: string;
      parentFolderID: string | null;
    }): Promise<MailFolder> =>
      requireData(
        await apiClient.PATCH('/api/v1/mail/folders/{id}', {
          params: { path: { id } },
          body: { parent_folder_id: parentFolderID },
        }),
      ),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
      clearCachedMoveSuggestions(queryClient, userID);
    },
  });
}

export function useDeleteMailFolder(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      checkResponse(
        await apiClient.DELETE('/api/v1/mail/folders/{id}', { params: { path: { id } } }),
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
      clearCachedMoveSuggestions(queryClient, userID);
    },
  });
}

export function useEmptyMailFolder(userID: string, onEmptied?: (folder: MailFolder) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string): Promise<EmptyMailFolderResult> => {
      const folder = queryClient
        .getQueryData<MailFolder[]>(mailFoldersKey(userID))
        ?.find((f) => f.id === id);
      const release =
        folder?.role === 'drafts'
          ? beginDiscardOpenDrafts({ all: true, accountID: folder.account_id })
          : () => undefined;
      try {
        const result = requireData(
          await apiClient.POST('/api/v1/mail/folders/{id}/empty', { params: { path: { id } } }),
        );
        if (result.folder.role === 'drafts') {
          closeDiscardedCompose({
            draftIDs: result.discarded_draft_ids,
            messageIDs: result.discarded_message_ids,
          });
        }
        return result;
      } finally {
        release();
      }
    },
    onSuccess: (result) => {
      queryClient.setQueryData<MailFolder[]>(mailFoldersKey(userID), (folders) =>
        folders?.map((f) => {
          if (f.id === result.folder.id) return result.folder;
          if (
            result.folder.pop3_trash_usage &&
            f.account_id === result.folder.account_id &&
            (f.role === 'trash' || f.role === 'spam')
          ) {
            return { ...f, pop3_trash_usage: result.folder.pop3_trash_usage };
          }
          return f;
        }),
      );
      if (result.folder.pop3_trash_usage) {
        queryClient.setQueryData<MailAccount[]>(mailAccountsKey(userID), (accounts) =>
          accounts?.map((a) =>
            a.id === result.folder.account_id && a.pop3
              ? { ...a, pop3: { ...a.pop3, trash_usage: result.folder.pop3_trash_usage } }
              : a,
          ),
        );
      }
      onEmptied?.(result.folder);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversation'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'messages'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'message'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'search'] });
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
      void queryClient.invalidateQueries({ queryKey: mailAccountsKey(userID) });
    },
  });
}
