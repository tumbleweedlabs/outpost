import type { QueryClient } from '@tanstack/react-query';
import { getQuerySeq, recordQuerySeqValue } from '../api/query-seq';
import { classifyQuerySnapshot } from './budget';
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

const hydratingDepth = new WeakMap<QueryClient, number>();

function applySnapshots(queryClient: QueryClient, snapshots: readonly QuerySnapshot[]): number {
  const prev = hydratingDepth.get(queryClient) ?? 0;
  hydratingDepth.set(queryClient, prev + 1);
  let count = 0;
  try {
    for (const snap of snapshots) {
      if (queryClient.getQueryData(snap.queryKey) !== undefined) continue;
      queryClient.setQueryData(snap.queryKey, snap.data, { updatedAt: snap.dataUpdatedAt });
      if (snap.seq && /^\d+$/u.test(snap.seq)) {
        recordQuerySeqValue(queryClient, snap.queryKey, BigInt(snap.seq));
      }
      count += 1;
    }
  } finally {
    if (prev === 0) hydratingDepth.delete(queryClient);
    else hydratingDepth.set(queryClient, prev);
  }
  return count;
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
      if (timer !== null) { clearTimeout(timer); timer = null; }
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
    if (!bundle || signal?.aborted || store.isDisabled() || store.getGeneration() !== bundle.generation) {
      break;
    }
    total += applySnapshots(queryClient, bundle.snapshots);
  }
  return total;
}

export function attachQueryPersistence(queryClient: QueryClient, store: UserCacheStore): () => void {
  return queryClient.getQueryCache().subscribe((event) => {
    if (store.isDisabled() || (hydratingDepth.get(queryClient) ?? 0) > 0) return;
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
