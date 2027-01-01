import type { OutpostApiClient } from '@outpost/api-client';
import type { NoteDraft } from '@outpost/notes-editor-core/session';

import type { CapabilitySource } from '../../auth/capabilities';
import type { SessionTeardownCallback } from '../../core/runtime/app-stores';
import {
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  type CachedNoteLinkRecord,
  type NoteFolderList,
  type NoteOfflineRecord,
  type NoteOfflineSummary,
  type NotesTagCount,
  type OfflineNotesUsage,
  type ScratchpadDocument,
} from '../../notes';
import type {
  FenceToken,
  StoreCoreBundle,
  StoreSyncChange,
  StoreSyncReconcileDelegate,
  StoreWriteOutcome,
} from '../core';
import {
  createNotesFetchOperations,
  type FetchNoteFolderTreeOptions,
  type FetchNoteOptions,
  type FetchNotesPageOptions,
  type FetchNoteTagsOptions,
  type FetchScratchpadOptions,
  type NoteDocument,
  type NoteList,
  type NotesStoreFetchResult,
} from './notes-fetches';
import {
  createNotesHydrationOperations,
  type HydrateAllNotesOptions,
  type NotesHydrateResult,
  type RefreshNoteIdsOptions,
  type WaitForNotesIdleOptions,
} from './notes-hydration';
import {
  prefetchNotesBackgroundInStore,
  type NotesBackgroundPrefetchOptions,
  type NotesBackgroundPrefetchResult,
} from './notes-prefetch';
import {
  createNotesProjectionOperations,
  type EvictNotesOptions,
  type ProjectReplayedNoteInput,
  type ProjectReplayedNoteOptions,
  type ProjectReplayedNoteResult,
  type SetNotesPinnedOptions,
  type SetNotesPinnedResult,
  type TouchNoteOpenedOptions,
  type UpsertOfflineNotesOptions,
  type UpsertOfflineNotesResult,
  type WriteNoteDocumentOptions,
  type WriteNoteDocumentResult,
} from './notes-projections-reconcile';
import {
  readFolderTreeSnapshotFromStore,
  readNoteForLinkLookupFromStore,
  readNoteFromStore,
  readOfflineSummariesFromStore,
  readStorageUsageFromStore,
  type ReadOfflineSummariesOptions,
} from './notes-reads';
import {
  createNotesScratchpadAndDraftOperations,
  type NotesMetadataWriteResult,
  type NotesRecoveryDraftOptions,
  type NotesScratchpadOfflineCache,
  type WriteNotesPrefOptions,
  type WriteScratchpadOptions,
} from './notes-scratchpad-drafts';
import { normalizeOfflineNotesMaxBytes, type NoteOfflineUpsertInput } from './notes-sqlite';
import {
  createNotesWriteOrderTracker,
  type CreateNotesWriteOrderTrackerOptions,
} from './notes-write-epoch';

export interface NotesReadThroughStoreDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly getCapabilities?: () => CapabilitySource;
  /**
   * Canonical two-table non-Note Drive ID lookup seam (injected from
   * `stores.drive.lookupKnownNonNoteDriveIds` in `createMobileAppStores`) so
   * `refreshNoteIds` skips folders and non-Markdown Drive uploads without
   * cross-store imports.
   */
  readonly lookupKnownNonNoteDriveIds?: (ids: readonly string[]) => Promise<ReadonlySet<string>>;
  /** Registers teardown drain/cancel strictly before `storage.close()`. */
  readonly registerSessionTeardown?: (fn: SessionTeardownCallback) => () => void;
  /** Maximum offline Markdown text storage cap (defaults to 500 MiB, ADR-0036). */
  readonly maxBytes?: number;
  /** Maximum Note IDs per `POST /api/v1/notes/batch` request (defaults to 100, clamped 1..100). */
  readonly batchSize?: number;
  /** Maximum concurrent `GET /api/v1/notes/{id}` requests in fallback mode (defaults to 4). */
  readonly fallbackConcurrency?: number;
  /** Optional clock override for deterministic testing. */
  readonly now?: () => string;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
  /** Optional bounded write-order tracker configuration (for deterministic testing). */
  readonly writeOrder?: CreateNotesWriteOrderTrackerOptions;
  /** Optional cap for the session-scoped recovery draft fallback overlay (defaults to `256`). */
  readonly maxRecoveryDraftFallbackEntries?: number;
}

/**
 * Framework-free Notes read-through store (`stores.notes`) owning instant
 * frame-1 SQLite reads, link/wikilink lookup, Instance fetch-and-cache
 * operations with confirmed `404` fencing, stateless Scratchpad caching and
 * serialized editor recovery drafts, local projections and Pending Changes
 * replay normalization, Phase 1 atomic delta-sync reconciliation, 500 MiB
 * least-recently-opened Markdown hydration with microtask-coalesced sync
 * refresh, and 5-step background prefetch.
 *
 * Explicitly omits `attachToCacheRebuilds()` so `WarmupCoordinator` remains
 * the sole battery/Low-Power-Mode-aware rebuild trigger.
 */
export interface NotesReadThroughStore {
  /** Maximum total offline Markdown text bytes enforced by this store (default 500 MiB). */
  readonly maxBytes: number;

  // Token & rebuild-generation capture (strictly before dispatch)
  readonly captureFenceToken: () => FenceToken;
  readonly captureGeneration: () => number;

  // External write-order coordination (invoked post-commit by stores.drive path rewrites)
  readonly recordExternalNoteWrite: (noteIds: readonly string[], writeToken: FenceToken) => void;

  // Instant frame-1 local reads
  readonly readOfflineSummaries: (
    options?: ReadOfflineSummariesOptions,
  ) => Promise<NoteOfflineSummary[]>;
  readonly readNote: (noteId: string) => Promise<NoteOfflineRecord | null>;
  readonly readNoteForLinkLookup: (
    idOrWikilink: string,
    isWikilink: boolean,
  ) => Promise<CachedNoteLinkRecord | null>;
  readonly readFolderTreeSnapshot: () => Promise<NoteFolderList | null>;
  readonly readScratchpad: () => Promise<ScratchpadDocument | null>;
  readonly readStorageUsage: () => Promise<OfflineNotesUsage>;
  readonly readLastScope: () => Promise<string | null>;
  readonly readLastNoteId: () => Promise<string | null>;
  readonly readRecoveryDraft: (noteId: string) => Promise<NoteDraft | null>;

  // Instance fetch-and-cache operations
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

  // 500 MiB LRU offline hydration & coalesced sync refresh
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

  // Local projections, editor helpers, Scratchpad cache & Pending Changes replay normalization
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
  readonly projectReplayedNote: (
    input: ProjectReplayedNoteInput,
    options: ProjectReplayedNoteOptions,
  ) => Promise<ProjectReplayedNoteResult>;
  readonly writeScratchpad: (
    doc: ScratchpadDocument,
    options?: WriteScratchpadOptions,
  ) => Promise<NotesMetadataWriteResult>;
  readonly createScratchpadOfflineCache: () => NotesScratchpadOfflineCache;
  readonly writeLastScope: (
    scopeId: string | null,
    options?: WriteNotesPrefOptions,
  ) => Promise<StoreWriteOutcome<void>>;
  readonly writeLastNoteId: (
    noteId: string | null,
    options?: WriteNotesPrefOptions,
  ) => Promise<StoreWriteOutcome<void>>;
  readonly writeRecoveryDraft: (
    noteId: string,
    draft: NoteDraft,
    options?: NotesRecoveryDraftOptions,
  ) => Promise<StoreWriteOutcome<void>>;
  readonly clearRecoveryDraft: (
    noteId: string,
    options?: NotesRecoveryDraftOptions,
  ) => Promise<StoreWriteOutcome<void>>;

  // Phase 1 sync reconciliation delegate
  readonly reconcileSyncChanges: StoreSyncReconcileDelegate;

  // 5-step background prefetch
  readonly prefetchBackground: (
    options?: NotesBackgroundPrefetchOptions,
  ) => Promise<NotesBackgroundPrefetchResult>;
}

/**
 * Creates a frozen, session-scoped `NotesReadThroughStore` isolated to a single
 * `(Instance, User)` workspace bundle (`ADR-0036`).
 */
export function createNotesReadThroughStore(
  deps: NotesReadThroughStoreDeps,
): NotesReadThroughStore {
  const maxBytes = normalizeOfflineNotesMaxBytes(deps.maxBytes ?? DEFAULT_OFFLINE_NOTES_MAX_BYTES);
  const writeOrder = createNotesWriteOrderTracker(deps.writeOrder);

  const scratchpadAndDrafts = createNotesScratchpadAndDraftOperations({
    core: deps.core,
    writeOrder,
    ...(deps.maxRecoveryDraftFallbackEntries !== undefined
      ? { maxRecoveryDraftFallbackEntries: deps.maxRecoveryDraftFallbackEntries }
      : {}),
  });

  const readDeps = {
    cache: deps.core.cache,
    maxBytes,
    lookupInMemoryRecoveryDraft: scratchpadAndDrafts.lookupInMemoryRecoveryDraft,
  };

  const fetches = createNotesFetchOperations({
    core: deps.core,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    writeOrder,
    maxBytes,
    ...(deps.getCapabilities ? { getCapabilities: deps.getCapabilities } : {}),
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  });

  const projections = createNotesProjectionOperations({
    core: deps.core,
    writeOrder,
    maxBytes,
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  });

  const hydration = createNotesHydrationOperations({
    core: deps.core,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    writeOrder,
    maxBytes,
    ...(deps.getCapabilities ? { getCapabilities: deps.getCapabilities } : {}),
    ...(deps.lookupKnownNonNoteDriveIds
      ? { lookupKnownNonNoteDriveIds: deps.lookupKnownNonNoteDriveIds }
      : {}),
    ...(deps.registerSessionTeardown
      ? { registerSessionTeardown: deps.registerSessionTeardown }
      : {}),
    ...(deps.batchSize !== undefined ? { batchSize: deps.batchSize } : {}),
    ...(deps.fallbackConcurrency !== undefined
      ? { fallbackConcurrency: deps.fallbackConcurrency }
      : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  });

  const readOfflineSummaries = (options?: ReadOfflineSummariesOptions) =>
    readOfflineSummariesFromStore(readDeps, options);

  const prefetchDeps = {
    core: deps.core,
    fetches,
    hydration,
    readOfflineSummaries,
  };

  return Object.freeze({
    maxBytes,

    captureFenceToken: () => deps.core.fences.captureFetchToken(),
    captureGeneration: () => deps.core.queue.captureGeneration(),

    recordExternalNoteWrite: projections.recordExternalNoteWrite,

    readOfflineSummaries,
    readNote: (noteId: string) => readNoteFromStore(readDeps, noteId),
    readNoteForLinkLookup: (idOrWikilink: string, isWikilink: boolean) =>
      readNoteForLinkLookupFromStore(readDeps, idOrWikilink, isWikilink),
    readFolderTreeSnapshot: () => readFolderTreeSnapshotFromStore(readDeps),
    readScratchpad: scratchpadAndDrafts.readScratchpad,
    readStorageUsage: () => readStorageUsageFromStore(readDeps),
    readLastScope: scratchpadAndDrafts.readLastScope,
    readLastNoteId: scratchpadAndDrafts.readLastNoteId,
    readRecoveryDraft: scratchpadAndDrafts.readRecoveryDraft,

    fetchFolderTree: fetches.fetchFolderTree,
    fetchNotesPage: fetches.fetchNotesPage,
    fetchTags: fetches.fetchTags,
    fetchNote: fetches.fetchNote,
    fetchScratchpad: fetches.fetchScratchpad,

    hydrateAll: hydration.hydrateAll,
    refreshNoteIds: hydration.refreshNoteIds,
    handleSyncChanges: hydration.handleSyncChanges,
    queueSyncChanges: hydration.queueSyncChanges,
    waitForIdle: hydration.waitForIdle,

    writeNoteDocument: projections.writeNoteDocument,
    upsertOfflineNotes: projections.upsertOfflineNotes,
    touchNoteOpened: projections.touchNoteOpened,
    setNotesPinned: projections.setNotesPinned,
    evictNotes: projections.evictNotes,
    projectReplayedNote: projections.projectReplayedNote,
    writeScratchpad: scratchpadAndDrafts.writeScratchpad,
    createScratchpadOfflineCache: scratchpadAndDrafts.createScratchpadOfflineCache,
    writeLastScope: scratchpadAndDrafts.writeLastScope,
    writeLastNoteId: scratchpadAndDrafts.writeLastNoteId,
    writeRecoveryDraft: scratchpadAndDrafts.writeRecoveryDraft,
    clearRecoveryDraft: scratchpadAndDrafts.clearRecoveryDraft,

    reconcileSyncChanges: projections.reconcileSyncChanges,

    prefetchBackground: (options?: NotesBackgroundPrefetchOptions) =>
      prefetchNotesBackgroundInStore(prefetchDeps, options),
  });
}
