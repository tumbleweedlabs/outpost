import { createOutpostClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
  createMemoryDocumentsProviderBridge,
} from '../../../modules/outpost-documents-provider/src';
import { createMemoryFileProviderBridge } from '../../../modules/outpost-file-provider/src';
import { createPendingChangesRegistry } from '../../queue/registry';
import { DEV_DIAGNOSTICS_TEST_ACTION } from '../../screens/dev-diagnostics/dev-diagnostics';
import { DRIVE_PREFERENCES_QUERY_KEY } from '../../screens/drive/drive-queries';
import { createDiskFullGuard } from '../../storage/bulk-cache';
import type { CacheStore } from '../../storage/cache-db';
import type { DurableNotesStagingStore } from '../../storage/durable-notes-staging';
import type { PendingChangesEngine } from '../../queue/engine';
import { DEFAULT_APP_PREFERENCES } from '../runtime/app-stores';
import {
  getRegisteredLocalRemindersFactory,
  registerLocalRemindersFactory,
  type LocalRemindersControllerHandle,
  type LocalRemindersFactory,
} from '../../notifications/local-reminders-seam';
import { openImportSheet, takePendingImportRequest } from '../../imports/import-bus';
import { openComposer, takePendingComposerRequest } from '../../navigation/composer-bus';
import {
  emitOverlayOpenInApp,
  getOverlayDetailStack,
  openInAppLink,
  subscribeOverlayOpenInApp,
} from '../../navigation/link-router';
import {
  getLastSelectedSettingsSection,
  requestSettingsSection,
  setLastSelectedSettingsSection,
  takePendingSettingsSectionRequest,
} from '../../navigation/settings-section-bus';
import {
  BACKGROUND_MAIL_SEND_TASK_NAME,
  BACKGROUND_TASK_RESULT,
  BACKGROUND_TASK_STATUS,
  defineBackgroundMailSendTask,
  type BackgroundMailSendTaskAdapter,
  type BackgroundTaskExecutionBody,
  type BackgroundTaskExpirationEvent,
} from '../../queue/background-mail-send';
import type { WaitingReminderNotificationsAdapter } from '../../queue/waiting-reminder';
import {
  getRememberedDriveFolder,
  setRememberedDriveFolder,
} from '../../screens/drive/drive-picker-memory';
import {
  cacheDraftImagePreview,
  getCachedDraftImagePreviews,
} from '../../screens/email/composer/attachment-manager';
import {
  getMailPreferences,
  setMailRowDensity,
  setShowMailAvatars,
} from '../../screens/email/mail-preferences';
import { getToastSnapshot, showToast } from '../../surfaces/toast-store';
import {
  getEvictionOnlyVersionForUrl,
  notifyAuthorizedImageAuthRefreshed,
} from '../authorized-image-cache';
import * as coreBarrel from '../index';
import * as runtimeBarrel from '../runtime/index';
import type { BackgroundWakeRequest, BackgroundWakeResult } from '../runtime/types';
import {
  createLiveFilesProviderPort,
  createLiveInstanceTransportPort,
  createLiveLocalPlatformPort,
  createLiveOsNativePort,
  createLiveWorkspaceRuntimePorts,
  runDetachedUiReset,
  type LiveExpoNetworkModuleLike,
} from './live-adapters';
import { defineLiveBackgroundTask, getLiveWorkspaceRuntime } from './live-runtime';

function createStubBackgroundTaskAdapter() {
  let definedTaskName: string | null = null;
  let definedExecutor: ((body?: BackgroundTaskExecutionBody) => Promise<number>) | null = null;
  let defineCalls = 0;
  const expiryListeners = new Set<(event?: BackgroundTaskExpirationEvent) => void>();

  const adapter: BackgroundMailSendTaskAdapter = {
    defineTask(taskName, executor) {
      defineCalls += 1;
      definedTaskName = taskName;
      definedExecutor = executor;
    },
    isTaskDefined(taskName) {
      return definedTaskName === taskName;
    },
    async getStatusAsync() {
      return BACKGROUND_TASK_STATUS.Available;
    },
    async isTaskRegisteredAsync() {
      return false;
    },
    async registerTaskAsync() {
      return undefined;
    },
    async unregisterTaskAsync() {
      return undefined;
    },
    addExpirationListener(listener) {
      expiryListeners.add(listener);
      return {
        remove() {
          expiryListeners.delete(listener);
        },
      };
    },
  };

  return {
    adapter,
    getDefinedTaskName: () => definedTaskName,
    getDefinedExecutor: () => definedExecutor,
    getDefineCalls: () => defineCalls,
    emitExpiration(event?: BackgroundTaskExpirationEvent) {
      for (const listener of [...expiryListeners]) {
        listener(event);
      }
    },
    getExpiryListenerCount: () => expiryListeners.size,
  };
}

describe('defineBackgroundMailSendTask optional executor override (#1652)', () => {
  it('routes task execution to the provided executor without touching notification permissions', async () => {
    const stubTask = createStubBackgroundTaskAdapter();
    const getPermissionsAsync = jest.fn();
    const requestPermissionsAsync = jest.fn();
    const notificationsAdapter: WaitingReminderNotificationsAdapter = {
      getPermissionsAsync,
      requestPermissionsAsync,
      scheduleNotificationAsync: jest.fn(),
      cancelScheduledNotificationAsync: jest.fn(),
      cancelAllScheduledNotificationsAsync: jest.fn(),
    };
    const seenBodies: (BackgroundTaskExecutionBody | undefined)[] = [];
    const customExecutor = jest.fn(async (body?: BackgroundTaskExecutionBody) => {
      seenBodies.push(body);
      return BACKGROUND_TASK_RESULT.Success;
    });

    defineBackgroundMailSendTask({
      adapter: stubTask.adapter,
      notificationsAdapter,
      executor: customExecutor,
    });

    // Idempotent second call must not redefine or call permissions.
    defineBackgroundMailSendTask({
      adapter: stubTask.adapter,
      notificationsAdapter,
      executor: customExecutor,
    });

    expect(stubTask.getDefineCalls()).toBe(1);
    expect(stubTask.getDefinedTaskName()).toBe(BACKGROUND_MAIL_SEND_TASK_NAME);
    expect(getPermissionsAsync).not.toHaveBeenCalled();
    expect(requestPermissionsAsync).not.toHaveBeenCalled();

    const executor = stubTask.getDefinedExecutor();
    expect(executor).not.toBeNull();
    const body: BackgroundTaskExecutionBody = { data: { trigger: 'periodic' } };
    const result = await executor!(body);
    expect(result).toBe(BACKGROUND_TASK_RESULT.Success);
    expect(customExecutor).toHaveBeenCalledTimes(1);
    expect(seenBodies).toEqual([body]);
    expect(getPermissionsAsync).not.toHaveBeenCalled();
    expect(requestPermissionsAsync).not.toHaveBeenCalled();
  });
});

describe('createLiveLocalPlatformPort & runDetachedUiReset (#1652)', () => {
  it('resolves iOS App Group and Android no-backup storage roots using resolveRuntimeIdentity', async () => {
    const iosPlatform = createLiveLocalPlatformPort({
      platform: 'ios',
      nativeApplicationId: 'com.tumbleweedlabs.outpost.dev',
      pathsProvider: {
        document: { uri: 'file:///var/mobile/Documents' },
        cache: { uri: 'file:///var/mobile/Library/Caches' },
        appleSharedContainers: {
          'group.com.tumbleweedlabs.outpost.dev': {
            uri: 'file:///var/mobile/Shared/AppGroup/dev',
          },
        },
      },
    });
    const iosRoots = await iosPlatform.resolveStorageRoots();
    expect(iosPlatform.platform).toBe('ios');
    expect(iosRoots.persistentBaseDir).toBe('file:///var/mobile/Documents');
    expect(iosRoots.cacheBaseDir).toBe('file:///var/mobile/Library/Caches');
    expect(iosRoots.handoffBaseDir).toBe('file:///var/mobile/Shared/AppGroup/dev');
    expect(iosRoots.sharedTransferStagingDir).toBe(
      'file:///var/mobile/Shared/AppGroup/dev/outpost-transfers',
    );
    expect(iosRoots.sharedMetadataDir).toBe(
      'file:///var/mobile/Shared/AppGroup/dev/outpost-shared-meta',
    );

    const androidPlatform = createLiveLocalPlatformPort({
      platform: 'android',
      nativeApplicationId: 'com.tumbleweedlabs.outpost',
      pathsProvider: {
        document: { uri: 'file:///data/user/0/com.tumbleweedlabs.outpost/files' },
        cache: { uri: 'file:///data/user/0/com.tumbleweedlabs.outpost/cache' },
      },
    });
    const androidRoots = await androidPlatform.resolveStorageRoots();
    expect(androidPlatform.platform).toBe('android');
    expect(androidRoots.handoffBaseDir).toBe(
      'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup',
    );
    expect(androidRoots.intakeDir).toBe(
      'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-intake',
    );
  });

  it('normalizes expo-network states, combines background conditions, and cleans up early unsubscribes', async () => {
    const networkListeners = new Set<
      (state: {
        readonly isConnected?: boolean | null;
        readonly isInternetReachable?: boolean | null;
        readonly type?: string | null;
      }) => void
    >();
    const fakeNetworkModule: LiveExpoNetworkModuleLike = {
      async getNetworkStateAsync() {
        return { isConnected: true, isInternetReachable: true, type: 'WIFI' };
      },
      addNetworkStateListener(listener) {
        networkListeners.add(listener);
        return {
          remove() {
            networkListeners.delete(listener);
          },
        };
      },
    };

    let resolveDeferredModule!: (mod: LiveExpoNetworkModuleLike) => void;
    const deferredLoad = new Promise<LiveExpoNetworkModuleLike>((resolve) => {
      resolveDeferredModule = resolve;
    });

    const platform = createLiveLocalPlatformPort({
      platform: 'ios',
      loadNetworkModule: async () => fakeNetworkModule,
      readPowerState: async () => ({
        batteryLevel: 0.15,
        charging: false,
        lowPowerMode: true,
      }),
    });

    expect(await platform.network.getState()).toEqual({
      isConnected: true,
      isInternetReachable: true,
      kind: 'wifi',
    });

    const seenKinds: string[] = [];
    const unsubscribe = platform.network.subscribe((snap) => {
      seenKinds.push(snap.kind);
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(networkListeners.size).toBe(1);

    for (const listener of [...networkListeners]) {
      listener({ isConnected: true, isInternetReachable: true, type: 'CELLULAR' });
      listener({ isConnected: false, isInternetReachable: false, type: 'NONE' });
      listener({ isConnected: true, isInternetReachable: true, type: 'ETHERNET' });
    }
    expect(seenKinds).toEqual(['cellular', 'unknown', 'ethernet']);
    unsubscribe();
    expect(networkListeners.size).toBe(0);

    // Early unsubscribe before async loader settles must not leak a native listener.
    const slowPlatform = createLiveLocalPlatformPort({
      platform: 'ios',
      loadNetworkModule: () => deferredLoad,
    });
    const unsubEarly = slowPlatform.network.subscribe(() => undefined);
    unsubEarly();
    resolveDeferredModule(fakeNetworkModule);
    await Promise.resolve();
    await Promise.resolve();
    expect(networkListeners.size).toBe(0);

    const conditions = await platform.readBackgroundConditions?.();
    expect(conditions).toEqual({
      networkConnected: true,
      batteryLevel: 0.15,
      charging: false,
      lowPowerMode: true,
    });
  });

  it('resets all UI singletons safely in runDetachedUiReset without a mounted React tree', async () => {
    showToast({ message: 'Transient toast', persistent: true });
    setMailRowDensity('compact');
    setShowMailAvatars(false);
    requestSettingsSection('security');
    setLastSelectedSettingsSection('mail');
    openInAppLink({
      appId: 'notes',
      kind: 'note',
      id: 'note-1',
      canonicalPath: '/notes/note-1',
    });
    emitOverlayOpenInApp({
      appId: 'tasks',
      kind: 'task',
      id: 'task-1',
      canonicalPath: '/tasks/task-1',
    });
    notifyAuthorizedImageAuthRefreshed();
    const epochBefore = getEvictionOnlyVersionForUrl('https://outpost.example/api/v1/me/photo');
    const draftImageUrl = '/api/v1/mail/drafts/drf_123/attachments/att_456';
    const draftImageHtml = `<img src="${draftImageUrl}" />`;
    cacheDraftImagePreview('https://outpost.example', draftImageUrl, 'data:image/png;base64,AAAA');
    expect(getCachedDraftImagePreviews(draftImageHtml, 'https://outpost.example').previewMap).toEqual(
      {
        [draftImageUrl]: 'data:image/png;base64,AAAA',
      },
    );
    openComposer({ subject: 'Unsent draft' });
    openImportSheet({ kind: 'webcal', url: 'webcal://calendar.example/feed.ics' });
    await setRememberedDriveFolder(null, 'default', {
      folderId: 'folder-1',
      trail: [{ id: 'folder-1', name: 'Docs' }],
    });

    expect(getToastSnapshot().length).toBeGreaterThan(0);
    expect(getOverlayDetailStack().length).toBeGreaterThan(0);

    runDetachedUiReset();

    expect(getToastSnapshot()).toEqual([]);
    expect(getMailPreferences()).toEqual({ rowDensity: 'comfortable', showAvatars: true });
    expect(takePendingSettingsSectionRequest()).toBeNull();
    expect(getLastSelectedSettingsSection()).toBeNull();
    expect(getOverlayDetailStack()).toEqual([]);
    const receivedOpenInApp: unknown[] = [];
    const unsubOpen = subscribeOverlayOpenInApp((target) => {
      receivedOpenInApp.push(target);
    });
    unsubOpen();
    expect(receivedOpenInApp).toEqual([]);
    expect(getEvictionOnlyVersionForUrl('https://outpost.example/api/v1/me/photo')).toBeGreaterThan(
      epochBefore,
    );
    expect(
      getCachedDraftImagePreviews(draftImageHtml, 'https://outpost.example').previewMap,
    ).toEqual({});
    expect(takePendingComposerRequest()).toBeNull();
    expect(takePendingImportRequest()).toBeNull();
    expect(getRememberedDriveFolder('default')).toBeNull();
  });
});

describe('createLiveFilesProviderPort & createLiveOsNativePort (#1652)', () => {
  it('adapts iOS File Provider and Android DocumentsProvider behind unified FilesProviderPort', async () => {
    const iosBridge = createMemoryFileProviderBridge();
    const iosPort = createLiveFilesProviderPort({
      platform: 'ios',
      fileProvider: iosBridge,
    });
    expect(iosPort.platform).toBe('ios');
    expect(iosPort.supported).toBe(true);

    // Disabling when not registered is a clean no-op without calling clearState.
    await iosPort.setEnabled(false);
    expect(iosBridge.getClearStateCount()).toBe(0);

    await iosPort.setEnabled(true);
    expect((await iosBridge.listDomains()).map((d) => d.id)).toEqual(['outpost-drive']);

    const iosSignaled = await iosPort.notifyDriveChanges([
      { seq: 1, pillar: 'drive', resource_type: 'item', resource_id: 'f1', op: 'upsert' },
    ]);
    expect(iosSignaled).toBe(true);
    expect(iosBridge.getSignals()).toEqual([
      { domainId: 'outpost-drive', containerIdentifier: 'workingSet' },
    ]);

    await iosPort.setEnabled(false);
    expect(await iosBridge.listDomains()).toEqual([]);
    const clearsAfterDisable = iosBridge.getClearStateCount();
    expect(clearsAfterDisable).toBeGreaterThan(0);

    await iosPort.setEnabled(true);
    await iosPort.teardown();
    expect(await iosBridge.listDomains()).toEqual([]);
    expect(iosBridge.getClearStateCount()).toBeGreaterThan(clearsAfterDisable);

    const androidBridge = createMemoryDocumentsProviderBridge();
    const androidPort = createLiveFilesProviderPort({
      platform: 'android',
      documentsProvider: androidBridge,
    });
    expect(androidPort.platform).toBe('android');
    expect(androidPort.supported).toBe(true);

    // Disabling when already disabled skips redundant native calls.
    await androidPort.setEnabled(false);
    expect(androidBridge.getRootsNotificationCount()).toBe(0);

    await androidPort.setEnabled(true);
    expect(await androidBridge.isEnabled()).toBe(true);

    const androidSignaled = await androidPort.notifyDriveChanges([
      {
        seq: 1,
        pillar: 'drive',
        resource_type: 'item',
        resource_id: 'f1',
        parent_id: 'dir-a',
        op: 'upsert',
      },
      {
        seq: 2,
        pillar: 'drive',
        resource_type: 'item',
        resource_id: 'f2',
        parent_id: 'dir-a',
        op: 'upsert',
      },
      { seq: 3, pillar: 'drive', resource_type: 'item', resource_id: 'f3', op: 'upsert' },
    ]);
    expect(androidSignaled).toBe(true);
    expect(androidBridge.getDocumentNotifications()).toEqual([
      'dir-a',
      DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
    ]);

    const rootsBeforeTeardown = androidBridge.getRootsNotificationCount();
    await androidPort.teardown();
    expect(await androidBridge.isEnabled()).toBe(false);
    expect(androidBridge.getClearStateCount()).toBeGreaterThan(0);
    expect(androidBridge.getRootsNotificationCount()).toBeGreaterThan(rootsBeforeTeardown);

    const conflictStore = await androidPort.resolveConflictHandoffStore?.({
      persistentBaseDir: 'file:///tmp/outpost-files',
      cacheBaseDir: 'file:///tmp/outpost-cache',
      handoffBaseDir: 'file:///tmp/outpost-no-backup',
    });
    expect(conflictStore).not.toBeNull();
    expect(conflictStore?.handoffRootDir).toBe(
      'file:///tmp/outpost-no-backup/outpost-files-provider-conflicts',
    );
    expect(typeof conflictStore?.listConflictFiles).toBe('function');
  });

  it('constructs OsNativePort without touching notification permissions and exposes reactive local reminders & identity getters', () => {
    const previousFactory = getRegisteredLocalRemindersFactory();
    const notificationsGetPerm = jest.fn();
    const notificationsRequestPerm = jest.fn();
    const notificationsAdapter: WaitingReminderNotificationsAdapter = {
      getPermissionsAsync: notificationsGetPerm,
      requestPermissionsAsync: notificationsRequestPerm,
      scheduleNotificationAsync: jest.fn(),
      cancelScheduledNotificationAsync: jest.fn(),
      cancelAllScheduledNotificationsAsync: jest.fn(),
    };

    try {
      const platformPort = createLiveLocalPlatformPort({ platform: 'ios' });
      const nativePort = createLiveOsNativePort({
        platformPort,
        platform: 'ios',
        nativeApplicationId: 'com.tumbleweedlabs.outpost.dev',
        notificationsAdapter,
      });

      expect(notificationsGetPerm).not.toHaveBeenCalled();
      expect(notificationsRequestPerm).not.toHaveBeenCalled();
      expect(nativePort.getPushAppId?.()).toBe('com.tumbleweedlabs.outpost.dev');
      expect(typeof nativePort.getTimeZone?.()).toBe('string');
      expect(nativePort.getTimeZone?.().length).toBeGreaterThan(0);
      expect(typeof nativePort.getDeviceMetadata?.().deviceName).toBe('string');
      expect(typeof nativePort.isAuthBridgeAvailable?.()).toBe('boolean');
      expect(nativePort.pushPermissions).toBe(notificationsAdapter);
      expect(nativePort.localNotificationTapSource).toBeDefined();
      expect(nativePort.foregroundLifecycle).toBeDefined();
      expect(nativePort.appStateSource).toBeDefined();
      expect(nativePort.linkingSource).toBeDefined();
      expect(nativePort.localAuthenticator).toBeDefined();
      expect(nativePort.screenPrivacy).toBeDefined();
      expect(nativePort.dogfoodOta).toBeDefined();
      expect(nativePort.filesProvider).toBeDefined();

      const seenFactories: (LocalRemindersFactory | null)[] = [];
      const unsub = nativePort.subscribeLocalRemindersFactory?.((next) => {
        seenFactories.push(next);
      });
      const dummyFactory: LocalRemindersFactory = () =>
        ({
          refresh: async () => undefined,
          cancelAllLocalReminders: async () => undefined,
          dispose: () => undefined,
        }) as LocalRemindersControllerHandle;
      const unreg = registerLocalRemindersFactory(dummyFactory);
      expect(nativePort.localRemindersFactory).toBe(dummyFactory);
      expect(seenFactories).toEqual([dummyFactory]);
      unreg();
      unsub?.();
    } finally {
      registerLocalRemindersFactory(previousFactory);
    }
  });
});

describe('createLiveInstanceTransportPort & createLiveWorkspaceRuntimePorts (#1652)', () => {
  it('binds real production adapters for every transport and screen/UI factory slot', async () => {
    const cancelAllMock = jest.fn(async () => ({ cancelledTransferIds: ['tx_1'] }));
    const transport = createLiveInstanceTransportPort({
      cancelNativeTransfersImpl: cancelAllMock,
    });

    expect(typeof transport.fetchImpl).toBe('function');
    expect(transport.protocolPolicy?.protocolRevision).toBeGreaterThan(0);
    expect(typeof transport.createHttpScheduler?.().schedule).toBe('function');
    expect(transport.drivePreferencesQueryKey).toEqual(DRIVE_PREFERENCES_QUERY_KEY);
    expect(
      transport.isAvailableOfflineSyncChange?.({ pillar: 'drive', resource_type: 'item' }),
    ).toBe(true);
    expect(
      transport.isAvailableOfflineSyncChange?.({ pillar: 'notes', resource_type: 'scratchpad' }),
    ).toBe(false);
    expect(typeof transport.createDriveTransferManager).toBe('function');
    expect(typeof transport.registerBackgroundAvailableOffline).toBe('function');
    expect(typeof transport.invalidateDriveQueries).toBe('function');
    expect(typeof transport.createNativeTusTransport).toBe('function');
    expect(typeof transport.isDevDiagnosticsEnabled).toBe('function');
    expect(typeof transport.runVisiblePushWarmPrefetch).toBe('function');
    expect(typeof transport.runInactiveTabPillarRefresh).toBe('function');

    await transport.cancelNativeTransfers?.();
    expect(cancelAllMock).toHaveBeenCalledTimes(1);

    const registry = createPendingChangesRegistry();
    const unregisterDiag = transport.registerDevDiagnosticsTestAction?.(registry);
    expect(registry.get(DEV_DIAGNOSTICS_TEST_ACTION)).toBeDefined();
    unregisterDiag?.();
    expect(registry.get(DEV_DIAGNOSTICS_TEST_ACTION)).toBeUndefined();

    const scratchpadMod = await transport.loadScratchpadSession?.();
    expect(typeof scratchpadMod?.createApiScratchpadTransport).toBe('function');
    expect(typeof scratchpadMod?.createCacheScratchpadOfflineCache).toBe('function');
    expect(typeof scratchpadMod?.getSharedScratchpadSession).toBe('function');

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    try {
      const apiClient = createOutpostClient({
        baseUrl: 'https://outpost.example',
        auth: { mode: 'bearer', getAccessToken: () => 'tok_1' },
        fetch: async () => new Response('{}', { status: 200 }),
      });

      const appearanceSync = transport.createLiveAppearanceSync?.({
        apiClient,
        queryClient,
        getAppearanceCacheStore: () => null,
        onApply: () => undefined,
      });
      expect(typeof appearanceSync?.sync).toBe('function');

      const dummyCache = {} as CacheStore;
      const dummyQueue = {} as PendingChangesEngine;
      const dummyNotesStaging = {} as DurableNotesStagingStore;

      const warmupRunners = transport.createWarmupRunners?.({
        scope: { instanceUrl: 'https://outpost.example', familyId: 'fam_1', userId: 'usr_1' },
        apiClient,
        backgroundApiClient: apiClient,
        cacheStore: dummyCache,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        notesHydrator: null,
        getCapabilities: () => [],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        getPreferences: async () => DEFAULT_APP_PREFERENCES,
      });
      expect(Object.keys(warmupRunners ?? {}).sort()).toEqual([
        'calendar',
        'contacts',
        'drive',
        'mail',
        'notes',
        'tasks',
      ]);

      const prefetchBindings = await transport.createBackgroundReadPrefetchSteps?.({
        instanceUrl: 'https://outpost.example',
        apiClient,
        cacheStore: dummyCache,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        notesHydrator: null,
        capabilities: [],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
      });
      expect(typeof prefetchBindings?.prefetchCalendar).toBe('function');
      expect(typeof prefetchBindings?.prefetchContacts).toBe('function');
      expect(typeof prefetchBindings?.prefetchTasks).toBe('function');
      expect(typeof prefetchBindings?.prefetchDrive).toBe('function');
      expect(typeof prefetchBindings?.prefetchNotes).toBe('function');
      expect(typeof prefetchBindings?.prefetchMail).toBe('function');
      expect(typeof prefetchBindings?.fetcherFor).toBe('function');
    } finally {
      queryClient.clear();
    }

    const ports = createLiveWorkspaceRuntimePorts();
    expect(ports.transport).toBeDefined();
    expect(ports.platform).toBeDefined();
    expect(ports.native).toBeDefined();
  });
});

describe('getLiveWorkspaceRuntime & defineLiveBackgroundTask (#1652)', () => {
  it('defines the native background task lazily without touching runtime or notification permissions, and routes wakes + OS expiry to runBackgroundWake', async () => {
    const stubTask = createStubBackgroundTaskAdapter();
    const receivedRequests: BackgroundWakeRequest[] = [];
    let getRuntimeCalls = 0;

    let releasePushWake!: (result: BackgroundWakeResult) => void;
    let pushWakeCancelled = false;

    const fakeRuntime = {
      async runBackgroundWake(request: BackgroundWakeRequest): Promise<BackgroundWakeResult> {
        receivedRequests.push(request);
        if (request.pushWake) {
          return await new Promise<BackgroundWakeResult>((resolve) => {
            const detachExpiry = request.onRegisterExpiry?.(() => {
              pushWakeCancelled = true;
              resolve({ resultCode: BACKGROUND_TASK_RESULT.Failed, outcome: 'aborted' });
            });
            releasePushWake = (res) => {
              detachExpiry?.();
              resolve(res);
            };
          });
        }
        return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'completed' };
      },
    };

    defineLiveBackgroundTask({
      adapter: stubTask.adapter,
      getRuntime: () => {
        getRuntimeCalls += 1;
        return fakeRuntime;
      },
    });

    // Defining the task at module load must NOT eagerly construct the live runtime.
    expect(getRuntimeCalls).toBe(0);
    expect(stubTask.getDefinedTaskName()).toBe(BACKGROUND_MAIL_SEND_TASK_NAME);
    const executor = stubTask.getDefinedExecutor();
    expect(executor).not.toBeNull();

    // Periodic wake routes cleanly into runBackgroundWake.
    const periodicResult = await executor!({ data: { trigger: 'processing' } });
    expect(periodicResult).toBe(BACKGROUND_TASK_RESULT.Success);
    expect(getRuntimeCalls).toBe(1);
    expect(receivedRequests[0]?.trigger).toBe('processing');
    expect(receivedRequests[0]?.pushWake).toBeNull();

    // Push wake attaches reference-scoped OS expiry cancellation.
    const pushPromise = executor!({
      data: { trigger: 'push_new_mail', reference: 'msg_42', eventType: 'mail' },
    });
    expect(stubTask.getExpiryListenerCount()).toBe(1);

    // Unrelated reference expiry must NOT abort msg_42.
    stubTask.emitExpiration({ trigger: 'push_new_mail', reference: 'msg_other' });
    expect(pushWakeCancelled).toBe(false);

    // Matching reference expiry aborts msg_42 cleanly.
    stubTask.emitExpiration({ trigger: 'push_new_mail', reference: 'msg_42' });
    const pushResult = await pushPromise;
    expect(pushWakeCancelled).toBe(true);
    expect(pushResult).toBe(BACKGROUND_TASK_RESULT.Failed);
    expect(receivedRequests[1]?.pushWake).toEqual({
      reference: 'msg_42',
      collapseId: null,
      eventType: 'mail',
    });
    // Clean up reference to keep linter happy if unused.
    expect(typeof releasePushWake).toBe('function');
  });

  it('returns a process-scoped singleton from getLiveWorkspaceRuntime and exports it from core/index.ts (not core/runtime/index.ts)', async () => {
    expect(coreBarrel.getLiveWorkspaceRuntime).toBe(getLiveWorkspaceRuntime);
    expect(coreBarrel.defineLiveBackgroundTask).toBe(defineLiveBackgroundTask);
    expect('getLiveWorkspaceRuntime' in runtimeBarrel).toBe(false);
    expect('defineLiveBackgroundTask' in runtimeBarrel).toBe(false);

    const first = getLiveWorkspaceRuntime();
    const second = getLiveWorkspaceRuntime();
    expect(second).toBe(first);

    try {
      expect(typeof first.attachForeground).toBe('function');
      expect(typeof first.runBackgroundWake).toBe('function');
      expect(first.getQueryClient()).toBeDefined();
      expect(first.getSnapshot().phase).toBeDefined();
    } finally {
      await first.dispose();
    }

    // Disposing the singleton clears the cached reference so a fresh runtime can be created.
    const recreated = getLiveWorkspaceRuntime();
    expect(recreated).not.toBe(first);
    await recreated.dispose();
  });
});
