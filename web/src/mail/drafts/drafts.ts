import { useInfiniteQuery } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import type { components } from '../../api/schema';
import { fieldsFromDraft } from '../compose/drafts';
import { openCompose } from '../compose/store';

export type DraftsViewItem = components['schemas']['MailDraftsViewItem'];
export type DraftsViewPage = components['schemas']['MailDraftsViewPage'];

// Under ['mail', userID], so the mail change stream refreshes it as drafts
// are saved, synced, sent or discarded.
export const draftsViewKey = (userID: string, accountID?: string) =>
  ['mail', userID, 'drafts-view', accountID ?? 'all'] as const;

async function fetchDraftsPage(accountID: string | undefined, cursor: string | undefined, signal: AbortSignal): Promise<DraftsViewPage> {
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
  return openCompose({ ...fieldsFromDraft(draft), draft: { id: draft.id, etag: draft.etag } });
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
