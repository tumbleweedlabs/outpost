import type { OutpostApiClient, components } from '@outpost/api-client';

import {
  MOBILE_CAPABILITIES,
  normalizeCapabilities,
  type CapabilitySource,
} from '../../auth/capabilities';
import type { SessionTeardownCallback } from '../../core/runtime/app-stores';
import {
  DEFAULT_NOTES_BATCH_SIZE,
  DEFAULT_NOTES_FALLBACK_CONCURRENCY,
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  type HydrateNotesResult,
  type ListedNote,
  type NoteHydrationMode,
} from '../../notes';
import type { DiskFullGuard } from '../../storage/disk-full';
import type { StoreCoreBundle } from '../core/index';
import { createLinkedAbortSignal } from '../core/reconcile-coordinator';
import type { FenceToken } from '../core/tombstone-fence';
import type { StoreSyncChange, StoreWriteSkipReason } from '../core/types';
import { toNotesRequestError, type NotesStoreApiClientMode } from './notes-fetches';
import {
  NOTES_DEFAULT_WRITE_LANE,
  buildNoteOfflineUpsertFromDocument,
  dedupeNoteIds,
  evictNotesTx,
  evictOfflineNotesToBudgetTx,
  normalizeOfflineNotesMaxBytes,
  parseNoteTimestampMs,
  readExistingNoteMetadataByIdsTx,
  readOfflineNotesUsageTx,
  upsertNotesOfflineTextTx,
  utf8NoteByteLength,
  type NoteOfflineUpsertInput,
} from './notes-sqlite';
import { filterWriteEligibleNotes, type NotesWriteOrderTracker } from './notes-write-epoch';

type NoteBatchItem = components['schemas']['NoteBatchItem'];
type NoteDocument = components['schemas']['NoteDocument'];

export const NOTES_HYDRATION_LIST_PAGE_LIMIT = 200;

export interface NotesHydrationDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly writeOrder: NotesWriteOrderTracker;
  /**
   * Returns active Workspace/Instance capabilities. When omitted or empty, probes
   * `POST /api/v1/notes/batch` once and latches single-note fallback on
   * `404`/`405`/`501`. When non-empty and `notes_batch_content` is absent, skips
   * `/notes/batch` and uses bounded single-note fetches directly.
   */
  readonly getCapabilities?: () => CapabilitySource;
  /**
   * Injected canonical two-table non-Note Drive ID lookup (`drive_cached_items`
   * + `drive_search_items`) supplied by `stores.drive` during assembly so
   * `refreshNoteIds` skips folders and non-Markdown Drive uploads without
   * cross-store imports.
   */
  readonly lookupKnownNonNoteDriveIds?: (ids: readonly string[]) => Promise<ReadonlySet<string>>;
  /** Registers session teardown drain/cancel strictly before `storage.close()`. */
  readonly registerSessionTeardown?: (fn: SessionTeardownCallback) => () => void;
  /** Maximum total offline Markdown text bytes (default 500 MiB, ADR-0036). */
  readonly maxBytes?: number;
  /** Maximum Note IDs per `POST /api/v1/notes/batch` request (default 100, clamped 1..100). */
  readonly batchSize?: number;
  /** Maximum concurrent `GET /api/v1/notes/{id}` requests in fallback mode (default 4, clamped 1..16). */
  readonly fallbackConcurrency?: number;
  readonly now?: () => string;
  /** Optional observer for non-disk-full background queue errors. */
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface HydrateAllNotesOptions {
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  /** API client lane override (defaults to `'background'`). */
  readonly client?: NotesStoreApiClientMode;
  readonly capabilities?: CapabilitySource;
  /** Optional pre-captured rebuild generation (used by `prefetchBackground`). */
  readonly expectedGeneration?: number;
  /** Optional byte budget override for deterministic tests. */
  readonly maxBytes?: number;
  readonly now?: () => string;
}

export interface RefreshNoteIdsOptions {
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  /** API client lane override (defaults to `'background'`). */
  readonly client?: NotesStoreApiClientMode;
  readonly capabilities?: CapabilitySource;
  /** Optional pre-captured rebuild generation (used by `prefetchBackground`). */
  readonly expectedGeneration?: number;
  /** Optional byte budget override for deterministic tests. */
  readonly maxBytes?: number;
  readonly now?: () => string;
}

export interface NotesHydrateResult extends HydrateNotesResult {
  readonly stoppedOnDiskFull?: boolean;
  readonly staleGeneration?: boolean;
}

export interface WaitForNotesIdleOptions {
  /** Optional abort signal that stops waiting early without cancelling active work. */
  readonly signal?: AbortSignal;
}

export interface NotesHydrationOperations {
  readonly maxBytes: number;
  readonly hydrateAll: (options?: HydrateAllNotesOptions) => Promise<NotesHydrateResult>;
  readonly refreshNoteIds: (
    noteIds: readonly string[],
    options?: RefreshNoteIdsOptions,
  ) => Promise<NotesHydrateResult>;
  readonly handleSyncChanges: (
    changes: readonly StoreSyncChange[],
    options?: RefreshNoteIdsOptions,
  ) => Promise<NotesHydrateResult>;
  readonly queueSyncChanges: (changes: readonly StoreSyncChange[]) => void;
  readonly waitForIdle: (options?: WaitForNotesIdleOptions) => Promise<void>;
}

interface HydrationAccumulators {
  readonly hydratedIds: string[];
  readonly missingIds: string[];
  readonly evictedIds: string[];
  stoppedReason: StoreWriteSkipReason | null;
}

function normalizeBatchSize(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_NOTES_BATCH_SIZE;
  }
  return Math.max(1, Math.min(DEFAULT_NOTES_BATCH_SIZE, Math.floor(raw)));
}

function normalizeFallbackConcurrency(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_NOTES_FALLBACK_CONCURRENCY;
  }
  return Math.max(1, Math.min(16, Math.floor(raw)));
}

function selectApiClient(
  deps: Pick<NotesHydrationDeps, 'apiClient' | 'backgroundApiClient'>,
  clientMode: NotesStoreApiClientMode | undefined,
): OutpostApiClient {
  return clientMode === 'foreground' ? deps.apiClient : deps.backgroundApiClient;
}

function mapBatchItemToUpsertInput(item: NoteBatchItem): NoteOfflineUpsertInput {
  return {
    noteId: item.id,
    title: item.title,
    name: item.name,
    path: item.path,
    relPath: item.rel_path ?? '',
    parentId: item.parent_id ?? null,
    noteFolderId: item.note_folder_id ?? null,
    inNoteFolder: item.in_note_folder,
    pinned: item.pinned,
    tags: item.tags ?? [],
    headings: (item.headings ?? []).map((h) => ({ level: h.level, text: h.text })),
    content: item.content,
    contentBytes: utf8NoteByteLength(item.content),
    etag: item.etag,
    modifiedAt: item.modified_at,
  };
}

/**
 * Extracts Note IDs that require content/metadata refresh from delta sync
 * changes (`/api/v1/sync/changes` or SSE `item.changed`).
 *
 * Delete/trash tombstones are handled synchronously by `reconcileSyncChanges`.
 */
export function extractNoteIdsToRefreshFromSyncChanges(
  changes: readonly StoreSyncChange[],
): string[] {
  const ids: string[] = [];
  for (const change of changes) {
    const pillar = change.pillar.trim().toLowerCase();
    const resourceType = change.resource_type.trim().toLowerCase();
    const op = change.op.trim().toLowerCase();
    const resourceId = change.resource_id.trim();
    if (!resourceId) {
      continue;
    }
    if (pillar === 'notes' && resourceType === 'note_metadata' && op === 'upsert') {
      ids.push(resourceId);
    } else if (pillar === 'drive' && resourceType === 'item' && op === 'upsert') {
      ids.push(resourceId);
    }
  }
  return dedupeNoteIds(ids);
}

/**
 * Creates session-scoped 500 MiB LRU offline Markdown body hydration and
 * microtask-coalesced delta-sync refresh operations isolated to one
 * `(Instance, User)` workspace (`ADR-0036`).
 *
 * Explicitly omits the dead `attachToCacheRebuilds()` hook so
 * `WarmupCoordinator` remains the sole battery/Low-Power-Mode-aware rebuild
 * trigger.
 */
export function createNotesHydrationOperations(deps: NotesHydrationDeps): NotesHydrationOperations {
  const { core, writeOrder } = deps;
  const defaultMaxBytes = normalizeOfflineNotesMaxBytes(
    deps.maxBytes ?? DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  );
  const batchSize = normalizeBatchSize(deps.batchSize);
  const fallbackConcurrency = normalizeFallbackConcurrency(deps.fallbackConcurrency);
  const defaultNow = deps.now ?? (() => new Date().toISOString());

  let batchEndpointUnavailable = false;
  let tornDown = false;
  let activeTail: Promise<void> = Promise.resolve();
  const queuedSyncRefreshIds = new Set<string>();
  let queuedFlushPromise: Promise<void> | null = null;

  function isSessionTearingDown(): boolean {
    return tornDown || core.queue.isTearingDown() || Boolean(core.teardownSignal?.aborted);
  }

  function shouldUseBatchEndpoint(capabilitiesOverride?: CapabilitySource): boolean {
    if (batchEndpointUnavailable) {
      return false;
    }
    const source =
      capabilitiesOverride !== undefined ? capabilitiesOverride : deps.getCapabilities?.();
    const caps = normalizeCapabilities(source);
    if (caps.length === 0) {
      return true;
    }
    return caps.includes(MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT);
  }

  async function readUsageSafely(
    effectiveMaxBytes: number,
  ): Promise<{ readonly totalBytes: number; readonly noteCount: number }> {
    if (isSessionTearingDown()) {
      return { totalBytes: 0, noteCount: 0 };
    }
    try {
      const usage = await core.cache.withDatabase((db) =>
        readOfflineNotesUsageTx(db, effectiveMaxBytes),
      );
      return { totalBytes: usage.totalBytes, noteCount: usage.noteCount };
    } catch {
      return { totalBytes: 0, noteCount: 0 };
    }
  }

  async function trackSerialized<T>(
    signal: AbortSignal | undefined,
    onAbortedBeforeStart: () => Promise<T> | T,
    task: () => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted || isSessionTearingDown()) {
      return onAbortedBeforeStart();
    }

    const previous = activeTail;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    activeTail = previous.then(() => current);

    let abortedWhileWaiting = false;
    if (signal) {
      let onAbort: (() => void) | undefined;
      const waitOutcome = await new Promise<'acquired' | 'aborted'>((resolve) => {
        if (signal.aborted || isSessionTearingDown()) {
          resolve('aborted');
          return;
        }
        onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
        void previous.then(() => resolve('acquired'));
      });
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      if (waitOutcome === 'aborted' || signal.aborted || isSessionTearingDown()) {
        abortedWhileWaiting = true;
      }
    } else {
      await previous;
    }

    if (abortedWhileWaiting) {
      void previous.then(() => {
        release();
      });
      return onAbortedBeforeStart();
    }

    try {
      return await task();
    } finally {
      release();
    }
  }

  async function drainIdle(): Promise<void> {
    for (;;) {
      const pendingFlush = queuedFlushPromise;
      if (pendingFlush) {
        await pendingFlush;
      }
      const tailBefore = activeTail;
      await tailBefore;
      if (!queuedFlushPromise && activeTail === tailBefore) {
        break;
      }
    }
  }

  async function waitForIdle(options?: WaitForNotesIdleOptions): Promise<void> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return;
    }
    if (!signal) {
      return drainIdle();
    }
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
        drainIdle().then(resolve, reject);
      });
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  // Register teardown hook strictly before `storage.close()`: cancel any queued
  // microtask flush and drain active hydration/refresh work cleanly.
  if (deps.registerSessionTeardown) {
    deps.registerSessionTeardown(async () => {
      tornDown = true;
      queuedSyncRefreshIds.clear();
      await waitForIdle();
    });
  }

  async function filterKnownNonNoteDriveIds(ids: readonly string[]): Promise<string[]> {
    const deduped = dedupeNoteIds(ids);
    if (deduped.length === 0) {
      return [];
    }
    if (!deps.lookupKnownNonNoteDriveIds) {
      return deduped;
    }
    const excluded = await deps.lookupKnownNonNoteDriveIds(deduped);
    if (excluded.size === 0) {
      return deduped;
    }
    return deduped.filter((id) => !excluded.has(id));
  }

  async function streamSingleFallback(params: {
    readonly apiClient: OutpostApiClient;
    readonly ids: readonly string[];
    readonly pinnedById: ReadonlyMap<string, boolean>;
    readonly listingToken?: FenceToken;
    readonly expectedGeneration: number;
    readonly effectiveMaxBytes: number;
    readonly resolveNow: () => string;
    readonly signal?: AbortSignal;
    readonly diskFullGuard?: DiskFullGuard;
    readonly accumulators: HydrationAccumulators;
  }): Promise<void> {
    const {
      apiClient,
      ids,
      pinnedById,
      listingToken,
      expectedGeneration,
      effectiveMaxBytes,
      resolveNow,
      signal,
      diskFullGuard,
      accumulators,
    } = params;
    if (ids.length === 0) {
      return;
    }

    const isStaleGeneration = () => core.cache.getRebuildGeneration() !== expectedGeneration;
    const isStopped = () =>
      Boolean(signal?.aborted) ||
      isSessionTearingDown() ||
      isStaleGeneration() ||
      Boolean(diskFullGuard?.isDiskFull()) ||
      accumulators.stoppedReason !== null;

    for (let offset = 0; offset < ids.length; offset += fallbackConcurrency) {
      if (isStopped()) {
        return;
      }

      const wave = ids.slice(offset, offset + fallbackConcurrency);
      const waveToken = core.fences.captureFetchToken();
      const waveDocs: NoteDocument[] = [];
      const waveConfirmed404s: string[] = [];
      const waveNonFencedMissing: string[] = [];
      let waveError: unknown = null;

      const settled = await Promise.allSettled(
        wave.map(async (noteId) => {
          if (signal?.aborted || isSessionTearingDown()) {
            return;
          }
          const result = await apiClient.GET('/api/v1/notes/{id}', {
            params: { path: { id: noteId } },
            signal,
          });
          const status = result.response.status;
          if (status === 404) {
            waveConfirmed404s.push(noteId);
            return;
          }
          if (status === 413 || status === 422) {
            waveNonFencedMissing.push(noteId);
            return;
          }
          if (!result.response.ok || !result.data) {
            if (waveError === null) {
              waveError = toNotesRequestError(
                result,
                `GET /api/v1/notes/${noteId} failed with HTTP ${status}`,
              );
            }
            return;
          }
          if (!result.data.in_note_folder) {
            waveNonFencedMissing.push(noteId);
            return;
          }
          waveDocs.push(result.data);
        }),
      );

      for (const entry of settled) {
        if (entry.status === 'rejected' && waveError === null) {
          if (!signal?.aborted && !isSessionTearingDown()) {
            waveError = entry.reason;
          }
        }
      }

      if (isStopped()) {
        return;
      }

      // Synchronously fence confirmed HTTP 404s before awaiting SQLite eviction
      // so concurrent older fetches/hydrations cannot resurrect deleted Notes.
      // Never fence 413/422 or moved-out-of-folder IDs.
      const fencable404s = dedupeNoteIds(waveConfirmed404s).filter(
        (id) => !writeOrder.isStale(id, waveToken),
      );
      const fence404Epoch =
        fencable404s.length > 0 ? core.fences.fenceIds('notes', fencable404s) : 0;
      const candidateNonFenced = dedupeNoteIds(waveNonFencedMissing);

      if (fencable404s.length > 0 || candidateNonFenced.length > 0 || waveDocs.length > 0) {
        const enqueued = await core.queue.enqueue<void>(
          NOTES_DEFAULT_WRITE_LANE,
          async (scope) => {
            let eligible404s: string[] = [];
            let eligibleNonFenced: string[] = [];
            let hydratedWaveIds: string[] = [];
            let retainedWaveIds: string[] = [];
            let evictedWaveIds: string[] = [];

            const outcome = await scope.runTransaction(async (tx) => {
              eligible404s = fencable404s.filter((id) => !writeOrder.isStale(id, fence404Epoch));
              eligibleNonFenced = candidateNonFenced.filter(
                (id) => !writeOrder.isStale(id, waveToken),
              );
              hydratedWaveIds = [];
              retainedWaveIds = [];
              evictedWaveIds = [];

              if (eligible404s.length > 0) {
                await evictNotesTx(tx, eligible404s, { clearRecents: true });
              }
              if (eligibleNonFenced.length > 0) {
                await evictNotesTx(tx, eligibleNonFenced, { clearRecents: false });
              }

              if (waveDocs.length > 0) {
                const eligible = filterWriteEligibleNotes({
                  items: waveDocs,
                  writeToken: waveToken,
                  fences: core.fences,
                  writeOrder,
                  extractId: (doc) => doc.id,
                });
                if (eligible.kept.length > 0) {
                  const existingMeta = await readExistingNoteMetadataByIdsTx(
                    tx,
                    eligible.kept.map((doc) => doc.id),
                  );
                  const upsertInputs = eligible.kept.map((doc) => {
                    const existing = existingMeta.get(doc.id);
                    const canUseListingPin =
                      pinnedById.has(doc.id) &&
                      (listingToken === undefined || !writeOrder.isStale(doc.id, listingToken));
                    const pinned = canUseListingPin
                      ? Boolean(pinnedById.get(doc.id))
                      : (existing?.pinned ?? false);
                    return buildNoteOfflineUpsertFromDocument(doc, {
                      pinned,
                      openedAtMs: existing?.lastOpenedMs ?? 0,
                    });
                  });
                  const budget = await upsertNotesOfflineTextTx(tx, upsertInputs, {
                    maxBytes: effectiveMaxBytes,
                    now: resolveNow(),
                  });
                  evictedWaveIds = budget.evictedIds;
                  const evictedSet = new Set(budget.evictedIds);
                  hydratedWaveIds = upsertInputs.map((item) => item.noteId);
                  retainedWaveIds = hydratedWaveIds.filter((id) => !evictedSet.has(id));
                }
              }
            });

            if (!outcome.ok) {
              accumulators.stoppedReason = outcome.reason;
              return;
            }

            accumulators.missingIds.push(...eligible404s, ...eligibleNonFenced);
            accumulators.hydratedIds.push(...hydratedWaveIds);
            accumulators.evictedIds.push(...evictedWaveIds);

            if (retainedWaveIds.length > 0) {
              writeOrder.recordCommitted(retainedWaveIds, waveToken);
              for (const id of retainedWaveIds) {
                core.fences.supersedeId('notes', id, waveToken);
              }
            }
          },
          {
            expectedGeneration,
            priority: 'background',
            signal,
            diskFullGuard,
            useFtsLane: true,
          },
        );

        if (!enqueued.ok) {
          accumulators.stoppedReason = enqueued.reason;
          return;
        }
      }

      if (waveError !== null) {
        if (signal?.aborted || isSessionTearingDown()) {
          return;
        }
        throw waveError;
      }
    }
  }

  async function streamBatchOrFallback(params: {
    readonly apiClient: OutpostApiClient;
    readonly ids: readonly string[];
    readonly pinnedById: ReadonlyMap<string, boolean>;
    readonly listingToken?: FenceToken;
    readonly expectedGeneration: number;
    readonly effectiveMaxBytes: number;
    readonly capabilities?: CapabilitySource;
    readonly resolveNow: () => string;
    readonly signal?: AbortSignal;
    readonly diskFullGuard?: DiskFullGuard;
    readonly accumulators: HydrationAccumulators;
  }): Promise<NoteHydrationMode> {
    const {
      apiClient,
      ids,
      pinnedById,
      listingToken,
      expectedGeneration,
      effectiveMaxBytes,
      capabilities,
      resolveNow,
      signal,
      diskFullGuard,
      accumulators,
    } = params;

    if (ids.length === 0) {
      return shouldUseBatchEndpoint(capabilities) ? 'batch' : 'single_fallback';
    }

    if (!shouldUseBatchEndpoint(capabilities)) {
      await streamSingleFallback({
        apiClient,
        ids,
        pinnedById,
        listingToken,
        expectedGeneration,
        effectiveMaxBytes,
        resolveNow,
        signal,
        diskFullGuard,
        accumulators,
      });
      return 'single_fallback';
    }

    const isStaleGeneration = () => core.cache.getRebuildGeneration() !== expectedGeneration;
    const isStopped = () =>
      Boolean(signal?.aborted) ||
      isSessionTearingDown() ||
      isStaleGeneration() ||
      Boolean(diskFullGuard?.isDiskFull()) ||
      accumulators.stoppedReason !== null;

    let pending = [...ids];
    let consecutiveNoProgress = 0;

    while (pending.length > 0) {
      if (isStopped()) {
        break;
      }

      const chunk = pending.slice(0, batchSize);
      const rest = pending.slice(batchSize);
      const batchToken = core.fences.captureFetchToken();

      let batchResult;
      try {
        batchResult = await apiClient.POST('/api/v1/notes/batch', {
          body: { item_ids: chunk },
          signal,
        });
      } catch (error) {
        if (signal?.aborted || isSessionTearingDown()) {
          break;
        }
        throw error;
      }

      const status = batchResult.response.status;
      if (status === 404 || status === 405 || status === 501) {
        batchEndpointUnavailable = true;
        await streamSingleFallback({
          apiClient,
          ids: pending,
          pinnedById,
          listingToken,
          expectedGeneration,
          effectiveMaxBytes,
          resolveNow,
          signal,
          diskFullGuard,
          accumulators,
        });
        return 'single_fallback';
      }

      if (!batchResult.response.ok || !batchResult.data) {
        throw toNotesRequestError(
          batchResult,
          `POST /api/v1/notes/batch failed with HTTP ${status}`,
        );
      }

      const returnedItems = batchResult.data.items ?? [];
      const returnedMissing = batchResult.data.missing_ids ?? [];
      const returnedTruncated = batchResult.data.truncated_ids ?? [];

      const chunkItems: NoteOfflineUpsertInput[] = [];
      const chunkMissing: string[] = [...returnedMissing];

      for (const batchItem of returnedItems) {
        if (!batchItem.in_note_folder) {
          chunkMissing.push(batchItem.id);
          continue;
        }
        chunkItems.push(mapBatchItemToUpsertInput(batchItem));
      }

      if (isStopped()) {
        break;
      }

      const dedupedMissing = dedupeNoteIds(chunkMissing);
      if (dedupedMissing.length > 0 || chunkItems.length > 0) {
        const enqueued = await core.queue.enqueue<void>(
          NOTES_DEFAULT_WRITE_LANE,
          async (scope) => {
            let evictableMissing: string[] = [];
            let hydratedChunkIds: string[] = [];
            let retainedChunkIds: string[] = [];
            let evictedChunkIds: string[] = [];

            const outcome = await scope.runTransaction(async (tx) => {
              // Batch `missing_ids` merges 404/413/422: evict without fencing and
              // skip any row that has a newer committed write epoch.
              evictableMissing = dedupedMissing.filter((id) => !writeOrder.isStale(id, batchToken));
              hydratedChunkIds = [];
              retainedChunkIds = [];
              evictedChunkIds = [];

              if (evictableMissing.length > 0) {
                await evictNotesTx(tx, evictableMissing, { clearRecents: false });
              }

              if (chunkItems.length > 0) {
                const eligible = filterWriteEligibleNotes({
                  items: chunkItems,
                  writeToken: batchToken,
                  fences: core.fences,
                  writeOrder,
                  extractId: (item) => item.noteId,
                });
                if (eligible.kept.length > 0) {
                  const budget = await upsertNotesOfflineTextTx(tx, eligible.kept, {
                    maxBytes: effectiveMaxBytes,
                    now: resolveNow(),
                  });
                  evictedChunkIds = budget.evictedIds;
                  const evictedSet = new Set(budget.evictedIds);
                  hydratedChunkIds = eligible.kept.map((item) => item.noteId);
                  retainedChunkIds = hydratedChunkIds.filter((id) => !evictedSet.has(id));
                }
              }
            });

            if (!outcome.ok) {
              accumulators.stoppedReason = outcome.reason;
              return;
            }

            accumulators.missingIds.push(...evictableMissing);
            accumulators.hydratedIds.push(...hydratedChunkIds);
            accumulators.evictedIds.push(...evictedChunkIds);

            if (retainedChunkIds.length > 0) {
              writeOrder.recordCommitted(retainedChunkIds, batchToken);
              for (const id of retainedChunkIds) {
                core.fences.supersedeId('notes', id, batchToken);
              }
            }
          },
          {
            expectedGeneration,
            priority: 'background',
            signal,
            diskFullGuard,
            useFtsLane: true,
          },
        );

        if (!enqueued.ok) {
          accumulators.stoppedReason = enqueued.reason;
          break;
        }
      }

      if (isStopped()) {
        break;
      }

      const chunkSet = new Set(chunk);
      const validTruncated = dedupeNoteIds(returnedTruncated).filter((id) => chunkSet.has(id));

      if (validTruncated.length > 0 && returnedItems.length === 0 && returnedMissing.length === 0) {
        consecutiveNoProgress += 1;
        if (consecutiveNoProgress === 1) {
          // Retry transient truncated-only responses (e.g. concurrent edit during
          // batch read) once via batch before falling back to single-note GETs.
          pending = [...validTruncated, ...rest];
          continue;
        }
        // Persistent truncated-only response: fetch stuck IDs individually and
        // continue processing remaining queued chunks (`rest`).
        await streamSingleFallback({
          apiClient,
          ids: validTruncated,
          pinnedById,
          listingToken,
          expectedGeneration,
          effectiveMaxBytes,
          resolveNow,
          signal,
          diskFullGuard,
          accumulators,
        });
        consecutiveNoProgress = 0;
        pending = rest;
        continue;
      }

      consecutiveNoProgress = 0;
      pending = [...validTruncated, ...rest];
    }

    return 'batch';
  }

  async function enforceFinalBudget(params: {
    readonly expectedGeneration: number;
    readonly effectiveMaxBytes: number;
    readonly signal?: AbortSignal;
    readonly diskFullGuard?: DiskFullGuard;
    readonly accumulators: HydrationAccumulators;
  }): Promise<void> {
    const { expectedGeneration, effectiveMaxBytes, signal, diskFullGuard, accumulators } = params;
    if (
      signal?.aborted ||
      isSessionTearingDown() ||
      core.cache.getRebuildGeneration() !== expectedGeneration ||
      diskFullGuard?.isDiskFull() ||
      accumulators.stoppedReason !== null
    ) {
      return;
    }

    const outcome = await core.queue.runTransaction(
      (tx) => evictOfflineNotesToBudgetTx(tx, effectiveMaxBytes),
      {
        laneKey: NOTES_DEFAULT_WRITE_LANE,
        expectedGeneration,
        priority: 'background',
        signal,
        diskFullGuard,
        useFtsLane: true,
      },
    );

    if (!outcome.ok) {
      accumulators.stoppedReason = outcome.reason;
      return;
    }
    if (outcome.value.evictedIds.length > 0) {
      accumulators.evictedIds.push(...outcome.value.evictedIds);
    }
  }

  async function buildResult(params: {
    readonly mode: NoteHydrationMode;
    readonly accumulators: HydrationAccumulators;
    readonly effectiveMaxBytes: number;
    readonly expectedGeneration: number;
    readonly signal?: AbortSignal;
    readonly diskFullGuard?: DiskFullGuard;
  }): Promise<NotesHydrateResult> {
    const { mode, accumulators, effectiveMaxBytes, expectedGeneration, signal, diskFullGuard } =
      params;
    const usage = await readUsageSafely(effectiveMaxBytes);
    const staleGeneration =
      accumulators.stoppedReason === 'stale_generation' ||
      core.cache.getRebuildGeneration() !== expectedGeneration;
    const stoppedOnDiskFull =
      accumulators.stoppedReason === 'disk_full' || Boolean(diskFullGuard?.isDiskFull());
    const aborted =
      Boolean(signal?.aborted) ||
      isSessionTearingDown() ||
      accumulators.stoppedReason === 'aborted' ||
      accumulators.stoppedReason === 'teardown';

    return {
      mode,
      hydratedIds: dedupeNoteIds(accumulators.hydratedIds),
      missingIds: dedupeNoteIds(accumulators.missingIds),
      evictedIds: dedupeNoteIds(accumulators.evictedIds),
      totalBytes: usage.totalBytes,
      noteCount: usage.noteCount,
      ...(aborted ? { aborted: true } : {}),
      ...(stoppedOnDiskFull ? { stoppedOnDiskFull: true } : {}),
      ...(staleGeneration ? { staleGeneration: true } : {}),
    };
  }

  async function hydrateAllInner(
    options: HydrateAllNotesOptions | undefined,
    linkedSignal: AbortSignal | undefined,
  ): Promise<NotesHydrateResult> {
    const effectiveMaxBytes = normalizeOfflineNotesMaxBytes(options?.maxBytes ?? defaultMaxBytes);
    const expectedGeneration = options?.expectedGeneration ?? core.queue.captureGeneration();
    const listingToken = core.fences.captureFetchToken();
    const apiClient = selectApiClient(deps, options?.client);
    const resolveNow = options?.now ?? defaultNow;
    const diskFullGuard = options?.diskFullGuard;
    const initialMode: NoteHydrationMode = shouldUseBatchEndpoint(options?.capabilities)
      ? 'batch'
      : 'single_fallback';

    const accumulators: HydrationAccumulators = {
      hydratedIds: [],
      missingIds: [],
      evictedIds: [],
      stoppedReason: null,
    };

    const isStaleGeneration = () => core.cache.getRebuildGeneration() !== expectedGeneration;
    const isStopped = () =>
      Boolean(linkedSignal?.aborted) ||
      isSessionTearingDown() ||
      isStaleGeneration() ||
      Boolean(diskFullGuard?.isDiskFull()) ||
      accumulators.stoppedReason !== null;

    if (isStopped()) {
      return buildResult({
        mode: initialMode,
        accumulators,
        effectiveMaxBytes,
        expectedGeneration,
        signal: linkedSignal,
        diskFullGuard,
      });
    }

    // 1. Page complete Workspace Notes listing (`GET /api/v1/notes?sort=modified&limit=200`)
    //    with cursor-cycle guard. Never prune cached rows if aborted, rebuilt, or
    //    if pagination stopped early (repeated cursor or missing next_cursor while `has_more`).
    const listedById = new Map<string, ListedNote>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let listingComplete = false;

    for (;;) {
      if (isStopped()) {
        return buildResult({
          mode: initialMode,
          accumulators,
          effectiveMaxBytes,
          expectedGeneration,
          signal: linkedSignal,
          diskFullGuard,
        });
      }

      let listRes;
      try {
        listRes = await apiClient.GET('/api/v1/notes', {
          params: {
            query: {
              sort: 'modified',
              limit: NOTES_HYDRATION_LIST_PAGE_LIMIT,
              ...(cursor ? { cursor } : {}),
            },
          },
          signal: linkedSignal,
        });
      } catch (error) {
        if (linkedSignal?.aborted || isSessionTearingDown()) {
          return buildResult({
            mode: initialMode,
            accumulators,
            effectiveMaxBytes,
            expectedGeneration,
            signal: linkedSignal,
            diskFullGuard,
          });
        }
        throw error;
      }

      if (isStopped()) {
        return buildResult({
          mode: initialMode,
          accumulators,
          effectiveMaxBytes,
          expectedGeneration,
          signal: linkedSignal,
          diskFullGuard,
        });
      }

      if (!listRes.response.ok || !listRes.data) {
        throw toNotesRequestError(
          listRes,
          `GET /api/v1/notes failed with HTTP ${listRes.response.status}`,
        );
      }

      const page = listRes.data;
      for (const item of page.items ?? []) {
        const id = item.id.trim();
        if (id && !listedById.has(id)) {
          listedById.set(id, item);
        }
      }

      if (!page.has_more) {
        listingComplete = true;
        break;
      }
      const nextCursor = page.next_cursor ?? undefined;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    const listedNotes = [...listedById.values()];
    const pinnedById = new Map<string, boolean>();
    for (const note of listedNotes) {
      pinnedById.set(note.id, Boolean(note.pinned));
    }

    // 2. Atomically inside one guarded transaction: read existing rows, prune
    //    stale rows absent from the complete listing (skipping any row with a
    //    committed write epoch newer than `listingToken`), order candidates in
    //    retention-priority order (`last_opened_ms DESC, modified_ms DESC,
    //    note_id ASC`), skip unchanged bodies strictly when `modified_at` AND
    //    `size_bytes` match, and apply cheap pre-listing-guarded pin-only
    //    UPDATEs when only `pinned` changed.
    let idsToFetch: string[] = [];

    const planOutcome = await core.queue.enqueue<void>(
      NOTES_DEFAULT_WRITE_LANE,
      async (scope) => {
        let committedPinIds: string[] = [];
        let plannedFetchIds: string[] = [];

        const txOutcome = await scope.runTransaction(async (tx) => {
          committedPinIds = [];
          plannedFetchIds = [];

          const existingRows = await tx.getAll<{
            readonly note_id: string;
            readonly modified_at: string;
            readonly content_bytes: number;
            readonly pinned: number;
            readonly last_opened_ms: number;
          }>(
            'SELECT note_id, modified_at, content_bytes, pinned, last_opened_ms FROM notes_offline_text',
          );

          const staleIds: string[] = [];
          const existingById = new Map<
            string,
            {
              readonly modifiedAt: string;
              readonly contentBytes: number;
              readonly pinned: boolean;
              readonly lastOpenedMs: number;
            }
          >();

          for (const row of existingRows) {
            if (!listedById.has(row.note_id)) {
              if (listingComplete && !writeOrder.isStale(row.note_id, listingToken)) {
                staleIds.push(row.note_id);
              }
            } else {
              existingById.set(row.note_id, {
                modifiedAt: row.modified_at,
                contentBytes: Number(row.content_bytes),
                pinned: Number(row.pinned) === 1,
                lastOpenedMs: Number(row.last_opened_ms ?? 0),
              });
            }
          }

          if (staleIds.length > 0) {
            await evictNotesTx(tx, staleIds, { clearRecents: false });
          }

          const sortedNotes = [...listedNotes].sort((a, b) => {
            const aOpened = existingById.get(a.id)?.lastOpenedMs ?? 0;
            const bOpened = existingById.get(b.id)?.lastOpenedMs ?? 0;
            if (aOpened !== bOpened) {
              return bOpened - aOpened;
            }
            const aMod = parseNoteTimestampMs(a.modified_at);
            const bMod = parseNoteTimestampMs(b.modified_at);
            if (aMod !== bMod) {
              return bMod - aMod;
            }
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
          });

          const pinUpdates: { readonly noteId: string; readonly pinned: boolean }[] = [];
          let projectedBytes = 0;

          for (const note of sortedNotes) {
            const sizeBytes = Math.max(0, Number(note.size_bytes ?? 0));
            const existing = existingById.get(note.id);
            if (
              existing &&
              existing.modifiedAt === note.modified_at &&
              existing.contentBytes === sizeBytes
            ) {
              projectedBytes += existing.contentBytes;
              if (existing.pinned !== Boolean(note.pinned)) {
                pinUpdates.push({ noteId: note.id, pinned: Boolean(note.pinned) });
              }
              continue;
            }
            if (
              effectiveMaxBytes === 0 ||
              (projectedBytes > effectiveMaxBytes && effectiveMaxBytes > 0)
            ) {
              continue;
            }
            plannedFetchIds.push(note.id);
            projectedBytes += sizeBytes;
          }

          for (const upd of pinUpdates) {
            if (core.fences.isIdFenced('notes', upd.noteId, listingToken)) {
              continue;
            }
            if (writeOrder.isStale(upd.noteId, listingToken)) {
              continue;
            }
            await tx.run('UPDATE notes_offline_text SET pinned = ? WHERE note_id = ?', [
              upd.pinned ? 1 : 0,
              upd.noteId,
            ]);
            committedPinIds.push(upd.noteId);
          }
        });

        if (!txOutcome.ok) {
          accumulators.stoppedReason = txOutcome.reason;
          return;
        }

        idsToFetch = plannedFetchIds;
        if (committedPinIds.length > 0) {
          writeOrder.recordCommitted(committedPinIds, listingToken);
        }
      },
      {
        expectedGeneration,
        priority: 'background',
        signal: linkedSignal,
        diskFullGuard,
        useFtsLane: true,
      },
    );

    if (!planOutcome.ok) {
      accumulators.stoppedReason = planOutcome.reason;
      return buildResult({
        mode: initialMode,
        accumulators,
        effectiveMaxBytes,
        expectedGeneration,
        signal: linkedSignal,
        diskFullGuard,
      });
    }

    if (isStopped()) {
      return buildResult({
        mode: initialMode,
        accumulators,
        effectiveMaxBytes,
        expectedGeneration,
        signal: linkedSignal,
        diskFullGuard,
      });
    }

    // 3. Stream candidate Markdown bodies via `POST /api/v1/notes/batch` (or
    //    bounded single-note fallback) committing chunk-by-chunk with LRU cap.
    const mode = await streamBatchOrFallback({
      apiClient,
      ids: idsToFetch,
      pinnedById,
      listingToken,
      expectedGeneration,
      effectiveMaxBytes,
      capabilities: options?.capabilities,
      resolveNow,
      signal: linkedSignal,
      diskFullGuard,
      accumulators,
    });

    // 4. Enforce final 500 MiB LRU cap (handles tight-cap shrinks when `idsToFetch` was empty).
    await enforceFinalBudget({
      expectedGeneration,
      effectiveMaxBytes,
      signal: linkedSignal,
      diskFullGuard,
      accumulators,
    });

    return buildResult({
      mode,
      accumulators,
      effectiveMaxBytes,
      expectedGeneration,
      signal: linkedSignal,
      diskFullGuard,
    });
  }

  async function refreshNoteIdsInner(
    noteIds: readonly string[],
    options: RefreshNoteIdsOptions | undefined,
    linkedSignal: AbortSignal | undefined,
  ): Promise<NotesHydrateResult> {
    const effectiveMaxBytes = normalizeOfflineNotesMaxBytes(options?.maxBytes ?? defaultMaxBytes);
    const expectedGeneration = options?.expectedGeneration ?? core.queue.captureGeneration();
    const apiClient = selectApiClient(deps, options?.client);
    const resolveNow = options?.now ?? defaultNow;
    const diskFullGuard = options?.diskFullGuard;
    const initialMode: NoteHydrationMode = shouldUseBatchEndpoint(options?.capabilities)
      ? 'batch'
      : 'single_fallback';

    const accumulators: HydrationAccumulators = {
      hydratedIds: [],
      missingIds: [],
      evictedIds: [],
      stoppedReason: null,
    };

    const isStaleGeneration = () => core.cache.getRebuildGeneration() !== expectedGeneration;
    const isStopped = () =>
      Boolean(linkedSignal?.aborted) ||
      isSessionTearingDown() ||
      isStaleGeneration() ||
      Boolean(diskFullGuard?.isDiskFull()) ||
      accumulators.stoppedReason !== null;

    if (isStopped()) {
      return buildResult({
        mode: initialMode,
        accumulators,
        effectiveMaxBytes,
        expectedGeneration,
        signal: linkedSignal,
        diskFullGuard,
      });
    }

    const candidateIds = await filterKnownNonNoteDriveIds(noteIds);
    if (isStopped() || candidateIds.length === 0) {
      return buildResult({
        mode: initialMode,
        accumulators,
        effectiveMaxBytes,
        expectedGeneration,
        signal: linkedSignal,
        diskFullGuard,
      });
    }

    const mode = await streamBatchOrFallback({
      apiClient,
      ids: candidateIds,
      pinnedById: new Map(),
      expectedGeneration,
      effectiveMaxBytes,
      capabilities: options?.capabilities,
      resolveNow,
      signal: linkedSignal,
      diskFullGuard,
      accumulators,
    });

    await enforceFinalBudget({
      expectedGeneration,
      effectiveMaxBytes,
      signal: linkedSignal,
      diskFullGuard,
      accumulators,
    });

    return buildResult({
      mode,
      accumulators,
      effectiveMaxBytes,
      expectedGeneration,
      signal: linkedSignal,
      diskFullGuard,
    });
  }

  async function hydrateAll(options?: HydrateAllNotesOptions): Promise<NotesHydrateResult> {
    const linked = createLinkedAbortSignal(options?.signal, core.teardownSignal);
    const effectiveMaxBytes = normalizeOfflineNotesMaxBytes(options?.maxBytes ?? defaultMaxBytes);
    const mode: NoteHydrationMode = shouldUseBatchEndpoint(options?.capabilities)
      ? 'batch'
      : 'single_fallback';
    try {
      return await trackSerialized<NotesHydrateResult>(
        linked.signal,
        async (): Promise<NotesHydrateResult> => {
          const usage = await readUsageSafely(effectiveMaxBytes);
          return {
            mode,
            hydratedIds: [],
            missingIds: [],
            evictedIds: [],
            totalBytes: usage.totalBytes,
            noteCount: usage.noteCount,
            aborted: true,
          };
        },
        () => hydrateAllInner(options, linked.signal),
      );
    } finally {
      linked.cleanup();
    }
  }

  async function refreshNoteIds(
    noteIds: readonly string[],
    options?: RefreshNoteIdsOptions,
  ): Promise<NotesHydrateResult> {
    const linked = createLinkedAbortSignal(options?.signal, core.teardownSignal);
    const effectiveMaxBytes = normalizeOfflineNotesMaxBytes(options?.maxBytes ?? defaultMaxBytes);
    const mode: NoteHydrationMode = shouldUseBatchEndpoint(options?.capabilities)
      ? 'batch'
      : 'single_fallback';
    try {
      return await trackSerialized<NotesHydrateResult>(
        linked.signal,
        async (): Promise<NotesHydrateResult> => {
          const usage = await readUsageSafely(effectiveMaxBytes);
          return {
            mode,
            hydratedIds: [],
            missingIds: [],
            evictedIds: [],
            totalBytes: usage.totalBytes,
            noteCount: usage.noteCount,
            aborted: true,
          };
        },
        () => refreshNoteIdsInner(noteIds, options, linked.signal),
      );
    } finally {
      linked.cleanup();
    }
  }

  function handleSyncChanges(
    changes: readonly StoreSyncChange[],
    options?: RefreshNoteIdsOptions,
  ): Promise<NotesHydrateResult> {
    const ids = extractNoteIdsToRefreshFromSyncChanges(changes);
    return refreshNoteIds(ids, options);
  }

  function queueSyncChanges(changes: readonly StoreSyncChange[]): void {
    if (isSessionTearingDown()) {
      return;
    }
    const ids = extractNoteIdsToRefreshFromSyncChanges(changes);
    if (ids.length === 0) {
      return;
    }
    for (const id of ids) {
      queuedSyncRefreshIds.add(id);
    }
    if (queuedFlushPromise) {
      return;
    }
    queuedFlushPromise = Promise.resolve().then(() => {
      queuedFlushPromise = null;
      const batch = [...queuedSyncRefreshIds];
      queuedSyncRefreshIds.clear();
      if (batch.length === 0 || isSessionTearingDown()) {
        return;
      }
      return refreshNoteIds(batch).then(
        () => undefined,
        (error) => {
          deps.onBackgroundError?.(error);
        },
      );
    });
  }

  return Object.freeze({
    maxBytes: defaultMaxBytes,
    hydrateAll,
    refreshNoteIds,
    handleSyncChanges,
    queueSyncChanges,
    waitForIdle,
  });
}
