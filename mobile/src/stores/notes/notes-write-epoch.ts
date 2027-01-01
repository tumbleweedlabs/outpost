import { NOTES_FOLDERS_SNAPSHOT_KEY, SCRATCHPAD_OFFLINE_CACHE_KEY } from '../../notes';
import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';

/**
 * Default LRU entry cap for per-Note-ID write-order epoch tracking within one
 * `(Instance, User)` store instance (`ADR-0036`).
 */
export const DEFAULT_NOTES_WRITE_ORDER_MAX_ENTRIES = 4_096;
/**
 * Default LRU entry cap for Notes metadata-key write-order epoch tracking
 * (`notes.folders_snapshot`, `notes.scratchpad.document`, etc.).
 */
export const DEFAULT_NOTES_METADATA_WRITE_ORDER_MAX_ENTRIES = 1_024;

/** Canonical metadata write-order key for the cached Notes folder tree snapshot. */
export const NOTES_FOLDERS_METADATA_KEY = NOTES_FOLDERS_SNAPSHOT_KEY;
/** Canonical metadata write-order key for the stateless Scratchpad offline copy. */
export const NOTES_SCRATCHPAD_METADATA_KEY = SCRATCHPAD_OFFLINE_CACHE_KEY;

export interface CreateNotesWriteOrderTrackerOptions {
  /** Maximum tracked Note IDs retained in LRU order (default `4096`). */
  readonly maxEntries?: number;
  /** Maximum tracked metadata keys retained in LRU order (default `1024`). */
  readonly maxMetadataEntries?: number;
}

export interface FilterFreshNotesResult<T> {
  readonly kept: readonly T[];
  readonly dropped: readonly T[];
}

/**
 * Session-scoped, bounded per-Note-ID and metadata-key write-order epoch
 * tracker isolated per Notes store instance (`ADR-0036`).
 *
 * Ensures an older in-flight hydration, listing, folder-tree GET, or
 * Scratchpad GET whose pre-request token precedes a newer committed save, pin,
 * Drive path-prefix rewrite, or replay projection never overwrites newer state.
 *
 * External Drive path-prefix rewrites are tracked in a dedicated bounded epoch
 * map (`recordPathRewriteCommitted` / `isPathRewriteStale`) so row-overwriting
 * operations (`isRowWriteStale`, `filterWriteEligibleNotes`) reject stale
 * pre-rename or mid-rename batches without causing concurrent `note_pin` or
 * delete sync events (`isStale`) to be dropped.
 */
export interface NotesWriteOrderTracker {
  /** Returns `true` when `noteId` already committed a strictly newer Notes-domain write token. */
  isStale(noteId: string, writeToken: FenceToken): boolean;
  /** Returns `true` when `noteId` already committed a strictly newer external path-rewrite token. */
  isPathRewriteStale(noteId: string, writeToken: FenceToken): boolean;
  /**
   * Returns `true` when a full row-overwriting operation (`fetchNote`,
   * hydration batch, `writeNoteDocument`, `upsertOfflineNotes`,
   * `projectReplayedNote`) is stale relative to either a committed Notes write
   * OR a committed external Drive path-prefix rewrite.
   */
  isRowWriteStale(noteId: string, writeToken: FenceToken): boolean;
  /** Returns the highest committed write token recorded for `noteId`, if still tracked. */
  getCommittedToken(noteId: string): FenceToken | undefined;
  /** Returns the highest committed external path-rewrite token recorded for `noteId`, if still tracked. */
  getPathRewriteCommittedToken(noteId: string): FenceToken | undefined;
  /** Pure read-only filter separating non-stale Notes from stale older-token Notes. */
  filterFresh<T>(
    items: readonly T[],
    writeToken: FenceToken,
    extractId: (item: T) => string,
  ): FilterFreshNotesResult<T>;
  /**
   * Records `writeToken` as committed for `noteIds` AFTER the SQLite write
   * transaction commits. Never downgrades an existing higher token.
   */
  recordCommitted(noteIds: readonly string[], writeToken: FenceToken): void;
  /**
   * Records `writeToken` as committed for external Drive path-prefix rewrites
   * (`onNotePathsRewritten`) AFTER the SQLite transaction commits. Never
   * downgrades an existing higher token and does not interfere with pin-only or
   * delete sync reconciliation.
   */
  recordPathRewriteCommitted(noteIds: readonly string[], writeToken: FenceToken): void;
  /** Returns `true` when metadata `key` already committed a strictly newer write token. */
  isMetadataStale(key: string, writeToken: FenceToken): boolean;
  /** Returns the highest committed write token recorded for metadata `key`, if still tracked. */
  getMetadataCommittedToken(key: string): FenceToken | undefined;
  /**
   * Records `writeToken` as committed for metadata `key` (`notes.folders_snapshot`,
   * `notes.scratchpad.document`) AFTER the SQLite transaction commits.
   * Never downgrades an existing higher token.
   */
  recordMetadataCommitted(key: string, writeToken: FenceToken): void;
  /** Clears one tracked Note ID, or resets all per-ID, path-rewrite, metadata, and evicted floors when omitted. */
  clear(noteId?: string): void;
  /** Current number of tracked Note IDs. */
  size(): number;
  /** Current number of tracked metadata keys. */
  metadataSize(): number;
}

export interface FilterWriteEligibleNotesOptions<T> {
  readonly items: readonly T[];
  readonly writeToken: FenceToken;
  readonly fences: TombstoneFenceRegistry;
  readonly writeOrder: NotesWriteOrderTracker;
  readonly extractId: (item: T) => string;
}

export interface FilterWriteEligibleNotesResult<T> {
  readonly kept: readonly T[];
  readonly fencedDropped: readonly T[];
  readonly staleDropped: readonly T[];
}

function normalizeCap(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.floor(raw));
}

function normalizeKey(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Instantiates a fresh, per-store-instance bounded `NotesWriteOrderTracker`.
 */
export function createNotesWriteOrderTracker(
  options?: CreateNotesWriteOrderTrackerOptions,
): NotesWriteOrderTracker {
  const maxEntries = normalizeCap(options?.maxEntries, DEFAULT_NOTES_WRITE_ORDER_MAX_ENTRIES);
  const maxMetadataEntries = normalizeCap(
    options?.maxMetadataEntries,
    DEFAULT_NOTES_METADATA_WRITE_ORDER_MAX_ENTRIES,
  );
  const lastCommittedWriteTokenById = new Map<string, FenceToken>();
  const lastCommittedPathRewriteTokenById = new Map<string, FenceToken>();
  const lastCommittedMetadataTokenByKey = new Map<string, FenceToken>();
  /**
   * Highest committed token evicted from each bounded LRU map. Any pre-request
   * `writeToken < evictedFloorToken` stays rejected as stale even after its
   * specific ID/key is evicted, while same-token chunks (`===`) and newer writes
   * (`>`) remain eligible.
   */
  let evictedFloorToken = 0;
  let evictedPathRewriteFloorToken = 0;
  let evictedMetadataFloorToken = 0;

  function isStale(noteId: string, writeToken: FenceToken): boolean {
    const id = normalizeKey(noteId);
    if (!id) {
      return false;
    }
    const committed = lastCommittedWriteTokenById.get(id);
    if (committed !== undefined) {
      return writeToken < committed;
    }
    return evictedFloorToken > 0 && writeToken < evictedFloorToken;
  }

  function isPathRewriteStale(noteId: string, writeToken: FenceToken): boolean {
    const id = normalizeKey(noteId);
    if (!id) {
      return false;
    }
    const committed = lastCommittedPathRewriteTokenById.get(id);
    if (committed !== undefined) {
      return writeToken < committed;
    }
    return evictedPathRewriteFloorToken > 0 && writeToken < evictedPathRewriteFloorToken;
  }

  function isRowWriteStale(noteId: string, writeToken: FenceToken): boolean {
    return isStale(noteId, writeToken) || isPathRewriteStale(noteId, writeToken);
  }

  function getCommittedToken(noteId: string): FenceToken | undefined {
    const id = normalizeKey(noteId);
    return id ? lastCommittedWriteTokenById.get(id) : undefined;
  }

  function getPathRewriteCommittedToken(noteId: string): FenceToken | undefined {
    const id = normalizeKey(noteId);
    return id ? lastCommittedPathRewriteTokenById.get(id) : undefined;
  }

  function filterFresh<T>(
    items: readonly T[],
    writeToken: FenceToken,
    extractId: (item: T) => string,
  ): FilterFreshNotesResult<T> {
    const kept: T[] = [];
    const dropped: T[] = [];
    for (const item of items) {
      const id = normalizeKey(extractId(item));
      if (id && isRowWriteStale(id, writeToken)) {
        dropped.push(item);
      } else {
        kept.push(item);
      }
    }
    return { kept, dropped };
  }

  function recordCommitted(noteIds: readonly string[], writeToken: FenceToken): void {
    if (!Number.isFinite(writeToken) || writeToken <= 0) {
      return;
    }
    for (const rawId of noteIds) {
      const id = normalizeKey(rawId);
      if (!id) {
        continue;
      }
      const existing = lastCommittedWriteTokenById.get(id);
      const effectiveToken =
        existing !== undefined && existing > writeToken ? existing : writeToken;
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

  function recordPathRewriteCommitted(noteIds: readonly string[], writeToken: FenceToken): void {
    if (!Number.isFinite(writeToken) || writeToken <= 0) {
      return;
    }
    for (const rawId of noteIds) {
      const id = normalizeKey(rawId);
      if (!id) {
        continue;
      }
      const existing = lastCommittedPathRewriteTokenById.get(id);
      const effectiveToken =
        existing !== undefined && existing > writeToken ? existing : writeToken;
      lastCommittedPathRewriteTokenById.delete(id);
      lastCommittedPathRewriteTokenById.set(id, effectiveToken);
      while (lastCommittedPathRewriteTokenById.size > maxEntries) {
        const oldest = lastCommittedPathRewriteTokenById.entries().next();
        if (oldest.done) {
          break;
        }
        const [oldestKey, oldestToken] = oldest.value;
        lastCommittedPathRewriteTokenById.delete(oldestKey);
        if (oldestToken > evictedPathRewriteFloorToken) {
          evictedPathRewriteFloorToken = oldestToken;
        }
      }
    }
  }

  function isMetadataStale(key: string, writeToken: FenceToken): boolean {
    const cleanKey = normalizeKey(key);
    if (!cleanKey) {
      return false;
    }
    const committed = lastCommittedMetadataTokenByKey.get(cleanKey);
    if (committed !== undefined) {
      return writeToken < committed;
    }
    return evictedMetadataFloorToken > 0 && writeToken < evictedMetadataFloorToken;
  }

  function getMetadataCommittedToken(key: string): FenceToken | undefined {
    const cleanKey = normalizeKey(key);
    return cleanKey ? lastCommittedMetadataTokenByKey.get(cleanKey) : undefined;
  }

  function recordMetadataCommitted(key: string, writeToken: FenceToken): void {
    const cleanKey = normalizeKey(key);
    if (!cleanKey || !Number.isFinite(writeToken) || writeToken <= 0) {
      return;
    }
    const existing = lastCommittedMetadataTokenByKey.get(cleanKey);
    const effectiveToken = existing !== undefined && existing > writeToken ? existing : writeToken;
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

  function clear(noteId?: string): void {
    if (noteId === undefined) {
      lastCommittedWriteTokenById.clear();
      lastCommittedPathRewriteTokenById.clear();
      lastCommittedMetadataTokenByKey.clear();
      evictedFloorToken = 0;
      evictedPathRewriteFloorToken = 0;
      evictedMetadataFloorToken = 0;
      return;
    }
    const id = normalizeKey(noteId);
    if (id) {
      lastCommittedWriteTokenById.delete(id);
      lastCommittedPathRewriteTokenById.delete(id);
    }
  }

  return {
    isStale,
    isPathRewriteStale,
    isRowWriteStale,
    getCommittedToken,
    getPathRewriteCommittedToken,
    filterFresh,
    recordCommitted,
    recordPathRewriteCommitted,
    isMetadataStale,
    getMetadataCommittedToken,
    recordMetadataCommitted,
    clear,
    size: () => lastCommittedWriteTokenById.size,
    metadataSize: () => lastCommittedMetadataTokenByKey.size,
  };
}

/**
 * Pure read-only guard filtering a batch of Notes against both `'notes'`
 * tombstone fences and per-ID write-order/path-rewrite epochs inside a write
 * transaction.
 */
export function filterWriteEligibleNotes<T>(
  options: FilterWriteEligibleNotesOptions<T>,
): FilterWriteEligibleNotesResult<T> {
  const { items, writeToken, fences, writeOrder, extractId } = options;
  const kept: T[] = [];
  const fencedDropped: T[] = [];
  const staleDropped: T[] = [];

  for (const item of items) {
    const id = normalizeKey(extractId(item));
    if (!id) {
      continue;
    }
    if (fences.isIdFenced('notes', id, writeToken)) {
      fencedDropped.push(item);
      continue;
    }
    if (writeOrder.isRowWriteStale(id, writeToken)) {
      staleDropped.push(item);
      continue;
    }
    kept.push(item);
  }

  return { kept, fencedDropped, staleDropped };
}
