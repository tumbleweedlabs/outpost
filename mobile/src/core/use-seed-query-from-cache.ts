import { hashKey, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

export interface UseSeedQueryFromCacheOptions<T> {
  readonly enabled: boolean;
  readonly queryKey: QueryKey;
  readonly queryClient?: QueryClient;
  /**
   * Optional version token or backing store instance that re-triggers seeding
   * when prerequisite metadata hydrates or the active store instance changes.
   * Must be referentially stable across renders (a primitive or a long-lived
   * store instance), as it is compared by identity in `useEffect`.
   */
  readonly seedVersion?: unknown;
  readonly read: () => Promise<T | null | undefined>;
  /** Optional predicate to skip seeding empty cache reads (e.g. empty lists before first sync). */
  readonly hasData?: (value: T) => boolean;
}

/**
 * Online SQLite-first query seeder (#1402 / #1404 / #1405): whenever
 * `QueryClient` has no entry for `queryKey` yet, reads `cache.db` in parallel
 * with the live HTTP fetch and seeds `QueryClient` with `{ updatedAt: 0 }` so
 * screens paint immediately while live reconciliation completes quietly in the
 * background without ever overwriting newer live server data.
 */
export function useSeedQueryFromCache<T>(options: UseSeedQueryFromCacheOptions<T>): void {
  const queryClient = useQueryClient(options.queryClient);
  const queryHash = hashKey(options.queryKey);
  const latestRef = useRef({
    queryKey: options.queryKey,
    read: options.read,
    hasData: options.hasData,
  });

  useEffect(() => {
    latestRef.current = {
      queryKey: options.queryKey,
      read: options.read,
      hasData: options.hasData,
    };
  });

  useEffect(() => {
    if (!options.enabled) {
      return;
    }
    const { queryKey, read, hasData } = latestRef.current;
    if (queryClient.getQueryData(queryKey) !== undefined) {
      return;
    }
    let cancelled = false;
    let readPromise: Promise<T | null | undefined>;
    try {
      readPromise = read();
    } catch {
      return;
    }
    void readPromise
      .then((cached) => {
        if (cancelled || cached === null || cached === undefined) {
          return;
        }
        if (hasData && !hasData(cached)) {
          return;
        }
        if (queryClient.getQueryData(queryKey) !== undefined) {
          return;
        }
        queryClient.setQueryData(queryKey, cached, { updatedAt: 0 });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [options.enabled, options.seedVersion, queryClient, queryHash]);
}
