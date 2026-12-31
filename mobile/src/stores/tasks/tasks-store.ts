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
 * bulk + FTS5 freshness checks, and HTTP `404` tombstone fences.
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
  });
}
