import {
  LATEST_SEQ_HEADER,
  parseLatestSeq,
  type OutpostApiClient,
  type components,
} from '@outpost/api-client';

import { hasCapability, MOBILE_CAPABILITIES, type CapabilitySource } from '../../auth/capabilities';
import { MOBILE_REQUEST_PRIORITY_HEADER } from '../../core/http';
import {
  NOTE_FOLDER_LISTING_CONCURRENCY,
  NOTE_FOLDER_TREE_LIMIT,
  NotesRequestError,
  RECENT_NOTES_SCOPE,
  buildNotesListQueryParams,
  extractNoteTagsFromMarkdown,
  notesProblemMessage,
  type NoteFolder,
  type NoteFolderList,
  type NotesListRequest,
  type NotesTagCount,
  type ScratchpadDocument,
} from '../../notes';
import type { CacheOperationPriority } from '../../storage/cache-db';
import type { StoreCoreBundle } from '../core/index';
import { isLocalCacheCursor } from '../core/local-cursor';
import type { FenceToken } from '../core/tombstone-fence';
import type {
  StoreFetchWriteOptions,
  StoreWriteOutcome,
  StoreWriteSkipReason,
} from '../core/types';
import type { StoreWriteBaseOptions, StoreWriteLaneScope } from '../core/write-queue';
import {
  NOTES_DEFAULT_WRITE_LANE,
  NOTES_FOLDERS_WRITE_LANE,
  NOTES_SCRATCHPAD_WRITE_LANE,
  evictNotesTx,
  isScratchpadDocument,
  normalizeOfflineNotesMaxBytes,
  readOfflineNoteRowTx,
  upsertNotesOfflineTextTx,
  utf8NoteByteLength,
  writeCachedNoteFolderTreeTx,
  writeCachedScratchpadTx,
} from './notes-sqlite';
import {
  NOTES_FOLDERS_METADATA_KEY,
  NOTES_SCRATCHPAD_METADATA_KEY,
  filterWriteEligibleNotes,
  type NotesWriteOrderTracker,
} from './notes-write-epoch';

export const NOTES_TAGS_FETCH_LIMIT = 200;

export type NoteDocument = components['schemas']['NoteDocument'];
export type NoteList = components['schemas']['NoteList'];

export type NotesStoreApiClientMode = 'foreground' | 'background';
export type NotesStoreCacheWriteStatus = 'committed' | 'scheduled' | 'skipped' | 'failed' | 'none';

export interface NotesStoreCacheWriteResult {
  readonly status: NotesStoreCacheWriteStatus;
  readonly committed: boolean;
  readonly skipReason?: StoreWriteSkipReason;
  readonly writtenCount: number;
  readonly fencedDroppedCount: number;
  readonly staleDroppedCount: number;
  readonly droppedByFence: boolean;
  readonly evictedIds?: readonly string[];
}

export interface NotesStoreFetchResult<T> {
  readonly data: T;
  readonly latestSeq: string | null;
  readonly cacheWrite: NotesStoreCacheWriteResult;
}

export interface NotesStoreFetchOptions extends StoreFetchWriteOptions {
  /** Selects interactive (`'foreground'`, default) or background (`'background'`) API client. */
  readonly client?: NotesStoreApiClientMode;
  /** Optional SQLite queue priority override for cache writes. */
  readonly priority?: CacheOperationPriority;
  /** Optional pre-captured fence token (defaults to capturing strictly before network I/O). */
  readonly fenceToken?: FenceToken;
  /** Optional pre-captured rebuild generation (defaults to capturing strictly before network I/O). */
  readonly expectedGeneration?: number;
}

export interface FetchNoteFolderTreeOptions extends NotesStoreFetchOptions {
  /** Maximum folders collected across roots + nested subfolders (default `NOTE_FOLDER_TREE_LIMIT`). */
  readonly treeLimit?: number;
  /** Maximum concurrent nested subfolder requests per BFS wave (default `NOTE_FOLDER_LISTING_CONCURRENCY`). */
  readonly concurrency?: number;
}

export interface FetchNotesPageOptions extends NotesStoreFetchOptions {
  /** Canonical list request (`scopeId`, `tags`, `sort`, optional explicit `serverRecent`). */
  readonly request: NotesListRequest;
  /** Pagination cursor returned by a previous page (local `cache:*` cursors are stripped). */
  readonly cursor?: string | null;
  /** Optional server-capability override; defaults to `deps.getCapabilities?.()`. */
  readonly capabilities?: CapabilitySource;
  /** Optional explicit page limit override (defaults to `NOTES_PAGE_LIMIT`). */
  readonly limit?: number;
}

export interface FetchNoteTagsOptions extends NotesStoreFetchOptions {
  /** Maximum tag counts returned by `/api/v1/notes/tags` (default `200`). */
  readonly limit?: number;
}

export interface FetchNoteOptions extends NotesStoreFetchOptions {
  readonly noteId: string;
  /**
   * Optional epoch-ms timestamp merged monotonically via
   * `MAX(existing.last_opened_ms, openedAtMs)` on write-through (defaults to `0`).
   */
  readonly openedAtMs?: number;
  /**
   * Whether to persist the fetched `NoteDocument` into `notes_offline_text`
   * (default `true`). Confirmed HTTP `404` always evicts and fences `'notes'`
   * regardless of `writeThrough`.
   */
  readonly writeThrough?: boolean;
  /** Optional byte budget override for LRU eviction (defaults to `deps.maxBytes` / 500 MiB). */
  readonly maxBytes?: number;
}

export type FetchScratchpadOptions = NotesStoreFetchOptions;

export interface NotesFetchDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly writeOrder: NotesWriteOrderTracker;
  /** Optional server-capability reader used to default `notes_recent_view` in `fetchNotesPage`. */
  readonly getCapabilities?: () => CapabilitySource;
  /** Maximum offline Markdown text storage cap enforced during `fetchNote` write-through (default 500 MiB). */
  readonly maxBytes?: number;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface NotesFetchOperations {
  readonly fetchFolderTree: (
    options?: FetchNoteFolderTreeOptions,
  ) => Promise<NotesStoreFetchResult<NoteFolderList>>;
  readonly fetchNotesPage: (
    options: FetchNotesPageOptions,
  ) => Promise<NotesStoreFetchResult<NoteList>>;
  readonly fetchTags: (
    options?: FetchNoteTagsOptions,
  ) => Promise<NotesStoreFetchResult<NotesTagCount[]>>;
  readonly fetchNote: (options: FetchNoteOptions) => Promise<NotesStoreFetchResult<NoteDocument>>;
  readonly fetchScratchpad: (
    options?: FetchScratchpadOptions,
  ) => Promise<NotesStoreFetchResult<ScratchpadDocument>>;
}

export type PersistNotesCacheWriteResult<T> =
  | { readonly kind: 'scheduled' }
  | { readonly kind: 'completed'; readonly outcome: StoreWriteOutcome<T> }
  | { readonly kind: 'error'; readonly error: unknown };

interface InternalStepResult {
  readonly committed: boolean;
  readonly skipReason?: StoreWriteSkipReason;
  readonly writtenCount: number;
  readonly fencedDroppedCount: number;
  readonly staleDroppedCount: number;
  readonly droppedByFence: boolean;
  readonly evictedIds?: readonly string[];
}

// -----------------------------------------------------------------------------
// Shared HTTP, abort, and safe cache-write helpers
// -----------------------------------------------------------------------------

function createAbortError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

export function toNotesRequestError(
  result: { readonly error?: unknown; readonly response: Response },
  fallback: string,
): NotesRequestError {
  return new NotesRequestError(result.response.status, notesProblemMessage(result.error, fallback));
}

export function unwrapNotesResponse<T>(
  result: { readonly data?: T; readonly error?: unknown; readonly response: Response },
  fallback: string,
): T {
  if (result.response.ok && result.data !== undefined) {
    return result.data;
  }
  throw toNotesRequestError(result, fallback);
}

function extractLatestSeq(response: Response | undefined): bigint | undefined {
  return parseLatestSeq(response?.headers?.get(LATEST_SEQ_HEADER));
}

function mergePageLatestSeq(
  currentMin: bigint | undefined,
  nextSeq: bigint | undefined,
): bigint | undefined {
  if (nextSeq === undefined) {
    return currentMin;
  }
  if (currentMin === undefined) {
    return nextSeq;
  }
  return nextSeq < currentMin ? nextSeq : currentMin;
}

function formatLatestSeq(seq: bigint | undefined): string | null {
  return seq !== undefined ? seq.toString() : null;
}

function selectApiClient(
  deps: Pick<NotesFetchDeps, 'apiClient' | 'backgroundApiClient'>,
  clientMode: NotesStoreApiClientMode | undefined,
): OutpostApiClient {
  return clientMode === 'background' ? deps.backgroundApiClient : deps.apiClient;
}

function resolveWritePriority(
  options: NotesStoreFetchOptions | undefined,
  defaultForegroundPriority: CacheOperationPriority = 'background',
): CacheOperationPriority {
  if (options?.priority) {
    return options.priority;
  }
  if (options?.client === 'background') {
    return 'background';
  }
  return defaultForegroundPriority;
}

function makeEmptyCacheWrite(
  status: NotesStoreCacheWriteStatus,
  skipReason?: StoreWriteSkipReason,
): NotesStoreCacheWriteResult {
  return {
    status,
    committed: status === 'committed',
    ...(skipReason ? { skipReason } : {}),
    writtenCount: 0,
    fencedDroppedCount: 0,
    staleDroppedCount: 0,
    droppedByFence: false,
  };
}

function toCacheWriteResult(
  persisted: PersistNotesCacheWriteResult<InternalStepResult>,
): NotesStoreCacheWriteResult {
  if (persisted.kind === 'scheduled') {
    return makeEmptyCacheWrite('scheduled');
  }
  if (persisted.kind === 'error') {
    return makeEmptyCacheWrite('failed');
  }
  if (!persisted.outcome.ok) {
    return makeEmptyCacheWrite('skipped', persisted.outcome.reason);
  }
  const step = persisted.outcome.value;
  if (!step.committed) {
    return {
      status: 'skipped',
      committed: false,
      ...(step.skipReason ? { skipReason: step.skipReason } : {}),
      writtenCount: step.writtenCount,
      fencedDroppedCount: step.fencedDroppedCount,
      staleDroppedCount: step.staleDroppedCount,
      droppedByFence: step.droppedByFence,
      ...(step.evictedIds ? { evictedIds: step.evictedIds } : {}),
    };
  }
  return {
    status: 'committed',
    committed: true,
    writtenCount: step.writtenCount,
    fencedDroppedCount: step.fencedDroppedCount,
    staleDroppedCount: step.staleDroppedCount,
    droppedByFence: step.droppedByFence,
    ...(step.evictedIds ? { evictedIds: step.evictedIds } : {}),
  };
}

/**
 * Schedules or awaits a Notes local cache write on `StoreWriteQueue` while
 * containing non-disk-full SQLite errors so valid server responses are never
 * rejected by transient local cache write failures.
 */
export async function persistNotesCacheWriteSafely<T = void>(
  deps: Pick<NotesFetchDeps, 'core' | 'onBackgroundError'>,
  laneKey: string,
  background: boolean | undefined,
  task: (scope: StoreWriteLaneScope) => Promise<T>,
  opOptions: StoreWriteBaseOptions,
): Promise<PersistNotesCacheWriteResult<T>> {
  const { queue } = deps.core;
  if (background) {
    queue.schedule(laneKey, task, opOptions);
    return { kind: 'scheduled' };
  }
  try {
    const outcome = await queue.enqueue(laneKey, task, opOptions);
    return { kind: 'completed', outcome };
  } catch (error) {
    deps.onBackgroundError?.(error);
    return { kind: 'error', error };
  }
}

function normalizePositiveInt(raw: number | undefined, fallback: number, max?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  const floored = Math.max(1, Math.floor(raw));
  return max !== undefined ? Math.min(max, floored) : floored;
}

// -----------------------------------------------------------------------------
// 1. fetchFolderTree
// -----------------------------------------------------------------------------

interface FolderListingItem {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly has_subfolders?: boolean;
}

async function fetchSubfolders(
  apiClient: OutpostApiClient,
  parentId: string,
  signal: AbortSignal | undefined,
  treeLimit: number,
  onSeq: (seq: bigint | undefined) => void,
): Promise<FolderListingItem[]> {
  const out: FolderListingItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  do {
    if (signal?.aborted) {
      throw createAbortError();
    }
    const result = await apiClient.GET('/api/v1/drive/items', {
      signal,
      headers: { [MOBILE_REQUEST_PRIORITY_HEADER]: 'background' },
      params: {
        query: {
          parent_id: parentId,
          folders_only: true,
          ...(cursor ? { cursor } : {}),
        },
      },
    });
    if (result.response.status === 404) {
      // The folder vanished between levels: skip it and preserve the rest of the tree.
      return out;
    }
    const page = unwrapNotesResponse(result, 'Could not load Note folders.');
    onSeq(extractLatestSeq(result.response));
    for (const item of page.items ?? []) {
      if (item.kind === 'folder') {
        out.push({
          id: item.id,
          name: item.name,
          path: item.path,
          has_subfolders: item.has_subfolders,
        });
      }
    }
    if (out.length >= treeLimit) {
      break;
    }
    const nextCursor = page.has_more === false ? undefined : (page.next_cursor ?? undefined);
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  } while (cursor);

  return out;
}

export interface FetchNoteFolderTreeOnlineResult {
  readonly data: NoteFolderList;
  readonly latestSeq: string | null;
}

export async function fetchNoteFolderTreeOnline(
  apiClient: OutpostApiClient,
  options: {
    readonly signal?: AbortSignal;
    readonly treeLimit?: number;
    readonly concurrency?: number;
  } = {},
): Promise<FetchNoteFolderTreeOnlineResult> {
  const treeLimit = normalizePositiveInt(options.treeLimit, NOTE_FOLDER_TREE_LIMIT);
  const concurrency = normalizePositiveInt(
    options.concurrency,
    NOTE_FOLDER_LISTING_CONCURRENCY,
    16,
  );

  const rootResponse = await apiClient.GET('/api/v1/notes/folders', {
    signal: options.signal,
  });
  const list = unwrapNotesResponse(rootResponse, 'Could not load Note folders.');
  let minSeq = extractLatestSeq(rootResponse.response);

  const roots = list.items ?? [];
  const seen = new Set<string>(roots.map((folder) => folder.id));
  const inside: NoteFolder[] = [];
  let frontier: string[] = roots.map((folder) => folder.id);

  const onSeq = (seq: bigint | undefined) => {
    minSeq = mergePageLatestSeq(minSeq, seq);
  };

  while (frontier.length > 0 && seen.size < treeLimit) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    const next: string[] = [];
    for (let i = 0; i < frontier.length && seen.size < treeLimit; i += concurrency) {
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      const batch = frontier.slice(i, i + concurrency);
      const remainingBudget = Math.max(1, treeLimit - seen.size);
      const levels = await Promise.all(
        batch.map((id) => fetchSubfolders(apiClient, id, options.signal, remainingBudget, onSeq)),
      );
      for (const child of levels.flat()) {
        if (seen.has(child.id) || seen.size >= treeLimit) {
          continue;
        }
        seen.add(child.id);
        inside.push({ id: child.id, name: child.name, path: child.path });
        if (child.has_subfolders !== false) {
          next.push(child.id);
        }
      }
    }
    frontier = next;
  }

  return {
    data: { ...list, items: [...roots, ...inside] },
    latestSeq: formatLatestSeq(minSeq),
  };
}

export async function fetchNoteFolderTreeInStore(
  deps: NotesFetchDeps,
  options: FetchNoteFolderTreeOptions = {},
): Promise<NotesStoreFetchResult<NoteFolderList>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const { data: folderTree, latestSeq } = await fetchNoteFolderTreeOnline(apiClient, {
    signal: options.signal,
    treeLimit: options.treeLimit,
    concurrency: options.concurrency,
  });
  const now = options.now ?? new Date().toISOString();

  const persisted = await persistNotesCacheWriteSafely<InternalStepResult>(
    deps,
    NOTES_FOLDERS_WRITE_LANE,
    options.backgroundCacheWrite,
    async (scope) => {
      let skippedStale = false;
      const outcome = await scope.runTransaction(async (tx) => {
        skippedStale = false;
        if (deps.writeOrder.isMetadataStale(NOTES_FOLDERS_METADATA_KEY, fenceToken)) {
          skippedStale = true;
          return;
        }
        await writeCachedNoteFolderTreeTx(tx, folderTree, now);
      });

      if (!outcome.ok) {
        return {
          committed: false,
          skipReason: outcome.reason,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 0,
          droppedByFence: false,
        };
      }

      if (skippedStale) {
        return {
          committed: false,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 1,
          droppedByFence: false,
        };
      }

      deps.writeOrder.recordMetadataCommitted(NOTES_FOLDERS_METADATA_KEY, fenceToken);

      return {
        committed: true,
        writtenCount: folderTree.items?.length ?? 0,
        fencedDroppedCount: 0,
        staleDroppedCount: 0,
        droppedByFence: false,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
    },
  );

  return {
    data: folderTree,
    latestSeq,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

// -----------------------------------------------------------------------------
// 2. fetchNotesPage
// -----------------------------------------------------------------------------

export async function fetchNotesPageInStore(
  deps: Pick<NotesFetchDeps, 'apiClient' | 'backgroundApiClient' | 'getCapabilities'>,
  options: FetchNotesPageOptions,
): Promise<NotesStoreFetchResult<NoteList>> {
  const apiClient = selectApiClient(deps, options.client);
  const effectiveCapabilities =
    options.capabilities !== undefined ? options.capabilities : deps.getCapabilities?.();

  const serverRecent =
    options.request.scopeId === RECENT_NOTES_SCOPE
      ? (options.request.serverRecent ??
        hasCapability(effectiveCapabilities, MOBILE_CAPABILITIES.NOTES_RECENT_VIEW))
      : false;

  const resolvedRequest: NotesListRequest = {
    ...options.request,
    serverRecent,
  };

  const rawCursor = options.cursor?.trim() ?? '';
  const serverCursor = rawCursor && !isLocalCacheCursor(rawCursor) ? rawCursor : undefined;
  const baseQuery = buildNotesListQueryParams(resolvedRequest, serverCursor);
  const query =
    options.limit !== undefined && Number.isFinite(options.limit)
      ? { ...baseQuery, limit: Math.max(1, Math.floor(options.limit)) }
      : baseQuery;

  const response = await apiClient.GET('/api/v1/notes', {
    signal: options.signal,
    params: { query },
  });

  const page = unwrapNotesResponse(response, 'Could not load notes.');
  return {
    data: page,
    latestSeq: formatLatestSeq(extractLatestSeq(response.response)),
    cacheWrite: makeEmptyCacheWrite('none'),
  };
}

// -----------------------------------------------------------------------------
// 3. fetchTags
// -----------------------------------------------------------------------------

export async function fetchNoteTagsInStore(
  deps: Pick<NotesFetchDeps, 'apiClient' | 'backgroundApiClient'>,
  options: FetchNoteTagsOptions = {},
): Promise<NotesStoreFetchResult<NotesTagCount[]>> {
  const apiClient = selectApiClient(deps, options.client);
  const limit = normalizePositiveInt(options.limit, NOTES_TAGS_FETCH_LIMIT);

  const response = await apiClient.GET('/api/v1/notes/tags', {
    signal: options.signal,
    params: {
      query: {
        sort: 'count',
        limit,
      },
    },
  });

  const payload = unwrapNotesResponse(response, 'Could not load tags.');
  const tags: NotesTagCount[] = (payload.items ?? []).map((tag) => ({
    tag: tag.path,
    count: tag.count,
  }));

  return {
    data: tags,
    latestSeq: formatLatestSeq(extractLatestSeq(response.response)),
    cacheWrite: makeEmptyCacheWrite('none'),
  };
}

// -----------------------------------------------------------------------------
// 4. fetchNote (optional write-through + confirmed single-Note 404 eviction/fence)
// -----------------------------------------------------------------------------

export async function fetchNoteInStore(
  deps: NotesFetchDeps,
  options: FetchNoteOptions,
): Promise<NotesStoreFetchResult<NoteDocument>> {
  const cleanId = options.noteId.trim();
  if (!cleanId) {
    throw new NotesRequestError(400, 'Note ID is required.');
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const response = await apiClient.GET('/api/v1/notes/{id}', {
    signal: options.signal,
    params: { path: { id: cleanId } },
  });

  if (!response.response.ok || response.data === undefined) {
    const requestError = toNotesRequestError(response, 'Could not open this note.');

    if (requestError.status === 404 && !deps.writeOrder.isStale(cleanId, fenceToken)) {
      // Synchronously fence `'notes'` BEFORE awaiting SQLite eviction so any
      // concurrent in-flight fetch/hydration (including one started after a
      // cache rebuild) captured prior to this 404 cannot resurrect the deleted
      // Note. The SQLite eviction itself remains guarded by `expectedGeneration`.
      const fenceEpoch = fences.fenceId('notes', cleanId);

      await persistNotesCacheWriteSafely(
        deps,
        NOTES_DEFAULT_WRITE_LANE,
        false,
        async (scope) => {
          await scope.runTransaction(async (tx) => {
            if (deps.writeOrder.isStale(cleanId, fenceEpoch)) {
              return;
            }
            await evictNotesTx(tx, [cleanId], { clearRecents: true });
          });
        },
        {
          expectedGeneration,
          priority: resolveWritePriority(options, 'normal'),
          diskFullGuard: options.diskFullGuard,
          useFtsLane: true,
        },
      );
    }

    throw requestError;
  }

  const doc = response.data;
  const latestSeq = formatLatestSeq(extractLatestSeq(response.response));

  if (options.writeThrough === false) {
    return {
      data: doc,
      latestSeq,
      cacheWrite: makeEmptyCacheWrite('none'),
    };
  }

  const now = options.now ?? new Date().toISOString();
  const effectiveMaxBytes = normalizeOfflineNotesMaxBytes(options.maxBytes ?? deps.maxBytes);
  const openedAtMs =
    options.openedAtMs !== undefined && Number.isFinite(options.openedAtMs)
      ? Math.max(0, Math.floor(options.openedAtMs))
      : 0;
  const targetId = doc.id.trim() || cleanId;

  const persisted = await persistNotesCacheWriteSafely<InternalStepResult>(
    deps,
    NOTES_DEFAULT_WRITE_LANE,
    options.backgroundCacheWrite,
    async (scope) => {
      let committedId: string | null = null;
      let writtenCount = 0;
      let fencedDroppedCount = 0;
      let staleDroppedCount = 0;
      let evictedIds: string[] = [];

      const outcome = await scope.runTransaction(async (tx) => {
        committedId = null;
        writtenCount = 0;
        fencedDroppedCount = 0;
        staleDroppedCount = 0;
        evictedIds = [];

        if (cleanId !== targetId && fences.isIdFenced('notes', cleanId, fenceToken)) {
          fencedDroppedCount = 1;
          return;
        }
        if (cleanId !== targetId && deps.writeOrder.isRowWriteStale(cleanId, fenceToken)) {
          staleDroppedCount = 1;
          return;
        }

        const eligible = filterWriteEligibleNotes({
          items: [doc],
          writeToken: fenceToken,
          fences,
          writeOrder: deps.writeOrder,
          extractId: () => targetId,
        });
        fencedDroppedCount = eligible.fencedDropped.length;
        staleDroppedCount = eligible.staleDropped.length;
        if (eligible.kept.length === 0) {
          return;
        }

        const existing = await readOfflineNoteRowTx(tx, targetId);
        const tags = extractNoteTagsFromMarkdown(doc.content);
        const upsertResult = await upsertNotesOfflineTextTx(
          tx,
          [
            {
              noteId: targetId,
              title: doc.title,
              name: doc.name,
              path: doc.path,
              relPath: doc.in_note_folder
                ? (doc.rel_path ?? existing?.relPath ?? '')
                : (doc.rel_path ?? ''),
              parentId:
                doc.parent_id !== undefined
                  ? doc.parent_id
                  : doc.in_note_folder
                    ? (existing?.parentId ?? null)
                    : null,
              noteFolderId: doc.in_note_folder
                ? (doc.note_folder_id ?? existing?.noteFolderId ?? null)
                : (doc.note_folder_id ?? null),
              inNoteFolder: doc.in_note_folder,
              pinned: existing?.pinned ?? false,
              tags,
              headings: existing?.headings ?? [],
              content: doc.content,
              contentBytes: utf8NoteByteLength(doc.content),
              etag: doc.etag,
              modifiedAt: doc.modified_at,
              lastOpenedMs: Math.max(existing?.lastOpenedMs ?? 0, openedAtMs),
            },
          ],
          { maxBytes: effectiveMaxBytes, now },
        );

        evictedIds = upsertResult.evictedIds;
        writtenCount = evictedIds.includes(targetId) ? 0 : 1;
        committedId = targetId;
      });

      if (!outcome.ok) {
        return {
          committed: false,
          skipReason: outcome.reason,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 0,
          droppedByFence: false,
        };
      }

      if (committedId === null) {
        return {
          committed: false,
          writtenCount: 0,
          fencedDroppedCount,
          staleDroppedCount,
          droppedByFence: fencedDroppedCount > 0,
        };
      }

      // Record write-order epoch and supersede earlier fences strictly AFTER commit.
      // LRU-evicted rows (`evictedIds`) are never fenced.
      deps.writeOrder.recordCommitted([committedId], fenceToken);
      fences.supersedeId('notes', committedId, fenceToken);

      return {
        committed: true,
        writtenCount,
        fencedDroppedCount: 0,
        staleDroppedCount: 0,
        droppedByFence: false,
        ...(evictedIds.length > 0 ? { evictedIds } : {}),
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'normal'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  return {
    data: doc,
    latestSeq,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

// -----------------------------------------------------------------------------
// 5. fetchScratchpad
// -----------------------------------------------------------------------------

export async function fetchScratchpadInStore(
  deps: Pick<
    NotesFetchDeps,
    'core' | 'apiClient' | 'backgroundApiClient' | 'writeOrder' | 'onBackgroundError'
  >,
  options: FetchScratchpadOptions = {},
): Promise<NotesStoreFetchResult<ScratchpadDocument>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const response = await apiClient.GET('/api/v1/notes/scratchpad', {
    signal: options.signal,
  });

  const doc = unwrapNotesResponse(response, 'Could not load Scratchpad.');
  const latestSeq = formatLatestSeq(extractLatestSeq(response.response));

  if (!isScratchpadDocument(doc)) {
    return {
      data: doc,
      latestSeq,
      cacheWrite: makeEmptyCacheWrite('skipped'),
    };
  }

  const now = options.now ?? new Date().toISOString();

  const persisted = await persistNotesCacheWriteSafely<InternalStepResult>(
    deps,
    NOTES_SCRATCHPAD_WRITE_LANE,
    options.backgroundCacheWrite,
    async (scope) => {
      let skippedStale = false;
      const outcome = await scope.runTransaction(async (tx) => {
        skippedStale = false;
        if (deps.writeOrder.isMetadataStale(NOTES_SCRATCHPAD_METADATA_KEY, fenceToken)) {
          skippedStale = true;
          return;
        }
        await writeCachedScratchpadTx(tx, doc, now);
      });

      if (!outcome.ok) {
        return {
          committed: false,
          skipReason: outcome.reason,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 0,
          droppedByFence: false,
        };
      }

      if (skippedStale) {
        return {
          committed: false,
          writtenCount: 0,
          fencedDroppedCount: 0,
          staleDroppedCount: 1,
          droppedByFence: false,
        };
      }

      deps.writeOrder.recordMetadataCommitted(NOTES_SCRATCHPAD_METADATA_KEY, fenceToken);

      return {
        committed: true,
        writtenCount: 1,
        fencedDroppedCount: 0,
        staleDroppedCount: 0,
        droppedByFence: false,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'normal'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
    },
  );

  return {
    data: doc,
    latestSeq,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

export function createNotesFetchOperations(deps: NotesFetchDeps): NotesFetchOperations {
  return Object.freeze({
    fetchFolderTree: (options?: FetchNoteFolderTreeOptions) =>
      fetchNoteFolderTreeInStore(deps, options),
    fetchNotesPage: (options: FetchNotesPageOptions) => fetchNotesPageInStore(deps, options),
    fetchTags: (options?: FetchNoteTagsOptions) => fetchNoteTagsInStore(deps, options),
    fetchNote: (options: FetchNoteOptions) => fetchNoteInStore(deps, options),
    fetchScratchpad: (options?: FetchScratchpadOptions) => fetchScratchpadInStore(deps, options),
  });
}
