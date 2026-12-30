import type { QueryClient } from '@tanstack/react-query';

import type { OutpostAuthStore } from '../../auth/store';
import {
  registerDeviceWipeParticipants,
  type PreFirstPaintAppearanceStore,
  type SessionMetadataStore,
  type UserPhotoCacheStore,
} from '../../auth/wipe';
import { LOCAL_REMINDER_ID_PREFIX } from '../../notifications/local-reminders-seam';
import {
  unregisterBackgroundMailSendTask,
  type BackgroundMailSendTaskAdapter,
} from '../../queue/background-mail-send';
import {
  cancelAllWaitingMailReminders,
  type WaitingReminderNotificationsAdapter,
} from '../../queue/waiting-reminder';
import type { StorageRootPaths } from '../../storage/paths';
import type { QueryCachePersistenceHandle } from '../../storage/query-persistence';
import type { MobileStorage } from '../../storage/storage';
import type { StorageFilesystem } from '../../storage/types';
import type { TerminalWipeCoordinator, TerminalWipeEvent } from '../contracts';
import { resolveNativeTransferStorageDirs } from './helpers';
import type { UiShellPort } from './ports';

/**
 * Runtime dependencies bound into the ordered 4-stage terminal wipe
 * (`credentials -> storage -> cache -> cleanup`).
 */
export interface RuntimeTerminalWipeDeps {
  readonly wipeCoordinator: TerminalWipeCoordinator;
  readonly roots: StorageRootPaths;
  readonly platform: string;
  readonly filesystem: StorageFilesystem;
  readonly queryClient: QueryClient;
  readonly backgroundTaskAdapter: BackgroundMailSendTaskAdapter;
  readonly notificationsAdapter: WaitingReminderNotificationsAdapter;
  readonly getAuthStore: () => OutpostAuthStore | null;
  readonly getActiveStorage?: () => MobileStorage | null;
  readonly clearActiveStorageRef?: () => void;
  readonly getQueryPersistence?: () => QueryCachePersistenceHandle | null;
  /**
   * Stops runtime timers, aborts in-flight profile/photo work, and awaits ALL
   * active and in-flight session teardowns plus registered `registerSessionTeardown`
   * callbacks strictly before storage file deletion runs.
   */
  readonly stopSessionAndTimers: () => Promise<void>;
  /**
   * Resets process-scoped controllers (`appLock`, `driveFolderSnapshotPublisher`,
   * etc.) during the `credentials` stage even if session teardown threw.
   */
  readonly resetProcessControllers: () => Promise<void>;
  /** Optional hook to cancel native `tus` transfers during the `credentials` stage. */
  readonly cancelNativeTransfers?: () => Promise<void>;
  /** Optional hook to cancel live session waiting/local reminders during `cache` stage. */
  readonly cancelActiveReminders?: () => Promise<void>;
  /** Optional hook to clear native durable intake dirs outside `platform.filesystem`. */
  readonly clearDurableIntake?: () => Promise<void>;
  /** Optional hook to clear native share hand-off dirs outside `platform.filesystem`. */
  readonly clearShareHandoff?: () => Promise<void>;
  readonly teardownFilesProvider: () => Promise<void>;
  readonly wipeDevicePushKey: () => Promise<void>;
  readonly clearNotificationsAndBadge: () => Promise<void>;
  readonly appearanceCacheStore: PreFirstPaintAppearanceStore;
  readonly sessionMetadataStore: SessionMetadataStore;
  readonly userPhotoCacheStore: UserPhotoCacheStore;
  /** Optional hook clearing persisted startup/storage diagnostics on terminal wipe. */
  readonly clearStartupStorageErrors?: () => Promise<void>;
  readonly onResetTheme: () => void;
  /**
   * Resets all runtime-owned in-memory state (`userProfile`, `startupStorageErrors`,
   * cached `capabilities`, cached `driveLimits`, `reachabilityTracker`, signed-in
   * transport bundle, `AuthorizedImage` cache).
   */
  readonly resetRuntimeInternals: () => void;
  readonly getUiShell: () => UiShellPort | null;
  readonly runDetachedUiReset?: () => void;
  readonly onAfterWipeEmit: (event: TerminalWipeEvent) => void;
}

/**
 * Registers the runtime's ordered, crash-resilient 4-stage terminal wipe on
 * `TerminalWipeCoordinator`:
 *
 * 1. `credentials` — clear access-token cache, await active & in-flight session
 *    teardowns + `registerSessionTeardown` callbacks, reset process controllers
 *    (`appLock`, `driveFolderSnapshotPublisher`), cancel native transfers,
 *    unregister OS background tasks, clear Keychain/Keystore & shared metadata,
 *    tear down Files provider, wipe hardware push key.
 * 2. `storage` — dispose query persistence, remove active storage file tiers &
 *    scope, remove all iOS/Android native transfer staging directories, wipe all
 *    Outpost storage namespaces, and clear native intake/hand-off hooks.
 * 3. `cache` — cancel & clear foreground `QueryClient`, delete pre-first-paint
 *    Appearance, session metadata, and avatar caches, cancel waiting/local
 *    notifications, and clear delivered OS notifications & badge.
 * 4. `cleanup` — reset UI theme, reset all runtime internals, reset every UI
 *    singleton via `UiShellPort.resetOnWipe()` (or safely via `runDetachedUiReset`
 *    when no `UiShellPort` is attached), and emit the post-wipe runtime snapshot.
 */
export function registerRuntimeTerminalWipe(deps: RuntimeTerminalWipeDeps): () => void {
  const unregisterDeviceWipe = registerDeviceWipeParticipants({
    wipeCoordinator: deps.wipeCoordinator,
    roots: deps.roots,
    filesystem: deps.filesystem,
    getAuthStore: deps.getAuthStore,
    getActiveStorage: deps.getActiveStorage,
    clearActiveStorageRef: deps.clearActiveStorageRef,
    getQueryPersistence: deps.getQueryPersistence,
    getQueryClient: () => deps.queryClient,
    stopEngines: async () => {
      const errors: unknown[] = [];
      try {
        await deps.stopSessionAndTimers();
      } catch (error) {
        errors.push(error);
      }
      try {
        await deps.resetProcessControllers();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Multiple errors stopping runtime engines during wipe');
      }
    },
    ...(deps.cancelNativeTransfers ? { cancelNativeTransfers: deps.cancelNativeTransfers } : {}),
    unregisterBackgroundTasks: async () => {
      await unregisterBackgroundMailSendTask({
        adapter: deps.backgroundTaskAdapter,
      }).catch(() => undefined);
    },
    teardownFilesProvider: deps.teardownFilesProvider,
    wipeDevicePushKey: deps.wipeDevicePushKey,
    getTransferStagingDirs: () => resolveNativeTransferStorageDirs(deps.roots, deps.platform),
    clearDurableIntake: deps.clearDurableIntake ?? (async () => undefined),
    clearShareHandoff: deps.clearShareHandoff ?? (async () => undefined),
    appearanceCacheStore: deps.appearanceCacheStore,
    sessionMetadataStore: deps.sessionMetadataStore,
    userPhotoCacheStore: deps.userPhotoCacheStore,
    cancelPendingNotifications: async () => {
      if (deps.cancelActiveReminders) {
        await deps.cancelActiveReminders().catch(() => undefined);
      }
      if (deps.notificationsAdapter.getAllScheduledNotificationsAsync) {
        const scheduled = await deps.notificationsAdapter
          .getAllScheduledNotificationsAsync()
          .catch(() => []);
        const localReminderIds = scheduled
          .filter((item) => item.identifier.startsWith(LOCAL_REMINDER_ID_PREFIX))
          .map((item) => item.identifier);
        await Promise.allSettled(
          localReminderIds.map((id) =>
            deps.notificationsAdapter.cancelScheduledNotificationAsync(id),
          ),
        );
      }
      await cancelAllWaitingMailReminders(deps.notificationsAdapter).catch(() => undefined);
    },
    clearNotificationsAndBadge: deps.clearNotificationsAndBadge,
    onResetTheme: deps.onResetTheme,
    onWipeComplete: (event) => {
      deps.resetRuntimeInternals();
      try {
        const attachedShell = deps.getUiShell();
        if (attachedShell) {
          attachedShell.resetOnWipe();
        } else {
          deps.runDetachedUiReset?.();
        }
      } finally {
        deps.onAfterWipeEmit(event);
      }
    },
  });

  const unregisterStartupErrors = deps.clearStartupStorageErrors
    ? deps.wipeCoordinator.registerParticipant(
        'runtime-wipe:startup-errors',
        async () => {
          await deps.clearStartupStorageErrors?.().catch(() => undefined);
        },
        { stage: 'cache' },
      )
    : null;

  return () => {
    unregisterStartupErrors?.();
    unregisterDeviceWipe();
  };
}
