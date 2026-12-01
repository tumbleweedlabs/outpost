import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

export type MailAccount = components['schemas']['MailAccountResource'];
export type MailFolder = components['schemas']['MailFolderResource'];
export type MailMessageSummary = components['schemas']['MailMessageSummary'];
export type MailMessageDetail = components['schemas']['MailMessageDetail'];
export type MailMessageSource = components['schemas']['MailMessageSourceResource'];
export type MailAddress = components['schemas']['MailAddress'];
export type MailFolderRole = components['schemas']['MailFolderRoleResource'];
export type MailFolderRoleChoice = components['schemas']['FolderRoleChoice'];
export type MailView = 'all_inboxes' | 'flagged' | 'all_mail';

export interface MailMessageFilter {
  accountID?: string;
  folderID?: string;
  view?: MailView;
  limit?: number;
}

export const mailFoldersKey = (userID: string) => ['mail', userID, 'folders'] as const;
export const mailFolderRolesKey = (userID: string, accountID: string) =>
  ['mail', userID, 'folder-roles', accountID] as const;
export const mailMessagesKey = (userID: string, filter: MailMessageFilter) =>
  ['mail', userID, 'messages', filter.accountID ?? '', filter.folderID ?? '', filter.view ?? ''] as const;
export const mailMessageKey = (userID: string, messageID: string) =>
  ['mail', userID, 'message', messageID] as const;
export const mailMessageSourceKey = (userID: string, messageID: string) =>
  ['mail', userID, 'message-source', messageID] as const;

export function useMailFolders(userID: string) {
  return useQuery({
    queryKey: mailFoldersKey(userID),
    queryFn: async ({ signal }) => {
      const data = requireData(await apiClient.GET('/api/v1/mail/folders', { signal }));
      return data.items ?? [];
    },
  });
}

export function useMailFolderRoles(userID: string, accountID: string, enabled = true) {
  return useQuery({
    queryKey: mailFolderRolesKey(userID, accountID),
    enabled,
    queryFn: async ({ signal }) => {
      const data = requireData(
        await apiClient.GET('/api/v1/mail/accounts/{id}/folder-roles', {
          signal,
          params: { path: { id: accountID } },
        }),
      );
      return data.items ?? [];
    },
  });
}

export function useSetMailFolderRoles(userID: string, accountID: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (overrides: MailFolderRoleChoice[]) => {
      const data = requireData(
        await apiClient.PUT('/api/v1/mail/accounts/{id}/folder-roles', {
          params: { path: { id: accountID } },
          body: { overrides },
        }),
      );
      return data.items ?? [];
    },
    onSuccess: (items) => {
      client.setQueryData(mailFolderRolesKey(userID, accountID), items);
      void client.invalidateQueries({ queryKey: mailFoldersKey(userID) });
    },
  });
}

/** Applies a mail.counts_updated event to the cached folder list without refetching it. */
export function applyMailCounts(
  folders: MailFolder[] | undefined,
  update: { folders?: { folder_id: string; unread_count: number; total_count: number }[] | null },
): MailFolder[] | undefined {
  if (!folders || !update.folders?.length) return folders;
  const counts = new Map(update.folders.map((f) => [f.folder_id, f]));
  return folders.map((f) => {
    const c = counts.get(f.id);
    return c ? { ...f, unread_count: c.unread_count, total_count: c.total_count } : f;
  });
}

export function useMailMessages(userID: string, filter: MailMessageFilter, enabled = true) {
  const limit = filter.limit ?? 50;
  return useInfiniteQuery({
    queryKey: mailMessagesKey(userID, filter),
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) => {
      return requireData(
        await apiClient.GET('/api/v1/mail/messages', {
          signal,
          params: {
            query: {
              account_id: filter.accountID || undefined,
              folder_id: filter.folderID || undefined,
              view: filter.folderID ? undefined : (filter.view ?? 'all_inboxes'),
              cursor: pageParam,
              limit,
            },
          },
        }),
      );
    },
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
  });
}

export function useMailMessage(userID: string, messageID: string | null) {
  return useQuery({
    queryKey: mailMessageKey(userID, messageID ?? ''),
    enabled: !!messageID,
    queryFn: async ({ signal }) => {
      return requireData(
        await apiClient.GET('/api/v1/mail/messages/{id}', {
          signal,
          params: { path: { id: messageID! } },
        }),
      );
    },
  });
}

export function useMailMessageSource(userID: string, messageID: string | null, enabled: boolean) {
  return useQuery({
    queryKey: mailMessageSourceKey(userID, messageID ?? ''),
    enabled: enabled && !!messageID,
    queryFn: async ({ signal }) => {
      return requireData(
        await apiClient.GET('/api/v1/mail/messages/{id}/source', {
          signal,
          params: { path: { id: messageID! } },
        }),
      );
    },
  });
}

export function useSyncMailAccount(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (accountID: string) => {
      return requireData(
        await apiClient.POST('/api/v1/mail/accounts/{id}/sync', {
          params: { path: { id: accountID } },
        }),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID] });
    },
  });
}

export function useUpdateMailMessageRead(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, isRead }: { id: string; isRead: boolean }) => {
      return requireData(
        await apiClient.PATCH('/api/v1/mail/messages/{id}', {
          params: { path: { id } },
          body: { is_read: isRead },
        }),
      );
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(mailMessageKey(userID, updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'messages'] });
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
    },
  });
}
