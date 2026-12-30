export const DEFAULT_MAX_CACHE_BYTES = 250 * 1024 * 1024; // 250 MiB
export const MAX_QUOTA_RATIO = 0.25;
export const HYDRATION_GATE_TIMEOUT_MS = 150;
export const ETAG_LOOKUP_TIMEOUT_MS = 25;
export const SIGN_OUT_WIPE_TIMEOUT_MS = 500;
export const RAM_MIRROR_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB RAM mirror cap in IDB mode
export const CACHE_DB_PREFIX = 'outpost-cache-v1-';
export const AUTH_BROADCAST_CHANNEL = 'outpost:auth';
export const NOTE_RECOVERY_DB_NAME = 'outpost-note-recovery';
export const syncBroadcastChannelName = (userID: string) => `outpost:sync:${userID}`;
export const syncLeaderLockName = (userID: string) => `outpost:sync-leader:${userID}`;

export type CacheApp = 'mail' | 'calendar' | 'contacts' | 'tasks' | 'notes' | 'drive' | 'shared';

export type EvictionTier =
  | 'mail_html'
  | 'drive_thumbnail'
  | 'note_body'
  | 'detail'
  | 'core_metadata';

/**
 * Strict LRU eviction priority order (lowest index evicted first):
 * 0. Oldest Mail HTML bodies
 * 1. Oldest Drive thumbnails
 * 2. Oldest Note bodies
 * 3. Other detail / secondary cached bodies
 * 4. Core list metadata (kept until full; never evicted by lower-tier writes)
 */
export const EVICTION_TIER_ORDER: readonly EvictionTier[] = [
  'mail_html',
  'drive_thumbnail',
  'note_body',
  'detail',
  'core_metadata',
] as const;

export type CacheStoreMode = 'idb' | 'ram-only' | 'disabled';
export type PayloadStoreName = 'records' | 'snapshots' | 'etags';

export interface CacheRecord<T = unknown> {
  readonly key: string;
  readonly app: CacheApp;
  readonly entityType: string;
  readonly id: string;
  readonly tier: EvictionTier;
  readonly data: T;
  readonly byteSize: number;
  readonly updatedAt: number;
  readonly lastAccessedAt: number;
  readonly seq?: string;
  readonly searchText?: string;
}

export interface CacheRecordInput<T = unknown> {
  readonly app: CacheApp;
  readonly entityType: string;
  readonly id: string;
  readonly tier: EvictionTier;
  readonly data: T;
  readonly byteSize?: number;
  readonly updatedAt?: number;
  readonly lastAccessedAt?: number;
  readonly seq?: bigint | string;
  readonly searchText?: string;
}

export interface QuerySnapshot<T = unknown> {
  readonly queryHash: string;
  readonly queryKey: readonly unknown[];
  readonly app: CacheApp;
  readonly tier: EvictionTier;
  readonly data: T;
  readonly dataUpdatedAt: number;
  readonly byteSize: number;
  readonly lastAccessedAt: number;
  readonly seq?: string;
}

export interface QuerySnapshotInput<T = unknown> {
  readonly queryHash: string;
  readonly queryKey: readonly unknown[];
  readonly app: CacheApp;
  readonly tier: EvictionTier;
  readonly data: T;
  readonly dataUpdatedAt: number;
  readonly byteSize?: number;
  readonly lastAccessedAt?: number;
  readonly seq?: bigint | string;
}

export interface ETagEntry {
  readonly requestKey: string;
  readonly app: CacheApp;
  readonly tier: EvictionTier;
  readonly etag: string;
  readonly bodyText: string;
  readonly contentType: string;
  readonly seq?: string;
  readonly byteSize: number;
  readonly updatedAt: number;
  readonly lastAccessedAt: number;
}

export interface ETagEntryInput {
  readonly requestKey: string;
  readonly app?: CacheApp;
  readonly tier?: EvictionTier;
  readonly etag: string;
  readonly bodyText: string;
  readonly contentType?: string;
  readonly seq?: bigint | string;
  readonly byteSize?: number;
  readonly updatedAt?: number;
  readonly lastAccessedAt?: number;
}

export interface LruEntry {
  readonly id: string;
  readonly store: PayloadStoreName;
  readonly key: string;
  readonly tier: EvictionTier;
  readonly byteSize: number;
  readonly lastAccessedAt: number;
  readonly order: number;
}

export interface CacheStoreStats {
  readonly mode: CacheStoreMode;
  readonly budgetBytes: number;
  readonly totalBytes: number;
  readonly entryCount: number;
  readonly generation: number;
  readonly generationSynced: boolean;
  readonly terminalWipeGeneration: number;
  readonly cacheDisabledGeneration: number;
  readonly syncSeq?: bigint;
}

export interface AppHydrationBundle {
  readonly snapshots: readonly QuerySnapshot[];
  readonly etags: readonly ETagEntry[];
  readonly syncSeq?: bigint;
  readonly generation: number;
}

export interface StorageEstimateLike {
  readonly quota?: number;
  readonly usage?: number;
}

export interface UserCacheStoreOptions {
  readonly userID: string;
  readonly maxBytes?: number;
  readonly quotaRatio?: number;
  readonly ramMirrorMaxBytes?: number;
  readonly indexedDB?: IDBFactory | null;
  readonly estimateStorage?: () => Promise<StorageEstimateLike>;
  readonly now?: () => number;
  readonly disabled?: boolean;
}

export interface WipeCacheOptions {
  /**
   * When true, also calls `indexedDB.deleteDatabase(dbName)` after clearing stores.
   * Defaults to `false` so the bumped `meta['generation']` row persists in IndexedDB
   * and atomically rejects stale writes from sibling tabs (B1).
   */
  readonly deleteDatabase?: boolean;
  /**
   * When true, records `meta['terminal_wipe_generation']` atomically in the same
   * transaction and disables this store instance so stale sibling tabs permanently
   * lock out writes and detect session termination on wake from freeze/bfcache.
   */
  readonly terminal?: boolean;
  /**
   * When true, records `meta['cache_disabled_generation']` atomically in the same
   * transaction so sibling tabs waking from freeze/bfcache disable persistent caching
   * without signing out (distinguishing live cache disable from manual clear).
   */
  readonly disableCache?: boolean;
}

export interface PersistedCacheMeta {
  readonly generation: number;
  readonly terminalWipeGeneration: number;
  readonly cacheDisabledGeneration: number;
  readonly syncSeq?: bigint;
}

export interface UserCacheStore {
  readonly userID: string;
  readonly dbName: string;

  open(): Promise<CacheStoreMode>;
  close(): void;
  setDisabled(disabled: boolean): void;
  isDisabled(): boolean;
  getMode(): CacheStoreMode;
  getGeneration(): number;
  getBudgetBytes(): number;
  getStats(): CacheStoreStats;
  refreshAccounting(): Promise<void>;

  getSyncSeq(): Promise<bigint | undefined>;
  setSyncSeq(seq: bigint | undefined, expectedGeneration?: number): Promise<void>;

  getRecord<T = unknown>(
    app: CacheApp,
    entityType: string,
    id: string,
  ): Promise<CacheRecord<T> | undefined>;
  putRecord<T = unknown>(input: CacheRecordInput<T>, expectedGeneration?: number): Promise<boolean>;
  putRecords(inputs: readonly CacheRecordInput[], expectedGeneration?: number): Promise<boolean>;
  deleteRecord(
    app: CacheApp,
    entityType: string,
    id: string,
    expectedGeneration?: number,
  ): Promise<void>;
  listRecords<T = unknown>(app: CacheApp, entityType?: string): Promise<CacheRecord<T>[]>;

  getSnapshot<T = unknown>(
    queryHash: string,
    options?: { readonly bypassRam?: boolean },
  ): Promise<QuerySnapshot<T> | undefined>;
  putSnapshot<T = unknown>(
    input: QuerySnapshotInput<T>,
    expectedGeneration?: number,
  ): Promise<boolean>;
  deleteSnapshot(queryHash: string, expectedGeneration?: number): Promise<void>;
  listSnapshots(app?: CacheApp): Promise<QuerySnapshot[]>;

  peekETag(requestKey: string): ETagEntry | undefined;
  getETag(requestKey: string): Promise<ETagEntry | undefined>;
  putETag(input: ETagEntryInput, expectedGeneration?: number): Promise<boolean>;
  touchETag(
    requestKey: string,
    expectedETag: string,
    updates?: { etag?: string; seq?: bigint | string },
    expectedGeneration?: number,
  ): Promise<void>;
  deleteETag(requestKey: string, expectedGeneration?: number): Promise<void>;

  readAppHydrationBundle(app: CacheApp): Promise<AppHydrationBundle>;
  readPersistedMeta(): Promise<PersistedCacheMeta>;
  markTerminallyWiped(generation?: number): void;
  subscribeTerminalWipe(listener: (generation: number) => void): () => void;
  flush(): Promise<void>;
  wipe(options?: WipeCacheOptions): Promise<number>;
}
