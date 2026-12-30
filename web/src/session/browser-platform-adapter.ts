import type { StorageEstimateLike } from '../cache/types';
import type { ConnectionNavigatorLike } from '../cache/warmup-types';
import { createBroadcastChannel } from '../lib/broadcast-channel';
import type { LockManagerLike, PageTransitionEventLike } from '../realtime/sync-leader';
import type {
  BrowserLifecycleEventMap,
  BrowserLifecycleEventType,
  BrowserPlatformPort,
  StorageLike,
} from './ports';

function readIndexedDB(): IDBFactory | null {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB ? indexedDB : null;
  } catch {
    return null;
  }
}

function readLocalStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' && localStorage ? localStorage : null;
  } catch {
    return null;
  }
}

function readLocks(): LockManagerLike | null {
  try {
    if (typeof window !== 'undefined' && typeof navigator !== 'undefined' && navigator.locks) {
      return navigator.locks as LockManagerLike;
    }
  } catch {
    // Restricted contexts may disallow navigator.locks.
  }
  return null;
}

function generateUUID(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fallback below.
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Production `BrowserPlatformPort` backed by standard browser globals using
 * only bfcache-safe lifecycle events (`freeze`, `resume`, `pagehide`,
 * `pageshow`, `visibilitychange`, `online`).
 */
export function createBrowserPlatformAdapter(): BrowserPlatformPort {
  return {
    get indexedDB(): IDBFactory | null {
      return readIndexedDB();
    },

    async listDatabaseNames(): Promise<readonly string[] | null> {
      const idb = readIndexedDB();
      if (!idb || typeof idb.databases !== 'function') return null;
      try {
        const dbs = await idb.databases();
        return dbs.map((db) => db.name).filter((name): name is string => typeof name === 'string');
      } catch {
        return null;
      }
    },

    async estimateStorage(): Promise<StorageEstimateLike> {
      try {
        if (
          typeof navigator !== 'undefined' &&
          navigator.storage &&
          typeof navigator.storage.estimate === 'function'
        ) {
          return await navigator.storage.estimate();
        }
      } catch {
        // Ignore restricted storage estimate access.
      }
      return {};
    },

    get locks(): LockManagerLike | null {
      return readLocks();
    },

    createBroadcastChannel,

    get localStorage(): StorageLike | null {
      return readLocalStorage();
    },

    now(): number {
      return Date.now();
    },

    setTimeout(callback: () => void, ms?: number): ReturnType<typeof setTimeout> {
      return globalThis.setTimeout(callback, ms);
    },

    clearTimeout(id: ReturnType<typeof setTimeout>): void {
      globalThis.clearTimeout(id);
    },

    get requestAnimationFrame(): ((callback: FrameRequestCallback) => number) | undefined {
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        return (callback: FrameRequestCallback) => window.requestAnimationFrame(callback);
      }
      return undefined;
    },

    get cancelAnimationFrame(): ((id: number) => void) | undefined {
      if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        return (id: number) => window.cancelAnimationFrame(id);
      }
      return undefined;
    },

    get requestIdleCallback():
      | ((callback: IdleRequestCallback, options?: IdleRequestOptions) => number)
      | undefined {
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        return (callback: IdleRequestCallback, options?: IdleRequestOptions) =>
          window.requestIdleCallback(callback, options);
      }
      return undefined;
    },

    get cancelIdleCallback(): ((id: number) => void) | undefined {
      if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
        return (id: number) => window.cancelIdleCallback(id);
      }
      return undefined;
    },

    randomUUID(): string {
      return generateUUID();
    },

    isDocumentHidden(): boolean {
      return typeof document !== 'undefined' ? Boolean(document.hidden) : false;
    },

    getNetworkConnection() {
      if (typeof navigator === 'undefined') return undefined;
      return (navigator as Navigator & ConnectionNavigatorLike).connection;
    },

    subscribeLifecycle<K extends BrowserLifecycleEventType>(
      type: K,
      listener: BrowserLifecycleEventMap[K],
    ): () => void {
      if (type === 'freeze' || type === 'resume' || type === 'visibilitychange') {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
          return () => {};
        }
        const handler = () => {
          (listener as () => void)();
        };
        document.addEventListener(type, handler);
        return () => {
          document.removeEventListener(type, handler);
        };
      }

      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
        return () => {};
      }
      if (type === 'pagehide') {
        const handler = (event: PageTransitionEvent) => {
          (listener as (ev: PageTransitionEventLike) => void)(event);
        };
        window.addEventListener('pagehide', handler);
        return () => {
          window.removeEventListener('pagehide', handler);
        };
      }

      if (type === 'pageshow') {
        const handler = (event: PageTransitionEvent) => {
          (listener as (ev: PageTransitionEventLike) => void)(event);
        };
        window.addEventListener('pageshow', handler);
        return () => {
          window.removeEventListener('pageshow', handler);
        };
      }

      const handler = () => {
        (listener as () => void)();
      };
      window.addEventListener('online', handler);
      return () => {
        window.removeEventListener('online', handler);
      };
    },
  };
}

export const browserPlatformAdapter: BrowserPlatformPort = createBrowserPlatformAdapter();
