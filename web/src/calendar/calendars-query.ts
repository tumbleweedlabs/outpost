import { queryOptions } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { CalendarResource } from './dates';

/** Shared TanStack Query definition for the User's Calendars, sorted by display order. */
export const calendarsQuery = (userID: string) =>
  queryOptions({
    queryKey: ['calendar', userID, 'calendars'] as const,
    queryFn: async ({ signal }): Promise<CalendarResource[]> => {
      const items: CalendarResource[] = [];
      let after: string | undefined;
      do {
        const page = requireData(
          await apiClient.GET('/api/v1/calendars', { signal, params: { query: { after } } }),
        );
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items.sort((a, b) => a.order - b.order);
    },
  });
