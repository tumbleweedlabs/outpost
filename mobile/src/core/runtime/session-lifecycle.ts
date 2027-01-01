import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';

import type { RefreshSessionOptions } from '../../auth/store';
import { createBackgroundReplayGate } from '../../queue/background-refresh';
import { registerCalendarReplayRules } from '../../queue/calendar-replay-rules';
import { registerContactsReplayRules } from '../../queue/contacts-replay-rules';
import {
  DRIVE_QUEUE_ERROR_CODES,
  canQueueOfflineDriveStructuralMutation,
  registerDriveReplayRules,
} from '../../queue/drive-replay-rules';
import { createPendingChangesEngine, type PendingChangesEngine } from '../../queue/engine';
import { registerMailReplayRules } from '../../queue/mail-replay-rules';
import { registerNoteReplayRules } from '../../queue/notes-replay-rules';
import { registerTaskReplayRules } from '../../queue/tasks-replay-rules';
import {
  createAutomaticFileCache,
  type AutomaticFileCache,
} from '../../storage/automatic-file-cache';
import { createDurableAvailableOfflineStore } from '../../storage/available-offline-store';
import { createDiskFullGuard } from '../../storage/bulk-cache';
import type { CacheStore } from '../../storage/cache-db';
import {
  DEVICE_SETTING_KEYS,
  createDeviceSettingsStore,
} from '../../storage/device-settings-store';
import {
  createDurableDriveStagingStore,
  type DurableDriveStagingStore,
} from '../../storage/durable-drive-staging';
import {
  createDurableNotesStagingStore,
  type DurableNotesStagingStore,
} from '../../storage/durable-notes-staging';
import {
  createDurableMailStagingStore,
  type DurableMailStagingStore,
} from '../../storage/durable-staging';
import {
  createDurableWave2StagingStore,
  type DurableWave2StagingStore,
} from '../../storage/durable-wave2-staging';
import type { OfflineNotesHydrator } from '../../storage/notes-offline-hydrator';
import { joinStoragePath, type StorageRootPaths } from '../../storage/paths';
import {
  attachQueryCachePersistence,
  hydrateQueryClientFromCache,
  type QueryCachePersistenceHandle,
} from '../../storage/query-persistence';
import { openMobileStorage, type MobileStorage } from '../../storage/storage';
import type { TextFileStore } from '../../storage/types';
import {
  createDurableUploadJobsStore,
  type DurableUploadJobsStore,
} from '../../storage/upload-jobs-store';
import {
  DEFAULT_HEALTH_PROBE_INTERVAL_MS,
  createMobileSyncEngine,
  type MobileSyncEngine,
} from '../../sync/engine';
import {
  composeInvalidationRegistries,
  createMailCacheInvalidationRegistry,
  type MailCacheInvalidationHandle,
} from '../../sync/invalidation';
import type { SyncChangeItem } from '../../sync/types';
import type { ForegroundLifecycleSource, TerminalWipeEvent } from '../contracts';
import {
  DEFAULT_APP_PREFERENCES,
  type AppPreferencesSnapshot,
  type CreateAppStoresContext,
} from './app-stores';
import { createLiveSessionArbiterHandle } from './background-wake';
import type {
  RuntimeSessionStartContext,
  RuntimeSessionStarter,
  StartedRuntimeSession,
} from './create-runtime';
import { awaitWithClockTimeout } from './helpers';
import type {
  RuntimeDriveTransferManager,
  RuntimeDriveTransfersSnapshot,
  RuntimeDriveTransferTransport,
} from './ports';
import {
  createSessionWarmupAndServices,
  type SessionWarmupAndServicesHandle,
} from './session-warmup-and-services';
import type { ActiveWorkspace, StartupStorageError, StartupStorageErrorStage } from './types';

export const ME_PREFERENCES_QUERY_KEY: QueryKey = ['me', 'preferences'];
export const STARTUP_STORAGE_ERRORS_FILENAME = 'outpost-startup-storage-errors.json';
const MAX_PERSISTED_STARTUP_STORAGE_ERRORS = 10;
const RECONCILE_TRANSFERS_TEARDOWN_TIMEOUT_MS = 2_000;

const VALID_STARTUP_ERROR_STAGES = new Set<StartupStorageErrorStage>([
  'boot',
  'open_storage',
  'session_start',
]);

export interface StartupStorageErrorsStore {
  readonly filePath: string;
  read(): Promise<readonly StartupStorageError[]>;
  write(errors: readonly StartupStorageError[]): Promise<void>;
  clear(): Promise<void>;
}

function parseStartupStorageErrorsJson(raw: string): readonly StartupStorageError[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const valid: StartupStorageError[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        continue;
      }
      const record = item as Record<string, unknown>;
      if (
        typeof record.message !== 'string' ||
        !record.message.trim() ||
        typeof record.stage !== 'string' ||
        !VALID_STARTUP_ERROR_STAGES.has(record.stage as StartupStorageErrorStage) ||
        typeof record.occurredAt !== 'string' ||
        !record.occurredAt.trim() ||
        typeof record.attemptCount !== 'number' ||
        !Number.isFinite(record.attemptCount) ||
        record.attemptCount < 1
      ) {
        continue;
      }
      valid.push({
        message: record.message.trim(),
        ...(typeof record.code === 'string' && record.code.trim()
          ? { code: record.code.trim() }
          : {}),
        stage: record.stage as StartupStorageErrorStage,
        occurredAt: record.occurredAt.trim(),
        attemptCount: Math.floor(record.attemptCount),
      });
      if (valid.length >= MAX_PERSISTED_STARTUP_STORAGE_ERRORS) {
        break;
      }
    }
    return valid;
  } catch {
    return [];
  }
}

/**
 * Small backup-excluded persistence store for bounded (`<= 10`) startup/storage
 * diagnostics so Dev Diagnostics retains error history across `retryStartupStorage()`
 * and cold restarts until cleared by a terminal device wipe.
 */
export function createStartupStorageErrorsStore(
  roots: StorageRootPaths,
  textFiles: TextFileStore,
): StartupStorageErrorsStore {
  const filePath = joinStoragePath(roots.persistentBaseDir, STARTUP_STORAGE_ERRORS_FILENAME);
  let opTail: Promise<void> = Promise.resolve();
  let clearGeneration = 0;

  const runSerialized = <T>(task: () => Promise<T>): Promise<T> => {
    const next = opTail.then(task, task);
    opTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    filePath,
    read(): Promise<readonly StartupStorageError[]> {
      return runSerialized(async () => {
        const raw = await textFiles.readText(filePath);
        if (raw === null) {
          return [];
        }
        return parseStartupStorageErrorsJson(raw);
      });
    },
    write(errors: readonly StartupStorageError[]): Promise<void> {
      const bounded = errors.slice(0, MAX_PERSISTED_STARTUP_STORAGE_ERRORS);
      const writeGen = clearGeneration;
      return runSerialized(async () => {
        if (writeGen !== clearGeneration) {
          return;
        }
        if (bounded.length === 0) {
          await textFiles.deleteFile(filePath);
          return;
        }
        await textFiles.writeText(filePath, JSON.stringify(bounded));
      });
    },
    clear(): Promise<void> {
      clearGeneration += 1;
      return runSerialized(async () => {
        await textFiles.deleteFile(filePath);
      });
    },
  };
}

function parseAppPreferencesSnapshot(raw: unknown): AppPreferencesSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const calendarTimezone =
    typeof obj.calendar_timezone === 'string' && obj.calendar_timezone.trim().length > 0
      ? obj.calendar_timezone.trim()
      : null;
  const showHiddenFiles =
    typeof obj.show_hidden_files === 'boolean'
      ? obj.show_hidden_files
      : DEFAULT_APP_PREFERENCES.show_hidden_files;
  const mailConversationGrouping =
    typeof obj.mail_conversation_grouping === 'boolean'
      ? obj.mail_conversation_grouping
      : DEFAULT_APP_PREFERENCES.mail_conversation_grouping;
  const mailHiddenViews = Array.isArray(obj.mail_hidden_views)
    ? obj.mail_hidden_views
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .map((entry) => entry.trim())
    : DEFAULT_APP_PREFERENCES.mail_hidden_views;

  return {
    calendar_timezone: calendarTimezone,
    show_hidden_files: showHiddenFiles,
    mail_conversation_grouping: mailConversationGrouping,
    mail_hidden_views: mailHiddenViews,
  };
}

/**
 * Reads `AppPreferencesSnapshot` directly from `cache.db`'s persisted
 * `query_snapshots` table, falling back to `DEFAULT_APP_PREFERENCES`.
 * Shared by foreground fallback reads and cold headless wakeups (`#1506` / `#1651`).
 */
export async function readPreferencesFromCache(
  cacheStore: Pick<CacheStore, 'getQuerySnapshot'>,
  preferencesQueryKey: QueryKey = ME_PREFERENCES_QUERY_KEY,
): Promise<AppPreferencesSnapshot> {
  try {
    const snapshot = await cacheStore.getQuerySnapshot(hashKey(preferencesQueryKey));
    const parsed = parseAppPreferencesSnapshot(snapshot?.data);
    return parsed ?? DEFAULT_APP_PREFERENCES;
  } catch {
    return DEFAULT_APP_PREFERENCES;
  }
}

/**
 * Foreground `getPreferences` reader passed into `createAppStores(ctx)` (`#1506`):
 * reads live `QueryClient` cache first and falls back to persisted `cache.db`
 * `query_snapshots` and finally `DEFAULT_APP_PREFERENCES`.
 */
export function createForegroundPreferencesReader(
  queryClient: QueryClient,
  cacheStore: Pick<CacheStore, 'getQuerySnapshot'>,
  drivePreferencesQueryKey?: QueryKey,
): () => Promise<AppPreferencesSnapshot> {
  const driveKeyHash = drivePreferencesQueryKey ? hashKey(drivePreferencesQueryKey) : null;
  const meKeyHash = hashKey(ME_PREFERENCES_QUERY_KEY);
  const hasDistinctDriveKey = driveKeyHash !== null && driveKeyHash !== meKeyHash;

  return async (): Promise<AppPreferencesSnapshot> => {
    const liveRaw = queryClient.getQueryData(ME_PREFERENCES_QUERY_KEY);
    const liveParsed = parseAppPreferencesSnapshot(liveRaw);
    const base =
      liveParsed ?? (await readPreferencesFromCache(cacheStore, ME_PREFERENCES_QUERY_KEY));

    if (hasDistinctDriveKey && drivePreferencesQueryKey) {
      const driveRaw = queryClient.getQueryData(drivePreferencesQueryKey);
      if (driveRaw && typeof driveRaw === 'object' && !Array.isArray(driveRaw)) {
        const showHidden = (driveRaw as Record<string, unknown>).show_hidden_files;
        if (typeof showHidden === 'boolean' && showHidden !== base.show_hidden_files) {
          return {
            ...base,
            show_hidden_files: showHidden,
          };
        }
      }
    }

    return base;
  };
}

function defaultIsAvailableOfflineSyncChange(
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

function createAbortError(message = 'Session start aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createAbortError();
  }
}

const EMPTY_DRIVE_TRANSFERS_SNAPSHOT: RuntimeDriveTransfersSnapshot = Object.freeze({
  uploads: Object.freeze([]),
  downloads: Object.freeze([]),
  activeCount: 0,
  activeUploadCount: 0,
  activeDownloadCount: 0,
  attentionCount: 0,
  waitingWifiCount: 0,
  totalBytes: 0,
  transferredBytes: 0,
});

function createFallbackDriveTransferManager(options: {
  readonly initialAllowCellularLargeTransfers: boolean;
  readonly nativeTransport?: RuntimeDriveTransferTransport | null;
}): RuntimeDriveTransferManager {
  let allowCellular = options.initialAllowCellularLargeTransfers;
  let transport = options.nativeTransport ?? null;

  return {
    getSnapshot: () => EMPTY_DRIVE_TRANSFERS_SNAPSHOT,
    subscribe: () => () => undefined,
    refreshSnapshot: async () => EMPTY_DRIVE_TRANSFERS_SNAPSHOT,
    reconcileNativeTransfers: async () => undefined,
    onNetworkKindChange: async () => undefined,
    getAllowCellularLargeTransfers: () => allowCellular,
    setAllowCellularLargeTransfers: async (allow) => {
      allowCellular = allow;
    },
    checkFolderOfflineSummary: async () => ({
      kind: 'size_unknown',
      message: 'Drive transfer manager is not configured in this environment.',
    }),
    markAvailableOffline: async () => undefined,
    unmarkAvailableOffline: async () => [],
    cleanupUnmarkedOfflineItem: async () => undefined,
    syncFromDriveChanges: async () => undefined,
    refreshAllOfflineMarks: async () => undefined,
    enqueueUpload: async () => {
      throw new Error('Drive transfer manager is not configured in this environment.');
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
      await transport?.cancelAllTransfers().catch(() => undefined);
    },
    dispose: async () => {
      transport?.dispose?.();
      transport = null;
    },
  };
}

/**
 * Default signed-in foreground session starter wired into `createMobileWorkspaceRuntime`.
 *
 * Opens per-`(Instance, User)` SQLite through `SqliteWriterArbiter`, hydrates compact
 * `query_snapshots` before releasing cold-launch splash, and starts subsystems in the
 * locked `#1506` order:
 *   `Storage -> AppStores -> Pending Changes -> SyncEngine -> DriveTransferManager`.
 */
export function createDefaultSessionStarter(): RuntimeSessionStarter {
  return async function startRuntimeSession(
    ctx: RuntimeSessionStartContext,
  ): Promise<StartedRuntimeSession> {
    const { transport, platform, native } = ctx.ports;
    const { clock, filesystem, sqliteDriver, binaryFileStore } = platform;

    let openedStorage: MobileStorage | null = null;
    let persistenceHandle: QueryCachePersistenceHandle | null = null;
    let detachAuthImageRebuild: (() => void) | null = null;
    let automaticFileCache: AutomaticFileCache | null = null;
    let reconcilePromise: Promise<unknown> | null = null;

    let mailStagingStore: DurableMailStagingStore | null = null;
    let wave2StagingStore: DurableWave2StagingStore | null = null;
    let notesStagingStore: DurableNotesStagingStore | null = null;
    let driveStagingStore: DurableDriveStagingStore | null = null;

    let unregisterMailRules: (() => void) | null = null;
    let unregisterCalendarRules: (() => void) | null = null;
    let unregisterTaskRules: (() => void) | null = null;
    let unregisterNoteRules: (() => void) | null = null;
    let unregisterDriveRules: (() => void) | null = null;
    let unregisterContactsRules: (() => void) | null = null;
    let detachBackgroundGateForeground: (() => void) | null = null;
    let queueEngine: PendingChangesEngine | null = null;

    let mailCacheInvalidation: MailCacheInvalidationHandle | null = null;
    let sessionServices: SessionWarmupAndServicesHandle | null = null;
    let syncEngine: MobileSyncEngine | null = null;
    let releaseForegroundOpenLease: (() => void) | null = null;
    let unregisterLiveArbiter: (() => void) | null = null;

    let nativeTusTransport: RuntimeDriveTransferTransport | null = null;
    let uploadJobsStoreRef: DurableUploadJobsStore | null = null;
    let driveTransferManager: RuntimeDriveTransferManager | null = null;
    let reconcileTransfersPromise: Promise<unknown> | null = null;
    const pendingDriveChangesBeforeManager: SyncChangeItem[] = [];
    const teardownAbortController = new AbortController();

    let cleanedUp = false;
    let cleanupPromise: Promise<void> | null = null;

    const cleanupResources = (disposeOptions?: { readonly isWipe?: boolean }): Promise<void> => {
      if (cleanupPromise) {
        return cleanupPromise;
      }
      cleanedUp = true;
      const effectiveIsWipe = Boolean(disposeOptions?.isWipe || ctx.isWipePending());

      cleanupPromise = (async () => {
        // Hold a foreground-storage-closing guard synchronously BEFORE unregistering
        // the live session and until `storage.close()` finishes so no cold headless
        // wake can open a second SQLite writer during teardown (`ADR-0036`).
        const releaseClosingGuard = ctx.arbiter.markForegroundStorageClosing();
        unregisterLiveArbiter?.();
        unregisterLiveArbiter = null;
        try {
          detachBackgroundGateForeground?.();
          detachBackgroundGateForeground = null;
          detachAuthImageRebuild?.();
          detachAuthImageRebuild = null;

          mailCacheInvalidation?.dispose();
          mailCacheInvalidation = null;

          const servicesToDispose = sessionServices;
          sessionServices = null;
          if (servicesToDispose) {
            await servicesToDispose.dispose({ isWipe: effectiveIsWipe }).catch(() => undefined);
          }

          // 1. Stop live SyncEngine and initiate PendingChangesEngine.stop() FIRST
          // (synchronously setting `started = false` and aborting worker signals),
          // then abort `teardownAbortController` so any worker or backgrounded live-
          // session wake unblocks immediately without writing after `storage.close()`.
          const syncToStop = syncEngine;
          syncEngine = null;
          syncToStop?.stop();

          const queueToStop = queueEngine;
          queueEngine = null;
          const queueStopPromise = queueToStop ? queueToStop.stop().catch(() => undefined) : null;
          teardownAbortController.abort();

          // Wait for any in-flight backgrounded live-session wake to finish before
          // draining store teardowns or closing SQLite (`ADR-0036`).
          await ctx.arbiter.waitForLiveSessionWakeIdle().catch(() => undefined);

          // 2. Cancel/dispose DriveTransferManager (and any orphan native transport)
          // and bound any in-flight `reconcileNativeTransfers()` so a hung native
          // `listTransfers()` call can never block wipe or storage close.
          const driveToStop = driveTransferManager;
          driveTransferManager = null;
          uploadJobsStoreRef = null;
          if (driveToStop) {
            if (effectiveIsWipe) {
              await driveToStop.cancelAll().catch(() => undefined);
            }
            await driveToStop.dispose().catch(() => undefined);
          } else if (nativeTusTransport) {
            const orphanTransport = nativeTusTransport;
            nativeTusTransport = null;
            if (effectiveIsWipe) {
              await orphanTransport.cancelAllTransfers().catch(() => undefined);
            }
            orphanTransport.dispose?.();
          }
          if (reconcileTransfersPromise) {
            const pendingReconcileTransfers = reconcileTransfersPromise;
            reconcileTransfersPromise = null;
            await awaitWithClockTimeout(
              pendingReconcileTransfers,
              clock,
              RECONCILE_TRANSFERS_TEARDOWN_TIMEOUT_MS,
            );
          }

          // 3. Finish stopping PendingChangesEngine and unregister all replay rules.
          if (queueStopPromise) {
            await queueStopPromise;
          }

          unregisterTaskRules?.();
          unregisterTaskRules = null;
          unregisterNoteRules?.();
          unregisterNoteRules = null;
          unregisterDriveRules?.();
          unregisterDriveRules = null;
          unregisterContactsRules?.();
          unregisterContactsRules = null;
          unregisterCalendarRules?.();
          unregisterCalendarRules = null;
          unregisterMailRules?.();
          unregisterMailRules = null;

          // 4. Drain all `registerSessionTeardown` callbacks strictly AFTER all live
          // engines have stopped and strictly BEFORE `storage.close()` and wipe file
          // deletion (`#1506` / `#1649`).
          await ctx.drainSessionTeardowns().catch(() => undefined);

          if (reconcilePromise) {
            const pendingFileCacheReconcile = reconcilePromise;
            reconcilePromise = null;
            await awaitWithClockTimeout(
              pendingFileCacheReconcile,
              clock,
              RECONCILE_TRANSFERS_TEARDOWN_TIMEOUT_MS,
            );
          }

          const persistenceToDispose = persistenceHandle;
          persistenceHandle = null;
          ctx.setQueryPersistence(null);
          if (persistenceToDispose) {
            await persistenceToDispose.dispose().catch(() => undefined);
          }

          const storageToClose = openedStorage;
          openedStorage = null;
          ctx.setActiveStorage(null);
          if (storageToClose) {
            await storageToClose.close().catch(() => undefined);
          }
        } finally {
          releaseClosingGuard();
          releaseForegroundOpenLease?.();
          releaseForegroundOpenLease = null;
        }
      })();

      return cleanupPromise;
    };

    try {
      // -----------------------------------------------------------------------
      // Stage 1: Storage (single-writer arbiter -> SQLite open -> compact
      // query_snapshots hydration -> splash release -> device settings & cache)
      // -----------------------------------------------------------------------
      ctx.setStage('open_storage');
      // Hold the foreground-open lease from before `openMobileStorage` all the way
      // until `registerLiveSession` succeeds (or failure cleanup finishes
      // `storage.close()`) so backgrounding mid-startup can never let a cold wake
      // open a second SQLite writer (`ADR-0036`).
      releaseForegroundOpenLease = await ctx.arbiter.acquireForegroundStorageOpen();
      throwIfAborted(ctx.signal);
      const storage = await openMobileStorage({
        roots: ctx.roots,
        scope: {
          instanceUrl: ctx.scope.instanceUrl,
          userId: ctx.scope.userId,
        },
        driver: sqliteDriver,
        filesystem,
        now: () => clock.nowIso(),
      });

      openedStorage = storage;
      ctx.setActiveStorage(storage);
      throwIfAborted(ctx.signal);

      ctx.setStage('session_start');

      // Hydrate compact first-frame `query_snapshots` into `QueryClient` BEFORE
      // releasing the cold-launch splash screen (ADR-0036 / #1313).
      await hydrateQueryClientFromCache(ctx.queryClient, storage.cache, {
        nowMs: () => clock.now(),
      }).catch(() => undefined);
      throwIfAborted(ctx.signal);

      persistenceHandle = attachQueryCachePersistence(ctx.queryClient, storage.cache, {
        now: () => clock.nowIso(),
        nowMs: () => clock.now(),
      });
      ctx.setQueryPersistence(persistenceHandle);

      // Release cold-launch splash gate now that storage is open and hot launch
      // snapshots are hydrated in RAM.
      ctx.onHydrated();

      // Reconcile persisted per-device settings (`filesProvider`, `appLock`) before
      // starting `SyncEngine` so the first Drive delta signals Files when enabled.
      await ctx.hydrateDeviceSettingsControllers(storage.durable);
      throwIfAborted(ctx.signal);

      automaticFileCache = createAutomaticFileCache({
        cacheStore: storage.cache,
        automaticCacheDir: storage.layout.automaticCacheDir,
        filesystem,
        binaryFiles: binaryFileStore,
        nowMs: () => clock.now(),
        nowIso: () => clock.nowIso(),
        onEvict: (evictedKeys) => {
          if (evictedKeys.some((key) => key.startsWith('scoped:auth-images/'))) {
            ctx.onClearAuthorizedImageCache();
          }
        },
      });
      detachAuthImageRebuild = storage.onCacheRebuild(() => {
        ctx.onClearAuthorizedImageCache();
      });
      reconcilePromise = automaticFileCache.reconcile().catch(() => undefined);

      // -----------------------------------------------------------------------
      // Stage 2: AppStores (`#1506` — strictly React-free & QueryClient-free)
      // -----------------------------------------------------------------------
      const getPreferences = createForegroundPreferencesReader(
        ctx.queryClient,
        storage.cache,
        transport.drivePreferencesQueryKey,
      );
      const appStoresCtx: CreateAppStoresContext = {
        scope: ctx.scope,
        storage: {
          cache: storage.cache,
          durable: storage.durable,
        },
        apiClient: ctx.session.apiClient,
        backgroundApiClient: ctx.backgroundApiClient,
        getCapabilities: () => ctx.getCapabilities(),
        httpTransport: {
          instanceUrl: ctx.scope.instanceUrl,
          getAccessToken: () => ctx.authStore.getAccessToken(),
          fetchImpl: ctx.session.apiFetch,
          protocolRevision: ctx.protocolRevision,
        },
        createDiskFullGuard: (guardOptions) =>
          createDiskFullGuard({
            onDiskFull: (error) => {
              guardOptions?.onDiskFull?.(error);
              ctx.onDiskFull?.(error);
            },
          }),
        ...(ctx.onDiskFull ? { onDiskFull: ctx.onDiskFull } : {}),
        getPreferences,
        registerSessionTeardown: ctx.registerSessionTeardown,
        teardownSignal: teardownAbortController.signal,
      };
      const stores = ctx.createAppStores(appStoresCtx);
      throwIfAborted(ctx.signal);

      // -----------------------------------------------------------------------
      // Stage 3: Pending Changes (staging stores -> replay rules including Spec 4
      // `cacheStore: storage.cache`, Spec 14 `driveStore: stores.drive`, and
      // Spec 15 `notesStore: stores.notes` -> PendingChangesEngine.start())
      // -----------------------------------------------------------------------
      const handleTerminalRejection = (event: TerminalWipeEvent): void => {
        if (ctx.authStore.getState().status !== 'signed_in') {
          return;
        }
        // Trigger terminal wipe asynchronously without awaiting inside the sync/queue
        // worker so `queueEngine.stop()` cannot deadlock waiting on this worker while
        // the wipe awaits `queueEngine.stop()`.
        void ctx.signOutController
          .handleApiAuthFailure({
            origin: event.reason === 'refresh_rejected' ? 'refresh' : 'sse',
            errorCode: event.reason === 'refresh_rejected' ? 'invalid_grant' : 'auth.revoked',
          })
          .catch(() => undefined);
      };

      const engineAuthSession = {
        get state() {
          return ctx.authStore.getState();
        },
        getAccessToken: (): Promise<string | null> => {
          if (teardownAbortController.signal.aborted) {
            return Promise.resolve(null);
          }
          const tokenPromise = Promise.resolve(ctx.authStore.getAccessToken()).then(
            (token) => token ?? null,
          );
          void tokenPromise.catch(() => undefined);
          return new Promise<string | null>((resolve, reject) => {
            const onAbort = () => {
              resolve(null);
            };
            if (teardownAbortController.signal.aborted) {
              onAbort();
              return;
            }
            teardownAbortController.signal.addEventListener('abort', onAbort, { once: true });
            tokenPromise.then(
              (token) => {
                teardownAbortController.signal.removeEventListener('abort', onAbort);
                resolve(token);
              },
              (error) => {
                teardownAbortController.signal.removeEventListener('abort', onAbort);
                reject(error);
              },
            );
          });
        },
        refreshSession: (opts?: RefreshSessionOptions) => {
          if (teardownAbortController.signal.aborted) {
            return Promise.resolve({
              status: 'transient_error' as const,
              error: createAbortError('Session teardown aborted token refresh'),
            });
          }
          const refreshPromise = ctx.authStore.refreshSession(opts);
          void refreshPromise.catch(() => undefined);
          return new Promise<Awaited<ReturnType<typeof ctx.authStore.refreshSession>>>(
            (resolve, reject) => {
              const onAbort = () => {
                resolve({
                  status: 'transient_error',
                  error: createAbortError('Session teardown aborted token refresh'),
                });
              };
              if (teardownAbortController.signal.aborted) {
                onAbort();
                return;
              }
              teardownAbortController.signal.addEventListener('abort', onAbort, { once: true });
              refreshPromise.then(
                (result) => {
                  teardownAbortController.signal.removeEventListener('abort', onAbort);
                  resolve(result);
                },
                (error) => {
                  teardownAbortController.signal.removeEventListener('abort', onAbort);
                  reject(error);
                },
              );
            },
          );
        },
        signOut: async () => {
          await ctx.signOutController.signOut();
        },
      };

      const queueRegistry = ctx.session.queueRegistry;
      const nowIso = () => clock.nowIso();

      mailStagingStore = createDurableMailStagingStore({
        durableStore: storage.durable,
        binaryFiles: binaryFileStore,
        pendingUploadsDir: storage.layout.pendingUploadsDir,
        durableFilesDir: storage.layout.durableFilesDir,
        automaticCacheDir: storage.layout.automaticCacheDir,
        now: nowIso,
      });
      unregisterMailRules = registerMailReplayRules(queueRegistry, {
        durableStore: storage.durable,
        stagingStore: mailStagingStore,
        getCapabilities: () => ctx.getCapabilities(),
        getAppState: () => ctx.foregroundBridge.getSnapshot(),
      });

      wave2StagingStore = createDurableWave2StagingStore({
        durableStore: storage.durable,
        now: nowIso,
      });
      unregisterCalendarRules = registerCalendarReplayRules(queueRegistry, {
        stagingStore: wave2StagingStore,
        getCapabilities: () => ctx.getCapabilities(),
        getAppState: () => ctx.foregroundBridge.getSnapshot(),
      });
      unregisterTaskRules = registerTaskReplayRules(queueRegistry, {
        stagingStore: wave2StagingStore,
        durableStore: storage.durable,
        getCapabilities: () => ctx.getCapabilities(),
      });

      notesStagingStore = createDurableNotesStagingStore({
        durableStore: storage.durable,
        now: nowIso,
      });
      unregisterNoteRules = registerNoteReplayRules(queueRegistry, {
        stagingStore: notesStagingStore,
        durableStore: storage.durable,
        notesStore: stores.notes,
        getCapabilities: () => ctx.getCapabilities(),
      });

      driveStagingStore = createDurableDriveStagingStore({
        durableStore: storage.durable,
        now: nowIso,
      });
      unregisterDriveRules = registerDriveReplayRules(queueRegistry, {
        durableStore: storage.durable,
        cacheStore: storage.cache,
        driveStore: stores.drive,
        driveStagingStore,
        binaryFiles: binaryFileStore,
        filesystem,
        pendingUploadsDir: storage.layout.pendingUploadsDir,
        getUploadLimits: () => ctx.getDriveLimits(),
        getLocalDeviceName: () => native.getDeviceMetadata?.().deviceName ?? null,
        isCapabilitiesLoaded: () => {
          const st = ctx.authStore.getState();
          return (
            ctx.getCapabilitiesLoaded() || (st.status === 'signed_in' && st.capabilities.length > 0)
          );
        },
        getCapabilities: () => ctx.getCapabilities(),
      });

      unregisterContactsRules = registerContactsReplayRules(queueRegistry, {
        contactsStore: stores.contacts,
      });

      const backgroundGate = createBackgroundReplayGate({
        isForeground: () => ctx.foregroundBridge.getSnapshot() === 'foreground',
        resume: () => {
          void queueEngine?.flush().catch(() => undefined);
        },
      });
      detachBackgroundGateForeground = ctx.foregroundBridge.subscribe((next) => {
        if (next === 'foreground') {
          backgroundGate.onForeground();
        }
      });

      queueEngine = createPendingChangesEngine({
        instanceUrl: ctx.scope.instanceUrl,
        durableStore: storage.durable,
        cacheStore: storage.cache,
        registry: queueRegistry,
        replayFilter: backgroundGate.filter,
        authSession: engineAuthSession,
        reachability: ctx.reachability,
        clock,
        fetchImpl: transport.fetchImpl,
        protocolRevision: ctx.protocolRevision,
        onAppTooOld: (details) => {
          ctx.authStore.markAppTooOld(details);
        },
        onTerminalAuthRejection: handleTerminalRejection,
      });

      await queueEngine.start();
      throwIfAborted(ctx.signal);

      // -----------------------------------------------------------------------
      // Stage 4: SyncEngine + foreground warmup & services composition
      // (delta catch-up + foreground SSE + Drive/Notes/Push/Reminders/Preferences)
      // -----------------------------------------------------------------------
      const isOfflineDriveChange =
        transport.isAvailableOfflineSyncChange ?? defaultIsAvailableOfflineSyncChange;

      const initialPrefs = await getPreferences().catch(() => DEFAULT_APP_PREFERENCES);
      throwIfAborted(ctx.signal);

      sessionServices = createSessionWarmupAndServices({
        ctx,
        storage,
        stores,
        queueEngine,
        notesStagingStore,
        driveStagingStore,
        getDriveTransferManager: () => driveTransferManager,
        getAccessToken: () => engineAuthSession.getAccessToken(),
        getPreferences,
        initialShowHiddenFiles: initialPrefs.show_hidden_files,
        isAvailableOfflineSyncChange: isOfflineDriveChange,
        onPendingDriveChangeBeforeManager: (change) => {
          pendingDriveChangesBeforeManager.push(change);
        },
      });

      const activeServices = sessionServices;
      mailCacheInvalidation = createMailCacheInvalidationRegistry({
        reconcileViaStores: true,
        isMailTabActive: () => activeServices.isPillarFocused('mail'),
        shouldRunQuietRefresh: (pillar) => activeServices.shouldRunQuietForegroundRefresh(pillar),
        onInactiveMailRefresh: async ({ threadIds, messageIds, signal }) => {
          if (cleanedUp || ctx.signal.aborted || !transport.runInactiveTabPillarRefresh) {
            return;
          }
          const changes: SyncChangeItem[] = [
            ...threadIds.map((id) => ({
              seq: 0,
              pillar: 'mail',
              resource_type: 'mail_conversation',
              resource_id: id,
              op: 'upsert',
            })),
            ...messageIds.map((id) => ({
              seq: 0,
              pillar: 'mail',
              resource_type: 'mail_message',
              resource_id: id,
              op: 'upsert',
            })),
          ];
          await transport.runInactiveTabPillarRefresh({
            pillar: 'mail',
            changes,
            signal,
            apiClient: ctx.backgroundApiClient,
            cacheStore: storage.cache,
            stores,
            queryClient: ctx.queryClient,
            queueEngine,
            notesStagingStore,
            capabilities: ctx.getCapabilities(),
            instanceUrl: ctx.scope.instanceUrl,
            getAccessToken: () => engineAuthSession.getAccessToken(),
            fetchImpl: transport.fetchImpl,
            protocolRevision: ctx.protocolRevision,
          });
        },
      });

      const syncInvalidationRegistry = composeInvalidationRegistries(
        ...activeServices.syncRegistries,
        mailCacheInvalidation.registry,
      );

      const syncForegroundSource: ForegroundLifecycleSource = {
        getState: ctx.foregroundBridge.getSnapshot,
        subscribe: ctx.foregroundBridge.subscribe,
      };

      syncEngine = createMobileSyncEngine({
        instanceUrl: ctx.scope.instanceUrl,
        cacheStore: storage.cache,
        stores,
        queryClient: ctx.queryClient,
        authSession: engineAuthSession,
        foregroundLifecycle: syncForegroundSource,
        reachability: ctx.reachability,
        clock,
        fetchImpl: transport.fetchImpl,
        scheduler: ctx.httpScheduler,
        protocolRevision: ctx.protocolRevision,
        invalidationRegistry: syncInvalidationRegistry,
        healthProbe: {
          intervalMs: DEFAULT_HEALTH_PROBE_INTERVAL_MS,
          probe: (probeSignal) => ctx.healthProbe.probe({ signal: probeSignal }),
        },
        onCatchUpTimeoutProbe: () => ctx.healthProbe.probe(),
        onRebuildCache: () => storage.rebuildCache(),
        onAppTooOld: (details) => {
          ctx.authStore.markAppTooOld(details);
        },
        onTerminalAuthRejection: handleTerminalRejection,
      });

      syncEngine.start();
      throwIfAborted(ctx.signal);

      // Temporary store-backed bridge satisfying `CreateLiveSessionArbiterHandleOptions.notesHydrator`
      // until #1770 migrates `background-wake.ts` directly onto `stores.notes`.
      const liveNotesHydratorBridge: OfflineNotesHydrator = {
        maxBytes: stores.notes.maxBytes,
        hydrateAll: (opts) => stores.notes.hydrateAll(opts),
        refreshNoteIds: (noteIds, opts) => stores.notes.refreshNoteIds(noteIds, opts),
        handleSyncChanges: (changes, opts) => stores.notes.handleSyncChanges(changes, opts),
        queueSyncChanges: (changes) => stores.notes.queueSyncChanges(changes),
        attachToCacheRebuilds: () => () => undefined,
        waitForIdle: () => stores.notes.waitForIdle(),
        getUsage: () => stores.notes.readStorageUsage(),
      };

      // Register the live signed-in session on `SqliteWriterArbiter` before releasing
      // the foreground-open lease so there is zero gap where a backgrounded cold wake
      // could open a second SQLite writer (`ADR-0036`).
      unregisterLiveArbiter = ctx.arbiter.registerLiveSession(
        createLiveSessionArbiterHandle({
          scope: ctx.scope,
          storage,
          stores,
          mailStagingStore,
          notesStagingStore,
          queueEngine,
          syncEngine,
          syncInvalidationRegistry,
          notesHydrator: liveNotesHydratorBridge,
          backgroundGate,
          queryClient: ctx.queryClient,
          authStore: ctx.authStore,
          engineAuthSession,
          reachability: ctx.reachability,
          httpScheduler: ctx.httpScheduler,
          healthProbe: ctx.healthProbe,
          ports: ctx.ports,
          protocolRevision: ctx.protocolRevision,
          ...(ctx.onDiskFull ? { onDiskFull: ctx.onDiskFull } : {}),
          getCapabilities: () => ctx.getCapabilities(),
          getWaitingMailReminder: () => sessionServices?.getWaitingMailReminder() ?? null,
          getLocalReminders: () => sessionServices?.getLocalReminders() ?? null,
          handleTerminalRejection,
          isDisposed: () => cleanedUp,
          teardownSignal: teardownAbortController.signal,
        }),
      );
      releaseForegroundOpenLease?.();
      releaseForegroundOpenLease = null;

      // -----------------------------------------------------------------------
      // Stage 5: DriveTransferManager
      // -----------------------------------------------------------------------
      const allowCellularLargeTransfers = await createDeviceSettingsStore({
        durableStore: storage.durable,
        now: nowIso,
      })
        .getBoolean(DEVICE_SETTING_KEYS.allowCellularLargeTransfers, false)
        .catch(() => false);
      throwIfAborted(ctx.signal);

      nativeTusTransport = (await transport.createNativeTusTransport?.().catch(() => null)) ?? null;
      throwIfAborted(ctx.signal);

      const uploadJobsStore = createDurableUploadJobsStore({
        durableStore: storage.durable,
        now: nowIso,
      });
      uploadJobsStoreRef = uploadJobsStore;
      const availableOfflineStore = createDurableAvailableOfflineStore({
        durableStore: storage.durable,
        now: nowIso,
      });

      const resolvedTransport = nativeTusTransport;

      if (transport.createDriveTransferManager) {
        driveTransferManager = transport.createDriveTransferManager({
          instanceUrl: ctx.scope.instanceUrl,
          apiClient: ctx.session.apiClient,
          durableStore: storage.durable,
          availableOfflineStore,
          uploadJobsStore,
          availableOfflineDir: storage.layout.availableOfflineDir,
          tusStagingDir: storage.layout.tusStagingDir,
          filesystem,
          binaryFiles: binaryFileStore,
          getAccessToken: () => engineAuthSession.getAccessToken(),
          getCapabilities: () => ctx.getCapabilities(),
          getDriveLimits: () => ctx.getDriveLimits(),
          getNetworkKind: () => ctx.getNetworkKind(),
          allowCellularLargeTransfers,
          protocolRevision: ctx.protocolRevision,
          fetchImpl: transport.fetchImpl,
          ...(resolvedTransport ? { transport: resolvedTransport } : {}),
          onDriveMutated: () => {
            if (cleanedUp || ctx.signal.aborted) {
              return;
            }
            return transport.invalidateDriveQueries
              ? transport.invalidateDriveQueries(ctx.queryClient)
              : ctx.queryClient.invalidateQueries({ queryKey: ['drive'] });
          },
        });
        nativeTusTransport = null;
        reconcileTransfersPromise = driveTransferManager
          .reconcileNativeTransfers()
          .catch(() => undefined);
      } else {
        driveTransferManager = createFallbackDriveTransferManager({
          initialAllowCellularLargeTransfers: allowCellularLargeTransfers,
          nativeTransport: resolvedTransport,
        });
        nativeTusTransport = null;
      }

      if (pendingDriveChangesBeforeManager.length > 0) {
        const queuedChanges = pendingDriveChangesBeforeManager.splice(0);
        void driveTransferManager.syncFromDriveChanges(queuedChanges).catch(() => undefined);
      }

      throwIfAborted(ctx.signal);

      const workspace: ActiveWorkspace = {
        scope: ctx.scope,
        storage,
        automaticFileCache,
        driveTransferManager,
        mailStagingStore,
        wave2StagingStore,
        notesStagingStore,
        driveStagingStore,
        syncEngine,
        queueEngine,
        stores,
        waitingMailReminder: null,
        pushManager: null,
        localReminders: null,
      };

      return {
        workspace,
        drainsSessionTeardowns: true,
        dispose: cleanupResources,
        startPostReadyServices: () => {
          if (cleanedUp) {
            return;
          }
          sessionServices?.startPostReady();
        },
        onActiveAppChange: (app) => {
          if (cleanedUp) {
            return;
          }
          sessionServices?.onActiveAppChange(app);
        },
        cancelActiveReminders: async () => {
          await sessionServices?.cancelActiveReminders();
        },
        getUploadJobsStore: () => uploadJobsStoreRef,
        onCapabilitiesUpdated: (capabilities) => {
          if (cleanedUp || !queueEngine) {
            return;
          }
          if (canQueueOfflineDriveStructuralMutation(capabilities)) {
            const heldDriveRows = queueEngine
              .getSnapshot()
              .items.filter(
                (row) =>
                  row.status === 'waiting_user' &&
                  row.lastErrorCode ===
                    DRIVE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS,
              );
            for (const row of heldDriveRows) {
              void queueEngine.retryItem(row.id).catch(() => undefined);
            }
          }
        },
        onNetworkKindChange: (kind) => {
          if (cleanedUp) {
            return;
          }
          void driveTransferManager?.onNetworkKindChange(kind).catch(() => undefined);
        },
        onNetworkPathRefresh: () => {
          if (cleanedUp) {
            return;
          }
          syncEngine?.triggerSyncNow();
        },
      };
    } catch (error) {
      await cleanupResources({ isWipe: ctx.isWipePending() }).catch(() => undefined);
      throw error;
    }
  };
}
