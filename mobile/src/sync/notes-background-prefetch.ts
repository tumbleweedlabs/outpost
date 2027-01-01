import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import type { CapabilitySource } from '../auth/capabilities';
import type { MobileAppStores } from '../core/runtime/app-stores';
import { NOTES_QUERY_KEYS, noteItemFromOffline, type NotesSort } from '../notes';
import type { DiskFullGuard } from '../storage/disk-full';
import type {
  NoteList,
  NotesBackgroundPrefetchResult,
  NotesBackgroundPrefetchStepEvent,
  NotesPrefetchBudget,
} from '../stores';

export type { NotesBackgroundPrefetchResult, NotesPrefetchBudget };

const LIVE_FOLDERS_KEY = [...NOTES_QUERY_KEYS.folders, 'live'] as const;
const SNAPSHOT_FOLDERS_KEY = [...NOTES_QUERY_KEYS.folders, 'snapshot'] as const;

function isNotesSort(value: unknown): value is NotesSort {
  return value === 'modified' || value === 'name' || value === 'created';
}

function resolveNotesSortHint(
  queryClient: QueryClient | undefined,
  explicitSort?: NotesSort,
): NotesSort | undefined {
  if (explicitSort !== undefined) {
    return explicitSort;
  }
  const prefs = queryClient?.getQueryData<{ readonly notes_sort?: NotesSort | null }>(
    NOTES_QUERY_KEYS.preferences,
  );
  return isNotesSort(prefs?.notes_sort) ? prefs.notes_sort : undefined;
}

/**
 * Bridges incremental `stores.notes.prefetchBackground` step completions into
 * `QueryClient` and persists compact launch snapshots immediately after each
 * step so an OS background wake expiry never loses partial progress.
 */
function createNotesPrefetchStepBridge(
  queryClient: QueryClient | undefined,
  onPersistQueryKey: ((queryKey: QueryKey) => Promise<void>) | undefined,
  signal: AbortSignal | undefined,
): ((step: NotesBackgroundPrefetchStepEvent) => Promise<void>) | undefined {
  if (!queryClient) {
    return undefined;
  }
  return async (step) => {
    if (signal?.aborted) {
      return;
    }
    switch (step.kind) {
      case 'folders':
        queryClient.setQueryData(LIVE_FOLDERS_KEY, step.folderTree);
        queryClient.setQueryData(SNAPSHOT_FOLDERS_KEY, step.folderTree);
        await onPersistQueryKey?.(LIVE_FOLDERS_KEY);
        if (!signal?.aborted) {
          await onPersistQueryKey?.(SNAPSHOT_FOLDERS_KEY);
        }
        return;

      case 'list': {
        const listKey = NOTES_QUERY_KEYS.list(step.request);
        const existing =
          queryClient.getQueryData<InfiniteData<NoteList, string | undefined>>(listKey);
        // Never shrink a multi-page list already loaded in memory; only seed/replace page 1.
        if (!existing || !Array.isArray(existing.pages) || existing.pages.length <= 1) {
          const infiniteData: InfiniteData<NoteList, string | undefined> = {
            pages: [step.page1],
            pageParams: [undefined],
          };
          queryClient.setQueryData(listKey, infiniteData);
          await onPersistQueryKey?.(listKey);
        }
        return;
      }

      case 'tags':
        queryClient.setQueryData(NOTES_QUERY_KEYS.tags, [...step.tags]);
        await onPersistQueryKey?.(NOTES_QUERY_KEYS.tags);
        return;

      case 'scratchpad':
        return;

      case 'offline_summaries':
        queryClient.setQueryData(NOTES_QUERY_KEYS.offline, step.summaries.map(noteItemFromOffline));
        await onPersistQueryKey?.(NOTES_QUERY_KEYS.offline);
        return;
    }
  };
}

export interface RunNotesBackgroundPrefetchOptions {
  readonly stores: Pick<MobileAppStores, 'notes'>;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly sort?: NotesSort;
  readonly budget?: NotesPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly targetNoteIds?: readonly string[];
  readonly hydrateAllBodies?: boolean;
  readonly refreshScratchpad?: (signal: AbortSignal | undefined) => Promise<void>;
}

/**
 * Thin snapshot-bridge adapter delegating all 5 Notes background prefetch steps
 * to `stores.notes.prefetchBackground` and bridging each completed step's
 * snapshot incrementally into `QueryClient` + `onPersistQueryKey`.
 */
export function runNotesBackgroundPrefetch(
  options: RunNotesBackgroundPrefetchOptions,
): Promise<NotesBackgroundPrefetchResult> {
  return options.stores.notes.prefetchBackground({
    capabilities: options.capabilities,
    sort: resolveNotesSortHint(options.queryClient, options.sort),
    budget: options.budget,
    signal: options.signal,
    now: options.now,
    diskFullGuard: options.diskFullGuard,
    targetNoteIds: options.targetNoteIds,
    hydrateAllBodies: options.hydrateAllBodies,
    refreshScratchpad: options.refreshScratchpad,
    onStep: createNotesPrefetchStepBridge(
      options.queryClient,
      options.onPersistQueryKey,
      options.signal,
    ),
  });
}
