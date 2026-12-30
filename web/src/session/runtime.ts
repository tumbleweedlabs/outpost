import { createUserCacheStore } from '../cache/idb-store';
import {
  attachQueryPersistence,
  flushQueryCacheToStore,
  hydrateActiveApp,
  hydrateRemainingAppsInBackground,
} from '../cache/query-persistence';
import {
  performCacheDisabledWipe,
  performTerminalWipe,
  wipeAllCachedUsersOnColdUnauthorized,
  wipeDisabledCacheIfPresent,
} from '../cache/terminal-wipe';
import type { StorageEstimateLike, WipeCacheOptions } from '../cache/types';
import type { DispatcherRuntimeModule, SessionRuntimeModule, WarmupRuntimeModule } from './ports';

export {
  attachQueryPersistence,
  createUserCacheStore,
  flushQueryCacheToStore,
  hydrateActiveApp,
  hydrateRemainingAppsInBackground,
  performCacheDisabledWipe,
  performTerminalWipe,
  wipeAllCachedUsersOnColdUnauthorized,
  wipeDisabledCacheIfPresent,
};

export async function wipeUserCacheStore(
  userID: string,
  options?: WipeCacheOptions & {
    readonly indexedDB?: IDBFactory | null;
    readonly estimateStorage?: () => Promise<StorageEstimateLike>;
    readonly now?: () => number;
  },
): Promise<number> {
  const store = createUserCacheStore({
    userID,
    indexedDB: options?.indexedDB,
    estimateStorage: options?.estimateStorage,
    now: options?.now,
  });
  try {
    return await store.wipe(options);
  } finally {
    store.close();
  }
}

/**
 * Stage 2a dynamic loader: loads the real-time SSE + delta-sync dispatcher in
 * parallel with active-App hydration so the 150 ms cold-reload gate never waits
 * on real-time chunks.
 */
export async function loadDispatcher(): Promise<DispatcherRuntimeModule> {
  const mod = await import('../realtime/dispatcher');
  return { createWorkspaceEventDispatcher: mod.createWorkspaceEventDispatcher };
}

/**
 * Stage 2b dynamic loader: loads the post-paint background warm-up scheduler
 * and App prefetch adapters strictly after frame 1 (`rAF` + hidden-tab
 * `visibilitychange` fallback).
 */
export async function loadWarmup(): Promise<WarmupRuntimeModule> {
  const mod = await import('../cache/warmup');
  return { createWarmupScheduler: mod.createWarmupScheduler };
}

export interface SessionRuntimeModuleOverrides {
  readonly loadDispatcher?: () => Promise<DispatcherRuntimeModule>;
  readonly loadWarmup?: () => Promise<WarmupRuntimeModule>;
}

/**
 * Constructs a `SessionRuntimeModule` backed by Stage 1's static cache,
 * hydration, wipe, and persistence slice with optional injectable Stage 2a
 * (`loadDispatcher`) and Stage 2b (`loadWarmup`) loaders.
 */
export function createSessionRuntimeModule(
  overrides: SessionRuntimeModuleOverrides = {},
): SessionRuntimeModule {
  return {
    createUserCacheStore,
    wipeUserCacheStore,
    hydrateActiveApp,
    hydrateRemainingAppsInBackground,
    attachQueryPersistence,
    flushQueryCacheToStore,
    performTerminalWipe,
    performCacheDisabledWipe,
    wipeDisabledCacheIfPresent,
    wipeAllCachedUsersOnColdUnauthorized,
    loadDispatcher: overrides.loadDispatcher ?? loadDispatcher,
    loadWarmup: overrides.loadWarmup ?? loadWarmup,
  };
}
