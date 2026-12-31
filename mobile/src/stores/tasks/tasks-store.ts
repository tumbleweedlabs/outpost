import type { OutpostApiClient } from '@outpost/api-client';

import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import type {
  TaskColumnResource,
  TaskCountsResource,
  TaskResource,
  TasksPageResource,
  TaskTagCountResource,
} from '../../tasks/types';
import type { StoreCoreBundle } from '../core/index';
import type { StoreSyncReconcileDelegate } from '../core/reconcile-coordinator';
import type { FenceToken } from '../core/tombstone-fence';
import {
  prefetchTasksBackgroundInStore,
  warmTaskReminderPushInStore,
  type TasksBackgroundPrefetchOptions,
  type TasksBackgroundPrefetchResult,
  type WarmTaskReminderPushOptions,
  type WarmTaskReminderPushResult,
} from './tasks-prefetch';
import {
  createTasksSyncReconcileDelegate,
  evictTasksInStore,
  evictTaskViewOrderInStore,
  ingestTaskSearchHitsInStore,
  projectTaskLocalLifecycleInStore,
  upsertCachedTasksInStore,
  type EvictTasksOptions,
  type EvictTasksResult,
  type EvictTaskViewOrderOptions,
  type EvictTaskViewOrderResult,
  type IngestTaskSearchHitsOptions,
  type IngestTaskSearchHitsResult,
  type ProjectTaskLocalLifecycleInput,
  type ProjectTaskLocalLifecycleOptions,
  type ProjectTaskLocalLifecycleResult,
  type SavedTaskViewOrderEntry,
  type TaskOnlineSearchHitInput,
  type UpsertCachedTasksOptions,
  type UpsertCachedTasksResult,
} from './tasks-projections-reconcile';
import {
  fetchCalendarRangeInStore,
  fetchPagedTasksInStore,
  fetchTaskCountsInStore,
  fetchTaskInStore,
  fetchTaskStagesInStore,
  fetchTasksViewInStore,
  fetchTaskTagsInStore,
  readCalendarRangeFromStore,
  readSubtasksFromStore,
  readTaskCountsFromStore,
  readTaskFromStore,
  readTasksArchivePage1FromStore,
  readTasksByStageFromStore,
  readTaskStagesFromStore,
  readTasksViewFromStore,
  readTaskTagsFromStore,
  type FetchCalendarTasksRangeOptions,
  type FetchPagedTasksOptions,
  type FetchTaskCountsOptions,
  type FetchTaskOptions,
  type FetchTaskStagesOptions,
  type FetchTasksViewOptions,
  type FetchTaskTagsOptions,
  type ReadCalendarTasksRangeOptions,
  type ReadSubtasksOptions,
  type ReadTasksByStageOptions,
  type ReadTasksViewOptions,
  type TasksActiveViewName,
  type TasksCachedViewName,
  type TasksStoreFetchResult,
} from './tasks-read-fetch';

export interface TasksReadThroughStoreDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
}

/**
 * Framework-free Tasks read-through store (`stores.tasks`) owning instant
 * frame-1 local SQLite reads, Instance fetch-and-cache operations, combined
 * bulk + FTS5 freshness checks, local lifecycle/write/eviction projections,
 * online Unified Search hit ingestion (`INSERT OR IGNORE`), HTTP `404`
 * tombstone fences, and the Tasks delta-sync reconciliation delegate.
 */
export interface TasksReadThroughStore {
  // Instant frame-1 local reads
  readonly readStages: () => Promise<readonly TaskColumnResource[]>;
  readonly readCounts: () => Promise<TaskCountsResource | null>;
  readonly readTags: () => Promise<readonly TaskTagCountResource[]>;
  readonly readView: (
    view: TasksActiveViewName,
    options?: ReadTasksViewOptions,
  ) => Promise<readonly TaskResource[]>;
  readonly readArchivePage1: () => Promise<TasksPageResource>;
  readonly readTask: (idOrRef: string) => Promise<TaskResource | null>;
  readonly readSubtasks: (
    parentId: string,
    options?: ReadSubtasksOptions,
  ) => Promise<readonly TaskResource[]>;
  readonly readTasksByStage: (
    columnId: string,
    options?: ReadTasksByStageOptions,
  ) => Promise<readonly TaskResource[]>;
  readonly readCalendarRange: (
    options: ReadCalendarTasksRangeOptions,
  ) => Promise<readonly TaskResource[]>;

  // Instance fetch-and-cache operations
  readonly fetchStages: (
    options: FetchTaskStagesOptions,
  ) => Promise<TasksStoreFetchResult<readonly TaskColumnResource[]>>;
  readonly fetchCounts: (
    options: FetchTaskCountsOptions,
  ) => Promise<TasksStoreFetchResult<TaskCountsResource>>;
  readonly fetchTags: (
    options?: FetchTaskTagsOptions,
  ) => Promise<TasksStoreFetchResult<readonly TaskTagCountResource[]>>;
  readonly fetchView: (
    options: FetchTasksViewOptions,
  ) => Promise<TasksStoreFetchResult<readonly TaskResource[]>>;
  readonly fetchPaged: (
    options: FetchPagedTasksOptions,
  ) => Promise<TasksStoreFetchResult<TasksPageResource>>;
  readonly fetchTask: (options: FetchTaskOptions) => Promise<TasksStoreFetchResult<TaskResource>>;
  readonly fetchCalendarRange: (
    options: FetchCalendarTasksRangeOptions,
  ) => Promise<TasksStoreFetchResult<readonly TaskResource[]>>;

  // Tombstone fence & rebuild-generation helpers (for pre-request capture, e.g. Unified Search online hydration)
  readonly captureFenceToken: () => FenceToken;
  readonly captureGeneration: () => number;

  // Local write, lifecycle & view-order projections
  readonly upsertCachedTasks: (
    tasks: readonly TaskResource[],
    options?: UpsertCachedTasksOptions,
  ) => Promise<UpsertCachedTasksResult>;
  readonly projectLocalLifecycle: (
    input: ProjectTaskLocalLifecycleInput,
    options?: ProjectTaskLocalLifecycleOptions,
  ) => Promise<ProjectTaskLocalLifecycleResult>;
  readonly evictTasks: (
    idsOrRefs: readonly string[],
    options?: EvictTasksOptions,
  ) => Promise<EvictTasksResult>;
  readonly evictViewOrder: (
    views?: TasksCachedViewName | readonly TasksCachedViewName[],
    options?: EvictTaskViewOrderOptions,
  ) => Promise<EvictTaskViewOrderResult>;

  // Online Unified Search hit ingestion (INSERT OR IGNORE + tombstone fence check)
  readonly ingestSearchHits: (
    hits: readonly TaskOnlineSearchHitInput[],
    options: IngestTaskSearchHitsOptions,
  ) => Promise<IngestTaskSearchHitsResult>;

  // Tasks sync-reconciliation delegate (`SyncReconcileStoreDelegates['tasks']`)
  readonly reconcileSyncChanges: StoreSyncReconcileDelegate;

  // Background prefetch & visible-push reminder warmups
  readonly prefetchBackground: (
    options?: TasksBackgroundPrefetchOptions,
  ) => Promise<TasksBackgroundPrefetchResult>;
  readonly warmReminderPush: (
    options: WarmTaskReminderPushOptions,
  ) => Promise<WarmTaskReminderPushResult>;
}

/**
 * Creates a frozen, session-scoped `TasksReadThroughStore` bound to the
 * Workspace's `StoreCoreBundle` and foreground/background API clients.
 */
export function createTasksReadThroughStore(
  deps: TasksReadThroughStoreDeps,
): TasksReadThroughStore {
  const readFetchDeps = {
    core: deps.core,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };
  const projectionDeps = {
    core: deps.core,
    removedViewOrderByTaskId: new Map<string, readonly SavedTaskViewOrderEntry[]>(),
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };
  const prefetchDeps = {
    ...readFetchDeps,
    ...(deps.getPreferences ? { getPreferences: deps.getPreferences } : {}),
  };

  return Object.freeze({
    readStages: () => readTaskStagesFromStore(readFetchDeps),
    readCounts: () => readTaskCountsFromStore(readFetchDeps),
    readTags: () => readTaskTagsFromStore(readFetchDeps),
    readView: (view: TasksActiveViewName, options?: ReadTasksViewOptions) =>
      readTasksViewFromStore(readFetchDeps, view, options),
    readArchivePage1: () => readTasksArchivePage1FromStore(readFetchDeps),
    readTask: (idOrRef: string) => readTaskFromStore(readFetchDeps, idOrRef),
    readSubtasks: (parentId: string, options?: ReadSubtasksOptions) =>
      readSubtasksFromStore(readFetchDeps, parentId, options),
    readTasksByStage: (columnId: string, options?: ReadTasksByStageOptions) =>
      readTasksByStageFromStore(readFetchDeps, columnId, options),
    readCalendarRange: (options: ReadCalendarTasksRangeOptions) =>
      readCalendarRangeFromStore(readFetchDeps, options),

    fetchStages: (options: FetchTaskStagesOptions) =>
      fetchTaskStagesInStore(readFetchDeps, options),
    fetchCounts: (options: FetchTaskCountsOptions) =>
      fetchTaskCountsInStore(readFetchDeps, options),
    fetchTags: (options?: FetchTaskTagsOptions) => fetchTaskTagsInStore(readFetchDeps, options),
    fetchView: (options: FetchTasksViewOptions) => fetchTasksViewInStore(readFetchDeps, options),
    fetchPaged: (options: FetchPagedTasksOptions) => fetchPagedTasksInStore(readFetchDeps, options),
    fetchTask: (options: FetchTaskOptions) => fetchTaskInStore(readFetchDeps, options),
    fetchCalendarRange: (options: FetchCalendarTasksRangeOptions) =>
      fetchCalendarRangeInStore(readFetchDeps, options),

    captureFenceToken: () => deps.core.fences.captureFetchToken(),
    captureGeneration: () => deps.core.queue.captureGeneration(),
    upsertCachedTasks: (tasks: readonly TaskResource[], options?: UpsertCachedTasksOptions) =>
      upsertCachedTasksInStore(projectionDeps, tasks, options),
    projectLocalLifecycle: (
      input: ProjectTaskLocalLifecycleInput,
      options?: ProjectTaskLocalLifecycleOptions,
    ) => projectTaskLocalLifecycleInStore(projectionDeps, input, options),
    evictTasks: (idsOrRefs: readonly string[], options?: EvictTasksOptions) =>
      evictTasksInStore(projectionDeps, idsOrRefs, options),
    evictViewOrder: (
      views?: TasksCachedViewName | readonly TasksCachedViewName[],
      options?: EvictTaskViewOrderOptions,
    ) => evictTaskViewOrderInStore(projectionDeps, views, options),
    ingestSearchHits: (
      hits: readonly TaskOnlineSearchHitInput[],
      options: IngestTaskSearchHitsOptions,
    ) => ingestTaskSearchHitsInStore(projectionDeps, hits, options),
    reconcileSyncChanges: createTasksSyncReconcileDelegate(),
    prefetchBackground: (options?: TasksBackgroundPrefetchOptions) =>
      prefetchTasksBackgroundInStore(prefetchDeps, options),
    warmReminderPush: (options: WarmTaskReminderPushOptions) =>
      warmTaskReminderPushInStore(prefetchDeps, options),
  });
}
