import type { OutpostApiClient } from '@outpost/api-client';
import { act, render, screen } from '@testing-library/react-native';
import React, { useState } from 'react';
import { Text } from 'react-native';

import type {
  AuthSignOutController,
  OutpostAuthStore,
  PreFirstPaintAppearanceStore,
} from '../auth';
import type { FilesProviderController } from '../files-provider';
import type { PushManager } from '../notifications/push-manager';
import type { PendingChangesEngine } from '../queue/engine';
import type { AppLockController } from '../security/app-lock';
import type { DurableWave2StagingStore } from '../storage/durable-wave2-staging';
import type { MobileStorage } from '../storage/storage';
import type { MobileSyncEngine } from '../sync/engine';
import type { DogfoodOtaController } from '../updates/dogfood-ota-controller';
import type { CoreRuntimeContextValue } from './contracts';
import * as coreIndex from './index';
import {
  CoreRuntimeContext,
  MobileRuntimeProvider,
  useMobileRuntime,
  useOptionalMobileRuntime,
  type MobileRuntimeContextValue,
} from './mobile-runtime-context';
import {
  useAuthSession,
  useCoreRuntime,
  useForegroundEffect,
  useForegroundLifecycle,
  useInstanceReachability,
  useOptionalCoreRuntime,
  useOutpostApiClient,
  useTerminalWipe,
} from './root-providers';
import {
  WorkspaceRuntimeProvider,
  createStaticWorkspaceRuntime,
  useActiveWorkspace,
  useOptionalActiveWorkspace,
  useOptionalSignedInSession,
  useOptionalWorkspaceRuntime,
  useOptionalWorkspaceSelector,
  useSignedInSession,
  useWorkspaceRuntime,
  useWorkspaceSelector,
  type ActiveWorkspace,
  type MobileWorkspaceRuntime,
  type SignedInSession,
  type StartupStorageError,
  type WorkspacePhase,
} from './runtime-react';

class ErrorBoundary extends React.Component<
  { readonly children: React.ReactNode; readonly onError: (error: Error) => void },
  { readonly error: Error | null }
> {
  override state: { readonly error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(error: Error) {
    this.props.onError(error);
  }

  override render() {
    if (this.state.error) {
      return <Text testID="error-message">{this.state.error.message}</Text>;
    }
    return this.props.children;
  }
}

describe('runtime-react', () => {
  describe('WorkspaceRuntimeProvider & runtime access hooks', () => {
    it('returns null from useOptionalWorkspaceRuntime and throws from useWorkspaceRuntime outside any provider', async () => {
      let optionalObserved: MobileWorkspaceRuntime | null | undefined;
      function OptionalProbe() {
        optionalObserved = useOptionalWorkspaceRuntime();
        return <Text testID="optional">{optionalObserved ? 'present' : 'absent'}</Text>;
      }

      await render(<OptionalProbe />);
      expect(screen.getByTestId('optional')).toHaveTextContent('absent');
      expect(optionalObserved).toBeNull();

      let caughtError: Error | null = null;
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        function RequiredProbe() {
          useWorkspaceRuntime();
          return <Text>never</Text>;
        }
        await render(
          <ErrorBoundary
            onError={(error) => {
              caughtError = error;
            }}
          >
            <RequiredProbe />
          </ErrorBoundary>,
        );
      } finally {
        consoleErrorSpy.mockRestore();
      }

      expect(screen.getByTestId('error-message')).toHaveTextContent(
        'useWorkspaceRuntime must be used within WorkspaceRuntimeProvider',
      );
      expect(caughtError).toBeInstanceOf(Error);
    });

    it('provides the runtime and delegates lifecycle actions through createStaticWorkspaceRuntime', async () => {
      const signOut = jest.fn(async () => undefined);
      const refreshUserProfile = jest.fn(async () => true);
      const retryCredentialUnlock = jest.fn(async () => undefined);
      const retryStartupStorage = jest.fn();
      const runtime = createStaticWorkspaceRuntime({
        signOut,
        refreshUserProfile,
        retryCredentialUnlock,
        retryStartupStorage,
      });

      let requiredObserved: MobileWorkspaceRuntime | null = null;
      let optionalObserved: MobileWorkspaceRuntime | null = null;
      function Probe() {
        requiredObserved = useWorkspaceRuntime();
        optionalObserved = useOptionalWorkspaceRuntime();
        return <Text testID="runtime-ready">{requiredObserved ? 'present' : 'absent'}</Text>;
      }

      await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <Probe />
        </WorkspaceRuntimeProvider>,
      );

      expect(screen.getByTestId('runtime-ready')).toHaveTextContent('present');
      expect(requiredObserved).toBe(runtime);
      expect(optionalObserved).toBe(runtime);

      await act(async () => {
        await requiredObserved!.signOut();
        const refreshed = await requiredObserved!.refreshUserProfile();
        expect(refreshed).toBe(true);
        await requiredObserved!.retryCredentialUnlock();
        requiredObserved!.retryStartupStorage();
      });

      expect(signOut).toHaveBeenCalledTimes(1);
      expect(refreshUserProfile).toHaveBeenCalledTimes(1);
      expect(retryCredentialUnlock).toHaveBeenCalledTimes(1);
      expect(retryStartupStorage).toHaveBeenCalledTimes(1);
    });
  });

  describe('selector, signed-in session & active workspace hooks', () => {
    it('returns null from optional hooks outside any provider without calling selector', async () => {
      const selector = jest.fn((snap) => snap.phase.kind);
      let optionalPhase: string | null | undefined;
      let optionalSession: SignedInSession | null | undefined;
      let optionalWorkspace: ActiveWorkspace | null | undefined;

      function Probe() {
        optionalPhase = useOptionalWorkspaceSelector(selector);
        optionalSession = useOptionalSignedInSession();
        optionalWorkspace = useOptionalActiveWorkspace();
        return <Text testID="absent-state">none</Text>;
      }

      await render(<Probe />);
      expect(screen.getByTestId('absent-state')).toHaveTextContent('none');
      expect(selector).not.toHaveBeenCalled();
      expect(optionalPhase).toBeNull();
      expect(optionalSession).toBeNull();
      expect(optionalWorkspace).toBeNull();
    });

    it('tracks 3-layer phase projections across booting -> signed_in_hydrating -> storage_error -> ready -> signed_out', async () => {
      const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
      const syncEngine = { catchUpNow: jest.fn() } as unknown as MobileSyncEngine;
      const scope = {
        instanceUrl: 'https://outpost.example.test',
        familyId: 'fam_1',
        userId: 'usr_1',
      };
      const session = createStaticWorkspaceRuntime({
        signedInSession: { scope, apiClient },
      }).getSnapshot().signedInSession!;
      const workspace = createStaticWorkspaceRuntime({
        signedInSession: session,
        activeWorkspace: { scope, syncEngine },
      }).getSnapshot().activeWorkspace!;
      const storageError: StartupStorageError = {
        message: 'SQLite disk I/O error',
        code: 'SQLITE_IOERR',
        stage: 'open_storage',
        occurredAt: '2026-12-30T19:00:00Z',
        attemptCount: 1,
      };

      const runtime = createStaticWorkspaceRuntime({ phase: { kind: 'booting' } });

      let lastSession: SignedInSession | null = null;
      let lastWorkspace: ActiveWorkspace | null = null;
      function Probe() {
        const phaseKind = useWorkspaceSelector((snap) => snap.phase.kind);
        const splashReleased = useWorkspaceSelector((snap) => snap.splashReleased);
        lastSession = useOptionalSignedInSession();
        lastWorkspace = useOptionalActiveWorkspace();
        return (
          <Text testID="phase-summary">
            {`${phaseKind}|splash=${String(splashReleased)}|session=${lastSession ? 'yes' : 'no'}|workspace=${lastWorkspace ? 'yes' : 'no'}`}
          </Text>
        );
      }

      await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <Probe />
        </WorkspaceRuntimeProvider>,
      );

      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'booting|splash=false|session=no|workspace=no',
      );

      const transition = async (nextPhase: WorkspacePhase) => {
        await act(async () => {
          runtime.setPhase(nextPhase);
        });
      };

      await transition({ kind: 'signed_in_hydrating', scope, session });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'signed_in_hydrating|splash=true|session=yes|workspace=no',
      );
      expect(lastSession).toBe(session);

      await transition({ kind: 'storage_error', scope, session, error: storageError });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'storage_error|splash=true|session=yes|workspace=no',
      );
      expect(lastSession).toBe(session);
      expect(lastWorkspace).toBeNull();

      await transition({ kind: 'ready', scope, session, workspace });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'ready|splash=true|session=yes|workspace=yes',
      );
      expect(lastWorkspace).toBe(workspace);

      await transition({ kind: 'signed_out', reason: 'user_sign_out' });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'signed_out|splash=true|session=no|workspace=no',
      );
    });

    it('throws from useSignedInSession when signed out and from useActiveWorkspace when not ready', async () => {
      const signedOutRuntime = createStaticWorkspaceRuntime({
        phase: { kind: 'signed_out', reason: 'initial' },
      });
      const hydratingRuntime = createStaticWorkspaceRuntime({
        signedInSession: {
          scope: { instanceUrl: 'https://outpost.example.test', familyId: 'fam_1', userId: null },
        },
      });
      const readyRuntime = createStaticWorkspaceRuntime({
        activeWorkspace: {
          scope: {
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_1',
            userId: 'usr_1',
          },
        },
      });

      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        function SessionConsumer() {
          const s = useSignedInSession();
          return <Text testID="session-url">{s.scope.instanceUrl}</Text>;
        }
        function WorkspaceConsumer() {
          const w = useActiveWorkspace();
          return <Text testID="workspace-user">{w.scope.userId}</Text>;
        }

        const view1 = await render(
          <WorkspaceRuntimeProvider runtime={signedOutRuntime}>
            <ErrorBoundary onError={() => undefined}>
              <SessionConsumer />
            </ErrorBoundary>
          </WorkspaceRuntimeProvider>,
        );
        expect(screen.getByTestId('error-message')).toHaveTextContent(
          'useSignedInSession requires a signed-in Workspace session',
        );
        await view1.unmount();

        const view2 = await render(
          <WorkspaceRuntimeProvider runtime={hydratingRuntime}>
            <SessionConsumer />
            <ErrorBoundary onError={() => undefined}>
              <WorkspaceConsumer />
            </ErrorBoundary>
          </WorkspaceRuntimeProvider>,
        );
        expect(screen.getByTestId('session-url')).toHaveTextContent('https://outpost.example.test');
        expect(screen.getByTestId('error-message')).toHaveTextContent(
          'useActiveWorkspace requires a ready ActiveWorkspace',
        );
        await view2.unmount();

        const view3 = await render(
          <WorkspaceRuntimeProvider runtime={readyRuntime}>
            <SessionConsumer />
            <WorkspaceConsumer />
          </WorkspaceRuntimeProvider>,
        );
        expect(screen.getByTestId('session-url')).toHaveTextContent('https://outpost.example.test');
        expect(screen.getByTestId('workspace-user')).toHaveTextContent('usr_1');
        await view3.unmount();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    it('avoids unnecessary re-renders for unrelated snapshot changes and stays stable with inline object selectors', async () => {
      const runtime = createStaticWorkspaceRuntime({
        reachability: { status: 'online', lastReachableAt: null, reason: null },
        foregroundState: 'foreground',
      });

      let primitiveRenders = 0;
      function PrimitiveSelectorProbe() {
        primitiveRenders += 1;
        const status = useWorkspaceSelector((snap) => snap.reachability.status);
        return <Text testID="primitive-status">{status}</Text>;
      }

      let derivedRenders = 0;
      function InlineObjectSelectorProbe() {
        derivedRenders += 1;
        const derived = useWorkspaceSelector(
          (snap) => ({
            status: snap.reachability.status,
            phase: snap.phase.kind,
          }),
          (a, b) => a.status === b.status && a.phase === b.phase,
        );
        return <Text testID="derived-status">{`${derived.phase}:${derived.status}`}</Text>;
      }

      let unmemoizedInlineRenders = 0;
      function UnmemoizedInlineObjectProbe() {
        unmemoizedInlineRenders += 1;
        const derived = useWorkspaceSelector((snap) => ({
          phase: snap.phase.kind,
        }));
        return <Text testID="unmemoized-phase">{derived.phase}</Text>;
      }

      await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <PrimitiveSelectorProbe />
          <InlineObjectSelectorProbe />
          <UnmemoizedInlineObjectProbe />
        </WorkspaceRuntimeProvider>,
      );

      expect(screen.getByTestId('primitive-status')).toHaveTextContent('online');
      expect(screen.getByTestId('derived-status')).toHaveTextContent('signed_out:online');
      expect(screen.getByTestId('unmemoized-phase')).toHaveTextContent('signed_out');
      const initialPrimitive = primitiveRenders;
      const initialDerived = derivedRenders;
      expect(unmemoizedInlineRenders).toBeLessThanOrEqual(2);

      // Update an unrelated field (`foregroundState`): neither primitive nor custom-equal selector should re-render.
      await act(async () => {
        runtime.setSnapshot((prev) => ({
          ...prev,
          foregroundState: 'background',
        }));
      });

      expect(primitiveRenders).toBe(initialPrimitive);
      expect(derivedRenders).toBe(initialDerived);

      // Update `reachability`: both selectors watching reachability should re-render once.
      await act(async () => {
        runtime.setSnapshot((prev) => ({
          ...prev,
          reachability: { status: 'offline', lastReachableAt: null, reason: 'network_offline' },
        }));
      });

      expect(screen.getByTestId('primitive-status')).toHaveTextContent('offline');
      expect(screen.getByTestId('derived-status')).toHaveTextContent('signed_out:offline');
      expect(primitiveRenders).toBe(initialPrimitive + 1);
      expect(derivedRenders).toBe(initialDerived + 1);
    });
  });

  describe('bidirectional expand-contract shim: legacy providers -> new hooks', () => {
    function makeLegacyMobileRuntime(
      overrides: Partial<MobileRuntimeContextValue> = {},
    ): MobileRuntimeContextValue {
      return {
        ready: true,
        credentialsTemporarilyUnavailable: false,
        authStore: null,
        signOutController: null,
        storage: null,
        syncEngine: null,
        queueEngine: null,
        queueRegistry: null,
        appearanceCache: null,
        userProfile: null,
        refreshUserProfile: async () => true,
        retryCredentialUnlock: async () => undefined,
        ...overrides,
      };
    }

    it('feeds new runtime, selector, session & active-workspace hooks from standalone legacy MobileRuntimeProvider (e.g. drive-screen.test.tsx shape)', async () => {
      const syncEngine = { catchUpNow: jest.fn() } as unknown as MobileSyncEngine;
      const queueEngine = { flush: jest.fn() } as unknown as PendingChangesEngine;
      const appLock = { isLocked: () => false } as unknown as AppLockController;
      const dogfoodOta = { checkNow: jest.fn() } as unknown as DogfoodOtaController;
      const appearanceCache = { read: jest.fn() } as unknown as PreFirstPaintAppearanceStore;
      const filesProvider = { isEnabled: () => true } as unknown as FilesProviderController;
      const refreshUserProfile = jest.fn(async () => true);
      const retryCredentialUnlock = jest.fn(async () => undefined);
      const retryStartupStorage = jest.fn();

      let capturedRuntime: MobileWorkspaceRuntime | null = null;
      let capturedWorkspace: ActiveWorkspace | null = null;
      let capturedSession: SignedInSession | null = null;
      let probeRenders = 0;

      function MigratedConsumer() {
        probeRenders += 1;
        capturedRuntime = useWorkspaceRuntime();
        const optionalRuntime = useOptionalWorkspaceRuntime();
        const phaseKind = useWorkspaceSelector((snap) => snap.phase.kind);
        const optionalAppLock = useOptionalWorkspaceSelector((snap) => snap.appLock);
        const controllers = useWorkspaceSelector((snap) => ({
          dogfoodOta: snap.dogfoodOta,
          appearanceCache: snap.appearanceCache,
          filesProvider: snap.filesProvider,
        }));
        capturedSession = useSignedInSession();
        const optionalSession = useOptionalSignedInSession();
        capturedWorkspace = useActiveWorkspace();
        const optionalWorkspace = useOptionalActiveWorkspace();
        return (
          <Text testID="legacy-to-new">
            {`${phaseKind}|sameRt=${String(optionalRuntime === capturedRuntime)}|sameSess=${String(optionalSession === capturedSession)}|sameWs=${String(optionalWorkspace === capturedWorkspace)}|lock=${String(optionalAppLock === appLock)}|ota=${String(controllers.dogfoodOta === dogfoodOta)}|app=${String(controllers.appearanceCache === appearanceCache)}|files=${String(controllers.filesProvider === filesProvider)}`}
          </Text>
        );
      }

      let triggerParentRerender!: () => void;
      function LegacyHost() {
        const [, setTick] = useState(0);
        triggerParentRerender = () => setTick((n) => n + 1);
        // Recreate inline object each render (as legacy screen tests do) to assert zero infinite loops.
        return (
          <MobileRuntimeProvider
            value={makeLegacyMobileRuntime({
              syncEngine,
              queueEngine,
              appLock,
              dogfoodOta,
              appearanceCache,
              filesProvider,
              refreshUserProfile,
              retryCredentialUnlock,
              retryStartupStorage,
            })}
          >
            <MigratedConsumer />
          </MobileRuntimeProvider>
        );
      }

      await render(<LegacyHost />);

      expect(screen.getByTestId('legacy-to-new')).toHaveTextContent(
        'ready|sameRt=true|sameSess=true|sameWs=true|lock=true|ota=true|app=true|files=true',
      );
      expect(capturedWorkspace!.syncEngine).toBe(syncEngine);
      expect(capturedWorkspace!.queueEngine).toBe(queueEngine);
      expect(probeRenders).toBeLessThanOrEqual(2);

      // Re-rendering with a fresh legacy context object should not loop.
      const rendersBefore = probeRenders;
      await act(async () => {
        triggerParentRerender();
      });
      expect(probeRenders).toBe(rendersBefore + 1);

      await act(async () => {
        await capturedRuntime!.refreshUserProfile();
        await capturedRuntime!.retryCredentialUnlock();
        capturedRuntime!.retryStartupStorage();
      });
      expect(refreshUserProfile).toHaveBeenCalledTimes(1);
      expect(retryCredentialUnlock).toHaveBeenCalledTimes(1);
      expect(retryStartupStorage).toHaveBeenCalledTimes(1);
    });

    it('projects booting, locked_credentials, and storage_error phases from legacy MobileRuntimeProvider', async () => {
      const storageError: StartupStorageError = {
        message: 'Database locked',
        stage: 'open_storage',
        occurredAt: '2026-12-30T19:30:00Z',
        attemptCount: 2,
      };

      let setRuntimeValue!: React.Dispatch<React.SetStateAction<MobileRuntimeContextValue>>;
      function Host() {
        const [value, setValue] = useState<MobileRuntimeContextValue>(() =>
          makeLegacyMobileRuntime({ ready: false }),
        );
        setRuntimeValue = setValue;
        return (
          <MobileRuntimeProvider value={value}>
            <PhaseProbe />
          </MobileRuntimeProvider>
        );
      }

      function PhaseProbe() {
        const phase = useWorkspaceSelector((snap) => snap.phase);
        const splashReleased = useWorkspaceSelector((snap) => snap.splashReleased);
        const errors = useWorkspaceSelector((snap) => snap.startupStorageErrors);
        const retrying = useWorkspaceSelector((snap) => snap.retryingStartupStorage);
        const session = useOptionalSignedInSession();
        const workspace = useOptionalActiveWorkspace();
        return (
          <Text testID="legacy-phase">
            {`${phase.kind}|splash=${String(splashReleased)}|errs=${errors.length}|retrying=${String(retrying)}|session=${session ? 'yes' : 'no'}|ws=${workspace ? 'yes' : 'no'}`}
          </Text>
        );
      }

      await render(<Host />);
      expect(screen.getByTestId('legacy-phase')).toHaveTextContent(
        'booting|splash=false|errs=0|retrying=false|session=no|ws=no',
      );

      await act(async () => {
        setRuntimeValue(
          makeLegacyMobileRuntime({
            ready: true,
            credentialsTemporarilyUnavailable: true,
          }),
        );
      });
      expect(screen.getByTestId('legacy-phase')).toHaveTextContent(
        'locked_credentials|splash=true|errs=0|retrying=false|session=no|ws=no',
      );

      await act(async () => {
        setRuntimeValue(
          makeLegacyMobileRuntime({
            ready: true,
            startupStorageError: storageError,
            startupStorageErrors: [storageError],
            retryingStartupStorage: true,
          }),
        );
      });
      expect(screen.getByTestId('legacy-phase')).toHaveTextContent(
        'storage_error|splash=true|errs=1|retrying=true|session=yes|ws=no',
      );
    });

    it('combines legacy CoreRuntimeContext + MobileRuntimeProvider (e.g. AuthorizedImage.test.tsx shape) and delegates signOut & 401 refresh', async () => {
      const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
      const apiFetch = jest.fn(async () => new Response('ok')) as unknown as typeof fetch;
      const signOut = jest.fn(async () => undefined);
      const refreshSession = jest.fn(async () => ({
        status: 'ok' as const,
        accessToken: 'from-auth-session',
        accessExpiresAt: '2099-01-01T00:00:00Z',
      }));
      const handleApiAuthFailure = jest.fn(async () => ({
        action: 'retry_with_token' as const,
        accessToken: 'from-signout-controller',
      }));
      const signOutController = {
        handleApiAuthFailure,
        signOut: jest.fn(async () => undefined),
      } as unknown as AuthSignOutController;

      const coreValue: CoreRuntimeContextValue = {
        authSession: {
          state: {
            status: 'signed_in',
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_42',
            userId: 'usr_42',
            protocolStatus: 'compatible',
            capabilities: ['mail'],
          },
          getAccessToken: () => 'tok_initial',
          refreshSession,
          signOut,
        },
        apiClient,
        terminalWipe: {
          triggerWipe: async () => undefined,
          registerParticipant: () => () => undefined,
        },
        foregroundLifecycle: {
          state: 'background',
          isForeground: false,
          subscribe: () => () => undefined,
        },
        reachability: {
          status: 'online',
          lastReachableAt: '2026-12-30T19:00:00Z',
          reason: null,
        },
        renderOfflineIndicator: () => null,
      };

      let observedRuntime: MobileWorkspaceRuntime | null = null;
      let observedSession: SignedInSession | null = null;
      function Consumer() {
        observedRuntime = useWorkspaceRuntime();
        observedSession = useSignedInSession();
        const reachability = useWorkspaceSelector((snap) => snap.reachability.status);
        const fg = useWorkspaceSelector((snap) => snap.foregroundState);
        const workspace = useOptionalActiveWorkspace();
        return (
          <Text testID="combined-legacy">
            {`${observedSession.scope.instanceUrl}|${observedSession.scope.familyId}|${observedSession.scope.userId}|${reachability}|${fg}|ws=${workspace ? 'yes' : 'no'}`}
          </Text>
        );
      }

      // First: CoreRuntimeContext + MobileRuntimeProvider (with signOutController + apiFetch, no storage).
      const view1 = await render(
        <CoreRuntimeContext.Provider value={coreValue}>
          <MobileRuntimeProvider
            value={makeLegacyMobileRuntime({
              apiFetch,
              signOutController,
            })}
          >
            <Consumer />
          </MobileRuntimeProvider>
        </CoreRuntimeContext.Provider>,
      );

      expect(screen.getByTestId('combined-legacy')).toHaveTextContent(
        'https://outpost.example.test|fam_42|usr_42|online|background|ws=no',
      );
      expect(observedSession!.apiClient).toBe(apiClient);
      expect(observedSession!.apiFetch).toBe(apiFetch);

      const refreshedViaController = await observedSession!.refreshAccessTokenOn401('stale_tok');
      expect(refreshedViaController).toBe('from-signout-controller');
      expect(handleApiAuthFailure).toHaveBeenCalledWith(
        { origin: 'api', status: 401 },
        { staleAccessToken: 'stale_tok' },
      );

      await observedRuntime!.signOut();
      expect(signOut).toHaveBeenCalledTimes(1);
      await view1.unmount();

      // Second: CoreRuntimeContext alone (without MobileRuntimeProvider) falls back to authSession.refreshSession().
      const view2 = await render(
        <CoreRuntimeContext.Provider value={coreValue}>
          <Consumer />
        </CoreRuntimeContext.Provider>,
      );
      expect(observedSession!.apiClient).toBe(apiClient);
      const refreshedViaAuthSession = await observedSession!.refreshAccessTokenOn401();
      expect(refreshedViaAuthSession).toBe('from-auth-session');
      expect(refreshSession).toHaveBeenCalledTimes(1);
      await view2.unmount();
    });
  });

  describe('bidirectional expand-contract shim: WorkspaceRuntimeProvider -> legacy hooks', () => {
    it('feeds useMobileRuntime, useCoreRuntime, and all 6 legacy convenience hooks reactively from WorkspaceRuntimeProvider', async () => {
      const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
      const apiFetch = jest.fn(async () => new Response('ok')) as unknown as typeof fetch;
      const storage = { close: jest.fn() } as unknown as MobileStorage;
      const syncEngine = { catchUpNow: jest.fn() } as unknown as MobileSyncEngine;
      const queueEngine = { flush: jest.fn() } as unknown as PendingChangesEngine;
      const signOut = jest.fn(async () => undefined);
      const refreshUserProfile = jest.fn(async () => true);
      const retryCredentialUnlock = jest.fn(async () => undefined);
      const retryStartupStorage = jest.fn();
      const refreshAccessTokenOn401 = jest.fn(async () => 'refreshed-tok-401');

      const runtime = createStaticWorkspaceRuntime({
        reachability: { status: 'online', lastReachableAt: null, reason: null },
        foregroundState: 'foreground',
        signedInSession: {
          scope: {
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_new',
            userId: 'usr_new',
          },
          apiClient,
          apiFetch,
          refreshAccessTokenOn401,
          userProfile: {
            id: 'usr_new',
            email: 'alex@example.test',
            username: 'alex',
            displayName: 'Alex',
            isAdmin: false,
          },
        },
        activeWorkspace: {
          scope: {
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_new',
            userId: 'usr_new',
          },
          storage,
          syncEngine,
          queueEngine,
        },
        signOut,
        refreshUserProfile,
        retryCredentialUnlock,
        retryStartupStorage,
      });

      const onForeground = jest.fn();
      const onBackground = jest.fn();
      const wipeParticipant = jest.fn();

      let observedMobile: ReturnType<typeof useMobileRuntime> | null = null;
      let observedOptionalMobile: ReturnType<typeof useOptionalMobileRuntime> = null;
      let observedCore: ReturnType<typeof useCoreRuntime> | null = null;
      let observedOptionalCore: ReturnType<typeof useOptionalCoreRuntime> = null;
      let observedAuth: ReturnType<typeof useAuthSession> | null = null;
      let observedClient: ReturnType<typeof useOutpostApiClient> = null;
      let observedWipe: ReturnType<typeof useTerminalWipe> | null = null;
      let observedFg: ReturnType<typeof useForegroundLifecycle> | null = null;
      let observedReachability: ReturnType<typeof useInstanceReachability> | null = null;

      function LegacyConsumer() {
        observedMobile = useMobileRuntime();
        observedOptionalMobile = useOptionalMobileRuntime();
        observedCore = useCoreRuntime();
        observedOptionalCore = useOptionalCoreRuntime();
        observedAuth = useAuthSession();
        observedClient = useOutpostApiClient();
        observedWipe = useTerminalWipe();
        observedFg = useForegroundLifecycle();
        useForegroundEffect({ onForeground, onBackground });
        observedReachability = useInstanceReachability();
        return (
          <Text testID="new-to-legacy">
            {`${observedAuth.state.status}|${observedReachability.status}|${observedFg.state}|ready=${String(observedMobile.ready)}|profile=${observedMobile.userProfile?.username ?? 'none'}`}
          </Text>
        );
      }

      await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <LegacyConsumer />
        </WorkspaceRuntimeProvider>,
      );

      expect(screen.getByTestId('new-to-legacy')).toHaveTextContent(
        'signed_in|online|foreground|ready=true|profile=alex',
      );
      expect(observedOptionalMobile).toBe(observedMobile);
      expect(observedOptionalCore).toBe(observedCore);
      expect(observedClient).toBe(apiClient);
      expect(observedMobile!.apiFetch).toBe(apiFetch);
      expect(observedMobile!.storage).toBe(storage);
      expect(observedMobile!.syncEngine).toBe(syncEngine);
      expect(observedMobile!.queueEngine).toBe(queueEngine);
      expect(observedFg!.isForeground).toBe(true);

      // Legacy lifecycle actions delegate directly to the new runtime.
      await act(async () => {
        const refreshRes = await observedAuth!.refreshSession();
        expect(refreshRes).toEqual({
          status: 'ok',
          accessToken: 'refreshed-tok-401',
          accessExpiresAt: '',
        });
        await observedAuth!.signOut();
        await observedMobile!.refreshUserProfile();
        await observedMobile!.retryCredentialUnlock();
        observedMobile!.retryStartupStorage?.();
      });
      expect(refreshAccessTokenOn401).toHaveBeenCalledTimes(1);
      expect(signOut).toHaveBeenCalledTimes(1);
      expect(refreshUserProfile).toHaveBeenCalledTimes(1);
      expect(retryCredentialUnlock).toHaveBeenCalledTimes(1);
      expect(retryStartupStorage).toHaveBeenCalledTimes(1);

      // Legacy terminal wipe coordinator registers participants and delegates final wipe to runtime.signOut().
      const unregister = observedWipe!.registerParticipant('legacy-test', wipeParticipant);
      await act(async () => {
        await observedWipe!.triggerWipe({ reason: 'user_sign_out' });
      });
      unregister();
      expect(wipeParticipant).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'user_sign_out' }),
      );
      expect(signOut).toHaveBeenCalledTimes(2);

      // Unrelated reachability transition updates legacy reachability WITHOUT firing useForegroundEffect.
      await act(async () => {
        runtime.setSnapshot((prev) => ({
          ...prev,
          reachability: { status: 'offline', lastReachableAt: null, reason: 'network_offline' },
        }));
      });
      expect(screen.getByTestId('new-to-legacy')).toHaveTextContent(
        'signed_in|offline|foreground|ready=true|profile=alex',
      );
      expect(onBackground).not.toHaveBeenCalled();
      expect(onForeground).not.toHaveBeenCalled();

      // ForegroundState transitions fire useForegroundEffect callbacks accurately.
      await act(async () => {
        runtime.setSnapshot((prev) => ({
          ...prev,
          foregroundState: 'background',
        }));
      });
      expect(screen.getByTestId('new-to-legacy')).toHaveTextContent(
        'signed_in|offline|background|ready=true|profile=alex',
      );
      expect(onBackground).toHaveBeenCalledTimes(1);
      expect(onForeground).not.toHaveBeenCalled();

      await act(async () => {
        runtime.setSnapshot((prev) => ({
          ...prev,
          foregroundState: 'foreground',
        }));
      });
      expect(onForeground).toHaveBeenCalledTimes(1);
    });

    it('delegates legacy authSession getAccessToken & refreshSession to authStore when present on WorkspaceRuntimeSnapshot', async () => {
      const authStore = {
        getAccessToken: jest.fn(() => 'live-access-token'),
        refreshSession: jest.fn(async () => ({
          status: 'ok' as const,
          accessToken: 'from-auth-store',
          accessExpiresAt: '2099-01-01T00:00:00Z',
        })),
      } as unknown as OutpostAuthStore;

      const runtime = createStaticWorkspaceRuntime({
        authStore,
        signedInSession: {
          scope: {
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_store',
            userId: 'usr_store',
          },
        },
      });

      let observedAuth: ReturnType<typeof useAuthSession> | null = null;
      function AuthConsumer() {
        observedAuth = useAuthSession();
        return <Text testID="auth-status">{observedAuth.state.status}</Text>;
      }

      await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <AuthConsumer />
        </WorkspaceRuntimeProvider>,
      );

      expect(observedAuth!.getAccessToken()).toBe('live-access-token');
      const refreshResult = await observedAuth!.refreshSession();
      expect(refreshResult).toEqual({
        status: 'ok',
        accessToken: 'from-auth-store',
        accessExpiresAt: '2099-01-01T00:00:00Z',
      });
    });

    it('projects storage_error and locked_credentials onto legacy useMobileRuntime while preserving selective re-rendering for useWorkspaceSelector', async () => {
      const storageError: StartupStorageError = {
        message: 'SQLITE_CORRUPT',
        code: 'SQLITE_CORRUPT',
        stage: 'open_storage',
        occurredAt: '2026-12-30T19:40:00Z',
        attemptCount: 1,
      };
      const baseSession = createStaticWorkspaceRuntime({
        signedInSession: {
          scope: {
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_err',
            userId: 'usr_err',
          },
        },
      }).getSnapshot().signedInSession!;

      const runtime = createStaticWorkspaceRuntime({
        phase: {
          kind: 'storage_error',
          scope: {
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_err',
            userId: 'usr_err',
          },
          session: baseSession,
          error: storageError,
        },
        retryingStartupStorage: true,
      });

      let selectorRenders = 0;
      function IsolatedSelector() {
        selectorRenders += 1;
        const retrying = useWorkspaceSelector((snap) => snap.retryingStartupStorage);
        return <Text testID="selector-retrying">{String(retrying)}</Text>;
      }

      function LegacyMobileProbe() {
        const mobile = useMobileRuntime();
        return (
          <Text testID="legacy-err-state">
            {`locked=${String(mobile.credentialsTemporarilyUnavailable)}|err=${mobile.startupStorageError?.message ?? 'none'}|retrying=${String(mobile.retryingStartupStorage)}`}
          </Text>
        );
      }

      await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <IsolatedSelector />
          <LegacyMobileProbe />
        </WorkspaceRuntimeProvider>,
      );

      expect(screen.getByTestId('legacy-err-state')).toHaveTextContent(
        'locked=false|err=SQLITE_CORRUPT|retrying=true',
      );
      const initialSelectorRenders = selectorRenders;

      // Transition to locked_credentials while keeping retryingStartupStorage unchanged:
      // LegacyMobileProbe updates, while IsolatedSelector does NOT re-render!
      await act(async () => {
        runtime.setPhase({ kind: 'locked_credentials' });
      });

      expect(screen.getByTestId('legacy-err-state')).toHaveTextContent(
        'locked=true|err=none|retrying=true',
      );
      expect(selectorRenders).toBe(initialSelectorRenders);
    });

    it('invokes runtime.signOut() before optional onTerminalWipe callback on WorkspaceRuntimeProvider', async () => {
      const order: string[] = [];
      const signOut = jest.fn(async () => {
        order.push('runtime.signOut');
      });
      const onTerminalWipe = jest.fn(async () => {
        order.push('onTerminalWipe');
      });
      const participant = jest.fn(() => {
        order.push('participant');
      });

      const runtime = createStaticWorkspaceRuntime({ signOut });
      let observedWipe: ReturnType<typeof useTerminalWipe> | null = null;

      function WipeProbe() {
        observedWipe = useTerminalWipe();
        return <Text testID="wipe-probe">mounted</Text>;
      }

      await render(
        <WorkspaceRuntimeProvider runtime={runtime} onTerminalWipe={onTerminalWipe}>
          <WipeProbe />
        </WorkspaceRuntimeProvider>,
      );

      const unregister = observedWipe!.registerParticipant('test-participant', participant);
      await act(async () => {
        await observedWipe!.triggerWipe({ reason: 'auth_revoked' });
      });
      unregister();

      expect(order).toEqual(['participant', 'runtime.signOut', 'onTerminalWipe']);
      expect(signOut).toHaveBeenCalledTimes(1);
      expect(onTerminalWipe).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'auth_revoked' }),
      );
    });

    it('overlays nested legacy MobileRuntimeProvider inside WorkspaceRuntimeProvider while keeping live runtime reachability updates', async () => {
      const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
      const overrideQueueEngine = { flush: jest.fn() } as unknown as PendingChangesEngine;
      const overridePushManager = { refreshRegistration: jest.fn() } as unknown as PushManager;
      const overrideApiFetch = jest.fn(async () => new Response('ok')) as unknown as typeof fetch;
      const handleApiAuthFailure = jest.fn(async () => ({
        action: 'retry_with_token' as const,
        accessToken: 'nested-override-token',
      }));
      const signOutController = {
        handleApiAuthFailure,
        signOut: jest.fn(async () => undefined),
      } as unknown as AuthSignOutController;

      const runtime = createStaticWorkspaceRuntime({
        reachability: { status: 'online', lastReachableAt: null, reason: null },
        signedInSession: {
          scope: {
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_outer',
            userId: 'usr_outer',
          },
          apiClient,
        },
      });

      let observedSession: SignedInSession | null = null;
      let observedWorkspace: ActiveWorkspace | null = null;

      function MigratedConsumer() {
        observedSession = useSignedInSession();
        observedWorkspace = useActiveWorkspace();
        const reachabilityStatus = useWorkspaceSelector((snap) => snap.reachability.status);
        return (
          <Text testID="nested-override-state">
            {`${observedSession.scope.instanceUrl}|${reachabilityStatus}|q=${String(observedWorkspace.queueEngine === overrideQueueEngine)}|push=${String(observedWorkspace.pushManager === overridePushManager)}|fetch=${String(observedSession.apiFetch === overrideApiFetch)}|client=${String(observedSession.apiClient === apiClient)}`}
          </Text>
        );
      }

      await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <MobileRuntimeProvider
            value={{
              ready: true,
              credentialsTemporarilyUnavailable: false,
              authStore: null,
              signOutController,
              apiFetch: overrideApiFetch,
              storage: null,
              syncEngine: null,
              queueEngine: overrideQueueEngine,
              queueRegistry: null,
              pushManager: overridePushManager,
              appearanceCache: null,
              userProfile: null,
              refreshUserProfile: async () => true,
              retryCredentialUnlock: async () => undefined,
            }}
          >
            <MigratedConsumer />
          </MobileRuntimeProvider>
        </WorkspaceRuntimeProvider>,
      );

      expect(screen.getByTestId('nested-override-state')).toHaveTextContent(
        'https://outpost.example.test|online|q=true|push=true|fetch=true|client=true',
      );
      const token = await observedSession!.refreshAccessTokenOn401('old-tok');
      expect(token).toBe('nested-override-token');

      // Live updates from the outer WorkspaceRuntimeProvider still propagate through the overlay.
      await act(async () => {
        runtime.setSnapshot({
          reachability: { status: 'offline', lastReachableAt: null, reason: 'network_offline' },
        });
      });
      expect(screen.getByTestId('nested-override-state')).toHaveTextContent(
        'https://outpost.example.test|offline|q=true|push=true|fetch=true|client=true',
      );
    });
  });

  describe('legacy adapter default signed_out & referential stability edge cases', () => {
    function makeCoreValue(
      overrides: Partial<CoreRuntimeContextValue> = {},
    ): CoreRuntimeContextValue {
      return {
        authSession: {
          state: { status: 'signed_out', reason: 'initial' },
          getAccessToken: () => null,
          refreshSession: async () => ({
            status: 'transient_error',
            error: new Error('unused'),
          }),
          signOut: async () => undefined,
        },
        apiClient: null,
        terminalWipe: {
          triggerWipe: async () => undefined,
          registerParticipant: () => () => undefined,
        },
        foregroundLifecycle: {
          state: 'foreground',
          isForeground: true,
          subscribe: () => () => undefined,
        },
        reachability: { status: 'online', lastReachableAt: null, reason: null },
        renderOfflineIndicator: () => null,
        ...overrides,
      };
    }

    it('preserves handles when legacy CoreRuntimeContext has default signed_out(initial), while keeping explicit sign-out reasons authoritative', async () => {
      const queueEngine = { flush: jest.fn() } as unknown as PendingChangesEngine;
      const wave2StagingStore = {
        listPendingAttachments: jest.fn(),
      } as unknown as DurableWave2StagingStore;
      const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;

      let observedSession: SignedInSession | null = null;
      let observedWorkspace: ActiveWorkspace | null = null;
      function Probe() {
        const phaseKind = useWorkspaceSelector((snap) => snap.phase.kind);
        observedSession = useOptionalSignedInSession();
        observedWorkspace = useOptionalActiveWorkspace();
        return (
          <Text testID="default-signed-out-probe">
            {`${phaseKind}|session=${observedSession ? 'yes' : 'no'}|ws=${observedWorkspace ? 'yes' : 'no'}`}
          </Text>
        );
      }

      // 1. Default CoreRuntimeContext (signed_out/initial) + nested MobileRuntimeProvider with workspace handles.
      const view1 = await render(
        <CoreRuntimeContext.Provider value={makeCoreValue()}>
          <MobileRuntimeProvider
            value={{
              ready: true,
              credentialsTemporarilyUnavailable: false,
              authStore: null,
              signOutController: null,
              storage: null,
              wave2StagingStore,
              syncEngine: null,
              queueEngine,
              queueRegistry: null,
              appearanceCache: null,
              userProfile: null,
              refreshUserProfile: async () => true,
              retryCredentialUnlock: async () => undefined,
            }}
          >
            <Probe />
          </MobileRuntimeProvider>
        </CoreRuntimeContext.Provider>,
      );

      expect(screen.getByTestId('default-signed-out-probe')).toHaveTextContent(
        'ready|session=yes|ws=yes',
      );
      expect(observedWorkspace!.queueEngine).toBe(queueEngine);
      expect(observedWorkspace!.wave2StagingStore).toBe(wave2StagingStore);
      await view1.unmount();

      // 2. Default CoreRuntimeContext (signed_out/initial) with apiClient alone -> signed_in_hydrating.
      const view2 = await render(
        <CoreRuntimeContext.Provider value={makeCoreValue({ apiClient })}>
          <Probe />
        </CoreRuntimeContext.Provider>,
      );
      expect(screen.getByTestId('default-signed-out-probe')).toHaveTextContent(
        'signed_in_hydrating|session=yes|ws=no',
      );
      expect(observedSession!.apiClient).toBe(apiClient);
      await view2.unmount();

      // 3. Explicit non-initial signed_out reason (e.g. user_sign_out) remains strictly signed_out.
      const view3 = await render(
        <CoreRuntimeContext.Provider
          value={makeCoreValue({
            apiClient,
            authSession: {
              state: { status: 'signed_out', reason: 'user_sign_out' },
              getAccessToken: () => null,
              refreshSession: async () => ({
                status: 'transient_error',
                error: new Error('signed out'),
              }),
              signOut: async () => undefined,
            },
          })}
        >
          <MobileRuntimeProvider
            value={{
              ready: true,
              credentialsTemporarilyUnavailable: false,
              authStore: null,
              signOutController: null,
              storage: null,
              syncEngine: null,
              queueEngine,
              queueRegistry: null,
              appearanceCache: null,
              userProfile: null,
              refreshUserProfile: async () => true,
              retryCredentialUnlock: async () => undefined,
            }}
          >
            <Probe />
          </MobileRuntimeProvider>
        </CoreRuntimeContext.Provider>,
      );
      expect(screen.getByTestId('default-signed-out-probe')).toHaveTextContent(
        'signed_out|session=no|ws=no',
      );
      await view3.unmount();
    });

    it('preserves SignedInSession, ActiveWorkspace, and custom-isEqual selector identities across unrelated legacy reachability updates', async () => {
      const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
      const syncEngine = { catchUpNow: jest.fn() } as unknown as MobileSyncEngine;
      const refreshSession = jest.fn(async () => ({
        status: 'ok' as const,
        accessToken: 'tok',
        accessExpiresAt: '2099-01-01T00:00:00Z',
      }));
      const signedInAuth = {
        state: {
          status: 'signed_in' as const,
          instanceUrl: 'https://outpost.example.test',
          familyId: 'fam_stable',
          userId: 'usr_stable',
          protocolStatus: 'compatible' as const,
          capabilities: [] as readonly string[],
        },
        getAccessToken: () => 'tok',
        refreshSession,
        signOut: async () => undefined,
      };
      const mobileValue: MobileRuntimeContextValue = {
        ready: true,
        credentialsTemporarilyUnavailable: false,
        authStore: null,
        signOutController: null,
        storage: null,
        syncEngine,
        queueEngine: null,
        queueRegistry: null,
        appearanceCache: null,
        userProfile: null,
        refreshUserProfile: async () => true,
        retryCredentialUnlock: async () => undefined,
      };

      const seenSessions: SignedInSession[] = [];
      const seenWorkspaces: ActiveWorkspace[] = [];
      const seenSelected: { readonly phase: string }[] = [];

      function Consumer() {
        const session = useSignedInSession();
        const workspace = useActiveWorkspace();
        const selected = useWorkspaceSelector(
          (snap) => ({ phase: snap.phase.kind }),
          (a, b) => a.phase === b.phase,
        );
        seenSessions.push(session);
        seenWorkspaces.push(workspace);
        seenSelected.push(selected);
        const status = useWorkspaceSelector((snap) => snap.reachability.status);
        return <Text testID="stable-reachability">{status}</Text>;
      }

      let updateReachability!: (status: 'online' | 'offline') => void;
      function Host() {
        const [status, setStatus] = useState<'online' | 'offline'>('online');
        updateReachability = setStatus;
        return (
          <CoreRuntimeContext.Provider
            value={makeCoreValue({
              authSession: signedInAuth,
              apiClient,
              reachability: {
                status,
                lastReachableAt: null,
                reason: status === 'offline' ? 'network_offline' : null,
              },
            })}
          >
            <MobileRuntimeProvider value={mobileValue}>
              <Consumer />
            </MobileRuntimeProvider>
          </CoreRuntimeContext.Provider>
        );
      }

      await render(<Host />);
      expect(screen.getByTestId('stable-reachability')).toHaveTextContent('online');

      await act(async () => {
        updateReachability('offline');
      });
      expect(screen.getByTestId('stable-reachability')).toHaveTextContent('offline');

      expect(seenSessions.length).toBeGreaterThanOrEqual(2);
      expect(seenSessions[seenSessions.length - 1]).toBe(seenSessions[0]);
      expect(seenWorkspaces[seenWorkspaces.length - 1]).toBe(seenWorkspaces[0]);
      expect(seenSelected[seenSelected.length - 1]).toBe(seenSelected[0]);
    });
  });

  describe('createStaticWorkspaceRuntime snapshot consistency', () => {
    it('keeps splashReleased, authState, signedInSession, activeWorkspace, and startupStorageErrors derived across setPhase and setSnapshot({ phase })', () => {
      const scope = {
        instanceUrl: 'https://outpost.example.test',
        familyId: 'fam_static',
        userId: 'usr_static',
      };
      const session = createStaticWorkspaceRuntime({
        signedInSession: { scope },
      }).getSnapshot().signedInSession!;
      const workspace = createStaticWorkspaceRuntime({
        signedInSession: session,
        activeWorkspace: { scope },
      }).getSnapshot().activeWorkspace!;
      const storageError: StartupStorageError = {
        message: 'Disk full',
        stage: 'open_storage',
        occurredAt: '2026-12-30T20:00:00Z',
        attemptCount: 1,
      };

      const runtime = createStaticWorkspaceRuntime({ phase: { kind: 'booting' } });
      expect(runtime.getSnapshot().splashReleased).toBe(false);
      expect(runtime.getSnapshot().authState).toEqual({ status: 'loading' });

      runtime.setPhase({ kind: 'storage_error', scope, session, error: storageError });
      expect(runtime.getSnapshot().splashReleased).toBe(true);
      expect(runtime.getSnapshot().authState.status).toBe('signed_in');
      expect(runtime.getSnapshot().signedInSession).toBe(session);
      expect(runtime.getSnapshot().activeWorkspace).toBeNull();
      expect(runtime.getSnapshot().startupStorageErrors).toEqual([storageError]);

      runtime.setSnapshot({ phase: { kind: 'ready', scope, session, workspace } });
      expect(runtime.getSnapshot().splashReleased).toBe(true);
      expect(runtime.getSnapshot().signedInSession).toBe(session);
      expect(runtime.getSnapshot().activeWorkspace).toBe(workspace);

      runtime.setSnapshot({ phase: { kind: 'signed_out', reason: 'user_sign_out' } });
      expect(runtime.getSnapshot().authState).toEqual({
        status: 'signed_out',
        reason: 'user_sign_out',
      });
      expect(runtime.getSnapshot().signedInSession).toBeNull();
      expect(runtime.getSnapshot().activeWorkspace).toBeNull();
    });

    it('rejects conflicting phase and activeWorkspace/signedInSession options', () => {
      expect(() =>
        createStaticWorkspaceRuntime({
          phase: { kind: 'signed_out', reason: 'initial' },
          activeWorkspace: {},
        }),
      ).toThrow(/activeWorkspace/);

      expect(() =>
        createStaticWorkspaceRuntime({
          phase: { kind: 'booting' },
          signedInSession: {},
        }),
      ).toThrow(/signedInSession/);
    });
  });

  describe('core barrel exports', () => {
    it('exports all React runtime hooks, provider, and static helper from @/core', () => {
      expect(typeof coreIndex.WorkspaceRuntimeProvider).toBe('function');
      expect(typeof coreIndex.useWorkspaceRuntime).toBe('function');
      expect(typeof coreIndex.useOptionalWorkspaceRuntime).toBe('function');
      expect(typeof coreIndex.useWorkspaceSelector).toBe('function');
      expect(typeof coreIndex.useOptionalWorkspaceSelector).toBe('function');
      expect(typeof coreIndex.useSignedInSession).toBe('function');
      expect(typeof coreIndex.useOptionalSignedInSession).toBe('function');
      expect(typeof coreIndex.useActiveWorkspace).toBe('function');
      expect(typeof coreIndex.useOptionalActiveWorkspace).toBe('function');
      expect(typeof coreIndex.createStaticWorkspaceRuntime).toBe('function');
    });
  });
});
