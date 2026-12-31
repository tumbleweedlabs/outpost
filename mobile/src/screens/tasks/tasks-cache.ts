import { isAPIError, requireData, type OutpostApiClient } from '@outpost/api-client';
import type { InfiniteData, QueryClient } from '@tanstack/react-query';

import {
  deleteCachedTaskItems,
  getCachedTaskItem,
  listCachedTasksForView,
  replaceCachedTaskViewOrder,
  runWithDiskFullGuard,
  upsertCachedTaskItems,
  upsertTasksFromResources,
  type CacheStore,
  type DiskFullGuard,
  type TaskCachedItemInput,
} from '../../storage';
import { normalizeTagList } from '../../tags/normalize-tag-list';

import { TASKS_QUERY_KEYS } from './query-keys';
import type {
  TaskColumnResource,
  TaskCountsResource,
  TaskResource,
  TasksPageResource,
  TaskTagCountResource,
} from './types';
import type { TasksStageMetaMap } from '../../tasks/types';

/**
 * Pure, React-Native-free Tasks cache.db v6 read/write helpers, API fetchers,
 * and synchronous QueryClient placeholder lookup (#1404). Shared cleanly across
 * mobile UI hooks, background prefetchers, and Node SQLite integration tests.
 */

export type { TasksStageMetaMap };

export const DEFAULT_PAGED_TASKS_LIMIT = 50;
const TASKS_LIST_PAGE_LIMIT = 200;

export const TASKS_CACHED_STAGES_KEY = 'tasks:cached:stages';
export const TASKS_CACHED_COUNTS_KEY = 'tasks:cached:counts';
export const TASKS_CACHED_TAGS_KEY = 'tasks:cached:tags';
export const TASKS_CACHED_ARCHIVE_PAGE1_KEY = 'tasks:cached:archive:page1';

export function tasksCachedViewKey(view: 'all' | 'today' | 'upcoming'): string {
  return `tasks:cached:view:${view}`;
}

async function writeTasksCacheValue(
  cacheStore: CacheStore,
  key: string,
  value: unknown,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  if (typeof cacheStore.setValue !== 'function') {
    return true;
  }
  const now = options?.now ?? new Date().toISOString();
  const write = () => cacheStore.setValue(key, value, now);
  if (options?.diskFullGuard) {
    const res = await options.diskFullGuard.run(write);
    return res.ok;
  }
  const res = await runWithDiskFullGuard(write);
  return res.ok;
}

export async function writeCachedTaskStagesToDb(
  cacheStore: CacheStore,
  timezone: string,
  stages: readonly TaskColumnResource[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeTasksCacheValue(
    cacheStore,
    TASKS_CACHED_STAGES_KEY,
    { timezone, items: stages, cachedAt: options?.now ?? new Date().toISOString() },
    options,
  );
}

export async function readCachedTaskStagesFromDb(
  cacheStore: CacheStore,
): Promise<readonly TaskColumnResource[]> {
  if (typeof cacheStore.getValue !== 'function') {
    return [];
  }
  const stored = await cacheStore
    .getValue<
      | {
          readonly data?: readonly TaskColumnResource[];
          readonly items?: readonly TaskColumnResource[];
        }
      | readonly TaskColumnResource[]
    >(TASKS_CACHED_STAGES_KEY)
    .catch(() => null);
  if (Array.isArray(stored)) {
    return stored;
  }
  if (stored && typeof stored === 'object') {
    if ('data' in stored && Array.isArray(stored.data)) {
      return stored.data;
    }
    if ('items' in stored && Array.isArray(stored.items)) {
      return stored.items;
    }
  }
  return [];
}

export async function writeCachedTaskCountsToDb(
  cacheStore: CacheStore,
  timezone: string,
  counts: TaskCountsResource,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeTasksCacheValue(
    cacheStore,
    TASKS_CACHED_COUNTS_KEY,
    { timezone, data: counts, cachedAt: options?.now ?? new Date().toISOString() },
    options,
  );
}

export async function readCachedTaskCountsFromDb(
  cacheStore: CacheStore,
): Promise<TaskCountsResource | null> {
  if (typeof cacheStore.getValue !== 'function') {
    return null;
  }
  const stored = await cacheStore
    .getValue<{ readonly data?: TaskCountsResource } | TaskCountsResource>(TASKS_CACHED_COUNTS_KEY)
    .catch(() => null);
  if (stored && typeof stored === 'object' && 'data' in stored && stored.data) {
    return stored.data;
  }
  if (stored && typeof stored === 'object' && ('today_count' in stored || 'today' in stored)) {
    return stored as TaskCountsResource;
  }
  return null;
}

export async function writeCachedTaskTagsToDb(
  cacheStore: CacheStore,
  tags: readonly TaskTagCountResource[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeTasksCacheValue(
    cacheStore,
    TASKS_CACHED_TAGS_KEY,
    { items: tags, cachedAt: options?.now ?? new Date().toISOString() },
    options,
  );
}

export async function readCachedTaskTagsFromDb(
  cacheStore: CacheStore,
): Promise<readonly TaskTagCountResource[]> {
  if (typeof cacheStore.getValue !== 'function') {
    return [];
  }
  const stored = await cacheStore
    .getValue<
      | {
          readonly data?: readonly TaskTagCountResource[];
          readonly items?: readonly TaskTagCountResource[];
        }
      | readonly TaskTagCountResource[]
    >(TASKS_CACHED_TAGS_KEY)
    .catch(() => null);
  if (Array.isArray(stored)) {
    return stored;
  }
  if (stored && typeof stored === 'object') {
    if ('data' in stored && Array.isArray(stored.data)) {
      return stored.data;
    }
    if ('items' in stored && Array.isArray(stored.items)) {
      return stored.items;
    }
  }
  return [];
}

function taskResourceToCachedItemInput(
  task: TaskResource,
  parentIdOverride?: string | null,
): TaskCachedItemInput {
  return {
    taskId: task.id,
    taskRef: task.ref ?? '',
    parentId: parentIdOverride !== undefined ? parentIdOverride : (task.parent_id ?? null),
    columnId: task.column_id ?? '',
    position: task.position ?? '',
    dueDate: task.due_date ?? null,
    startDate: task.start_date ?? null,
    completedAt: task.completed_at ?? null,
    archivedAt: task.archived_at ?? null,
    deletedAt: task.deleted_at ?? null,
    tags: task.tags ?? [],
    payload: task,
    etag: task.etag ?? null,
    updatedAt: task.updated_at ?? '',
  };
}

function collectTaskCachedInputs(tasks: readonly TaskResource[]): {
  readonly topLevel: readonly TaskCachedItemInput[];
  readonly subtasks: readonly TaskCachedItemInput[];
} {
  const topLevel: TaskCachedItemInput[] = [];
  const subtasks: TaskCachedItemInput[] = [];
  const visited = new Set<string>();

  const collectNested = (parentId: string, nested: readonly TaskResource[] | null | undefined) => {
    if (!nested || nested.length === 0) {
      return;
    }
    for (const sub of nested) {
      if (!sub?.id || visited.has(sub.id)) {
        continue;
      }
      visited.add(sub.id);
      subtasks.push(taskResourceToCachedItemInput(sub, sub.parent_id ?? parentId));
      collectNested(sub.id, sub.subtasks);
    }
  };

  for (const task of tasks) {
    if (!task?.id) {
      continue;
    }
    visited.add(task.id);
    topLevel.push(taskResourceToCachedItemInput(task));
    collectNested(task.id, task.subtasks);
  }

  return { topLevel, subtasks };
}

export async function writeCachedTasksForViewToDb(
  cacheStore: CacheStore,
  view: 'all' | 'today' | 'upcoming',
  _timezone: string,
  items: readonly TaskResource[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  if (typeof cacheStore.withTransaction !== 'function') {
    return true;
  }
  const { topLevel, subtasks } = collectTaskCachedInputs(items);
  const res = await replaceCachedTaskViewOrder(cacheStore, view, topLevel, {
    extraItems: subtasks,
    diskFullGuard: options?.diskFullGuard,
    now: options?.now,
  });
  return !res.stoppedOnDiskFull;
}

export async function readCachedTasksForViewFromDb(
  cacheStore: CacheStore,
  view: 'all' | 'today' | 'upcoming',
  tags: readonly string[] = [],
): Promise<readonly TaskResource[]> {
  if (typeof cacheStore.withDatabase !== 'function') {
    return [];
  }
  const normalizedTags = normalizeTagList(tags);
  const records = await listCachedTasksForView<TaskResource>(cacheStore, {
    viewName: view,
    ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
  }).catch(() => []);
  return records.map((record) => record.payload);
}

export async function writeCachedArchivedTasksPage1ToDb(
  cacheStore: CacheStore,
  timezone: string,
  page: TasksPageResource,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  if (typeof cacheStore.withTransaction !== 'function') {
    return true;
  }
  const items = page.items ?? [];
  const { topLevel, subtasks } = collectTaskCachedInputs(items);
  const res = await replaceCachedTaskViewOrder(cacheStore, 'archive', topLevel, {
    extraItems: subtasks,
    diskFullGuard: options?.diskFullGuard,
    now: options?.now,
  });
  if (res.stoppedOnDiskFull) {
    return false;
  }
  // Store only compact archive retention metadata in cache_values (never the task list blob).
  if (typeof page.retention_days === 'number' && page.retention_days > 0) {
    return writeTasksCacheValue(
      cacheStore,
      TASKS_CACHED_ARCHIVE_PAGE1_KEY,
      {
        timezone,
        retention_days: page.retention_days,
        cachedAt: options?.now ?? new Date().toISOString(),
      },
      options,
    );
  }
  return true;
}

export async function readCachedArchivedTasksPage1FromDb(
  cacheStore: CacheStore,
): Promise<TasksPageResource> {
  if (typeof cacheStore.withDatabase !== 'function') {
    return { items: [], has_more: false, next_cursor: null };
  }
  const records = await listCachedTasksForView<TaskResource>(cacheStore, {
    viewName: 'archive',
  }).catch(() => []);
  let retentionDays: number | undefined;
  if (typeof cacheStore.getValue === 'function') {
    const meta = await cacheStore
      .getValue<{
        readonly data?: { readonly retention_days?: number };
        readonly retention_days?: number;
        readonly page?: { readonly retention_days?: number };
      }>(TASKS_CACHED_ARCHIVE_PAGE1_KEY)
      .catch(() => null);
    const rawRetention =
      typeof meta?.data?.retention_days === 'number'
        ? meta.data.retention_days
        : typeof meta?.retention_days === 'number'
          ? meta.retention_days
          : typeof meta?.page?.retention_days === 'number'
            ? meta.page.retention_days
            : undefined;
    if (typeof rawRetention === 'number' && rawRetention > 0) {
      retentionDays = rawRetention;
    }
  }
  // Expose cached page 1 without attempting offline page-2 server cursors.
  return {
    items: records.map((record) => record.payload),
    has_more: false,
    next_cursor: null,
    ...(retentionDays !== undefined ? { retention_days: retentionDays } : {}),
  };
}

export async function findCachedTaskInDb(
  cacheStore: CacheStore,
  idOrRef: string,
): Promise<TaskResource | null> {
  if (typeof cacheStore.withDatabase !== 'function') {
    return null;
  }
  const record = await getCachedTaskItem<TaskResource>(cacheStore, idOrRef).catch(() => null);
  return record?.payload ?? null;
}

const tasksCacheWriteLanesByStore = new WeakMap<CacheStore, Map<string, Promise<void>>>();

function enqueueTasksCacheWrite(
  cacheStore: CacheStore,
  laneKey: string,
  task: () => Promise<void>,
): Promise<void> {
  let lanes = tasksCacheWriteLanesByStore.get(cacheStore);
  if (!lanes) {
    lanes = new Map();
    tasksCacheWriteLanesByStore.set(cacheStore, lanes);
  }
  const prev = lanes.get(laneKey) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(task)
    .catch(() => undefined);
  lanes.set(laneKey, next);
  return next;
}

function scheduleOrAwaitTasksCacheWrite(
  cacheStore: CacheStore,
  laneKey: string,
  background: boolean | undefined,
  task: () => Promise<void>,
): Promise<void> | void {
  const queued = enqueueTasksCacheWrite(cacheStore, laneKey, task);
  if (background) {
    void queued;
    return;
  }
  return queued;
}

/* -------------------------------------------------------------------------- */
/* Live API Fetchers + Bulk Cache & FTS5 Hydration                            */
/* -------------------------------------------------------------------------- */

export async function fetchTaskStages(
  apiClient: OutpostApiClient,
  options: {
    readonly timezone: string;
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly diskFullGuard?: DiskFullGuard;
    readonly backgroundCacheWrite?: boolean;
  },
): Promise<readonly TaskColumnResource[]> {
  const data = requireData(
    await apiClient.GET('/api/v1/tasks/columns', {
      signal: options.signal,
      params: { query: { timezone: options.timezone } },
    }),
  );
  const items = data.items ?? [];
  if (options.cacheStore) {
    const cacheStore = options.cacheStore;
    await scheduleOrAwaitTasksCacheWrite(
      cacheStore,
      'stages',
      options.backgroundCacheWrite,
      async () => {
        await writeCachedTaskStagesToDb(cacheStore, options.timezone, items, {
          diskFullGuard: options.diskFullGuard,
        });
      },
    );
  }
  return items;
}

export async function fetchTaskCounts(
  apiClient: OutpostApiClient,
  options: {
    readonly timezone: string;
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly diskFullGuard?: DiskFullGuard;
    readonly backgroundCacheWrite?: boolean;
  },
): Promise<TaskCountsResource> {
  const counts = requireData(
    await apiClient.GET('/api/v1/tasks/counts', {
      signal: options.signal,
      params: { query: { timezone: options.timezone } },
    }),
  );
  if (options.cacheStore) {
    const cacheStore = options.cacheStore;
    await scheduleOrAwaitTasksCacheWrite(
      cacheStore,
      'counts',
      options.backgroundCacheWrite,
      async () => {
        await writeCachedTaskCountsToDb(cacheStore, options.timezone, counts, {
          diskFullGuard: options.diskFullGuard,
        });
      },
    );
  }
  return counts;
}

export async function fetchTaskTags(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly diskFullGuard?: DiskFullGuard;
    readonly backgroundCacheWrite?: boolean;
  },
): Promise<readonly TaskTagCountResource[]> {
  const data = requireData(
    await apiClient.GET('/api/v1/tasks/tags', {
      signal: options?.signal,
    }),
  );
  const items = data.items ?? [];
  if (options?.cacheStore) {
    const cacheStore = options.cacheStore;
    await scheduleOrAwaitTasksCacheWrite(
      cacheStore,
      'tags',
      options.backgroundCacheWrite,
      async () => {
        await writeCachedTaskTagsToDb(cacheStore, items, {
          diskFullGuard: options.diskFullGuard,
        });
      },
    );
  }
  return items;
}

export interface FetchTasksForViewOptions {
  readonly view: 'all' | 'today' | 'upcoming';
  readonly timezone: string;
  readonly tags?: readonly string[];
  readonly signal?: AbortSignal;
  /** Optional `cache.db` store hydrated with fetched Tasks for SQLite-first reads & FTS5 search. */
  readonly cacheStore?: CacheStore | null;
  readonly stageMetaById?: TasksStageMetaMap;
  readonly diskFullGuard?: DiskFullGuard;
  /**
   * When `true`, returns the live response immediately and queues SQLite + FTS5
   * persistence in order per view so live UI never stalls behind disk writes.
   */
  readonly backgroundCacheWrite?: boolean;
}

/**
 * Fetches live Tasks for All Tasks (`view=board`), Today (`view=today`), or
 * Upcoming (`view=upcoming`), paginating all pages and hydrating `cache.db`
 * (`tasks_cached_items`, `tasks_cached_view_order`, and FTS5).
 */
export async function fetchTasksForView(
  apiClient: OutpostApiClient,
  options: FetchTasksForViewOptions,
): Promise<readonly TaskResource[]> {
  const apiView = options.view === 'all' ? 'board' : options.view;
  const tagFilter = normalizeTagList(options.tags);
  const seen = new Set<string>();
  const items: TaskResource[] = [];
  let after: string | undefined;

  for (;;) {
    const page = requireData(
      await apiClient.GET('/api/v1/tasks', {
        signal: options.signal,
        params: {
          query: {
            view: apiView,
            timezone: options.timezone,
            limit: TASKS_LIST_PAGE_LIMIT,
            ...(tagFilter.length > 0 ? { tag: tagFilter } : {}),
            ...(after ? { after } : {}),
          },
        },
      }),
    );
    for (const item of page.items ?? []) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
    if (!page.has_more || !page.next_cursor) {
      break;
    }
    after = page.next_cursor;
  }

  if (options.cacheStore) {
    const cacheStore = options.cacheStore;
    const laneKey = tagFilter.length === 0 ? `view:${options.view}` : 'items';
    await scheduleOrAwaitTasksCacheWrite(
      cacheStore,
      laneKey,
      options.backgroundCacheWrite,
      async () => {
        if (tagFilter.length === 0) {
          await writeCachedTasksForViewToDb(cacheStore, options.view, options.timezone, items, {
            diskFullGuard: options.diskFullGuard,
          });
        } else if (
          items.length > 0 &&
          !options.diskFullGuard?.isDiskFull() &&
          typeof cacheStore.withTransaction === 'function'
        ) {
          const { topLevel, subtasks } = collectTaskCachedInputs(items);
          await upsertCachedTaskItems(cacheStore, [...subtasks, ...topLevel], {
            diskFullGuard: options.diskFullGuard,
          });
        }
        if (items.length > 0 && !options.diskFullGuard?.isDiskFull()) {
          const writeFts = () =>
            upsertTasksFromResources(cacheStore, items, {
              columnMetaById: options.stageMetaById,
            });
          if (options.diskFullGuard) {
            await options.diskFullGuard.run(writeFts);
          } else {
            await runWithDiskFullGuard(writeFts);
          }
        }
      },
    );
  }

  return items;
}

export interface FetchPagedTasksPageOptions {
  readonly view: 'archive' | 'trash';
  readonly timezone: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
  readonly cacheStore?: CacheStore | null;
  readonly stageMetaById?: TasksStageMetaMap;
  readonly diskFullGuard?: DiskFullGuard;
  readonly backgroundCacheWrite?: boolean;
}

/**
 * Fetches one cursor-paginated page of Archive or Trash tasks (default 50 items)
 * and hydrates `cache.db` (`tasks_cached_items`, `tasks_cached_view_order` for
 * Archive page 1, and FTS5).
 */
export async function fetchPagedTasksPage(
  apiClient: OutpostApiClient,
  options: FetchPagedTasksPageOptions,
): Promise<TasksPageResource> {
  const limit = options.limit ?? DEFAULT_PAGED_TASKS_LIMIT;
  const page = requireData(
    await apiClient.GET('/api/v1/tasks', {
      signal: options.signal,
      params: {
        query: {
          view: options.view,
          timezone: options.timezone,
          limit,
          ...(options.cursor ? { after: options.cursor } : {}),
        },
      },
    }),
  );

  const items = page.items ?? [];
  const normalizedPage: TasksPageResource = {
    items,
    has_more: Boolean(page.has_more),
    next_cursor: page.next_cursor ?? null,
    ...(typeof page.retention_days === 'number' && page.retention_days > 0
      ? { retention_days: page.retention_days }
      : {}),
  };

  if (options.cacheStore) {
    const cacheStore = options.cacheStore;
    const laneKey = options.view === 'archive' && !options.cursor ? 'view:archive' : 'items';
    await scheduleOrAwaitTasksCacheWrite(
      cacheStore,
      laneKey,
      options.backgroundCacheWrite,
      async () => {
        if (options.view === 'archive' && !options.cursor) {
          await writeCachedArchivedTasksPage1ToDb(cacheStore, options.timezone, normalizedPage, {
            diskFullGuard: options.diskFullGuard,
          });
        } else if (
          options.view === 'archive' &&
          items.length > 0 &&
          !options.diskFullGuard?.isDiskFull() &&
          typeof cacheStore.withTransaction === 'function'
        ) {
          const { topLevel, subtasks } = collectTaskCachedInputs(items);
          await upsertCachedTaskItems(cacheStore, [...subtasks, ...topLevel], {
            diskFullGuard: options.diskFullGuard,
          });
        }
        if (items.length > 0 && !options.diskFullGuard?.isDiskFull()) {
          const writeFts = () =>
            upsertTasksFromResources(cacheStore, items, {
              columnMetaById: options.stageMetaById,
            });
          if (options.diskFullGuard) {
            await options.diskFullGuard.run(writeFts);
          } else {
            await runWithDiskFullGuard(writeFts);
          }
        }
      },
    );
  }

  return normalizedPage;
}

export async function fetchTaskDetail(
  apiClient: OutpostApiClient,
  options: {
    readonly idOrRef: string;
    readonly timezone: string;
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly stageMetaById?: TasksStageMetaMap;
    readonly diskFullGuard?: DiskFullGuard;
    readonly backgroundCacheWrite?: boolean;
  },
): Promise<TaskResource> {
  let task: TaskResource;
  try {
    task = requireData(
      await apiClient.GET('/api/v1/tasks/{id}', {
        signal: options.signal,
        params: {
          path: { id: options.idOrRef },
          query: { timezone: options.timezone },
        },
      }),
    );
  } catch (err) {
    if (
      isAPIError(err) &&
      err.status === 404 &&
      options.cacheStore &&
      typeof options.cacheStore.withTransaction === 'function'
    ) {
      const cacheStore = options.cacheStore;
      const existing = await getCachedTaskItem<TaskResource>(cacheStore, options.idOrRef).catch(
        () => null,
      );
      if (existing) {
        await deleteCachedTaskItems(cacheStore, [existing.taskId]).catch(() => undefined);
      }
    }
    throw err;
  }

  if (options.cacheStore) {
    const cacheStore = options.cacheStore;
    await scheduleOrAwaitTasksCacheWrite(
      cacheStore,
      `detail:${task.id}`,
      options.backgroundCacheWrite,
      async () => {
        if (options.diskFullGuard?.isDiskFull()) {
          return;
        }
        if (typeof cacheStore.withTransaction === 'function') {
          const { topLevel, subtasks } = collectTaskCachedInputs([task]);
          const writeItems = () =>
            upsertCachedTaskItems(cacheStore, [...subtasks, ...topLevel], {
              priority: 'normal',
              diskFullGuard: options.diskFullGuard,
            });
          if (options.diskFullGuard) {
            const res = await options.diskFullGuard.run(writeItems);
            if (!res.ok) {
              return;
            }
          } else {
            await runWithDiskFullGuard(writeItems);
          }
        }
        if (options.diskFullGuard?.isDiskFull()) {
          return;
        }
        const writeFts = () =>
          upsertTasksFromResources(cacheStore, [task], {
            columnMetaById: options.stageMetaById,
          });
        if (options.diskFullGuard) {
          await options.diskFullGuard.run(writeFts);
        } else {
          await runWithDiskFullGuard(writeFts);
        }
      },
    );
  }
  return task;
}

function isTaskFresher(candidate: TaskResource, current: TaskResource | null): boolean {
  if (!current) {
    return true;
  }
  if (candidate.version !== current.version) {
    return candidate.version > current.version;
  }
  return (candidate.updated_at ?? '') > (current.updated_at ?? '');
}

function collectMatchingTasksInArray(
  tasks: readonly TaskResource[] | null | undefined,
  needle: string,
  matches: TaskResource[],
  visitedRefs = new Set<TaskResource>(),
): void {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return;
  }
  for (const task of tasks) {
    if (!task || typeof task !== 'object' || typeof task.id !== 'string') {
      continue;
    }
    if (visitedRefs.has(task)) {
      continue;
    }
    visitedRefs.add(task);
    if (task.id.toLowerCase() === needle || (task.ref ?? '').toLowerCase() === needle) {
      matches.push(task);
    }
    if (Array.isArray(task.subtasks) && task.subtasks.length > 0) {
      collectMatchingTasksInArray(task.subtasks, needle, matches, visitedRefs);
    }
  }
}

/**
 * Synchronously locates the freshest cached `TaskResource` (highest `version`,
 * then latest `updated_at`, by `id` or case-insensitive `T-` ref, including
 * nested subtasks) across all in-memory TanStack Query Tasks caches (`detail`,
 * `list`, `paged`, and `linked`) so opening any Task renders on frame 0 while
 * live detail refreshes quietly in the background.
 */
export function findTaskInQueryClient(
  queryClient: QueryClient,
  idOrRef: string,
): TaskResource | null {
  const needle = idOrRef.trim().toLowerCase();
  if (!needle) {
    return null;
  }

  const candidates: TaskResource[] = [];

  const detailQueries = queryClient.getQueriesData<TaskResource>({
    queryKey: TASKS_QUERY_KEYS.detailRoot,
  });
  for (const [, task] of detailQueries) {
    if (!task || typeof task !== 'object' || typeof task.id !== 'string') {
      continue;
    }
    collectMatchingTasksInArray([task], needle, candidates);
  }

  const listQueries = queryClient.getQueriesData<readonly TaskResource[]>({
    queryKey: TASKS_QUERY_KEYS.listRoot,
  });
  for (const [, list] of listQueries) {
    collectMatchingTasksInArray(list, needle, candidates);
  }

  const pagedQueries = queryClient.getQueriesData<
    InfiniteData<TasksPageResource, string | undefined>
  >({
    queryKey: ['tasks', 'paged'],
  });
  for (const [, paged] of pagedQueries) {
    if (!paged || !Array.isArray(paged.pages)) {
      continue;
    }
    for (const page of paged.pages) {
      collectMatchingTasksInArray(page?.items, needle, candidates);
    }
  }

  const linkedQueries = queryClient.getQueriesData<
    readonly TaskResource[] | Readonly<Record<string, readonly TaskResource[]>>
  >({
    queryKey: TASKS_QUERY_KEYS.linkedRoot,
  });
  for (const [, value] of linkedQueries) {
    if (Array.isArray(value)) {
      collectMatchingTasksInArray(value, needle, candidates);
    } else if (value && typeof value === 'object') {
      for (const bucket of Object.values(value)) {
        collectMatchingTasksInArray(bucket, needle, candidates);
      }
    }
  }

  let best: TaskResource | null = null;
  for (const candidate of candidates) {
    if (isTaskFresher(candidate, best)) {
      best = candidate;
    }
  }
  return best;
}
