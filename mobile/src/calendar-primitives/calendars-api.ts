import {
  LATEST_SEQ_HEADER,
  parseLatestSeq,
  requireData,
  type OutpostApiClient,
} from '@outpost/api-client';

import type { CalendarResource } from './types';

export interface FetchCalendarsPagesOptions {
  readonly signal?: AbortSignal;
}

export interface FetchCalendarsPagesResult {
  readonly items: CalendarResource[];
  /** Lowest `X-Outpost-Latest-Seq` observed across pages, or `null` when absent. */
  readonly latestSeq: string | null;
}

/** Sorts Calendars by display `order`, then `name`, then `id`. */
export function compareCalendars(a: CalendarResource, b: CalendarResource): number {
  return a.order - b.order || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/**
 * Fetches all pages of `GET /api/v1/calendars`, sorted by display order,
 * along with the minimum `X-Outpost-Latest-Seq` response watermark.
 *
 * Kept free of React, React Native, `@tanstack/react-query`, `screens/`,
 * `components/`, and `sync/` imports so both `calendar-primitives/calendars`
 * and `stores/calendar` can share one canonical pagination helper.
 */
export async function fetchCalendarsPages(
  apiClient: OutpostApiClient,
  options?: FetchCalendarsPagesOptions,
): Promise<FetchCalendarsPagesResult> {
  const items: CalendarResource[] = [];
  let after: string | undefined;
  let minLatestSeq: bigint | undefined;

  do {
    const result = await apiClient.GET('/api/v1/calendars', {
      signal: options?.signal,
      params: { query: { after } },
    });
    const page = requireData(result);
    const pageSeq = parseLatestSeq(result.response?.headers?.get?.(LATEST_SEQ_HEADER));
    if (pageSeq !== undefined && (minLatestSeq === undefined || pageSeq < minLatestSeq)) {
      minLatestSeq = pageSeq;
    }
    if (page.items) {
      items.push(...page.items);
    }
    after = page.next_cursor ?? undefined;
  } while (after);

  return {
    items: items.sort(compareCalendars),
    latestSeq: minLatestSeq !== undefined ? minLatestSeq.toString() : null,
  };
}
