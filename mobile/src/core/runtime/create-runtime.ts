import { createOutpostClient, type OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';

import { mergeCapabilities } from '../../auth/capabilities';
import {
  DEFAULT_APP_PROTOCOL_POLICY,
  applyProtocolCompatibilityToStore,
  evaluateProtocolCompatibility,
} from '../../auth/compatibility';
import {
  createAuthSignOutController,
  createManagedTerminalWipeCallback,
  executeTerminalWipe,
  type AuthSignOutController,
  type WipeInProgressMarkerStore,
} from '../../auth/signout';
import { createAuthStore, type OutpostAuthStore } from '../../auth/store';
import {
  createFileWipeInProgressMarkerStore,
  createPreFirstPaintAppearanceStore,
  createSessionMetadataStore,
  createUserPhotoCacheStore,
  hasLeftoverLocalData,
  runStartupWipeRecovery,
  type PreFirstPaintAppearanceStore,
  type SessionMetadataStore,
  type UserPhotoCacheStore,
} from '../../auth/wipe';
import type {
  FilesProviderController,
  FilesProviderSnapshot,
  SetFilesProviderEnabledResult,
} from '../../files-provider/controller';
import { createOsImportExternalIntentHandler } from '../../imports/external-import-handler';
import { createDurableIntakeStore, type DurableIntakeStore } from '../../imports/intake-storage';
import {
  createExternalIntentCoordinator,
  type ExternalIntentAuthState,
  type ExternalIntentCoordinator,
} from '../../navigation/external-intent-coordinator';
import { OUTPOST_LINK_SCHEMES } from '../../navigation/link-router';
import {
  createNotificationTapRouter,
  type NotificationAuthStatus,
  type NotificationTapRouter,
} from '../../notifications/tap-router';
import { BACKGROUND_TASK_RESULT } from '../../queue/background-mail-send';
import { createPendingChangesRegistry } from '../../queue/registry';
import type { MeCapabilities } from '../../settings/me-capabilities';
import {
  createDriveFolderSnapshotPublisher,
  type DriveFolderSnapshotPublisher,
} from '../../share-handoff/drive-folder-snapshot';
import {
  createShareHandoffIngestor,
  type ShareHandoffIngestor,
} from '../../share-handoff/ingestion';
import { resolveShareHandoffRootDir } from '../../share-handoff/schema';
import { createShareHandoffStore } from '../../share-handoff/storage';
import { createAppLockController, type AppLockController } from '../../security/app-lock';
import {
  DEVICE_SETTING_KEYS,
  createDeviceSettingsStore,
} from '../../storage/device-settings-store';
import type { DurableStore } from '../../storage/durable-db';
import { resolveStorageNamespaceRoots, type StorageRootPaths } from '../../storage/paths';
import type { QueryCachePersistenceHandle } from '../../storage/query-persistence';
import type { MobileStorage } from '../../storage/storage';
import type { DurableUploadJobsStore } from '../../storage/upload-jobs-store';
import { refetchInvalidatedQueriesForPillar, setTabFocused } from '../../sync/invalidation';
import {
  createInstanceHealthProbe,
  createInstanceReachabilityTracker,
  type InstanceHealthProbe,
  type InstanceReachabilityTracker,
} from '../../sync/reachability';
import type { SyncChangeItem, SyncClock, SyncTimerHandle } from '../../sync/types';
import type { WarmupPillar } from '../../sync/warmup-coordinator';
import { createDogfoodOtaController } from '../../updates/dogfood-ota-controller';
import {
  clearAuthorizedImageCache,
  notifyAuthorizedImageAuthRefreshed,
} from '../authorized-image-cache';
import type {
  AuthSessionState,
  ForegroundAppState,
  ForegroundLifecycleSource,
  InstanceReachabilityState,
  TerminalWipeEvent,
} from '../contracts';
import { MOBILE_PROTOCOL_HEADER, createHostHttpScheduler, type HostHttpScheduler } from '../http';
import {
  createDefaultMobileAppStores,
  type CreateAppStoresFn,
  type SessionTeardownCallback,
  type WorkspaceScope,
} from './app-stores';
import { runColdHeadlessBackgroundWake } from './background-wake';
import {
  COLD_LAUNCH_HYDRATION_TIMEOUT_MS,
  DEFAULT_API_REQUEST_TIMEOUT_MS,
  createForegroundLifecycleBridge,
  createMobileQueryClient,
  createRuntimeApiFetch,
  formatStartupStorageError,
  type ForegroundLifecycleBridge,
} from './helpers';
import type {
  FilesProviderPort,
  MobileWorkspaceRuntimePorts,
  RuntimeAppId,
  RuntimeDriveUploadLimits,
  RuntimeLiveAppearanceSyncController,
  RuntimeNetworkKind,
  UiShellPort,
  UiShellThemeAppearance,
} from './ports';
import {
  createDefaultSessionStarter,
  createStartupStorageErrorsStore,
  type StartupStorageErrorsStore,
} from './session-lifecycle';
import { mapAppIdToWarmupPillar } from './session-warmup-and-services';
import { createSqliteWriterArbiter, type SqliteWriterArbiter } from './sqlite-writer-arbiter';
import type {
  ActiveWorkspace,
  BackgroundWakeRequest,
  BackgroundWakeResult,
  CreateMobileWorkspaceRuntimeOptions,
  MobileUserProfile,
  MobileWorkspaceRuntime,
  PartialWorkspaceScope,
  SignedInSession,
  StartupStorageError,
  StartupStorageErrorStage,
  WorkspacePhase,
  WorkspaceRuntimeSnapshot,
} from './types';
import { registerRuntimeTerminalWipe } from './terminal-wipe';
import { createTerminalWipeCoordinator } from './wipe-coordinator';

const MAX_STARTUP_STORAGE_ERRORS = 10;
const DEFAULT_PROFILE_RETRY_INITIAL_DELAY_MS = 2_000;
const MAX_PROFILE_RETRY_DELAY_MS = 15_000;
const MAX_CACHED_PROFILE_PHOTO_BYTES = 5 * 1024 * 1024;
const FILES_PROVIDER_TEARDOWN_SETTLE_TIMEOUT_MS = 2_000;
const ME_CAPABILITIES_QUERY_KEY = ['me', 'capabilities'] as const;
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_CHARS[(triple >> 18) & 63];
    out += BASE64_CHARS[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? BASE64_CHARS[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? BASE64_CHARS[triple & 63] : '=';
  }
  return out;
}

function makeWorkspaceScopeKey(scope: WorkspaceScope): string {
  return `${scope.instanceUrl}\0${scope.familyId}\0${scope.userId}`;
}

function makeSignedInKey(instanceUrl: string, familyId: string): string {
  return `${instanceUrl}\0${familyId}`;
}

function sanitizeDelayMs(raw: number | undefined, fallback: number, min = 0): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(min, Math.floor(raw));
}

function isRuntimeFilesProviderDriveChange(
  change: Pick<SyncChangeItem, 'pillar' | 'resource_type'>,
): boolean {
  const pillar = change.pillar.trim().toLowerCase();
  if (pillar === 'drive') {
    return true;
  }
  if (pillar !== 'notes') {
    return false;
  }
  const resourceType = change.resource_type.trim().toLowerCase();
  return resourceType !== 'scratchpad' && resourceType !== 'note_pin';
}

function formatControllerError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message.trim()
    : fallback;
}

/**
 * Pure, React-Native-free `FilesProviderController` backed by `OsNativePort.filesProvider`.
 */
function createPortFilesProviderController(
  port: FilesProviderPort,
  clock: Pick<SyncClock, 'setTimeout' | 'clearTimeout'>,
  teardownSettleTimeoutMs = FILES_PROVIDER_TEARDOWN_SETTLE_TIMEOUT_MS,
): FilesProviderController {
  let state: FilesProviderSnapshot = {
    platform: port.platform,
    supported: port.supported,
    hydrated: false,
    enabled: false,
    updating: false,
    lastError: null,
  };
  const listeners = new Set<() => void>();
  let generation = 0;
  const inFlightNativeOps = new Set<Promise<void>>();
  let pendingBatch: {
    hasExplicitTrigger: boolean;
    changes: SyncChangeItem[];
    promise: Promise<boolean>;
  } | null = null;

  function trackNativeOp<T>(op: Promise<T>): Promise<T> {
    const settled = op.then(
      () => undefined,
      () => undefined,
    );
    inFlightNativeOps.add(settled);
    void settled.finally(() => {
      inFlightNativeOps.delete(settled);
    });
    return op;
  }

  function emit(): void {
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener();
      }
    }
  }

  function setState(patch: Partial<FilesProviderSnapshot>): FilesProviderSnapshot {
    state = { ...state, ...patch };
    emit();
    return state;
  }

  return {
    getSnapshot: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    isEnabled: () => state.enabled,

    async hydrateFromSettings(settingsStore): Promise<FilesProviderSnapshot> {
      const opGen = generation;
      let savedEnabled = false;
      if (settingsStore) {
        try {
          savedEnabled = await settingsStore.getBoolean(DEVICE_SETTING_KEYS.driveInFilesApp, false);
        } catch {
          savedEnabled = false;
        }
      }
      if (opGen !== generation) {
        return state;
      }

      if (!port.supported) {
        return setState({
          hydrated: true,
          enabled: false,
          updating: false,
          lastError: null,
        });
      }

      try {
        await trackNativeOp(port.setEnabled(savedEnabled, { reason: 'reconcile' }));
        if (opGen !== generation) {
          return state;
        }
        return setState({
          hydrated: true,
          enabled: savedEnabled,
          updating: false,
          lastError: null,
        });
      } catch (error) {
        if (opGen !== generation) {
          return state;
        }
        return setState({
          hydrated: true,
          enabled: savedEnabled,
          updating: false,
          lastError: formatControllerError(
            error,
            'Could not sync Drive with the Files app on this device.',
          ),
        });
      }
    },

    async setEnabled(nextEnabled, settingsStore): Promise<SetFilesProviderEnabledResult> {
      if (!port.supported) {
        const message = 'Files app integration is not available on this device.';
        setState({ lastError: message, hydrated: true, updating: false });
        return { ok: false, error: message };
      }

      const opGen = generation;
      const previousEnabled = state.enabled;
      setState({ updating: true, lastError: null });

      try {
        await trackNativeOp(port.setEnabled(nextEnabled, { reason: 'user' }));
      } catch (error) {
        if (opGen !== generation) {
          return { ok: false, error: 'Files app integration was reset.' };
        }
        const message = formatControllerError(
          error,
          nextEnabled
            ? 'Could not enable Drive in the Files app.'
            : 'Could not disable Drive in the Files app.',
        );
        setState({
          enabled: previousEnabled,
          hydrated: true,
          updating: false,
          lastError: message,
        });
        return { ok: false, error: message };
      }

      if (opGen !== generation) {
        return { ok: false, error: 'Files app integration was reset.' };
      }

      if (settingsStore) {
        try {
          await settingsStore.setBoolean(DEVICE_SETTING_KEYS.driveInFilesApp, nextEnabled);
        } catch (error) {
          if (opGen !== generation) {
            return { ok: false, error: 'Files app integration was reset.' };
          }
          await trackNativeOp(port.setEnabled(previousEnabled, { reason: 'user' })).catch(
            () => undefined,
          );
          if (opGen !== generation) {
            return { ok: false, error: 'Files app integration was reset.' };
          }
          const message = formatControllerError(error, 'Could not save this setting.');
          setState({
            enabled: previousEnabled,
            hydrated: true,
            updating: false,
            lastError: message,
          });
          return { ok: false, error: message };
        }
      }

      if (opGen !== generation) {
        return { ok: false, error: 'Files app integration was reset.' };
      }

      setState({
        enabled: nextEnabled,
        hydrated: true,
        updating: false,
        lastError: null,
      });
      return { ok: true };
    },

    async notifyDriveChanges(changes): Promise<boolean> {
      if (!state.enabled || !port.supported) {
        return false;
      }

      let matching: SyncChangeItem[] = [];
      if (changes !== undefined) {
        matching = changes.filter(isRuntimeFilesProviderDriveChange);
        if (matching.length === 0) {
          return false;
        }
      }

      if (!pendingBatch) {
        const batchGen = generation;
        const batchChanges = [...matching];
        const batch: {
          hasExplicitTrigger: boolean;
          changes: SyncChangeItem[];
          promise: Promise<boolean>;
        } = {
          hasExplicitTrigger: changes === undefined,
          changes: batchChanges,
          promise: Promise.resolve(false),
        };
        batch.promise = Promise.resolve().then(async () => {
          if (pendingBatch === batch) {
            pendingBatch = null;
          }
          if (batchGen !== generation || !state.enabled || !port.supported) {
            return false;
          }
          try {
            const payload = batch.hasExplicitTrigger
              ? undefined
              : batch.changes.length > 0
                ? batch.changes
                : undefined;
            return await trackNativeOp(port.notifyDriveChanges(payload));
          } catch {
            return false;
          }
        });
        pendingBatch = batch;
      } else {
        if (changes === undefined) {
          pendingBatch.hasExplicitTrigger = true;
        } else {
          pendingBatch.changes.push(...matching);
        }
      }

      return pendingBatch.promise;
    },

    async teardown(): Promise<void> {
      generation += 1;
      pendingBatch = null;
      setState({
        enabled: false,
        hydrated: false,
        updating: false,
        lastError: null,
      });
      if (inFlightNativeOps.size > 0) {
        const pendingOps = Promise.all([...inFlightNativeOps]);
        let timeoutHandle: SyncTimerHandle | null = null;
        try {
          await Promise.race([
            pendingOps,
            new Promise<void>((resolve) => {
              timeoutHandle = clock.setTimeout(() => {
                timeoutHandle = null;
                resolve();
              }, teardownSettleTimeoutMs);
            }),
          ]);
        } finally {
          if (timeoutHandle !== null) {
            clock.clearTimeout(timeoutHandle);
          }
        }
      }
      await port.teardown();
    },
  };
}

function projectSignedInSession(phase: WorkspacePhase): SignedInSession | null {
  switch (phase.kind) {
    case 'signed_in_hydrating':
    case 'storage_error':
    case 'ready':
      return phase.session;
    default:
      return null;
  }
}

function projectActiveWorkspace(phase: WorkspacePhase): ActiveWorkspace | null {
  return phase.kind === 'ready' ? phase.workspace : null;
}

/**
 * Context passed into the runtime's session-starter seam when a signed-in
 * `(Instance, User)` scope is ready to open storage and start engines.
 *
 * Extensible seam shared by:
 * - `#1647` deterministic boot/splash/phase-transition tests
 * - `#1648` ordered terminal wipe teardown integration
 * - `#1649` real `(Instance, User)` SQLite, `createAppStores`, and engine startup
 * - `#1650` late-attaching `pushManager` / `localReminders` / `WarmupCoordinator`
 * - `#1651` `SqliteWriterArbiter` live-session registration
 */
export interface RuntimeSessionStartContext {
  readonly scope: WorkspaceScope;
  readonly session: SignedInSession;
  readonly backgroundApiClient: OutpostApiClient;
  readonly ports: MobileWorkspaceRuntimePorts;
  readonly roots: StorageRootPaths;
  readonly queryClient: QueryClient;
  readonly authStore: OutpostAuthStore;
  readonly signOutController: AuthSignOutController;
  readonly reachability: InstanceReachabilityTracker;
  readonly httpScheduler: HostHttpScheduler;
  readonly healthProbe: InstanceHealthProbe;
  readonly arbiter: SqliteWriterArbiter;
  readonly foregroundBridge: ForegroundLifecycleBridge;
  readonly protocolRevision: number;
  readonly createAppStores: CreateAppStoresFn;
  readonly onDiskFull?: (error: unknown) => void;
  readonly appLock: AppLockController;
  readonly filesProvider: FilesProviderController;
  readonly getCapabilities: () => readonly string[];
  readonly getMeCapabilities?: () => MeCapabilities | null;
  readonly getCapabilitiesLoaded: () => boolean;
  readonly getDriveLimits: () => RuntimeDriveUploadLimits | null;
  readonly getNetworkKind: () => RuntimeNetworkKind;
  readonly getActiveApp?: () => RuntimeAppId | null;
  readonly hydrateDeviceSettingsControllers: (durableStore: DurableStore) => Promise<void>;
  readonly onClearAuthorizedImageCache: () => void;
  readonly setActiveStorage: (storage: MobileStorage | null) => void;
  readonly setQueryPersistence: (handle: QueryCachePersistenceHandle | null) => void;
  readonly drainSessionTeardowns: () => Promise<void>;
  readonly isWipePending: () => boolean;
  readonly onDriveOrNotesSyncChange?: (change: SyncChangeItem) => void;
  readonly onPreferencesSyncChange?: (change: SyncChangeItem) => void;
  readonly signal: AbortSignal;
  readonly setStage: (
    stage: Extract<StartupStorageErrorStage, 'open_storage' | 'session_start'>,
  ) => void;
  /**
   * Signals that cold-launch local storage open + compact snapshot hydration
   * finished before full engine startup completes, releasing the splash screen
   * into `signed_in_hydrating` if still holding `booting`.
   */
  readonly onHydrated: () => void;
  /**
   * Patches late-attaching handles (`waitingMailReminder`, `pushManager`,
   * `localReminders`) on the active `ActiveWorkspace` after `ready` is published.
   */
  readonly updateWorkspace: (patch: Partial<ActiveWorkspace>) => void;
  /**
   * Registers a teardown callback drained strictly before `storage.close()` and
   * terminal wipe file deletion (`#1506` / `#1648` / `#1649`).
   */
  readonly registerSessionTeardown: (fn: SessionTeardownCallback) => () => void;
  /** Routes registered OS background tasks back into the runtime's wake arbiter. */
  readonly runBackgroundWake?: (request: BackgroundWakeRequest) => Promise<BackgroundWakeResult>;
}

export interface StartedRuntimeSession {
  readonly workspace: ActiveWorkspace;
  readonly dispose: (options?: { readonly isWipe?: boolean }) => Promise<void>;
  /**
   * When `true`, `dispose()` itself invokes `ctx.drainSessionTeardowns()` strictly
   * after stopping live engines and strictly before `storage.close()`.
   */
  readonly drainsSessionTeardowns?: boolean;
  readonly startPostReadyServices?: () => void;
  readonly onActiveAppChange?: (app: RuntimeAppId | null) => void;
  readonly cancelActiveReminders?: () => Promise<void>;
  readonly getUploadJobsStore?: () => DurableUploadJobsStore | null;
  readonly onCapabilitiesUpdated?: (capabilities: readonly string[]) => void;
  readonly onNetworkKindChange?: (kind: RuntimeNetworkKind) => void;
  readonly onNetworkPathRefresh?: () => void;
}

export type RuntimeSessionStarter = (
  ctx: RuntimeSessionStartContext,
) => Promise<StartedRuntimeSession>;

/**
 * Internal composition hooks kept off the public `CreateMobileWorkspaceRuntimeOptions`
 * contract so production options remain strictly free of test-only switches.
 */
export interface CreateMobileWorkspaceRuntimeInternals {
  readonly sessionStarter?: RuntimeSessionStarter;
}

interface SignedInTransportBundle {
  readonly key: string;
  readonly generation: number;
  readonly instanceUrl: string;
  readonly familyId: string;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly apiFetch: typeof fetch;
  readonly healthProbe: InstanceHealthProbe;
  readonly appearanceAbortController: AbortController;
  readonly liveAppearanceSync: RuntimeLiveAppearanceSyncController | null;
  readonly refreshAccessTokenOn401: (staleAccessToken?: string | null) => Promise<string | null>;
}

interface ActiveSessionRun {
  readonly scopeKey: string;
  readonly scope: WorkspaceScope;
  readonly abortController: AbortController;
  stage: Extract<StartupStorageErrorStage, 'open_storage' | 'session_start'>;
  isWipe: boolean;
  readonly teardownCallbacks: Set<SessionTeardownCallback>;
  teardownsDrained: boolean;
  startedSession: StartedRuntimeSession | null;
  workspace: ActiveWorkspace | null;
  deviceSettingsHydrated: boolean;
  startPromise: Promise<void> | null;
  disposePromise: Promise<void> | null;
}

/**
 * Creates a framework-free Mobile Workspace Runtime instance owning boot,
 * startup wipe recovery, splash cap, profile retry, `SignedInSession`,
 * `locked_credentials`, `426 app_too_old`, signed-in session storage & engines,
 * and the foreground `QueryClient`.
 */
export function createMobileWorkspaceRuntime(
  ports: MobileWorkspaceRuntimePorts,
  options: CreateMobileWorkspaceRuntimeOptions = {},
  internals: CreateMobileWorkspaceRuntimeInternals = {},
): MobileWorkspaceRuntime {
  const { transport, platform, native } = ports;
  const { clock } = platform;
  const protocolPolicy = transport.protocolPolicy ?? DEFAULT_APP_PROTOCOL_POLICY;
  const protocolRevision = protocolPolicy.protocolRevision;
  const coldLaunchHydrationTimeoutMs = sanitizeDelayMs(
    options.coldLaunchHydrationTimeoutMs,
    COLD_LAUNCH_HYDRATION_TIMEOUT_MS,
    0,
  );
  const profileRetryInitialDelayMs = sanitizeDelayMs(
    options.profileRetryInitialDelayMs,
    DEFAULT_PROFILE_RETRY_INITIAL_DELAY_MS,
    10,
  );
  const createAppStores: CreateAppStoresFn =
    options.createAppStores ?? createDefaultMobileAppStores;
  const sessionStarter: RuntimeSessionStarter =
    internals.sessionStarter ?? createDefaultSessionStarter();

  const queryClient = options.queryClient ?? createMobileQueryClient();
  const httpScheduler = transport.createHttpScheduler?.() ?? createHostHttpScheduler();
  const reachabilityTracker = createInstanceReachabilityTracker({ clock });
  const wipeCoordinator = createTerminalWipeCoordinator();
  const queueRegistry = createPendingChangesRegistry();
  let unregisterDevDiagnostics: (() => void) | null = null;
  if (transport.isDevDiagnosticsEnabled?.()) {
    unregisterDevDiagnostics = transport.registerDevDiagnosticsTestAction?.(queueRegistry) ?? null;
  }

  let authStore: OutpostAuthStore | null = null;
  let signOutController: AuthSignOutController | null = null;
  let roots: StorageRootPaths | null = null;
  let markerStore: WipeInProgressMarkerStore | null = null;
  let appearanceStore: PreFirstPaintAppearanceStore | null = null;
  let sessionMetaStore: SessionMetadataStore | null = null;
  let userPhotoCacheStore: UserPhotoCacheStore | null = null;
  let startupStorageErrorsStore: StartupStorageErrorsStore | null = null;
  let pendingStartupErrorsPersist: Promise<void> | null = null;
  let intakeStore: DurableIntakeStore | null = null;
  let driveFolderSnapshotPublisher: DriveFolderSnapshotPublisher | null = null;
  let activeStorageRef: MobileStorage | null = null;
  let activeQueryPersistenceRef: QueryCachePersistenceHandle | null = null;

  const foregroundBridge = createForegroundLifecycleBridge(native.foregroundLifecycle, () => {
    authStore?.clearAccessTokenCache();
  });
  const arbiter = createSqliteWriterArbiter({
    initialForeground: foregroundBridge.getSnapshot() === 'foreground',
  });

  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  const runtimeDisposeAbortController = new AbortController();
  let signOutPromise: Promise<void> | null = null;
  let bootStarted = false;
  let bootPromise: Promise<void> | null = null;
  let bootCompleted = false;
  let deferAuthReactions = false;
  let phase: WorkspacePhase = { kind: 'booting' };
  let authState: AuthSessionState = { status: 'loading' };
  let reachability: InstanceReachabilityState = reachabilityTracker.getState();
  let foregroundState: ForegroundAppState = foregroundBridge.getSnapshot();
  let startupStorageErrors: readonly StartupStorageError[] = [];
  let startupStorageAttemptCount = 0;
  let retryingStartupStorage = false;
  let userProfile: MobileUserProfile | null = null;
  let cachedCapabilities: readonly string[] = [];
  let cachedMeCapabilities: MeCapabilities | null = null;
  let capabilitiesLoaded = false;
  let driveLimits: RuntimeDriveUploadLimits | null = null;
  let networkKind: RuntimeNetworkKind = 'unknown';

  let uiShell: UiShellPort | null = null;
  let uiShellAttachToken = 0;
  let wipeGeneration = 0;
  let unsubscribeActiveApp: (() => void) | null = null;
  let mirroredFocusedPillar: WarmupPillar | null = null;
  let pendingPreFirstPaintAppearance: UiShellThemeAppearance | null = null;
  let shareHandoffIngestor: ShareHandoffIngestor | null = null;

  let transportBundle: SignedInTransportBundle | null = null;
  let transportBundleGeneration = 0;
  let currentSignedInSession: SignedInSession | null = null;
  let activeSessionRun: ActiveSessionRun | null = null;
  const inFlightSessionTeardowns = new Set<Promise<void>>();

  let coldLaunchTimer: SyncTimerHandle | null = null;

  let profileRetrySessionKey: string | null = null;
  let profileRetryTimer: SyncTimerHandle | null = null;
  let profileRetryNextDelayMs = profileRetryInitialDelayMs;
  let profileRetryToken = 0;

  let credentialUnlockPromise: Promise<void> | null = null;
  let pendingHeadlessWipeRecoveryPromise: Promise<boolean> | null = null;
  const activePhotoControllers = new Set<AbortController>();
  const listeners = new Set<() => void>();

  let unsubscribeAuth: (() => void) | null = null;
  let unregisterWipe: (() => void) | null = null;
  let unsubscribeNetwork: (() => void) | null = null;
  let unsubscribeAppState: (() => void) | null = null;

  let tapRouter: NotificationTapRouter | null = null;
  let externalIntentCoordinator: ExternalIntentCoordinator | null = null;
  let unregisterImportExternalHandler: (() => void) | null = null;
  let unregisterShareExternalHandler: (() => void) | null = null;

  function clearPendingRoutes(): void {
    externalIntentCoordinator?.clearPendingIntent();
    tapRouter?.clearPendingTap();
  }

  function flushDeferredRoutesAndHandoffs(): void {
    if (disposed || !bootCompleted) {
      return;
    }
    if (phase.kind === 'ready' && !isAppLockBlocking()) {
      if (uiShell !== null) {
        void externalIntentCoordinator?.flushPendingIntent().catch(() => undefined);
        void tapRouter?.flushPendingTap().catch(() => undefined);
        shareHandoffIngestor?.scheduleIngest();
      }
      return;
    }
    if (phase.kind === 'signed_out') {
      tapRouter?.clearPendingTap();
      void externalIntentCoordinator?.flushPendingIntent().catch(() => undefined);
    }
  }

  const appLock = createAppLockController({
    ...(native.localAuthenticator ? { authenticator: native.localAuthenticator } : {}),
    ...(native.screenPrivacy ? { screenPrivacy: native.screenPrivacy } : {}),
    sharedMetadataMirror: {
      readEnabled: async () => (await authStore?.getSharedAppLock?.())?.appLockEnabled ?? false,
      writeEnabled: async (enabled) => {
        await authStore?.setSharedAppLock?.({
          appLockEnabled: enabled,
          updatedAt: clock.nowIso(),
        });
      },
    },
    isSignedIn: () => authStore?.getState().status === 'signed_in',
    onUnlocked: () => {
      flushDeferredRoutesAndHandoffs();
    },
    onCancelPendingRoutes: () => {
      clearPendingRoutes();
    },
    now: () => clock.now(),
  });

  function isAppLockBlocking(): boolean {
    if (appLock.isLocked()) {
      return true;
    }
    const snap = appLock.getSnapshot();
    return snap.enabled && snap.shieldVisible && authStore?.getState().status === 'signed_in';
  }

  let prevAppLockSnapshot = appLock.getSnapshot();
  const unsubscribeAppLock = appLock.subscribe(() => {
    const nextSnap = appLock.getSnapshot();
    const shieldClearedWhileUnlocked =
      prevAppLockSnapshot.enabled &&
      !prevAppLockSnapshot.locked &&
      prevAppLockSnapshot.shieldVisible &&
      nextSnap.enabled &&
      !nextSnap.locked &&
      !nextSnap.shieldVisible;
    prevAppLockSnapshot = nextSnap;
    if (shieldClearedWhileUnlocked) {
      flushDeferredRoutesAndHandoffs();
    }
  });

  function getRouteAuthStatus(): NotificationAuthStatus {
    if (!bootCompleted) {
      return 'loading';
    }
    switch (phase.kind) {
      case 'booting':
      case 'locked_credentials':
        return 'loading';
      case 'signed_out':
        return 'signed_out';
      case 'app_too_old':
        return 'app_too_old';
      case 'signed_in_hydrating':
      case 'storage_error':
      case 'ready':
        return 'signed_in';
    }
  }

  function getExternalIntentAuthState(): ExternalIntentAuthState {
    if (!bootCompleted) {
      return { status: 'loading' };
    }
    switch (phase.kind) {
      case 'booting':
      case 'locked_credentials':
        return { status: 'loading' };
      case 'signed_out':
        return { status: 'signed_out' };
      case 'app_too_old':
        return { status: 'app_too_old' };
      case 'signed_in_hydrating':
      case 'storage_error':
      case 'ready':
        return { status: 'signed_in', instanceUrl: phase.scope.instanceUrl };
    }
  }

  function isWorkspaceReadyForRoutes(): boolean {
    return (
      bootCompleted &&
      uiShell !== null &&
      phase.kind === 'ready' &&
      activeStorageRef !== null &&
      transportBundle !== null
    );
  }

  const dogfoodOtaForegroundSource: ForegroundLifecycleSource = {
    getState: foregroundBridge.getSnapshot,
    subscribe: foregroundBridge.subscribe,
  };
  const dogfoodOta = createDogfoodOtaController({
    ...(native.dogfoodOta?.isDev !== undefined ? { isDev: native.dogfoodOta.isDev } : {}),
    ...(native.dogfoodOta?.compileTimeEnabled !== undefined
      ? { compileTimeEnabled: native.dogfoodOta.compileTimeEnabled }
      : {}),
    ...(native.dogfoodOta?.updates ? { updates: native.dogfoodOta.updates } : {}),
    ...(native.dogfoodOta?.buildProvenance
      ? { provenanceBridge: native.dogfoodOta.buildProvenance }
      : {}),
    ...(native.dogfoodOta?.resumeCooldownMs !== undefined
      ? { resumeCheckCooldownMs: native.dogfoodOta.resumeCooldownMs }
      : {}),
    foregroundLifecycle: dogfoodOtaForegroundSource,
    now: () => clock.now(),
  });

  const filesProvider = createPortFilesProviderController(native.filesProvider, clock);

  function buildSnapshot(): WorkspaceRuntimeSnapshot {
    return {
      phase,
      splashReleased: phase.kind !== 'booting',
      authState,
      authStore,
      reachability,
      foregroundState,
      startupStorageErrors,
      retryingStartupStorage,
      appLock,
      dogfoodOta,
      appearanceCache: appearanceStore,
      filesProvider,
      signedInSession: projectSignedInSession(phase),
      activeWorkspace: projectActiveWorkspace(phase),
    };
  }

  let snapshot: WorkspaceRuntimeSnapshot = buildSnapshot();

  function emitSnapshot(): void {
    snapshot = buildSnapshot();
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) {
        continue;
      }
      try {
        listener();
      } catch {
        // Isolate throwing snapshot subscribers so one bad listener can never
        // abort lifecycle transitions, session teardown, or terminal wipe.
      }
    }
  }

  function clearColdLaunchTimer(): void {
    if (coldLaunchTimer !== null) {
      clock.clearTimeout(coldLaunchTimer);
      coldLaunchTimer = null;
    }
  }

  function clearProfileRetryTimer(): void {
    if (profileRetryTimer !== null) {
      clock.clearTimeout(profileRetryTimer);
      profileRetryTimer = null;
    }
  }

  function stopProfileRetryLoop(): void {
    profileRetryToken += 1;
    profileRetrySessionKey = null;
    profileRetryNextDelayMs = profileRetryInitialDelayMs;
    clearProfileRetryTimer();
  }

  function abortPhotoDownloads(): void {
    for (const controller of activePhotoControllers) {
      controller.abort();
    }
    activePhotoControllers.clear();
  }

  function recordStartupError(
    error: unknown,
    stage: StartupStorageErrorStage,
  ): StartupStorageError {
    startupStorageAttemptCount += 1;
    const formatted = formatStartupStorageError(error, stage, startupStorageAttemptCount);
    const recorded: StartupStorageError = {
      ...formatted,
      occurredAt: clock.nowIso(),
    };
    startupStorageErrors = [recorded, ...startupStorageErrors].slice(0, MAX_STARTUP_STORAGE_ERRORS);
    return recorded;
  }

  function schedulePersistStartupStorageErrors(): void {
    const store = startupStorageErrorsStore;
    if (!store) {
      return;
    }
    const snapshotToWrite = startupStorageErrors;
    const writePromise = store
      .write(snapshotToWrite)
      .catch(() => undefined)
      .finally(() => {
        if (pendingStartupErrorsPersist === writePromise) {
          pendingStartupErrorsPersist = null;
        }
      });
    pendingStartupErrorsPersist = writePromise;
  }

  function ensureSignedInSession(
    instanceUrl: string,
    familyId: string,
    userId: string | null,
  ): { readonly session: SignedInSession; readonly bundle: SignedInTransportBundle } {
    if (!authStore || !signOutController || !intakeStore || !driveFolderSnapshotPublisher) {
      throw new Error('Signed-in session requested before runtime boot initialized core stores');
    }
    const store = authStore;
    const controller = signOutController;
    const key = makeSignedInKey(instanceUrl, familyId);

    if (!transportBundle || transportBundle.key !== key) {
      const healthProbe = createInstanceHealthProbe({
        instanceUrl,
        reachability: reachabilityTracker,
        fetchImpl: transport.fetchImpl,
        scheduler: httpScheduler,
        protocolRevision,
        clock,
      });
      const apiFetch = createRuntimeApiFetch({
        baseFetch: transport.fetchImpl,
        protocolRevision,
        reachability: reachabilityTracker,
        signOutController: controller,
        scheduler: httpScheduler,
        defaultPriority: 'foreground',
        probeHealth: () => healthProbe.probe(),
        clock,
      });
      const apiClient = createOutpostClient({
        baseUrl: instanceUrl,
        auth: {
          mode: 'bearer',
          getAccessToken: async () => {
            const token = await store.getAccessToken();
            if (!token && store.getState().status === 'signed_in') {
              reachabilityTracker.recordFailure(
                reachabilityTracker.getOsNetworkConnected() === false
                  ? 'network_offline'
                  : 'instance_unreachable',
              );
            }
            return token;
          },
        },
        fetch: apiFetch,
      });
      const backgroundApiFetch = createRuntimeApiFetch({
        baseFetch: transport.fetchImpl,
        protocolRevision,
        reachability: reachabilityTracker,
        signOutController: controller,
        scheduler: httpScheduler,
        defaultPriority: 'background',
        probeHealth: () => healthProbe.probe(),
        clock,
      });
      const backgroundApiClient = createOutpostClient({
        baseUrl: instanceUrl,
        auth: {
          mode: 'bearer',
          getAccessToken: () => store.getAccessToken(),
        },
        fetch: backgroundApiFetch,
      });
      const refreshAccessTokenOn401 = async (
        staleAccessToken?: string | null,
      ): Promise<string | null> => {
        try {
          const outcome = await controller.handleApiAuthFailure(
            { origin: 'api', status: 401 },
            { staleAccessToken: staleAccessToken ?? null },
          );
          if (outcome.action === 'retry_with_token') {
            notifyAuthorizedImageAuthRefreshed();
            uiShell?.notifyAuthorizedImageAuthRefreshed();
            return outcome.accessToken;
          }
          return null;
        } catch {
          return null;
        }
      };

      transportBundle?.appearanceAbortController.abort();
      transportBundleGeneration += 1;
      const myGeneration = transportBundleGeneration;
      const appearanceAbortController = new AbortController();
      const isAppearanceGenerationActive = (): boolean =>
        !disposed &&
        transportBundleGeneration === myGeneration &&
        !appearanceAbortController.signal.aborted;

      const guardedAppearanceApiClient = createOutpostClient({
        baseUrl: instanceUrl,
        auth: {
          mode: 'bearer',
          getAccessToken: async () => {
            if (!isAppearanceGenerationActive()) {
              return null;
            }
            return store.getAccessToken();
          },
        },
        fetch: (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          if (!isAppearanceGenerationActive()) {
            const abortErr = new Error('Appearance sync aborted after sign-out');
            abortErr.name = 'AbortError';
            return Promise.reject(abortErr);
          }
          const linkedController = new AbortController();
          const onBundleAbort = () => linkedController.abort();
          appearanceAbortController.signal.addEventListener('abort', onBundleAbort, { once: true });
          const callerSignal =
            init?.signal ??
            (typeof input !== 'string' && !(input instanceof URL) ? input.signal : undefined);
          const onCallerAbort = () => linkedController.abort();
          if (callerSignal?.aborted) {
            linkedController.abort();
          } else {
            callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
          }
          return apiFetch(input, { ...init, signal: linkedController.signal }).finally(() => {
            appearanceAbortController.signal.removeEventListener('abort', onBundleAbort);
            callerSignal?.removeEventListener('abort', onCallerAbort);
          });
        },
      });

      const BLOCKED_QUERY_CLIENT_MUTATIONS = new Set<PropertyKey>([
        'setQueryData',
        'setQueriesData',
        'invalidateQueries',
        'refetchQueries',
        'removeQueries',
        'resetQueries',
        'fetchQuery',
        'prefetchQuery',
      ]);
      const guardedAppearanceQueryClient = new Proxy(queryClient, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== 'function') {
            return value;
          }
          if (BLOCKED_QUERY_CLIENT_MUTATIONS.has(prop)) {
            return (...args: unknown[]) => {
              if (!isAppearanceGenerationActive()) {
                return prop === 'setQueriesData'
                  ? []
                  : prop === 'setQueryData'
                    ? undefined
                    : Promise.resolve(undefined);
              }
              return (value as (...fnArgs: unknown[]) => unknown).apply(target, args);
            };
          }
          return (value as (...fnArgs: unknown[]) => unknown).bind(target);
        },
      });

      const liveAppearanceSync = transport.createLiveAppearanceSync
        ? transport.createLiveAppearanceSync({
            apiClient: guardedAppearanceApiClient,
            queryClient: guardedAppearanceQueryClient,
            getAppearanceCacheStore: () => {
              if (!isAppearanceGenerationActive() || !appearanceStore) {
                return null;
              }
              const targetStore = appearanceStore;
              return {
                filePath: targetStore.filePath,
                read: () =>
                  isAppearanceGenerationActive() ? targetStore.read() : Promise.resolve(null),
                write: async (nextAppearance) => {
                  if (!isAppearanceGenerationActive()) {
                    return;
                  }
                  await targetStore.write(nextAppearance);
                },
                clear: async () => {
                  if (!isAppearanceGenerationActive()) {
                    return;
                  }
                  await targetStore.clear();
                },
              };
            },
            onApply: (appearance) => {
              if (!isAppearanceGenerationActive()) {
                return;
              }
              deliverPreFirstPaintAppearance({
                paletteId: appearance.paletteId,
                mode: appearance.mode,
                desktopSurface: appearance.desktopSurface,
              });
            },
          })
        : null;

      transportBundle = {
        key,
        generation: myGeneration,
        instanceUrl,
        familyId,
        apiClient,
        backgroundApiClient,
        apiFetch,
        healthProbe,
        appearanceAbortController,
        liveAppearanceSync,
        refreshAccessTokenOn401,
      };
      currentSignedInSession = null;
    }

    const scope: PartialWorkspaceScope = { instanceUrl, familyId, userId };
    if (
      !currentSignedInSession ||
      currentSignedInSession.scope.instanceUrl !== scope.instanceUrl ||
      currentSignedInSession.scope.familyId !== scope.familyId ||
      currentSignedInSession.scope.userId !== scope.userId ||
      currentSignedInSession.userProfile !== userProfile
    ) {
      currentSignedInSession = {
        scope,
        apiClient: transportBundle.apiClient,
        apiFetch: transportBundle.apiFetch,
        refreshAccessTokenOn401: transportBundle.refreshAccessTokenOn401,
        userProfile,
        queueRegistry,
        intakeStore,
        driveFolderSnapshotPublisher,
      };
    }

    return { session: currentSignedInSession, bundle: transportBundle };
  }

  function clearSignedInTransport(): void {
    transportBundle?.appearanceAbortController.abort();
    transportBundleGeneration += 1;
    transportBundle = null;
    currentSignedInSession = null;
  }

  function refreshPhaseSessionProjection(): void {
    if (!currentSignedInSession) {
      return;
    }
    if (phase.kind === 'signed_in_hydrating') {
      if (
        phase.session !== currentSignedInSession ||
        phase.scope.userId !== currentSignedInSession.scope.userId
      ) {
        phase = {
          kind: 'signed_in_hydrating',
          scope: currentSignedInSession.scope,
          session: currentSignedInSession,
        };
      }
    } else if (phase.kind === 'storage_error') {
      if (phase.session !== currentSignedInSession) {
        phase = {
          ...phase,
          session: currentSignedInSession,
        };
      }
    } else if (phase.kind === 'ready') {
      if (phase.session !== currentSignedInSession) {
        phase = {
          ...phase,
          session: currentSignedInSession,
        };
      }
    }
  }

  function updateUserProfile(nextProfile: MobileUserProfile | null): void {
    userProfile = nextProfile;
    if (authState.status === 'signed_in' && transportBundle) {
      ensureSignedInSession(
        authState.instanceUrl,
        authState.familyId,
        authState.userId?.trim() || null,
      );
      refreshPhaseSessionProjection();
    }
    emitSnapshot();
  }

  async function drainSessionTeardowns(run: ActiveSessionRun): Promise<void> {
    while (run.teardownCallbacks.size > 0) {
      const batch = [...run.teardownCallbacks];
      run.teardownCallbacks.clear();
      for (const teardownFn of batch) {
        try {
          await teardownFn();
        } catch {
          // Best-effort teardown so remaining callbacks and session dispose still execute.
        }
      }
    }
    run.teardownsDrained = true;
  }

  async function disposeStartedAndDrainTeardowns(
    run: ActiveSessionRun,
    started: StartedRuntimeSession | null,
  ): Promise<void> {
    if (started) {
      if (started.drainsSessionTeardowns) {
        await started.dispose({ isWipe: run.isWipe }).catch(() => undefined);
        await drainSessionTeardowns(run);
      } else {
        await drainSessionTeardowns(run);
        await started.dispose({ isWipe: run.isWipe }).catch(() => undefined);
      }
    } else {
      await drainSessionTeardowns(run);
    }
  }

  function disposeSessionRun(
    run: ActiveSessionRun,
    disposeOptions?: { readonly isWipe?: boolean },
  ): Promise<void> {
    if (disposeOptions?.isWipe) {
      run.isWipe = true;
    }
    if (run.disposePromise) {
      return run.disposePromise;
    }
    run.abortController.abort();
    const teardown = (async () => {
      // Await in-flight startup settlement before stopping engines, draining store
      // teardowns, and closing storage handles.
      await run.startPromise?.catch(() => undefined);
      const started = run.startedSession;
      run.startedSession = null;
      await disposeStartedAndDrainTeardowns(run, started);
    })().finally(() => {
      if (activeSessionRun === run) {
        activeSessionRun = null;
      }
      inFlightSessionTeardowns.delete(teardown);
    });
    run.disposePromise = teardown;
    inFlightSessionTeardowns.add(teardown);
    return teardown;
  }

  async function teardownActiveSession(disposeOptions?: {
    readonly isWipe?: boolean;
  }): Promise<void> {
    const run = activeSessionRun;
    if (run) {
      await disposeSessionRun(run, disposeOptions);
    }
    while (inFlightSessionTeardowns.size > 0) {
      await Promise.all([...inFlightSessionTeardowns].map((p) => p.catch(() => undefined)));
    }
  }

  function deliverPreFirstPaintAppearance(themePatch: UiShellThemeAppearance): void {
    if (uiShell) {
      uiShell.applyTheme(themePatch);
    } else {
      pendingPreFirstPaintAppearance = themePatch;
    }
  }

  function applyPreFirstPaintToShellIfPending(targetShell: UiShellPort): boolean {
    if (!pendingPreFirstPaintAppearance) {
      return false;
    }
    const pending = pendingPreFirstPaintAppearance;
    pendingPreFirstPaintAppearance = null;
    targetShell.applyTheme(pending);
    return true;
  }

  async function restoreCachedSessionMetadata(
    store: OutpostAuthStore,
    instanceUrl: string,
    familyId: string,
  ): Promise<void> {
    try {
      const [cachedMeta, cachedPhoto] = await Promise.all([
        sessionMetaStore?.read().catch(() => null) ?? Promise.resolve(null),
        userPhotoCacheStore?.read().catch(() => null) ?? Promise.resolve(null),
      ]);
      if (disposed) {
        return;
      }
      const st = store.getState();
      if (st.status !== 'signed_in' || st.instanceUrl !== instanceUrl || st.familyId !== familyId) {
        return;
      }
      if (
        cachedMeta &&
        cachedMeta.instanceUrl === instanceUrl &&
        cachedMeta.familyId === familyId
      ) {
        const photoDataUri =
          cachedPhoto && (!cachedMeta.photoEtag || cachedPhoto.etag === cachedMeta.photoEtag)
            ? cachedPhoto.dataUri
            : null;
        userProfile = {
          id: cachedMeta.userId,
          email: cachedMeta.email ?? '',
          username: cachedMeta.email ?? cachedMeta.userId,
          displayName: cachedMeta.displayName ?? cachedMeta.email ?? 'Signed in',
          isAdmin: Boolean(cachedMeta.isAdmin),
          photoEtag: cachedMeta.photoEtag ?? null,
          photoDataUri,
        };
        store.updateSessionMetadata({
          userId: cachedMeta.userId,
          isAdmin: cachedMeta.isAdmin,
        });
      }
    } catch {
      // Ignore unreadable session metadata cache; /api/v1/me will refresh it.
    }
  }

  function startSessionForScope(scope: WorkspaceScope, holdSplashDuringColdBoot: boolean): void {
    if (disposed || !authStore || !signOutController || !roots) {
      return;
    }
    const scopeKey = makeWorkspaceScopeKey(scope);
    if (
      activeSessionRun &&
      activeSessionRun.scopeKey === scopeKey &&
      !activeSessionRun.disposePromise
    ) {
      return;
    }

    const previousRun = activeSessionRun;
    const { session, bundle } = ensureSignedInSession(
      scope.instanceUrl,
      scope.familyId,
      scope.userId,
    );

    const abortController = new AbortController();
    const run: ActiveSessionRun = {
      scopeKey,
      scope,
      abortController,
      stage: 'open_storage',
      isWipe: false,
      teardownCallbacks: new Set(),
      teardownsDrained: false,
      startedSession: null,
      workspace: null,
      deviceSettingsHydrated: false,
      startPromise: null,
      disposePromise: null,
    };
    activeSessionRun = run;

    if (holdSplashDuringColdBoot && phase.kind === 'booting') {
      if (coldLaunchHydrationTimeoutMs === 0) {
        phase = {
          kind: 'signed_in_hydrating',
          scope,
          session,
        };
        emitSnapshot();
        ensureProfileRefreshLoop(scope.instanceUrl, scope.familyId);
      } else {
        clearColdLaunchTimer();
        coldLaunchTimer = clock.setTimeout(() => {
          coldLaunchTimer = null;
          if (disposed || activeSessionRun !== run || run.abortController.signal.aborted) {
            return;
          }
          if (phase.kind === 'booting') {
            const latestSession = ensureSignedInSession(
              scope.instanceUrl,
              scope.familyId,
              scope.userId,
            ).session;
            phase = {
              kind: 'signed_in_hydrating',
              scope,
              session: latestSession,
            };
            emitSnapshot();
            ensureProfileRefreshLoop(scope.instanceUrl, scope.familyId);
          }
        }, coldLaunchHydrationTimeoutMs);
      }
    }

    const runStart = async (): Promise<void> => {
      try {
        if (previousRun) {
          await disposeSessionRun(previousRun).catch(() => undefined);
        }
        while (!disposed && !run.abortController.signal.aborted && activeSessionRun === run) {
          const pendingOtherTeardowns = [...inFlightSessionTeardowns].filter(
            (p) => p !== run.disposePromise,
          );
          if (pendingOtherTeardowns.length === 0) {
            break;
          }
          await Promise.all(pendingOtherTeardowns.map((p) => p.catch(() => undefined)));
        }
        if (disposed || run.abortController.signal.aborted || activeSessionRun !== run) {
          return;
        }

        const hydrateDeviceSettingsControllers = async (
          durableStore: DurableStore,
        ): Promise<void> => {
          if (run.deviceSettingsHydrated) {
            return;
          }
          run.deviceSettingsHydrated = true;
          const deviceSettings = createDeviceSettingsStore({
            durableStore,
            now: () => clock.nowIso(),
          });
          await Promise.all([
            filesProvider.hydrateFromSettings(deviceSettings).catch(() => undefined),
            appLock.hydrateFromSettings(deviceSettings).catch(() => undefined),
          ]);
        };

        let runStorageRef: MobileStorage | null = null;
        let runPersistenceRef: QueryCachePersistenceHandle | null = null;

        const startCtx: RuntimeSessionStartContext = {
          scope,
          session,
          backgroundApiClient: bundle.backgroundApiClient,
          ports,
          roots: roots!,
          queryClient,
          authStore: authStore!,
          signOutController: signOutController!,
          reachability: reachabilityTracker,
          httpScheduler,
          healthProbe: bundle.healthProbe,
          arbiter,
          foregroundBridge,
          protocolRevision,
          createAppStores,
          ...(options.onDiskFull ? { onDiskFull: options.onDiskFull } : {}),
          appLock,
          filesProvider,
          getCapabilities: () => cachedCapabilities,
          getMeCapabilities: () => cachedMeCapabilities,
          getCapabilitiesLoaded: () => capabilitiesLoaded,
          getDriveLimits: () => driveLimits,
          getNetworkKind: () => networkKind,
          getActiveApp: () => uiShell?.getActiveApp() ?? null,
          hydrateDeviceSettingsControllers,
          onClearAuthorizedImageCache: () => {
            clearAuthorizedImageCache();
            uiShell?.clearAuthorizedImageCache();
          },
          setActiveStorage: (nextStorage) => {
            if (nextStorage === null) {
              if (activeStorageRef === runStorageRef) {
                activeStorageRef = null;
              }
              runStorageRef = null;
            } else if (activeSessionRun === run) {
              runStorageRef = nextStorage;
              activeStorageRef = nextStorage;
            }
          },
          setQueryPersistence: (nextHandle) => {
            if (nextHandle === null) {
              if (activeQueryPersistenceRef === runPersistenceRef) {
                activeQueryPersistenceRef = null;
              }
              runPersistenceRef = null;
            } else if (activeSessionRun === run) {
              runPersistenceRef = nextHandle;
              activeQueryPersistenceRef = nextHandle;
            }
          },
          drainSessionTeardowns: () => drainSessionTeardowns(run),
          isWipePending: () => run.isWipe,
          onPreferencesSyncChange: (change) => {
            void transportBundle?.liveAppearanceSync
              ?.sync({ syncChange: change })
              .catch(() => undefined);
          },
          signal: run.abortController.signal,
          setStage: (nextStage) => {
            run.stage = nextStage;
          },
          onHydrated: () => {
            if (disposed || run.abortController.signal.aborted || activeSessionRun !== run) {
              return;
            }
            clearColdLaunchTimer();
            if (phase.kind === 'booting') {
              const latestSession = ensureSignedInSession(
                scope.instanceUrl,
                scope.familyId,
                scope.userId,
              ).session;
              phase = {
                kind: 'signed_in_hydrating',
                scope,
                session: latestSession,
              };
              emitSnapshot();
              ensureProfileRefreshLoop(scope.instanceUrl, scope.familyId);
            }
          },
          updateWorkspace: (patch) => {
            if (
              disposed ||
              run.abortController.signal.aborted ||
              activeSessionRun !== run ||
              !run.workspace
            ) {
              return;
            }
            const updated: ActiveWorkspace = { ...run.workspace, ...patch };
            run.workspace = updated;
            if (phase.kind === 'ready' && makeWorkspaceScopeKey(phase.scope) === scopeKey) {
              phase = {
                ...phase,
                workspace: updated,
              };
              emitSnapshot();
            }
          },
          registerSessionTeardown: (fn) => {
            if (run.teardownsDrained) {
              void Promise.resolve()
                .then(() => fn())
                .catch(() => undefined);
              return () => undefined;
            }
            run.teardownCallbacks.add(fn);
            return () => {
              run.teardownCallbacks.delete(fn);
            };
          },
          runBackgroundWake,
        };

        const started = await sessionStarter(startCtx);

        if (disposed || run.abortController.signal.aborted || activeSessionRun !== run) {
          await disposeStartedAndDrainTeardowns(run, started);
          return;
        }

        const liveDurable = started.workspace.storage?.durable;
        if (
          !run.deviceSettingsHydrated &&
          liveDurable &&
          typeof liveDurable.db?.getFirst === 'function'
        ) {
          await hydrateDeviceSettingsControllers(liveDurable);
          if (disposed || run.abortController.signal.aborted || activeSessionRun !== run) {
            await disposeStartedAndDrainTeardowns(run, started);
            return;
          }
        }

        run.startedSession = started;
        run.workspace = started.workspace;

        // Replay capabilities that loaded during the `onHydrated -> ready` window
        // so held Drive structural mutations unblock immediately once started.
        if (capabilitiesLoaded) {
          started.onCapabilitiesUpdated?.(cachedCapabilities);
        }

        clearColdLaunchTimer();
        startupStorageAttemptCount = 0;
        retryingStartupStorage = false;
        const latestSession = ensureSignedInSession(
          scope.instanceUrl,
          scope.familyId,
          scope.userId,
        ).session;
        phase = {
          kind: 'ready',
          scope,
          session: latestSession,
          workspace: started.workspace,
        };
        emitSnapshot();
      } catch (error: unknown) {
        if (disposed || run.abortController.signal.aborted || activeSessionRun !== run) {
          return;
        }
        // Abort any in-flight child work observing `ctx.signal`, then stop any started
        // session and drain store teardowns before transitioning to `storage_error`.
        run.abortController.abort();
        const startedToDispose = run.startedSession;
        run.startedSession = null;
        await disposeStartedAndDrainTeardowns(run, startedToDispose);
        if (disposed || activeSessionRun !== run || run.disposePromise !== null) {
          return;
        }

        clearColdLaunchTimer();
        console.error('Outpost mobile startSignedInSession failed:', error);
        const recorded = recordStartupError(error, run.stage);
        retryingStartupStorage = false;
        if (activeSessionRun === run) {
          activeSessionRun = null;
        }
        const latestSession = ensureSignedInSession(
          scope.instanceUrl,
          scope.familyId,
          scope.userId,
        ).session;
        phase = {
          kind: 'storage_error',
          scope,
          session: latestSession,
          error: recorded,
        };
        emitSnapshot();
        // Persist diagnostics asynchronously AFTER releasing splash / emitting
        // `storage_error` so a stalled disk write can never keep splash up.
        schedulePersistStartupStorageErrors();
        ensureProfileRefreshLoop(scope.instanceUrl, scope.familyId);
        return;
      }

      if (disposed || run.abortController.signal.aborted || activeSessionRun !== run) {
        return;
      }
      // Run optional post-ready services OUTSIDE the `storage_error` catch so a
      // faulty optional service can never tear down a healthy `ready` session.
      try {
        run.startedSession?.startPostReadyServices?.();
      } catch {
        // Isolate unexpected synchronous throw from custom post-ready hooks.
      }
      flushDeferredRoutesAndHandoffs();
      ensureProfileRefreshLoop(scope.instanceUrl, scope.familyId);
    };

    run.startPromise = runStart();
  }

  async function refreshUserProfile(): Promise<boolean> {
    if (disposed || !authStore) {
      return false;
    }
    const initialAuth = authStore.getState();
    if (initialAuth.status !== 'signed_in') {
      return false;
    }
    const { instanceUrl, familyId } = initialAuth;
    const { session } = ensureSignedInSession(
      instanceUrl,
      familyId,
      initialAuth.userId?.trim() || null,
    );
    const { apiClient } = session;

    const isSameSession = (): boolean => {
      if (disposed || !authStore) {
        return false;
      }
      const st = authStore.getState();
      return (
        st.status === 'signed_in' && st.instanceUrl === instanceUrl && st.familyId === familyId
      );
    };

    try {
      const [metaRes, meRes, capsRes] = await Promise.all([
        apiClient.GET('/api/v1/meta').catch(() => null),
        apiClient.GET('/api/v1/me').catch(() => null),
        apiClient.GET('/api/v1/me/capabilities').catch(() => null),
      ]);

      if (!isSameSession()) {
        return true;
      }

      const metaCaps =
        metaRes?.response.ok && Array.isArray(metaRes.data?.capabilities)
          ? metaRes.data.capabilities
          : [];
      const userCaps =
        capsRes?.response.ok && Array.isArray(capsRes.data?.capabilities)
          ? capsRes.data.capabilities
          : [];
      const hasCapsResponse = Boolean(metaRes?.response.ok || capsRes?.response.ok);
      if (hasCapsResponse) {
        capabilitiesLoaded = true;
      }
      if (capsRes?.response.ok && capsRes.data) {
        cachedMeCapabilities = capsRes.data as MeCapabilities;
        queryClient.setQueryData(ME_CAPABILITIES_QUERY_KEY, capsRes.data);
      }
      if (capsRes?.response.ok && capsRes.data?.limits) {
        driveLimits = {
          maxSimpleUploadBytes: capsRes.data.limits.max_simple_upload_bytes,
          tusChunkBytes: capsRes.data.limits.tus_chunk_bytes,
        };
      }
      const mergedCaps = mergeCapabilities(metaCaps, userCaps);
      if (hasCapsResponse) {
        cachedCapabilities = mergedCaps;
        activeSessionRun?.startedSession?.onCapabilitiesUpdated?.(mergedCaps);
      }

      const meData = meRes?.response.ok ? meRes.data : undefined;
      let pendingPhotoDownload: {
        readonly etag: string;
        readonly fallbackDataUri: string | null;
        readonly baseProfile: MobileUserProfile;
      } | null = null;

      if (meData) {
        const nextPhotoEtag = meData.photo_etag ?? null;
        const cachedPhoto = userPhotoCacheStore
          ? await userPhotoCacheStore.read().catch(() => null)
          : null;
        if (!isSameSession()) {
          return true;
        }
        const matchedPhotoDataUri: string | null =
          nextPhotoEtag && cachedPhoto?.etag === nextPhotoEtag ? cachedPhoto.dataUri : null;

        if (!nextPhotoEtag) {
          void userPhotoCacheStore?.clear().catch(() => undefined);
        }

        const initialPhotoDataUri = nextPhotoEtag
          ? (matchedPhotoDataUri ?? cachedPhoto?.dataUri ?? null)
          : null;

        const profile: MobileUserProfile = {
          id: meData.id,
          email: meData.email,
          username: meData.username,
          displayName: meData.display_name || meData.username || meData.email,
          isAdmin: Boolean(meData.is_admin),
          photoEtag: nextPhotoEtag,
          photoDataUri: initialPhotoDataUri,
        };
        updateUserProfile(profile);
        await sessionMetaStore
          ?.write({
            instanceUrl,
            familyId,
            userId: profile.id,
            email: profile.email,
            displayName: profile.displayName,
            isAdmin: profile.isAdmin,
            photoEtag: profile.photoEtag ?? null,
          })
          .catch(() => undefined);
        if (!isSameSession()) {
          return true;
        }

        if (nextPhotoEtag && !matchedPhotoDataUri) {
          pendingPhotoDownload = {
            etag: nextPhotoEtag,
            fallbackDataUri: cachedPhoto?.dataUri ?? null,
            baseProfile: profile,
          };
        }
      }

      if (metaRes?.response.ok && metaRes.data) {
        const compatibility = evaluateProtocolCompatibility(
          {
            mobileProtocolRevision: metaRes.data.mobile_protocol_revision,
            minMobileProtocolRevision: metaRes.data.min_mobile_protocol_revision,
            warnMobileProtocolRevision: metaRes.data.warn_mobile_protocol_revision,
            serverVersion: metaRes.data.server_version,
          },
          protocolPolicy,
        );
        applyProtocolCompatibilityToStore(authStore, compatibility, {
          capabilities: mergedCaps,
          ...(meData ? { userId: meData.id, isAdmin: Boolean(meData.is_admin) } : {}),
        });
      } else if (meData || capsRes?.response.ok || mergedCaps.length > 0) {
        authStore.updateSessionMetadata({
          ...(meData ? { userId: meData.id, isAdmin: Boolean(meData.is_admin) } : {}),
          ...(capsRes?.response.ok || mergedCaps.length > 0 ? { capabilities: mergedCaps } : {}),
        });
      }

      void transportBundle?.liveAppearanceSync?.sync().catch(() => undefined);

      if (pendingPhotoDownload && isSameSession()) {
        const { etag: photoEtagToFetch, fallbackDataUri, baseProfile } = pendingPhotoDownload;
        const photoCacheStore = userPhotoCacheStore;
        const store = authStore;
        void (async () => {
          try {
            const accessToken = await store.getAccessToken();
            if (!accessToken || !isSameSession()) {
              return;
            }
            const photoUrl = `${instanceUrl.replace(/\/+$/, '')}/api/v1/me/photo?v=${encodeURIComponent(photoEtagToFetch)}`;
            await httpScheduler.schedule(
              photoUrl,
              async () => {
                if (!isSameSession()) {
                  return;
                }
                const controller = new AbortController();
                activePhotoControllers.add(controller);
                const timeoutHandle = clock.setTimeout(
                  () => controller.abort(),
                  DEFAULT_API_REQUEST_TIMEOUT_MS,
                );
                try {
                  const photoRes = await transport.fetchImpl(photoUrl, {
                    method: 'GET',
                    headers: {
                      Authorization: `Bearer ${accessToken}`,
                      [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
                    },
                    cache: 'no-store',
                    credentials: 'omit',
                    signal: controller.signal,
                  });
                  if (!isSameSession()) {
                    void photoRes.body?.cancel().catch(() => undefined);
                    return;
                  }
                  if (photoRes.status === 404) {
                    void photoRes.body?.cancel().catch(() => undefined);
                    await photoCacheStore?.clear().catch(() => undefined);
                    if (isSameSession()) {
                      updateUserProfile({ ...baseProfile, photoDataUri: null });
                    }
                    return;
                  }
                  if (!photoRes.ok) {
                    void photoRes.body?.cancel().catch(() => undefined);
                    if (fallbackDataUri !== baseProfile.photoDataUri && isSameSession()) {
                      updateUserProfile({ ...baseProfile, photoDataUri: fallbackDataUri });
                    }
                    return;
                  }
                  const contentType =
                    photoRes.headers.get('Content-Type')?.split(';', 1)[0]?.trim() || 'image/png';
                  if (!contentType.startsWith('image/')) {
                    void photoRes.body?.cancel().catch(() => undefined);
                    return;
                  }
                  const buf = await photoRes.arrayBuffer();
                  if (
                    !isSameSession() ||
                    buf.byteLength === 0 ||
                    buf.byteLength > MAX_CACHED_PROFILE_PHOTO_BYTES
                  ) {
                    return;
                  }
                  const photoDataUri = `data:${contentType};base64,${bytesToBase64(new Uint8Array(buf))}`;
                  await photoCacheStore
                    ?.write({ etag: photoEtagToFetch, dataUri: photoDataUri })
                    .catch(() => undefined);
                  if (isSameSession()) {
                    updateUserProfile({ ...baseProfile, photoDataUri });
                  }
                } finally {
                  clock.clearTimeout(timeoutHandle);
                  activePhotoControllers.delete(controller);
                }
              },
              { priority: 'background' },
            );
          } catch {
            // Keep existing cached photo on transient/offline failure.
          }
        })();
      }

      const updatedState = authStore.getState();
      return updatedState.status !== 'signed_in' || Boolean(meData) || Boolean(updatedState.userId);
    } catch {
      return false;
    }
  }

  function runProfileAttempt(token: number, instanceUrl: string, familyId: string): void {
    clearProfileRetryTimer();
    void (async () => {
      if (disposed || token !== profileRetryToken || !authStore) {
        return;
      }

      // Restore userId from cached session metadata before hitting network if missing
      // (covers app_too_old -> Retry -> signed_in transitions cleanly offline too).
      const cur = authStore.getState();
      if (
        cur.status === 'signed_in' &&
        cur.instanceUrl === instanceUrl &&
        cur.familyId === familyId &&
        !cur.userId?.trim()
      ) {
        await restoreCachedSessionMetadata(authStore, instanceUrl, familyId);
        if (disposed || token !== profileRetryToken) {
          return;
        }
      }

      const resolved = await refreshUserProfile();
      if (disposed || token !== profileRetryToken || resolved) {
        return;
      }

      const delay = profileRetryNextDelayMs;
      profileRetryNextDelayMs = Math.min(MAX_PROFILE_RETRY_DELAY_MS, profileRetryNextDelayMs * 2);
      profileRetryTimer = clock.setTimeout(() => {
        profileRetryTimer = null;
        if (disposed || token !== profileRetryToken) {
          return;
        }
        runProfileAttempt(token, instanceUrl, familyId);
      }, delay);
    })();
  }

  function ensureProfileRefreshLoop(instanceUrl: string, familyId: string): void {
    if (disposed || phase.kind === 'booting') {
      return;
    }
    const key = makeSignedInKey(instanceUrl, familyId);
    if (profileRetrySessionKey === key) {
      return;
    }
    profileRetryToken += 1;
    const token = profileRetryToken;
    profileRetrySessionKey = key;
    profileRetryNextDelayMs = profileRetryInitialDelayMs;
    clearProfileRetryTimer();
    void Promise.resolve().then(() => {
      if (disposed || token !== profileRetryToken) {
        return;
      }
      runProfileAttempt(token, instanceUrl, familyId);
    });
  }

  function kickImmediateProfileRetry(): void {
    if (disposed || phase.kind === 'booting' || !authStore) {
      return;
    }
    const cur = authStore.getState();
    if (cur.status !== 'signed_in' || cur.userId?.trim()) {
      return;
    }
    profileRetryToken += 1;
    const token = profileRetryToken;
    profileRetrySessionKey = makeSignedInKey(cur.instanceUrl, cur.familyId);
    profileRetryNextDelayMs = profileRetryInitialDelayMs;
    runProfileAttempt(token, cur.instanceUrl, cur.familyId);
  }

  function reconcilePostBootAuthState(
    nextAuthState: AuthSessionState,
    options?: { readonly allowSplashHold?: boolean },
  ): void {
    if (disposed || !authStore) {
      return;
    }
    const prevAuthStatus = authState.status;
    const isTempUnavailable = authStore.isCredentialsTemporarilyUnavailable();
    authState = nextAuthState;

    if (isTempUnavailable) {
      clearColdLaunchTimer();
      stopProfileRetryLoop();
      abortPhotoDownloads();
      clearSignedInTransport();
      startupStorageAttemptCount = 0;
      retryingStartupStorage = false;
      void teardownActiveSession();
      phase = { kind: 'locked_credentials' };
      emitSnapshot();
      return;
    }

    if (nextAuthState.status === 'signed_out') {
      clearColdLaunchTimer();
      stopProfileRetryLoop();
      abortPhotoDownloads();
      clearSignedInTransport();
      startupStorageAttemptCount = 0;
      retryingStartupStorage = false;
      void teardownActiveSession({ isWipe: true });
      phase = { kind: 'signed_out', reason: nextAuthState.reason };
      emitSnapshot();
      if (prevAuthStatus === 'signed_in') {
        clearPendingRoutes();
      } else {
        tapRouter?.clearPendingTap();
        if (uiShell !== null) {
          void externalIntentCoordinator?.flushPendingIntent().catch(() => undefined);
        }
      }
      return;
    }

    if (nextAuthState.status === 'app_too_old') {
      // ADR-0037: non-wipe transition preserving local SQLite, metadata, and Pending Changes.
      clearColdLaunchTimer();
      stopProfileRetryLoop();
      abortPhotoDownloads();
      clearSignedInTransport();
      startupStorageAttemptCount = 0;
      retryingStartupStorage = false;
      void teardownActiveSession();
      phase = {
        kind: 'app_too_old',
        instanceUrl: nextAuthState.instanceUrl,
        ...(nextAuthState.minMobileProtocolRevision !== undefined
          ? { minMobileProtocolRevision: nextAuthState.minMobileProtocolRevision }
          : {}),
        ...(nextAuthState.serverVersion ? { serverVersion: nextAuthState.serverVersion } : {}),
      };
      emitSnapshot();
      return;
    }

    if (nextAuthState.status === 'loading') {
      emitSnapshot();
      return;
    }

    // Signed in!
    const { instanceUrl, familyId } = nextAuthState;
    if (cachedCapabilities.length === 0 && nextAuthState.capabilities.length > 0) {
      cachedCapabilities = nextAuthState.capabilities;
    }
    const resolvedUserId = nextAuthState.userId?.trim() || null;
    const { session } = ensureSignedInSession(instanceUrl, familyId, resolvedUserId);

    if (!resolvedUserId) {
      // First sign-in (no persisted userId): never hold cold-launch splash; release
      // immediately into `signed_in_hydrating` (`userId: null`) and retry `/api/v1/me`.
      clearColdLaunchTimer();
      startupStorageAttemptCount = 0;
      retryingStartupStorage = false;
      if (activeSessionRun) {
        void teardownActiveSession();
      }
      phase = {
        kind: 'signed_in_hydrating',
        scope: { instanceUrl, familyId, userId: null },
        session,
      };
      emitSnapshot();
      ensureProfileRefreshLoop(instanceUrl, familyId);
      return;
    }

    const scope: WorkspaceScope = { instanceUrl, familyId, userId: resolvedUserId };
    const scopeKey = makeWorkspaceScopeKey(scope);
    const holdSplash = Boolean(options?.allowSplashHold && phase.kind === 'booting');

    // Keep holding cold-launch splash if an active session start is already in
    // flight for this exact scope (for example when metadata refreshes while
    // storage hydration is still racing the 1.5s cap).
    if (
      phase.kind === 'booting' &&
      activeSessionRun &&
      activeSessionRun.scopeKey === scopeKey &&
      !activeSessionRun.disposePromise
    ) {
      emitSnapshot();
      return;
    }

    // If we already reached `ready` or `storage_error` for this exact scope, only
    // refresh the projected `SignedInSession` (e.g. capabilities/profile update).
    if (
      (phase.kind === 'ready' || phase.kind === 'storage_error') &&
      makeWorkspaceScopeKey(phase.scope) === scopeKey
    ) {
      refreshPhaseSessionProjection();
      emitSnapshot();
      return;
    }

    if (!holdSplash) {
      phase = {
        kind: 'signed_in_hydrating',
        scope,
        session,
      };
      emitSnapshot();
      ensureProfileRefreshLoop(instanceUrl, familyId);
    } else {
      // Stay in `booting` while splash cap + storage hydration race.
      emitSnapshot();
    }

    startSessionForScope(scope, holdSplash);
  }

  async function retryCredentialUnlock(): Promise<void> {
    if (disposed || !bootCompleted || !authStore || phase.kind !== 'locked_credentials') {
      return;
    }
    if (credentialUnlockPromise) {
      return credentialUnlockPromise;
    }
    const store = authStore;
    const run = (async () => {
      deferAuthReactions = true;
      try {
        const next = await store.initialize();
        if (disposed) {
          return;
        }
        const stillLocked = store.isCredentialsTemporarilyUnavailable();
        if (next.status === 'signed_out' && !stillLocked && roots && markerStore) {
          try {
            const hasLeftovers = await hasLeftoverLocalData(
              roots,
              platform.filesystem,
              platform.textFileStore,
            );
            if (!disposed && hasLeftovers) {
              const confirmRead = await store.readStoredCredentials().catch(() => null);
              if (!disposed && confirmRead?.status === 'empty') {
                await executeTerminalWipe({
                  wipeCoordinator,
                  event: { reason: 'auth_revoked' },
                  markerStore,
                });
              }
            }
          } catch {
            // Keep marker on disk if leftover wipe fails.
          }
        } else if (next.status === 'signed_in') {
          cachedCapabilities = next.capabilities;
          const [, sharedAppLock] = await Promise.all([
            !next.userId?.trim()
              ? restoreCachedSessionMetadata(store, next.instanceUrl, next.familyId)
              : Promise.resolve(),
            store.getSharedAppLock?.().catch(() => ({ appLockEnabled: false })) ??
              Promise.resolve({ appLockEnabled: false }),
          ]);
          if (!disposed && sharedAppLock.appLockEnabled) {
            appLock.primeFromSharedMetadata(true);
          }
        }
      } catch {
        // Keep current state so the User can retry again once the device is unlocked.
        return;
      } finally {
        deferAuthReactions = false;
      }
      if (!disposed) {
        reconcilePostBootAuthState(store.getState());
      }
    })().finally(() => {
      if (credentialUnlockPromise === run) {
        credentialUnlockPromise = null;
      }
    });
    credentialUnlockPromise = run;
    return run;
  }

  async function recoverPendingHeadlessWipeIfPresent(): Promise<boolean> {
    if (disposed || !markerStore || !authStore) {
      return false;
    }
    if (pendingHeadlessWipeRecoveryPromise) {
      return pendingHeadlessWipeRecoveryPromise;
    }
    const activeMarkerStore = markerStore;
    const run = (async (): Promise<boolean> => {
      // Wait for any active cold headless wake to finish writing its wipe marker
      // and closing SQLite before reading the marker or deleting files (`ADR-0036`).
      await arbiter.waitForHeadlessIdle().catch(() => undefined);
      if (disposed) {
        return false;
      }
      const existingMarker = await activeMarkerStore.read().catch(() => null);
      if (!existingMarker || disposed) {
        return false;
      }
      const wipeReason = existingMarker.reason;
      let recoveryFailed = false;
      try {
        await runStartupWipeRecovery({
          wipeCoordinator,
          markerStore: activeMarkerStore,
        });
      } catch {
        try {
          await runStartupWipeRecovery({
            wipeCoordinator,
            markerStore: activeMarkerStore,
          });
        } catch {
          recoveryFailed = true;
        }
      }
      if (disposed) {
        return true;
      }
      const nextReason = recoveryFailed ? 'user_sign_out' : wipeReason;
      deferAuthReactions = true;
      try {
        await authStore?.initialize().catch(() => undefined);
      } finally {
        deferAuthReactions = false;
      }
      if (disposed) {
        return true;
      }
      clearColdLaunchTimer();
      stopProfileRetryLoop();
      abortPhotoDownloads();
      clearSignedInTransport();
      startupStorageAttemptCount = 0;
      retryingStartupStorage = false;
      await teardownActiveSession({ isWipe: true }).catch(() => undefined);
      authState = { status: 'signed_out', reason: nextReason };
      phase = { kind: 'signed_out', reason: nextReason };
      emitSnapshot();
      flushDeferredRoutesAndHandoffs();
      return true;
    })().finally(() => {
      if (pendingHeadlessWipeRecoveryPromise === run) {
        pendingHeadlessWipeRecoveryPromise = null;
      }
    });
    pendingHeadlessWipeRecoveryPromise = run;
    return run;
  }

  function retryStartupStorage(): void {
    if (disposed || !bootCompleted || !authStore) {
      return;
    }
    if (phase.kind !== 'storage_error' || retryingStartupStorage) {
      return;
    }
    const st = authStore.getState();
    const userId = st.status === 'signed_in' ? st.userId?.trim() || null : null;
    if (st.status !== 'signed_in' || !userId) {
      return;
    }
    const scope: WorkspaceScope = {
      instanceUrl: st.instanceUrl,
      familyId: st.familyId,
      userId,
    };
    retryingStartupStorage = true;
    emitSnapshot();
    void (async () => {
      if (await recoverPendingHeadlessWipeIfPresent()) {
        return;
      }
      if (disposed || phase.kind !== 'storage_error' || !retryingStartupStorage) {
        return;
      }
      startSessionForScope(scope, false);
    })();
  }

  // Subscribe to foreground lifecycle, reachability, and OS network hints.
  const unsubscribeForeground = foregroundBridge.subscribe((next) => {
    if (disposed) {
      return;
    }
    foregroundState = next;
    arbiter.setForeground(next === 'foreground');
    emitSnapshot();

    if (next === 'foreground') {
      if (!bootStarted) {
        void ensureForegroundBootStarted();
        return;
      }
      if (bootCompleted) {
        void (async () => {
          if (await recoverPendingHeadlessWipeIfPresent()) {
            return;
          }
          if (disposed || foregroundState !== 'foreground') {
            return;
          }
          if (phase.kind === 'locked_credentials') {
            void retryCredentialUnlock();
          } else if (authState.status === 'signed_in') {
            if (!authState.userId?.trim()) {
              kickImmediateProfileRetry();
            } else {
              void transportBundle?.liveAppearanceSync?.sync().catch(() => undefined);
            }
            if (phase.kind === 'ready' && uiShell !== null) {
              shareHandoffIngestor?.scheduleIngest();
            }
          }
        })();
      }
    }
  });

  const unsubscribeReachability = reachabilityTracker.subscribe((next) => {
    if (disposed) {
      return;
    }
    reachability = next;
    emitSnapshot();
  });

  const unsubscribeNetworkHintOnline = reachabilityTracker.subscribeNetworkHintOnline(() => {
    if (disposed || !bootCompleted) {
      return;
    }
    if (authState.status === 'signed_in' && !authState.userId?.trim()) {
      kickImmediateProfileRetry();
    }
  });

  function ensureForegroundBootStarted(): Promise<void> {
    if (bootPromise) {
      return bootPromise;
    }
    if (disposed) {
      return Promise.resolve();
    }
    bootStarted = true;

    tapRouter = createNotificationTapRouter({
      pushBridge: native.pushBridge,
      localTapSource: native.localNotificationTapSource ?? null,
      getApiClient: () => transportBundle?.apiClient ?? null,
      queryClient,
      getCacheStore: () => activeStorageRef?.cache ?? null,
      isOffline: () => reachabilityTracker.getState().status === 'offline',
      isReady: isWorkspaceReadyForRoutes,
      isLocked: isAppLockBlocking,
      getAuthStatus: getRouteAuthStatus,
      getSessionContext: () => {
        const st = authStore?.getState();
        return st?.status === 'signed_in'
          ? { instanceUrl: st.instanceUrl, familyId: st.familyId }
          : {};
      },
      terminalWipe: wipeCoordinator,
      wipeMarkerStore: {
        read: () => markerStore?.read() ?? Promise.resolve(null),
        write: (event) => markerStore?.write(event) ?? Promise.resolve(),
        clear: () => markerStore?.clear() ?? Promise.resolve(),
      },
      authSignOutController: {
        handleApiAuthFailure: (failure, opts) =>
          signOutController
            ? signOutController.handleApiAuthFailure(failure, opts)
            : Promise.resolve({ action: 'retry_later', wiped: false }),
      },
      navigateToApp: (appId, opts) => {
        uiShell?.navigateToApp(appId, opts);
      },
      showToast: (toast) => {
        uiShell?.showNotificationTapToast(toast);
      },
    });
    void tapRouter.start().catch(() => undefined);
    uiShell?.onBindTapRouter?.(tapRouter);

    externalIntentCoordinator = createExternalIntentCoordinator({
      linking: native.linkingSource ?? null,
      getAuthState: getExternalIntentAuthState,
      isReady: isWorkspaceReadyForRoutes,
      isLocked: isAppLockBlocking,
      navigateToApp: (appId, opts) => {
        uiShell?.navigateToApp(appId, opts);
      },
      openMailto: (seed) => {
        uiShell?.openComposer(seed);
      },
      showToast: (toast) => {
        uiShell?.showExternalIntentToast(toast);
      },
    });
    unregisterImportExternalHandler = externalIntentCoordinator.registerHandler(
      createOsImportExternalIntentHandler({
        getIntakeStore: () => intakeStore,
        getUserId: () =>
          activeStorageRef?.layout.scope.userId ??
          (authState.status === 'signed_in' ? (authState.userId ?? null) : null),
        openImport: (request) => {
          uiShell?.openImportSheet(request);
        },
        presentToast: (toast) => {
          uiShell?.showExternalIntentToast(toast);
        },
      }),
    );
    unregisterShareExternalHandler = externalIntentCoordinator.registerHandler({
      id: 'share-handoff',
      canHandle: (rawUrl: string) => {
        const lower = rawUrl.trim().toLowerCase();
        if (/^\/?share(?:$|[/?#])/i.test(lower)) {
          return true;
        }
        return OUTPOST_LINK_SCHEMES.some((scheme) => lower.startsWith(`${scheme}://share`));
      },
      handle: async () => {
        if (!shareHandoffIngestor) {
          return false;
        }
        await shareHandoffIngestor.ingestPendingCaptures();
        return true;
      },
    });
    void externalIntentCoordinator.start().catch(() => undefined);

    dogfoodOta.start();

    unsubscribeAppState =
      native.appStateSource?.subscribe((nextState) => {
        if (disposed) {
          return;
        }
        appLock.handleAppStateChange(nextState);
      }) ?? null;

    // Wire OS network hints port.
    const applyNetworkSnapshot = (
      nextNet: {
        readonly isConnected: boolean | null;
        readonly isInternetReachable: boolean | null;
        readonly kind: RuntimeNetworkKind;
      },
      isSubscriptionEvent: boolean,
    ) => {
      if (disposed) {
        return;
      }
      const prevKind = networkKind;
      networkKind = nextNet.kind;
      if (
        isSubscriptionEvent &&
        nextNet.kind !== prevKind &&
        (nextNet.kind === 'wifi' || nextNet.kind === 'ethernet')
      ) {
        activeSessionRun?.startedSession?.onNetworkKindChange?.(nextNet.kind);
      }
      if (typeof nextNet.isConnected === 'boolean') {
        const prevOsConnected = reachabilityTracker.getOsNetworkConnected();
        const osConnected = nextNet.isConnected && nextNet.isInternetReachable !== false;
        reachabilityTracker.setOsNetworkConnected(osConnected);
        // A VPN/Tailscale toggle on iOS fires a network-path event even while Wi-Fi
        // stays connected (`true -> true`). Trigger an immediate sync probe here;
        // `false -> true` transitions already trigger via `subscribeNetworkHintOnline`.
        if (isSubscriptionEvent && osConnected && prevOsConnected !== false) {
          activeSessionRun?.startedSession?.onNetworkPathRefresh?.();
        }
      }
    };

    let receivedNetworkSubscriptionEvent = false;
    unsubscribeNetwork = platform.network.subscribe((nextNet) => {
      receivedNetworkSubscriptionEvent = true;
      applyNetworkSnapshot(nextNet, true);
    });
    void Promise.resolve(platform.network.getState())
      .then((initialNet) => {
        if (!receivedNetworkSubscriptionEvent) {
          applyNetworkSnapshot(initialNet, false);
        }
      })
      .catch(() => undefined);

    // Core boot sequence.
    bootPromise = (async () => {
      try {
        const resolvedRoots = await platform.resolveStorageRoots();
        if (disposed) {
          return;
        }
        roots = resolvedRoots;

        const resolvedMarkerStore = createFileWipeInProgressMarkerStore(
          resolvedRoots,
          platform.textFileStore,
        );
        const resolvedAppearanceStore = createPreFirstPaintAppearanceStore(
          resolvedRoots,
          platform.textFileStore,
        );
        const resolvedSessionMetaStore = createSessionMetadataStore(
          resolvedRoots,
          platform.textFileStore,
        );
        const resolvedUserPhotoCacheStore = createUserPhotoCacheStore(
          resolvedRoots,
          platform.textFileStore,
        );
        const resolvedStartupErrorsStore = createStartupStorageErrorsStore(
          resolvedRoots,
          platform.textFileStore,
        );
        markerStore = resolvedMarkerStore;
        appearanceStore = resolvedAppearanceStore;
        sessionMetaStore = resolvedSessionMetaStore;
        userPhotoCacheStore = resolvedUserPhotoCacheStore;
        startupStorageErrorsStore = resolvedStartupErrorsStore;

        const resolvedIntakeStore = createDurableIntakeStore({
          intakeDir: resolveStorageNamespaceRoots(resolvedRoots).intakeNamespaceDir,
          filesystem: platform.filesystem,
          textFiles: platform.textFileStore,
          now: () => clock.nowIso(),
        });
        intakeStore = resolvedIntakeStore;

        const store = createAuthStore({
          bridge: native.authBridge,
          fetchImpl: transport.fetchImpl,
          now: () => clock.now(),
          protocolRevision,
          deviceMetadata: native.getDeviceMetadata,
          onBeforeClearCredentials: async (event: TerminalWipeEvent) => {
            await resolvedMarkerStore.write(event);
          },
          onBeforeSaveCredentials: async () => {
            await runStartupWipeRecovery({
              wipeCoordinator,
              markerStore: resolvedMarkerStore,
            });
          },
          onTerminalWipe: createManagedTerminalWipeCallback({
            wipeCoordinator,
            markerStore: resolvedMarkerStore,
          }),
        });
        authStore = store;

        const controller = createAuthSignOutController({
          store,
          wipeCoordinator,
          markerStore: resolvedMarkerStore,
          storeTriggersWipe: true,
        });
        signOutController = controller;

        const resolvedDrivePublisher = createDriveFolderSnapshotPublisher({
          readSnapshot: async () => (await store.getSharedDriveFolders?.()) ?? null,
          writeSnapshot: async (nextSnap) => {
            await store.setSharedDriveFolders?.(nextSnap);
          },
          now: () => clock.nowIso(),
        });
        driveFolderSnapshotPublisher = resolvedDrivePublisher;

        const shareHandoffStore = createShareHandoffStore({
          handoffRootDir: resolveShareHandoffRootDir(resolvedRoots),
          filesystem: platform.filesystem,
          textFiles: platform.textFileStore,
        });
        shareHandoffIngestor = createShareHandoffIngestor({
          store: shareHandoffStore,
          filesystem: platform.filesystem,
          getPendingUploadsDir: () => activeStorageRef?.layout.pendingUploadsDir ?? null,
          getActiveScope: () => {
            if (phase.kind !== 'ready' || !activeStorageRef) {
              return null;
            }
            return {
              instanceUrl: phase.scope.instanceUrl,
              userId: phase.scope.userId,
            };
          },
          isLocked: () => uiShell === null || isAppLockBlocking(),
          getDurableStore: () => activeStorageRef?.durable ?? null,
          getQueueEngine: () => activeSessionRun?.workspace?.queueEngine ?? null,
          getNotesStagingStore: () => activeSessionRun?.workspace?.notesStagingStore ?? null,
          getWave2StagingStore: () => activeSessionRun?.workspace?.wave2StagingStore ?? null,
          getUploadJobsStore: () =>
            activeSessionRun?.startedSession?.getUploadJobsStore?.() ?? null,
          getDriveTransferManager: () =>
            (activeSessionRun?.workspace?.driveTransferManager as never) ?? null,
          getIntakeStore: () => intakeStore,
          openComposer: (seed) => {
            uiShell?.openComposer(seed);
          },
          openWorkspaceUrl: async (url) => {
            await externalIntentCoordinator?.handleUrl(url, { source: 'manual' });
          },
          openImportSheet: (request) => {
            uiShell?.openImportSheet(request);
          },
          onDriveUploadFolderUsed: async (parentId, scope) => {
            await resolvedDrivePublisher
              .recordLastUsedFolderId(scope, parentId)
              .catch(() => undefined);
          },
          onCaptureIngested: (capture) => {
            if (
              capture.kind === 'scratchpad_append' ||
              capture.kind === 'new_note' ||
              capture.kind === 'quick_task'
            ) {
              void activeSessionRun?.workspace?.queueEngine.flush().catch(() => undefined);
            }
          },
        });

        unregisterWipe = registerRuntimeTerminalWipe({
          wipeCoordinator,
          roots: resolvedRoots,
          platform: platform.platform,
          filesystem: platform.filesystem,
          queryClient,
          backgroundTaskAdapter: native.backgroundTaskAdapter,
          notificationsAdapter: native.notificationsAdapter,
          getAuthStore: () => authStore,
          getActiveStorage: () => activeStorageRef,
          clearActiveStorageRef: () => {
            activeStorageRef = null;
          },
          getQueryPersistence: () => {
            const handle = activeQueryPersistenceRef;
            activeQueryPersistenceRef = null;
            return handle;
          },
          stopSessionAndTimers: async () => {
            wipeGeneration += 1;
            clearColdLaunchTimer();
            stopProfileRetryLoop();
            abortPhotoDownloads();
            await teardownActiveSession({ isWipe: true });
            // Ensure any active cold headless wake finishes closing SQLite strictly
            // before the `storage` wipe stage deletes files (`ADR-0036`).
            await arbiter.waitForHeadlessIdle().catch(() => undefined);
          },
          resetProcessControllers: async () => {
            driveFolderSnapshotPublisher?.resetMemoryCache();
            await appLock.reset().catch(() => undefined);
          },
          cancelActiveReminders: async () => {
            await activeSessionRun?.startedSession?.cancelActiveReminders?.();
          },
          ...(transport.cancelNativeTransfers
            ? {
                cancelNativeTransfers: async () => {
                  await transport.cancelNativeTransfers!();
                },
              }
            : {}),
          teardownFilesProvider: async () => {
            await filesProvider.teardown();
          },
          wipeDevicePushKey: async () => {
            await native.pushBridge.wipeDevicePushKey();
          },
          clearNotificationsAndBadge: async () => {
            await native.pushBridge.clearAllNotificationsAndBadge();
          },
          appearanceCacheStore: resolvedAppearanceStore,
          sessionMetadataStore: resolvedSessionMetaStore,
          userPhotoCacheStore: resolvedUserPhotoCacheStore,
          clearStartupStorageErrors: async () => {
            await resolvedStartupErrorsStore.clear();
          },
          onResetTheme: () => {
            wipeGeneration += 1;
            pendingPreFirstPaintAppearance = null;
            uiShell?.resetTheme();
          },
          resetRuntimeInternals: () => {
            userProfile = null;
            startupStorageAttemptCount = 0;
            startupStorageErrors = [];
            retryingStartupStorage = false;
            cachedCapabilities = [];
            cachedMeCapabilities = null;
            capabilitiesLoaded = false;
            driveLimits = null;
            clearSignedInTransport();
            clearAuthorizedImageCache();
            reachabilityTracker.reset();
          },
          getUiShell: () => uiShell,
          runDetachedUiReset: platform.runDetachedUiReset,
          onAfterWipeEmit: () => {
            emitSnapshot();
          },
        });

        emitSnapshot();

        // Ensure any active cold headless wake finishes writing any wipe marker and
        // closing SQLite before startup wipe recovery reads the marker or deletes files.
        await arbiter.waitForHeadlessIdle().catch(() => undefined);
        if (disposed) {
          return;
        }

        // Step 1 (ADR-0036 / H2): Resume and finish any incomplete durable wipe BEFORE
        // initializing auth or mounting signed-in UI. Retry once on transient failure;
        // if recovery still fails, force signed_out with reason 'user_sign_out'.
        let startupWipeFailed = false;
        try {
          await runStartupWipeRecovery({
            wipeCoordinator,
            markerStore: resolvedMarkerStore,
          });
        } catch {
          try {
            await runStartupWipeRecovery({
              wipeCoordinator,
              markerStore: resolvedMarkerStore,
            });
          } catch {
            startupWipeFailed = true;
          }
        }
        if (disposed) {
          return;
        }

        unsubscribeAuth = store.subscribe((next) => {
          if (disposed || !bootCompleted || deferAuthReactions) {
            return;
          }
          reconcilePostBootAuthState(next);
        });

        if (startupWipeFailed) {
          bootCompleted = true;
          authState = { status: 'signed_out', reason: 'user_sign_out' };
          phase = { kind: 'signed_out', reason: 'user_sign_out' };
          emitSnapshot();
          flushDeferredRoutesAndHandoffs();
          return;
        }

        // Step 2: Hydrate pre-first-paint Appearance copy before splash hides.
        try {
          const cachedAppearance = await resolvedAppearanceStore.read();
          if (!disposed && cachedAppearance) {
            deliverPreFirstPaintAppearance({
              paletteId: cachedAppearance.paletteId,
              mode: cachedAppearance.mode,
              ...(cachedAppearance.desktopSurface !== undefined
                ? { desktopSurface: cachedAppearance.desktopSurface }
                : {}),
              syncWithAccount: cachedAppearance.syncWithAccount ?? true,
            });
          }
        } catch {
          // Ignore corrupt local appearance cache; default theme applies safely.
        }
        if (disposed) {
          return;
        }

        // Step 3: Initialize OutpostAuthStore.
        let initialState: AuthSessionState;
        let initializeThrew = false;
        try {
          initialState = await store.initialize();
        } catch {
          initializeThrew = true;
          initialState = { status: 'signed_out', reason: 'initial' };
        }
        if (disposed) {
          return;
        }

        const isTempUnavailable = store.isCredentialsTemporarilyUnavailable();

        // Step 4 (H1): If cold boot finds confirmed empty credentials (NOT
        // temporarily_unavailable and NOT a transient bridge exception) while
        // leftover local data exists on disk, wipe every leftover artifact before
        // showing sign-in.
        if (initialState.status === 'signed_out' && !isTempUnavailable && !initializeThrew) {
          try {
            const hasLeftovers = await hasLeftoverLocalData(
              resolvedRoots,
              platform.filesystem,
              platform.textFileStore,
            );
            if (!disposed && hasLeftovers) {
              const confirmRead = await store.readStoredCredentials().catch(() => null);
              if (!disposed && confirmRead?.status === 'empty') {
                await executeTerminalWipe({
                  wipeCoordinator,
                  event: { reason: 'auth_revoked' },
                  markerStore: resolvedMarkerStore,
                });
              }
            }
          } catch {
            // Keep marker on disk if leftover wipe fails so next boot / sign-in retries.
          }
        }
        if (disposed) {
          return;
        }

        // Step 5: Load persisted startup/storage diagnostics history (cleared on wipe),
        // prime App Lock from shared metadata BEFORE durable.db opens, and restore
        // persisted session metadata & avatar before deciding whether cold-launch
        // splash should wait for local storage hydration.
        const persistedStartupErrors = await resolvedStartupErrorsStore.read().catch(() => []);
        if (disposed) {
          return;
        }
        if (persistedStartupErrors.length > 0) {
          startupStorageErrors = persistedStartupErrors;
        }

        if (initialState.status === 'signed_in') {
          cachedCapabilities = initialState.capabilities;
          const [, sharedAppLock] = await Promise.all([
            restoreCachedSessionMetadata(store, initialState.instanceUrl, initialState.familyId),
            store.getSharedAppLock?.().catch(() => ({ appLockEnabled: false })) ??
              Promise.resolve({ appLockEnabled: false }),
          ]);
          if (disposed) {
            return;
          }
          if (sharedAppLock.appLockEnabled) {
            appLock.primeFromSharedMetadata(true);
          }
        }

        bootCompleted = true;
        reconcilePostBootAuthState(store.getState(), { allowSplashHold: true });
      } catch (error: unknown) {
        if (disposed) {
          return;
        }
        clearColdLaunchTimer();
        stopProfileRetryLoop();
        abortPhotoDownloads();
        clearSignedInTransport();
        await teardownActiveSession().catch(() => undefined);
        if (disposed) {
          return;
        }
        console.error('Outpost mobile live runtime boot failed:', error);
        recordStartupError(error, 'boot');
        bootCompleted = true;
        authState = { status: 'signed_out', reason: 'initial' };
        phase = { kind: 'signed_out', reason: 'initial' };
        emitSnapshot();
        flushDeferredRoutesAndHandoffs();
        schedulePersistStartupStorageErrors();
      }
    })();

    return bootPromise;
  }

  // Only start full foreground boot immediately when launched in the foreground.
  // Cold background wakes keep foreground boot deferred until `attachForeground()`
  // or a foreground transition so headless wakes never run full foreground boot (`ADR-0036`).
  if (foregroundState === 'foreground') {
    void ensureForegroundBootStarted();
  }

  function syncMirroredFocusedPillar(nextApp: RuntimeAppId | null): WarmupPillar | null {
    const nextPillar = mapAppIdToWarmupPillar(nextApp);
    if (mirroredFocusedPillar === nextPillar) {
      return nextPillar;
    }
    if (mirroredFocusedPillar) {
      setTabFocused(mirroredFocusedPillar, false);
    }
    mirroredFocusedPillar = nextPillar;
    if (nextPillar) {
      setTabFocused(nextPillar, true);
    }
    return nextPillar;
  }

  function detachActiveShellBindings(shellToDetach: UiShellPort | null): void {
    unsubscribeActiveApp?.();
    unsubscribeActiveApp = null;
    shellToDetach?.onBindTapRouter?.(null);
  }

  function attachForeground(nextUiShell: UiShellPort): () => void {
    if (disposed) {
      return () => undefined;
    }
    if (!bootStarted && foregroundState === 'foreground') {
      void ensureForegroundBootStarted();
    }
    if (uiShell !== null) {
      detachActiveShellBindings(uiShell);
    }
    const attachToken = ++uiShellAttachToken;
    uiShell = nextUiShell;
    const appliedPending = applyPreFirstPaintToShellIfPending(nextUiShell);
    if (!appliedPending && bootCompleted && appearanceStore) {
      const readWipeGen = wipeGeneration;
      const store = appearanceStore;
      void store
        .read()
        .then((cached) => {
          if (
            !cached ||
            disposed ||
            uiShell !== nextUiShell ||
            uiShellAttachToken !== attachToken ||
            wipeGeneration !== readWipeGen
          ) {
            return;
          }
          nextUiShell.applyTheme({
            paletteId: cached.paletteId,
            mode: cached.mode,
            ...(cached.desktopSurface !== undefined
              ? { desktopSurface: cached.desktopSurface }
              : {}),
            syncWithAccount: cached.syncWithAccount ?? true,
          });
        })
        .catch(() => undefined);
    }
    nextUiShell.onBindTapRouter?.(tapRouter);
    const initialApp = nextUiShell.getActiveApp();
    const initialPillar = syncMirroredFocusedPillar(initialApp);
    if (initialPillar && reachabilityTracker.getState().status !== 'offline') {
      refetchInvalidatedQueriesForPillar(queryClient, initialPillar);
    }
    activeSessionRun?.startedSession?.onActiveAppChange?.(initialApp);
    unsubscribeActiveApp = nextUiShell.subscribeActiveApp((nextApp) => {
      if (disposed || uiShell !== nextUiShell || uiShellAttachToken !== attachToken) {
        return;
      }
      const nextPillar = syncMirroredFocusedPillar(nextApp);
      if (nextPillar && reachabilityTracker.getState().status !== 'offline') {
        refetchInvalidatedQueriesForPillar(queryClient, nextPillar);
      }
      activeSessionRun?.startedSession?.onActiveAppChange?.(nextApp);
    });
    flushDeferredRoutesAndHandoffs();
    return () => {
      if (uiShell === nextUiShell && uiShellAttachToken === attachToken) {
        detachActiveShellBindings(nextUiShell);
        uiShell = null;
      }
    };
  }

  async function runBackgroundWake(request: BackgroundWakeRequest): Promise<BackgroundWakeResult> {
    if (disposed || runtimeDisposeAbortController.signal.aborted) {
      return { resultCode: BACKGROUND_TASK_RESULT.Failed, outcome: 'aborted' };
    }
    const mergedController = new AbortController();
    const callerSignal = request.signal;
    const onCallerAbort = () => mergedController.abort();
    const onDisposeAbort = () => mergedController.abort();

    if (callerSignal?.aborted || runtimeDisposeAbortController.signal.aborted) {
      mergedController.abort();
    } else {
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
      runtimeDisposeAbortController.signal.addEventListener('abort', onDisposeAbort, {
        once: true,
      });
    }

    const mergedRequest: BackgroundWakeRequest = {
      ...request,
      signal: mergedController.signal,
    };

    try {
      return await arbiter.runBackgroundWake(mergedRequest, {
        runColdHeadless: (wakeCtx) =>
          runColdHeadlessBackgroundWake({
            wakeCtx,
            ports,
            protocolRevision,
            createAppStores,
            ...(options.onDiskFull ? { onDiskFull: options.onDiskFull } : {}),
            isRuntimeDisposed: () => disposed,
          }),
      });
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      runtimeDisposeAbortController.signal.removeEventListener('abort', onDisposeAbort);
    }
  }

  async function signOut(): Promise<void> {
    if (disposed) {
      return;
    }
    if (signOutPromise) {
      return signOutPromise;
    }
    const run = (async () => {
      await ensureForegroundBootStarted().catch(() => undefined);
      if (disposed) {
        return;
      }
      if (signOutController) {
        await signOutController.signOut();
        return;
      }
      clearColdLaunchTimer();
      stopProfileRetryLoop();
      abortPhotoDownloads();
      clearSignedInTransport();
      await teardownActiveSession();
      await transport.cancelNativeTransfers?.().catch(() => undefined);
      await appLock.reset().catch(() => undefined);
      await filesProvider.teardown().catch(() => undefined);
      reachabilityTracker.reset();
      authState = { status: 'signed_out', reason: 'user_sign_out' };
      phase = { kind: 'signed_out', reason: 'user_sign_out' };
      emitSnapshot();
    })().finally(() => {
      if (signOutPromise === run) {
        signOutPromise = null;
      }
    });
    signOutPromise = run;
    return run;
  }

  function dispose(): Promise<void> {
    if (disposePromise) {
      return disposePromise;
    }
    disposed = true;
    runtimeDisposeAbortController.abort();
    clearColdLaunchTimer();
    stopProfileRetryLoop();
    abortPhotoDownloads();
    clearSignedInTransport();
    activeSessionRun?.abortController.abort();
    disposePromise = (async () => {
      unsubscribeForeground();
      unsubscribeReachability();
      unsubscribeNetworkHintOnline();
      unsubscribeAppLock();
      unsubscribeNetwork?.();
      unsubscribeNetwork = null;
      unsubscribeAppState?.();
      unsubscribeAppState = null;
      detachActiveShellBindings(uiShell);
      syncMirroredFocusedPillar(null);
      uiShell = null;
      unregisterShareExternalHandler?.();
      unregisterShareExternalHandler = null;
      unregisterImportExternalHandler?.();
      unregisterImportExternalHandler = null;
      externalIntentCoordinator?.dispose();
      externalIntentCoordinator = null;
      tapRouter?.dispose();
      tapRouter = null;
      shareHandoffIngestor = null;
      dogfoodOta.dispose();
      unregisterDevDiagnostics?.();
      unregisterDevDiagnostics = null;
      await arbiter.waitForAllBackgroundWakesIdle().catch(() => undefined);
      await bootPromise?.catch(() => undefined);
      unsubscribeAuth?.();
      unsubscribeAuth = null;
      await teardownActiveSession().catch(() => undefined);
      await pendingStartupErrorsPersist?.catch(() => undefined);
      unregisterWipe?.();
      unregisterWipe = null;
      reachabilityTracker.dispose();
      await queryClient.cancelQueries().catch(() => undefined);
      queryClient.clear();
      listeners.clear();
    })();
    return disposePromise;
  }

  return {
    attachForeground,
    runBackgroundWake,
    getQueryClient: () => queryClient,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      if (disposed) {
        return () => undefined;
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    signOut,
    refreshUserProfile,
    retryCredentialUnlock,
    retryStartupStorage,
    dispose,
  };
}
