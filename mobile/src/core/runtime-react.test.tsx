import type { OutpostApiClient } from '@outpost/api-client';
import { act, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

import type { MobileSyncEngine } from '../sync/engine';
import * as coreIndex from './index';
import { createTestMobileAppStores } from './runtime/test-harness';
import {
  WorkspaceRuntimeProvider,
  createStaticWorkspaceRuntime,
  useActiveWorkspace,
  useMobileAppStores,
  useOptionalActiveWorkspace,
  useOptionalMobileAppStores,
  useOptionalSignedInSession,
  useOptionalWorkspaceRuntime,
  useOptionalWorkspaceSelector,
  useSignedInSession,
  useWorkspaceRuntime,
  useWorkspaceSelector,
  type ActiveWorkspace,
  type MobileAppStores,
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
      let optionalStores: MobileAppStores | null | undefined;

      function Probe() {
        optionalPhase = useOptionalWorkspaceSelector(selector);
        optionalSession = useOptionalSignedInSession();
        optionalWorkspace = useOptionalActiveWorkspace();
        optionalStores = useOptionalMobileAppStores();
        return <Text testID="absent-state">none</Text>;
      }

      await render(<Probe />);
      expect(screen.getByTestId('absent-state')).toHaveTextContent('none');
      expect(selector).not.toHaveBeenCalled();
      expect(optionalPhase).toBeNull();
      expect(optionalSession).toBeNull();
      expect(optionalWorkspace).toBeNull();
      expect(optionalStores).toBeNull();
    });

    it('exposes stores: null in every non-ready phase (booting, locked_credentials, signed_out, app_too_old, signed_in_hydrating, storage_error) and non-null ActiveWorkspace.stores strictly in ready', async () => {
      const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
      const syncEngine = { catchUpNow: jest.fn() } as unknown as MobileSyncEngine;
      const testStores = createTestMobileAppStores();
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
        activeWorkspace: { scope, syncEngine, stores: testStores },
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
      let lastStores: MobileAppStores | null = null;
      function Probe() {
        const phaseKind = useWorkspaceSelector((snap) => snap.phase.kind);
        const splashReleased = useWorkspaceSelector((snap) => snap.splashReleased);
        lastSession = useOptionalSignedInSession();
        lastWorkspace = useOptionalActiveWorkspace();
        lastStores = useOptionalMobileAppStores();
        return (
          <Text testID="phase-summary">
            {`${phaseKind}|splash=${String(splashReleased)}|session=${lastSession ? 'yes' : 'no'}|workspace=${lastWorkspace ? 'yes' : 'no'}|stores=${lastStores ? 'yes' : 'no'}`}
          </Text>
        );
      }

      await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <Probe />
        </WorkspaceRuntimeProvider>,
      );

      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'booting|splash=false|session=no|workspace=no|stores=no',
      );
      expect(lastStores).toBeNull();

      const transition = async (nextPhase: WorkspacePhase) => {
        await act(async () => {
          runtime.setPhase(nextPhase);
        });
      };

      await transition({ kind: 'locked_credentials' });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'locked_credentials|splash=true|session=no|workspace=no|stores=no',
      );
      expect(lastWorkspace).toBeNull();
      expect(lastStores).toBeNull();

      await transition({ kind: 'signed_out', reason: 'initial' });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'signed_out|splash=true|session=no|workspace=no|stores=no',
      );
      expect(lastWorkspace).toBeNull();
      expect(lastStores).toBeNull();

      await transition({
        kind: 'app_too_old',
        instanceUrl: scope.instanceUrl,
        minMobileProtocolRevision: 2,
      });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'app_too_old|splash=true|session=no|workspace=no|stores=no',
      );
      expect(lastWorkspace).toBeNull();
      expect(lastStores).toBeNull();

      await transition({ kind: 'signed_in_hydrating', scope, session });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'signed_in_hydrating|splash=true|session=yes|workspace=no|stores=no',
      );
      expect(lastSession).toBe(session);
      expect(lastWorkspace).toBeNull();
      expect(lastStores).toBeNull();

      await transition({ kind: 'storage_error', scope, session, error: storageError });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'storage_error|splash=true|session=yes|workspace=no|stores=no',
      );
      expect(lastSession).toBe(session);
      expect(lastWorkspace).toBeNull();
      expect(lastStores).toBeNull();

      await transition({ kind: 'ready', scope, session, workspace });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'ready|splash=true|session=yes|workspace=yes|stores=yes',
      );
      expect(lastWorkspace).toBe(workspace);
      expect(lastStores).toBe(testStores);
      expect(lastWorkspace!.stores).toBe(testStores);

      await transition({ kind: 'signed_out', reason: 'user_sign_out' });
      expect(screen.getByTestId('phase-summary')).toHaveTextContent(
        'signed_out|splash=true|session=no|workspace=no|stores=no',
      );
      expect(lastStores).toBeNull();
    });

    it('throws from useSignedInSession when signed out and from useActiveWorkspace / useMobileAppStores when not ready', async () => {
      const signedOutRuntime = createStaticWorkspaceRuntime({
        phase: { kind: 'signed_out', reason: 'initial' },
      });
      const hydratingRuntime = createStaticWorkspaceRuntime({
        signedInSession: {
          scope: { instanceUrl: 'https://outpost.example.test', familyId: 'fam_1', userId: null },
        },
      });
      const customReadCalendars = jest.fn(async () => []);
      const testStores = createTestMobileAppStores({
        calendar: {
          readCalendars: customReadCalendars,
        },
      });
      const readyRuntime = createStaticWorkspaceRuntime({
        activeWorkspace: {
          scope: {
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_1',
            userId: 'usr_1',
          },
          stores: testStores,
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
        function StoresConsumer() {
          const stores = useMobileAppStores();
          return (
            <Text testID="stores-ready">
              {typeof stores.tasks.readView === 'function' &&
              typeof stores.calendar.readCalendars === 'function' &&
              typeof stores.calendar.readOccurrencesRange === 'function' &&
              stores.calendar.readCalendars === customReadCalendars
                ? 'ok'
                : 'no'}
            </Text>
          );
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

        const view2b = await render(
          <WorkspaceRuntimeProvider runtime={hydratingRuntime}>
            <ErrorBoundary onError={() => undefined}>
              <StoresConsumer />
            </ErrorBoundary>
          </WorkspaceRuntimeProvider>,
        );
        expect(screen.getByTestId('error-message')).toHaveTextContent(
          'useMobileAppStores requires a ready ActiveWorkspace',
        );
        await view2b.unmount();

        const view3 = await render(
          <WorkspaceRuntimeProvider runtime={readyRuntime}>
            <SessionConsumer />
            <WorkspaceConsumer />
            <StoresConsumer />
          </WorkspaceRuntimeProvider>,
        );
        expect(screen.getByTestId('session-url')).toHaveTextContent('https://outpost.example.test');
        expect(screen.getByTestId('workspace-user')).toHaveTextContent('usr_1');
        expect(screen.getByTestId('stores-ready')).toHaveTextContent('ok');
        await view3.unmount();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    it('does not synthesize an ambiguous empty-object fallback when static activeWorkspace omits stores', async () => {
      const runtime = createStaticWorkspaceRuntime({
        activeWorkspace: {
          scope: {
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_1',
            userId: 'usr_1',
          },
        },
      });

      let observedStores: MobileAppStores | null | undefined;
      function Probe() {
        observedStores = useOptionalMobileAppStores();
        return <Text testID="static-stores">{observedStores === null ? 'null' : 'present'}</Text>;
      }

      await render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <Probe />
        </WorkspaceRuntimeProvider>,
      );

      expect(screen.getByTestId('static-stores')).toHaveTextContent('null');
      expect(observedStores).toBeNull();
      expect(runtime.getSnapshot().activeWorkspace?.stores).toBeNull();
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
      expect(typeof coreIndex.useMobileAppStores).toBe('function');
      expect(typeof coreIndex.useOptionalMobileAppStores).toBe('function');
      expect(typeof coreIndex.createStaticWorkspaceRuntime).toBe('function');
      expect('createTestMobileAppStores' in coreIndex).toBe(false);
      expect('EMPTY_MOBILE_APP_STORES' in coreIndex).toBe(false);
    });
  });
});
