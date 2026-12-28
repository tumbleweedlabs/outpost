import * as Updates from 'expo-updates';

import { createMemoryOutpostBuildProvenanceBridge } from '../../modules/outpost-build-provenance/src';
import type { ForegroundAppState, ForegroundLifecycleListener, ForegroundLifecycleSource } from '../core/contracts';
import {
  createDogfoodOtaController,
  type DogfoodOtaUpdatesAdapter,
} from './dogfood-ota-controller';

function flushMicrotasks(): Promise<void> {
  return Promise.resolve()
    .then(() => undefined)
    .then(() => undefined)
    .then(() => undefined)
    .then(() => undefined);
}

function createFakeForegroundSource(initial: ForegroundAppState = 'foreground') {
  let state: ForegroundAppState = initial;
  const listeners = new Set<ForegroundLifecycleListener>();
  const source: ForegroundLifecycleSource = {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    source,
    getListenerCount: () => listeners.size,
    emit(next: ForegroundAppState) {
      state = next;
      for (const listener of [...listeners]) {
        listener(next);
      }
    },
  };
}

function createFakeUpdatesAdapter(
  overrides: Partial<DogfoodOtaUpdatesAdapter> = {},
): DogfoodOtaUpdatesAdapter & {
  readonly checkForUpdateAsync: jest.Mock;
  readonly fetchUpdateAsync: jest.Mock;
  readonly reloadAsync: jest.Mock;
} {
  return {
    isEnabled: true,
    updateId: null,
    runtimeVersion: 'fp-1111222233334444',
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    emergencyLaunchReason: null,
    manifest: {},
    checkForUpdateAsync: jest.fn(async () => ({
      isAvailable: false,
      manifest: undefined,
      isRollBackToEmbedded: false,
      reason: Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
    })),
    fetchUpdateAsync: jest.fn(async () => ({
      isNew: false,
      manifest: undefined,
      isRollBackToEmbedded: false,
    })),
    reloadAsync: jest.fn(async () => undefined),
    ...overrides,
  } as DogfoodOtaUpdatesAdapter & {
    readonly checkForUpdateAsync: jest.Mock;
    readonly fetchUpdateAsync: jest.Mock;
    readonly reloadAsync: jest.Mock;
  };
}

describe('expo-updates Jest setup mock', () => {
  it('exposes safe disabled defaults and mocked async APIs without native modules', async () => {
    expect(Updates.isEnabled).toBe(false);
    expect(Updates.isEmbeddedLaunch).toBe(true);
    expect(Updates.isEmergencyLaunch).toBe(false);
    expect(Updates.emergencyLaunchReason).toBeNull();
    expect(Updates.updateId).toBeNull();
    expect(Updates.runtimeVersion).toBeNull();
    expect(Updates.checkAutomatically).toBe(Updates.UpdatesCheckAutomaticallyValue.NEVER);
    expect(Updates.manifest).toEqual({});
    expect(Updates.createdAt).toBeNull();

    await expect(Updates.checkForUpdateAsync()).resolves.toEqual({
      isAvailable: false,
      manifest: undefined,
      isRollBackToEmbedded: false,
      reason: Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
    });
    await expect(Updates.fetchUpdateAsync()).resolves.toEqual({
      isNew: false,
      manifest: undefined,
      isRollBackToEmbedded: false,
    });
    await expect(Updates.reloadAsync()).resolves.toBeUndefined();
    expect(Updates.useUpdates()).toMatchObject({
      currentlyRunning: {
        isEmbeddedLaunch: true,
        isEmergencyLaunch: false,
        emergencyLaunchReason: null,
      },
      isUpdateAvailable: false,
      isUpdatePending: false,
    });
  });
});

describe('createDogfoodOtaController', () => {
  describe('disabled inertness', () => {
    it.each([
      {
        label: '__DEV__ is true',
        isDev: true,
        compileTimeEnabled: true,
        updatesEnabled: true,
        buildChannel: 'dogfood' as const,
      },
      {
        label: 'updates.isEnabled is false',
        isDev: false,
        compileTimeEnabled: undefined,
        updatesEnabled: false,
        buildChannel: 'dogfood' as const,
      },
      {
        label: 'compileTimeEnabled is false',
        isDev: false,
        compileTimeEnabled: false,
        updatesEnabled: true,
        buildChannel: 'dogfood' as const,
      },
      {
        label: 'native buildChannel is release (even with compileTimeEnabled: true)',
        isDev: false,
        compileTimeEnabled: true,
        updatesEnabled: true,
        buildChannel: 'release' as const,
      },
      {
        label: 'native buildChannel is development (even with compileTimeEnabled: true)',
        isDev: false,
        compileTimeEnabled: true,
        updatesEnabled: true,
        buildChannel: 'development' as const,
      },
      {
        label: 'native buildChannel is null (fails closed even with compileTimeEnabled: true)',
        isDev: false,
        compileTimeEnabled: true,
        updatesEnabled: true,
        buildChannel: null,
      },
    ])(
      'makes zero expo-updates calls when $label',
      async ({ isDev, compileTimeEnabled, updatesEnabled, buildChannel }) => {
        const foreground = createFakeForegroundSource('foreground');
        const updates = createFakeUpdatesAdapter({
          isEnabled: updatesEnabled,
          isEmbeddedLaunch: false,
          updateId: '11111111-2222-4333-8444-555555555555',
          runtimeVersion: 'fp-deadbeef',
          manifest: {
            extra: {
              expoClient: {
                extra: {
                  outpostBuild: { gitSha: 'bbbbbbb2222222bbbbbbb2222222bbbbbbb22222' },
                },
              },
            },
          },
        });
        const provenanceBridge = createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel,
        });

        const controller = createDogfoodOtaController({
          isDev,
          ...(compileTimeEnabled !== undefined ? { compileTimeEnabled } : {}),
          updates,
          provenanceBridge,
          foregroundLifecycle: foreground.source,
          now: () => 1_000,
        });

        controller.start();
        foreground.emit('background');
        foreground.emit('foreground');

        const checkOutcome = await controller.checkForUpdate({ force: true });
        const reloaded = await controller.reloadToApplyUpdate();

        expect(checkOutcome).toEqual({ kind: 'disabled' });
        expect(reloaded).toBe(false);
        expect(foreground.getListenerCount()).toBe(0);
        expect(updates.checkForUpdateAsync).not.toHaveBeenCalled();
        expect(updates.fetchUpdateAsync).not.toHaveBeenCalled();
        expect(updates.reloadAsync).not.toHaveBeenCalled();

        expect(controller.getSnapshot()).toEqual({
          enabled: false,
          status: 'idle',
          activeUpdateId: null,
          isEmbeddedLaunch: true,
          runtimeVersion: null,
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel,
          liveGitSha: null,
          pendingUpdateId: null,
          pendingGitSha: null,
          isRollbackPending: false,
          isDismissed: false,
          lastCheckedAtMs: null,
          lastError: null,
          isEmergencyLaunch: false,
          emergencyLaunchReason: null,
        });

        controller.dispose();
      },
    );
  });

  describe('distinct native vs live OTA provenance', () => {
    it('exposes immutable nativeGitSha separately from active OTA manifest liveGitSha', () => {
      const nativeShaA = 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111';
      const liveOtaShaB = 'BBBBBBB2222222BBBBBBB2222222BBBBBBB22222';
      const updates = createFakeUpdatesAdapter({
        isEnabled: true,
        isEmbeddedLaunch: false,
        updateId: '11111111-2222-4333-8444-555555555555',
        runtimeVersion: 'fp-aabbccdd11223344',
        isEmergencyLaunch: false,
        emergencyLaunchReason: null,
        manifest: {
          id: '11111111-2222-4333-8444-555555555555',
          extra: {
            expoClient: {
              extra: {
                outpostBuild: {
                  gitSha: liveOtaShaB,
                  channel: 'dogfood',
                  dogfoodOtaEnabled: true,
                },
              },
            },
          },
        },
      });
      const provenanceBridge = createMemoryOutpostBuildProvenanceBridge({
        nativeGitSha: nativeShaA,
        buildChannel: 'dogfood',
      });

      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge,
      });

      const snap = controller.getSnapshot();
      expect(snap.enabled).toBe(true);
      expect(snap.isEmbeddedLaunch).toBe(false);
      expect(snap.nativeGitSha).toBe(nativeShaA);
      expect(snap.liveGitSha).toBe(liveOtaShaB.toLowerCase());
      expect(snap.nativeGitSha).not.toBe(snap.liveGitSha);
      expect(snap.activeUpdateId).toBe('11111111-2222-4333-8444-555555555555');
      expect(snap.runtimeVersion).toBe('fp-aabbccdd11223344');
      expect(snap.buildChannel).toBe('dogfood');
    });

    it('keeps liveGitSha and activeUpdateId null on embedded launch even when embedded manifest has gitSha', () => {
      const nativeShaA = 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111';
      const updates = createFakeUpdatesAdapter({
        isEnabled: true,
        isEmbeddedLaunch: true,
        updateId: '99999999-2222-4333-8444-555555555555',
        runtimeVersion: 'fp-aabbccdd11223344',
        isEmergencyLaunch: true,
        emergencyLaunchReason: 'previous OTA bundle threw on boot',
        manifest: {
          id: '99999999-2222-4333-8444-555555555555',
          extra: {
            expoClient: {
              extra: {
                outpostBuild: {
                  gitSha: nativeShaA,
                },
              },
            },
          },
        },
      });
      const provenanceBridge = createMemoryOutpostBuildProvenanceBridge({
        nativeGitSha: nativeShaA,
        buildChannel: 'dogfood',
      });

      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge,
      });

      const snap = controller.getSnapshot();
      expect(snap.enabled).toBe(true);
      expect(snap.isEmbeddedLaunch).toBe(true);
      expect(snap.nativeGitSha).toBe(nativeShaA);
      expect(snap.liveGitSha).toBeNull();
      expect(snap.activeUpdateId).toBeNull();
      expect(snap.runtimeVersion).toBe('fp-aabbccdd11223344');
      expect(snap.isEmergencyLaunch).toBe(true);
      expect(snap.emergencyLaunchReason).toBe('previous OTA bundle threw on boot');
    });

    it('extracts liveGitSha from extra.gitSha fallback and ignores malformed non-hex SHAs', () => {
      const updatesFromDirectExtra = createFakeUpdatesAdapter({
        isEnabled: true,
        isEmbeddedLaunch: false,
        updateId: null,
        manifest: {
          id: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
          extra: {
            gitSha: '1234567abcdef',
          },
        },
      });
      const controllerA = createDogfoodOtaController({
        isDev: false,
        updates: updatesFromDirectExtra,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: '0000000',
          buildChannel: 'dogfood',
        }),
      });
      expect(controllerA.getSnapshot().liveGitSha).toBe('1234567abcdef');
      expect(controllerA.getSnapshot().activeUpdateId).toBe(
        'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      );

      const updatesWithBadSha = createFakeUpdatesAdapter({
        isEnabled: true,
        isEmbeddedLaunch: false,
        updateId: '11111111-2222-4333-8444-555555555555',
        manifest: {
          extra: {
            expoClient: {
              extra: {
                outpostBuild: { gitSha: 'not-a-valid-sha!' },
              },
            },
          },
        },
      });
      const controllerB = createDogfoodOtaController({
        isDev: false,
        updates: updatesWithBadSha,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: '0000000',
          buildChannel: 'dogfood',
        }),
      });
      expect(controllerB.getSnapshot().liveGitSha).toBeNull();
    });
  });

  describe('launch and foreground-resume lifecycle with cooldown throttling', () => {
    it('checks once on start when foregrounded and ignores duplicate start calls', async () => {
      let currentMs = 10_000;
      const foreground = createFakeForegroundSource('foreground');
      const updates = createFakeUpdatesAdapter();
      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'dogfood',
        }),
        foregroundLifecycle: foreground.source,
        resumeCheckCooldownMs: 60_000,
        now: () => currentMs,
      });

      controller.start();
      controller.start();
      await flushMicrotasks();

      expect(foreground.getListenerCount()).toBe(1);
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot().status).toBe('idle');
      expect(controller.getSnapshot().lastCheckedAtMs).toBe(10_000);

      controller.dispose();
      expect(foreground.getListenerCount()).toBe(0);
    });

    it('waits until first foreground transition when started in background', async () => {
      let currentMs = 20_000;
      const foreground = createFakeForegroundSource('background');
      const updates = createFakeUpdatesAdapter();
      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'dogfood',
        }),
        foregroundLifecycle: foreground.source,
        resumeCheckCooldownMs: 60_000,
        now: () => currentMs,
      });

      controller.start();
      await flushMicrotasks();
      expect(updates.checkForUpdateAsync).not.toHaveBeenCalled();

      currentMs = 25_000;
      foreground.emit('foreground');
      await flushMicrotasks();

      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot().lastCheckedAtMs).toBe(25_000);

      controller.dispose();
    });

    it('throttles foreground-resume checks inside cooldown, runs after cooldown, and lets manual checks bypass cooldown', async () => {
      let currentMs = 100_000;
      const foreground = createFakeForegroundSource('foreground');
      const updates = createFakeUpdatesAdapter();
      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'dogfood',
        }),
        foregroundLifecycle: foreground.source,
        resumeCheckCooldownMs: 300_000,
        now: () => currentMs,
      });

      controller.start();
      await flushMicrotasks();
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

      // Resume within cooldown (299_999ms later) -> throttled
      currentMs = 399_999;
      foreground.emit('background');
      foreground.emit('foreground');
      await flushMicrotasks();
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

      // Explicit non-forced check within cooldown returns throttled outcome
      const throttled = await controller.checkForUpdate({ force: false });
      expect(throttled).toEqual({ kind: 'throttled', nextAllowedAtMs: 400_000 });
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

      // Duplicate 'foreground' emission after cooldown without background -> ignored
      currentMs = 400_000;
      foreground.emit('foreground');
      await flushMicrotasks();
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

      // Real background -> foreground at cooldown boundary -> runs check
      foreground.emit('background');
      foreground.emit('foreground');
      await flushMicrotasks();
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
      expect(controller.getSnapshot().lastCheckedAtMs).toBe(400_000);

      // Manual check (default force: true) immediately bypasses cooldown
      currentMs = 401_000;
      const manual = await controller.checkForUpdate();
      expect(manual).toEqual({ kind: 'up_to_date' });
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(3);
      expect(controller.getSnapshot().lastCheckedAtMs).toBe(401_000);

      // System clock rollback does not permanently stall resume checks
      currentMs = 50_000;
      foreground.emit('background');
      foreground.emit('foreground');
      await flushMicrotasks();
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(4);
      expect(controller.getSnapshot().lastCheckedAtMs).toBe(50_000);

      controller.dispose();
    });
  });

  describe('silent background downloads, coalescing, dismissal, and reload', () => {
    it('transitions idle -> checking -> downloading -> ready and preserves active SHAs until reload', async () => {
      let currentMs = 1_000;
      const observedStatuses: string[] = [];
      let resolveCheck!: (value: Updates.UpdateCheckResult) => void;
      let resolveFetch!: (value: Updates.UpdateFetchResult) => void;

      const downloadedManifest = {
        id: '22222222-3333-4444-8555-666666666666',
        createdAt: '2026-12-28T00:00:00.000Z',
        runtimeVersion: 'fp-aabbccdd',
        launchAsset: { key: 'bundle', contentType: 'application/javascript', url: 'https://updates.example/a' },
        assets: [],
        metadata: {},
        extra: {
          expoClient: {
            extra: {
              outpostBuild: {
                gitSha: 'ccccccc3333333ccccccc3333333ccccccc33333',
              },
            },
          },
        },
      } as unknown as Updates.Manifest;

      const updates = createFakeUpdatesAdapter({
        isEnabled: true,
        isEmbeddedLaunch: false,
        updateId: '11111111-2222-4333-8444-555555555555',
        runtimeVersion: 'fp-aabbccdd',
        manifest: {
          id: '11111111-2222-4333-8444-555555555555',
          extra: {
            expoClient: {
              extra: {
                outpostBuild: {
                  gitSha: 'bbbbbbb2222222bbbbbbb2222222bbbbbbb22222',
                },
              },
            },
          },
        },
        checkForUpdateAsync: jest.fn(
          () =>
            new Promise<Updates.UpdateCheckResult>((resolve) => {
              resolveCheck = resolve;
            }),
        ),
        fetchUpdateAsync: jest.fn(
          () =>
            new Promise<Updates.UpdateFetchResult>((resolve) => {
              resolveFetch = resolve;
            }),
        ),
      });

      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'dogfood',
        }),
        now: () => currentMs,
      });

      observedStatuses.push(controller.getSnapshot().status);
      controller.subscribe(() => {
        observedStatuses.push(controller.getSnapshot().status);
      });

      const checkPromiseA = controller.checkForUpdate();
      // Coalesce concurrent check while checkForUpdateAsync is still in flight
      const checkPromiseB = controller.checkForUpdate();
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot().status).toBe('checking');

      currentMs = 1_500;
      resolveCheck({
        isAvailable: true,
        manifest: downloadedManifest,
        isRollBackToEmbedded: false,
        reason: undefined,
      });
      await flushMicrotasks();

      expect(controller.getSnapshot().status).toBe('downloading');
      expect(updates.fetchUpdateAsync).toHaveBeenCalledTimes(1);

      currentMs = 2_000;
      resolveFetch({
        isNew: true,
        manifest: downloadedManifest,
        isRollBackToEmbedded: false,
      });

      const [outcomeA, outcomeB] = await Promise.all([checkPromiseA, checkPromiseB]);
      expect(outcomeA).toEqual({
        kind: 'ready',
        updateId: '22222222-3333-4444-8555-666666666666',
        liveGitSha: 'ccccccc3333333ccccccc3333333ccccccc33333',
        isRollback: false,
      });
      expect(outcomeB).toEqual(outcomeA);

      expect(observedStatuses).toEqual(['idle', 'checking', 'downloading', 'ready']);
      expect(controller.getSnapshot()).toMatchObject({
        status: 'ready',
        nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
        liveGitSha: 'bbbbbbb2222222bbbbbbb2222222bbbbbbb22222',
        activeUpdateId: '11111111-2222-4333-8444-555555555555',
        pendingUpdateId: '22222222-3333-4444-8555-666666666666',
        pendingGitSha: 'ccccccc3333333ccccccc3333333ccccccc33333',
        isRollbackPending: false,
        isDismissed: false,
        lastCheckedAtMs: 2_000,
        lastError: null,
      });

      // Reload applies the ready update once; subsequent taps are ignored while native reload is pending
      await expect(controller.reloadToApplyUpdate()).resolves.toBe(true);
      await expect(controller.reloadToApplyUpdate()).resolves.toBe(false);
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);

      controller.dispose();
    });

    it('coalesces synchronous subscriber re-entry into the same in-flight check', async () => {
      let resolveCheck!: (value: Updates.UpdateCheckResult) => void;
      const updates = createFakeUpdatesAdapter({
        isEnabled: true,
        checkForUpdateAsync: jest.fn(
          () =>
            new Promise<Updates.UpdateCheckResult>((resolve) => {
              resolveCheck = resolve;
            }),
        ),
      });

      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'dogfood',
        }),
        now: () => 5_000,
      });

      let reentrantPromise: ReturnType<typeof controller.checkForUpdate> | null = null;
      controller.subscribe(() => {
        if (!reentrantPromise && controller.getSnapshot().status === 'checking') {
          reentrantPromise = controller.checkForUpdate();
        }
      });

      const outerPromise = controller.checkForUpdate();
      expect(reentrantPromise).not.toBeNull();
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

      resolveCheck({
        isAvailable: false,
        manifest: undefined,
        isRollBackToEmbedded: false,
        reason: Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
      });

      const [outerOutcome, reentrantOutcome] = await Promise.all([
        outerPromise,
        reentrantPromise!,
      ]);
      expect(outerOutcome).toEqual({ kind: 'up_to_date' });
      expect(reentrantOutcome).toEqual({ kind: 'up_to_date' });
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

      controller.dispose();
    });

    it('supports banner dismissal and re-surfaces only when a newer update ID is downloaded', async () => {
      let currentMs = 1_000;
      const manifest1 = {
        id: '11111111-1111-4111-8111-111111111111',
        extra: { gitSha: '1111111abcdef1111111abcdef1111111abcdef1' },
      } as unknown as Updates.Manifest;
      const manifest2 = {
        id: '22222222-2222-4222-8222-222222222222',
        extra: { gitSha: '2222222abcdef2222222abcdef2222222abcdef2' },
      } as unknown as Updates.Manifest;

      const updates = createFakeUpdatesAdapter({
        isEnabled: true,
        checkForUpdateAsync: jest
          .fn()
          .mockResolvedValueOnce({
            isAvailable: true,
            manifest: manifest1,
            isRollBackToEmbedded: false,
            reason: undefined,
          })
          .mockResolvedValueOnce({
            isAvailable: true,
            manifest: manifest1,
            isRollBackToEmbedded: false,
            reason: undefined,
          })
          .mockResolvedValueOnce({
            isAvailable: true,
            manifest: manifest2,
            isRollBackToEmbedded: false,
            reason: undefined,
          }),
        fetchUpdateAsync: jest
          .fn()
          .mockResolvedValueOnce({
            isNew: true,
            manifest: manifest1,
            isRollBackToEmbedded: false,
          })
          .mockResolvedValueOnce({
            isNew: true,
            manifest: manifest2,
            isRollBackToEmbedded: false,
          }),
      });

      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: '0000000111111100000001111111000000011111',
          buildChannel: 'dogfood',
        }),
        now: () => currentMs,
      });

      // Calling reload before anything is ready is a safe no-op
      await expect(controller.reloadToApplyUpdate()).resolves.toBe(false);
      expect(updates.reloadAsync).not.toHaveBeenCalled();

      await controller.checkForUpdate();
      expect(controller.getSnapshot().status).toBe('ready');
      expect(controller.getSnapshot().isDismissed).toBe(false);

      controller.dismissPendingUpdate();
      expect(controller.getSnapshot().status).toBe('ready');
      expect(controller.getSnapshot().isDismissed).toBe(true);

      // Re-checking and seeing the exact same update ID does not re-download or un-dismiss
      currentMs = 2_000;
      await controller.checkForUpdate();
      expect(updates.fetchUpdateAsync).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot().status).toBe('ready');
      expect(controller.getSnapshot().isDismissed).toBe(true);

      // Re-checking and seeing a newer update ID downloads it and clears dismissal
      currentMs = 3_000;
      await controller.checkForUpdate();
      expect(updates.fetchUpdateAsync).toHaveBeenCalledTimes(2);
      expect(controller.getSnapshot().status).toBe('ready');
      expect(controller.getSnapshot().pendingUpdateId).toBe(
        '22222222-2222-4222-8222-222222222222',
      );
      expect(controller.getSnapshot().pendingGitSha).toBe(
        '2222222abcdef2222222abcdef2222222abcdef2',
      );
      expect(controller.getSnapshot().isDismissed).toBe(false);

      controller.dispose();
    });

    it('handles rollback-to-embedded directives cleanly', async () => {
      const updates = createFakeUpdatesAdapter({
        isEnabled: true,
        isEmbeddedLaunch: false,
        updateId: '11111111-1111-4111-8111-111111111111',
        checkForUpdateAsync: jest.fn(
          async (): Promise<Updates.UpdateCheckResult> => ({
            isAvailable: false,
            manifest: undefined,
            isRollBackToEmbedded: true,
            reason: undefined,
          }),
        ),
        fetchUpdateAsync: jest.fn(
          async (): Promise<Updates.UpdateFetchResult> => ({
            isNew: false,
            manifest: undefined,
            isRollBackToEmbedded: true,
          }),
        ),
      });

      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'dogfood',
        }),
        now: () => 5_000,
      });

      const outcome = await controller.checkForUpdate();
      expect(outcome).toEqual({
        kind: 'ready',
        updateId: null,
        liveGitSha: null,
        isRollback: true,
      });
      expect(controller.getSnapshot()).toMatchObject({
        status: 'ready',
        pendingUpdateId: null,
        pendingGitSha: null,
        isRollbackPending: true,
        isDismissed: false,
      });

      controller.dispose();
    });

    it('cancels post-dispose download and notifications when disposed mid-check', async () => {
      let resolveCheck!: (value: Updates.UpdateCheckResult) => void;
      const updates = createFakeUpdatesAdapter({
        isEnabled: true,
        checkForUpdateAsync: jest.fn(
          () =>
            new Promise<Updates.UpdateCheckResult>((resolve) => {
              resolveCheck = resolve;
            }),
        ),
      });

      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'dogfood',
        }),
      });

      const listener = jest.fn();
      controller.subscribe(listener);
      const pending = controller.checkForUpdate();
      expect(listener).toHaveBeenCalledTimes(1);

      controller.dispose();
      resolveCheck({
        isAvailable: true,
        manifest: { id: '33333333-3333-4333-8333-333333333333' } as unknown as Updates.Manifest,
        isRollBackToEmbedded: false,
        reason: undefined,
      });

      await expect(pending).resolves.toEqual({ kind: 'disposed' });
      expect(updates.fetchUpdateAsync).not.toHaveBeenCalled();
      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  describe('offline and network error resilience', () => {
    it('handles checkForUpdateAsync failures gracefully, throttles retries, and recovers on success', async () => {
      let currentMs = 10_000;
      const foreground = createFakeForegroundSource('foreground');
      const updates = createFakeUpdatesAdapter({
        isEnabled: true,
        checkForUpdateAsync: jest
          .fn()
          .mockRejectedValueOnce(new Error('Network request failed'))
          .mockResolvedValueOnce({
            isAvailable: false,
            manifest: undefined,
            isRollBackToEmbedded: false,
            reason: Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
          }),
      });

      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'dogfood',
        }),
        foregroundLifecycle: foreground.source,
        resumeCheckCooldownMs: 60_000,
        now: () => currentMs,
      });

      const firstOutcome = await controller.checkForUpdate();
      expect(firstOutcome).toEqual({
        kind: 'error',
        stage: 'check',
        message: 'Network request failed',
      });
      expect(controller.getSnapshot()).toMatchObject({
        status: 'error',
        lastError: 'Network request failed',
        lastCheckedAtMs: 10_000,
      });

      // Non-forced check within cooldown stays throttled rather than hammering offline network
      currentMs = 20_000;
      await expect(controller.checkForUpdate({ force: false })).resolves.toEqual({
        kind: 'throttled',
        nextAllowedAtMs: 70_000,
      });
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

      // Recovery after cooldown clears lastError and returns to idle
      currentMs = 70_000;
      const secondOutcome = await controller.checkForUpdate({ force: false });
      expect(secondOutcome).toEqual({ kind: 'up_to_date' });
      expect(controller.getSnapshot()).toMatchObject({
        status: 'idle',
        lastError: null,
        lastCheckedAtMs: 70_000,
      });

      controller.dispose();
    });

    it('handles fetchUpdateAsync failures gracefully without throwing', async () => {
      const updates = createFakeUpdatesAdapter({
        isEnabled: true,
        checkForUpdateAsync: jest.fn(
          async (): Promise<Updates.UpdateCheckResult> => ({
            isAvailable: true,
            manifest: { id: '44444444-4444-4444-8444-444444444444' } as unknown as Updates.Manifest,
            isRollBackToEmbedded: false,
            reason: undefined,
          }),
        ),
        fetchUpdateAsync: jest.fn(async () => {
          throw new Error('Code signing signature verification failed');
        }),
      });

      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'dogfood',
        }),
        now: () => 50_000,
      });

      const outcome = await controller.checkForUpdate();
      expect(outcome).toEqual({
        kind: 'error',
        stage: 'download',
        message: 'Code signing signature verification failed',
      });
      expect(controller.getSnapshot()).toMatchObject({
        status: 'error',
        lastError: 'Code signing signature verification failed',
        pendingUpdateId: null,
        lastCheckedAtMs: 50_000,
      });

      controller.dispose();
    });

    it('preserves already-downloaded ready state when a subsequent check fails offline or reload throws', async () => {
      const manifest1 = {
        id: '11111111-1111-4111-8111-111111111111',
        extra: { gitSha: '1111111abcdef1111111abcdef1111111abcdef1' },
      } as unknown as Updates.Manifest;

      const updates = createFakeUpdatesAdapter({
        isEnabled: true,
        checkForUpdateAsync: jest
          .fn()
          .mockResolvedValueOnce({
            isAvailable: true,
            manifest: manifest1,
            isRollBackToEmbedded: false,
            reason: undefined,
          })
          .mockRejectedValueOnce('offline'),
        fetchUpdateAsync: jest.fn(
          async (): Promise<Updates.UpdateFetchResult> => ({
            isNew: true,
            manifest: manifest1,
            isRollBackToEmbedded: false,
          }),
        ),
        reloadAsync: jest
          .fn()
          .mockRejectedValueOnce(new Error('Reload rejected'))
          .mockResolvedValueOnce(undefined),
      });

      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'dogfood',
        }),
        now: () => 90_000,
      });

      await controller.checkForUpdate();
      expect(controller.getSnapshot().status).toBe('ready');

      // Subsequent offline check records error but keeps ready update available
      const offlineOutcome = await controller.checkForUpdate();
      expect(offlineOutcome).toEqual({
        kind: 'error',
        stage: 'check',
        message: 'offline',
      });
      expect(controller.getSnapshot()).toMatchObject({
        status: 'ready',
        pendingUpdateId: '11111111-1111-4111-8111-111111111111',
        pendingGitSha: '1111111abcdef1111111abcdef1111111abcdef1',
        lastError: 'offline',
      });

      // Reload error is caught cleanly and allows retry
      await expect(controller.reloadToApplyUpdate()).resolves.toBe(false);
      expect(controller.getSnapshot()).toMatchObject({
        status: 'ready',
        lastError: 'Reload rejected',
      });
      await expect(controller.reloadToApplyUpdate()).resolves.toBe(true);
      expect(updates.reloadAsync).toHaveBeenCalledTimes(2);

      controller.dispose();
    });
  });
});
