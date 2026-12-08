import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

export type MailAccount = components['schemas']['MailAccountResource'];

export const mailAccountsPath = '/api/v1/mail/accounts' as const;
export const mailAccountsKey = (userID: string) => ['mail', userID, 'accounts'];

export function useMailAccounts(userID: string, enabled = true) {
  return useQuery({
    queryKey: mailAccountsKey(userID),
    enabled,
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: MailAccount[] = [];
      do {
        const page = requireData(
          await apiClient.GET(mailAccountsPath, { signal, params: { query: { after } } }),
        );
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
  });
}
