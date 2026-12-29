import { useInfiniteQuery } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import type { components } from '../../api/schema';

export type ScheduledEntry = components['schemas']['MailOutboxResource'];
export type ScheduledPage = components['schemas']['MailScheduledPage'];

// Under ['mail', userID], so the mail change stream refreshes it as messages
// are scheduled, rescheduled, sent or turned back into drafts.
export const scheduledKey = (userID: string, accountID = '') =>
  accountID
    ? (['mail', userID, 'scheduled', accountID] as const)
    : (['mail', userID, 'scheduled'] as const);

export function useScheduledMessages(userID: string, accountID = '') {
  return useInfiniteQuery({
    queryKey: scheduledKey(userID, accountID),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) =>
      requireData(
        await apiClient.GET('/api/v1/mail/scheduled', {
          signal,
          params: {
            query: {
              account_id: accountID || undefined,
              cursor: pageParam,
              limit: 50,
            },
          },
        }),
      ),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
  });
}

// rescheduleScheduled moves a scheduled message to a new future send time.
export async function rescheduleScheduled(
  id: string,
  deliverAt: Date,
  etag?: string,
): Promise<ScheduledEntry> {
  return requireData(
    await apiClient.PATCH('/api/v1/mail/scheduled/{id}', {
      params: {
        path: { id },
        ...(etag ? { header: { 'If-Match': etag } } : {}),
      },
      body: { deliver_at: deliverAt.toISOString() },
    }),
  );
}
