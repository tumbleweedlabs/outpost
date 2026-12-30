import { QueryClient } from '@tanstack/react-query';

import {
  createFileWipeInProgressMarkerStore,
  createPreFirstPaintAppearanceStore,
  createSessionMetadataStore,
} from '../../auth/wipe';
import { openMobileStorage } from '../../storage/storage';
import type { AuthCredentialRecord } from '../contracts';
import type { RuntimeSessionStartContext, StartedRuntimeSession } from './create-runtime';
import { COLD_LAUNCH_HYDRATION_TIMEOUT_MS } from './helpers';
import * as runtimeBarrel from './index';
import {
  createDeferred,
  createTestRuntimePorts,
  createTestWorkspaceRuntime,
  flushMicrotasks,
  waitForSnapshot,
} from './test-harness';
import type { ActiveWorkspace, WorkspaceScope } from './types';

function makeAuthRecord(overrides: Partial<AuthCredentialRecord> = {}): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.test',
    clientId: 'outpost-mobile',
    familyId: 'oaf_1',
    refreshToken: 'ref_1',
    accessToken: 'acc_1',
    accessExpiresAt: new Date(Date.parse('2026-01-15T12:30:00.000Z')).toISOString(),
    pendingAttemptId: null,
    ...overrides,
  };
}

function createStubActiveWorkspace(scope: WorkspaceScope): ActiveWorkspace {
  return {
    scope,
    storage: {} as ActiveWorkspace['storage'],
    automaticFileCache: {} as ActiveWorkspace['automaticFileCache'],
    driveTransferManager: {} as ActiveWorkspace['driveTransferManager'],
    mailStagingStore: {} as ActiveWorkspace['mailStagingStore'],
    wave2StagingStore: {} as ActiveWorkspace['wave2StagingStore'],
    notesStagingStore: {} as ActiveWorkspace['notesStagingStore'],
    driveStagingStore: {} as ActiveWorkspace['driveStagingStore'],
    syncEngine: {} as ActiveWorkspace['syncEngine'],
    queueEngine: {} as ActiveWorkspace['queueEngine'],
    stores: {},
    waitingMailReminder: null,
    pushManager: null,
    localReminders: null,
  };
}

function createOfflineFetch(): typeof fetch {
  return jest.fn(async () => {
    throw new TypeError('Network request failed');
  }) as unknown as typeof fetch;
}

describe('MobileWorkspaceRuntime boot & lifecycle', () => {
  it('boots cleanly to signed_out when Keychain is empty, hydrates pre-first-paint Appearance, and wipes leftover local data (H1)', async () => {
    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: null,
        initialInstallMarker: true,
      },
    });

    try {
      const appearanceStore = createPreFirstPaintAppearanceStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await appearanceStore.write({ paletteId: 'nordic', mode: 'dark' });
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_orphan',
        userId: 'usr_orphan',
        email: 'orphan@example.test',
        displayName: 'Orphan User',
      });
      const seeded = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_orphan' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await seeded.close();

      const runtime = createTestWorkspaceRuntime(harness);
      const detach = runtime.attachForeground(harness.uiShell);

      const snap = await waitForSnapshot(runtime, (s) => s.splashReleased);

      expect(snap.phase).toEqual({ kind: 'signed_out', reason: 'initial' });
      expect(snap.splashReleased).toBe(true);
      expect(snap.authState).toEqual({ status: 'signed_out', reason: 'initial' });
      expect(snap.authStore).not.toBeNull();
      expect(snap.appearanceCache).not.toBeNull();
      expect(snap.signedInSession).toBeNull();
      expect(snap.activeWorkspace).toBeNull();
      expect(snap.startupStorageErrors).toEqual([]);

      // Pre-first-paint Appearance was hydrated before the leftover wipe ran,
      // then the H1 leftover wipe cleared orphaned SQLite, metadata, and appearance copy.
      expect(harness.uiShell.appliedThemes).toContainEqual({
        paletteId: 'nordic',
        mode: 'dark',
      });
      expect(await harness.ports.platform.filesystem.exists(seeded.layout.cacheDbPath)).toBe(false);
      expect(await harness.ports.platform.filesystem.exists(seeded.layout.durableDbPath)).toBe(
        false,
      );
      expect(await sessionMetaStore.read()).toBeNull();
      expect(await appearanceStore.read()).toBeNull();

      detach();
      await runtime.dispose();
    } finally {
      await harness.cleanup();
    }
  });

  it('retries startup wipe recovery once on transient failure and completes cleanly on the second attempt', async () => {
    let removeCalls = 0;
    const baseHarness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: null,
        initialInstallMarker: true,
      },
    });
    const baseFs = baseHarness.ports.platform.filesystem;
    const flakyFs = {
      ...baseFs,
      remove: async (targetPath: string) => {
        removeCalls += 1;
        if (removeCalls === 1) {
          throw new Error('transient EIO on first wipe');
        }
        return baseFs.remove(targetPath);
      },
    };
    const harness = {
      ...baseHarness,
      ports: {
        ...baseHarness.ports,
        platform: {
          ...baseHarness.ports.platform,
          filesystem: flakyFs,
        },
      },
    };

    try {
      const markerStore = createFileWipeInProgressMarkerStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await markerStore.write({ reason: 'user_sign_out' });

      const runtime = createTestWorkspaceRuntime(harness);
      const snap = await waitForSnapshot(runtime, (s) => s.splashReleased);

      expect(removeCalls).toBeGreaterThanOrEqual(2);
      expect(await markerStore.read()).toBeNull();
      expect(snap.phase).toEqual({ kind: 'signed_out', reason: 'initial' });
      expect(snap.splashReleased).toBe(true);

      await runtime.dispose();
    } finally {
      await baseHarness.cleanup();
    }
  });

  it('forces signed_out with reason user_sign_out when startup wipe recovery fails twice', async () => {
    const baseHarness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: {
          instanceUrl: 'https://outpost.example.test',
          clientId: 'outpost-mobile',
          familyId: 'oaf_1',
          refreshToken: 'ref_1',
          accessToken: 'acc_1',
          accessExpiresAt: new Date(Date.parse('2026-01-15T12:30:00.000Z')).toISOString(),
          pendingAttemptId: null,
        },
        initialInstallMarker: true,
      },
    });
    const failingFs = {
      ...baseHarness.ports.platform.filesystem,
      remove: jest.fn(async () => {
        throw new Error('EIO disk full');
      }),
    };
    const harness = {
      ...baseHarness,
      ports: {
        ...baseHarness.ports,
        platform: {
          ...baseHarness.ports.platform,
          filesystem: failingFs,
        },
      },
    };

    try {
      const markerStore = createFileWipeInProgressMarkerStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await markerStore.write({ reason: 'user_sign_out' });

      const runtime = createTestWorkspaceRuntime(harness);
      const snap = await waitForSnapshot(runtime, (s) => s.splashReleased);

      expect(snap.phase).toEqual({ kind: 'signed_out', reason: 'user_sign_out' });
      expect(snap.authState).toEqual({ status: 'signed_out', reason: 'user_sign_out' });
      expect(snap.signedInSession).toBeNull();
      expect(snap.activeWorkspace).toBeNull();
      expect(snap.splashReleased).toBe(true);
      // Marker remains on disk so next launch retries wipe recovery.
      expect(await markerStore.read()).not.toBeNull();

      await runtime.dispose();
    } finally {
      await baseHarness.cleanup();
    }
  });

  it('maps unexpected general boot failure to signed_out (reason initial) with a recorded boot-stage StartupStorageError', async () => {
    const harness = await createTestRuntimePorts({
      platformOverrides: {
        resolveStorageRoots: async () => {
          throw Object.assign(new Error('App Group container unavailable'), {
            code: 'ERR_ROOTS',
          });
        },
      },
    });

    try {
      const runtime = createTestWorkspaceRuntime(harness);
      const snap = await waitForSnapshot(runtime, (s) => s.splashReleased);

      expect(snap.phase).toEqual({ kind: 'signed_out', reason: 'initial' });
      expect(snap.authState).toEqual({ status: 'signed_out', reason: 'initial' });
      expect(snap.splashReleased).toBe(true);
      expect(snap.signedInSession).toBeNull();
      expect(snap.activeWorkspace).toBeNull();
      expect(snap.startupStorageErrors).toHaveLength(1);
      expect(snap.startupStorageErrors[0]).toEqual({
        message: 'App Group container unavailable',
        code: 'ERR_ROOTS',
        stage: 'boot',
        occurredAt: harness.clock.nowIso(),
        attemptCount: 1,
      });

      await flushMicrotasks();
      await runtime.dispose();
    } finally {
      await harness.cleanup();
    }
  });

  it('holds booting up to coldLaunchHydrationTimeoutMs (~1.5s) on fake clock when userId is persisted, then transitions to signed_in_hydrating and ready', async () => {
    expect(COLD_LAUNCH_HYDRATION_TIMEOUT_MS).toBe(1_500);

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createOfflineFetch(),
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_1',
        userId: 'usr_persisted',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
      });

      const sessionStarted = createDeferred<RuntimeSessionStartContext>();
      const sessionGate = createDeferred<StartedRuntimeSession>();
      let disposeCount = 0;

      const runtime = createTestWorkspaceRuntime(
        harness,
        {},
        {
          sessionStarter: async (ctx) => {
            sessionStarted.resolve(ctx);
            return sessionGate.promise;
          },
        },
      );

      const ctx = await sessionStarted.promise;
      expect(ctx.scope).toEqual({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_1',
        userId: 'usr_persisted',
      });

      // Still holding splash in `booting` before the 1.5s cap.
      expect(runtime.getSnapshot().phase).toEqual({ kind: 'booting' });
      expect(runtime.getSnapshot().splashReleased).toBe(false);
      expect(runtime.getSnapshot().signedInSession).toBeNull();
      expect(runtime.getSnapshot().activeWorkspace).toBeNull();

      // 1 ms before cap -> still holding `booting`.
      await harness.clock.advanceBy(COLD_LAUNCH_HYDRATION_TIMEOUT_MS - 1);
      expect(runtime.getSnapshot().phase).toEqual({ kind: 'booting' });
      expect(runtime.getSnapshot().splashReleased).toBe(false);

      // Crossing 1.5s -> releases splash into `signed_in_hydrating` with `SignedInSession`.
      await harness.clock.advanceBy(1);
      const hydratingSnap = runtime.getSnapshot();
      expect(hydratingSnap.splashReleased).toBe(true);
      expect(hydratingSnap.phase.kind).toBe('signed_in_hydrating');
      expect(hydratingSnap.signedInSession).not.toBeNull();
      expect(hydratingSnap.signedInSession?.scope).toEqual({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_1',
        userId: 'usr_persisted',
      });
      expect(hydratingSnap.signedInSession?.userProfile).toMatchObject({
        id: 'usr_persisted',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
      });
      expect(hydratingSnap.activeWorkspace).toBeNull();

      // Session finishes -> promotes to `ready` with guaranteed non-null `ActiveWorkspace`.
      const workspace = createStubActiveWorkspace(ctx.scope);
      sessionGate.resolve({
        workspace,
        dispose: async () => {
          disposeCount += 1;
        },
      });

      const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      expect(readySnap.splashReleased).toBe(true);
      expect(readySnap.signedInSession).not.toBeNull();
      expect(readySnap.activeWorkspace).toBe(workspace);

      // Late-attaching handle patches ActiveWorkspace reactively.
      const fakePushManager = { marker: 'push' } as unknown as ActiveWorkspace['pushManager'];
      ctx.updateWorkspace({ pushManager: fakePushManager });
      expect(runtime.getSnapshot().activeWorkspace?.pushManager).toBe(fakePushManager);

      await runtime.dispose();
      expect(disposeCount).toBe(1);
    } finally {
      await harness.cleanup();
    }
  });

  it('releases splash immediately via onHydrated() before 1.5s cap and promotes directly to ready when session finishes before cap', async () => {
    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createOfflineFetch(),
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_1',
        userId: 'usr_fast',
        email: 'fast@example.test',
        displayName: 'Fast User',
      });

      const startedCtx = createDeferred<RuntimeSessionStartContext>();
      const completeGate = createDeferred<StartedRuntimeSession>();

      const runtime = createTestWorkspaceRuntime(
        harness,
        {},
        {
          sessionStarter: async (ctx) => {
            startedCtx.resolve(ctx);
            return completeGate.promise;
          },
        },
      );

      const ctx = await startedCtx.promise;
      expect(runtime.getSnapshot().phase.kind).toBe('booting');

      // Calling onHydrated() before 1.5s releases splash immediately into `signed_in_hydrating`.
      ctx.onHydrated();
      expect(runtime.getSnapshot().phase.kind).toBe('signed_in_hydrating');
      expect(runtime.getSnapshot().splashReleased).toBe(true);

      const workspace = createStubActiveWorkspace(ctx.scope);
      completeGate.resolve({
        workspace,
        dispose: async () => undefined,
      });

      const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      expect(readySnap.activeWorkspace).toBe(workspace);

      await runtime.dispose();
    } finally {
      await harness.cleanup();
    }
  });

  it('releases splash immediately to storage_error on session failure without waiting 1.5s, caps error history at 10, and recovers via retryStartupStorage()', async () => {
    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createOfflineFetch(),
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_1',
        userId: 'usr_retry',
        email: 'retry@example.test',
        displayName: 'Retry User',
      });

      let attempt = 0;
      const runtime = createTestWorkspaceRuntime(
        harness,
        {},
        {
          sessionStarter: async (ctx) => {
            attempt += 1;
            if (attempt === 1) {
              throw Object.assign(new Error('SQLITE_CANTOPEN: attempt 1'), {
                code: 'SQLITE_CANTOPEN',
              });
            }
            if (attempt <= 11) {
              ctx.setStage('session_start');
              throw new Error(`engine start failed attempt ${attempt}`);
            }
            return {
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            };
          },
        },
      );

      // Zero clock advancement — immediate fallthrough from booting -> storage_error!
      const firstErrSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'storage_error');
      expect(firstErrSnap.splashReleased).toBe(true);
      expect(firstErrSnap.signedInSession).not.toBeNull();
      expect(firstErrSnap.activeWorkspace).toBeNull();
      if (firstErrSnap.phase.kind !== 'storage_error') {
        throw new Error('Expected storage_error phase');
      }
      expect(firstErrSnap.phase.error).toMatchObject({
        message: 'SQLITE_CANTOPEN: attempt 1',
        code: 'SQLITE_CANTOPEN',
        stage: 'open_storage',
        attemptCount: 1,
        occurredAt: harness.clock.nowIso(),
      });

      // Fail 10 more times via retryStartupStorage() -> history stays strictly capped <= 10.
      for (let i = 2; i <= 11; i += 1) {
        harness.clock.advanceBySync(1_000);
        runtime.retryStartupStorage();
        const errSnap = await waitForSnapshot(
          runtime,
          (s) =>
            s.phase.kind === 'storage_error' &&
            !s.retryingStartupStorage &&
            s.phase.error.attemptCount === i,
        );
        expect(errSnap.phase.kind).toBe('storage_error');
        expect(errSnap.signedInSession).not.toBeNull();
      }

      const cappedSnap = runtime.getSnapshot();
      expect(cappedSnap.startupStorageErrors).toHaveLength(10);
      expect(cappedSnap.startupStorageErrors[0]).toMatchObject({
        message: 'engine start failed attempt 11',
        stage: 'session_start',
        attemptCount: 11,
      });
      expect(cappedSnap.startupStorageErrors[9]?.attemptCount).toBe(2);

      // Attempt 12 succeeds -> transitions cleanly to `ready`, preserving diagnostics history.
      runtime.retryStartupStorage();
      const recoveredSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      expect(recoveredSnap.retryingStartupStorage).toBe(false);
      expect(recoveredSnap.activeWorkspace).not.toBeNull();
      expect(recoveredSnap.signedInSession).not.toBeNull();
      expect(recoveredSnap.startupStorageErrors).toHaveLength(10);

      await runtime.dispose();
    } finally {
      await harness.cleanup();
    }
  });

  it('releases splash immediately into signed_in_hydrating (userId: null) on first sign-in and retries /api/v1/me + /api/v1/meta + /api/v1/me/capabilities with exponential backoff on fake clock', async () => {
    let meCalls = 0;
    let metaCalls = 0;
    let capsCalls = 0;
    const meAttempt1 = createDeferred<void>();
    const meAttempt2 = createDeferred<void>();

    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/v1/me')) {
        meCalls += 1;
        if (meCalls === 1) {
          meAttempt1.resolve();
          return new Response(JSON.stringify({ title: 'Temporary 503' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (meCalls === 2) {
          meAttempt2.resolve();
          return new Response(JSON.stringify({ title: 'Temporary 503' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            id: 'usr_first_signin',
            email: 'alex@example.test',
            username: 'alex',
            display_name: 'Alex Rivera',
            is_admin: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/meta')) {
        metaCalls += 1;
        return new Response(
          JSON.stringify({
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '1.2.0',
            capabilities: ['mobile_oauth', 'mobile_pairing'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/me/capabilities')) {
        capsCalls += 1;
        return new Response(
          JSON.stringify({
            capabilities: ['mobile_oauth', 'mobile_pairing', 'drive_write_etag'],
            limits: { max_simple_upload_bytes: 10_000_000, tus_chunk_bytes: 4_194_304 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: mockFetch,
    });

    const startedScopes: WorkspaceScope[] = [];
    const runtime = createTestWorkspaceRuntime(
      harness,
      { profileRetryInitialDelayMs: 200 },
      {
        sessionStarter: async (ctx) => {
          startedScopes.push(ctx.scope);
          return {
            workspace: createStubActiveWorkspace(ctx.scope),
            dispose: async () => undefined,
          };
        },
      },
    );

    try {
      // Zero clock advancement -> splash releases immediately into `signed_in_hydrating` with `userId: null`.
      const hydratingSnap = await waitForSnapshot(runtime, (s) => s.splashReleased);
      expect(hydratingSnap.phase.kind).toBe('signed_in_hydrating');
      if (hydratingSnap.phase.kind !== 'signed_in_hydrating') {
        throw new Error('Expected signed_in_hydrating');
      }
      expect(hydratingSnap.phase.scope).toEqual({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_1',
        userId: null,
      });
      expect(hydratingSnap.signedInSession).not.toBeNull();
      expect(hydratingSnap.activeWorkspace).toBeNull();

      await meAttempt1.promise;
      await flushMicrotasks(20);
      expect(meCalls).toBe(1);
      expect(metaCalls).toBe(1);
      expect(capsCalls).toBe(1);
      expect(startedScopes).toHaveLength(0);

      // 1 ms before first backoff (200ms) -> still 1 attempt.
      await harness.clock.advanceBy(199);
      expect(meCalls).toBe(1);

      // At 200ms -> attempt 2 fires and still gets 503.
      await harness.clock.advanceBy(1);
      await meAttempt2.promise;
      await flushMicrotasks(20);
      expect(meCalls).toBe(2);
      expect(startedScopes).toHaveLength(0);

      // Backoff doubled to 400ms: 399ms later -> still 2 attempts.
      await harness.clock.advanceBy(399);
      expect(meCalls).toBe(2);

      // Crossing 400ms -> attempt 3 resolves userId, starts session, and transitions to `ready`!
      await harness.clock.advanceBy(1);
      const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      expect(meCalls).toBe(3);
      expect(startedScopes).toEqual([
        {
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_1',
          userId: 'usr_first_signin',
        },
      ]);
      expect(readySnap.signedInSession?.scope.userId).toBe('usr_first_signin');
      expect(readySnap.signedInSession?.userProfile).toMatchObject({
        id: 'usr_first_signin',
        email: 'alex@example.test',
        username: 'alex',
        displayName: 'Alex Rivera',
        isAdmin: true,
      });
      expect(runtime.getQueryClient().getQueryData(['me', 'capabilities'])).toMatchObject({
        capabilities: ['mobile_oauth', 'mobile_pairing', 'drive_write_etag'],
      });

      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      expect(await sessionMetaStore.read()).toMatchObject({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_1',
        userId: 'usr_first_signin',
        isAdmin: true,
      });
    } finally {
      await runtime.dispose();
      await harness.cleanup();
    }
  });

  it('triggers immediate profile retry on foreground return when userId is still unresolved', async () => {
    let meCalls = 0;
    const meAttempt1 = createDeferred<void>();
    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/v1/me')) {
        meCalls += 1;
        if (meCalls === 1) {
          meAttempt1.resolve();
          return new Response(null, { status: 503 });
        }
        return new Response(
          JSON.stringify({
            id: 'usr_fg_retry',
            email: 'fg@example.test',
            username: 'fg',
            display_name: 'FG User',
            is_admin: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/meta')) {
        return new Response(
          JSON.stringify({
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '1.2.0',
            capabilities: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ capabilities: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const harness = await createTestRuntimePorts({
      initialForeground: 'background',
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: mockFetch,
    });

    const runtime = createTestWorkspaceRuntime(
      harness,
      { profileRetryInitialDelayMs: 5_000 },
      {
        sessionStarter: async (ctx) => ({
          workspace: createStubActiveWorkspace(ctx.scope),
          dispose: async () => undefined,
        }),
      },
    );

    try {
      await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_in_hydrating');
      await meAttempt1.promise;
      await flushMicrotasks(20);
      expect(meCalls).toBe(1);

      // Returning to foreground retries immediately without advancing the 5s backoff clock.
      harness.foregroundLifecycle.setState('foreground');
      const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      expect(meCalls).toBe(2);
      expect(readySnap.phase.kind === 'ready' && readySnap.phase.scope.userId).toBe('usr_fg_retry');
    } finally {
      await runtime.dispose();
      await harness.cleanup();
    }
  });

  it('publishes SignedInSession handles across signed_in_hydrating, storage_error, and ready, including refreshAccessTokenOn401', async () => {
    const tokenEndpointResponse = jest.fn(
      async () =>
        new Response(
          JSON.stringify({
            access_token: 'acc_refreshed_401',
            refresh_token: 'ref_rotated_401',
            expires_in: 900,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;

    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/v1/notes')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new TypeError('Offline');
    }) as unknown as typeof fetch;

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord({ accessToken: 'acc_stale' }),
        initialInstallMarker: true,
        fetchImpl: tokenEndpointResponse,
      },
      fetchImpl: mockFetch,
    });

    const firstStartEntered = createDeferred<void>();
    const firstGate = createDeferred<StartedRuntimeSession>();
    let attempt = 0;

    let runtime: ReturnType<typeof createTestWorkspaceRuntime> | null = null;
    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_1',
        userId: 'usr_session',
        email: 'session@example.test',
        displayName: 'Session User',
      });

      runtime = createTestWorkspaceRuntime(
        harness,
        { coldLaunchHydrationTimeoutMs: 100 },
        {
          sessionStarter: async (ctx) => {
            attempt += 1;
            if (attempt === 1) {
              firstStartEntered.resolve();
              return firstGate.promise;
            }
            return {
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            };
          },
        },
      );
      const detach = runtime.attachForeground(harness.uiShell);

      // Synchronize on session start (100ms splash cap timer is armed), then cross cap into `signed_in_hydrating`.
      await firstStartEntered.promise;
      await harness.clock.advanceBy(100);
      const hydratingSnap = runtime.getSnapshot();
      expect(hydratingSnap.phase.kind).toBe('signed_in_hydrating');
      const hydratingSession = hydratingSnap.signedInSession!;
      expect(hydratingSession).not.toBeNull();
      expect(hydratingSession.apiClient).toBeDefined();
      expect(typeof hydratingSession.apiFetch).toBe('function');
      expect(typeof hydratingSession.refreshAccessTokenOn401).toBe('function');
      expect(hydratingSession.queueRegistry).toBeDefined();
      expect(hydratingSession.intakeStore).toBeDefined();
      expect(hydratingSession.driveFolderSnapshotPublisher).toBeDefined();
      expect(hydratingSession.userProfile?.id).toBe('usr_session');

      // Fail attempt 1 -> transitions to `storage_error` while keeping `SignedInSession` active.
      firstGate.reject(new Error('disk temporarily unavailable'));
      const errorSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'storage_error');
      const errorSession = errorSnap.signedInSession!;
      expect(errorSession).not.toBeNull();
      expect(errorSession.apiClient).toBe(hydratingSession.apiClient);
      expect(errorSession.apiFetch).toBe(hydratingSession.apiFetch);

      // Online reads & 401 token refresh continue working while in `storage_error`!
      const pingResp = await errorSession.apiFetch('https://outpost.example.test/api/v1/notes');
      expect(pingResp.status).toBe(200);
      expect(await pingResp.json()).toEqual({ ok: true });

      const freshToken = await errorSession.refreshAccessTokenOn401('acc_stale');
      expect(freshToken).toBe('acc_refreshed_401');
      expect(harness.uiShell.getAuthorizedImageAuthRefreshCount()).toBe(1);

      // Retry storage -> transitions to `ready` with the same `SignedInSession` transport handles.
      runtime.retryStartupStorage();
      const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      expect(readySnap.signedInSession?.apiClient).toBe(hydratingSession.apiClient);
      expect(readySnap.signedInSession?.queueRegistry).toBe(hydratingSession.queueRegistry);
      expect(readySnap.signedInSession?.intakeStore).toBe(hydratingSession.intakeStore);
      expect(readySnap.signedInSession?.driveFolderSnapshotPublisher).toBe(
        hydratingSession.driveFolderSnapshotPublisher,
      );

      detach();
    } finally {
      await runtime?.dispose();
      await harness.cleanup();
    }
  });

  it('preserves all local data on locked_credentials and recovers via manual retryCredentialUnlock() and automatic foreground return', async () => {
    const harness = await createTestRuntimePorts({
      initialForeground: 'background',
      authBridgeOptions: {
        initialRecord: makeAuthRecord({ familyId: 'oaf_locked' }),
        initialInstallMarker: true,
        initialTemporarilyUnavailableError: { message: 'Locked before first unlock' },
      },
      fetchImpl: createOfflineFetch(),
    });

    let runtime: ReturnType<typeof createTestWorkspaceRuntime> | null = null;
    let runtime2: ReturnType<typeof createTestWorkspaceRuntime> | null = null;
    try {
      const appearanceStore = createPreFirstPaintAppearanceStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await appearanceStore.write({ paletteId: 'nordic', mode: 'dark' });
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_locked',
        userId: 'usr_locked',
        email: 'locked@example.test',
        displayName: 'Locked User',
      });
      const seeded = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_locked' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await seeded.close();

      runtime = createTestWorkspaceRuntime(
        harness,
        {},
        {
          sessionStarter: async (ctx) => ({
            workspace: createStubActiveWorkspace(ctx.scope),
            dispose: async () => undefined,
          }),
        },
      );

      const lockedSnap = await waitForSnapshot(runtime, (s) => s.splashReleased);
      expect(lockedSnap.phase).toEqual({ kind: 'locked_credentials' });
      expect(lockedSnap.signedInSession).toBeNull();
      expect(lockedSnap.activeWorkspace).toBeNull();

      // Local SQLite, metadata, and appearance copy MUST stay completely intact.
      expect(await harness.ports.platform.filesystem.exists(seeded.layout.cacheDbPath)).toBe(true);
      expect(await harness.ports.platform.filesystem.exists(seeded.layout.durableDbPath)).toBe(
        true,
      );
      expect(await sessionMetaStore.read()).not.toBeNull();
      expect(await appearanceStore.read()).not.toBeNull();

      // Manual retry while still locked stays in locked_credentials and preserves data.
      await runtime.retryCredentialUnlock();
      expect(runtime.getSnapshot().phase).toEqual({ kind: 'locked_credentials' });
      expect(await sessionMetaStore.read()).not.toBeNull();

      // Unlock Keychain and return to foreground -> auto-retries and transitions to `ready`!
      harness.authBridge.clearTemporarilyUnavailable();
      harness.foregroundLifecycle.setState('foreground');

      const unlockedSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      expect(unlockedSnap.phase.kind).toBe('ready');
      expect(unlockedSnap.activeWorkspace?.scope.userId).toBe('usr_locked');
      expect(unlockedSnap.signedInSession?.userProfile?.id).toBe('usr_locked');

      await runtime.dispose();
      runtime = null;

      // Also verify manual retryCredentialUnlock() directly recovers without foreground transition.
      harness.authBridge.simulateTemporarilyUnavailable('Locked again');
      runtime2 = createTestWorkspaceRuntime(
        harness,
        {},
        {
          sessionStarter: async (ctx) => ({
            workspace: createStubActiveWorkspace(ctx.scope),
            dispose: async () => undefined,
          }),
        },
      );
      await waitForSnapshot(runtime2, (s) => s.phase.kind === 'locked_credentials');
      harness.authBridge.clearTemporarilyUnavailable();
      await runtime2.retryCredentialUnlock();
      const manualSnap = await waitForSnapshot(runtime2, (s) => s.phase.kind === 'ready');
      expect(manualSnap.activeWorkspace?.scope.userId).toBe('usr_locked');
    } finally {
      await runtime?.dispose();
      await runtime2?.dispose();
      await harness.cleanup();
    }
  });

  it('transitions to app_too_old on HTTP 426 without wiping local data (ADR-0037) and recovers cleanly when credentials refresh', async () => {
    let return426 = true;
    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/v1/notes') && return426) {
        return new Response(
          JSON.stringify({
            code: 'app_too_old',
            min_mobile_protocol_revision: 9,
          }),
          {
            status: 426,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }
      throw new TypeError('Offline');
    }) as unknown as typeof fetch;

    const tokenRefreshFetch = jest.fn(
      async () =>
        new Response(
          JSON.stringify({
            access_token: 'acc_after_update',
            refresh_token: 'ref_after_update',
            expires_in: 900,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
        fetchImpl: tokenRefreshFetch,
      },
      fetchImpl: mockFetch,
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_1',
        userId: 'usr_426',
        email: 'user426@example.test',
        displayName: 'User 426',
      });
      const seeded = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_426' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await seeded.close();

      let sessionDisposeCount = 0;
      const runtime = createTestWorkspaceRuntime(
        harness,
        {},
        {
          sessionStarter: async (ctx) => ({
            workspace: createStubActiveWorkspace(ctx.scope),
            dispose: async () => {
              sessionDisposeCount += 1;
            },
          }),
        },
      );

      const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      const res = await readySnap.signedInSession!.apiFetch(
        'https://outpost.example.test/api/v1/notes',
      );
      expect(res.status).toBe(426);
      await res.body?.cancel();

      const oldSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'app_too_old');
      expect(oldSnap.phase).toEqual({
        kind: 'app_too_old',
        instanceUrl: 'https://outpost.example.test',
        minMobileProtocolRevision: 9,
      });
      expect(oldSnap.splashReleased).toBe(true);
      expect(oldSnap.signedInSession).toBeNull();
      expect(oldSnap.activeWorkspace).toBeNull();
      expect(sessionDisposeCount).toBe(1);

      // ADR-0037: ALL local SQLite, metadata, and stored credentials stay untouched!
      expect(await harness.ports.platform.filesystem.exists(seeded.layout.cacheDbPath)).toBe(true);
      expect(await harness.ports.platform.filesystem.exists(seeded.layout.durableDbPath)).toBe(
        true,
      );
      expect(await sessionMetaStore.read()).not.toBeNull();
      const storedCreds = await harness.authBridge.readCredentials();
      expect(storedCreds.status).toBe('ok');

      // Recovering via refreshSession restores persisted userId and re-enters `ready`.
      return426 = false;
      const refreshed = await oldSnap.authStore!.refreshSession({ force: true });
      expect(refreshed.status).toBe('ok');

      const recoveredSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      expect(recoveredSnap.activeWorkspace?.scope.userId).toBe('usr_426');

      await runtime.dispose();
    } finally {
      await harness.cleanup();
    }
  });

  it('transitions to app_too_old when /api/v1/meta reports a higher min_mobile_protocol_revision without wiping', async () => {
    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/v1/meta')) {
        return new Response(
          JSON.stringify({
            mobile_protocol_revision: 5,
            min_mobile_protocol_revision: 4,
            warn_mobile_protocol_revision: 4,
            server_version: '2.0.0',
            capabilities: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/me')) {
        return new Response(
          JSON.stringify({
            id: 'usr_meta_old',
            email: 'old@example.test',
            username: 'old',
            display_name: 'Old App User',
            is_admin: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ capabilities: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: mockFetch,
      transportOverrides: {
        protocolPolicy: {
          protocolRevision: 1,
          minServerProtocolRevision: 1,
          warnServerProtocolRevision: 1,
          minRequiredServerVersion: '1.0.4',
        },
      },
    });

    try {
      const runtime = createTestWorkspaceRuntime(
        harness,
        {},
        {
          sessionStarter: async (ctx) => ({
            workspace: createStubActiveWorkspace(ctx.scope),
            dispose: async () => undefined,
          }),
        },
      );

      const oldSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'app_too_old');
      expect(oldSnap.phase).toEqual({
        kind: 'app_too_old',
        instanceUrl: 'https://outpost.example.test',
        minMobileProtocolRevision: 4,
        serverVersion: '2.0.0',
      });
      expect((await harness.authBridge.readCredentials()).status).toBe('ok');

      await runtime.dispose();
    } finally {
      await harness.cleanup();
    }
  });

  it('owns one long-lived QueryClient never cleared on detach(), clears access-token cache before foreground subscribers, defers foreground wakes, and excludes test-harness from index.ts', async () => {
    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createOfflineFetch(),
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_1',
        userId: 'usr_qc',
        email: 'qc@example.test',
        displayName: 'QC User',
      });

      let disposeCount = 0;
      const runtime = createTestWorkspaceRuntime(
        harness,
        {},
        {
          sessionStarter: async (ctx) => ({
            workspace: createStubActiveWorkspace(ctx.scope),
            dispose: async () => {
              disposeCount += 1;
            },
          }),
        },
      );

      const qc = runtime.getQueryClient();
      expect(qc).toBeInstanceOf(QueryClient);
      qc.setQueryData(['notes', 'list'], [{ id: 'note_1' }]);

      const detach1 = runtime.attachForeground(harness.uiShell);
      const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      expect(readySnap.activeWorkspace?.scope.userId).toBe('usr_qc');

      // Fast Refresh detach + reattach MUST preserve QueryClient data and live session!
      detach1();
      expect(runtime.getQueryClient()).toBe(qc);
      expect(qc.getQueryData(['notes', 'list'])).toEqual([{ id: 'note_1' }]);
      expect(disposeCount).toBe(0);
      expect(runtime.getSnapshot().phase.kind).toBe('ready');

      const detach2 = runtime.attachForeground(harness.uiShell);
      expect(runtime.getQueryClient()).toBe(qc);
      expect(qc.getQueryData(['notes', 'list'])).toEqual([{ id: 'note_1' }]);

      // Foreground background-wake deferral via internal SqliteWriterArbiter.
      const wakeResult = await runtime.runBackgroundWake({ trigger: 'periodic' });
      expect(wakeResult.outcome).toBe('deferred_to_foreground');

      // Synchronous access-token cache clear BEFORE subscribers see foreground transition (#1311).
      const store = readySnap.authStore!;
      const clearSpy = jest.spyOn(store, 'clearAccessTokenCache');
      const order: string[] = [];
      clearSpy.mockImplementation(() => {
        order.push('clearAccessTokenCache');
      });
      const unsub = runtime.subscribe(() => {
        order.push(`snapshot:${runtime.getSnapshot().foregroundState}`);
      });
      harness.foregroundLifecycle.setState('background');
      harness.foregroundLifecycle.setState('foreground');
      unsub();
      clearSpy.mockRestore();
      expect(order).toEqual([
        'clearAccessTokenCache',
        'snapshot:background',
        'clearAccessTokenCache',
        'snapshot:foreground',
      ]);

      // Sign-out wipes session, clears QueryClient, and transitions to signed_out.
      await runtime.signOut();
      expect(runtime.getSnapshot().phase).toEqual({ kind: 'signed_out', reason: 'user_sign_out' });
      expect(qc.getQueryData(['notes', 'list'])).toBeUndefined();
      expect(disposeCount).toBe(1);

      detach2();
      await runtime.dispose();

      // Barrel excludes test-harness exports.
      expect(typeof runtimeBarrel.createMobileWorkspaceRuntime).toBe('function');
      expect('createTestWorkspaceRuntime' in runtimeBarrel).toBe(false);
      expect('createTestRuntimePorts' in runtimeBarrel).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it('triggers immediate profile retry on OS network-online recovery and supports pre-constructed QueryClient plus deferred attachForeground theme hydration', async () => {
    let meCalls = 0;
    let offline = true;
    const meAttempt1 = createDeferred<void>();
    const mockFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/v1/me')) {
        meCalls += 1;
        if (offline) {
          meAttempt1.resolve();
          throw new TypeError('Offline');
        }
        return new Response(
          JSON.stringify({
            id: 'usr_net_retry',
            email: 'net@example.test',
            username: 'net',
            display_name: 'Net User',
            is_admin: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (offline) {
        throw new TypeError('Offline');
      }
      if (url.endsWith('/api/v1/meta')) {
        return new Response(
          JSON.stringify({
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '1.2.0',
            capabilities: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ capabilities: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const harness = await createTestRuntimePorts({
      initialNetwork: { isConnected: false, isInternetReachable: false, kind: 'unknown' },
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: mockFetch,
    });

    const injectedQueryClient = new QueryClient();
    const appearanceStore = createPreFirstPaintAppearanceStore(
      harness.storageRoots,
      harness.ports.platform.textFileStore,
    );
    await appearanceStore.write({ paletteId: 'evergreen', mode: 'light' });

    const runtime = createTestWorkspaceRuntime(
      harness,
      { profileRetryInitialDelayMs: 10_000, queryClient: injectedQueryClient },
      {
        sessionStarter: async (ctx) => ({
          workspace: createStubActiveWorkspace(ctx.scope),
          dispose: async () => undefined,
        }),
      },
    );

    try {
      expect(runtime.getQueryClient()).toBe(injectedQueryClient);

      await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_in_hydrating');
      await meAttempt1.promise;
      await flushMicrotasks(20);
      expect(meCalls).toBe(1);

      // Attaching UiShell AFTER boot completes still delivers pre-first-paint Appearance once.
      const detach = runtime.attachForeground(harness.uiShell);
      expect(harness.uiShell.appliedThemes).toEqual([{ paletteId: 'evergreen', mode: 'light' }]);

      // Network coming back online immediately retries /api/v1/me without waiting 10s.
      offline = false;
      harness.network.setState({ isConnected: true, isInternetReachable: true, kind: 'wifi' });
      const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      expect(meCalls).toBe(2);
      expect(readySnap.phase.kind === 'ready' && readySnap.phase.scope.userId).toBe(
        'usr_net_retry',
      );

      detach();
    } finally {
      await runtime.dispose();
      await harness.cleanup();
    }
  });
});
