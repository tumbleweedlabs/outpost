import type { NoteDraft } from '@outpost/notes-editor-core/session';

import {
  SCRATCHPAD_OFFLINE_CACHE_KEY,
  type ScratchpadDocument,
} from '../../notes';
import type { CacheOperationPriority } from '../../storage/cache-db';
import type { DiskFullGuard } from '../../storage/disk-full';
import type { StoreCoreBundle } from '../core/index';
import type { FenceToken } from '../core/tombstone-fence';
import type { StoreWriteOutcome, StoreWriteSkipReason } from '../core/types';
import {
  readLastNoteIdFromStore,
  readLastScopeFromStore,
  readRecoveryDraftFromStore,
  readScratchpadFromStore,
  type NotesRecoveryDraftOverlayLookup,
} from './notes-reads';
import {
  NOTES_LAST_NOTE_WRITE_LANE,
  NOTES_LAST_SCOPE_WRITE_LANE,
  NOTES_SCRATCHPAD_WRITE_LANE,
  deleteCachedLastNoteIdTx,
  deleteCachedLastScopeTx,
  deleteCachedRecoveryDraftTx,
  isScratchpadDocument,
  noteRecoveryDraftLane,
  writeCachedLastNoteIdTx,
  writeCachedLastScopeTx,
  writeCachedRecoveryDraftTx,
  writeCachedScratchpadTx,
} from './notes-sqlite';
import type { NotesWriteOrderTracker } from './notes-write-epoch';

/** Maximum per-session in-memory recovery draft fallback entries retained in LRU order. */
export const DEFAULT_RECOVERY_DRAFT_FALLBACK_MAX_ENTRIES = 256;

export interface NotesScratchpadAndDraftDeps {
  readonly core: StoreCoreBundle;
  readonly writeOrder: NotesWriteOrderTracker;
  /** Optional cap for the session-scoped recovery draft fallback overlay (default `256`). */
  readonly maxRecoveryDraftFallbackEntries?: number;
}

export interface NotesMetadataWriteResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly written: boolean;
  readonly droppedByStale: boolean;
}

export interface WriteScratchpadOptions {
  /**
   * Optional pre-request write token captured before a Scratchpad GET/refresh
   * so a slow GET never overwrites a newer committed Scratchpad save.
   */
  readonly writeToken?: FenceToken;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface NotesScratchpadOfflineCache {
  readonly captureWriteToken: () => FenceToken;
  readonly captureGeneration: () => number;
  readonly read: () => Promise<ScratchpadDocument | null>;
  readonly write: (doc: ScratchpadDocument, options?: WriteScratchpadOptions) => Promise<void>;
}

export interface WriteNotesPrefOptions {
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface NotesRecoveryDraftOptions {
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface NotesScratchpadAndDraftOperations {
  readonly readScratchpad: () => Promise<ScratchpadDocument | null>;
  readonly writeScratchpad: (
    doc: ScratchpadDocument,
    options?: WriteScratchpadOptions,
  ) => Promise<NotesMetadataWriteResult>;
  readonly createScratchpadOfflineCache: () => NotesScratchpadOfflineCache;
  readonly readLastScope: () => Promise<string | null>;
  readonly writeLastScope: (
    scopeId: string | null,
    options?: WriteNotesPrefOptions,
  ) => Promise<StoreWriteOutcome<void>>;
  readonly readLastNoteId: () => Promise<string | null>;
  readonly writeLastNoteId: (
    noteId: string | null,
    options?: WriteNotesPrefOptions,
  ) => Promise<StoreWriteOutcome<void>>;
  readonly readRecoveryDraft: (noteId: string) => Promise<NoteDraft | null>;
  readonly writeRecoveryDraft: (
    noteId: string,
    draft: NoteDraft,
    options?: NotesRecoveryDraftOptions,
  ) => Promise<StoreWriteOutcome<void>>;
  readonly clearRecoveryDraft: (
    noteId: string,
    options?: NotesRecoveryDraftOptions,
  ) => Promise<StoreWriteOutcome<void>>;
  /**
   * Internal lookup hook wired into `NotesReadDeps` so `readRecoveryDraftFromStore`
   * consults the session's in-memory fallback overlay consistently.
   */
  readonly lookupInMemoryRecoveryDraft: (noteId: string) => NotesRecoveryDraftOverlayLookup;
}

interface OverlayEntry<T> {
  readonly seq: number;
  readonly value: T | null;
  readonly generation: number;
}

function makeMetadataResult(
  fields: Partial<NotesMetadataWriteResult> & Pick<NotesMetadataWriteResult, 'ok'>,
): NotesMetadataWriteResult {
  return {
    ok: fields.ok,
    skipped: fields.skipped ?? false,
    stoppedReason: fields.stoppedReason ?? null,
    ...(fields.error !== undefined ? { error: fields.error } : {}),
    written: fields.written ?? false,
    droppedByStale: fields.droppedByStale ?? false,
  };
}

function normalizeFallbackCap(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_RECOVERY_DRAFT_FALLBACK_MAX_ENTRIES;
  }
  return Math.max(1, Math.floor(raw));
}

/**
 * Stateless, disk-full-guarded, rebuild-safe write of `notes.scratchpad.document`
 * guarded by the Notes store's metadata write-order epoch tracker.
 *
 * Uses `queue.enqueue(NOTES_SCRATCHPAD_WRITE_LANE, ...)` so recording the
 * post-commit metadata epoch happens strictly after SQLite commit and strictly
 * before the next Scratchpad write enters the lane.
 */
export async function writeScratchpadInStore(
  deps: Pick<NotesScratchpadAndDraftDeps, 'core' | 'writeOrder'>,
  doc: ScratchpadDocument,
  options?: WriteScratchpadOptions,
): Promise<NotesMetadataWriteResult> {
  if (!isScratchpadDocument(doc)) {
    return makeMetadataResult({ ok: true, written: false });
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const writeToken = options?.writeToken ?? fences.captureFetchToken();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const now = options?.now ?? new Date().toISOString();

  const enqueued = await queue.enqueue<NotesMetadataWriteResult>(
    NOTES_SCRATCHPAD_WRITE_LANE,
    async (scope) => {
      let droppedByStale = false;

      const outcome = await scope.runTransaction(async (tx) => {
        droppedByStale = false;
        if (deps.writeOrder.isMetadataStale(SCRATCHPAD_OFFLINE_CACHE_KEY, writeToken)) {
          droppedByStale = true;
          return;
        }
        await writeCachedScratchpadTx(tx, doc, now);
      });

      if (!outcome.ok) {
        return makeMetadataResult({
          ok: false,
          skipped: true,
          stoppedReason: outcome.reason,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        });
      }
      if (droppedByStale) {
        return makeMetadataResult({ ok: true, written: false, droppedByStale: true });
      }

      deps.writeOrder.recordMetadataCommitted(SCRATCHPAD_OFFLINE_CACHE_KEY, writeToken);
      return makeMetadataResult({ ok: true, written: true });
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  if (!enqueued.ok) {
    return makeMetadataResult({
      ok: false,
      skipped: true,
      stoppedReason: enqueued.reason,
      ...(enqueued.error !== undefined ? { error: enqueued.error } : {}),
    });
  }
  return enqueued.value;
}

/**
 * Creates a stateless `NotesScratchpadOfflineCache` adapter backed by
 * `readScratchpadFromStore` and `writeScratchpadInStore`, exposing
 * `captureWriteToken` / `captureGeneration` and forwarding optional pre-request
 * write tokens so slow Scratchpad GETs never overwrite newer saves.
 */
export function createScratchpadOfflineCacheInStore(
  deps: Pick<NotesScratchpadAndDraftDeps, 'core' | 'writeOrder'>,
): NotesScratchpadOfflineCache {
  return {
    captureWriteToken: () => deps.core.fences.captureFetchToken(),
    captureGeneration: () => deps.core.queue.captureGeneration(),
    read: () => readScratchpadFromStore({ cache: deps.core.cache }),
    write: async (doc, options) => {
      await writeScratchpadInStore(deps, doc, options);
    },
  };
}

/**
 * Creates session-scoped stateless Scratchpad cache operations alongside
 * serialized `last_scope`, `last_note`, and per-note recovery draft persistence
 * with delete-on-clear and generation-safe in-memory fallback when queue writes
 * are skipped (`disk_full`, `teardown`, or `aborted`).
 */
export function createNotesScratchpadAndDraftOperations(
  deps: NotesScratchpadAndDraftDeps,
): NotesScratchpadAndDraftOperations {
  const { core, writeOrder } = deps;
  const maxDraftFallbackEntries = normalizeFallbackCap(deps.maxRecoveryDraftFallbackEntries);

  let nextOpSeq = 0;
  let lastScopeOverlay: OverlayEntry<string> | null = null;
  let lastNoteOverlay: OverlayEntry<string> | null = null;
  const recoveryDraftOverlays = new Map<string, OverlayEntry<NoteDraft>>();

  function setDraftOverlay(noteId: string, entry: OverlayEntry<NoteDraft>): void {
    recoveryDraftOverlays.delete(noteId);
    recoveryDraftOverlays.set(noteId, entry);
    while (recoveryDraftOverlays.size > maxDraftFallbackEntries) {
      const oldest = recoveryDraftOverlays.keys().next();
      if (oldest.done) {
        break;
      }
      recoveryDraftOverlays.delete(oldest.value);
    }
  }

  function lookupInMemoryRecoveryDraft(noteId: string): NotesRecoveryDraftOverlayLookup {
    const cleanId = noteId.trim();
    if (!cleanId) {
      return { found: false, draft: null };
    }
    const entry = recoveryDraftOverlays.get(cleanId);
    if (!entry) {
      return { found: false, draft: null };
    }
    if (entry.generation !== core.cache.getRebuildGeneration()) {
      recoveryDraftOverlays.delete(cleanId);
      return { found: false, draft: null };
    }
    return { found: true, draft: entry.value };
  }

  async function readLastScope(): Promise<string | null> {
    if (lastScopeOverlay) {
      if (lastScopeOverlay.generation === core.cache.getRebuildGeneration()) {
        return lastScopeOverlay.value;
      }
      lastScopeOverlay = null;
    }
    return readLastScopeFromStore({ cache: core.cache });
  }

  async function writeLastScope(
    scopeId: string | null,
    options?: WriteNotesPrefOptions,
  ): Promise<StoreWriteOutcome<void>> {
    const normalized = typeof scopeId === 'string' ? scopeId.trim() : '';
    const nextValue = normalized.length > 0 ? normalized : null;
    const expectedGeneration = options?.expectedGeneration ?? core.queue.captureGeneration();
    const currentGeneration = core.cache.getRebuildGeneration();
    const priority: CacheOperationPriority = options?.priority ?? 'normal';
    const now = options?.now ?? new Date().toISOString();

    const opSeq = ++nextOpSeq;
    if (expectedGeneration === currentGeneration) {
      lastScopeOverlay = { seq: opSeq, value: nextValue, generation: expectedGeneration };
    }

    const outcome = await core.queue.runTransaction(
      async (tx) => {
        if (nextValue === null) {
          await deleteCachedLastScopeTx(tx);
        } else {
          await writeCachedLastScopeTx(tx, nextValue, now);
        }
      },
      {
        laneKey: NOTES_LAST_SCOPE_WRITE_LANE,
        expectedGeneration,
        priority,
        signal: options?.signal,
        diskFullGuard: options?.diskFullGuard,
      },
    );

    if (lastScopeOverlay?.seq === opSeq) {
      if (outcome.ok || outcome.reason === 'stale_generation') {
        lastScopeOverlay = null;
      }
    }
    return outcome;
  }

  async function readLastNoteId(): Promise<string | null> {
    if (lastNoteOverlay) {
      if (lastNoteOverlay.generation === core.cache.getRebuildGeneration()) {
        return lastNoteOverlay.value;
      }
      lastNoteOverlay = null;
    }
    return readLastNoteIdFromStore({ cache: core.cache });
  }

  async function writeLastNoteId(
    noteId: string | null,
    options?: WriteNotesPrefOptions,
  ): Promise<StoreWriteOutcome<void>> {
    const normalized = typeof noteId === 'string' ? noteId.trim() : '';
    const nextValue = normalized.length > 0 ? normalized : null;
    const expectedGeneration = options?.expectedGeneration ?? core.queue.captureGeneration();
    const currentGeneration = core.cache.getRebuildGeneration();
    const priority: CacheOperationPriority = options?.priority ?? 'normal';
    const now = options?.now ?? new Date().toISOString();

    const opSeq = ++nextOpSeq;
    if (expectedGeneration === currentGeneration) {
      lastNoteOverlay = { seq: opSeq, value: nextValue, generation: expectedGeneration };
    }

    const outcome = await core.queue.runTransaction(
      async (tx) => {
        if (nextValue === null) {
          await deleteCachedLastNoteIdTx(tx);
        } else {
          await writeCachedLastNoteIdTx(tx, nextValue, now);
        }
      },
      {
        laneKey: NOTES_LAST_NOTE_WRITE_LANE,
        expectedGeneration,
        priority,
        signal: options?.signal,
        diskFullGuard: options?.diskFullGuard,
      },
    );

    if (lastNoteOverlay?.seq === opSeq) {
      if (outcome.ok || outcome.reason === 'stale_generation') {
        lastNoteOverlay = null;
      }
    }
    return outcome;
  }

  function readRecoveryDraft(noteId: string): Promise<NoteDraft | null> {
    return readRecoveryDraftFromStore(
      { cache: core.cache, lookupInMemoryRecoveryDraft },
      noteId,
    );
  }

  async function mutateRecoveryDraft(
    noteId: string,
    draft: NoteDraft | null,
    options?: NotesRecoveryDraftOptions,
  ): Promise<StoreWriteOutcome<void>> {
    const cleanId = noteId.trim();
    if (!cleanId) {
      return { ok: true, skipped: false, value: undefined };
    }

    const expectedGeneration = options?.expectedGeneration ?? core.queue.captureGeneration();
    const currentGeneration = core.cache.getRebuildGeneration();
    const priority: CacheOperationPriority = options?.priority ?? 'normal';
    const now = options?.now ?? new Date().toISOString();

    const opSeq = ++nextOpSeq;
    if (expectedGeneration === currentGeneration) {
      setDraftOverlay(cleanId, { seq: opSeq, value: draft, generation: expectedGeneration });
    }

    const outcome = await core.queue.runTransaction(
      async (tx) => {
        if (draft === null) {
          await deleteCachedRecoveryDraftTx(tx, cleanId);
        } else {
          await writeCachedRecoveryDraftTx(tx, cleanId, draft, now);
        }
      },
      {
        laneKey: noteRecoveryDraftLane(cleanId),
        expectedGeneration,
        priority,
        signal: options?.signal,
        diskFullGuard: options?.diskFullGuard,
      },
    );

    if (recoveryDraftOverlays.get(cleanId)?.seq === opSeq) {
      if (outcome.ok || outcome.reason === 'stale_generation') {
        recoveryDraftOverlays.delete(cleanId);
      }
    }
    return outcome;
  }

  const scratchpadDeps = { core, writeOrder };

  return {
    readScratchpad: () => readScratchpadFromStore({ cache: core.cache }),
    writeScratchpad: (doc, options) => writeScratchpadInStore(scratchpadDeps, doc, options),
    createScratchpadOfflineCache: () => createScratchpadOfflineCacheInStore(scratchpadDeps),
    readLastScope,
    writeLastScope,
    readLastNoteId,
    writeLastNoteId,
    readRecoveryDraft,
    writeRecoveryDraft: (noteId, draft, options) => mutateRecoveryDraft(noteId, draft, options),
    clearRecoveryDraft: (noteId, options) => mutateRecoveryDraft(noteId, null, options),
    lookupInMemoryRecoveryDraft,
  };
}
