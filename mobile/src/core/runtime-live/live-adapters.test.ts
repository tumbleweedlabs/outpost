import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient, getQuerySeq } from '@outpost/api-client';
import { hashKey, QueryClient } from '@tanstack/react-query';

import {
  DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
  createMemoryDocumentsProviderBridge,
} from '../../../modules/outpost-documents-provider/src';
import { createMemoryFileProviderBridge } from '../../../modules/outpost-file-provider/src';
import { MOBILE_CAPABILITIES } from '../../auth/capabilities';
import { CALENDAR_QUERY_KEYS } from '../../calendar-primitives/query-keys';
import type {
  CalendarEventDocument,
  CalendarEventResource,
  CalendarResource,
} from '../../calendar-primitives/types';
import {
  contactsQueryKeys,
  type AddressBook,
  type ContactDetail,
  type ContactDetailResult,
  type ContactPageResult,
  type ContactsIndex,
  type ContactSummary,
  type GroupSummary,
} from '../../contacts';
import { MAIL_QUERY_KEYS } from '../../mail/domain';
import { DEFAULT_INBOX_SELECTION_KEY } from '../../sync/background-prefetch';
import {
  ALL_NOTES_SCOPE,
  NOTES_QUERY_KEYS,
  noteItemFromOffline,
  type NoteFolderList,
  type NoteOfflineSummary,
  type NotesTagCount,
  type ScratchpadDocument,
} from '../../notes';
import { createPendingChangesRegistry } from '../../queue/registry';
import { DEV_DIAGNOSTICS_TEST_ACTION } from '../../screens/dev-diagnostics/dev-diagnostics';
import {
  DRIVE_PREFERENCES_QUERY_KEY,
  driveQueryKeys,
  type DriveItem,
  type DriveListing,
  type DriveTag,
} from '../../drive';
import { openCacheDatabase, type CacheStore } from '../../storage/cache-db';
import { createDiskFullGuard } from '../../storage/disk-full';
import type { DurableNotesStagingStore } from '../../storage/durable-notes-staging';
import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';
import { listRecentOpenedItems, recordRecentOpenedItem } from '../../storage/recent-activity';
import type { PendingChangesEngine } from '../../queue/engine';
import { DEFAULT_APP_PREFERENCES } from '../runtime/app-stores';
import { createTestMobileAppStores } from '../runtime/test-harness';
import { createMobileAppStores } from '../../stores';
import {
  createInactiveTabInvalidationRegistry,
  invalidateQueriesForChanges,
} from '../../sync/invalidation';
import { UNKNOWN_DEVICE_POWER_STATE } from '../../sync/warmup-coordinator';
import { TASKS_QUERY_KEYS, type TaskColumnResource, type TaskResource } from '../../tasks';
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
import type {
  BackgroundWakeRequest,
  BackgroundWakeResult,
  MobileWorkspaceRuntime,
} from '../runtime/types';
import {
  createLiveFilesProviderPort,
  createLiveInstanceTransportPort,
  createLiveLocalPlatformPort,
  createLiveOsNativePort,
  createLiveUiShellPort,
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

describe('defineBackgroundMailSendTask (#1652)', () => {
  it('routes task execution to the provided executor idempotently', async () => {
    const stubTask = createStubBackgroundTaskAdapter();
    const seenBodies: (BackgroundTaskExecutionBody | undefined)[] = [];
    const customExecutor = jest.fn(async (body?: BackgroundTaskExecutionBody) => {
      seenBodies.push(body);
      return BACKGROUND_TASK_RESULT.Success;
    });

    defineBackgroundMailSendTask({
      adapter: stubTask.adapter,
      executor: customExecutor,
    });

    // Idempotent second call must not redefine the task.
    defineBackgroundMailSendTask({
      adapter: stubTask.adapter,
      executor: customExecutor,
    });

    expect(stubTask.getDefineCalls()).toBe(1);
    expect(stubTask.getDefinedTaskName()).toBe(BACKGROUND_MAIL_SEND_TASK_NAME);

    const executor = stubTask.getDefinedExecutor();
    expect(executor).not.toBeNull();
    const body: BackgroundTaskExecutionBody = { data: { trigger: 'periodic' } };
    const result = await executor!(body);
    expect(result).toBe(BACKGROUND_TASK_RESULT.Success);
    expect(customExecutor).toHaveBeenCalledTimes(1);
    expect(seenBodies).toEqual([body]);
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
    expect(
      getCachedDraftImagePreviews(draftImageHtml, 'https://outpost.example').previewMap,
    ).toEqual({
      [draftImageUrl]: 'data:image/png;base64,AAAA',
    });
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

    // Startup reconciliation when not registered is a clean no-op without calling clearState.
    await iosPort.setEnabled(false, { reason: 'reconcile' });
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

    await iosPort.setEnabled(false, { reason: 'user' });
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

    // Startup reconciliation when already disabled skips redundant native calls.
    await androidPort.setEnabled(false, { reason: 'reconcile' });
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

  it('retrying a failed explicit Files app disable still runs clearState and Android notifyRootsChanged even when provider is already off (#1652 finding 2)', async () => {
    const baseIos = createMemoryFileProviderBridge();
    let iosClearAttempts = 0;
    let iosClearSucceeded = 0;
    const flakyIos = {
      ...baseIos,
      async clearState() {
        iosClearAttempts += 1;
        if (iosClearAttempts === 1) {
          throw new Error('transient clearState failure');
        }
        await baseIos.clearState();
        iosClearSucceeded += 1;
      },
    };
    const iosPort = createLiveFilesProviderPort({
      platform: 'ios',
      fileProvider: flakyIos,
    });

    await iosPort.setEnabled(true, { reason: 'user' });
    expect((await baseIos.listDomains()).map((d) => d.id)).toEqual(['outpost-drive']);

    // First disable removes domain, then clearState() throws.
    await expect(iosPort.setEnabled(false, { reason: 'user' })).rejects.toThrow(
      'transient clearState failure',
    );
    expect(await baseIos.listDomains()).toEqual([]);

    // Retry MUST still run clearState() even though listDomains() is now empty.
    await iosPort.setEnabled(false, { reason: 'user' });
    expect(iosClearAttempts).toBe(2);
    expect(iosClearSucceeded).toBe(1);

    const baseAndroid = createMemoryDocumentsProviderBridge();
    let androidClearAttempts = 0;
    let androidNotifyRootsCalls = 0;
    const flakyAndroid = {
      ...baseAndroid,
      async clearState() {
        androidClearAttempts += 1;
        if (androidClearAttempts === 1) {
          throw new Error('transient android clearState failure');
        }
        await baseAndroid.clearState();
      },
      async notifyRootsChanged() {
        androidNotifyRootsCalls += 1;
        return baseAndroid.notifyRootsChanged();
      },
    };
    const androidPort = createLiveFilesProviderPort({
      platform: 'android',
      documentsProvider: flakyAndroid,
    });

    await androidPort.setEnabled(true, { reason: 'user' });
    expect(await baseAndroid.isEnabled()).toBe(true);

    // First disable turns provider off, then clearState() fails before notifyRootsChanged().
    await expect(androidPort.setEnabled(false, { reason: 'user' })).rejects.toThrow(
      'transient android clearState failure',
    );
    expect(await baseAndroid.isEnabled()).toBe(false);
    expect(androidNotifyRootsCalls).toBe(0);

    // Retry MUST still run clearState() and notifyRootsChanged() even though isEnabled() is false.
    await androidPort.setEnabled(false, { reason: 'user' });
    expect(androidClearAttempts).toBe(2);
    expect(androidNotifyRootsCalls).toBe(1);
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
      expect(typeof nativePort.clearNativeDurableIntake).toBe('function');
      expect(typeof nativePort.clearNativeShareHandoff).toBe('function');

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

  it('wires clearNativeDurableIntake and clearNativeShareHandoff on OsNativePort (defaults and injected overrides)', async () => {
    const clearIntake = jest.fn(async () => undefined);
    const clearHandoff = jest.fn(async () => undefined);
    const platformPort = createLiveLocalPlatformPort({ platform: 'android' });

    const defaultNative = createLiveOsNativePort({ platformPort, platform: 'android' });
    await expect(defaultNative.clearNativeDurableIntake?.()).resolves.toBeUndefined();
    await expect(defaultNative.clearNativeShareHandoff?.()).resolves.toBeUndefined();

    const overriddenNative = createLiveOsNativePort({
      platformPort,
      platform: 'android',
      clearNativeDurableIntake: clearIntake,
      clearNativeShareHandoff: clearHandoff,
    });
    await overriddenNative.clearNativeDurableIntake?.();
    await overriddenNative.clearNativeShareHandoff?.();
    expect(clearIntake).toHaveBeenCalledTimes(1);
    expect(clearHandoff).toHaveBeenCalledTimes(1);
  });

  it('avoids double-invoking resetTheme() and clearAuthorizedImageCache() in createLiveUiShellPort.resetOnWipe()', () => {
    const resetTheme = jest.fn();
    const uiShell = createLiveUiShellPort({
      applyTheme: jest.fn(),
      resetTheme,
    });

    showToast({ message: 'Still mounted toast', persistent: true });
    notifyAuthorizedImageAuthRefreshed();
    const epochBefore = getEvictionOnlyVersionForUrl('https://outpost.example/api/v1/me/photo');

    uiShell.resetOnWipe();

    // Theme resets via `uiShell.resetTheme()` and AuthorizedImage clears via runtime internals;
    // `resetOnWipe()` must NOT double-invoke either one.
    expect(resetTheme).not.toHaveBeenCalled();
    expect(getEvictionOnlyVersionForUrl('https://outpost.example/api/v1/me/photo')).toBe(
      epochBefore,
    );
    expect(getToastSnapshot()).toEqual([]);

    uiShell.resetTheme();
    expect(resetTheme).toHaveBeenCalledTimes(1);

    uiShell.clearAuthorizedImageCache();
    expect(getEvictionOnlyVersionForUrl('https://outpost.example/api/v1/me/photo')).toBeGreaterThan(
      epochBefore,
    );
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
      const dummyStores = createTestMobileAppStores();

      const warmupRunners = transport.createWarmupRunners?.({
        scope: { instanceUrl: 'https://outpost.example', familyId: 'fam_1', userId: 'usr_1' },
        apiClient,
        backgroundApiClient: apiClient,
        cacheStore: dummyCache,
        stores: dummyStores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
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
        stores: dummyStores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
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

  it('skips duplicate per-change Calendar/Contacts/Tasks/Drive SQLite reconciliation in reconcilePillarCacheChange while preserving Drive storage & trash_item quiet-refresh gating (#1652, #1697, #1685)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-live-reconcile-'));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const teardownFns: (() => Promise<void> | void)[] = [];
    try {
      const apiClient = createOutpostClient({
        baseUrl: 'https://outpost.example',
        auth: { mode: 'bearer', getAccessToken: () => 'tok_1' },
        fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
      });
      const liveStores = createMobileAppStores({
        scope: {
          instanceUrl: 'https://outpost.example',
          userId: 'usr_1',
          familyId: 'fam_1',
        },
        storage: { cache: cacheStore },
        apiClient,
        backgroundApiClient: apiClient,
        getCapabilities: () => null,
        httpTransport: {
          instanceUrl: 'https://outpost.example',
          fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 }),
          getAccessToken: async () => 'tok_1',
          protocolRevision: 1,
        },
        getPreferences: async () => DEFAULT_APP_PREFERENCES,
        createDiskFullGuard,
        registerSessionTeardown: (fn) => {
          teardownFns.push(fn);
          return () => undefined;
        },
      });

      await liveStores.calendar.upsertCachedEventDocuments([
        {
          id: 'evt_del_1',
          uid: 'evt_del_1@example.test',
          calendar_id: 'cal_1',
          summary: 'Standup',
          start: '2026-12-20T09:00:00Z',
          end: '2026-12-20T09:30:00Z',
          all_day: false,
          timezone: 'UTC',
          etag: '"e-del-1"',
          read_only: false,
        } as unknown as CalendarEventDocument,
      ]);
      await liveStores.contacts.upsertFromDetail(
        {
          id: 'cnt_del_1',
          address_book_id: 'ab_1',
          display_name: 'Alex Rivera',
          first_name: 'Alex',
          last_name: 'Rivera',
          emails: [],
          phones: [],
          addresses: [],
          urls: [],
          group_ids: [],
        } as unknown as ContactDetail,
        '"c-del-1"',
      );
      await liveStores.tasks.upsertCachedTasks([
        {
          id: 'tsk_del_1',
          task_number: 1,
          ref: 'T-1',
          column_id: 'col_1',
          title: 'Ship fix',
          description: '',
          priority: 'none',
          position: 'a0',
          has_recurrence: false,
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          version: 1,
          etag: '"t-del-1"',
        },
      ]);
      await liveStores.drive.upsertCachedItems([
        {
          id: 'drv_del_1',
          kind: 'file',
          name: 'notes.txt',
          path: '/notes.txt',
          hidden: false,
          starred: false,
          size_bytes: 12,
        } as DriveItem,
      ]);

      expect(await liveStores.calendar.readEventDetail('evt_del_1')).not.toBeNull();
      expect(await liveStores.contacts.readContact('cnt_del_1')).not.toBeNull();
      expect(await liveStores.tasks.readTask('tsk_del_1')).not.toBeNull();
      expect(await liveStores.drive.readItem('drv_del_1')).not.toBeNull();

      const transport = createLiveInstanceTransportPort();
      expect(typeof transport.reconcilePillarCacheChange).toBe('function');

      const calendarOutcome = await transport.reconcilePillarCacheChange!({
        pillar: 'calendar',
        change: {
          seq: 10,
          pillar: 'calendar',
          resource_type: 'event',
          resource_id: 'evt_del_1',
          op: 'delete',
        },
        cacheStore,
        stores: liveStores,
        queryClient,
      });
      const contactsOutcome = await transport.reconcilePillarCacheChange!({
        pillar: 'contacts',
        change: {
          seq: 11,
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_del_1',
          op: 'delete',
        },
        cacheStore,
        stores: liveStores,
        queryClient,
      });
      const tasksOutcome = await transport.reconcilePillarCacheChange!({
        pillar: 'tasks',
        change: {
          seq: 12,
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 'tsk_del_1',
          op: 'delete',
        },
        cacheStore,
        stores: liveStores,
        queryClient,
      });
      const driveOutcome = await transport.reconcilePillarCacheChange!({
        pillar: 'drive',
        change: {
          seq: 13,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'drv_del_1',
          op: 'delete',
        },
        cacheStore,
        stores: liveStores,
        queryClient,
      });
      const storageOutcome = await transport.reconcilePillarCacheChange!({
        pillar: 'drive',
        change: {
          seq: 14,
          pillar: 'drive',
          resource_type: 'storage',
          resource_id: 'quota',
          op: 'upsert',
        },
        cacheStore,
        stores: liveStores,
        queryClient,
      });
      const trashItemOutcome = await transport.reconcilePillarCacheChange!({
        pillar: 'drive',
        change: {
          seq: 15,
          pillar: 'drive',
          resource_type: 'trash_item',
          resource_id: 'drv_trash_1',
          op: 'delete',
        },
        cacheStore,
        stores: liveStores,
        queryClient,
      });

      expect(calendarOutcome).toBeUndefined();
      expect(contactsOutcome).toBeUndefined();
      expect(tasksOutcome).toBeUndefined();
      expect(driveOutcome).toBeUndefined();
      expect(storageOutcome).toBe(false);
      expect(trashItemOutcome).toBe(false);
      // SQLite reconciliation is owned solely by `stores.reconcileSyncChanges`
      // so per-change handlers never race Phase 1 FTS5/folder-path lookups.
      expect(await liveStores.calendar.readEventDetail('evt_del_1')).not.toBeNull();
      expect(await liveStores.contacts.readContact('cnt_del_1')).not.toBeNull();
      expect(await liveStores.tasks.readTask('tsk_del_1')).not.toBeNull();
      expect(await liveStores.drive.readItem('drv_del_1')).not.toBeNull();
    } finally {
      for (const fn of teardownFns) {
        await fn();
      }
      queryClient.clear();
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('cascades Drive folder delete to nested Notes and recent_opened_items through live invalidateQueriesForChanges without premature evictDriveSearchItems race (#1685)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-live-drive-cascade-'));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const teardownFns: (() => Promise<void> | void)[] = [];
    const quietRefreshedDriveChanges: string[] = [];

    try {
      const apiClient = createOutpostClient({
        baseUrl: 'https://outpost.example',
        auth: { mode: 'bearer', getAccessToken: () => 'tok_1' },
        fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
      });
      const liveStores = createMobileAppStores({
        scope: {
          instanceUrl: 'https://outpost.example',
          userId: 'usr_1',
          familyId: 'fam_1',
        },
        storage: { cache: cacheStore },
        apiClient,
        backgroundApiClient: apiClient,
        getCapabilities: () => null,
        httpTransport: {
          instanceUrl: 'https://outpost.example',
          fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 }),
          getAccessToken: async () => 'tok_1',
          protocolRevision: 1,
        },
        getPreferences: async () => DEFAULT_APP_PREFERENCES,
        createDiskFullGuard,
        registerSessionTeardown: (fn) => {
          teardownFns.push(fn);
          return () => undefined;
        },
      });

      await liveStores.drive.upsertCachedItems([
        {
          id: 'fld_projects',
          kind: 'folder',
          name: 'Projects',
          path: '/Projects',
          hidden: false,
          starred: false,
          size_bytes: 0,
          write_etag: '"fp-1"',
        },
        {
          id: 'drv_nested_spec',
          parent_id: 'fld_projects',
          kind: 'file',
          name: 'Spec.md',
          path: '/Projects/Spec.md',
          hidden: false,
          starred: false,
          size_bytes: 64,
          write_etag: '"ds-1"',
        },
        {
          id: 'drv_sibling_keep',
          kind: 'file',
          name: 'Unrelated.pdf',
          path: '/Other/Unrelated.pdf',
          hidden: false,
          starred: false,
          size_bytes: 128,
          write_etag: '"du-1"',
        },
      ]);
      await liveStores.notes.upsertOfflineNotes([
        {
          noteId: 'nt_nested_spec',
          title: 'NestedSpecToken',
          name: 'Spec.md',
          path: '/Projects/Spec.md',
          parentId: 'fld_projects',
          content: 'Nested project note that must cascade on folder delete.',
          etag: '"ns-1"',
        },
        {
          noteId: 'nt_sibling_safe',
          title: 'SafeSiblingNoteToken',
          name: 'Safe.md',
          path: '/Other/Safe.md',
          parentId: null,
          content: 'Unrelated sibling note that must remain.',
          etag: '"ns-2"',
        },
      ]);
      await liveStores.calendar.upsertCachedEventDocuments([
        {
          id: 'evt_batch_del',
          uid: 'evt_batch_del@example.test',
          calendar_id: 'cal_1',
          summary: 'Batch Deleted Event',
          start: '2026-12-20T09:00:00Z',
          end: '2026-12-20T09:30:00Z',
          all_day: false,
          timezone: 'UTC',
          etag: '"e-batch-1"',
          read_only: false,
        } as unknown as CalendarEventDocument,
      ]);
      await liveStores.contacts.upsertFromDetail(
        {
          id: 'cnt_batch_del',
          address_book_id: 'ab_1',
          display_name: 'Batch Deleted Contact',
          first_name: 'Batch',
          last_name: 'Contact',
          emails: [],
          phones: [],
          addresses: [],
          urls: [],
          group_ids: [],
        } as unknown as ContactDetail,
        '"c-batch-1"',
      );

      await recordRecentOpenedItem(cacheStore, {
        pillar: 'drive',
        itemId: 'fld_projects',
        title: 'Projects',
      });
      await recordRecentOpenedItem(cacheStore, {
        pillar: 'drive',
        itemId: 'drv_nested_spec',
        title: 'Spec.md',
      });
      await recordRecentOpenedItem(cacheStore, {
        pillar: 'notes',
        itemId: 'nt_nested_spec',
        title: 'NestedSpecToken',
      });
      await recordRecentOpenedItem(cacheStore, {
        pillar: 'notes',
        itemId: 'nt_sibling_safe',
        title: 'SafeSiblingNoteToken',
      });

      const transport = createLiveInstanceTransportPort();
      const inactiveRegistry = createInactiveTabInvalidationRegistry({
        pillars: {
          calendar: {
            isTabActive: () => false,
            reconcile: (change, qc) =>
              transport.reconcilePillarCacheChange!({
                pillar: 'calendar',
                change,
                cacheStore,
                stores: liveStores,
                queryClient: qc,
              }),
            refresh: async () => undefined,
          },
          contacts: {
            isTabActive: () => false,
            reconcile: (change, qc) =>
              transport.reconcilePillarCacheChange!({
                pillar: 'contacts',
                change,
                cacheStore,
                stores: liveStores,
                queryClient: qc,
              }),
            refresh: async () => undefined,
          },
          drive: {
            isTabActive: () => false,
            reconcile: (change, qc) =>
              transport.reconcilePillarCacheChange!({
                pillar: 'drive',
                change,
                cacheStore,
                stores: liveStores,
                queryClient: qc,
              }),
            refresh: async ({ changes }) => {
              for (const c of changes) {
                quietRefreshedDriveChanges.push(`${c.resource_type}:${c.resource_id}`);
              }
            },
          },
        },
      });

      try {
        const { reconcileResult } = await invalidateQueriesForChanges(
          queryClient,
          [
            {
              seq: 100,
              pillar: 'drive',
              resource_type: 'item',
              resource_id: 'fld_projects',
              op: 'delete',
            },
            {
              seq: 101,
              pillar: 'drive',
              resource_type: 'storage',
              resource_id: 'quota',
              op: 'upsert',
            },
            {
              seq: 102,
              pillar: 'drive',
              resource_type: 'trash_item',
              resource_id: 'drv_trash_ignored',
              op: 'delete',
            },
            {
              seq: 103,
              pillar: 'calendar',
              resource_type: 'event',
              resource_id: 'evt_batch_del',
              op: 'delete',
            },
            {
              seq: 104,
              pillar: 'contacts',
              resource_type: 'contact',
              resource_id: 'cnt_batch_del',
              op: 'delete',
            },
          ],
          inactiveRegistry.registry,
          { stores: liveStores },
        );

        await inactiveRegistry.waitForIdle();

        expect(reconcileResult?.ok).toBe(true);
        expect(reconcileResult?.driveEvicted).toBeGreaterThanOrEqual(2);
        expect(reconcileResult?.notesEvicted).toBe(1);
        expect(reconcileResult?.recentItemsRemoved).toBe(3);

        // Phase 1 looked up `/Projects` and atomically evicted folder, nested Drive file,
        // nested Note, and all 3 recents while leaving unrelated siblings intact.
        expect(await liveStores.search.searchDrive('Projects')).toEqual([]);
        expect(await liveStores.search.searchDrive('Spec')).toEqual([]);
        expect((await liveStores.search.searchDrive('Unrelated')).map((h) => h.itemId)).toEqual([
          'drv_sibling_keep',
        ]);
        expect(await liveStores.search.searchNotes('NestedSpecToken')).toEqual([]);
        expect(
          (await liveStores.search.searchNotes('SafeSiblingNoteToken')).map((h) => h.noteId),
        ).toEqual(['nt_sibling_safe']);
        expect(
          (await listRecentOpenedItems(cacheStore)).map((r) => `${r.pillar}:${r.itemId}`),
        ).toEqual(['notes:nt_sibling_safe']);

        // Phase 1 store delegates evicted Drive, Calendar, and Contacts rows.
        expect(await liveStores.drive.readItem('fld_projects')).toBeNull();
        expect(await liveStores.calendar.readEventDetail('evt_batch_del')).toBeNull();
        expect(await liveStores.contacts.readContact('cnt_batch_del')).toBeNull();

        // Quiet-refresh gating preserved: `storage` and `trash_item` did NOT schedule Drive refresh.
        expect(quietRefreshedDriveChanges).toEqual(['item:fld_projects']);
      } finally {
        inactiveRegistry.dispose();
      }
    } finally {
      for (const fn of teardownFns) {
        await fn();
      }
      queryClient.clear();
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('routes all Tasks live-adapter sites (warm-up, background prefetch, query fetcher, and inactive-tab refresh) through ctx.stores.tasks (#1697)', async () => {
    const transport = createLiveInstanceTransportPort();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example',
      auth: { mode: 'bearer', getAccessToken: () => 'tok_1' },
      fetch: async () => {
        throw new Error('live adapters must delegate Tasks calls to ctx.stores.tasks');
      },
    });
    const dummyCache = {} as CacheStore;
    const dummyQueue = {} as PendingChangesEngine;
    const dummyNotesStaging = {} as DurableNotesStagingStore;

    const sampleStage: TaskColumnResource = {
      id: 'col_inbox',
      name: 'Inbox',
      position: 'a0',
      role: 'inbox',
      task_count: 1,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      etag: '"s1"',
    };
    const sampleTask: TaskResource = {
      id: 'tsk_live_1',
      task_number: 1,
      ref: 'T-1',
      column_id: 'col_inbox',
      title: 'Store-backed task',
      description: '',
      priority: 'none',
      position: 'a0',
      has_recurrence: false,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-20T00:00:00Z',
      version: 1,
      etag: '"e1"',
    };

    const prefetchBackground = jest.fn(async (opts) => {
      await opts?.onStep?.({
        kind: 'stages',
        timezone: opts.timezone ?? 'UTC',
        stages: [sampleStage],
        latestSeq: '5',
      });
      await opts?.onStep?.({
        kind: 'view',
        view: 'today',
        timezone: opts.timezone ?? 'UTC',
        items: [sampleTask],
        latestSeq: '5',
      });
      return {
        status: 'completed' as const,
        timezone: opts?.timezone ?? 'UTC',
        stagesCount: 1,
        todayCount: 1,
        upcomingCount: 0,
        allCount: 1,
        archiveCount: 0,
        stoppedOnDiskFull: false,
        aborted: false,
        failedSteps: [],
      };
    });
    const fetchView = jest.fn(async () => ({
      data: [sampleTask] as readonly TaskResource[],
      latestSeq: '6',
      cacheCommitted: true,
      cacheWriteOutcome: 'committed' as const,
    }));
    const stores = createTestMobileAppStores({
      tasks: {
        prefetchBackground,
        fetchView,
      },
    });

    try {
      // 1. Warm-up runner uses ctx.stores.tasks.prefetchBackground with full budget & preference timezone.
      const warmupRunners = transport.createWarmupRunners!({
        scope: { instanceUrl: 'https://outpost.example', familyId: 'fam_1', userId: 'usr_1' },
        apiClient,
        backgroundApiClient: apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        getCapabilities: () => [],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        getPreferences: async () => ({
          ...DEFAULT_APP_PREFERENCES,
          calendar_timezone: 'America/Chicago',
        }),
      });
      const warmupOutcome = await warmupRunners.tasks!({
        signal: new AbortController().signal,
        isActivePillar: false,
        reason: 'sign_in',
        powerState: UNKNOWN_DEVICE_POWER_STATE,
      });
      expect(warmupOutcome).toEqual({ ok: true, stoppedOnDiskFull: false });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          timezone: 'America/Chicago',
          budget: 'full',
        }),
      );
      expect(queryClient.getQueryData(TASKS_QUERY_KEYS.stages('America/Chicago'))).toEqual([
        sampleStage,
      ]);

      // 2. Background read-prefetch runner + fetcherFor delegate to ctx.stores.tasks and persist snapshots incrementally.
      const persistedKeys: unknown[] = [];
      const bindings = await transport.createBackgroundReadPrefetchSteps!({
        instanceUrl: 'https://outpost.example',
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: [],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      await bindings.prefetchTasks!({
        budget: 'short',
        nowMs: Date.parse('2026-12-20T12:00:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(persistedKeys).toEqual([
        TASKS_QUERY_KEYS.stages('UTC'),
        TASKS_QUERY_KEYS.list('today', 'UTC'),
      ]);

      const taskListFetcher = bindings.fetcherFor!([
        'tasks',
        'list',
        'today',
        'Europe/Berlin',
        'urgent',
      ]);
      expect(taskListFetcher).not.toBeNull();
      const fetchedTasks = await taskListFetcher!(undefined);
      expect(fetchedTasks).toEqual([sampleTask]);
      expect(fetchView).toHaveBeenCalledWith(
        expect.objectContaining({
          view: 'today',
          timezone: 'Europe/Berlin',
          tags: ['urgent'],
          client: 'background',
        }),
      );

      // 3. Inactive-tab refresh delegates Tasks to ctx.stores.tasks.prefetchBackground with short budget.
      prefetchBackground.mockClear();
      await transport.runInactiveTabPillarRefresh!({
        pillar: 'tasks',
        changes: [
          {
            seq: 30,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_live_1',
            op: 'upsert',
          },
        ],
        signal: new AbortController().signal,
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: [],
        instanceUrl: 'https://outpost.example',
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          budget: 'short',
        }),
      );
    } finally {
      queryClient.clear();
    }
  });

  it('routes all Drive live-adapter sites (warm-up, background prefetch, and inactive-tab refresh) through ctx.stores.drive (#1746)', async () => {
    const transport = createLiveInstanceTransportPort();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example',
      auth: { mode: 'bearer', getAccessToken: () => 'tok_1' },
      fetch: async () => {
        throw new Error('live adapters must delegate Drive calls to ctx.stores.drive');
      },
    });
    const dummyCache = {} as CacheStore;
    const dummyQueue = {} as PendingChangesEngine;
    const dummyNotesStaging = {} as DurableNotesStagingStore;

    const sampleFolder: DriveItem = {
      id: 'fld_live_1',
      kind: 'folder',
      name: 'Projects',
      path: 'Projects',
      hidden: false,
      starred: false,
      size_bytes: 0,
    };
    const sampleFile: DriveItem = {
      id: 'fil_live_1',
      parent_id: 'fld_live_1',
      kind: 'file',
      name: 'Roadmap.pdf',
      path: 'Projects/Roadmap.pdf',
      hidden: false,
      starred: true,
      size_bytes: 1024,
      modified_at: '2026-12-20T10:00:00Z',
    };
    const sampleListing: DriveListing = {
      items: [sampleFile],
      breadcrumbs: [],
      has_more: false,
      next_cursor: null,
    };
    const sampleRootListing: DriveListing = {
      items: [sampleFolder],
      breadcrumbs: [],
      has_more: false,
      next_cursor: null,
    };
    const sampleTags: readonly DriveTag[] = [{ path: 'work', count: 1 }];

    let nextPrefetchOverrides: Partial<{
      readonly aborted: boolean;
      readonly staleGeneration: boolean;
      readonly stoppedOnDiskFull: boolean;
      readonly failedSteps: readonly string[];
    }> = {};

    const prefetchBackground = jest.fn(async (opts) => {
      const showHidden = opts?.showHidden ?? false;
      await opts?.onStep?.({
        kind: 'recent',
        showHidden,
        listing: sampleListing,
        latestSeq: '10',
      });
      await opts?.onStep?.({
        kind: 'starred',
        showHidden,
        listing: sampleListing,
        latestSeq: '10',
      });
      await opts?.onStep?.({
        kind: 'tags',
        tags: sampleTags,
        latestSeq: '10',
      });
      await opts?.onStep?.({
        kind: 'root_listing',
        showHidden,
        listing: sampleRootListing,
      });
      await opts?.onStep?.({
        kind: 'root_folders',
        showHidden,
        items: [sampleFolder],
      });
      return {
        strategy: 'recursive' as const,
        treeComplete: true,
        itemsCached: 2,
        foldersVisited: 0,
        recursivePagesFetched: 1,
        deltaChangesReplayed: 0,
        recentCount: 1,
        starredCount: 1,
        tagsCount: 1,
        stoppedOnDiskFull: nextPrefetchOverrides.stoppedOnDiskFull ?? false,
        aborted: nextPrefetchOverrides.aborted ?? false,
        staleGeneration: nextPrefetchOverrides.staleGeneration ?? false,
        skippedSweepDueToFenceDrop: false,
        failedSteps: nextPrefetchOverrides.failedSteps ?? [],
      };
    });
    const stores = createTestMobileAppStores({
      drive: {
        prefetchBackground,
      },
    });

    try {
      // 1. Warm-up runner uses ctx.stores.drive.prefetchBackground with full budget & showHidden preference.
      const warmupRunners = transport.createWarmupRunners!({
        scope: { instanceUrl: 'https://outpost.example', familyId: 'fam_1', userId: 'usr_1' },
        apiClient,
        backgroundApiClient: apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        getCapabilities: () => ['drive_recursive_list'],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        getPreferences: async () => ({
          ...DEFAULT_APP_PREFERENCES,
          show_hidden_files: true,
        }),
      });
      const warmupOutcome = await warmupRunners.drive!({
        signal: new AbortController().signal,
        isActivePillar: false,
        reason: 'sign_in',
        powerState: UNKNOWN_DEVICE_POWER_STATE,
      });
      expect(warmupOutcome).toEqual({ ok: true, stoppedOnDiskFull: false });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilities: ['drive_recursive_list'],
          showHidden: true,
          budget: 'full',
        }),
      );
      expect(
        queryClient.getQueryData(driveQueryKeys.listing('recent', null, 'modified', 'desc', true)),
      ).toEqual({ pages: [sampleListing], pageParams: [null] });
      expect(queryClient.getQueryData(driveQueryKeys.tags)).toEqual(sampleTags);
      expect(queryClient.getQueryData(driveQueryKeys.folders(null, true))).toEqual([sampleFolder]);

      // Stale generation during warm-up reports ok: false so Drive is not falsely marked warmed.
      nextPrefetchOverrides = { staleGeneration: true };
      const staleWarmupOutcome = await warmupRunners.drive!({
        signal: new AbortController().signal,
        isActivePillar: false,
        reason: 'sign_in',
        powerState: UNKNOWN_DEVICE_POWER_STATE,
      });
      expect(staleWarmupOutcome).toEqual({ ok: false, stoppedOnDiskFull: false });
      nextPrefetchOverrides = {};

      // 2. Background read-prefetch runner delegates to ctx.stores.drive and persists snapshots incrementally.
      queryClient.clear();
      const persistedKeys: unknown[] = [];
      const bindings = await transport.createBackgroundReadPrefetchSteps!({
        instanceUrl: 'https://outpost.example',
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: ['drive_recursive_list'],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      prefetchBackground.mockClear();
      await bindings.prefetchDrive!({
        budget: 'short',
        nowMs: Date.parse('2026-12-20T12:00:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilities: ['drive_recursive_list'],
          budget: 'short',
        }),
      );
      expect(persistedKeys).toEqual([
        driveQueryKeys.listing('recent', null, 'modified', 'desc', false),
        driveQueryKeys.listing('starred', null, 'name', 'asc', false),
        driveQueryKeys.tags,
        driveQueryKeys.listing('folder', null, 'name', 'asc', false),
        driveQueryKeys.folders(null, false),
      ]);

      // Stale generation in background runner surfaces a failed step so background-wake retries.
      nextPrefetchOverrides = { staleGeneration: true };
      const staleBgOutcome = await bindings.prefetchDrive!({
        budget: 'short',
        nowMs: Date.parse('2026-12-20T12:00:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(staleBgOutcome?.failedSteps).toEqual(['drive:stale_generation']);
      nextPrefetchOverrides = {};

      // 3. Inactive-tab refresh delegates Drive to ctx.stores.drive.prefetchBackground with short budget & targetItemIds.
      prefetchBackground.mockClear();
      await transport.runInactiveTabPillarRefresh!({
        pillar: 'drive',
        changes: [
          {
            seq: 40,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fil_live_1',
            op: 'upsert',
          },
          {
            seq: 41,
            pillar: 'drive',
            resource_type: 'drive_item',
            resource_id: 'fld_live_1',
            op: 'upsert',
          },
          {
            seq: 42,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fil_deleted',
            op: 'delete',
          },
          {
            seq: 43,
            pillar: 'drive',
            resource_type: 'storage',
            resource_id: 'ws_1',
            op: 'upsert',
          },
        ],
        signal: new AbortController().signal,
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: ['drive_recursive_list'],
        instanceUrl: 'https://outpost.example',
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilities: ['drive_recursive_list'],
          budget: 'short',
          targetItemIds: ['fil_live_1', 'fld_live_1'],
        }),
      );
    } finally {
      queryClient.clear();
    }
  });

  it('routes Calendar live-adapter prefetch sites (warm-up, periodic background prefetch, query fetcher, and inactive-tab refresh) through ctx.stores.calendar without altering ports (#1718)', async () => {
    const transport = createLiveInstanceTransportPort();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example',
      auth: { mode: 'bearer', getAccessToken: () => 'tok_1' },
      fetch: async () => {
        throw new Error('live adapters must delegate Calendar calls to ctx.stores.calendar');
      },
    });
    const dummyCache = {} as CacheStore;
    const dummyQueue = {} as PendingChangesEngine;
    const dummyNotesStaging = {} as DurableNotesStagingStore;

    const sampleCalendar: CalendarResource = {
      id: 'cal_work',
      name: 'Work',
      slug: 'work',
      color: '#3b82f6',
      order: 0,
      hidden: false,
      read_only: false,
      dav_exposed: true,
      etag: '"c1"',
    };
    const sampleEvent: CalendarEventResource = {
      id: 'evt_live_1',
      calendar_id: 'cal_work',
      summary: 'Store-backed meeting',
      start: '2026-12-20T15:00:00Z',
      end: '2026-12-20T16:00:00Z',
      editable_start: true,
      recurring: false,
      etag: '"e1"',
    };

    const occKey = CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2027-01-01', 'America/Chicago');
    queryClient.setQueryData(occKey, { items: [], incomplete: false });

    const prefetchBackground = jest.fn(async (opts) => {
      await opts?.onStep?.({
        kind: 'calendars',
        calendars: [sampleCalendar],
        latestSeq: '10',
      });
      await opts?.onStep?.({
        kind: 'occurrences',
        items: [sampleEvent],
        rangeStart: '2026-11-05',
        rangeEnd: '2027-02-04',
        timezone: opts?.timezone ?? 'America/Chicago',
        incomplete: true,
        latestSeq: '10',
      });
      return {
        status: 'completed' as const,
        timezone: opts?.timezone ?? 'America/Chicago',
        calendarsCount: 1,
        occurrencesCached: 1,
        eventsHydrated: 0,
        birthdaysCount: 0,
        rangeStart: '2026-11-05',
        rangeEnd: '2027-02-04',
        stoppedOnDiskFull: false,
        aborted: false,
        failedSteps: [],
      };
    });
    const fetchOccurrencesRange = jest.fn(async () => ({
      data: {
        items: [sampleEvent] as readonly CalendarEventResource[],
        incomplete: false,
      },
      latestSeq: '11',
      cacheCommitted: true,
      cacheWriteOutcome: 'committed' as const,
    }));
    const stores = createTestMobileAppStores({
      calendar: {
        prefetchBackground,
        fetchOccurrencesRange,
      },
    });

    try {
      // 1. Warm-up runner delegates to ctx.stores.calendar.prefetchBackground with full budget,
      //    omitting timezone so stores.calendar resolves calendar_timezone directly via its own getPreferences().
      const warmupGetPreferences = jest.fn(async () => ({
        ...DEFAULT_APP_PREFERENCES,
        calendar_timezone: 'America/Chicago',
      }));
      const warmupRunners = transport.createWarmupRunners!({
        scope: { instanceUrl: 'https://outpost.example', familyId: 'fam_1', userId: 'usr_1' },
        apiClient,
        backgroundApiClient: apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        getCapabilities: () => [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        getPreferences: warmupGetPreferences,
      });
      const warmupOutcome = await warmupRunners.calendar!({
        signal: new AbortController().signal,
        isActivePillar: false,
        reason: 'sign_in',
        powerState: UNKNOWN_DEVICE_POWER_STATE,
      });
      expect(warmupOutcome).toEqual({ ok: true, stoppedOnDiskFull: false });
      expect(warmupGetPreferences).not.toHaveBeenCalled();
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          timezone: undefined,
          budget: 'full',
          capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
        }),
      );
      expect(queryClient.getQueryData(CALENDAR_QUERY_KEYS.calendars)).toEqual([sampleCalendar]);
      expect(queryClient.getQueryData(occKey)).toEqual({
        items: [sampleEvent],
        incomplete: true,
      });

      // 2. Background read-prefetch runner + fetcherFor delegate to ctx.stores.calendar,
      //    leaving timezone undefined so stores.calendar resolves calendar_timezone via its own getPreferences().
      prefetchBackground.mockClear();
      const persistedKeys: unknown[] = [];
      const bindings = await transport.createBackgroundReadPrefetchSteps!({
        instanceUrl: 'https://outpost.example',
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      await bindings.prefetchCalendar!({
        budget: 'short',
        nowMs: Date.parse('2026-12-20T12:00:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          budget: 'short',
          timezone: undefined,
          capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
        }),
      );
      expect(persistedKeys).toEqual([CALENDAR_QUERY_KEYS.calendars, occKey]);

      const calOccFetcher = bindings.fetcherFor!([
        'calendar',
        'occurrences',
        '2026-12-14',
        '2026-12-21',
        'Europe/Berlin',
      ]);
      expect(calOccFetcher).not.toBeNull();
      const fetchedRange = await calOccFetcher!(undefined);
      expect(fetchedRange).toEqual({ items: [sampleEvent], incomplete: false });
      expect(fetchOccurrencesRange).toHaveBeenCalledWith(
        expect.objectContaining({
          start: '2026-12-14',
          end: '2026-12-21',
          timezone: 'Europe/Berlin',
          capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
          client: 'background',
        }),
      );

      // 3. Inactive-tab refresh delegates Calendar to ctx.stores.calendar.prefetchBackground with short budget,
      //    filtered non-delete targetEventIds, and undefined timezone (letting store call its own getPreferences()).
      prefetchBackground.mockClear();
      await transport.runInactiveTabPillarRefresh!({
        pillar: 'calendar',
        changes: [
          {
            seq: 40,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_live_1',
            op: 'upsert',
          },
          {
            seq: 41,
            pillar: 'calendar',
            resource_type: 'calendar_event',
            resource_id: 'evt_live_2',
            op: 'upsert',
          },
          {
            seq: 42,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_deleted',
            op: 'delete',
          },
        ],
        signal: new AbortController().signal,
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
        instanceUrl: 'https://outpost.example',
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          budget: 'short',
          timezone: undefined,
          capabilities: [MOBILE_CAPABILITIES.CALENDAR_OCCURRENCE_BATCH],
          targetEventIds: ['evt_live_1', 'evt_live_2'],
        }),
      );
    } finally {
      queryClient.clear();
    }
  });

  it('routes all Contacts live-adapter sites (warm-up with stoppedOnDiskFull, periodic background prefetch, and inactive-tab delta refresh) through ctx.stores.contacts (#1731)', async () => {
    const transport = createLiveInstanceTransportPort();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example',
      auth: { mode: 'bearer', getAccessToken: () => 'tok_1' },
      fetch: async () => {
        throw new Error('live adapters must delegate Contacts calls to ctx.stores.contacts');
      },
    });
    const dummyCache = {} as CacheStore;
    const dummyQueue = {} as PendingChangesEngine;
    const dummyNotesStaging = {} as DurableNotesStagingStore;

    const sampleBook: AddressBook = {
      id: 'ab_personal',
      name: 'Personal',
      slug: 'personal',
      color: '#3b82f6',
      contact_count: 1,
      dav_exposed: true,
      photos_writable: true,
      writable: true,
    };
    const sampleGroup: GroupSummary = {
      id: 'grp_family',
      address_book_id: 'ab_personal',
      name: 'Family',
      member_count: 1,
      etag: '"g1"',
    };
    const sampleIndex: ContactsIndex = {
      total_count: 1,
      sections: [{ letter: 'A', count: 1, offset: 0, start_cursor: 'cur_a' }],
    };
    const sampleSummary: ContactSummary = {
      id: 'cnt_live_1',
      address_book_id: 'ab_personal',
      display_name: 'Ada Lovelace',
      first_name: 'Ada',
      last_name: 'Lovelace',
      organization: 'Analytical Engine',
      email: 'ada@example.test',
      etag: '"e1"',
    };
    const samplePage: ContactPageResult = {
      items: [sampleSummary],
      has_more: false,
      next_cursor: null,
    };
    const sampleDetail: ContactDetailResult = {
      card: {
        ...sampleSummary,
        has_photo: false,
        details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'ada@example.test' }],
      },
      etag: '"e1"',
    };

    let nextDiskFull = false;
    const prefetchBackground = jest.fn(async (opts) => {
      if (nextDiskFull) {
        return {
          status: 'disk_full' as const,
          booksCount: 0,
          groupsCount: 0,
          contactsCached: 0,
          detailsHydrated: 0,
          detailsSkippedFresh: 0,
          stoppedOnDiskFull: true,
          aborted: false,
          failedSteps: [],
        };
      }
      await opts?.onStep?.({
        kind: 'address_books',
        books: [sampleBook],
        latestSeq: '10',
      });
      await opts?.onStep?.({
        kind: 'groups',
        bookIdsKey: 'ab_personal',
        groupsByBook: { ab_personal: [sampleGroup] },
        failedBookIds: [],
        latestSeq: '10',
      });
      await opts?.onStep?.({
        kind: 'index',
        scope: { kind: 'book', bookId: 'ab_personal' },
        scopeKey: 'ab_personal',
        sort: 'first',
        groupId: null,
        index: sampleIndex,
        latestSeq: '10',
      });
      await opts?.onStep?.({
        kind: 'list',
        scope: { kind: 'book', bookId: 'ab_personal' },
        scopeKey: 'ab_personal',
        sort: 'first',
        groupId: null,
        pages: [samplePage],
        pageParams: [null],
        latestSeq: '10',
      });
      await opts?.onStep?.({
        kind: 'detail',
        contactId: 'cnt_live_1',
        detail: sampleDetail,
        latestSeq: '10',
      });
      return {
        status: 'completed' as const,
        booksCount: 1,
        groupsCount: 1,
        contactsCached: 1,
        detailsHydrated: 1,
        detailsSkippedFresh: 0,
        stoppedOnDiskFull: false,
        aborted: false,
        failedSteps: [],
      };
    });

    const stores = createTestMobileAppStores({
      contacts: {
        prefetchBackground,
      },
    });

    try {
      // 1. Warm-up runner delegates to ctx.stores.contacts.prefetchBackground with warmup flags,
      //    populates QueryClient (including detail), checks isDetailFreshInMemory, and propagates stoppedOnDiskFull.
      const warmupRunners = transport.createWarmupRunners!({
        scope: { instanceUrl: 'https://outpost.example', familyId: 'fam_1', userId: 'usr_1' },
        apiClient,
        backgroundApiClient: apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        getCapabilities: () => [MOBILE_CAPABILITIES.UNIFIED_CONTACTS],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        getPreferences: async () => DEFAULT_APP_PREFERENCES,
      });
      const warmupOutcome = await warmupRunners.contacts!({
        signal: new AbortController().signal,
        isActivePillar: false,
        reason: 'sign_in',
        powerState: UNKNOWN_DEVICE_POWER_STATE,
      });
      expect(warmupOutcome).toEqual({ ok: true, stoppedOnDiskFull: false });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          budget: 'full',
          hasUnifiedContacts: true,
          sweepUnobserved: false,
          hydrateGroupMemberships: false,
          hydrateAllDetails: true,
          detailConcurrency: 2,
          isDetailFreshInMemory: expect.any(Function),
        }),
      );
      expect(queryClient.getQueryData(contactsQueryKeys.addressBooks())).toEqual([sampleBook]);
      expect(queryClient.getQueryData(contactsQueryKeys.groups('ab_personal'))).toEqual({
        ab_personal: [sampleGroup],
      });
      expect(queryClient.getQueryData(contactsQueryKeys.detail('cnt_live_1'))).toEqual(
        sampleDetail,
      );
      const isFreshCheck = prefetchBackground.mock.calls[0]![0]!.isDetailFreshInMemory!;
      expect(isFreshCheck('cnt_live_1', '"e1"')).toBe(true);
      expect(isFreshCheck('cnt_live_1', '"e2"')).toBe(false);

      nextDiskFull = true;
      const diskFullOutcome = await warmupRunners.contacts!({
        signal: new AbortController().signal,
        isActivePillar: false,
        reason: 'sign_in',
        powerState: UNKNOWN_DEVICE_POWER_STATE,
      });
      expect(diskFullOutcome).toEqual({ ok: false, stoppedOnDiskFull: true });
      nextDiskFull = false;

      // 2. Background read-prefetch runner delegates to ctx.stores.contacts and persists compact snapshots incrementally.
      prefetchBackground.mockClear();
      const persistedKeys: unknown[] = [];
      const bindings = await transport.createBackgroundReadPrefetchSteps!({
        instanceUrl: 'https://outpost.example',
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: [MOBILE_CAPABILITIES.UNIFIED_CONTACTS],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      await bindings.prefetchContacts!({
        budget: 'short',
        nowMs: Date.parse('2026-12-20T12:00:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          budget: 'short',
          hasUnifiedContacts: true,
        }),
      );
      // Compact list/metadata snapshots persisted incrementally; per-contact details are not persisted into snapshot store.
      expect(persistedKeys).toEqual([
        contactsQueryKeys.addressBooks(),
        contactsQueryKeys.groups('ab_personal'),
        contactsQueryKeys.index('ab_personal', 'first', null),
        contactsQueryKeys.list('ab_personal', 'first', null, null),
      ]);

      // 3. Inactive-tab refresh delegates Contacts to ctx.stores.contacts.prefetchBackground with short budget and targetContactIds.
      prefetchBackground.mockClear();
      await transport.runInactiveTabPillarRefresh!({
        pillar: 'contacts',
        changes: [
          {
            seq: 31,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_live_1',
            op: 'upsert',
          },
          {
            seq: 32,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_deleted',
            op: 'delete',
          },
          {
            seq: 33,
            pillar: 'contacts',
            resource_type: 'address_book',
            resource_id: 'ab_personal',
            op: 'upsert',
          },
        ],
        signal: new AbortController().signal,
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: [MOBILE_CAPABILITIES.UNIFIED_CONTACTS],
        instanceUrl: 'https://outpost.example',
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          budget: 'short',
          hasUnifiedContacts: true,
          targetContactIds: ['cnt_live_1'],
        }),
      );
    } finally {
      queryClient.clear();
    }
  });

  it('routes all Notes live-adapter sites (warm-up, periodic background prefetch, and inactive-tab delta refresh) through ctx.stores.notes and stores.notes.createScratchpadOfflineCache (#1769)', async () => {
    const transport = createLiveInstanceTransportPort();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const scratchpadDoc: ScratchpadDocument = {
      content: 'Live scratchpad via store cache',
      etag: '"sp_live_1"',
      updated_at: '2026-12-23T10:00:00Z',
    };
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example',
      auth: { mode: 'bearer', getAccessToken: () => 'tok_1' },
      fetch: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/notes/scratchpad')) {
          return new Response(JSON.stringify(scratchpadDoc), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(
          `live adapters must delegate Notes calls to ctx.stores.notes (unexpected ${url})`,
        );
      },
    });
    const dummyCache = {
      getValue: jest.fn(async () => {
        throw new Error('live adapters must route Scratchpad offline cache through stores.notes');
      }),
      setValue: jest.fn(async () => {
        throw new Error('live adapters must route Scratchpad offline cache through stores.notes');
      }),
    } as unknown as CacheStore;
    const dummyQueue = {
      getSnapshot: () => ({ items: [] }),
      refreshSnapshot: async () => ({ items: [] }),
      subscribe: () => () => undefined,
      flush: async () => undefined,
    } as unknown as PendingChangesEngine;
    const dummyNotesStaging = {
      getConflictForPendingChange: async () => null,
      listConflicts: async () => [],
    } as unknown as DurableNotesStagingStore;

    const sampleFolders: NoteFolderList = {
      items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
      note_counts: [{ folder_id: 'fld_notes', count: 1 }],
      pinned_count: 1,
    };
    const samplePage1 = {
      items: [
        {
          id: 'nte_live_1',
          title: 'Live Note',
          name: 'Live Note.md',
          path: 'Notes/Live Note.md',
          rel_path: 'Live Note.md',
          parent_id: 'fld_notes',
          note_folder_id: 'fld_notes',
          pinned: true,
          modified_at: '2026-12-23T10:00:00Z',
          preview_markdown: 'Live body',
          size_bytes: 9,
        },
      ],
      has_more: false,
      next_cursor: null,
    };
    const sampleTags: readonly NotesTagCount[] = [{ tag: 'work', count: 1 }];
    const sampleSummary: NoteOfflineSummary = {
      noteId: 'nte_live_1',
      title: 'Live Note',
      name: 'Live Note.md',
      path: 'Notes/Live Note.md',
      relPath: 'Live Note.md',
      parentId: 'fld_notes',
      noteFolderId: 'fld_notes',
      pinned: true,
      tags: ['work'],
      contentPrefix: 'Live body',
      contentBytes: 9,
      etag: '"n1"',
      modifiedAt: '2026-12-23T10:00:00Z',
      lastOpenedMs: 0,
    };

    const scratchpadWrites: { doc: ScratchpadDocument; options?: unknown }[] = [];
    const createScratchpadOfflineCache = jest.fn(() => ({
      captureWriteToken: () => 42,
      captureGeneration: () => 7,
      read: async () => null,
      write: async (doc: ScratchpadDocument, options?: unknown) => {
        scratchpadWrites.push({ doc, options });
      },
    }));

    let nextPrefetchOverrides: Partial<{
      readonly aborted: boolean;
      readonly staleGeneration: boolean;
      readonly stoppedOnDiskFull: boolean;
      readonly failedSteps: readonly string[];
    }> = {};

    const prefetchBackground = jest.fn(async (opts) => {
      if (opts?.refreshScratchpad) {
        await opts.refreshScratchpad(opts.signal);
      }
      const sort = opts?.sort ?? 'modified';
      await opts?.onStep?.({
        kind: 'folders',
        folderTree: sampleFolders,
        latestSeq: '10',
      });
      await opts?.onStep?.({
        kind: 'list',
        request: { scopeId: ALL_NOTES_SCOPE, tags: [], sort, serverRecent: false },
        page1: samplePage1,
        latestSeq: '10',
      });
      await opts?.onStep?.({
        kind: 'tags',
        tags: sampleTags,
        latestSeq: '10',
      });
      await opts?.onStep?.({ kind: 'scratchpad' });
      await opts?.onStep?.({
        kind: 'offline_summaries',
        summaries: [sampleSummary],
      });
      return {
        foldersCount: 1,
        notesCount: 1,
        tagsCount: 1,
        hydratedNoteIds: ['nte_live_1'],
        scratchpadRefreshed: true,
        stoppedOnDiskFull: nextPrefetchOverrides.stoppedOnDiskFull ?? false,
        aborted: nextPrefetchOverrides.aborted ?? false,
        staleGeneration: nextPrefetchOverrides.staleGeneration ?? false,
        failedSteps: nextPrefetchOverrides.failedSteps ?? [],
      };
    });

    const stores = createTestMobileAppStores({
      notes: {
        prefetchBackground,
        createScratchpadOfflineCache,
      },
    });

    try {
      // 1. Warm-up runner delegates to ctx.stores.notes.prefetchBackground with full budget,
      //    hydrateAllBodies: true, store-backed Scratchpad offline cache, and propagates staleGeneration / stoppedOnDiskFull.
      const warmupRunners = transport.createWarmupRunners!({
        scope: { instanceUrl: 'https://outpost.example', familyId: 'fam_1', userId: 'usr_1' },
        apiClient,
        backgroundApiClient: apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        getCapabilities: () => [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        getPreferences: async () => DEFAULT_APP_PREFERENCES,
      });
      const warmupOutcome = await warmupRunners.notes!({
        signal: new AbortController().signal,
        isActivePillar: false,
        reason: 'sign_in',
        powerState: UNKNOWN_DEVICE_POWER_STATE,
      });
      expect(warmupOutcome).toEqual({ ok: true, stoppedOnDiskFull: false });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
          budget: 'full',
          hydrateAllBodies: true,
          refreshScratchpad: expect.any(Function),
        }),
      );
      expect(createScratchpadOfflineCache).toHaveBeenCalledTimes(1);
      expect(scratchpadWrites).toEqual([
        {
          doc: scratchpadDoc,
          options: { writeToken: 42, expectedGeneration: 7 },
        },
      ]);
      expect(queryClient.getQueryData([...NOTES_QUERY_KEYS.folders, 'live'])).toEqual(
        sampleFolders,
      );
      expect(queryClient.getQueryData(NOTES_QUERY_KEYS.tags)).toEqual(sampleTags);
      expect(queryClient.getQueryData(NOTES_QUERY_KEYS.offline)).toEqual([
        noteItemFromOffline(sampleSummary),
      ]);

      nextPrefetchOverrides = { staleGeneration: true };
      const staleWarmupOutcome = await warmupRunners.notes!({
        signal: new AbortController().signal,
        isActivePillar: false,
        reason: 'sign_in',
        powerState: UNKNOWN_DEVICE_POWER_STATE,
      });
      expect(staleWarmupOutcome).toEqual({ ok: false, stoppedOnDiskFull: false });
      nextPrefetchOverrides = {};

      // 2. Background read-prefetch runner delegates to ctx.stores.notes and persists compact launch snapshots incrementally.
      queryClient.clear();
      prefetchBackground.mockClear();
      createScratchpadOfflineCache.mockClear();
      const persistedKeys: unknown[] = [];
      const bindings = await transport.createBackgroundReadPrefetchSteps!({
        instanceUrl: 'https://outpost.example',
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      await bindings.prefetchNotes!({
        budget: 'short',
        nowMs: Date.parse('2026-12-23T10:00:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
          budget: 'short',
          refreshScratchpad: expect.any(Function),
        }),
      );
      expect(createScratchpadOfflineCache).toHaveBeenCalledTimes(1);
      expect(persistedKeys).toEqual([
        [...NOTES_QUERY_KEYS.folders, 'live'],
        [...NOTES_QUERY_KEYS.folders, 'snapshot'],
        ['notes', 'list', 'all', 'modified', [], false],
        NOTES_QUERY_KEYS.tags,
        NOTES_QUERY_KEYS.offline,
      ]);

      // Cold headless background prefetch (queueEngine / notesStagingStore null) omits refreshScratchpad
      // so stores.notes.prefetchBackground fetches Scratchpad directly via stores.notes.fetchScratchpad.
      prefetchBackground.mockClear();
      const headlessBindings = await transport.createBackgroundReadPrefetchSteps!({
        instanceUrl: 'https://outpost.example',
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: null,
        notesStagingStore: null,
        capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
      });
      await headlessBindings.prefetchNotes!({
        budget: 'short',
        nowMs: Date.parse('2026-12-23T10:01:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          refreshScratchpad: undefined,
        }),
      );

      // 3. Inactive-tab refresh delegates Notes to ctx.stores.notes.prefetchBackground with short budget,
      //    hydrateAllBodies: false, filtered non-delete note_metadata targetNoteIds, and store-backed Scratchpad cache.
      prefetchBackground.mockClear();
      createScratchpadOfflineCache.mockClear();
      await transport.runInactiveTabPillarRefresh!({
        pillar: 'notes',
        changes: [
          {
            seq: 50,
            pillar: 'notes',
            resource_type: 'note_metadata',
            resource_id: 'nte_live_1',
            op: 'upsert',
          },
          {
            seq: 51,
            pillar: 'notes',
            resource_type: 'note_metadata',
            resource_id: 'nte_deleted',
            op: 'delete',
          },
          {
            seq: 52,
            pillar: 'notes',
            resource_type: 'scratchpad',
            resource_id: 'scratchpad',
            op: 'upsert',
          },
        ],
        signal: new AbortController().signal,
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
        instanceUrl: 'https://outpost.example',
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
          budget: 'short',
          hydrateAllBodies: false,
          targetNoteIds: ['nte_live_1'],
          refreshScratchpad: expect.any(Function),
        }),
      );
      expect(createScratchpadOfflineCache).toHaveBeenCalledTimes(1);
      expect(dummyCache.getValue).not.toHaveBeenCalled();
      expect(dummyCache.setValue).not.toHaveBeenCalled();
    } finally {
      queryClient.clear();
    }
  });

  it('routes Mail warm-up, background read-prefetch, Inbox fetcher (+ latestSeq), and inactive-tab refresh directly through ctx.stores.mail (#1789)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const transport = createLiveInstanceTransportPort({ platform: 'ios' });
    const apiClient = createOutpostClient({ baseUrl: 'https://outpost.example' });
    const dummyCache = {
      getValue: jest.fn(async () => null),
      setValue: jest.fn(async () => undefined),
    } as unknown as CacheStore;
    const dummyQueue = {} as PendingChangesEngine;
    const dummyNotesStaging = {} as DurableNotesStagingStore;

    let nextPrefetchOverrides: {
      readonly stoppedOnDiskFull?: boolean;
      readonly aborted?: boolean;
      readonly staleGeneration?: boolean;
      readonly failedSteps?: readonly string[];
    } = {};

    const sampleAccount = {
      id: 'acc_live_1',
      email: 'ada@example.test',
      include_in_all_inboxes: true,
      local_copy_window: '90d',
      state: 'connected',
    };
    const samplePage = {
      items: [],
      nextCursor: null,
      hasMore: false,
      totalCount: 0,
    };

    const prefetchBackground = jest.fn(async (opts) => {
      await opts?.onStep?.({
        kind: 'accounts',
        items: [sampleAccount],
        latestSeq: '88',
      });
      await opts?.onStep?.({
        kind: 'inbox_page',
        grouping: true,
        sort: 'default',
        page: samplePage,
        latestSeq: '89',
      });
      return {
        budget: opts?.budget ?? 'full',
        accountsProcessed: 1,
        foldersScanned: 1,
        mailViewsPrefetched: 0,
        conversationsCached: 0,
        messagesCached: 0,
        safeHtmlCached: 0,
        skippedUnsafeHtmlCount: 0,
        prunedConversations: 0,
        prunedMessages: 0,
        sweptOrphanLegacyHtmlKeys: 0,
        stoppedOnDiskFull: nextPrefetchOverrides.stoppedOnDiskFull ?? false,
        aborted: nextPrefetchOverrides.aborted ?? false,
        staleGeneration: nextPrefetchOverrides.staleGeneration ?? false,
        failedSteps: nextPrefetchOverrides.failedSteps ?? [],
      };
    });

    const fetchListPage = jest.fn(async () => ({
      page: samplePage,
      latestSeq: '91',
      fromCache: false,
      cacheWrite: {
        status: 'committed' as const,
        committed: true,
        writtenCount: 0,
        skippedFencedCount: 0,
        skippedStaleCount: 0,
      },
    }));

    const warmNewMailPush = jest.fn(async (opts) => {
      await opts.onStep?.({
        kind: 'inbox_page',
        grouping: true,
        sort: 'default',
        page: samplePage,
        latestSeq: '92',
        preserveScrolledPagesRefetchType: 'none',
      });
      return {
        status: 'completed' as const,
        reference: opts.reference,
        resolvedMessageId: 'msg_push_live_1',
        resolvedThreadId: 'thr_push_live_1',
        notificationResolved: false,
        inboxSynced: true,
        conversationsCached: 1,
        messagesCached: 1,
        safeHtmlCached: 1,
        skippedUnsafeHtmlCount: 0,
        stoppedOnDiskFull: false,
        aborted: false,
        staleGeneration: false,
        failedSteps: [],
      };
    });

    const warmFollowUpPush = jest.fn(async (opts) => {
      await opts.onStep?.({
        kind: 'follow_ups',
        followUps: { due: [], due_count: 0, waiting: [], waiting_count: 0 },
        latestSeq: '93',
      });
      return {
        status: 'stale_generation' as const,
        reference: opts.reference,
        resolvedFollowUpId: null,
        resolvedMessageId: null,
        resolvedThreadId: null,
        notificationResolved: false,
        followUpsSynced: true,
        conversationsCached: 0,
        messagesCached: 0,
        safeHtmlCached: 0,
        skippedUnsafeHtmlCount: 0,
        stoppedOnDiskFull: false,
        aborted: false,
        staleGeneration: true,
        failedSteps: [],
      };
    });

    const stores = createTestMobileAppStores({
      mail: {
        prefetchBackground,
        fetchListPage,
        warmNewMailPush,
        warmFollowUpPush,
      },
    });

    try {
      // 1. Warm-up runner delegates to ctx.stores.mail.prefetchBackground with short budget
      //    and propagates staleGeneration / stoppedOnDiskFull.
      const warmupRunners = transport.createWarmupRunners!({
        scope: { instanceUrl: 'https://outpost.example', familyId: 'fam_1', userId: 'usr_1' },
        apiClient,
        backgroundApiClient: apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        getPreferences: async () => DEFAULT_APP_PREFERENCES,
      });
      const warmupOutcome = await warmupRunners.mail!({
        signal: new AbortController().signal,
        isActivePillar: false,
        reason: 'sign_in',
        powerState: UNKNOWN_DEVICE_POWER_STATE,
      });
      expect(warmupOutcome).toEqual({ ok: true, stoppedOnDiskFull: false });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
          budget: 'short',
        }),
      );
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.accounts)).toEqual([sampleAccount]);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.accounts))).toBe(88n);

      nextPrefetchOverrides = { staleGeneration: true };
      const staleOutcome = await warmupRunners.mail!({
        signal: new AbortController().signal,
        isActivePillar: false,
        reason: 'sign_in',
        powerState: UNKNOWN_DEVICE_POWER_STATE,
      });
      expect(staleOutcome).toEqual({ ok: false, stoppedOnDiskFull: false });
      nextPrefetchOverrides = {};

      // 2. Background read-prefetch runner & fetcherFor delegate to ctx.stores.mail,
      //    persist compact launch snapshots, and record latestSeq.
      queryClient.clear();
      prefetchBackground.mockClear();
      const persistedKeys: unknown[] = [];
      const bindings = await transport.createBackgroundReadPrefetchSteps!({
        instanceUrl: 'https://outpost.example',
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      await bindings.prefetchMail!({
        budget: 'short',
        nowMs: Date.parse('2026-12-23T10:00:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      const inboxKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, true, 'default');
      expect(persistedKeys).toEqual([MAIL_QUERY_KEYS.accounts, inboxKey]);
      expect(getQuerySeq(queryClient, hashKey(inboxKey))).toBe(89n);

      const inboxFetcher = bindings.fetcherFor!(inboxKey);
      expect(inboxFetcher).not.toBeNull();
      await expect(inboxFetcher!(undefined)).resolves.toEqual({
        pages: [samplePage],
        pageParams: [undefined],
      });
      expect(fetchListPage).toHaveBeenCalledWith(
        expect.objectContaining({
          selection: { kind: 'unified', id: 'all_inboxes' },
          grouping: true,
          sort: 'default',
          client: 'background',
        }),
      );
      expect(getQuerySeq(queryClient, hashKey(inboxKey))).toBe(91n);

      // 3. Inactive-tab refresh delegates Mail to ctx.stores.mail.prefetchBackground with
      //    filtered non-delete targetThreadIds & targetMessageIds.
      prefetchBackground.mockClear();
      await transport.runInactiveTabPillarRefresh!({
        pillar: 'mail',
        changes: [
          {
            seq: 100,
            pillar: 'mail',
            resource_type: 'mail_conversation',
            resource_id: 'thr_live_1',
            op: 'upsert',
          },
          {
            seq: 101,
            pillar: 'mail',
            resource_type: 'mail_conversation',
            resource_id: 'thr_deleted',
            op: 'delete',
          },
          {
            seq: 102,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_live_1',
            op: 'upsert',
          },
          {
            seq: 103,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_deleted',
            op: 'delete',
          },
        ],
        signal: new AbortController().signal,
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        queueEngine: dummyQueue,
        notesStagingStore: dummyNotesStaging,
        capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
        instanceUrl: 'https://outpost.example',
        getAccessToken: () => 'tok_1',
        fetchImpl: transport.fetchImpl,
        protocolRevision: transport.protocolPolicy!.protocolRevision,
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
          budget: 'short',
          targetThreadIds: ['thr_live_1'],
          targetMessageIds: ['msg_live_1'],
        }),
      );

      // 4. Visible-push warming delegates `mail` and `mail_followup` through ctx.stores.mail
      //    (recording latestSeq, persisting compact launch snapshots, and mapping stale_generation -> aborted).
      queryClient.clear();
      const pushPersistedKeys: unknown[] = [];
      const mailPushOutcome = await transport.runVisiblePushWarmPrefetch!({
        eventType: 'mail',
        reference: 'prf_live_mail_1',
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
        onPersistQueryKey: async (key) => {
          pushPersistedKeys.push(key);
        },
      });
      expect(mailPushOutcome.status).toBe('completed');
      expect(warmNewMailPush).toHaveBeenCalledWith(
        expect.objectContaining({
          reference: 'prf_live_mail_1',
          capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
        }),
      );
      expect(pushPersistedKeys).toEqual([inboxKey]);
      expect(getQuerySeq(queryClient, hashKey(inboxKey))).toBe(92n);

      const followUpPushOutcome = await transport.runVisiblePushWarmPrefetch!({
        eventType: 'mail_followup',
        reference: 'prf_live_fu_1',
        apiClient,
        cacheStore: dummyCache,
        stores,
        queryClient,
        capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
        onPersistQueryKey: async (key) => {
          pushPersistedKeys.push(key);
        },
      });
      expect(followUpPushOutcome.status).toBe('aborted');
      expect(warmFollowUpPush).toHaveBeenCalledWith(
        expect.objectContaining({
          reference: 'prf_live_fu_1',
          capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
        }),
      );
      expect(pushPersistedKeys).toEqual([inboxKey, MAIL_QUERY_KEYS.followUps]);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.followUps))).toBe(93n);

      expect(dummyCache.getValue).not.toHaveBeenCalled();
      expect(dummyCache.setValue).not.toHaveBeenCalled();
    } finally {
      queryClient.clear();
    }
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

  it('prevents two live runtimes from coexisting during in-flight dispose() and serializes background wakes behind disposal (#1652 finding 3)', async () => {
    let releaseFirstDispose!: () => void;
    const firstDisposeGate = new Promise<void>((resolve) => {
      releaseFirstDispose = resolve;
    });
    const events: string[] = [];
    let creationCount = 0;

    const makeFakeRuntime = (label: string, slowDispose: boolean): MobileWorkspaceRuntime => ({
      attachForeground: () => () => undefined,
      runBackgroundWake: async () => {
        events.push(`wake:${label}`);
        return { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'completed' };
      },
      getQueryClient: () => new QueryClient(),
      getSnapshot: () => {
        throw new Error('not used');
      },
      subscribe: () => () => undefined,
      signOut: async () => undefined,
      refreshUserProfile: async () => false,
      retryCredentialUnlock: async () => undefined,
      retryStartupStorage: () => undefined,
      dispose: async () => {
        events.push(`dispose-start:${label}`);
        if (slowDispose) {
          await firstDisposeGate;
        }
        events.push(`dispose-end:${label}`);
      },
    });

    const createFake = () => {
      creationCount += 1;
      const label = `r${creationCount}`;
      events.push(`create:${label}`);
      return makeFakeRuntime(label, creationCount === 1);
    };

    const first = getLiveWorkspaceRuntime(undefined, { createRuntime: createFake });
    expect(creationCount).toBe(1);

    const disposePromise = first.dispose();
    await Promise.resolve();

    // Concurrent synchronous getLiveWorkspaceRuntime() while first is still disposing
    // must NOT construct a second live runtime concurrently.
    expect(getLiveWorkspaceRuntime(undefined, { createRuntime: createFake })).toBe(first);
    expect(creationCount).toBe(1);

    // A background wake arriving during in-flight dispose() waits for disposal to settle
    // before resolving/constructing the next runtime.
    const stubTask = createStubBackgroundTaskAdapter();
    defineLiveBackgroundTask({
      adapter: stubTask.adapter,
      getRuntime: () => getLiveWorkspaceRuntime(undefined, { createRuntime: createFake }),
    });
    const wakePromise = stubTask.getDefinedExecutor()!({ data: { trigger: 'periodic' } });
    await Promise.resolve();
    await Promise.resolve();
    expect(creationCount).toBe(1);
    expect(events).toEqual(['create:r1', 'dispose-start:r1']);

    releaseFirstDispose();
    await disposePromise;
    const wakeResult = await wakePromise;

    expect(wakeResult).toBe(BACKGROUND_TASK_RESULT.Success);
    expect(creationCount).toBe(2);
    expect(events).toEqual([
      'create:r1',
      'dispose-start:r1',
      'dispose-end:r1',
      'create:r2',
      'wake:r2',
    ]);

    await getLiveWorkspaceRuntime().dispose();
  });

  it('catches synchronous resolveRuntime() errors and rejected runBackgroundWake() calls as BACKGROUND_TASK_RESULT.Failed (#1652 finding 4)', async () => {
    const throwingTask = createStubBackgroundTaskAdapter();
    defineLiveBackgroundTask({
      adapter: throwingTask.adapter,
      getRuntime: () => {
        throw new Error('runtime factory boom');
      },
    });
    await expect(
      throwingTask.getDefinedExecutor()!({ data: { trigger: 'app_refresh' } }),
    ).resolves.toBe(BACKGROUND_TASK_RESULT.Failed);

    const rejectingTask = createStubBackgroundTaskAdapter();
    defineLiveBackgroundTask({
      adapter: rejectingTask.adapter,
      getRuntime: () => ({
        runBackgroundWake: async () => {
          throw new Error('wake rejection boom');
        },
      }),
    });
    await expect(
      rejectingTask.getDefinedExecutor()!({ data: { trigger: 'processing' } }),
    ).resolves.toBe(BACKGROUND_TASK_RESULT.Failed);
  });
});
