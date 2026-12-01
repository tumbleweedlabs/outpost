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
export type MailView = 'all_inboxes' | 'flagged' | 'all_mail';

export interface MailMessageFilter {
  accountID?: string;
  folderID?: string;
  view?: MailView;
  limit?: number;
}

export const mailFoldersKey = (userID: string) => ['mail', userID, 'folders'] as const;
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
