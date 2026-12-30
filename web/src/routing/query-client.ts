import { QueryClient, type Query } from '@tanstack/react-query';
import { getWorkspaceSessionHostBridge, workspaceSessionHost } from '../session/host';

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
  'mail-identities',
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

const sessionHostBridge = getWorkspaceSessionHostBridge(workspaceSessionHost);

// Temporary forwarding shims until final caller cleanup (#1679).
export function setWorkspaceSSETokenHealthy(token: symbol, healthy: boolean): void {
  sessionHostBridge.setSSETokenHealthy(token, healthy);
}

export function isWorkspaceSSEHealthy(): boolean {
  return workspaceSessionHost.isSSEHealthy();
}

export function isDeltaSyncedQueryKey(queryKey: readonly unknown[]): boolean {
  const root = queryKey[0];
  return typeof root === 'string' && DELTA_SYNCED_QUERY_ROOTS.has(root);
}

export const DELTA_SYNCED_STALE_TIME_MS = 5 * 60_000;
/**
 * Keep warmed queries retained in memory for 30 minutes even when their App
 * has not been mounted yet (TanStack Query's 5-minute default gcTime would
 * evict background-warmed Apps before a user switches to them).
 */
export const DEFAULT_QUERY_GC_TIME_MS = 30 * 60_000;

const ALWAYS_STALE_SUBKEYS: ReadonlySet<string> = new Set([
  'search',
  'link-search',
  'folder-picker-search',
  'trash',
  'calendar-trash',
  'deleted',
  'memberships',
  'merge-preview',
  'reminders',
]);

export function shouldRefetchOnWindowFocus(
  query: Pick<Query, 'queryKey'>,
  isSSEHealthy: () => boolean = () => workspaceSessionHost.isSSEHealthy(),
): boolean {
  if (!isDeltaSyncedQueryKey(query.queryKey)) return true;
  return !isSSEHealthy();
}

/**
 * Delta-backed `staleTime`: while Workspace SSE is healthy, cached delta-synced
 * queries stay fresh across warm App switches, Mail View switches, prewarmed
 * thread/Note opens, and Calendar range switches (0 redundant mount refetches)
 * until surgically invalidated by SSE/delta-sync or local mutations.
 *
 * Excludes search/trash/transient views and any Mail HTML document with
 * `remote_images_loaded: true` (or `'remote'` key) so Admin proxy changes are
 * always re-checked on mount.
 */
export function defaultQueryStaleTime(
  query: Pick<Query, 'queryKey' | 'state'>,
  isSSEHealthy: () => boolean = () => workspaceSessionHost.isSSEHealthy(),
): number {
  const key = query.queryKey;
  if (!isDeltaSyncedQueryKey(key)) return 0;
  if (!isSSEHealthy()) {
    // Preserve the 30s deduplication window for preferences during pre-SSE boot or SSE drops.
    return key[0] === 'settings' && key[1] === 'preferences' ? 30_000 : 0;
  }
  const sub = typeof key[2] === 'string' ? key[2] : '';
  if (sub && ALWAYS_STALE_SUBKEYS.has(sub)) return 0;
  if (key[0] === 'mail' && sub === 'message-html') {
    if (key[4] === 'remote') return 0;
    const data = query.state.data as { readonly remote_images_loaded?: boolean } | undefined;
    if (data?.remote_images_loaded) return 0;
  }
  return DELTA_SYNCED_STALE_TIME_MS;
}

export interface CreateWebQueryClientOptions {
  readonly isSSEHealthy?: () => boolean;
}

export function createWebQueryClient(options?: CreateWebQueryClientOptions): QueryClient {
  const isSSEHealthy = options?.isSSEHealthy ?? (() => workspaceSessionHost.isSSEHealthy());
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        gcTime: DEFAULT_QUERY_GC_TIME_MS,
        staleTime: (query) => defaultQueryStaleTime(query, isSSEHealthy),
        refetchOnWindowFocus: (query) => shouldRefetchOnWindowFocus(query, isSSEHealthy),
      },
    },
  });
}
