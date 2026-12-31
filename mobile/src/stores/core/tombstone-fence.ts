import type { StoreAppId } from './types';

/**
 * Default upper bound on fenced entries retained per `(Instance, User)` store
 * session so long-lived sessions keep tombstone memory strictly bounded.
 */
export const DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES = 2_048;

/** Monotonic fetch token captured strictly before starting a network request. */
export type FenceToken = number;

export interface TombstoneFenceTarget {
  readonly id?: string | null;
  readonly ref?: string | null;
}

export interface CreateTombstoneFenceRegistryOptions {
  /** Maximum ID/ref fence entries retained in LRU order (default `2048`). */
  readonly maxEntries?: number;
}

export interface FilterUnfencedOptions {
  /**
   * When `true`, any fence whose epoch is strictly older than `fetchToken` is
   * cleared as each kept entity passes through (use only when committing).
   * Defaults to `false`.
   */
  readonly supersede?: boolean;
}

export interface FilterUnfencedResult<T> {
  readonly kept: readonly T[];
  readonly dropped: readonly T[];
}

export interface TombstoneFenceRegistry {
  /** Current monotonic epoch value (starts at `0`). */
  currentEpoch(): number;
  /** Captures a strictly monotonic token before starting a network fetch. */
  captureFetchToken(): FenceToken;
  /** Synchronously fences one `(app, entityId)` pair at a new epoch. */
  fenceId(app: StoreAppId, entityId: string): number;
  /** Synchronously fences multiple IDs for one App under one shared epoch. */
  fenceIds(app: StoreAppId, entityIds: readonly string[]): number;
  /** Synchronously fences a normalized lowercase ref (for example `T-42` -> `t-42`). */
  fenceRef(app: StoreAppId, ref: string): number;
  /** Synchronously fences both ID and normalized ref (when present) under one epoch. */
  fenceEntity(app: StoreAppId, target: TombstoneFenceTarget): number;
  /** Returns `true` when `entityId` has a fence recorded at or after `fetchToken`. */
  isIdFenced(app: StoreAppId, entityId: string, fetchToken: FenceToken): boolean;
  /** Returns `true` when normalized `ref` has a fence recorded at or after `fetchToken`. */
  isRefFenced(app: StoreAppId, ref: string, fetchToken: FenceToken): boolean;
  /** Returns `true` when either `target.id` or `target.ref` is fenced for `fetchToken`. */
  isEntityFenced(app: StoreAppId, target: TombstoneFenceTarget, fetchToken: FenceToken): boolean;
  /**
   * Drops only individually fenced items whose fence epoch is `>= fetchToken`,
   * preserving unrelated rows and items from refetches started after the fence.
   */
  filterUnfenced<T>(
    app: StoreAppId,
    items: readonly T[],
    fetchToken: FenceToken,
    extractTarget: (item: T) => TombstoneFenceTarget | string,
    options?: FilterUnfencedOptions,
  ): FilterUnfencedResult<T>;
  /** Clears an ID fence only if `fetchToken` was captured strictly after the fence. */
  supersedeId(app: StoreAppId, entityId: string, fetchToken: FenceToken): boolean;
  /** Clears a ref fence only if `fetchToken` was captured strictly after the fence. */
  supersedeRef(app: StoreAppId, ref: string, fetchToken: FenceToken): boolean;
  /** Clears ID and/or ref fences superseded by a newer `fetchToken`. */
  supersedeEntity(app: StoreAppId, target: TombstoneFenceTarget, fetchToken: FenceToken): boolean;
  /** Clears fences for multiple targets superseded by `fetchToken`, returning cleared count. */
  supersedeEntities(
    app: StoreAppId,
    targets: readonly TombstoneFenceTarget[],
    fetchToken: FenceToken,
  ): number;
  /** Unconditionally clears an ID fence (for explicit local restore projections). */
  clearId(app: StoreAppId, entityId: string): boolean;
  /** Unconditionally clears a ref fence (for explicit local restore projections). */
  clearRef(app: StoreAppId, ref: string): boolean;
  /** Unconditionally clears both ID and ref fences (for explicit local restore projections). */
  clearEntity(app: StoreAppId, target: TombstoneFenceTarget): boolean;
  /** Clears all recorded fences for this session bundle. */
  clearAll(): void;
  /** Current number of active fence entries stored in this registry. */
  size(): number;
}

/** Normalizes a secondary lookup reference (for example `T-42`) for case-insensitive fencing. */
export function normalizeTombstoneRef(ref: string | null | undefined): string {
  return typeof ref === 'string' ? ref.trim().toLowerCase() : '';
}

function normalizeEntityId(id: string | null | undefined): string {
  return typeof id === 'string' ? id.trim() : '';
}

function makeIdKey(app: StoreAppId, entityId: string): string {
  return `id:${app}\0${entityId}`;
}

function makeRefKey(app: StoreAppId, normalizedRef: string): string {
  return `ref:${app}\0${normalizedRef}`;
}

function normalizeMaxEntries(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES;
  }
  return Math.max(1, Math.floor(raw));
}

/**
 * Creates a session-scoped, memory-bounded per-ID and per-ref tombstone fence
 * registry isolated to a single `(Instance, User)` store bundle (ADR-0036).
 */
export function createTombstoneFenceRegistry(
  options?: CreateTombstoneFenceRegistryOptions,
): TombstoneFenceRegistry {
  const maxEntries = normalizeMaxEntries(options?.maxEntries);
  const entries = new Map<string, number>();
  let epoch = 0;

  function nextEpoch(): number {
    epoch += 1;
    return epoch;
  }

  function recordKey(key: string, fenceEpoch: number): void {
    // Delete-then-set refreshes insertion order so LRU eviction drops the oldest fence.
    entries.delete(key);
    entries.set(key, fenceEpoch);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) {
        break;
      }
      entries.delete(oldest.value);
    }
  }

  function isKeyFenced(key: string, fetchToken: FenceToken): boolean {
    const fencedAt = entries.get(key);
    if (fencedAt === undefined) {
      return false;
    }
    return fetchToken <= fencedAt;
  }

  function supersedeKey(key: string, fetchToken: FenceToken): boolean {
    const fencedAt = entries.get(key);
    if (fencedAt === undefined) {
      return false;
    }
    if (fetchToken > fencedAt) {
      entries.delete(key);
      return true;
    }
    return false;
  }

  function fenceId(app: StoreAppId, entityId: string): number {
    const id = normalizeEntityId(entityId);
    if (!id) {
      return 0;
    }
    const fenceEpoch = nextEpoch();
    recordKey(makeIdKey(app, id), fenceEpoch);
    return fenceEpoch;
  }

  function fenceIds(app: StoreAppId, entityIds: readonly string[]): number {
    const normalizedIds: string[] = [];
    for (const raw of entityIds) {
      const id = normalizeEntityId(raw);
      if (id) {
        normalizedIds.push(id);
      }
    }
    if (normalizedIds.length === 0) {
      return 0;
    }
    const fenceEpoch = nextEpoch();
    for (const id of normalizedIds) {
      recordKey(makeIdKey(app, id), fenceEpoch);
    }
    return fenceEpoch;
  }

  function fenceRef(app: StoreAppId, ref: string): number {
    const normalized = normalizeTombstoneRef(ref);
    if (!normalized) {
      return 0;
    }
    const fenceEpoch = nextEpoch();
    recordKey(makeRefKey(app, normalized), fenceEpoch);
    return fenceEpoch;
  }

  function fenceEntity(app: StoreAppId, target: TombstoneFenceTarget): number {
    const id = normalizeEntityId(target.id);
    const ref = normalizeTombstoneRef(target.ref);
    if (!id && !ref) {
      return 0;
    }
    const fenceEpoch = nextEpoch();
    if (id) {
      recordKey(makeIdKey(app, id), fenceEpoch);
    }
    if (ref) {
      recordKey(makeRefKey(app, ref), fenceEpoch);
    }
    return fenceEpoch;
  }

  function isIdFenced(app: StoreAppId, entityId: string, fetchToken: FenceToken): boolean {
    const id = normalizeEntityId(entityId);
    if (!id) {
      return false;
    }
    return isKeyFenced(makeIdKey(app, id), fetchToken);
  }

  function isRefFenced(app: StoreAppId, ref: string, fetchToken: FenceToken): boolean {
    const normalized = normalizeTombstoneRef(ref);
    if (!normalized) {
      return false;
    }
    return isKeyFenced(makeRefKey(app, normalized), fetchToken);
  }

  function isEntityFenced(
    app: StoreAppId,
    target: TombstoneFenceTarget,
    fetchToken: FenceToken,
  ): boolean {
    const id = normalizeEntityId(target.id);
    if (id && isKeyFenced(makeIdKey(app, id), fetchToken)) {
      return true;
    }
    const ref = normalizeTombstoneRef(target.ref);
    if (ref && isKeyFenced(makeRefKey(app, ref), fetchToken)) {
      return true;
    }
    return false;
  }

  function supersedeId(app: StoreAppId, entityId: string, fetchToken: FenceToken): boolean {
    const id = normalizeEntityId(entityId);
    if (!id) {
      return false;
    }
    return supersedeKey(makeIdKey(app, id), fetchToken);
  }

  function supersedeRef(app: StoreAppId, ref: string, fetchToken: FenceToken): boolean {
    const normalized = normalizeTombstoneRef(ref);
    if (!normalized) {
      return false;
    }
    return supersedeKey(makeRefKey(app, normalized), fetchToken);
  }

  function supersedeEntity(
    app: StoreAppId,
    target: TombstoneFenceTarget,
    fetchToken: FenceToken,
  ): boolean {
    let cleared = false;
    const id = normalizeEntityId(target.id);
    if (id && supersedeKey(makeIdKey(app, id), fetchToken)) {
      cleared = true;
    }
    const ref = normalizeTombstoneRef(target.ref);
    if (ref && supersedeKey(makeRefKey(app, ref), fetchToken)) {
      cleared = true;
    }
    return cleared;
  }

  function supersedeEntities(
    app: StoreAppId,
    targets: readonly TombstoneFenceTarget[],
    fetchToken: FenceToken,
  ): number {
    let clearedCount = 0;
    for (const target of targets) {
      if (supersedeEntity(app, target, fetchToken)) {
        clearedCount += 1;
      }
    }
    return clearedCount;
  }

  function filterUnfenced<T>(
    app: StoreAppId,
    items: readonly T[],
    fetchToken: FenceToken,
    extractTarget: (item: T) => TombstoneFenceTarget | string,
    filterOptions?: FilterUnfencedOptions,
  ): FilterUnfencedResult<T> {
    const kept: T[] = [];
    const dropped: T[] = [];
    const shouldSupersede = filterOptions?.supersede === true;

    for (const item of items) {
      const rawTarget = extractTarget(item);
      const target: TombstoneFenceTarget =
        typeof rawTarget === 'string' ? { id: rawTarget } : rawTarget;
      if (isEntityFenced(app, target, fetchToken)) {
        dropped.push(item);
        continue;
      }
      if (shouldSupersede) {
        supersedeEntity(app, target, fetchToken);
      }
      kept.push(item);
    }

    return { kept, dropped };
  }

  function clearId(app: StoreAppId, entityId: string): boolean {
    const id = normalizeEntityId(entityId);
    if (!id) {
      return false;
    }
    return entries.delete(makeIdKey(app, id));
  }

  function clearRef(app: StoreAppId, ref: string): boolean {
    const normalized = normalizeTombstoneRef(ref);
    if (!normalized) {
      return false;
    }
    return entries.delete(makeRefKey(app, normalized));
  }

  function clearEntity(app: StoreAppId, target: TombstoneFenceTarget): boolean {
    let cleared = false;
    const id = normalizeEntityId(target.id);
    if (id && entries.delete(makeIdKey(app, id))) {
      cleared = true;
    }
    const ref = normalizeTombstoneRef(target.ref);
    if (ref && entries.delete(makeRefKey(app, ref))) {
      cleared = true;
    }
    return cleared;
  }

  return {
    currentEpoch: () => epoch,
    captureFetchToken: () => nextEpoch(),
    fenceId,
    fenceIds,
    fenceRef,
    fenceEntity,
    isIdFenced,
    isRefFenced,
    isEntityFenced,
    filterUnfenced,
    supersedeId,
    supersedeRef,
    supersedeEntity,
    supersedeEntities,
    clearId,
    clearRef,
    clearEntity,
    clearAll: () => {
      entries.clear();
    },
    size: () => entries.size,
  };
}
