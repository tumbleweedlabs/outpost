import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { endSession } from '../api/queries';
import type { CachePatchNotice, SyncRole } from './sync-leader';
import type {
  NoteRefreshSubscribe,
  SessionEndedInfo,
  WorkspaceEventDispatcher,
} from './dispatcher';
import type { ConnectionStatus } from './events';

const WorkspaceEventDispatcherContext = createContext<WorkspaceEventDispatcher | null>(null);

export const WorkspaceEventsProvider = WorkspaceEventDispatcherContext.Provider;

export function useWorkspaceEventDispatcher(): WorkspaceEventDispatcher | null {
  return useContext(WorkspaceEventDispatcherContext);
}

export interface UseWorkspaceEventsOptions {
  readonly onSessionEnded?: (info: SessionEndedInfo) => void;
  readonly onCloseExternalHandles?: () => void;
  readonly onCacheDisabledWipe?: (generation: number, disableCache: boolean) => void;
}

const INITIAL_LOAD_RETRY_MS = 1_000;
const MAX_LOAD_RETRY_MS = 30_000;

/**
 * Lightweight synchronous proxy around `WorkspaceEventDispatcher` that keeps
 * the SSE/delta-sync runtime (`dispatcher.ts`, `delta-sync.ts`, `sync-leader.ts`,
 * `eventsource-parser`) out of the initial `/mail` static bundle and loads it
 * asynchronously as soon as the Workspace mounts, retrying with backoff and on
 * `online` if the chunk load transiently fails.
 */
export function createLazyWorkspaceEventDispatcher(
  userID: string,
  queryClient: QueryClient,
  optionsRef: { current: UseWorkspaceEventsOptions | undefined },
  loadDispatcher: () => Promise<typeof import('./dispatcher')> = () => import('./dispatcher'),
): WorkspaceEventDispatcher {
  let real: WorkspaceEventDispatcher | null = null;
  let unsubs: Array<() => void> = [];
  let running = false;
  let startEpoch = 0;
  let status: ConnectionStatus = 'connecting';
  let role: SyncRole = 'follower';
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelayMs = INITIAL_LOAD_RETRY_MS;
  let onlineCleanup: (() => void) | null = null;

  const statusListeners = new Set<() => void>();
  const roleListeners = new Set<() => void>();
  const cachePatchListeners = new Set<(patch: CachePatchNotice) => void>();
  const cacheDisabledWipeListeners = new Set<(generation: number, disableCache: boolean) => void>();
  const noteRefreshListeners = new Set<{
    itemID: string;
    onRefresh: (reconnect: boolean) => void;
  }>();
  const noteRefreshRealUnsubs = new Map<
    { itemID: string; onRefresh: (reconnect: boolean) => void },
    () => void
  >();

  const notifyStatus = () => {
    for (const fn of [...statusListeners]) if (statusListeners.has(fn)) fn();
  };
  const notifyRole = () => {
    for (const fn of [...roleListeners]) if (roleListeners.has(fn)) fn();
  };
  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    if (onlineCleanup) {
      onlineCleanup();
      onlineCleanup = null;
    }
  };

  const attachReal = (instance: WorkspaceEventDispatcher) => {
    clearRetry();
    retryDelayMs = INITIAL_LOAD_RETRY_MS;
    real = instance;
    unsubs = [
      instance.subscribeStatus(() => {
        status = instance.getStatus();
        notifyStatus();
      }),
      instance.subscribeRole(() => {
        role = instance.getRole();
        notifyRole();
      }),
      instance.subscribeCachePatch((patch) => {
        for (const fn of [...cachePatchListeners]) if (cachePatchListeners.has(fn)) fn(patch);
      }),
      instance.subscribeCacheDisabledWipe((gen, disable) => {
        for (const fn of [...cacheDisabledWipeListeners])
          if (cacheDisabledWipeListeners.has(fn)) fn(gen, disable);
      }),
    ];
    for (const entry of noteRefreshListeners) {
      noteRefreshRealUnsubs.set(
        entry,
        instance.subscribeNoteRefresh(entry.itemID, entry.onRefresh),
      );
    }
    instance.start();
    const nextStatus = instance.getStatus();
    if (nextStatus !== status) {
      status = nextStatus;
      notifyStatus();
    }
    const nextRole = instance.getRole();
    if (nextRole !== role) {
      role = nextRole;
      notifyRole();
    }
  };

  const detachReal = () => {
    clearRetry();
    for (const u of unsubs) u();
    unsubs = [];
    for (const u of noteRefreshRealUnsubs.values()) u();
    noteRefreshRealUnsubs.clear();
    if (real) {
      real.stop();
      real = null;
    }
  };

  const attemptLoad = (epoch: number) => {
    if (!running || epoch !== startEpoch) return;
    clearRetry();
    void loadDispatcher()
      .then(({ createWorkspaceEventDispatcher }) => {
        if (!running || epoch !== startEpoch) return;
        const instance = createWorkspaceEventDispatcher({
          userID,
          queryClient,
          onSessionEnded: (info) => {
            if (optionsRef.current?.onSessionEnded) {
              optionsRef.current.onSessionEnded(info);
            } else {
              void endSession(queryClient, userID);
            }
          },
          onCloseExternalHandles: () => optionsRef.current?.onCloseExternalHandles?.(),
          onCacheDisabledWipe: (gen, disableCache) =>
            optionsRef.current?.onCacheDisabledWipe?.(gen, disableCache),
        });
        attachReal(instance);
      })
      .catch(() => {
        if (!running || epoch !== startEpoch) return;
        if (status !== 'reconnecting') {
          status = 'reconnecting';
          notifyStatus();
        }
        const delay = retryDelayMs;
        retryDelayMs = Math.min(MAX_LOAD_RETRY_MS, retryDelayMs * 2);
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          attemptLoad(epoch);
        }, delay);
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          const onOnline = () => {
            retryDelayMs = INITIAL_LOAD_RETRY_MS;
            attemptLoad(epoch);
          };
          window.addEventListener('online', onOnline, { once: true });
          onlineCleanup = () => window.removeEventListener('online', onOnline);
        }
      });
  };

  const subscribeNoteRefresh: NoteRefreshSubscribe = (itemID, onRefresh) => {
    const entry = { itemID, onRefresh };
    noteRefreshListeners.add(entry);
    if (real) {
      noteRefreshRealUnsubs.set(entry, real.subscribeNoteRefresh(itemID, onRefresh));
    }
    return () => {
      noteRefreshListeners.delete(entry);
      const u = noteRefreshRealUnsubs.get(entry);
      if (u) {
        noteRefreshRealUnsubs.delete(entry);
        u();
      }
    };
  };

  return {
    userID,
    getStatus: () => (real ? real.getStatus() : status),
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    getRole: () => (real ? real.getRole() : role),
    isLeader: () => (real ? real.isLeader() : role === 'leader'),
    subscribeRole(listener) {
      roleListeners.add(listener);
      return () => {
        roleListeners.delete(listener);
      };
    },
    broadcastCachePatch(patch) {
      real?.broadcastCachePatch(patch);
    },
    subscribeCachePatch(listener) {
      cachePatchListeners.add(listener);
      return () => {
        cachePatchListeners.delete(listener);
      };
    },
    broadcastCacheDisabledWipe(generation, disableCache = true) {
      real?.broadcastCacheDisabledWipe(generation, disableCache);
    },
    subscribeCacheDisabledWipe(listener) {
      cacheDisabledWipeListeners.add(listener);
      return () => {
        cacheDisabledWipeListeners.delete(listener);
      };
    },
    subscribeNoteRefresh,
    start() {
      if (running) return;
      running = true;
      retryDelayMs = INITIAL_LOAD_RETRY_MS;
      const epoch = (startEpoch += 1);
      attemptLoad(epoch);
    },
    stop() {
      if (!running && !real) return;
      running = false;
      startEpoch += 1;
      detachReal();
      if (role !== 'suspended') {
        role = 'suspended';
        notifyRole();
      }
    },
  };
}

export function useWorkspaceEvents(
  userID: string,
  options?: UseWorkspaceEventsOptions,
): {
  status: ConnectionStatus;
  dispatcher: WorkspaceEventDispatcher;
} {
  const queryClient = useQueryClient();
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const dispatcher = useMemo(
    () => createLazyWorkspaceEventDispatcher(userID, queryClient, optionsRef),
    [queryClient, userID],
  );

  const status = useSyncExternalStore(
    dispatcher.subscribeStatus,
    dispatcher.getStatus,
    dispatcher.getStatus,
  );

  useEffect(() => {
    dispatcher.start();
    return () => dispatcher.stop();
  }, [dispatcher]);

  return { status, dispatcher };
}
