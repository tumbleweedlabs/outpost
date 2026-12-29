import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import type { components } from '../../api/schema';
import { mailFoldersKey } from '../api';
import { fieldsFromDraft } from '../compose/drafts';
import { beginDiscardOpenDrafts, closeDiscardedCompose, openCompose } from '../compose/store';

export type DraftsViewItem = components['schemas']['MailDraftsViewItem'];
export type DraftsViewPage = components['schemas']['MailDraftsViewPage'];
export type DiscardMailDraftsResult = components['schemas']['DiscardMailDraftsResult'];

export interface DiscardDraftsRequest {
  draftIDs?: string[];
  messageIDs?: string[];
  all?: boolean;
  accountID?: string;
}

// Under ['mail', userID], so the mail change stream refreshes it as drafts
// are saved, synced, sent or discarded.
export const draftsViewKey = (userID: string, accountID?: string) =>
  ['mail', userID, 'drafts-view', accountID ?? 'all'] as const;

async function fetchDraftsPage(
  accountID: string | undefined,
  cursor: string | undefined,
  signal: AbortSignal,
): Promise<DraftsViewPage> {
  return requireData(
    await apiClient.GET('/api/v1/mail/drafts/view', {
      signal,
      params: {
        query: {
          account_id: accountID || undefined,
          cursor: cursor || undefined,
          limit: 50,
        },
      },
    }),
  );
}

// openRemoteDraft promotes a synced remote draft (msg_...) into an Outpost
// draft and opens it in the docked composer.
export async function openRemoteDraft(messageID: string) {
  const draft = requireData(
    await apiClient.POST('/api/v1/mail/messages/{id}/draft', {
      params: { path: { id: messageID } },
    }),
  );
  return openCompose({
    ...fieldsFromDraft(draft),
    draft: { id: draft.id, etag: draft.etag },
    sourceDraftMessageID: messageID,
  });
}

// discardMailDrafts discards one or more local/remote drafts (or every draft in
// scope when `all` is true) and closes the open composer immediately if any
// discarded draft or promoted remote message is currently open.
export async function discardMailDrafts(
  req: DiscardDraftsRequest,
): Promise<DiscardMailDraftsResult> {
  const release = beginDiscardOpenDrafts(req);
  try {
    const result = requireData(
      await apiClient.POST('/api/v1/mail/drafts/discard', {
        body: {
          draft_ids: req.draftIDs && req.draftIDs.length > 0 ? req.draftIDs : undefined,
          message_ids: req.messageIDs && req.messageIDs.length > 0 ? req.messageIDs : undefined,
          all: req.all || undefined,
          account_id: req.accountID || undefined,
        },
      }),
    );
    closeDiscardedCompose({ draftIDs: result.draft_ids, messageIDs: result.message_ids });
    return result;
  } finally {
    release();
  }
}

export function useDiscardMailDrafts(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: discardMailDrafts,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] });
      void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'search'] });
    },
  });
}

// useDraftsView pages through every draft, newest first. With an account it
// lists only that account's drafts, for its Drafts folder.
export function useDraftsView(userID: string, accountID?: string) {
  return useInfiniteQuery({
    queryKey: draftsViewKey(userID, accountID),
    queryFn: ({ pageParam, signal }) => fetchDraftsPage(accountID, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
}
