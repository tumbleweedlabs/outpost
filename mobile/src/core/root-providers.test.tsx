import { createOutpostClient, type OutpostApiClient } from '@outpost/api-client';
import { focusManager, onlineManager, useQueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Appearance, Pressable, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { syncAppIconForTheme } from '../../modules/outpost-app-icon/src';
import { createMemoryOutpostPushBridge } from '../../modules/outpost-push/src';
import type { OutpostAuthStore } from '../auth';
import { AppShell } from '../navigation/AppShell';
import { SHELL_BADGE_QUERY_KEYS } from '../navigation/badge-counts';
import { createAppLockController } from '../security/app-lock';
import { AppLockGate } from '../security/AppLockGate';
import { closeToast, showToast } from '../surfaces';
import { resetTabFocusState, setTabFocused } from '../sync';
import { useTheme } from '../theme';
import { AuthGate } from './auth-gate';
import { AuthorizedImage, clearAuthorizedImageCache } from './AuthorizedImage';
import type {
  AuthSessionProvider,
  ForegroundAppState,
  ForegroundLifecycleListener,
  ForegroundLifecycleSource,
} from './contracts';
import {
  DELTA_BACKED_QUERY_STALE_TIME_MS,
  OFFLINE_PERSISTED_QUERY_GC_TIME_MS,
  RootProviders,
} from './root-providers';
import type { UiShellPort } from './runtime/ports';
import {
  createStaticWorkspaceRuntime,
  useSignedInSession,
  useWorkspaceSelector,
} from './runtime-react';

jest.mock('../../modules/outpost-app-icon/src', () => ({
  syncAppIconForTheme: jest.fn(async () => undefined),
  useIsAppIconSyncDeferred: () => false,
}));

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, right: 0, bottom: 34, left: 0 },
};

function createFakeForegroundSource(initial: ForegroundAppState = 'foreground') {
  let state = initial;
  const listeners = new Set<ForegroundLifecycleListener>();
  const source: ForegroundLifecycleSource = {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    source,
    emit(next: ForegroundAppState) {
      state = next;
      for (const listener of [...listeners]) listener(next);
    },
  };
}

function makeSignedInSession(): AuthSessionProvider {
  return {
    state: {
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.test',
      familyId: 'fam_static_1',
      userId: 'usr_1',
      protocolStatus: 'compatible',
      capabilities: [],
    },
    getAccessToken: async () => 'tok_static_1',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'tok_static_2',
      accessExpiresAt: '2026-12-31T00:00:00Z',
    }),
    signOut: async () => undefined,
  };
}

describe('RootProviders thin React shell adapter', () => {
  afterEach(() => {
    closeToast();
    resetTabFocusState();
    clearAuthorizedImageCache();
    jest.clearAllMocks();
  });

  it('supports static test-prop mode with QueryClient defaults, injected adapters, ToastHost, and Appearance.setColorScheme sync', async () => {
    const colorSchemeSpy = jest
      .spyOn(Appearance, 'setColorScheme')
      .mockImplementation(() => undefined);
    const authSession = makeSignedInSession();
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: authSession.getAccessToken },
    });

    let observedClient: OutpostApiClient | null = null;
    let observedAuthStore: OutpostAuthStore | null = null;
    let queryDefaults: ReturnType<ReturnType<typeof useQueryClient>['getDefaultOptions']> | null =
      null;

    function Probe() {
      const qc = useQueryClient();
      const { mode, setMode } = useTheme();
      const session = useSignedInSession();
      observedClient = session.apiClient;
      observedAuthStore = useWorkspaceSelector((s) => s.authStore);
      queryDefaults = qc.getDefaultOptions();
      return (
        <View>
          <Text testID="theme-mode">{mode}</Text>
          <Pressable testID="set-dark" onPress={() => setMode('dark')} />
          <Pressable testID="set-system" onPress={() => setMode('system')} />
        </View>
      );
    }

    const view = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={authSession} apiClient={apiClient} initialMode="light">
          <Probe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(observedClient).toBe(apiClient);
    expect(observedAuthStore).not.toBeNull();
    expect(observedAuthStore!.state).toEqual(authSession.state);
    expect(await observedAuthStore!.getAccessToken()).toBe('tok_static_1');
    expect(queryDefaults!.queries?.gcTime).toBe(OFFLINE_PERSISTED_QUERY_GC_TIME_MS);
    const staleTime = queryDefaults!.queries?.staleTime;
    expect(typeof staleTime).toBe('function');
    expect(
      (staleTime as (query: { readonly queryKey: readonly unknown[] }) => number)({
        queryKey: ['mail', 'threads'],
      }),
    ).toBe(DELTA_BACKED_QUERY_STALE_TIME_MS);
    expect(queryDefaults!.queries?.refetchOnWindowFocus).toBe(false);
    expect(colorSchemeSpy).toHaveBeenCalledWith('light');

    await fireEvent.press(screen.getByTestId('set-dark'));
    expect(colorSchemeSpy).toHaveBeenLastCalledWith('dark');
    await fireEvent.press(screen.getByTestId('set-system'));
    expect(colorSchemeSpy).toHaveBeenLastCalledWith('auto');

    await act(async () => {
      showToast({ message: 'Saved draft' });
    });
    expect(screen.getByText('Saved draft')).toBeTruthy();

    await view.unmount();
    colorSchemeSpy.mockRestore();
  });

  it('synthesizes a static authStore adapter from authSession so AuthorizedImage and AuthGate Retry work without an explicit authStore', async () => {
    const refreshSession = jest.fn(async () => ({
      status: 'ok' as const,
      accessToken: 'tok_refreshed_static',
      accessExpiresAt: '2026-12-31T00:00:00Z',
    }));
    const signedInSession: AuthSessionProvider = {
      ...makeSignedInSession(),
      refreshSession,
    };

    const seenAuthHeaders: (string | null)[] = [];
    let fetchAttempt = 0;
    const fetchImpl = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchAttempt += 1;
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get('authorization'));
      if (fetchAttempt === 1) {
        return new Response('expired', { status: 401 });
      }
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }) as unknown as typeof fetch;

    const imageView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={signedInSession}>
          <AuthorizedImage
            testID="static-auth-image"
            uri="/api/v1/contacts/c_1/photo"
            fetchImpl={fetchImpl}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('static-auth-image')).toBeTruthy();
    });
    expect(seenAuthHeaders).toEqual(['Bearer tok_static_1', 'Bearer tok_refreshed_static']);
    expect(refreshSession).toHaveBeenCalledTimes(1);
    await imageView.unmount();

    const retryRefresh = jest.fn(async () => ({
      status: 'app_too_old' as const,
      minMobileProtocolRevision: 2,
    }));
    const appTooOldSession: AuthSessionProvider = {
      state: {
        status: 'app_too_old',
        instanceUrl: 'https://outpost.example.test',
        minMobileProtocolRevision: 2,
      },
      getAccessToken: async () => null,
      refreshSession: retryRefresh,
      signOut: async () => undefined,
    };

    const gateView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders authSession={appTooOldSession}>
          <AuthGate>
            <Text testID="signed-in-body">Home</Text>
          </AuthGate>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('auth-app-too-old-screen')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('auth-retry-compatibility-button'));
    expect(retryRefresh).toHaveBeenCalledTimes(1);
    await gateView.unmount();
  });

  it('bridges foreground lifecycle and reachability into TanStack Query focusManager and onlineManager', async () => {
    const foreground = createFakeForegroundSource('foreground');
    let observedState = '';
    let observedStatus = '';

    function Probe() {
      observedState = useWorkspaceSelector((s) => s.foregroundState);
      observedStatus = useWorkspaceSelector((s) => s.reachability.status);
      return <Text>{`${observedState}:${observedStatus}`}</Text>;
    }

    const view = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders
          foregroundLifecycleSource={foreground.source}
          reachability={{ status: 'online', lastReachableAt: null, reason: null }}
        >
          <Probe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(focusManager.isFocused()).toBe(true);
    expect(onlineManager.isOnline()).toBe(true);

    await act(async () => foreground.emit('background'));
    expect(observedState).toBe('background');
    expect(focusManager.isFocused()).toBe(false);

    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders
          foregroundLifecycleSource={foreground.source}
          reachability={{ status: 'offline', lastReachableAt: null, reason: 'network_offline' }}
        >
          <Probe />
        </RootProviders>
      </SafeAreaProvider>,
    );
    expect(observedStatus).toBe('offline');
    expect(onlineManager.isOnline()).toBe(false);

    await view.unmount();
  });

  it('attaches/detaches UiShellPort cleanly across Fast Refresh without disposing runtime or clearing QueryClient, and guards iOS app icon sync', async () => {
    const attachSpy = jest.fn();
    const detachSpy = jest.fn();
    const disposeSpy = jest.fn(async () => undefined);
    let attachedShell: UiShellPort | null = null;

    const runtime = createStaticWorkspaceRuntime({
      phase: { kind: 'booting' },
      attachForeground: (shell) => {
        attachedShell = shell;
        attachSpy(shell);
        return () => {
          detachSpy();
          attachedShell = null;
        };
      },
      dispose: disposeSpy,
    });
    runtime.getQueryClient().setQueryData(['mail', 'threads'], ['cached_thread_1']);

    function ThemeProbe() {
      const { paletteId, mode, setPaletteId, setMode } = useTheme();
      const ready = useWorkspaceSelector((s) => s.splashReleased);
      return (
        <View>
          <Text testID="theme-state">{`${paletteId}:${mode}:${ready}`}</Text>
          <Pressable testID="pick-cobalt" onPress={() => setPaletteId('cobalt')} />
          <Pressable testID="toggle-dark" onPress={() => setMode('dark')} />
        </View>
      );
    }

    const view1 = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders runtime={runtime} pushBridge={createMemoryOutpostPushBridge()}>
          <ThemeProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(attachSpy).toHaveBeenCalledTimes(1);
    const observedApps: (string | null)[] = [];
    const unsubApp = attachedShell!.subscribeActiveApp((app) => observedApps.push(app));
    setTabFocused('mail', true);
    setTabFocused('mail', false);
    setTabFocused('drive', true);
    expect(attachedShell!.getActiveApp()).toBe('drive');
    expect(observedApps).toEqual(['email', null, 'drive']);
    unsubApp();

    await act(async () => {
      attachedShell!.applyTheme({ paletteId: 'evergreen', mode: 'light' });
      runtime.setPhase({ kind: 'signed_out', reason: 'initial' });
    });
    expect(screen.getByTestId('theme-state').props.children).toBe('evergreen:light:true');
    await fireEvent.press(screen.getByTestId('toggle-dark'));
    expect(syncAppIconForTheme).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('pick-cobalt'));
    expect(syncAppIconForTheme).toHaveBeenCalledTimes(1);
    expect(syncAppIconForTheme).toHaveBeenCalledWith('cobalt', 'system');

    await act(async () => {
      attachedShell!.resetTheme();
      attachedShell!.resetOnWipe();
    });
    expect(screen.getByTestId('theme-state').props.children).toBe('graphite:system:true');
    expect(syncAppIconForTheme).toHaveBeenCalledTimes(1);

    // Fast Refresh unmount calls ONLY detach(), keeping runtime & QueryClient cache intact.
    await view1.unmount();
    expect(detachSpy).toHaveBeenCalledTimes(1);
    expect(disposeSpy).not.toHaveBeenCalled();
    expect(runtime.getQueryClient().getQueryData(['mail', 'threads'])).toEqual(['cached_thread_1']);

    const view2 = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders runtime={runtime} pushBridge={createMemoryOutpostPushBridge()}>
          <ThemeProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );
    expect(attachSpy).toHaveBeenCalledTimes(2);
    await view2.unmount();
    expect(detachSpy).toHaveBeenCalledTimes(2);
    runtime.getQueryClient().clear();
  });

  it('wires AuthGate, AppLockGate, StorageStartupErrorBanner, useOfflineIndicatorSlot, and private tapRouter -> ForegroundPushBannerHost', async () => {
    const pushBridge = createMemoryOutpostPushBridge();
    const handleTap = jest.fn(async () => ({ handled: true, outcome: 'navigated' as const }));
    const retryStartupStorage = jest.fn();
    let resolveAuth!: (result: { readonly success: boolean }) => void;
    const authPromise = new Promise<{ readonly success: boolean }>((resolve) => {
      resolveAuth = resolve;
    });
    const appLock = createAppLockController({
      authenticator: {
        getEnrolledLevel: jest.fn(async () => 2),
        authenticate: jest.fn(() => authPromise),
      },
    });
    appLock.primeFromSharedMetadata(true);

    const runtime = createStaticWorkspaceRuntime({
      phase: { kind: 'booting' },
      appLock,
      retryStartupStorage,
      attachForeground: (shell) => {
        shell.onBindTapRouter?.({ handleTap } as never);
        return () => shell.onBindTapRouter?.(null);
      },
    });

    function ShellProbe() {
      return (
        <AppLockGate>
          <AuthGate loadingFallback={<Text testID="auth-loading">booting</Text>}>
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <Text testID="signed-in-home">Inbox</Text>
            </AppShell>
          </AuthGate>
        </AppLockGate>
      );
    }

    const view = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <RootProviders runtime={runtime} pushBridge={pushBridge}>
          <ShellProbe />
        </RootProviders>
      </SafeAreaProvider>,
    );

    try {
      expect(screen.getByTestId('auth-loading')).toBeTruthy();

      await act(async () => {
        runtime.setSnapshot({
          phase: { kind: 'locked_credentials' },
          authState: { status: 'signed_out', reason: 'initial' },
        });
      });
      expect(screen.getByTestId('auth-temporarily-unavailable-screen')).toBeTruthy();

      await act(async () => {
        runtime.setPhase({ kind: 'signed_out', reason: 'unreadable_credentials' });
      });
      expect(screen.getByTestId('auth-unreadable-credentials-screen')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('auth-sign-in-again-button'));
      expect(screen.getByTestId('auth-address-screen')).toBeTruthy();

      await act(async () => {
        runtime.setPhase({ kind: 'app_too_old', instanceUrl: 'https://outpost.example.test' });
      });
      expect(screen.getByTestId('auth-app-too-old-screen')).toBeTruthy();

      const qc = runtime.getQueryClient();
      qc.setQueryData(SHELL_BADGE_QUERY_KEYS.preferences, {
        badge_mode: 'count',
        calendar_timezone: 'UTC',
      });
      qc.setQueryData(SHELL_BADGE_QUERY_KEYS.mailAccounts, [
        { id: 'acc_1', include_in_all_inboxes: true },
      ]);
      qc.setQueryData(SHELL_BADGE_QUERY_KEYS.mailFolders, [
        { account_id: 'acc_1', role: 'inbox', unread_count: 3 },
      ]);
      qc.setQueryData(SHELL_BADGE_QUERY_KEYS.taskCounts('UTC'), { today_count: 2 });

      const scope = {
        instanceUrl: 'https://outpost.example.test',
        familyId: 'fam_1',
        userId: 'usr_1',
      };
      await act(async () => {
        runtime.setPhase({
          kind: 'storage_error',
          scope,
          session: {
            scope,
            apiClient: null as never,
            apiFetch: globalThis.fetch,
            refreshAccessTokenOn401: async () => null,
            userProfile: null,
            queueRegistry: null as never,
            intakeStore: null as never,
            driveFolderSnapshotPublisher: null as never,
          },
          error: {
            message: 'SQLite disk I/O error',
            stage: 'open_storage',
            occurredAt: '2026-12-30T00:00:00Z',
            attemptCount: 1,
          },
        });
      });

      // While AppLock is active on a signed-in storage_error phase, privacy shield hides
      // the shell and ForegroundPushBannerHost stays suppressed.
      expect(screen.getByTestId('app-lock-privacy-shield')).toBeTruthy();
      await act(async () => {
        pushBridge.emitForegroundPushAlert({
          eventType: 'mail',
          reference: 'msg_suppressed_while_locked',
          title: 'Suppressed',
          body: 'Hidden behind App Lock',
          receivedAt: '2026-12-30T00:00:30Z',
        });
      });
      expect(screen.queryByTestId('foreground-push-banner')).toBeNull();

      // After unlocking AppLock via Unlock button, signed-in shell + StorageStartupErrorBanner
      // appear in the offline indicator slot, Retry fires runtime.retryStartupStorage, and
      // foreground push alerts render & route taps via the runtime's private tapRouter binding.
      await act(async () => {
        resolveAuth({ success: true });
      });
      await fireEvent.press(screen.getByTestId('app-lock-unlock-button'));
      await waitFor(() => expect(appLock.isLocked()).toBe(false));

      expect(screen.getByTestId('signed-in-home')).toBeTruthy();
      expect(screen.getByTestId('shell-offline-indicator-slot')).toBeTruthy();
      expect(screen.getByTestId('storage-startup-error-banner')).toBeTruthy();
      await waitFor(() => expect(pushBridge.getBadgeCountSnapshot()).toBe(5));
      await fireEvent.press(screen.getByTestId('storage-startup-error-retry'));
      expect(retryStartupStorage).toHaveBeenCalledTimes(1);

      await act(async () => {
        pushBridge.emitForegroundPushAlert({
          eventType: 'mail',
          reference: 'msg_banner_1',
          title: 'Maya Lin',
          body: 'Launch checklist ready',
          receivedAt: '2026-12-30T00:01:00Z',
        });
      });
      await fireEvent.press(await screen.findByTestId('foreground-push-banner-pressable'));
      expect(handleTap).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'mail',
          reference: 'msg_banner_1',
          source: 'foreground_banner',
        }),
      );
    } finally {
      resolveAuth({ success: true });
      await view.unmount();
      runtime.getQueryClient().clear();
    }
  });
});
