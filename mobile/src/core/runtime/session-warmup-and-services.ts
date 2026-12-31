import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';

import {
  createFilesProviderConflictIngestor,
  type FilesProviderConflictIngestor,
} from '../../files-provider/conflict-handoff-ingestion';
import { resolveFilesProviderConflictHandoffRoot } from '../../files-provider/conflict-handoff-schema';
import { createFilesProviderConflictHandoffStore } from '../../files-provider/conflict-handoff-storage';
import type {
  LocalRemindersControllerHandle,
  LocalRemindersFactory,
} from '../../notifications/local-reminders-seam';
import {
  createDurablePushManagerPersistence,
  createPushManager,
  type PushManager,
} from '../../notifications/push-manager';
import type { PendingChangesEngine } from '../../queue/engine';
import {
  createWaitingMailReminderController,
  type WaitingMailReminderController,
} from '../../queue/waiting-reminder';
import type { MeCapabilities } from '../../settings/me-capabilities';
import {
  createCoalescedDriveSnapshotRefresher,
  type CoalescedDriveSnapshotRefresher,
} from '../../share-handoff/drive-folder-snapshot';
import type { DurableDriveStagingStore } from '../../storage/durable-drive-staging';
import type { DurableNotesStagingStore } from '../../storage/durable-notes-staging';
import {
  createOfflineNotesHydrator,
  type OfflineNotesHydrator,
} from '../../storage/notes-offline-hydrator';
import type { MobileStorage } from '../../storage/storage';
import {
  createInactiveTabInvalidationRegistry,
  createPreferencesInvalidationRegistry,
  createPushDeviceInvalidationRegistry,
  invalidateDefaultQueriesForChange,
  isPillarVisibleOnScreen,
  type InactiveTabInvalidationRegistryHandle,
  type SyncPillarInvalidationRegistry,
} from '../../sync/invalidation';
import type { SyncChangeItem } from '../../sync/types';
import {
  createMobileWarmupCoordinator,
  isWarmupPillar,
  type MobileWarmupCoordinator,
  type WarmupPillar,
} from '../../sync/warmup-coordinator';
import type { ForegroundLifecycleSource } from '../contracts';
import {
  DEFAULT_APP_PREFERENCES,
  type AppPreferencesSnapshot,
  type MobileAppStores,
} from './app-stores';
import { executeRuntimeBackgroundTask, registerRuntimeBackgroundTask } from './background-wake';
import type { RuntimeSessionStartContext } from './create-runtime';
import type { RuntimeAppId, RuntimeDriveTransferManager } from './ports';

const ME_CAPABILITIES_QUERY_KEY: QueryKey = ['me', 'capabilities'];
const ME_PREFERENCES_QUERY_KEY: QueryKey = ['me', 'preferences'];

/**
 * Mail-last inactive warm-up order so lighter Apps (`calendar`, `contacts`,
 * `tasks`, `drive`, `notes`) hydrate ahead of heavy multi-month Mail backfill
 * whenever a non-Mail App is active. The active App always runs first at
 * priority 0 regardless of this order.
 */
export const MAIL_LAST_INACTIVE_WARMUP_ORDER: readonly WarmupPillar[] = [
  'calendar',
  'contacts',
  'tasks',
  'drive',
  'notes',
  'mail',
];

/**
 * Maps a `UiShellPort` App identifier (`'email' | 'calendar' | ...`) to its
 * corresponding `WarmupPillar` (`'mail' | 'calendar' | ...`).
 */
export function mapAppIdToWarmupPillar(app: RuntimeAppId | null): WarmupPillar | null {
  switch (app) {
    case 'email':
      return 'mail';
    case 'calendar':
    case 'contacts':
    case 'tasks':
    case 'drive':
    case 'notes':
      return app;
    default:
      return null;
  }
}

function readShowHiddenBoolean(raw: unknown): boolean | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const value = (raw as Record<string, unknown>).show_hidden_files;
  return typeof value === 'boolean' ? value : null;
}

export interface CreateSessionWarmupAndServicesOptions {
  readonly ctx: RuntimeSessionStartContext;
  readonly storage: MobileStorage;
  readonly stores: MobileAppStores;
  readonly queueEngine: PendingChangesEngine;
  readonly notesStagingStore: DurableNotesStagingStore;
  readonly driveStagingStore: DurableDriveStagingStore;
  readonly getDriveTransferManager: () => RuntimeDriveTransferManager | null;
  readonly getAccessToken: () => Promise<string | null>;
  readonly getPreferences: () => Promise<AppPreferencesSnapshot>;
  readonly initialShowHiddenFiles: boolean;
  readonly isAvailableOfflineSyncChange: (
    change: Pick<SyncChangeItem, 'pillar' | 'resource_type'>,
  ) => boolean;
  readonly onPendingDriveChangeBeforeManager: (change: SyncChangeItem) => void;
}

export interface SessionWarmupAndServicesHandle {
  /** Private `OfflineNotesHydrator` passed only to internal warm-up/refresh hooks. */
  readonly notesHydrator: OfflineNotesHydrator;
  /** Sync invalidation registries composed into `MobileSyncEngine`. */
  readonly syncRegistries: readonly SyncPillarInvalidationRegistry[];
  /** Shared quiet-refresh gate honoring foreground state & Low Power Mode deferral. */
  shouldRunQuietForegroundRefresh(pillar?: string): Promise<boolean>;
  /** Returns whether the given pillar is currently active in the UI shell. */
  isPillarFocused(pillar: string): boolean;
  /**
   * Starts late-attaching foreground services strictly after `queueEngine.start()`
   * and `phase = 'ready'`: `waitingMailReminder`, `registerBackgroundAvailableOffline`,
   * `pushManager`, `localReminders`, Files-provider conflict handoff ingestion,
   * Drive folder snapshot refresh, and 6-App `WarmupCoordinator`.
   */
  startPostReady(): void;
  /** Handles active-tab switches from `UiShellPort.subscribeActiveApp`. */
  onActiveAppChange(app: RuntimeAppId | null): void;
  /** Returns the late-attaching waiting-mail reminder controller once attached. */
  getWaitingMailReminder(): WaitingMailReminderController | null;
  /** Returns the late-attaching local reminders controller once attached. */
  getLocalReminders(): LocalRemindersControllerHandle | null;
  /** Cancels active local & waiting-mail reminders during terminal wipe. */
  cancelActiveReminders(): Promise<void>;
  /** Disposes all services, subscriptions, and timers cleanly. */
  dispose(options?: { readonly isWipe?: boolean }): Promise<void>;
}

/**
 * Owns foreground signed-in session services & 6-App battery-aware warm-up
 * strictly behind the runtime seam:
 * - `waitingMailReminder` (attached strictly after `queueEngine.start()`)
 * - `pushManager` (wired to `backgroundApiClient` so push `502` keeps Instance online)
 * - `localReminders` (reactive, throwing-factory isolated)
 * - `registerBackgroundAvailableOffline` (reading `show_hidden_files` via `getPreferences`)
 * - `FilesProviderConflictIngestor` (on session start & foreground return)
 * - Private `notesHydrator` & `WarmupCoordinator` (active-tab priority, Mail-last
 *   inactive order, Low Power Mode / `< 20%` unplugged deferral & recovery,
 *   reconnect hydration restart, cache rebuild re-hydration)
 * - Inactive-tab quiet refresh registry & Drive folder snapshot refresher
 */
export function createSessionWarmupAndServices(
  options: CreateSessionWarmupAndServicesOptions,
): SessionWarmupAndServicesHandle {
  const {
    ctx,
    storage,
    stores,
    queueEngine,
    notesStagingStore,
    driveStagingStore,
    getDriveTransferManager,
    getAccessToken,
    getPreferences,
    isAvailableOfflineSyncChange,
    onPendingDriveChangeBeforeManager,
  } = options;
  const { transport, platform, native } = ctx.ports;
  const { clock, filesystem, textFileStore, binaryFileStore } = platform;

  let disposed = false;
  let postReadyStarted = false;
  let cachedShowHiddenFiles = options.initialShowHiddenFiles;
  const disposeAbortController = new AbortController();
  let registerTaskPromise: Promise<boolean> | null = null;

  let waitingMailReminder: WaitingMailReminderController | null = null;
  let detachWaitingReminder: (() => void) | null = null;
  let unregisterAvailableOffline: (() => void) | null = null;
  let unsubscribeQueryCachePrefs: (() => void) | null = null;
  let pushManager: PushManager | null = null;
  let localReminders: LocalRemindersControllerHandle | null = null;
  let detachLocalRemindersFactory: (() => void) | null = null;
  let warmupCoordinator: MobileWarmupCoordinator | null = null;
  let conflictIngestor: FilesProviderConflictIngestor | null = null;
  let conflictIngestorPromise: Promise<FilesProviderConflictIngestor | null> | null = null;

  let detachForegroundServices: (() => void) | null = null;
  let detachReachabilityServices: (() => void) | null = null;
  let detachNetworkHintOnline: (() => void) | null = null;
  let detachCacheRebuild: (() => void) | null = null;

  const syncChangeListeners = new Set<(changes: readonly SyncChangeItem[]) => void>();

  const notesHydrator = createOfflineNotesHydrator({
    cacheStore: storage.cache,
    apiClient: ctx.backgroundApiClient,
    fallbackConcurrency: 2,
    getCapabilities: () => ctx.getCapabilities(),
    now: () => clock.nowIso(),
  });

  const driveSnapshotRefresher: CoalescedDriveSnapshotRefresher =
    createCoalescedDriveSnapshotRefresher({
      getPublisher: () => ctx.session.driveFolderSnapshotPublisher,
    });

  const mePreferencesHash = hashKey(ME_PREFERENCES_QUERY_KEY);
  const drivePreferencesKey = transport.drivePreferencesQueryKey;
  const drivePreferencesHash = drivePreferencesKey ? hashKey(drivePreferencesKey) : null;
  const hasDistinctDrivePrefsKey =
    drivePreferencesHash !== null && drivePreferencesHash !== mePreferencesHash;

  function refreshCachedShowHiddenFromPreferences(): void {
    void getPreferences()
      .then((prefs) => {
        if (!disposed) {
          cachedShowHiddenFiles = prefs.show_hidden_files;
        }
      })
      .catch(() => {
        if (!disposed) {
          cachedShowHiddenFiles = DEFAULT_APP_PREFERENCES.show_hidden_files;
        }
      });
  }

  function getShowHiddenFilesSync(): boolean {
    if (hasDistinctDrivePrefsKey && drivePreferencesKey) {
      const driveVal = readShowHiddenBoolean(ctx.queryClient.getQueryData(drivePreferencesKey));
      if (driveVal !== null) {
        return driveVal;
      }
    }
    const meVal = readShowHiddenBoolean(ctx.queryClient.getQueryData(ME_PREFERENCES_QUERY_KEY));
    if (meVal !== null) {
      return meVal;
    }
    return cachedShowHiddenFiles;
  }

  function isPillarFocused(pillar: string): boolean {
    const normalized = pillar.trim().toLowerCase();
    const shellPillar = mapAppIdToWarmupPillar(ctx.getActiveApp?.() ?? null);
    if (shellPillar !== null) {
      return shellPillar === normalized;
    }
    return isPillarVisibleOnScreen(normalized);
  }

  async function shouldRunQuietForegroundRefresh(pillar?: string): Promise<boolean> {
    if (
      disposed ||
      ctx.signal.aborted ||
      ctx.foregroundBridge.getSnapshot() !== 'foreground' ||
      !transport.runInactiveTabPillarRefresh
    ) {
      return false;
    }
    const coordinator = warmupCoordinator;
    if (coordinator && (await coordinator.shouldDeferInactiveBackfill())) {
      if (isWarmupPillar(pillar)) {
        coordinator.markPillarDeferred(pillar);
      }
      return false;
    }
    return true;
  }

  function emitSyncChangeToReminders(change: SyncChangeItem): void {
    if (disposed || syncChangeListeners.size === 0) {
      return;
    }
    const batch = [change];
    for (const listener of [...syncChangeListeners]) {
      if (!syncChangeListeners.has(listener)) {
        continue;
      }
      try {
        listener(batch);
      } catch {
        // Isolate faulty local-reminders sync listener so delta catch-up continues.
      }
    }
  }

  const prefsRegistry = createPreferencesInvalidationRegistry((change) => {
    if (disposed) {
      return;
    }
    refreshCachedShowHiddenFromPreferences();
    ctx.onPreferencesSyncChange?.(change);
  });

  const pushDeviceRegistry = createPushDeviceInvalidationRegistry((change) => {
    if (disposed) {
      return;
    }
    void pushManager?.onPushDeviceSyncChange(change).catch(() => undefined);
  });

  const handleNotesOrDriveDelta = (qc: QueryClient, change: SyncChangeItem): void => {
    invalidateDefaultQueriesForChange(qc, change);
    if (disposed) {
      return;
    }

    if (isPillarFocused('notes')) {
      notesHydrator.queueSyncChanges([change]);
    } else {
      const coordinator = warmupCoordinator;
      if (!coordinator) {
        notesHydrator.queueSyncChanges([change]);
      } else {
        void coordinator.shouldDeferInactiveBackfill().then((defer) => {
          if (disposed || ctx.signal.aborted) {
            return;
          }
          if (defer && !isPillarFocused('notes')) {
            const normalizedResource = change.resource_type.trim().toLowerCase();
            if (normalizedResource !== 'storage' && normalizedResource !== 'trash_item') {
              coordinator.markPillarDeferred('notes');
            }
          } else {
            notesHydrator.queueSyncChanges([change]);
          }
        });
      }
    }

    if (isAvailableOfflineSyncChange(change)) {
      const manager = getDriveTransferManager();
      if (manager) {
        void manager.syncFromDriveChanges([change]).catch(() => undefined);
      } else {
        onPendingDriveChangeBeforeManager(change);
      }
    }

    void ctx.filesProvider.notifyDriveChanges([change]).catch(() => undefined);

    if (change.pillar.trim().toLowerCase() === 'drive') {
      driveSnapshotRefresher.schedule(
        { instanceUrl: ctx.scope.instanceUrl, userId: ctx.scope.userId },
        ctx.session.apiClient,
      );
    }

    ctx.onDriveOrNotesSyncChange?.(change);
  };

  const notesAndDriveRegistry: SyncPillarInvalidationRegistry = {
    notes: handleNotesOrDriveDelta,
    drive: handleNotesOrDriveDelta,
  };

  const handleReminderPillarDelta = (qc: QueryClient, change: SyncChangeItem): void => {
    invalidateDefaultQueriesForChange(qc, change);
    emitSyncChangeToReminders(change);
  };

  const localRemindersSyncRegistry: SyncPillarInvalidationRegistry = {
    mail: handleReminderPillarDelta,
    calendar: handleReminderPillarDelta,
    tasks: handleReminderPillarDelta,
    notifications: handleReminderPillarDelta,
    // `prefsRegistry` already handles default `settings` query invalidation.
    settings: (_qc, change) => {
      emitSyncChangeToReminders(change);
    },
  };

  const makeInactiveRefreshHandler = (pillar: WarmupPillar) => {
    return async ({
      changes,
      signal,
    }: {
      readonly changes: readonly SyncChangeItem[];
      readonly signal: AbortSignal;
    }): Promise<void> => {
      if (disposed || ctx.signal.aborted || !transport.runInactiveTabPillarRefresh) {
        return;
      }
      await transport.runInactiveTabPillarRefresh({
        pillar,
        changes,
        signal,
        apiClient: ctx.backgroundApiClient,
        cacheStore: storage.cache,
        stores,
        queryClient: ctx.queryClient,
        queueEngine,
        notesStagingStore,
        notesHydrator,
        capabilities: ctx.getCapabilities(),
        instanceUrl: ctx.scope.instanceUrl,
        getAccessToken,
        fetchImpl: transport.fetchImpl,
        protocolRevision: ctx.protocolRevision,
      });
    };
  };

  const makePillarReconcileHandler = (pillar: WarmupPillar) => {
    return async (change: SyncChangeItem, queryClient: QueryClient): Promise<boolean | void> => {
      if (disposed || ctx.signal.aborted) {
        return false;
      }
      if (pillar === 'tasks') {
        // Tasks reconciliation runs once per delta batch via `stores.reconcileSyncChanges` (#1696).
        return undefined;
      }
      if (pillar === 'drive') {
        const resourceType = change.resource_type.trim().toLowerCase();
        if (resourceType === 'storage' || resourceType === 'trash_item') {
          return false;
        }
      }
      if (!transport.reconcilePillarCacheChange) {
        return undefined;
      }
      return transport.reconcilePillarCacheChange({
        pillar,
        change,
        cacheStore: storage.cache,
        stores,
        queryClient,
      });
    };
  };

  const inactiveTabInvalidation: InactiveTabInvalidationRegistryHandle =
    createInactiveTabInvalidationRegistry({
      shouldRunQuietRefresh: (pillar) => shouldRunQuietForegroundRefresh(pillar),
      pillars: {
        calendar: {
          isTabActive: () => isPillarFocused('calendar'),
          reconcile: makePillarReconcileHandler('calendar'),
          refresh: makeInactiveRefreshHandler('calendar'),
        },
        contacts: {
          isTabActive: () => isPillarFocused('contacts'),
          reconcile: makePillarReconcileHandler('contacts'),
          refresh: makeInactiveRefreshHandler('contacts'),
        },
        tasks: {
          isTabActive: () => isPillarFocused('tasks'),
          refresh: makeInactiveRefreshHandler('tasks'),
        },
        drive: {
          isTabActive: () => isPillarFocused('drive'),
          reconcile: makePillarReconcileHandler('drive'),
          refresh: makeInactiveRefreshHandler('drive'),
        },
        notes: {
          isTabActive: () => isPillarFocused('notes'),
          reconcile: makePillarReconcileHandler('notes'),
          refresh: makeInactiveRefreshHandler('notes'),
        },
      },
    });

  async function ensureConflictIngestor(): Promise<FilesProviderConflictIngestor | null> {
    if (disposed || ctx.signal.aborted) {
      return null;
    }
    if (conflictIngestor) {
      return conflictIngestor;
    }
    if (!conflictIngestorPromise) {
      conflictIngestorPromise = (async () => {
        const resolvedStore = native.filesProvider.resolveConflictHandoffStore
          ? await Promise.resolve(
              native.filesProvider.resolveConflictHandoffStore(ctx.roots),
            ).catch(() => null)
          : createFilesProviderConflictHandoffStore({
              handoffRootDir: resolveFilesProviderConflictHandoffRoot(ctx.roots),
              filesystem,
              textFiles: textFileStore,
              binaryFiles: binaryFileStore,
            });
        if (!resolvedStore || disposed || ctx.signal.aborted) {
          return null;
        }
        const ingestor = createFilesProviderConflictIngestor({
          store: resolvedStore,
          durableStore: storage.durable,
          driveStagingStore,
          queueEngine,
          binaryFiles: binaryFileStore,
          filesystem,
          pendingUploadsDir: storage.layout.pendingUploadsDir,
        });
        conflictIngestor = ingestor;
        return ingestor;
      })().finally(() => {
        conflictIngestorPromise = null;
      });
    }
    return conflictIngestorPromise;
  }

  function scheduleConflictIngest(): void {
    if (disposed || ctx.signal.aborted) {
      return;
    }
    void ensureConflictIngestor()
      .then((ingestor) => {
        if (!ingestor || disposed || ctx.signal.aborted) {
          return;
        }
        return ingestor.ingestForAccount({
          instanceUrl: ctx.scope.instanceUrl,
          userId: ctx.scope.userId,
        });
      })
      .catch(() => undefined);
  }

  function mountLocalReminders(factory: LocalRemindersFactory | null): void {
    const previous = localReminders;
    localReminders = null;
    if (previous !== null) {
      ctx.updateWorkspace({ localReminders: null });
      try {
        previous.dispose();
      } catch {
        // Isolate a throwing local-reminders teardown so session lifecycle continues.
      }
    }

    if (!factory || disposed || ctx.signal.aborted || !pushManager) {
      return;
    }

    const foregroundSource: ForegroundLifecycleSource = {
      getState: ctx.foregroundBridge.getSnapshot,
      subscribe: ctx.foregroundBridge.subscribe,
    };

    try {
      const handle = factory({
        instanceUrl: ctx.scope.instanceUrl,
        userId: ctx.scope.userId,
        queryClient: ctx.queryClient,
        storage,
        getApiClient: () => ctx.session.apiClient,
        apiClient: ctx.session.apiClient,
        pushManager,
        notificationsAdapter: native.notificationsAdapter,
        foregroundLifecycle: foregroundSource,
        reachability: ctx.reachability,
        subscribeSyncChanges: (listener) => {
          syncChangeListeners.add(listener);
          return () => {
            syncChangeListeners.delete(listener);
          };
        },
      });
      if (disposed || ctx.signal.aborted) {
        try {
          handle.dispose();
        } catch {
          // Ignore disposal error after abort.
        }
        return;
      }
      localReminders = handle;
      ctx.updateWorkspace({ localReminders: handle });
      void handle.refresh({ reason: 'launch' }).catch(() => undefined);
    } catch {
      // Isolate a throwing localRemindersFactory so session startup and other services continue.
    }
  }

  function startPostReady(): void {
    if (disposed || ctx.signal.aborted || postReadyStarted) {
      return;
    }
    postReadyStarted = true;

    // 1. Attach waitingMailReminder strictly AFTER `queueEngine.start()` so
    // pre-existing rows in `durable.db` never trigger a notification permission prompt.
    try {
      const reminder = createWaitingMailReminderController({
        adapter: native.notificationsAdapter,
        clock,
      });
      waitingMailReminder = reminder;
      detachWaitingReminder = reminder.attachToEngine(queueEngine, {
        isOffline: () => {
          const status = ctx.reachability.getState().status;
          return (
            status === 'offline' ||
            status === 'reconnecting' ||
            ctx.reachability.getOsNetworkConnected() === false
          );
        },
      });
      ctx.updateWorkspace({ waitingMailReminder: reminder });
    } catch {
      // Isolate optional post-ready reminder failure so a healthy `ready` session continues.
    }

    // 2. Bind app-wide Available Offline handler reading `show_hidden_files` via `getPreferences`.
    try {
      const driveManager = getDriveTransferManager();
      if (driveManager && transport.registerBackgroundAvailableOffline) {
        unsubscribeQueryCachePrefs = ctx.queryClient.getQueryCache().subscribe((event) => {
          if (disposed) {
            return;
          }
          const queryHash = event.query?.queryHash;
          if (
            queryHash === mePreferencesHash ||
            (drivePreferencesHash !== null && queryHash === drivePreferencesHash)
          ) {
            refreshCachedShowHiddenFromPreferences();
          }
        });
        unregisterAvailableOffline = transport.registerBackgroundAvailableOffline(driveManager, {
          getShowHidden: getShowHiddenFilesSync,
        });
      }
    } catch {
      unsubscribeQueryCachePrefs?.();
      unsubscribeQueryCachePrefs = null;
      unregisterAvailableOffline = null;
    }

    // 3. Kick initial Drive folder snapshot publish & Files-provider conflict ingestion.
    try {
      driveSnapshotRefresher.schedule(
        { instanceUrl: ctx.scope.instanceUrl, userId: ctx.scope.userId },
        ctx.session.apiClient,
      );
    } catch {
      // Isolate snapshot publish scheduling error.
    }
    try {
      scheduleConflictIngest();
    } catch {
      // Isolate conflict handoff scheduling error.
    }

    // 4. Create & start reactive PushManager wired to `backgroundApiClient` so
    // push `502` responses never flip Instance reachability offline (#1461).
    try {
      const activePushManager = createPushManager({
        getApiClient: () => ctx.backgroundApiClient,
        pushBridge: native.pushBridge,
        permissionsAdapter: native.pushPermissions ?? native.notificationsAdapter,
        persistence: createDurablePushManagerPersistence(storage.durable, () => clock.nowIso()),
        getCapabilities: () =>
          ctx.getMeCapabilities?.() ??
          ctx.queryClient.getQueryData<MeCapabilities>(ME_CAPABILITIES_QUERY_KEY) ??
          null,
        ...(native.getPushAppId ? { getAppId: native.getPushAppId } : {}),
        ...(native.getDeviceMetadata
          ? { getDeviceLabel: () => native.getDeviceMetadata!().deviceName }
          : {}),
        ...(native.getTimeZone ? { getTimeZone: native.getTimeZone } : {}),
        clock,
      });
      pushManager = activePushManager;
      ctx.updateWorkspace({ pushManager: activePushManager });
      void activePushManager.start().catch(() => undefined);
    } catch {
      // Isolate optional push manager startup error.
    }

    // 5. Mount localReminders reactively via OsNativePort (isolating throwing factories).
    try {
      mountLocalReminders(native.localRemindersFactory ?? null);
      if (native.subscribeLocalRemindersFactory) {
        detachLocalRemindersFactory = native.subscribeLocalRemindersFactory((nextFactory) => {
          mountLocalReminders(nextFactory);
        });
      }
    } catch {
      // Isolate optional local reminders subscription error.
    }

    // 6. Start 6-App battery-aware WarmupCoordinator (active-tab priority + Mail-last
    // inactive prefetch ordering + Low Power Mode / <20% unplugged deferral).
    let coordinator: MobileWarmupCoordinator | null = null;
    try {
      const runners =
        transport.createWarmupRunners?.({
          scope: ctx.scope,
          apiClient: ctx.session.apiClient,
          backgroundApiClient: ctx.backgroundApiClient,
          cacheStore: storage.cache,
          stores,
          queryClient: ctx.queryClient,
          queueEngine,
          notesStagingStore,
          notesHydrator,
          getCapabilities: () => ctx.getCapabilities(),
          getAccessToken,
          fetchImpl: transport.fetchImpl,
          protocolRevision: ctx.protocolRevision,
          getPreferences,
        }) ?? {};

      coordinator = createMobileWarmupCoordinator({
        runners,
        getActivePillar: () => mapAppIdToWarmupPillar(ctx.getActiveApp?.() ?? null),
        isOnline: () => ctx.reachability.getState().status !== 'offline',
        isForeground: () => ctx.foregroundBridge.getSnapshot() === 'foreground',
        readPowerState: () => platform.readPowerState(),
        inactivePillarOrder: MAIL_LAST_INACTIVE_WARMUP_ORDER,
        now: () => clock.now(),
      });
      warmupCoordinator = coordinator;
    } catch {
      warmupCoordinator = null;
      coordinator = null;
    }

    if (coordinator) {
      const activeCoordinator = coordinator;
      detachCacheRebuild = storage.onCacheRebuild(() => {
        if (!disposed) {
          void activeCoordinator.handleCacheRebuild();
        }
      });
    }

    let lastReachabilityStatus = ctx.reachability.getState().status;
    detachReachabilityServices = ctx.reachability.subscribe((next) => {
      if (disposed) {
        return;
      }
      const prevStatus = lastReachabilityStatus;
      lastReachabilityStatus = next.status;
      const wasOffline = prevStatus === 'offline' || prevStatus === 'reconnecting';
      if (wasOffline && next.status === 'online') {
        void pushManager?.onReconnect().catch(() => undefined);
      }
      if (prevStatus !== 'online' && next.status === 'online') {
        void warmupCoordinator?.handleOnline();
      }
    });

    detachNetworkHintOnline = ctx.reachability.subscribeNetworkHintOnline(() => {
      if (!disposed && ctx.reachability.getState().status !== 'offline') {
        void warmupCoordinator?.handleOnline();
      }
    });

    detachForegroundServices = ctx.foregroundBridge.subscribe((next) => {
      if (disposed) {
        return;
      }
      if (next === 'foreground') {
        scheduleConflictIngest();
        void pushManager?.onForegroundResume().catch(() => undefined);
        void localReminders?.refresh({ reason: 'foreground' }).catch(() => undefined);
        void warmupCoordinator?.handleForegroundResume();
      } else {
        warmupCoordinator?.handleBackground();
      }
    });

    if (warmupCoordinator) {
      if (storage.cacheRebuiltOnOpen) {
        void warmupCoordinator.handleCacheRebuild();
      } else {
        void warmupCoordinator.runSignInHydration();
      }
    }

    // 7. Idempotently register OS background refresh & mail-send task (re-registering
    // automatically if schedule options changed).
    if (ctx.runBackgroundWake) {
      const runWake = ctx.runBackgroundWake;
      const pendingReg = registerRuntimeBackgroundTask({
        adapter: native.backgroundTaskAdapter,
        signal: disposeAbortController.signal,
        defineExecutor: (taskBody) =>
          executeRuntimeBackgroundTask(
            { runBackgroundWake: runWake },
            native.backgroundTaskAdapter,
            taskBody,
          ),
      })
        .catch(() => false)
        .finally(() => {
          if (registerTaskPromise === pendingReg) {
            registerTaskPromise = null;
          }
        });
      registerTaskPromise = pendingReg;
    }
  }

  function onActiveAppChange(app: RuntimeAppId | null): void {
    if (disposed) {
      return;
    }
    const pillar = mapAppIdToWarmupPillar(app);
    if (!pillar) {
      return;
    }
    void warmupCoordinator?.warmActivePillar(pillar);
  }

  async function cancelActiveReminders(): Promise<void> {
    const activeLocal = localReminders;
    const activeWaiting = waitingMailReminder;
    if (activeLocal) {
      await activeLocal.cancelAllLocalReminders().catch(() => undefined);
    }
    if (activeWaiting) {
      await activeWaiting.cancelAll().catch(() => undefined);
    }
  }

  async function dispose(disposeOptions?: { readonly isWipe?: boolean }): Promise<void> {
    if (disposed) {
      return;
    }
    disposed = true;
    disposeAbortController.abort();

    if (registerTaskPromise) {
      await registerTaskPromise.catch(() => false);
      registerTaskPromise = null;
    }

    detachForegroundServices?.();
    detachForegroundServices = null;
    detachReachabilityServices?.();
    detachReachabilityServices = null;
    detachNetworkHintOnline?.();
    detachNetworkHintOnline = null;
    detachCacheRebuild?.();
    detachCacheRebuild = null;
    detachLocalRemindersFactory?.();
    detachLocalRemindersFactory = null;
    detachWaitingReminder?.();
    detachWaitingReminder = null;
    unregisterAvailableOffline?.();
    unregisterAvailableOffline = null;
    unsubscribeQueryCachePrefs?.();
    unsubscribeQueryCachePrefs = null;

    driveSnapshotRefresher.cancel();
    inactiveTabInvalidation.dispose();

    const coordinatorToDispose = warmupCoordinator;
    warmupCoordinator = null;
    coordinatorToDispose?.dispose();

    const localRemindersToDispose = localReminders;
    localReminders = null;
    const waitingToDispose = waitingMailReminder;
    waitingMailReminder = null;
    const pushToDispose = pushManager;
    pushManager = null;

    if (disposeOptions?.isWipe) {
      if (localRemindersToDispose) {
        await localRemindersToDispose.cancelAllLocalReminders().catch(() => undefined);
      }
      if (waitingToDispose) {
        await waitingToDispose.cancelAll().catch(() => undefined);
      }
    }

    try {
      localRemindersToDispose?.dispose();
    } catch {
      // Never let a faulty local-reminders teardown block session cleanup or wipe.
    }
    pushToDispose?.dispose();
    syncChangeListeners.clear();
    conflictIngestor = null;
  }

  return {
    notesHydrator,
    syncRegistries: [
      prefsRegistry,
      pushDeviceRegistry,
      notesAndDriveRegistry,
      localRemindersSyncRegistry,
      inactiveTabInvalidation.registry,
    ],
    shouldRunQuietForegroundRefresh,
    isPillarFocused,
    startPostReady,
    onActiveAppChange,
    getWaitingMailReminder: () => waitingMailReminder,
    getLocalReminders: () => localReminders,
    cancelActiveReminders,
    dispose,
  };
}
