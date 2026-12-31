import type { StoreAppId } from './types';

/**
 * Default upper bound on fenced entries retained per App within a single
 * `(Instance, User)` store session so long-lived sessions keep tombstone memory
 * strictly bounded while preventing one App's churn from evicting another App's
 * active fences.
 */
export const DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES = 2_048;

/** Monotonic fetch token captured strictly before starting a network request. */
export type FenceToken = number;

export interface TombstoneFenceTarget {
  readonly id?: string | null;
  readonly ref?: string | null;
}

export interface FenceOptions {
  /**
   * Optional historical epoch at which to record the fence (for example
   * `markEpoch` captured synchronously in `markSyncTombstones` when fencing
   * cascaded descendants discovered later inside SQLite).
   *
   * - Clamped to the registry's current epoch (`<= currentEpoch()`), never
   *   advancing the monotonic counter.
   * - Never downgrades an existing higher fence epoch already recorded for the
   *   same key.
   */
  readonly atEpoch?: FenceToken;
}

export interface CreateTombstoneFenceRegistryOptions {
  /** Maximum ID/ref fence entries retained per App in LRU order (default `2048`). */
  readonly maxEntries?: number;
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
  /** Synchronously fences one `(app, entityId)` pair at a new epoch (or at `options.atEpoch`). */
  fenceId(app: StoreAppId, entityId: string, options?: FenceOptions): number;
  /** Synchronously fences multiple IDs for one App under one shared epoch (or at `options.atEpoch`). */
  fenceIds(app: StoreAppId, entityIds: readonly string[], options?: FenceOptions): number;
  /** Synchronously fences a normalized lowercase ref (for example `T-42` -> `t-42`). */
  fenceRef(app: StoreAppId, ref: string, options?: FenceOptions): number;
  /** Synchronously fences both ID and normalized ref (when present) under one epoch. */
  fenceEntity(app: StoreAppId, target: TombstoneFenceTarget, options?: FenceOptions): number;
  /**
   * Returns `true` when `entityId` has a fence recorded at or after `fetchToken`
   * (or when `app`'s cap-overflow `evictedFloorEpoch >= fetchToken`).
   */
  isIdFenced(app: StoreAppId, entityId: string, fetchToken: FenceToken): boolean;
  /**
   * Returns `true` when normalized `ref` has a fence recorded at or after `fetchToken`
   * (or when `app`'s cap-overflow `evictedFloorEpoch >= fetchToken`).
   */
  isRefFenced(app: StoreAppId, ref: string, fetchToken: FenceToken): boolean;
  /** Returns `true` when either `target.id` or `target.ref` is fenced for `fetchToken`. */
  isEntityFenced(app: StoreAppId, target: TombstoneFenceTarget, fetchToken: FenceToken): boolean;
  /**
   * Pure read-only filter that drops only individually fenced items whose fence
   * epoch is `>= fetchToken` (or predating `app`'s evicted floor epoch), preserving
   * unrelated rows and items from refetches started after the fence.
   *
   * Callers should invoke `supersedeEntity`/`supersedeEntities` only AFTER the
   * SQLite write transaction commits.
   */
  filterUnfenced<T>(
    app: StoreAppId,
    items: readonly T[],
    fetchToken: FenceToken,
    extractTarget: (item: T) => TombstoneFenceTarget | string,
  ): FilterUnfencedResult<T>;
  /**
   * Clears an ID fence only if `fetchToken` was captured strictly after the fence.
   * Call only after the corresponding SQLite transaction commits.
   */
  supersedeId(app: StoreAppId, entityId: string, fetchToken: FenceToken): boolean;
  /**
   * Clears a ref fence only if `fetchToken` was captured strictly after the fence.
   * Call only after the corresponding SQLite transaction commits.
   */
  supersedeRef(app: StoreAppId, ref: string, fetchToken: FenceToken): boolean;
  /**
   * Clears ID and/or ref fences superseded by a newer `fetchToken`.
   * Call only after the corresponding SQLite transaction commits.
   */
  supersedeEntity(app: StoreAppId, target: TombstoneFenceTarget, fetchToken: FenceToken): boolean;
  /**
   * Clears fences for multiple targets superseded by `fetchToken`, returning cleared count.
   * Call only after the corresponding SQLite transaction commits.
   */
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
  /** Clears all recorded fences and evicted floor epochs for this session bundle. */
  clearAll(): void;
  /** Total active fence entries across all Apps in this registry. */
  size(): number;
  /** Active fence entries currently retained for one App. */
  sizeForApp(app: StoreAppId): number;
}

interface AppFenceState {
  readonly entries: Map<string, number>;
  /**
   * Highest epoch of any entry evicted from `entries` due to hitting `maxEntries`.
   * Any fetch captured at or before this floor remains safely fenced even after
   * its individual map entry is evicted, while post-eviction refetches
   * (`fetchToken > evictedFloorEpoch`) pass through untouched.
   */
  evictedFloorEpoch: number;
}

/** Normalizes a secondary lookup reference (for example `T-42`) for case-insensitive fencing. */
export function normalizeTombstoneRef(ref: string | null | undefined): string {
  return typeof ref === 'string' ? ref.trim().toLowerCase() : '';
}

function normalizeEntityId(id: string | null | undefined): string {
  return typeof id === 'string' ? id.trim() : '';
}

function makeIdKey(entityId: string): string {
  return `id:${entityId}`;
}

function makeRefKey(normalizedRef: string): string {
  return `ref:${normalizedRef}`;
}

function normalizeMaxEntries(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES;
  }
  return Math.max(1, Math.floor(raw));
}

/**
 * Creates a session-scoped, per-App memory-bounded tombstone fence registry
 * isolated to a single `(Instance, User)` store bundle (ADR-0036).
 */
export function createTombstoneFenceRegistry(
  options?: CreateTombstoneFenceRegistryOptions,
): TombstoneFenceRegistry {
  const maxEntriesPerApp = normalizeMaxEntries(options?.maxEntries);
  const appStates = new Map<StoreAppId, AppFenceState>();
  let epoch = 0;

  function nextEpoch(): number {
    epoch += 1;
    return epoch;
  }

  function getOrCreateAppState(app: StoreAppId): AppFenceState {
    let state = appStates.get(app);
    if (!state) {
      state = { entries: new Map<string, number>(), evictedFloorEpoch: 0 };
      appStates.set(app, state);
    }
    return state;
  }

  function resolveFenceEpoch(fenceOptions?: FenceOptions): number {
    if (fenceOptions?.atEpoch !== undefined) {
      const raw = fenceOptions.atEpoch;
      if (!Number.isFinite(raw) || raw <= 0 || epoch <= 0) {
        return 0;
      }
      return Math.min(Math.floor(raw), epoch);
    }
    return nextEpoch();
  }

  function recordKey(app: StoreAppId, key: string, fenceEpoch: number): number {
    const state = getOrCreateAppState(app);
    const existing = state.entries.get(key);
    // Never downgrade an existing higher fence epoch for the same key.
    const effectiveEpoch = existing !== undefined && existing > fenceEpoch ? existing : fenceEpoch;
    // Delete-then-set refreshes insertion order so LRU eviction drops the oldest fence.
    state.entries.delete(key);
    state.entries.set(key, effectiveEpoch);
    while (state.entries.size > maxEntriesPerApp) {
      const oldest = state.entries.entries().next();
      if (oldest.done) {
        break;
      }
      const [oldestKey, oldestEpoch] = oldest.value;
      state.entries.delete(oldestKey);
      if (oldestEpoch > state.evictedFloorEpoch) {
        state.evictedFloorEpoch = oldestEpoch;
      }
    }
    return effectiveEpoch;
  }

  function isKeyFenced(app: StoreAppId, key: string, fetchToken: FenceToken): boolean {
    const state = appStates.get(app);
    if (!state) {
      return false;
    }
    const fencedAt = state.entries.get(key);
    if (fencedAt !== undefined && fetchToken <= fencedAt) {
      return true;
    }
    if (state.evictedFloorEpoch > 0 && fetchToken <= state.evictedFloorEpoch) {
      return true;
    }
    return false;
  }

  function supersedeKey(app: StoreAppId, key: string, fetchToken: FenceToken): boolean {
    const state = appStates.get(app);
    if (!state) {
      return false;
    }
    const fencedAt = state.entries.get(key);
    if (fencedAt === undefined) {
      return false;
    }
    if (fetchToken > fencedAt) {
      state.entries.delete(key);
      return true;
    }
    return false;
  }

  function fenceId(app: StoreAppId, entityId: string, fenceOptions?: FenceOptions): number {
    const id = normalizeEntityId(entityId);
    if (!id) {
      return 0;
    }
    const fenceEpoch = resolveFenceEpoch(fenceOptions);
    if (fenceEpoch <= 0) {
      return 0;
    }
    return recordKey(app, makeIdKey(id), fenceEpoch);
  }

  function fenceIds(
    app: StoreAppId,
    entityIds: readonly string[],
    fenceOptions?: FenceOptions,
  ): number {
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
    const fenceEpoch = resolveFenceEpoch(fenceOptions);
    if (fenceEpoch <= 0) {
      return 0;
    }
    for (const id of normalizedIds) {
      recordKey(app, makeIdKey(id), fenceEpoch);
    }
    return fenceEpoch;
  }

  function fenceRef(app: StoreAppId, ref: string, fenceOptions?: FenceOptions): number {
    const normalized = normalizeTombstoneRef(ref);
    if (!normalized) {
      return 0;
    }
    const fenceEpoch = resolveFenceEpoch(fenceOptions);
    if (fenceEpoch <= 0) {
      return 0;
    }
    return recordKey(app, makeRefKey(normalized), fenceEpoch);
  }

  function fenceEntity(
    app: StoreAppId,
    target: TombstoneFenceTarget,
    fenceOptions?: FenceOptions,
  ): number {
    const id = normalizeEntityId(target.id);
    const ref = normalizeTombstoneRef(target.ref);
    if (!id && !ref) {
      return 0;
    }
    const fenceEpoch = resolveFenceEpoch(fenceOptions);
    if (fenceEpoch <= 0) {
      return 0;
    }
    let recordedEpoch = fenceEpoch;
    if (id) {
      recordedEpoch = Math.max(recordedEpoch, recordKey(app, makeIdKey(id), fenceEpoch));
    }
    if (ref) {
      recordedEpoch = Math.max(recordedEpoch, recordKey(app, makeRefKey(ref), fenceEpoch));
    }
    return recordedEpoch;
  }

  function isIdFenced(app: StoreAppId, entityId: string, fetchToken: FenceToken): boolean {
    const id = normalizeEntityId(entityId);
    if (!id) {
      return false;
    }
    return isKeyFenced(app, makeIdKey(id), fetchToken);
  }

  function isRefFenced(app: StoreAppId, ref: string, fetchToken: FenceToken): boolean {
    const normalized = normalizeTombstoneRef(ref);
    if (!normalized) {
      return false;
    }
    return isKeyFenced(app, makeRefKey(normalized), fetchToken);
  }

  function isEntityFenced(
    app: StoreAppId,
    target: TombstoneFenceTarget,
    fetchToken: FenceToken,
  ): boolean {
    const id = normalizeEntityId(target.id);
    if (id && isKeyFenced(app, makeIdKey(id), fetchToken)) {
      return true;
    }
    const ref = normalizeTombstoneRef(target.ref);
    if (ref && isKeyFenced(app, makeRefKey(ref), fetchToken)) {
      return true;
    }
    return false;
  }

  function supersedeId(app: StoreAppId, entityId: string, fetchToken: FenceToken): boolean {
    const id = normalizeEntityId(entityId);
    if (!id) {
      return false;
    }
    return supersedeKey(app, makeIdKey(id), fetchToken);
  }

  function supersedeRef(app: StoreAppId, ref: string, fetchToken: FenceToken): boolean {
    const normalized = normalizeTombstoneRef(ref);
    if (!normalized) {
      return false;
    }
    return supersedeKey(app, makeRefKey(normalized), fetchToken);
  }

  function supersedeEntity(
    app: StoreAppId,
    target: TombstoneFenceTarget,
    fetchToken: FenceToken,
  ): boolean {
    let cleared = false;
    const id = normalizeEntityId(target.id);
    if (id && supersedeKey(app, makeIdKey(id), fetchToken)) {
      cleared = true;
    }
    const ref = normalizeTombstoneRef(target.ref);
    if (ref && supersedeKey(app, makeRefKey(ref), fetchToken)) {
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
  ): FilterUnfencedResult<T> {
    const kept: T[] = [];
    const dropped: T[] = [];

    for (const item of items) {
      const rawTarget = extractTarget(item);
      const target: TombstoneFenceTarget =
        typeof rawTarget === 'string' ? { id: rawTarget } : rawTarget;
      if (isEntityFenced(app, target, fetchToken)) {
        dropped.push(item);
        continue;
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
    const state = appStates.get(app);
    return state ? state.entries.delete(makeIdKey(id)) : false;
  }

  function clearRef(app: StoreAppId, ref: string): boolean {
    const normalized = normalizeTombstoneRef(ref);
    if (!normalized) {
      return false;
    }
    const state = appStates.get(app);
    return state ? state.entries.delete(makeRefKey(normalized)) : false;
  }

  function clearEntity(app: StoreAppId, target: TombstoneFenceTarget): boolean {
    const state = appStates.get(app);
    if (!state) {
      return false;
    }
    let cleared = false;
    const id = normalizeEntityId(target.id);
    if (id && state.entries.delete(makeIdKey(id))) {
      cleared = true;
    }
    const ref = normalizeTombstoneRef(target.ref);
    if (ref && state.entries.delete(makeRefKey(ref))) {
      cleared = true;
    }
    return cleared;
  }

  function totalSize(): number {
    let total = 0;
    for (const state of appStates.values()) {
      total += state.entries.size;
    }
    return total;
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
      appStates.clear();
    },
    size: totalSize,
    sizeForApp: (app) => appStates.get(app)?.entries.size ?? 0,
  };
}
