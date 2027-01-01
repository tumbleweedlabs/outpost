import type { CreateAppStoresContext, MobileAppStores } from '../core/runtime/app-stores';
import { createContactsReadThroughStore } from './contacts';
import {
  createStoreCoreBundle,
  createSyncReconcileCoordinator,
  type CreateStoreCoreBundleOptions,
  type DriveTombstoneHook,
  type LegacyBulkReconcilerDelegates,
  type SyncReconcileStoreDelegates,
} from './core';
import { createOfflineSearchStore } from './search';
import { createTasksReadThroughStore } from './tasks';

export * from './contacts';
export * from './core';
export * from './search';
export * from './tasks';

/**
 * Pre-wired optional per-App read-through store slots populated progressively
 * across Specs 12, 14, 15, and 16 (Calendar, Drive, Notes, Email).
 */
export interface OptionalMobileAppStoreSlots {
  readonly mail?: unknown;
  readonly calendar?: unknown;
  readonly drive?: unknown;
  readonly notes?: unknown;
}

export interface CreateMobileAppStoresOptions {
  /** Optional core write-queue and tombstone-fence configuration. */
  readonly core?: CreateStoreCoreBundleOptions;
  /** Optional default chunk size for `reconcileSyncChanges` transactions. */
  readonly defaultChunkSize?: number;
  /** Pre-wired optional per-App store reconciliation delegates (Specs 12, 14–16). */
  readonly storeDelegates?: SyncReconcileStoreDelegates;
  /**
   * Optional injected legacy bulk reconcilers (Mail, Calendar, Drive)
   * composed outside `mobile/src/stores/**` so `stores/**` never imports `sync/`.
   */
  readonly legacyBulkReconcilers?: LegacyBulkReconcilerDelegates;
  /** Optional static Drive in-flight full-tree prefetch tombstone hook (Spec 14). */
  readonly onDriveTombstones?: DriveTombstoneHook;
  /** Optional observer for non-disk-full background cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
  /** Pre-wired optional per-App read-through store instances (Specs 12, 14–16). */
  readonly appStores?: OptionalMobileAppStoreSlots;
}

/**
 * Assembles an isolated, session-scoped `MobileAppStores` bundle for one
 * `(Instance, User)` workspace (`ADR-0036`), wiring `StoreCoreBundle`,
 * `stores.search`, `stores.tasks`, `stores.contacts`,
 * `stores.reconcileSyncChanges`, and `stores.markSyncTombstones`.
 */
export function createMobileAppStores(
  ctx: CreateAppStoresContext,
  options?: CreateMobileAppStoresOptions,
): MobileAppStores {
  const onBackgroundError = options?.core?.onBackgroundError ?? options?.onBackgroundError;
  const coreOptions: CreateStoreCoreBundleOptions | undefined =
    options?.core || onBackgroundError
      ? {
          ...options?.core,
          ...(onBackgroundError ? { onBackgroundError } : {}),
        }
      : undefined;

  const core = createStoreCoreBundle(ctx, coreOptions);
  const search = createOfflineSearchStore({ cache: core.cache });
  const tasks = createTasksReadThroughStore({
    core,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    getPreferences: ctx.getPreferences,
    ...(onBackgroundError ? { onBackgroundError } : {}),
  });
  const contacts = createContactsReadThroughStore({
    core,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    getCapabilities: ctx.getCapabilities,
    ...(onBackgroundError ? { onBackgroundError } : {}),
  });

  const coordinator = createSyncReconcileCoordinator({
    cache: core.cache,
    queue: core.queue,
    fences: core.fences,
    onDiskFull: ctx.onDiskFull,
    teardownSignal: core.teardownSignal,
    defaultChunkSize: options?.defaultChunkSize,
    storeDelegates: {
      ...options?.storeDelegates,
      tasks: options?.storeDelegates?.tasks ?? tasks.reconcileSyncChanges,
      contacts: options?.storeDelegates?.contacts ?? contacts.reconcileSyncChanges,
    },
    legacyBulkReconcilers: options?.legacyBulkReconcilers,
    onDriveTombstones: options?.onDriveTombstones,
  });

  const appStores = options?.appStores;
  const stores: MobileAppStores = {
    search,
    tasks,
    contacts,
    reconcileSyncChanges: (changes, reconcileOptions) =>
      coordinator.reconcileSyncChanges(changes, reconcileOptions),
    markSyncTombstones: (changes) => coordinator.markSyncTombstones(changes),
    ...(appStores?.mail !== undefined ? { mail: appStores.mail } : {}),
    ...(appStores?.calendar !== undefined ? { calendar: appStores.calendar } : {}),
    ...(appStores?.drive !== undefined ? { drive: appStores.drive } : {}),
    ...(appStores?.notes !== undefined ? { notes: appStores.notes } : {}),
  };

  return Object.freeze(stores);
}
