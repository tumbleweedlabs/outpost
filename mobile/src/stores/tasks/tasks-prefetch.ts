import { isAPIError, type OutpostApiClient } from '@outpost/api-client';

import { getDeviceTimeZone, resolveTimeZone } from '../../calendar-primitives/timezone';
import type { AppTooOldDetails } from '../../core/contracts';
import { parseAppTooOld, parseAppTooOldResponse } from '../../core/http';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import { isDiskFullError, type DiskFullGuard } from '../../storage/disk-full';
import type {
  TaskColumnResource,
  TaskCountsResource,
  TaskResource,
  TasksPageResource,
  TasksStageMetaMap,
  TaskTagCountResource,
} from '../../tasks/types';
import {
  isValidPushReference,
  isValidTaskTargetId,
  resolveTaskPushTarget,
} from './tasks-push-target';
import {
  DEFAULT_PAGED_TASKS_LIMIT,
  fetchPagedTasksInStore,
  fetchTaskCountsInStore,
  fetchTaskInStore,
  fetchTaskStagesInStore,
  fetchTasksViewInStore,
  fetchTaskTagsInStore,
  isPlainRecord,
  type TasksActiveViewName,
  type TasksReadFetchDeps,
  type TasksStoreApiClientMode,
} from './tasks-read-fetch';

export type TasksPrefetchBudget = 'short' | 'full';

export type TasksBackgroundPrefetchStatus =
  | 'completed'
  | 'deferred_foreground'
  | 'unauthorized'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'stale_generation'
  | 'failed';

export type TasksReminderPushWarmStatus =
  | 'completed'
  | 'deferred_foreground'
  | 'not_found'
  | 'unauthorized'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'stale_generation'
  | 'failed';

/**
 * Incremental step payload emitted after each completed step of
 * `prefetchBackground` or `warmReminderPush` so thin caller adapters can update
 * in-memory caches and persist compact launch snapshots immediately (ensuring
 * OS background wake expiry never loses completed steps).
 */
export type TasksPrefetchStepEvent =
  | {
      readonly kind: 'task';
      readonly timezone: string;
      readonly resolvedTaskId: string;
      readonly task: TaskResource;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'stages';
      readonly timezone: string;
      readonly stages: readonly TaskColumnResource[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'counts';
      readonly timezone: string;
      readonly counts: TaskCountsResource;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'tags';
      readonly timezone: string;
      readonly tags: readonly TaskTagCountResource[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'view';
      readonly view: TasksActiveViewName;
      readonly timezone: string;
      readonly items: readonly TaskResource[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'archive';
      readonly timezone: string;
      readonly limit: number;
      readonly page: TasksPageResource;
      readonly latestSeq: string | null;
    };

export interface TasksPrefetchDeps extends TasksReadFetchDeps {
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
}

export interface TasksBackgroundPrefetchOptions {
  /** Explicit IANA timezone override; falls back to `getPreferences().calendar_timezone` then device timezone. */
  readonly timezone?: string | null;
  /** Accepted for `PrefetchPillarContext` runner parity (matching legacy `tasks-background-prefetch.ts`). */
  readonly budget?: TasksPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: string | (() => number | string);
  readonly diskFullGuard?: DiskFullGuard;
  /** API client lane override (defaults to `'background'`). */
  readonly client?: TasksStoreApiClientMode;
  readonly isForeground?: () => boolean;
  readonly shouldAbort?: () => boolean;
  readonly onStep?: (step: TasksPrefetchStepEvent) => void | Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export interface TasksBackgroundPrefetchResult {
  readonly status: TasksBackgroundPrefetchStatus;
  readonly timezone: string;
  readonly stagesCount: number;
  readonly todayCount: number;
  readonly upcomingCount: number;
  readonly allCount: number;
  readonly archiveCount: number;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly failedSteps: readonly string[];
}

export interface WarmTaskReminderPushOptions {
  readonly reference: string;
  /** Explicit IANA timezone override; falls back to `getPreferences().calendar_timezone` then device timezone. */
  readonly timezone?: string | null;
  readonly signal?: AbortSignal;
  readonly now?: string | (() => number | string);
  readonly diskFullGuard?: DiskFullGuard;
  /** API client lane override (defaults to `'background'`). */
  readonly client?: TasksStoreApiClientMode;
  readonly isForeground?: () => boolean;
  readonly shouldAbort?: () => boolean;
  readonly onStep?: (step: TasksPrefetchStepEvent) => void | Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export interface WarmTaskReminderPushResult {
  readonly status: TasksReminderPushWarmStatus;
  readonly timezone: string;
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

interface TasksPrefetchRunOptions {
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly client?: TasksStoreApiClientMode;
  readonly isForeground?: () => boolean;
  readonly shouldAbort?: () => boolean;
  readonly onStep?: (step: TasksPrefetchStepEvent) => void | Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

type FatalStepErrorOutcome = 'disk_full' | 'app_too_old' | 'unauthorized' | 'stopped' | null;

interface TasksPrefetchRunContext {
  readonly diskFullGuard: DiskFullGuard;
  readonly clientMode: TasksStoreApiClientMode;
  readonly signal: AbortSignal | undefined;
  readonly isForegroundActive: () => boolean;
  readonly isStaleGeneration: () => boolean;
  readonly isAborted: () => boolean;
  readonly shouldStop: () => boolean;
  /**
   * Conditions that invalidate a step even if its SQLite write just committed
   * (excludes `isAborted()` so an abort arriving right as a step commits never
   * discards that step's count or `onStep` snapshot before stopping).
   */
  readonly shouldDiscardPostCommitStep: () => boolean;
  readonly resolveBaseStatus: (failedStepsCount: number) => TasksBackgroundPrefetchStatus;
  readonly emitStep: (step: TasksPrefetchStepEvent) => Promise<boolean>;
  readonly classifyFatalError: (error: unknown) => FatalStepErrorOutcome;
  readonly cleanup: () => void;
}

function selectClient(deps: TasksPrefetchDeps, mode: TasksStoreApiClientMode): OutpostApiClient {
  return mode === 'background' ? deps.backgroundApiClient : deps.apiClient;
}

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

function linkAbortSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): { readonly signal: AbortSignal | undefined; readonly cleanup: () => void } {
  if (!a && !b) {
    return { signal: undefined, cleanup: () => undefined };
  }
  if (!a) {
    return { signal: b, cleanup: () => undefined };
  }
  if (!b || a === b) {
    return { signal: a, cleanup: () => undefined };
  }
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  if (a.aborted || b.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => undefined };
  }
  a.addEventListener('abort', onAbort, { once: true });
  b.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a.removeEventListener('abort', onAbort);
      b.removeEventListener('abort', onAbort);
    },
  };
}

function createTasksPrefetchRunContext(
  deps: TasksPrefetchDeps,
  options: TasksPrefetchRunOptions | undefined,
): TasksPrefetchRunContext {
  const diskFullGuard = options?.diskFullGuard ?? deps.core.createDiskFullGuard();
  const clientMode: TasksStoreApiClientMode = options?.client ?? 'background';
  const runGeneration = deps.core.queue.captureGeneration();
  const linked = linkAbortSignals(options?.signal, deps.core.teardownSignal);
  const signal = linked.signal;

  const isForegroundActive = (): boolean => Boolean(options?.isForeground?.());
  const isStaleGeneration = (): boolean => deps.core.cache.getRebuildGeneration() !== runGeneration;
  const isTeardownAborted = (): boolean => Boolean(deps.core.teardownSignal?.aborted);
  const isAborted = (): boolean => Boolean(signal?.aborted) || Boolean(options?.shouldAbort?.());
  const shouldDiscardPostCommitStep = (): boolean =>
    isForegroundActive() ||
    isStaleGeneration() ||
    diskFullGuard.isDiskFull() ||
    isTeardownAborted();
  const shouldStop = (): boolean => shouldDiscardPostCommitStep() || isAborted();

  const resolveBaseStatus = (failedStepsCount: number): TasksBackgroundPrefetchStatus =>
    isForegroundActive()
      ? 'deferred_foreground'
      : isStaleGeneration()
        ? 'stale_generation'
        : isAborted()
          ? 'aborted'
          : diskFullGuard.isDiskFull()
            ? 'disk_full'
            : failedStepsCount > 0
              ? 'failed'
              : 'completed';

  const emitStep = async (step: TasksPrefetchStepEvent): Promise<boolean> => {
    if (!options?.onStep || shouldDiscardPostCommitStep()) {
      return !shouldDiscardPostCommitStep();
    }
    const res = await diskFullGuard.run(async () => {
      await options.onStep?.(step);
    });
    return res.ok && !shouldDiscardPostCommitStep();
  };

  const classifyFatalError = (error: unknown): FatalStepErrorOutcome => {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return 'disk_full';
    }
    if (isAPIError(error) && error.status === 426) {
      options?.onAppTooOld?.(parseAppTooOld(error.problem));
      return 'app_too_old';
    }
    if (isAPIError(error) && error.status === 401) {
      return 'unauthorized';
    }
    if (shouldStop()) {
      return 'stopped';
    }
    return null;
  };

  return {
    diskFullGuard,
    clientMode,
    signal,
    isForegroundActive,
    isStaleGeneration,
    isAborted,
    shouldStop,
    shouldDiscardPostCommitStep,
    resolveBaseStatus,
    emitStep,
    classifyFatalError,
    cleanup: linked.cleanup,
  };
}

async function resolvePrefetchTimeZone(
  deps: TasksPrefetchDeps,
  explicitTimezone: string | null | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (explicitTimezone && explicitTimezone.trim()) {
    return resolveTimeZone(explicitTimezone);
  }
  if (deps.getPreferences && !signal?.aborted) {
    let onAbort: (() => void) | undefined;
    const abortPromise = signal
      ? new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;
    try {
      const prefsPromise = deps.getPreferences().catch(() => null);
      const prefs = abortPromise
        ? await Promise.race([prefsPromise, abortPromise])
        : await prefsPromise;
      if (prefs?.calendar_timezone && prefs.calendar_timezone.trim()) {
        return resolveTimeZone(prefs.calendar_timezone);
      }
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }
  return resolveTimeZone(getDeviceTimeZone());
}

async function extractAppTooOldFromResponse(
  response: Response,
  errorBody: unknown,
): Promise<AppTooOldDetails> {
  if (isPlainRecord(errorBody)) {
    const parsed = parseAppTooOld(errorBody);
    if (parsed.minMobileProtocolRevision !== undefined) {
      return parsed;
    }
  }
  return parseAppTooOldResponse(response);
}

/**
 * Prefetches `Stage`s, counts, `Tag`s, Today (`view=today`), Upcoming
 * (`view=upcoming`), All Tasks (`view=board`), and Archive page 1 (`view=archive`)
 * into `cache.db` using `backgroundApiClient` and a per-run `DiskFullGuard`.
 *
 * Emits `onStep` incrementally right after each step commits to SQLite so OS
 * background wake expiry never loses completed steps, and returns partial
 * progress counts on abort, foreground deferral, rebuild-generation change,
 * HTTP `426`/`401`, or disk-full errors.
 */
export async function prefetchTasksBackgroundInStore(
  deps: TasksPrefetchDeps,
  options?: TasksBackgroundPrefetchOptions,
): Promise<TasksBackgroundPrefetchResult> {
  const run = createTasksPrefetchRunContext(deps, options);

  let timezone = resolveTimeZone(
    options?.timezone && options.timezone.trim() ? options.timezone : getDeviceTimeZone(),
  );
  const failedSteps: string[] = [];
  let stagesCount = 0;
  let todayCount = 0;
  let upcomingCount = 0;
  let allCount = 0;
  let archiveCount = 0;

  const makeResult = (
    overrideStatus?: TasksBackgroundPrefetchStatus,
  ): TasksBackgroundPrefetchResult => {
    const status = overrideStatus ?? run.resolveBaseStatus(failedSteps.length);
    return {
      status,
      timezone,
      stagesCount,
      todayCount,
      upcomingCount,
      allCount,
      archiveCount,
      stoppedOnDiskFull: run.diskFullGuard.isDiskFull() || status === 'disk_full',
      aborted: run.isAborted(),
      failedSteps,
    };
  };

  const resultForFatal = (fatal: FatalStepErrorOutcome): TasksBackgroundPrefetchResult | null => {
    if (!fatal) {
      return null;
    }
    return fatal === 'stopped' ? makeResult() : makeResult(fatal);
  };

  try {
    if (run.shouldStop()) {
      return makeResult();
    }

    timezone = await resolvePrefetchTimeZone(deps, options?.timezone, run.signal);
    if (run.shouldStop()) {
      return makeResult();
    }

    // 1. Stages (`GET /api/v1/tasks/columns`)
    const stageMetaMap = new Map<
      string,
      { readonly name: string; readonly role?: string | null }
    >();
    try {
      const stagesRes = await fetchTaskStagesInStore(deps, {
        timezone,
        client: run.clientMode,
        signal: run.signal,
        diskFullGuard: run.diskFullGuard,
        now: resolveNowIso(options?.now),
      });
      if (run.shouldDiscardPostCommitStep()) {
        return makeResult();
      }
      if (!stagesRes.cacheCommitted) {
        if (run.shouldStop()) {
          return makeResult();
        }
        failedSteps.push('stages');
      } else {
        stagesCount = stagesRes.data.length;
        for (const stage of stagesRes.data) {
          stageMetaMap.set(stage.id, { name: stage.name, role: stage.role });
        }
        if (
          !(await run.emitStep({
            kind: 'stages',
            timezone,
            stages: stagesRes.data,
            latestSeq: stagesRes.latestSeq,
          })) ||
          run.shouldStop()
        ) {
          return makeResult();
        }
      }
    } catch (error) {
      const fatal = resultForFatal(run.classifyFatalError(error));
      if (fatal) {
        return fatal;
      }
      failedSteps.push('stages');
    }

    const stageMetaById: TasksStageMetaMap = stageMetaMap;

    // 2. Counts (`GET /api/v1/tasks/counts` — best-effort metadata alongside Stages)
    if (!run.shouldStop()) {
      try {
        const countsRes = await fetchTaskCountsInStore(deps, {
          timezone,
          client: run.clientMode,
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          now: resolveNowIso(options?.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          return makeResult();
        }
        if (!countsRes.cacheCommitted) {
          if (run.shouldStop()) {
            return makeResult();
          }
          // Best-effort counts metadata: skip emitting onStep when cache write failed.
        } else if (
          !(await run.emitStep({
            kind: 'counts',
            timezone,
            counts: countsRes.data,
            latestSeq: countsRes.latestSeq,
          })) ||
          run.shouldStop()
        ) {
          return makeResult();
        }
      } catch (error) {
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        // Best-effort counts metadata; core task lists still proceed.
      }
    }

    // 3. Tags (`GET /api/v1/tasks/tags` — best-effort metadata)
    if (!run.shouldStop()) {
      try {
        const tagsRes = await fetchTaskTagsInStore(deps, {
          client: run.clientMode,
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          now: resolveNowIso(options?.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          return makeResult();
        }
        if (!tagsRes.cacheCommitted) {
          if (run.shouldStop()) {
            return makeResult();
          }
          // Best-effort tags metadata: skip emitting onStep when cache write failed.
        } else if (
          !(await run.emitStep({
            kind: 'tags',
            timezone,
            tags: tagsRes.data,
            latestSeq: tagsRes.latestSeq,
          })) ||
          run.shouldStop()
        ) {
          return makeResult();
        }
      } catch (error) {
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        // Best-effort tags metadata.
      }
    }

    // 4. Today, Upcoming, and All Tasks (`view=board`)
    const views: readonly TasksActiveViewName[] = ['today', 'upcoming', 'all'];
    for (const view of views) {
      if (run.shouldStop()) {
        return makeResult();
      }
      try {
        const viewRes = await fetchTasksViewInStore(deps, {
          view,
          timezone,
          client: run.clientMode,
          signal: run.signal,
          stageMetaById,
          diskFullGuard: run.diskFullGuard,
          now: resolveNowIso(options?.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          return makeResult();
        }
        if (!viewRes.cacheCommitted) {
          if (run.shouldStop()) {
            return makeResult();
          }
          failedSteps.push(`view:${view}`);
        } else {
          if (view === 'today') {
            todayCount = viewRes.data.length;
          } else if (view === 'upcoming') {
            upcomingCount = viewRes.data.length;
          } else {
            allCount = viewRes.data.length;
          }
          if (
            !(await run.emitStep({
              kind: 'view',
              view,
              timezone,
              items: viewRes.data,
              latestSeq: viewRes.latestSeq,
            })) ||
            run.shouldStop()
          ) {
            return makeResult();
          }
        }
      } catch (error) {
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        failedSteps.push(`view:${view}`);
      }
    }

    // 5. Recently completed archived Tasks (`view=archive`, page 1 only)
    if (!run.shouldStop()) {
      try {
        const archiveRes = await fetchPagedTasksInStore(deps, {
          view: 'archive',
          timezone,
          limit: DEFAULT_PAGED_TASKS_LIMIT,
          client: run.clientMode,
          signal: run.signal,
          stageMetaById,
          diskFullGuard: run.diskFullGuard,
          now: resolveNowIso(options?.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          return makeResult();
        }
        if (!archiveRes.cacheCommitted) {
          if (run.shouldStop()) {
            return makeResult();
          }
          failedSteps.push('view:archive');
        } else {
          archiveCount = (archiveRes.data.items ?? []).length;
          if (
            !(await run.emitStep({
              kind: 'archive',
              timezone,
              limit: DEFAULT_PAGED_TASKS_LIMIT,
              page: archiveRes.data,
              latestSeq: archiveRes.latestSeq,
            })) ||
            run.shouldStop()
          ) {
            return makeResult();
          }
        }
      } catch (error) {
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        failedSteps.push('view:archive');
      }
    }

    return makeResult();
  } finally {
    run.cleanup();
  }
}

/**
 * Visible-push Task reminder (`task_reminder`) cache warmer:
 * 1. Resolves the opaque push `reference` via `GET /api/v1/push/notifications/{id}?type=task_reminder`
 *    and parses the Task target via `tasks-push-target.ts`.
 * 2. Warms the exact reminded Task detail FIRST so an immediate tap or OS wake
 *    expiry already finds the Task hot in `cache.db` (emitting `onStep`).
 * 3. Warms `Stage`s, counts, Today, and Upcoming (emitting `onStep` after each step).
 *
 * Returns `'not_found'` cleanly on `404`/`410` push references (after warming
 * views) while preserving `426 app_too_old`, `401`, foreground deferral, abort,
 * rebuild-generation safety, and disk-full containment.
 */
export async function warmTaskReminderPushInStore(
  deps: TasksPrefetchDeps,
  options: WarmTaskReminderPushOptions,
): Promise<WarmTaskReminderPushResult> {
  const reference = options.reference.trim();
  const run = createTasksPrefetchRunContext(deps, options);

  let timezone = resolveTimeZone(
    options.timezone && options.timezone.trim() ? options.timezone : getDeviceTimeZone(),
  );
  const failedSteps: string[] = [];
  let resolvedTaskId: string | null = null;
  let notificationResolved = false;
  let referenceNotFound = false;
  let taskCached = false;
  let stagesCount = 0;
  let todayCount = 0;
  let upcomingCount = 0;

  const makeResult = (overrideStatus?: TasksReminderPushWarmStatus): WarmTaskReminderPushResult => {
    const status: TasksReminderPushWarmStatus =
      overrideStatus ?? run.resolveBaseStatus(failedSteps.length);
    return {
      status,
      timezone,
      reference,
      resolvedTaskId,
      notificationResolved,
      taskCached,
      stagesCount,
      todayCount,
      upcomingCount,
      stoppedOnDiskFull: run.diskFullGuard.isDiskFull() || status === 'disk_full',
      aborted: run.isAborted(),
      failedSteps,
    };
  };

  const resultForFatal = (fatal: FatalStepErrorOutcome): WarmTaskReminderPushResult | null => {
    if (!fatal) {
      return null;
    }
    return fatal === 'stopped' ? makeResult() : makeResult(fatal);
  };

  try {
    if (!isValidPushReference(reference)) {
      return makeResult('not_found');
    }
    if (run.shouldStop()) {
      return makeResult();
    }

    timezone = await resolvePrefetchTimeZone(deps, options.timezone, run.signal);
    if (run.shouldStop()) {
      return makeResult();
    }

    // 1. Resolve opaque push reference (`GET /api/v1/push/notifications/{id}?type=task_reminder`)
    const apiClient = selectClient(deps, run.clientMode);
    try {
      const refRes = await apiClient.GET('/api/v1/push/notifications/{id}', {
        params: {
          path: { id: reference },
          query: { type: 'task_reminder' },
        },
        signal: run.signal,
      });
      if (run.shouldStop()) {
        return makeResult();
      }
      if (refRes.response.status === 426) {
        const details = await extractAppTooOldFromResponse(refRes.response, refRes.error);
        options.onAppTooOld?.(details);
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
        const resolvedTarget = resolveTaskPushTarget({
          url: detail.url,
          target_kind: detail.target_kind,
          target_id: detail.target_id,
          event_type: detail.event_type ?? detail.type ?? 'task_reminder',
        });
        if (resolvedTarget) {
          resolvedTaskId = resolvedTarget.id;
        } else if (typeof detail.id === 'string' && isValidTaskTargetId(detail.id.trim())) {
          resolvedTaskId = detail.id.trim();
        }
      }
    } catch {
      if (run.shouldStop()) {
        return makeResult();
      }
      failedSteps.push('push:reference');
      return makeResult('failed');
    }

    if (run.shouldStop()) {
      return makeResult();
    }

    // 2. Warm the exact reminded Task detail FIRST so an immediate tap or OS
    //    wake expiry already finds the reminded Task hot in cache.db.
    if (!referenceNotFound && !notificationResolved && resolvedTaskId && !run.shouldStop()) {
      try {
        const taskRes = await fetchTaskInStore(deps, {
          idOrRef: resolvedTaskId,
          timezone,
          client: run.clientMode,
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          now: resolveNowIso(options.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          return makeResult();
        }
        if (!taskRes.cacheCommitted) {
          if (run.shouldStop()) {
            return makeResult();
          }
          failedSteps.push(`tasks:detail:${resolvedTaskId}`);
        } else {
          taskCached = true;
          if (
            !(await run.emitStep({
              kind: 'task',
              timezone,
              resolvedTaskId,
              task: taskRes.data,
              latestSeq: taskRes.latestSeq,
            })) ||
            run.shouldStop()
          ) {
            return makeResult();
          }
        }
      } catch (error) {
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        if (!(isAPIError(error) && error.status === 404)) {
          failedSteps.push(`tasks:detail:${resolvedTaskId}`);
        }
      }
    }

    if (run.shouldStop()) {
      return makeResult();
    }

    // 3. Warm Stages, counts, Today, and Upcoming into cache.db.
    const stageMetaMap = new Map<
      string,
      { readonly name: string; readonly role?: string | null }
    >();
    try {
      const stagesRes = await fetchTaskStagesInStore(deps, {
        timezone,
        client: run.clientMode,
        signal: run.signal,
        diskFullGuard: run.diskFullGuard,
        now: resolveNowIso(options.now),
      });
      if (run.shouldDiscardPostCommitStep()) {
        return makeResult();
      }
      if (!stagesRes.cacheCommitted) {
        if (run.shouldStop()) {
          return makeResult();
        }
        failedSteps.push('stages');
      } else {
        stagesCount = stagesRes.data.length;
        for (const stage of stagesRes.data) {
          stageMetaMap.set(stage.id, { name: stage.name, role: stage.role });
        }
        if (
          !(await run.emitStep({
            kind: 'stages',
            timezone,
            stages: stagesRes.data,
            latestSeq: stagesRes.latestSeq,
          })) ||
          run.shouldStop()
        ) {
          return makeResult();
        }
      }
    } catch (error) {
      const fatal = resultForFatal(run.classifyFatalError(error));
      if (fatal) {
        return fatal;
      }
      failedSteps.push('stages');
    }

    const stageMetaById: TasksStageMetaMap = stageMetaMap;

    if (!run.shouldStop()) {
      try {
        const countsRes = await fetchTaskCountsInStore(deps, {
          timezone,
          client: run.clientMode,
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          now: resolveNowIso(options.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          return makeResult();
        }
        if (!countsRes.cacheCommitted) {
          if (run.shouldStop()) {
            return makeResult();
          }
          // Best-effort counts metadata: skip emitting onStep when cache write failed.
        } else if (
          !(await run.emitStep({
            kind: 'counts',
            timezone,
            counts: countsRes.data,
            latestSeq: countsRes.latestSeq,
          })) ||
          run.shouldStop()
        ) {
          return makeResult();
        }
      } catch (error) {
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        // Best-effort counts metadata.
      }
    }

    for (const view of ['today', 'upcoming'] as const) {
      if (run.shouldStop()) {
        return makeResult();
      }
      try {
        const viewRes = await fetchTasksViewInStore(deps, {
          view,
          timezone,
          client: run.clientMode,
          signal: run.signal,
          stageMetaById,
          diskFullGuard: run.diskFullGuard,
          now: resolveNowIso(options.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          return makeResult();
        }
        if (!viewRes.cacheCommitted) {
          if (run.shouldStop()) {
            return makeResult();
          }
          failedSteps.push(`view:${view}`);
        } else {
          if (view === 'today') {
            todayCount = viewRes.data.length;
          } else {
            upcomingCount = viewRes.data.length;
          }
          if (
            !(await run.emitStep({
              kind: 'view',
              view,
              timezone,
              items: viewRes.data,
              latestSeq: viewRes.latestSeq,
            })) ||
            run.shouldStop()
          ) {
            return makeResult();
          }
        }
      } catch (error) {
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        failedSteps.push(`view:${view}`);
      }
    }

    if (run.shouldStop()) {
      return makeResult();
    }
    if (referenceNotFound) {
      return makeResult('not_found');
    }

    return makeResult();
  } finally {
    run.cleanup();
  }
}
