import { act, render, screen, waitFor } from '@testing-library/react-native';
import * as Updates from 'expo-updates';
import { Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createMemoryOutpostBuildProvenanceBridge } from '../../modules/outpost-build-provenance/src';
import { RootProviders, useWorkspaceSelector } from '../core';
import { createMobileWorkspaceRuntime } from '../core/runtime/create-runtime';
import { createTestRuntimePorts } from '../core/runtime/test-harness';
import { useDogfoodOtaSnapshot, type DogfoodOtaUpdatesAdapter } from './index';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

function OtaStatusProbe() {
  const controller = useWorkspaceSelector((s) => s.dogfoodOta);
  const snap = useDogfoodOtaSnapshot(controller);
  return (
    <Text testID="ota-probe">
      {snap
        ? `${snap.enabled ? 'on' : 'off'}:${snap.status}:${snap.pendingUpdateId ?? 'none'}`
        : 'missing'}
    </Text>
  );
}

describe('RootProviders dogfood OTA React adapter binding (#1654)', () => {
  beforeEach(() => {
    (Updates.checkForUpdateAsync as jest.Mock).mockClear();
    (Updates.fetchUpdateAsync as jest.Mock).mockClear();
    (Updates.reloadAsync as jest.Mock).mockClear();
  });

  it('exposes runtime dogfoodOta to useDogfoodOtaSnapshot across launch, debounced foreground resume, Fast Refresh, and dispose()', async () => {
    const manifest = {
      id: '55555555-6666-4777-8888-999999999999',
      extra: {
        expoClient: {
          extra: {
            outpostBuild: { gitSha: 'ddddddd4444444ddddddd4444444ddddddd44444' },
          },
        },
      },
    } as unknown as Updates.Manifest;

    const updates: DogfoodOtaUpdatesAdapter & {
      readonly checkForUpdateAsync: jest.Mock;
      readonly fetchUpdateAsync: jest.Mock;
      readonly reloadAsync: jest.Mock;
    } = {
      isEnabled: true,
      updateId: null,
      runtimeVersion: 'fp-12345678',
      isEmbeddedLaunch: true,
      isEmergencyLaunch: false,
      emergencyLaunchReason: null,
      manifest: {},
      checkForUpdateAsync: jest
        .fn()
        .mockResolvedValueOnce({
          isAvailable: false,
          manifest: undefined,
          isRollBackToEmbedded: false,
          reason: Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
        })
        .mockResolvedValueOnce({
          isAvailable: true,
          manifest,
          isRollBackToEmbedded: false,
          reason: undefined,
        }),
      fetchUpdateAsync: jest.fn(async (): Promise<Updates.UpdateFetchResult> => ({
        isNew: true,
        manifest,
        isRollBackToEmbedded: false,
      })),
      reloadAsync: jest.fn(async () => undefined),
    };

    const harness = await createTestRuntimePorts({
      initialEpochMs: 1_000,
      dogfoodOta: {
          isDev: false,
          compileTimeEnabled: true,
          updates,
          buildProvenance: createMemoryOutpostBuildProvenanceBridge({
            nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
            buildChannel: 'dogfood',
          }),
          resumeCooldownMs: 60_000,
      },
    });

    try {
      const runtime = createMobileWorkspaceRuntime(harness.ports);
      const view = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <RootProviders runtime={runtime} pushBridge={harness.pushBridge}>
            <OtaStatusProbe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      await waitFor(() => {
        expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('ota-probe').props.children).toBe('on:idle:none');
      });

      // Foreground resume after cooldown downloads the pending OTA update and updates React probe.
      harness.clock.advanceBy(60_000);
      await act(async () => {
        harness.foregroundLifecycle.setState('background');
        harness.foregroundLifecycle.setState('foreground');
      });

      await waitFor(() => {
        expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
        expect(updates.fetchUpdateAsync).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('ota-probe').props.children).toBe(
          'on:ready:55555555-6666-4777-8888-999999999999',
        );
      });

      // Fast Refresh unmount does NOT dispose dogfoodOta; explicit runtime.dispose() does.
      await view.unmount();
      await runtime.dispose();
      harness.clock.advanceBy(200_000);
      harness.foregroundLifecycle.setState('background');
      harness.foregroundLifecycle.setState('foreground');
      await Promise.resolve();
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
    } finally {
      await harness.cleanup();
    }
  });

  it('stays strictly inert in dev and public release builds with zero expo-updates calls', async () => {
    for (const dogfoodOta of [
      undefined,
      {
        isDev: false,
        compileTimeEnabled: false,
        buildProvenance: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
          buildChannel: 'release',
        }),
      },
    ]) {
      const harness = await createTestRuntimePorts({
        nativeOverrides: dogfoodOta ? { dogfoodOta } : {},
      });
      try {
        const runtime = createMobileWorkspaceRuntime(harness.ports);
        const view = await render(
          <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
            <RootProviders runtime={runtime} pushBridge={harness.pushBridge}>
              <OtaStatusProbe />
            </RootProviders>
          </SafeAreaProvider>,
        );

        await waitFor(() => {
          expect(screen.getByTestId('ota-probe').props.children).toBe('off:idle:none');
        });
        await act(async () => {
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
        });
        expect(Updates.checkForUpdateAsync).not.toHaveBeenCalled();
        expect(Updates.fetchUpdateAsync).not.toHaveBeenCalled();
        expect(Updates.reloadAsync).not.toHaveBeenCalled();

        await view.unmount();
        await runtime.dispose();
      } finally {
        await harness.cleanup();
      }
    }
  });
});
