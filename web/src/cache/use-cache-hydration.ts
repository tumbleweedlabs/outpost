import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
  AUTH_BROADCAST_CHANNEL,
  clearActiveUserCacheStore,
  clearBrowserCachePolicy,
  clearUserLocalStorage,
  defaultCreateBroadcastChannel,
  getActiveUserCacheStore,
  getLocalTabID,
  isPersistentBrowserStorageAllowed,
  isSyncLeaderForUser,
  registerLocalStorageClearHook,
  registerSessionWipeTrigger,
  setBrowserCachePolicy,
  syncBroadcastChannelName,
  triggerRegisteredSessionWipe,
} from './active-store';
import type {
  PerformCacheDisabledWipeOptions,
  PerformTerminalWipeOptions,
  TerminalWipeReason,
  TerminalWipeResult,
} from './terminal-wipe';
import { HYDRATION_GATE_TIMEOUT_MS, SIGN_OUT_WIPE_TIMEOUT_MS, type CacheApp } from './types';

export {
  clearBrowserCachePolicy,
  clearUserLocalStorage,
  getActiveUserCacheStore,
  getLocalTabID,
  isPersistentBrowserStorageAllowed,
  isSyncLeaderForUser,
  registerLocalStorageClearHook,
  registerSessionWipeTrigger,
  setBrowserCachePolicy,
  triggerRegisteredSessionWipe,
};
export type { TerminalWipeReason, TerminalWipeResult };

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
  if (app === null || hydratedUsers.has(userID) || !isPersistentBrowserStorageAllowed(userID))
    return true;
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
      const disabledByPolicy = !isPersistentBrowserStorageAllowed(userID);
      const store = rt.setActiveUserCacheStore(
        userID,
        disabledByPolicy ? { disabled: true } : undefined,
      );
      if (disabledByPolicy) store.setDisabled(true);
      detachPersistence = rt.attachQueryPersistence(queryClient, store, {
        isLeader: () => isSyncLeaderForUser(store.userID),
      });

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
        await rt.hydrateActiveApp({
          store,
          queryClient,
          app: activeApp,
          timeoutMs: remainingMs,
          signal,
        });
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
  const activeAppRef = useRef(activeApp);
  activeAppRef.current = activeApp;

  useEffect(() => {
    const controller = new AbortController();
    const cleanup = startWorkspaceCacheHydration({
      userID,
      activeApp: activeAppRef.current,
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
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(settle, Math.max(0, timeoutMs));
    void wipePromise.then(settle, settle);
  });
}

export function clearHydratedUser(userID: string): void {
  hydratedUsers.delete(userID);
}

function raceRuntime(
  loadRuntime: () => Promise<CacheRuntime>,
  ms: number,
): Promise<CacheRuntime | null> {
  return new Promise((res) => {
    let done = false;
    const fin = (v: CacheRuntime | null) => {
      if (!done) {
        done = true;
        clearTimeout(t);
        res(v);
      }
    };
    const t = setTimeout(() => fin(null), Math.max(0, ms));
    void loadRuntime().then(fin, () => fin(null));
  });
}

export async function runWorkspaceTerminalWipe(
  options: Omit<PerformTerminalWipeOptions, 'wipePersistentStore'> & {
    readonly loadRuntime?: () => Promise<CacheRuntime>;
  },
): Promise<TerminalWipeResult> {
  const { loadRuntime = () => import('./runtime'), ...rest } = options;
  const timeoutMs = rest.timeoutMs ?? SIGN_OUT_WIPE_TIMEOUT_MS;
  hydratedUsers.delete(rest.userID);
  const includeSharedKeys = !isPersistentBrowserStorageAllowed(rest.userID);
  const existing = rest.store !== undefined ? rest.store : getActiveUserCacheStore();
  clearActiveUserCacheStore(rest.userID);
  clearUserLocalStorage(rest.userID, { includeSharedKeys, clearMemoryDrafts: true });
  try {
    rest.onLocalCleanup?.();
  } catch {
    /* ignore */
  }

  const startedAt = Date.now();
  const rt = await raceRuntime(loadRuntime, timeoutMs);
  if (rt) {
    const res = await rt.performTerminalWipe({
      ...rest,
      timeoutMs: Math.max(0, timeoutMs - Math.max(0, Date.now() - startedAt)),
      store: existing,
      onLocalCleanup: undefined,
      wipePersistentStore: (uid) => rt.wipeUserCacheStore(uid, { terminal: true }),
    });
    rt.evictUserCacheStore(rest.userID);
    return res;
  }

  const store = existing?.userID === rest.userID ? existing : null;
  if (rest.fromSiblingTab) {
    store?.markTerminallyWiped(rest.remoteGeneration);
  } else {
    void store?.wipe({ terminal: true }).catch(() => undefined);
    void rest.clearNoteDrafts?.(rest.userID).catch(() => undefined);
    const payload = {
      type: 'auth.terminal_wipe',
      tabID: rest.tabID ?? getLocalTabID(),
      userID: rest.userID,
      reason: rest.reason,
    } as const;
    for (const name of [syncBroadcastChannelName(rest.userID), AUTH_BROADCAST_CHANNEL]) {
      const ch = (rest.createBroadcastChannel ?? defaultCreateBroadcastChannel)(name);
      if (!ch) continue;
      try {
        ch.postMessage(payload);
      } catch {
        /* ignore */
      }
      try {
        ch.close();
      } catch {
        /* ignore */
      }
    }
  }
  try {
    rest.closeNoteRecovery?.();
  } catch {
    /* ignore */
  }
  await rest.onEndSession?.();
  return { timedOut: true };
}

export async function runWorkspaceCacheDisabledWipe(
  options: Omit<PerformCacheDisabledWipeOptions, 'wipePersistentStore'> & {
    readonly loadRuntime?: () => Promise<CacheRuntime>;
  },
): Promise<TerminalWipeResult> {
  const { loadRuntime = () => import('./runtime'), ...rest } = options;
  const disableCache = rest.disableCache ?? true;
  hydratedUsers.delete(rest.userID);
  if (disableCache) setBrowserCachePolicy(rest.userID, false);
  clearUserLocalStorage(rest.userID, { includeSharedKeys: true, clearMemoryDrafts: !disableCache });
  const existing = rest.store !== undefined ? rest.store : getActiveUserCacheStore();
  if (disableCache && existing?.userID === rest.userID) existing.setDisabled(true);
  const rt = await raceRuntime(loadRuntime, rest.timeoutMs ?? SIGN_OUT_WIPE_TIMEOUT_MS);
  if (!rt) return { timedOut: true };
  return rt.performCacheDisabledWipe({
    ...rest,
    store: existing,
    wipePersistentStore: (uid) => rt.wipeUserCacheStore(uid, { terminal: false, disableCache }),
  });
}

export async function syncDisabledBrowserCacheOnDisk(
  userID: string,
  transitionedOff: boolean,
  loadRuntime: () => Promise<CacheRuntime> = () => import('./runtime'),
): Promise<void> {
  hydratedUsers.delete(userID);
  setBrowserCachePolicy(userID, false);
  clearUserLocalStorage(userID, { includeSharedKeys: true, clearMemoryDrafts: false });
  const existing = getActiveUserCacheStore();
  if (existing?.userID === userID) existing.setDisabled(true);
  const rt = await raceRuntime(loadRuntime, SIGN_OUT_WIPE_TIMEOUT_MS);
  if (!rt) return;
  await rt.wipeDisabledCacheIfPresent({
    userID,
    transitionedOff,
    store: existing,
    wipePersistentStore: (uid) =>
      rt.wipeUserCacheStore(uid, { terminal: false, disableCache: true }),
  });
}

export function resetHydratedUsersForTesting(): void {
  hydratedUsers.clear();
}
