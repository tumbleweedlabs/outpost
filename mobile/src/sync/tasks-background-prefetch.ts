import { isAPIError, type OutpostApiClient } from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import { getDeviceTimeZone, resolveTimeZone } from '../calendar-primitives/timezone';
import type { AppTooOldDetails } from '../core/contracts';
import { parseAppTooOldResponse } from '../core/http';
import { resolvePushTargetFields } from '../navigation/link-router';
import {
  DEFAULT_PAGED_TASKS_LIMIT,
  fetchPagedTasksPage,
  fetchTaskCounts,
  fetchTaskDetail,
  fetchTaskStages,
  fetchTaskTags,
  fetchTasksForView,
  readCachedTaskStagesFromDb,
  writeCachedTaskStagesToDb,
  type TasksStageMetaMap,
} from '../screens/tasks/tasks-cache';
import { TASKS_QUERY_KEYS } from '../screens/tasks/query-keys';
import type { TaskColumnResource, TasksPageResource } from '../screens/tasks/types';
import {
  createDiskFullGuard,
  deleteCachedTaskItems,
  isDiskFullError,
  type DiskFullGuard,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';
import type { SyncChangeItem } from './types';

const ME_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;

export type TasksPrefetchBudget = 'short' | 'full';

export function resolveTasksPrefetchTimezone(
  queryClient: QueryClient | undefined,
  explicitTimezone?: string | null,
): string {
  if (explicitTimezone && explicitTimezone.trim()) {
    return resolveTimeZone(explicitTimezone);
  }
  const prefs = queryClient?.getQueryData<{ readonly calendar_timezone?: string | null }>(
    ME_PREFERENCES_QUERY_KEY,
  );
  return resolveTimeZone(prefs?.calendar_timezone ?? getDeviceTimeZone());
}

export interface RunTasksBackgroundPrefetchOptions {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly timezone?: string | null;
  readonly budget?: TasksPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

export interface TasksBackgroundPrefetchResult {
  readonly timezone: string;
  readonly stagesCount: number;
  readonly todayCount: number;
  readonly upcomingCount: number;
  readonly allCount: number;
  readonly archiveCount: number;
  readonly stoppedOnDiskFull: boolean;
  readonly failedSteps: readonly string[];
}

/**
 * Prefetches `Stage`s, counts, tags, Today (`view=today`), Upcoming (`view=upcoming`),
 * All Tasks (`view=board`), and recently completed archived Tasks (`view=archive` page 1)
 * into `cache.db` (`tasks_cached_items`, `tasks_cached_view_order`, compact metadata in
 * `cache_values`, and FTS5) and `QueryClient`, even when the Tasks tab has never been
 * visited (#1326 / #1404). Stops cleanly on disk-full errors.
 */
export async function runTasksBackgroundPrefetch(
  options: RunTasksBackgroundPrefetchOptions,
): Promise<TasksBackgroundPrefetchResult> {
  const { apiClient, cacheStore, queryClient, signal, onPersistQueryKey } = options;
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const timezone = resolveTasksPrefetchTimezone(queryClient, options.timezone);

  const failedSteps: string[] = [];
  let stagesCount = 0;
  let todayCount = 0;
  let upcomingCount = 0;
  let allCount = 0;
  let archiveCount = 0;

  const makeResult = (stoppedOnDiskFull: boolean): TasksBackgroundPrefetchResult => ({
    timezone,
    stagesCount,
    todayCount,
    upcomingCount,
    allCount,
    archiveCount,
    stoppedOnDiskFull,
    failedSteps,
  });

  if (signal?.aborted || diskFullGuard.isDiskFull()) {
    return makeResult(diskFullGuard.isDiskFull());
  }

  const persistIfRequested = async (queryKey: QueryKey): Promise<boolean> => {
    if (!onPersistQueryKey || !queryClient || signal?.aborted) {
      return true;
    }
    const res = await diskFullGuard.run(() => onPersistQueryKey(queryKey));
    return res.ok;
  };

  // 1. Stages (`GET /api/v1/tasks/columns`)
  const stageMetaMap = new Map<string, { readonly name: string; readonly role?: string | null }>();
  let stages: readonly TaskColumnResource[] = [];
  try {
    stages = await fetchTaskStages(apiClient, {
      timezone,
      signal,
      cacheStore,
      diskFullGuard,
    });
    if (diskFullGuard.isDiskFull()) {
      return makeResult(true);
    }
    stagesCount = stages.length;
    for (const stage of stages) {
      stageMetaMap.set(stage.id, { name: stage.name, role: stage.role });
    }
    if (queryClient && !signal?.aborted) {
      const stagesKey = TASKS_QUERY_KEYS.stages(timezone);
      queryClient.setQueryData(stagesKey, stages);
      if (!(await persistIfRequested(stagesKey))) {
        return makeResult(true);
      }
    }
  } catch (error) {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return makeResult(true);
    }
    if (!signal?.aborted) {
      failedSteps.push('stages');
    }
  }

  const stageMetaById: TasksStageMetaMap = stageMetaMap;

  // 2. Counts & Tags (best-effort metadata alongside Stages)
  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const counts = await fetchTaskCounts(apiClient, {
        timezone,
        signal,
        cacheStore,
        diskFullGuard,
      });
      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (queryClient && !signal?.aborted) {
        const countsKey = TASKS_QUERY_KEYS.counts(timezone);
        queryClient.setQueryData(countsKey, counts);
        if (!(await persistIfRequested(countsKey))) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      // Best-effort counts metadata; core task lists still proceed.
    }
  }

  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const tags = await fetchTaskTags(apiClient, { signal, cacheStore, diskFullGuard });
      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (queryClient && !signal?.aborted) {
        queryClient.setQueryData(TASKS_QUERY_KEYS.tags, tags);
        if (!(await persistIfRequested(TASKS_QUERY_KEYS.tags))) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      // Best-effort tags metadata.
    }
  }

  // 3. Today, Upcoming, and All Tasks (`view=board`)
  const views = ['today', 'upcoming', 'all'] as const;
  for (const view of views) {
    if (signal?.aborted || diskFullGuard.isDiskFull()) {
      break;
    }
    try {
      const items = await fetchTasksForView(apiClient, {
        view,
        timezone,
        signal,
        cacheStore,
        stageMetaById,
        diskFullGuard,
      });
      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (view === 'today') {
        todayCount = items.length;
      } else if (view === 'upcoming') {
        upcomingCount = items.length;
      } else {
        allCount = items.length;
      }
      if (queryClient && !signal?.aborted) {
        const listKey = TASKS_QUERY_KEYS.list(view, timezone);
        queryClient.setQueryData(listKey, items);
        if (!(await persistIfRequested(listKey))) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!signal?.aborted) {
        failedSteps.push(`view:${view}`);
      }
    }
  }

  // 4. Recently completed archived Tasks (`view=archive`, page 1 only)
  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const page1 = await fetchPagedTasksPage(apiClient, {
        view: 'archive',
        timezone,
        limit: DEFAULT_PAGED_TASKS_LIMIT,
        signal,
        cacheStore,
        stageMetaById,
        diskFullGuard,
      });
      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      archiveCount = (page1.items ?? []).length;
      if (queryClient && !signal?.aborted) {
        const archiveKey = TASKS_QUERY_KEYS.paged('archive', timezone, DEFAULT_PAGED_TASKS_LIMIT);
        queryClient.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(archiveKey, {
          pages: [page1],
          pageParams: [undefined],
        });
        if (!(await persistIfRequested(archiveKey))) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!signal?.aborted) {
        failedSteps.push('view:archive');
      }
    }
  }

  return makeResult(diskFullGuard.isDiskFull());
}

/**
 * Reconciles `tasks` delete tombstones from `/api/v1/sync/changes` or SSE
 * `item.changed` against `tasks_cached_items`, `tasks_cached_view_order`, and
 * cached Stages in `cache_values` (#1404). Stops cleanly on disk-full errors
 * without throwing.
 */
export async function reconcileTasksCacheForSyncChanges(
  cacheStore: CacheStore,
  changes: readonly SyncChangeItem[],
): Promise<void> {
  const deletedTaskIds = new Set<string>();
  const deletedStageIds = new Set<string>();

  for (const change of changes) {
    if (change.pillar.trim().toLowerCase() !== 'tasks') {
      continue;
    }
    if (change.op.trim().toLowerCase() !== 'delete') {
      continue;
    }
    const id = change.resource_id.trim();
    if (!id) {
      continue;
    }
    const resourceType = change.resource_type.trim().toLowerCase();
    if (resourceType === 'task') {
      deletedTaskIds.add(id);
    } else if (
      resourceType === 'task_column' ||
      resourceType === 'column' ||
      resourceType === 'stage'
    ) {
      deletedStageIds.add(id);
    }
  }

  if (deletedTaskIds.size > 0 && typeof cacheStore.withTransaction === 'function') {
    await deleteCachedTaskItems(cacheStore, [...deletedTaskIds], {
      diskFullGuard: createDiskFullGuard(),
    }).catch(() => undefined);
  }

  if (
    deletedStageIds.size > 0 &&
    typeof cacheStore.getValue === 'function' &&
    typeof cacheStore.setValue === 'function'
  ) {
    const existingStages = await readCachedTaskStagesFromDb(cacheStore).catch(() => []);
    const filteredStages = existingStages.filter((stage) => !deletedStageIds.has(stage.id));
    if (filteredStages.length !== existingStages.length) {
      await writeCachedTaskStagesToDb(cacheStore, '', filteredStages).catch(() => undefined);
    }
  }
}

export type PushTaskReminderPrefetchStatus =
  | 'completed'
  | 'deferred_foreground'
  | 'not_found'
  | 'unauthorized'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'failed';

export interface RunPushTaskReminderPrefetchOptions {
  readonly reference: string;
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly timezone?: string | null;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isForeground?: () => boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export interface PushTaskReminderPrefetchResult {
  readonly status: PushTaskReminderPrefetchStatus;
  readonly reference: string;
  readonly resolvedTaskId: string | null;
  readonly notificationResolved: boolean;
  readonly taskCached: boolean;
  readonly stagesCount: number;
  readonly todayCount: number;
  readonly upcomingCount: number;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly failedSteps: readonly string[];
}

/**
 * Lightweight background Task reminder (`task_reminder`) visible-push piggyback
 * warm (#1407, ADR-0026, ADR-0040):
 * 1. Resolves the opaque push `reference` via `GET /api/v1/push/notifications/{reference}?type=task_reminder`.
 * 2. Warms Tasks `Stages`, counts, `Today`, and `Upcoming` into `cache.db`
 *    (`tasks_cached_items`, `tasks_cached_view_order`, `cache_values`, FTS5) and `QueryClient`.
 * 3. Fetches the referenced Task detail into `tasks_cached_items` and `QueryClient`
 *    so tapping the reminder opens immediately from SQLite on frame 1.
 */
export async function runPushTaskReminderPrefetch(
  options: RunPushTaskReminderPrefetchOptions,
): Promise<PushTaskReminderPrefetchResult> {
  const {
    apiClient,
    cacheStore,
    queryClient,
    signal,
    isForeground,
    onPersistQueryKey,
    onAppTooOld,
  } = options;
  const reference = options.reference.trim();
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const timezone = resolveTasksPrefetchTimezone(queryClient, options.timezone);
  const failedSteps: string[] = [];

  let resolvedTaskId: string | null = null;
  let notificationResolved = false;
  let referenceNotFound = false;
  let taskCached = false;
  let stagesCount = 0;
  let todayCount = 0;
  let upcomingCount = 0;

  const isForegroundActive = (): boolean => Boolean(isForeground?.());
  const shouldStop = (): boolean =>
    Boolean(signal?.aborted) || diskFullGuard.isDiskFull() || isForegroundActive();

  const makeResult = (
    overrideStatus?: PushTaskReminderPrefetchStatus,
  ): PushTaskReminderPrefetchResult => {
    const status: PushTaskReminderPrefetchStatus =
      overrideStatus ??
      (isForegroundActive()
        ? 'deferred_foreground'
        : signal?.aborted
          ? 'aborted'
          : diskFullGuard.isDiskFull()
            ? 'disk_full'
            : failedSteps.length > 0
              ? 'failed'
              : 'completed');
    return {
      status,
      reference,
      resolvedTaskId,
      notificationResolved,
      taskCached,
      stagesCount,
      todayCount,
      upcomingCount,
      stoppedOnDiskFull: diskFullGuard.isDiskFull(),
      aborted: Boolean(signal?.aborted),
      failedSteps,
    };
  };

  if (!reference || /[\s\r\n#?/]/.test(reference)) {
    return makeResult('not_found');
  }
  if (shouldStop()) {
    return makeResult();
  }

  const persistIfRequested = async (queryKey: QueryKey): Promise<boolean> => {
    if (!onPersistQueryKey || !queryClient || shouldStop()) {
      return true;
    }
    const res = await diskFullGuard.run(() => onPersistQueryKey(queryKey));
    return res.ok;
  };

  // 1. Resolve opaque push reference to identify the reminded Task.
  try {
    const refRes = await apiClient.GET('/api/v1/push/notifications/{id}', {
      params: {
        path: { id: reference },
        query: { type: 'task_reminder' },
      },
      signal,
    });
    if (shouldStop()) {
      return makeResult();
    }
    if (refRes.response.status === 426) {
      const details = await parseAppTooOldResponse(refRes.response);
      onAppTooOld?.(details);
      return makeResult('app_too_old');
    }
    if (refRes.response.status === 401) {
      return makeResult('unauthorized');
    }
    if (refRes.response.status === 404 || refRes.response.status === 410) {
      referenceNotFound = true;
    } else if (!refRes.response.ok || !refRes.data) {
      failedSteps.push('push:reference');
      return makeResult('failed');
    } else {
      const detail = refRes.data;
      notificationResolved = Boolean(detail.resolved);
      const resolvedTarget = resolvePushTargetFields({
        url: detail.url,
        target_kind: detail.target_kind,
        target_id: detail.target_id,
        event_type: detail.event_type ?? detail.type ?? 'task_reminder',
      });
      if (resolvedTarget?.kind === 'task') {
        resolvedTaskId = resolvedTarget.id;
      } else if (typeof detail.id === 'string' && detail.id.trim()) {
        resolvedTaskId = detail.id.trim();
      }
    }
  } catch {
    if (shouldStop()) {
      return makeResult();
    }
    failedSteps.push('push:reference');
    return makeResult('failed');
  }

  if (shouldStop()) {
    return makeResult();
  }

  // 2. Warm the exact referenced Task detail FIRST so an immediate tap or OS
  //    wake expiry already finds the reminded Task hot in cache.db + QueryClient.
  if (!referenceNotFound && !notificationResolved && resolvedTaskId && !shouldStop()) {
    try {
      const task = await fetchTaskDetail(apiClient, {
        idOrRef: resolvedTaskId,
        timezone,
        signal,
        cacheStore,
        diskFullGuard,
      });
      if (diskFullGuard.isDiskFull() || shouldStop()) {
        return makeResult();
      }
      taskCached = true;
      if (queryClient) {
        queryClient.setQueryData(TASKS_QUERY_KEYS.detail(task.id), task);
        if (task.ref && task.ref !== task.id) {
          queryClient.setQueryData(TASKS_QUERY_KEYS.detail(task.ref), task);
        }
        if (resolvedTaskId !== task.id && resolvedTaskId !== task.ref) {
          queryClient.setQueryData(TASKS_QUERY_KEYS.detail(resolvedTaskId), task);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult('disk_full');
      }
      if (!shouldStop() && !(isAPIError(error) && error.status === 404)) {
        failedSteps.push(`tasks:detail:${resolvedTaskId}`);
      }
    }
  }

  if (shouldStop()) {
    return makeResult();
  }

  // 3. Warm Stages, counts, Today, and Upcoming into cache.db + QueryClient.
  const stageMetaMap = new Map<string, { readonly name: string; readonly role?: string | null }>();
  try {
    const stages = await fetchTaskStages(apiClient, {
      timezone,
      signal,
      cacheStore,
      diskFullGuard,
    });
    if (shouldStop()) {
      return makeResult();
    }
    stagesCount = stages.length;
    for (const stage of stages) {
      stageMetaMap.set(stage.id, { name: stage.name, role: stage.role });
    }
    if (queryClient) {
      const stagesKey = TASKS_QUERY_KEYS.stages(timezone);
      queryClient.setQueryData(stagesKey, stages);
      if (!(await persistIfRequested(stagesKey))) {
        return makeResult();
      }
    }
  } catch (error) {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return makeResult('disk_full');
    }
    if (!shouldStop()) {
      failedSteps.push('stages');
    }
  }

  const stageMetaById: TasksStageMetaMap = stageMetaMap;

  if (!shouldStop()) {
    try {
      const counts = await fetchTaskCounts(apiClient, {
        timezone,
        signal,
        cacheStore,
        diskFullGuard,
      });
      if (!shouldStop() && queryClient) {
        const countsKey = TASKS_QUERY_KEYS.counts(timezone);
        queryClient.setQueryData(countsKey, counts);
        if (!(await persistIfRequested(countsKey))) {
          return makeResult();
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult('disk_full');
      }
      // Best-effort counts metadata.
    }
  }

  for (const view of ['today', 'upcoming'] as const) {
    if (shouldStop()) {
      return makeResult();
    }
    try {
      const items = await fetchTasksForView(apiClient, {
        view,
        timezone,
        signal,
        cacheStore,
        stageMetaById,
        diskFullGuard,
      });
      if (shouldStop()) {
        return makeResult();
      }
      if (view === 'today') {
        todayCount = items.length;
      } else {
        upcomingCount = items.length;
      }
      if (queryClient) {
        const listKey = TASKS_QUERY_KEYS.list(view, timezone);
        queryClient.setQueryData(listKey, items);
        if (!(await persistIfRequested(listKey))) {
          return makeResult();
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult('disk_full');
      }
      if (!shouldStop()) {
        failedSteps.push(`view:${view}`);
      }
    }
  }

  if (shouldStop()) {
    return makeResult();
  }
  if (referenceNotFound) {
    return makeResult('not_found');
  }

  return makeResult();
}
