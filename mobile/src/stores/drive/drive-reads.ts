import {
  sortDriveItems,
  type DriveBreadcrumb,
  type DriveItem,
  type DriveListing,
  type DriveOrder,
  type DriveSort,
  type DriveTag,
} from '../../drive';
import type { CacheStore } from '../../storage/cache-db';
import type { SqliteBindValue, SqliteRow } from '../../storage/types';
import { encodeLocalCacheCursor, resolveLocalCacheOffset } from '../core/local-cursor';
import { lookupKnownNonNoteDriveIds } from '../core/reconcile-coordinator';
import {
  dedupeDriveIds,
  driveCachedFolderListedKey,
  isCachedDriveFolderListed,
  isCachedDriveFoldersOnlyListed,
  normalizeDriveTag,
  readCachedDriveFolderLayout,
  readCachedDriveTags,
  readCachedDriveTreeMeta,
  readCachedDriveViewSnapshot,
  type CachedDriveTreeMeta,
} from './drive-sqlite';

export const DEFAULT_DRIVE_LISTING_LIMIT = 50;
const MAX_BREADCRUMB_DEPTH = 64;

/**
 * Minimal dependency contract for instant frame-1 local Drive reads.
 * Satisfied directly by `StoreCoreBundle` as well as `{ cache }`.
 */
export interface DriveReadDeps {
  readonly cache: CacheStore;
}

export interface DriveCachedFolderStats {
  readonly folderId: string;
  readonly itemCount: number;
  readonly hasSubfolders: boolean;
  readonly latestModifiedMs: number;
}

export interface ReadDriveListingOptions {
  readonly view: 'folder' | 'recent' | 'starred';
  readonly folderId: string | null;
  readonly sort: DriveSort;
  readonly order: DriveOrder;
  readonly showHidden: boolean;
  readonly cursor?: string | null;
  readonly loadedItemCount?: number;
  readonly limit?: number;
  readonly includeSearchFallback?: boolean;
}

export interface ReadDriveListingResult {
  readonly listing: DriveListing;
  readonly hasCachedData: boolean;
}

export interface ReadDriveFolderChildrenOptions {
  readonly parentId: string | null;
  readonly showHidden: boolean;
  readonly includeSearchFallback?: boolean;
}

export interface ReadDriveFolderChildrenResult {
  readonly items: DriveItem[];
  readonly hasCachedData: boolean;
}

export interface ReadDriveTaggedOptions {
  readonly tag: string;
  readonly showHidden: boolean;
  readonly sort: DriveSort;
  readonly order: DriveOrder;
  readonly cursor?: string | null;
  readonly loadedItemCount?: number;
  readonly limit?: number;
}

export interface ReadDriveTaggedResult {
  readonly items: DriveItem[];
  readonly next_cursor: string | null;
  readonly has_more: boolean;
  readonly hasCachedData: boolean;
}

interface RawDriveBulkItemJsonRow extends SqliteRow {
  readonly item_id: string;
  readonly item_json: string;
}

interface RawDriveSearchItemRow extends SqliteRow {
  readonly item_id: string;
  readonly parent_id: string | null;
  readonly kind: string;
  readonly name: string;
  readonly path: string;
  readonly media_type: string;
  readonly size_bytes: number;
  readonly starred: number;
  readonly hidden: number;
  readonly tags_json: string;
  readonly modified_at: string;
}

function normalizeLimit(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.floor(raw));
}

function safeParseDriveItem(rawJson: string | null | undefined): DriveItem | null {
  if (!rawJson) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as { readonly id?: unknown }).id === 'string'
    ) {
      return parsed as DriveItem;
    }
    return null;
  } catch {
    return null;
  }
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function mapSearchRowToDriveItem(row: RawDriveSearchItemRow): DriveItem {
  const tags = parseJsonStringArray(row.tags_json);
  return {
    id: row.item_id,
    kind: row.kind === 'folder' ? 'folder' : 'file',
    name: row.name,
    path: row.path,
    hidden: Number(row.hidden) === 1,
    starred: Number(row.starred) === 1,
    size_bytes: Number(row.size_bytes) || 0,
    ...(row.parent_id ? { parent_id: row.parent_id } : {}),
    ...(row.modified_at ? { modified_at: row.modified_at } : {}),
    ...(row.media_type ? { mime_type: row.media_type } : {}),
    tags,
  };
}

function driveOrderBySql(sort: DriveSort, order: DriveOrder): string {
  const dir = order === 'desc' ? 'DESC' : 'ASC';
  const folderFirst = `CASE WHEN kind = 'folder' THEN 0 ELSE 1 END ASC`;
  switch (sort) {
    case 'modified':
      return `${folderFirst}, modified_ms ${dir}, name_lower ASC, item_id ASC`;
    case 'size':
      return `${folderFirst}, size_bytes ${dir}, name_lower ASC, item_id ASC`;
    case 'type':
      return `${folderFirst}, mime_type ${dir}, name_lower ASC, item_id ASC`;
    case 'name':
    default:
      return `${folderFirst}, name_lower ${dir}, item_id ASC`;
  }
}

function isAsciiString(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) {
      return false;
    }
  }
  return true;
}

function driveItemMatchesTagFilter(
  tags: readonly string[] | null | undefined,
  explicitTags: readonly string[] | null | undefined,
  contentTags: readonly string[] | null | undefined,
  normalizedTarget: string,
): boolean {
  if (!normalizedTarget) {
    return false;
  }
  const nestedPrefix = `${normalizedTarget}/`;
  const check = (list: readonly string[] | null | undefined): boolean => {
    if (!list || list.length === 0) {
      return false;
    }
    for (const raw of list) {
      if (typeof raw !== 'string') {
        continue;
      }
      const norm = normalizeDriveTag(raw);
      if (norm === normalizedTarget || norm.startsWith(nestedPrefix)) {
        return true;
      }
    }
    return false;
  };
  return check(tags) || check(explicitTags) || check(contentTags);
}

// -----------------------------------------------------------------------------
// Breadcrumbs & derived folder stats
// -----------------------------------------------------------------------------

/**
 * Walks `parent_id` pointers in `drive_cached_items` to build root-to-folder
 * breadcrumbs. Returns `[]` if any ancestor is missing or a cycle is hit so a
 * partial cache never emits a misleading breadcrumb anchored at Drive root.
 */
export async function readDriveBreadcrumbs(
  cache: CacheStore,
  folderId: string | null,
): Promise<DriveBreadcrumb[]> {
  const startId = folderId?.trim();
  if (!startId) {
    return [];
  }
  return cache.withDatabase(async (db) => {
    const trail: DriveBreadcrumb[] = [];
    const seen = new Set<string>();
    let currentId: string | null = startId;

    while (currentId && !seen.has(currentId) && trail.length < MAX_BREADCRUMB_DEPTH) {
      seen.add(currentId);
      const lookupId: string = currentId;
      const row = await db.getFirst<{
        readonly item_id: string;
        readonly parent_id: string;
        readonly kind: string;
        readonly name: string;
        readonly hidden: number;
      }>(
        'SELECT item_id, parent_id, kind, name, hidden FROM drive_cached_items WHERE item_id = ?',
        [lookupId],
      );
      if (!row || row.kind !== 'folder') {
        return [];
      }
      trail.push({
        id: row.item_id,
        name: row.name,
        hidden: Number(row.hidden) === 1 || row.name.startsWith('.'),
      });
      currentId = row.parent_id ? row.parent_id : null;
    }

    if (currentId !== null) {
      return [];
    }

    trail.reverse();
    return trail;
  });
}

/**
 * Derives per-folder `itemCount`, `hasSubfolders`, and `latestModifiedMs` from
 * `drive_cached_items` using a single `json_each` grouped query.
 */
export async function readDriveFolderStats(
  cache: CacheStore,
  folderIds: readonly string[],
  options?: { readonly showHidden?: boolean },
): Promise<ReadonlyMap<string, DriveCachedFolderStats>> {
  const ids = dedupeDriveIds(folderIds);
  if (ids.length === 0) {
    return new Map();
  }
  const hiddenClause = options?.showHidden ? '' : ' AND hidden = 0';

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<{
      readonly parent_id: string;
      readonly item_count: number;
      readonly subfolder_count: number;
      readonly latest_modified_ms: number;
    }>(
      `SELECT parent_id,
              COUNT(*) AS item_count,
              SUM(CASE WHEN kind = 'folder' THEN 1 ELSE 0 END) AS subfolder_count,
              COALESCE(MAX(modified_ms), 0) AS latest_modified_ms
       FROM drive_cached_items
       WHERE parent_id IN (SELECT value FROM json_each(?))${hiddenClause}
       GROUP BY parent_id`,
      [JSON.stringify(ids)],
    );
    const stats = new Map<string, DriveCachedFolderStats>();
    for (const id of ids) {
      stats.set(id, {
        folderId: id,
        itemCount: 0,
        hasSubfolders: false,
        latestModifiedMs: 0,
      });
    }
    for (const row of rows) {
      stats.set(row.parent_id, {
        folderId: row.parent_id,
        itemCount: Number(row.item_count),
        hasSubfolders: Number(row.subfolder_count) > 0,
        latestModifiedMs: Number(row.latest_modified_ms),
      });
    }
    return stats;
  });
}

async function readListedFolderIdSet(
  cache: CacheStore,
  folderIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const ids = dedupeDriveIds(folderIds);
  if (ids.length === 0) {
    return new Set();
  }
  const keyToId = new Map<string, string>();
  for (const id of ids) {
    keyToId.set(driveCachedFolderListedKey(id), id);
  }
  const rows = await cache
    .withDatabase((db) =>
      db.getAll<{ readonly key: string; readonly value_json: string }>(
        `SELECT key, value_json
         FROM cache_values
         WHERE key IN (SELECT value FROM json_each(?))`,
        [JSON.stringify([...keyToId.keys()])],
      ),
    )
    .catch(() => []);
  const listed = new Set<string>();
  for (const row of rows) {
    const id = keyToId.get(row.key);
    if (!id) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(row.value_json);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const data =
          'data' in rec &&
          typeof rec.cachedAt === 'string' &&
          rec.data !== null &&
          typeof rec.data === 'object'
            ? (rec.data as Record<string, unknown>)
            : rec;
        if (typeof data.listedAt === 'string') {
          listed.add(id);
        }
      }
    } catch {
      // Ignore malformed cache_values row.
    }
  }
  return listed;
}

/**
 * Enriches folder `DriveItem`s with derived `item_count`, `has_subfolders`, and
 * `modified_at` computed from `drive_cached_items`, without overriding
 * server-provided counts before `treeMeta.complete === true` and without
 * zero-filling unvisited search-only folders.
 */
export async function enrichDriveItemsWithCachedFolderStats(
  cache: CacheStore,
  items: readonly DriveItem[],
  options: {
    readonly showHidden: boolean;
    readonly hasCompleteTree?: boolean;
    /**
     * IDs of folders that came only from `drive_search_items` (absent from
     * `drive_cached_items`). When `hasCompleteTree` is false, these folders are
     * only assigned `item_count: 0, has_subfolders: false` if they are marked
     * listed; real derived counts (> 0) from cached bulk children are preserved.
     */
    readonly searchOnlyFolderIds?: ReadonlySet<string>;
  },
): Promise<DriveItem[]> {
  if (items.length === 0) {
    return [];
  }
  const folderIds = items.filter((item) => item.kind === 'folder').map((item) => item.id);
  if (folderIds.length === 0) {
    return [...items];
  }
  const [stats, hasCompleteTree] = await Promise.all([
    readDriveFolderStats(cache, folderIds, { showHidden: options.showHidden }).catch(
      () => new Map<string, DriveCachedFolderStats>(),
    ),
    options.hasCompleteTree !== undefined
      ? Promise.resolve(options.hasCompleteTree)
      : readCachedDriveTreeMeta(cache).then((meta) => Boolean(meta?.complete)),
  ]);

  const searchOnlyZeroIds: string[] = [];
  if (!hasCompleteTree && options.searchOnlyFolderIds && options.searchOnlyFolderIds.size > 0) {
    for (const id of folderIds) {
      if (options.searchOnlyFolderIds.has(id) && (stats.get(id)?.itemCount ?? 0) === 0) {
        searchOnlyZeroIds.push(id);
      }
    }
  }
  const listedSearchOnlyIds =
    searchOnlyZeroIds.length > 0
      ? await readListedFolderIdSet(cache, searchOnlyZeroIds)
      : new Set<string>();

  return items.map((item) => {
    if (item.kind !== 'folder') {
      return item;
    }
    const stat = stats.get(item.id);
    if (!stat) {
      return item;
    }
    const isSearchOnly = Boolean(options.searchOnlyFolderIds?.has(item.id));
    if (isSearchOnly && !hasCompleteTree) {
      // Preserve real derived counts if bulk children exist, or 0 if explicitly listed;
      // otherwise leave stats undefined on search-only folders.
      if (stat.itemCount === 0 && !listedSearchOnlyIds.has(item.id)) {
        return item;
      }
    }
    const shouldOverride = hasCompleteTree || typeof item.item_count !== 'number';
    if (!shouldOverride) {
      return item;
    }
    const derivedModifiedAt =
      stat.latestModifiedMs > 0 ? new Date(stat.latestModifiedMs).toISOString() : item.modified_at;
    return {
      ...item,
      item_count: stat.itemCount,
      has_subfolders: stat.hasSubfolders,
      ...(derivedModifiedAt ? { modified_at: derivedModifiedAt } : {}),
    };
  });
}

// -----------------------------------------------------------------------------
// Internal bulk + search query helpers
// -----------------------------------------------------------------------------

interface BulkPagedItemsResult {
  readonly items: DriveItem[];
  readonly hasMore: boolean;
}

function parseBulkRowsPage(
  rows: readonly RawDriveBulkItemJsonRow[],
  limit?: number,
): BulkPagedItemsResult {
  const hasLimit = limit !== undefined && Number.isFinite(limit);
  const effectiveLimit = hasLimit ? Math.max(1, Math.floor(limit!)) : null;
  const hasMore = effectiveLimit !== null && rows.length > effectiveLimit;
  const pageRows = hasMore && effectiveLimit !== null ? rows.slice(0, effectiveLimit) : rows;
  const items: DriveItem[] = [];
  for (const row of pageRows) {
    const item = safeParseDriveItem(row.item_json);
    if (item) {
      items.push(item);
    }
  }
  return { items, hasMore };
}

async function hasCachedFolderRow(cache: CacheStore, folderId: string | null): Promise<boolean> {
  if (folderId === null) {
    return true;
  }
  const row = await cache.withDatabase((db) =>
    db.getFirst<{ readonly item_id: string }>(
      "SELECT item_id FROM drive_cached_items WHERE item_id = ? AND kind = 'folder' LIMIT 1",
      [folderId],
    ),
  );
  return row !== null;
}

async function listBulkChildrenItems(
  cache: CacheStore,
  options: {
    readonly parentId: string | null;
    readonly showHidden: boolean;
    readonly foldersOnly?: boolean;
    readonly sort: DriveSort;
    readonly order: DriveOrder;
    readonly limit?: number;
    readonly offset?: number;
  },
): Promise<BulkPagedItemsResult> {
  const parentId = (options.parentId ?? '').trim();
  const whereClauses: string[] = ['parent_id = ?'];
  const params: SqliteBindValue[] = [parentId];

  if (!options.showHidden) {
    whereClauses.push('hidden = 0');
  }
  if (options.foldersOnly) {
    whereClauses.push("kind = 'folder'");
  }

  const orderBy = driveOrderBySql(options.sort, options.order);
  const hasLimit = options.limit !== undefined && Number.isFinite(options.limit);
  const effectiveLimit = hasLimit ? Math.max(1, Math.floor(options.limit!)) : undefined;
  const limitSql = effectiveLimit !== undefined ? 'LIMIT ? OFFSET ?' : '';
  if (effectiveLimit !== undefined) {
    params.push(effectiveLimit + 1, Math.max(0, Math.floor(options.offset ?? 0)));
  }

  const rows = await cache.withDatabase((db) =>
    db.getAll<RawDriveBulkItemJsonRow>(
      `SELECT item_id, item_json
       FROM drive_cached_items
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY ${orderBy}
       ${limitSql}`,
      params,
    ),
  );
  return parseBulkRowsPage(rows, effectiveLimit);
}

async function listSearchChildrenItems(
  cache: CacheStore,
  options: {
    readonly parentId: string | null;
    readonly showHidden: boolean;
    readonly foldersOnly?: boolean;
  },
): Promise<DriveItem[]> {
  const normalizedParent = options.parentId?.trim() || null;
  const whereClauses: string[] = [
    'NOT EXISTS (SELECT 1 FROM drive_cached_items c WHERE c.item_id = s.item_id)',
  ];
  const params: SqliteBindValue[] = [];

  if (normalizedParent === null) {
    whereClauses.push("(s.parent_id IS NULL OR s.parent_id = '')");
  } else {
    whereClauses.push('s.parent_id = ?');
    params.push(normalizedParent);
  }
  if (!options.showHidden) {
    whereClauses.push('s.hidden = 0');
  }
  if (options.foldersOnly) {
    whereClauses.push("s.kind = 'folder'");
  }

  const rows = await cache.withDatabase((db) =>
    db.getAll<RawDriveSearchItemRow>(
      `SELECT s.item_id, s.parent_id, s.kind, s.name, s.path, s.media_type, s.size_bytes,
              s.starred, s.hidden, s.tags_json, s.modified_at
       FROM drive_search_items s
       WHERE ${whereClauses.join(' AND ')}`,
      params,
    ),
  );
  return rows.map(mapSearchRowToDriveItem);
}

async function listBulkStarredItems(
  cache: CacheStore,
  options: {
    readonly showHidden: boolean;
    readonly sort: DriveSort;
    readonly order: DriveOrder;
    readonly limit?: number;
    readonly offset?: number;
  },
): Promise<BulkPagedItemsResult> {
  const whereClauses: string[] = ['starred = 1'];
  if (!options.showHidden) {
    whereClauses.push('hidden = 0');
  }
  const orderBy = driveOrderBySql(options.sort, options.order);
  const hasLimit = options.limit !== undefined && Number.isFinite(options.limit);
  const effectiveLimit = hasLimit ? Math.max(1, Math.floor(options.limit!)) : undefined;
  const limitSql = effectiveLimit !== undefined ? 'LIMIT ? OFFSET ?' : '';
  const params: SqliteBindValue[] =
    effectiveLimit !== undefined
      ? [effectiveLimit + 1, Math.max(0, Math.floor(options.offset ?? 0))]
      : [];

  const rows = await cache.withDatabase((db) =>
    db.getAll<RawDriveBulkItemJsonRow>(
      `SELECT item_id, item_json
       FROM drive_cached_items
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY ${orderBy}
       ${limitSql}`,
      params,
    ),
  );
  return parseBulkRowsPage(rows, effectiveLimit);
}

async function listBulkRecentItems(
  cache: CacheStore,
  options: {
    readonly showHidden: boolean;
    readonly limit?: number;
    readonly offset?: number;
  },
): Promise<BulkPagedItemsResult> {
  const whereClauses: string[] = ["kind = 'file'"];
  if (!options.showHidden) {
    whereClauses.push('hidden = 0');
  }
  const hasLimit = options.limit !== undefined && Number.isFinite(options.limit);
  const effectiveLimit = hasLimit ? Math.max(1, Math.floor(options.limit!)) : undefined;
  const limitSql = effectiveLimit !== undefined ? 'LIMIT ? OFFSET ?' : '';
  const params: SqliteBindValue[] =
    effectiveLimit !== undefined
      ? [effectiveLimit + 1, Math.max(0, Math.floor(options.offset ?? 0))]
      : [];

  const rows = await cache.withDatabase((db) =>
    db.getAll<RawDriveBulkItemJsonRow>(
      `SELECT item_id, item_json
       FROM drive_cached_items
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY modified_ms DESC, item_id ASC
       ${limitSql}`,
      params,
    ),
  );
  return parseBulkRowsPage(rows, effectiveLimit);
}

function mergeBulkOverSearchItems(
  bulkItems: readonly DriveItem[],
  searchItems: readonly DriveItem[],
): { readonly items: DriveItem[]; readonly searchOnlyFolderIds: ReadonlySet<string> } {
  const seen = new Set<string>();
  const out: DriveItem[] = [];
  const searchOnlyFolderIds = new Set<string>();
  for (const item of bulkItems) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  for (const item of searchItems) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
      if (item.kind === 'folder') {
        searchOnlyFolderIds.add(item.id);
      }
    }
  }
  return { items: out, searchOnlyFolderIds };
}

// -----------------------------------------------------------------------------
// Public frame-1 local read operations
// -----------------------------------------------------------------------------

const EMPTY_LISTING_MISS: ReadDriveListingResult = {
  listing: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
  hasCachedData: false,
};

/**
 * Reads a folder, Recent, or Starred Drive listing directly from local SQLite
 * (`drive_cached_items`, dedicated Recent/Starred `cache_values` snapshots, and
 * optional `drive_search_items` fallback).
 */
export async function readDriveListingFromStore(
  deps: DriveReadDeps,
  options: ReadDriveListingOptions,
): Promise<ReadDriveListingResult> {
  const { cache } = deps;
  const limit = normalizeLimit(options.limit, DEFAULT_DRIVE_LISTING_LIMIT);
  const offset = resolveLocalCacheOffset(options.cursor, options.loadedItemCount);

  if (options.view === 'recent' || options.view === 'starred') {
    const [dedicated, treeMeta] = await Promise.all([
      readCachedDriveViewSnapshot(cache, options.view, options.showHidden),
      readCachedDriveTreeMeta(cache),
    ]);
    const hasCompleteTree = Boolean(treeMeta?.complete);

    // When the dedicated Starred snapshot was truncated (`hasMore: true`) and the
    // full tree is cached in `drive_cached_items`, read all starred rows from the
    // complete tree so later starred items are never omitted.
    const useDedicatedSnapshot =
      dedicated !== null && !(options.view === 'starred' && dedicated.hasMore && hasCompleteTree);

    if (useDedicatedSnapshot) {
      const enriched = await enrichDriveItemsWithCachedFolderStats(cache, dedicated.items, {
        showHidden: options.showHidden,
        hasCompleteTree,
      });
      const isDefaultRecent =
        options.view === 'recent' && options.sort === 'modified' && options.order === 'desc';
      const sorted = isDefaultRecent
        ? enriched
        : sortDriveItems(enriched, options.sort, options.order);
      const pageItems = sorted.slice(offset, offset + limit);
      const hasMore = offset + limit < sorted.length;
      return {
        listing: {
          items: pageItems,
          breadcrumbs: [],
          has_more: hasMore,
          next_cursor: hasMore ? encodeLocalCacheCursor(offset + limit) : null,
        },
        hasCachedData: true,
      };
    }

    try {
      if (options.view === 'recent') {
        const isDefaultRecent = options.sort === 'modified' && options.order === 'desc';
        if (isDefaultRecent) {
          const { items: pageItems, hasMore } = await listBulkRecentItems(cache, {
            showHidden: options.showHidden,
            limit,
            offset,
          });
          return {
            listing: {
              items: pageItems,
              breadcrumbs: [],
              has_more: hasMore,
              next_cursor: hasMore ? encodeLocalCacheCursor(offset + limit) : null,
            },
            hasCachedData: pageItems.length > 0 || hasMore || hasCompleteTree,
          };
        }
        const { items: allRecent } = await listBulkRecentItems(cache, {
          showHidden: options.showHidden,
        });
        const sorted = sortDriveItems(allRecent, options.sort, options.order);
        const pageItems = sorted.slice(offset, offset + limit);
        const hasMore = offset + limit < sorted.length;
        return {
          listing: {
            items: pageItems,
            breadcrumbs: [],
            has_more: hasMore,
            next_cursor: hasMore ? encodeLocalCacheCursor(offset + limit) : null,
          },
          hasCachedData: sorted.length > 0 || hasCompleteTree,
        };
      }

      // Starred fallback from `drive_cached_items`
      const needsInMemorySort = options.sort === 'type' || options.sort === 'modified';
      if (needsInMemorySort) {
        const { items: allStarred } = await listBulkStarredItems(cache, {
          showHidden: options.showHidden,
          sort: options.sort,
          order: options.order,
        });
        const enriched = await enrichDriveItemsWithCachedFolderStats(cache, allStarred, {
          showHidden: options.showHidden,
          hasCompleteTree,
        });
        const sorted = sortDriveItems(enriched, options.sort, options.order);
        const pageItems = sorted.slice(offset, offset + limit);
        const hasMore = offset + limit < sorted.length;
        return {
          listing: {
            items: pageItems,
            breadcrumbs: [],
            has_more: hasMore,
            next_cursor: hasMore ? encodeLocalCacheCursor(offset + limit) : null,
          },
          hasCachedData: sorted.length > 0 || hasCompleteTree,
        };
      }

      const { items: rawPage, hasMore } = await listBulkStarredItems(cache, {
        showHidden: options.showHidden,
        sort: options.sort,
        order: options.order,
        limit,
        offset,
      });
      const pageItems = await enrichDriveItemsWithCachedFolderStats(cache, rawPage, {
        showHidden: options.showHidden,
        hasCompleteTree,
      });
      return {
        listing: {
          items: pageItems,
          breadcrumbs: [],
          has_more: hasMore,
          next_cursor: hasMore ? encodeLocalCacheCursor(offset + limit) : null,
        },
        hasCachedData: pageItems.length > 0 || hasMore || hasCompleteTree,
      };
    } catch {
      return EMPTY_LISTING_MISS;
    }
  }

  // Folder view (`view === 'folder'`)
  const normalizedFolderId = options.folderId?.trim() || null;
  const [treeMeta, breadcrumbs, folderLayout, folderListed, folderExists] = await Promise.all([
    readCachedDriveTreeMeta(cache),
    normalizedFolderId
      ? readDriveBreadcrumbs(cache, normalizedFolderId).catch(() => [])
      : Promise.resolve([] as DriveBreadcrumb[]),
    normalizedFolderId
      ? readCachedDriveFolderLayout(cache, normalizedFolderId)
      : Promise.resolve(undefined),
    isCachedDriveFolderListed(cache, normalizedFolderId),
    hasCachedFolderRow(cache, normalizedFolderId).catch(() => false),
  ]);
  const hasCompleteTree = Boolean(treeMeta?.complete);

  let pageItems: DriveItem[];
  let hasMore: boolean;
  let hasAnyItems: boolean;

  try {
    if (options.includeSearchFallback) {
      const [{ items: bulkItems }, searchItems] = await Promise.all([
        listBulkChildrenItems(cache, {
          parentId: normalizedFolderId,
          showHidden: options.showHidden,
          sort: options.sort,
          order: options.order,
        }),
        listSearchChildrenItems(cache, {
          parentId: normalizedFolderId,
          showHidden: options.showHidden,
        }),
      ]);
      const { items: merged, searchOnlyFolderIds } = mergeBulkOverSearchItems(
        bulkItems,
        searchItems,
      );
      const enriched = await enrichDriveItemsWithCachedFolderStats(cache, merged, {
        showHidden: options.showHidden,
        hasCompleteTree,
        searchOnlyFolderIds,
      });
      const sorted = sortDriveItems(enriched, options.sort, options.order);
      pageItems = sorted.slice(offset, offset + limit);
      hasMore = offset + limit < sorted.length;
      hasAnyItems = sorted.length > 0;
    } else if (options.sort === 'type' || options.sort === 'modified') {
      // `type` sorts by file extension (`driveItemExtension`) and `modified` sorts
      // folders by derived `latestModifiedMs`, so load all children and sort locally.
      const { items: allItems } = await listBulkChildrenItems(cache, {
        parentId: normalizedFolderId,
        showHidden: options.showHidden,
        sort: options.sort,
        order: options.order,
      });
      const enriched = await enrichDriveItemsWithCachedFolderStats(cache, allItems, {
        showHidden: options.showHidden,
        hasCompleteTree,
      });
      const sorted = sortDriveItems(enriched, options.sort, options.order);
      pageItems = sorted.slice(offset, offset + limit);
      hasMore = offset + limit < sorted.length;
      hasAnyItems = sorted.length > 0;
    } else {
      // Indexed SQLite `ORDER BY + LIMIT/OFFSET` for `name` and `size`.
      const { items: rawPage, hasMore: rawHasMore } = await listBulkChildrenItems(cache, {
        parentId: normalizedFolderId,
        showHidden: options.showHidden,
        sort: options.sort,
        order: options.order,
        limit,
        offset,
      });
      hasMore = rawHasMore;
      pageItems = await enrichDriveItemsWithCachedFolderStats(cache, rawPage, {
        showHidden: options.showHidden,
        hasCompleteTree,
      });
      hasAnyItems = pageItems.length > 0 || hasMore;
    }
  } catch {
    return EMPTY_LISTING_MISS;
  }

  // Only treat an empty child query as cached when the full tree is complete
  // (and the folder row itself exists in cache) or this specific folder was listed.
  const hasCachedData = hasAnyItems || folderListed || (hasCompleteTree && folderExists);

  return {
    listing: {
      items: pageItems,
      breadcrumbs,
      ...(folderLayout ? { folder_layout: folderLayout } : {}),
      has_more: hasMore,
      next_cursor: hasMore ? encodeLocalCacheCursor(offset + limit) : null,
    },
    hasCachedData,
  };
}

/**
 * Reads cached child folders for the Drive App Drawer folder tree and offline
 * destination folder picker. Requires `parentId` to exist in cache when
 * `parentId !== null` and `treeMeta.complete === true` (matching `readListing`'s
 * empty-folder disambiguation).
 */
export async function readDriveFolderChildrenFromStore(
  deps: DriveReadDeps,
  options: ReadDriveFolderChildrenOptions,
): Promise<ReadDriveFolderChildrenResult> {
  const { cache } = deps;
  const normalizedParentId = options.parentId?.trim() || null;

  try {
    const [
      { items: bulkFolders },
      searchFolders,
      treeMeta,
      folderListed,
      foldersOnlyListed,
      parentExists,
    ] = await Promise.all([
      listBulkChildrenItems(cache, {
        parentId: normalizedParentId,
        showHidden: options.showHidden,
        foldersOnly: true,
        sort: 'name',
        order: 'asc',
      }),
      options.includeSearchFallback
        ? listSearchChildrenItems(cache, {
            parentId: normalizedParentId,
            showHidden: options.showHidden,
            foldersOnly: true,
          })
        : Promise.resolve([] as DriveItem[]),
      readCachedDriveTreeMeta(cache),
      isCachedDriveFolderListed(cache, normalizedParentId),
      isCachedDriveFoldersOnlyListed(cache, normalizedParentId),
      hasCachedFolderRow(cache, normalizedParentId),
    ]);

    const hasCompleteTree = Boolean(treeMeta?.complete);
    const merged = options.includeSearchFallback
      ? mergeBulkOverSearchItems(bulkFolders, searchFolders)
      : { items: bulkFolders, searchOnlyFolderIds: undefined };
    const enriched = await enrichDriveItemsWithCachedFolderStats(cache, merged.items, {
      showHidden: options.showHidden,
      hasCompleteTree,
      searchOnlyFolderIds: merged.searchOnlyFolderIds,
    });
    const items = options.includeSearchFallback
      ? sortDriveItems(enriched, 'name', 'asc')
      : enriched;

    const hasCachedData =
      items.length > 0 || folderListed || foldersOnlyListed || (hasCompleteTree && parentExists);

    return { items, hasCachedData };
  } catch {
    return { items: [], hasCachedData: false };
  }
}

export async function readDriveTagsFromStore(deps: DriveReadDeps): Promise<DriveTag[] | null> {
  return readCachedDriveTags(deps.cache);
}

/**
 * Reads cached Drive items matching `#tag` (or nested `#tag/...`) across
 * `drive_cached_items` merged with `drive_search_items`, using a fast C-level
 * SQLite ASCII pre-filter with a Unicode-safe non-ASCII fallback.
 */
export async function readDriveTaggedFromStore(
  deps: DriveReadDeps,
  options: ReadDriveTaggedOptions,
): Promise<ReadDriveTaggedResult> {
  const { cache } = deps;
  const normalizedTag = normalizeDriveTag(options.tag);
  if (!normalizedTag) {
    return { items: [], next_cursor: null, has_more: false, hasCachedData: false };
  }

  const limit = normalizeLimit(options.limit, DEFAULT_DRIVE_LISTING_LIMIT);
  const offset = resolveLocalCacheOffset(options.cursor, options.loadedItemCount);
  const treeMeta = await readCachedDriveTreeMeta(cache);
  const hasCompleteTree = Boolean(treeMeta?.complete);
  const isAsciiTag = isAsciiString(normalizedTag);

  const bulkWhereClauses: string[] = [];
  const bulkParams: SqliteBindValue[] = [];
  if (!options.showHidden) {
    bulkWhereClauses.push('hidden = 0');
  }
  if (isAsciiTag) {
    bulkWhereClauses.push('instr(lower(item_json), ?) > 0');
    bulkParams.push(normalizedTag);
  }
  const bulkWhereSql = bulkWhereClauses.length > 0 ? `WHERE ${bulkWhereClauses.join(' AND ')}` : '';

  const searchWhereClauses: string[] = [
    'NOT EXISTS (SELECT 1 FROM drive_cached_items c WHERE c.item_id = s.item_id)',
  ];
  const searchParams: SqliteBindValue[] = [];
  if (!options.showHidden) {
    searchWhereClauses.push('s.hidden = 0');
  }
  if (isAsciiTag) {
    searchWhereClauses.push('instr(lower(s.tags_json), ?) > 0');
    searchParams.push(normalizedTag);
  }
  const searchWhereSql = `WHERE ${searchWhereClauses.join(' AND ')}`;

  let bulkRows: RawDriveBulkItemJsonRow[];
  let searchRows: RawDriveSearchItemRow[];
  try {
    const queryResult = await cache.withDatabase(async (db) => {
      const bRows = await db.getAll<RawDriveBulkItemJsonRow>(
        `SELECT item_id, item_json
         FROM drive_cached_items
         ${bulkWhereSql}`,
        bulkParams,
      );
      const sRows = await db.getAll<RawDriveSearchItemRow>(
        `SELECT s.item_id, s.parent_id, s.kind, s.name, s.path, s.media_type, s.size_bytes,
                s.starred, s.hidden, s.tags_json, s.modified_at
         FROM drive_search_items s
         ${searchWhereSql}`,
        searchParams,
      );
      return { bulkRows: bRows, searchRows: sRows };
    });
    bulkRows = queryResult.bulkRows;
    searchRows = queryResult.searchRows;
  } catch {
    return { items: [], next_cursor: null, has_more: false, hasCachedData: false };
  }

  const seen = new Set<string>();
  const matched: DriveItem[] = [];
  const searchOnlyFolderIds = new Set<string>();

  for (const row of bulkRows) {
    const item = safeParseDriveItem(row.item_json);
    if (
      item &&
      !seen.has(item.id) &&
      driveItemMatchesTagFilter(item.tags, item.explicit_tags, item.content_tags, normalizedTag)
    ) {
      seen.add(item.id);
      matched.push(item);
    }
  }

  for (const row of searchRows) {
    if (seen.has(row.item_id)) {
      continue;
    }
    const tags = parseJsonStringArray(row.tags_json);
    if (!driveItemMatchesTagFilter(tags, undefined, undefined, normalizedTag)) {
      continue;
    }
    seen.add(row.item_id);
    const mapped = mapSearchRowToDriveItem(row);
    matched.push(mapped);
    if (mapped.kind === 'folder') {
      searchOnlyFolderIds.add(mapped.id);
    }
  }

  const enriched = await enrichDriveItemsWithCachedFolderStats(cache, matched, {
    showHidden: options.showHidden,
    hasCompleteTree,
    searchOnlyFolderIds,
  });
  const sorted = sortDriveItems(enriched, options.sort, options.order);
  const pageItems = sorted.slice(offset, offset + limit);
  const hasMore = offset + limit < sorted.length;

  return {
    items: pageItems,
    has_more: hasMore,
    next_cursor: hasMore ? encodeLocalCacheCursor(offset + limit) : null,
    hasCachedData: sorted.length > 0 || hasCompleteTree,
  };
}

/**
 * Reads one cached Drive item, preferring richer `drive_cached_items` over
 * `drive_search_items`.
 */
export async function readDriveItemFromStore(
  deps: DriveReadDeps,
  id: string,
): Promise<DriveItem | null> {
  const trimmed = id.trim();
  if (!trimmed) {
    return null;
  }
  return deps.cache
    .withDatabase(async (db) => {
      const bulkRow = await db.getFirst<RawDriveBulkItemJsonRow>(
        'SELECT item_id, item_json FROM drive_cached_items WHERE item_id = ? LIMIT 1',
        [trimmed],
      );
      if (bulkRow) {
        const parsed = safeParseDriveItem(bulkRow.item_json);
        if (parsed) {
          return parsed;
        }
      }
      const searchRow = await db.getFirst<RawDriveSearchItemRow>(
        `SELECT item_id, parent_id, kind, name, path, media_type, size_bytes,
                starred, hidden, tags_json, modified_at
         FROM drive_search_items
         WHERE item_id = ?
         LIMIT 1`,
        [trimmed],
      );
      return searchRow ? mapSearchRowToDriveItem(searchRow) : null;
    })
    .catch(() => null);
}

/**
 * Batched lookup of Drive items by ID preserving input order, preferring richer
 * `drive_cached_items` rows with `drive_search_items` fallback for missing IDs.
 */
export async function readDriveItemsByIdsFromStore(
  deps: DriveReadDeps,
  ids: readonly string[],
): Promise<DriveItem[]> {
  const normalizedIds = dedupeDriveIds(ids);
  if (normalizedIds.length === 0) {
    return [];
  }

  return deps.cache
    .withDatabase(async (db) => {
      const byId = new Map<string, DriveItem>();
      const bulkRows = await db.getAll<RawDriveBulkItemJsonRow>(
        `SELECT item_id, item_json
         FROM drive_cached_items
         WHERE item_id IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(normalizedIds)],
      );
      for (const row of bulkRows) {
        const parsed = safeParseDriveItem(row.item_json);
        if (parsed) {
          byId.set(row.item_id, parsed);
        }
      }

      const missingIds = normalizedIds.filter((id) => !byId.has(id));
      if (missingIds.length > 0) {
        const searchRows = await db.getAll<RawDriveSearchItemRow>(
          `SELECT item_id, parent_id, kind, name, path, media_type, size_bytes,
                  starred, hidden, tags_json, modified_at
           FROM drive_search_items
           WHERE item_id IN (SELECT value FROM json_each(?))`,
          [JSON.stringify(missingIds)],
        );
        for (const row of searchRows) {
          if (!byId.has(row.item_id)) {
            byId.set(row.item_id, mapSearchRowToDriveItem(row));
          }
        }
      }

      const ordered: DriveItem[] = [];
      for (const id of normalizedIds) {
        const item = byId.get(id);
        if (item) {
          ordered.push(item);
        }
      }
      return ordered;
    })
    .catch(() => []);
}

export async function readDriveTreeMetaFromStore(
  deps: DriveReadDeps,
): Promise<CachedDriveTreeMeta | null> {
  return readCachedDriveTreeMeta(deps.cache);
}

export async function readDriveFolderLayoutFromStore(
  deps: DriveReadDeps,
  folderId: string,
): Promise<'list' | 'grid' | undefined> {
  return readCachedDriveFolderLayout(deps.cache, folderId);
}

export async function isDriveFolderListedFromStore(
  deps: DriveReadDeps,
  folderId: string | null,
): Promise<boolean> {
  return isCachedDriveFolderListed(deps.cache, folderId);
}

export async function isDriveFoldersOnlyListedFromStore(
  deps: DriveReadDeps,
  folderId: string | null,
): Promise<boolean> {
  return isCachedDriveFoldersOnlyListed(deps.cache, folderId);
}

/**
 * Reads `(item_id -> parent_id | null)` across `drive_cached_items` merged with
 * `drive_search_items` (bulk taking precedence on conflict), normalizing both
 * bulk `''` and search `null` root parents to `null`.
 */
export async function readDriveParentMapFromStore(
  deps: DriveReadDeps,
): Promise<ReadonlyMap<string, string | null>> {
  return deps.cache
    .withDatabase(async (db) => {
      const parentById = new Map<string, string | null>();
      const searchRows = await db.getAll<{
        readonly item_id: string;
        readonly parent_id: string | null;
      }>('SELECT item_id, parent_id FROM drive_search_items');
      for (const row of searchRows) {
        const id = row.item_id.trim();
        if (id) {
          parentById.set(id, row.parent_id?.trim() || null);
        }
      }
      const bulkRows = await db.getAll<{
        readonly item_id: string;
        readonly parent_id: string;
      }>('SELECT item_id, parent_id FROM drive_cached_items');
      for (const row of bulkRows) {
        const id = row.item_id.trim();
        if (id) {
          parentById.set(id, row.parent_id?.trim() || null);
        }
      }
      return parentById;
    })
    .catch(() => new Map<string, string | null>());
}

/**
 * Reads the normalized parent ID for one Drive item (`string` for a parent
 * folder, `null` for Drive root, or `undefined` when absent from both cache
 * tables), with `drive_cached_items` taking precedence over `drive_search_items`.
 */
export async function readDriveParentIdFromStore(
  deps: DriveReadDeps,
  itemId: string,
): Promise<string | null | undefined> {
  const trimmed = itemId.trim();
  if (!trimmed) {
    return undefined;
  }
  return deps.cache
    .withDatabase(async (db) => {
      const bulkRow = await db.getFirst<{ readonly parent_id: string }>(
        'SELECT parent_id FROM drive_cached_items WHERE item_id = ? LIMIT 1',
        [trimmed],
      );
      if (bulkRow) {
        return bulkRow.parent_id?.trim() || null;
      }
      const searchRow = await db.getFirst<{ readonly parent_id: string | null }>(
        'SELECT parent_id FROM drive_search_items WHERE item_id = ? LIMIT 1',
        [trimmed],
      );
      if (searchRow) {
        return searchRow.parent_id?.trim() || null;
      }
      return undefined;
    })
    .catch(() => undefined);
}

/**
 * Canonical two-table non-Note Drive ID lookup (shared with `SyncReconcileCoordinator`
 * and Spec 15 `stores.notes`). Checks `drive_cached_items` ahead of
 * `drive_search_items`; files with an empty/unknown extension are never
 * classified as non-Note.
 */
export async function lookupKnownNonNoteDriveIdsFromStore(
  deps: DriveReadDeps,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  return lookupKnownNonNoteDriveIds(deps.cache, ids);
}
