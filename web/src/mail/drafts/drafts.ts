import { useInfiniteQuery } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import type { components } from '../../api/schema';

type MailAddress = components['schemas']['MailAddress'];

// One row of the Drafts view: a draft stored in Outpost, or a draft that
// sits in a provider's Drafts folder and was started somewhere else.
export interface DraftsViewItem {
  kind: 'draft' | 'message';
  id: string;
  account_id: string;
  to: MailAddress[];
  subject: string;
  snippet: string;
  date: string;
}

export interface DraftsViewPage {
  items: DraftsViewItem[];
  total_count: number;
  next_cursor?: string;
}

// Under ['mail', userID], so the mail change stream refreshes it as drafts
// are saved, synced, sent or discarded.
export const draftsViewKey = (userID: string, accountID?: string) =>
  ['mail', userID, 'drafts-view', accountID ?? 'all'] as const;

// Placeholder until the Drafts view endpoint lands: Outpost's own drafts.
async function fetchDraftsPage(): Promise<DraftsViewPage> {
  const items = requireData(await apiClient.GET('/api/v1/mail/drafts')).items ?? [];
  return {
    items: items.map((d) => ({
      kind: 'draft',
      id: d.id,
      account_id: d.account_id,
      to: d.to ?? [],
      subject: d.subject,
      snippet: d.body_html.replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 200),
      date: d.updated_at,
    })),
    total_count: items.length,
  };
}

// useDraftsView pages through every draft, newest first. With an account it
// lists only that account's drafts, for its Drafts folder.
export function useDraftsView(userID: string, accountID?: string) {
  return useInfiniteQuery({
    queryKey: draftsViewKey(userID, accountID),
    queryFn: () => fetchDraftsPage(),
    initialPageParam: '',
    getNextPageParam: (last) => last.next_cursor || undefined,
  });
}
