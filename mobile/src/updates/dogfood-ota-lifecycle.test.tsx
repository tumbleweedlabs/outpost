import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { act, render, screen, waitFor } from '@testing-library/react-native';
import * as Updates from 'expo-updates';
import React from 'react';
import { Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createMemoryOutpostBuildProvenanceBridge } from '../../modules/outpost-build-provenance/src';
import { createMemoryAuthStoreBridge } from '../auth';
import {
  RootProviders,
  useOptionalMobileRuntime,
  type ForegroundAppState,
  type ForegroundLifecycleListener,
  type ForegroundLifecycleSource,
} from '../core';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../storage/node-sqlite-adapter';
import {
  useDogfoodOtaSnapshot,
  type DogfoodOtaUpdatesAdapter,
} from './index';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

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

function OtaStatusProbe() {
  const runtime = useOptionalMobileRuntime();
  const snap = useDogfoodOtaSnapshot(runtime?.dogfoodOta);
  return (
    <Text testID="ota-probe">
      {snap
        ? `${snap.enabled ? 'on' : 'off'}:${snap.status}:${snap.pendingUpdateId ?? 'none'}`
        : 'missing'}
    </Text>
  );
}

describe('RootProviders dogfood OTA lifecycle wiring', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'outpost-ota-lifecycle-'));
    (Updates.checkForUpdateAsync as jest.Mock).mockClear();
    (Updates.fetchUpdateAsync as jest.Mock).mockClear();
    (Updates.reloadAsync as jest.Mock).mockClear();
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  function createLiveRuntimeStorage() {
    return {
      storageRoots: {
        persistentBaseDir: path.join(tempRoot, 'persistent'),
        cacheBaseDir: path.join(tempRoot, 'cache'),
      },
      filesystem: createNodeStorageFilesystem(),
      textFileStore: createNodeTextFileStore(),
      binaryFileStore: createNodeBinaryFileStore(),
      sqliteDriver: createNodeSqliteDriver(),
    };
  }

  it('starts the single-owner OTA controller on mount, reacts to foreground resume, and disposes on unmount', async () => {
    let currentMs = 1_000;
    const foreground = createFakeForegroundSource('foreground');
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
      fetchUpdateAsync: jest.fn(
        async (): Promise<Updates.UpdateFetchResult> => ({
          isNew: true,
          manifest,
          isRollBackToEmbedded: false,
        }),
      ),
      reloadAsync: jest.fn(async () => undefined),
    };

    const view = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders
          foregroundLifecycleSource={foreground.source}
          liveRuntime={{
            ...createLiveRuntimeStorage(),
            authBridge: createMemoryAuthStoreBridge(),
            enableNetworkListener: false,
            enableBackgroundMailTask: false,
            enablePushManager: false,
            enableBadgeSync: false,
            dogfoodOtaOptions: {
              isDev: false,
              updates,
              provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
                nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
                buildChannel: 'dogfood',
              }),
              resumeCheckCooldownMs: 60_000,
              now: () => currentMs,
            },
          }}
        >
          <OtaStatusProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('ota-probe').props.children).toBe('on:idle:none');
    });

    // Resume after cooldown downloads update silently and updates hook snapshot
    currentMs = 61_000;
    await act(async () => {
      foreground.emit('background');
      foreground.emit('foreground');
    });

    await waitFor(() => {
      expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
      expect(updates.fetchUpdateAsync).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('ota-probe').props.children).toBe(
        'on:ready:55555555-6666-4777-8888-999999999999',
      );
    });

    await view.unmount();

    // Disposed controller no longer reacts to foreground transitions
    currentMs = 200_000;
    foreground.emit('background');
    foreground.emit('foreground');
    await Promise.resolve();
    expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
  });

  it('stays strictly inert by default in dev / disabled environments with zero expo-updates calls', async () => {
    const foreground = createFakeForegroundSource('foreground');
    const view = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders
          foregroundLifecycleSource={foreground.source}
          liveRuntime={{
            ...createLiveRuntimeStorage(),
            authBridge: createMemoryAuthStoreBridge(),
            enableNetworkListener: false,
            enableBackgroundMailTask: false,
            enablePushManager: false,
            enableBadgeSync: false,
          }}
        >
          <OtaStatusProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('ota-probe').props.children).toBe('off:idle:none');
    });

    await act(async () => {
      foreground.emit('background');
      foreground.emit('foreground');
    });

    expect(Updates.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(Updates.fetchUpdateAsync).not.toHaveBeenCalled();
    expect(Updates.reloadAsync).not.toHaveBeenCalled();

    await view.unmount();
  });

  it('stays strictly inert in store-release mode (isDev: false) against disabled global expo-updates mock', async () => {
    const foreground = createFakeForegroundSource('foreground');
    const view = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders
          foregroundLifecycleSource={foreground.source}
          liveRuntime={{
            ...createLiveRuntimeStorage(),
            authBridge: createMemoryAuthStoreBridge(),
            enableNetworkListener: false,
            enableBackgroundMailTask: false,
            enablePushManager: false,
            enableBadgeSync: false,
            dogfoodOtaOptions: {
              isDev: false,
              provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
                nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
                buildChannel: 'release',
              }),
            },
          }}
        >
          <OtaStatusProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('ota-probe').props.children).toBe('off:idle:none');
    });

    await act(async () => {
      foreground.emit('background');
      foreground.emit('foreground');
    });

    expect(Updates.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(Updates.fetchUpdateAsync).not.toHaveBeenCalled();
    expect(Updates.reloadAsync).not.toHaveBeenCalled();

    await view.unmount();
  });
});
