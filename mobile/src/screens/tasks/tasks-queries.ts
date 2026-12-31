import {
  checkResponse,
  isAPIError,
  newIdempotencyKey,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import type { QuickAddKnownContact } from '@outpost/tasks-quick-add';
import {
  keepPreviousData,
  onlineManager,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type UseInfiniteQueryResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import type { ServerPreferences } from '@/calendar-primitives';
import {
  isAbortError,
  useOptionalActiveWorkspace,
  useOptionalMobileAppStores,
  useOptionalWorkspaceRuntime,
  useSeedQueryFromCache,
} from '@/core';
import {
  enqueueTaskArchive,
  enqueueTaskDelete,
  enqueueTaskDescriptionUpdate,
  enqueueTaskListOps,
  enqueueTaskMove,
  enqueueTaskScalarPatch,
  enqueueTaskUnarchive,
  normalizeCanonicalTagKey,
  waitingOnKey,
  type TaskLinkInputPayload,
  type TaskLinkKind,
  type TaskLinkListOps,
  type TaskScalarPatchFieldsPayload,
  type TaskTagListOps,
  type TaskWaitingOnInputPayload,
  type TaskWaitingOnListOps,
} from '@/queue';
import {
  buildStorageLayout,
  createExpoTextFileStore,
  joinStoragePath,
  type NormalizedStorageScope,
  type PendingChangeRecord,
  type StorageLayout,
  type StorageRootPaths,
  type StorageScope,
  type TextFileStore,
} from '@/storage';
import { DEFAULT_PAGED_TASKS_LIMIT, type TasksReadThroughStore } from '@/stores';
import { normalizeTagList } from '@/tags';
import type { TasksStageMetaMap } from '@/tasks';

import {
  MAX_MULTI_LINKED_TARGET_IDS,
  appendTaskLink,
  doesMultiLinkedQueryContainTarget,
  executeAddToTaskLink,
  executeUndoAddToTaskLink,
  fetchLinkedTasks,
  fetchMultiLinkedTasks,
  normalizeTaskLinkInputs,
  partitionLinkedTasks,
  removeTaskLink,
  selectLinkedTargetIds,
  type AddToTaskLinkOutcome,
  type PartitionedLinkedTasks,
} from './cross-app-helpers';
import {
  buildTaskQueueTargetId,
  cancelTaskLifecycleQueries,
  captureTargetedTaskRemovalSnapshot,
  executeTaskComplete,
  executeTaskCreate,
  executeTaskDelete,
  executeTaskMove,
  executeTaskRestore,
  executeTaskSnooze,
  executeTaskUncomplete,
  invalidateTasksQueries,
  isLikelyTaskNetworkError as isLikelyNetworkError,
  isLocalTaskId,
  patchTaskAcrossListCaches,
  removeTaskAcrossPagedCaches,
  restoreTasksIntoListCaches,
  rollbackTargetedTaskRemoval,
  safeEvictTasks,
  safeProjectTaskLocalLifecycle,
  type TargetedTaskRemovalSnapshot,
  type TaskMutationOutcome,
  type TaskMutationRuntimeDeps,
} from './task-mutations';
import { TASKS_QUERY_KEYS } from './query-keys';
import { findTaskInQueryClient } from './task-query-lookup';
import {
  DEFAULT_TASK_LIST_PREFERENCES,
  filterTasksByTagsOr,
  isTaskListGroupBy,
  isTaskListSortBy,
  msUntilNextMidnightInTimeZone,
  todayDateKeyInTimeZone,
  type ArchiveDoneResultResource,
  type BulkTaskAction,
  type BulkTasksResultResource,
  type ResolveTaskLinkResultResource,
  type TaskColumnResource,
  type TaskCountsResource,
  type TaskLinkResource,
  type TaskListPreferences,
  type TaskPriority,
  type TaskResource,
  type TasksPageResource,
  type TaskTagCountResource,
  type TaskWaitingOnResource,
} from './types';

export {
  executeTaskComplete,
  executeTaskCreate,
  executeTaskDelete,
  executeTaskMove,
  executeTaskRestore,
  executeTaskSnooze,
  executeTaskUncomplete,
  invalidateTasksQueries,
  isLocalTaskId,
  restoreTasksIntoListCaches,
  safeProjectTaskLocalLifecycle,
  type TaskMutationOutcome,
  type TaskMutationRuntimeDeps,
};

export {
  DEFAULT_PAGED_TASKS_LIMIT,
  TASKS_QUERY_KEYS,
  findTaskInQueryClient,
  type TasksStageMetaMap,
};

function isTasksEffectivelyOffline(explicitOffline?: boolean): boolean {
  return Boolean(explicitOffline) || !onlineManager.isOnline();
}

function isTasksNetworkFallbackError(error: unknown, explicitOffline?: boolean): boolean {
  if (isTasksEffectivelyOffline(explicitOffline)) {
    return true;
  }
  return !isAPIError(error) && !isAbortError(error);
}

export async function fetchTaskPreferences(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<ServerPreferences> {
  return requireData(
    await apiClient.GET('/api/v1/me/preferences', {
      signal: options?.signal,
    }),
  );
}

export interface TaskContactLookupItem extends QuickAddKnownContact {
  readonly email?: string | null;
  readonly photoUrl?: string | null;
}

/**
 * Fetches existing Contacts for Quick-Add `@contact` resolution (`B3`) and
 * Task Detail `Waiting On` `@Contact` avatars (`PersonAvatar`).
 */
export async function fetchQuickAddContacts(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<readonly TaskContactLookupItem[]> {
  try {
    const data = requireData(
      await apiClient.GET('/api/v1/contacts', {
        signal: options?.signal,
        params: { query: { limit: 200 } },
      }),
    );
    const out: TaskContactLookupItem[] = [];
    for (const item of data.items ?? []) {
      const displayName =
        item.display_name?.trim() ||
        [item.first_name, item.last_name].filter(Boolean).join(' ').trim() ||
        item.email?.trim() ||
        '';
      if (item.id && displayName) {
        out.push({
          id: item.id,
          label: displayName,
          email: item.email ?? null,
          photoUrl: item.photo_url ?? null,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

const TASKS_ONLINE_LIST_PAGE_LIMIT = 200;

async function fetchTaskStagesOnline(
  apiClient: OutpostApiClient,
  options: { readonly timezone: string; readonly signal?: AbortSignal },
): Promise<readonly TaskColumnResource[]> {
  const data = requireData(
    await apiClient.GET('/api/v1/tasks/columns', {
      signal: options.signal,
      params: { query: { timezone: options.timezone } },
    }),
  );
  return data.items ?? [];
}

async function fetchTaskCountsOnline(
  apiClient: OutpostApiClient,
  options: { readonly timezone: string; readonly signal?: AbortSignal },
): Promise<TaskCountsResource> {
  return requireData(
    await apiClient.GET('/api/v1/tasks/counts', {
      signal: options.signal,
      params: { query: { timezone: options.timezone } },
    }),
  );
}

async function fetchTaskTagsOnline(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<readonly TaskTagCountResource[]> {
  const data = requireData(
    await apiClient.GET('/api/v1/tasks/tags', {
      signal: options?.signal,
    }),
  );
  return data.items ?? [];
}

async function fetchTasksViewOnline(
  apiClient: OutpostApiClient,
  options: {
    readonly view: 'all' | 'today' | 'upcoming';
    readonly timezone: string;
    readonly tags?: readonly string[];
    readonly signal?: AbortSignal;
  },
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
            limit: TASKS_ONLINE_LIST_PAGE_LIMIT,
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

  return items;
}

async function fetchPagedTasksOnline(
  apiClient: OutpostApiClient,
  options: {
    readonly view: 'archive' | 'trash';
    readonly timezone: string;
    readonly cursor?: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  },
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
  return {
    items: page.items ?? [],
    has_more: Boolean(page.has_more),
    next_cursor: page.next_cursor ?? null,
    ...(typeof page.retention_days === 'number' && page.retention_days > 0
      ? { retention_days: page.retention_days }
      : {}),
  };
}

export async function fetchTaskDetailOnline(
  apiClient: OutpostApiClient,
  options: {
    readonly idOrRef: string;
    readonly timezone?: string;
    readonly signal?: AbortSignal;
  },
): Promise<TaskResource> {
  return requireData(
    await apiClient.GET('/api/v1/tasks/{id}', {
      signal: options.signal,
      params: {
        path: { id: options.idOrRef.trim() },
        ...(options.timezone ? { query: { timezone: options.timezone } } : {}),
      },
    }),
  );
}

export function useTaskDetailQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly idOrRef: string | null | undefined;
    readonly timezone: string;
    /** Optional Tasks read-through store override (defaults to `useOptionalMobileAppStores()?.tasks ?? null`). */
    readonly tasksStore?: TasksReadThroughStore | null;
    readonly stageMetaById?: TasksStageMetaMap;
    readonly isOffline?: boolean;
    readonly enabled?: boolean;
  },
): UseQueryResult<TaskResource, Error> {
  const {
    idOrRef,
    timezone,
    tasksStore: explicitTasksStore,
    stageMetaById,
    isOffline = false,
    enabled = true,
  } = options;
  const cleanId = idOrRef?.trim() ?? '';
  const queryClient = useQueryClient();
  const appStores = useOptionalMobileAppStores();
  const tasksStore =
    explicitTasksStore !== undefined ? explicitTasksStore : (appStores?.tasks ?? null);
  const queryKey = TASKS_QUERY_KEYS.detail(cleanId);
  const queryEnabled =
    (Boolean(apiClient) || Boolean(tasksStore)) &&
    Boolean(cleanId) &&
    (!isOffline || Boolean(tasksStore)) &&
    enabled;

  useSeedQueryFromCache<TaskResource>({
    enabled: queryEnabled && Boolean(tasksStore),
    queryKey,
    queryClient,
    seedVersion: tasksStore,
    read: async () => {
      const fromDb = await tasksStore!.readTask(cleanId);
      if (!fromDb) {
        return null;
      }
      // Never regress a newer/equal in-memory copy already displayed synchronously via placeholderData.
      const fromMemory = findTaskInQueryClient(queryClient, cleanId);
      if (fromMemory && fromDb.version <= fromMemory.version) {
        return null;
      }
      return fromDb;
    },
  });

  return useQuery<TaskResource, Error>({
    queryKey,
    enabled: queryEnabled,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    placeholderData: () => {
      if (!cleanId) {
        return undefined;
      }
      return findTaskInQueryClient(queryClient, cleanId) ?? undefined;
    },
    queryFn: async ({ signal }) => {
      const offline = isTasksEffectivelyOffline(isOffline);
      if (offline || !apiClient) {
        const fromMemory = findTaskInQueryClient(queryClient, cleanId);
        if (fromMemory) {
          return fromMemory;
        }
        if (tasksStore) {
          const fromDb = await tasksStore.readTask(cleanId);
          if (fromDb) {
            return fromDb;
          }
        }
        throw new Error('Task detail is not available offline.');
      }
      try {
        if (tasksStore) {
          const result = await tasksStore.fetchTask({
            idOrRef: cleanId,
            timezone,
            signal,
            stageMetaById,
            backgroundCacheWrite: true,
          });
          return result.data;
        }
        return await fetchTaskDetailOnline(apiClient, {
          idOrRef: cleanId,
          timezone,
          signal,
        });
      } catch (err) {
        if (isAPIError(err) && err.status === 404) {
          const existingQuery = queryClient.getQueryCache().find({ queryKey, exact: true });
          if (existingQuery) {
            existingQuery.setState({ data: undefined, dataUpdatedAt: 0 });
          }
          throw err;
        }
        if (isTasksNetworkFallbackError(err, isOffline)) {
          const fromMemory = findTaskInQueryClient(queryClient, cleanId);
          if (fromMemory) {
            return fromMemory;
          }
          if (tasksStore) {
            const fromDb = await tasksStore.readTask(cleanId);
            if (fromDb) {
              return fromDb;
            }
          }
        }
        throw err;
      }
    },
  });
}

/* -------------------------------------------------------------------------- */
/* TanStack Query Hooks                                                       */
/* -------------------------------------------------------------------------- */

export interface TasksOfflineQueryOptions {
  readonly enabled?: boolean;
  readonly isOffline?: boolean;
  /** Optional Tasks read-through store override (defaults to `useOptionalMobileAppStores()?.tasks ?? null`). */
  readonly tasksStore?: TasksReadThroughStore | null;
}

export function useTaskStagesQuery(
  apiClient: OutpostApiClient | null,
  timezone: string,
  enabledOrOptions: boolean | TasksOfflineQueryOptions = true,
): UseQueryResult<readonly TaskColumnResource[], Error> {
  const queryClient = useQueryClient();
  const appStores = useOptionalMobileAppStores();
  const enabled =
    typeof enabledOrOptions === 'boolean' ? enabledOrOptions : (enabledOrOptions.enabled ?? true);
  const explicitOffline =
    typeof enabledOrOptions === 'boolean' ? false : Boolean(enabledOrOptions.isOffline);
  const explicitTasksStore =
    typeof enabledOrOptions === 'boolean' ? undefined : enabledOrOptions.tasksStore;
  const tasksStore =
    explicitTasksStore !== undefined ? explicitTasksStore : (appStores?.tasks ?? null);
  const queryKey = TASKS_QUERY_KEYS.stages(timezone);
  const queryEnabled =
    (Boolean(apiClient) || Boolean(tasksStore)) &&
    (!explicitOffline || Boolean(tasksStore)) &&
    enabled;

  useSeedQueryFromCache<readonly TaskColumnResource[]>({
    enabled: queryEnabled && Boolean(tasksStore),
    queryKey,
    queryClient,
    seedVersion: tasksStore,
    read: () => tasksStore!.readStages(),
    hasData: (items) => items.length > 0,
  });

  return useQuery({
    queryKey,
    enabled: queryEnabled,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<readonly TaskColumnResource[]>(queryKey);
      const offline = isTasksEffectivelyOffline(explicitOffline);
      if (offline || !apiClient) {
        if (cached && cached.length > 0) {
          return cached;
        }
        if (tasksStore) {
          return tasksStore.readStages();
        }
        if (cached !== undefined) {
          return cached;
        }
        throw new Error('Task stages are not available offline.');
      }
      try {
        if (tasksStore) {
          const result = await tasksStore.fetchStages({
            timezone,
            signal,
            backgroundCacheWrite: true,
          });
          return result.data;
        }
        return await fetchTaskStagesOnline(apiClient, { timezone, signal });
      } catch (err) {
        if (isTasksNetworkFallbackError(err, explicitOffline)) {
          const currentCached = queryClient.getQueryData<readonly TaskColumnResource[]>(queryKey);
          if (currentCached && currentCached.length > 0) {
            return currentCached;
          }
          if (tasksStore) {
            const fromDb = await tasksStore.readStages();
            if (fromDb.length > 0) {
              return fromDb;
            }
          }
        }
        throw err;
      }
    },
  });
}

export function useTaskCountsQuery(
  apiClient: OutpostApiClient | null,
  timezone: string,
  enabledOrOptions: boolean | TasksOfflineQueryOptions = true,
): UseQueryResult<TaskCountsResource, Error> {
  const queryClient = useQueryClient();
  const appStores = useOptionalMobileAppStores();
  const enabled =
    typeof enabledOrOptions === 'boolean' ? enabledOrOptions : (enabledOrOptions.enabled ?? true);
  const explicitOffline =
    typeof enabledOrOptions === 'boolean' ? false : Boolean(enabledOrOptions.isOffline);
  const explicitTasksStore =
    typeof enabledOrOptions === 'boolean' ? undefined : enabledOrOptions.tasksStore;
  const tasksStore =
    explicitTasksStore !== undefined ? explicitTasksStore : (appStores?.tasks ?? null);
  const queryKey = TASKS_QUERY_KEYS.counts(timezone);
  const queryEnabled =
    (Boolean(apiClient) || Boolean(tasksStore)) &&
    (!explicitOffline || Boolean(tasksStore)) &&
    enabled;

  useSeedQueryFromCache<TaskCountsResource>({
    enabled: queryEnabled && Boolean(tasksStore),
    queryKey,
    queryClient,
    seedVersion: tasksStore,
    read: () => tasksStore!.readCounts(),
  });

  return useQuery({
    queryKey,
    enabled: queryEnabled,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<TaskCountsResource>(queryKey);
      const offline = isTasksEffectivelyOffline(explicitOffline);
      if (offline || !apiClient) {
        if (cached) {
          return cached;
        }
        if (tasksStore) {
          const fromDb = await tasksStore.readCounts();
          if (fromDb) {
            return fromDb;
          }
          return { due_today_count: 0, overdue_count: 0, today_count: 0, upcoming_count: 0 };
        }
        throw new Error('Task counts are not available offline.');
      }
      try {
        if (tasksStore) {
          const result = await tasksStore.fetchCounts({
            timezone,
            signal,
            backgroundCacheWrite: true,
          });
          return result.data;
        }
        return await fetchTaskCountsOnline(apiClient, { timezone, signal });
      } catch (err) {
        if (isTasksNetworkFallbackError(err, explicitOffline)) {
          const currentCached = queryClient.getQueryData<TaskCountsResource>(queryKey);
          if (currentCached) {
            return currentCached;
          }
          if (tasksStore) {
            const fromDb = await tasksStore.readCounts();
            if (fromDb) {
              return fromDb;
            }
          }
        }
        throw err;
      }
    },
  });
}

export function useTaskTagsQuery(
  apiClient: OutpostApiClient | null,
  enabledOrOptions: boolean | TasksOfflineQueryOptions = true,
): UseQueryResult<readonly TaskTagCountResource[], Error> {
  const queryClient = useQueryClient();
  const appStores = useOptionalMobileAppStores();
  const enabled =
    typeof enabledOrOptions === 'boolean' ? enabledOrOptions : (enabledOrOptions.enabled ?? true);
  const explicitOffline =
    typeof enabledOrOptions === 'boolean' ? false : Boolean(enabledOrOptions.isOffline);
  const explicitTasksStore =
    typeof enabledOrOptions === 'boolean' ? undefined : enabledOrOptions.tasksStore;
  const tasksStore =
    explicitTasksStore !== undefined ? explicitTasksStore : (appStores?.tasks ?? null);
  const queryEnabled =
    (Boolean(apiClient) || Boolean(tasksStore)) &&
    (!explicitOffline || Boolean(tasksStore)) &&
    enabled;

  useSeedQueryFromCache<readonly TaskTagCountResource[]>({
    enabled: queryEnabled && Boolean(tasksStore),
    queryKey: TASKS_QUERY_KEYS.tags,
    queryClient,
    seedVersion: tasksStore,
    read: () => tasksStore!.readTags(),
    hasData: (items) => items.length > 0,
  });

  return useQuery({
    queryKey: TASKS_QUERY_KEYS.tags,
    enabled: queryEnabled,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<readonly TaskTagCountResource[]>(
        TASKS_QUERY_KEYS.tags,
      );
      const offline = isTasksEffectivelyOffline(explicitOffline);
      if (offline || !apiClient) {
        if (cached && cached.length > 0) {
          return cached;
        }
        if (tasksStore) {
          return tasksStore.readTags();
        }
        if (cached !== undefined) {
          return cached;
        }
        throw new Error('Task tags are not available offline.');
      }
      try {
        if (tasksStore) {
          const result = await tasksStore.fetchTags({
            signal,
            backgroundCacheWrite: true,
          });
          return result.data;
        }
        return await fetchTaskTagsOnline(apiClient, { signal });
      } catch (err) {
        if (isTasksNetworkFallbackError(err, explicitOffline)) {
          const currentCached = queryClient.getQueryData<readonly TaskTagCountResource[]>(
            TASKS_QUERY_KEYS.tags,
          );
          if (currentCached && currentCached.length > 0) {
            return currentCached;
          }
          if (tasksStore) {
            const fromDb = await tasksStore.readTags();
            if (fromDb.length > 0) {
              return fromDb;
            }
          }
        }
        throw err;
      }
    },
  });
}

export function useTaskPreferencesQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseQueryResult<ServerPreferences, Error> {
  return useQuery({
    queryKey: TASKS_QUERY_KEYS.preferences,
    enabled: Boolean(apiClient) && enabled,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => fetchTaskPreferences(apiClient!, { signal }),
  });
}

export function useQuickAddContactsQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseQueryResult<readonly TaskContactLookupItem[], Error> {
  return useQuery({
    queryKey: TASKS_QUERY_KEYS.quickAddContacts,
    enabled: Boolean(apiClient) && enabled,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => fetchQuickAddContacts(apiClient!, { signal }),
  });
}

export function useTasksViewQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly view: 'all' | 'today' | 'upcoming';
    readonly timezone: string;
    readonly tags?: readonly string[];
    /** Optional Tasks read-through store override (defaults to `useOptionalMobileAppStores()?.tasks ?? null`). */
    readonly tasksStore?: TasksReadThroughStore | null;
    readonly stageMetaById?: TasksStageMetaMap;
    readonly isOffline?: boolean;
    readonly enabled?: boolean;
  },
): UseQueryResult<readonly TaskResource[], Error> {
  const {
    view,
    timezone,
    tags = [],
    tasksStore: explicitTasksStore,
    stageMetaById,
    isOffline = false,
    enabled = true,
  } = options;
  const queryClient = useQueryClient();
  const appStores = useOptionalMobileAppStores();
  const tasksStore =
    explicitTasksStore !== undefined ? explicitTasksStore : (appStores?.tasks ?? null);
  const normalizedTags = useMemo(() => normalizeTagList(tags), [tags]);
  const queryKey = TASKS_QUERY_KEYS.list(view, timezone, normalizedTags);
  const queryEnabled =
    (Boolean(apiClient) || Boolean(tasksStore)) && (!isOffline || Boolean(tasksStore)) && enabled;

  useSeedQueryFromCache<readonly TaskResource[]>({
    enabled: queryEnabled && Boolean(tasksStore),
    queryKey,
    queryClient,
    seedVersion: tasksStore,
    read: async () => {
      // When a tag filter is active and the unfiltered view is already in memory,
      // placeholderData already renders the fresher in-memory filtered list
      // (including unsynced optimistic edits), so never overwrite it with older disk rows.
      if (normalizedTags.length > 0) {
        const unfiltered = queryClient.getQueryData<readonly TaskResource[]>(
          TASKS_QUERY_KEYS.list(view, timezone),
        );
        if (Array.isArray(unfiltered)) {
          return null;
        }
      }
      return tasksStore!.readView(view, { tags: normalizedTags });
    },
    hasData: (items) => items.length > 0,
  });

  return useQuery({
    queryKey,
    enabled: queryEnabled,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    placeholderData: (previousData) => {
      if (normalizedTags.length > 0) {
        const unfiltered = queryClient.getQueryData<readonly TaskResource[]>(
          TASKS_QUERY_KEYS.list(view, timezone),
        );
        if (Array.isArray(unfiltered)) {
          return filterTasksByTagsOr(unfiltered, normalizedTags);
        }
      }
      return keepPreviousData(previousData);
    },
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<readonly TaskResource[]>(queryKey);
      const offline = isTasksEffectivelyOffline(isOffline);
      if (offline || !apiClient) {
        if (normalizedTags.length > 0) {
          const unfiltered = queryClient.getQueryData<readonly TaskResource[]>(
            TASKS_QUERY_KEYS.list(view, timezone),
          );
          if (Array.isArray(unfiltered)) {
            return filterTasksByTagsOr(unfiltered, normalizedTags);
          }
        }
        if (cached && cached.length > 0) {
          return cached;
        }
        if (tasksStore) {
          return tasksStore.readView(view, { tags: normalizedTags });
        }
        if (cached !== undefined) {
          return cached;
        }
        throw new Error('Tasks are not available offline.');
      }
      try {
        if (tasksStore) {
          const result = await tasksStore.fetchView({
            view,
            timezone,
            tags: normalizedTags,
            signal,
            stageMetaById,
            backgroundCacheWrite: true,
          });
          return result.data;
        }
        return await fetchTasksViewOnline(apiClient, {
          view,
          timezone,
          tags: normalizedTags,
          signal,
        });
      } catch (err) {
        if (isTasksNetworkFallbackError(err, isOffline)) {
          if (normalizedTags.length > 0) {
            const unfiltered = queryClient.getQueryData<readonly TaskResource[]>(
              TASKS_QUERY_KEYS.list(view, timezone),
            );
            if (Array.isArray(unfiltered)) {
              return filterTasksByTagsOr(unfiltered, normalizedTags);
            }
          }
          const currentCached = queryClient.getQueryData<readonly TaskResource[]>(queryKey);
          if (currentCached && currentCached.length > 0) {
            return currentCached;
          }
          if (tasksStore) {
            const fromDb = await tasksStore.readView(view, { tags: normalizedTags });
            if (fromDb.length > 0) {
              return fromDb;
            }
          }
        }
        throw err;
      }
    },
  });
}

export function usePagedTasksQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly view: 'archive' | 'trash';
    readonly timezone: string;
    readonly limit?: number;
    /** Optional Tasks read-through store override (defaults to `useOptionalMobileAppStores()?.tasks ?? null`). */
    readonly tasksStore?: TasksReadThroughStore | null;
    readonly stageMetaById?: TasksStageMetaMap;
    readonly isOffline?: boolean;
    readonly enabled?: boolean;
  },
): UseInfiniteQueryResult<InfiniteData<TasksPageResource, string | undefined>, Error> {
  const {
    view,
    timezone,
    limit = DEFAULT_PAGED_TASKS_LIMIT,
    tasksStore: explicitTasksStore,
    stageMetaById,
    isOffline = false,
    enabled = true,
  } = options;
  const queryClient = useQueryClient();
  const appStores = useOptionalMobileAppStores();
  const tasksStore =
    explicitTasksStore !== undefined ? explicitTasksStore : (appStores?.tasks ?? null);
  const queryKey = TASKS_QUERY_KEYS.paged(view, timezone, limit);
  const canReadOffline = view === 'archive' && Boolean(tasksStore);
  const queryEnabled =
    (Boolean(apiClient) || canReadOffline) && (!isOffline || canReadOffline) && enabled;

  useSeedQueryFromCache<InfiniteData<TasksPageResource, string | undefined>>({
    enabled: queryEnabled && canReadOffline,
    queryKey,
    queryClient,
    seedVersion: tasksStore,
    read: async () => {
      const page = await tasksStore!.readArchivePage1();
      return {
        pages: [page],
        pageParams: [undefined] as (string | undefined)[],
      };
    },
    hasData: (data) => (data.pages[0]?.items?.length ?? 0) > 0,
  });

  return useInfiniteQuery<
    TasksPageResource,
    Error,
    InfiniteData<TasksPageResource, string | undefined>,
    readonly unknown[],
    string | undefined
  >({
    queryKey,
    enabled: queryEnabled,
    initialPageParam: undefined as string | undefined,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    placeholderData: keepPreviousData,
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
    queryFn: async ({ pageParam, signal }) => {
      const offline = isTasksEffectivelyOffline(isOffline);
      if (offline || !apiClient) {
        if (view === 'archive') {
          const existing =
            queryClient.getQueryData<InfiniteData<TasksPageResource, string | undefined>>(queryKey);
          if (existing && existing.pages.length > 0 && pageParam === undefined) {
            return existing.pages[0]!;
          }
          if (tasksStore && pageParam === undefined) {
            return tasksStore.readArchivePage1();
          }
          if (tasksStore && pageParam !== undefined) {
            return { items: [], has_more: false, next_cursor: null };
          }
          throw new Error('Archived tasks are not available offline.');
        }
        throw new Error('Trashed tasks are not available offline.');
      }
      try {
        if (tasksStore) {
          const result = await tasksStore.fetchPaged({
            view,
            timezone,
            cursor: pageParam,
            limit,
            signal,
            stageMetaById,
            backgroundCacheWrite: true,
          });
          return result.data;
        }
        return await fetchPagedTasksOnline(apiClient, {
          view,
          timezone,
          cursor: pageParam,
          limit,
          signal,
        });
      } catch (err) {
        if (
          isTasksNetworkFallbackError(err, isOffline) &&
          view === 'archive' &&
          tasksStore &&
          pageParam === undefined
        ) {
          const existing =
            queryClient.getQueryData<InfiniteData<TasksPageResource, string | undefined>>(queryKey);
          if (existing && (existing.pages[0]?.items?.length ?? 0) > 0) {
            return existing.pages[0]!;
          }
          const fromDb = await tasksStore.readArchivePage1();
          if ((fromDb.items ?? []).length > 0) {
            return fromDb;
          }
        }
        throw err;
      }
    },
  });
}

/**
 * Returns today's civil date (`YYYY-MM-DD`) in `timeZone` and automatically
 * refreshes at local midnight AND whenever the app returns to foreground
 * (`WorkspaceRuntime` `foregroundState` or React Native `AppState`), invalidating
 * `['tasks']` queries so Today, Overdue, and Upcoming stay accurate across midnight.
 */
export function useLocalToday(timeZone: string, options?: { readonly now?: () => Date }): string {
  const queryClient = useQueryClient();
  const workspaceRuntime = useOptionalWorkspaceRuntime();
  const getNow = options?.now;
  const [today, setToday] = useState(() =>
    todayDateKeyInTimeZone(timeZone, getNow ? getNow() : new Date()),
  );
  const todayRef = useRef(today);

  useEffect(() => {
    const syncToday = () => {
      const nextToday = todayDateKeyInTimeZone(timeZone, getNow ? getNow() : new Date());
      if (nextToday !== todayRef.current) {
        todayRef.current = nextToday;
        setToday(nextToday);
        void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEYS.root });
      }
    };

    syncToday();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const delay = msUntilNextMidnightInTimeZone(timeZone, getNow ? getNow() : new Date());
      timer = setTimeout(() => {
        syncToday();
        schedule();
      }, delay);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as { unref?: () => void }).unref?.();
      }
    };
    schedule();

    let lastForegroundState = workspaceRuntime?.getSnapshot().foregroundState ?? null;
    const unsubForeground = workspaceRuntime?.subscribe(() => {
      const nextState = workspaceRuntime.getSnapshot().foregroundState;
      if (nextState === lastForegroundState) {
        return;
      }
      lastForegroundState = nextState;
      if (nextState === 'foreground') {
        syncToday();
      }
    });

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        syncToday();
      }
    });

    return () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      unsubForeground?.();
      appStateSub.remove();
    };
  }, [getNow, queryClient, timeZone, workspaceRuntime]);

  return today;
}

/* -------------------------------------------------------------------------- */
/* Online + Offline Mutation Executors (#1117 Pending Changes integration)    */
/* -------------------------------------------------------------------------- */

export type TaskDescriptionUpdateOutcome =
  | { readonly status: 'sent'; readonly data: TaskResource }
  | { readonly status: 'queued'; readonly record: PendingChangeRecord | null }
  | {
      readonly status: 'conflict';
      readonly serverDescription: string;
      readonly serverEtag: string | null;
      readonly serverTask: TaskResource | null;
    }
  | { readonly status: 'error'; readonly message: string };

export async function executeTaskArchive(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, queueEngine, stagingStore, tasksStore, isOffline, task, queryClient } = input;

  const applyOptimisticArchive = () => {
    patchTaskAcrossListCaches(queryClient, task.id, () => null);
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    await cancelTaskLifecycleQueries(queryClient, { cancelLists: true });
    const record = await enqueueTaskArchive(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      displayLabel: `Archive "${task.title}"`,
    });
    applyOptimisticArchive();
    await safeProjectTaskLocalLifecycle(tasksStore, {
      taskIds: [task.id],
      action: 'archive',
    });
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  await cancelTaskLifecycleQueries(queryClient, { cancelLists: true });

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/archive', {
        params: {
          path: { id: task.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    applyOptimisticArchive();
    await safeProjectTaskLocalLifecycle(tasksStore, {
      taskIds: [task.id],
      action: 'archive',
      ...(updated?.archived_at ? { timestamp: updated.archived_at } : {}),
    });
    invalidateTasksQueries(queryClient, { includeTags: true });
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not archive task.',
    };
  }
}

export async function executeTaskUnarchive(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, queueEngine, stagingStore, tasksStore, isOffline, task, queryClient } = input;

  const applyOptimisticUnarchive = () => {
    removeTaskAcrossPagedCaches(queryClient, 'archive', task.id);
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    await cancelTaskLifecycleQueries(queryClient, { cancelArchive: true });
    const record = await enqueueTaskUnarchive(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      displayLabel: `Unarchive "${task.title}"`,
    });
    applyOptimisticUnarchive();
    await safeProjectTaskLocalLifecycle(tasksStore, {
      taskIds: [task.id],
      action: 'unarchive',
    });
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  await cancelTaskLifecycleQueries(queryClient, { cancelArchive: true });

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/unarchive', {
        params: {
          path: { id: task.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    applyOptimisticUnarchive();
    await safeProjectTaskLocalLifecycle(tasksStore, {
      taskIds: [task.id],
      action: 'unarchive',
    });
    invalidateTasksQueries(queryClient, { includeTags: true });
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not unarchive task.',
    };
  }
}

export async function executeTaskScalarPatch(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly patch: TaskScalarPatchFieldsPayload;
    readonly timezone?: string;
    readonly displayLabel?: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    patch,
    timezone,
    displayLabel,
    queryClient,
  } = input;

  const applyOptimisticScalarPatch = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.column_id !== undefined ? { column_id: patch.column_id } : {}),
      ...(patch.due_date !== undefined ? { due_date: patch.due_date || undefined } : {}),
      ...(patch.due_time !== undefined ? { due_time: patch.due_time || undefined } : {}),
      ...(patch.start_date !== undefined ? { start_date: patch.start_date || undefined } : {}),
      ...(patch.recurrence !== undefined
        ? patch.recurrence.frequency === 'none'
          ? { has_recurrence: false, recurrence: undefined }
          : {
              has_recurrence: true,
              recurrence: {
                frequency: patch.recurrence.frequency,
                interval: patch.recurrence.interval ?? 1,
                ...(patch.recurrence.weekdays ? { weekdays: [...patch.recurrence.weekdays] } : {}),
                ...(patch.recurrence.show_days_before_due !== undefined &&
                patch.recurrence.show_days_before_due !== null
                  ? { show_days_before_due: patch.recurrence.show_days_before_due }
                  : {}),
              },
            }
        : {}),
      ...(patch.reminder !== undefined
        ? patch.reminder.kind === 'none'
          ? { reminder: undefined }
          : {
              reminder: {
                kind: patch.reminder.kind as NonNullable<TaskResource['reminder']>['kind'],
                ...(typeof patch.reminder.offset_minutes === 'number'
                  ? { offset_minutes: patch.reminder.offset_minutes }
                  : {}),
                ...(typeof patch.reminder.time === 'string' ? { time: patch.reminder.time } : {}),
              },
            }
        : {}),
      ...(patch.follow !== undefined
        ? patch.follow.kind === 'none'
          ? { follow: undefined }
          : {
              follow: {
                kind: patch.follow.kind,
                ...(typeof patch.follow.event_id === 'string'
                  ? { event_id: patch.follow.event_id }
                  : {}),
                ...(typeof patch.follow.contact_id === 'string'
                  ? { contact_id: patch.follow.contact_id }
                  : {}),
                ...(typeof patch.follow.show_days_before === 'number'
                  ? { show_days_before: patch.follow.show_days_before }
                  : typeof patch.follow.show_days_before_due === 'number'
                    ? { show_days_before: patch.follow.show_days_before_due }
                    : {}),
                ...(prev.follow?.target_title ? { target_title: prev.follow.target_title } : {}),
                ...(prev.follow?.repeating !== undefined
                  ? { repeating: prev.follow.repeating }
                  : {}),
              },
            }
        : {}),
    }));
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskScalarPatch(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      patch,
      timezone,
      displayLabel: displayLabel ?? `Update "${task.title}"`,
    });
    applyOptimisticScalarPatch();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const body: components['schemas']['UpdateTaskInputBody'] = {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.column_id !== undefined ? { column_id: patch.column_id } : {}),
      ...(patch.due_date !== undefined ? { due_date: patch.due_date } : {}),
      ...(patch.due_time !== undefined ? { due_time: patch.due_time } : {}),
      ...(patch.start_date !== undefined ? { start_date: patch.start_date } : {}),
      ...(patch.recurrence !== undefined
        ? {
            recurrence: {
              frequency: patch.recurrence.frequency,
              ...(patch.recurrence.interval !== undefined
                ? { interval: patch.recurrence.interval }
                : {}),
              ...(patch.recurrence.weekdays !== undefined
                ? {
                    weekdays: patch.recurrence.weekdays ? [...patch.recurrence.weekdays] : null,
                  }
                : {}),
              ...(patch.recurrence.show_days_before_due !== undefined &&
              patch.recurrence.show_days_before_due !== null
                ? { show_days_before_due: patch.recurrence.show_days_before_due }
                : {}),
            },
          }
        : {}),
      ...(patch.reminder !== undefined
        ? {
            reminder: {
              kind: patch.reminder.kind as NonNullable<
                components['schemas']['UpdateTaskInputBody']['reminder']
              >['kind'],
              ...(typeof patch.reminder.offset_minutes === 'number'
                ? { offset_minutes: patch.reminder.offset_minutes }
                : {}),
              ...(typeof patch.reminder.time === 'string' ? { time: patch.reminder.time } : {}),
            },
          }
        : {}),
      ...(patch.follow !== undefined
        ? {
            follow: {
              kind: patch.follow.kind,
              ...(typeof patch.follow.event_id === 'string'
                ? { event_id: patch.follow.event_id }
                : {}),
              ...(typeof patch.follow.contact_id === 'string'
                ? { contact_id: patch.follow.contact_id }
                : {}),
              ...(typeof patch.follow.show_days_before === 'number'
                ? { show_days_before: patch.follow.show_days_before }
                : typeof patch.follow.show_days_before_due === 'number'
                  ? { show_days_before: patch.follow.show_days_before_due }
                  : {}),
            },
          }
        : {}),
    };
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: task.id },
          ...(timezone ? { query: { timezone } } : {}),
          header: {
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        body,
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not update task.',
    };
  }
}

function mergeTagsWithOps(
  baseTags: readonly string[] | null | undefined,
  ops: TaskTagListOps,
): string[] {
  const set = new Set(normalizeTagList(baseTags));
  for (const tag of normalizeTagList(ops.add)) {
    set.add(tag);
  }
  for (const tag of normalizeTagList(ops.remove)) {
    set.delete(tag);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

function mergeLinksWithOps(
  baseLinks: readonly TaskLinkResource[] | null | undefined,
  ops: TaskLinkListOps,
  optimisticMeta?: ReadonlyMap<string, Partial<TaskLinkResource>>,
): { readonly inputs: TaskLinkInputPayload[]; readonly optimistic: TaskLinkResource[] } {
  const removeKeys = new Set(
    (ops.remove ?? []).map((item) => `${item.kind}:${item.target_id.trim()}`),
  );
  const optimistic: TaskLinkResource[] = [];
  const seen = new Set<string>();
  for (const existing of baseLinks ?? []) {
    const key = `${existing.kind}:${existing.target_id}`;
    if (removeKeys.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    optimistic.push(existing);
  }
  for (const added of ops.add ?? []) {
    const id = added.target_id.trim();
    if (!id) continue;
    const key = `${added.kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const meta = optimisticMeta?.get(key);
    optimistic.push({
      kind: added.kind,
      target_id: id,
      title: meta?.title ?? id,
      status: meta?.status ?? 'live',
      ...(meta?.task_ref ? { task_ref: meta.task_ref } : {}),
      ...(meta?.account_id ? { account_id: meta.account_id } : {}),
      ...(meta?.thread_id ? { thread_id: meta.thread_id } : {}),
      ...(meta?.calendar_id ? { calendar_id: meta.calendar_id } : {}),
    });
  }
  const inputs: TaskLinkInputPayload[] = optimistic.map((item) => ({
    kind: item.kind,
    target_id: item.target_id,
  }));
  return { inputs, optimistic };
}

function mergeWaitingOnWithOps(
  baseItems: readonly TaskWaitingOnResource[] | null | undefined,
  ops: TaskWaitingOnListOps,
  optimisticMeta?: ReadonlyMap<string, Partial<TaskWaitingOnResource>>,
): { readonly inputs: TaskWaitingOnInputPayload[]; readonly optimistic: TaskWaitingOnResource[] } {
  const removeKeys = new Set((ops.remove ?? []).map((item) => waitingOnKey(item)));
  const optimistic: TaskWaitingOnResource[] = [];
  const seen = new Set<string>();
  for (const existing of baseItems ?? []) {
    const key = waitingOnKey(existing);
    if (removeKeys.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    optimistic.push(existing);
  }
  for (const added of ops.add ?? []) {
    const key = waitingOnKey(added);
    const targetId =
      added.kind === 'tag'
        ? normalizeCanonicalTagKey(added.target_id ?? added.label ?? '')
        : (added.target_id ?? added.label ?? '').trim();
    if (!targetId || seen.has(key)) continue;
    seen.add(key);
    const meta = optimisticMeta?.get(key);
    optimistic.push({
      kind: added.kind,
      target_id: targetId,
      label: meta?.label ?? added.label?.trim() ?? targetId,
      status: meta?.status ?? 'live',
      ...(meta?.task_ref ? { task_ref: meta.task_ref } : {}),
    });
  }
  const inputs: TaskWaitingOnInputPayload[] = optimistic.map((item) =>
    item.kind === 'text'
      ? { kind: 'text', target_id: item.target_id, label: item.label }
      : { kind: item.kind, target_id: item.target_id },
  );
  return { inputs, optimistic };
}

/**
 * Autosaves list-typed fields (`tags`, `links`, `waiting_on`):
 * - Online: exact `PATCH /api/v1/tasks/{id}` with `If-Match`.
 * - Offline (or network drop): op-based `#1117` `enqueueTaskListOps` (`add`/`remove`)
 *   so concurrent additions on another device survive `412` replay without wipeout.
 */
export async function executeTaskListOps(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly tags?: TaskTagListOps;
    readonly links?: TaskLinkListOps;
    readonly waitingOn?: TaskWaitingOnListOps;
    readonly optimisticLinkMeta?: ReadonlyMap<string, Partial<TaskLinkResource>>;
    readonly optimisticWaitingMeta?: ReadonlyMap<string, Partial<TaskWaitingOnResource>>;
    readonly timezone?: string;
    readonly displayLabel?: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    tags,
    links,
    waitingOn,
    optimisticLinkMeta,
    optimisticWaitingMeta,
    timezone,
    displayLabel,
    queryClient,
  } = input;

  const mergedTags = tags ? mergeTagsWithOps(task.tags, tags) : undefined;
  const mergedLinks = links ? mergeLinksWithOps(task.links, links, optimisticLinkMeta) : undefined;
  const mergedWaiting = waitingOn
    ? mergeWaitingOnWithOps(task.waiting_on, waitingOn, optimisticWaitingMeta)
    : undefined;

  const applyOptimistic = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      ...(mergedTags !== undefined ? { tags: mergedTags } : {}),
      ...(mergedLinks !== undefined ? { links: mergedLinks.optimistic } : {}),
      ...(mergedWaiting !== undefined
        ? {
            waiting_on: mergedWaiting.optimistic,
            is_blocked: mergedWaiting.optimistic.length > 0,
          }
        : {}),
    }));
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const baseLinks: TaskLinkInputPayload[] = (task.links ?? []).map((l) => ({
      kind: l.kind,
      target_id: l.target_id,
    }));
    const baseWaiting: TaskWaitingOnInputPayload[] = (task.waiting_on ?? []).map((w) =>
      w.kind === 'text'
        ? { kind: 'text', target_id: w.target_id, label: w.label }
        : { kind: w.kind, target_id: w.target_id },
    );
    const record = await enqueueTaskListOps(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      ...(tags ? { tags, baseTags: task.tags ?? [] } : {}),
      ...(links ? { links, baseLinks } : {}),
      ...(waitingOn ? { waitingOn, baseWaitingOn: baseWaiting } : {}),
      timezone,
      displayLabel: displayLabel ?? `Update "${task.title}"`,
    });
    applyOptimistic();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const body: components['schemas']['UpdateTaskInputBody'] = {
      ...(mergedTags !== undefined ? { tags: mergedTags } : {}),
      ...(mergedLinks !== undefined ? { links: mergedLinks.inputs } : {}),
      ...(mergedWaiting !== undefined ? { waiting_on: mergedWaiting.inputs } : {}),
    };
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: task.id },
          ...(timezone ? { query: { timezone } } : {}),
          header: {
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        body,
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient, { includeTags: Boolean(tags) });
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    if (isAPIError(err) && err.code === 'task_dependency_cycle') {
      return {
        status: 'error',
        message: "Can't add that task: it would create a dependency cycle.",
      };
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not update task.',
    };
  }
}

/**
 * Autosaves a `Task`'s Markdown `description`:
 * - Online: conditional `PATCH /api/v1/tasks/{id}` with `If-Match`. On `412`,
 *   fetches the latest server version and returns `status: 'conflict'` so
 *   `TaskDescriptionConflictModal` presents both versions without losing prose.
 * - Offline (or network drop): enqueues `#1117` `enqueueTaskDescriptionUpdate`
 *   with `ifMatch` and `baseDescription` so replay detects `412` conflicts durably.
 */
export async function executeTaskDescriptionUpdate(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly description: string;
    readonly baseDescription?: string | null;
    readonly ifMatchOverride?: string | null;
    readonly timezone?: string;
  },
): Promise<TaskDescriptionUpdateOutcome> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    description,
    baseDescription,
    ifMatchOverride,
    timezone,
    queryClient,
  } = input;

  const effectiveIfMatch = ifMatchOverride !== undefined ? ifMatchOverride : task.etag || null;

  const enqueueOffline = async (): Promise<TaskDescriptionUpdateOutcome> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskDescriptionUpdate(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: effectiveIfMatch,
      description,
      baseDescription: baseDescription !== undefined ? baseDescription : task.description,
      timezone,
      displayLabel: `Update description of "${task.title}"`,
    });
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      description,
    }));
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: task.id },
          ...(timezone ? { query: { timezone } } : {}),
          header: {
            ...(effectiveIfMatch ? { 'If-Match': effectiveIfMatch } : {}),
          },
        },
        body: { description },
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isAPIError(err) && (err.status === 412 || err.status === 428)) {
      let serverTask: TaskResource | null = null;
      try {
        serverTask = await fetchTaskDetailOnline(apiClient, {
          idOrRef: task.id,
          timezone: timezone ?? 'UTC',
        });
      } catch {
        serverTask = null;
      }
      if (!serverTask) {
        return {
          status: 'error',
          message: 'Could not load latest version — try again.',
        };
      }
      return {
        status: 'conflict',
        serverDescription: serverTask.description,
        serverEtag: serverTask.etag || null,
        serverTask,
      };
    }
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not save description.',
    };
  }
}

export async function executeTaskStopRepeating(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, timezone, queryClient } = input;

  if (isOffline) {
    return executeTaskScalarPatch({
      apiClient,
      queueEngine,
      stagingStore,
      isOffline: true,
      task,
      patch: { recurrence: { frequency: 'none' } },
      timezone,
      displayLabel: `Stop repeating "${task.title}"`,
      queryClient,
    });
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/stop-repeating', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return executeTaskScalarPatch({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline: true,
        task,
        patch: { recurrence: { frequency: 'none' } },
        timezone,
        displayLabel: `Stop repeating "${task.title}"`,
        queryClient,
      });
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not stop repeating.',
    };
  }
}

export async function executeTaskKeepAfterEventDeleted(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly task: TaskResource;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, isOffline, task, timezone, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Keeping a task after its followed event was deleted requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/keep-after-event-deleted', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not keep task.',
    };
  }
}

export async function executeTaskDismissDeletedBlocker(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly task: TaskResource;
    readonly targetId?: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, isOffline, task, targetId, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Dismissing a deleted blocker requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/dismiss-deleted-blocker', {
        params: {
          path: { id: task.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        ...(targetId ? { body: { target_id: targetId } } : {}),
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not dismiss blocker.',
    };
  }
}

export async function executeTaskResolveLink(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly taskId: string;
    readonly kind: TaskLinkResource['kind'];
    readonly targetId: string;
  },
): Promise<TaskMutationOutcome<ResolveTaskLinkResultResource>> {
  const { apiClient, isOffline, taskId, kind, targetId, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Resolving linked items requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const result = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/resolve-link', {
        params: {
          path: { id: taskId },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: { kind, target_id: targetId },
      }),
    );
    if (result.healed || result.link.status === 'deleted') {
      patchTaskAcrossListCaches(queryClient, taskId, (prev) => ({
        ...prev,
        links: (prev.links ?? []).map((item) =>
          item.kind === kind && item.target_id === targetId ? result.link : item,
        ),
      }));
      invalidateTasksQueries(queryClient);
    }
    return { status: 'sent', data: result };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not resolve linked item.',
    };
  }
}

/**
 * Executes `Upcoming` `"Show now"`:
 * - Online: `POST /api/v1/tasks/{id}/show-now` (works for both future Start dates and returning recurring tasks).
 * - Offline: clears `start_date` via `#1117`'s `enqueueTaskScalarPatch` for future Start date tasks;
 *   returning recurring tasks require a connection so server-side cycle reset & history count stay exact.
 */
export async function executeTaskShowNow(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, timezone, queryClient } = input;

  const isReturningRecurring = Boolean(task.completed_at && task.return_date);

  const enqueueStartDateClearOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (isReturningRecurring) {
      return {
        status: 'offline_blocked',
        message: 'Showing a returning recurring task early requires a connection.',
      };
    }
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskScalarPatch(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      patch: { start_date: '' },
      timezone,
      displayLabel: `Show "${task.title}" now`,
    });
    patchTaskAcrossListCaches(queryClient, task.id, () => null);
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueStartDateClearOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/show-now', {
        params: {
          path: { id: task.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, () => null);
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueStartDateClearOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not show task now.',
    };
  }
}

export async function executeTaskPermanentDelete(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly task: TaskResource;
  },
): Promise<TaskMutationOutcome<void>> {
  const { apiClient, tasksStore, isOffline, task, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Permanently deleting a task requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  const detailKeys = task.ref ? [task.id, task.ref] : [task.id];
  // Pre-DELETE detachment: cancel/remove scoped detail & trash queries before
  // sending DELETE so concurrent SSE invalidations cannot refetch deleted IDs into 404.
  await cancelTaskLifecycleQueries(queryClient, {
    cancelLists: true,
    cancelTrash: true,
    detailKeys,
  });
  const priorTrash = queryClient.getQueriesData<
    InfiniteData<TasksPageResource, string | undefined>
  >({
    queryKey: TASKS_QUERY_KEYS.pagedRoot('trash'),
  });
  const priorDetails = detailKeys.map((key) => ({
    queryKey: TASKS_QUERY_KEYS.detail(key),
    data: queryClient.getQueryData<TaskResource>(TASKS_QUERY_KEYS.detail(key)),
  }));

  for (const entry of priorDetails) {
    queryClient.removeQueries({ queryKey: entry.queryKey, exact: true });
  }
  removeTaskAcrossPagedCaches(queryClient, 'trash', task.id);

  try {
    checkResponse(
      await apiClient.DELETE('/api/v1/tasks/{id}/permanent', {
        params: {
          path: { id: task.id },
          ...(task.etag ? { header: { 'If-Match': task.etag } } : {}),
        },
      }),
    );
    await safeEvictTasks(tasksStore, detailKeys);
    invalidateTasksQueries(queryClient);
    return { status: 'sent' };
  } catch (err) {
    for (const [key, data] of priorTrash) {
      queryClient.setQueryData(key, data);
    }
    for (const entry of priorDetails) {
      if (entry.data !== undefined) {
        queryClient.setQueryData(entry.queryKey, entry.data);
      }
    }
    invalidateTasksQueries(queryClient);
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not permanently delete task.',
    };
  }
}

export async function executeEmptyTaskTrash(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'>,
): Promise<TaskMutationOutcome<void>> {
  const { apiClient, tasksStore, isOffline, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Emptying Trash requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  await cancelTaskLifecycleQueries(queryClient, {
    cancelTrash: true,
  });

  const priorTrash = queryClient.getQueriesData<
    InfiniteData<TasksPageResource, string | undefined>
  >({
    queryKey: TASKS_QUERY_KEYS.pagedRoot('trash'),
  });
  const trashedSeeds = new Set<string>();
  const collectTrashedSeeds = (item: TaskResource) => {
    if (item.id) trashedSeeds.add(item.id);
    if (item.ref) trashedSeeds.add(item.ref);
    for (const sub of item.subtasks ?? []) {
      collectTrashedSeeds(sub);
    }
  };
  for (const [, paged] of priorTrash) {
    for (const page of paged?.pages ?? []) {
      for (const item of page.items ?? []) {
        collectTrashedSeeds(item);
      }
    }
  }
  for (const [, task] of queryClient.getQueriesData<TaskResource>({
    queryKey: TASKS_QUERY_KEYS.detailRoot,
  })) {
    if (task && (task.deleted_at || trashedSeeds.has(task.id))) {
      collectTrashedSeeds(task);
    }
  }

  const detailCancelKeys = [...trashedSeeds];
  if (detailCancelKeys.length > 0) {
    await cancelTaskLifecycleQueries(queryClient, {
      detailKeys: detailCancelKeys,
    });
  }

  const priorTrashedDetails: {
    readonly queryKey: readonly unknown[];
    readonly data: TaskResource;
  }[] = [];
  for (const [queryKey, task] of queryClient.getQueriesData<TaskResource>({
    queryKey: TASKS_QUERY_KEYS.detailRoot,
  })) {
    if (task && (task.deleted_at || trashedSeeds.has(task.id))) {
      collectTrashedSeeds(task);
      priorTrashedDetails.push({ queryKey, data: task });
    }
  }

  for (const entry of priorTrashedDetails) {
    queryClient.removeQueries({ queryKey: entry.queryKey, exact: true });
  }
  queryClient.setQueriesData<InfiniteData<TasksPageResource, string | undefined>>(
    { queryKey: TASKS_QUERY_KEYS.pagedRoot('trash') },
    (prev) =>
      prev
        ? {
            ...prev,
            pages: [{ items: [], has_more: false, next_cursor: null }],
            pageParams: [undefined],
          }
        : prev,
  );

  try {
    requireData(
      await apiClient.POST('/api/v1/tasks/trash/empty', {
        params: {
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
      }),
    );
    await safeEvictTasks(tasksStore, [...trashedSeeds], {
      includeTrashed: true,
      onlyIfTrashed: true,
    });
    invalidateTasksQueries(queryClient);
    return { status: 'sent' };
  } catch (err) {
    for (const [key, data] of priorTrash) {
      queryClient.setQueryData(key, data);
    }
    for (const entry of priorTrashedDetails) {
      queryClient.setQueryData(entry.queryKey, entry.data);
    }
    invalidateTasksQueries(queryClient);
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not empty Trash.',
    };
  }
}

/* -------------------------------------------------------------------------- */
/* #1123 Stage Management (strictly online-only)                              */
/* -------------------------------------------------------------------------- */

const STAGE_OFFLINE_MESSAGE = 'Managing Stages requires a connection.';

function patchStagesCache(
  queryClient: QueryClient,
  updater: (stages: readonly TaskColumnResource[]) => readonly TaskColumnResource[],
): void {
  queryClient.setQueriesData<readonly TaskColumnResource[]>(
    { queryKey: ['tasks', 'stages'] },
    (prev) => (prev ? updater(prev) : prev),
  );
}

export async function executeStageCreate(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly name: string;
    readonly beforeId?: string;
    readonly afterId?: string;
  },
): Promise<TaskMutationOutcome<TaskColumnResource>> {
  const { apiClient, isOffline, name, beforeId, afterId, queryClient } = input;
  const trimmed = name.trim();
  if (!trimmed) {
    return { status: 'error', message: 'Enter a Stage name.' };
  }
  if (isOffline) {
    return { status: 'offline_blocked', message: STAGE_OFFLINE_MESSAGE };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const created = requireData(
      await apiClient.POST('/api/v1/tasks/columns', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          name: trimmed,
          ...(beforeId ? { before_id: beforeId } : {}),
          ...(afterId ? { after_id: afterId } : {}),
        },
      }),
    );
    patchStagesCache(queryClient, (prev) => [...prev, created]);
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: created };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not create Stage.',
    };
  }
}

export async function executeStageRename(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly stage: TaskColumnResource;
    readonly name: string;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskColumnResource>> {
  const { apiClient, isOffline, stage, name, timezone, queryClient } = input;
  const trimmed = name.trim();
  if (!trimmed) {
    return { status: 'error', message: 'Enter a Stage name.' };
  }
  if (isOffline) {
    return { status: 'offline_blocked', message: STAGE_OFFLINE_MESSAGE };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/columns/{id}', {
        params: {
          path: { id: stage.id },
          query: { timezone },
          header: { 'If-Match': stage.etag },
        },
        body: { name: trimmed },
      }),
    );
    patchStagesCache(queryClient, (prev) =>
      prev.map((item) => (item.id === stage.id ? updated : item)),
    );
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not rename Stage.',
    };
  }
}

export async function executeStageReorder(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly stage: TaskColumnResource;
    readonly beforeId?: string;
    readonly afterId?: string;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskColumnResource>> {
  const { apiClient, isOffline, stage, beforeId, afterId, timezone, queryClient } = input;
  if (!beforeId && !afterId) {
    return { status: 'error', message: 'Choose a destination for this Stage.' };
  }
  if (isOffline) {
    return { status: 'offline_blocked', message: STAGE_OFFLINE_MESSAGE };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/columns/{id}', {
        params: {
          path: { id: stage.id },
          query: { timezone },
          header: { 'If-Match': stage.etag },
        },
        body: {
          ...(beforeId ? { before_id: beforeId } : {}),
          ...(afterId ? { after_id: afterId } : {}),
        },
      }),
    );
    patchStagesCache(queryClient, (prev) => {
      const remaining = prev.filter((item) => item.id !== stage.id);
      if (beforeId) {
        const idx = remaining.findIndex((item) => item.id === beforeId);
        if (idx >= 0) {
          return [...remaining.slice(0, idx), updated, ...remaining.slice(idx)];
        }
      }
      if (afterId) {
        const idx = remaining.findIndex((item) => item.id === afterId);
        if (idx >= 0) {
          return [...remaining.slice(0, idx + 1), updated, ...remaining.slice(idx + 1)];
        }
      }
      return [...remaining, updated];
    });
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not reorder Stage.',
    };
  }
}

export async function executeStageDelete(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly stage: TaskColumnResource;
    readonly transferToStageId?: string;
  },
): Promise<TaskMutationOutcome<void>> {
  const { apiClient, isOffline, stage, transferToStageId, queryClient } = input;
  if (isOffline) {
    return { status: 'offline_blocked', message: STAGE_OFFLINE_MESSAGE };
  }
  if (stage.role === 'inbox' || stage.role === 'done') {
    return {
      status: 'error',
      message: `${stage.name} is a built-in Stage and cannot be deleted.`,
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    checkResponse(
      await apiClient.DELETE('/api/v1/tasks/columns/{id}', {
        params: {
          path: { id: stage.id },
          query: transferToStageId ? { transfer_to_column_id: transferToStageId } : undefined,
          header: { 'If-Match': stage.etag },
        },
      }),
    );
    patchStagesCache(queryClient, (prev) => prev.filter((item) => item.id !== stage.id));
    invalidateTasksQueries(queryClient);
    return { status: 'sent' };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not delete Stage.',
    };
  }
}

export async function executeStageArchiveDone(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly stage: TaskColumnResource;
  },
): Promise<TaskMutationOutcome<ArchiveDoneResultResource>> {
  const { apiClient, tasksStore, isOffline, stage, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Archiving done tasks in a Stage requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  await cancelTaskLifecycleQueries(queryClient, { cancelLists: true });

  try {
    const res = requireData(
      await apiClient.POST('/api/v1/tasks/columns/{id}/archive-done', {
        params: {
          path: { id: stage.id },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
      }),
    );
    if (res.archived_task_ids && res.archived_task_ids.length > 0) {
      await safeProjectTaskLocalLifecycle(tasksStore, {
        taskIds: res.archived_task_ids,
        action: 'archive',
      });
    }
    invalidateTasksQueries(queryClient, { includeTags: true });
    return { status: 'sent', data: res };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not archive done tasks.',
    };
  }
}

/* -------------------------------------------------------------------------- */
/* #1123 Bulk Operations (Online + Offline)                                   */
/* -------------------------------------------------------------------------- */

export async function executeBulkTasks(
  input: TaskMutationRuntimeDeps & {
    readonly tasks: readonly TaskResource[];
    readonly action: BulkTaskAction;
    readonly columnId?: string;
    readonly movesIntoDone?: boolean;
    readonly priority?: TaskPriority;
    readonly dueDate?: string;
    readonly dueTime?: string;
    readonly addTags?: readonly string[];
    readonly removeTags?: readonly string[];
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<BulkTasksResultResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    tasksStore,
    isOffline,
    tasks,
    action,
    columnId,
    movesIntoDone = false,
    priority,
    dueDate,
    dueTime,
    addTags,
    removeTags,
    timezone,
    queryClient,
  } = input;

  if (tasks.length === 0) {
    return { status: 'error', message: 'Select at least one task.' };
  }
  if (tasks.length > 100) {
    return { status: 'error', message: 'Select up to 100 tasks at a time.' };
  }

  const normalizedAdd = normalizeTagList(addTags);
  const normalizedRemove = normalizeTagList(removeTags);
  const taskIds = tasks.map((t) => t.id);

  const enqueueOffline = async (
    alreadyOptimisticallyDeleted = false,
    removalSnapshot?: TargetedTaskRemovalSnapshot,
  ): Promise<TaskMutationOutcome<BulkTasksResultResource>> => {
    if (!queueEngine || !stagingStore) {
      if (alreadyOptimisticallyDeleted && removalSnapshot) {
        rollbackTargetedTaskRemoval(queryClient, removalSnapshot, tasks);
        invalidateTasksQueries(queryClient, { includeTags: true });
      }
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    if (action === 'archive' || action === 'delete') {
      await cancelTaskLifecycleQueries(queryClient, {
        cancelLists: true,
        cancelArchive: action === 'delete',
      });
    }
    let lastRecord: PendingChangeRecord | null = null;
    const queuedRecords: PendingChangeRecord[] = [];
    const recordsByTaskId: Record<string, PendingChangeRecord> = {};
    const succeededTasks: TaskResource[] = [];
    const failedTasks: TaskResource[] = [];
    let firstError: unknown = null;

    for (let i = 0; i < tasks.length; i += 1) {
      const task = tasks[i]!;
      let record: PendingChangeRecord | null = null;
      try {
        if (action === 'move' && columnId) {
          record = await enqueueTaskMove(queueEngine, stagingStore, {
            ...buildTaskQueueTargetId(task.id),
            ifMatch: task.etag ?? null,
            columnId,
            movesIntoDone,
            isRecurring: Boolean(task.has_recurrence || task.follow),
            expectedDueDate: task.due_date ?? null,
            expectedScheduledDueDate: task.scheduled_due_date ?? null,
            expectedCompletionCount: task.completion_count,
            expectedLastCompletedAt: task.last_completed_at ?? null,
            timezone,
            displayLabel: `Move "${task.title}"`,
          });
          patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
            ...prev,
            column_id: columnId,
            ...(movesIntoDone && !prev.completed_at
              ? { completed_at: new Date().toISOString(), previous_column_id: prev.column_id }
              : {}),
          }));
        } else if (action === 'priority' && priority !== undefined) {
          record = await enqueueTaskScalarPatch(queueEngine, stagingStore, {
            ...buildTaskQueueTargetId(task.id),
            ifMatch: task.etag ?? null,
            patch: { priority },
            timezone,
            displayLabel: `Set priority on "${task.title}"`,
          });
          patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
            ...prev,
            priority,
          }));
        } else if (action === 'due_date' && dueDate !== undefined) {
          record = await enqueueTaskScalarPatch(queueEngine, stagingStore, {
            ...buildTaskQueueTargetId(task.id),
            ifMatch: task.etag ?? null,
            patch: {
              due_date: dueDate,
              ...(dueTime !== undefined ? { due_time: dueTime } : {}),
            },
            timezone,
            displayLabel: dueDate
              ? `Set due date on "${task.title}"`
              : `Clear due date on "${task.title}"`,
          });
          patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
            ...prev,
            due_date: dueDate || undefined,
            ...(dueTime !== undefined ? { due_time: dueTime || undefined } : {}),
          }));
        } else if (action === 'tag' && (normalizedAdd.length > 0 || normalizedRemove.length > 0)) {
          record = await enqueueTaskListOps(queueEngine, stagingStore, {
            ...buildTaskQueueTargetId(task.id),
            ifMatch: task.etag ?? null,
            tags: {
              ...(normalizedAdd.length > 0 ? { add: normalizedAdd } : {}),
              ...(normalizedRemove.length > 0 ? { remove: normalizedRemove } : {}),
            },
            baseTags: task.tags ?? [],
            timezone,
            displayLabel: `Update tags on "${task.title}"`,
          });
          patchTaskAcrossListCaches(queryClient, task.id, (prev) => {
            const current = new Set(normalizeTagList(prev.tags));
            for (const t of normalizedAdd) current.add(t);
            for (const t of normalizedRemove) current.delete(t);
            return { ...prev, tags: [...current].sort() };
          });
        } else if (action === 'archive') {
          record = await enqueueTaskArchive(queueEngine, stagingStore, {
            ...buildTaskQueueTargetId(task.id),
            ifMatch: task.etag ?? null,
            displayLabel: `Archive "${task.title}"`,
          });
          patchTaskAcrossListCaches(queryClient, task.id, () => null);
        } else if (action === 'delete') {
          record = await enqueueTaskDelete(queueEngine, stagingStore, {
            ...buildTaskQueueTargetId(task.id),
            ifMatch: task.etag ?? null,
            displayLabel: `Delete "${task.title}"`,
          });
          if (!alreadyOptimisticallyDeleted) {
            patchTaskAcrossListCaches(queryClient, task.id, () => null);
            removeTaskAcrossPagedCaches(queryClient, 'archive', task.id);
          }
        }
        succeededTasks.push(task);
        if (record) {
          lastRecord = record;
          queuedRecords.push(record);
          recordsByTaskId[task.id] = record;
        }
      } catch (err) {
        firstError = err;
        for (let j = i; j < tasks.length; j += 1) {
          failedTasks.push(tasks[j]!);
        }
        break;
      }
    }

    if (succeededTasks.length > 0) {
      const succeededIds = succeededTasks.map((t) => t.id);
      if (action === 'archive') {
        await safeProjectTaskLocalLifecycle(tasksStore, {
          taskIds: succeededIds,
          action: 'archive',
        });
      } else if (action === 'delete') {
        await safeProjectTaskLocalLifecycle(tasksStore, {
          taskIds: succeededIds,
          action: 'trash',
        });
      }
    }

    if (failedTasks.length > 0) {
      if (action === 'delete' && alreadyOptimisticallyDeleted && removalSnapshot) {
        rollbackTargetedTaskRemoval(queryClient, removalSnapshot, failedTasks);
      }
      invalidateTasksQueries(queryClient, {
        includeTags: action === 'tag' || action === 'archive' || action === 'delete',
      });
      return {
        status: 'error',
        message:
          firstError instanceof Error ? firstError.message : 'Could not update selected tasks.',
      };
    }

    return {
      status: 'queued',
      record: lastRecord,
      records: queuedRecords,
      recordsByTaskId,
    };
  };

  if (isOffline) {
    return enqueueOffline(false);
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  if (action === 'archive' || action === 'delete') {
    await cancelTaskLifecycleQueries(queryClient, {
      cancelLists: true,
      cancelArchive: action === 'delete',
      detailKeys:
        action === 'delete' ? tasks.flatMap((t) => (t.ref ? [t.id, t.ref] : [t.id])) : undefined,
    });
  }

  const removalSnapshot =
    action === 'delete' ? captureTargetedTaskRemovalSnapshot(queryClient, tasks) : undefined;

  if (action === 'delete') {
    for (const id of taskIds) {
      patchTaskAcrossListCaches(queryClient, id, () => null);
      removeTaskAcrossPagedCaches(queryClient, 'archive', id);
    }
  }

  try {
    const res = requireData(
      await apiClient.POST('/api/v1/tasks/bulk', {
        params: {
          query: { timezone },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          task_ids: taskIds,
          action,
          ...(columnId !== undefined ? { column_id: columnId } : {}),
          ...(priority !== undefined ? { priority } : {}),
          ...(dueDate !== undefined ? { due_date: dueDate } : {}),
          ...(dueTime !== undefined ? { due_time: dueTime } : {}),
          ...(normalizedAdd.length > 0 ? { add_tags: normalizedAdd } : {}),
          ...(normalizedRemove.length > 0 ? { remove_tags: normalizedRemove } : {}),
        },
      }),
    );
    if (action === 'archive') {
      for (const id of taskIds) {
        patchTaskAcrossListCaches(queryClient, id, () => null);
      }
      await safeProjectTaskLocalLifecycle(tasksStore, {
        taskIds,
        action: 'archive',
      });
    } else if (action === 'delete') {
      await safeProjectTaskLocalLifecycle(tasksStore, {
        taskIds,
        action: 'trash',
      });
    }
    invalidateTasksQueries(queryClient, {
      includeTags: action === 'tag' || action === 'archive' || action === 'delete',
    });
    return { status: 'sent', data: res };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline(action === 'delete', removalSnapshot);
    }
    if (action === 'delete' && removalSnapshot) {
      rollbackTargetedTaskRemoval(queryClient, removalSnapshot, tasks);
    }
    invalidateTasksQueries(queryClient, {
      includeTags: action === 'tag' || action === 'archive' || action === 'delete',
    });
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not update selected tasks.',
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Per-device remembered List grouping & sorting store                        */
/* -------------------------------------------------------------------------- */

export const TASKS_LIST_PREFERENCES_FILENAME = 'outpost-tasks-list-prefs.json';

export interface TasksListPreferencesStore {
  readonly filePath: string;
  readonly scope: NormalizedStorageScope;
  read(): Promise<TaskListPreferences | null>;
  write(prefs: TaskListPreferences): Promise<void>;
  clear(): Promise<void>;
}

function parseTaskListPreferencesJson(raw: string): TaskListPreferences | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const groupBy = isTaskListGroupBy(rec.groupBy)
      ? rec.groupBy
      : DEFAULT_TASK_LIST_PREFERENCES.groupBy;
    const sortBy = isTaskListSortBy(rec.sortBy) ? rec.sortBy : DEFAULT_TASK_LIST_PREFERENCES.sortBy;
    return { groupBy, sortBy };
  } catch {
    return null;
  }
}

export function createTasksListPreferencesStore(
  layoutOrConfig:
    | Pick<StorageLayout, 'persistentScopeDir' | 'scope'>
    | { readonly roots: StorageRootPaths; readonly scope: StorageScope },
  textFiles: TextFileStore = createExpoTextFileStore(),
): TasksListPreferencesStore {
  const resolved =
    'persistentScopeDir' in layoutOrConfig
      ? layoutOrConfig
      : buildStorageLayout(layoutOrConfig.roots, layoutOrConfig.scope);
  const filePath = joinStoragePath(resolved.persistentScopeDir, TASKS_LIST_PREFERENCES_FILENAME);

  return {
    filePath,
    scope: resolved.scope,
    async read(): Promise<TaskListPreferences | null> {
      const raw = await textFiles.readText(filePath);
      if (raw === null) {
        return null;
      }
      return parseTaskListPreferencesJson(raw);
    },
    async write(prefs: TaskListPreferences): Promise<void> {
      const normalized: TaskListPreferences = {
        groupBy: isTaskListGroupBy(prefs.groupBy)
          ? prefs.groupBy
          : DEFAULT_TASK_LIST_PREFERENCES.groupBy,
        sortBy: isTaskListSortBy(prefs.sortBy)
          ? prefs.sortBy
          : DEFAULT_TASK_LIST_PREFERENCES.sortBy,
      };
      await textFiles.writeText(filePath, JSON.stringify(normalized));
    },
    async clear(): Promise<void> {
      await textFiles.deleteFile(filePath);
    },
  };
}

let currentListPrefs: TaskListPreferences = DEFAULT_TASK_LIST_PREFERENCES;
let boundListStore: TasksListPreferencesStore | null = null;
let listStoreGeneration = 0;
let listMutationSeq = 0;
let listWriteQueue: Promise<void> = Promise.resolve();
let defaultListTextFiles: TextFileStore | null = null;
const listPrefListeners = new Set<() => void>();

function getDefaultListTextFiles(): TextFileStore {
  if (!defaultListTextFiles) {
    defaultListTextFiles = createExpoTextFileStore();
  }
  return defaultListTextFiles;
}

export function setTasksListPreferencesTextFileStore(textFiles: TextFileStore | null): void {
  defaultListTextFiles = textFiles;
}

function notifyListPrefListeners(): void {
  for (const listener of [...listPrefListeners]) {
    if (listPrefListeners.has(listener)) {
      listener();
    }
  }
}

function enqueueListPrefsPersist(
  targetStore: TasksListPreferencesStore | null,
  snapshot: TaskListPreferences,
): void {
  if (!targetStore) {
    return;
  }
  const gen = listStoreGeneration;
  listWriteQueue = listWriteQueue.then(async () => {
    if (gen !== listStoreGeneration) {
      return;
    }
    try {
      await targetStore.write(snapshot);
    } catch {
      // Best-effort per-device persistence.
    }
  });
}

export function getTasksListPreferences(): TaskListPreferences {
  return currentListPrefs;
}

export function setTasksListPreferences(next: Partial<TaskListPreferences>): void {
  const nextGroupBy =
    next.groupBy !== undefined && isTaskListGroupBy(next.groupBy)
      ? next.groupBy
      : currentListPrefs.groupBy;
  const nextSortBy =
    next.sortBy !== undefined && isTaskListSortBy(next.sortBy)
      ? next.sortBy
      : currentListPrefs.sortBy;
  if (nextGroupBy === currentListPrefs.groupBy && nextSortBy === currentListPrefs.sortBy) {
    return;
  }
  listMutationSeq += 1;
  currentListPrefs = { groupBy: nextGroupBy, sortBy: nextSortBy };
  enqueueListPrefsPersist(boundListStore, currentListPrefs);
  notifyListPrefListeners();
}

export async function hydrateTasksListPreferences(
  store: TasksListPreferencesStore,
): Promise<TaskListPreferences> {
  const scopeChanged = boundListStore?.filePath !== store.filePath;
  boundListStore = store;
  if (scopeChanged) {
    listStoreGeneration += 1;
    listMutationSeq += 1;
    currentListPrefs = DEFAULT_TASK_LIST_PREFERENCES;
    notifyListPrefListeners();
  }

  const readGen = listStoreGeneration;
  const readSeq = listMutationSeq;
  let persisted: TaskListPreferences | null = null;
  try {
    persisted = await store.read();
  } catch {
    persisted = null;
  }
  if (readGen !== listStoreGeneration || readSeq !== listMutationSeq) {
    return currentListPrefs;
  }
  const next = persisted ?? DEFAULT_TASK_LIST_PREFERENCES;
  if (next.groupBy !== currentListPrefs.groupBy || next.sortBy !== currentListPrefs.sortBy) {
    currentListPrefs = next;
    notifyListPrefListeners();
  }
  return currentListPrefs;
}

export async function flushTasksListPreferencesWrites(): Promise<void> {
  await listWriteQueue;
}

export function resetTasksListPreferences(): void {
  listStoreGeneration += 1;
  listMutationSeq += 1;
  boundListStore = null;
  currentListPrefs = DEFAULT_TASK_LIST_PREFERENCES;
  notifyListPrefListeners();
}

function subscribeListPrefs(listener: () => void): () => void {
  listPrefListeners.add(listener);
  return () => {
    listPrefListeners.delete(listener);
  };
}

export function useTasksListPreferences(options?: {
  readonly store?: TasksListPreferencesStore | null;
}): {
  readonly prefs: TaskListPreferences;
  readonly setPrefs: (next: Partial<TaskListPreferences>) => void;
} {
  const activeWorkspace = useOptionalActiveWorkspace();
  const storageLayout = activeWorkspace?.storage?.layout ?? null;
  const explicitStore = options?.store;

  const autoStore = useMemo<TasksListPreferencesStore | null>(() => {
    if (explicitStore !== undefined) {
      return explicitStore;
    }
    if (!storageLayout) {
      return null;
    }
    return createTasksListPreferencesStore(storageLayout, getDefaultListTextFiles());
  }, [explicitStore, storageLayout]);

  useEffect(() => {
    if (!autoStore) {
      return;
    }
    void hydrateTasksListPreferences(autoStore);
  }, [autoStore]);

  const prefs = useSyncExternalStore(
    subscribeListPrefs,
    getTasksListPreferences,
    getTasksListPreferences,
  );

  return {
    prefs,
    setPrefs: setTasksListPreferences,
  };
}

/* -------------------------------------------------------------------------- */
/* Cross-App Linked Tasks & Add-to-Task Link Helpers (#1126)                  */
/* -------------------------------------------------------------------------- */

export {
  MAX_MULTI_LINKED_TARGET_IDS,
  appendTaskLink,
  doesMultiLinkedQueryContainTarget,
  executeAddToTaskLink,
  executeUndoAddToTaskLink,
  fetchLinkedTasks,
  fetchMultiLinkedTasks,
  normalizeTaskLinkInputs,
  partitionLinkedTasks,
  removeTaskLink,
  selectLinkedTargetIds,
  type AddToTaskLinkOutcome,
  type PartitionedLinkedTasks,
};

export type TaskSearchHitResource = components['schemas']['TaskSearchHit'];

export function useLinkedTasksQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly kind: TaskLinkKind;
    readonly targetId?: string | null;
    readonly targetIds?: readonly string[];
    readonly primaryTargetId?: string | null;
    readonly enabled?: boolean;
  },
): UseQueryResult<readonly TaskResource[], Error> {
  const uniqueTargetIds = useMemo(() => {
    const rawList =
      options.targetIds && options.targetIds.length > 0
        ? options.targetIds
        : options.targetId
          ? [options.targetId]
          : [];
    return selectLinkedTargetIds(rawList, options.primaryTargetId);
  }, [options.primaryTargetId, options.targetId, options.targetIds]);

  const isMulti = Boolean(options.targetIds && options.targetIds.length > 0);
  const multiKey = uniqueTargetIds.join(',');
  const queryKey = isMulti
    ? TASKS_QUERY_KEYS.linkedMulti(options.kind, multiKey)
    : TASKS_QUERY_KEYS.linked(options.kind, uniqueTargetIds[0] ?? '');

  return useQuery<readonly TaskResource[], Error>({
    queryKey,
    enabled: (options.enabled ?? true) && Boolean(apiClient) && uniqueTargetIds.length > 0,
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) => {
      if (!apiClient) {
        return [];
      }
      return isMulti
        ? fetchMultiLinkedTasks(
            apiClient,
            options.kind,
            uniqueTargetIds,
            signal,
            options.primaryTargetId,
          )
        : fetchLinkedTasks(apiClient, options.kind, uniqueTargetIds[0] ?? '', signal);
    },
  });
}

export async function searchTaskTargetsOnline(
  apiClient: OutpostApiClient,
  options: {
    readonly q: string;
    readonly timezone: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  },
): Promise<readonly TaskSearchHitResource[]> {
  const trimmed = options.q.trim();
  if (!trimmed) {
    return [];
  }
  const data = requireData(
    await apiClient.GET('/api/v1/tasks/search', {
      signal: options.signal,
      params: {
        query: {
          q: trimmed,
          timezone: options.timezone,
          limit: options.limit ?? 20,
        },
      },
    }),
  );
  return data.items ?? [];
}
