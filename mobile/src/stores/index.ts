import type { CreateAppStoresContext, MobileAppStores } from '../core/runtime/app-stores';
import { createCalendarReadThroughStore } from './calendar';
import { createContactsReadThroughStore } from './contacts';
import {
  createStoreCoreBundle,
  createSyncReconcileCoordinator,
  type CreateStoreCoreBundleOptions,
  type DriveLiveUpsertHook,
  type DriveTombstoneHook,
  type LegacyBulkReconcilerDelegates,
  type SyncReconcileStoreDelegates,
} from './core';
import { createDriveReadThroughStore, type DriveReadThroughStore } from './drive';
import { createMailReadThroughStore } from './mail';
import {
  createNotesReadThroughStore,
  type NotesReadThroughStore,
  type NotesReadThroughStoreDeps,
} from './notes';
import { createOfflineSearchStore } from './search';
import { createTasksReadThroughStore } from './tasks';

export * from './calendar';
export * from './contacts';
export * from './core';
export * from './drive';
export * from './mail';
export * from './notes';
export * from './search';
export * from './tasks';

export interface CreateMobileAppStoresOptions {
  /** Optional core write-queue and tombstone-fence configuration. */
  readonly core?: CreateStoreCoreBundleOptions;
  /** Optional default chunk size for `reconcileSyncChanges` transactions. */
  readonly defaultChunkSize?: number;
  /** Optional per-App store reconciliation delegate overrides (primarily for testing). */
  readonly storeDelegates?: SyncReconcileStoreDelegates;
  /**
   * Optional injected legacy bulk reconcilers retained until coordinator cutover (#1801).
   * Automatically skipped for any App with a wired `storeDelegates[app]` delegate.
   */
  readonly legacyBulkReconcilers?: LegacyBulkReconcilerDelegates;
  /** Optional static Drive in-flight full-tree prefetch tombstone hook (Spec 14). */
  readonly onDriveTombstones?: DriveTombstoneHook;
  /** Optional static Drive in-flight full-tree prefetch live-upsert hook (Spec 14). */
  readonly onDriveLiveUpserts?: DriveLiveUpsertHook;
  /** Optional observer for non-disk-full background cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
  /** Optional Notes store hydration configuration overrides (e.g., byte budget or concurrency in tests). */
  readonly notes?: Pick<
    NotesReadThroughStoreDeps,
    'maxBytes' | 'batchSize' | 'fallbackConcurrency'
  >;
}

/**
 * Assembles an isolated, session-scoped `MobileAppStores` bundle for one
 * `(Instance, User)` workspace (`ADR-0036`), wiring `StoreCoreBundle`,
 * `stores.search`, `stores.calendar`, `stores.tasks`, `stores.contacts`,
 * `stores.drive`, `stores.notes`, `stores.mail`, `stores.reconcileSyncChanges`,
 * and `stores.markSyncTombstones`.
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
  const calendar = createCalendarReadThroughStore({
    core,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    getCapabilities: ctx.getCapabilities,
    getPreferences: ctx.getPreferences,
    ...(onBackgroundError ? { onBackgroundError } : {}),
  });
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
  const mail = createMailReadThroughStore({
    core,
    userId: ctx.scope.userId,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    httpTransport: ctx.httpTransport,
    getCapabilities: ctx.getCapabilities,
    getPreferences: ctx.getPreferences,
    registerSessionTeardown: ctx.registerSessionTeardown,
    ...(onBackgroundError ? { onBackgroundError } : {}),
  });

  let driveRef: DriveReadThroughStore | null = null;
  let notesRef: NotesReadThroughStore | null = null;
  const coordinator = createSyncReconcileCoordinator({
    cache: core.cache,
    queue: core.queue,
    fences: core.fences,
    onDiskFull: ctx.onDiskFull,
    teardownSignal: core.teardownSignal,
    defaultChunkSize: options?.defaultChunkSize,
    storeDelegates: {
      ...options?.storeDelegates,
      mail: options?.storeDelegates?.mail ?? mail.reconcileSyncChanges,
      calendar: options?.storeDelegates?.calendar ?? calendar.reconcileSyncChanges,
      tasks: options?.storeDelegates?.tasks ?? tasks.reconcileSyncChanges,
      contacts: options?.storeDelegates?.contacts ?? contacts.reconcileSyncChanges,
      drive:
        options?.storeDelegates?.drive ??
        ((change, context) => driveRef!.reconcileSyncChanges(change, context)),
      notes:
        options?.storeDelegates?.notes ??
        ((change, context) => notesRef!.reconcileSyncChanges(change, context)),
    },
    legacyBulkReconcilers: options?.legacyBulkReconcilers,
    onDriveTombstones: options?.onDriveTombstones,
    onDriveLiveUpserts: options?.onDriveLiveUpserts,
  });

  const drive = createDriveReadThroughStore({
    core,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    getCapabilities: ctx.getCapabilities,
    getPreferences: ctx.getPreferences,
    ...(onBackgroundError ? { onBackgroundError } : {}),
    registerDriveTombstoneHook: (hook) => coordinator.registerDriveTombstoneHook(hook),
    registerDriveLiveUpsertHook: (hook) => coordinator.registerDriveLiveUpsertHook(hook),
    registerSessionTeardown: ctx.registerSessionTeardown,
    onNotePathsRewritten: (noteIds, writeToken) => {
      const notesStore = notesRef;
      if (notesStore) {
        // Record a commit-time token (>= writeToken) so even a Notes hydration batch
        // started during an in-flight Drive folder rename replay cannot revert the
        // rewritten descendant Note path.
        notesStore.recordExternalNoteWrite(
          noteIds,
          Math.max(writeToken, notesStore.captureFenceToken()),
        );
      }
    },
  });
  driveRef = drive;

  const notes = createNotesReadThroughStore({
    core,
    apiClient: ctx.apiClient,
    backgroundApiClient: ctx.backgroundApiClient,
    getCapabilities: ctx.getCapabilities,
    lookupKnownNonNoteDriveIds: drive.lookupKnownNonNoteDriveIds,
    registerSessionTeardown: ctx.registerSessionTeardown,
    ...(options?.notes?.maxBytes !== undefined ? { maxBytes: options.notes.maxBytes } : {}),
    ...(options?.notes?.batchSize !== undefined ? { batchSize: options.notes.batchSize } : {}),
    ...(options?.notes?.fallbackConcurrency !== undefined
      ? { fallbackConcurrency: options.notes.fallbackConcurrency }
      : {}),
    ...(onBackgroundError ? { onBackgroundError } : {}),
  });
  notesRef = notes;

  const stores: MobileAppStores = {
    search,
    calendar,
    tasks,
    contacts,
    drive,
    notes,
    mail,
    reconcileSyncChanges: (changes, reconcileOptions) =>
      coordinator.reconcileSyncChanges(changes, reconcileOptions),
    markSyncTombstones: (changes) => coordinator.markSyncTombstones(changes),
  };

  return Object.freeze(stores);
}
