import type { OutpostApiClient, components } from '@outpost/api-client';
import type { ModePreference, PaletteId, SurfaceStyle } from '@outpost/design-tokens';
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import type { NativeAuthStoreBridge } from '../../../modules/outpost-auth-store/src';
import type { OutpostBuildProvenanceBridge } from '../../../modules/outpost-build-provenance/src';
import type { OutpostPushBridge } from '../../../modules/outpost-push/src';
import type { CapabilitySource } from '../../auth/capabilities';
import type { AppProtocolPolicy } from '../../auth/compatibility';
import type { MobileDeviceMetadata } from '../../auth/oauth';
import type { PreFirstPaintAppearanceStore } from '../../auth/wipe';
import type { FilesProviderConflictHandoffStore } from '../../files-provider/conflict-handoff-storage';
import type { FilesProviderPlatform } from '../../files-provider/controller';
import type { ImportSheetRequest } from '../../imports/import-bus';
import type { ComposerSeed } from '../../navigation/composer-bus';
import type {
  ExternalIntentLinkingSource,
  ExternalIntentToast,
} from '../../navigation/external-intent-coordinator';
import type { LocalRemindersFactory } from '../../notifications/local-reminders-seam';
import type { PushPermissionsAdapter } from '../../notifications/push-manager';
import type {
  LocalNotificationTapSource,
  NavigateToAppOptions,
  NotificationTapRouter,
  NotificationTapToast,
} from '../../notifications/tap-router';
import type { BackgroundMailSendTaskAdapter } from '../../queue/background-mail-send';
import type {
  BackgroundRefreshBudget,
  BackgroundRefreshConditions,
  PushWakeEventType,
} from '../../queue/background-refresh';
import type { PendingChangesEngine } from '../../queue/engine';
import type { PendingChangesRegistry } from '../../queue/types';
import type { WaitingReminderNotificationsAdapter } from '../../queue/waiting-reminder';
import type {
  DownloadJob,
  DurableAvailableOfflineStore,
} from '../../storage/available-offline-store';
import type { DiskFullGuard } from '../../storage/bulk-cache';
import type { CacheStore } from '../../storage/cache-db';
import type { DurableStore } from '../../storage/durable-db';
import type { DurableNotesStagingStore } from '../../storage/durable-notes-staging';
import type { OfflineNotesHydrator } from '../../storage/notes-offline-hydrator';
import type { StorageRootPaths } from '../../storage/paths';
import type {
  BinaryFileStore,
  SqliteDatabaseDriver,
  StorageFilesystem,
  TextFileStore,
} from '../../storage/types';
import type { DurableUploadJobsStore, UploadJob } from '../../storage/upload-jobs-store';
import type {
  BackgroundPrefetchFetcher,
  PrefetchMailContext,
  PrefetchMailOutcome,
  PrefetchPillarContext,
  PrefetchPillarOutcome,
} from '../../sync/background-prefetch';
import type { SyncChangeItem, SyncClock } from '../../sync/types';
import type {
  DevicePowerState,
  WarmupPillar,
  WarmupPillarRunner,
} from '../../sync/warmup-coordinator';
import type { LocalAuthenticator, ScreenPrivacyAdapter } from '../../security/app-lock';
import type { DogfoodOtaUpdatesAdapter } from '../../updates/dogfood-ota-controller';
import type { AppTooOldDetails, ForegroundLifecycleSource } from '../contracts';
import type { HostHttpScheduler } from '../http';
import type { AppPreferencesSnapshot, MobileAppStores, WorkspaceScope } from './app-stores';

/**
 * Six Outpost mobile App identifiers, structurally identical to `AppId` in
 * `navigation/apps.ts` without importing `lucide-react-native` into runtime.
 */
export type RuntimeAppId = 'email' | 'calendar' | 'contacts' | 'tasks' | 'drive' | 'notes';

/**
 * Coarse OS application state values, structurally identical to React Native's
 * `AppStateStatus` so `mobile/src/core/runtime/**` stays free of `react-native`.
 */
export type RuntimeAppStateStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';

export interface RuntimeAppStateSource {
  getCurrentState(): RuntimeAppStateStatus;
  subscribe(listener: (nextState: RuntimeAppStateStatus) => void): () => void;
}

export type RuntimeNetworkKind = 'wifi' | 'ethernet' | 'cellular' | 'unknown';

export interface NetworkStateSnapshot {
  readonly isConnected: boolean | null;
  readonly isInternetReachable: boolean | null;
  readonly kind: RuntimeNetworkKind;
}

export interface NetworkStatePort {
  getState(): Promise<NetworkStateSnapshot>;
  subscribe(listener: (state: NetworkStateSnapshot) => void): () => void;
}

export interface RuntimeDriveUploadLimits {
  readonly maxSimpleUploadBytes?: number | null;
  readonly tusChunkBytes?: number | null;
}

export type RuntimeDriveFolderSummary = components['schemas']['FolderSummary'];

export type RuntimeDriveOfflineMarkItem = Pick<
  components['schemas']['Item'],
  'id' | 'kind' | 'name' | 'path' | 'size_bytes'
>;

export type RuntimeFolderOfflineSummaryCheck =
  | {
      readonly kind: 'summary';
      readonly summary: RuntimeDriveFolderSummary;
      readonly requiresConfirmation: boolean;
    }
  | {
      readonly kind: 'capability_missing';
      readonly message: string;
    }
  | {
      readonly kind: 'size_unknown';
      readonly message: string;
    };

export interface RuntimeEnqueueDriveUploadInput {
  readonly id?: string;
  readonly idempotencyKey?: string;
  readonly sourceUri?: string;
  readonly bytes?: Uint8Array;
  readonly fileName: string;
  readonly mimeType?: string | null;
  readonly byteSize?: number;
  readonly parentId?: string | null;
  readonly interactive?: boolean;
  readonly forceCellular?: boolean;
}

export interface RuntimeDriveTransfersSnapshot {
  readonly uploads: readonly UploadJob[];
  readonly downloads: readonly DownloadJob[];
  readonly activeCount: number;
  readonly activeUploadCount: number;
  readonly activeDownloadCount: number;
  readonly attentionCount: number;
  readonly waitingWifiCount: number;
  readonly totalBytes: number;
  readonly transferredBytes: number;
  readonly batchId?: number;
}

/**
 * Structural handle matching `DriveTransferManager` (`screens/drive/drive-transfer-manager.ts`)
 * so `mobile/src/core/runtime/**` stays strictly free of `screens/` imports while remaining
 * bidirectionally assignable to `DriveTransferManager`.
 */
export interface RuntimeDriveTransferManager {
  getSnapshot(): RuntimeDriveTransfersSnapshot;
  subscribe(listener: () => void): () => void;
  refreshSnapshot(): Promise<RuntimeDriveTransfersSnapshot>;
  reconcileNativeTransfers(): Promise<void>;
  onNetworkKindChange(network: RuntimeNetworkKind): Promise<void>;
  getAllowCellularLargeTransfers(): boolean;
  setAllowCellularLargeTransfers(allow: boolean): Promise<void>;
  checkFolderOfflineSummary(
    folderId: string,
    options?: { readonly showHidden?: boolean },
  ): Promise<RuntimeFolderOfflineSummaryCheck>;
  markAvailableOffline(
    item: RuntimeDriveOfflineMarkItem,
    options?: { readonly showHidden?: boolean; readonly forceCellular?: boolean },
  ): Promise<void>;
  unmarkAvailableOffline(itemId: string): Promise<readonly string[]>;
  cleanupUnmarkedOfflineItem(
    itemId: string,
    orphanedLocalRelPaths: readonly string[],
  ): Promise<void>;
  syncFromDriveChanges(
    changes: readonly SyncChangeItem[],
    options?: { readonly showHidden?: boolean },
  ): Promise<void>;
  refreshAllOfflineMarks(options?: { readonly showHidden?: boolean }): Promise<void>;
  enqueueUpload(input: RuntimeEnqueueDriveUploadInput): Promise<UploadJob>;
  resolveUploadCollision(jobId: string, choice: 'replace' | 'keep_both'): Promise<UploadJob | null>;
  pauseUpload(jobId: string): Promise<void>;
  resumeUpload(jobId: string): Promise<void>;
  retryUpload(jobId: string): Promise<void>;
  uploadNow(jobId: string): Promise<void>;
  cancelUpload(jobId: string): Promise<void>;
  pauseDownload(jobId: string): Promise<void>;
  resumeDownload(jobId: string): Promise<void>;
  retryDownload(jobId: string): Promise<void>;
  downloadNow(jobId: string): Promise<void>;
  cancelDownload(jobId: string): Promise<void>;
  clearCompleted(): Promise<void>;
  cancelAll(): Promise<void>;
  dispose(): Promise<void>;
}

export interface RuntimeTransportTusUploadRequest {
  readonly transferId: string;
  readonly instanceUrl: string;
  readonly sourceUri: string;
  readonly fileName: string;
  readonly parentId: string | null;
  readonly byteSize: number;
  readonly chunkSizeBytes: number;
  readonly nativeChunkSizeBytes: 4194304 | 16777216;
  readonly collision: 'keep_both' | 'replace' | null;
  readonly ifMatch: string | null;
  readonly idempotencyKey: string;
  readonly tusUploadUrl: string | null;
  readonly requiresUnmeteredNetwork: boolean;
  readonly protocolRevision: number;
}

export interface RuntimeTransportDownloadRequest {
  readonly transferId: string;
  readonly instanceUrl: string;
  readonly itemId: string;
  readonly relativePath: string;
  readonly expectedBytes: number;
  readonly ifNoneMatch?: string | null;
  readonly requiresUnmeteredNetwork: boolean;
  readonly protocolRevision: number;
}

export interface RuntimeTransportTransferOutcome {
  readonly status: 'completed' | 'collision' | 'paused' | 'cancelled' | 'needs_retry' | 'failed';
  readonly itemId?: string | null;
  readonly etag?: string | null;
  readonly uploadUrl?: string | null;
  readonly fileUri?: string | null;
  readonly byteSize?: number;
  readonly notModified?: boolean;
  readonly existingName?: string | null;
  readonly errorMessage?: string | null;
}

export interface RuntimeTransportTransferSnapshot {
  readonly transferId: string;
  readonly kind: 'upload' | 'download';
  readonly state: 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  readonly ownerProcess?: 'app' | 'share-extension' | 'file-provider';
  readonly instanceUrl?: string;
  readonly fileName?: string;
  readonly parentId?: string | null;
  readonly bytesTransferred: number;
  readonly totalBytes: number;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly httpStatus?: number;
  };
  readonly result?: {
    readonly itemId?: string;
    readonly etag?: string;
    readonly uploadUrl?: string;
    readonly fileUri?: string;
  };
}

export interface RuntimeDriveTransferTransportCallbacks {
  readonly onProgress?: (bytesTransferred: number, totalBytes: number) => void;
  readonly onTusSessionUrl?: (
    uploadUrl: string | null,
    idempotencyKey?: string,
  ) => Promise<void> | void;
  readonly onTerminal?: (outcome: RuntimeTransportTransferOutcome) => Promise<void> | void;
}

export interface RuntimeGlobalTransportEventHandlers {
  readonly onProgress?: (
    transferId: string,
    kind: 'upload' | 'download',
    bytesTransferred: number,
    totalBytes: number,
  ) => void;
  readonly onStateChange?: (snapshot: RuntimeTransportTransferSnapshot) => Promise<void> | void;
}

/**
 * Structural handle for optional native `tus` transfer transport (`outpost-tus`),
 * bidirectionally assignable to `DriveTransferTransport` in `screens/drive/drive-transfer-manager.ts`.
 */
export interface RuntimeDriveTransferTransport {
  readonly isAsyncNative?: boolean;
  startTusUpload(
    request: RuntimeTransportTusUploadRequest,
    callbacks?: RuntimeDriveTransferTransportCallbacks,
  ): Promise<RuntimeTransportTransferOutcome | void>;
  startDownload(
    request: RuntimeTransportDownloadRequest,
    callbacks?: RuntimeDriveTransferTransportCallbacks,
  ): Promise<RuntimeTransportTransferOutcome | void>;
  pauseTransfer(transferId: string): Promise<boolean>;
  resumeTransfer(transferId: string): Promise<boolean>;
  cancelTransfer(
    transferId: string,
    options?: { readonly tusUploadUrl?: string | null },
  ): Promise<boolean>;
  cancelAllTransfers(): Promise<readonly string[]>;
  listTransfers?(): Promise<readonly RuntimeTransportTransferSnapshot[]>;
  setGlobalEventHandlers?(handlers: RuntimeGlobalTransportEventHandlers | null): void;
  dispose?(): void;
}

export interface CreateRuntimeDriveTransferManagerOptions {
  readonly instanceUrl: string;
  readonly apiClient: OutpostApiClient;
  readonly durableStore: DurableStore;
  readonly availableOfflineStore: DurableAvailableOfflineStore;
  readonly uploadJobsStore: DurableUploadJobsStore;
  readonly availableOfflineDir: string;
  readonly tusStagingDir: string;
  readonly filesystem: StorageFilesystem;
  readonly binaryFiles: BinaryFileStore;
  readonly getAccessToken: () => Promise<string | null | undefined> | string | null | undefined;
  readonly getCapabilities: () => CapabilitySource;
  readonly getDriveLimits: () => RuntimeDriveUploadLimits | null | undefined;
  readonly getNetworkKind: () => RuntimeNetworkKind;
  readonly allowCellularLargeTransfers: boolean;
  readonly protocolRevision: number;
  readonly fetchImpl: typeof fetch;
  readonly transport?: RuntimeDriveTransferTransport;
  readonly onDriveMutated: () => void | Promise<void>;
}

export interface RuntimeSyncedAppearanceState {
  readonly paletteId: PaletteId;
  readonly mode: ModePreference;
  readonly desktopSurface: SurfaceStyle;
  readonly etag: string | null;
}

export interface RuntimeLiveAppearanceSyncController {
  sync(trigger?: { readonly syncChange?: SyncChangeItem }): Promise<void>;
}

export interface CreateRuntimeLiveAppearanceSyncOptions {
  readonly apiClient: OutpostApiClient;
  readonly queryClient: QueryClient;
  readonly getAppearanceCacheStore: () => PreFirstPaintAppearanceStore | null;
  readonly onApply: (appearance: RuntimeSyncedAppearanceState) => void;
}

export type RuntimeScratchpadDocument = components['schemas']['ScratchpadDocument'];

export interface RuntimeScratchpadTransport {
  readonly load: (signal?: AbortSignal) => Promise<RuntimeScratchpadDocument>;
}

export interface RuntimeScratchpadOfflineCache {
  readonly read: () => Promise<RuntimeScratchpadDocument | null>;
  readonly write: (doc: RuntimeScratchpadDocument) => Promise<void>;
}

export interface RuntimeScratchpadSessionHandle {
  refresh(options?: { readonly throwOnError?: boolean }): Promise<unknown>;
}

/**
 * Structural loader shape for `notes/scratchpad-session` so runtime never imports
 * React hooks from `scratchpad-session.ts`.
 */
export interface RuntimeScratchpadSessionModule {
  createApiScratchpadTransport(apiClient: OutpostApiClient): RuntimeScratchpadTransport;
  createCacheScratchpadOfflineCache(
    cacheStore: Pick<CacheStore, 'getValue' | 'setValue'>,
  ): RuntimeScratchpadOfflineCache;
  getSharedScratchpadSession(options: {
    readonly engine: PendingChangesEngine;
    readonly stagingStore: DurableNotesStagingStore;
    readonly transport: RuntimeScratchpadTransport;
    readonly cache?: RuntimeScratchpadOfflineCache | null;
  }): RuntimeScratchpadSessionHandle;
}

export interface CreateRuntimeWarmupRunnersContext {
  readonly scope: WorkspaceScope;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly stores: MobileAppStores;
  readonly queryClient: QueryClient;
  readonly queueEngine: PendingChangesEngine;
  readonly notesStagingStore: DurableNotesStagingStore;
  readonly notesHydrator?: OfflineNotesHydrator | null;
  readonly getCapabilities: () => CapabilitySource;
  readonly getAccessToken: () => Promise<string | null | undefined> | string | null | undefined;
  readonly fetchImpl: typeof fetch;
  readonly protocolRevision: number;
  readonly getPreferences: () => Promise<AppPreferencesSnapshot>;
}

export interface CreateRuntimeBackgroundPrefetchContext {
  readonly instanceUrl: string;
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly stores: MobileAppStores;
  readonly queryClient: QueryClient;
  readonly queueEngine: PendingChangesEngine | null;
  readonly notesStagingStore: DurableNotesStagingStore | null;
  readonly notesHydrator?: OfflineNotesHydrator | null;
  readonly capabilities: CapabilitySource;
  readonly getAccessToken: () => Promise<string | null | undefined> | string | null | undefined;
  readonly fetchImpl: typeof fetch;
  readonly protocolRevision: number;
  readonly budget: BackgroundRefreshBudget;
  readonly diskFullGuard: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

export interface RuntimeBackgroundReadPrefetchBindings {
  readonly prefetchCalendar?: (ctx: PrefetchPillarContext) => Promise<PrefetchPillarOutcome | void>;
  readonly prefetchContacts?: (ctx: PrefetchPillarContext) => Promise<PrefetchPillarOutcome | void>;
  readonly prefetchTasks?: (ctx: PrefetchPillarContext) => Promise<PrefetchPillarOutcome | void>;
  readonly prefetchDrive?: (ctx: PrefetchPillarContext) => Promise<PrefetchPillarOutcome | void>;
  readonly prefetchNotes?: (ctx: PrefetchPillarContext) => Promise<PrefetchPillarOutcome | void>;
  readonly prefetchMail?: (ctx: PrefetchMailContext) => Promise<PrefetchMailOutcome | void>;
  readonly fetcherFor?: (queryKey: QueryKey) => BackgroundPrefetchFetcher | null;
}

export interface RuntimeVisiblePushWarmContext {
  readonly eventType: PushWakeEventType;
  readonly reference: string;
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly stores: MobileAppStores;
  readonly queryClient?: QueryClient;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null | undefined> | string | null | undefined;
  readonly fetchImpl?: typeof fetch;
  readonly protocolRevision?: number;
  readonly capabilities?: CapabilitySource;
  readonly timezone?: string | null;
  readonly isGrouped?: boolean;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isForeground?: () => boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  readonly runDeltaCatchUp?: () => Promise<unknown>;
  readonly reconcileHeadlessPillarDelta?: boolean;
}

export interface RuntimeVisiblePushWarmOutcome {
  readonly status:
    | 'completed'
    | 'deferred_foreground'
    | 'not_found'
    | 'unauthorized'
    | 'terminal_rejected'
    | 'signed_out'
    | 'app_too_old'
    | 'disk_full'
    | 'aborted'
    | 'failed';
}

export interface RuntimeInactiveTabRefreshContext {
  readonly pillar: WarmupPillar;
  readonly changes: readonly SyncChangeItem[];
  readonly signal: AbortSignal;
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly stores: MobileAppStores;
  readonly queryClient: QueryClient;
  readonly queueEngine: PendingChangesEngine | null;
  readonly notesStagingStore: DurableNotesStagingStore | null;
  readonly notesHydrator?: OfflineNotesHydrator | null;
  readonly capabilities: CapabilitySource;
  readonly instanceUrl: string;
  readonly getAccessToken: () => Promise<string | null | undefined> | string | null | undefined;
  readonly fetchImpl: typeof fetch;
  readonly protocolRevision: number;
}

export interface RuntimePillarCacheReconcileContext {
  readonly pillar: WarmupPillar;
  readonly change: SyncChangeItem;
  readonly cacheStore: CacheStore;
  readonly stores: MobileAppStores;
  readonly queryClient: QueryClient;
}

/**
 * Port 1 — Remote/Instance HTTP transport & injectable screen/query-bound factory slots.
 * Keeps `mobile/src/core/runtime/**` strictly free of `screens/` and `react-native`
 * until Wave 3 removes the `sync/ -> screens/` prefetch dependency inversion.
 */
export interface InstanceTransportPort {
  readonly fetchImpl: typeof fetch;
  readonly protocolPolicy?: AppProtocolPolicy;
  readonly createHttpScheduler?: () => HostHttpScheduler;
  readonly createNativeTusTransport?: () => Promise<RuntimeDriveTransferTransport | null>;
  /**
   * Cancels active native `tus` background uploads and downloads during terminal
   * wipe and startup wipe recovery strictly before storage files are removed.
   */
  readonly cancelNativeTransfers?: () => Promise<void>;
  /** Factory for `DriveTransferManager` (`screens/drive/drive-transfer-manager.ts`). */
  readonly createDriveTransferManager?: (
    options: CreateRuntimeDriveTransferManagerOptions,
  ) => RuntimeDriveTransferManager;
  /** Binds app-wide Available Offline handlers (`screens/drive/drive-offline-handlers.ts`). */
  readonly registerBackgroundAvailableOffline?: (
    manager: RuntimeDriveTransferManager,
    options: { readonly getShowHidden: () => boolean },
  ) => () => void;
  /** Predicate deciding whether a sync change affects an Available Offline file. */
  readonly isAvailableOfflineSyncChange?: (
    change: Pick<SyncChangeItem, 'pillar' | 'resource_type'>,
  ) => boolean;
  /** Invalidates Drive TanStack queries after Drive transfer mutations. */
  readonly invalidateDriveQueries?: (queryClient: QueryClient) => Promise<void> | void;
  /** Query key holding Drive preferences (`['drive', 'preferences']`). */
  readonly drivePreferencesQueryKey?: QueryKey;
  /** Factory for live Appearance sync (`screens/settings/appearance-sync.ts`). */
  readonly createLiveAppearanceSync?: (
    options: CreateRuntimeLiveAppearanceSyncOptions,
  ) => RuntimeLiveAppearanceSyncController;
  /** Gate for dev-only Pending Changes diagnostics (`screens/dev-diagnostics`). */
  readonly isDevDiagnosticsEnabled?: () => boolean;
  /** Registers `dev.diagnostics.test_ping` on the runtime's `PendingChangesRegistry`. */
  readonly registerDevDiagnosticsTestAction?: (registry: PendingChangesRegistry) => () => void;
  /** Lazy loader for `notes/scratchpad-session` without pulling React hooks into runtime. */
  readonly loadScratchpadSession?: () =>
    | Promise<RuntimeScratchpadSessionModule | null>
    | RuntimeScratchpadSessionModule
    | null;
  /** Builds 6-App warm-up runners for `WarmupCoordinator`. */
  readonly createWarmupRunners?: (
    ctx: CreateRuntimeWarmupRunnersContext,
  ) => Partial<Record<WarmupPillar, WarmupPillarRunner>>;
  /** Builds background read-prefetch pillar runners + target query fetchers. */
  readonly createBackgroundReadPrefetchSteps?: (
    ctx: CreateRuntimeBackgroundPrefetchContext,
  ) => Promise<RuntimeBackgroundReadPrefetchBindings> | RuntimeBackgroundReadPrefetchBindings;
  /** Runs visible-push item warming for `push_new_mail` background wakes. */
  readonly runVisiblePushWarmPrefetch?: (
    ctx: RuntimeVisiblePushWarmContext,
  ) => Promise<RuntimeVisiblePushWarmOutcome>;
  /**
   * Reconciles local offline bulk-cache rows/tombstones on every live delta/SSE
   * change (even when the App is active or quiet refresh is deferred). Returning
   * `false` skips scheduling a follow-up inactive-tab quiet refresh.
   */
  readonly reconcilePillarCacheChange?: (
    ctx: RuntimePillarCacheReconcileContext,
  ) => Promise<boolean | void> | boolean | void;
  /** Runs targeted inactive-tab pillar refresh on live delta/SSE invalidations. */
  readonly runInactiveTabPillarRefresh?: (ctx: RuntimeInactiveTabRefreshContext) => Promise<void>;
}

/**
 * Port 2 — Local-substitutable platform services (Expo/RN on device vs Node/in-memory in Jest).
 */
export interface LocalPlatformPort {
  /** Platform tag (`'ios' | 'android' | 'web' | string`) used for path resolution without RN imports. */
  readonly platform: string;
  readonly sqliteDriver: SqliteDatabaseDriver;
  readonly filesystem: StorageFilesystem;
  readonly textFileStore: TextFileStore;
  readonly binaryFileStore: BinaryFileStore;
  readonly resolveStorageRoots: () => Promise<StorageRootPaths> | StorageRootPaths;
  readonly clock: SyncClock;
  readonly network: NetworkStatePort;
  readonly readPowerState: () => Promise<DevicePowerState>;
  /** Optional combined background conditions reader (defaults to combining `network` + `readPowerState`). */
  readonly readBackgroundConditions?: () => Promise<BackgroundRefreshConditions>;
  /**
   * Fallback UI-singleton reset executed on terminal wipe when no `UiShellPort`
   * is currently attached (for example during detached or cold-launch wipe recovery).
   */
  readonly runDetachedUiReset?: () => void;
}

export interface FilesProviderSetEnabledOptions {
  /**
   * `'reconcile'` for startup settings reconciliation (may skip native disable
   * cleanup when the OS provider is already disabled) vs `'user'` for explicit
   * toggles and retries (always runs full cleanup even if already disabled).
   */
  readonly reason?: 'reconcile' | 'user';
}

/**
 * Unified Files app provider port hiding iOS File Provider vs Android `DocumentsProvider`
 * behind three uniform operations plus conflict handoff store resolution.
 */
export interface FilesProviderPort {
  readonly platform: FilesProviderPlatform;
  readonly supported: boolean;
  setEnabled(enabled: boolean, options?: FilesProviderSetEnabledOptions): Promise<void>;
  notifyDriveChanges(changes?: readonly SyncChangeItem[]): Promise<boolean>;
  teardown(): Promise<void>;
  resolveConflictHandoffStore?(
    roots: StorageRootPaths,
  ): Promise<FilesProviderConflictHandoffStore | null> | FilesProviderConflictHandoffStore | null;
}

/**
 * Dogfood OTA adapter bundle injected via `OsNativePort`.
 * Stays strictly inert in `__DEV__` and public builds.
 */
export interface DogfoodOtaPort {
  readonly isDev?: boolean;
  readonly compileTimeEnabled?: boolean;
  readonly updates?: DogfoodOtaUpdatesAdapter;
  readonly buildProvenance?: OutpostBuildProvenanceBridge;
  readonly resumeCooldownMs?: number;
}

/**
 * Port 3 — True external / OS-native services.
 */
export interface OsNativePort {
  readonly authBridge: NativeAuthStoreBridge;
  /** Returns `false` when native `outpost-auth-store` is unlinked (defaults to `true`). */
  readonly isAuthBridgeAvailable?: () => boolean;
  readonly pushBridge: OutpostPushBridge;
  readonly pushRelayUrl?: string | null;
  readonly pushPermissions?: PushPermissionsAdapter;
  readonly getPushAppId?: () => string;
  readonly getTimeZone?: () => string;
  readonly backgroundTaskAdapter: BackgroundMailSendTaskAdapter;
  readonly notificationsAdapter: WaitingReminderNotificationsAdapter;
  readonly localNotificationTapSource?: LocalNotificationTapSource;
  readonly localRemindersFactory?: LocalRemindersFactory | null;
  readonly subscribeLocalRemindersFactory?: (
    listener: (factory: LocalRemindersFactory | null) => void,
  ) => () => void;
  readonly foregroundLifecycle: ForegroundLifecycleSource;
  /** Fine-grained `AppState` source for App Lock background grace & inactive privacy shield. */
  readonly appStateSource?: RuntimeAppStateSource;
  readonly linkingSource?: ExternalIntentLinkingSource;
  readonly localAuthenticator?: LocalAuthenticator;
  readonly screenPrivacy?: ScreenPrivacyAdapter;
  readonly dogfoodOta?: DogfoodOtaPort;
  readonly filesProvider: FilesProviderPort;
  readonly getDeviceMetadata?: () => MobileDeviceMetadata;
  /** Optional native durable intake directory wipe hook (e.g. Android `noBackupFilesDir/outpost-intake`). */
  readonly clearNativeDurableIntake?: () => Promise<void>;
  /** Optional native Share hand-off directory wipe hook (`<AppGroup>/outpost-handoff` / `noBackupFilesDir/outpost-handoff`). */
  readonly clearNativeShareHandoff?: () => Promise<void>;
}

export interface UiShellThemeAppearance {
  readonly paletteId: PaletteId;
  readonly mode: ModePreference;
  readonly desktopSurface?: SurfaceStyle;
  readonly syncWithAccount?: boolean;
}

/**
 * Port 4 — Foreground-only UI shell port passed strictly to `attachForeground(uiShell)`.
 * Never constructed or required during cold headless background wakeups.
 */
export interface UiShellPort {
  applyTheme(appearance: UiShellThemeAppearance): void;
  resetTheme(): void;
  navigateToApp(app: RuntimeAppId, options?: NavigateToAppOptions): void;
  getActiveApp(): RuntimeAppId | null;
  subscribeActiveApp(listener: (app: RuntimeAppId | null) => void): () => void;
  openComposer(seed?: ComposerSeed): void;
  openImportSheet(request: ImportSheetRequest): void;
  showNotificationTapToast(toast: NotificationTapToast): void;
  showExternalIntentToast(toast: ExternalIntentToast): void;
  clearAuthorizedImageCache(): void;
  notifyAuthorizedImageAuthRefreshed(): void;
  /**
   * Resets all in-memory UI singletons on terminal wipe (toasts, mail preferences,
   * settings section request, overlay details, pending open-in-app targets, draft
   * image preview cache, composer bus, import bus, session-dismissed unsubscribes,
   * and Drive picker memory). Theme reset runs separately via `resetTheme()` right
   * before `resetOnWipe()`, and `AuthorizedImage` cache clears via runtime internals.
   */
  resetOnWipe(): void;
  /**
   * Internal foreground binding allowing `RootProviders` to wire `<ForegroundPushBannerHost>`
   * to the runtime's private `NotificationTapRouter` without leaking `tapRouter` on the
   * public snapshot surface.
   */
  onBindTapRouter?(tapRouter: NotificationTapRouter | null): void;
}

/**
 * Boot-time ports bundle passed into `createMobileWorkspaceRuntime(ports, options)`.
 * `UiShellPort` is intentionally excluded here and attached separately via `attachForeground`.
 */
export interface MobileWorkspaceRuntimePorts {
  readonly transport: InstanceTransportPort;
  readonly platform: LocalPlatformPort;
  readonly native: OsNativePort;
}
