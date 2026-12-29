import {
  classifyRequestPath,
  estimateByteSize,
  isDataCloneError,
  isInvalidStateError,
  isQuotaExceededError,
  resolveCacheBudgetBytes,
} from './budget';
import {
  CACHE_DB_PREFIX,
  DEFAULT_MAX_CACHE_BYTES,
  EVICTION_TIER_ORDER,
  MAX_QUOTA_RATIO,
  RAM_MIRROR_MAX_BYTES,
  type AppHydrationBundle,
  type CacheApp,
  type CacheRecord,
  type CacheRecordInput,
  type CacheStoreMode,
  type ETagEntry,
  type ETagEntryInput,
  type EvictionTier,
  type LruEntry,
  type PayloadStoreName,
  type PersistedCacheMeta,
  type QuerySnapshot,
  type QuerySnapshotInput,
  type UserCacheStore,
  type UserCacheStoreOptions,
  type WipeCacheOptions,
} from './types';

const S_META = 'meta';
const S_LRU = 'lru';
const S_REC = 'records';
const S_SNAP = 'snapshots';
const S_ETAG = 'etags';
const ALL_STORES = [S_META, S_LRU, S_REC, S_SNAP, S_ETAG] as const;
const SCHEMAS: ReadonlyArray<
  readonly [string, string, ReadonlyArray<readonly [string, string | string[]]>]
> = [
  [S_META, 'key', []],
  [S_LRU, 'id', []],
  [
    S_REC,
    'key',
    [
      ['by_app', 'app'],
      ['by_app_type', ['app', 'entityType']],
    ],
  ],
  [S_SNAP, 'queryHash', [['by_app', 'app']]],
  [S_ETAG, 'requestKey', [['by_app', 'app']]],
];

interface MetaRow {
  readonly key: string;
  readonly value: number | string;
}
type PayloadValue = CacheRecord | QuerySnapshot | ETagEntry;
interface PendingWrite {
  readonly store: PayloadStoreName;
  readonly key: string;
  readonly value: PayloadValue;
  readonly lru: LruEntry;
}

class GenMismatch extends Error {
  constructor(
    readonly storedGen: number,
    readonly terminal: boolean,
  ) {
    super('Cache generation changed');
  }
}

export const makeRecordKey = (app: CacheApp, entityType: string, id: string) =>
  `${app}:${entityType}:${id}`;
const lruId = (store: PayloadStoreName, key: string) => `${store}:${key}`;
const normSeq = (s: bigint | string | undefined) =>
  typeof s === 'bigint'
    ? s.toString(10)
    : typeof s === 'string' && /^\d+$/u.test(s.trim())
      ? s.trim()
      : undefined;
const parseSeq = (raw: unknown) =>
  typeof raw === 'string' && /^\d+$/u.test(raw.trim()) ? BigInt(raw.trim()) : undefined;
const tierIndex = (tier: EvictionTier) => EVICTION_TIER_ORDER.indexOf(tier);

function openTx(
  db: IDBDatabase,
  stores: readonly string[],
  mode: IDBTransactionMode,
): IDBTransaction {
  if (mode === 'readwrite') {
    try {
      return db.transaction(stores as string[], mode, { durability: 'relaxed' });
    } catch {
      /* fallback */
    }
  }
  return db.transaction(stores as string[], mode);
}

const reqP = <T>(r: IDBRequest<T>) =>
  new Promise<T>((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });

// Reject only on `onabort` (not `onerror`) so `tx.error` is populated reliably
// per the IndexedDB specification (e.g. `QuotaExceededError`).
const txDone = (tx: IDBTransaction) =>
  new Promise<void>((res, rej) => {
    tx.oncomplete = () => res();
    tx.onabort = () => rej(tx.error ?? new Error('IndexedDB transaction aborted'));
  });

function resolveIDB(opt: IDBFactory | null | undefined): IDBFactory | null {
  if (opt !== undefined) return opt;
  try {
    return typeof indexedDB !== 'undefined' && indexedDB ? indexedDB : null;
  } catch {
    return null;
  }
}

function openRawDatabase(
  idbFactory: IDBFactory,
  dbName: string,
  onVersionChange?: (d: IDBDatabase) => void,
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let blocked = false;
    const req = idbFactory.open(dbName, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const [name, keyPath, idxs] of SCHEMAS) {
        if (!d.objectStoreNames.contains(name)) {
          const s = d.createObjectStore(name, { keyPath });
          for (const [iName, iPath] of idxs) s.createIndex(iName, iPath);
        }
      }
    };
    req.onblocked = () => {
      blocked = true;
      reject(new Error('IndexedDB open blocked'));
    };
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    req.onsuccess = () => {
      const d = req.result;
      if (blocked) {
        d.close();
        reject(new Error('IndexedDB open cancelled'));
        return;
      }
      if (onVersionChange) d.onversionchange = () => onVersionChange(d);
      resolve(d);
    };
  });
}

export function createUserCacheStore(options: UserCacheStoreOptions): UserCacheStore {
  const { userID } = options;
  const dbName = `${CACHE_DB_PREFIX}${encodeURIComponent(userID)}`;
  const now = options.now ?? Date.now;
  const defaultMax = Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES));
  const quotaRatio = options.quotaRatio ?? MAX_QUOTA_RATIO;
  const ramMirrorCap = Math.max(0, Math.floor(options.ramMirrorMaxBytes ?? RAM_MIRROR_MAX_BYTES));
  const idbFactory = resolveIDB(options.indexedDB);

  let mode: CacheStoreMode = options.disabled ? 'disabled' : idbFactory ? 'idb' : 'ram-only';
  let budgetBytes = defaultMax;
  let budgetResolved = false;
  let budgetP: Promise<number> | null = null;
  let db: IDBDatabase | null = null;
  let openP: Promise<IDBDatabase | null> | null = null;
  let acctLoaded = false;
  let acctP: Promise<void> | null = null;
  let generation = 0;
  let genSynced = false;
  let baselineTerminalGen = 0;
  let baselineCacheDisabledGen = 0;
  let closeEpoch = 0;
  let syncSeq: bigint | undefined;
  let orderCounter = 0;
  let writeQueue: Promise<void> = Promise.resolve();

  // `ram` holds mirrored values keyed by `${store}:${key}`; in `'idb'` mode
  // `ram` is bounded by `ramMirrorCap` while `lruMap` tracks full disk totals.
  const ram = new Map<string, PayloadValue>();
  const ramTierOrder: Record<EvictionTier, Set<string>> = {
    mail_html: new Set(),
    drive_thumbnail: new Set(),
    note_body: new Set(),
    detail: new Set(),
    core_metadata: new Set(),
  };
  const lruMap = new Map<string, LruEntry>();
  const terminalWipeListeners = new Set<(generation: number) => void>();
  let totalBytes = 0;
  let ramBytes = 0;

  const isOff = () => mode === 'disabled';
  const nextOrder = () => (orderCounter += 1);
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writeQueue.then(fn, fn);
    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const resolveBudget = () =>
    budgetResolved
      ? Promise.resolve(budgetBytes)
      : (budgetP ??= resolveCacheBudgetBytes({
          defaultMaxBytes: defaultMax,
          quotaRatio,
          estimateStorage: options.estimateStorage,
        }).then((b) => {
          budgetResolved = true;
          return (budgetBytes = b);
        }));

  const closeHandle = () => {
    closeEpoch += 1;
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      db = null;
    }
    openP = acctP = null;
    acctLoaded = false;
  };
  const degrade = () => {
    closeHandle();
    if (!isOff()) mode = 'ram-only';
  };
  const clearRam = () => {
    ram.clear();
    for (const tier of EVICTION_TIER_ORDER) ramTierOrder[tier].clear();
    lruMap.clear();
    totalBytes = 0;
    ramBytes = 0;
    syncSeq = undefined;
  };

  const deleteRamValue = (id: string) => {
    const prev = ram.get(id);
    if (prev) {
      ramBytes -= prev.byteSize;
      ram.delete(id);
      ramTierOrder[prev.tier].delete(id);
    }
  };

  const touchRamValue = (id: string) => {
    const val = ram.get(id);
    if (!val) return;
    const tierSet = ramTierOrder[val.tier];
    tierSet.delete(id);
    tierSet.add(id);
  };

  const setRamValue = (id: string, value: PayloadValue, deferTrim = false) => {
    deleteRamValue(id);
    // Keep entries larger than the RAM mirror cap on disk so one oversized item
    // never wipes unrelated hot RAM entries or forces repeated trims.
    if (mode === 'idb' && value.byteSize > ramMirrorCap) {
      return;
    }
    ram.set(id, value);
    ramBytes += value.byteSize;
    ramTierOrder[value.tier].add(id);
    if (!deferTrim && mode === 'idb' && ramBytes > ramMirrorCap) {
      trimRamMirror(id);
    }
  };

  function trimRamMirror(keepId?: string): void {
    // Drop non-core heavy payloads from RAM mirror first in O(1) amortized LRU
    // order while leaving them on disk.
    for (const tier of EVICTION_TIER_ORDER) {
      if (ramBytes <= ramMirrorCap) return;
      const tierSet = ramTierOrder[tier];
      for (const id of tierSet) {
        if (id === keepId) continue;
        deleteRamValue(id);
        if (ramBytes <= ramMirrorCap) return;
      }
    }
  }

  const upsertLru = (e: LruEntry) => {
    totalBytes += e.byteSize - (lruMap.get(e.id)?.byteSize ?? 0);
    lruMap.set(e.id, e);
  };
  const removeRamId = (id: string) => {
    const prev = lruMap.get(id);
    if (prev) {
      totalBytes -= prev.byteSize;
      lruMap.delete(id);
    }
    deleteRamValue(id);
  };

  const adoptExternalGeneration = (storedGen: number) => {
    clearRam();
    generation = Math.max(generation, storedGen);
    acctLoaded = false;
    acctP = null;
  };

  const lockOutTerminallyWiped = (storedGen?: number, notify = true) => {
    clearRam();
    closeHandle();
    if (storedGen !== undefined && Number.isFinite(storedGen)) {
      generation = Math.max(generation, storedGen);
    }
    mode = 'disabled';
    if (notify) {
      for (const listener of [...terminalWipeListeners]) {
        if (terminalWipeListeners.has(listener)) listener(generation);
      }
    }
  };

  const handleGenMismatch = (err: GenMismatch) => {
    if (err.terminal) lockOutTerminallyWiped(err.storedGen, true);
    else adoptExternalGeneration(err.storedGen);
  };

  /**
   * Selects victims strictly in `EVICTION_TIER_ORDER`, never evicting entries
   * from a tier higher-priority than `maxTierIdx` (so Mail HTML / Drive thumbnail /
   * Note body writes can never evict `core_metadata`!).
   */
  function selectVictims(
    target: number,
    exclude: ReadonlySet<string>,
    maxTierIdx: number,
  ): { victims: LruEntry[]; freed: number } {
    if (target <= 0) return { victims: [], freed: 0 };
    const victims: LruEntry[] = [];
    let freed = 0;
    for (let tIdx = 0; tIdx <= maxTierIdx && tIdx < EVICTION_TIER_ORDER.length; tIdx += 1) {
      const tier = EVICTION_TIER_ORDER[tIdx]!;
      const list = [...lruMap.values()]
        .filter((e) => e.tier === tier && !exclude.has(e.id))
        .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || a.order - b.order);
      for (const e of list) {
        victims.push(e);
        if ((freed += e.byteSize) >= target) return { victims, freed };
      }
    }
    return { victims, freed };
  }

  const parseNum = (row?: MetaRow) =>
    typeof row?.value === 'number' && Number.isFinite(row.value) ? row.value : 0;

  const applyMeta = (g?: MetaRow, s?: MetaRow, t?: MetaRow, d?: MetaRow): boolean => {
    const storedGen = parseNum(g);
    const storedTerm = parseNum(t);
    const storedDisabled = parseNum(d);
    if (genSynced && storedTerm > baselineTerminalGen) {
      lockOutTerminallyWiped(Math.max(storedGen, storedTerm), true);
      return false;
    }
    if (!genSynced) {
      baselineTerminalGen = storedTerm;
      baselineCacheDisabledGen = storedDisabled;
      genSynced = true;
    } else if (storedDisabled > baselineCacheDisabledGen) {
      baselineCacheDisabledGen = storedDisabled;
    }
    if (storedGen > generation) generation = storedGen;
    const seq = parseSeq(s?.value);
    if (seq !== undefined && (syncSeq === undefined || seq > syncSeq)) syncSeq = seq;
    return true;
  };

  function openDatabase(): Promise<IDBDatabase | null> {
    if (mode !== 'idb' || !idbFactory) return resolveBudget().then(() => null);
    if (db) return Promise.resolve(db);
    const myEpoch = closeEpoch;
    return (openP ??= (async () => {
      await resolveBudget();
      if (mode !== 'idb' || closeEpoch !== myEpoch) return null;
      let opened: IDBDatabase | null = null;
      try {
        opened = await openRawDatabase(idbFactory, dbName, (d) => {
          if (db === d) closeHandle();
          else d.close();
        });
        if (isOff() || closeEpoch !== myEpoch) {
          opened.close();
          return null;
        }
        const meta = openTx(opened, [S_META], 'readonly').objectStore(S_META);
        const [g, s, t, d] = await Promise.all([
          reqP<MetaRow | undefined>(meta.get('generation')),
          reqP<MetaRow | undefined>(meta.get('sync_seq')),
          reqP<MetaRow | undefined>(meta.get('terminal_wipe_generation')),
          reqP<MetaRow | undefined>(meta.get('cache_disabled_generation')),
        ]);
        if (isOff() || closeEpoch !== myEpoch) {
          opened.close();
          return null;
        }
        if (!applyMeta(g, s, t, d)) {
          opened.close();
          return null;
        }
        db = opened;
        return opened;
      } catch {
        if (opened) {
          try {
            opened.close();
          } catch {
            /* ignore */
          }
        }
        if (closeEpoch === myEpoch) degrade();
        return null;
      }
    })());
  }

  async function ensureAcct(database: IDBDatabase, forceReload = false) {
    if (acctLoaded && !forceReload) return;
    if (forceReload) {
      acctLoaded = false;
      acctP = null;
    }
    await (acctP ??= reqP<LruEntry[]>(
      openTx(database, [S_LRU], 'readonly').objectStore(S_LRU).getAll(),
    ).then(
      (rows) => {
        if (forceReload) {
          lruMap.clear();
          totalBytes = 0;
        }
        for (const r of rows) {
          if (!lruMap.has(r.id)) {
            lruMap.set(r.id, r);
            totalBytes += r.byteSize;
          }
          if (r.order > orderCounter) orderCounter = r.order;
        }
        acctLoaded = true;
      },
      () => {
        acctP = null;
      },
    ));
  }

  async function guardedWrite(
    database: IDBDatabase,
    stores: readonly string[],
    expectedGen: number,
    fn: (tx: IDBTransaction) => void,
  ) {
    const tx = openTx(
      database,
      stores.includes(S_META) ? stores : [S_META, ...stores],
      'readwrite',
    );
    let mismatchGen: number | null = null;
    let mismatchTerminal = false;
    let syncErr: unknown;
    const done = txDone(tx);
    const metaStore = tx.objectStore(S_META);
    const genReq = metaStore.get('generation') as IDBRequest<MetaRow | undefined>;
    const termReq = metaStore.get('terminal_wipe_generation') as IDBRequest<MetaRow | undefined>;
    let genRow: MetaRow | undefined;
    let termRow: MetaRow | undefined;
    let loaded = 0;
    const checkMeta = () => {
      loaded += 1;
      if (loaded < 2) return;
      const storedGen = typeof genRow?.value === 'number' ? genRow.value : 0;
      const storedTerm = typeof termRow?.value === 'number' ? termRow.value : 0;
      if (storedGen !== expectedGen) {
        mismatchGen = storedGen;
        mismatchTerminal = storedTerm > expectedGen;
        try {
          tx.abort();
        } catch {
          /* ignore */
        }
        return;
      }
      try {
        fn(tx);
      } catch (e) {
        syncErr = e;
        try {
          tx.abort();
        } catch {
          /* ignore */
        }
      }
    };
    genReq.onsuccess = () => {
      genRow = genReq.result;
      checkMeta();
    };
    termReq.onsuccess = () => {
      termRow = termReq.result;
      checkMeta();
    };
    try {
      await done;
    } catch (e) {
      if (mismatchGen !== null) throw new GenMismatch(mismatchGen, mismatchTerminal);
      if (syncErr !== undefined) throw syncErr;
      throw e;
    }
  }

  const applyTx = async (
    database: IDBDatabase | null,
    victims: readonly LruEntry[],
    g: number,
    writes: readonly PendingWrite[] = [],
  ): Promise<boolean> => {
    if (database && mode === 'idb') {
      await guardedWrite(database, ALL_STORES, g, (tx) => {
        const ls = tx.objectStore(S_LRU);
        for (const v of victims) {
          tx.objectStore(v.store).delete(v.key);
          ls.delete(v.id);
        }
        for (const i of writes) {
          tx.objectStore(i.store).put(i.value);
          ls.put(i.lru);
        }
      });
    }
    // Re-check generation after awaiting IDB commit so wiped data never returns to RAM (I3).
    if (isOff() || g !== generation) return false;
    for (const v of victims) removeRamId(v.id);
    for (const i of writes) {
      setRamValue(i.lru.id, i.value, true);
      upsertLru(i.lru);
    }
    if (mode === 'idb' && ramBytes > ramMirrorCap) {
      trimRamMirror(writes.length === 1 ? writes[0]!.lru.id : undefined);
    }
    return true;
  };

  const rollbackEtags = (items: readonly PendingWrite[]) => {
    for (const i of items)
      if (i.store === S_ETAG && ram.get(i.lru.id) === i.value) deleteRamValue(i.lru.id);
  };

  function commitWrites(items: readonly PendingWrite[], expectedGen?: number): Promise<boolean> {
    const pinnedGen = expectedGen ?? (genSynced ? generation : undefined);
    const isStale = (g: number) => isOff() || g !== generation;
    if (isOff() || items.length === 0 || (pinnedGen !== undefined && pinnedGen !== generation)) {
      return Promise.resolve(false);
    }
    let mirroredEtag = false;
    let keepEtagId: string | undefined;
    for (const i of items) {
      if (i.store === S_ETAG && i.lru.byteSize <= budgetBytes) {
        setRamValue(i.lru.id, i.value, true);
        mirroredEtag = true;
        keepEtagId = items.length === 1 ? i.lru.id : undefined;
      }
    }
    if (mirroredEtag && mode === 'idb' && ramBytes > ramMirrorCap) trimRamMirror(keepEtagId);

    return enqueue(async () => {
      const fail = () => (rollbackEtags(items), false);
      await resolveBudget();
      if (isOff() || (pinnedGen !== undefined && pinnedGen !== generation)) return fail();

      const fitting = items.filter((i) => i.lru.byteSize <= budgetBytes);
      rollbackEtags(items.filter((i) => i.lru.byteSize > budgetBytes));
      if (fitting.length === 0) return false;

      const exclude = new Set(fitting.map((i) => i.lru.id));
      const maxTierIdx = Math.max(...fitting.map((i) => tierIndex(i.lru.tier)));
      const delta = () =>
        fitting.reduce((s, i) => s + i.lru.byteSize - (lruMap.get(i.lru.id)?.byteSize ?? 0), 0);

      let database = await openDatabase();
      const g = pinnedGen ?? generation;
      if (isStale(g)) return fail();
      if (database) {
        await ensureAcct(database);
        if (isStale(g)) return fail();
      }

      const excess = totalBytes + delta() - budgetBytes;
      const { victims, freed } = selectVictims(excess, exclude, maxTierIdx);
      // Do not evict higher-priority tiers (e.g. core_metadata) to fit a lower-tier body (N1).
      if (excess > 0 && freed < excess) {
        return fail();
      }

      const attemptWrite = async (targetDb: IDBDatabase | null): Promise<boolean> => {
        try {
          return await applyTx(targetDb, victims, g, fitting);
        } catch (err) {
          if (err instanceof GenMismatch) {
            handleGenMismatch(err);
            return fail();
          }
          if (isDataCloneError(err)) {
            // Drop uncloneable value without degrading IndexedDB to RAM-only (I6).
            return fail();
          }
          if (targetDb && isInvalidStateError(err)) {
            // Reopen once after a closed handle (e.g. freeze/pagehide or versionchange) (I6).
            closeHandle();
            const reopened = await openDatabase();
            if (isStale(g)) return fail();
            if (reopened) {
              await ensureAcct(reopened);
              if (isStale(g)) return fail();
              try {
                return await applyTx(reopened, victims, g, fitting);
              } catch (e2) {
                if (e2 instanceof GenMismatch) {
                  handleGenMismatch(e2);
                  return fail();
                }
                if (isDataCloneError(e2)) return fail();
              }
            }
          }
          if (targetDb && isQuotaExceededError(err)) {
            const freeTarget = Math.max(
              fitting.reduce((s, i) => s + i.lru.byteSize, 0),
              Math.ceil(totalBytes * 0.25),
            );
            const { victims: emerg } = selectVictims(freeTarget, exclude, maxTierIdx);
            if (emerg.length > 0) {
              try {
                await applyTx(targetDb, emerg, g);
                return await applyTx(targetDb, [], g, fitting);
              } catch (e2) {
                if (e2 instanceof GenMismatch) {
                  handleGenMismatch(e2);
                  return fail();
                }
                if (isDataCloneError(e2)) return fail();
              }
            }
          }
          degrade();
          const ramPlan = selectVictims(
            totalBytes + Math.max(0, delta()) - budgetBytes,
            exclude,
            maxTierIdx,
          );
          if (totalBytes + Math.max(0, delta()) - ramPlan.freed > budgetBytes) return fail();
          return applyTx(null, ramPlan.victims, g, fitting);
        }
      };

      return attemptWrite(database);
    });
  }

  function bumpLru(id: string, stamp = now()): LruEntry | undefined {
    touchRamValue(id);
    const prev = lruMap.get(id);
    if (!prev) return undefined;
    const next: LruEntry = { ...prev, lastAccessedAt: stamp, order: nextOrder() };
    lruMap.set(id, next);
    return next;
  }

  // Reads stay strictly readonly in IndexedDB and update LRU order in memory
  // so reads never race with queued evictions or spawn extra write transactions (N4).
  async function readOne<T extends PayloadValue>(
    store: PayloadStoreName,
    key: string,
    bypassRam = false,
  ): Promise<T | undefined> {
    if (isOff()) return undefined;
    const id = lruId(store, key);
    if (!bypassRam) {
      const hit = ram.get(id);
      if (hit) {
        bumpLru(id);
        return hit as T;
      }
    }
    const startGen = generation;
    const wasSynced = genSynced;
    const database = await openDatabase();
    if (!database || isOff() || (wasSynced && generation !== startGen)) {
      return bypassRam ? (ram.get(id) as T | undefined) : undefined;
    }
    const postOpenGen = generation;
    try {
      const row = await reqP<T | undefined>(
        openTx(database, [store], 'readonly').objectStore(store).get(key),
      );
      if (!row || isOff() || generation !== postOpenGen) return undefined;
      setRamValue(id, row);
      if (!lruMap.has(id))
        upsertLru({
          id,
          store,
          key,
          tier: row.tier,
          byteSize: row.byteSize,
          lastAccessedAt: row.lastAccessedAt,
          order: nextOrder(),
        });
      bumpLru(id);
      return row;
    } catch {
      return undefined;
    }
  }

  const ramByStore = <T extends PayloadValue>(
    store: PayloadStoreName,
    filter: (r: T) => boolean,
  ): T[] => {
    const pre = `${store}:`;
    const out: T[] = [];
    for (const [k, v] of ram) if (k.startsWith(pre) && filter(v as T)) out.push(v as T);
    return out;
  };

  // Bulk scans (used by local search and delta-sync) read straight from IndexedDB
  // without copying every row into the bounded RAM mirror so they never thrash
  // hot entries or pay per-row mirror eviction overhead.
  async function listMany<T extends PayloadValue>(
    store: PayloadStoreName,
    filter: (r: T) => boolean,
    idx?: string,
    q?: IDBValidKey,
  ): Promise<T[]> {
    if (isOff()) return [];
    await writeQueue;
    if (isOff()) return [];
    const startGen = generation;
    const database = await openDatabase();
    if (isOff() || generation !== startGen) return [];
    if (!database) return ramByStore(store, filter);
    try {
      const s = openTx(database, [store], 'readonly').objectStore(store);
      const rows = await reqP<T[]>(idx ? s.index(idx).getAll(q) : s.getAll());
      if (isOff() || generation !== startGen) return [];
      return rows;
    } catch {
      return [];
    }
  }

  const deleteKey = (store: PayloadStoreName, key: string, g: number) => {
    if (isOff() || g !== generation) return Promise.resolve();
    const id = lruId(store, key);
    removeRamId(id);
    return enqueue(async () => {
      if (g !== generation || isOff()) return;
      removeRamId(id);
      const database = await openDatabase();
      if (!database || g !== generation || isOff()) return;
      try {
        await guardedWrite(database, [store, S_LRU], g, (tx) => {
          tx.objectStore(store).delete(key);
          tx.objectStore(S_LRU).delete(id);
        });
      } catch (e) {
        if (e instanceof GenMismatch) handleGenMismatch(e);
      }
    });
  };

  const mkPending = (
    store: PayloadStoreName,
    key: string,
    value: PayloadValue,
    tier: EvictionTier,
    byteSize: number,
    lastAccessedAt: number,
  ): PendingWrite => ({
    store,
    key,
    value,
    lru: { id: lruId(store, key), store, key, tier, byteSize, lastAccessedAt, order: nextOrder() },
  });

  const api: UserCacheStore = {
    userID,
    dbName,
    open: async () => (isOff() ? 'disabled' : (await openDatabase(), mode)),
    close: closeHandle,
    setDisabled(next) {
      if (next) {
        closeHandle();
        clearRam();
        mode = 'disabled';
      } else mode = idbFactory ? 'idb' : 'ram-only';
    },
    isDisabled: isOff,
    getMode: () => mode,
    getGeneration: () => generation,
    getBudgetBytes: () => budgetBytes,
    getStats: () => ({
      mode,
      budgetBytes,
      totalBytes,
      entryCount: lruMap.size,
      generation,
      generationSynced: genSynced,
      terminalWipeGeneration: baselineTerminalGen,
      cacheDisabledGeneration: baselineCacheDisabledGen,
      syncSeq,
    }),

    async refreshAccounting() {
      const database = await openDatabase();
      if (database) await ensureAcct(database, true);
    },

    async getSyncSeq() {
      if (isOff()) return undefined;
      if (syncSeq === undefined) {
        const startGen = generation;
        const database = await openDatabase();
        if (database && !isOff() && generation === startGen) {
          try {
            const row = await reqP<MetaRow | undefined>(
              openTx(database, [S_META], 'readonly').objectStore(S_META).get('sync_seq'),
            );
            if (!isOff() && generation === startGen) applyMeta(undefined, row);
          } catch {
            /* ignore */
          }
        }
      }
      return syncSeq;
    },
    setSyncSeq: (seq, expectedGen) => {
      const pinnedGen = expectedGen ?? (genSynced ? generation : undefined);
      return enqueue(async () => {
        if (
          isOff() ||
          (pinnedGen !== undefined && pinnedGen !== generation) ||
          (seq !== undefined && syncSeq !== undefined && seq <= syncSeq)
        )
          return;
        const database = await openDatabase();
        const g = pinnedGen ?? generation;
        if (isOff() || g !== generation) return;
        syncSeq = seq;
        if (!database) return;
        try {
          await guardedWrite(database, [S_META], g, (tx) => {
            const m = tx.objectStore(S_META);
            if (seq === undefined) m.delete('sync_seq');
            else m.put({ key: 'sync_seq', value: seq.toString(10) } satisfies MetaRow);
          });
        } catch (e) {
          if (e instanceof GenMismatch) handleGenMismatch(e);
          else if (seq !== undefined && isQuotaExceededError(e)) degrade();
        }
      });
    },

    getRecord: <T = unknown>(app: CacheApp, type: string, id: string) =>
      readOne<CacheRecord<T>>(S_REC, makeRecordKey(app, type, id)),
    putRecord: <T = unknown>(i: CacheRecordInput<T>, g?: number) => api.putRecords([i], g),
    putRecords(inputs, g?: number) {
      const stamp = now();
      return commitWrites(
        inputs.map((i) => {
          const key = makeRecordKey(i.app, i.entityType, i.id);
          const byteSize = i.byteSize ?? estimateByteSize(i.data);
          const lastAccessedAt = i.lastAccessedAt ?? stamp;
          return mkPending(
            S_REC,
            key,
            {
              key,
              app: i.app,
              entityType: i.entityType,
              id: i.id,
              tier: i.tier,
              data: i.data,
              byteSize,
              updatedAt: i.updatedAt ?? stamp,
              lastAccessedAt,
              seq: normSeq(i.seq),
              searchText: i.searchText,
            },
            i.tier,
            byteSize,
            lastAccessedAt,
          );
        }),
        g,
      );
    },
    deleteRecord: (app, type, id, g = generation) =>
      deleteKey(S_REC, makeRecordKey(app, type, id), g),
    listRecords: <T = unknown>(app: CacheApp, type?: string) =>
      type
        ? listMany<CacheRecord<T>>(
            S_REC,
            (r) => r.app === app && r.entityType === type,
            'by_app_type',
            [app, type],
          )
        : listMany<CacheRecord<T>>(S_REC, (r) => r.app === app, 'by_app', app),

    getSnapshot: <T = unknown>(h: string, opts?: { readonly bypassRam?: boolean }) =>
      readOne<QuerySnapshot<T>>(S_SNAP, h, opts?.bypassRam ?? false),
    putSnapshot<T = unknown>(i: QuerySnapshotInput<T>, g?: number) {
      const byteSize = i.byteSize ?? estimateByteSize(i.data);
      const lastAccessedAt = i.lastAccessedAt ?? now();
      return commitWrites(
        [
          mkPending(
            S_SNAP,
            i.queryHash,
            {
              queryHash: i.queryHash,
              queryKey: i.queryKey,
              app: i.app,
              tier: i.tier,
              data: i.data,
              dataUpdatedAt: i.dataUpdatedAt,
              byteSize,
              lastAccessedAt,
              seq: normSeq(i.seq),
            },
            i.tier,
            byteSize,
            lastAccessedAt,
          ),
        ],
        g,
      );
    },
    deleteSnapshot: (h, g = generation) => deleteKey(S_SNAP, h, g),
    listSnapshots: (app) =>
      app
        ? listMany<QuerySnapshot>(S_SNAP, (s) => s.app === app, 'by_app', app)
        : listMany<QuerySnapshot>(S_SNAP, () => true),

    peekETag(key) {
      if (isOff()) return undefined;
      const id = lruId(S_ETAG, key);
      const hit = ram.get(id) as ETagEntry | undefined;
      if (hit) bumpLru(id);
      return hit;
    },
    getETag: (key) => readOne<ETagEntry>(S_ETAG, key),
    putETag(i: ETagEntryInput, g?: number) {
      const existing = ram.get(lruId(S_ETAG, i.requestKey)) as ETagEntry | undefined;
      const incomingSeq = parseSeq(normSeq(i.seq));
      const existingSeq = parseSeq(existing?.seq);
      // Reject stale out-of-order 200 responses that carry a strictly older seq (I4).
      if (incomingSeq !== undefined && existingSeq !== undefined && incomingSeq < existingSeq) {
        return Promise.resolve(false);
      }
      const stamp = now();
      const cls = classifyRequestPath(i.requestKey);
      const app = i.app ?? cls.app;
      const tier = i.tier ?? cls.tier;
      const byteSize = i.byteSize ?? estimateByteSize(i.bodyText) + i.etag.length * 2;
      const lastAccessedAt = i.lastAccessedAt ?? stamp;
      return commitWrites(
        [
          mkPending(
            S_ETAG,
            i.requestKey,
            {
              requestKey: i.requestKey,
              app,
              tier,
              etag: i.etag,
              bodyText: i.bodyText,
              contentType: i.contentType ?? 'application/json',
              seq: normSeq(i.seq),
              byteSize,
              updatedAt: i.updatedAt ?? stamp,
              lastAccessedAt,
            },
            tier,
            byteSize,
            lastAccessedAt,
          ),
        ],
        g,
      );
    },
    touchETag: (key, expectedETag, updates, g = generation) =>
      enqueue(async () => {
        if (isOff() || g !== generation) return;
        const id = lruId(S_ETAG, key);
        const prev = ram.get(id) as ETagEntry | undefined;
        // Only touch when the currently stored entry still matches the sent ETag (I4).
        if (!prev || prev.etag !== expectedETag) return;
        const stamp = now();
        const next: ETagEntry = {
          ...prev,
          etag: updates?.etag ?? prev.etag,
          seq: normSeq(updates?.seq) ?? prev.seq,
          lastAccessedAt: stamp,
        };
        const nextLru = bumpLru(id, stamp);
        if (db && mode === 'idb') {
          try {
            await guardedWrite(db, [S_ETAG, S_LRU], g, (tx) => {
              tx.objectStore(S_ETAG).put(next);
              if (nextLru) tx.objectStore(S_LRU).put(nextLru);
            });
          } catch (e) {
            if (e instanceof GenMismatch) handleGenMismatch(e);
            return;
          }
        }
        if (!isOff() && g === generation) {
          setRamValue(id, next);
        }
      }),
    deleteETag: (key, g = generation) => deleteKey(S_ETAG, key, g),

    // Hydrates ONLY `core_metadata` snapshots + ETags at the 150 ms active-App
    // gate so heavy Mail HTML, Drive thumbnails, and Note bodies stay on disk
    // until demanded (I9).
    async readAppHydrationBundle(app): Promise<AppHydrationBundle> {
      if (isOff()) return { snapshots: [], etags: [], syncSeq: undefined, generation };
      await writeQueue;
      if (isOff()) return { snapshots: [], etags: [], syncSeq: undefined, generation };
      const startGen = generation;
      const wasSynced = genSynced;
      const database = await openDatabase();
      if (isOff() || (wasSynced && generation !== startGen)) {
        return { snapshots: [], etags: [], syncSeq: undefined, generation };
      }
      if (!database) {
        if (generation !== startGen)
          return { snapshots: [], etags: [], syncSeq: undefined, generation };
        return {
          snapshots: ramByStore<QuerySnapshot>(
            S_SNAP,
            (s) => (s.app === app || s.app === 'shared') && s.tier === 'core_metadata',
          ),
          etags: ramByStore<ETagEntry>(
            S_ETAG,
            (e) => (e.app === app || e.app === 'shared') && e.tier === 'core_metadata',
          ),
          syncSeq,
          generation,
        };
      }
      const postOpenGen = generation;
      try {
        const tx = openTx(database, [S_META, S_SNAP, S_ETAG], 'readonly');
        const meta = tx.objectStore(S_META);
        const byApp = <T extends { tier: EvictionTier }>(s: PayloadStoreName) => {
          const idx = tx.objectStore(s).index('by_app');
          return Promise.all([
            reqP<T[]>(idx.getAll(app)),
            app === 'shared' ? Promise.resolve<T[]>([]) : reqP<T[]>(idx.getAll('shared')),
          ]).then(([a, b]) => [...a, ...b].filter((item) => item.tier === 'core_metadata'));
        };
        const [g, t, d, seq, snapshots, etags] = await Promise.all([
          reqP<MetaRow | undefined>(meta.get('generation')),
          reqP<MetaRow | undefined>(meta.get('terminal_wipe_generation')),
          reqP<MetaRow | undefined>(meta.get('cache_disabled_generation')),
          reqP<MetaRow | undefined>(meta.get('sync_seq')),
          byApp<QuerySnapshot>(S_SNAP),
          byApp<ETagEntry>(S_ETAG),
        ]);
        const storedGen = parseNum(g);
        const storedTerm = parseNum(t);
        if (genSynced && storedTerm > baselineTerminalGen) {
          lockOutTerminallyWiped(Math.max(storedGen, storedTerm), true);
          return { snapshots: [], etags: [], syncSeq: undefined, generation };
        }
        // Abort if a wipe occurred before or during the readonly transaction (I3).
        if (isOff() || generation !== postOpenGen || storedGen < generation) {
          return { snapshots: [], etags: [], syncSeq: undefined, generation };
        }
        if (!applyMeta(g, seq, t, d)) {
          return { snapshots: [], etags: [], syncSeq: undefined, generation };
        }
        // Mirror hydrated entries oldest-first by lastAccessedAt so trimming
        // over ramMirrorCap keeps the most recently used entries regardless of
        // IndexedDB key order.
        const hydrated: Array<{ id: string; value: PayloadValue; stamp: number }> = [
          ...snapshots.map((s) => ({
            id: lruId(S_SNAP, s.queryHash),
            value: s as PayloadValue,
            stamp: s.lastAccessedAt,
          })),
          ...etags.map((e) => ({
            id: lruId(S_ETAG, e.requestKey),
            value: e as PayloadValue,
            stamp: e.lastAccessedAt,
          })),
        ];
        hydrated.sort((a, b) => a.stamp - b.stamp);
        for (const item of hydrated) setRamValue(item.id, item.value, true);
        if (mode === 'idb' && ramBytes > ramMirrorCap) trimRamMirror();
        return { snapshots, etags, syncSeq, generation };
      } catch {
        return { snapshots: [], etags: [], syncSeq, generation };
      }
    },

    async readPersistedMeta(): Promise<PersistedCacheMeta> {
      if (!idbFactory) {
        return {
          generation,
          terminalWipeGeneration: baselineTerminalGen,
          cacheDisabledGeneration: baselineCacheDisabledGen,
          syncSeq,
        };
      }
      let targetDb = db;
      let temporaryHandle = false;
      try {
        if (!targetDb) {
          targetDb = await openRawDatabase(idbFactory, dbName, (d) => d.close());
          temporaryHandle = true;
        }
        const meta = openTx(targetDb, [S_META], 'readonly').objectStore(S_META);
        const [g, t, d, s] = await Promise.all([
          reqP<MetaRow | undefined>(meta.get('generation')),
          reqP<MetaRow | undefined>(meta.get('terminal_wipe_generation')),
          reqP<MetaRow | undefined>(meta.get('cache_disabled_generation')),
          reqP<MetaRow | undefined>(meta.get('sync_seq')),
        ]);
        return {
          generation: parseNum(g),
          terminalWipeGeneration: parseNum(t),
          cacheDisabledGeneration: parseNum(d),
          syncSeq: parseSeq(s?.value),
        };
      } catch {
        return {
          generation,
          terminalWipeGeneration: baselineTerminalGen,
          cacheDisabledGeneration: baselineCacheDisabledGen,
          syncSeq,
        };
      } finally {
        if (temporaryHandle && targetDb) {
          try {
            targetDb.close();
          } catch {
            /* ignore */
          }
        }
      }
    },

    markTerminallyWiped(gen?: number) {
      lockOutTerminallyWiped(gen, false);
    },

    subscribeTerminalWipe(listener) {
      terminalWipeListeners.add(listener);
      return () => {
        terminalWipeListeners.delete(listener);
      };
    },

    flush: () => writeQueue,

    wipe(wipeOpts?: WipeCacheOptions) {
      clearRam();
      const nextGen = (generation += 1);
      if (wipeOpts?.terminal || wipeOpts?.disableCache) {
        mode = 'disabled';
      }
      return enqueue(async () => {
        if (!idbFactory) {
          if (wipeOpts?.terminal) closeHandle();
          return generation;
        }
        // Wipe IndexedDB on disk even when currently disabled or RAM-only (I2),
        // but avoid creating a brand-new User-ID-named database during non-terminal
        // cache-disabled wipes when the database does not exist on disk.
        let targetDb = db;
        let temporaryHandle = false;
        if (!targetDb) {
          if (
            wipeOpts?.disableCache &&
            !wipeOpts?.terminal &&
            typeof idbFactory.databases === 'function'
          ) {
            try {
              const dbs = await idbFactory.databases();
              if (!dbs.some((d) => d.name === dbName)) {
                return generation;
              }
            } catch {
              // Fall through when enumeration is unavailable.
            }
          }
          targetDb = await openRawDatabase(idbFactory, dbName, (d) => d.close());
          temporaryHandle = true;
        }
        try {
          const tx = openTx(targetDb, ALL_STORES, 'readwrite');
          const done = txDone(tx);
          const meta = tx.objectStore(S_META);
          const req = meta.get('generation') as IDBRequest<MetaRow | undefined>;
          req.onsuccess = () => {
            generation = Math.max(parseNum(req.result) + 1, nextGen);
            meta.put({ key: 'generation', value: generation } satisfies MetaRow);
            if (wipeOpts?.terminal) {
              baselineTerminalGen = generation;
              meta.put({ key: 'terminal_wipe_generation', value: generation } satisfies MetaRow);
            }
            if (wipeOpts?.disableCache) {
              baselineCacheDisabledGen = generation;
              meta.put({ key: 'cache_disabled_generation', value: generation } satisfies MetaRow);
            }
            meta.delete('sync_seq');
            for (const s of [S_LRU, S_REC, S_SNAP, S_ETAG]) tx.objectStore(s).clear();
          };
          await done;
        } finally {
          if (temporaryHandle || wipeOpts?.terminal) {
            if (temporaryHandle) {
              try {
                targetDb.close();
              } catch {
                /* ignore */
              }
            }
            if (wipeOpts?.terminal) closeHandle();
          }
        }
        if (wipeOpts?.deleteDatabase) {
          closeHandle();
          await new Promise<void>((res, rej) => {
            const req = idbFactory.deleteDatabase(dbName);
            req.onsuccess = () => res();
            req.onerror = () => rej(req.error ?? new Error('deleteDatabase failed'));
            req.onblocked = () => rej(new Error('deleteDatabase blocked'));
          });
        }
        return generation;
      });
    },
  };

  return api;
}
