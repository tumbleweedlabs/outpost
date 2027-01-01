import type { OutpostApiClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import type { CacheStore } from '../../storage/cache-db';
import type { DiskFullGuard, DiskFullGuardOptions } from '../../storage/disk-full';
import type { DurableStore } from '../../storage/durable-db';
import { createMobileAppStores } from '../../stores';
import type { CalendarReadThroughStore } from '../../stores/calendar';
import type { ContactsReadThroughStore } from '../../stores/contacts';
import type { SyncReconcileCoordinator } from '../../stores/core';
import type { DriveReadThroughStore } from '../../stores/drive';
import type { NotesReadThroughStore } from '../../stores/notes';
import type { OfflineSearchStore } from '../../stores/search';
import type { TasksReadThroughStore } from '../../stores/tasks';

/**
 * Fully resolved `(Instance, User)` workspace scope (ADR-0036).
 * Shared across `ActiveWorkspace`, storage opening, and per-App read-through stores.
 */
export interface WorkspaceScope {
  readonly instanceUrl: string;
  readonly familyId: string;
  readonly userId: string;
}

/**
 * Preference snapshot read by per-App read-through stores and background services.
 * Backed in foreground by the runtime's `QueryClient` cache falling back to `cache.db`
 * persisted snapshots, and on cold headless wakes directly by `cache.db` snapshots
 * with safe defaults.
 */
export interface AppPreferencesSnapshot {
  readonly calendar_timezone: string | null;
  readonly show_hidden_files: boolean;
  readonly mail_conversation_grouping: boolean;
  readonly mail_hidden_views: readonly string[];
}

export const DEFAULT_APP_PREFERENCES: AppPreferencesSnapshot = Object.freeze({
  calendar_timezone: null,
  show_hidden_files: false,
  mail_conversation_grouping: true,
  mail_hidden_views: Object.freeze([]),
});

/**
 * Authenticated HTTP transport details passed to per-App stores that perform
 * direct authenticated fetches (for example Mail safe-HTML and inline-image fetching).
 */
export interface AuthenticatedHttpTransport {
  readonly instanceUrl: string;
  readonly getAccessToken: () => Promise<string | null | undefined> | string | null | undefined;
  readonly fetchImpl: typeof fetch;
  readonly protocolRevision: number;
}

/**
 * Storage handles exposed to `createAppStores(ctx)`.
 * `durable` is optional so headless wakeups that open only `cache.db` can construct
 * read-through stores identically to foreground sessions.
 */
export interface AppStoresStorage {
  readonly cache: CacheStore;
  readonly durable?: DurableStore | null;
}

/**
 * Callback registered by per-App stores to drain store-owned write queues or timers
 * strictly before `storage.close()` and terminal wipe file deletion.
 */
export type SessionTeardownCallback = () => void | Promise<void>;

/**
 * Wave 3 (`#1506`) refined context passed into `createAppStores(ctx)` identically
 * for foreground sessions (`ActiveWorkspace.stores`) and headless background wakeups
 * that open `cache.db`.
 *
 * Intentionally omits `queryClient` (strictly React-free and TanStack-Query-free)
 * and provides a per-run `createDiskFullGuard` factory rather than a single sticky
 * session latch so store writes default to stateless `runWithDiskFullGuard` while
 * batch/prefetch passes create isolated per-run guards.
 */
export interface CreateAppStoresContext {
  readonly scope: WorkspaceScope;
  readonly storage: AppStoresStorage;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly getCapabilities: () => CapabilitySource;
  readonly httpTransport: AuthenticatedHttpTransport;
  readonly createDiskFullGuard: (options?: DiskFullGuardOptions) => DiskFullGuard;
  readonly onDiskFull?: (error: unknown) => void;
  readonly getPreferences: () => Promise<AppPreferencesSnapshot>;
  readonly registerSessionTeardown: (fn: SessionTeardownCallback) => () => void;
  /**
   * Optional signal aborted when session teardown begins so store fetch and
   * chunk loops stop promptly before `registerSessionTeardown` drains active
   * transactions and `storage.close()` runs.
   */
  readonly teardownSignal?: AbortSignal;
}

/**
 * Bundle of per-App read-through stores produced by `createAppStores(ctx)`.
 * Exposes concrete required `search`, `calendar`, `tasks`, `contacts`, `drive`,
 * `notes`, `reconcileSyncChanges`, and `markSyncTombstones` members whenever a
 * session is `ready` (Specs #1685, #1708, #1709, #1710, & #1758), with a
 * pre-wired optional per-App slot for Spec 16 (Email).
 */
export interface MobileAppStores {
  readonly search: OfflineSearchStore;
  readonly calendar: CalendarReadThroughStore;
  readonly tasks: TasksReadThroughStore;
  readonly contacts: ContactsReadThroughStore;
  readonly drive: DriveReadThroughStore;
  readonly notes: NotesReadThroughStore;
  readonly reconcileSyncChanges: SyncReconcileCoordinator['reconcileSyncChanges'];
  readonly markSyncTombstones: SyncReconcileCoordinator['markSyncTombstones'];
  readonly mail?: unknown;
}

export type CreateAppStoresFn = (ctx: CreateAppStoresContext) => MobileAppStores;

/**
 * Default `createAppStores` factory delegating directly to `createMobileAppStores`
 * so foreground and headless store assembly share one single path with zero drift.
 *
 * Note: this core-only default omits the remaining legacy bulk reconciler
 * (Mail); live runtime assembly (`createLiveMobileAppStores` in
 * `core/runtime-live/live-runtime.ts`) composes them outside `stores/` so
 * `stores/**` never imports `sync/`.
 */
export function createDefaultMobileAppStores(ctx: CreateAppStoresContext): MobileAppStores {
  return createMobileAppStores(ctx);
}
