import { hashKey, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { getQuerySeq, parseLatestSeq, recordQuerySeqValue } from '../api/query-seq';
import { requireData } from '../api/result';
import { getActiveUserCacheStore } from './active-store';
import { createCalendarWarmupTasks } from './prefetch-calendar';
import { createContactsWarmupTasks } from './prefetch-contacts';
import { createDriveWarmupTasks } from './prefetch-drive';
import { createMailWarmupTasks } from './prefetch-mail';
import { createNotesWarmupTasks } from './prefetch-notes';
import { createTasksWarmupTasks } from './prefetch-tasks';
import type { CacheApp, UserCacheStore } from './types';
import {
  CORE_WARMUP_APPS,
  isAbortError,
  isConstrainedNetwork,
  MAX_WARMUP_CONCURRENCY,
  registerWarmupRequestGate,
  throwIfAborted,
  type CapabilitiesData,
  type CommitQueryOptions,
  type ConnectionNavigatorLike,
  type CoreWarmupApp,
  type IdleWindowLike,
  type PreferencesData,
  type VisibilityDocumentLike,
  type WarmupDispatcherLike,
  type WarmupTask,
  type WarmupTaskContext,
} from './warmup-types';

export {
  CORE_WARMUP_APPS,
  isConstrainedNetwork,
  MAX_WARMUP_CONCURRENCY,
  type CapabilitiesData,
  type CommitQueryOptions,
  type ConnectionNavigatorLike,
  type CoreWarmupApp,
  type IdleWindowLike,
  type PreferencesData,
  type VisibilityDocumentLike,
  type WarmupCachePatchNotice,
  type WarmupDispatcherLike,
  type WarmupTask,
  type WarmupTaskContext,
} from './warmup-types';

const IDLE_CALLBACK_TIMEOUT_MS = 1500;
const IDLE_FALLBACK_DELAY_MS = 16;
const MAX_TRANSIENT_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 1000;

export interface WarmupSchedulerOptions {
  readonly userID: string;
  readonly queryClient: QueryClient;
  readonly activeApp: CoreWarmupApp | null;
  readonly dispatcher?: WarmupDispatcherLike | null;
  readonly getStore?: () => UserCacheStore | null;
  readonly getCapabilities?: () => CapabilitiesData | undefined;
  readonly getPreferences?: () => PreferencesData | undefined;
  readonly isLeader?: () => boolean;
  readonly subscribeRole?: (listener: () => void) => () => void;
  readonly navigator?: ConnectionNavigatorLike;
  readonly window?: IdleWindowLike;
  readonly document?: VisibilityDocumentLike;
  readonly maxConcurrency?: number;
  readonly idleTimeoutMs?: number;
  readonly now?: () => Date;
  /** Override initial tasks (primarily for deterministic unit testing). */
  readonly initialTasks?: readonly WarmupTask[];
  /**
   * Injectable task factory (used by `session/runtime` / `SyncTransportPort` so
   * isolated multi-host tests never leak HTTP calls through the production
   * `apiClient` singleton).
   */
  readonly createTasks?: (options: {
    readonly userID: string;
    readonly queryClient: QueryClient;
  }) => readonly WarmupTask[];
  /**
   * Optional boot-metadata fetchers used when capabilities/preferences are not
   * yet cached in `queryClient`. Defaults to `apiClient` GETs only when neither
   * `initialTasks` nor `createTasks` is supplied so isolated multi-host tests
   * never hit the production `apiClient` singleton.
   */
  readonly fetchCapabilities?: (signal: AbortSignal) => Promise<CapabilitiesData>;
  readonly fetchPreferences?: (signal: AbortSignal) => Promise<PreferencesData>;
}

export interface WarmupSchedulerStats {
  readonly running: boolean;
  readonly activeApp: CoreWarmupApp | null;
  readonly pendingCount: number;
  readonly inFlightTasks: number;
  readonly inFlightRequests: number;
  readonly completedCount: number;
  readonly skippedBodyCount: number;
}

export interface WarmupScheduler {
  start(): void;
  stop(): void;
  notifyNavigation(nextApp: CoreWarmupApp | null): void;
  enqueue(task: WarmupTask): void;
  getStats(): WarmupSchedulerStats;
  /** Resolves when all currently runnable tasks and pending broadcasts have finished (for tests). */
  whenIdle(): Promise<void>;
}

function isAppEnabledByCapabilities(
  app: CoreWarmupApp,
  capabilities: CapabilitiesData | undefined,
): boolean {
  if (!capabilities) return true;
  const f = capabilities.features;
  switch (app) {
    case 'mail':
      return f.mail !== false;
    case 'calendar':
      return f.calendar !== false;
    case 'contacts':
      return f.contacts !== false;
    case 'drive':
    case 'notes':
      return f.drive !== false;
    case 'tasks':
      return true;
  }
}

function appPriorityRank(app: CoreWarmupApp, activeApp: CoreWarmupApp | null): number {
  if (app === activeApp) return 0;
  const idx = CORE_WARMUP_APPS.indexOf(app);
  return idx >= 0 ? idx + 1 : CORE_WARMUP_APPS.length + 1;
}

function taskPriorityTuple(
  task: WarmupTask,
  activeApp: CoreWarmupApp | null,
): readonly [number, number, number] {
  const isActive = task.app === activeApp;
  const tier = task.kind === 'metadata' ? (isActive ? 0 : 1) : isActive ? 2 : 3;
  return [tier, appPriorityRank(task.app, activeApp), task.order];
}

function compareWarmupTasks(a: WarmupTask, b: WarmupTask, activeApp: CoreWarmupApp | null): number {
  const pa = taskPriorityTuple(a, activeApp);
  const pb = taskPriorityTuple(b, activeApp);
  if (pa[0] !== pb[0]) return pa[0] - pb[0];
  if (pa[1] !== pb[1]) return pa[1] - pb[1];
  if (pa[2] !== pb[2]) return pa[2] - pb[2];
  return a.id.localeCompare(b.id);
}

function buildDefaultWarmupTasks(now: () => Date): WarmupTask[] {
  return [
    ...createMailWarmupTasks(),
    ...createCalendarWarmupTasks(now),
    ...createContactsWarmupTasks(),
    ...createTasksWarmupTasks(),
    ...createDriveWarmupTasks(),
    ...createNotesWarmupTasks(),
  ];
}

export function createWarmupScheduler(options: WarmupSchedulerOptions): WarmupScheduler {
  const {
    userID,
    queryClient,
    dispatcher = null,
    getStore = getActiveUserCacheStore,
    idleTimeoutMs = IDLE_CALLBACK_TIMEOUT_MS,
    now = () => new Date(),
  } = options;

  const maxConcurrency = Math.min(
    MAX_WARMUP_CONCURRENCY,
    Math.max(1, Math.floor(options.maxConcurrency ?? MAX_WARMUP_CONCURRENCY)),
  );

  const nav: ConnectionNavigatorLike | undefined =
    options.navigator !== undefined
      ? options.navigator
      : typeof navigator !== 'undefined'
        ? (navigator as Navigator & ConnectionNavigatorLike)
        : undefined;

  const win: IdleWindowLike | undefined =
    options.window !== undefined
      ? options.window
      : typeof window !== 'undefined'
        ? (window as unknown as IdleWindowLike)
        : undefined;

  const doc: VisibilityDocumentLike | undefined =
    options.document !== undefined
      ? options.document
      : typeof document !== 'undefined'
        ? document
        : undefined;

  const checkLeader = (): boolean => {
    if (options.isLeader) return options.isLeader();
    if (dispatcher) return dispatcher.isLeader();
    return true;
  };

  const getCapabilities = (): CapabilitiesData | undefined =>
    options.getCapabilities?.() ??
    queryClient.getQueryData<CapabilitiesData>(['capabilities', userID]);

  const getPreferences = (): PreferencesData | undefined =>
    options.getPreferences?.() ??
    queryClient.getQueryData<PreferencesData>(['settings', 'preferences', userID]);

  const isBodyPrewarmAllowed = (): boolean => !isConstrainedNetwork(nav);

  const fetchCapabilities =
    options.fetchCapabilities ??
    (!options.initialTasks && !options.createTasks
      ? async (reqSignal: AbortSignal) =>
          requireData(
            await apiClient.GET('/api/v1/me/capabilities', {
              signal: reqSignal,
              headers: { 'X-Outpost-Activity': 'background' },
            }),
          )
      : undefined);

  const fetchPreferences =
    options.fetchPreferences ??
    (!options.initialTasks && !options.createTasks
      ? async (reqSignal: AbortSignal) =>
          requireData(
            await apiClient.GET('/api/v1/me/preferences', {
              signal: reqSignal,
              headers: { 'X-Outpost-Activity': 'background' },
            }),
          )
      : undefined);

  let activeApp: CoreWarmupApp | null = options.activeApp;
  let started = false;
  let stopped = false;
  let epoch = 0;
  let epochController: AbortController | null = null;
  let inFlightTasks = 0;
  let inFlightRequests = 0;
  let pendingBroadcastFlushes = 0;
  let rafId: number | null = null;
  let idleId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let waitingForFrame1 = true;
  let bootMetaEnsured = Boolean(
    (!fetchCapabilities && !fetchPreferences) ||
    (options.getCapabilities &&
      options.getPreferences &&
      !options.fetchCapabilities &&
      !options.fetchPreferences),
  );
  let bootMetaRunning = false;

  // Monotonic invalidation tracker so warm-up never writes stale pre-invalidation
  // responses back into QueryClient after a live SSE/delta-sync update arrives mid-fetch.
  let invalidationTick = 0;
  const invalidatedTickByHash = new Map<string, number>();

  const pending = new Map<string, WarmupTask>();
  const runningTasks = new Map<string, WarmupTask>();
  const completed = new Set<string>();
  const failed = new Set<string>();
  const failureCounts = new Map<string, number>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const idleResolvers = new Set<() => void>();
  const requestWaiters: Array<{
    readonly signal: AbortSignal;
    readonly resolve: () => void;
    readonly reject: (err: unknown) => void;
    readonly onAbort: () => void;
  }> = [];
  const warmedHashesByApp = new Map<CacheApp, Set<string>>();

  let unsubRole: (() => void) | null = null;
  let unsubConn: (() => void) | null = null;
  let unsubVis: (() => void) | null = null;
  let unsubOnline: (() => void) | null = null;
  let unsubQueryCache: (() => void) | null = null;
  let unsubGate: (() => void) | null = null;

  const initialTasks =
    options.initialTasks ??
    (options.createTasks
      ? options.createTasks({ userID, queryClient })
      : buildDefaultWarmupTasks(now));
  for (const task of initialTasks) {
    pending.set(task.id, task);
  }

  function clearScheduledCallbacks(): void {
    if (rafId !== null && win?.cancelAnimationFrame) {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (idleId !== null && win?.cancelIdleCallback) {
      win.cancelIdleCallback(idleId);
      idleId = null;
    }
    if (timeoutId !== null) {
      (win?.clearTimeout ?? clearTimeout)(timeoutId);
      timeoutId = null;
    }
  }

  function clearRetryTimers(): void {
    const clear = win?.clearTimeout ?? clearTimeout;
    for (const timer of retryTimers.values()) clear(timer);
    retryTimers.clear();
  }

  function flushWarmedBroadcasts(flushEpoch: number): void {
    if (warmedHashesByApp.size === 0) return;
    if (!dispatcher?.broadcastCachePatch || !checkLeader() || stopped) {
      warmedHashesByApp.clear();
      return;
    }
    const batch = [...warmedHashesByApp.entries()].map(
      ([app, hashes]) => [app, [...hashes]] as const,
    );
    warmedHashesByApp.clear();

    const store = getStore();
    const doBroadcast = () => {
      if (stopped || !checkLeader() || flushEpoch !== epoch) return;
      for (const [app, queryHashes] of batch) {
        if (queryHashes.length === 0) continue;
        dispatcher.broadcastCachePatch!({
          kind: 'warmup',
          app,
          queryHashes,
        });
      }
    };

    if (store && !store.isDisabled()) {
      pendingBroadcastFlushes += 1;
      void store
        .flush()
        .catch(() => undefined)
        .finally(() => {
          pendingBroadcastFlushes = Math.max(0, pendingBroadcastFlushes - 1);
          doBroadcast();
          resolveIdleIfDone();
        });
    } else {
      doBroadcast();
    }
  }

  function hasRunnablePendingTask(): boolean {
    const caps = getCapabilities();
    const allowBody = isBodyPrewarmAllowed();
    for (const task of pending.values()) {
      if (!isAppEnabledByCapabilities(task.app, caps)) continue;
      if (task.kind === 'body' && !allowBody) continue;
      return true;
    }
    return false;
  }

  function resolveIdleIfDone(): void {
    if (inFlightTasks > 0 || inFlightRequests > 0 || pendingBroadcastFlushes > 0 || bootMetaRunning)
      return;
    if (rafId !== null || idleId !== null || timeoutId !== null || retryTimers.size > 0) return;
    if (!stopped && started && checkLeader() && hasRunnablePendingTask()) return;
    for (const resolve of [...idleResolvers]) {
      idleResolvers.delete(resolve);
      resolve();
    }
  }

  function abortCurrentEpoch(): void {
    epoch += 1;
    clearScheduledCallbacks();
    // Move all currently running tasks back into `pending` synchronously BEFORE
    // rescheduling so navigation / role transitions while only in-flight tasks
    // remain never strand them with an empty `pending` map.
    for (const [id, task] of runningTasks) {
      if (!completed.has(id) && !failed.has(id)) {
        pending.set(id, task);
      }
    }
    runningTasks.clear();
    bootMetaRunning = false;
    if (epochController) {
      const ctrl = epochController;
      epochController = null;
      ctrl.abort();
    }
    warmedHashesByApp.clear();
  }

  function acquireRequestSlot(signal: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (inFlightRequests < maxConcurrency) {
      inFlightRequests += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const entry = {
        signal,
        resolve: () => {
          signal.removeEventListener('abort', entry.onAbort);
          inFlightRequests += 1;
          resolve();
        },
        reject,
        onAbort: () => {
          const idx = requestWaiters.indexOf(entry);
          if (idx >= 0) requestWaiters.splice(idx, 1);
          const err = new Error('Warmup aborted');
          err.name = 'AbortError';
          reject(err);
        },
      };
      requestWaiters.push(entry);
      signal.addEventListener('abort', entry.onAbort, { once: true });
    });
  }

  function releaseRequestSlot(): void {
    inFlightRequests = Math.max(0, inFlightRequests - 1);
    while (inFlightRequests < maxConcurrency && requestWaiters.length > 0) {
      const next = requestWaiters.shift()!;
      if (next.signal.aborted) continue;
      next.resolve();
      return;
    }
  }

  async function runGatedRequest<T>(
    signal: AbortSignal,
    fn: (reqSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    throwIfAborted(signal);
    await acquireRequestSlot(signal);
    try {
      throwIfAborted(signal);
      return await fn(signal);
    } finally {
      releaseRequestSlot();
      resolveIdleIfDone();
    }
  }

  function pickNextRunnableTask(): WarmupTask | null {
    const caps = getCapabilities();
    const allowBody = isBodyPrewarmAllowed();
    let best: WarmupTask | null = null;
    for (const task of pending.values()) {
      if (!isAppEnabledByCapabilities(task.app, caps)) continue;
      if (task.kind === 'body' && !allowBody) continue;
      if (!best || compareWarmupTasks(task, best, activeApp) < 0) {
        best = task;
      }
    }
    return best;
  }

  function enqueueTask(task: WarmupTask): void {
    if (stopped) return;
    if (
      completed.has(task.id) ||
      failed.has(task.id) ||
      runningTasks.has(task.id) ||
      pending.has(task.id)
    ) {
      return;
    }
    pending.set(task.id, task);
    if (started && checkLeader() && !waitingForFrame1) {
      schedulePump(false);
    }
  }

  function ensureBootMetaThenPump(runEpoch: number, signal: AbortSignal): boolean {
    if (bootMetaEnsured) return true;
    const needsCaps = Boolean(fetchCapabilities) && !getCapabilities();
    const needsPrefs = Boolean(fetchPreferences) && !getPreferences();
    if (!needsCaps && !needsPrefs) {
      bootMetaEnsured = true;
      return true;
    }
    if (bootMetaRunning) return false;
    bootMetaRunning = true;

    const awaitInFlightQuery = async (queryKey: readonly unknown[]): Promise<boolean> => {
      const existing = queryClient.getQueryCache().find({ queryKey, exact: true });
      if (existing?.state.fetchStatus !== 'fetching' || !existing.promise) {
        return false;
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
        void Promise.resolve(existing.promise)
          .catch(() => undefined)
          .finally(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          });
      });
      return true;
    };

    void (async () => {
      try {
        if (fetchCapabilities && !getCapabilities()) {
          const joined = await awaitInFlightQuery(['capabilities', userID]);
          if (!joined && !getCapabilities() && !signal.aborted && runEpoch === epoch) {
            const caps = await runGatedRequest(signal, fetchCapabilities);
            if (!signal.aborted && runEpoch === epoch) {
              queryClient.setQueryData(['capabilities', userID], caps);
            }
          }
        }
        if (fetchPreferences && !getPreferences() && !signal.aborted && runEpoch === epoch) {
          const joined = await awaitInFlightQuery(['settings', 'preferences', userID]);
          if (!joined && !getPreferences() && !signal.aborted && runEpoch === epoch) {
            const prefs = await runGatedRequest(signal, fetchPreferences);
            if (!signal.aborted && runEpoch === epoch) {
              queryClient.setQueryData(['settings', 'preferences', userID], prefs);
            }
          }
        }
        if (runEpoch === epoch && !signal.aborted) {
          bootMetaEnsured = true;
        }
      } catch {
        // Proceed with best-effort defaults if boot metadata fetch fails or is aborted.
        if (runEpoch === epoch && !signal.aborted) {
          bootMetaEnsured = true;
        }
      } finally {
        if (runEpoch === epoch) {
          bootMetaRunning = false;
          if (!stopped && started && checkLeader() && hasRunnablePendingTask()) {
            schedulePump(false);
          } else {
            resolveIdleIfDone();
          }
        }
      }
    })();
    return false;
  }

  function startTask(task: WarmupTask, runEpoch: number, signal: AbortSignal): void {
    pending.delete(task.id);
    runningTasks.set(task.id, task);
    inFlightTasks += 1;

    const taskStartTick = invalidationTick;
    const taskStartStoreSeq = getStore()?.getStats().syncSeq;

    const noteWarmedQueryKey = (app: CacheApp, queryKey: readonly unknown[]) => {
      if (runEpoch !== epoch || signal.aborted) return;
      let bucket = warmedHashesByApp.get(app);
      if (!bucket) {
        bucket = new Set();
        warmedHashesByApp.set(app, bucket);
      }
      bucket.add(hashKey(queryKey));
    };

    const ctx: WarmupTaskContext = {
      userID,
      queryClient,
      signal,
      getStore,
      getCapabilities,
      getPreferences,
      hasCapability(name: string): boolean {
        return Boolean(getCapabilities()?.capabilities?.includes(name));
      },
      isBodyPrewarmAllowed,
      runRequest<T>(fn: (reqSignal: AbortSignal) => Promise<T>): Promise<T> {
        return runGatedRequest(signal, fn);
      },
      enqueue: enqueueTask,
      commitQueryData<T>(
        app: CacheApp,
        queryKey: readonly unknown[],
        data: T,
        commitOpts?: CommitQueryOptions,
      ): boolean {
        if (runEpoch !== epoch || signal.aborted) return false;
        const qHash = hashKey(queryKey);

        // Guard 1: discard if a live SSE/delta-sync invalidation arrived for this
        // query while the warm-up fetch was in flight.
        const lastInvalidated = invalidatedTickByHash.get(qHash) ?? 0;
        if (lastInvalidated > taskStartTick) return false;

        // Guard 2: compare server X-Outpost-Latest-Seq against existing query seq
        // and any newer store sync_seq observed during this fetch.
        const respSeq =
          commitOpts?.responseSeq ??
          parseLatestSeq(commitOpts?.response?.headers.get('X-Outpost-Latest-Seq') ?? null);
        const existingSeq = getQuerySeq(queryClient, qHash);
        if (existingSeq !== undefined && respSeq !== undefined && respSeq < existingSeq) {
          return false;
        }
        const currentStoreSeq = getStore()?.getStats().syncSeq;
        if (
          currentStoreSeq !== undefined &&
          respSeq !== undefined &&
          respSeq < currentStoreSeq &&
          (taskStartStoreSeq === undefined || currentStoreSeq > taskStartStoreSeq)
        ) {
          return false;
        }

        queryClient.setQueryData(queryKey, data);
        if (respSeq !== undefined) {
          recordQuerySeqValue(queryClient, queryKey, respSeq);
        }
        if (!commitOpts?.skipBroadcast) {
          noteWarmedQueryKey(app, queryKey);
        }
        return true;
      },
      noteWarmedQueryKey,
    };

    void Promise.resolve()
      .then(() => task.run(ctx))
      .then(
        () => {
          inFlightTasks = Math.max(0, inFlightTasks - 1);
          // Ignore late settlements from an aborted/superseded epoch (already re-queued in abortCurrentEpoch).
          if (runEpoch !== epoch || signal.aborted) return;
          runningTasks.delete(task.id);
          failureCounts.delete(task.id);
          completed.add(task.id);
          flushWarmedBroadcasts(runEpoch);
        },
        (error: unknown) => {
          inFlightTasks = Math.max(0, inFlightTasks - 1);
          if (runEpoch !== epoch || signal.aborted || isAbortError(error)) {
            if (runEpoch === epoch) {
              runningTasks.delete(task.id);
              if (!completed.has(task.id) && !failed.has(task.id)) {
                pending.set(task.id, task);
              }
            }
            return;
          }
          runningTasks.delete(task.id);
          const status =
            error !== null &&
            typeof error === 'object' &&
            'status' in error &&
            typeof (error as { status?: unknown }).status === 'number'
              ? (error as { status: number }).status
              : undefined;
          const nonRetryableClientError =
            status !== undefined &&
            status >= 400 &&
            status < 500 &&
            status !== 408 &&
            status !== 429;
          const attempts = (failureCounts.get(task.id) ?? 0) + 1;
          failureCounts.set(task.id, attempts);
          if (!nonRetryableClientError && attempts <= MAX_TRANSIENT_RETRIES && !stopped) {
            const delay = RETRY_BASE_DELAY_MS * Math.pow(4, attempts - 1);
            const timer = (win ? win.setTimeout : setTimeout)(() => {
              retryTimers.delete(task.id);
              if (stopped || completed.has(task.id) || failed.has(task.id)) return;
              pending.set(task.id, task);
              if (started && checkLeader()) schedulePump(false);
            }, delay) as ReturnType<typeof setTimeout>;
            retryTimers.set(task.id, timer);
          } else {
            failed.add(task.id);
          }
        },
      )
      .finally(() => {
        if (!stopped && started && runEpoch === epoch && checkLeader()) {
          if (hasRunnablePendingTask()) {
            schedulePump(false);
          } else {
            flushWarmedBroadcasts(runEpoch);
            resolveIdleIfDone();
          }
        } else {
          resolveIdleIfDone();
        }
      });
  }

  function pump(runEpoch: number): void {
    if (stopped || !started || runEpoch !== epoch) {
      resolveIdleIfDone();
      return;
    }
    if (!checkLeader()) {
      resolveIdleIfDone();
      return;
    }
    if (!epochController || epochController.signal.aborted) {
      epochController = new AbortController();
    }
    const signal = epochController.signal;

    if (!ensureBootMetaThenPump(runEpoch, signal)) {
      return;
    }

    while (runningTasks.size < maxConcurrency) {
      const next = pickNextRunnableTask();
      if (!next) break;
      startTask(next, runEpoch, signal);
    }

    if (runningTasks.size === 0) {
      flushWarmedBroadcasts(runEpoch);
      resolveIdleIfDone();
    }
  }

  function schedulePump(waitFrame1: boolean): void {
    if (stopped || !started || !checkLeader()) {
      resolveIdleIfDone();
      return;
    }
    if (!hasRunnablePendingTask()) {
      resolveIdleIfDone();
      return;
    }
    if (rafId !== null || idleId !== null || timeoutId !== null) return;

    const scheduledEpoch = epoch;
    const scheduleIdleSlot = () => {
      if (stopped || !started || scheduledEpoch !== epoch || !checkLeader()) {
        resolveIdleIfDone();
        return;
      }
      waitingForFrame1 = false;
      const runInIdle = () => {
        idleId = null;
        timeoutId = null;
        pump(scheduledEpoch);
      };
      if (win?.requestIdleCallback) {
        idleId = win.requestIdleCallback(runInIdle, { timeout: idleTimeoutMs });
      } else if (win) {
        timeoutId = win.setTimeout(runInIdle, IDLE_FALLBACK_DELAY_MS);
      } else {
        timeoutId = setTimeout(runInIdle, 0);
      }
    };

    const isHidden = Boolean(doc?.hidden);
    // Browsers pause requestAnimationFrame in hidden tabs; use a timer directly
    // when the leader tab is in the background so follower tabs still get warmed data.
    if (waitFrame1 && !isHidden && win?.requestAnimationFrame) {
      waitingForFrame1 = true;
      rafId = win.requestAnimationFrame(() => {
        rafId = null;
        scheduleIdleSlot();
      });
    } else if (waitFrame1) {
      waitingForFrame1 = true;
      if (win) {
        timeoutId = win.setTimeout(
          () => {
            timeoutId = null;
            scheduleIdleSlot();
          },
          isHidden ? 0 : IDLE_FALLBACK_DELAY_MS,
        );
      } else {
        scheduleIdleSlot();
      }
    } else {
      scheduleIdleSlot();
    }
  }

  function syncRequestGate(): void {
    unsubGate?.();
    unsubGate = null;
    if (!stopped && started && checkLeader()) {
      unsubGate = registerWarmupRequestGate(userID, runGatedRequest);
    }
  }

  function onRoleChange(): void {
    if (stopped || !started) return;
    syncRequestGate();
    if (checkLeader()) {
      schedulePump(true);
    } else {
      abortCurrentEpoch();
      resolveIdleIfDone();
    }
  }

  function onConnectionChange(): void {
    if (stopped || !started || !checkLeader()) return;
    if (!isBodyPrewarmAllowed()) {
      // Stop any in-flight heavy body downloads immediately on switch to saveData / 2g.
      const hasRunningBody = [...runningTasks.values()].some((t) => t.kind === 'body');
      if (hasRunningBody) {
        abortCurrentEpoch();
        if (hasRunnablePendingTask()) {
          schedulePump(false);
        } else {
          resolveIdleIfDone();
        }
      }
      return;
    }
    if (hasRunnablePendingTask()) {
      schedulePump(false);
    }
  }

  function onVisibilityChange(): void {
    if (stopped || !started || !checkLeader()) return;
    // If the leader tab was hidden while waiting on requestAnimationFrame, switch
    // immediately from the paused rAF to an idle slot so warming does not stall.
    if (doc?.hidden && rafId !== null) {
      if (win?.cancelAnimationFrame) win.cancelAnimationFrame(rafId);
      rafId = null;
      schedulePump(true);
    }
  }

  function onOnline(): void {
    if (stopped || !started) return;
    if (failed.size === 0) return;
    // Allow previously failed tasks to retry once connectivity returns.
    failed.clear();
    failureCounts.clear();
    if (checkLeader() && hasRunnablePendingTask()) {
      schedulePump(false);
    }
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      unsubQueryCache = queryClient.getQueryCache().subscribe((event) => {
        if (event.type === 'updated' && event.action.type === 'invalidate') {
          invalidationTick += 1;
          invalidatedTickByHash.set(event.query.queryHash, invalidationTick);
        }
      });
      const subscribeRole =
        options.subscribeRole ?? (dispatcher ? dispatcher.subscribeRole.bind(dispatcher) : null);
      if (subscribeRole) {
        unsubRole = subscribeRole(onRoleChange);
      }
      if (nav?.connection?.addEventListener) {
        nav.connection.addEventListener('change', onConnectionChange);
        unsubConn = () => nav.connection?.removeEventListener?.('change', onConnectionChange);
      }
      if (doc?.addEventListener) {
        doc.addEventListener('visibilitychange', onVisibilityChange);
        unsubVis = () => doc.removeEventListener?.('visibilitychange', onVisibilityChange);
      }
      if (win?.addEventListener) {
        win.addEventListener('online', onOnline);
        unsubOnline = () => win.removeEventListener?.('online', onOnline);
      }
      syncRequestGate();
      if (checkLeader()) {
        schedulePump(true);
      } else {
        resolveIdleIfDone();
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      started = false;
      unsubGate?.();
      unsubGate = null;
      unsubRole?.();
      unsubRole = null;
      unsubConn?.();
      unsubConn = null;
      unsubVis?.();
      unsubVis = null;
      unsubOnline?.();
      unsubOnline = null;
      unsubQueryCache?.();
      unsubQueryCache = null;
      clearRetryTimers();
      abortCurrentEpoch();
      pending.clear();
      for (const resolve of [...idleResolvers]) {
        idleResolvers.delete(resolve);
        resolve();
      }
    },
    notifyNavigation(nextApp: CoreWarmupApp | null) {
      if (stopped) return;
      activeApp = nextApp;
      // Immediately abort in-flight background fetches (synchronously returning
      // them to `pending`) so the newly navigated App wins frame 1 with 100% of
      // browser connection slots and resumes cleanly when idle returns.
      abortCurrentEpoch();
      if (started && checkLeader()) {
        schedulePump(true);
      } else {
        resolveIdleIfDone();
      }
    },
    enqueue: enqueueTask,
    getStats(): WarmupSchedulerStats {
      const allowBody = isBodyPrewarmAllowed();
      let skippedBodyCount = 0;
      if (!allowBody) {
        for (const task of pending.values()) {
          if (task.kind === 'body') skippedBodyCount += 1;
        }
      }
      return {
        running: started && !stopped && checkLeader(),
        activeApp,
        pendingCount: pending.size,
        inFlightTasks,
        inFlightRequests,
        completedCount: completed.size,
        skippedBodyCount,
      };
    },
    whenIdle(): Promise<void> {
      if (
        inFlightTasks === 0 &&
        inFlightRequests === 0 &&
        pendingBroadcastFlushes === 0 &&
        !bootMetaRunning &&
        rafId === null &&
        idleId === null &&
        timeoutId === null &&
        retryTimers.size === 0 &&
        (stopped || !started || !checkLeader() || !hasRunnablePendingTask())
      ) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        idleResolvers.add(resolve);
      });
    },
  };
}
