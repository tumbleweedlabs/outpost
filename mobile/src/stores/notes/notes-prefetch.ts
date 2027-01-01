import type { CapabilitySource } from '../../auth/capabilities';
import {
  ALL_NOTES_SCOPE,
  type NoteFolderList,
  type NoteOfflineSummary,
  type NotesListRequest,
  type NotesSort,
  type NotesTagCount,
  type ScratchpadDocument,
} from '../../notes';
import { isDiskFullError, type DiskFullGuard } from '../../storage/disk-full';
import type { StoreCoreBundle } from '../core/index';
import { createLinkedAbortSignal } from '../core/reconcile-coordinator';
import type {
  NoteList,
  NotesFetchOperations,
  NotesStoreApiClientMode,
} from './notes-fetches';
import type { NotesHydrationOperations } from './notes-hydration';
import type { ReadOfflineSummariesOptions } from './notes-reads';
import { dedupeNoteIds } from './notes-sqlite';

export type NotesPrefetchBudget = 'short' | 'full';

/**
 * Incremental step payload emitted right after each completed step of
 * `prefetchBackground` so thin caller bridges can update `QueryClient` and
 * persist compact launch snapshots immediately.
 */
export type NotesBackgroundPrefetchStepEvent =
  | {
      readonly kind: 'folders';
      readonly folderTree: NoteFolderList;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'list';
      readonly request: NotesListRequest;
      readonly page1: NoteList;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'tags';
      readonly tags: readonly NotesTagCount[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'scratchpad';
      readonly doc?: ScratchpadDocument;
      readonly latestSeq?: string | null;
    }
  | {
      readonly kind: 'offline_summaries';
      readonly summaries: readonly NoteOfflineSummary[];
    };

export interface NotesBackgroundPrefetchOptions {
  /** `'short'` daytime burst vs. `'full'` periodic sweep (defaults to `'full'`). */
  readonly budget?: NotesPrefetchBudget;
  /**
   * Explicit Notes sort passed from the caller's preferences cache (defaults
   * to `'modified'`).
   */
  readonly sort?: NotesSort;
  /** Optional server-capability override (defaults to `deps.getCapabilities?.()`). */
  readonly capabilities?: CapabilitySource;
  /** API client lane override (defaults to `'background'`). */
  readonly client?: NotesStoreApiClientMode;
  readonly signal?: AbortSignal;
  /** Optional per-run `DiskFullGuard` (defaults to `core.createDiskFullGuard()`). */
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string | (() => number | string);
  /**
   * Optional specific Note IDs from foreground delta sync (`item.changed` /
   * `/api/v1/sync/changes`) to refresh incrementally while the Notes tab is
   * inactive.
   */
  readonly targetNoteIds?: readonly string[];
  /**
   * Whether to run `hydrateAll()` when `targetNoteIds` is empty (defaults to
   * `true` for both `'short'` and `'full'` budgets so short iOS
   * `BGAppRefreshTask` bursts still hydrate newly edited bodies; pass `false`
   * for quiet inactive-tab folder/scratchpad refreshes where delta sync already
   * queued Note IDs).
   */
  readonly hydrateAllBodies?: boolean;
  /**
   * Optional foreground Scratchpad refresh callback (for example
   * `ScratchpadSession.refresh({ throwOnError: true })`). When omitted, uses
   * `stores.notes.fetchScratchpad(...)`.
   */
  readonly refreshScratchpad?: (signal: AbortSignal | undefined) => Promise<void>;
  /** Incremental callback fired after each completed step. */
  readonly onStep?: (event: NotesBackgroundPrefetchStepEvent) => void | Promise<void>;
}

export interface NotesBackgroundPrefetchResult {
  readonly foldersCount: number;
  readonly notesCount: number;
  readonly tagsCount: number;
  readonly hydratedNoteIds: readonly string[];
  readonly scratchpadRefreshed: boolean;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly staleGeneration: boolean;
  readonly failedSteps: readonly string[];
}

export interface NotesPrefetchDeps {
  readonly core: StoreCoreBundle;
  readonly fetches: NotesFetchOperations;
  readonly hydration: NotesHydrationOperations;
  readonly readOfflineSummaries: (
    options?: ReadOfflineSummariesOptions,
  ) => Promise<NoteOfflineSummary[]>;
}

type EmitStepOutcome = 'ok' | 'disk_full' | 'stopped';

function resolveNowIso(now: string | (() => number | string) | undefined): string {
  if (typeof now === 'string') {
    return now;
  }
  if (typeof now === 'function') {
    const value = now();
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return new Date(value).toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * Orchestrates the 5-step Notes background prefetch in order:
 * 1. `fetchFolderTree` → `onStep({ kind: 'folders', folderTree, latestSeq })`
 * 2. Unfiltered All Notes page 1 (`fetchNotesPage` with explicit `sort`
 *    defaulting to `'modified'`) → `onStep({ kind: 'list', request, page1, latestSeq })`
 * 3. Best-effort `fetchTags` → `onStep({ kind: 'tags', tags, latestSeq })`
 * 4. Scratchpad (`refreshScratchpad` foreground override or `fetchScratchpad`)
 *    → `onStep({ kind: 'scratchpad', ... })`
 * 5. Markdown body hydration/refresh (`refreshNoteIds`, `hydrateAll`, or
 *    `waitForIdle`) + `readOfflineSummaries` →
 *    `onStep({ kind: 'offline_summaries', summaries })`
 *
 * Halts cleanly on `signal.aborted`, `teardownSignal`, cache rebuild generation
 * mismatch, or a tripped per-run `DiskFullGuard`.
 */
export async function prefetchNotesBackgroundInStore(
  deps: NotesPrefetchDeps,
  options?: NotesBackgroundPrefetchOptions,
): Promise<NotesBackgroundPrefetchResult> {
  const budget: NotesPrefetchBudget = options?.budget ?? 'full';
  const sort: NotesSort = options?.sort ?? 'modified';
  const client: NotesStoreApiClientMode = options?.client ?? 'background';
  const diskFullGuard = options?.diskFullGuard ?? deps.core.createDiskFullGuard();
  const runGeneration = deps.core.queue.captureGeneration();
  const linked = createLinkedAbortSignal(options?.signal, deps.core.teardownSignal);
  const signal = linked.signal;

  const failedSteps: string[] = [];
  let foldersCount = 0;
  let notesCount = 0;
  let tagsCount = 0;
  let hydratedNoteIds: readonly string[] = [];
  let scratchpadRefreshed = false;

  const isStaleGeneration = (): boolean =>
    deps.core.cache.getRebuildGeneration() !== runGeneration;
  const isAborted = (): boolean =>
    Boolean(signal?.aborted) || deps.core.queue.isTearingDown();
  const isDiskFull = (): boolean => diskFullGuard.isDiskFull();
  const shouldStop = (): boolean => isAborted() || isStaleGeneration() || isDiskFull();

  const makeResult = (overrides?: {
    readonly stoppedOnDiskFull?: boolean;
    readonly staleGeneration?: boolean;
  }): NotesBackgroundPrefetchResult => ({
    foldersCount,
    notesCount,
    tagsCount,
    hydratedNoteIds,
    scratchpadRefreshed,
    stoppedOnDiskFull: overrides?.stoppedOnDiskFull ?? isDiskFull(),
    aborted: isAborted(),
    staleGeneration: overrides?.staleGeneration ?? isStaleGeneration(),
    failedSteps,
  });

  const emitStep = async (
    event: NotesBackgroundPrefetchStepEvent,
  ): Promise<EmitStepOutcome> => {
    if (shouldStop()) {
      return isDiskFull() ? 'disk_full' : 'stopped';
    }
    if (!options?.onStep) {
      return 'ok';
    }
    const res = await diskFullGuard.run(async () => {
      await options.onStep?.(event);
    });
    if (!res.ok || isDiskFull()) {
      return 'disk_full';
    }
    return shouldStop() ? 'stopped' : 'ok';
  };

  try {
    if (shouldStop()) {
      return makeResult();
    }

    // 1. Registered Note Folders + nested subfolder tree (`notes.folders_snapshot`)
    try {
      const folderRes = await deps.fetches.fetchFolderTree({
        client,
        signal,
        diskFullGuard,
        expectedGeneration: runGeneration,
        now: resolveNowIso(options?.now),
      });
      if (folderRes.cacheWrite.skipReason === 'disk_full' || isDiskFull()) {
        return makeResult({ stoppedOnDiskFull: true });
      }
      if (folderRes.cacheWrite.skipReason === 'stale_generation' || isStaleGeneration()) {
        return makeResult({ staleGeneration: true });
      }
      if (shouldStop()) {
        return makeResult();
      }
      foldersCount = folderRes.data.items?.length ?? 0;
      const stepOutcome = await emitStep({
        kind: 'folders',
        folderTree: folderRes.data,
        latestSeq: folderRes.latestSeq,
      });
      if (stepOutcome !== 'ok') {
        return makeResult({ stoppedOnDiskFull: stepOutcome === 'disk_full' || isDiskFull() });
      }
    } catch (error) {
      if (isDiskFullError(error) || isDiskFull()) {
        return makeResult({ stoppedOnDiskFull: true });
      }
      if (shouldStop()) {
        return makeResult();
      }
      failedSteps.push('folders');
    }

    // 2. Unfiltered All Notes page 1 (compact first-frame launch snapshot)
    if (!shouldStop()) {
      try {
        const request: NotesListRequest = {
          scopeId: ALL_NOTES_SCOPE,
          tags: [],
          sort,
          serverRecent: false,
        };
        const listRes = await deps.fetches.fetchNotesPage({
          request,
          client,
          signal,
          capabilities: options?.capabilities,
        });
        if (shouldStop()) {
          return makeResult();
        }
        notesCount = listRes.data.items?.length ?? 0;
        const stepOutcome = await emitStep({
          kind: 'list',
          request,
          page1: listRes.data,
          latestSeq: listRes.latestSeq,
        });
        if (stepOutcome !== 'ok') {
          return makeResult({ stoppedOnDiskFull: stepOutcome === 'disk_full' || isDiskFull() });
        }
      } catch (error) {
        if (isDiskFullError(error) || isDiskFull()) {
          return makeResult({ stoppedOnDiskFull: true });
        }
        if (shouldStop()) {
          return makeResult();
        }
        failedSteps.push('list');
      }
    }

    // 3. Notes tags (best-effort metadata — failures never block list/bodies or add to failedSteps)
    if (!shouldStop()) {
      try {
        const tagsRes = await deps.fetches.fetchTags({
          client,
          signal,
        });
        if (shouldStop()) {
          return makeResult();
        }
        tagsCount = tagsRes.data.length;
        const stepOutcome = await emitStep({
          kind: 'tags',
          tags: tagsRes.data,
          latestSeq: tagsRes.latestSeq,
        });
        if (stepOutcome !== 'ok') {
          return makeResult({ stoppedOnDiskFull: stepOutcome === 'disk_full' || isDiskFull() });
        }
      } catch (error) {
        if (isDiskFullError(error) || isDiskFull()) {
          return makeResult({ stoppedOnDiskFull: true });
        }
        if (shouldStop()) {
          return makeResult();
        }
        // Best-effort metadata; core list and bodies still proceed.
      }
    }

    // 4. Workspace Scratchpad (`notes.scratchpad.document`)
    if (!shouldStop()) {
      try {
        if (options?.refreshScratchpad) {
          await options.refreshScratchpad(signal);
          if (shouldStop()) {
            return makeResult();
          }
          scratchpadRefreshed = true;
          const stepOutcome = await emitStep({ kind: 'scratchpad' });
          if (stepOutcome !== 'ok') {
            return makeResult({ stoppedOnDiskFull: stepOutcome === 'disk_full' || isDiskFull() });
          }
        } else {
          const scratchpadRes = await deps.fetches.fetchScratchpad({
            client,
            signal,
            diskFullGuard,
            expectedGeneration: runGeneration,
            now: resolveNowIso(options?.now),
          });
          if (scratchpadRes.cacheWrite.skipReason === 'disk_full' || isDiskFull()) {
            return makeResult({ stoppedOnDiskFull: true });
          }
          if (
            scratchpadRes.cacheWrite.skipReason === 'stale_generation' ||
            isStaleGeneration()
          ) {
            return makeResult({ staleGeneration: true });
          }
          if (shouldStop()) {
            return makeResult();
          }
          scratchpadRefreshed = true;
          const stepOutcome = await emitStep({
            kind: 'scratchpad',
            doc: scratchpadRes.data,
            latestSeq: scratchpadRes.latestSeq,
          });
          if (stepOutcome !== 'ok') {
            return makeResult({ stoppedOnDiskFull: stepOutcome === 'disk_full' || isDiskFull() });
          }
        }
      } catch (error) {
        if (isDiskFullError(error) || isDiskFull()) {
          return makeResult({ stoppedOnDiskFull: true });
        }
        if (shouldStop()) {
          return makeResult();
        }
        failedSteps.push('scratchpad');
      }
    }

    // 5. Markdown body hydration/refresh (500 MiB LRU cap) + compact offline summaries
    if (!shouldStop()) {
      try {
        const targetNoteIds = dedupeNoteIds(options?.targetNoteIds);
        const shouldHydrateAll =
          options?.hydrateAllBodies ?? (budget === 'full' || budget === 'short');
        const nowFn = options?.now ? () => resolveNowIso(options.now) : undefined;

        if (targetNoteIds.length > 0) {
          const refreshed = await deps.hydration.refreshNoteIds(targetNoteIds, {
            signal,
            diskFullGuard,
            client,
            capabilities: options?.capabilities,
            expectedGeneration: runGeneration,
            ...(nowFn ? { now: nowFn } : {}),
          });
          hydratedNoteIds = refreshed.hydratedIds;
          if (refreshed.stoppedOnDiskFull || isDiskFull()) {
            return makeResult({ stoppedOnDiskFull: true });
          }
          if (refreshed.staleGeneration || isStaleGeneration()) {
            return makeResult({ staleGeneration: true });
          }
          if (refreshed.aborted || shouldStop()) {
            return makeResult();
          }
        } else if (shouldHydrateAll) {
          const hydrated = await deps.hydration.hydrateAll({
            signal,
            diskFullGuard,
            client,
            capabilities: options?.capabilities,
            expectedGeneration: runGeneration,
            ...(nowFn ? { now: nowFn } : {}),
          });
          hydratedNoteIds = hydrated.hydratedIds;
          if (hydrated.stoppedOnDiskFull || isDiskFull()) {
            return makeResult({ stoppedOnDiskFull: true });
          }
          if (hydrated.staleGeneration || isStaleGeneration()) {
            return makeResult({ staleGeneration: true });
          }
          if (hydrated.aborted || shouldStop()) {
            return makeResult();
          }
        } else {
          if (signal) {
            let onAbort: (() => void) | undefined;
            try {
              await new Promise<void>((resolve, reject) => {
                if (signal.aborted) {
                  resolve();
                  return;
                }
                onAbort = () => resolve();
                signal.addEventListener('abort', onAbort, { once: true });
                deps.hydration.waitForIdle().then(resolve, reject);
              });
            } finally {
              if (onAbort) {
                signal.removeEventListener('abort', onAbort);
              }
            }
          } else {
            await deps.hydration.waitForIdle();
          }
          if (shouldStop()) {
            return makeResult();
          }
        }

        const summaries = await deps.readOfflineSummaries();
        if (shouldStop()) {
          return makeResult();
        }
        const stepOutcome = await emitStep({
          kind: 'offline_summaries',
          summaries,
        });
        if (stepOutcome !== 'ok') {
          return makeResult({ stoppedOnDiskFull: stepOutcome === 'disk_full' || isDiskFull() });
        }
      } catch (error) {
        if (isDiskFullError(error) || isDiskFull()) {
          return makeResult({ stoppedOnDiskFull: true });
        }
        if (shouldStop()) {
          return makeResult();
        }
        failedSteps.push('bodies');
      }
    }

    return makeResult();
  } finally {
    linked.cleanup();
  }
}
