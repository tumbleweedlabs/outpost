import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import type { ContactSort } from './contact-list';
import { contactsQueryRoot, type ContactSummary } from './contacts-types';

export type ContactsIndex = components['schemas']['ContactsIndex'];
export type ContactIndexSection = components['schemas']['ContactIndexSection'];
export type ContactJump = components['schemas']['ContactJump'];

export interface WindowAnchor {
  offset: number;
  cursor?: string;
}

export type WindowPageParam =
  | { direction: 'after'; cursor?: string; initial?: boolean }
  | { direction: 'before'; cursor: string };

export interface ContactWindowPage {
  items: ContactSummary[];
  next_cursor: string | null;
  has_more: boolean;
  direction: 'after' | 'before';
  initial?: boolean;
}

export interface UseContactsWindowOptions {
  userID: string;
  bookID: string;
  groupID: string;
  sort: ContactSort;
  heldDeletes: ReadonlySet<string>;
}

const emptySections: ContactIndexSection[] = [];
const emptyRows: ContactSummary[] = [];

export function contactsIndexQueryKey(userID: string, bookID: string, sort: ContactSort, groupID: string) {
  return [...contactsQueryRoot(userID), 'list', bookID, 'index', sort, groupID] as const;
}

export function contactsWindowQueryKey(
  userID: string,
  bookID: string,
  sort: ContactSort,
  groupID: string,
  anchorCursor: string,
) {
  return [...contactsQueryRoot(userID), 'list', bookID, 'window', sort, groupID, anchorCursor] as const;
}

export function getNextWindowPageParam(lastPage: ContactWindowPage): WindowPageParam | undefined {
  return lastPage.direction === 'after' && lastPage.has_more && lastPage.next_cursor
    ? { direction: 'after', cursor: lastPage.next_cursor }
    : undefined;
}

export function getPreviousWindowPageParam(
  firstPage: ContactWindowPage,
  anchor: WindowAnchor,
): WindowPageParam | undefined {
  if (firstPage.direction === 'before') {
    return firstPage.has_more && firstPage.next_cursor
      ? { direction: 'before', cursor: firstPage.next_cursor }
      : undefined;
  }
  if (anchor.offset > 0 && anchor.cursor) {
    return { direction: 'before', cursor: anchor.cursor };
  }
  return undefined;
}

export function flattenWindowPages(pages: readonly ContactWindowPage[] | undefined): {
  rawRows: ContactSummary[];
  beforeCount: number;
} {
  if (!pages || pages.length === 0) {
    return { rawRows: emptyRows, beforeCount: 0 };
  }
  const flat: ContactSummary[] = [];
  let before = 0;
  for (const page of pages) {
    if (page.direction === 'before') before += page.items.length;
    for (const item of page.items) flat.push(item);
  }
  return { rawRows: flat, beforeCount: before };
}

export function resolveWindowStartOffset(
  pages: readonly ContactWindowPage[] | undefined,
  anchor: WindowAnchor,
  beforeCount: number,
  hasPreviousPage: boolean,
): number {
  if (!pages || pages.length === 0) return anchor.offset;
  if (!hasPreviousPage) return 0;
  return Math.max(0, anchor.offset - beforeCount);
}

export function resolveJumpAnchor(
  target: WindowAnchor,
  current: { windowStartOffset: number; rawLength: number },
): WindowAnchor | null {
  const offset = Math.max(0, target.offset);
  if (current.rawLength > 0 && offset >= current.windowStartOffset && offset < current.windowStartOffset + current.rawLength) {
    return null;
  }
  if (offset === 0 || !target.cursor) {
    return { offset: 0 };
  }
  return { offset, cursor: target.cursor };
}

export function useContactsWindow({
  userID,
  bookID,
  groupID,
  sort,
  heldDeletes,
}: UseContactsWindowOptions) {
  const queryClient = useQueryClient();
  const scopeKey = `${userID}|${bookID}|${groupID}|${sort}`;
  const [anchorState, setAnchorState] = useState<{ scopeKey: string; anchor: WindowAnchor }>(() => ({
    scopeKey,
    anchor: { offset: 0 },
  }));
  const anchor = anchorState.scopeKey === scopeKey ? anchorState.anchor : { offset: 0 };
  const anchorCursorKey = anchor.offset > 0 && anchor.cursor ? anchor.cursor : '';

  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;

  const index = useQuery({
    queryKey: contactsIndexQueryKey(userID, bookID, sort, groupID),
    enabled: Boolean(bookID),
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/address-books/{id}/contacts/index', {
      params: { path: { id: bookID }, query: { sort, group_id: groupID || undefined } },
      signal,
    })),
  });

  // If the list shrinks below the current jump anchor (e.g. via delete or SSE), reset to the top.
  const totalCount = index.data?.total_count;
  useEffect(() => {
    if (totalCount !== undefined && anchor.offset > 0 && anchor.offset >= totalCount) {
      setAnchorState({ scopeKey, anchor: { offset: 0 } });
    }
  }, [totalCount, anchor.offset, scopeKey]);

  const initialPageParam: WindowPageParam = anchorCursorKey
    ? { direction: 'after', cursor: anchorCursorKey, initial: true }
    : { direction: 'after', cursor: undefined, initial: true };

  const windowQuery = useInfiniteQuery<
    ContactWindowPage,
    Error,
    InfiniteData<ContactWindowPage, WindowPageParam>,
    ReturnType<typeof contactsWindowQueryKey>,
    WindowPageParam
  >({
    queryKey: contactsWindowQueryKey(userID, bookID, sort, groupID, anchorCursorKey),
    enabled: Boolean(bookID),
    initialPageParam,
    queryFn: async ({ pageParam, signal }) => {
      const page = requireData(await apiClient.GET('/api/v1/address-books/{id}/contacts', {
        params: {
          path: { id: bookID },
          query: {
            cursor: pageParam.cursor,
            direction: pageParam.direction,
            sort,
            group_id: groupID || undefined,
          },
        },
        signal,
      }));
      return {
        items: page.items ?? [],
        next_cursor: page.next_cursor ?? null,
        has_more: page.has_more,
        direction: pageParam.direction,
        initial: pageParam.direction === 'after' ? pageParam.initial : false,
      };
    },
    getNextPageParam: getNextWindowPageParam,
    getPreviousPageParam: (firstPage) => getPreviousWindowPageParam(firstPage, anchor),
  });

  const pages = windowQuery.data?.pages;
  const { rawRows, beforeCount } = useMemo(() => flattenWindowPages(pages), [pages]);

  const hasPreviousPage = Boolean(windowQuery.hasPreviousPage);
  const windowStartOffset = useMemo(
    () => resolveWindowStartOffset(pages, anchor, beforeCount, hasPreviousPage),
    [pages, anchor, beforeCount, hasPreviousPage],
  );

  const rows = useMemo(
    () => (heldDeletes.size === 0 ? rawRows : rawRows.filter(({ id }) => !heldDeletes.has(id))),
    [rawRows, heldDeletes],
  );
  const rowsByID = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);

  const windowBoundsRef = useRef({ windowStartOffset, rawLength: rawRows.length });
  windowBoundsRef.current = { windowStartOffset, rawLength: rawRows.length };

  const jumpTo = useCallback((target: WindowAnchor) => {
    const next = resolveJumpAnchor(target, windowBoundsRef.current);
    if (!next) return;
    setAnchorState({ scopeKey: scopeRef.current, anchor: next });
  }, []);

  const ensureTopLoaded = useCallback(async (limit: number): Promise<boolean> => {
    if (!bookID) return false;
    const startScope = scopeRef.current;
    const topKey = contactsWindowQueryKey(userID, bookID, sort, groupID, '');

    // If the window already starts at offset 0 (whether initial or scrolled up to 0),
    // continue paging forward on the active query.
    if (windowBoundsRef.current.windowStartOffset === 0 && windowQuery.data) {
      let currentPages = windowQuery.data.pages;
      let hasMore = Boolean(windowQuery.hasNextPage);
      let loaded = currentPages.reduce((sum, p) => sum + p.items.length, 0);
      while (hasMore && loaded < limit) {
        const next = await windowQuery.fetchNextPage();
        if (next.isError || scopeRef.current !== startScope) return false;
        currentPages = next.data?.pages ?? [];
        hasMore = Boolean(next.hasNextPage);
        loaded = currentPages.reduce((sum, p) => sum + p.items.length, 0);
      }
      return scopeRef.current === startScope;
    }

    // Otherwise load forward from the top into the top-anchored query cache and switch to it.
    setAnchorState({ scopeKey: startScope, anchor: { offset: 0 } });
    const existing = queryClient.getQueryData<InfiniteData<ContactWindowPage, WindowPageParam>>(topKey);
    const loadedPages: ContactWindowPage[] = existing ? [...existing.pages] : [];
    const pageParams: WindowPageParam[] = existing ? [...existing.pageParams] : [];
    let loaded = loadedPages.reduce((sum, p) => sum + p.items.length, 0);

    try {
      if (loadedPages.length === 0) {
        const first = requireData(await apiClient.GET('/api/v1/address-books/{id}/contacts', {
          params: {
            path: { id: bookID },
            query: { direction: 'after', sort, group_id: groupID || undefined },
          },
        }));
        if (scopeRef.current !== startScope) return false;
        const page: ContactWindowPage = {
          items: first.items ?? [],
          next_cursor: first.next_cursor ?? null,
          has_more: first.has_more,
          direction: 'after',
          initial: true,
        };
        loadedPages.push(page);
        pageParams.push({ direction: 'after', cursor: undefined, initial: true });
        loaded += page.items.length;
      }

      while (loaded < limit) {
        const last = loadedPages[loadedPages.length - 1];
        if (!last || !last.has_more || !last.next_cursor) break;
        const nextCursor = last.next_cursor;
        const next = requireData(await apiClient.GET('/api/v1/address-books/{id}/contacts', {
          params: {
            path: { id: bookID },
            query: { cursor: nextCursor, direction: 'after', sort, group_id: groupID || undefined },
          },
        }));
        if (scopeRef.current !== startScope) return false;
        const page: ContactWindowPage = {
          items: next.items ?? [],
          next_cursor: next.next_cursor ?? null,
          has_more: next.has_more,
          direction: 'after',
        };
        loadedPages.push(page);
        pageParams.push({ direction: 'after', cursor: nextCursor });
        loaded += page.items.length;
      }
    } catch {
      return false;
    }

    if (scopeRef.current !== startScope) return false;
    queryClient.setQueryData<InfiniteData<ContactWindowPage, WindowPageParam>>(topKey, {
      pages: loadedPages,
      pageParams,
    });
    return true;
  }, [bookID, groupID, queryClient, sort, userID, windowQuery]);

  const refetch = useCallback(async () => {
    await Promise.all([index.refetch(), windowQuery.refetch()]);
  }, [index, windowQuery]);

  const isMutatingRefetch =
    windowQuery.isRefetching &&
    !windowQuery.isFetchingNextPage &&
    !windowQuery.isFetchingPreviousPage;

  return {
    index,
    query: windowQuery,
    sections: index.data?.sections ?? emptySections,
    hasIndex: index.isSuccess,
    totalCount,
    anchor,
    windowStartOffset,
    rawRows,
    rows,
    rowsByID,
    isPending: windowQuery.isPending,
    isSuccess: windowQuery.isSuccess,
    isRefetching: isMutatingRefetch,
    hasNextPage: Boolean(windowQuery.hasNextPage),
    hasPreviousPage,
    isFetchingNextPage: windowQuery.isFetchingNextPage,
    isFetchingPreviousPage: windowQuery.isFetchingPreviousPage,
    isFetchNextPageError: windowQuery.isFetchNextPageError,
    isFetchPreviousPageError: windowQuery.isFetchPreviousPageError,
    error: !windowQuery.isFetchNextPageError && !windowQuery.isFetchPreviousPageError
      ? (windowQuery.error ?? index.error)
      : null,
    nextError: windowQuery.isFetchNextPageError ? windowQuery.error : null,
    previousError: windowQuery.isFetchPreviousPageError ? windowQuery.error : null,
    fetchNextPage: () => windowQuery.fetchNextPage(),
    fetchPreviousPage: () => windowQuery.fetchPreviousPage(),
    jumpTo,
    ensureTopLoaded,
    refetch,
  };
}

export type ContactsWindow = ReturnType<typeof useContactsWindow>;
