import type { components } from '@outpost/api-client';

import {
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  extractNoteTagsFromMarkdown,
  type NoteHeadingRecord,
} from '../../notes';
import type { CacheOperationPriority } from '../../storage/cache-db';
import type { DiskFullGuard } from '../../storage/disk-full';
import type { StoreCoreBundle } from '../core/index';
import type {
  StoreSyncReconcileDelegate,
  StoreSyncReconcileDelegateContext,
  StoreSyncReconcileDelegateResult,
} from '../core/reconcile-coordinator';
import type { FenceToken } from '../core/tombstone-fence';
import type { StoreSyncChange, StoreWriteOutcome, StoreWriteSkipReason } from '../core/types';
import {
  DEFAULT_STORE_WRITE_CHUNK_SIZE,
  type StoreWriteBaseOptions,
  type StoreWriteLaneScope,
} from '../core/write-queue';
import {
  NOTES_DEFAULT_WRITE_LANE,
  dedupeNoteIds,
  evictNotesTx,
  normalizeOfflineNotesMaxBytes,
  readOfflineNoteRowTx,
  setNotesPinnedTx,
  touchNoteOpenedTx,
  upsertNotesOfflineTextTx,
  type NoteOfflineUpsertInput,
} from './notes-sqlite';
import type { NotesWriteOrderTracker } from './notes-write-epoch';

export type NoteDocument = components['schemas']['NoteDocument'];

export interface NotesProjectionsReconcileDeps {
  readonly core: StoreCoreBundle;
  readonly writeOrder: NotesWriteOrderTracker;
  /** Default offline Markdown storage cap (defaults to `DEFAULT_OFFLINE_NOTES_MAX_BYTES`). */
  readonly maxBytes?: number;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface WriteNoteDocumentOptions {
  /** Optional timestamp (epoch ms) merged via `MAX(last_opened_ms, openedAtMs)`. */
  readonly openedAtMs?: number;
  /** Explicit pinned override; when omitted, preserves existing cached `pinned` (default `false`). */
  readonly pinned?: boolean;
  /** Explicit tags override; when omitted, derives tags via `extractNoteTagsFromMarkdown(doc.content)`. */
  readonly tags?: readonly string[];
  /** Explicit headings override; when omitted, preserves existing cached `headings`. */
  readonly headings?: readonly NoteHeadingRecord[];
  /**
   * Monotonic pre-dispatch fence token used for `'notes'` tombstone checks and
   * post-commit `supersedeId`. Defaults to capturing a fresh token at entry.
   */
  readonly fenceToken?: FenceToken;
  /**
   * Explicit write-order epoch token. When omitted, defaults to a fresh
   * response/commit-time token if `confirmedMutation` is `true`, otherwise
   * reuses `fenceToken` (so slow GET write-throughs cannot overwrite newer writes).
   */
  readonly writeToken?: FenceToken;
  /**
   * Set `true` for confirmed server mutations (`saveNote`, `createNote`,
   * `renameNote`) so write-order recording uses a response/commit-time token
   * while tombstone checks still use the pre-dispatch `fenceToken`.
   */
  readonly confirmedMutation?: boolean;
  readonly expectedGeneration?: number;
  readonly maxBytes?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly backgroundCacheWrite?: boolean;
  readonly now?: string;
}

export interface WriteNoteDocumentResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly scheduled?: boolean;
  readonly written: boolean;
  readonly droppedByFence: boolean;
  readonly droppedByStale: boolean;
  readonly evictedIds: readonly string[];
  readonly invalidDocument?: boolean;
}

export interface TouchNoteOpenedOptions {
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface UpsertOfflineNotesOptions {
  /**
   * Monotonic fence token checked against `'notes'` tombstones and passed to
   * post-commit `supersedeId`. Offline Trash Undo restores pass a fresh
   * post-delete token (or omit it to capture one now) so Undo supersedes the
   * delete fence strictly after commit.
   */
  readonly fenceToken?: FenceToken;
  /**
   * Optional explicit write-order epoch token. Defaults to a fresh
   * response/commit-time token when `confirmedMutation` is `true`, otherwise
   * reuses `fenceToken`.
   */
  readonly writeToken?: FenceToken;
  readonly confirmedMutation?: boolean;
  readonly expectedGeneration?: number;
  readonly maxBytes?: number;
  readonly chunkSize?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly backgroundCacheWrite?: boolean;
  readonly now?: string;
}

export interface UpsertOfflineNotesResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly scheduled?: boolean;
  readonly writtenCount: number;
  readonly fencedDroppedCount: number;
  readonly staleDroppedCount: number;
  readonly droppedByFence: boolean;
  readonly evictedIds: readonly string[];
}

export interface SetNotesPinnedOptions {
  /** Pre-dispatch fence token for tombstone checks (defaults to capturing a fresh token). */
  readonly fenceToken?: FenceToken;
  /**
   * Write-order epoch token recorded post-commit for eligible IDs (defaults to a
   * fresh response/commit-time token so older in-flight batches cannot revert
   * the pin toggle).
   */
  readonly writeToken?: FenceToken;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface SetNotesPinnedResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly updatedCount: number;
  readonly droppedByFenceCount: number;
  readonly droppedByStaleCount: number;
}

export interface EvictNotesOptions {
  /** When `true` (default), synchronously fences evicted Note IDs in `'notes'`. */
  readonly fence?: boolean;
  /** When `true` (default), removes matching `recent_opened_items` (`pillar = 'notes'`) atomically first. */
  readonly clearRecents?: boolean;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface ProjectReplayedNoteInput {
  /** Resolved server Note ID (`itm_...`). */
  readonly noteId: string;
  /**
   * Authoritative Markdown content to store, when known from the replay payload,
   * server response, or 412 retry GET. When `null`/`undefined` (for example a
   * `NOTE_RETITLE` PATCH response omitting `content`), falls back to the cached
   * row's content inside the transaction (skipping write if uncached).
   *
   * Do NOT pass cached `existing.content` here when PATCH omitted the body
   * unless `updateVersionFromResponse: false` is also set explicitly; passing
   * `null`/`undefined` lets the transaction evaluate `ifMatchUsed` safely.
   */
  readonly content?: string | null;
  /** Strong ETag from response header or body. */
  readonly etag?: string | null;
  /** Raw JSON response body from the server (`POST`, `PUT`, `PATCH`, or `GET`). */
  readonly raw?: unknown;
  /**
   * Explicit override for whether the response's `etag` and `modified_at` may
   * replace the cached row's version fields. When omitted, automatically stamps
   * response version if authoritative body text is present OR if `ifMatchUsed`
   * matches the cached row's `etag` inside the transaction.
   */
  readonly updateVersionFromResponse?: boolean;
  /**
   * `If-Match` ETag sent with a `NOTE_RETITLE` PATCH when the server omitted
   * `content`, compared atomically against `existing.etag` inside SQLite.
   */
  readonly ifMatchUsed?: string | null;
  /** Fallback ISO timestamp when neither response `modified_at` nor `existing.modifiedAt` is present. */
  readonly fallbackNowIso?: string;
}

export interface ProjectReplayedNoteOptions {
  /** Monotonic fence token captured strictly before dispatching the replay HTTP request. */
  readonly fenceToken: FenceToken;
  /** Cache rebuild generation captured strictly before dispatching the replay HTTP request. */
  readonly expectedGeneration: number;
  /** Optional explicit response/commit-time write-order token (defaults to capturing a fresh token now). */
  readonly writeToken?: FenceToken;
  readonly maxBytes?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface ProjectReplayedNoteResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly written: boolean;
  readonly droppedByFence: boolean;
  readonly droppedByStale: boolean;
  readonly skippedIncomplete?: boolean;
  readonly versionUpdatedFromResponse: boolean;
  readonly evictedIds: readonly string[];
}

export interface NotesSyncReconcileDelegateDeps {
  readonly writeOrder: NotesWriteOrderTracker;
}

export interface NotesProjectionOperations {
  readonly writeNoteDocument: (
    doc: NoteDocument,
    options?: WriteNoteDocumentOptions,
  ) => Promise<WriteNoteDocumentResult>;
  readonly upsertOfflineNotes: (
    records: readonly NoteOfflineUpsertInput[],
    options?: UpsertOfflineNotesOptions,
  ) => Promise<UpsertOfflineNotesResult>;
  readonly touchNoteOpened: (
    noteId: string,
    openedAtMs?: number,
    options?: TouchNoteOpenedOptions,
  ) => Promise<boolean>;
  readonly setNotesPinned: (
    noteIds: readonly string[] | string,
    pinned: boolean,
    options?: SetNotesPinnedOptions,
  ) => Promise<SetNotesPinnedResult>;
  readonly evictNotes: (
    noteIds: readonly string[] | string,
    options?: EvictNotesOptions,
  ) => Promise<number>;
  readonly recordExternalNoteWrite: (noteIds: readonly string[], writeToken: FenceToken) => void;
  readonly projectReplayedNote: (
    input: ProjectReplayedNoteInput,
    options: ProjectReplayedNoteOptions,
  ) => Promise<ProjectReplayedNoteResult>;
  readonly reconcileSyncChanges: StoreSyncReconcileDelegate;
}

type PersistNotesCacheWriteResult<T> =
  | { readonly kind: 'scheduled' }
  | { readonly kind: 'completed'; readonly outcome: StoreWriteOutcome<T> }
  | { readonly kind: 'error'; readonly error: unknown };

async function persistNotesCacheWriteSafely<T = void>(
  deps: Pick<NotesProjectionsReconcileDeps, 'core' | 'onBackgroundError'>,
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

function normalizeOpenedAtMs(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return 0;
  }
  return Math.max(0, Math.floor(raw));
}

function resolveMaxBytes(
  deps: Pick<NotesProjectionsReconcileDeps, 'maxBytes'>,
  override?: number,
): number {
  return normalizeOfflineNotesMaxBytes(override ?? deps.maxBytes ?? DEFAULT_OFFLINE_NOTES_MAX_BYTES);
}

function makeWriteNoteDocumentResult(
  overrides?: Partial<WriteNoteDocumentResult>,
): WriteNoteDocumentResult {
  return {
    ok: overrides?.ok ?? true,
    skipped: overrides?.skipped ?? false,
    stoppedReason: overrides?.stoppedReason ?? null,
    ...(overrides?.error !== undefined ? { error: overrides.error } : {}),
    ...(overrides?.scheduled ? { scheduled: true } : {}),
    written: overrides?.written ?? false,
    droppedByFence: overrides?.droppedByFence ?? false,
    droppedByStale: overrides?.droppedByStale ?? false,
    evictedIds: overrides?.evictedIds ?? [],
    ...(overrides?.invalidDocument ? { invalidDocument: true } : {}),
  };
}

/**
 * Writes a `NoteDocument` through to `notes_offline_text` inside a
 * `useFtsLane: true` transaction on the shared `StoreWriteQueue`, preserving
 * existing `pinned` (unless explicitly supplied) and `MAX(last_opened_ms,
 * openedAtMs)`, deriving Markdown tags when omitted, enforcing the `maxBytes`
 * LRU cap (without fencing LRU-evicted rows), checking `'notes'` tombstones
 * with pre-dispatch `fenceToken`, recording response/commit-time write order on
 * confirmed mutations, and superseding prior `'notes'` fences strictly after
 * commit.
 */
export async function writeNoteDocumentInStore(
  deps: NotesProjectionsReconcileDeps,
  doc: NoteDocument,
  options?: WriteNoteDocumentOptions,
): Promise<WriteNoteDocumentResult> {
  if (
    !doc ||
    typeof doc.id !== 'string' ||
    doc.id.trim().length === 0 ||
    typeof doc.content !== 'string'
  ) {
    return makeWriteNoteDocumentResult({ ok: false, written: false, invalidDocument: true });
  }

  const noteId = doc.id.trim();
  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options?.fenceToken ?? fences.captureFetchToken();
  const writeOrderToken =
    options?.writeToken ??
    (options?.confirmedMutation ? fences.captureFetchToken() : fenceToken);
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const now = options?.now ?? new Date().toISOString();
  const maxBytes = resolveMaxBytes(deps, options?.maxBytes);
  const openedAtMs = normalizeOpenedAtMs(options?.openedAtMs);

  const persisted = await persistNotesCacheWriteSafely<WriteNoteDocumentResult>(
    deps,
    NOTES_DEFAULT_WRITE_LANE,
    options?.backgroundCacheWrite,
    async (scope) => {
      let droppedByFence = false;
      let droppedByStale = false;
      let evictedIds: string[] = [];
      let retained = false;

      const outcome = await scope.runTransaction(async (tx) => {
        droppedByFence = false;
        droppedByStale = false;
        evictedIds = [];
        retained = false;

        if (fences.isIdFenced('notes', noteId, fenceToken)) {
          droppedByFence = true;
          return;
        }
        if (deps.writeOrder.isRowWriteStale(noteId, writeOrderToken)) {
          droppedByStale = true;
          return;
        }

        const existing = await readOfflineNoteRowTx(tx, noteId);
        const tags =
          options?.tags !== undefined
            ? options.tags
            : extractNoteTagsFromMarkdown(doc.content);
        const record: NoteOfflineUpsertInput = {
          noteId,
          title: doc.title,
          name: doc.name,
          path: doc.path,
          relPath: doc.rel_path ?? existing?.relPath ?? '',
          parentId:
            doc.parent_id !== undefined ? doc.parent_id || null : (existing?.parentId ?? null),
          noteFolderId:
            doc.note_folder_id !== undefined
              ? doc.note_folder_id || null
              : (existing?.noteFolderId ?? null),
          inNoteFolder:
            typeof doc.in_note_folder === 'boolean'
              ? doc.in_note_folder
              : (existing?.inNoteFolder ?? true),
          pinned: options?.pinned !== undefined ? options.pinned : (existing?.pinned ?? false),
          tags,
          headings: options?.headings !== undefined ? options.headings : (existing?.headings ?? []),
          content: doc.content,
          etag: doc.etag ?? existing?.etag ?? '',
          modifiedAt: doc.modified_at ?? existing?.modifiedAt ?? now,
          lastOpenedMs: Math.max(existing?.lastOpenedMs ?? 0, openedAtMs),
        };

        const budget = await upsertNotesOfflineTextTx(tx, [record], { maxBytes, now });
        evictedIds = budget.evictedIds;
        retained = !evictedIds.includes(noteId);
      });

      if (!outcome.ok) {
        return makeWriteNoteDocumentResult({
          ok: false,
          skipped: true,
          stoppedReason: outcome.reason,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        });
      }
      if (droppedByFence) {
        return makeWriteNoteDocumentResult({ ok: true, written: false, droppedByFence: true });
      }
      if (droppedByStale) {
        return makeWriteNoteDocumentResult({ ok: true, written: false, droppedByStale: true });
      }

      if (retained) {
        deps.writeOrder.recordCommitted([noteId], writeOrderToken);
        fences.supersedeId('notes', noteId, fenceToken);
      }

      return makeWriteNoteDocumentResult({
        ok: true,
        written: retained,
        evictedIds,
      });
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'scheduled') {
    return makeWriteNoteDocumentResult({ ok: true, scheduled: true, written: false });
  }
  if (persisted.kind === 'error') {
    return makeWriteNoteDocumentResult({ ok: false, error: persisted.error, written: false });
  }
  if (!persisted.outcome.ok) {
    return makeWriteNoteDocumentResult({
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
    });
  }
  return persisted.outcome.value;
}

/**
 * Monotonically advances `last_opened_ms` via `MAX(last_opened_ms, ?)` inside
 * the shared write queue (fire-and-forget safe, disk-full guarded, rebuild-safe).
 * Never bumps write-order epochs so concurrent body hydrations still commit.
 */
export async function touchNoteOpenedInStore(
  deps: Pick<NotesProjectionsReconcileDeps, 'core' | 'onBackgroundError'>,
  noteId: string,
  openedAtMs: number = Date.now(),
  options?: TouchNoteOpenedOptions,
): Promise<boolean> {
  const cleanId = noteId.trim();
  if (!cleanId) {
    return false;
  }

  const { queue } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const priority: CacheOperationPriority = options?.priority ?? 'background';

  const persisted = await persistNotesCacheWriteSafely<boolean>(
    deps,
    NOTES_DEFAULT_WRITE_LANE,
    false,
    async (scope) => {
      const outcome = await scope.runTransaction((tx) => touchNoteOpenedTx(tx, cleanId, openedAtMs));
      return outcome.ok ? outcome.value : false;
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind !== 'completed' || !persisted.outcome.ok) {
    return false;
  }
  return persisted.outcome.value;
}

function dedupeNoteUpsertsLastWins(
  records: readonly NoteOfflineUpsertInput[],
): NoteOfflineUpsertInput[] {
  if (records.length === 0) {
    return [];
  }
  const lastIndexById = new Map<string, number>();
  for (let i = 0; i < records.length; i += 1) {
    const id = records[i]?.noteId?.trim();
    if (id) {
      lastIndexById.set(id, i);
    }
  }
  const out: NoteOfflineUpsertInput[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    const id = record?.noteId?.trim();
    if (record && id && lastIndexById.get(id) === i) {
      out.push(record);
    }
  }
  return out;
}

function makeUpsertOfflineNotesResult(
  overrides?: Partial<UpsertOfflineNotesResult>,
): UpsertOfflineNotesResult {
  return {
    ok: overrides?.ok ?? true,
    skipped: overrides?.skipped ?? false,
    stoppedReason: overrides?.stoppedReason ?? null,
    ...(overrides?.error !== undefined ? { error: overrides.error } : {}),
    ...(overrides?.scheduled ? { scheduled: true } : {}),
    writtenCount: overrides?.writtenCount ?? 0,
    fencedDroppedCount: overrides?.fencedDroppedCount ?? 0,
    staleDroppedCount: overrides?.staleDroppedCount ?? 0,
    droppedByFence: overrides?.droppedByFence ?? (overrides?.fencedDroppedCount ?? 0) > 0,
    evictedIds: overrides?.evictedIds ?? [],
  };
}

function makeSetNotesPinnedResult(
  overrides?: Partial<SetNotesPinnedResult>,
): SetNotesPinnedResult {
  return {
    ok: overrides?.ok ?? true,
    skipped: overrides?.skipped ?? false,
    stoppedReason: overrides?.stoppedReason ?? null,
    ...(overrides?.error !== undefined ? { error: overrides.error } : {}),
    updatedCount: overrides?.updatedCount ?? 0,
    droppedByFenceCount: overrides?.droppedByFenceCount ?? 0,
    droppedByStaleCount: overrides?.droppedByStaleCount ?? 0,
  };
}

/**
 * Upserts full `NoteOfflineUpsertInput` / `NoteOfflineRecord` rows inside
 * bounded `useFtsLane: true` chunked transactions on the shared
 * `StoreWriteQueue`, enforcing rebuild generation, `'notes'` tombstone fences,
 * per-ID write-order epochs, and the `maxBytes` LRU cap.
 *
 * Offline Trash Undo restores pass a fresh post-delete `fenceToken` (or omit
 * it to capture one now) so the committed write supersedes the delete fence
 * strictly after commit.
 */
export async function upsertOfflineNotesInStore(
  deps: NotesProjectionsReconcileDeps,
  records: readonly NoteOfflineUpsertInput[],
  options?: UpsertOfflineNotesOptions,
): Promise<UpsertOfflineNotesResult> {
  const deduped = dedupeNoteUpsertsLastWins(records);
  if (deduped.length === 0) {
    return makeUpsertOfflineNotesResult();
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options?.fenceToken ?? fences.captureFetchToken();
  const writeOrderToken =
    options?.writeToken ??
    (options?.confirmedMutation ? fences.captureFetchToken() : fenceToken);
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const now = options?.now ?? new Date().toISOString();
  const maxBytes = resolveMaxBytes(deps, options?.maxBytes);

  const persisted = await persistNotesCacheWriteSafely<UpsertOfflineNotesResult>(
    deps,
    NOTES_DEFAULT_WRITE_LANE,
    options?.backgroundCacheWrite,
    async (scope) => {
      let totalWritten = 0;
      let totalFencedDropped = 0;
      let totalStaleDropped = 0;
      const allEvictedIds: string[] = [];

      let pendingKeptIds: string[] = [];
      let pendingFencedDropped = 0;
      let pendingStaleDropped = 0;
      let pendingEvictedIds: string[] = [];

      const chunked = await scope.runChunked({
        items: deduped,
        chunkSize: options?.chunkSize ?? DEFAULT_STORE_WRITE_CHUNK_SIZE,
        writeChunk: async (tx, chunk) => {
          pendingKeptIds = [];
          pendingFencedDropped = 0;
          pendingStaleDropped = 0;
          pendingEvictedIds = [];

          const kept: NoteOfflineUpsertInput[] = [];
          for (const item of chunk) {
            const id = item.noteId.trim();
            if (!id) {
              continue;
            }
            if (fences.isIdFenced('notes', id, fenceToken)) {
              pendingFencedDropped += 1;
              continue;
            }
            if (deps.writeOrder.isRowWriteStale(id, writeOrderToken)) {
              pendingStaleDropped += 1;
              continue;
            }
            kept.push(item);
          }

          if (kept.length > 0) {
            const budget = await upsertNotesOfflineTextTx(tx, kept, { maxBytes, now });
            pendingEvictedIds = budget.evictedIds;
            const evictedSet = new Set(budget.evictedIds);
            pendingKeptIds = kept
              .map((item) => item.noteId.trim())
              .filter((id) => !evictedSet.has(id));
          }
        },
        onChunkCommitted: () => {
          totalWritten += pendingKeptIds.length;
          totalFencedDropped += pendingFencedDropped;
          totalStaleDropped += pendingStaleDropped;
          if (pendingEvictedIds.length > 0) {
            allEvictedIds.push(...pendingEvictedIds);
          }
          if (pendingKeptIds.length > 0) {
            deps.writeOrder.recordCommitted(pendingKeptIds, writeOrderToken);
            for (const id of pendingKeptIds) {
              fences.supersedeId('notes', id, fenceToken);
            }
          }
        },
      });

      if (!chunked.ok) {
        return makeUpsertOfflineNotesResult({
          ok: false,
          skipped: true,
          stoppedReason: chunked.stoppedReason,
          ...(chunked.error !== undefined ? { error: chunked.error } : {}),
          writtenCount: totalWritten,
          fencedDroppedCount: totalFencedDropped,
          staleDroppedCount: totalStaleDropped,
          evictedIds: dedupeNoteIds(allEvictedIds),
        });
      }

      return makeUpsertOfflineNotesResult({
        ok: true,
        writtenCount: totalWritten,
        fencedDroppedCount: totalFencedDropped,
        staleDroppedCount: totalStaleDropped,
        evictedIds: dedupeNoteIds(allEvictedIds),
      });
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'scheduled') {
    return makeUpsertOfflineNotesResult({ ok: true, scheduled: true });
  }
  if (persisted.kind === 'error') {
    return makeUpsertOfflineNotesResult({ ok: false, error: persisted.error });
  }
  if (!persisted.outcome.ok) {
    return makeUpsertOfflineNotesResult({
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
    });
  }
  return persisted.outcome.value;
}

/**
 * Updates `pinned` in place in `notes_offline_text` inside the shared write
 * queue (`useFtsLane: true`), skipping fenced or stale IDs and recording per-ID
 * write-order epochs strictly after commit so older in-flight hydrations cannot
 * revert the pin toggle. Never supersedes delete fences.
 */
export async function setNotesPinnedInStore(
  deps: NotesProjectionsReconcileDeps,
  noteIds: readonly string[] | string,
  pinned: boolean,
  options?: SetNotesPinnedOptions,
): Promise<SetNotesPinnedResult> {
  const ids = dedupeNoteIds(typeof noteIds === 'string' ? [noteIds] : noteIds);
  if (ids.length === 0) {
    return makeSetNotesPinnedResult();
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fenceToken = options?.fenceToken ?? fences.captureFetchToken();
  const writeOrderToken = options?.writeToken ?? fences.captureFetchToken();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';

  const persisted = await persistNotesCacheWriteSafely<SetNotesPinnedResult>(
    deps,
    NOTES_DEFAULT_WRITE_LANE,
    false,
    async (scope) => {
      let eligibleIds: string[] = [];
      let droppedByFenceCount = 0;
      let droppedByStaleCount = 0;
      let updatedCount = 0;

      const outcome = await scope.runTransaction(async (tx) => {
        eligibleIds = [];
        droppedByFenceCount = 0;
        droppedByStaleCount = 0;
        updatedCount = 0;

        for (const id of ids) {
          if (fences.isIdFenced('notes', id, fenceToken)) {
            droppedByFenceCount += 1;
            continue;
          }
          if (deps.writeOrder.isStale(id, writeOrderToken)) {
            droppedByStaleCount += 1;
            continue;
          }
          eligibleIds.push(id);
        }

        if (eligibleIds.length > 0) {
          updatedCount = await setNotesPinnedTx(tx, eligibleIds, pinned);
        }
      });

      if (!outcome.ok) {
        return makeSetNotesPinnedResult({
          ok: false,
          skipped: true,
          stoppedReason: outcome.reason,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        });
      }

      if (eligibleIds.length > 0) {
        deps.writeOrder.recordCommitted(eligibleIds, writeOrderToken);
      }

      return makeSetNotesPinnedResult({
        ok: true,
        updatedCount,
        droppedByFenceCount,
        droppedByStaleCount,
      });
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return makeSetNotesPinnedResult({ ok: false, error: persisted.error });
  }
  if (persisted.kind !== 'completed') {
    return makeSetNotesPinnedResult();
  }
  if (!persisted.outcome.ok) {
    return makeSetNotesPinnedResult({
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
    });
  }
  return persisted.outcome.value;
}

/**
 * Atomically removes `recent_opened_items` (`pillar = 'notes'`, unless
 * `clearRecents === false`) strictly before deleting `notes_offline_text` rows
 * (firing FTS5 delete triggers) inside one `useFtsLane: true` transaction,
 * synchronously fencing `'notes'` when `fence !== false`.
 */
export async function evictNotesInStore(
  deps: Pick<NotesProjectionsReconcileDeps, 'core' | 'onBackgroundError'>,
  noteIds: readonly string[] | string,
  options?: EvictNotesOptions,
): Promise<number> {
  const ids = dedupeNoteIds(typeof noteIds === 'string' ? [noteIds] : noteIds);
  if (ids.length === 0) {
    return 0;
  }

  if (options?.signal?.aborted) {
    return 0;
  }

  const { cache, queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  if (queue.isTearingDown() || cache.getRebuildGeneration() !== expectedGeneration) {
    return 0;
  }

  if (options?.fence !== false) {
    fences.fenceIds('notes', ids);
  }

  const priority: CacheOperationPriority = options?.priority ?? 'normal';

  const persisted = await persistNotesCacheWriteSafely<number>(
    deps,
    NOTES_DEFAULT_WRITE_LANE,
    false,
    async (scope) => {
      const outcome = await scope.runTransaction(async (tx) => {
        const res = await evictNotesTx(tx, ids, { clearRecents: options?.clearRecents });
        return res.notesDeleted;
      });
      return outcome.ok ? outcome.value : 0;
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind !== 'completed' || !persisted.outcome.ok) {
    return 0;
  }
  return persisted.outcome.value;
}

/**
 * Records per-Note-ID write-order epochs for committed external updates to
 * `notes_offline_text` (specifically `stores.drive`'s post-commit
 * `onNotePathsRewritten` callback after folder path-prefix rewrites) so older
 * in-flight Notes hydrations or batches cannot revert rewritten paths.
 */
export function recordExternalNoteWriteInStore(
  deps: Pick<NotesProjectionsReconcileDeps, 'writeOrder'>,
  noteIds: readonly string[],
  writeToken: FenceToken,
): void {
  const ids = dedupeNoteIds(noteIds);
  if (ids.length === 0 || !Number.isFinite(writeToken) || writeToken <= 0) {
    return;
  }
  deps.writeOrder.recordPathRewriteCommitted(ids, writeToken);
}

function asPlainRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function makeProjectReplayedNoteResult(
  overrides?: Partial<ProjectReplayedNoteResult>,
): ProjectReplayedNoteResult {
  return {
    ok: overrides?.ok ?? true,
    skipped: overrides?.skipped ?? false,
    stoppedReason: overrides?.stoppedReason ?? null,
    ...(overrides?.error !== undefined ? { error: overrides.error } : {}),
    written: overrides?.written ?? false,
    droppedByFence: overrides?.droppedByFence ?? false,
    droppedByStale: overrides?.droppedByStale ?? false,
    ...(overrides?.skippedIncomplete ? { skippedIncomplete: true } : {}),
    versionUpdatedFromResponse: overrides?.versionUpdatedFromResponse ?? false,
    evictedIds: overrides?.evictedIds ?? [],
  };
}

/**
 * Unified cache write-through for Pending Changes `NOTE_CREATE`, `NOTE_SAVE`,
 * and `NOTE_RETITLE` replays inside a `useFtsLane: true` transaction on the
 * shared `StoreWriteQueue`.
 *
 * Uses pre-dispatch `options.fenceToken` for `'notes'` tombstone checks and
 * post-commit `supersedeId`, records a response/commit-time write-order token
 * so concurrent older batches cannot beat the replayed mutation, enforces the
 * `maxBytes` LRU cap, and preserves `NOTE_RETITLE`'s `updateVersionFromResponse`
 * ETag/`modified_at` safety guard when PATCH omits the Markdown body.
 */
export async function projectReplayedNoteInStore(
  deps: NotesProjectionsReconcileDeps,
  input: ProjectReplayedNoteInput,
  options: ProjectReplayedNoteOptions,
): Promise<ProjectReplayedNoteResult> {
  const noteId = typeof input?.noteId === 'string' ? input.noteId.trim() : '';
  if (!noteId) {
    return makeProjectReplayedNoteResult({ ok: true, written: false, skippedIncomplete: true });
  }

  const { fences } = deps.core;
  const fenceToken = options.fenceToken;
  const expectedGeneration = options.expectedGeneration;
  const writeOrderToken = options.writeToken ?? fences.captureFetchToken();
  const priority: CacheOperationPriority = options.priority ?? 'normal';
  const now = options.now ?? new Date().toISOString();
  const fallbackNowIso = input.fallbackNowIso?.trim() || now;
  const maxBytes = resolveMaxBytes(deps, options.maxBytes);
  const rawObj = asPlainRecord(input.raw);

  const persisted = await persistNotesCacheWriteSafely<ProjectReplayedNoteResult>(
    deps,
    NOTES_DEFAULT_WRITE_LANE,
    false,
    async (scope) => {
      let droppedByFence = false;
      let droppedByStale = false;
      let skippedIncomplete = false;
      let versionUpdatedFromResponse = false;
      let evictedIds: string[] = [];
      let retained = false;

      const outcome = await scope.runTransaction(async (tx) => {
        droppedByFence = false;
        droppedByStale = false;
        skippedIncomplete = false;
        versionUpdatedFromResponse = false;
        evictedIds = [];
        retained = false;

        if (fences.isIdFenced('notes', noteId, fenceToken)) {
          droppedByFence = true;
          return;
        }
        if (deps.writeOrder.isRowWriteStale(noteId, writeOrderToken)) {
          droppedByStale = true;
          return;
        }

        const existing = await readOfflineNoteRowTx(tx, noteId);
        const title =
          (typeof rawObj?.title === 'string' && rawObj.title.trim()) || existing?.title || '';
        const name =
          (typeof rawObj?.name === 'string' && rawObj.name.trim()) || existing?.name || '';
        const path =
          (typeof rawObj?.path === 'string' && rawObj.path.trim()) || existing?.path || '';

        const contentToWrite =
          typeof input.content === 'string'
            ? input.content
            : typeof rawObj?.content === 'string'
              ? rawObj.content
              : (existing?.content ?? null);

        if (contentToWrite === null || (!existing && (!title || !name || !path))) {
          skippedIncomplete = true;
          return;
        }

        const relPath =
          typeof rawObj?.rel_path === 'string' ? rawObj.rel_path : (existing?.relPath ?? '');
        const parentId =
          typeof rawObj?.parent_id === 'string' ? rawObj.parent_id : (existing?.parentId ?? null);
        const noteFolderId =
          typeof rawObj?.note_folder_id === 'string'
            ? rawObj.note_folder_id
            : (existing?.noteFolderId ?? null);
        const inNoteFolder =
          typeof rawObj?.in_note_folder === 'boolean'
            ? rawObj.in_note_folder
            : (existing?.inNoteFolder ?? true);
        const pinned =
          typeof rawObj?.pinned === 'boolean' ? rawObj.pinned : (existing?.pinned ?? false);

        const hasAuthoritativeBody =
          typeof input.content === 'string' || typeof rawObj?.content === 'string';
        const usedEtag = input.ifMatchUsed?.trim() || '';
        const updateVersion =
          input.updateVersionFromResponse !== undefined
            ? Boolean(input.updateVersionFromResponse)
            : hasAuthoritativeBody || Boolean(existing && usedEtag && existing.etag === usedEtag);
        versionUpdatedFromResponse = updateVersion;

        const responseEtag =
          (typeof input.etag === 'string' && input.etag.trim()) ||
          (typeof rawObj?.etag === 'string' && rawObj.etag.trim()) ||
          null;
        const nextEtag = updateVersion
          ? (responseEtag ?? existing?.etag ?? '')
          : (existing?.etag ?? '');
        const modifiedAt = updateVersion
          ? (typeof rawObj?.modified_at === 'string' && rawObj.modified_at.trim()) ||
            existing?.modifiedAt ||
            fallbackNowIso
          : existing?.modifiedAt || fallbackNowIso;

        const tags = extractNoteTagsFromMarkdown(contentToWrite);
        const record: NoteOfflineUpsertInput = {
          noteId,
          title,
          name,
          path,
          relPath,
          parentId,
          noteFolderId,
          inNoteFolder,
          pinned,
          tags,
          headings: existing?.headings ?? [],
          content: contentToWrite,
          etag: nextEtag,
          modifiedAt,
          ...(existing?.lastOpenedMs ? { lastOpenedMs: existing.lastOpenedMs } : {}),
        };

        const budget = await upsertNotesOfflineTextTx(tx, [record], { maxBytes, now });
        evictedIds = budget.evictedIds;
        retained = !evictedIds.includes(noteId);
      });

      if (!outcome.ok) {
        return makeProjectReplayedNoteResult({
          ok: false,
          skipped: true,
          stoppedReason: outcome.reason,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        });
      }
      if (droppedByFence) {
        return makeProjectReplayedNoteResult({ ok: true, written: false, droppedByFence: true });
      }
      if (droppedByStale) {
        return makeProjectReplayedNoteResult({ ok: true, written: false, droppedByStale: true });
      }
      if (skippedIncomplete) {
        return makeProjectReplayedNoteResult({
          ok: true,
          written: false,
          skippedIncomplete: true,
        });
      }

      if (retained) {
        deps.writeOrder.recordCommitted([noteId], writeOrderToken);
        fences.supersedeId('notes', noteId, fenceToken);
      }

      return makeProjectReplayedNoteResult({
        ok: true,
        written: retained,
        versionUpdatedFromResponse,
        evictedIds,
      });
    },
    {
      expectedGeneration,
      priority,
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return makeProjectReplayedNoteResult({ ok: false, error: persisted.error });
  }
  if (persisted.kind !== 'completed') {
    return makeProjectReplayedNoteResult();
  }
  if (!persisted.outcome.ok) {
    return makeProjectReplayedNoteResult({
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
    });
  }
  return persisted.outcome.value;
}

function isNoteEntityResourceType(resourceType: string): boolean {
  return resourceType === 'note_metadata' || resourceType === 'note';
}

/**
 * Notes Phase 1 delta-sync reconciliation delegate
 * (`SyncReconcileStoreDelegates['notes']`) executed atomically inside
 * `createSyncReconcileCoordinator`'s bounded SQLite chunk transaction and
 * shared FTS5 write lane:
 *
 * - `notes/note_pin` `upsert`/`delete`: toggles `pinned` in place without
 *   deleting or fencing the Note, registering `ctx.onChunkCommitted(() =>
 *   writeOrder.recordCommitted([resourceId], ctx.markEpoch))` so older
 *   in-flight hydrations cannot revert a committed pin and chunk rollbacks
 *   record no write epoch.
 * - `notes/note_folder` `delete`: cascades `recent_opened_items` (`pillar =
 *   'notes'`) strictly before `DELETE FROM notes_offline_text WHERE
 *   note_folder_id = ?`, and fences discovered non-restored child Note IDs at
 *   `ctx.markEpoch`.
 * - `notes/note` or `notes/note_metadata` `delete`: cascades
 *   `recent_opened_items` (`pillar = 'notes'`) strictly before `DELETE FROM
 *   notes_offline_text WHERE note_id = ?`, and fences non-restored IDs at
 *   `ctx.markEpoch`.
 */
export async function reconcileNotesSyncChangeInTx(
  change: StoreSyncChange,
  context: StoreSyncReconcileDelegateContext,
  deps: NotesSyncReconcileDelegateDeps,
): Promise<StoreSyncReconcileDelegateResult | void> {
  if (change.pillar.trim().toLowerCase() !== 'notes') {
    return;
  }
  const resourceId = change.resource_id.trim();
  if (!resourceId) {
    return;
  }
  const resourceType = change.resource_type.trim().toLowerCase();
  const op = change.op.trim().toLowerCase();

  if (resourceType === 'note_pin') {
    if (op !== 'upsert' && op !== 'delete') {
      return;
    }
    if (deps.writeOrder.isStale(resourceId, context.markEpoch)) {
      return {
        notesEvicted: 0,
        recentItemsRemoved: 0,
      };
    }
    await context.tx.run('UPDATE notes_offline_text SET pinned = ? WHERE note_id = ?', [
      op === 'delete' ? 0 : 1,
      resourceId,
    ]);
    context.onChunkCommitted(() => {
      deps.writeOrder.recordCommitted([resourceId], context.markEpoch);
    });
    return {
      notesEvicted: 0,
      recentItemsRemoved: 0,
    };
  }

  if (resourceType === 'note_folder' && op === 'delete') {
    const childRows = await context.tx.getAll<{ readonly note_id: string }>(
      'SELECT note_id FROM notes_offline_text WHERE note_folder_id = ?',
      [resourceId],
    );
    const evictableChildIds = dedupeNoteIds(childRows.map((row) => row.note_id)).filter(
      (id) => !deps.writeOrder.isStale(id, context.markEpoch),
    );
    const evicted =
      evictableChildIds.length > 0
        ? await evictNotesTx(context.tx, evictableChildIds, { clearRecents: true })
        : { notesDeleted: 0, recentItemsRemoved: 0 };

    const idsToFence = dedupeNoteIds([resourceId, ...evictableChildIds]).filter(
      (id) => !context.hasLaterLiveUpsert('notes', id),
    );
    if (idsToFence.length > 0) {
      context.fences.fenceIds('notes', idsToFence, { atEpoch: context.markEpoch });
    }
    return {
      notesEvicted: evicted.notesDeleted,
      recentItemsRemoved: evicted.recentItemsRemoved,
    };
  }

  if (isNoteEntityResourceType(resourceType) && op === 'delete') {
    if (deps.writeOrder.isStale(resourceId, context.markEpoch)) {
      return {
        notesEvicted: 0,
        recentItemsRemoved: 0,
      };
    }
    const evicted = await evictNotesTx(context.tx, [resourceId], { clearRecents: true });
    if (!context.hasLaterLiveUpsert('notes', resourceId)) {
      context.fences.fenceId('notes', resourceId, { atEpoch: context.markEpoch });
    }
    return {
      notesEvicted: evicted.notesDeleted,
      recentItemsRemoved: evicted.recentItemsRemoved,
    };
  }
}

export function createNotesSyncReconcileDelegate(
  deps: NotesSyncReconcileDelegateDeps,
): StoreSyncReconcileDelegate {
  return (change, context) => reconcileNotesSyncChangeInTx(change, context, deps);
}

export function createNotesProjectionOperations(
  deps: NotesProjectionsReconcileDeps,
): NotesProjectionOperations {
  const reconcileSyncChanges = createNotesSyncReconcileDelegate({
    writeOrder: deps.writeOrder,
  });

  return Object.freeze({
    writeNoteDocument: (doc: NoteDocument, options?: WriteNoteDocumentOptions) =>
      writeNoteDocumentInStore(deps, doc, options),
    upsertOfflineNotes: (
      records: readonly NoteOfflineUpsertInput[],
      options?: UpsertOfflineNotesOptions,
    ) => upsertOfflineNotesInStore(deps, records, options),
    touchNoteOpened: (noteId: string, openedAtMs?: number, options?: TouchNoteOpenedOptions) =>
      touchNoteOpenedInStore(deps, noteId, openedAtMs, options),
    setNotesPinned: (
      noteIds: readonly string[] | string,
      pinned: boolean,
      options?: SetNotesPinnedOptions,
    ) => setNotesPinnedInStore(deps, noteIds, pinned, options),
    evictNotes: (noteIds: readonly string[] | string, options?: EvictNotesOptions) =>
      evictNotesInStore(deps, noteIds, options),
    recordExternalNoteWrite: (noteIds: readonly string[], writeToken: FenceToken) =>
      recordExternalNoteWriteInStore(deps, noteIds, writeToken),
    projectReplayedNote: (input: ProjectReplayedNoteInput, options: ProjectReplayedNoteOptions) =>
      projectReplayedNoteInStore(deps, input, options),
    reconcileSyncChanges,
  });
}
