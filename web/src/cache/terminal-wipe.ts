import {
  AUTH_BROADCAST_CHANNEL,
  clearActiveUserCacheStore,
  clearUserLocalStorage,
  closeExternalHandles,
  createTabID,
  defaultCreateBroadcastChannel,
  getActiveUserCacheStore,
  getLocalTabID,
  isPersistentBrowserStorageAllowed,
  setBrowserCachePolicy,
  syncBroadcastChannelName,
  syncLeaderLockName,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
} from './active-store';
import { CACHE_DB_PREFIX, SIGN_OUT_WIPE_TIMEOUT_MS, type UserCacheStore } from './types';

export {
  AUTH_BROADCAST_CHANNEL,
  createTabID,
  defaultCreateBroadcastChannel,
  getLocalTabID,
  syncBroadcastChannelName,
  syncLeaderLockName,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
};

export type TerminalWipeReason =
  | 'sign_out'
  | 'http_401'
  | 'auth.expired'
  | 'auth.revoked'
  | 'stream_auth_error'
  | 'sibling_wipe'
  | 'bfcache_terminal_wipe';

export interface TerminalWipeBroadcast {
  readonly type: 'auth.terminal_wipe';
  readonly tabID: string;
  readonly userID: string;
  readonly reason: TerminalWipeReason;
  readonly generation?: number;
}

export interface CacheDisabledWipeBroadcast {
  readonly type: 'cache.disabled_wipe';
  readonly tabID: string;
  readonly userID: string;
  readonly generation: number;
  readonly disableCache?: boolean;
}

export interface PerformTerminalWipeOptions {
  readonly userID: string;
  readonly reason: TerminalWipeReason;
  readonly tabID?: string;
  readonly store?: UserCacheStore | null;
  readonly timeoutMs?: number;
  readonly fromSiblingTab?: boolean;
  readonly remoteGeneration?: number;
  readonly clearNoteDrafts?: (userID: string) => Promise<void>;
  readonly closeNoteRecovery?: () => void;
  readonly onLocalCleanup?: () => void;
  readonly onEndSession?: () => Promise<void> | void;
  readonly wipePersistentStore?: (userID: string) => Promise<number>;
  readonly createBroadcastChannel?: BroadcastChannelFactory;
}

export interface TerminalWipeResult {
  readonly generation?: number;
  readonly timedOut: boolean;
}

const inFlightByTabUser = new Map<string, Promise<TerminalWipeResult>>();

function postOnce(
  factory: BroadcastChannelFactory,
  channelName: string,
  payload: TerminalWipeBroadcast | CacheDisabledWipeBroadcast,
): void {
  const ch = factory(channelName);
  if (!ch) return;
  try {
    ch.postMessage(payload);
  } catch {
    // Channel may be unavailable in restricted contexts.
  } finally {
    try {
      ch.close();
    } catch {
      /* ignore */
    }
  }
}

function awaitBounded<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ value?: T; timedOut: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: { value?: T; timedOut: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => finish({ timedOut: true }), Math.max(0, timeoutMs));
    void promise.then(
      (value) => finish({ value, timedOut: false }),
      () => finish({ timedOut: false }),
    );
  });
}

async function clearNoteRecoveryDirectly(
  idbFactory: IDBFactory | null,
  userID: string,
  skipIfAbsent = false,
): Promise<void> {
  if (!idbFactory || typeof IDBKeyRange === 'undefined') return;
  if (skipIfAbsent && typeof idbFactory.databases === 'function') {
    try {
      const dbs = await idbFactory.databases();
      if (!dbs.some((d) => d.name === 'outpost-note-recovery')) return;
    } catch {
      // Fall through when enumeration is unavailable.
    }
  }
  return new Promise<void>((resolve) => {
    try {
      const req = idbFactory.open('outpost-note-recovery', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('drafts')) {
          db.createObjectStore('drafts').createIndex('expiresAt', 'expiresAt');
        }
      };
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction('drafts', 'readwrite');
          const store = tx.objectStore('drafts');
          const genKey = ['logout', userID];
          const gReq = store.get(genKey);
          gReq.onsuccess = () => {
            store.put(((gReq.result as number | undefined) ?? 0) + 1, genKey);
          };
          store.delete(IDBKeyRange.bound(['draft', userID], ['draft', userID, []]));
          tx.oncomplete = () => {
            try {
              db.close();
            } catch {
              /* ignore */
            }
            resolve();
          };
          tx.onabort = () => {
            try {
              db.close();
            } catch {
              /* ignore */
            }
            resolve();
          };
        } catch {
          try {
            db.close();
          } catch {
            /* ignore */
          }
          resolve();
        }
      };
    } catch {
      resolve();
    }
  });
}

/**
 * Atomically wipes a User's local read-through IndexedDB cache and
 * `outpost-note-recovery` drafts (bumping generation counters in place so no
 * sibling tab can ever resurrect wiped bytes), broadcasts `auth.terminal_wipe`
 * across tabs, and ends the local session. Coalesces concurrent triggers per tab+User.
 */
export function performTerminalWipe(
  options: PerformTerminalWipeOptions,
): Promise<TerminalWipeResult> {
  const { userID } = options;
  const tabID = options.tabID ?? getLocalTabID();
  const flightKey = `${tabID}:${userID}`;
  const existing = inFlightByTabUser.get(flightKey);
  if (existing) return existing;

  const run = (async (): Promise<TerminalWipeResult> => {
    const timeoutMs = options.timeoutMs ?? SIGN_OUT_WIPE_TIMEOUT_MS;
    const factory = options.createBroadcastChannel ?? defaultCreateBroadcastChannel;
    const store = options.store !== undefined ? options.store : getActiveUserCacheStore();
    const matchingStore = store && store.userID === userID ? store : null;

    const includeSharedKeys = !isPersistentBrowserStorageAllowed(userID);
    clearActiveUserCacheStore(userID);
    clearUserLocalStorage(userID, { includeSharedKeys, clearMemoryDrafts: true });
    try {
      options.onLocalCleanup?.();
    } catch {
      /* ignore */
    }

    let generation: number | undefined = options.remoteGeneration;
    let timedOut = false;

    if (options.fromSiblingTab) {
      matchingStore?.markTerminallyWiped(options.remoteGeneration);
      closeExternalHandles();
      try {
        options.closeNoteRecovery?.();
      } catch {
        /* ignore */
      }
    } else {
      const idbWipeP: Promise<number | undefined> = matchingStore
        ? matchingStore.wipe({ terminal: true })
        : options.wipePersistentStore
          ? options.wipePersistentStore(userID)
          : Promise.resolve(undefined);

      const defaultIdb = typeof indexedDB !== 'undefined' && indexedDB ? indexedDB : null;
      const draftsWipeP = (
        options.clearNoteDrafts
          ? options.clearNoteDrafts(userID)
          : clearNoteRecoveryDirectly(defaultIdb, userID, includeSharedKeys)
      ).catch(() => undefined);

      const settled = await awaitBounded(
        Promise.all([idbWipeP.catch(() => undefined), draftsWipeP]).then(([gen]) => gen),
        timeoutMs,
      );
      generation = settled.value;
      timedOut = settled.timedOut;
      closeExternalHandles();
      try {
        options.closeNoteRecovery?.();
      } catch {
        /* ignore */
      }

      const msg: TerminalWipeBroadcast = {
        type: 'auth.terminal_wipe',
        tabID,
        userID,
        reason: options.reason,
        generation,
      };
      postOnce(factory, syncBroadcastChannelName(userID), msg);
      postOnce(factory, AUTH_BROADCAST_CHANNEL, msg);
    }

    if (options.onEndSession) {
      await options.onEndSession();
    }
    return { generation, timedOut };
  })();

  inFlightByTabUser.set(flightKey, run);
  void run.finally(() => {
    if (inFlightByTabUser.get(flightKey) === run) {
      inFlightByTabUser.delete(flightKey);
    }
  });
  return run;
}

export interface PerformCacheDisabledWipeOptions {
  readonly userID: string;
  readonly tabID?: string;
  readonly store?: UserCacheStore | null;
  readonly timeoutMs?: number;
  /**
   * Defaults to `true` (Admin/User live cache disable). Pass `false` for a
   * manual "Clear browser cache on this device" action that keeps caching enabled.
   */
  readonly disableCache?: boolean;
  readonly clearNoteDrafts?: (userID: string) => Promise<void>;
  readonly wipePersistentStore?: (userID: string) => Promise<number>;
  readonly createBroadcastChannel?: BroadcastChannelFactory;
}

/**
 * Live cache-disabled (or manual clear) wipe without signing the User out
 * (extension point for #1395): atomically bumps the non-terminal IDB generation
 * counter, clears note-recovery drafts, and broadcasts to sibling tabs.
 */
export async function performCacheDisabledWipe(
  options: PerformCacheDisabledWipeOptions,
): Promise<TerminalWipeResult> {
  const { userID } = options;
  const tabID = options.tabID ?? getLocalTabID();
  const disableCache = options.disableCache ?? true;
  const timeoutMs = options.timeoutMs ?? SIGN_OUT_WIPE_TIMEOUT_MS;
  const factory = options.createBroadcastChannel ?? defaultCreateBroadcastChannel;
  const store = options.store !== undefined ? options.store : getActiveUserCacheStore();
  const matchingStore = store && store.userID === userID ? store : null;

  if (disableCache) {
    setBrowserCachePolicy(userID, false);
    matchingStore?.setDisabled(true);
  }
  // Live cache-disabled wipes (SSE / Admin / User disable) scrub disk storage only,
  // preserving in-memory note drafts so editing continues without data loss; manual
  // "Clear browser cache on this device" (disableCache === false) clears memory drafts too.
  clearUserLocalStorage(userID, { includeSharedKeys: true, clearMemoryDrafts: !disableCache });

  const idbWipeP: Promise<number | undefined> = matchingStore
    ? matchingStore.wipe({ terminal: false, disableCache })
    : options.wipePersistentStore
      ? options.wipePersistentStore(userID)
      : Promise.resolve(undefined);

  const defaultIdb = typeof indexedDB !== 'undefined' && indexedDB ? indexedDB : null;
  const draftsWipeP = (
    options.clearNoteDrafts
      ? options.clearNoteDrafts(userID)
      : clearNoteRecoveryDirectly(defaultIdb, userID, true)
  ).catch(() => undefined);

  const settled = await awaitBounded(
    Promise.all([idbWipeP.catch(() => undefined), draftsWipeP]).then(([gen]) => gen),
    timeoutMs,
  );

  const generation = settled.value ?? matchingStore?.getGeneration() ?? 0;
  postOnce(factory, syncBroadcastChannelName(userID), {
    type: 'cache.disabled_wipe',
    tabID,
    userID,
    generation,
    disableCache,
  });

  return { generation, timedOut: settled.timedOut };
}

/**
 * Enforces disabled browser cache policy on disk: wipes immediately when
 * transitioning from enabled -> disabled, or only when an existing Outpost
 * database is already present on disk (avoiding creating empty DBs on a clean
 * Shared Device browser).
 */
export async function wipeDisabledCacheIfPresent(
  options: Omit<PerformCacheDisabledWipeOptions, 'disableCache'> & {
    readonly transitionedOff: boolean;
    readonly indexedDB?: IDBFactory | null;
  },
): Promise<void> {
  if (options.transitionedOff) {
    await performCacheDisabledWipe({ ...options, disableCache: true });
    return;
  }
  const idbFactory =
    options.indexedDB !== undefined
      ? options.indexedDB
      : typeof indexedDB !== 'undefined' && indexedDB
        ? indexedDB
        : null;
  if (!idbFactory || typeof idbFactory.databases !== 'function') return;
  try {
    const dbs = await idbFactory.databases();
    const userDbName = `${CACHE_DB_PREFIX}${encodeURIComponent(options.userID)}`;
    if (dbs.some((d) => d.name === userDbName || d.name === 'outpost-note-recovery')) {
      await performCacheDisabledWipe({ ...options, disableCache: true });
    }
  } catch {
    // Ignore restricted IDB enumeration.
  }
}

export interface ColdUnauthorizedWipeOptions {
  readonly indexedDB?: IDBFactory | null;
  readonly listDatabaseNames?: () => Promise<readonly string[]>;
  readonly wipePersistentStore: (userID: string) => Promise<number>;
  readonly clearNoteDrafts?: (userID: string) => Promise<void>;
  readonly createBroadcastChannel?: BroadcastChannelFactory;
  readonly timeoutMs?: number;
}

/**
 * Discovers any leftover per-User IndexedDB caches on a cold-load HTTP 401
 * (before `Workspace` mounts, e.g. `/api/v1/me` returning 401 after an overnight
 * expiry/revocation) and runs an atomic terminal wipe on each User's cache and
 * `outpost-note-recovery` drafts.
 */
export async function wipeAllCachedUsersOnColdUnauthorized(
  options: ColdUnauthorizedWipeOptions,
): Promise<string[]> {
  const idbFactory =
    options.indexedDB !== undefined
      ? options.indexedDB
      : typeof indexedDB !== 'undefined' && indexedDB
        ? indexedDB
        : null;

  let names: readonly string[] = [];
  try {
    if (options.listDatabaseNames) {
      names = await options.listDatabaseNames();
    } else if (idbFactory && typeof idbFactory.databases === 'function') {
      const dbs = await idbFactory.databases();
      names = dbs.map((d) => d.name).filter((n): n is string => typeof n === 'string');
    }
  } catch {
    return [];
  }

  const userIDs: string[] = [];
  for (const name of names) {
    if (!name.startsWith(CACHE_DB_PREFIX)) continue;
    try {
      const decoded = decodeURIComponent(name.slice(CACHE_DB_PREFIX.length));
      if (decoded) userIDs.push(decoded);
    } catch {
      // Ignore malformed database names.
    }
  }
  if (userIDs.length === 0) return [];

  await Promise.all(
    userIDs.map((uid) =>
      performTerminalWipe({
        userID: uid,
        reason: 'http_401',
        timeoutMs: options.timeoutMs,
        wipePersistentStore: options.wipePersistentStore,
        clearNoteDrafts:
          options.clearNoteDrafts ?? ((id) => clearNoteRecoveryDirectly(idbFactory, id)),
        createBroadcastChannel: options.createBroadcastChannel,
      }),
    ),
  );
  return userIDs;
}
