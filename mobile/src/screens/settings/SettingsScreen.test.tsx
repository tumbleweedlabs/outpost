import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Application from 'expo-application';
import * as Clipboard from 'expo-clipboard';
import * as Updates from 'expo-updates';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createMemoryOutpostBuildProvenanceBridge } from '../../../modules/outpost-build-provenance/src';
import {
  RootProviders,
  WorkspaceRuntimeProvider,
  createStaticWorkspaceRuntime,
  type AuthSessionProvider,
  type AuthSessionState,
  type SignedInSession,
} from '@/core';
import { getLastSelectedSettingsSection, resetSettingsSectionRequest } from '@/navigation';
import { AppLockOverlayContext } from '@/security/app-lock-overlay-context';
import { resetToastStore, ToastHost } from '@/surfaces';
import { ThemeProvider } from '@/theme';
import {
  createDirtyDraftRegistry,
  createDogfoodOtaController,
  type DogfoodOtaUpdatesAdapter,
} from '@/updates';

import { SettingsScreen } from './SettingsScreen';

function makeSignedInSession(stateOverride?: AuthSessionState): AuthSessionProvider {
  return {
    state: stateOverride ?? {
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.com',
      userId: 'user-1',
      familyId: 'fam-1',
      isAdmin: false,
      protocolStatus: 'compatible',
      capabilities: [],
    },
    getAccessToken: () => 'tok-123',
    refreshSession: async () => ({ status: 'transient_error', error: new Error('unused') }),
    signOut: async () => undefined,
  };
}

function setMockAppVersionMetadata(metadata: {
  readonly marketingVersion: string | null;
  readonly buildNumber: string | null;
}) {
  const mutableApplication = Application as {
    nativeApplicationVersion: string | null;
    nativeBuildVersion: string | null;
  };
  mutableApplication.nativeApplicationVersion = metadata.marketingVersion;
  mutableApplication.nativeBuildVersion = metadata.buildNumber;
}

function createDisabledUpdatesAdapter(): DogfoodOtaUpdatesAdapter {
  return {
    isEnabled: false,
    updateId: null,
    runtimeVersion: null,
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    emergencyLaunchReason: null,
    manifest: {},
    checkForUpdateAsync: jest.fn(async () => ({
      isAvailable: false as const,
      manifest: undefined,
      isRollBackToEmbedded: false as const,
      reason: Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
    })),
    fetchUpdateAsync: jest.fn(async () => ({
      isNew: false as const,
      manifest: undefined,
      isRollBackToEmbedded: false as const,
    })),
    reloadAsync: jest.fn(async () => undefined),
  };
}

function createDogfoodUpdatesAdapter(overrides?: {
  readonly isEmbeddedLaunch?: boolean;
  readonly updateId?: string | null;
  readonly runtimeVersion?: string | null;
  readonly liveGitSha?: string | null;
  readonly checkResult?: Updates.UpdateCheckResult;
  readonly fetchResult?: Updates.UpdateFetchResult;
  readonly checkError?: Error;
  readonly reloadAsync?: jest.Mock<Promise<void>, []>;
}): DogfoodOtaUpdatesAdapter & {
  readonly checkForUpdateAsync: jest.Mock<Promise<Updates.UpdateCheckResult>, []>;
  readonly fetchUpdateAsync: jest.Mock<Promise<Updates.UpdateFetchResult>, []>;
  readonly reloadAsync: jest.Mock<Promise<void>, []>;
} {
  const isEmbeddedLaunch = overrides?.isEmbeddedLaunch ?? true;
  const updateId = overrides?.updateId !== undefined ? overrides.updateId : null;
  const manifest =
    !isEmbeddedLaunch && overrides?.liveGitSha
      ? {
          id: updateId,
          extra: {
            expoClient: {
              extra: {
                outpostBuild: { gitSha: overrides.liveGitSha },
              },
            },
          },
        }
      : {};
  return {
    isEnabled: true,
    updateId,
    runtimeVersion:
      overrides?.runtimeVersion !== undefined
        ? overrides.runtimeVersion
        : 'abcdef0123456789abcdef0123456789abcdef01',
    isEmbeddedLaunch,
    isEmergencyLaunch: false,
    emergencyLaunchReason: null,
    manifest,
    checkForUpdateAsync: jest.fn(async () => {
      if (overrides?.checkError) {
        throw overrides.checkError;
      }
      return (
        overrides?.checkResult ?? {
          isAvailable: false as const,
          manifest: undefined,
          isRollBackToEmbedded: false as const,
          reason: Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
        }
      );
    }),
    fetchUpdateAsync: jest.fn(
      async () =>
        overrides?.fetchResult ?? {
          isNew: false as const,
          manifest: undefined,
          isRollBackToEmbedded: false as const,
        },
    ),
    reloadAsync: overrides?.reloadAsync ?? jest.fn(async () => undefined),
  };
}

function mockViewport(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };
}

describe('SettingsScreen section persistence across phone rotation', () => {
  beforeEach(() => {
    resetSettingsSectionRequest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetSettingsSectionRequest();
  });

  it('preserves active Notifications tab when SettingsScreen unmounts and remounts on phone rotation', async () => {
    const portraitMetrics = mockViewport(390, 844);
    const portraitView = await render(
      <SafeAreaProvider initialMetrics={portraitMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SettingsScreen devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('appearance-screen')).toBeTruthy();
    expect(screen.getByTestId('settings-nav-strip')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('settings-nav-notifications'));
    expect(screen.getByTestId('notifications-settings-screen')).toBeTruthy();
    expect(getLastSelectedSettingsSection()).toBe('notifications');

    // Simulate portrait -> landscape phone rotation remounting SettingsScreen.
    await portraitView.unmount();

    const landscapeMetrics = mockViewport(844, 390);
    await render(
      <SafeAreaProvider initialMetrics={landscapeMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SettingsScreen devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('notifications-settings-screen')).toBeTruthy();
    expect(screen.queryByTestId('appearance-screen')).toBeNull();
  });

  it('honors an explicit initialSection prop over the persisted section and clears on sign-out reset', async () => {
    const metrics = mockViewport(390, 844);
    const first = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SettingsScreen devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('settings-nav-notifications'));
    expect(getLastSelectedSettingsSection()).toBe('notifications');
    await first.unmount();

    const explicit = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SettingsScreen initialSection="security" devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('security-screen')).toBeTruthy();
    expect(screen.getByTestId('settings-nav-security').props.accessibilityLabel).toBe(
      'Sign-in & security',
    );
    expect(screen.getByText('Sign-in & security')).toBeTruthy();
    await explicit.unmount();

    // Sign-out calls resetSettingsSectionRequest(), which clears persisted section back to Appearance.
    resetSettingsSectionRequest();
    expect(getLastSelectedSettingsSection()).toBeNull();

    await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SettingsScreen devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('appearance-screen')).toBeTruthy();
  });
});

describe('SettingsScreen App version section', () => {
  beforeEach(() => {
    resetSettingsSectionRequest();
    resetToastStore();
    setMockAppVersionMetadata({ marketingVersion: null, buildNumber: null });
  });

  afterEach(() => {
    setMockAppVersionMetadata({ marketingVersion: null, buildNumber: null });
    resetToastStore();
    jest.restoreAllMocks();
    resetSettingsSectionRequest();
  });

  it('displays only marketing version and build number from expo-application on public builds across phone and tablet, preserving rotation', async () => {
    setMockAppVersionMetadata({
      marketingVersion: '1.4.2',
      buildNumber: '42000123',
    });

    const publicController = createDogfoodOtaController({
      isDev: false,
      updates: createDisabledUpdatesAdapter(),
      provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
        nativeGitSha: '1111aaaa2222bbbb3333cccc4444dddd5555eeee',
        buildChannel: 'release',
      }),
    });

    // Phone portrait
    const phonePortrait = mockViewport(390, 844);
    const phoneView = await render(
      <SafeAreaProvider initialMetrics={phonePortrait}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SettingsScreen devDiagnosticsEnabled={false} dogfoodOtaController={publicController} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('settings-nav-app-version'));
    expect(screen.getByTestId('app-version-screen')).toBeTruthy();
    expect(screen.getByTestId('settings-app-version-marketing').props.children).toBe('1.4.2');
    expect(screen.getByTestId('settings-app-version-build').props.children).toBe('42000123');

    // Public build: zero OTA controls, update URLs, or commit-SHA clutter
    expect(screen.queryByTestId('settings-app-version-native-sha')).toBeNull();
    expect(screen.queryByTestId('settings-app-version-live-sha')).toBeNull();
    expect(screen.queryByTestId('settings-app-version-update-id')).toBeNull();
    expect(screen.queryByTestId('settings-app-version-fingerprint')).toBeNull();
    expect(screen.queryByTestId('settings-app-version-check-update')).toBeNull();
    expect(screen.queryByTestId('settings-app-version-reload-update')).toBeNull();
    expect(screen.queryByText(/updates\.outpost\.tumbleweedlabs\.com/i)).toBeNull();
    expect(screen.queryByText(/1111aaa/i)).toBeNull();
    expect(screen.queryByText(/Check for update/i)).toBeNull();
    expect(screen.queryByText(/Reload to apply update/i)).toBeNull();

    // Rotate phone portrait -> landscape and remount: active App version section persists
    await phoneView.unmount();
    const phoneLandscape = mockViewport(844, 390);
    const landscapeView = await render(
      <SafeAreaProvider initialMetrics={phoneLandscape}>
        <ThemeProvider initialPaletteId="graphite" initialMode="dark">
          <SettingsScreen devDiagnosticsEnabled={false} dogfoodOtaController={publicController} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('app-version-screen')).toBeTruthy();
    expect(screen.getByTestId('settings-app-version-marketing').props.children).toBe('1.4.2');
    expect(screen.getByTestId('settings-app-version-build').props.children).toBe('42000123');
    await landscapeView.unmount();

    // Tablet two-pane flat layout
    resetSettingsSectionRequest();
    const tabletMetrics = mockViewport(1024, 768);
    await render(
      <SafeAreaProvider initialMetrics={tabletMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SettingsScreen devDiagnosticsEnabled={false} dogfoodOtaController={publicController} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('settings-nav-list')).toBeTruthy();
    expect(screen.getByTestId('settings-nav-app-version')).toBeTruthy();
    expect(screen.getByText('1.4.2 (42000123)')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('settings-nav-app-version'));
    expect(screen.getByTestId('app-version-screen')).toBeTruthy();
    expect(screen.getByTestId('settings-app-version-marketing').props.children).toBe('1.4.2');
    expect(screen.getByTestId('settings-app-version-build').props.children).toBe('42000123');
    expect(screen.queryByTestId('settings-app-version-native-sha')).toBeNull();
    expect(screen.queryByTestId('settings-app-version-check-update')).toBeNull();
    expect(screen.queryByText(/1111aaa/i)).toBeNull();
  });

  it('displays distinct nativeGitSha and liveGitSha, copyable update ID, and fingerprint prefix on OTA-enabled dogfood builds across phone and tablet', async () => {
    setMockAppVersionMetadata({
      marketingVersion: '1.5.0',
      buildNumber: '42000999',
    });
    const clipboardSpy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);

    const activeUpdateId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const dogfoodController = createDogfoodOtaController({
      isDev: false,
      updates: createDogfoodUpdatesAdapter({
        isEmbeddedLaunch: false,
        updateId: activeUpdateId,
        runtimeVersion: 'abcdef0123456789abcdef0123456789abcdef01',
        liveGitSha: '9999ffff8888eeee7777dddd6666cccc5555bbbb',
      }),
      provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
        nativeGitSha: '1111aaaa2222bbbb3333cccc4444dddd5555eeee',
        buildChannel: 'dogfood',
      }),
    });

    const viewports = [
      { label: 'phone-light', width: 390, height: 844, mode: 'light' as const },
      { label: 'tablet-dark', width: 1024, height: 768, mode: 'dark' as const },
    ];

    for (const vp of viewports) {
      resetSettingsSectionRequest();
      resetToastStore();
      clipboardSpy.mockClear();

      const metrics = mockViewport(vp.width, vp.height);
      const view = await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode={vp.mode}>
            <SettingsScreen
              devDiagnosticsEnabled={false}
              dogfoodOtaController={dogfoodController}
            />
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await fireEvent.press(screen.getByTestId('settings-nav-app-version'));
      expect(screen.getByTestId('app-version-screen')).toBeTruthy();
      expect(screen.getByTestId('settings-app-version-marketing').props.children).toBe('1.5.0');
      expect(screen.getByTestId('settings-app-version-build').props.children).toBe('42000999');

      // Distinct immutable native SHA vs active live OTA SHA
      expect(screen.getByTestId('settings-app-version-native-sha').props.children).toBe('1111aaa');
      expect(screen.getByTestId('settings-app-version-live-sha').props.children).toBe('9999fff');

      // Runtime fingerprint prefix
      expect(screen.getByTestId('settings-app-version-fingerprint').props.children).toBe(
        'abcdef012345',
      );

      // Shortened update ID + copyable full UUID with global toast feedback
      expect(screen.getByTestId('settings-app-version-update-id').props.children).toBe('aaaaaaaa…');
      await fireEvent.press(screen.getByTestId('settings-app-version-copy-update-id'));
      await waitFor(() => {
        expect(clipboardSpy).toHaveBeenCalledWith(activeUpdateId);
        expect(screen.getByText('Update ID copied')).toBeTruthy();
      });

      await view.unmount();
    }
  });

  it('displays "Embedded" with no copy button and distinguishes embedded launch on dogfood builds', async () => {
    setMockAppVersionMetadata({
      marketingVersion: '1.5.0',
      buildNumber: '42000999',
    });

    const embeddedDogfoodController = createDogfoodOtaController({
      isDev: false,
      updates: createDogfoodUpdatesAdapter({
        isEmbeddedLaunch: true,
        updateId: null,
        runtimeVersion: 'fedcba9876543210fedcba9876543210fedcba98',
      }),
      provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
        nativeGitSha: '1111aaaa2222bbbb3333cccc4444dddd5555eeee',
        buildChannel: 'dogfood',
      }),
    });

    const metrics = mockViewport(390, 844);
    await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SettingsScreen
            initialSection="app-version"
            devDiagnosticsEnabled={false}
            dogfoodOtaController={embeddedDogfoodController}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('settings-app-version-native-sha').props.children).toBe('1111aaa');
    expect(screen.getByTestId('settings-app-version-live-sha').props.children).toBe(
      'Matches native',
    );
    expect(screen.getByTestId('settings-app-version-update-id').props.children).toBe('Embedded');
    expect(screen.queryByTestId('settings-app-version-copy-update-id')).toBeNull();
    expect(screen.getByTestId('settings-app-version-fingerprint').props.children).toBe(
      'fedcba987654',
    );
  });

  it('supports manual Check for update (up-to-date, error, and download-to-ready) and reveals Reload to apply update even if banner was dismissed', async () => {
    setMockAppVersionMetadata({
      marketingVersion: '1.5.0',
      buildNumber: '42000999',
    });

    const pendingManifest = {
      id: '22222222-3333-4444-8555-666666666666',
      extra: {
        expoClient: {
          extra: {
            outpostBuild: { gitSha: 'deadbeef00112233445566778899aabbccddeeff' },
          },
        },
      },
    };
    let mode: 'up_to_date' | 'error' | 'available' = 'up_to_date';
    const updates = createDogfoodUpdatesAdapter({
      isEmbeddedLaunch: true,
      runtimeVersion: 'abcdef0123456789abcdef0123456789abcdef01',
    });
    updates.checkForUpdateAsync.mockImplementation(async () => {
      if (mode === 'error') {
        throw new Error('Update server unreachable');
      }
      if (mode === 'available') {
        return {
          isAvailable: true as const,
          manifest: pendingManifest as unknown as Updates.Manifest,
          isRollBackToEmbedded: false as const,
          reason: undefined,
        };
      }
      return {
        isAvailable: false as const,
        manifest: undefined,
        isRollBackToEmbedded: false as const,
        reason: Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
      };
    });
    updates.fetchUpdateAsync.mockImplementation(async () => ({
      isNew: true as const,
      manifest: pendingManifest as unknown as Updates.Manifest,
      isRollBackToEmbedded: false as const,
    }));

    const controller = createDogfoodOtaController({
      isDev: false,
      updates,
      resumeCheckCooldownMs: 60_000,
      now: () => 1_000,
      provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
        nativeGitSha: '1111aaaa2222bbbb3333cccc4444dddd5555eeee',
        buildChannel: 'dogfood',
      }),
    });

    const metrics = mockViewport(390, 844);
    await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <RootProviders authSession={makeSignedInSession()}>
          <SettingsScreen
            initialSection="app-version"
            devDiagnosticsEnabled={false}
            dogfoodOtaController={controller}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.queryByTestId('settings-app-version-reload-update')).toBeNull();

    // 1. Up to date
    await fireEvent.press(screen.getByTestId('settings-app-version-check-update'));
    await waitFor(() => {
      expect(screen.getByTestId('settings-app-version-check-status')).toBeTruthy();
      expect(screen.getByText('Up to date')).toBeTruthy();
    });
    expect(screen.queryByTestId('settings-app-version-reload-update')).toBeNull();

    // 2. Network error (manual check bypasses cooldown)
    mode = 'error';
    await fireEvent.press(screen.getByTestId('settings-app-version-check-update'));
    await waitFor(() => {
      expect(screen.getByTestId('settings-app-version-error')).toBeTruthy();
      expect(screen.getByText('Update server unreachable')).toBeTruthy();
    });

    // 3. Available update downloads -> Reload to apply update appears
    mode = 'available';
    await fireEvent.press(screen.getByTestId('settings-app-version-check-update'));
    await waitFor(() => {
      expect(screen.getByTestId('settings-app-version-reload-update')).toBeTruthy();
      expect(screen.getByText('Reload to apply update')).toBeTruthy();
    });
    expect(screen.queryByTestId('settings-app-version-error')).toBeNull();

    // Dismissing the top banner keeps the manual Reload button available in Settings
    await act(async () => {
      controller.dismissPendingUpdate();
    });
    expect(screen.getByTestId('settings-app-version-reload-update')).toBeTruthy();
    expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(3);
  });

  it('uses shared guarded reload (dirty-draft confirmation and AppLock/AuthGate safety) on phone and tablet', async () => {
    setMockAppVersionMetadata({
      marketingVersion: '1.5.0',
      buildNumber: '42000999',
    });

    const pendingManifest = {
      id: '22222222-3333-4444-8555-666666666666',
      extra: {
        expoClient: {
          extra: {
            outpostBuild: { gitSha: 'deadbeef00112233445566778899aabbccddeeff' },
          },
        },
      },
    };
    const makeReadyFixture = async () => {
      const updates = createDogfoodUpdatesAdapter({
        isEmbeddedLaunch: true,
        runtimeVersion: 'abcdef0123456789abcdef0123456789abcdef01',
        checkResult: {
          isAvailable: true as const,
          manifest: pendingManifest as unknown as Updates.Manifest,
          isRollBackToEmbedded: false as const,
          reason: undefined,
        },
        fetchResult: {
          isNew: true as const,
          manifest: pendingManifest as unknown as Updates.Manifest,
          isRollBackToEmbedded: false as const,
        },
      });
      const controller = createDogfoodOtaController({
        isDev: false,
        updates,
        provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
          nativeGitSha: '1111aaaa2222bbbb3333cccc4444dddd5555eeee',
          buildChannel: 'dogfood',
        }),
      });
      await controller.checkForUpdate({ force: true });
      return { controller, updates };
    };

    // 1. Phone: dirty draft prompts shared GuardedReloadConfirmSheet, cancel defers, confirm reloads
    const phoneFixture = await makeReadyFixture();
    const registry = createDirtyDraftRegistry();
    registry.register({
      id: 'mail-draft-1',
      host: 'mail_composer',
      getStatus: () => ({ label: 'Mail draft', dirty: true }),
      flushBeforeReload: async () => ({
        label: 'Mail draft',
        dirty: true,
        reason: 'Could not save draft',
      }),
    });

    const phoneMetrics = mockViewport(390, 844);
    const phoneView = await render(
      <SafeAreaProvider initialMetrics={phoneMetrics}>
        <RootProviders authSession={makeSignedInSession()}>
          <SettingsScreen
            initialSection="app-version"
            devDiagnosticsEnabled={false}
            dogfoodOtaController={phoneFixture.controller}
            dirtyDraftRegistry={registry}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('settings-app-version-reload-update'));
    await waitFor(() => {
      expect(screen.getByTestId('settings-app-version-reload-confirm')).toBeTruthy();
    });
    expect(phoneFixture.updates.reloadAsync).not.toHaveBeenCalled();

    // Cancel defers reload
    await fireEvent.press(screen.getByTestId('settings-app-version-reload-confirm-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('settings-app-version-reload-confirm')).toBeNull();
    });
    expect(phoneFixture.updates.reloadAsync).not.toHaveBeenCalled();

    // Confirm proceeds with guarded reload
    await fireEvent.press(screen.getByTestId('settings-app-version-reload-update'));
    await waitFor(() => {
      expect(screen.getByTestId('settings-app-version-reload-confirm')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('settings-app-version-reload-confirm-confirm'));
    await waitFor(() => {
      expect(phoneFixture.updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
    await phoneView.unmount();

    // 2. App Lock overlay active: guarded reload is blocked and never calls reloadAsync
    const lockedFixture = await makeReadyFixture();
    const lockedView = await render(
      <SafeAreaProvider initialMetrics={phoneMetrics}>
        <RootProviders authSession={makeSignedInSession()}>
          <AppLockOverlayContext.Provider value={true}>
            <SettingsScreen
              initialSection="app-version"
              devDiagnosticsEnabled={false}
              dogfoodOtaController={lockedFixture.controller}
              dirtyDraftRegistry={createDirtyDraftRegistry()}
            />
          </AppLockOverlayContext.Provider>
        </RootProviders>
      </SafeAreaProvider>,
    );
    await fireEvent.press(screen.getByTestId('settings-app-version-reload-update'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      const reloadButton = screen.getByTestId('settings-app-version-reload-update');
      expect(reloadButton.props.accessibilityState?.disabled).toBe(false);
      expect(reloadButton.props.accessibilityState?.busy).toBe(false);
    });
    expect(lockedFixture.updates.reloadAsync).not.toHaveBeenCalled();
    await lockedView.unmount();

    // 2b. Signed out (AuthGate): guarded reload is blocked and never calls reloadAsync
    const signedOutFixture = await makeReadyFixture();
    const signedOutView = await render(
      <SafeAreaProvider initialMetrics={phoneMetrics}>
        <RootProviders
          authSession={makeSignedInSession({ status: 'signed_out', reason: 'initial' })}
        >
          <SettingsScreen
            initialSection="app-version"
            devDiagnosticsEnabled={false}
            dogfoodOtaController={signedOutFixture.controller}
            dirtyDraftRegistry={createDirtyDraftRegistry()}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );
    await fireEvent.press(screen.getByTestId('settings-app-version-reload-update'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      const reloadButton = screen.getByTestId('settings-app-version-reload-update');
      expect(reloadButton.props.accessibilityState?.disabled).toBe(false);
      expect(reloadButton.props.accessibilityState?.busy).toBe(false);
    });
    expect(signedOutFixture.updates.reloadAsync).not.toHaveBeenCalled();
    await signedOutView.unmount();

    // 3. Tablet clean reload via shared guarded hook (no dirty drafts)
    const tabletFixture = await makeReadyFixture();
    const tabletMetrics = mockViewport(1024, 768);
    const tabletView = await render(
      <SafeAreaProvider initialMetrics={tabletMetrics}>
        <RootProviders authSession={makeSignedInSession()}>
          <SettingsScreen
            initialSection="app-version"
            devDiagnosticsEnabled={false}
            dogfoodOtaController={tabletFixture.controller}
            dirtyDraftRegistry={createDirtyDraftRegistry()}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('settings-nav-list')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('settings-app-version-reload-update'));
    await waitFor(() => {
      expect(tabletFixture.updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
    await tabletView.unmount();
  });

  it('shows "Saving changes before reload…" while flushing and "Reloading…" after confirming discard in AppVersionScreen', async () => {
    setMockAppVersionMetadata({
      marketingVersion: '1.5.0',
      buildNumber: '42000999',
    });

    const pendingManifest = {
      id: '33333333-4444-4555-8666-777777777777',
      extra: {
        expoClient: {
          extra: {
            outpostBuild: { gitSha: 'deadbeef00112233445566778899aabbccddeeff' },
          },
        },
      },
    };

    let resolveFlush:
      | ((result: { label: string; dirty: boolean; reason?: string }) => void)
      | null = null;
    let resolveReload: (() => void) | null = null;

    const updates = createDogfoodUpdatesAdapter({
      isEmbeddedLaunch: true,
      runtimeVersion: 'abcdef0123456789abcdef0123456789abcdef01',
      checkResult: {
        isAvailable: true as const,
        manifest: pendingManifest as unknown as Updates.Manifest,
        isRollBackToEmbedded: false as const,
        reason: undefined,
      },
      fetchResult: {
        isNew: true as const,
        manifest: pendingManifest as unknown as Updates.Manifest,
        isRollBackToEmbedded: false as const,
      },
    });
    updates.reloadAsync.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveReload = resolve;
        }),
    );

    const controller = createDogfoodOtaController({
      isDev: false,
      updates,
      provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
        nativeGitSha: '1111aaaa2222bbbb3333cccc4444dddd5555eeee',
        buildChannel: 'dogfood',
      }),
    });
    await controller.checkForUpdate({ force: true });

    const registry = createDirtyDraftRegistry();
    registry.register({
      id: 'drive-md-1',
      host: 'drive_markdown',
      getStatus: () => ({ label: 'Notes.md', dirty: true }),
      flushBeforeReload: () =>
        new Promise((resolve) => {
          resolveFlush = resolve;
        }),
    });

    const phoneMetrics = mockViewport(390, 844);
    await render(
      <SafeAreaProvider initialMetrics={phoneMetrics}>
        <RootProviders authSession={makeSignedInSession()}>
          <SettingsScreen
            initialSection="app-version"
            devDiagnosticsEnabled={false}
            dogfoodOtaController={controller}
            dirtyDraftRegistry={registry}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    // Trigger reload -> flushing state shows "Saving changes before reload…"
    fireEvent.press(screen.getByTestId('settings-app-version-reload-update'));
    await waitFor(() => {
      expect(screen.getByText('Saving changes before reload…')).toBeTruthy();
    });
    expect(screen.queryByText('Reloading…')).toBeNull();

    // Finish flush with still-dirty conflict -> confirm sheet appears
    await act(async () => {
      resolveFlush?.({
        label: 'Notes.md',
        dirty: true,
        reason: 'Changed on another device',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('settings-app-version-reload-confirm')).toBeTruthy();
    });

    // Confirm discard -> progress label shows "Reloading…" (not "Saving changes before reload…")
    fireEvent.press(screen.getByTestId('settings-app-version-reload-confirm-confirm'));
    await waitFor(() => {
      expect(screen.getByText('Reloading…')).toBeTruthy();
    });
    expect(screen.queryByText('Saving changes before reload…')).toBeNull();

    // Finish reloadAsync -> settles cleanly
    await act(async () => {
      resolveReload?.();
    });
    await waitFor(() => {
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Reload to apply update')).toBeTruthy();
    });
  });

  it('keeps SettingsScreen Dev Diagnostics and startup storage Retry accessible during storage_error (#1658)', async () => {
    const retryStartupStorage = jest.fn();
    const scope = {
      instanceUrl: 'https://outpost.example.com',
      familyId: 'fam-1',
      userId: 'user-1',
    };
    const session = {
      scope,
      apiClient: null,
      apiFetch: globalThis.fetch,
      refreshAccessTokenOn401: async () => null,
      userProfile: {
        id: 'user-1',
        email: 'maya@example.com',
        username: 'maya',
        displayName: 'Maya Lin',
        isAdmin: false,
      },
      queueRegistry: null,
      intakeStore: null,
      driveFolderSnapshotPublisher: null,
    } as unknown as SignedInSession;

    const runtime = createStaticWorkspaceRuntime({
      phase: {
        kind: 'storage_error',
        scope,
        session,
        error: {
          message: 'SQLite database disk image is malformed',
          code: 'SQLITE_CORRUPT',
          stage: 'open_storage',
          occurredAt: '2026-12-31T12:00:00Z',
          attemptCount: 2,
        },
      },
      retryStartupStorage,
    });

    const tabletMetrics = mockViewport(1024, 768);
    await render(
      <SafeAreaProvider initialMetrics={tabletMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <WorkspaceRuntimeProvider runtime={runtime}>
            <SettingsScreen initialSection="dev-diagnostics" devDiagnosticsEnabled />
          </WorkspaceRuntimeProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('settings-profile-header')).toBeTruthy();
    expect(screen.getByText('Maya Lin')).toBeTruthy();
    expect(screen.getByText('https://outpost.example.com')).toBeTruthy();
    expect(screen.getByTestId('diag-storage-status')).toHaveTextContent('Failed (open_storage)');
    expect(screen.getByTestId('diag-startup-error-0')).toHaveTextContent(
      /SQLite database disk image is malformed/,
    );

    const retryButton = screen.getByTestId('diag-retry-startup-storage');
    expect(retryButton.props.accessibilityState?.disabled).toBe(false);
    await fireEvent.press(retryButton);
    expect(retryStartupStorage).toHaveBeenCalledTimes(1);

    await act(async () => {
      runtime.setSnapshot({ retryingStartupStorage: true });
    });
    expect(
      screen.getByTestId('diag-retry-startup-storage').props.accessibilityState?.disabled,
    ).toBe(true);
    expect(screen.getByText('Retrying…')).toBeTruthy();
  });

  it('keeps offline preview identity when WorkspaceRuntimeProvider is mounted in signed_out phase', async () => {
    const runtime = createStaticWorkspaceRuntime({
      phase: { kind: 'signed_out', reason: 'initial' },
    });

    const tabletMetrics = mockViewport(1024, 768);
    await render(
      <SafeAreaProvider initialMetrics={tabletMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <WorkspaceRuntimeProvider runtime={runtime}>
            <SettingsScreen initialSection="appearance" devDiagnosticsEnabled={false} />
          </WorkspaceRuntimeProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.queryByText('Signed in')).toBeNull();
    expect(screen.queryByText('Not connected')).toBeNull();
    expect(screen.getByText(/Offline preview/)).toBeTruthy();
  });
});
