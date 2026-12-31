import type { OutpostApiClient } from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import type { AppTooOldDetails } from '../core/contracts';
import {
  DEFAULT_APP_PREFERENCES,
  type MobileAppStores,
  type SessionTeardownCallback,
} from '../core/runtime/app-stores';
import type { CacheStore } from '../storage/cache-db';
import { createDiskFullGuard, type DiskFullGuard } from '../storage/disk-full';
import {
  createMobileAppStores,
  type TasksBackgroundPrefetchResult,
  type TasksPrefetchBudget,
  type TasksPrefetchStepEvent,
  type TasksReminderPushWarmStatus,
  type WarmTaskReminderPushResult,
} from '../stores';
import { TASKS_QUERY_KEYS, type TasksPageResource } from '../tasks';
import type { SyncChangeItem } from './types';

export type { TasksBackgroundPrefetchResult, TasksPrefetchBudget };
export type PushTaskReminderPrefetchStatus = TasksReminderPushWarmStatus;
export type PushTaskReminderPrefetchResult = WarmTaskReminderPushResult;

const ME_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;

function resolveTimezoneHint(
  queryClient: QueryClient | undefined,
  explicitTimezone?: string | null,
): string | null | undefined {
  if (explicitTimezone && explicitTimezone.trim()) {
    return explicitTimezone;
  }
  return queryClient?.getQueryData<{ readonly calendar_timezone?: string | null }>(
    ME_PREFERENCES_QUERY_KEY,
  )?.calendar_timezone;
}

/**
 * Bridges incremental `stores.tasks` prefetch/push-warm step completions into
 * `QueryClient` and persists compact launch snapshots immediately after each
 * step so an OS background wake expiry never loses partial progress.
 */
function createTasksPrefetchStepBridge(
  queryClient: QueryClient | undefined,
  onPersistQueryKey: ((queryKey: QueryKey) => Promise<void>) | undefined,
): ((step: TasksPrefetchStepEvent) => Promise<void>) | undefined {
  if (!queryClient) {
    return undefined;
  }
  return async (step) => {
    switch (step.kind) {
      case 'task':
        queryClient.setQueryData(TASKS_QUERY_KEYS.detail(step.task.id), step.task);
        if (step.task.ref && step.task.ref !== step.task.id) {
          queryClient.setQueryData(TASKS_QUERY_KEYS.detail(step.task.ref), step.task);
        }
        if (step.resolvedTaskId !== step.task.id && step.resolvedTaskId !== step.task.ref) {
          queryClient.setQueryData(TASKS_QUERY_KEYS.detail(step.resolvedTaskId), step.task);
        }
        return;
      case 'stages': {
        const key = TASKS_QUERY_KEYS.stages(step.timezone);
        queryClient.setQueryData(key, step.stages);
        await onPersistQueryKey?.(key);
        return;
      }
      case 'counts': {
        const key = TASKS_QUERY_KEYS.counts(step.timezone);
        queryClient.setQueryData(key, step.counts);
        await onPersistQueryKey?.(key);
        return;
      }
      case 'tags':
        queryClient.setQueryData(TASKS_QUERY_KEYS.tags, step.tags);
        await onPersistQueryKey?.(TASKS_QUERY_KEYS.tags);
        return;
      case 'view': {
        const key = TASKS_QUERY_KEYS.list(step.view, step.timezone);
        queryClient.setQueryData(key, step.items);
        await onPersistQueryKey?.(key);
        return;
      }
      case 'archive': {
        const key = TASKS_QUERY_KEYS.paged('archive', step.timezone, step.limit);
        queryClient.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(key, {
          pages: [step.page],
          pageParams: [undefined],
        });
        await onPersistQueryKey?.(key);
        return;
      }
    }
  };
}

interface RunTasksBackgroundPrefetchBaseOptions {
  readonly queryClient?: QueryClient;
  readonly timezone?: string | null;
  readonly budget?: TasksPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isForeground?: () => boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export type RunTasksBackgroundPrefetchOptions =
  | (RunTasksBackgroundPrefetchBaseOptions & {
      readonly stores: Pick<MobileAppStores, 'tasks'>;
      readonly apiClient?: OutpostApiClient;
      readonly cacheStore?: CacheStore;
    })
  | (RunTasksBackgroundPrefetchBaseOptions & {
      /** Temporary legacy compat overload removed in #1702. */
      readonly stores?: undefined;
      readonly apiClient: OutpostApiClient;
      readonly cacheStore: CacheStore;
    });

export interface RunPushTaskReminderPrefetchOptions {
  readonly stores: Pick<MobileAppStores, 'tasks'>;
  readonly reference: string;
  readonly queryClient?: QueryClient;
  readonly timezone?: string | null;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isForeground?: () => boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

function invokeTasksPrefetch(
  stores: Pick<MobileAppStores, 'tasks'>,
  options: RunTasksBackgroundPrefetchBaseOptions,
): Promise<TasksBackgroundPrefetchResult> {
  return stores.tasks.prefetchBackground({
    timezone: resolveTimezoneHint(options.queryClient, options.timezone),
    budget: options.budget,
    signal: options.signal,
    now: options.now,
    diskFullGuard: options.diskFullGuard,
    isForeground: options.isForeground,
    onAppTooOld: options.onAppTooOld,
    onStep: createTasksPrefetchStepBridge(options.queryClient, options.onPersistQueryKey),
  });
}

/**
 * Thin snapshot-bridge adapter delegating Tasks background prefetch to
 * `stores.tasks.prefetchBackground` and persisting each completed step's
 * snapshot incrementally into `QueryClient` + `onPersistQueryKey`.
 */
export async function runTasksBackgroundPrefetch(
  options: RunTasksBackgroundPrefetchOptions,
): Promise<TasksBackgroundPrefetchResult> {
  if (options.stores) {
    return invokeTasksPrefetch(options.stores, options);
  }
  return withCompatTasksStores(options.cacheStore, options.apiClient, (stores) =>
    invokeTasksPrefetch(stores, options),
  );
}

/**
 * Thin snapshot-bridge adapter delegating Task reminder (`task_reminder`)
 * visible-push warming to `stores.tasks.warmReminderPush` and persisting each
 * completed step's snapshot incrementally into `QueryClient` + `onPersistQueryKey`.
 */
export function runPushTaskReminderPrefetch(
  options: RunPushTaskReminderPrefetchOptions,
): Promise<PushTaskReminderPrefetchResult> {
  return options.stores.tasks.warmReminderPush({
    reference: options.reference,
    timezone: resolveTimezoneHint(options.queryClient, options.timezone),
    signal: options.signal,
    now: options.now,
    diskFullGuard: options.diskFullGuard,
    isForeground: options.isForeground,
    onAppTooOld: options.onAppTooOld,
    onStep: createTasksPrefetchStepBridge(options.queryClient, options.onPersistQueryKey),
  });
}

// -----------------------------------------------------------------------------
// Temporary backward-compatible wrappers removed in #1702 once legacy Tasks
// test suites migrate directly onto `stores.tasks` / `stores.reconcileSyncChanges`.
// -----------------------------------------------------------------------------

async function withCompatTasksStores<T>(
  cacheStore: CacheStore,
  apiClient: OutpostApiClient | undefined,
  run: (stores: MobileAppStores) => Promise<T>,
): Promise<T> {
  const teardowns = new Set<SessionTeardownCallback>();
  const client = (apiClient ?? {}) as OutpostApiClient;
  const stores = createMobileAppStores({
    scope: { instanceUrl: '', familyId: '', userId: '' },
    storage: { cache: cacheStore },
    apiClient: client,
    backgroundApiClient: client,
    getCapabilities: () => [],
    httpTransport: {
      instanceUrl: '',
      getAccessToken: () => null,
      fetchImpl: globalThis.fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard: (guardOptions) => createDiskFullGuard(guardOptions),
    getPreferences: async () => DEFAULT_APP_PREFERENCES,
    registerSessionTeardown: (fn) => {
      teardowns.add(fn);
      return () => {
        teardowns.delete(fn);
      };
    },
  });
  try {
    return await run(stores);
  } finally {
    for (const fn of teardowns) {
      await Promise.resolve(fn()).catch(() => undefined);
    }
  }
}

/**
 * Temporary backward-compatible wrapper delegating Tasks sync-change
 * reconciliation to `stores.reconcileSyncChanges` (removed in #1702).
 */
export async function reconcileTasksCacheForSyncChanges(
  target: CacheStore | Pick<MobileAppStores, 'reconcileSyncChanges'>,
  changes: readonly SyncChangeItem[],
): Promise<void> {
  if ('reconcileSyncChanges' in target && typeof target.reconcileSyncChanges === 'function') {
    await target.reconcileSyncChanges(changes);
    return;
  }
  await withCompatTasksStores(target as CacheStore, undefined, async (stores) => {
    await stores.reconcileSyncChanges(changes);
  });
}
