import { BACKGROUND_TASK_RESULT } from '../../queue/background-mail-send';
import { resolveBackgroundRefreshBudget } from '../../queue/background-refresh';
import type { TerminalWipeEvent } from '../contracts';
import type { BackgroundWakeRequest, BackgroundWakeResult } from './types';

export type WakePassKind = 'periodic_short' | 'periodic_full' | 'push_new_mail';

export type WakeAbortReason = 'os_expiry' | 'external_signal' | 'foreground_handoff';

export interface ColdHeadlessTerminalRejection {
  readonly event: TerminalWipeEvent;
  /**
   * Optional post-lease cleanup callback (for example full ordered wipe file deletion)
   * invoked strictly AFTER the cold headless SQLite lease has been released so a wipe
   * awaiting `waitForHeadlessIdle()` can never deadlock against this wake.
   */
  readonly afterLeaseReleased?: () => Promise<void> | void;
}

export interface LiveSessionWakeContext {
  readonly request: BackgroundWakeRequest;
  readonly passKind: WakePassKind;
  readonly signal: AbortSignal;
  readonly isForeground: () => boolean;
  readonly getAbortReason: () => WakeAbortReason | null;
}

export interface ColdHeadlessWakeContext extends LiveSessionWakeContext {
  /**
   * Records a terminal auth rejection encountered during a cold headless wake.
   * Callers write the durable wipe marker, cancel reminders, and unregister background
   * tasks inline without deleting SQLite files; any `afterLeaseReleased` callback runs
   * strictly after this wake's SQLite lease is released.
   */
  reportTerminalRejection(rejection: ColdHeadlessTerminalRejection): void;
}

export interface LiveSessionArbiterHandle {
  /** Best-effort nudge invoked when a background wake defers to the foreground session. */
  readonly onDeferToForeground?: () => void | Promise<void>;
  /** Executes a background wake reusing the open live session while backgrounded. */
  readonly runWake: (ctx: LiveSessionWakeContext) => Promise<BackgroundWakeResult>;
}

export interface BackgroundWakeArbiterHandlers {
  /** Best-effort deferral hook used when no live session is registered. */
  readonly onDeferToForeground?: () => void | Promise<void>;
  /** Runs a cold headless wake under the arbiter's single-writer SQLite lease. */
  readonly runColdHeadless: (ctx: ColdHeadlessWakeContext) => Promise<BackgroundWakeResult>;
}

export interface CreateSqliteWriterArbiterOptions {
  readonly initialForeground?: boolean;
}

/**
 * Private in-process single-writer SQLite arbiter (`ADR-0036`) shared between
 * foreground sessions and headless background wakeups inside one
 * `MobileWorkspaceRuntime` instance (zero module-level globals).
 */
export interface SqliteWriterArbiter {
  isForeground(): boolean;
  setForeground(nextForeground: boolean): void;
  isLiveStorageOpening(): boolean;
  hasLiveSession(): boolean;
  hasActiveColdLease(): boolean;
  hasInFlightWake(): boolean;
  /**
   * Marks foreground storage opening active, aborts any executing cold headless wake,
   * and waits until the cold SQLite lease is released before foreground opens SQLite.
   * Returns an idempotent release callback.
   */
  acquireForegroundStorageOpen(): Promise<() => void>;
  /**
   * Registers the live foreground session so wakes arriving while backgrounded reuse
   * the open SQLite handles safely instead of opening a second connection.
   */
  registerLiveSession(handle: LiveSessionArbiterHandle): () => void;
  /** Waits until any active cold headless SQLite lease has closed and released. */
  waitForHeadlessIdle(): Promise<void>;
  /** Waits until any backgrounded live-session reuse wake has completed. */
  waitForLiveSessionWakeIdle(): Promise<void>;
  /** Waits until all in-flight and queued background wakeups have drained. */
  waitForAllBackgroundWakesIdle(): Promise<void>;
  /**
   * Arbitrates a background wakeup across foreground deferral, coalescing/queueing,
   * queue-time OS expiry attachment, live-session reuse, and cold single-writer leases.
   */
  runBackgroundWake(
    request: BackgroundWakeRequest,
    handlers: BackgroundWakeArbiterHandlers,
  ): Promise<BackgroundWakeResult>;
}

interface QueuedWakeEntry {
  readonly kind: WakePassKind;
  readonly controller: AbortController;
  readonly promise: Promise<BackgroundWakeResult>;
}

/**
 * Classifies a background wake request into one of the three arbitration classes:
 * - `push_new_mail`: never coalesces, queues behind any active pass.
 * - `periodic_full`: coalesces onto `periodic_full`, queues behind `periodic_short` and `push_new_mail`.
 * - `periodic_short`: coalesces onto `periodic_short` or `periodic_full`, queues behind `push_new_mail`.
 */
export function classifyWakePassKind(
  request: Pick<BackgroundWakeRequest, 'trigger' | 'pushWake'>,
): WakePassKind {
  if (request.pushWake != null || request.trigger === 'push_new_mail') {
    return 'push_new_mail';
  }
  return resolveBackgroundRefreshBudget(request.trigger) === 'full'
    ? 'periodic_full'
    : 'periodic_short';
}

function canCoalesceOntoTail(passKind: WakePassKind, tail: QueuedWakeEntry | null): boolean {
  if (!tail || tail.controller.signal.aborted) {
    return false;
  }
  if (passKind === 'push_new_mail') {
    return false;
  }
  return (
    tail.kind === 'periodic_full' ||
    (passKind === 'periodic_short' && tail.kind === 'periodic_short')
  );
}

const DEFERRED_RESULT: BackgroundWakeResult = Object.freeze({
  resultCode: BACKGROUND_TASK_RESULT.Success,
  outcome: 'deferred_to_foreground',
});

const ABORTED_RESULT: BackgroundWakeResult = Object.freeze({
  resultCode: BACKGROUND_TASK_RESULT.Failed,
  outcome: 'aborted',
});

const FAILED_RESULT: BackgroundWakeResult = Object.freeze({
  resultCode: BACKGROUND_TASK_RESULT.Failed,
  outcome: 'failed',
});

export function createSqliteWriterArbiter(
  options: CreateSqliteWriterArbiterOptions = {},
): SqliteWriterArbiter {
  let foreground = options.initialForeground ?? false;
  let liveStorageOpeningCount = 0;
  let liveSession: LiveSessionArbiterHandle | null = null;
  let activeColdAbort: ((reason: WakeAbortReason) => void) | null = null;
  let activeColdLeasePromise: Promise<void> | null = null;
  let activeLiveReusePromise: Promise<void> | null = null;
  let wakeTail: QueuedWakeEntry | null = null;

  async function notifyForegroundDeferral(
    fallbackHook: (() => void | Promise<void>) | undefined,
  ): Promise<void> {
    const hook = liveSession?.onDeferToForeground ?? fallbackHook;
    if (!hook) {
      return;
    }
    try {
      await hook();
    } catch {
      // Best-effort foreground deferral nudge must never fail the OS wake.
    }
  }

  async function waitForHeadlessIdle(): Promise<void> {
    while (activeColdLeasePromise) {
      await activeColdLeasePromise.catch(() => undefined);
    }
  }

  async function waitForLiveSessionWakeIdle(): Promise<void> {
    while (activeLiveReusePromise) {
      await activeLiveReusePromise.catch(() => undefined);
    }
  }

  async function waitForAllBackgroundWakesIdle(): Promise<void> {
    while (wakeTail || activeColdLeasePromise || activeLiveReusePromise) {
      const tail = wakeTail?.promise;
      if (tail) {
        await tail.catch(() => undefined);
        continue;
      }
      if (activeColdLeasePromise) {
        await activeColdLeasePromise.catch(() => undefined);
        continue;
      }
      if (activeLiveReusePromise) {
        await activeLiveReusePromise.catch(() => undefined);
      }
    }
  }

  function setForeground(nextForeground: boolean): void {
    foreground = nextForeground;
    if (nextForeground && activeColdAbort) {
      activeColdAbort('foreground_handoff');
    }
  }

  async function acquireForegroundStorageOpen(): Promise<() => void> {
    liveStorageOpeningCount += 1;
    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      liveStorageOpeningCount = Math.max(0, liveStorageOpeningCount - 1);
    };

    if (activeColdAbort) {
      activeColdAbort('foreground_handoff');
    }

    try {
      await waitForHeadlessIdle();
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  function registerLiveSession(handle: LiveSessionArbiterHandle): () => void {
    liveSession = handle;
    let unregistered = false;
    return () => {
      if (unregistered) {
        return;
      }
      unregistered = true;
      if (liveSession === handle) {
        liveSession = null;
      }
    };
  }

  function runBackgroundWake(
    request: BackgroundWakeRequest,
    handlers: BackgroundWakeArbiterHandlers,
  ): Promise<BackgroundWakeResult> {
    // Rule 1 (ADR-0036): Foreground deferral wins immediately, even during cold boot
    // or `storage_error` when no live session is registered yet.
    if (foreground) {
      return notifyForegroundDeferral(handlers.onDeferToForeground).then(() => DEFERRED_RESULT);
    }

    if (request.signal?.aborted) {
      return Promise.resolve(ABORTED_RESULT);
    }

    const passKind = classifyWakePassKind(request);

    // Rule 6: Coalesce only onto an equal-or-larger periodic tail that has not aborted.
    if (canCoalesceOntoTail(passKind, wakeTail) && wakeTail) {
      return wakeTail.promise;
    }

    // Attach external abort + OS expiration listeners synchronously at queue time so
    // an OS timeout firing while this wake sits in queue aborts cleanly before start.
    const controller = new AbortController();
    let abortReason: WakeAbortReason | null = null;
    const triggerAbort = (reason: WakeAbortReason) => {
      if (abortReason === null) {
        abortReason = reason;
      }
      if (!controller.signal.aborted) {
        controller.abort();
      }
    };

    const outerSignal = request.signal;
    const onOuterAbort = () => triggerAbort('external_signal');
    if (outerSignal) {
      if (outerSignal.aborted) {
        triggerAbort('external_signal');
      } else {
        outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
    }

    const unregisterExpiry = request.onRegisterExpiry?.(() => triggerAbort('os_expiry'));

    const previousTail = wakeTail;
    let entry!: QueuedWakeEntry;

    const promise = (async (): Promise<BackgroundWakeResult> => {
      try {
        if (previousTail) {
          await previousTail.promise.catch(() => undefined);
        }

        if (controller.signal.aborted) {
          return ABORTED_RESULT;
        }

        if (foreground) {
          await notifyForegroundDeferral(handlers.onDeferToForeground);
          return DEFERRED_RESULT;
        }

        // Rule 2: Backgrounded live-session reuse.
        const currentLiveSession = liveSession;
        if (currentLiveSession) {
          let resolveReuse!: () => void;
          const reuseDone = new Promise<void>((resolve) => {
            resolveReuse = resolve;
          });
          activeLiveReusePromise = reuseDone;
          try {
            return await currentLiveSession.runWake({
              request,
              passKind,
              signal: controller.signal,
              isForeground: () => foreground,
              getAbortReason: () => abortReason,
            });
          } catch {
            return controller.signal.aborted ? ABORTED_RESULT : FAILED_RESULT;
          } finally {
            resolveReuse();
            if (activeLiveReusePromise === reuseDone) {
              activeLiveReusePromise = null;
            }
          }
        }

        // Never open a cold SQLite connection while foreground is opening storage.
        if (liveStorageOpeningCount > 0) {
          await notifyForegroundDeferral(handlers.onDeferToForeground);
          return DEFERRED_RESULT;
        }

        // Rule 3 & 4 & 5: Cold single-writer SQLite lease with mid-wake foreground
        // abort and deadlock-free post-lease terminal rejection cleanup.
        await waitForHeadlessIdle();

        if (controller.signal.aborted) {
          return ABORTED_RESULT;
        }
        if (foreground || liveStorageOpeningCount > 0) {
          await notifyForegroundDeferral(handlers.onDeferToForeground);
          return DEFERRED_RESULT;
        }

        const mountedAfterWait = liveSession as LiveSessionArbiterHandle | null;
        if (mountedAfterWait) {
          let resolveReuse!: () => void;
          const reuseDone = new Promise<void>((resolve) => {
            resolveReuse = resolve;
          });
          activeLiveReusePromise = reuseDone;
          try {
            return await mountedAfterWait.runWake({
              request,
              passKind,
              signal: controller.signal,
              isForeground: () => foreground,
              getAbortReason: () => abortReason,
            });
          } catch {
            return controller.signal.aborted ? ABORTED_RESULT : FAILED_RESULT;
          } finally {
            resolveReuse();
            if (activeLiveReusePromise === reuseDone) {
              activeLiveReusePromise = null;
            }
          }
        }

        let resolveColdLease!: () => void;
        const coldLeaseDone = new Promise<void>((resolve) => {
          resolveColdLease = resolve;
        });
        activeColdLeasePromise = coldLeaseDone;
        activeColdAbort = triggerAbort;

        let pendingTerminalRejection: ColdHeadlessTerminalRejection | null = null;
        let coldResult: BackgroundWakeResult;

        try {
          coldResult = await handlers.runColdHeadless({
            request,
            passKind,
            signal: controller.signal,
            isForeground: () => foreground,
            getAbortReason: () => abortReason,
            reportTerminalRejection(rejection) {
              pendingTerminalRejection = rejection;
            },
          });
        } catch {
          coldResult = controller.signal.aborted ? ABORTED_RESULT : FAILED_RESULT;
        } finally {
          if (activeColdAbort === triggerAbort) {
            activeColdAbort = null;
          }
          resolveColdLease();
          if (activeColdLeasePromise === coldLeaseDone) {
            activeColdLeasePromise = null;
          }
        }

        // Strictly AFTER the cold SQLite lease is released, run any deferred terminal
        // rejection cleanup so full wipe awaiting `waitForHeadlessIdle()` cannot deadlock.
        const postLeaseCleanup = (
          pendingTerminalRejection as ColdHeadlessTerminalRejection | null
        )?.afterLeaseReleased;
        if (postLeaseCleanup) {
          try {
            await postLeaseCleanup();
          } catch {
            // Durable wipe marker stays on disk for next foreground launch recovery.
          }
        }

        return coldResult;
      } finally {
        outerSignal?.removeEventListener('abort', onOuterAbort);
        unregisterExpiry?.();
        if (wakeTail === entry) {
          wakeTail = null;
        }
      }
    })();

    entry = { kind: passKind, controller, promise };
    wakeTail = entry;
    return promise;
  }

  return {
    isForeground: () => foreground,
    setForeground,
    isLiveStorageOpening: () => liveStorageOpeningCount > 0,
    hasLiveSession: () => liveSession !== null,
    hasActiveColdLease: () => activeColdLeasePromise !== null,
    hasInFlightWake: () =>
      wakeTail !== null || activeColdLeasePromise !== null || activeLiveReusePromise !== null,
    acquireForegroundStorageOpen,
    registerLiveSession,
    waitForHeadlessIdle,
    waitForLiveSessionWakeIdle,
    waitForAllBackgroundWakesIdle,
    runBackgroundWake,
  };
}
