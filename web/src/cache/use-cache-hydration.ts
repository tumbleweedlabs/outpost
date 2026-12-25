import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { clearActiveUserCacheStore, getActiveUserCacheStore } from './active-store';
import {
  HYDRATION_GATE_TIMEOUT_MS,
  SIGN_OUT_WIPE_TIMEOUT_MS,
  type CacheApp,
} from './types';

export type CacheRuntime = typeof import('./runtime');

const hydratedUsers = new Set<string>();

function hasIndexedDB(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  } catch {
    return false;
  }
}

export function isHydrationInstantReady(userID: string, app: CacheApp | null): boolean {
  if (app === null || hydratedUsers.has(userID)) return true;
  const existing = getActiveUserCacheStore();
  if (existing && existing.userID === userID) {
    if (existing.isDisabled()) return true;
    if (existing.getMode() === 'ram-only' && existing.getStats().entryCount === 0) return true;
  }
  return !hasIndexedDB();
}

export interface RunHydrationLifecycleOptions {
  readonly userID: string;
  readonly activeApp: CacheApp | null;
  readonly queryClient: QueryClient;
  readonly timeoutMs?: number;
  readonly signal: AbortSignal;
  readonly onReady: () => void;
  readonly loadRuntime?: () => Promise<CacheRuntime>;
}

/**
 * Pure async coordinator for the bounded 150 ms cold-reload hydration gate
 * (covering lazy runtime import + IndexedDB open + active-App core-metadata
 * hydration), plus idle background hydration and TanStack Query persistence.
 */
export function startWorkspaceCacheHydration(options: RunHydrationLifecycleOptions): () => void {
  const {
    userID,
    activeApp,
    queryClient,
    timeoutMs = HYDRATION_GATE_TIMEOUT_MS,
    signal,
    onReady,
    loadRuntime = () => import('./runtime'),
  } = options;

  let detachPersistence: (() => void) | null = null;
  let gateSettled = false;
  let gateTimer: ReturnType<typeof setTimeout> | null = null;

  const releaseGate = () => {
    if (gateSettled) return;
    gateSettled = true;
    if (gateTimer !== null) {
      clearTimeout(gateTimer);
      gateTimer = null;
    }
    if (!signal.aborted) {
      hydratedUsers.add(userID);
      onReady();
    }
  };

  const instant = isHydrationInstantReady(userID, activeApp);
  if (instant) {
    releaseGate();
  } else {
    gateTimer = setTimeout(releaseGate, Math.max(0, timeoutMs));
  }

  const startedAt = Date.now();
  void loadRuntime()
    .then(async (rt) => {
      if (signal.aborted) return;
      const store = rt.setActiveUserCacheStore(userID);
      detachPersistence = rt.attachQueryPersistence(queryClient, store);

      const scheduleBg = (excludeApp: CacheApp | null) => {
        if (signal.aborted || store.isDisabled()) return;
        const run = () => {
          if (!signal.aborted) {
            void rt.hydrateRemainingAppsInBackground({ store, queryClient, excludeApp, signal });
          }
        };
        if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
          const id = window.requestIdleCallback(run, { timeout: 1500 });
          signal.addEventListener('abort', () => window.cancelIdleCallback(id), { once: true });
        } else {
          const id = setTimeout(run, 0);
          signal.addEventListener('abort', () => clearTimeout(id), { once: true });
        }
      };

      if (!instant && activeApp !== null && !store.isDisabled()) {
        const remainingMs = Math.max(0, timeoutMs - Math.max(0, Date.now() - startedAt));
        await rt.hydrateActiveApp({ store, queryClient, app: activeApp, timeoutMs: remainingMs, signal });
        releaseGate();
        scheduleBg(activeApp);
      } else {
        releaseGate();
        if (store.getMode() === 'idb') scheduleBg(null);
      }
    })
    .catch(() => {
      releaseGate();
    });

  return () => {
    if (gateTimer !== null) {
      clearTimeout(gateTimer);
      gateTimer = null;
    }
    detachPersistence?.();
    detachPersistence = null;
  };
}

/**
 * Binds the per-User IndexedDB store, attaches TanStack Query read-through
 * persistence, and runs the 150 ms bounded cold-reload hydration gate for the
 * initial active App before first paint.
 */
export function useWorkspaceCacheHydration(
  userID: string,
  activeApp: CacheApp | null,
  queryClient: QueryClient,
  timeoutMs: number = HYDRATION_GATE_TIMEOUT_MS,
): boolean {
  const [ready, setReady] = useState(() => isHydrationInstantReady(userID, activeApp));

  useEffect(() => {
    const controller = new AbortController();
    const cleanup = startWorkspaceCacheHydration({
      userID,
      activeApp,
      queryClient,
      timeoutMs,
      signal: controller.signal,
      onReady: () => setReady(true),
    });
    return () => {
      controller.abort();
      cleanup();
    };
  }, [queryClient, timeoutMs, userID]);

  return ready;
}

/**
 * Wipes the User's persistent cache in place (preserving the bumped generation
 * row so sibling tabs cannot resurrect wiped data — B1) with a bounded timeout
 * so sign-out never hangs if IndexedDB is stalled (I7).
 */
export async function wipeUserCacheBounded(
  userID: string,
  timeoutMs: number = SIGN_OUT_WIPE_TIMEOUT_MS,
  loadRuntime: () => Promise<CacheRuntime> = () => import('./runtime'),
): Promise<void> {
  hydratedUsers.delete(userID);
  const existing = getActiveUserCacheStore();
  clearActiveUserCacheStore(userID);

  const wipePromise =
    existing && existing.userID === userID
      ? existing.wipe().then(() => undefined)
      : loadRuntime().then((rt) => rt.wipeUserCacheStore(userID));

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, timeoutMs));
    void wipePromise.then(done, done);
  });
}

export function clearHydratedUser(userID: string): void {
  hydratedUsers.delete(userID);
}

export function resetHydratedUsersForTesting(): void {
  hydratedUsers.clear();
}
