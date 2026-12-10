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
  letter?: string;
}

export interface ContactWindowPage {
  items: ContactSummary[];
  next_cursor: string | null;
  has_more: boolean;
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
  direction: 'after' | 'before' = 'after',
) {
  return [...contactsQueryRoot(userID), 'list', bookID, 'window', sort, groupID, anchorCursor, direction] as const;
}

export function getDirectionalNextPageParam(lastPage: ContactWindowPage): string | undefined {
  return lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined;
}

/**
 * Merges backward pages (stored newest-boundary-first in beforeQuery) and
 * forward pages (stored anchor-first in afterQuery) into one ascending slice.
 */
export function mergeDirectionalPages(
  beforePages: readonly ContactWindowPage[] | undefined,
  afterPages: readonly ContactWindowPage[] | undefined,
): { rawRows: ContactSummary[]; beforeCount: number } {
  const hasBefore = Boolean(beforePages && beforePages.length > 0);
  const hasAfter = Boolean(afterPages && afterPages.length > 0);
  if (!hasBefore && !hasAfter) {
    return { rawRows: emptyRows, beforeCount: 0 };
  }
  const flat: ContactSummary[] = [];
  let beforeCount = 0;
  if (beforePages) {
    // beforePages[0] is immediately before the anchor; beforePages[len-1] is closest to offset 0.
    // Within each page, items are already in ascending display order.
    for (let i = beforePages.length - 1; i >= 0; i--) {
      for (const item of beforePages[i]!.items) {
        flat.push(item);
        beforeCount++;
      }
    }
  }
  if (afterPages) {
    for (const page of afterPages) {
      for (const item of page.items) flat.push(item);
    }
  }
  return { rawRows: flat, beforeCount };
}

/**
 * Resolves the anchor's live 0-based offset against the latest server index so
 * inserts or deletes above a jump point never misalign loaded rows or letters.
 */
export function resolveEffectiveAnchorOffset(
  anchor: WindowAnchor,
  sections: readonly ContactIndexSection[] | undefined,
): number {
  if (anchor.offset <= 0) return 0;
  if (sections && sections.length > 0) {
    if (anchor.cursor) {
      const exact = sections.find((sec) => sec.start_cursor === anchor.cursor);
      if (exact) return exact.offset;
    }
    if (anchor.letter) {
      const byLetter = sections.find((sec) => sec.letter === anchor.letter);
      if (byLetter) return byLetter.offset;
    }
  }
  return anchor.offset;
}

export function resolveWindowStartOffset(
  hasLoadedAfter: boolean,
  effectiveAnchorOffset: number,
  beforeCount: number,
  hasPreviousPage: boolean,
): number {
  if (!hasLoadedAfter) return effectiveAnchorOffset;
  if (!hasPreviousPage) return 0;
  return Math.max(0, effectiveAnchorOffset - beforeCount);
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
  return { offset, cursor: target.cursor, letter: target.letter };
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
  const [anchorState, setAnchorState] = useState<{
    scopeKey: string;
    anchor: WindowAnchor;
    beforeEnabled: boolean;
  }>(() => ({
    scopeKey,
    anchor: { offset: 0 },
    beforeEnabled: false,
  }));
  const [isLoadingTop, setIsLoadingTop] = useState(false);

  const inScope = anchorState.scopeKey === scopeKey;
  const anchor = inScope ? anchorState.anchor : { offset: 0 };
  const beforeEnabled = inScope ? anchorState.beforeEnabled : false;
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

  const sections = index.data?.sections ?? emptySections;
  const totalCount = index.data?.total_count;
  const effectiveAnchorOffset = useMemo(
    () => resolveEffectiveAnchorOffset(anchor, index.isSuccess ? sections : undefined),
    [anchor, index.isSuccess, sections],
  );

  // If the list shrinks below the current jump anchor (e.g. via delete or SSE), reset to the top.
  useEffect(() => {
    if (totalCount !== undefined && effectiveAnchorOffset > 0 && effectiveAnchorOffset >= totalCount) {
      setAnchorState({ scopeKey, anchor: { offset: 0 }, beforeEnabled: false });
    }
  }, [totalCount, effectiveAnchorOffset, scopeKey]);

  const afterQuery = useInfiniteQuery<
    ContactWindowPage,
    Error,
    InfiniteData<ContactWindowPage, string | undefined>,
    ReturnType<typeof contactsWindowQueryKey>,
    string | undefined
  >({
    queryKey: contactsWindowQueryKey(userID, bookID, sort, groupID, anchorCursorKey, 'after'),
    enabled: Boolean(bookID),
    initialPageParam: anchorCursorKey || undefined,
    queryFn: async ({ pageParam, signal }) => {
      const page = requireData(await apiClient.GET('/api/v1/address-books/{id}/contacts', {
        params: {
          path: { id: bookID },
          query: {
            cursor: pageParam,
            direction: 'after',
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
      };
    },
    getNextPageParam: getDirectionalNextPageParam,
  });

  // Separate infinite query for backward pages so refetches replay BOTH directions cleanly.
  const beforeQuery = useInfiniteQuery<
    ContactWindowPage,
    Error,
    InfiniteData<ContactWindowPage, string>,
    ReturnType<typeof contactsWindowQueryKey>,
    string
  >({
    queryKey: contactsWindowQueryKey(userID, bookID, sort, groupID, anchorCursorKey, 'before'),
    enabled: Boolean(bookID && anchorCursorKey && beforeEnabled),
    initialPageParam: anchorCursorKey,
    queryFn: async ({ pageParam, signal }) => {
      const page = requireData(await apiClient.GET('/api/v1/address-books/{id}/contacts', {
        params: {
          path: { id: bookID },
          query: {
            cursor: pageParam,
            direction: 'before',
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
      };
    },
    getNextPageParam: getDirectionalNextPageParam,
  });

  const { rawRows, beforeCount } = useMemo(
    () => mergeDirectionalPages(beforeEnabled ? beforeQuery.data?.pages : undefined, afterQuery.data?.pages),
    [beforeEnabled, beforeQuery.data?.pages, afterQuery.data?.pages],
  );

  const hasPreviousPage = Boolean(
    anchorCursorKey && (
      !beforeEnabled ||
      beforeQuery.isPending ||
      beforeQuery.isError ||
      beforeQuery.hasNextPage
    ),
  );
  const windowStartOffset = useMemo(
    () => resolveWindowStartOffset(Boolean(afterQuery.data?.pages.length), effectiveAnchorOffset, beforeCount, hasPreviousPage),
    [afterQuery.data?.pages.length, effectiveAnchorOffset, beforeCount, hasPreviousPage],
  );

  const rows = useMemo(
    () => (heldDeletes.size === 0 ? rawRows : rawRows.filter(({ id }) => !heldDeletes.has(id))),
    [rawRows, heldDeletes],
  );
  const rowsByID = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);

  const windowBoundsRef = useRef({ windowStartOffset, rawLength: rawRows.length });
  windowBoundsRef.current = { windowStartOffset, rawLength: rawRows.length };

  const jumpTo = useCallback((
    target: WindowAnchor,
    scopeOverride?: { bookID: string; groupID?: string; sort?: ContactSort },
  ) => {
    const targetScopeKey = scopeOverride
      ? `${userID}|${scopeOverride.bookID}|${scopeOverride.groupID ?? ''}|${scopeOverride.sort ?? sort}`
      : scopeRef.current;
    if (targetScopeKey === scopeRef.current) {
      const next = resolveJumpAnchor(target, windowBoundsRef.current);
      if (!next) return;
      setAnchorState({ scopeKey: targetScopeKey, anchor: next, beforeEnabled: false });
      return;
    }
    const offset = Math.max(0, target.offset);
    const next: WindowAnchor = offset === 0 || !target.cursor
      ? { offset: 0 }
      : { offset, cursor: target.cursor, letter: target.letter };
    setAnchorState({ scopeKey: targetScopeKey, anchor: next, beforeEnabled: false });
  }, [userID, sort]);

  const fetchNextPage = useCallback(() => {
    return afterQuery.fetchNextPage({ cancelRefetch: false });
  }, [afterQuery]);

  const fetchPreviousPage = useCallback(() => {
    if (!anchorCursorKey) return Promise.resolve();
    if (!beforeEnabled) {
      setAnchorState((prev) => (
        prev.scopeKey === scopeRef.current
          ? { ...prev, beforeEnabled: true }
          : prev
      ));
      return Promise.resolve();
    }
    if (beforeQuery.isError && !beforeQuery.data) {
      return beforeQuery.refetch();
    }
    return beforeQuery.fetchNextPage({ cancelRefetch: false });
  }, [anchorCursorKey, beforeEnabled, beforeQuery]);

  const ensureTopLoaded = useCallback(async (limit: number): Promise<boolean> => {
    if (!bookID) return false;
    const startScope = scopeRef.current;
    const topAfterKey = contactsWindowQueryKey(userID, bookID, sort, groupID, '', 'after');
    setIsLoadingTop(true);
    try {
      // If the window already starts at offset 0 (whether initial or scrolled up to 0),
      // continue paging forward on the active query without discarding loaded rows.
      if (windowBoundsRef.current.windowStartOffset === 0 && afterQuery.data) {
        let hasMore = Boolean(afterQuery.hasNextPage);
        let loaded = windowBoundsRef.current.rawLength;
        while (hasMore && loaded < limit) {
          const next = await afterQuery.fetchNextPage({ cancelRefetch: false });
          if (next.isError || scopeRef.current !== startScope) return false;
          hasMore = Boolean(next.hasNextPage);
          const afterCount = (next.data?.pages ?? []).reduce((sum, p) => sum + p.items.length, 0);
          loaded = beforeCount + afterCount;
        }
        return scopeRef.current === startScope;
      }

      // From a jumped window: cancel any in-flight top query and atomically fetch fresh pages
      // from offset 0 via QueryClient before switching anchor so nothing races or stitches stale pages.
      await queryClient.cancelQueries({ queryKey: topAfterKey });
      await queryClient.fetchInfiniteQuery<
        ContactWindowPage,
        Error,
        InfiniteData<ContactWindowPage, string | undefined>,
        ReturnType<typeof contactsWindowQueryKey>,
        string | undefined
      >({
        queryKey: topAfterKey,
        initialPageParam: undefined,
        staleTime: 0,
        pages: Math.max(1, Math.ceil(limit / 50)),
        queryFn: async ({ pageParam, signal }) => {
          const page = requireData(await apiClient.GET('/api/v1/address-books/{id}/contacts', {
            params: {
              path: { id: bookID },
              query: {
                cursor: pageParam,
                direction: 'after',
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
          };
        },
        getNextPageParam: (lastPage, allPages) => {
          const totalLoaded = allPages.reduce((sum, p) => sum + p.items.length, 0);
          if (totalLoaded >= limit) return undefined;
          return getDirectionalNextPageParam(lastPage);
        },
      });
      if (scopeRef.current !== startScope) return false;
      setAnchorState({ scopeKey: startScope, anchor: { offset: 0 }, beforeEnabled: false });
      return true;
    } catch {
      return false;
    } finally {
      setIsLoadingTop(false);
    }
  }, [afterQuery, beforeCount, bookID, groupID, queryClient, sort, userID]);

  const refetch = useCallback(async () => {
    const tasks: Promise<unknown>[] = [index.refetch(), afterQuery.refetch()];
    if (beforeEnabled && anchorCursorKey) tasks.push(beforeQuery.refetch());
    await Promise.all(tasks);
  }, [index, afterQuery, beforeEnabled, anchorCursorKey, beforeQuery]);

  const isFetchingPreviousPage = Boolean(
    beforeEnabled && (beforeQuery.isFetchingNextPage || (beforeQuery.isFetching && !beforeQuery.data)),
  );
  const previousError = beforeEnabled && (beforeQuery.isFetchNextPageError || (beforeQuery.isError && !beforeQuery.data))
    ? beforeQuery.error
    : null;
  const nextError = afterQuery.isFetchNextPageError ? afterQuery.error : null;

  const isMutatingRefetch =
    (afterQuery.isRefetching && !afterQuery.isFetchingNextPage) ||
    (beforeEnabled && beforeQuery.isRefetching && !beforeQuery.isFetchingNextPage);

  return {
    index,
    query: afterQuery,
    sections,
    hasIndex: index.isSuccess,
    totalCount,
    anchor,
    windowStartOffset,
    rawRows,
    rows,
    rowsByID,
    isPending: afterQuery.isPending,
    isSuccess: afterQuery.isSuccess,
    isRefetching: isMutatingRefetch,
    isLoadingTop,
    hasNextPage: Boolean(afterQuery.hasNextPage),
    hasPreviousPage,
    isFetchingNextPage: afterQuery.isFetchingNextPage,
    isFetchingPreviousPage,
    isFetchNextPageError: afterQuery.isFetchNextPageError,
    isFetchPreviousPageError: Boolean(previousError),
    error: !afterQuery.isFetchNextPageError ? (afterQuery.error ?? index.error) : null,
    nextError,
    previousError,
    fetchNextPage,
    fetchPreviousPage,
    jumpTo,
    ensureTopLoaded,
    refetch,
  };
}

export type ContactsWindow = ReturnType<typeof useContactsWindow>;
