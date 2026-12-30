import {
  defaultCreateBroadcastChannel,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
} from '../lib/broadcast-channel';
import type { CacheDisableReason } from '../session/ports';
import {
  AUTH_BROADCAST_CHANNEL,
  clearActiveUserCacheStore,
  clearUserLocalStorage,
  closeExternalHandles,
  createTabID,
  getActiveUserCacheStore,
  getLocalTabID,
  isPersistentBrowserStorageAllowed,
  setBrowserCachePolicy,
  syncBroadcastChannelName,
  syncLeaderLockName,
  type ClearUserLocalStorageOptions,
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
  readonly reason?: CacheDisableReason;
}

export type TerminalWipeInFlightMap = Map<string, Promise<TerminalWipeResult>>;

export interface PerformTerminalWipeOptions {
  readonly userID: string;
  readonly reason: TerminalWipeReason;
  readonly tabID?: string;
  readonly getTabID?: () => string;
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
  /**
   * Per-host `userID`-keyed coalescing map so rotating `tabID` on bfcache
   * `pageshow` mid-wipe never splits an in-flight wipe across two keys.
   */
  readonly inFlightByUser?: TerminalWipeInFlightMap;
  readonly clearLocalStorage?: (userID: string, options?: ClearUserLocalStorageOptions) => void;
  readonly closeExternalHandles?: () => void;
  readonly isPersistentStorageAllowed?: (userID: string) => boolean;
  readonly clearActiveStore?: (userID: string) => void;
  readonly indexedDB?: IDBFactory | null;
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
 * Scans `outpost-note-recovery` in a single `readwrite` transaction, collects
 * every distinct `userID` from `['draft', userID, ...]` keys, bumps each user's
 * `['logout', userID]` generation counter in place (for both draft owners and
 * any `extraUserIDs` passed by the caller), and deletes all drafts without
 * calling `deleteDatabase`.
 */
export async function clearAllNoteRecoveryDirectly(
  idbFactory: IDBFactory | null,
  extraUserIDs: readonly string[] = [],
): Promise<string[]> {
  if (!idbFactory || typeof IDBKeyRange === 'undefined') return [];
  return new Promise<string[]>((resolve) => {
    try {
      const req = idbFactory.open('outpost-note-recovery', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('drafts')) {
          db.createObjectStore('drafts').createIndex('expiresAt', 'expiresAt');
        }
      };
      req.onerror = () => resolve([]);
      req.onblocked = () => resolve([]);
      req.onsuccess = () => {
        const db = req.result;
        const closeDb = () => {
          try {
            db.close();
          } catch {
            /* ignore */
          }
        };
        const foundDraftUsers = new Set<string>();
        try {
          if (!db.objectStoreNames.contains('drafts')) {
            closeDb();
            resolve([]);
            return;
          }
          const tx = db.transaction('drafts', 'readwrite');
          const store = tx.objectStore('drafts');
          const draftRange = IDBKeyRange.bound(['draft'], ['draft', []]);
          const keysReq = store.getAllKeys(draftRange);
          keysReq.onsuccess = () => {
            const keys = Array.isArray(keysReq.result) ? keysReq.result : [];
            const usersToBump = new Set<string>(extraUserIDs.filter(Boolean));
            for (const key of keys) {
              if (
                Array.isArray(key) &&
                key[0] === 'draft' &&
                typeof key[1] === 'string' &&
                key[1]
              ) {
                foundDraftUsers.add(key[1]);
                usersToBump.add(key[1]);
              }
            }
            for (const userID of usersToBump) {
              const genKey = ['logout', userID];
              const gReq = store.get(genKey);
              gReq.onsuccess = () => {
                store.put(((gReq.result as number | undefined) ?? 0) + 1, genKey);
              };
            }
            if (keys.length > 0) {
              store.delete(draftRange);
            }
          };

          tx.oncomplete = () => {
            closeDb();
            resolve([...foundDraftUsers]);
          };
          tx.onabort = () => {
            closeDb();
            resolve([]);
          };
          tx.onerror = () => {
            closeDb();
            resolve([]);
          };
        } catch {
          closeDb();
          resolve([]);
        }
      };
    } catch {
      resolve([]);
    }
  });
}

/**
 * Atomically wipes a User's local read-through IndexedDB cache and
 * `outpost-note-recovery` drafts (bumping generation counters in place so no
 * sibling tab can ever resurrect wiped bytes), broadcasts `auth.terminal_wipe`
 * across tabs, and ends the local session. Coalesces concurrent triggers per
 * host+User when `inFlightByUser` is supplied (or per tab+User on legacy calls).
 */
export function performTerminalWipe(
  options: PerformTerminalWipeOptions,
): Promise<TerminalWipeResult> {
  const { userID } = options;
  const resolveTabID = () => options.getTabID?.() ?? options.tabID ?? getLocalTabID();
  const flightMap = options.inFlightByUser ?? inFlightByTabUser;
  const flightKey = options.inFlightByUser ? userID : `${resolveTabID()}:${userID}`;
  const existing = flightMap.get(flightKey);
  if (existing) return existing;

  const run = (async (): Promise<TerminalWipeResult> => {
    const timeoutMs = options.timeoutMs ?? SIGN_OUT_WIPE_TIMEOUT_MS;
    const factory = options.createBroadcastChannel ?? defaultCreateBroadcastChannel;
    const store = options.store !== undefined ? options.store : getActiveUserCacheStore();
    const matchingStore = store && store.userID === userID ? store : null;
    const isStorageAllowed =
      options.isPersistentStorageAllowed ?? isPersistentBrowserStorageAllowed;
    const clearLocal = options.clearLocalStorage ?? clearUserLocalStorage;
    const closeHandles = options.closeExternalHandles ?? closeExternalHandles;
    const idbFactory =
      options.indexedDB !== undefined
        ? options.indexedDB
        : typeof indexedDB !== 'undefined' && indexedDB
          ? indexedDB
          : null;

    const includeSharedKeys = !isStorageAllowed(userID);
    if (options.clearActiveStore) {
      options.clearActiveStore(userID);
    } else if (!options.inFlightByUser) {
      clearActiveUserCacheStore(userID);
    }
    clearLocal(userID, { includeSharedKeys, clearMemoryDrafts: true });
    try {
      options.onLocalCleanup?.();
    } catch {
      /* ignore */
    }

    let generation: number | undefined = options.remoteGeneration;
    let timedOut = false;

    if (options.fromSiblingTab) {
      matchingStore?.markTerminallyWiped(options.remoteGeneration);
      closeHandles();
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

      const draftsWipeP = (
        options.clearNoteDrafts
          ? options.clearNoteDrafts(userID)
          : clearNoteRecoveryDirectly(idbFactory, userID, includeSharedKeys)
      ).catch(() => undefined);

      const settled = await awaitBounded(
        Promise.all([idbWipeP.catch(() => undefined), draftsWipeP]).then(([gen]) => gen),
        timeoutMs,
      );
      generation = settled.value;
      timedOut = settled.timedOut;
      closeHandles();
      try {
        options.closeNoteRecovery?.();
      } catch {
        /* ignore */
      }

      const msg: TerminalWipeBroadcast = {
        type: 'auth.terminal_wipe',
        tabID: resolveTabID(),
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

  flightMap.set(flightKey, run);
  void run.finally(() => {
    if (flightMap.get(flightKey) === run) {
      flightMap.delete(flightKey);
    }
  });
  return run;
}

export interface PerformCacheDisabledWipeOptions {
  readonly userID: string;
  readonly tabID?: string;
  readonly getTabID?: () => string;
  readonly store?: UserCacheStore | null;
  readonly timeoutMs?: number;
  /**
   * Defaults to `true` (Admin/User live cache disable). Pass `false` for a
   * manual "Clear browser cache on this device" action that keeps caching enabled.
   */
  readonly disableCache?: boolean;
  readonly reason?: CacheDisableReason;
  readonly clearNoteDrafts?: (userID: string) => Promise<void>;
  readonly wipePersistentStore?: (userID: string) => Promise<number>;
  readonly createBroadcastChannel?: BroadcastChannelFactory;
  readonly clearLocalStorage?: (userID: string, options?: ClearUserLocalStorageOptions) => void;
  readonly onDisablePolicy?: (userID: string, reason?: CacheDisableReason) => void;
  readonly indexedDB?: IDBFactory | null;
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
  const resolveTabID = () => options.getTabID?.() ?? options.tabID ?? getLocalTabID();
  const disableCache = options.disableCache ?? true;
  const timeoutMs = options.timeoutMs ?? SIGN_OUT_WIPE_TIMEOUT_MS;
  const factory = options.createBroadcastChannel ?? defaultCreateBroadcastChannel;
  const store = options.store !== undefined ? options.store : getActiveUserCacheStore();
  const matchingStore = store && store.userID === userID ? store : null;
  const clearLocal = options.clearLocalStorage ?? clearUserLocalStorage;
  const idbFactory =
    options.indexedDB !== undefined
      ? options.indexedDB
      : typeof indexedDB !== 'undefined' && indexedDB
        ? indexedDB
        : null;

  if (disableCache) {
    if (options.onDisablePolicy) {
      options.onDisablePolicy(userID, options.reason);
    } else {
      setBrowserCachePolicy(userID, false);
    }
    matchingStore?.setDisabled(true);
  }
  // Live cache-disabled wipes (SSE / Admin / User disable) scrub disk storage only,
  // preserving in-memory note drafts so editing continues without data loss; manual
  // "Clear browser cache on this device" (disableCache === false) clears memory drafts too.
  clearLocal(userID, { includeSharedKeys: true, clearMemoryDrafts: !disableCache });

  const idbWipeP: Promise<number | undefined> = matchingStore
    ? matchingStore.wipe({ terminal: false, disableCache })
    : options.wipePersistentStore
      ? options.wipePersistentStore(userID)
      : Promise.resolve(undefined);

  const draftsWipeP = (
    options.clearNoteDrafts
      ? options.clearNoteDrafts(userID)
      : clearNoteRecoveryDirectly(idbFactory, userID, true)
  ).catch(() => undefined);

  const settled = await awaitBounded(
    Promise.all([idbWipeP.catch(() => undefined), draftsWipeP]).then(([gen]) => gen),
    timeoutMs,
  );

  const generation = settled.value ?? matchingStore?.getGeneration() ?? 0;
  postOnce(factory, syncBroadcastChannelName(userID), {
    type: 'cache.disabled_wipe',
    tabID: resolveTabID(),
    userID,
    generation,
    disableCache,
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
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
    readonly listDatabaseNames?: () => Promise<readonly string[] | null>;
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
  let names: readonly string[] | null = null;
  try {
    if (options.listDatabaseNames) {
      names = await options.listDatabaseNames();
    } else if (idbFactory && typeof idbFactory.databases === 'function') {
      const dbs = await idbFactory.databases();
      names = dbs.map((d) => d.name).filter((n): n is string => typeof n === 'string');
    }
  } catch {
    return;
  }
  if (!names) return;
  const userDbName = `${CACHE_DB_PREFIX}${encodeURIComponent(options.userID)}`;
  if (names.some((name) => name === userDbName || name === 'outpost-note-recovery')) {
    await performCacheDisabledWipe({ ...options, disableCache: true });
  }
}

export interface ColdUnauthorizedWipeOptions {
  readonly indexedDB?: IDBFactory | null;
  readonly listDatabaseNames?: () => Promise<readonly string[] | null>;
  readonly wipePersistentStore: (userID: string) => Promise<number>;
  readonly clearNoteDrafts?: (userID: string) => Promise<void>;
  readonly createBroadcastChannel?: BroadcastChannelFactory;
  readonly timeoutMs?: number;
  readonly getTabID?: () => string;
  readonly getStore?: (userID: string) => UserCacheStore | null;
  readonly clearLocalStorage?: (userID: string, options?: ClearUserLocalStorageOptions) => void;
  readonly closeExternalHandles?: () => void;
  readonly isPersistentStorageAllowed?: (userID: string) => boolean;
  readonly clearActiveStore?: (userID: string) => void;
  readonly inFlightByUser?: TerminalWipeInFlightMap;
}

/**
 * Discovers any leftover per-User IndexedDB caches and `outpost-note-recovery`
 * drafts on a cold-load HTTP 401 (before `Workspace` mounts, e.g. `/api/v1/me`
 * returning 401 after an overnight expiry/revocation) and runs an atomic
 * terminal wipe on each User's cache and note-recovery drafts.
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

  let names: readonly string[] | null = null;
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
  if (!names) return [];

  const cacheUserIDs: string[] = [];
  let hasNoteRecovery = false;
  for (const name of names) {
    if (name === 'outpost-note-recovery') {
      hasNoteRecovery = true;
      continue;
    }
    if (!name.startsWith(CACHE_DB_PREFIX)) continue;
    try {
      const decoded = decodeURIComponent(name.slice(CACHE_DB_PREFIX.length));
      if (decoded) cacheUserIDs.push(decoded);
    } catch {
      // Ignore malformed database names.
    }
  }
  if (cacheUserIDs.length === 0 && !hasNoteRecovery) return [];

  const timeoutMs = options.timeoutMs ?? SIGN_OUT_WIPE_TIMEOUT_MS;
  const noteRecoverySweepP = hasNoteRecovery
    ? awaitBounded(clearAllNoteRecoveryDirectly(idbFactory, cacheUserIDs), timeoutMs).then(
        (res) => res.value ?? [],
      )
    : Promise.resolve<string[]>([]);

  const noopClearNoteDrafts = () => Promise.resolve();
  const cacheWipesP = Promise.all(
    cacheUserIDs.map((uid) =>
      performTerminalWipe({
        userID: uid,
        reason: 'http_401',
        timeoutMs,
        store: options.getStore ? options.getStore(uid) : null,
        getTabID: options.getTabID,
        inFlightByUser: options.inFlightByUser,
        clearLocalStorage: options.clearLocalStorage,
        closeExternalHandles: options.closeExternalHandles,
        isPersistentStorageAllowed: options.isPersistentStorageAllowed,
        clearActiveStore: options.clearActiveStore,
        indexedDB: idbFactory,
        wipePersistentStore: options.wipePersistentStore,
        clearNoteDrafts: options.clearNoteDrafts ?? noopClearNoteDrafts,
        createBroadcastChannel: options.createBroadcastChannel,
      }),
    ),
  );

  const [, draftUsers] = await Promise.all([cacheWipesP, noteRecoverySweepP]);

  const cacheUserSet = new Set(cacheUserIDs);
  const draftOnlyUsers = draftUsers.filter((uid) => !cacheUserSet.has(uid));
  if (draftOnlyUsers.length > 0) {
    const factory = options.createBroadcastChannel ?? defaultCreateBroadcastChannel;
    const resolveTabID = () => options.getTabID?.() ?? getLocalTabID();
    const isStorageAllowed =
      options.isPersistentStorageAllowed ?? isPersistentBrowserStorageAllowed;
    const clearLocal = options.clearLocalStorage ?? clearUserLocalStorage;
    const closeHandles = options.closeExternalHandles ?? closeExternalHandles;

    if (options.clearNoteDrafts) {
      await awaitBounded(
        Promise.all(draftOnlyUsers.map((uid) => options.clearNoteDrafts!(uid).catch(() => {}))),
        timeoutMs,
      );
    }
    closeHandles();
    for (const uid of draftOnlyUsers) {
      const includeSharedKeys = !isStorageAllowed(uid);
      clearLocal(uid, { includeSharedKeys, clearMemoryDrafts: true });
      const msg: TerminalWipeBroadcast = {
        type: 'auth.terminal_wipe',
        tabID: resolveTabID(),
        userID: uid,
        reason: 'http_401',
      };
      postOnce(factory, syncBroadcastChannelName(uid), msg);
      postOnce(factory, AUTH_BROADCAST_CHANNEL, msg);
    }
  }

  return [...new Set([...cacheUserIDs, ...draftUsers])];
}
