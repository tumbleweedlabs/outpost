import { QueryClient, type Query } from '@tanstack/react-query';

/**
 * Top-level TanStack Query key roots kept fresh by Outpost's SSE stream and
 * `workspace_changes` delta-sync cursor. Returning to a browser tab fires 0
 * redundant HTTP refetches for these queries while SSE is healthy, and falls
 * back to normal focus refetching whenever SSE is disconnected or blocked.
 *
 * Non-delta-synced queries (such as `['jobs', ...]`, `['sync-disconnect', ...]`,
 * `['admin', ...]`, `['instance', ...]`, `['session', ...]`, `['capabilities', ...]`,
 * and `['mail-signatures', ...]`) retain focus refetching governed by their own
 * `staleTime`.
 */
export const DELTA_SYNCED_QUERY_ROOTS: ReadonlySet<string> = new Set([
  'mail',
  'calendar',
  'calendar-birthdays',
  'contacts',
  'tasks',
  'task-event-deleted-notices',
  'drive',
  'notes',
  'note-attachments',
  'tags',
  'shares',
  'notifications',
  'settings',
  'storage-usage',
]);

const healthySSETokens = new Set<symbol>();

export function setWorkspaceSSETokenHealthy(token: symbol, healthy: boolean): void {
  if (healthy) healthySSETokens.add(token);
  else healthySSETokens.delete(token);
}

export function isWorkspaceSSEHealthy(): boolean {
  return healthySSETokens.size > 0;
}

export function isDeltaSyncedQueryKey(queryKey: readonly unknown[]): boolean {
  const root = queryKey[0];
  return typeof root === 'string' && DELTA_SYNCED_QUERY_ROOTS.has(root);
}

export function shouldRefetchOnWindowFocus(query: Pick<Query, 'queryKey'>): boolean {
  if (!isDeltaSyncedQueryKey(query.queryKey)) return true;
  return !isWorkspaceSSEHealthy();
}

export function createWebQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        refetchOnWindowFocus: shouldRefetchOnWindowFocus,
      },
    },
  });
}
