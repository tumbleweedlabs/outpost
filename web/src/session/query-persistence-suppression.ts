import type { QueryClient } from '@tanstack/react-query';

const suppressedDepth = new WeakMap<QueryClient, number>();

/**
 * Reports whether TanStack Query read-through cache persistence is currently
 * suppressed for `queryClient` (for example during optimistic writes or
 * IndexedDB hydration).
 */
export function isQueryPersistenceSuppressed(queryClient: QueryClient): boolean {
  return (suppressedDepth.get(queryClient) ?? 0) > 0;
}

/**
 * Executes `fn` while suppressing TanStack Query read-through cache persistence
 * on `queryClient`. Re-entrant and isolated per `QueryClient` instance.
 */
export function withoutQueryPersistence<T>(queryClient: QueryClient, fn: () => T): T {
  const prev = suppressedDepth.get(queryClient) ?? 0;
  suppressedDepth.set(queryClient, prev + 1);
  try {
    return fn();
  } finally {
    if (prev === 0) suppressedDepth.delete(queryClient);
    else suppressedDepth.set(queryClient, prev);
  }
}
