import Constants from 'expo-constants';
import { AppState, Linking, Platform, type AppStateStatus } from 'react-native';

import {
  clearNativeDurableIntake,
  clearNativeShareHandoff,
  createMemoryAuthStoreBridge,
  createNativeAuthStoreBridge,
  isNativeOutpostAuthStoreAvailable,
  type NativeAuthStoreBridge,
} from '../../../modules/outpost-auth-store/src';
import { createNativeOutpostBuildProvenanceBridge } from '../../../modules/outpost-build-provenance/src';
import {
  DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
  createNativeDocumentsProviderBridge,
  isNativeOutpostDocumentsProviderAvailable,
  type NativeDocumentsProviderBridge,
} from '../../../modules/outpost-documents-provider/src';
import {
  DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
  DEFAULT_FILE_PROVIDER_DOMAIN_ID,
  createNativeFileProviderBridge,
  isNativeOutpostFileProviderAvailable,
  type NativeFileProviderBridge,
} from '../../../modules/outpost-file-provider/src';
import {
  createNativeOutpostPushBridge,
  type OutpostPushBridge,
} from '../../../modules/outpost-push/src';
import { normalizeCapabilities, supportsUnifiedContacts } from '../../auth/capabilities';
import { DEFAULT_APP_PROTOCOL_POLICY, type AppProtocolPolicy } from '../../auth/compatibility';
import { getDefaultDeviceMetadata } from '../../auth/oauth';
import { getDeviceTimeZone } from '../../calendar-primitives/timezone';
import { resolveFilesProviderConflictHandoffRoot } from '../../files-provider/conflict-handoff-schema';
import { createFilesProviderConflictHandoffStore } from '../../files-provider/conflict-handoff-storage';
import {
  isFilesProviderDriveSyncChange,
  resolveDefaultFilesProviderPlatform,
  teardownNativeFilesProviders,
  type FilesProviderPlatform,
} from '../../files-provider/controller';
import { openImportSheet, resetImportBus } from '../../imports/import-bus';
import { getShellRouteDefinition } from '../../navigation/apps';
import { openComposer, resetComposerBus } from '../../navigation/composer-bus';
import type { ExternalIntentLinkingSource } from '../../navigation/external-intent-coordinator';
import { clearPendingOpenInAppTargets, closeAllOverlayDetails } from '../../navigation/link-router';
import { resetSettingsSectionRequest } from '../../navigation/settings-section-bus';
import '../../notifications/register-local-reminders';
import {
  createExpoLocalNotificationTapSource,
  getRegisteredLocalRemindersFactory,
  subscribeLocalRemindersFactory,
} from '../../notifications/local-reminders-seam';
import { showNotificationTapToast } from '../../notifications/ForegroundPushBanner';
import type { NotificationTapRouter } from '../../notifications/tap-router';
import {
  createExpoBackgroundMailTaskAdapter,
  type BackgroundMailSendTaskAdapter,
} from '../../queue/background-mail-send';
import type { BackgroundRefreshConditions } from '../../queue/background-refresh';
import {
  createExpoNotificationsAdapter,
  type WaitingReminderNotificationsAdapter,
} from '../../queue/waiting-reminder';
import {
  isDevDiagnosticsEnabled,
  registerDevDiagnosticsTestAction,
} from '../../screens/dev-diagnostics/dev-diagnostics';
import { registerBackgroundAvailableOffline } from '../../screens/drive/drive-offline-handlers';
import {
  DRIVE_PREFERENCES_QUERY_KEY,
  invalidateDriveQueries,
} from '../../screens/drive/drive-queries';
import {
  createDriveTransferManager,
  createNativeOutpostTusTransportIfAvailable,
  isAvailableOfflineSyncChange,
  type DriveTransferManager,
} from '../../screens/drive/drive-transfer-manager';
import { createLiveAppearanceSyncController } from '../../screens/settings/appearance-sync';
import {
  createDefaultScreenPrivacyAdapter,
  createExpoLocalAuthenticator,
  createReactNativeAppLockAppStateSource,
} from '../../security/app-lock';
import {
  createExpoBinaryFileStore,
  createExpoSqliteDriver,
  createExpoStorageFilesystem,
  createExpoTextFileStore,
  getDefaultExpoStorageRoots,
  type ExpoStoragePathsProvider,
} from '../../storage/expo-sqlite-adapter';
import type { StorageRootPaths } from '../../storage/paths';
import { closeToast, showToast } from '../../surfaces/toast-store';
import type { DeltaCatchUpResult } from '../../sync/catch-up';
import { getFocusedTabPillar, subscribeTabFocusChange } from '../../sync/invalidation';
import { createSystemSyncClock, type SyncChangeItem, type SyncClock } from '../../sync/types';
import {
  UNKNOWN_DEVICE_POWER_STATE,
  readDevicePowerState,
  type DevicePowerState,
  type WarmupPillar,
  type WarmupPillarRunner,
} from '../../sync/warmup-coordinator';
import { createExpoUpdatesAdapter } from '../../updates/dogfood-ota-controller';
import {
  clearAuthorizedImageCache,
  notifyAuthorizedImageAuthRefreshed,
} from '../authorized-image-cache';
import type {
  ForegroundAppState,
  ForegroundLifecycleSource,
  OutpostRuntimeIdentity,
} from '../contracts';
import { createHostHttpScheduler } from '../http';
import type {
  CreateRuntimeBackgroundPrefetchContext,
  CreateRuntimeWarmupRunnersContext,
  DogfoodOtaPort,
  FilesProviderPort,
  FilesProviderSetEnabledOptions,
  InstanceTransportPort,
  LocalPlatformPort,
  MobileWorkspaceRuntimePorts,
  NetworkStatePort,
  NetworkStateSnapshot,
  OsNativePort,
  RuntimeAppId,
  RuntimeBackgroundReadPrefetchBindings,
  RuntimeInactiveTabRefreshContext,
  RuntimeNetworkKind,
  RuntimePillarCacheReconcileContext,
  RuntimeScratchpadSessionModule,
  RuntimeVisiblePushWarmContext,
  RuntimeVisiblePushWarmOutcome,
  UiShellPort,
  UiShellThemeAppearance,
} from '../runtime/ports';
import { resolveRuntimeIdentity } from '../runtime-identity';

export interface LiveExpoNetworkStateLike {
  readonly isConnected?: boolean | null;
  readonly isInternetReachable?: boolean | null;
  readonly type?: string | null;
}

export interface LiveExpoNetworkModuleLike {
  getNetworkStateAsync(): Promise<LiveExpoNetworkStateLike>;
  addNetworkStateListener?(listener: (state: LiveExpoNetworkStateLike) => void): { remove(): void };
}

export interface CreateLiveLocalPlatformPortOptions {
  readonly platform?: string;
  readonly nativeApplicationId?: string | null;
  readonly embeddedIdentity?: OutpostRuntimeIdentity | null;
  readonly pathsProvider?: ExpoStoragePathsProvider;
  readonly clock?: SyncClock;
  readonly loadNetworkModule?: () => Promise<LiveExpoNetworkModuleLike | null>;
  readonly readPowerState?: () => Promise<DevicePowerState>;
  readonly runDetachedUiReset?: () => void;
}

const UNKNOWN_NETWORK_SNAPSHOT: NetworkStateSnapshot = {
  isConnected: null,
  isInternetReachable: null,
  kind: 'unknown',
};

function mapNetworkKind(rawType: string | null | undefined): RuntimeNetworkKind {
  const normalized = String(rawType ?? '')
    .trim()
    .toLowerCase();
  if (normalized === 'wifi') {
    return 'wifi';
  }
  if (normalized === 'ethernet') {
    return 'ethernet';
  }
  if (normalized === 'cellular') {
    return 'cellular';
  }
  return 'unknown';
}

function mapExpoNetworkSnapshot(
  raw: LiveExpoNetworkStateLike | null | undefined,
): NetworkStateSnapshot {
  if (!raw || typeof raw !== 'object') {
    return UNKNOWN_NETWORK_SNAPSHOT;
  }
  return {
    isConnected: typeof raw.isConnected === 'boolean' ? raw.isConnected : null,
    isInternetReachable:
      typeof raw.isInternetReachable === 'boolean' ? raw.isInternetReachable : null,
    kind: mapNetworkKind(raw.type),
  };
}

async function defaultLoadExpoNetworkModule(): Promise<LiveExpoNetworkModuleLike | null> {
  try {
    if (typeof require === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require('expo-network') as LiveExpoNetworkModuleLike;
    }
    return (await import('expo-network')) as unknown as LiveExpoNetworkModuleLike;
  } catch {
    return null;
  }
}

export function createLiveNetworkStatePort(
  loadNetworkModule: () => Promise<LiveExpoNetworkModuleLike | null> = defaultLoadExpoNetworkModule,
): NetworkStatePort {
  return {
    async getState(): Promise<NetworkStateSnapshot> {
      try {
        const mod = await loadNetworkModule();
        if (!mod || typeof mod.getNetworkStateAsync !== 'function') {
          return UNKNOWN_NETWORK_SNAPSHOT;
        }
        return mapExpoNetworkSnapshot(await mod.getNetworkStateAsync());
      } catch {
        return UNKNOWN_NETWORK_SNAPSHOT;
      }
    },

    subscribe(listener: (state: NetworkStateSnapshot) => void): () => void {
      let cancelled = false;
      let subscription: { remove(): void } | null = null;

      void loadNetworkModule()
        .then((mod) => {
          if (cancelled || !mod || typeof mod.addNetworkStateListener !== 'function') {
            return;
          }
          subscription = mod.addNetworkStateListener((raw) => {
            if (!cancelled) {
              listener(mapExpoNetworkSnapshot(raw));
            }
          });
        })
        .catch(() => undefined);

      return () => {
        cancelled = true;
        subscription?.remove();
        subscription = null;
      };
    },
  };
}

function runSafely(fn: () => void): void {
  try {
    fn();
  } catch {
    // Isolate individual UI singleton reset errors so every remaining singleton still clears.
  }
}

/**
 * Resets all in-memory UI singletons safely without requiring a mounted React tree.
 * Used as the detached wipe fallback on `LocalPlatformPort` and reusable from
 * `UiShellPort.resetOnWipe()`.
 */
export function runDetachedUiReset(
  options: { readonly skipAuthorizedImageCache?: boolean } = {},
): void {
  runSafely(() => {
    closeToast();
  });
  runSafely(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../screens/email/mail-preferences') as {
      readonly resetMailPreferences?: () => void;
    };
    mod.resetMailPreferences?.();
  });
  runSafely(() => {
    resetSettingsSectionRequest();
  });
  runSafely(() => {
    closeAllOverlayDetails();
  });
  runSafely(() => {
    clearPendingOpenInAppTargets();
  });
  if (!options.skipAuthorizedImageCache) {
    runSafely(() => {
      clearAuthorizedImageCache();
    });
  }
  runSafely(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../screens/email/composer/attachment-manager') as {
      readonly clearDraftImagePreviewCache?: () => void;
    };
    mod.clearDraftImagePreviewCache?.();
  });
  runSafely(() => {
    resetComposerBus();
  });
  runSafely(() => {
    resetImportBus();
  });
  runSafely(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../screens/email/MessageReaderCard') as {
      readonly resetSessionDismissedUnsubscribes?: () => void;
    };
    mod.resetSessionDismissedUnsubscribes?.();
  });
  runSafely(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../screens/drive/drive-picker-memory') as {
      readonly clearDrivePickerMemory?: () => void;
    };
    mod.clearDrivePickerMemory?.();
  });
}

/**
 * Production `LocalPlatformPort` backed by `expo-sqlite`, `expo-file-system`
 * (with Android `no_backup` native routing), `resolveRuntimeIdentity` iOS App Group
 * roots, `expo-network`, `expo-battery`, and detached UI-singleton wipe cleanup.
 */
export function createLiveLocalPlatformPort(
  options: CreateLiveLocalPlatformPortOptions = {},
): LocalPlatformPort {
  const platform = options.platform ?? Platform.OS;
  let androidNoBackupBaseDir: string | undefined;
  const noBackupRouting = {
    get noBackupBaseDir(): string | undefined {
      return androidNoBackupBaseDir;
    },
  };

  const filesystem = createExpoStorageFilesystem(noBackupRouting);
  const sqliteDriver = createExpoSqliteDriver({ filesystem });
  const textFileStore = createExpoTextFileStore(noBackupRouting);
  const binaryFileStore = createExpoBinaryFileStore(noBackupRouting);
  const clock = options.clock ?? createSystemSyncClock();
  const network = createLiveNetworkStatePort(options.loadNetworkModule);
  const readPowerState = options.readPowerState ?? readDevicePowerState;

  const resolveStorageRoots = async (): Promise<StorageRootPaths> => {
    const identity = resolveRuntimeIdentity({
      platform,
      ...(options.nativeApplicationId !== undefined
        ? { nativeApplicationId: options.nativeApplicationId }
        : {}),
      ...(options.embeddedIdentity !== undefined
        ? { embeddedIdentity: options.embeddedIdentity }
        : {}),
    });
    const roots = await getDefaultExpoStorageRoots({
      appGroup: identity.iosAppGroup ?? undefined,
      platform,
      ...(options.pathsProvider ? { pathsProvider: options.pathsProvider } : {}),
    });
    if (platform === 'android' && roots.handoffBaseDir) {
      androidNoBackupBaseDir = roots.handoffBaseDir;
    }
    return roots;
  };

  const readBackgroundConditions = async (): Promise<BackgroundRefreshConditions> => {
    const [net, power] = await Promise.all([
      network.getState().catch(() => UNKNOWN_NETWORK_SNAPSHOT),
      readPowerState().catch(() => UNKNOWN_DEVICE_POWER_STATE),
    ]);
    const networkConnected =
      typeof net.isConnected === 'boolean'
        ? net.isConnected && net.isInternetReachable !== false
        : null;
    return {
      networkConnected,
      batteryLevel: power.batteryLevel,
      charging: power.charging,
      lowPowerMode: power.lowPowerMode,
    };
  };

  return {
    platform,
    sqliteDriver,
    filesystem,
    textFileStore,
    binaryFileStore,
    resolveStorageRoots,
    clock,
    network,
    readPowerState,
    readBackgroundConditions,
    runDetachedUiReset:
      options.runDetachedUiReset ?? (() => runDetachedUiReset({ skipAuthorizedImageCache: true })),
  };
}

export interface CreateLiveFilesProviderPortOptions {
  readonly platform?: FilesProviderPlatform;
  readonly fileProvider?: NativeFileProviderBridge | null;
  readonly documentsProvider?: NativeDocumentsProviderBridge | null;
  readonly domainId?: string;
  readonly displayName?: string;
  readonly platformPort?: Pick<
    LocalPlatformPort,
    'filesystem' | 'textFileStore' | 'binaryFileStore'
  >;
}

/**
 * Unified `FilesProviderPort` hiding iOS File Provider (`outpost-file-provider`)
 * vs Android `DocumentsProvider` (`outpost-documents-provider`) behind uniform
 * enable/disable, Drive change notification, teardown, and conflict handoff hooks.
 */
export function createLiveFilesProviderPort(
  options: CreateLiveFilesProviderPortOptions = {},
): FilesProviderPort {
  const platform = options.platform ?? resolveDefaultFilesProviderPlatform();
  const domainId = options.domainId?.trim() || DEFAULT_FILE_PROVIDER_DOMAIN_ID;
  const displayName = options.displayName?.trim() || DEFAULT_FILE_PROVIDER_DISPLAY_NAME;

  const fileProvider: NativeFileProviderBridge | null =
    platform === 'ios'
      ? options.fileProvider !== undefined
        ? options.fileProvider
        : isNativeOutpostFileProviderAvailable()
          ? createNativeFileProviderBridge()
          : null
      : null;

  const documentsProvider: NativeDocumentsProviderBridge | null =
    platform === 'android'
      ? options.documentsProvider !== undefined
        ? options.documentsProvider
        : isNativeOutpostDocumentsProviderAvailable()
          ? createNativeDocumentsProviderBridge()
          : null
      : null;

  const supported =
    (platform === 'ios' && fileProvider !== null) ||
    (platform === 'android' && documentsProvider !== null);

  return {
    platform,
    supported,

    async setEnabled(enabled: boolean, setOptions?: FilesProviderSetEnabledOptions): Promise<void> {
      const isReconcile = setOptions?.reason === 'reconcile';

      if (platform === 'ios' && fileProvider) {
        if (enabled) {
          await fileProvider.registerDomain({ domainId, displayName });
          return;
        }
        if (isReconcile) {
          let isRegistered = true;
          try {
            const domains = await fileProvider.listDomains();
            isRegistered = domains.some((domain) => domain.id === domainId);
          } catch {
            isRegistered = true;
          }
          if (!isRegistered) {
            return;
          }
        }
        await fileProvider.removeDomain(domainId);
        await fileProvider.clearState();
        return;
      }

      if (platform === 'android' && documentsProvider) {
        if (enabled) {
          await documentsProvider.setEnabled(true);
          return;
        }
        if (isReconcile) {
          let currentlyEnabled = true;
          try {
            currentlyEnabled = await documentsProvider.isEnabled();
          } catch {
            currentlyEnabled = true;
          }
          if (!currentlyEnabled) {
            return;
          }
        }
        await documentsProvider.setEnabled(false);
        await documentsProvider.clearState();
        await documentsProvider.notifyRootsChanged();
      }
    },

    async notifyDriveChanges(changes?: readonly SyncChangeItem[]): Promise<boolean> {
      if (!supported) {
        return false;
      }
      if (platform === 'ios' && fileProvider) {
        return fileProvider.signalEnumerator({
          domainId,
          containerIdentifier: 'workingSet',
        });
      }
      if (platform === 'android' && documentsProvider) {
        const parentIds = new Set<string>();
        if (changes === undefined) {
          parentIds.add(DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID);
        } else {
          for (const change of changes) {
            if (!isFilesProviderDriveSyncChange(change)) {
              continue;
            }
            parentIds.add(change.parent_id?.trim() || DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID);
          }
          if (parentIds.size === 0) {
            return false;
          }
        }
        let signaled = false;
        for (const parentId of parentIds) {
          if (await documentsProvider.notifyDocumentsChanged(parentId)) {
            signaled = true;
          }
        }
        return signaled;
      }
      return false;
    },

    async teardown(): Promise<void> {
      await teardownNativeFilesProviders({
        platform,
        fileProvider,
        documentsProvider,
      });
    },

    resolveConflictHandoffStore(roots: StorageRootPaths) {
      const noBackupRouting =
        platform === 'android' && roots.handoffBaseDir
          ? { noBackupBaseDir: roots.handoffBaseDir }
          : undefined;
      const filesystem =
        options.platformPort?.filesystem ?? createExpoStorageFilesystem(noBackupRouting);
      const textFiles =
        options.platformPort?.textFileStore ?? createExpoTextFileStore(noBackupRouting);
      const binaryFiles =
        options.platformPort?.binaryFileStore ?? createExpoBinaryFileStore(noBackupRouting);
      return createFilesProviderConflictHandoffStore({
        handoffRootDir: resolveFilesProviderConflictHandoffRoot(roots),
        filesystem,
        textFiles,
        binaryFiles,
      });
    },
  };
}

function mapAppStateStatus(status: AppStateStatus | string | null | undefined): ForegroundAppState {
  return status === 'active' ? 'foreground' : 'background';
}

export function createLiveForegroundLifecycleSource(): ForegroundLifecycleSource {
  return {
    getState: () => mapAppStateStatus(AppState.currentState),
    subscribe: (listener) => {
      let lastState = mapAppStateStatus(AppState.currentState);
      const subscription = AppState.addEventListener('change', (nextStatus) => {
        const mapped = mapAppStateStatus(nextStatus);
        if (mapped === lastState) {
          return;
        }
        lastState = mapped;
        listener(mapped);
      });
      return () => {
        subscription.remove();
      };
    },
  };
}

export function createLiveLinkingSource(): ExternalIntentLinkingSource {
  return {
    getInitialURL: () => Linking.getInitialURL(),
    addEventListener: (type, listener) => Linking.addEventListener(type, listener),
  };
}

type ExpoBackgroundAdapterOptions = Parameters<typeof createExpoBackgroundMailTaskAdapter>[0];

/**
 * Builds the production `BackgroundMailSendTaskAdapter` synchronously binding
 * `expo-task-manager` and `outpost-background-refresh` when present so module-load
 * `defineTask()` and queue-time `addExpirationListener()` run synchronously on iOS/Android.
 */
export function createLiveBackgroundTaskAdapter(): BackgroundMailSendTaskAdapter {
  let taskManager: NonNullable<ExpoBackgroundAdapterOptions>['taskManager'];
  let backgroundTask: NonNullable<ExpoBackgroundAdapterOptions>['backgroundTask'];
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    taskManager = require('expo-task-manager') as typeof taskManager;
  } catch {
    taskManager = undefined;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../../modules/outpost-background-refresh/src');
    backgroundTask = mod as typeof backgroundTask;
  } catch {
    backgroundTask = undefined;
  }
  return createExpoBackgroundMailTaskAdapter({
    ...(taskManager ? { taskManager } : {}),
    ...(backgroundTask ? { backgroundTask } : {}),
  });
}

export interface CreateLiveOsNativePortOptions {
  readonly platform?: string;
  readonly platformPort?: Pick<
    LocalPlatformPort,
    'filesystem' | 'textFileStore' | 'binaryFileStore'
  >;
  readonly nativeApplicationId?: string | null;
  readonly embeddedIdentity?: OutpostRuntimeIdentity | null;
  readonly fetchImpl?: typeof fetch;
  readonly authBridge?: NativeAuthStoreBridge;
  readonly isAuthBridgeAvailable?: () => boolean;
  readonly pushBridge?: OutpostPushBridge;
  readonly backgroundTaskAdapter?: BackgroundMailSendTaskAdapter;
  readonly notificationsAdapter?: WaitingReminderNotificationsAdapter;
  readonly foregroundLifecycle?: ForegroundLifecycleSource;
  readonly dogfoodOta?: DogfoodOtaPort;
  readonly filesProvider?: FilesProviderPort;
  readonly clearNativeDurableIntake?: () => Promise<void>;
  readonly clearNativeShareHandoff?: () => Promise<void>;
}

/**
 * Production `OsNativePort` binding `outpost-auth-store`, `outpost-push`,
 * `outpost-background-refresh`, `expo-notifications`, `AppState`, `Linking`,
 * App Lock, `dogfoodOta`, and unified `FilesProviderPort` without touching
 * notification permissions at construction or module-load time.
 */
export function createLiveOsNativePort(options: CreateLiveOsNativePortOptions = {}): OsNativePort {
  const platform = options.platform ?? Platform.OS;
  const isDevRuntime = typeof __DEV__ === 'boolean' && __DEV__;

  const authBridge: NativeAuthStoreBridge =
    options.authBridge ??
    (isNativeOutpostAuthStoreAvailable()
      ? createNativeAuthStoreBridge()
      : isDevRuntime
        ? createMemoryAuthStoreBridge({
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
            initialInstallMarker: true,
          })
        : createNativeAuthStoreBridge());

  const notificationsAdapter = options.notificationsAdapter ?? createExpoNotificationsAdapter();
  const backgroundTaskAdapter = options.backgroundTaskAdapter ?? createLiveBackgroundTaskAdapter();
  const pushBridge = options.pushBridge ?? createNativeOutpostPushBridge();
  const foregroundLifecycle = options.foregroundLifecycle ?? createLiveForegroundLifecycleSource();

  const resolvedEmbedded =
    options.embeddedIdentity !== undefined
      ? options.embeddedIdentity
      : (Constants.expoConfig?.extra?.outpostIdentity as OutpostRuntimeIdentity | undefined);
  const pushRelayUrl = resolvedEmbedded?.pushRelayUrl ?? null;

  const filesProviderPlatform: FilesProviderPlatform =
    platform === 'ios' ? 'ios' : platform === 'android' ? 'android' : 'unsupported';
  const filesProvider =
    options.filesProvider ??
    createLiveFilesProviderPort({
      platform: filesProviderPlatform,
      platformPort: options.platformPort,
    });

  const dogfoodOta: DogfoodOtaPort = options.dogfoodOta ?? {
    isDev: isDevRuntime,
    updates: createExpoUpdatesAdapter(),
    buildProvenance: createNativeOutpostBuildProvenanceBridge(),
  };

  return {
    authBridge,
    isAuthBridgeAvailable: options.isAuthBridgeAvailable ?? isNativeOutpostAuthStoreAvailable,
    pushBridge,
    pushRelayUrl,
    pushPermissions: notificationsAdapter,
    getPushAppId: () =>
      resolveRuntimeIdentity({
        platform,
        ...(options.nativeApplicationId !== undefined
          ? { nativeApplicationId: options.nativeApplicationId }
          : {}),
        ...(options.embeddedIdentity !== undefined
          ? { embeddedIdentity: options.embeddedIdentity }
          : {}),
      }).appId ?? '',
    getTimeZone: getDeviceTimeZone,
    backgroundTaskAdapter,
    notificationsAdapter,
    localNotificationTapSource: createExpoLocalNotificationTapSource(),
    get localRemindersFactory() {
      return getRegisteredLocalRemindersFactory();
    },
    subscribeLocalRemindersFactory,
    foregroundLifecycle,
    appStateSource: createReactNativeAppLockAppStateSource(),
    linkingSource: createLiveLinkingSource(),
    localAuthenticator: createExpoLocalAuthenticator(),
    screenPrivacy: createDefaultScreenPrivacyAdapter(),
    dogfoodOta,
    filesProvider,
    getDeviceMetadata: getDefaultDeviceMetadata,
    clearNativeDurableIntake: options.clearNativeDurableIntake ?? clearNativeDurableIntake,
    clearNativeShareHandoff: options.clearNativeShareHandoff ?? clearNativeShareHandoff,
  };
}

/**
 * Resolves the default `fetch` implementation for live mobile runtime:
 * uses `expo/fetch` on native iOS/Android so `ReadableStream` SSE streams and
 * `AbortSignal` cancellations work natively, and falls back to `globalThis.fetch`
 * in Node/Jest tests and web runtimes.
 */
export function resolveLiveMobileFetch(platform: string = Platform.OS): typeof fetch {
  if (
    (platform === 'ios' || platform === 'android') &&
    typeof process?.env?.JEST_WORKER_ID === 'undefined'
  ) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const expoFetchMod = require('expo/fetch') as { fetch?: typeof fetch };
      if (typeof expoFetchMod.fetch === 'function') {
        return expoFetchMod.fetch;
      }
    } catch {
      // Fall back to globalThis.fetch when expo/fetch is unavailable.
    }
  }
  return globalThis.fetch;
}

function loadMailBackgroundPrefetch() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../sync/mail-background-prefetch') as typeof import('../../sync/mail-background-prefetch');
}

function loadCalendarBackgroundPrefetch() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../sync/calendar-background-prefetch') as typeof import('../../sync/calendar-background-prefetch');
}

function loadContactsBackgroundPrefetch() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../sync/contacts-background-prefetch') as typeof import('../../sync/contacts-background-prefetch');
}

function loadTasksBackgroundPrefetch() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../sync/tasks-background-prefetch') as typeof import('../../sync/tasks-background-prefetch');
}

function loadDriveBackgroundPrefetch() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../sync/drive-background-prefetch') as typeof import('../../sync/drive-background-prefetch');
}

function loadNotesBackgroundPrefetch() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../sync/notes-background-prefetch') as typeof import('../../sync/notes-background-prefetch');
}

function loadContactsQueries() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../screens/contacts/contacts-queries') as typeof import('../../screens/contacts/contacts-queries');
}

function loadScratchpadSessionModule(): RuntimeScratchpadSessionModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../notes/scratchpad-session') as typeof import('../../notes/scratchpad-session');
}

async function cancelOutpostTusTransfers(): Promise<void> {
  let cancelAllTransfers: (() => Promise<unknown>) | undefined;
  try {
    if (typeof require === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('../../../modules/outpost-tus/src') as {
        readonly cancelAllTransfers?: () => Promise<unknown>;
      };
      cancelAllTransfers = mod.cancelAllTransfers;
    } else {
      const mod = await import('../../../modules/outpost-tus/src');
      cancelAllTransfers = mod.cancelAllTransfers;
    }
  } catch {
    return;
  }
  if (typeof cancelAllTransfers === 'function') {
    await cancelAllTransfers();
  }
}

function createLiveWarmupRunners(
  ctx: CreateRuntimeWarmupRunnersContext,
): Partial<Record<WarmupPillar, WarmupPillarRunner>> {
  return {
    mail: async ({ signal }) => {
      const { runMailBackgroundPrefetch } = loadMailBackgroundPrefetch();
      const res = await runMailBackgroundPrefetch({
        apiClient: ctx.backgroundApiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        instanceUrl: ctx.scope.instanceUrl,
        getAccessToken: ctx.getAccessToken,
        fetchImpl: ctx.fetchImpl,
        protocolRevision: ctx.protocolRevision,
        capabilities: ctx.getCapabilities(),
        budget: 'short',
        signal,
      });
      return {
        ok: !res.stoppedOnDiskFull && res.failedSteps.length === 0,
        stoppedOnDiskFull: res.stoppedOnDiskFull,
      };
    },
    tasks: async ({ signal }) => {
      const prefs = await ctx.getPreferences().catch(() => null);
      const { runTasksBackgroundPrefetch } = loadTasksBackgroundPrefetch();
      const res = await runTasksBackgroundPrefetch({
        apiClient: ctx.backgroundApiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        timezone: prefs?.calendar_timezone,
        budget: 'full',
        signal,
      });
      return {
        ok: !res.stoppedOnDiskFull && res.failedSteps.length === 0,
        stoppedOnDiskFull: res.stoppedOnDiskFull,
      };
    },
    calendar: async ({ signal }) => {
      const prefs = await ctx.getPreferences().catch(() => null);
      const { runCalendarBackgroundPrefetch } = loadCalendarBackgroundPrefetch();
      const res = await runCalendarBackgroundPrefetch({
        apiClient: ctx.backgroundApiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        capabilities: ctx.getCapabilities(),
        timezone: prefs?.calendar_timezone,
        budget: 'full',
        signal,
      });
      return {
        ok: !res.stoppedOnDiskFull && res.failedSteps.length === 0,
        stoppedOnDiskFull: res.stoppedOnDiskFull,
      };
    },
    contacts: async ({ signal }) => {
      const { prefetchAllContactsToCache } = loadContactsQueries();
      const res = await prefetchAllContactsToCache({
        apiClient: ctx.backgroundApiClient,
        queryClient: ctx.queryClient,
        cacheStore: ctx.cacheStore,
        hasUnifiedContacts: supportsUnifiedContacts(normalizeCapabilities(ctx.getCapabilities())),
        concurrency: 2,
        signal,
      });
      return { ok: !res.hadError };
    },
    drive: async ({ signal }) => {
      const prefs = await ctx.getPreferences().catch(() => null);
      const { runDriveBackgroundPrefetch } = loadDriveBackgroundPrefetch();
      const res = await runDriveBackgroundPrefetch({
        apiClient: ctx.backgroundApiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        capabilities: ctx.getCapabilities(),
        showHidden: prefs?.show_hidden_files,
        budget: 'full',
        signal,
      });
      return {
        ok: !res.stoppedOnDiskFull && res.failedSteps.length === 0,
        stoppedOnDiskFull: res.stoppedOnDiskFull,
      };
    },
    notes: async ({ signal }) => {
      const { runNotesBackgroundPrefetch } = loadNotesBackgroundPrefetch();
      const scratchpad = loadScratchpadSessionModule();
      const res = await runNotesBackgroundPrefetch({
        apiClient: ctx.backgroundApiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        hydrator: ctx.notesHydrator ?? undefined,
        capabilities: ctx.getCapabilities(),
        budget: 'full',
        hydrateAllBodies: true,
        signal,
        refreshScratchpad: async () => {
          await scratchpad
            .getSharedScratchpadSession({
              engine: ctx.queueEngine,
              stagingStore: ctx.notesStagingStore,
              transport: scratchpad.createApiScratchpadTransport(ctx.backgroundApiClient),
              cache: scratchpad.createCacheScratchpadOfflineCache(ctx.cacheStore),
            })
            .refresh({ throwOnError: true });
        },
      });
      return {
        ok: !res.stoppedOnDiskFull && res.failedSteps.length === 0,
        stoppedOnDiskFull: res.stoppedOnDiskFull,
      };
    },
  };
}

function loadBackgroundPrefetchFetchers() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../sync/background-prefetch-fetchers') as typeof import('../../sync/background-prefetch-fetchers');
}

function loadVisiblePushWarm() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../sync/visible-push-warm') as typeof import('../../sync/visible-push-warm');
}

async function createLiveBackgroundReadPrefetchSteps(
  ctx: CreateRuntimeBackgroundPrefetchContext,
): Promise<RuntimeBackgroundReadPrefetchBindings> {
  const {
    createBackgroundPrefetchFetchers,
    createCalendarBackgroundPrefetchRunner,
    createContactsBackgroundPrefetchRunner,
    createDriveBackgroundPrefetchRunner,
    createMailBackgroundPrefetchRunner,
    createNotesBackgroundPrefetchRunner,
    createTasksBackgroundPrefetchRunner,
  } = loadBackgroundPrefetchFetchers();

  const scratchpad =
    ctx.queueEngine && ctx.notesStagingStore ? loadScratchpadSessionModule() : null;
  const hasUnifiedContacts = supportsUnifiedContacts(normalizeCapabilities(ctx.capabilities));

  return {
    prefetchCalendar: createCalendarBackgroundPrefetchRunner({
      apiClient: ctx.apiClient,
      cacheStore: ctx.cacheStore,
      queryClient: ctx.queryClient,
      capabilities: ctx.capabilities,
      onPersistQueryKey: ctx.onPersistQueryKey,
    }),
    prefetchContacts: createContactsBackgroundPrefetchRunner({
      apiClient: ctx.apiClient,
      cacheStore: ctx.cacheStore,
      queryClient: ctx.queryClient,
      hasUnifiedContacts,
      onPersistQueryKey: ctx.onPersistQueryKey,
    }),
    prefetchTasks: createTasksBackgroundPrefetchRunner({
      apiClient: ctx.apiClient,
      cacheStore: ctx.cacheStore,
      queryClient: ctx.queryClient,
      onPersistQueryKey: ctx.onPersistQueryKey,
    }),
    prefetchDrive: createDriveBackgroundPrefetchRunner({
      apiClient: ctx.apiClient,
      cacheStore: ctx.cacheStore,
      queryClient: ctx.queryClient,
      capabilities: ctx.capabilities,
      onPersistQueryKey: ctx.onPersistQueryKey,
    }),
    prefetchNotes: createNotesBackgroundPrefetchRunner({
      apiClient: ctx.apiClient,
      cacheStore: ctx.cacheStore,
      queryClient: ctx.queryClient,
      hydrator: ctx.notesHydrator ?? undefined,
      capabilities: ctx.capabilities,
      onPersistQueryKey: ctx.onPersistQueryKey,
      refreshScratchpad:
        scratchpad && ctx.queueEngine && ctx.notesStagingStore
          ? async () => {
              await scratchpad
                .getSharedScratchpadSession({
                  engine: ctx.queueEngine!,
                  stagingStore: ctx.notesStagingStore!,
                  transport: scratchpad.createApiScratchpadTransport(ctx.apiClient),
                  cache: scratchpad.createCacheScratchpadOfflineCache(ctx.cacheStore),
                })
                .refresh({ throwOnError: true });
            }
          : undefined,
    }),
    prefetchMail: createMailBackgroundPrefetchRunner({
      apiClient: ctx.apiClient,
      cacheStore: ctx.cacheStore,
      queryClient: ctx.queryClient,
      instanceUrl: ctx.instanceUrl,
      getAccessToken: ctx.getAccessToken,
      fetchImpl: ctx.fetchImpl,
      protocolRevision: ctx.protocolRevision,
      capabilities: ctx.capabilities,
      onPersistQueryKey: ctx.onPersistQueryKey,
    }),
    fetcherFor: createBackgroundPrefetchFetchers({
      apiClient: ctx.apiClient,
      cacheStore: ctx.cacheStore,
      queryClient: ctx.queryClient,
      capabilities: ctx.capabilities,
    }),
  };
}

async function runLiveVisiblePushWarmPrefetch(
  ctx: RuntimeVisiblePushWarmContext,
): Promise<RuntimeVisiblePushWarmOutcome> {
  const { runVisiblePushWarmPrefetch } = loadVisiblePushWarm();
  return runVisiblePushWarmPrefetch({
    ...ctx,
    ...(ctx.runDeltaCatchUp
      ? {
          runDeltaCatchUp: async () => (await ctx.runDeltaCatchUp!()) as DeltaCatchUpResult | void,
        }
      : { runDeltaCatchUp: undefined }),
  });
}

async function reconcileLivePillarCacheChange(
  ctx: RuntimePillarCacheReconcileContext,
): Promise<boolean | void> {
  const op = ctx.change.op.trim().toLowerCase();
  switch (ctx.pillar) {
    case 'calendar': {
      if (op !== 'delete' && op !== 'upsert') {
        return;
      }
      const { reconcileCalendarBulkCacheForSyncChanges } = loadCalendarBackgroundPrefetch();
      await reconcileCalendarBulkCacheForSyncChanges(ctx.cacheStore, [ctx.change]);
      return;
    }

    case 'contacts': {
      if (op !== 'delete') {
        return;
      }
      const { reconcileContactsBulkCacheForSyncChanges } = loadContactsBackgroundPrefetch();
      await reconcileContactsBulkCacheForSyncChanges(ctx.cacheStore, [ctx.change]);
      return;
    }

    case 'tasks': {
      if (op !== 'delete') {
        return;
      }
      const { reconcileTasksCacheForSyncChanges } = loadTasksBackgroundPrefetch();
      await reconcileTasksCacheForSyncChanges(ctx.cacheStore, [ctx.change]);
      return;
    }

    case 'drive': {
      const resourceType = ctx.change.resource_type.trim().toLowerCase();
      if (resourceType === 'storage' || resourceType === 'trash_item') {
        return false;
      }
      if (op !== 'delete') {
        return;
      }
      const { reconcileDriveBulkCacheForSyncChanges } = loadDriveBackgroundPrefetch();
      await reconcileDriveBulkCacheForSyncChanges(ctx.cacheStore, [ctx.change]);
      return;
    }

    default:
      return;
  }
}

async function runLiveInactiveTabPillarRefresh(
  ctx: RuntimeInactiveTabRefreshContext,
): Promise<void> {
  switch (ctx.pillar) {
    case 'mail': {
      const threadIds: string[] = [];
      const messageIds: string[] = [];
      for (const change of ctx.changes) {
        const resourceType = change.resource_type.trim().toLowerCase();
        const resourceId = change.resource_id.trim();
        if (!resourceId) {
          continue;
        }
        if (resourceType === 'mail_conversation') {
          threadIds.push(resourceId);
        } else if (resourceType === 'mail_message') {
          messageIds.push(resourceId);
        }
      }
      const { runMailBackgroundPrefetch } = loadMailBackgroundPrefetch();
      await runMailBackgroundPrefetch({
        apiClient: ctx.apiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        instanceUrl: ctx.instanceUrl,
        getAccessToken: ctx.getAccessToken,
        fetchImpl: ctx.fetchImpl,
        protocolRevision: ctx.protocolRevision,
        capabilities: ctx.capabilities,
        budget: 'short',
        signal: ctx.signal,
        targetThreadIds: threadIds,
        targetMessageIds: messageIds,
      });
      return;
    }

    case 'calendar': {
      const { runCalendarBackgroundPrefetch } = loadCalendarBackgroundPrefetch();
      const targetEventIds = ctx.changes
        .filter((change) => {
          const op = change.op.trim().toLowerCase();
          const resourceType = change.resource_type.trim().toLowerCase();
          return (
            op !== 'delete' &&
            (resourceType === 'event' || resourceType === 'calendar_event') &&
            change.resource_id.trim().length > 0
          );
        })
        .map((change) => change.resource_id.trim());
      await runCalendarBackgroundPrefetch({
        apiClient: ctx.apiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        capabilities: ctx.capabilities,
        budget: 'short',
        signal: ctx.signal,
        targetEventIds,
      });
      return;
    }

    case 'contacts': {
      const { runContactsBackgroundPrefetch } = loadContactsBackgroundPrefetch();
      const targetContactIds = ctx.changes
        .filter(
          (change) =>
            change.op.trim().toLowerCase() !== 'delete' &&
            change.resource_type.trim().toLowerCase() === 'contact' &&
            change.resource_id.trim().length > 0,
        )
        .map((change) => change.resource_id.trim());
      await runContactsBackgroundPrefetch({
        apiClient: ctx.apiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        hasUnifiedContacts: supportsUnifiedContacts(normalizeCapabilities(ctx.capabilities)),
        budget: 'short',
        signal: ctx.signal,
        targetContactIds,
      });
      return;
    }

    case 'tasks': {
      const { runTasksBackgroundPrefetch } = loadTasksBackgroundPrefetch();
      await runTasksBackgroundPrefetch({
        apiClient: ctx.apiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        budget: 'short',
        signal: ctx.signal,
      });
      return;
    }

    case 'drive': {
      const { runDriveBackgroundPrefetch } = loadDriveBackgroundPrefetch();
      const targetItemIds = ctx.changes
        .filter((change) => {
          const op = change.op.trim().toLowerCase();
          const resourceType = change.resource_type.trim().toLowerCase();
          return (
            op !== 'delete' &&
            (resourceType === 'item' || resourceType === 'drive_item') &&
            change.resource_id.trim().length > 0
          );
        })
        .map((change) => change.resource_id.trim());
      await runDriveBackgroundPrefetch({
        apiClient: ctx.apiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        capabilities: ctx.capabilities,
        budget: 'short',
        signal: ctx.signal,
        targetItemIds,
      });
      return;
    }

    case 'notes': {
      const targetNoteIds = ctx.changes
        .filter(
          (change) =>
            change.op.trim().toLowerCase() !== 'delete' &&
            change.resource_type.trim().toLowerCase() === 'note_metadata' &&
            change.resource_id.trim().length > 0,
        )
        .map((change) => change.resource_id.trim());
      const { runNotesBackgroundPrefetch } = loadNotesBackgroundPrefetch();
      const scratchpad = loadScratchpadSessionModule();
      await runNotesBackgroundPrefetch({
        apiClient: ctx.apiClient,
        cacheStore: ctx.cacheStore,
        queryClient: ctx.queryClient,
        hydrator: ctx.notesHydrator ?? undefined,
        capabilities: ctx.capabilities,
        budget: 'short',
        signal: ctx.signal,
        targetNoteIds,
        hydrateAllBodies: false,
        refreshScratchpad:
          ctx.queueEngine && ctx.notesStagingStore
            ? async () => {
                await scratchpad
                  .getSharedScratchpadSession({
                    engine: ctx.queueEngine!,
                    stagingStore: ctx.notesStagingStore!,
                    transport: scratchpad.createApiScratchpadTransport(ctx.apiClient),
                    cache: scratchpad.createCacheScratchpadOfflineCache(ctx.cacheStore),
                  })
                  .refresh({ throwOnError: true });
              }
            : undefined,
      });
      return;
    }
  }
}

export interface CreateLiveInstanceTransportPortOptions {
  readonly platform?: string;
  readonly fetchImpl?: typeof fetch;
  readonly protocolPolicy?: AppProtocolPolicy;
  readonly cancelNativeTransfersImpl?: () => Promise<unknown>;
}

/**
 * Production `InstanceTransportPort` wiring `expo/fetch`, `HostHttpScheduler`,
 * native `outpost-tus` upload/cancel adapters, `DriveTransferManager`,
 * `registerBackgroundAvailableOffline`, live Appearance sync, Drive query helpers,
 * `dev.diagnostics.test_ping`, `scratchpadSession`, 6-App warm-up runners,
 * background read-prefetch steps, visible-push warming, and inactive-tab refresh.
 */
export function createLiveInstanceTransportPort(
  options: CreateLiveInstanceTransportPortOptions = {},
): InstanceTransportPort {
  const fetchImpl = options.fetchImpl ?? resolveLiveMobileFetch(options.platform);
  const protocolPolicy = options.protocolPolicy ?? DEFAULT_APP_PROTOCOL_POLICY;

  return {
    fetchImpl,
    protocolPolicy,
    createHttpScheduler: () => createHostHttpScheduler(),
    createNativeTusTransport: () => createNativeOutpostTusTransportIfAvailable(),
    cancelNativeTransfers: async () => {
      if (options.cancelNativeTransfersImpl) {
        await options.cancelNativeTransfersImpl();
        return;
      }
      await cancelOutpostTusTransfers();
    },
    createDriveTransferManager: (managerOptions) => createDriveTransferManager(managerOptions),
    registerBackgroundAvailableOffline: (manager, offlineOptions) =>
      registerBackgroundAvailableOffline(manager as DriveTransferManager, offlineOptions),
    isAvailableOfflineSyncChange,
    invalidateDriveQueries: (queryClient) => invalidateDriveQueries(queryClient),
    drivePreferencesQueryKey: DRIVE_PREFERENCES_QUERY_KEY,
    createLiveAppearanceSync: (appearanceOptions) =>
      createLiveAppearanceSyncController(appearanceOptions),
    isDevDiagnosticsEnabled: () => isDevDiagnosticsEnabled(),
    registerDevDiagnosticsTestAction: (registry) => registerDevDiagnosticsTestAction(registry),
    loadScratchpadSession: () => loadScratchpadSessionModule(),
    createWarmupRunners: createLiveWarmupRunners,
    createBackgroundReadPrefetchSteps: createLiveBackgroundReadPrefetchSteps,
    runVisiblePushWarmPrefetch: runLiveVisiblePushWarmPrefetch,
    reconcilePillarCacheChange: reconcileLivePillarCacheChange,
    runInactiveTabPillarRefresh: runLiveInactiveTabPillarRefresh,
  };
}

export interface CreateLiveWorkspaceRuntimePortsOptions {
  readonly transport?: CreateLiveInstanceTransportPortOptions;
  readonly platform?: CreateLiveLocalPlatformPortOptions;
  readonly native?: Omit<CreateLiveOsNativePortOptions, 'platformPort'>;
}

/**
 * Composes all three boot-time production ports (`InstanceTransportPort`,
 * `LocalPlatformPort`, `OsNativePort`) sharing consistent storage/no-backup
 * routing and fetch defaults.
 */
export function createLiveWorkspaceRuntimePorts(
  options: CreateLiveWorkspaceRuntimePortsOptions = {},
): MobileWorkspaceRuntimePorts {
  const transport = createLiveInstanceTransportPort(options.transport);
  const platform = createLiveLocalPlatformPort(options.platform);
  const native = createLiveOsNativePort({
    ...options.native,
    platformPort: platform,
    fetchImpl: options.native?.fetchImpl ?? transport.fetchImpl,
  });

  return {
    transport,
    platform,
    native,
  };
}

const RUNTIME_APP_PILLARS = new Set<RuntimeAppId>([
  'calendar',
  'contacts',
  'tasks',
  'drive',
  'notes',
]);

function mapPillarToRuntimeAppId(pillar: string | null): RuntimeAppId | null {
  if (pillar === 'mail') return 'email';
  return pillar && RUNTIME_APP_PILLARS.has(pillar as RuntimeAppId)
    ? (pillar as RuntimeAppId)
    : null;
}

function defaultNavigateToApp(appId: RuntimeAppId): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { router } = require('expo-router') as { router?: { navigate?: (href: string) => void } };
    router?.navigate?.(getShellRouteDefinition(appId).href);
  } catch {
    // Ignore outside an Expo Router navigation tree (e.g. isolated unit tests).
  }
}

export interface CreateLiveUiShellPortOptions {
  readonly applyTheme: (appearance: UiShellThemeAppearance) => void;
  readonly resetTheme: () => void;
  readonly onBindTapRouter?: (tapRouter: NotificationTapRouter | null) => void;
}

/**
 * Port 4 — Production foreground-only `UiShellPort` constructed strictly by
 * `RootProviders` (never on cold headless background wakeups).
 */
export function createLiveUiShellPort(options: CreateLiveUiShellPortOptions): UiShellPort {
  return {
    applyTheme: options.applyTheme,
    resetTheme: options.resetTheme,
    navigateToApp: (appId) => defaultNavigateToApp(appId),
    getActiveApp: () => mapPillarToRuntimeAppId(getFocusedTabPillar()),
    subscribeActiveApp(listener) {
      let lastApp = mapPillarToRuntimeAppId(getFocusedTabPillar());
      return subscribeTabFocusChange(() => {
        const nextApp = mapPillarToRuntimeAppId(getFocusedTabPillar());
        if (nextApp === lastApp) return;
        lastApp = nextApp;
        listener(nextApp);
      });
    },
    openComposer: (seed) => openComposer(seed),
    openImportSheet: (request) => openImportSheet(request),
    showNotificationTapToast: (toast) => showNotificationTapToast(toast),
    showExternalIntentToast: (toast) => showToast(toast),
    clearAuthorizedImageCache: () => clearAuthorizedImageCache(),
    notifyAuthorizedImageAuthRefreshed: () => notifyAuthorizedImageAuthRefreshed(),
    resetOnWipe() {
      runDetachedUiReset({ skipAuthorizedImageCache: true });
    },
    ...(options.onBindTapRouter ? { onBindTapRouter: options.onBindTapRouter } : {}),
  };
}
