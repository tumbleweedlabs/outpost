import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';

/**
 * Default LRU entry cap for per-ID Drive write-order epoch tracking within one
 * `(Instance, User)` store instance (`ADR-0036`).
 */
export const DEFAULT_DRIVE_WRITE_ORDER_MAX_ENTRIES = 4_096;

export interface CreateDriveWriteOrderTrackerOptions {
  /** Maximum tracked item IDs retained in LRU order (default `4096`). */
  readonly maxEntries?: number;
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
  /** Clears one tracked item ID or all entries when omitted. */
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
  const lastCommittedWriteTokenById = new Map<string, FenceToken>();
  /**
   * Highest committed token evicted from `lastCommittedWriteTokenById` due to
   * hitting `maxEntries`. Any pre-request `writeToken <= evictedFloorToken`
   * remains safely rejected as stale even after its specific ID was evicted,
   * while newer writes (`writeToken > evictedFloorToken`) pass through.
   */
  let evictedFloorToken = 0;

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

  function clear(itemId?: string): void {
    if (itemId === undefined) {
      lastCommittedWriteTokenById.clear();
      evictedFloorToken = 0;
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
