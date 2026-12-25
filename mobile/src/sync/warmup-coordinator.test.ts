import {
  ALL_WARMUP_PILLARS,
  createMobileWarmupCoordinator,
  shouldDeferHeavyInactiveBackfill,
  type DevicePowerState,
  type WarmupPillar,
} from './warmup-coordinator';

describe('shouldDeferHeavyInactiveBackfill (#1406)', () => {
  it.each<[string, DevicePowerState, boolean]>([
    [
      'defers when Low Power Mode is enabled even at high charge while plugged in',
      { batteryLevel: 0.95, charging: true, lowPowerMode: true },
      true,
    ],
    [
      'defers when battery is strictly below 20% and unplugged',
      { batteryLevel: 0.19, charging: false, lowPowerMode: false },
      true,
    ],
    [
      'defers at 0% battery when unplugged',
      { batteryLevel: 0, charging: false, lowPowerMode: false },
      true,
    ],
    [
      'does not defer at exactly 20% battery when unplugged',
      { batteryLevel: 0.2, charging: false, lowPowerMode: false },
      false,
    ],
    [
      'does not defer below 20% battery when plugged in / charging',
      { batteryLevel: 0.1, charging: true, lowPowerMode: false },
      false,
    ],
    [
      'does not defer when battery level is unknown (e.g. simulator) and Low Power Mode is off',
      { batteryLevel: null, charging: false, lowPowerMode: false },
      false,
    ],
  ])('%s', (_label, state, expected) => {
    expect(shouldDeferHeavyInactiveBackfill(state)).toBe(expected);
  });
});

describe('createMobileWarmupCoordinator (#1406)', () => {
  it('hydrates all 6 Apps on sign-in with the active App first and bounded concurrency for inactive Apps', async () => {
    const startOrder: WarmupPillar[] = [];
    let currentInactiveInFlight = 0;
    let maxInactiveInFlight = 0;
    let activeCompletedBeforeInactiveStarted = false;
    let activeDone = false;

    const releaseFirstWave: (() => void)[] = [];
    let holdFirstWave = true;
    let notifyFirstWaveFull: (() => void) | null = null;
    const firstWaveFull = new Promise<void>((resolve) => {
      notifyFirstWaveFull = resolve;
    });

    const runners = Object.fromEntries(
      ALL_WARMUP_PILLARS.map((pillar) => [
        pillar,
        async ({ isActivePillar }: { readonly isActivePillar: boolean }) => {
          startOrder.push(pillar);
          if (isActivePillar) {
            await Promise.resolve();
            activeDone = true;
            return { ok: true };
          }
          if (activeDone) {
            activeCompletedBeforeInactiveStarted = true;
          }
          currentInactiveInFlight += 1;
          maxInactiveInFlight = Math.max(maxInactiveInFlight, currentInactiveInFlight);
          if (holdFirstWave) {
            await new Promise<void>((resolve) => {
              releaseFirstWave.push(resolve);
              if (releaseFirstWave.length === 2) {
                notifyFirstWaveFull?.();
              }
            });
          } else {
            await Promise.resolve();
          }
          currentInactiveInFlight -= 1;
          return { ok: true };
        },
      ]),
    );

    const coordinator = createMobileWarmupCoordinator({
      runners,
      getActivePillar: () => 'calendar',
      readPowerState: async () => ({ batteryLevel: 0.85, charging: false, lowPowerMode: false }),
      inactiveConcurrency: 2,
    });

    const hydrationPromise = coordinator.runSignInHydration();

    // Wait deterministically for active pillar + first 2 inactive workers to start.
    await firstWaveFull;
    expect(startOrder[0]).toBe('calendar');
    expect(activeCompletedBeforeInactiveStarted).toBe(true);
    expect(maxInactiveInFlight).toBe(2);

    // Release the first wave; remaining pillars finish immediately at bounded concurrency 2.
    holdFirstWave = false;
    while (releaseFirstWave.length > 0) {
      releaseFirstWave.shift()?.();
    }
    await hydrationPromise;

    expect(maxInactiveInFlight).toBe(2);
    expect(coordinator.getSnapshot().hydratedPillars).toEqual(ALL_WARMUP_PILLARS);
    expect(coordinator.getSnapshot().deferredPillars).toEqual([]);

    // Subsequent foreground resume when all 6 Apps are already hydrated fires zero extra runs.
    const countBeforeResume = startOrder.length;
    await coordinator.handleForegroundResume();
    expect(startOrder.length).toBe(countBeforeResume);

    coordinator.dispose();
  });

  it('always warms the active App under Low Power Mode or <20% unplugged battery while deferring inactive backfills until power recovers or tab focuses', async () => {
    let powerState: DevicePowerState = {
      batteryLevel: 0.15,
      charging: false,
      lowPowerMode: false,
    };
    let activePillar: WarmupPillar = 'calendar';
    const runs: { pillar: WarmupPillar; isActive: boolean; reason: string }[] = [];

    const runners = Object.fromEntries(
      ALL_WARMUP_PILLARS.map((pillar) => [
        pillar,
        async ({
          isActivePillar,
          reason,
        }: {
          readonly isActivePillar: boolean;
          readonly reason: string;
        }) => {
          runs.push({ pillar, isActive: isActivePillar, reason });
          return { ok: true };
        },
      ]),
    );

    const coordinator = createMobileWarmupCoordinator({
      runners,
      getActivePillar: () => activePillar,
      readPowerState: async () => powerState,
    });

    // 1. Unplugged at 15%: active Calendar warms immediately; all 5 inactive Apps defer.
    await coordinator.runSignInHydration();
    expect(runs).toEqual([{ pillar: 'calendar', isActive: true, reason: 'sign_in' }]);
    expect(coordinator.getSnapshot().hydratedPillars).toEqual(['calendar']);
    expect(coordinator.getSnapshot().deferredPillars).toEqual([
      'mail',
      'tasks',
      'contacts',
      'drive',
      'notes',
    ]);
    expect(await coordinator.shouldDeferInactiveBackfill()).toBe(true);

    // 2. Foreground resume while Low Power Mode is enabled (even plugged in): inactive stay deferred.
    powerState = { batteryLevel: 0.9, charging: true, lowPowerMode: true };
    await coordinator.handleForegroundResume();
    expect(runs).toHaveLength(1);
    expect(await coordinator.shouldDeferInactiveBackfill()).toBe(true);

    // 3. Switching focus to Mail while still in Low Power Mode warms Mail immediately as the active App.
    activePillar = 'mail';
    await coordinator.warmActivePillar('mail');
    expect(runs).toEqual([
      { pillar: 'calendar', isActive: true, reason: 'sign_in' },
      { pillar: 'mail', isActive: true, reason: 'tab_focus' },
    ]);
    expect(coordinator.getSnapshot().hydratedPillars).toEqual(['mail', 'calendar']);

    // 4. Turning off Low Power Mode while plugged in (even at 15%) drains all remaining deferred Apps on resume.
    powerState = { batteryLevel: 0.15, charging: true, lowPowerMode: false };
    await coordinator.handleForegroundResume();
    expect(coordinator.getSnapshot().hydratedPillars).toEqual(ALL_WARMUP_PILLARS);
    expect(coordinator.getSnapshot().deferredPillars).toEqual([]);
    expect(await coordinator.shouldDeferInactiveBackfill()).toBe(false);

    // 5. Marking an inactive pillar deferred during Low Power Mode re-arms it for recovery on next normal resume.
    powerState = { batteryLevel: 0.12, charging: false, lowPowerMode: false };
    coordinator.markPillarDeferred('notes');
    expect(coordinator.getSnapshot().deferredPillars).toEqual(['notes']);
    await coordinator.handleForegroundResume();
    // Still low power -> notes stays deferred.
    expect(coordinator.getSnapshot().deferredPillars).toEqual(['notes']);

    powerState = { batteryLevel: 0.5, charging: false, lowPowerMode: false };
    await coordinator.handleForegroundResume();
    expect(coordinator.getSnapshot().deferredPillars).toEqual([]);
    expect(runs[runs.length - 1]).toEqual({
      pillar: 'notes',
      isActive: false,
      reason: 'foreground_resume',
    });

    coordinator.dispose();
  });

  it('aborts in-flight foreground warm-up on background and re-hydrates all 6 Apps cleanly on cache rebuild', async () => {
    const abortedPillars: WarmupPillar[] = [];
    const completedPillars: WarmupPillar[] = [];
    let stallFirstMail = true;
    let firstMailStartedResolve: (() => void) | null = null;
    const firstMailStarted = new Promise<void>((resolve) => {
      firstMailStartedResolve = resolve;
    });

    const runners = Object.fromEntries(
      ALL_WARMUP_PILLARS.map((pillar) => [
        pillar,
        async ({ signal }: { readonly signal: AbortSignal }) => {
          if (pillar === 'mail' && stallFirstMail) {
            stallFirstMail = false;
            firstMailStartedResolve?.();
            await new Promise<void>((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  abortedPillars.push(pillar);
                  resolve();
                },
                { once: true },
              );
            });
            return { ok: false };
          }
          completedPillars.push(pillar);
          return { ok: true };
        },
      ]),
    );

    const coordinator = createMobileWarmupCoordinator({
      runners,
      getActivePillar: () => 'mail',
      readPowerState: async () => ({ batteryLevel: 0.8, charging: false, lowPowerMode: false }),
    });

    const firstPass = coordinator.runSignInHydration();
    await firstMailStarted;

    // Backgrounding aborts the stalled active-pillar fetch and clears in-flight state immediately.
    coordinator.handleBackground();
    await firstPass;
    expect(abortedPillars).toEqual(['mail']);
    expect(coordinator.getSnapshot().hydratedPillars).toEqual([]);

    // Resuming immediately retries cleanly and hydrates all 6 Apps.
    await coordinator.handleForegroundResume();
    expect(coordinator.getSnapshot().hydratedPillars).toEqual(ALL_WARMUP_PILLARS);

    // Cache rebuild (`410`) resets all 6 pillars and re-hydrates every App.
    completedPillars.length = 0;
    await coordinator.handleCacheRebuild();
    expect(completedPillars.sort()).toEqual([...ALL_WARMUP_PILLARS].sort());
    expect(coordinator.getSnapshot().hydratedPillars).toEqual(ALL_WARMUP_PILLARS);

    coordinator.dispose();
  });

  it('preserves markPillarDeferred called while a pillar is in flight instead of marking it hydrated', async () => {
    const gate: { releaseMail: (() => void) | null } = { releaseMail: null };
    let mailStartedResolve: (() => void) | null = null;
    const mailStarted = new Promise<void>((resolve) => {
      mailStartedResolve = resolve;
    });
    let mailCalls = 0;

    const coordinator = createMobileWarmupCoordinator({
      runners: {
        mail: async () => {
          mailCalls += 1;
          if (mailCalls === 1) {
            mailStartedResolve?.();
            await new Promise<void>((resolve) => {
              gate.releaseMail = resolve;
            });
          }
          return { ok: true };
        },
      },
      getActivePillar: () => 'mail',
      readPowerState: async () => ({ batteryLevel: 0.8, charging: false, lowPowerMode: false }),
    });

    const pass = coordinator.runSignInHydration();
    await mailStarted;

    // A delta was deferred while Mail was mid-hydration.
    coordinator.markPillarDeferred('mail');
    gate.releaseMail?.();
    await pass;

    expect(coordinator.getSnapshot().hydratedPillars).toEqual([]);
    expect(coordinator.getSnapshot().deferredPillars).toEqual(['mail']);

    // Next resume re-runs Mail and marks it hydrated once clean.
    await coordinator.handleForegroundResume();
    expect(mailCalls).toBe(2);
    expect(coordinator.getSnapshot().hydratedPillars).toEqual(['mail']);
    expect(coordinator.getSnapshot().deferredPillars).toEqual([]);

    coordinator.dispose();
  });

  it('applies exponential backoff to failing pillars and recovers after disk-full once space is freed', async () => {
    let nowMs = 1_000_000;
    let mailOutcome: { ok: boolean; stoppedOnDiskFull?: boolean } = { ok: false };
    let mailCalls = 0;
    let tasksCalls = 0;

    const coordinator = createMobileWarmupCoordinator({
      runners: {
        mail: async () => {
          mailCalls += 1;
          return mailOutcome;
        },
        tasks: async () => {
          tasksCalls += 1;
          return { ok: true };
        },
      },
      getActivePillar: () => 'mail',
      readPowerState: async () => ({ batteryLevel: 0.8, charging: false, lowPowerMode: false }),
      retryInitialDelayMs: 30_000,
      retryMaxDelayMs: 120_000,
      now: () => nowMs,
    });

    // 1. Failing active pillar enters 30s backoff without starving other pillars.
    await coordinator.runSignInHydration();
    expect(mailCalls).toBe(1);
    expect(tasksCalls).toBe(1);

    // Immediate resume within 30s does NOT storm-retry Mail.
    nowMs += 10_000;
    await coordinator.handleForegroundResume();
    expect(mailCalls).toBe(1);

    // After 30s, Mail retries and hits disk-full (halts current pass, enters 60s backoff).
    nowMs += 20_000;
    mailOutcome = { ok: false, stoppedOnDiskFull: true };
    await coordinator.handleForegroundResume();
    expect(mailCalls).toBe(2);

    // Within 60s backoff, Mail stays paused; once 60s elapses and disk space is freed, Mail recovers!
    nowMs += 30_000;
    await coordinator.handleForegroundResume();
    expect(mailCalls).toBe(2);

    nowMs += 30_000;
    mailOutcome = { ok: true };
    await coordinator.handleForegroundResume();
    expect(mailCalls).toBe(3);
    expect(coordinator.getSnapshot().hydratedPillars).toEqual(['mail', 'tasks']);

    coordinator.dispose();
  });

  it('defers remaining inactive Apps immediately when Low Power Mode toggles on mid-pass', async () => {
    let powerState: DevicePowerState = { batteryLevel: 0.8, charging: false, lowPowerMode: false };
    const started: WarmupPillar[] = [];

    const runners = Object.fromEntries(
      ALL_WARMUP_PILLARS.map((pillar) => [
        pillar,
        async () => {
          started.push(pillar);
          if (pillar === 'tasks') {
            // User enables Low Power Mode while Tasks is hydrating.
            powerState = { batteryLevel: 0.8, charging: false, lowPowerMode: true };
          }
          return { ok: true };
        },
      ]),
    );

    const coordinator = createMobileWarmupCoordinator({
      runners,
      getActivePillar: () => 'mail',
      readPowerState: async () => powerState,
      inactiveConcurrency: 1,
    });

    await coordinator.runSignInHydration();
    expect(started).toEqual(['mail', 'tasks']);
    expect(coordinator.getSnapshot().hydratedPillars).toEqual(['mail', 'tasks']);
    expect(coordinator.getSnapshot().deferredPillars).toEqual([
      'calendar',
      'contacts',
      'drive',
      'notes',
    ]);

    coordinator.dispose();
  });
});
