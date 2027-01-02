import { createOutpostClient } from '@outpost/api-client';
import { hashKey, QueryClient } from '@tanstack/react-query';

import { createAuthSignOutController } from '../../auth/signout';
import { createAuthStore } from '../../auth/store';
import { createFileWipeInProgressMarkerStore, createSessionMetadataStore } from '../../auth/wipe';
import { BACKGROUND_TASK_RESULT } from '../../queue/background-mail-send';
import {
  DRIVE_PENDING_ACTIONS,
  DRIVE_QUEUE_ERROR_CODES,
  enqueueDriveItemRename,
  enqueueDriveItemTrash,
} from '../../queue/drive-replay-rules';
import { enqueueNotePin, enqueueNoteSave } from '../../queue/notes-replay-rules';
import {
  classifyHttpReplayResponse,
  createPendingChangesRegistry,
  registerTestOnlyAction,
} from '../../queue/registry';
import { createDurableIntakeStore } from '../../imports/intake-storage';
import { createDriveFolderSnapshotPublisher } from '../../share-handoff/drive-folder-snapshot';
import { createAppLockController } from '../../security/app-lock';
import {
  createDeviceSettingsStore,
  DEVICE_SETTING_KEYS,
} from '../../storage/device-settings-store';
import { resolveStorageNamespaceRoots } from '../../storage/paths';
import { openMobileStorage } from '../../storage/storage';
import { upsertDriveBulkItemsTx, upsertDriveSearchItemsTx } from '../../stores/drive';
import {
  createInstanceHealthProbe,
  createInstanceReachabilityTracker,
} from '../../sync/reachability';
import type { SyncChangeItem } from '../../sync/types';
import type { AuthCredentialRecord } from '../contracts';
import { createHostHttpScheduler } from '../http';
import {
  DEFAULT_APP_PREFERENCES,
  createDefaultMobileAppStores,
  type CreateAppStoresContext,
} from './app-stores';
import type { RuntimeSessionStartContext } from './create-runtime';
import { COLD_LAUNCH_HYDRATION_TIMEOUT_MS, createForegroundLifecycleBridge } from './helpers';
import type {
  CreateRuntimeDriveTransferManagerOptions,
  RuntimeDriveTransferManager,
  RuntimeDriveTransfersSnapshot,
} from './ports';
import { createDefaultSessionStarter, createStartupStorageErrorsStore } from './session-lifecycle';
import { createSqliteWriterArbiter, type WakeAbortReason } from './sqlite-writer-arbiter';
import {
  createDeferred,
  createTestMobileAppStores,
  createTestRuntimePorts,
  createTestWorkspaceRuntime,
  flushMicrotasks,
  waitForSnapshot,
} from './test-harness';
import { createTerminalWipeCoordinator } from './wipe-coordinator';

function makeAuthRecord(overrides: Partial<AuthCredentialRecord> = {}): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.test',
    clientId: 'outpost-mobile',
    familyId: 'oaf_sess_1',
    refreshToken: 'ref_sess_1',
    accessToken: 'acc_sess_1',
    accessExpiresAt: new Date(Date.parse('2026-01-15T12:30:00.000Z')).toISOString(),
    pendingAttemptId: null,
    ...overrides,
  };
}

function createSignedInFetch(
  options: {
    readonly capabilities?: readonly string[];
    readonly onSyncChanges?: () => Response | Promise<Response>;
    readonly onEvents?: (init?: RequestInit) => Response | Promise<Response>;
    readonly onRequest?: (url: string, init?: RequestInit) => Response | Promise<Response> | null;
  } = {},
): typeof fetch {
  const capabilities = options.capabilities ?? [
    'mobile_oauth',
    'mobile_pairing',
    'drive_write_etag',
    'drive_mutation_preconditions',
    'mobile_push',
  ];

  return jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    const custom = await options.onRequest?.(url, init);
    if (custom) {
      return custom;
    }

    if (url.includes('/api/v1/sync/changes')) {
      if (options.onSyncChanges) {
        return options.onSyncChanges();
      }
      return new Response(
        JSON.stringify({
          items: [],
          latest_seq: 1,
          has_more: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('/api/v1/events')) {
      if (options.onEvents) {
        return options.onEvents(init);
      }
      const signal =
        init?.signal ??
        (typeof input !== 'string' && !(input instanceof URL) ? input.signal : undefined);
      const stream = new ReadableStream({
        start(controller) {
          if (signal?.aborted) {
            try {
              controller.close();
            } catch {
              // Already closed.
            }
            return;
          }
          signal?.addEventListener(
            'abort',
            () => {
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            },
            { once: true },
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }

    if (url.includes('/api/v1/meta')) {
      return new Response(
        JSON.stringify({
          server_version: '1.4.0',
          mobile_protocol_revision: 1,
          min_mobile_protocol_revision: 1,
          warn_mobile_protocol_revision: 1,
          capabilities,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('/api/v1/me/capabilities')) {
      return new Response(
        JSON.stringify({
          capabilities,
          limits: {
            max_simple_upload_bytes: 12 * 1024 * 1024,
            tus_chunk_bytes: 4 * 1024 * 1024,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.endsWith('/api/v1/me')) {
      return new Response(
        JSON.stringify({
          id: 'usr_sess_1',
          email: 'maya@example.test',
          username: 'maya',
          display_name: 'Maya Lin',
          is_admin: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

const EMPTY_TRANSFERS_SNAPSHOT: RuntimeDriveTransfersSnapshot = {
  uploads: [],
  downloads: [],
  activeCount: 0,
  activeUploadCount: 0,
  activeDownloadCount: 0,
  attentionCount: 0,
  waitingWifiCount: 0,
  totalBytes: 0,
  transferredBytes: 0,
};

function createFakeDriveTransferManager(
  options: {
    readonly onEvent?: (event: string) => void;
    readonly onSyncFromDriveChanges?: (changes: readonly unknown[]) => void;
  } = {},
): RuntimeDriveTransferManager & {
  readonly cancelAllCalls: () => number;
  readonly disposeCalls: () => number;
  readonly reconcileCalls: () => number;
  readonly networkChanges: readonly string[];
} {
  let allowCellular = false;
  let cancelAllCount = 0;
  let disposeCount = 0;
  let reconcileCount = 0;
  const networkChanges: string[] = [];

  return {
    getSnapshot: () => EMPTY_TRANSFERS_SNAPSHOT,
    subscribe: () => () => undefined,
    refreshSnapshot: async () => EMPTY_TRANSFERS_SNAPSHOT,
    reconcileNativeTransfers: async () => {
      reconcileCount += 1;
      options.onEvent?.('driveTransferManager:reconcileNativeTransfers');
    },
    onNetworkKindChange: async (kind) => {
      networkChanges.push(kind);
    },
    getAllowCellularLargeTransfers: () => allowCellular,
    setAllowCellularLargeTransfers: async (allow) => {
      allowCellular = allow;
    },
    checkFolderOfflineSummary: async () => ({
      kind: 'size_unknown',
      message: 'not implemented in test stub',
    }),
    markAvailableOffline: async () => undefined,
    unmarkAvailableOffline: async () => [],
    cleanupUnmarkedOfflineItem: async () => undefined,
    syncFromDriveChanges: async (changes) => {
      options.onSyncFromDriveChanges?.(changes);
    },
    refreshAllOfflineMarks: async () => undefined,
    enqueueUpload: async () => {
      throw new Error('not implemented in test stub');
    },
    resolveUploadCollision: async () => null,
    pauseUpload: async () => undefined,
    resumeUpload: async () => undefined,
    retryUpload: async () => undefined,
    uploadNow: async () => undefined,
    cancelUpload: async () => undefined,
    pauseDownload: async () => undefined,
    resumeDownload: async () => undefined,
    retryDownload: async () => undefined,
    downloadNow: async () => undefined,
    cancelDownload: async () => undefined,
    clearCompleted: async () => undefined,
    cancelAll: async () => {
      cancelAllCount += 1;
      options.onEvent?.('driveTransferManager:cancelAll');
    },
    dispose: async () => {
      disposeCount += 1;
      options.onEvent?.('driveTransferManager:dispose');
    },
    cancelAllCalls: () => cancelAllCount,
    disposeCalls: () => disposeCount,
    reconcileCalls: () => reconcileCount,
    networkChanges,
  };
}

describe('MobileWorkspaceRuntime signed-in session storage & engine lifecycle', () => {
  it('hydrates compact query_snapshots into QueryClient before releasing cold-launch splash, persists compact updates, and starts subsystems in locked #1506 order', async () => {
    const events: string[] = [];
    let capturedDriveOpts: CreateRuntimeDriveTransferManagerOptions | null = null;
    const fakeDriveManager = createFakeDriveTransferManager({
      onEvent: (event) => events.push(event),
    });
    const syncStarted = createDeferred<void>();

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch({
        onSyncChanges: () => {
          events.push('syncEngine:catchUpRequest');
          syncStarted.resolve();
          return new Response(JSON.stringify({ items: [], latest_seq: 5, has_more: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }),
      transportOverrides: {
        createDriveTransferManager: (opts) => {
          capturedDriveOpts = opts;
          events.push('driveTransferManager:create');
          return fakeDriveManager;
        },
      },
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
      });

      // Seed compact launch snapshot AND a disallowed Mail HTML snapshot before cold launch.
      const seedStorage = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_sess_1' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await seedStorage.cache.saveQuerySnapshots([
        {
          queryHash: hashKey(['mail', 'folders']),
          queryKey: ['mail', 'folders'],
          data: [{ id: 'fld_inbox', name: 'Inbox' }],
          dataUpdatedAt: harness.clock.now() - 5_000,
          etag: null,
          latestSeq: '4',
          persistedAt: harness.clock.nowIso(),
        },
        {
          queryHash: hashKey(['mail', 'message-html', 'msg_1']),
          queryKey: ['mail', 'message-html', 'msg_1'],
          data: { html: '<p>must never hydrate</p>' },
          dataUpdatedAt: harness.clock.now() - 5_000,
          etag: null,
          latestSeq: null,
          persistedAt: harness.clock.nowIso(),
        },
      ]);
      // Seed a pending change so we can observe Pending Changes start before SyncEngine.
      await seedStorage.durable.enqueuePendingChange({
        id: 'chg_order_1',
        itemKey: 'contact:cnt_1',
        entityType: 'contact',
        entityId: 'cnt_1',
        action: 'contacts.contact.delete',
        ifMatch: '"etag-1"',
        payload: {
          contactId: 'cnt_1',
          addressBookId: 'ab_1',
          displayName: 'Pat',
          ifMatch: '"etag-1"',
        },
        idempotencyKey: '22222222-3333-4444-8555-666666666666',
        displayLabel: 'Delete Pat',
      });
      await seedStorage.close();

      let splashHydratedMailFolders: unknown;
      let splashHydratedMailHtml: unknown;
      let registryHadDriveRulesDuringAppStores: boolean | null = null;
      let registryHadDriveRulesAtSyncStart: boolean | null = null;
      let runtimeRef: ReturnType<typeof createTestWorkspaceRuntime> | null = null;

      // Capture exact SyncEngine start order by observing when /api/v1/sync/changes fires.
      const origFetch = harness.ports.transport.fetchImpl;
      const wrappedFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/v1/sync/changes') && registryHadDriveRulesAtSyncStart === null) {
          registryHadDriveRulesAtSyncStart =
            runtimeRef?.getSnapshot().signedInSession?.queueRegistry.has('drive.item.rename') ??
            false;
        }
        return origFetch(input, init);
      }) as typeof fetch;
      const runtimePorts = {
        ...harness,
        ports: {
          ...harness.ports,
          transport: {
            ...harness.ports.transport,
            fetchImpl: wrappedFetch,
          },
        },
      };

      const customReadAccounts = jest.fn(async () => null);
      const expectedStores = createTestMobileAppStores({
        mail: { readAccounts: customReadAccounts },
      });
      const runtime = createTestWorkspaceRuntime(runtimePorts, {
        createAppStores: (storeCtx) => {
          events.push('appStores:create');
          expect(storeCtx.storage.cache).toBeDefined();
          expect(storeCtx.storage.durable).toBeDefined();
          registryHadDriveRulesDuringAppStores =
            runtimeRef?.getSnapshot().signedInSession?.queueRegistry.has('drive.item.rename') ??
            false;
          return expectedStores;
        },
      });
      runtimeRef = runtime;

      const unsub = runtime.subscribe(() => {
        const snap = runtime.getSnapshot();
        if (snap.splashReleased && splashHydratedMailFolders === undefined) {
          events.push('splash:released');
          splashHydratedMailFolders = runtime.getQueryClient().getQueryData(['mail', 'folders']);
          splashHydratedMailHtml = runtime
            .getQueryClient()
            .getQueryData(['mail', 'message-html', 'msg_1']);
        }
      });

      try {
        // Observe Pending Changes replay rule registration & engine start relative to AppStores and SyncEngine.
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        await syncStarted.promise;

        // Compact snapshot was hydrated BEFORE splash released; mail HTML was excluded.
        expect(splashHydratedMailFolders).toEqual([{ id: 'fld_inbox', name: 'Inbox' }]);
        expect(splashHydratedMailHtml).toBeUndefined();

        // ActiveWorkspace is guaranteed non-null with all real handles.
        expect(readySnap.activeWorkspace).not.toBeNull();
        const ws = readySnap.activeWorkspace!;
        expect(ws.scope).toEqual({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_sess_1',
          userId: 'usr_sess_1',
        });
        expect(ws.storage.layout.scope).toMatchObject({
          instanceUrl: 'https://outpost.example.test',
          userId: 'usr_sess_1',
        });
        expect(ws.automaticFileCache).toBeDefined();
        expect(ws.driveTransferManager).toBe(fakeDriveManager);
        expect(ws.mailStagingStore).toBeDefined();
        expect(ws.wave2StagingStore).toBeDefined();
        expect(ws.notesStagingStore).toBeDefined();
        expect(ws.driveStagingStore).toBeDefined();
        expect(ws.syncEngine).toBeDefined();
        expect(ws.queueEngine).toBeDefined();
        expect(ws.stores).toBe(expectedStores);
        expect(ws.stores.mail).toBe(expectedStores.mail);
        expect(Object.isFrozen(ws.stores.mail)).toBe(true);
        expect(ws.stores.mail.readAccounts).toBe(customReadAccounts);
        expect(capturedDriveOpts).not.toBeNull();
        expect(capturedDriveOpts!.instanceUrl).toBe('https://outpost.example.test');
        expect(capturedDriveOpts!.durableStore).toBe(ws.storage.durable);
        expect(capturedDriveOpts!.availableOfflineDir).toBe(ws.storage.layout.availableOfflineDir);
        expect(capturedDriveOpts!.tusStagingDir).toBe(ws.storage.layout.tusStagingDir);

        // Locked #1506 startup order:
        // Storage (hydration -> splash release) -> AppStores -> Pending Changes -> SyncEngine -> DriveTransferManager.
        expect(registryHadDriveRulesDuringAppStores).toBe(false);
        expect(registryHadDriveRulesAtSyncStart).toBe(true);
        const idxSplash = events.indexOf('splash:released');
        const idxAppStores = events.indexOf('appStores:create');
        const idxSyncCatchUp = events.indexOf('syncEngine:catchUpRequest');
        const idxDriveCreate = events.indexOf('driveTransferManager:create');
        expect(idxSplash).toBeGreaterThan(-1);
        expect(idxAppStores).toBeGreaterThan(idxSplash);
        expect(idxSyncCatchUp).toBeGreaterThan(idxAppStores);
        expect(idxDriveCreate).toBeGreaterThan(idxAppStores);

        // New compact query written into QueryClient persists into cache.db's query_snapshots.
        runtime
          .getQueryClient()
          .setQueryData(['tasks', 'stages'], [{ id: 'stg_1', name: 'To Do' }]);
        await runtime.dispose();

        // Verify persisted compact snapshot survived in cache.db on disk.
        const verifyStorage = await openMobileStorage({
          roots: harness.storageRoots,
          scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_sess_1' },
          driver: harness.ports.platform.sqliteDriver,
          filesystem: harness.ports.platform.filesystem,
        });
        const persistedStages = await verifyStorage.cache.getQuerySnapshot(
          hashKey(['tasks', 'stages']),
        );
        expect(persistedStages?.data).toEqual([{ id: 'stg_1', name: 'To Do' }]);
        await verifyStorage.close();
      } finally {
        unsub();
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('opens (Instance, User) SQLite via SqliteWriterArbiter, aborting and waiting for an active cold headless lease first', async () => {
    const events: string[] = [];
    const coldLeaseEntered = createDeferred<void>();
    const coldLeaseGate = createDeferred<void>();
    let observedAbortReason: WakeAbortReason | null = null;

    const baseHarness = await createTestRuntimePorts({
      initialForeground: 'background',
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch(),
    });
    const baseDriver = baseHarness.ports.platform.sqliteDriver;
    const trackingDriver = {
      ...baseDriver,
      open: async (dbPath: string) => {
        if (!events.includes('foreground:sqliteOpen')) {
          events.push('foreground:sqliteOpen');
        }
        return baseDriver.open(dbPath);
      },
    };
    const harness = {
      ...baseHarness,
      ports: {
        ...baseHarness.ports,
        platform: {
          ...baseHarness.ports.platform,
          sqliteDriver: trackingDriver,
        },
      },
    };

    try {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const wakePromise = arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        {
          runColdHeadless: async (wakeCtx) => {
            events.push('coldHeadless:start');
            coldLeaseEntered.resolve();
            wakeCtx.signal.addEventListener(
              'abort',
              () => {
                observedAbortReason = wakeCtx.getAbortReason();
                events.push(`coldHeadless:aborted:${observedAbortReason ?? 'unknown'}`);
              },
              { once: true },
            );
            await coldLeaseGate.promise;
            events.push('coldHeadless:leaseReleased');
            return { resultCode: BACKGROUND_TASK_RESULT.Failed, outcome: 'aborted' };
          },
        },
      );

      await coldLeaseEntered.promise;
      expect(arbiter.hasActiveColdLease()).toBe(true);

      const queryClient = new QueryClient();
      const authStore = createAuthStore({
        bridge: harness.authBridge,
        fetchImpl: harness.ports.transport.fetchImpl,
        now: () => harness.clock.now(),
      });
      await authStore.initialize();
      const wipeCoordinator = createTerminalWipeCoordinator();
      const markerStore = createFileWipeInProgressMarkerStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      const signOutController = createAuthSignOutController({
        store: authStore,
        wipeCoordinator,
        markerStore,
      });
      const reachability = createInstanceReachabilityTracker({ clock: harness.clock });
      const httpScheduler = createHostHttpScheduler();
      const healthProbe = createInstanceHealthProbe({
        instanceUrl: 'https://outpost.example.test',
        reachability,
        fetchImpl: harness.ports.transport.fetchImpl,
        scheduler: httpScheduler,
        clock: harness.clock,
      });
      const foregroundBridge = createForegroundLifecycleBridge(harness.foregroundLifecycle);
      const apiClient = createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        auth: { mode: 'bearer', getAccessToken: () => authStore.getAccessToken() },
        fetch: harness.ports.transport.fetchImpl,
      });
      const intakeStore = createDurableIntakeStore({
        intakeDir: resolveStorageNamespaceRoots(harness.storageRoots).intakeNamespaceDir,
        filesystem: harness.ports.platform.filesystem,
        textFiles: harness.ports.platform.textFileStore,
      });
      const driveFolderSnapshotPublisher = createDriveFolderSnapshotPublisher({
        readSnapshot: async () => null,
        writeSnapshot: async () => undefined,
      });
      const appLock = createAppLockController({
        authenticator: harness.localAuthenticator,
        screenPrivacy: harness.screenPrivacy,
        isSignedIn: () => true,
        now: () => harness.clock.now(),
      });

      const scope = {
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      };
      const startCtx: RuntimeSessionStartContext = {
        scope,
        session: {
          scope,
          apiClient,
          apiFetch: harness.ports.transport.fetchImpl,
          refreshAccessTokenOn401: async () => null,
          userProfile: null,
          queueRegistry: createPendingChangesRegistry(),
          intakeStore,
          driveFolderSnapshotPublisher,
        },
        backgroundApiClient: apiClient,
        ports: harness.ports,
        roots: harness.storageRoots,
        queryClient,
        authStore,
        signOutController,
        reachability,
        httpScheduler,
        healthProbe,
        arbiter,
        foregroundBridge,
        protocolRevision: 1,
        createAppStores: () => createTestMobileAppStores(),
        appLock,
        filesProvider: {
          getSnapshot: () => ({
            platform: 'ios',
            supported: true,
            hydrated: true,
            enabled: false,
            updating: false,
            lastError: null,
          }),
          subscribe: () => () => undefined,
          isEnabled: () => false,
          hydrateFromSettings: async () => ({
            platform: 'ios',
            supported: true,
            hydrated: true,
            enabled: false,
            updating: false,
            lastError: null,
          }),
          setEnabled: async () => ({ ok: true }),
          notifyDriveChanges: async () => false,
          teardown: async () => undefined,
        },
        getCapabilities: () => [],
        getCapabilitiesLoaded: () => true,
        getDriveLimits: () => null,
        getNetworkKind: () => 'wifi',
        hydrateDeviceSettingsControllers: async () => undefined,
        onClearAuthorizedImageCache: () => undefined,
        setActiveStorage: () => undefined,
        setQueryPersistence: () => undefined,
        drainSessionTeardowns: async () => undefined,
        isWipePending: () => false,
        signal: new AbortController().signal,
        setStage: () => undefined,
        onHydrated: () => undefined,
        updateWorkspace: () => undefined,
        registerSessionTeardown: () => () => undefined,
      };

      const startPromise = createDefaultSessionStarter()(startCtx);
      await flushMicrotasks(20);

      // Cold headless wake was aborted for foreground handoff, and foreground has NOT opened SQLite yet.
      expect(observedAbortReason).toBe('foreground_handoff');
      expect(events).not.toContain('foreground:sqliteOpen');

      // Release cold headless lease -> foreground opens SQLite strictly afterwards.
      coldLeaseGate.resolve();
      const [wakeResult, started] = await Promise.all([wakePromise, startPromise]);
      expect(wakeResult.outcome).toBe('aborted');
      expect(events.indexOf('foreground:sqliteOpen')).toBeGreaterThan(
        events.indexOf('coldHeadless:leaseReleased'),
      );

      await started.dispose();
      reachability.dispose();
      queryClient.clear();
    } finally {
      await baseHarness.cleanup();
    }
  });

  it('passes all #1506-refined inputs to createAppStores(ctx) and drains registerSessionTeardown strictly before storage.close()', async () => {
    const diskFullErrors: unknown[] = [];
    const perRunDiskFullErrors: unknown[] = [];
    const teardownOrder: string[] = [];
    let receivedCtx: CreateAppStoresContext | null = null;
    let storageWritableDuringTeardown = false;

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch({
        capabilities: ['mobile_oauth', 'drive_write_etag'],
        onRequest: (url) => {
          if (url.endsWith('/api/v1/mail/messages/msg_html/safe-html')) {
            return new Response(JSON.stringify({ html: '<p>safe</p>' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return null;
        },
      }),
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      // Seed persisted preferences snapshot into cache.db so we can prove QueryClient -> cache.db fallback.
      const seedStorage = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_sess_1' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await seedStorage.cache.saveQuerySnapshot({
        queryHash: hashKey(['me', 'preferences']),
        queryKey: ['me', 'preferences'],
        data: {
          calendar_timezone: 'America/Denver',
          show_hidden_files: true,
          mail_conversation_grouping: false,
          mail_hidden_views: ['newsletters'],
        },
        dataUpdatedAt: harness.clock.now() - 10_000,
        etag: '"pref-1"',
        latestSeq: null,
        persistedAt: harness.clock.nowIso(),
      });
      await seedStorage.close();

      const runtime = createTestWorkspaceRuntime(harness, {
        onDiskFull: (err) => {
          diskFullErrors.push(err);
        },
        createAppStores: (storeCtx) => {
          receivedCtx = storeCtx;
          storeCtx.registerSessionTeardown(async () => {
            teardownOrder.push('storeTeardown:start');
            // Verify SQLite cache.db is STILL OPEN when registerSessionTeardown runs!
            await storeCtx.storage.cache.setValue('teardown:marker', { ok: true });
            const readBack = await storeCtx.storage.cache.getValue<{ ok: boolean }>(
              'teardown:marker',
            );
            storageWritableDuringTeardown = readBack?.ok === true;
            teardownOrder.push('storeTeardown:end');
          });
          return createTestMobileAppStores({
            mail: {
              readConversation: async () => null,
            },
            notes: {
              readNote: async () => null,
            },
          });
        },
      });

      try {
        const readySnap = await waitForSnapshot(
          runtime,
          (s) => s.phase.kind === 'ready' && s.signedInSession?.userProfile?.id === 'usr_sess_1',
        );
        expect(receivedCtx).not.toBeNull();
        const storeCtx = receivedCtx!;

        // 1. Strictly React-free and TanStack-Query-free: NO queryClient property!
        expect('queryClient' in storeCtx).toBe(false);

        // 2. Scope, storage, and dual API clients.
        expect(storeCtx.scope).toEqual({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_sess_1',
          userId: 'usr_sess_1',
        });
        expect(storeCtx.storage.cache).toBe(readySnap.activeWorkspace!.storage.cache);
        expect(storeCtx.storage.durable).toBe(readySnap.activeWorkspace!.storage.durable);
        expect(storeCtx.apiClient).toBe(readySnap.signedInSession!.apiClient);
        expect(storeCtx.backgroundApiClient).toBeDefined();
        expect(storeCtx.backgroundApiClient).not.toBe(storeCtx.apiClient);

        // 3. Per-run isolated createDiskFullGuard + optional onDiskFull observer.
        expect(storeCtx.onDiskFull).toBeDefined();
        const guardA = storeCtx.createDiskFullGuard({
          onDiskFull: (err) => perRunDiskFullErrors.push(err),
        });
        const guardB = storeCtx.createDiskFullGuard();
        const diskFullErr = Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
          code: 'SQLITE_FULL',
        });
        const resA = await guardA.run(async () => {
          throw diskFullErr;
        });
        expect(resA).toEqual({ ok: false, diskFull: true, error: diskFullErr });
        expect(guardA.isDiskFull()).toBe(true);
        // Guard B stays completely independent (no single sticky session latch!).
        expect(guardB.isDiskFull()).toBe(false);
        const resB = await guardB.run(async () => 'still-ok');
        expect(resB).toEqual({ ok: true, diskFull: false, value: 'still-ok' });
        expect(perRunDiskFullErrors).toEqual([diskFullErr]);
        expect(diskFullErrors).toEqual([diskFullErr]);

        // 4. Dynamic getCapabilities().
        expect(storeCtx.getCapabilities()).toEqual(['mobile_oauth', 'drive_write_etag']);

        // 5. Authenticated httpTransport.
        expect(storeCtx.httpTransport.instanceUrl).toBe('https://outpost.example.test');
        expect(storeCtx.httpTransport.protocolRevision).toBe(1);
        expect(await storeCtx.httpTransport.getAccessToken()).toBe('acc_sess_1');
        const directRes = await storeCtx.httpTransport.fetchImpl(
          'https://outpost.example.test/api/v1/mail/messages/msg_html/safe-html',
          {
            headers: {
              Authorization: `Bearer ${await storeCtx.httpTransport.getAccessToken()}`,
            },
          },
        );
        expect(directRes.ok).toBe(true);
        expect(await directRes.json()).toEqual({ html: '<p>safe</p>' });

        // 6. Foreground getPreferences(): live QueryClient -> cache.db fallback -> safe defaults.
        // Live QueryClient overrides cache.db when present.
        runtime.getQueryClient().setQueryData(['me', 'preferences'], {
          calendar_timezone: 'Europe/Zurich',
          show_hidden_files: false,
          mail_conversation_grouping: true,
          mail_hidden_views: ['receipts'],
        });
        expect(await storeCtx.getPreferences()).toEqual({
          calendar_timezone: 'Europe/Zurich',
          show_hidden_files: false,
          mail_conversation_grouping: true,
          mail_hidden_views: ['receipts'],
        });

        // Remove from QueryClient -> falls back to persisted cache.db query_snapshots.
        runtime.getQueryClient().removeQueries({ queryKey: ['me', 'preferences'], exact: true });
        // Restore seeded snapshot value (query persistence may have persisted the Zurich update).
        await storeCtx.storage.cache.saveQuerySnapshot({
          queryHash: hashKey(['me', 'preferences']),
          queryKey: ['me', 'preferences'],
          data: {
            calendar_timezone: 'America/Denver',
            show_hidden_files: true,
            mail_conversation_grouping: false,
            mail_hidden_views: ['newsletters'],
          },
          dataUpdatedAt: harness.clock.now(),
          etag: null,
          latestSeq: null,
          persistedAt: harness.clock.nowIso(),
        });
        expect(await storeCtx.getPreferences()).toEqual({
          calendar_timezone: 'America/Denver',
          show_hidden_files: true,
          mail_conversation_grouping: false,
          mail_hidden_views: ['newsletters'],
        });

        // Remove from cache.db too -> falls back safely to DEFAULT_APP_PREFERENCES.
        await storeCtx.storage.cache.deleteQuerySnapshot(hashKey(['me', 'preferences']));
        expect(await storeCtx.getPreferences()).toEqual(DEFAULT_APP_PREFERENCES);

        // 7. Observe storage.close() ordering relative to registerSessionTeardown.
        const origClose = readySnap.activeWorkspace!.storage.close.bind(
          readySnap.activeWorkspace!.storage,
        );
        jest.spyOn(readySnap.activeWorkspace!.storage, 'close').mockImplementation(async () => {
          teardownOrder.push('storage:close');
          await origClose();
        });

        await runtime.dispose();

        expect(storageWritableDuringTeardown).toBe(true);
        expect(teardownOrder).toEqual([
          'storeTeardown:start',
          'storeTeardown:end',
          'storage:close',
        ]);
      } finally {
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('recovers from open_storage & session_start failures, disposes partial resources before storage.close(), persists diagnostics across retry and cold restart, and clears them on wipe', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let failOpenCount = 1;
    let failDriveManagerCount = 1;
    const partialCleanupEvents: string[] = [];

    const baseHarness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch({
        onRequest: (url) => {
          if (url.endsWith('/api/v1/notes')) {
            return new Response(JSON.stringify({ items: [{ id: 'note_online' }] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return null;
        },
      }),
      transportOverrides: {
        createDriveTransferManager: () => {
          if (failDriveManagerCount > 0) {
            failDriveManagerCount -= 1;
            throw Object.assign(new Error('Drive transfer store init boom'), {
              code: 'ERR_DRIVE_INIT',
            });
          }
          return createFakeDriveTransferManager();
        },
      },
    });

    const baseDriver = baseHarness.ports.platform.sqliteDriver;
    let openedDbCloses = 0;
    const flakyDriver = {
      ...baseDriver,
      open: async (dbPath: string) => {
        if (failOpenCount > 0) {
          failOpenCount -= 1;
          throw Object.assign(new Error('SQLITE_CANTOPEN: disk permission denied'), {
            code: 'SQLITE_CANTOPEN',
          });
        }
        const db = await baseDriver.open(dbPath);
        const origClose = db.close.bind(db);
        const wrappedDb = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
          close: async () => {
            openedDbCloses += 1;
            partialCleanupEvents.push('sqlite:close');
            await origClose();
          },
        });
        return wrappedDb;
      },
    };

    const harness = {
      ...baseHarness,
      ports: {
        ...baseHarness.ports,
        platform: {
          ...baseHarness.ports.platform,
          sqliteDriver: flakyDriver,
        },
      },
    };

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
      });

      const runtime1 = createTestWorkspaceRuntime(harness, {
        coldLaunchHydrationTimeoutMs: COLD_LAUNCH_HYDRATION_TIMEOUT_MS,
        createAppStores: (storeCtx) => {
          storeCtx.registerSessionTeardown(async () => {
            partialCleanupEvents.push('storeTeardown');
            // Must run while SQLite is still open during partial failure cleanup!
            await storeCtx.storage.cache.setValue('partial:teardown', true);
          });
          return createTestMobileAppStores();
        },
      });

      try {
        // Attempt 1: open_storage failure releases splash IMMEDIATELY without advancing 1.5s clock!
        const err1Snap = await waitForSnapshot(runtime1, (s) => s.phase.kind === 'storage_error');
        expect(err1Snap.splashReleased).toBe(true);
        expect(err1Snap.activeWorkspace).toBeNull();
        expect(err1Snap.signedInSession).not.toBeNull();
        if (err1Snap.phase.kind !== 'storage_error') {
          throw new Error('Expected storage_error phase');
        }
        expect(err1Snap.phase.error).toMatchObject({
          message: 'SQLITE_CANTOPEN: disk permission denied',
          code: 'SQLITE_CANTOPEN',
          stage: 'open_storage',
          attemptCount: 1,
        });
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          'Outpost mobile startSignedInSession failed:',
          expect.objectContaining({
            message: 'SQLITE_CANTOPEN: disk permission denied',
            code: 'SQLITE_CANTOPEN',
          }),
        );
        expect(err1Snap.startupStorageErrors).toHaveLength(1);

        // SignedInSession stays online under storage_error!
        const onlineResp = await err1Snap.signedInSession!.apiFetch(
          'https://outpost.example.test/api/v1/notes',
        );
        expect(onlineResp.ok).toBe(true);
        expect(await onlineResp.json()).toEqual({ items: [{ id: 'note_online' }] });

        // Attempt 2 via retryStartupStorage(): storage opens, AppStores/PendingChanges/SyncEngine start,
        // then createDriveTransferManager throws -> partial resources dispose cleanly (storeTeardown BEFORE sqlite:close)!
        harness.clock.advanceBySync(1_000);
        runtime1.retryStartupStorage();
        const err2Snap = await waitForSnapshot(
          runtime1,
          (s) =>
            s.phase.kind === 'storage_error' &&
            !s.retryingStartupStorage &&
            s.phase.error.stage === 'session_start',
        );
        expect(err2Snap.phase.kind).toBe('storage_error');
        if (err2Snap.phase.kind !== 'storage_error') {
          throw new Error('Expected session_start storage_error');
        }
        expect(err2Snap.phase.error).toMatchObject({
          message: 'Drive transfer store init boom',
          code: 'ERR_DRIVE_INIT',
          stage: 'session_start',
          attemptCount: 2,
        });
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          'Outpost mobile startSignedInSession failed:',
          expect.objectContaining({
            message: 'Drive transfer store init boom',
            code: 'ERR_DRIVE_INIT',
          }),
        );
        expect(err2Snap.startupStorageErrors).toHaveLength(2);
        expect(openedDbCloses).toBe(2); // Both cache.db and durable.db closed on partial failure!
        expect(partialCleanupEvents[0]).toBe('storeTeardown');
        expect(partialCleanupEvents.indexOf('sqlite:close')).toBeGreaterThan(
          partialCleanupEvents.indexOf('storeTeardown'),
        );
        // Replay rules registered during failed attempt were unregistered cleanly.
        expect(err2Snap.signedInSession!.queueRegistry.has('drive.item.rename')).toBe(false);

        // Attempt 3 via retryStartupStorage(): recovers cleanly to ready, preserving diagnostics history!
        harness.clock.advanceBySync(1_000);
        runtime1.retryStartupStorage();
        const readySnap = await waitForSnapshot(runtime1, (s) => s.phase.kind === 'ready');
        expect(readySnap.retryingStartupStorage).toBe(false);
        expect(readySnap.activeWorkspace).not.toBeNull();
        expect(readySnap.startupStorageErrors).toHaveLength(2);
      } finally {
        await runtime1.dispose();
      }

      // Cold restart (brand-new runtime on same storageRoots) STILL retains persisted diagnostics!
      const runtime2 = createTestWorkspaceRuntime(harness);
      try {
        const restartedSnap = await waitForSnapshot(runtime2, (s) => s.phase.kind === 'ready');
        expect(restartedSnap.startupStorageErrors).toHaveLength(2);
        expect(restartedSnap.startupStorageErrors[0]).toMatchObject({
          stage: 'session_start',
          code: 'ERR_DRIVE_INIT',
        });
        expect(restartedSnap.startupStorageErrors[1]).toMatchObject({
          stage: 'open_storage',
          code: 'SQLITE_CANTOPEN',
        });

        // Terminal wipe clears persisted startupStorageErrors both in memory and on disk!
        await runtime2.signOut();
        expect(runtime2.getSnapshot().startupStorageErrors).toEqual([]);
        const persistedStore = createStartupStorageErrorsStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        expect(await persistedStore.read()).toEqual([]);
      } finally {
        await runtime2.dispose();
      }
    } finally {
      consoleErrorSpy.mockRestore();
      await baseHarness.cleanup();
    }
  });

  it('pre-registers dev.diagnostics.test_ping so persisted offline probes drain cleanly after cold restart, passes driveStore alongside cacheStore to Drive replay rules for two-table ancestry (Spec 14), and retries held Drive rows on capability updates', async () => {
    const devPingRequests: string[] = [];
    const driveGetItemRequests: string[] = [];
    const driveRenameRequests: string[] = [];
    const driveTrashRequests: string[] = [];
    const driveMutationOrder: string[] = [];
    let readParentMapCalls = 0;
    let currentCapabilities: readonly string[] = ['mobile_oauth'];
    const devPingDrained = createDeferred<void>();
    const renameDrained = createDeferred<void>();

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          if (url.includes('/api/v1/meta')) {
            return new Response(
              JSON.stringify({
                server_version: '1.4.0',
                mobile_protocol_revision: 1,
                min_mobile_protocol_revision: 1,
                warn_mobile_protocol_revision: 1,
                capabilities: currentCapabilities,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.includes('/api/v1/me/capabilities')) {
            return new Response(
              JSON.stringify({
                capabilities: currentCapabilities,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.endsWith('/api/v1/me') && init?.headers) {
            const headers = new Headers(init.headers);
            if (headers.get('Idempotency-Key') === '33333333-4444-4555-8666-777777777777') {
              devPingRequests.push(url);
              devPingDrained.resolve();
            }
          }
          if (method === 'GET' && url.includes('/api/v1/drive/items/')) {
            driveGetItemRequests.push(url);
            return new Response(JSON.stringify({ id: 'unexpected', parent_id: null }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (method === 'PATCH' && url.includes('/api/v1/drive/items/itm_rename_1')) {
            driveRenameRequests.push(url);
            driveMutationOrder.push('rename');
            renameDrained.resolve();
            return new Response(
              JSON.stringify({
                id: 'itm_rename_1',
                kind: 'file',
                name: 'Renamed.txt',
                path: '/Root Folder/Sub Folder/Renamed.txt',
                parent_id: 'fld_sub',
                size_bytes: 12,
                starred: false,
                hidden: false,
                modified_at: '2026-01-15T12:05:00.000Z',
                write_etag: '"etag-2"',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (method === 'POST' && url.includes('/api/v1/drive/trash/impact')) {
            return new Response(JSON.stringify({ active_share_count: 0 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (method === 'POST' && url.includes('/api/v1/drive/trash')) {
            driveTrashRequests.push(url);
            driveMutationOrder.push('trash');
            return new Response(JSON.stringify({ trashed: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return null;
        },
      }),
      transportOverrides: {
        isDevDiagnosticsEnabled: () => true,
        registerDevDiagnosticsTestAction: (registry) =>
          registerTestOnlyAction(registry, {
            action: 'dev.diagnostics.test_ping',
            description: 'Dev diagnostic ping probe',
            lateReplayPolicy: 'Safe read-only probe',
            conflictPolicy: 'Discardable',
            execute: async (ctx) => {
              const response = await ctx.sendRequest('/api/v1/me', { method: 'GET' });
              return classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
            },
          }),
      },
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      // Seed a persisted `dev.diagnostics.test_ping` pending change AND a two-table Drive folder
      // ancestry in cache.db: `fld_root` (parent_id = '') -> `fld_sub` ONLY in `drive_cached_items`,
      // plus `itm_rename_1` -> `fld_sub` in `drive_search_items`.
      const seedStorage = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_sess_1' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await seedStorage.durable.enqueuePendingChange({
        id: 'chg_dev_ping_1',
        itemKey: 'dev:diagnostics_ping',
        entityType: 'dev_diagnostics',
        entityId: 'ping',
        action: 'dev.diagnostics.test_ping',
        payload: { note: 'Cold restart probe' },
        idempotencyKey: '33333333-4444-4555-8666-777777777777',
        displayLabel: 'Dev sync test change',
      });
      await seedStorage.cache.withTransaction(async (tx) => {
        await upsertDriveBulkItemsTx(
          tx,
          [
            {
              id: 'fld_root',
              kind: 'folder',
              name: 'Root Folder',
              path: 'Root Folder',
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-01-15T12:00:00.000Z',
            },
            {
              id: 'fld_sub',
              kind: 'folder',
              name: 'Sub Folder',
              parent_id: 'fld_root',
              path: 'Root Folder/Sub Folder',
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-01-15T12:00:00.000Z',
            },
          ],
          { now: '2026-01-15T12:00:00.000Z' },
        );
        await upsertDriveSearchItemsTx(
          tx,
          [
            {
              id: 'itm_rename_1',
              kind: 'file',
              name: 'Original.txt',
              parent_id: 'fld_sub',
              path: '/Root Folder/Sub Folder/Original.txt',
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-01-15T12:00:00.000Z',
            },
          ],
          { now: '2026-01-15T12:00:00.000Z' },
        );
      });
      await seedStorage.close();

      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: (ctx) => {
          const stores = createDefaultMobileAppStores(ctx);
          return {
            ...stores,
            drive: {
              ...stores.drive,
              readParentMap: async () => {
                readParentMapCalls += 1;
                return stores.drive.readParentMap();
              },
            },
          };
        },
      });
      try {
        const readySnap = await waitForSnapshot(
          runtime,
          (s) => s.phase.kind === 'ready' && s.signedInSession?.userProfile?.id === 'usr_sess_1',
        );
        const ws = readySnap.activeWorkspace!;

        // 1. Pre-registered `dev.diagnostics.test_ping` drained cleanly on cold restart!
        await devPingDrained.promise;
        await ws.queueEngine.flush();
        expect(devPingRequests).toHaveLength(1);
        expect(
          ws.queueEngine.getSnapshot().items.find((row) => row.id === 'chg_dev_ping_1'),
        ).toBeUndefined();

        // 2. Enqueue a Drive rename while `drive_mutation_preconditions` capability is missing ->
        // parks in `waiting_user` with CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS.
        const renameRow = await enqueueDriveItemRename(
          ws.queueEngine,
          {
            itemId: 'itm_rename_1',
            kind: 'file',
            parentId: 'fld_sub',
            previousName: 'Original.txt',
            name: 'Renamed.txt',
            expectedWriteEtag: '"etag-1"',
            capabilities: ['drive_mutation_preconditions'],
          },
          ws.storage.durable,
          ws.driveStagingStore,
        );
        await ws.queueEngine.flush();
        const heldRow = ws.queueEngine.getSnapshot().items.find((r) => r.id === renameRow.id);
        expect(heldRow?.status).toBe('waiting_user');
        expect(heldRow?.lastErrorCode).toBe(
          DRIVE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS,
        );

        // 3. Also enqueue a Trash of ancestor `fld_root` whose link to `fld_sub` ONLY exists in
        // `drive_cached_items` (two-table ancestry via `stores.drive.readParentMap()`):
        // when capabilities upgrade, `drive.item.trash` discovers the descendant dependency from
        // `stores.drive` with ZERO `GET /api/v1/drive/items/...` ancestry fetches and waits for
        // `itm_rename_1` to finish first!
        await enqueueDriveItemTrash(
          ws.queueEngine,
          {
            itemId: 'fld_root',
            kind: 'folder',
            parentId: null,
            name: 'Root Folder',
            expectedWriteEtag: '"etag-root-1"',
            knownActiveShareCount: 0,
            capabilities: ['drive_mutation_preconditions'],
          },
          ws.storage.durable,
          ws.driveStagingStore,
        );
        expect(
          ws.queueEngine
            .getSnapshot()
            .items.some((r) => r.action === DRIVE_PENDING_ACTIONS.ITEM_TRASH),
        ).toBe(true);

        // Upgrade server capabilities & refresh profile -> held Drive rows retry and drain!
        currentCapabilities = ['mobile_oauth', 'drive_mutation_preconditions'];
        await runtime.refreshUserProfile();
        await renameDrained.promise;
        await ws.queueEngine.flush();

        expect(driveRenameRequests).toHaveLength(1);
        expect(driveTrashRequests).toHaveLength(1);
        expect(driveMutationOrder).toEqual(['rename', 'trash']);
        // Zero fallback GET /api/v1/drive/items/... lookups + observed `stores.drive.readParentMap()`
        // proves foreground session lifecycle wired `driveStore: stores.drive` for two-table ancestry!
        expect(driveGetItemRequests).toEqual([]);
        expect(readParentMapCalls).toBeGreaterThan(0);
        expect(ws.queueEngine.getSnapshot().items).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('wires notesStore: stores.notes into foreground session startup Notes Pending Changes replay rules', async () => {
    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          if (url.includes('/api/v1/notes/nte_sess_1/pin') && method === 'PUT') {
            return new Response(null, { status: 204 });
          }
          if (url.includes('/api/v1/notes/nte_sess_1') && method === 'PUT') {
            return new Response(
              JSON.stringify({
                id: 'nte_sess_1',
                title: 'Session Note',
                name: 'Session Note.md',
                path: 'Notes/Session Note.md',
                rel_path: 'Session Note.md',
                parent_id: 'itm_root',
                note_folder_id: 'itm_root',
                in_note_folder: true,
                etag: '"e2"',
                modified_at: '2026-01-15T12:05:00.000Z',
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json', ETag: '"e2"' },
              },
            );
          }
          return null;
        },
      }),
    });

    try {
      let projectCalls = 0;
      let pinCalls = 0;
      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: (ctx) => {
          const stores = createDefaultMobileAppStores(ctx);
          return {
            ...stores,
            notes: {
              ...stores.notes,
              projectReplayedNote: async (input, options) => {
                projectCalls += 1;
                return stores.notes.projectReplayedNote(input, options);
              },
              setNotesPinned: async (noteIds, pinned, options) => {
                pinCalls += 1;
                return stores.notes.setNotesPinned(noteIds, pinned, options);
              },
            },
          };
        },
      });

      try {
        const readySnap = await waitForSnapshot(
          runtime,
          (s) => s.phase.kind === 'ready' && s.signedInSession?.userProfile?.id === 'usr_sess_1',
        );
        const ws = readySnap.activeWorkspace!;
        expect(ws).not.toBeNull();

        await ws.stores.notes.upsertOfflineNotes([
          {
            noteId: 'nte_sess_1',
            title: 'Session Note',
            name: 'Session Note.md',
            path: 'Notes/Session Note.md',
            relPath: 'Session Note.md',
            parentId: 'itm_root',
            noteFolderId: 'itm_root',
            inNoteFolder: true,
            pinned: false,
            content: 'Before session save',
            etag: '"e1"',
            modifiedAt: '2026-01-15T12:00:00.000Z',
          },
        ]);

        await enqueueNoteSave(ws.queueEngine, ws.notesStagingStore, {
          serverNoteId: 'nte_sess_1',
          ifMatch: '"e1"',
          content: 'After session save #wired',
          title: 'Session Note',
        });
        await enqueueNotePin(ws.queueEngine, ws.notesStagingStore, {
          serverNoteId: 'nte_sess_1',
          pinned: true,
        });

        expect((await ws.queueEngine.flush()).counts.total).toBe(0);
        expect(projectCalls).toBe(1);
        expect(pinCalls).toBe(1);
        expect(await ws.stores.notes.readNote('nte_sess_1')).toMatchObject({
          noteId: 'nte_sess_1',
          content: 'After session save #wired',
          etag: '"e2"',
          pinned: true,
          tags: ['wired'],
        });
      } finally {
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('forwards Drive & Note sync changes to filesProvider.notifyDriveChanges and driveTransferManager.syncFromDriveChanges, and forwards wifi/ethernet changes', async () => {
    const syncChangesDelivered = createDeferred<void>();
    const driveManagerChanges: SyncChangeItem[] = [];
    const fakeDriveManager = createFakeDriveTransferManager({
      onSyncFromDriveChanges: (changes) => {
        for (const c of changes as readonly SyncChangeItem[]) {
          driveManagerChanges.push(c);
        }
      },
    });

    const harness = await createTestRuntimePorts({
      initialNetwork: { isConnected: true, isInternetReachable: true, kind: 'cellular' },
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch({
        onSyncChanges: () => {
          syncChangesDelivered.resolve();
          return new Response(
            JSON.stringify({
              items: [
                {
                  seq: 10,
                  pillar: 'drive',
                  resource_type: 'item',
                  resource_id: 'drv_1',
                  parent_id: null,
                  etag: '"e1"',
                  op: 'upsert',
                },
                {
                  seq: 11,
                  pillar: 'notes',
                  resource_type: 'note_metadata',
                  resource_id: 'note_1',
                  parent_id: 'fld_notes',
                  etag: '"e2"',
                  op: 'upsert',
                },
                {
                  seq: 12,
                  pillar: 'notes',
                  resource_type: 'scratchpad',
                  resource_id: 'sp_1',
                  parent_id: null,
                  etag: '"e3"',
                  op: 'upsert',
                },
                {
                  seq: 13,
                  pillar: 'mail',
                  resource_type: 'mail_message',
                  resource_id: 'msg_1',
                  parent_id: null,
                  etag: '"e4"',
                  op: 'upsert',
                },
              ],
              latest_seq: 13,
              has_more: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      }),
      transportOverrides: {
        createDriveTransferManager: () => fakeDriveManager,
      },
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      // Enable "Drive in Files app" in durable.db so hydrateDeviceSettingsControllers activates
      // filesProvider BEFORE SyncEngine runs its first delta catch-up.
      const seedStorage = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_sess_1' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await createDeviceSettingsStore({ durableStore: seedStorage.durable }).setBoolean(
        DEVICE_SETTING_KEYS.driveInFilesApp,
        true,
      );
      await seedStorage.cache.setSyncCursor('9', harness.clock.nowIso());
      await seedStorage.close();

      const runtime = createTestWorkspaceRuntime(harness);
      try {
        await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        await syncChangesDelivered.promise;
        await flushMicrotasks(40);

        // Files provider received the Drive item and Note metadata changes (NOT scratchpad or mail).
        const notifiedIds = harness.filesProvider.driveChangeBatches
          .flatMap((batch) => batch ?? [])
          .map((c) => c.resource_id);
        expect(notifiedIds).toEqual(['drv_1', 'note_1']);

        // DriveTransferManager also received the Available-Offline-relevant changes.
        expect(driveManagerChanges.map((c) => c.resource_id)).toEqual(['drv_1', 'note_1']);

        // Switching OS network from cellular -> wifi notifies DriveTransferManager.
        harness.network.setState({ kind: 'wifi' });
        await flushMicrotasks(10);
        expect(fakeDriveManager.networkChanges).toEqual(['wifi']);
      } finally {
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('wires real-engine terminal wipe teardown: awaits active store teardown, stops real Sync/Queue/DriveTransferManager & closes SQLite strictly before file deletion', async () => {
    const events: string[] = [];
    const sseConnected = createDeferred<void>();
    const teardownStarted = createDeferred<void>();
    const teardownGate = createDeferred<void>();
    let sseAborted = false;

    const fakeDriveManager = createFakeDriveTransferManager({
      onEvent: (event) => events.push(event),
    });

    const baseHarness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch({
        onEvents: (init) => {
          const signal = init?.signal;
          const stream = new ReadableStream({
            start(controller) {
              sseConnected.resolve();
              signal?.addEventListener(
                'abort',
                () => {
                  sseAborted = true;
                  events.push('syncEngine:sseAborted');
                  try {
                    controller.close();
                  } catch {
                    // Already closed.
                  }
                },
                { once: true },
              );
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        },
      }),
      transportOverrides: {
        createDriveTransferManager: () => fakeDriveManager,
      },
    });

    const baseFs = baseHarness.ports.platform.filesystem;
    const trackingFs = {
      ...baseFs,
      remove: async (targetPath: string) => {
        if (!events.includes('storage:remove')) {
          events.push('storage:remove');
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
          filesystem: trackingFs,
        },
      },
    };

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      let storageOpenInsideTeardown = false;
      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: (storeCtx) => {
          storeCtx.registerSessionTeardown(async () => {
            events.push('appStores:teardown:start');
            teardownStarted.resolve();
            await teardownGate.promise;
            await storeCtx.storage.cache.setValue('wipe:beforeClose', true);
            storageOpenInsideTeardown = true;
            events.push('appStores:teardown:end');
          });
          return createTestMobileAppStores();
        },
      });
      const detach = runtime.attachForeground(harness.uiShell);

      try {
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        await sseConnected.promise;

        const ws = readySnap.activeWorkspace!;
        const durableDbPath = ws.storage.layout.durableDbPath;
        const cacheDbPath = ws.storage.layout.cacheDbPath;
        expect(await baseFs.exists(durableDbPath)).toBe(true);
        expect(await baseFs.exists(cacheDbPath)).toBe(true);

        const origClose = ws.storage.close.bind(ws.storage);
        jest.spyOn(ws.storage, 'close').mockImplementation(async () => {
          events.push('storage:close');
          await origClose();
        });

        // Start terminal wipe via signOut(): MUST block before storage:remove until store teardown finishes.
        const signOutPromise = runtime.signOut();
        await teardownStarted.promise;
        await flushMicrotasks(20);
        expect(events).toContain('appStores:teardown:start');
        expect(events).not.toContain('storage:remove');
        expect(events).not.toContain('storage:close');

        teardownGate.resolve();
        await signOutPromise;

        expect(storageOpenInsideTeardown).toBe(true);
        expect(sseAborted).toBe(true);
        expect(fakeDriveManager.cancelAllCalls()).toBe(1);
        expect(fakeDriveManager.disposeCalls()).toBe(1);

        const idxTeardownStart = events.indexOf('appStores:teardown:start');
        const idxTeardownEnd = events.indexOf('appStores:teardown:end');
        const idxSseAborted = events.indexOf('syncEngine:sseAborted');
        const idxDriveCancelAll = events.indexOf('driveTransferManager:cancelAll');
        const idxDriveDispose = events.indexOf('driveTransferManager:dispose');
        const idxStorageClose = events.indexOf('storage:close');
        const idxStorageRemove = events.indexOf('storage:remove');

        expect(idxTeardownStart).toBeGreaterThan(-1);
        expect(idxTeardownEnd).toBeGreaterThan(idxTeardownStart);
        expect(idxSseAborted).toBeGreaterThan(-1);
        expect(idxDriveCancelAll).toBeGreaterThan(-1);
        expect(idxDriveDispose).toBeGreaterThan(idxDriveCancelAll);
        // Finding 5: live engines stop strictly BEFORE store teardowns run,
        // and store teardowns finish strictly BEFORE storage.close() and file deletion.
        expect(idxTeardownStart).toBeGreaterThan(idxSseAborted);
        expect(idxTeardownStart).toBeGreaterThan(idxDriveDispose);
        expect(idxStorageClose).toBeGreaterThan(idxTeardownEnd);
        expect(idxStorageRemove).toBeGreaterThan(idxStorageClose);

        // Real SQLite files are completely removed after teardown.
        expect(await baseFs.exists(durableDbPath)).toBe(false);
        expect(await baseFs.exists(cacheDbPath)).toBe(false);
        expect(runtime.getSnapshot().phase).toEqual({
          kind: 'signed_out',
          reason: 'user_sign_out',
        });
        expect(runtime.getSnapshot().activeWorkspace).toBeNull();
      } finally {
        teardownGate.resolve();
        detach();
        await runtime.dispose();
      }
    } finally {
      await baseHarness.cleanup();
    }
  });

  it('awaits an already in-flight real-engine session teardown (triggered by 426 app_too_old) before deleting SQLite files on wipe', async () => {
    const events: string[] = [];
    const inFlightTeardownStarted = createDeferred<void>();
    const inFlightTeardownGate = createDeferred<void>();

    const baseHarness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch(),
    });
    const baseFs = baseHarness.ports.platform.filesystem;
    const trackingFs = {
      ...baseFs,
      remove: async (targetPath: string) => {
        if (!events.includes('storage:remove')) {
          events.push('storage:remove');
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
          filesystem: trackingFs,
        },
      },
    };

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: (storeCtx) => {
          storeCtx.registerSessionTeardown(async () => {
            events.push('inFlight:storeTeardown:start');
            inFlightTeardownStarted.resolve();
            await inFlightTeardownGate.promise;
            events.push('inFlight:storeTeardown:end');
          });
          return createTestMobileAppStores();
        },
      });

      try {
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const durableDbPath = readySnap.activeWorkspace!.storage.layout.durableDbPath;
        const origClose = readySnap.activeWorkspace!.storage.close.bind(
          readySnap.activeWorkspace!.storage,
        );
        jest.spyOn(readySnap.activeWorkspace!.storage, 'close').mockImplementation(async () => {
          events.push('inFlight:storage:close');
          await origClose();
        });

        // 426 app_too_old starts real-engine teardown without wiping files.
        readySnap.authStore!.markAppTooOld({ minMobileProtocolRevision: 2 });
        await inFlightTeardownStarted.promise;
        expect(events).toEqual(['inFlight:storeTeardown:start']);

        // Trigger terminal wipe while that earlier real-engine teardown is still in flight.
        const wipePromise = runtime.signOut();
        await flushMicrotasks(20);
        expect(events).not.toContain('storage:remove');

        inFlightTeardownGate.resolve();
        await wipePromise;

        const idxEnd = events.indexOf('inFlight:storeTeardown:end');
        const idxClose = events.indexOf('inFlight:storage:close');
        const idxRemove = events.indexOf('storage:remove');
        expect(idxEnd).toBeGreaterThan(-1);
        expect(idxClose).toBeGreaterThan(idxEnd);
        expect(idxRemove).toBeGreaterThan(idxClose);
        expect(await baseFs.exists(durableDbPath)).toBe(false);
      } finally {
        inFlightTeardownGate.resolve();
        await runtime.dispose();
      }
    } finally {
      await baseHarness.cleanup();
    }
  });

  it('wipes durable.db without deadlock when a queued Pending Change receives auth.revoked (Finding 1A)', async () => {
    const deleteAttempted = createDeferred<void>();

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          if (method === 'DELETE' && url.includes('/api/v1/contacts/cnt_revoked')) {
            deleteAttempted.resolve();
            return new Response(
              JSON.stringify({
                type: 'about:blank',
                title: 'Session revoked',
                status: 401,
                code: 'auth.revoked',
                detail: 'This sign-in was revoked.',
              }),
              { status: 401, headers: { 'Content-Type': 'application/problem+json' } },
            );
          }
          return null;
        },
      }),
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      const seedStorage = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_sess_1' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      const durableDbPath = seedStorage.layout.durableDbPath;
      const cacheDbPath = seedStorage.layout.cacheDbPath;
      await seedStorage.durable.enqueuePendingChange({
        id: 'chg_revoked_1',
        itemKey: 'contact:cnt_revoked',
        entityType: 'contact',
        entityId: 'cnt_revoked',
        action: 'contacts.contact.delete',
        ifMatch: '"etag-rev-1"',
        payload: {
          contactId: 'cnt_revoked',
          addressBookId: 'ab_1',
          displayName: 'Revoked Contact',
          ifMatch: '"etag-rev-1"',
        },
        idempotencyKey: '44444444-5555-4666-8777-888888888888',
        displayLabel: 'Delete Revoked Contact',
      });
      await seedStorage.close();

      expect(await harness.ports.platform.filesystem.exists(durableDbPath)).toBe(true);

      const runtime = createTestWorkspaceRuntime(harness);
      const wipeCompleted = createDeferred<void>();
      const origResetOnWipe = harness.uiShell.resetOnWipe.bind(harness.uiShell);
      jest.spyOn(harness.uiShell, 'resetOnWipe').mockImplementation(() => {
        origResetOnWipe();
        wipeCompleted.resolve();
      });
      const detach = runtime.attachForeground(harness.uiShell);
      try {
        await deleteAttempted.promise;
        // Must complete all 4 wipe stages without deadlock!
        await wipeCompleted.promise;
        const signedOutSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out');
        expect(signedOutSnap.activeWorkspace).toBeNull();
        expect(signedOutSnap.signedInSession).toBeNull();
        expect(await harness.ports.platform.filesystem.exists(durableDbPath)).toBe(false);
        expect(await harness.ports.platform.filesystem.exists(cacheDbPath)).toBe(false);
      } finally {
        detach();
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('wipes durable.db without deadlock or post-close SQLite writes when a queued Pending Change gets 401 followed by invalid_grant refresh rejection (Finding 1B)', async () => {
    const deleteAttempted = createDeferred<void>();
    const refreshRejected = createDeferred<void>();
    let writesAfterClose = 0;
    let storageClosed = false;

    const rejectRefreshFetch = jest.fn(async () => {
      refreshRejected.resolve();
      return new Response(
        JSON.stringify({
          error: 'invalid_grant',
          error_description: 'Refresh token revoked',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const baseHarness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
        fetchImpl: rejectRefreshFetch,
      },
      fetchImpl: createSignedInFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          if (method === 'DELETE' && url.includes('/api/v1/contacts/cnt_401')) {
            deleteAttempted.resolve();
            return new Response(
              JSON.stringify({
                type: 'about:blank',
                title: 'Unauthorized',
                status: 401,
                code: 'auth.expired',
              }),
              { status: 401, headers: { 'Content-Type': 'application/problem+json' } },
            );
          }
          return null;
        },
      }),
    });

    const baseDriver = baseHarness.ports.platform.sqliteDriver;
    const trackingDriver = {
      ...baseDriver,
      open: async (dbPath: string) => {
        const db = await baseDriver.open(dbPath);
        const origRun = db.run.bind(db);
        const origClose = db.close.bind(db);
        let thisDbClosed = false;
        return Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
          run: async (...args: Parameters<typeof db.run>) => {
            if (thisDbClosed) {
              writesAfterClose += 1;
            }
            return origRun(...args);
          },
          close: async () => {
            thisDbClosed = true;
            storageClosed = true;
            await origClose();
          },
        });
      },
    };
    const harness = {
      ...baseHarness,
      ports: {
        ...baseHarness.ports,
        platform: {
          ...baseHarness.ports.platform,
          sqliteDriver: trackingDriver,
        },
      },
    };

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      const seedStorage = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_sess_1' },
        driver: baseDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      const durableDbPath = seedStorage.layout.durableDbPath;
      const cacheDbPath = seedStorage.layout.cacheDbPath;
      await seedStorage.durable.enqueuePendingChange({
        id: 'chg_401_1',
        itemKey: 'contact:cnt_401',
        entityType: 'contact',
        entityId: 'cnt_401',
        action: 'contacts.contact.delete',
        ifMatch: '"etag-401-1"',
        payload: {
          contactId: 'cnt_401',
          addressBookId: 'ab_1',
          displayName: 'Expired Contact',
          ifMatch: '"etag-401-1"',
        },
        idempotencyKey: '55555555-6666-4777-8888-999999999999',
        displayLabel: 'Delete Expired Contact',
      });
      await seedStorage.close();

      const runtime = createTestWorkspaceRuntime(harness);
      const wipeCompleted = createDeferred<void>();
      const origResetOnWipe = harness.uiShell.resetOnWipe.bind(harness.uiShell);
      jest.spyOn(harness.uiShell, 'resetOnWipe').mockImplementation(() => {
        origResetOnWipe();
        wipeCompleted.resolve();
      });
      const detach = runtime.attachForeground(harness.uiShell);
      try {
        await deleteAttempted.promise;
        await refreshRejected.promise;

        // Must complete all 4 wipe stages without deadlock or post-close SQLite writes!
        await wipeCompleted.promise;
        const signedOutSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out');
        expect(signedOutSnap.activeWorkspace).toBeNull();
        expect(signedOutSnap.signedInSession).toBeNull();

        expect(storageClosed).toBe(true);
        expect(writesAfterClose).toBe(0);
        expect(await harness.ports.platform.filesystem.exists(durableDbPath)).toBe(false);
        expect(await harness.ports.platform.filesystem.exists(cacheDbPath)).toBe(false);
      } finally {
        detach();
        await runtime.dispose();
      }
    } finally {
      await baseHarness.cleanup();
    }
  });

  it('replays capabilities loaded between onHydrated and ready so held Drive structural mutations unblock immediately (Finding 2)', async () => {
    const tusGate = createDeferred<null>();
    const tusFactoryEntered = createDeferred<void>();
    const capsFetched = createDeferred<void>();
    const renameDrained = createDeferred<void>();

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch({
        capabilities: ['mobile_oauth', 'drive_mutation_preconditions'],
        onRequest: (url, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          if (url.includes('/api/v1/me/capabilities')) {
            capsFetched.resolve();
          }
          if (method === 'PATCH' && url.includes('/api/v1/drive/items/itm_held_1')) {
            renameDrained.resolve();
            return new Response(
              JSON.stringify({
                id: 'itm_held_1',
                kind: 'file',
                name: 'Unblocked.txt',
                parent_id: null,
                write_etag: '"etag-2"',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return null;
        },
      }),
      transportOverrides: {
        createNativeTusTransport: async () => {
          tusFactoryEntered.resolve();
          return tusGate.promise;
        },
      },
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      // Seed a Drive structural rename already held in `waiting_user` from a prior run
      // before the Instance advertised `drive_mutation_preconditions`.
      const seedStorage = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_sess_1' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await seedStorage.durable.enqueuePendingChange({
        id: 'chg_held_drive_1',
        itemKey: 'drive:itm_held_1',
        entityType: 'drive',
        entityId: 'itm_held_1',
        action: DRIVE_PENDING_ACTIONS.ITEM_RENAME,
        ifMatch: '"etag-1"',
        payload: {
          itemId: 'itm_held_1',
          kind: 'file',
          parentId: null,
          previousName: 'Old.txt',
          name: 'Unblocked.txt',
          expectedWriteEtag: '"etag-1"',
        },
        idempotencyKey: '66666666-7777-4888-8999-000000000000',
        displayLabel: 'Rename Old.txt',
      });
      await seedStorage.durable.updatePendingChange('chg_held_drive_1', {
        status: 'waiting_user',
        lastErrorCode: DRIVE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS,
        lastError: 'Server capability required',
        updatedAt: harness.clock.nowIso(),
      });
      await seedStorage.close();

      const runtime = createTestWorkspaceRuntime(harness);
      try {
        // Startup pauses inside Stage 5 (`createNativeTusTransport`) AFTER `onHydrated`
        // triggered profile + capabilities fetch, BEFORE `run.startedSession` is assigned.
        await tusFactoryEntered.promise;
        await capsFetched.promise;
        await flushMicrotasks(20);
        expect(runtime.getSnapshot().phase.kind).toBe('signed_in_hydrating');

        // Finish startup -> `run.startedSession` receives the already-loaded capabilities
        // and immediately retries + drains the held Drive row!
        tusGate.resolve(null);
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        await renameDrained.promise;
        await readySnap.activeWorkspace!.queueEngine.flush();
        expect(readySnap.activeWorkspace!.queueEngine.getSnapshot().items).toEqual([]);
      } finally {
        tusGate.resolve(null);
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('releases splash immediately to storage_error even when persisting startupStorageErrors hangs on a slow disk (Finding 3)', async () => {
    const diagWriteEntered = createDeferred<void>();
    const diagWriteGate = createDeferred<void>();

    const baseHarness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch(),
    });
    const baseTextFiles = baseHarness.ports.platform.textFileStore;
    const baseDriver = baseHarness.ports.platform.sqliteDriver;

    const harness = {
      ...baseHarness,
      ports: {
        ...baseHarness.ports,
        platform: {
          ...baseHarness.ports.platform,
          sqliteDriver: {
            ...baseDriver,
            open: async () => {
              throw Object.assign(new Error('SQLITE_IOERR: disk stalled'), {
                code: 'SQLITE_IOERR',
              });
            },
          },
          textFileStore: {
            ...baseTextFiles,
            writeText: async (filePath: string, content: string) => {
              if (filePath.endsWith('outpost-startup-storage-errors.json')) {
                diagWriteEntered.resolve();
                await diagWriteGate.promise;
              }
              return baseTextFiles.writeText(filePath, content);
            },
          },
        },
      },
    };

    try {
      const sessionMetaStore = createSessionMetadataStore(harness.storageRoots, baseTextFiles);
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      const runtime = createTestWorkspaceRuntime(harness, {
        coldLaunchHydrationTimeoutMs: COLD_LAUNCH_HYDRATION_TIMEOUT_MS,
      });

      try {
        // Splash MUST release into `storage_error` IMMEDIATELY while the diagnostics write is STILL blocked!
        const errSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'storage_error');
        await diagWriteEntered.promise;
        expect(errSnap.splashReleased).toBe(true);
        expect(errSnap.phase.kind).toBe('storage_error');
        expect(diagWriteGate.isSettled()).toBe(false);
        expect(errSnap.startupStorageErrors).toHaveLength(1);
      } finally {
        diagWriteGate.resolve();
        await runtime.dispose();
      }
    } finally {
      await baseHarness.cleanup();
    }
  });

  it('cancels native tus transport when signOut() aborts mid-startup (Finding 4)', async () => {
    const driveCreateStarted = createDeferred<void>();
    const transportGate = createDeferred<void>();
    let cancelAllTransfersCalls = 0;
    let disposeTransportCalls = 0;

    const fakeNativeTransport = {
      isAsyncNative: true,
      startTusUpload: async () => undefined,
      startDownload: async () => undefined,
      pauseTransfer: async () => true,
      resumeTransfer: async () => true,
      cancelTransfer: async () => true,
      cancelAllTransfers: async () => {
        cancelAllTransfersCalls += 1;
        return [];
      },
      dispose: () => {
        disposeTransportCalls += 1;
      },
    };

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch(),
      transportOverrides: {
        createNativeTusTransport: async () => {
          driveCreateStarted.resolve();
          await transportGate.promise;
          return fakeNativeTransport;
        },
      },
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      const runtime = createTestWorkspaceRuntime(harness);
      try {
        await driveCreateStarted.promise;

        // Trigger signOut() while startup is still awaiting `createNativeTusTransport()`.
        const signOutPromise = runtime.signOut();
        await flushMicrotasks(10);
        transportGate.resolve();
        await signOutPromise;

        // Mid-startup abort cleanup MUST recognize wipe intent and cancel + dispose the orphan transport!
        expect(cancelAllTransfersCalls).toBe(1);
        expect(disposeTransportCalls).toBe(1);
        expect(runtime.getSnapshot().phase).toEqual({
          kind: 'signed_out',
          reason: 'user_sign_out',
        });
      } finally {
        transportGate.resolve();
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('bounds a hung reconcileNativeTransfers() on fake clock so wipe completes and deletes SQLite files (Finding 6)', async () => {
    const hungReconcile = createDeferred<void>();
    const driveDisposed = createDeferred<void>();
    const baseDriveManager = createFakeDriveTransferManager();
    const fakeDriveManager = {
      ...baseDriveManager,
      reconcileNativeTransfers: () => hungReconcile.promise,
      dispose: async () => {
        await baseDriveManager.dispose();
        driveDisposed.resolve();
      },
    };

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch(),
      transportOverrides: {
        createDriveTransferManager: () => fakeDriveManager,
      },
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      const runtime = createTestWorkspaceRuntime(harness);
      try {
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const durableDbPath = readySnap.activeWorkspace!.storage.layout.durableDbPath;
        expect(await harness.ports.platform.filesystem.exists(durableDbPath)).toBe(true);

        let wipeSettled = false;
        const signOutPromise = runtime.signOut().then(() => {
          wipeSettled = true;
        });

        // Wait until teardown reaches `driveTransferManager.dispose()` and arms the 2s
        // reconcile timeout on the fake clock.
        await driveDisposed.promise;
        await flushMicrotasks(10);

        // Just before the 2s timeout, teardown is still waiting on reconcileNativeTransfers.
        await harness.clock.advanceBy(1_999);
        expect(wipeSettled).toBe(false);

        // Crossing 2s unblocks teardown, closes SQLite, and deletes durable.db cleanly!
        await harness.clock.advanceBy(1);
        await signOutPromise;
        expect(wipeSettled).toBe(true);
        expect(await harness.ports.platform.filesystem.exists(durableDbPath)).toBe(false);
        expect(runtime.getSnapshot().phase).toEqual({
          kind: 'signed_out',
          reason: 'user_sign_out',
        });
      } finally {
        hungReconcile.resolve();
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('wires stores.contacts into Contacts replay rules during foreground session startup (#1730)', async () => {
    const deleteHandled = createDeferred<void>();
    const evictedIds: string[][] = [];
    const evictionCalled = createDeferred<void>();

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl: createSignedInFetch({
        onRequest: (url, init) => {
          if (
            init?.method?.toUpperCase() === 'DELETE' &&
            url.includes('/api/v1/contacts/cnt_fg_1')
          ) {
            deleteHandled.resolve();
            return new Response(null, { status: 204 });
          }
          return null;
        },
      }),
    });

    try {
      const sessionMetaStore = createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      );
      await sessionMetaStore.write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_sess_1',
        userId: 'usr_sess_1',
      });

      const seedStorage = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_sess_1' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await seedStorage.durable.enqueuePendingChange({
        id: 'chg_contacts_fg_1',
        itemKey: 'contact:cnt_fg_1',
        entityType: 'contact',
        entityId: 'cnt_fg_1',
        action: 'contacts.contact.delete',
        ifMatch: '"etag-fg-1"',
        payload: {
          contactId: 'cnt_fg_1',
          addressBookId: 'ab_1',
          displayName: 'Foreground Contact',
          ifMatch: '"etag-fg-1"',
        },
        idempotencyKey: '66666666-7777-4888-8999-aaaaaaaaaaaa',
        displayLabel: 'Delete Foreground Contact',
      });
      await seedStorage.close();

      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: () =>
          createTestMobileAppStores({
            contacts: {
              evictContacts: async (ids) => {
                evictedIds.push([...ids]);
                evictionCalled.resolve();
                return {
                  ok: true,
                  skipped: false,
                  stoppedReason: null,
                  deletedIds: [...ids],
                  bulkDeleted: ids.length,
                  ftsDeleted: ids.length,
                  recentItemsRemoved: 0,
                  indexKeysDeleted: 0,
                };
              },
            },
          }),
      });
      const detach = runtime.attachForeground(harness.uiShell);
      try {
        await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        await deleteHandled.promise;
        await evictionCalled.promise;
        expect(evictedIds).toEqual([['cnt_fg_1']]);
      } finally {
        detach();
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });
});
