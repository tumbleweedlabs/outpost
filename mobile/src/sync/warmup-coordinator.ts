import { getFocusedTabPillar } from './invalidation';

/** Below this battery level (when unplugged), heavy inactive-App backfills defer. */
export const LOW_BATTERY_DEFER_THRESHOLD = 0.2;

/** Initial per-pillar failure retry backoff (30 seconds). */
export const DEFAULT_WARMUP_RETRY_INITIAL_MS = 30_000;
/** Maximum per-pillar failure retry backoff (5 minutes). */
export const DEFAULT_WARMUP_RETRY_MAX_MS = 5 * 60_000;

export type WarmupPillar = 'mail' | 'tasks' | 'calendar' | 'contacts' | 'drive' | 'notes';

/**
 * Default warm-up priority order across all six Outpost Apps (ADR-0040 / #1406).
 * The currently active App always runs ahead of this order at priority 0.
 */
export const ALL_WARMUP_PILLARS: readonly WarmupPillar[] = [
  'mail',
  'tasks',
  'calendar',
  'contacts',
  'drive',
  'notes',
];

const WARMUP_PILLAR_SET: ReadonlySet<string> = new Set(ALL_WARMUP_PILLARS);

export function isWarmupPillar(value: string | null | undefined): value is WarmupPillar {
  if (!value) {
    return false;
  }
  return WARMUP_PILLAR_SET.has(value.trim().toLowerCase());
}

export interface DevicePowerState {
  /** 0..1, or `null` when unknown (e.g. simulators or unavailable battery API). */
  readonly batteryLevel: number | null;
  /** `true` when connected to external power (`CHARGING` or `FULL`). */
  readonly charging: boolean;
  /** `true` when OS Low Power Mode / Battery Saver is enabled. */
  readonly lowPowerMode: boolean;
}

export const UNKNOWN_DEVICE_POWER_STATE: DevicePowerState = {
  batteryLevel: null,
  charging: false,
  lowPowerMode: false,
};

/**
 * Returns `true` when heavy inactive-App body backfills should defer:
 * - OS Low Power Mode / Battery Saver is enabled (regardless of charge/plug state), or
 * - Battery level is strictly below 20% and the device is unplugged.
 */
export function shouldDeferHeavyInactiveBackfill(state: DevicePowerState): boolean {
  if (state.lowPowerMode) {
    return true;
  }
  return (
    state.batteryLevel !== null &&
    Number.isFinite(state.batteryLevel) &&
    state.batteryLevel >= 0 &&
    state.batteryLevel < LOW_BATTERY_DEFER_THRESHOLD &&
    !state.charging
  );
}

interface ExpoBatteryLike {
  getBatteryLevelAsync(): Promise<number>;
  getBatteryStateAsync(): Promise<number>;
  isLowPowerModeEnabledAsync(): Promise<boolean>;
  BatteryState: { readonly CHARGING: number; readonly FULL: number };
}

/**
 * Reads device battery and Low Power Mode state from `expo-battery`.
 * Falls back safely to `UNKNOWN_DEVICE_POWER_STATE` when unavailable (e.g. simulators/tests).
 */
export async function readDevicePowerState(): Promise<DevicePowerState> {
  try {
    const mod = (await import('expo-battery')) as unknown as ExpoBatteryLike;
    const [level, state, lowPowerMode] = await Promise.all([
      mod.getBatteryLevelAsync(),
      mod.getBatteryStateAsync(),
      mod.isLowPowerModeEnabledAsync(),
    ]);
    return {
      // expo-battery reports -1 when the level is unknown (e.g. simulators).
      batteryLevel: Number.isFinite(level) && level >= 0 ? level : null,
      charging: state === mod.BatteryState.CHARGING || state === mod.BatteryState.FULL,
      lowPowerMode: Boolean(lowPowerMode),
    };
  } catch {
    return UNKNOWN_DEVICE_POWER_STATE;
  }
}

export type WarmupTriggerReason =
  | 'sign_in'
  | 'foreground_resume'
  | 'tab_focus'
  | 'online'
  | 'cache_rebuild';

export interface WarmupPillarRunContext {
  readonly signal: AbortSignal;
  readonly isActivePillar: boolean;
  readonly reason: WarmupTriggerReason;
  readonly powerState: DevicePowerState;
}

export interface WarmupPillarRunResult {
  readonly ok: boolean;
  readonly stoppedOnDiskFull?: boolean;
}

export type WarmupPillarRunner = (
  ctx: WarmupPillarRunContext,
) => Promise<WarmupPillarRunResult | void>;

export interface CreateMobileWarmupCoordinatorOptions {
  readonly runners: Partial<Record<WarmupPillar, WarmupPillarRunner>>;
  /** Returns the currently focused App pillar (defaults to `getFocusedTabPillar()`). */
  readonly getActivePillar?: () => WarmupPillar | null;
  /** Returns `false` when the Instance is known offline (defaults to `() => true`). */
  readonly isOnline?: () => boolean;
  /** Returns `false` while backgrounded (defaults to `() => true`). */
  readonly isForeground?: () => boolean;
  /** Reads OS battery / Low Power Mode state (defaults to `readDevicePowerState`). */
  readonly readPowerState?: () => Promise<DevicePowerState>;
  /** Maximum concurrent inactive-App warm-up runners (default `2`). */
  readonly inactiveConcurrency?: number;
  /** Optional priority order for inactive Apps (defaults to `ALL_WARMUP_PILLARS`). */
  readonly inactivePillarOrder?: readonly WarmupPillar[];
  /** Optional set of pillars explicitly disabled (e.g. test opt-outs). */
  readonly disabledPillars?: ReadonlySet<WarmupPillar>;
  /** Initial failure backoff (ms) before retrying a failed pillar (default `30_000`). */
  readonly retryInitialDelayMs?: number;
  /** Maximum failure backoff (ms) before retrying a failed pillar (default `300_000`). */
  readonly retryMaxDelayMs?: number;
  /** Clock override for deterministic backoff tests (defaults to `Date.now`). */
  readonly now?: () => number;
}

export interface MobileWarmupSnapshot {
  readonly hydratedPillars: readonly WarmupPillar[];
  readonly deferredPillars: readonly WarmupPillar[];
  readonly lastPowerState: DevicePowerState;
}

export interface MobileWarmupCoordinator {
  /** Runs eager sign-in hydration across all 6 Apps (active first; defers inactive heavy work on low power). */
  runSignInHydration(): Promise<void>;
  /**
   * Handles foreground resume: refreshes power state, always warms the active App
   * if not yet hydrated regardless of battery state, and either drains deferred/unhydrated
   * inactive Apps (normal power) or keeps heavy inactive backfills deferred (Low Power Mode
   * or `< 20%` unplugged). Fires zero requests when all Apps are already hydrated.
   */
  handleForegroundResume(): Promise<void>;
  /** Warms a newly focused App pillar immediately if unhydrated or previously deferred. */
  warmActivePillar(pillar: WarmupPillar): Promise<void>;
  /** Retries any unhydrated pillars when connectivity returns. */
  handleOnline(): Promise<void>;
  /** Resets hydration state after a `cache.db` rebuild (`410` / schema bump) and re-hydrates. */
  handleCacheRebuild(): Promise<void>;
  /** Aborts in-flight foreground warm-up work when backgrounding. */
  handleBackground(): void;
  /** Returns `true` when heavy inactive-App body backfills should defer on current power state. */
  shouldDeferInactiveBackfill(): Promise<boolean>;
  /** Records that an inactive pillar had a quiet delta backfill deferred due to low power. */
  markPillarDeferred(pillar: WarmupPillar): void;
  /** Returns current hydration/deferral state for diagnostics and tests. */
  getSnapshot(): MobileWarmupSnapshot;
  /** Awaits all currently running warm-up operations. */
  waitForIdle(): Promise<void>;
  /** Permanently aborts active work and ignores subsequent triggers. */
  dispose(): void;
}

type PillarStatus = 'idle' | 'in_flight' | 'hydrated' | 'deferred';

function defaultGetActivePillar(): WarmupPillar | null {
  const focused = getFocusedTabPillar();
  return isWarmupPillar(focused) ? focused : null;
}

/**
 * Coordinates eager 6-App sign-in hydration and battery-aware foreground resume
 * warming across Mail (including Mail Views page 1), Tasks, Calendar, Contacts,
 * Drive, and Notes (#1406 / ADR-0040).
 */
export function createMobileWarmupCoordinator(
  options: CreateMobileWarmupCoordinatorOptions,
): MobileWarmupCoordinator {
  const getActivePillar = options.getActivePillar ?? defaultGetActivePillar;
  const isOnline = options.isOnline ?? (() => true);
  const isForeground = options.isForeground ?? (() => true);
  const readPowerState = options.readPowerState ?? readDevicePowerState;
  const inactiveConcurrency = Math.max(1, options.inactiveConcurrency ?? 2);
  const inactivePillarOrder = options.inactivePillarOrder ?? ALL_WARMUP_PILLARS;
  const disabledPillars = options.disabledPillars ?? new Set<WarmupPillar>();
  const retryInitialDelayMs = Math.max(
    0,
    options.retryInitialDelayMs ?? DEFAULT_WARMUP_RETRY_INITIAL_MS,
  );
  const retryMaxDelayMs = Math.max(
    retryInitialDelayMs,
    options.retryMaxDelayMs ?? DEFAULT_WARMUP_RETRY_MAX_MS,
  );
  const now = options.now ?? Date.now;

  const statuses = new Map<WarmupPillar, PillarStatus>();
  const consecutiveFailures = new Map<WarmupPillar, number>();
  const nextRetryAtMs = new Map<WarmupPillar, number>();
  const deferredDuringFlight = new Set<WarmupPillar>();
  for (const pillar of ALL_WARMUP_PILLARS) {
    statuses.set(pillar, 'idle');
  }

  const inFlightByPillar = new Map<WarmupPillar, Promise<void>>();
  const activePasses = new Set<Promise<void>>();
  let passController = new AbortController();
  let epoch = 0;
  let disposed = false;
  let lastPowerState: DevicePowerState = UNKNOWN_DEVICE_POWER_STATE;
  let inFlightPowerRead: Promise<DevicePowerState> | null = null;

  const clearBackoff = (pillar?: WarmupPillar) => {
    if (pillar) {
      consecutiveFailures.delete(pillar);
      nextRetryAtMs.delete(pillar);
      return;
    }
    consecutiveFailures.clear();
    nextRetryAtMs.clear();
  };

  const recordFailureBackoff = (pillar: WarmupPillar) => {
    const failures = (consecutiveFailures.get(pillar) ?? 0) + 1;
    consecutiveFailures.set(pillar, failures);
    if (retryInitialDelayMs > 0) {
      const delay = Math.min(retryMaxDelayMs, retryInitialDelayMs * 2 ** (failures - 1));
      nextRetryAtMs.set(pillar, now() + delay);
    }
  };

  const isInRetryBackoff = (pillar: WarmupPillar): boolean => {
    const retryAt = nextRetryAtMs.get(pillar);
    if (retryAt === undefined) {
      return false;
    }
    if (now() >= retryAt) {
      nextRetryAtMs.delete(pillar);
      return false;
    }
    return true;
  };

  const refreshPowerState = (): Promise<DevicePowerState> => {
    if (inFlightPowerRead) {
      return inFlightPowerRead;
    }
    const read = readPowerState()
      .then((state) => {
        lastPowerState = state;
        return state;
      })
      .catch(() => {
        lastPowerState = UNKNOWN_DEVICE_POWER_STATE;
        return UNKNOWN_DEVICE_POWER_STATE;
      })
      .finally(() => {
        if (inFlightPowerRead === read) {
          inFlightPowerRead = null;
        }
      });
    inFlightPowerRead = read;
    return read;
  };

  const resetController = () => {
    passController.abort();
    passController = new AbortController();
  };

  const canRunPillar = (pillar: WarmupPillar): boolean =>
    !disposed &&
    !disabledPillars.has(pillar) &&
    typeof options.runners[pillar] === 'function' &&
    !isInRetryBackoff(pillar);

  const runSinglePillar = (
    pillar: WarmupPillar,
    reason: WarmupTriggerReason,
    isActivePillar: boolean,
    powerState: DevicePowerState,
    runEpoch: number,
    signal: AbortSignal,
    passState: { diskFull: boolean },
  ): Promise<void> => {
    if (!canRunPillar(pillar) || passState.diskFull || signal.aborted || runEpoch !== epoch) {
      return Promise.resolve();
    }
    const currentStatus = statuses.get(pillar);
    if (currentStatus === 'hydrated') {
      return Promise.resolve();
    }
    const existing = inFlightByPillar.get(pillar);
    if (existing) {
      return existing;
    }

    const runner = options.runners[pillar]!;
    const previousStatus = currentStatus ?? 'idle';
    statuses.set(pillar, 'in_flight');
    deferredDuringFlight.delete(pillar);

    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const result = await runner({
          signal,
          isActivePillar,
          reason,
          powerState,
        });
        if (disposed || runEpoch !== epoch) {
          return;
        }
        const markedDeferredMidRun = deferredDuringFlight.delete(pillar);
        if (result?.stoppedOnDiskFull) {
          passState.diskFull = true;
          recordFailureBackoff(pillar);
          statuses.set(
            pillar,
            markedDeferredMidRun || previousStatus === 'deferred' ? 'deferred' : 'idle',
          );
          return;
        }
        if (signal.aborted) {
          statuses.set(
            pillar,
            markedDeferredMidRun || previousStatus === 'deferred' ? 'deferred' : 'idle',
          );
          return;
        }
        if (result && result.ok === false) {
          recordFailureBackoff(pillar);
          statuses.set(
            pillar,
            markedDeferredMidRun || previousStatus === 'deferred' ? 'deferred' : 'idle',
          );
          return;
        }
        clearBackoff(pillar);
        statuses.set(pillar, markedDeferredMidRun ? 'deferred' : 'hydrated');
      } catch {
        if (!disposed && runEpoch === epoch) {
          const markedDeferredMidRun = deferredDuringFlight.delete(pillar);
          if (!signal.aborted) {
            recordFailureBackoff(pillar);
          }
          statuses.set(
            pillar,
            markedDeferredMidRun || previousStatus === 'deferred' ? 'deferred' : 'idle',
          );
        }
      } finally {
        if (task !== null && inFlightByPillar.get(pillar) === task) {
          inFlightByPillar.delete(pillar);
        }
      }
    })();

    inFlightByPillar.set(pillar, task);
    return task;
  };

  const trackPass = (work: Promise<void>): Promise<void> => {
    activePasses.add(work);
    const settled = work.finally(() => {
      activePasses.delete(work);
    });
    return settled;
  };

  const runPass = (reason: WarmupTriggerReason): Promise<void> => {
    if (disposed || !isOnline() || !isForeground()) {
      return Promise.resolve();
    }

    const runEpoch = epoch;
    const signal = passController.signal;
    const passState = { diskFull: false };

    return trackPass(
      (async () => {
        const powerState = await refreshPowerState();
        if (disposed || signal.aborted || runEpoch !== epoch || !isOnline() || !isForeground()) {
          return;
        }

        const deferInactive = shouldDeferHeavyInactiveBackfill(powerState);
        const activePillar = getActivePillar();

        // Priority 0: always warm the active App first regardless of battery/Low Power Mode.
        if (
          activePillar &&
          canRunPillar(activePillar) &&
          statuses.get(activePillar) !== 'hydrated'
        ) {
          await runSinglePillar(
            activePillar,
            reason,
            true,
            powerState,
            runEpoch,
            signal,
            passState,
          );
        }

        if (disposed || signal.aborted || runEpoch !== epoch || passState.diskFull || !isOnline()) {
          return;
        }

        const inactiveCandidates = inactivePillarOrder.filter(
          (pillar) =>
            pillar !== activePillar &&
            !disabledPillars.has(pillar) &&
            typeof options.runners[pillar] === 'function' &&
            statuses.get(pillar) !== 'hydrated',
        );

        if (deferInactive) {
          for (const pillar of inactiveCandidates) {
            if (statuses.get(pillar) !== 'in_flight') {
              statuses.set(pillar, 'deferred');
            }
          }
          return;
        }

        const runnableInactive = inactiveCandidates.filter((pillar) => !isInRetryBackoff(pillar));
        if (runnableInactive.length === 0) {
          return;
        }

        // Priority 1: warm remaining inactive Apps with bounded concurrency,
        // re-checking power state between pillars so enabling Low Power Mode
        // mid-pass defers remaining inactive Apps immediately.
        let cursor = 0;
        const workerCount = Math.min(inactiveConcurrency, runnableInactive.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (
              !disposed &&
              !signal.aborted &&
              runEpoch === epoch &&
              !passState.diskFull &&
              isOnline() &&
              isForeground()
            ) {
              const index = cursor;
              cursor += 1;
              if (index >= runnableInactive.length) {
                return;
              }
              const pillar = runnableInactive[index]!;
              const latestPower = await refreshPowerState();
              if (
                disposed ||
                signal.aborted ||
                runEpoch !== epoch ||
                passState.diskFull ||
                !isOnline() ||
                !isForeground()
              ) {
                return;
              }
              if (shouldDeferHeavyInactiveBackfill(latestPower)) {
                if (statuses.get(pillar) !== 'in_flight') {
                  statuses.set(pillar, 'deferred');
                }
                for (let rest = cursor; rest < runnableInactive.length; rest += 1) {
                  const remaining = runnableInactive[rest]!;
                  if (statuses.get(remaining) !== 'in_flight') {
                    statuses.set(remaining, 'deferred');
                  }
                }
                cursor = runnableInactive.length;
                return;
              }
              await runSinglePillar(
                pillar,
                reason,
                false,
                latestPower,
                runEpoch,
                signal,
                passState,
              );
            }
          }),
        );
      })(),
    );
  };

  return {
    runSignInHydration(): Promise<void> {
      return runPass('sign_in');
    },
    handleForegroundResume(): Promise<void> {
      return runPass('foreground_resume');
    },
    warmActivePillar(pillar: WarmupPillar): Promise<void> {
      if (disposed || !isOnline() || !isForeground() || !canRunPillar(pillar)) {
        return Promise.resolve();
      }
      if (statuses.get(pillar) === 'hydrated') {
        return Promise.resolve();
      }
      const runEpoch = epoch;
      const signal = passController.signal;
      const passState = { diskFull: false };
      return trackPass(
        (async () => {
          const powerState = await refreshPowerState();
          if (disposed || signal.aborted || runEpoch !== epoch || !isOnline() || !isForeground()) {
            return;
          }
          await runSinglePillar(pillar, 'tab_focus', true, powerState, runEpoch, signal, passState);
        })(),
      );
    },
    handleOnline(): Promise<void> {
      // Recovering connectivity clears transient network failure backoff so
      // previously unreachable pillars hydrate promptly.
      clearBackoff();
      return runPass('online');
    },
    handleCacheRebuild(): Promise<void> {
      if (disposed) {
        return Promise.resolve();
      }
      epoch += 1;
      clearBackoff();
      deferredDuringFlight.clear();
      resetController();
      inFlightByPillar.clear();
      for (const pillar of ALL_WARMUP_PILLARS) {
        statuses.set(pillar, 'idle');
      }
      return runPass('cache_rebuild');
    },
    handleBackground(): void {
      if (disposed) {
        return;
      }
      epoch += 1;
      resetController();
      inFlightByPillar.clear();
      for (const [pillar, status] of statuses.entries()) {
        if (status === 'in_flight') {
          statuses.set(pillar, deferredDuringFlight.delete(pillar) ? 'deferred' : 'idle');
        }
      }
    },
    async shouldDeferInactiveBackfill(): Promise<boolean> {
      const state = await refreshPowerState();
      return shouldDeferHeavyInactiveBackfill(state);
    },
    markPillarDeferred(pillar: WarmupPillar): void {
      if (disposed || disabledPillars.has(pillar)) {
        return;
      }
      if (statuses.get(pillar) === 'in_flight') {
        deferredDuringFlight.add(pillar);
      } else {
        statuses.set(pillar, 'deferred');
      }
    },
    getSnapshot(): MobileWarmupSnapshot {
      const hydratedPillars: WarmupPillar[] = [];
      const deferredPillars: WarmupPillar[] = [];
      for (const pillar of ALL_WARMUP_PILLARS) {
        const status = statuses.get(pillar);
        if (status === 'hydrated') {
          hydratedPillars.push(pillar);
        } else if (status === 'deferred') {
          deferredPillars.push(pillar);
        }
      }
      return {
        hydratedPillars,
        deferredPillars,
        lastPowerState,
      };
    },
    async waitForIdle(): Promise<void> {
      while (activePasses.size > 0 || inFlightByPillar.size > 0) {
        await Promise.all([...activePasses, ...inFlightByPillar.values()]);
      }
    },
    dispose(): void {
      disposed = true;
      epoch += 1;
      passController.abort();
      inFlightByPillar.clear();
    },
  };
}
