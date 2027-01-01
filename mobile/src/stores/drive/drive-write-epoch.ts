import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';

/**
 * Default LRU entry cap for per-ID Drive write-order epoch tracking within one
 * `(Instance, User)` store instance (`ADR-0036`).
 */
export const DEFAULT_DRIVE_WRITE_ORDER_MAX_ENTRIES = 4_096;
export const DEFAULT_DRIVE_METADATA_WRITE_ORDER_MAX_ENTRIES = 1_024;

export interface CreateDriveWriteOrderTrackerOptions {
  /** Maximum tracked item IDs retained in LRU order (default `4096`). */
  readonly maxEntries?: number;
  /** Maximum tracked metadata keys retained in LRU order (default `1024`). */
  readonly maxMetadataEntries?: number;
}

export interface FilterFreshDriveItemsResult<T> {
  readonly kept: readonly T[];
  readonly dropped: readonly T[];
}

/**
 * Session-scoped, bounded per-ID write-order epoch tracker (`lastCommittedWriteTokenById`)
 * isolated per Drive store instance (`ADR-0036`).
 *
 * Ensures an older in-flight listing or recursive page whose pre-request token
 * precedes a newer committed `projectReplayedItem` or `fetchItem` for the same
 * `itemId` never overwrites the newer row.
 */
export interface DriveWriteOrderTracker {
  /** Returns `true` when `itemId` already committed a strictly newer write token. */
  isStale(itemId: string, writeToken: FenceToken): boolean;
  /** Returns the highest committed write token recorded for `itemId`, if still tracked. */
  getCommittedToken(itemId: string): FenceToken | undefined;
  /** Pure read-only filter separating non-stale items from stale older-token items. */
  filterFresh<T>(
    items: readonly T[],
    writeToken: FenceToken,
    extractId: (item: T) => string,
  ): FilterFreshDriveItemsResult<T>;
  /**
   * Records `writeToken` as committed for `itemIds` AFTER the SQLite write
   * transaction commits. Never downgrades an existing higher token.
   */
  recordCommitted(itemIds: readonly string[], writeToken: FenceToken): void;
  /** Returns `true` when metadata `key` already committed a strictly newer write token. */
  isMetadataStale(key: string, writeToken: FenceToken): boolean;
  /** Returns the highest committed write token recorded for metadata `key`, if tracked. */
  getMetadataCommittedToken(key: string): FenceToken | undefined;
  /**
   * Records `writeToken` as committed for metadata `key` (such as Recent/Starred
   * snapshots, `folder_layout`, or `tags`) AFTER the SQLite transaction commits.
   * Never downgrades an existing higher token.
   */
  recordMetadataCommitted(key: string, writeToken: FenceToken): void;
  /** Clears one tracked item ID or all entries (including metadata keys) when omitted. */
  clear(itemId?: string): void;
  /** Current number of tracked item IDs. */
  size(): number;
}

export interface FilterWriteEligibleDriveItemsOptions<T> {
  readonly items: readonly T[];
  readonly writeToken: FenceToken;
  readonly fences: TombstoneFenceRegistry;
  readonly writeOrder: DriveWriteOrderTracker;
  readonly extractId: (item: T) => string;
}

export interface FilterWriteEligibleDriveItemsResult<T> {
  readonly kept: readonly T[];
  readonly fencedDropped: readonly T[];
  readonly staleDropped: readonly T[];
}

function normalizeMaxEntries(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_DRIVE_WRITE_ORDER_MAX_ENTRIES;
  }
  return Math.max(1, Math.floor(raw));
}

function normalizeItemId(id: string | null | undefined): string {
  return typeof id === 'string' ? id.trim() : '';
}

/**
 * Instantiates a fresh, per-store-instance bounded `DriveWriteOrderTracker`.
 */
export function createDriveWriteOrderTracker(
  options?: CreateDriveWriteOrderTrackerOptions,
): DriveWriteOrderTracker {
  const maxEntries = normalizeMaxEntries(options?.maxEntries);
  const maxMetadataEntries =
    options?.maxMetadataEntries !== undefined && Number.isFinite(options.maxMetadataEntries)
      ? Math.max(1, Math.floor(options.maxMetadataEntries))
      : DEFAULT_DRIVE_METADATA_WRITE_ORDER_MAX_ENTRIES;
  const lastCommittedWriteTokenById = new Map<string, FenceToken>();
  const lastCommittedMetadataTokenByKey = new Map<string, FenceToken>();
  /**
   * Highest committed token evicted from `lastCommittedWriteTokenById` due to
   * hitting `maxEntries`. Any pre-request `writeToken <= evictedFloorToken`
   * remains safely rejected as stale even after its specific ID was evicted,
   * while newer writes (`writeToken > evictedFloorToken`) pass through.
   */
  let evictedFloorToken = 0;
  let evictedMetadataFloorToken = 0;

  function isStale(itemId: string, writeToken: FenceToken): boolean {
    const id = normalizeItemId(itemId);
    if (!id) {
      return false;
    }
    const committed = lastCommittedWriteTokenById.get(id);
    if (committed !== undefined && writeToken < committed) {
      return true;
    }
    if (evictedFloorToken > 0 && writeToken <= evictedFloorToken) {
      return true;
    }
    return false;
  }

  function getCommittedToken(itemId: string): FenceToken | undefined {
    const id = normalizeItemId(itemId);
    return id ? lastCommittedWriteTokenById.get(id) : undefined;
  }

  function filterFresh<T>(
    items: readonly T[],
    writeToken: FenceToken,
    extractId: (item: T) => string,
  ): FilterFreshDriveItemsResult<T> {
    const kept: T[] = [];
    const dropped: T[] = [];
    for (const item of items) {
      const id = normalizeItemId(extractId(item));
      if (id && isStale(id, writeToken)) {
        dropped.push(item);
      } else {
        kept.push(item);
      }
    }
    return { kept, dropped };
  }

  function recordCommitted(itemIds: readonly string[], writeToken: FenceToken): void {
    if (!Number.isFinite(writeToken) || writeToken <= 0) {
      return;
    }
    for (const rawId of itemIds) {
      const id = normalizeItemId(rawId);
      if (!id) {
        continue;
      }
      const existing = lastCommittedWriteTokenById.get(id);
      const effectiveToken =
        existing !== undefined && existing > writeToken ? existing : writeToken;
      // Delete-then-set maintains LRU recency order.
      lastCommittedWriteTokenById.delete(id);
      lastCommittedWriteTokenById.set(id, effectiveToken);
      while (lastCommittedWriteTokenById.size > maxEntries) {
        const oldest = lastCommittedWriteTokenById.entries().next();
        if (oldest.done) {
          break;
        }
        const [oldestKey, oldestToken] = oldest.value;
        lastCommittedWriteTokenById.delete(oldestKey);
        if (oldestToken > evictedFloorToken) {
          evictedFloorToken = oldestToken;
        }
      }
    }
  }

  function isMetadataStale(key: string, writeToken: FenceToken): boolean {
    const cleanKey = normalizeItemId(key);
    if (!cleanKey) {
      return false;
    }
    const committed = lastCommittedMetadataTokenByKey.get(cleanKey);
    if (committed !== undefined && writeToken < committed) {
      return true;
    }
    if (evictedMetadataFloorToken > 0 && writeToken <= evictedMetadataFloorToken) {
      return true;
    }
    return false;
  }

  function getMetadataCommittedToken(key: string): FenceToken | undefined {
    const cleanKey = normalizeItemId(key);
    return cleanKey ? lastCommittedMetadataTokenByKey.get(cleanKey) : undefined;
  }

  function recordMetadataCommitted(key: string, writeToken: FenceToken): void {
    const cleanKey = normalizeItemId(key);
    if (!cleanKey || !Number.isFinite(writeToken) || writeToken <= 0) {
      return;
    }
    const existing = lastCommittedMetadataTokenByKey.get(cleanKey);
    const effectiveToken =
      existing !== undefined && existing > writeToken ? existing : writeToken;
    lastCommittedMetadataTokenByKey.delete(cleanKey);
    lastCommittedMetadataTokenByKey.set(cleanKey, effectiveToken);
    while (lastCommittedMetadataTokenByKey.size > maxMetadataEntries) {
      const oldest = lastCommittedMetadataTokenByKey.entries().next();
      if (oldest.done) {
        break;
      }
      const [oldestKey, oldestToken] = oldest.value;
      lastCommittedMetadataTokenByKey.delete(oldestKey);
      if (oldestToken > evictedMetadataFloorToken) {
        evictedMetadataFloorToken = oldestToken;
      }
    }
  }

  function clear(itemId?: string): void {
    if (itemId === undefined) {
      lastCommittedWriteTokenById.clear();
      lastCommittedMetadataTokenByKey.clear();
      evictedFloorToken = 0;
      evictedMetadataFloorToken = 0;
      return;
    }
    const id = normalizeItemId(itemId);
    if (id) {
      lastCommittedWriteTokenById.delete(id);
    }
  }

  return {
    isStale,
    getCommittedToken,
    filterFresh,
    recordCommitted,
    isMetadataStale,
    getMetadataCommittedToken,
    recordMetadataCommitted,
    clear,
    size: () => lastCommittedWriteTokenById.size,
  };
}

/**
 * Pure read-only guard filtering a batch of Drive items against both `'drive'`
 * tombstone fences and per-ID write-order epochs inside a write transaction.
 */
export function filterWriteEligibleDriveItems<T>(
  options: FilterWriteEligibleDriveItemsOptions<T>,
): FilterWriteEligibleDriveItemsResult<T> {
  const { items, writeToken, fences, writeOrder, extractId } = options;
  const kept: T[] = [];
  const fencedDropped: T[] = [];
  const staleDropped: T[] = [];

  for (const item of items) {
    const id = normalizeItemId(extractId(item));
    if (!id) {
      continue;
    }
    if (fences.isIdFenced('drive', id, writeToken)) {
      fencedDropped.push(item);
      continue;
    }
    if (writeOrder.isStale(id, writeToken)) {
      staleDropped.push(item);
      continue;
    }
    kept.push(item);
  }

  return { kept, fencedDropped, staleDropped };
}
