import { driveItemExtension, type DriveItem, type DriveTag } from '../../drive';
import type { CacheStore } from '../../storage/cache-db';
import type { SqliteQueryExecutor, SqliteTransaction } from '../../storage/types';
import {
  deleteCacheValueTx,
  readCacheValueEnvelope,
  readCacheValueEnvelopeTx,
  writeCacheValueEnvelopeTx,
  type ReadCacheValueEnvelopeOptions,
} from '../core/cache-values';
import type { StoreCoreBundle } from '../core/index';
import { evictDriveAndNoteSubtreeInTx } from '../core/reconcile-coordinator';
import type { StoreWriteOutcome } from '../core/types';
import type { StoreWriteQueueOperationOptions } from '../core/write-queue';

export const DRIVE_CACHED_TREE_META_KEY = 'drive:cached:tree:meta';
export const DRIVE_CACHED_TAGS_KEY = 'drive:cached:tags';
export const DRIVE_BFS_CHECKPOINT_KEY = 'drive:cached:bfs:checkpoint';
export const DRIVE_FOLDER_TREE_DIRTY_KEY = 'drive:cached:folder-tree-dirty';
export const DRIVE_DEFAULT_WRITE_LANE = 'drive:items';

export function driveCachedViewKey(view: 'recent' | 'starred', showHidden: boolean): string {
  return `drive:cached:view:${view}:${showHidden ? 'hidden' : 'visible'}`;
}

export function driveCachedFolderLayoutKey(folderId: string): string {
  return `drive:cached:folder-layout:${folderId}`;
}

export function driveCachedFolderListedKey(folderId: string | null): string {
  return `drive:cached:folder-listed:${folderId?.trim() || 'root'}`;
}

export function driveCachedFoldersOnlyListedKey(folderId: string | null): string {
  return `drive:cached:folders-listed:${folderId?.trim() || 'root'}`;
}

export interface CachedDriveTreeMeta {
  readonly complete: boolean;
  readonly strategy: 'recursive' | 'bfs';
  readonly syncedAt: string;
  readonly itemCount: number;
}

export interface CachedDriveViewListingSnapshot {
  readonly items: DriveItem[];
  readonly hasMore: boolean;
}

export interface DriveBfsCheckpoint {
  readonly remainingQueue: readonly (string | null)[];
  readonly visited: readonly string[];
  readonly observedIds: readonly string[];
  readonly page1Seq: string | null;
  readonly startedAtIso: string;
}

export interface DriveFolderTreeDirtyMarker {
  readonly dirty: true;
  readonly markedAt: string;
  readonly markerId?: string;
}

export interface UpsertDriveTxOptions {
  readonly now?: string;
  readonly syncGeneration?: string;
}

export interface DriveBulkTreeReconcileOptions {
  readonly onlyAtOrBeforeCachedAt?: string;
}

export interface DriveBulkTreeReconcileResult {
  readonly deletedCount: number;
  readonly deletedIds: readonly string[];
}

export interface PruneDriveViewSnapshotsOptions {
  readonly deletedIds: readonly string[];
  readonly deletedFolderPaths?: readonly string[];
  readonly now?: string;
}

export interface DriveSubtreeEvictionOptions {
  readonly now?: string;
  /** Defaults to `true`. */
  readonly pruneSnapshots?: boolean;
}

export interface DriveSubtreeEvictionResult {
  readonly bulkDeleted: number;
  readonly searchDeleted: number;
  readonly notesDeleted: number;
  readonly recentItemsRemoved: number;
  readonly snapshotsUpdated: number;
  readonly affectedDriveIds: readonly string[];
  readonly affectedNoteIds: readonly string[];
  readonly deletedFolderPaths: readonly string[];
}

// -----------------------------------------------------------------------------
// Shared pure normalization helpers
// -----------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseDriveTimestampMs(raw: string | null | undefined): number {
  if (!raw) {
    return 0;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function dedupeDriveIds(
  values: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeDriveTag(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim().replace(/^#+/, '').trim().toLowerCase();
}

export function normalizeDriveTags(
  tags: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const norm = normalizeDriveTag(raw);
    if (!norm || seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function normalizeDrivePath(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim().replace(/\/+$/u, '') : '';
}

let driveSyncGenerationCounter = 0;

function nextDriveSyncGeneration(nowIso: string): string {
  driveSyncGenerationCounter += 1;
  return `${nowIso}#${driveSyncGenerationCounter}`;
}

let driveFolderTreeDirtyCounter = 0;

function nextDriveFolderTreeDirtyId(nowIso: string): string {
  driveFolderTreeDirtyCounter += 1;
  return `${nowIso}#${driveFolderTreeDirtyCounter}`;
}

// -----------------------------------------------------------------------------
// Backward-compatible `cache_values` decoders & readers
// -----------------------------------------------------------------------------

function isCachedDriveTreeMeta(value: unknown): value is CachedDriveTreeMeta {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    typeof value.complete === 'boolean' &&
    (value.strategy === 'recursive' || value.strategy === 'bfs') &&
    typeof value.syncedAt === 'string' &&
    typeof value.itemCount === 'number' &&
    Number.isFinite(value.itemCount)
  );
}

const TREE_META_READ_OPTIONS: ReadCacheValueEnvelopeOptions<CachedDriveTreeMeta> = {
  validate: isCachedDriveTreeMeta,
};

function isDriveViewSnapshotValue(value: unknown): value is CachedDriveViewListingSnapshot {
  if (!isPlainRecord(value)) {
    return false;
  }
  return Array.isArray(value.items);
}

function normalizeViewSnapshot(
  raw: CachedDriveViewListingSnapshot,
): CachedDriveViewListingSnapshot {
  return {
    items: [...raw.items],
    hasMore: Boolean(raw.hasMore),
  };
}

const VIEW_SNAPSHOT_READ_OPTIONS: ReadCacheValueEnvelopeOptions<CachedDriveViewListingSnapshot> = {
  validate: isDriveViewSnapshotValue,
  fromLegacy: (raw) => {
    if (Array.isArray(raw)) {
      return { value: { items: [...(raw as DriveItem[])], hasMore: false } };
    }
    if (isPlainRecord(raw) && Array.isArray(raw.items)) {
      return {
        value: {
          items: [...(raw.items as DriveItem[])],
          hasMore: Boolean(raw.hasMore),
        },
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    return undefined;
  },
};

function isDriveTagArray(value: unknown): value is DriveTag[] {
  return Array.isArray(value);
}

const TAGS_READ_OPTIONS: ReadCacheValueEnvelopeOptions<DriveTag[]> = {
  validate: isDriveTagArray,
  fromLegacy: (raw) => {
    if (isPlainRecord(raw) && Array.isArray(raw.items)) {
      return {
        value: [...(raw.items as DriveTag[])],
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    if (
      isPlainRecord(raw) &&
      'data' in raw &&
      isPlainRecord(raw.data) &&
      Array.isArray(raw.data.items)
    ) {
      return {
        value: [...(raw.data.items as DriveTag[])],
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    return undefined;
  },
};

type CachedFolderLayoutValue = 'list' | 'grid';

function isCachedFolderLayoutValue(value: unknown): value is CachedFolderLayoutValue {
  return value === 'list' || value === 'grid';
}

const FOLDER_LAYOUT_READ_OPTIONS: ReadCacheValueEnvelopeOptions<CachedFolderLayoutValue> = {
  validate: isCachedFolderLayoutValue,
  fromLegacy: (raw) => {
    if (isPlainRecord(raw) && isCachedFolderLayoutValue(raw.layout)) {
      return {
        value: raw.layout,
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    if (
      isPlainRecord(raw) &&
      'data' in raw &&
      isPlainRecord(raw.data) &&
      isCachedFolderLayoutValue(raw.data.layout)
    ) {
      return {
        value: raw.data.layout,
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    return undefined;
  },
};

interface FolderListedValue {
  readonly listedAt: string;
}

function isFolderListedValue(value: unknown): value is FolderListedValue {
  return isPlainRecord(value) && typeof value.listedAt === 'string';
}

const FOLDER_LISTED_READ_OPTIONS: ReadCacheValueEnvelopeOptions<FolderListedValue> = {
  validate: isFolderListedValue,
};

function isDriveBfsCheckpoint(value: unknown): value is DriveBfsCheckpoint {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    Array.isArray(value.remainingQueue) &&
    Array.isArray(value.visited) &&
    Array.isArray(value.observedIds) &&
    (value.page1Seq === null || typeof value.page1Seq === 'string') &&
    typeof value.startedAtIso === 'string'
  );
}

const BFS_CHECKPOINT_READ_OPTIONS: ReadCacheValueEnvelopeOptions<DriveBfsCheckpoint> = {
  validate: isDriveBfsCheckpoint,
};

function isFolderTreeDirtyMarker(value: unknown): value is DriveFolderTreeDirtyMarker {
  return isPlainRecord(value) && value.dirty === true && typeof value.markedAt === 'string';
}

const FOLDER_TREE_DIRTY_READ_OPTIONS: ReadCacheValueEnvelopeOptions<DriveFolderTreeDirtyMarker> = {
  validate: isFolderTreeDirtyMarker,
};

export async function readCachedDriveTreeMetaTx(
  db: SqliteQueryExecutor,
): Promise<CachedDriveTreeMeta | null> {
  const envelope = await readCacheValueEnvelopeTx(
    db,
    DRIVE_CACHED_TREE_META_KEY,
    TREE_META_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function readCachedDriveTreeMeta(
  cache: CacheStore,
): Promise<CachedDriveTreeMeta | null> {
  const envelope = await readCacheValueEnvelope(
    cache,
    DRIVE_CACHED_TREE_META_KEY,
    TREE_META_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

/** Reads one exact Recent/Starred `cache_values` key without `showHidden` fallback. */
export async function readCachedDriveViewSnapshotDirectTx(
  db: SqliteQueryExecutor,
  view: 'recent' | 'starred',
  showHidden: boolean,
): Promise<CachedDriveViewListingSnapshot | null> {
  const envelope = await readCacheValueEnvelopeTx(
    db,
    driveCachedViewKey(view, showHidden),
    VIEW_SNAPSHOT_READ_OPTIONS,
  );
  return envelope ? normalizeViewSnapshot(envelope.value) : null;
}

export async function readCachedDriveViewSnapshotTx(
  db: SqliteQueryExecutor,
  view: 'recent' | 'starred',
  showHidden: boolean,
): Promise<CachedDriveViewListingSnapshot | null> {
  const exact = await readCachedDriveViewSnapshotDirectTx(db, view, showHidden);
  if (exact !== null) {
    return exact;
  }
  if (!showHidden) {
    const withHidden = await readCachedDriveViewSnapshotDirectTx(db, view, true);
    if (withHidden !== null) {
      return {
        items: withHidden.items.filter((item) => !item.hidden),
        hasMore: withHidden.hasMore,
      };
    }
  }
  return null;
}

export async function readCachedDriveViewSnapshot(
  cache: CacheStore,
  view: 'recent' | 'starred',
  showHidden: boolean,
): Promise<CachedDriveViewListingSnapshot | null> {
  const exactEnvelope = await readCacheValueEnvelope(
    cache,
    driveCachedViewKey(view, showHidden),
    VIEW_SNAPSHOT_READ_OPTIONS,
  );
  if (exactEnvelope !== null) {
    return normalizeViewSnapshot(exactEnvelope.value);
  }
  if (!showHidden) {
    const withHiddenEnvelope = await readCacheValueEnvelope(
      cache,
      driveCachedViewKey(view, true),
      VIEW_SNAPSHOT_READ_OPTIONS,
    );
    if (withHiddenEnvelope !== null) {
      const normalized = normalizeViewSnapshot(withHiddenEnvelope.value);
      return {
        items: normalized.items.filter((item) => !item.hidden),
        hasMore: normalized.hasMore,
      };
    }
  }
  return null;
}

export async function readCachedDriveTagsTx(db: SqliteQueryExecutor): Promise<DriveTag[] | null> {
  const envelope = await readCacheValueEnvelopeTx(db, DRIVE_CACHED_TAGS_KEY, TAGS_READ_OPTIONS);
  return envelope ? [...envelope.value] : null;
}

export async function readCachedDriveTags(cache: CacheStore): Promise<DriveTag[] | null> {
  const envelope = await readCacheValueEnvelope(cache, DRIVE_CACHED_TAGS_KEY, TAGS_READ_OPTIONS);
  return envelope ? [...envelope.value] : null;
}

export async function readCachedDriveFolderLayoutTx(
  db: SqliteQueryExecutor,
  folderId: string,
): Promise<'list' | 'grid' | undefined> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return undefined;
  }
  const envelope = await readCacheValueEnvelopeTx(
    db,
    driveCachedFolderLayoutKey(trimmed),
    FOLDER_LAYOUT_READ_OPTIONS,
  );
  return envelope ? envelope.value : undefined;
}

export async function readCachedDriveFolderLayout(
  cache: CacheStore,
  folderId: string,
): Promise<'list' | 'grid' | undefined> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return undefined;
  }
  const envelope = await readCacheValueEnvelope(
    cache,
    driveCachedFolderLayoutKey(trimmed),
    FOLDER_LAYOUT_READ_OPTIONS,
  );
  return envelope ? envelope.value : undefined;
}

export async function isCachedDriveFolderListedTx(
  db: SqliteQueryExecutor,
  folderId: string | null,
): Promise<boolean> {
  const envelope = await readCacheValueEnvelopeTx(
    db,
    driveCachedFolderListedKey(folderId),
    FOLDER_LISTED_READ_OPTIONS,
  );
  return envelope !== null;
}

export async function isCachedDriveFolderListed(
  cache: CacheStore,
  folderId: string | null,
): Promise<boolean> {
  const envelope = await readCacheValueEnvelope(
    cache,
    driveCachedFolderListedKey(folderId),
    FOLDER_LISTED_READ_OPTIONS,
  );
  return envelope !== null;
}

export async function isCachedDriveFoldersOnlyListedTx(
  db: SqliteQueryExecutor,
  folderId: string | null,
): Promise<boolean> {
  const envelope = await readCacheValueEnvelopeTx(
    db,
    driveCachedFoldersOnlyListedKey(folderId),
    FOLDER_LISTED_READ_OPTIONS,
  );
  return envelope !== null;
}

export async function isCachedDriveFoldersOnlyListed(
  cache: CacheStore,
  folderId: string | null,
): Promise<boolean> {
  const envelope = await readCacheValueEnvelope(
    cache,
    driveCachedFoldersOnlyListedKey(folderId),
    FOLDER_LISTED_READ_OPTIONS,
  );
  return envelope !== null;
}

export async function readDriveBfsCheckpointTx(
  db: SqliteQueryExecutor,
): Promise<DriveBfsCheckpoint | null> {
  const envelope = await readCacheValueEnvelopeTx(
    db,
    DRIVE_BFS_CHECKPOINT_KEY,
    BFS_CHECKPOINT_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function readDriveBfsCheckpoint(
  cache: CacheStore,
): Promise<DriveBfsCheckpoint | null> {
  const envelope = await readCacheValueEnvelope(
    cache,
    DRIVE_BFS_CHECKPOINT_KEY,
    BFS_CHECKPOINT_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function readDriveFolderTreeDirtyMarkerTx(
  db: SqliteQueryExecutor,
): Promise<DriveFolderTreeDirtyMarker | null> {
  const envelope = await readCacheValueEnvelopeTx(
    db,
    DRIVE_FOLDER_TREE_DIRTY_KEY,
    FOLDER_TREE_DIRTY_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function readDriveFolderTreeDirtyMarker(
  cache: CacheStore,
): Promise<DriveFolderTreeDirtyMarker | null> {
  const envelope = await readCacheValueEnvelope(
    cache,
    DRIVE_FOLDER_TREE_DIRTY_KEY,
    FOLDER_TREE_DIRTY_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function isDriveFolderTreeDirtyTx(db: SqliteQueryExecutor): Promise<boolean> {
  return (await readDriveFolderTreeDirtyMarkerTx(db)) !== null;
}

export async function isDriveFolderTreeDirty(cache: CacheStore): Promise<boolean> {
  return (await readDriveFolderTreeDirtyMarker(cache)) !== null;
}

// -----------------------------------------------------------------------------
// Inline-`tx` `cache_values` writers
// -----------------------------------------------------------------------------

export async function writeCachedDriveTreeMetaTx(
  tx: SqliteTransaction,
  meta: CachedDriveTreeMeta,
  now?: string,
): Promise<void> {
  await writeCacheValueEnvelopeTx(tx, DRIVE_CACHED_TREE_META_KEY, meta, { now });
}

export async function clearCachedDriveTreeCompleteTx(
  tx: SqliteTransaction,
  now?: string,
): Promise<void> {
  const existing = await readCachedDriveTreeMetaTx(tx);
  if (!existing || !existing.complete) {
    return;
  }
  await writeCacheValueEnvelopeTx(
    tx,
    DRIVE_CACHED_TREE_META_KEY,
    { ...existing, complete: false },
    { now },
  );
}

export async function writeCachedDriveViewSnapshotTx(
  tx: SqliteTransaction,
  view: 'recent' | 'starred',
  showHidden: boolean,
  snapshot: CachedDriveViewListingSnapshot,
  now?: string,
): Promise<void> {
  await writeCacheValueEnvelopeTx(
    tx,
    driveCachedViewKey(view, showHidden),
    {
      items: [...snapshot.items],
      hasMore: Boolean(snapshot.hasMore),
    },
    { now },
  );
}

export async function writeCachedDriveTagsTx(
  tx: SqliteTransaction,
  tags: readonly DriveTag[],
  now?: string,
): Promise<void> {
  await writeCacheValueEnvelopeTx(tx, DRIVE_CACHED_TAGS_KEY, [...tags], { now });
}

export async function writeCachedDriveFolderLayoutTx(
  tx: SqliteTransaction,
  folderId: string,
  layout: 'list' | 'grid',
  now?: string,
): Promise<void> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return;
  }
  await writeCacheValueEnvelopeTx(tx, driveCachedFolderLayoutKey(trimmed), { layout }, { now });
}

export async function deleteCachedDriveFolderLayoutTx(
  tx: SqliteTransaction,
  folderId: string,
): Promise<void> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return;
  }
  await deleteCacheValueTx(tx, driveCachedFolderLayoutKey(trimmed));
}

export async function markCachedDriveFolderListedTx(
  tx: SqliteTransaction,
  folderId: string | null,
  now?: string,
): Promise<void> {
  const timestamp = now ?? new Date().toISOString();
  await writeCacheValueEnvelopeTx(
    tx,
    driveCachedFolderListedKey(folderId),
    { listedAt: timestamp },
    { now: timestamp },
  );
}

export async function clearCachedDriveFolderListedTx(
  tx: SqliteTransaction,
  folderId: string | null,
): Promise<void> {
  await deleteCacheValueTx(tx, driveCachedFolderListedKey(folderId));
}

export async function markCachedDriveFoldersOnlyListedTx(
  tx: SqliteTransaction,
  folderId: string | null,
  now?: string,
): Promise<void> {
  const timestamp = now ?? new Date().toISOString();
  await writeCacheValueEnvelopeTx(
    tx,
    driveCachedFoldersOnlyListedKey(folderId),
    { listedAt: timestamp },
    { now: timestamp },
  );
}

export async function clearCachedDriveFoldersOnlyListedTx(
  tx: SqliteTransaction,
  folderId: string | null,
): Promise<void> {
  await deleteCacheValueTx(tx, driveCachedFoldersOnlyListedKey(folderId));
}

export async function writeDriveBfsCheckpointTx(
  tx: SqliteTransaction,
  checkpoint: DriveBfsCheckpoint,
  now?: string,
): Promise<void> {
  await writeCacheValueEnvelopeTx(tx, DRIVE_BFS_CHECKPOINT_KEY, checkpoint, { now });
}

export async function deleteDriveBfsCheckpointTx(tx: SqliteTransaction): Promise<void> {
  await deleteCacheValueTx(tx, DRIVE_BFS_CHECKPOINT_KEY);
}

export async function markDriveFolderTreeDirtyTx(
  tx: SqliteTransaction,
  now?: string,
): Promise<void> {
  const timestamp = now ?? new Date().toISOString();
  const marker: DriveFolderTreeDirtyMarker = {
    dirty: true,
    markedAt: timestamp,
    markerId: nextDriveFolderTreeDirtyId(timestamp),
  };
  await writeCacheValueEnvelopeTx(tx, DRIVE_FOLDER_TREE_DIRTY_KEY, marker, { now: timestamp });
}

export async function clearDriveFolderTreeDirtyTx(tx: SqliteTransaction): Promise<void> {
  await deleteCacheValueTx(tx, DRIVE_FOLDER_TREE_DIRTY_KEY);
}

// -----------------------------------------------------------------------------
// Inline-`tx` SQLite primitives (`drive_cached_items` & `drive_search_items`)
// Run inline SQL inside the active transaction (never re-enter `serializeCacheFtsWrite`).
// -----------------------------------------------------------------------------

export async function upsertDriveBulkItemsTx(
  tx: SqliteTransaction,
  items: readonly DriveItem[],
  options?: UpsertDriveTxOptions,
): Promise<number> {
  if (items.length === 0) {
    return 0;
  }
  const cachedAt = options?.now ?? new Date().toISOString();
  const syncGeneration = options?.syncGeneration ?? nextDriveSyncGeneration(cachedAt);
  let count = 0;

  for (const item of items) {
    const itemId = item.id.trim();
    if (!itemId) {
      continue;
    }
    const parentId = (item.parent_id ?? '').trim();
    const kind = item.kind === 'folder' ? 'folder' : 'file';
    const name = item.name.trim();
    const modifiedAt = (item.modified_at ?? '').trim();
    const modifiedMs = parseDriveTimestampMs(modifiedAt);
    const sizeBytes =
      typeof item.size_bytes === 'number' && Number.isFinite(item.size_bytes)
        ? Math.max(0, Math.floor(item.size_bytes))
        : 0;
    const writeEtag = item.write_etag?.trim() || null;

    await tx.run(
      `INSERT INTO drive_cached_items (
        item_id,
        parent_id,
        kind,
        name,
        name_lower,
        path,
        mime_type,
        size_bytes,
        starred,
        hidden,
        modified_at,
        modified_ms,
        etag,
        write_etag,
        sync_generation,
        item_json,
        cached_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET
        parent_id = excluded.parent_id,
        kind = excluded.kind,
        name = excluded.name,
        name_lower = excluded.name_lower,
        path = excluded.path,
        mime_type = excluded.mime_type,
        size_bytes = excluded.size_bytes,
        starred = excluded.starred,
        hidden = excluded.hidden,
        modified_at = excluded.modified_at,
        modified_ms = excluded.modified_ms,
        etag = excluded.etag,
        write_etag = excluded.write_etag,
        sync_generation = excluded.sync_generation,
        item_json = excluded.item_json,
        cached_at = excluded.cached_at`,
      [
        itemId,
        parentId,
        kind,
        name,
        name.toLowerCase(),
        item.path.trim(),
        (item.mime_type ?? '').trim().toLowerCase(),
        sizeBytes,
        item.starred ? 1 : 0,
        item.hidden ? 1 : 0,
        modifiedAt,
        modifiedMs,
        writeEtag,
        writeEtag,
        syncGeneration,
        JSON.stringify(item),
        cachedAt,
      ],
    );
    count += 1;
  }

  return count;
}

export async function upsertDriveSearchItemsTx(
  tx: SqliteTransaction,
  items: readonly DriveItem[],
  options?: Pick<UpsertDriveTxOptions, 'now'>,
): Promise<number> {
  if (items.length === 0) {
    return 0;
  }
  const indexedAt = options?.now ?? new Date().toISOString();
  let count = 0;

  for (const item of items) {
    const itemId = item.id.trim();
    if (!itemId) {
      continue;
    }
    const kind = item.kind === 'folder' ? 'folder' : 'file';
    const name = item.name.trim();
    const itemPath = item.path.trim();
    const extension = driveItemExtension({ kind, name });
    const mergedTags = normalizeDriveTags([
      ...(item.tags ?? []),
      ...(item.explicit_tags ?? []),
      ...(item.content_tags ?? []),
    ]);
    const tagsText = mergedTags.join('\n');
    const modifiedAt = (item.modified_at ?? '').trim();
    const modifiedMs = parseDriveTimestampMs(modifiedAt);
    const sizeBytes =
      typeof item.size_bytes === 'number' && Number.isFinite(item.size_bytes)
        ? Math.max(0, Math.floor(item.size_bytes))
        : 0;
    const etag = item.write_etag?.trim() || null;

    await tx.run(
      `INSERT INTO drive_search_items (
        item_id,
        parent_id,
        kind,
        name,
        path,
        extension,
        media_type,
        size_bytes,
        starred,
        hidden,
        tags_json,
        tags_text,
        modified_at,
        modified_ms,
        etag,
        indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET
        parent_id = excluded.parent_id,
        kind = excluded.kind,
        name = excluded.name,
        path = excluded.path,
        extension = excluded.extension,
        media_type = excluded.media_type,
        size_bytes = excluded.size_bytes,
        starred = excluded.starred,
        hidden = excluded.hidden,
        tags_json = excluded.tags_json,
        tags_text = excluded.tags_text,
        modified_at = excluded.modified_at,
        modified_ms = excluded.modified_ms,
        etag = excluded.etag,
        indexed_at = excluded.indexed_at`,
      [
        itemId,
        item.parent_id?.trim() || null,
        kind,
        name,
        itemPath,
        extension,
        (item.mime_type ?? '').trim(),
        sizeBytes,
        item.starred ? 1 : 0,
        item.hidden ? 1 : 0,
        JSON.stringify(mergedTags),
        tagsText,
        modifiedAt,
        modifiedMs,
        etag,
        indexedAt,
      ],
    );
    count += 1;
  }

  return count;
}

/**
 * Atomically upserts Drive items into both `drive_cached_items` and
 * `drive_search_items` (triggering FTS5 index maintenance) inside one
 * `useFtsLane: true` transaction.
 */
export async function upsertDriveBulkAndSearchItemsTx(
  tx: SqliteTransaction,
  items: readonly DriveItem[],
  options?: UpsertDriveTxOptions,
): Promise<number> {
  if (items.length === 0) {
    return 0;
  }
  const now = options?.now ?? new Date().toISOString();
  const count = await upsertDriveBulkItemsTx(tx, items, {
    now,
    syncGeneration: options?.syncGeneration,
  });
  await upsertDriveSearchItemsTx(tx, items, { now });
  return count;
}

export async function deleteDriveBulkItemsTx(
  tx: SqliteTransaction,
  itemIds: readonly string[],
): Promise<number> {
  const ids = dedupeDriveIds(itemIds);
  if (ids.length === 0) {
    return 0;
  }
  const res = await tx.run(
    `DELETE FROM drive_cached_items
     WHERE item_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(ids)],
  );
  return res.changes;
}

export async function deleteDriveSearchItemsTx(
  tx: SqliteTransaction,
  itemIds: readonly string[],
): Promise<number> {
  const ids = dedupeDriveIds(itemIds);
  if (ids.length === 0) {
    return 0;
  }
  const res = await tx.run(
    `DELETE FROM drive_search_items
     WHERE item_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(ids)],
  );
  return res.changes;
}

/**
 * Sweeps stale `drive_cached_items` rows absent from `observedItemIds` after a
 * verified full-tree sync, preserving any rows written after
 * `onlyAtOrBeforeCachedAt`.
 */
export async function reconcileDriveBulkTreeTx(
  tx: SqliteTransaction,
  observedItemIds: readonly string[],
  options?: DriveBulkTreeReconcileOptions,
): Promise<DriveBulkTreeReconcileResult> {
  const keepSet = new Set(dedupeDriveIds(observedItemIds));
  const cutoffIso = options?.onlyAtOrBeforeCachedAt?.trim() || null;

  const existingRows = cutoffIso
    ? await tx.getAll<{ readonly item_id: string }>(
        'SELECT item_id FROM drive_cached_items WHERE cached_at <= ?',
        [cutoffIso],
      )
    : await tx.getAll<{ readonly item_id: string }>('SELECT item_id FROM drive_cached_items');

  const toDelete: string[] = [];
  for (const row of existingRows) {
    if (!keepSet.has(row.item_id)) {
      toDelete.push(row.item_id);
    }
  }
  if (toDelete.length === 0) {
    return { deletedCount: 0, deletedIds: [] };
  }
  const deletedCount = await deleteDriveBulkItemsTx(tx, toDelete);
  const folderListedKeys = toDelete.flatMap((id) => [
    driveCachedFolderListedKey(id),
    driveCachedFoldersOnlyListedKey(id),
  ]);
  await tx.run(
    `DELETE FROM cache_values
     WHERE key IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(folderListedKeys)],
  );
  return { deletedCount, deletedIds: toDelete };
}

/**
 * Prunes deleted IDs, `parent_id` children, and ancestry-verified deleted
 * folder path-prefix descendants across `recent`/`starred` × `visible`/`hidden`
 * snapshots inside an existing transaction.
 *
 * Items that are STILL present in `drive_cached_items` or `drive_search_items`
 * (for example items moved out of a deleted folder that survived ancestry
 * verification) are never pruned by stale snapshot `parent_id` or `path`.
 */
export async function pruneCachedDriveViewSnapshotsTx(
  tx: SqliteTransaction,
  options: PruneDriveViewSnapshotsOptions,
): Promise<number> {
  const deletedIds = dedupeDriveIds(options.deletedIds);
  const normalizedPrefixes = dedupeDriveIds(
    (options.deletedFolderPaths ?? []).map((p) => {
      const norm = normalizeDrivePath(p);
      return norm ? `${norm}/` : '';
    }),
  );

  if (deletedIds.length === 0 && normalizedPrefixes.length === 0) {
    return 0;
  }

  const deletedIdSet = new Set(deletedIds);
  const snapshots: {
    readonly view: 'recent' | 'starred';
    readonly showHidden: boolean;
    readonly snapshot: CachedDriveViewListingSnapshot;
  }[] = [];
  const candidateIds = new Set<string>();

  for (const view of ['recent', 'starred'] as const) {
    for (const showHidden of [false, true] as const) {
      const snapshot = await readCachedDriveViewSnapshotDirectTx(tx, view, showHidden);
      if (!snapshot || snapshot.items.length === 0) {
        continue;
      }
      snapshots.push({ view, showHidden, snapshot });
      for (const item of snapshot.items) {
        if (item.id && !deletedIdSet.has(item.id)) {
          candidateIds.add(item.id);
        }
      }
    }
  }

  if (snapshots.length === 0) {
    return 0;
  }

  const stillAliveIds = new Set<string>();
  if (candidateIds.size > 0) {
    const candidateJson = JSON.stringify([...candidateIds]);
    const aliveRows = await tx.getAll<{ readonly item_id: string }>(
      `SELECT item_id FROM drive_cached_items WHERE item_id IN (SELECT value FROM json_each(?))
       UNION
       SELECT item_id FROM drive_search_items WHERE item_id IN (SELECT value FROM json_each(?))`,
      [candidateJson, candidateJson],
    );
    for (const row of aliveRows) {
      stillAliveIds.add(row.item_id);
    }
  }

  let updatedCount = 0;
  const now = options.now ?? new Date().toISOString();

  for (const entry of snapshots) {
    const pruned = entry.snapshot.items.filter((item) => {
      if (deletedIdSet.has(item.id)) {
        return false;
      }
      // Survived ancestry-verified eviction in bulk/search — never drop via stale snapshot fields.
      if (stillAliveIds.has(item.id)) {
        return true;
      }
      if (item.parent_id && deletedIdSet.has(item.parent_id)) {
        return false;
      }
      const itemPath = typeof item.path === 'string' ? item.path.trim() : '';
      if (itemPath && normalizedPrefixes.some((prefix) => itemPath.startsWith(prefix))) {
        return false;
      }
      return true;
    });

    if (pruned.length !== entry.snapshot.items.length) {
      await writeCachedDriveViewSnapshotTx(
        tx,
        entry.view,
        entry.showHidden,
        { items: pruned, hasMore: entry.snapshot.hasMore },
        now,
      );
      updatedCount += 1;
    }
  }

  return updatedCount;
}

/**
 * Atomically evicts one or more Drive IDs and their ancestry-verified subtrees
 * across `recent_opened_items`, `drive_search_items`, `notes_offline_text`,
 * `drive_cached_items`, `drive:cached:folder-listed:*`, and Recent/Starred
 * `cache_values` snapshots within one `useFtsLane: true` transaction.
 */
export async function evictDriveSubtreeInTx(
  tx: SqliteTransaction,
  seedIds: readonly string[],
  options?: DriveSubtreeEvictionOptions,
): Promise<DriveSubtreeEvictionResult> {
  const normalizedSeeds = dedupeDriveIds(seedIds);
  if (normalizedSeeds.length === 0) {
    return {
      bulkDeleted: 0,
      searchDeleted: 0,
      notesDeleted: 0,
      recentItemsRemoved: 0,
      snapshotsUpdated: 0,
      affectedDriveIds: [],
      affectedNoteIds: [],
      deletedFolderPaths: [],
    };
  }

  let searchDeleted = 0;
  let notesDeleted = 0;
  let recentItemsRemoved = 0;
  const affectedDriveSet = new Set<string>();
  const affectedNoteSet = new Set<string>();
  const deletedFolderPathSet = new Set<string>();

  for (const id of normalizedSeeds) {
    const evicted = await evictDriveAndNoteSubtreeInTx(tx, id);
    searchDeleted += evicted.driveEvicted;
    notesDeleted += evicted.notesEvicted;
    recentItemsRemoved += evicted.recentItemsRemoved;
    for (const driveId of evicted.affectedDriveIds) {
      affectedDriveSet.add(driveId);
    }
    for (const noteId of evicted.affectedNoteIds) {
      affectedNoteSet.add(noteId);
    }
    if (evicted.folderPath) {
      deletedFolderPathSet.add(evicted.folderPath);
    }
  }

  const affectedDriveIds = [...affectedDriveSet];
  const affectedNoteIds = [...affectedNoteSet];
  const deletedFolderPaths = [...deletedFolderPathSet];

  const bulkDeleted = await deleteDriveBulkItemsTx(tx, affectedDriveIds);

  if (affectedDriveIds.length > 0) {
    const folderListedKeys = affectedDriveIds.flatMap((id) => [
      driveCachedFolderListedKey(id),
      driveCachedFoldersOnlyListedKey(id),
    ]);
    await tx.run(
      `DELETE FROM cache_values
       WHERE key IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(folderListedKeys)],
    );
  }

  const snapshotsUpdated =
    options?.pruneSnapshots === false
      ? 0
      : await pruneCachedDriveViewSnapshotsTx(tx, {
          deletedIds: affectedDriveIds,
          deletedFolderPaths,
          now: options?.now,
        });

  return {
    bulkDeleted,
    searchDeleted,
    notesDeleted,
    recentItemsRemoved,
    snapshotsUpdated,
    affectedDriveIds,
    affectedNoteIds,
    deletedFolderPaths,
  };
}

/**
 * Executes a Drive SQLite transaction on the shared `StoreWriteQueue` with
 * `useFtsLane: true` so bulk, FTS5, and `cache_values` writes interoperate
 * safely with legacy `serializeCacheFtsWrite` writers while validating rebuild
 * generation and teardown draining.
 */
export function runDriveFtsTransaction<T>(
  core: StoreCoreBundle,
  fn: (tx: SqliteTransaction) => Promise<T>,
  options?: Omit<StoreWriteQueueOperationOptions, 'useFtsLane'>,
): Promise<StoreWriteOutcome<T>> {
  return core.queue.runTransaction(fn, {
    ...options,
    laneKey: options?.laneKey ?? DRIVE_DEFAULT_WRITE_LANE,
    useFtsLane: true,
  });
}
