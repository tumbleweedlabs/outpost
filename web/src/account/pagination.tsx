import { useInfiniteQuery } from '@tanstack/react-query';
import type { QueryKey } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import {
  formatDateTime,
  getDateTimePreferences,
  subscribeDateTimePreferences,
} from '../lib/date-time';
import { ActionError } from './controls';

type Page<Item> = { items: Item[] | null; next_cursor: string | null; has_more: boolean };

export function useCursorList<Item>(queryKey: QueryKey, fetch: (cursor: string | undefined, signal: AbortSignal) => Promise<Page<Item>>) {
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => fetch(pageParam, signal),
    getNextPageParam: (page) => page.has_more ? page.next_cursor ?? undefined : undefined,
  });
  return { ...query, items: query.data?.pages.flatMap((page) => page.items ?? []) ?? [] };
}

export function ListStatus({ list, empty }: {
  list: Pick<ReturnType<typeof useCursorList>, 'items' | 'error' | 'isPending' | 'hasNextPage' | 'isFetchingNextPage' | 'fetchNextPage' | 'refetch'>;
  empty: string;
}) {
  return <>
    {list.isPending && <p role="status">Loading…</p>}
    <ActionError error={list.error} />
    {list.error && !list.items.length && <button type="button" className="secondary-button" onClick={() => void list.refetch()}>Retry</button>}
    {!list.isPending && !list.error && !list.items.length && <p className="muted">{empty}</p>}
    {list.hasNextPage && <button type="button" className="secondary-button" disabled={list.isFetchingNextPage}
      onClick={() => void list.fetchNextPage()}>{list.isFetchingNextPage ? 'Loading…' : 'Load more'}</button>}
  </>;
}

export function DateTime({ value }: { value: string }) {
  const prefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  return <time dateTime={value}>{formatDateTime(value, prefs, { style: 'medium' }) || value}</time>;
}
