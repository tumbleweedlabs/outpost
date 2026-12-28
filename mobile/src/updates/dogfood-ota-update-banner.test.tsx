import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Updates from 'expo-updates';
import React from 'react';
import { Dimensions, Pressable, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createMemoryOutpostBuildProvenanceBridge } from '../../modules/outpost-build-provenance/src';
import { RootProviders, type AuthSessionProvider, type AuthSessionState } from '../core';
import { createAppLockController } from '../security/app-lock';
import { AppLockGate } from '../security/AppLockGate';
import { AppLockOverlayContext } from '../security/app-lock-overlay-context';
import { createDirtyDraftRegistry, type DirtyDraftRegistry } from './dirty-draft-registry';
import {
  createDogfoodOtaController,
  type DogfoodOtaController,
  type DogfoodOtaUpdatesAdapter,
} from './dogfood-ota-controller';
import { DogfoodOtaUpdateBanner } from './DogfoodOtaUpdateBanner';
import {
  GuardedReloadConfirmSheet,
  useGuardedUpdateReload,
} from './use-guarded-reload';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

async function createReadyOtaFixture(options?: { readonly enabled?: boolean }) {
  const enabled = options?.enabled ?? true;
  const manifest = {
    id: '11111111-2222-4333-8444-555555555555',
    extra: {
      expoClient: {
        extra: {
          outpostBuild: { gitSha: 'abcdef1234567890abcdef1234567890abcdef12' },
        },
      },
    },
  };
  const updates: DogfoodOtaUpdatesAdapter & {
    readonly reloadAsync: jest.Mock<Promise<void>, []>;
  } = {
    isEnabled: enabled,
    updateId: null,
    runtimeVersion: 'fp-banner-test',
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    emergencyLaunchReason: null,
    manifest: {},
    checkForUpdateAsync: jest.fn(
      async (): Promise<Updates.UpdateCheckResult> =>
        enabled
          ? {
              isAvailable: true,
              manifest: manifest as unknown as Updates.Manifest,
              isRollBackToEmbedded: false,
              reason: undefined,
            }
          : {
              isAvailable: false,
              manifest: undefined,
              isRollBackToEmbedded: false,
              reason: Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
            },
    ),
    fetchUpdateAsync: jest.fn(
      async (): Promise<Updates.UpdateFetchResult> =>
        enabled
          ? {
              isNew: true,
              manifest: manifest as unknown as Updates.Manifest,
              isRollBackToEmbedded: false,
            }
          : {
              isNew: false,
              manifest: undefined,
              isRollBackToEmbedded: false,
            },
    ),
    reloadAsync: jest.fn(async () => undefined),
  };

  const controller = createDogfoodOtaController({
    isDev: false,
    updates,
    provenanceBridge: createMemoryOutpostBuildProvenanceBridge({
      nativeGitSha: '0000000111111122222223333333444444455555',
      buildChannel: enabled ? 'dogfood' : 'release',
    }),
  });
  if (enabled) {
    await controller.checkForUpdate({ force: true });
  }
  return { controller, updates };
}

function createFakeAppStateSource() {
  let state: 'active' | 'inactive' | 'background' = 'active';
  const listeners = new Set<(next: 'active' | 'inactive' | 'background') => void>();
  return {
    source: {
      getCurrentState: () => state,
      subscribe: (listener: (next: 'active' | 'inactive' | 'background') => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    emit(next: 'active' | 'inactive' | 'background') {
      state = next;
      for (const listener of [...listeners]) {
        listener(next);
      }
    },
  };
}

describe('DogfoodOtaUpdateBanner and shared useGuardedUpdateReload', () => {
  it('renders subtle dismissible banner in light and dark modes when ready, signed in, and unlocked', async () => {
    const { controller, updates } = await createReadyOtaFixture();
    const registry = createDirtyDraftRegistry();

    const lightView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders initialMode="light" authSession={makeSignedInSession()}>
          <DogfoodOtaUpdateBanner controller={controller} registry={registry} />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('dogfood-ota-update-banner')).toBeTruthy();
    expect(screen.getByText('Update ready — Tap to reload')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-dismiss'));
    expect(screen.queryByTestId('dogfood-ota-update-banner')).toBeNull();
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    await lightView.unmount();

    const darkFixture = await createReadyOtaFixture();
    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders initialMode="dark" authSession={makeSignedInSession()}>
          <DogfoodOtaUpdateBanner controller={darkFixture.controller} registry={registry} />
        </RootProviders>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('dogfood-ota-update-banner')).toBeTruthy();
    expect(screen.getByText('Update ready — Tap to reload')).toBeTruthy();
  });

  it('never renders on public/disabled builds, unauthenticated AuthGate states, or while AppLock overlay is active', async () => {
    const disabledFixture = await createReadyOtaFixture({ enabled: false });
    const readyFixture = await createReadyOtaFixture({ enabled: true });
    const registry = createDirtyDraftRegistry();

    // 1. Public/disabled build
    const view1 = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={makeSignedInSession()}>
          <DogfoodOtaUpdateBanner controller={disabledFixture.controller} registry={registry} />
        </RootProviders>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('dogfood-ota-update-banner')).toBeNull();
    await view1.unmount();

    // 2. Signed out (AuthGate)
    const view2 = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders
          authSession={makeSignedInSession({ status: 'signed_out', reason: 'initial' })}
        >
          <DogfoodOtaUpdateBanner controller={readyFixture.controller} registry={registry} />
        </RootProviders>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('dogfood-ota-update-banner')).toBeNull();
    await view2.unmount();

    // 3. AppLock overlay active
    const view3 = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={makeSignedInSession()}>
          <AppLockOverlayContext.Provider value={true}>
            <DogfoodOtaUpdateBanner controller={readyFixture.controller} registry={registry} />
          </AppLockOverlayContext.Provider>
        </RootProviders>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('dogfood-ota-update-banner')).toBeNull();
    await view3.unmount();
  });

  it('prompts with shared ConfirmSheet when multiple editors remain dirty, defers on cancel, and reloads on confirm', async () => {
    const { controller, updates } = await createReadyOtaFixture();
    const registry = createDirtyDraftRegistry();

    registry.register({
      id: 'mail-1',
      host: 'mail_composer',
      getStatus: () => ({ label: 'Mail draft', dirty: true }),
      flushBeforeReload: async () => ({
        label: 'Mail draft',
        dirty: true,
        reason: 'Could not save draft',
      }),
    });
    registry.register({
      id: 'scratchpad-1',
      host: 'scratchpad',
      dedupeKey: 'scratchpad',
      getStatus: () => ({ label: 'Scratchpad', dirty: true }),
      flushBeforeReload: async () => ({
        label: 'Scratchpad',
        dirty: true,
        reason: 'Not saved',
      }),
    });

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={makeSignedInSession()}>
          <DogfoodOtaUpdateBanner controller={controller} registry={registry} />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));

    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    expect(screen.getByText(/Mail draft and Scratchpad/)).toBeTruthy();
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    // Cancel ("Keep editing") defers reload cleanly
    await fireEvent.press(screen.getByTestId('dogfood-ota-reload-confirm-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
    });
    expect(updates.reloadAsync).not.toHaveBeenCalled();

    // Tap again and confirm ("Reload anyway")
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('dogfood-ota-reload-confirm-confirm'));

    await waitFor(() => {
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
  });

  it('aborts reload when AppLockGate activates while async draft flush is running', async () => {
    const { controller, updates } = await createReadyOtaFixture();
    const registry = createDirtyDraftRegistry();
    const flushDeferred = createDeferred<{ label: string; dirty: boolean }>();

    registry.register({
      id: 'drive-md',
      host: 'drive_markdown',
      getStatus: () => ({ label: 'Notes.md', dirty: true }),
      flushBeforeReload: () => flushDeferred.promise,
    });

    const appState = createFakeAppStateSource();
    const appLock = createAppLockController({
      authenticator: {
        getEnrolledLevel: async () => 2,
        authenticate: async () => ({ success: false, error: 'user_cancel' }),
      },
      isSignedIn: () => true,
      initialState: {
        hydrated: true,
        enabled: true,
        timeoutSeconds: 60,
        locked: false,
        shieldVisible: false,
      },
      now: () => 10_000,
    });
    expect(appLock.getSnapshot().enabled).toBe(true);
    expect(appLock.getSnapshot().locked).toBe(false);

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={makeSignedInSession()}>
          <AppLockGate controller={appLock} signedIn appStateSource={appState.source}>
            <DogfoodOtaUpdateBanner
              controller={controller}
              registry={registry}
              appLockController={appLock}
            />
          </AppLockGate>
        </RootProviders>
      </SafeAreaProvider>,
    );

    // Start guarded reload -> async flush is now pending
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));

    // App backgrounds -> AppLockGate shield activates while flush is still awaiting
    await act(async () => {
      appState.emit('background');
    });
    expect(screen.getByTestId('app-lock-privacy-shield')).toBeTruthy();

    // Now the async flush finishes cleanly -> MUST NOT call reloadAsync!
    await act(async () => {
      flushDeferred.resolve({ label: 'Notes.md', dirty: false });
      await flushDeferred.promise;
    });

    expect(updates.reloadAsync).not.toHaveBeenCalled();
    expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
  });

  it('aborts reload when auth state drops while ConfirmSheet is open before confirmation', async () => {
    const { controller, updates } = await createReadyOtaFixture();
    const registry = createDirtyDraftRegistry();
    registry.register({
      id: 'note-1',
      host: 'note_editor',
      getStatus: () => ({ label: 'Note "Draft"', dirty: true }),
      flushBeforeReload: async () => ({
        label: 'Note "Draft"',
        dirty: true,
        reason: 'Could not save',
      }),
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={makeSignedInSession()}>
          <DogfoodOtaUpdateBanner controller={controller} registry={registry} />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });

    // Session transitions to signed_out while ConfirmSheet is open
    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders
          authSession={makeSignedInSession({ status: 'signed_out', reason: 'initial' })}
        >
          <DogfoodOtaUpdateBanner controller={controller} registry={registry} />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();
      expect(screen.queryByTestId('dogfood-ota-update-banner')).toBeNull();
    });
    expect(updates.reloadAsync).not.toHaveBeenCalled();
  });

  it('supports standalone User Settings reload button via shared useGuardedUpdateReload hook (#1566 contract)', async () => {
    const { controller, updates } = await createReadyOtaFixture();
    const registry = createDirtyDraftRegistry();
    let flushCount = 0;
    let isDirty = true;

    registry.register({
      id: 'task-1',
      host: 'task_detail',
      getStatus: () => ({ label: 'Task description', dirty: isDirty }),
      flushBeforeReload: async () => {
        flushCount += 1;
        isDirty = false;
        return { label: 'Task description', dirty: false };
      },
    });

    function SettingsReloadControl({
      ota,
      draftRegistry,
    }: {
      readonly ota: DogfoodOtaController;
      readonly draftRegistry: DirtyDraftRegistry;
    }) {
      const guarded = useGuardedUpdateReload({
        controller: ota,
        registry: draftRegistry,
        confirmTestID: 'settings-reload-confirm',
      });
      return (
        <>
          <Pressable
            testID="settings-reload-button"
            disabled={guarded.busy}
            onPress={() => void guarded.requestReload()}
          >
            <Text>Reload to apply update</Text>
          </Pressable>
          <GuardedReloadConfirmSheet {...guarded.confirmSheetProps} />
        </>
      );
    }

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={makeSignedInSession()}>
          <SettingsReloadControl ota={controller} draftRegistry={registry} />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('settings-reload-button'));

    await waitFor(() => {
      expect(flushCount).toBe(1);
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
  });

  it('renders cleanly on tablet flat surface (effectiveSurface="flat") in Light and Dark modes', async () => {
    const dimSpy = jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 2,
      fontScale: 1,
    });
    const registry = createDirtyDraftRegistry();
    try {
      for (const mode of ['light', 'dark'] as const) {
        const { controller } = await createReadyOtaFixture();
        const view = await render(
          <SafeAreaProvider
            initialMetrics={{
              frame: { x: 0, y: 0, width: 1024, height: 768 },
              insets: { top: 24, left: 0, right: 0, bottom: 20 },
            }}
          >
            <RootProviders initialMode={mode} authSession={makeSignedInSession()}>
              <DogfoodOtaUpdateBanner controller={controller} registry={registry} />
            </RootProviders>
          </SafeAreaProvider>,
        );
        expect(screen.getByTestId('dogfood-ota-update-banner')).toBeTruthy();
        expect(screen.getByText('Update ready — Tap to reload')).toBeTruthy();
        await view.unmount();
      }
    } finally {
      dimSpy.mockRestore();
    }
  });

  it('blocks reload if AppLock activates on the exact tick user presses Confirm in ConfirmSheet', async () => {
    const { controller, updates } = await createReadyOtaFixture();
    const registry = createDirtyDraftRegistry();
    registry.register({
      id: 'mail-race',
      host: 'mail_composer',
      getStatus: () => ({ label: 'Mail draft', dirty: true }),
      flushBeforeReload: async () => ({
        label: 'Mail draft',
        dirty: true,
        reason: 'Could not save draft',
      }),
    });

    const appState = createFakeAppStateSource();
    const appLock = createAppLockController({
      authenticator: {
        getEnrolledLevel: async () => 2,
        authenticate: async () => ({ success: false, error: 'user_cancel' }),
      },
      isSignedIn: () => true,
      initialState: {
        hydrated: true,
        enabled: true,
        timeoutSeconds: 60,
        locked: false,
        shieldVisible: false,
      },
      now: () => 10_000,
    });

    let latestConfirm: (() => void | Promise<void>) | null = null;
    function ConfirmRaceHarness() {
      const guarded = useGuardedUpdateReload({
        controller,
        registry,
        appLockController: appLock,
      });
      latestConfirm = guarded.confirmSheetProps.onConfirm;
      return (
        <>
          <Pressable
            testID="race-trigger"
            onPress={() => void guarded.requestReload()}
          >
            <Text>Trigger</Text>
          </Pressable>
          <GuardedReloadConfirmSheet {...guarded.confirmSheetProps} />
        </>
      );
    }

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={makeSignedInSession()}>
          <AppLockGate controller={appLock} signedIn appStateSource={appState.source}>
            <ConfirmRaceHarness />
          </AppLockGate>
        </RootProviders>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('race-trigger'));
    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });

    // Simulate AppLock activating synchronously right as onConfirm executes before React unmounts ConfirmSheet
    await act(async () => {
      appState.emit('background');
      await latestConfirm?.();
    });

    expect(updates.reloadAsync).not.toHaveBeenCalled();
  });

  it('updates screen reader label and isFlushing while saving, and opens ConfirmSheet if edits arrive mid-flush', async () => {
    const { controller, updates } = await createReadyOtaFixture();
    const registry = createDirtyDraftRegistry();
    const flushDeferred = createDeferred<{ label: string; dirty: boolean }>();
    let editedMidFlush = false;

    registry.register({
      id: 'note-mid-flush',
      host: 'note_editor',
      getStatus: () => ({
        label: 'Note "Draft"',
        dirty: editedMidFlush,
        reason: editedMidFlush ? 'Unsaved edits' : null,
      }),
      flushBeforeReload: () => flushDeferred.promise,
    });

    const seenFlushingStates: boolean[] = [];
    function FlushingObserver() {
      const guarded = useGuardedUpdateReload({
        controller,
        registry,
        abortIfBannerDismissed: true,
      });
      seenFlushingStates.push(guarded.isFlushing);
      return null;
    }

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={makeSignedInSession()}>
          <FlushingObserver />
          <DogfoodOtaUpdateBanner controller={controller} registry={registry} />
        </RootProviders>
      </SafeAreaProvider>,
    );

    const pressable = screen.getByTestId('dogfood-ota-update-banner-press');
    expect(pressable.props.accessibilityLabel).toBe('Update ready — Tap to reload');

    await fireEvent.press(pressable);

    await waitFor(() => {
      expect(screen.getByText('Saving changes before reload…')).toBeTruthy();
      expect(screen.getByTestId('dogfood-ota-update-banner-press').props.accessibilityLabel).toBe(
        'Saving changes before reload…',
      );
    });

    // Simulate user typing new text while the async flush is still awaiting
    editedMidFlush = true;
    await act(async () => {
      flushDeferred.resolve({ label: 'Note "Draft"', dirty: false });
      await flushDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId('dogfood-ota-reload-confirm')).toBeTruthy();
    });
    expect(updates.reloadAsync).not.toHaveBeenCalled();
    expect(seenFlushingStates).toContain(false);
  });

  it('cancels banner reload when user dismisses banner mid-flush, while Settings still reloads dismissed update', async () => {
    const { controller, updates } = await createReadyOtaFixture();
    const registry = createDirtyDraftRegistry();
    const flushDeferred = createDeferred<{ label: string; dirty: boolean }>();

    registry.register({
      id: 'mail-1',
      host: 'mail_composer',
      getStatus: () => ({ label: 'Mail draft', dirty: false }),
      flushBeforeReload: () => flushDeferred.promise,
    });

    function SettingsReloadAfterDismiss() {
      const guarded = useGuardedUpdateReload({
        controller,
        registry,
        confirmTestID: 'settings-after-dismiss-confirm',
      });
      return (
        <Pressable
          testID="settings-after-dismiss-button"
          onPress={() => void guarded.requestReload()}
        >
          <Text>Reload from Settings</Text>
        </Pressable>
      );
    }

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={makeSignedInSession()}>
          <DogfoodOtaUpdateBanner controller={controller} registry={registry} />
          <SettingsReloadAfterDismiss />
        </RootProviders>
      </SafeAreaProvider>,
    );

    // Tap banner to start async flush
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-press'));
    await waitFor(() => {
      expect(screen.getByText('Saving changes before reload…')).toBeTruthy();
    });

    // User taps Dismiss while flush is still awaiting -> banner hides immediately
    await fireEvent.press(screen.getByTestId('dogfood-ota-update-banner-dismiss'));
    expect(screen.queryByTestId('dogfood-ota-update-banner')).toBeNull();

    // Flush finishes cleanly -> banner reload MUST be cancelled (no reloadAsync!)
    await act(async () => {
      flushDeferred.resolve({ label: 'Mail draft', dirty: false });
      await flushDeferred.promise;
    });
    expect(updates.reloadAsync).not.toHaveBeenCalled();
    expect(screen.queryByTestId('dogfood-ota-reload-confirm')).toBeNull();

    // Settings reload button (abortIfBannerDismissed: false) STILL reloads the dismissed update
    registry.reset();
    await fireEvent.press(screen.getByTestId('settings-after-dismiss-button'));
    await waitFor(() => {
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    });
  });
});
