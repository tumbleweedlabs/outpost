import type { QueryClient } from '@tanstack/react-query';
import { getQuerySeq, recordQuerySeqValue } from '../api/query-seq';
import {
  isQueryPersistenceSuppressed,
  withoutQueryPersistence,
} from '../session/query-persistence-suppression';
import { classifyQuerySnapshot } from './budget';
export { withoutQueryPersistence };
import {
  HYDRATION_GATE_TIMEOUT_MS,
  type CacheApp,
  type CacheStoreMode,
  type QuerySnapshot,
  type UserCacheStore,
} from './types';

export interface HydrateActiveAppOptions {
  readonly store: UserCacheStore;
  readonly queryClient: QueryClient;
  readonly app: CacheApp;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface HydrateActiveAppResult {
  readonly hydratedCount: number;
  readonly timedOut: boolean;
  readonly mode: CacheStoreMode;
  readonly syncSeq?: bigint;
}

function applySnapshots(queryClient: QueryClient, snapshots: readonly QuerySnapshot[]): number {
  return withoutQueryPersistence(queryClient, () => {
    let count = 0;
    for (const snap of snapshots) {
      if (queryClient.getQueryData(snap.queryKey) !== undefined) continue;
      queryClient.setQueryData(snap.queryKey, snap.data, { updatedAt: snap.dataUpdatedAt });
      if (snap.seq && /^\d+$/u.test(snap.seq)) {
        recordQuerySeqValue(queryClient, snap.queryKey, BigInt(snap.seq));
      }
      count += 1;
    }
    return count;
  });
}

/**
 * Hydrates cached `core_metadata` snapshots (and primes weak ETags) for the
 * active App on cold reload or new tab open, strictly bounded by `timeoutMs`
 * (default 150 ms). Falls through immediately if IndexedDB is empty, disabled,
 * unavailable, or slower than `timeoutMs`.
 */
export async function hydrateActiveApp({
  store,
  queryClient,
  app,
  timeoutMs = HYDRATION_GATE_TIMEOUT_MS,
  signal,
}: HydrateActiveAppOptions): Promise<HydrateActiveAppResult> {
  if (signal?.aborted || store.isDisabled()) {
    return { hydratedCount: 0, timedOut: false, mode: store.getMode() };
  }

  return new Promise<HydrateActiveAppResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: HydrateActiveAppResult) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => finish({ hydratedCount: 0, timedOut: false, mode: store.getMode() });
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(
      () => finish({ hydratedCount: 0, timedOut: true, mode: store.getMode() }),
      Math.max(0, timeoutMs),
    );

    void store.readAppHydrationBundle(app).then(
      (bundle) => {
        // Guard against wipe or disable occurring during read (I3).
        if (signal?.aborted || store.isDisabled() || store.getGeneration() !== bundle.generation) {
          finish({ hydratedCount: 0, timedOut: false, mode: store.getMode() });
          return;
        }
        const hydratedCount = applySnapshots(queryClient, bundle.snapshots);
        finish({
          hydratedCount,
          timedOut: false,
          mode: store.getMode(),
          syncSeq: bundle.syncSeq,
        });
      },
      () => finish({ hydratedCount: 0, timedOut: false, mode: store.getMode() }),
    );
  });
}

const CORE_APPS: readonly CacheApp[] = ['mail', 'calendar', 'contacts', 'tasks', 'notes', 'drive'];

export async function hydrateRemainingAppsInBackground({
  store,
  queryClient,
  excludeApp,
  signal,
}: {
  readonly store: UserCacheStore;
  readonly queryClient: QueryClient;
  readonly excludeApp?: CacheApp | null;
  readonly signal?: AbortSignal;
}): Promise<number> {
  let total = 0;
  for (const app of CORE_APPS) {
    if (app === excludeApp || signal?.aborted || store.isDisabled()) continue;
    const bundle = await store.readAppHydrationBundle(app).catch(() => null);
    if (
      !bundle ||
      signal?.aborted ||
      store.isDisabled() ||
      store.getGeneration() !== bundle.generation
    ) {
      break;
    }
    // Drain any surgical deletions or syncSeq advances queued while this IDB
    // read was in flight, then skip applying pre-catch-up snapshots so live
    // queries fetch fresh server state instead of resurrecting stale cache.
    await store.flush().catch(() => undefined);
    if (signal?.aborted || store.isDisabled() || store.getGeneration() !== bundle.generation) {
      break;
    }
    const currentSeq = store.getStats().syncSeq;
    if (currentSeq !== undefined && (bundle.syncSeq === undefined || currentSeq > bundle.syncSeq)) {
      continue;
    }
    total += applySnapshots(queryClient, bundle.snapshots);
  }
  return total;
}

export interface QueryPersistenceOptions {
  readonly isLeader?: () => boolean;
}

export function attachQueryPersistence(
  queryClient: QueryClient,
  store: UserCacheStore,
  options?: QueryPersistenceOptions,
): () => void {
  const isLeader = options?.isLeader ?? (() => true);
  return queryClient.getQueryCache().subscribe((event) => {
    if (store.isDisabled() || isQueryPersistenceSuppressed(queryClient) || !isLeader()) return;
    if (event.type !== 'updated' || event.action.type !== 'success') return;
    const { query } = event;
    const data = query.state.data;
    if (data == null) return;
    const cls = classifyQuerySnapshot(query.queryKey, store.userID, data);
    if (!cls) return;
    void store.putSnapshot(
      {
        queryHash: query.queryHash,
        queryKey: query.queryKey,
        app: cls.app,
        tier: cls.tier,
        data,
        dataUpdatedAt: query.state.dataUpdatedAt || Date.now(),
        seq: getQuerySeq(queryClient, query.queryHash),
      },
      store.getGeneration(),
    );
  });
}

/**
 * Persists all currently successful cacheable queries in `queryClient` into
 * `store` (used when browser caching transitions from disabled back to enabled
 * on the leader tab so already-loaded queries populate IndexedDB immediately).
 */
export function flushQueryCacheToStore(
  queryClient: QueryClient,
  store: UserCacheStore,
  options?: QueryPersistenceOptions,
): number {
  const isLeader = options?.isLeader ?? (() => true);
  if (store.isDisabled() || isQueryPersistenceSuppressed(queryClient) || !isLeader()) {
    return 0;
  }
  let count = 0;
  const generation = store.getGeneration();
  for (const query of queryClient.getQueryCache().getAll()) {
    if (query.state.status !== 'success') continue;
    const data = query.state.data;
    if (data == null) continue;
    const cls = classifyQuerySnapshot(query.queryKey, store.userID, data);
    if (!cls) continue;
    void store.putSnapshot(
      {
        queryHash: query.queryHash,
        queryKey: query.queryKey,
        app: cls.app,
        tier: cls.tier,
        data,
        dataUpdatedAt: query.state.dataUpdatedAt || Date.now(),
        seq: getQuerySeq(queryClient, query.queryHash),
      },
      generation,
    );
    count += 1;
  }
  return count;
}
