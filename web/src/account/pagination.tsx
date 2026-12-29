import { useInfiniteQuery } from '@tanstack/react-query';
import type { QueryKey } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { ListEnd } from '../components/ui/list-end';
import {
  formatDateTime,
  getDateTimePreferences,
  subscribeDateTimePreferences,
} from '../lib/date-time';
import { ActionError } from './controls';

type Page<Item> = { items: Item[] | null; next_cursor: string | null; has_more: boolean };

export function useCursorList<Item>(
  queryKey: QueryKey,
  fetch: (cursor: string | undefined, signal: AbortSignal) => Promise<Page<Item>>,
) {
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => fetch(pageParam, signal),
    getNextPageParam: (page) => (page.has_more ? (page.next_cursor ?? undefined) : undefined),
  });
  return { ...query, items: query.data?.pages.flatMap((page) => page.items ?? []) ?? [] };
}

export type CursorListStatus = Pick<
  ReturnType<typeof useCursorList>,
  | 'items'
  | 'error'
  | 'isPending'
  | 'isFetching'
  | 'hasNextPage'
  | 'isFetchingNextPage'
  | 'isFetchNextPageError'
  | 'fetchNextPage'
  | 'refetch'
>;

export function ListStatus({
  list,
  empty,
  loading,
  error,
  end,
  testID,
}: {
  list: CursorListStatus;
  empty: string;
  loading?: string;
  error?: string;
  end?: string;
  testID?: string;
}) {
  const nextPageError = list.isFetchNextPageError;
  const showListEnd =
    !list.isPending &&
    (list.hasNextPage || list.isFetchingNextPage || nextPageError || Boolean(end));
  return (
    <>
      {list.isPending && <p role="status">Loading…</p>}
      {!nextPageError && <ActionError error={list.error} />}
      {!nextPageError && list.error && !list.items.length && (
        <button type="button" className="secondary-button" onClick={() => void list.refetch()}>
          Retry
        </button>
      )}
      {!list.isPending && !list.error && !list.items.length && <p className="muted">{empty}</p>}
      {showListEnd && (
        <ListEnd list={list} loading={loading} error={error} end={end} testID={testID} />
      )}
    </>
  );
}

export function DateTime({ value }: { value: string }) {
  const prefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  return <time dateTime={value}>{formatDateTime(value, prefs, { style: 'medium' }) || value}</time>;
}
