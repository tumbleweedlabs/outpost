import {
  hashKey,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

export interface UseSeedQueryFromCacheOptions<T> {
  readonly enabled: boolean;
  readonly queryKey: QueryKey;
  readonly queryClient?: QueryClient;
  /** Optional version token that re-triggers seeding when prerequisite metadata (e.g. folders) hydrates. */
  readonly seedVersion?: string | number;
  readonly read: () => Promise<T | null | undefined>;
  /** Optional predicate to skip seeding empty cache reads (e.g. empty lists before first sync). */
  readonly hasData?: (value: T) => boolean;
}

/**
 * Online SQLite-first query seeder (#1402): whenever `QueryClient` has no entry
 * for `queryKey` yet (cold start or switching to an unvisited view/thread), reads
 * `cache.db` in parallel with the live HTTP fetch and seeds `QueryClient` with
 * `{ updatedAt: 0 }` so the screen paints immediately while live reconciliation
 * completes quietly in the background without ever overwriting newer live data.
 */
export function useSeedQueryFromCache<T>(options: UseSeedQueryFromCacheOptions<T>): void {
  const contextQueryClient = useQueryClient();
  const queryClient = options.queryClient ?? contextQueryClient;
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
    void read()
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
