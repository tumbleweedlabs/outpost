import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  createMemoryAuthStoreBridge,
  type MemoryAuthStoreBridge,
  type MemoryAuthStoreBridgeOptions,
} from '../../../modules/outpost-auth-store/src';
import {
  createMemoryOutpostPushBridge,
  type MemoryOutpostPushBridge,
  type MemoryOutpostPushBridgeOptions,
} from '../../../modules/outpost-push/src';
import type {
  LocalNotificationTapSource,
  NavigateToAppOptions,
  NotificationTapEvent,
  NotificationTapRouter,
  NotificationTapToast,
} from '../../notifications/tap-router';
import type {
  ExternalIntentLinkingSource,
  ExternalIntentToast,
} from '../../navigation/external-intent-coordinator';
import type { ComposerSeed } from '../../navigation/composer-bus';
import type { ImportSheetRequest } from '../../imports/import-bus';
import {
  BACKGROUND_TASK_STATUS,
  type BackgroundMailSendTaskAdapter,
  type BackgroundTaskExecutionBody,
  type BackgroundTaskExpirationEvent,
  type BackgroundTaskRegisterOptions,
} from '../../queue/background-mail-send';
import type {
  NotificationPermissionSnapshot,
  ScheduleLocalNotificationRequest,
  ScheduledWaitingNotification,
  WaitingReminderNotificationsAdapter,
} from '../../queue/waiting-reminder';
import type {
  LocalAuthAttemptResult,
  LocalAuthenticator,
  ScreenPrivacyAdapter,
} from '../../security/app-lock';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../../storage/node-sqlite-adapter';
import { DEFAULT_OFFLINE_NOTES_MAX_BYTES } from '../../notes';
import type { StorageRootPaths } from '../../storage/paths';
import type { CalendarReadThroughStore } from '../../stores/calendar';
import type { ContactsReadThroughStore } from '../../stores/contacts';
import type { DriveReadThroughStore } from '../../stores/drive';
import type { MailReadThroughStore } from '../../stores/mail';
import type { NotesReadThroughStore } from '../../stores/notes';
import { buildFts5MatchQuery, type OfflineSearchStore } from '../../stores/search';
import type { TasksReadThroughStore } from '../../stores/tasks';
import type { SyncChangeItem, SyncClock, SyncTimerHandle } from '../../sync/types';
import { UNKNOWN_DEVICE_POWER_STATE, type DevicePowerState } from '../../sync/warmup-coordinator';
import type { ForegroundAppState, ForegroundLifecycleSource } from '../contracts';
import type { MobileAppStores } from './app-stores';
import type {
  DogfoodOtaPort,
  FilesProviderPort,
  InstanceTransportPort,
  LocalPlatformPort,
  MobileWorkspaceRuntimePorts,
  NetworkStatePort,
  NetworkStateSnapshot,
  OsNativePort,
  RuntimeAppId,
  RuntimeAppStateSource,
  RuntimeAppStateStatus,
  UiShellPort,
  UiShellThemeAppearance,
} from './ports';
import {
  createMobileWorkspaceRuntime,
  type CreateMobileWorkspaceRuntimeInternals,
} from './create-runtime';
import type {
  CreateMobileWorkspaceRuntimeOptions,
  MobileWorkspaceRuntime,
  WorkspaceRuntimeSnapshot,
} from './types';

/**
 * Partial overrides accepted by `createTestMobileAppStores` so tests can replace
 * individual store methods while keeping every required `MobileAppStores`
 * contract member populated.
 */
export interface TestMobileAppStoresOverrides {
  readonly search?: Partial<OfflineSearchStore>;
  readonly calendar?: Partial<CalendarReadThroughStore>;
  readonly tasks?: Partial<TasksReadThroughStore>;
  readonly contacts?: Partial<ContactsReadThroughStore>;
  readonly drive?: Partial<DriveReadThroughStore>;
  readonly notes?: Partial<NotesReadThroughStore>;
  readonly mail?: Partial<MailReadThroughStore>;
  readonly reconcileSyncChanges?: MobileAppStores['reconcileSyncChanges'];
  readonly markSyncTombstones?: MobileAppStores['markSyncTombstones'];
}

/**
 * Builds a complete, deterministic, React-free `MobileAppStores` test double
 * with safe no-op/empty defaults for `search`, `calendar`, `tasks`, `contacts`,
 * `drive`, `notes`, `mail`, `reconcileSyncChanges`, and `markSyncTombstones`.
 *
 * Returned store objects are frozen (`Object.freeze`); pass `jest.fn()` via
 * `overrides` instead of calling `jest.spyOn(...)` on them.
 *
 * Strictly excluded from production barrel exports (lives in `test-harness.ts`).
 */
export function createTestMobileAppStores(
  overrides: TestMobileAppStoresOverrides = {},
): MobileAppStores {
  let nextFenceToken = 1;

  const defaultSearch: OfflineSearchStore = {
    searchUnified: async (query) => ({
      query,
      mail: [],
      contacts: [],
      calendar: [],
      tasks: [],
      notes: [],
      drive: [],
    }),
    searchMail: async () => [],
    searchContacts: async () => [],
    searchCalendar: async () => [],
    searchTasks: async () => [],
    searchNotes: async () => [],
    searchDrive: async () => [],
    listCachedCalendars: async () => [],
    buildFts5MatchQuery,
  };
  const search: OfflineSearchStore = Object.freeze({
    ...defaultSearch,
    ...overrides.search,
  });

  const defaultCalendar: CalendarReadThroughStore = {
    readCalendars: async () => [],
    readOccurrencesRange: async () => ({
      items: [],
      incomplete: false,
    }),
    readBirthdaysRange: async () => [],
    readEventDetail: async () => null,
    fetchCalendars: async () => ({
      data: [],
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchOccurrencesRange: async () => ({
      data: {
        items: [],
        incomplete: false,
      },
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchBirthdaysRange: async () => ({
      data: [],
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchEventDetail: async (eventId) => {
      throw new Error(
        `Unexpected calendar.fetchEventDetail(${eventId}) call on createTestMobileAppStores (provide calendar.fetchEventDetail override)`,
      );
    },
    captureFenceToken: () => {
      const token = nextFenceToken;
      nextFenceToken += 1;
      return token;
    },
    captureGeneration: () => 0,
    upsertCachedEventDocuments: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
    }),
    upsertCachedOccurrences: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
    }),
    evictEvents: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedEventIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
    }),
    evictCalendars: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedCalendarIds: [],
      recentItemsRemoved: 0,
      occurrencesDeleted: 0,
      eventsDeleted: 0,
      searchItemsDeleted: 0,
      cachedCalendarsPruned: 0,
    }),
    ingestSearchHits: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      ingestedCount: 0,
      ignoredExistingCount: 0,
      droppedFencedCount: 0,
      droppedTrashedCount: 0,
    }),
    reconcileSyncChanges: async () => undefined,
    prefetchBackground: async (options) => ({
      status: 'completed',
      timezone: options?.timezone ?? 'UTC',
      calendarsCount: 0,
      occurrencesCached: 0,
      eventsHydrated: 0,
      birthdaysCount: 0,
      rangeStart: '',
      rangeEnd: '',
      stoppedOnDiskFull: false,
      aborted: false,
      failedSteps: [],
    }),
    warmReminderPush: async (options) => ({
      status: 'completed',
      timezone: options.timezone ?? 'UTC',
      reference: options.reference,
      resolvedEventId: null,
      resolvedOccurrence: null,
      notificationResolved: false,
      eventCached: false,
      calendarsCount: 0,
      occurrencesCached: 0,
      eventsHydrated: 0,
      birthdaysCount: 0,
      rangeStart: '',
      rangeEnd: '',
      stoppedOnDiskFull: false,
      aborted: false,
      failedSteps: [],
    }),
  };
  const calendar: CalendarReadThroughStore = Object.freeze({
    ...defaultCalendar,
    ...overrides.calendar,
  });

  const defaultTasks: TasksReadThroughStore = {
    readStages: async () => [],
    readCounts: async () => null,
    readTags: async () => [],
    readView: async () => [],
    readArchivePage1: async () => ({
      items: [],
      has_more: false,
      next_cursor: null,
    }),
    readTask: async () => null,
    readSubtasks: async () => [],
    readTasksByStage: async () => [],
    readCalendarRange: async () => [],
    fetchStages: async () => ({
      data: [],
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchCounts: async () => ({
      data: {
        due_today_count: 0,
        overdue_count: 0,
        today_count: 0,
        upcoming_count: 0,
      },
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchTags: async () => ({
      data: [],
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchView: async () => ({
      data: [],
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchPaged: async () => ({
      data: {
        items: [],
        has_more: false,
        next_cursor: null,
      },
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchTask: async ({ idOrRef }) => {
      throw new Error(
        `Unexpected tasks.fetchTask(${idOrRef}) call on createTestMobileAppStores (provide tasks.fetchTask override)`,
      );
    },
    fetchCalendarRange: async () => ({
      data: [],
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    captureFenceToken: () => {
      const token = nextFenceToken;
      nextFenceToken += 1;
      return token;
    },
    captureGeneration: () => 0,
    upsertCachedTasks: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
      skippedStaleCount: 0,
    }),
    projectLocalLifecycle: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      affectedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
    }),
    evictTasks: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
    }),
    evictViewOrder: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      removedCount: 0,
    }),
    ingestSearchHits: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      ingestedCount: 0,
      ignoredExistingCount: 0,
      droppedFencedCount: 0,
    }),
    reconcileSyncChanges: async () => undefined,
    prefetchBackground: async (options) => ({
      status: 'completed',
      timezone: options?.timezone ?? 'UTC',
      stagesCount: 0,
      todayCount: 0,
      upcomingCount: 0,
      allCount: 0,
      archiveCount: 0,
      stoppedOnDiskFull: false,
      aborted: false,
      failedSteps: [],
    }),
    warmReminderPush: async (options) => ({
      status: 'completed',
      timezone: options.timezone ?? 'UTC',
      reference: options.reference,
      resolvedTaskId: null,
      notificationResolved: false,
      taskCached: false,
      stagesCount: 0,
      todayCount: 0,
      upcomingCount: 0,
      stoppedOnDiskFull: false,
      aborted: false,
      failedSteps: [],
    }),
  };
  const tasks: TasksReadThroughStore = Object.freeze({
    ...defaultTasks,
    ...overrides.tasks,
  });

  const defaultContacts: ContactsReadThroughStore = {
    captureFenceToken: () => {
      const token = nextFenceToken;
      nextFenceToken += 1;
      return token;
    },
    captureGeneration: () => 0,
    readAddressBooks: async () => [],
    readGroups: async () => ({}),
    readGroupsIfPresent: async () => null,
    readIndex: async () => ({
      total_count: 0,
      sections: [],
    }),
    readPage: async () => ({
      items: [],
      has_more: false,
      next_cursor: null,
    }),
    readContact: async () => null,
    fetchAddressBooks: async () => ({
      data: [],
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchGroups: async () => ({
      data: {
        groupsByBook: {},
        failedBookIds: [],
      },
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchIndex: async () => ({
      data: {
        total_count: 0,
        sections: [],
      },
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchPage: async () => ({
      data: {
        items: [],
        has_more: false,
        next_cursor: null,
      },
      latestSeq: null,
      cacheCommitted: true,
      cacheWriteOutcome: 'committed',
    }),
    fetchContactDetail: async ({ contactId }) => {
      throw new Error(
        `Unexpected contacts.fetchContactDetail(${contactId}) call on createTestMobileAppStores (provide contacts.fetchContactDetail override)`,
      );
    },
    upsertFromDetail: async (card) => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      contactId: card.id,
      written: false,
      droppedByFence: false,
      droppedAsStale: false,
      indexKeysDeleted: 0,
    }),
    evictContacts: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    }),
    evictAddressBook: async (bookId) => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      bookId,
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    }),
    removeGroup: async (groupId) => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      groupId,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    }),
    projectContactMove: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      movedIds: [],
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    }),
    projectGroupMembership: async (groupId) => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      groupId,
      droppedByFence: false,
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    }),
    setGroupMembers: async (groupId) => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      groupId,
      droppedByFence: false,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    }),
    reconcileObservedContacts: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    }),
    reconcileSyncChanges: async () => undefined,
    prefetchBackground: async () => ({
      status: 'completed',
      booksCount: 0,
      groupsCount: 0,
      contactsCached: 0,
      detailsHydrated: 0,
      detailsSkippedFresh: 0,
      stoppedOnDiskFull: false,
      aborted: false,
      failedSteps: [],
    }),
  };
  const contacts: ContactsReadThroughStore = Object.freeze({
    ...defaultContacts,
    ...overrides.contacts,
  });

  const emptyDriveCacheWrite = {
    status: 'committed' as const,
    committed: true,
    writtenCount: 0,
    fencedDroppedCount: 0,
    staleDroppedCount: 0,
    droppedByFence: false,
  };
  const defaultDrive: DriveReadThroughStore = {
    captureFenceToken: () => {
      const token = nextFenceToken;
      nextFenceToken += 1;
      return token;
    },
    captureGeneration: () => 0,
    readListing: async () => ({
      listing: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
      hasCachedData: false,
    }),
    readFolderChildren: async () => ({
      items: [],
      hasCachedData: false,
    }),
    readTags: async () => null,
    readTagged: async () => ({
      items: [],
      next_cursor: null,
      has_more: false,
      hasCachedData: false,
    }),
    readItem: async () => null,
    readItemsByIds: async () => [],
    readTreeMeta: async () => null,
    readFolderLayout: async () => undefined,
    isFolderListed: async () => false,
    isFoldersOnlyListed: async () => false,
    readParentMap: async () => new Map<string, string | null>(),
    readParentId: async () => undefined,
    lookupKnownNonNoteDriveIds: async () => new Set<string>(),
    fetchListing: async () => ({
      data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
      latestSeq: null,
      cacheWrite: emptyDriveCacheWrite,
    }),
    fetchFolderChildren: async () => ({
      data: [],
      latestSeq: null,
      cacheWrite: emptyDriveCacheWrite,
    }),
    fetchRecursivePage: async () => {
      const listing = { items: [], breadcrumbs: [], has_more: false, next_cursor: null };
      return {
        listing,
        data: listing,
        latestSeq: null,
        cacheWrite: emptyDriveCacheWrite,
      };
    },
    fetchTags: async () => ({
      data: [],
      latestSeq: null,
      cacheWrite: emptyDriveCacheWrite,
    }),
    fetchTagged: async () => ({
      data: { items: [], next_cursor: null, has_more: false },
      latestSeq: null,
      cacheWrite: emptyDriveCacheWrite,
    }),
    fetchItem: async ({ id }) => {
      throw new Error(
        `Unexpected drive.fetchItem(${id}) call on createTestMobileAppStores (provide drive.fetchItem override)`,
      );
    },
    upsertCachedItems: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
    }),
    projectReplayedItem: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
      pathPrefixRewritten: false,
      rewrittenBulkCount: 0,
      rewrittenSearchCount: 0,
      rewrittenNotesCount: 0,
      fallbackApplied: false,
    }),
    evictSubtree: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      bulkDeleted: 0,
      searchDeleted: 0,
      notesDeleted: 0,
      recentItemsRemoved: 0,
      snapshotsUpdated: 0,
      affectedDriveIds: [],
      affectedNoteIds: [],
      deletedFolderPaths: [],
    }),
    markTreeIncomplete: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      written: true,
      droppedByFence: false,
      droppedByStale: false,
    }),
    markFolderListed: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      written: true,
      droppedByFence: false,
      droppedByStale: false,
    }),
    writeFolderLayout: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      written: true,
      droppedByFence: false,
      droppedByStale: false,
    }),
    reconcileSyncChanges: async () => undefined,
    notifyDriveTombstones: () => undefined,
    notifyDriveLiveUpserts: () => undefined,
    prefetchBackground: async () => ({
      strategy: 'recursive',
      treeComplete: false,
      itemsCached: 0,
      foldersVisited: 0,
      recursivePagesFetched: 0,
      deltaChangesReplayed: 0,
      recentCount: 0,
      starredCount: 0,
      tagsCount: 0,
      stoppedOnDiskFull: false,
      aborted: false,
      staleGeneration: false,
      skippedSweepDueToFenceDrop: false,
      failedSteps: [],
    }),
  };
  const drive: DriveReadThroughStore = Object.freeze({
    ...defaultDrive,
    ...overrides.drive,
  });

  const notesMaxBytes = overrides.notes?.maxBytes ?? DEFAULT_OFFLINE_NOTES_MAX_BYTES;
  const makeEmptyNotesCacheWrite = () => ({
    status: 'committed' as const,
    committed: true,
    writtenCount: 0,
    fencedDroppedCount: 0,
    staleDroppedCount: 0,
    droppedByFence: false,
  });
  const makeEmptyNotesHydrateResult = () => ({
    mode: 'batch' as const,
    hydratedIds: [],
    missingIds: [],
    evictedIds: [],
    totalBytes: 0,
    noteCount: 0,
    aborted: false,
  });
  const defaultNotes: NotesReadThroughStore = {
    maxBytes: notesMaxBytes,
    captureFenceToken: () => {
      const token = nextFenceToken;
      nextFenceToken += 1;
      return token;
    },
    captureGeneration: () => 0,
    recordExternalNoteWrite: () => undefined,
    readOfflineSummaries: async () => [],
    readNote: async () => null,
    readNoteForLinkLookup: async () => null,
    readFolderTreeSnapshot: async () => null,
    readScratchpad: async () => null,
    readStorageUsage: async () => ({
      totalBytes: 0,
      noteCount: 0,
      maxBytes: notesMaxBytes,
    }),
    readLastScope: async () => null,
    readLastNoteId: async () => null,
    readRecoveryDraft: async () => null,
    fetchFolderTree: async () => ({
      data: {
        items: [],
        note_counts: [],
        pinned_count: 0,
      },
      latestSeq: null,
      cacheWrite: makeEmptyNotesCacheWrite(),
    }),
    fetchNotesPage: async () => ({
      data: {
        items: [],
        has_more: false,
        next_cursor: null,
      },
      latestSeq: null,
      cacheWrite: makeEmptyNotesCacheWrite(),
    }),
    fetchTags: async () => ({
      data: [],
      latestSeq: null,
      cacheWrite: makeEmptyNotesCacheWrite(),
    }),
    fetchNote: async ({ noteId }) => {
      throw new Error(
        `Unexpected notes.fetchNote(${noteId}) call on createTestMobileAppStores (provide notes.fetchNote override)`,
      );
    },
    fetchScratchpad: async () => ({
      data: {
        content: '',
        etag: '',
      },
      latestSeq: null,
      cacheWrite: makeEmptyNotesCacheWrite(),
    }),
    hydrateAll: async () => makeEmptyNotesHydrateResult(),
    refreshNoteIds: async () => makeEmptyNotesHydrateResult(),
    handleSyncChanges: async () => makeEmptyNotesHydrateResult(),
    queueSyncChanges: () => undefined,
    waitForIdle: async (_options?: { readonly signal?: AbortSignal }) => undefined,
    writeNoteDocument: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      written: false,
      droppedByFence: false,
      droppedByStale: false,
      evictedIds: [],
    }),
    upsertOfflineNotes: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
      evictedIds: [],
    }),
    touchNoteOpened: async () => false,
    setNotesPinned: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      updatedCount: 0,
      droppedByFenceCount: 0,
      droppedByStaleCount: 0,
    }),
    evictNotes: async () => 0,
    projectReplayedNote: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      written: false,
      droppedByFence: false,
      droppedByStale: false,
      versionUpdatedFromResponse: false,
      evictedIds: [],
    }),
    writeScratchpad: async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      written: false,
      droppedByStale: false,
    }),
    createScratchpadOfflineCache: () =>
      Object.freeze({
        captureWriteToken: () => {
          const token = nextFenceToken;
          nextFenceToken += 1;
          return token;
        },
        captureGeneration: () => 0,
        read: async () => null,
        write: async () => undefined,
      }),
    writeLastScope: async () => ({
      ok: true,
      skipped: false,
      value: undefined,
    }),
    writeLastNoteId: async () => ({
      ok: true,
      skipped: false,
      value: undefined,
    }),
    writeRecoveryDraft: async () => ({
      ok: true,
      skipped: false,
      value: undefined,
    }),
    clearRecoveryDraft: async () => ({
      ok: true,
      skipped: false,
      value: undefined,
    }),
    reconcileSyncChanges: async () => undefined,
    prefetchBackground: async () => ({
      foldersCount: 0,
      notesCount: 0,
      tagsCount: 0,
      hydratedNoteIds: [],
      scratchpadRefreshed: false,
      stoppedOnDiskFull: false,
      aborted: false,
      staleGeneration: false,
      failedSteps: [],
    }),
  };
  const notes: NotesReadThroughStore = Object.freeze({
    ...defaultNotes,
    ...overrides.notes,
  });

  const makeEmptyMailCacheWrite = () => ({
    status: 'committed' as const,
    committed: true,
    writtenCount: 0,
    skippedFencedCount: 0,
    skippedStaleCount: 0,
  });
  const makeEmptyMailMetadataWrite = () => ({
    ok: true,
    written: false,
    skippedStale: false,
    stoppedReason: null,
  });
  const defaultMail: MailReadThroughStore = {
    captureFenceToken: () => {
      const token = nextFenceToken;
      nextFenceToken += 1;
      return token;
    },
    captureGeneration: () => 0,

    // 10 metadata readers & writers
    readAccounts: async () => null,
    writeAccounts: async () => makeEmptyMailMetadataWrite(),
    readFolders: async () => null,
    writeFolders: async () => makeEmptyMailMetadataWrite(),
    readViews: async () => null,
    writeViews: async () => makeEmptyMailMetadataWrite(),
    readFollowUpCounts: async () => null,
    writeFollowUpCounts: async () => makeEmptyMailMetadataWrite(),
    readSnoozeCounts: async () => null,
    writeSnoozeCounts: async () => makeEmptyMailMetadataWrite(),
    readVips: async () => null,
    writeVips: async () => makeEmptyMailMetadataWrite(),
    readFollowUps: async () => null,
    writeFollowUps: async () => makeEmptyMailMetadataWrite(),
    readDraftsView: async () => null,
    writeDraftsView: async () => makeEmptyMailMetadataWrite(),
    readScheduled: async () => null,
    writeScheduled: async () => makeEmptyMailMetadataWrite(),
    readOutbox: async () => null,
    writeOutbox: async () => makeEmptyMailMetadataWrite(),

    // 10 metadata fetchers
    fetchAccounts: async () => ({
      data: [],
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),
    fetchFolders: async () => ({
      data: [],
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),
    fetchViews: async () => ({
      data: [],
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),
    fetchFollowUpCounts: async () => ({
      data: { due_count: 0, waiting_count: 0 },
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),
    fetchSnoozeCounts: async () => ({
      data: { conversation_count: 0, message_count: 0 },
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),
    fetchVips: async () => ({
      data: { items: [], resolved_emails: [] },
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),
    fetchFollowUps: async () => ({
      data: { due: [], due_count: 0, waiting: [], waiting_count: 0 },
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),
    fetchDraftsView: async () => ({
      data: { items: [], has_more: false, next_cursor: null, total_count: 0 },
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),
    fetchScheduled: async () => ({
      data: { items: [], has_more: false, next_cursor: null, total_count: 0 },
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),
    fetchOutbox: async () => ({
      data: [],
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),

    // Instant frame-1 local readers
    readListPage: async () => ({
      items: [],
      nextCursor: null,
      hasMore: false,
      totalCount: 0,
    }),
    listCachedConversations: async () => [],
    listCachedMessages: async () => [],
    readCachedConversation: async () => null,
    readCachedMessage: async () => null,
    readConversation: async () => null,
    readMessageDetail: async () => null,
    readMessagesByThread: async () => [],
    readSafeHtml: async () => null,

    // Instance fetch-and-cache operations
    fetchListPage: async () => ({
      page: {
        items: [],
        nextCursor: null,
        hasMore: false,
        totalCount: 0,
      },
      latestSeq: null,
      fromCache: false,
      cacheWrite: makeEmptyMailCacheWrite(),
    }),
    fetchConversation: async ({ threadId }) => {
      throw new Error(
        `Unexpected mail.fetchConversation(${threadId}) call on createTestMobileAppStores (provide mail.fetchConversation override)`,
      );
    },
    fetchMessageDetail: async ({ messageId }) => {
      throw new Error(
        `Unexpected mail.fetchMessageDetail(${messageId}) call on createTestMobileAppStores (provide mail.fetchMessageDetail override)`,
      );
    },
    fetchMessageHtml: async ({ messageId }) => {
      throw new Error(
        `Unexpected mail.fetchMessageHtml(${messageId}) call on createTestMobileAppStores (provide mail.fetchMessageHtml override)`,
      );
    },

    // Local projections, safe-HTML lifecycle, link reconciliation, pruning & evictions
    upsertConversations: async () => ({
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      chunksCommitted: 0,
      stoppedReason: null,
    }),
    upsertMessages: async () => ({
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      chunksCommitted: 0,
      stoppedReason: null,
      migratedLegacyHtmlCount: 0,
      clearedLegacyHtmlCount: 0,
    }),
    saveSafeHtml: async () => ({
      ok: true,
      saved: false,
      location: null,
      rejectedReason: null,
      stoppedReason: null,
    }),
    reconcileFolderLinks: async () => ({
      ok: true,
      removedLinks: 0,
      skippedFenced: false,
      skippedStale: false,
      stoppedReason: null,
    }),
    reconcileConversationViewLinks: async () => ({
      ok: true,
      removedLinks: 0,
      skippedFenced: false,
      skippedStale: false,
      stoppedReason: null,
    }),
    reconcileMessageViewLinks: async () => ({
      ok: true,
      removedLinks: 0,
      skippedFenced: false,
      skippedStale: false,
      stoppedReason: null,
    }),
    pruneBefore: async () => ({
      ok: true,
      deletedMessages: 0,
      deletedConversations: 0,
      deletedLegacyHtmlKeys: 0,
      sweptOrphanLegacyHtmlKeys: 0,
      stoppedReason: null,
    }),
    sweepOrphanedLegacyMailHtml: async () => ({
      ok: true,
      sweptKeys: 0,
      stoppedReason: null,
    }),
    evictConversations: async () => ({
      ok: true,
      deletedConversations: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedMessageIds: [],
      stoppedReason: null,
    }),
    evictMessages: async () => ({
      ok: true,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      stoppedReason: null,
    }),
    evictByThread: async () => ({
      ok: true,
      deletedConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedMessageIds: [],
      stoppedReason: null,
    }),
    evictByFolder: async () => ({
      ok: true,
      deletedConversations: 0,
      survivingConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      deletedThreadIds: [],
      survivingThreadIds: [],
      affectedMessageIds: [],
      stoppedReason: null,
    }),
    evictByAccount: async () => ({
      ok: true,
      deletedConversations: 0,
      deletedMessages: 0,
      searchDeleted: 0,
      recentItemsRemoved: 0,
      deletedLegacyHtmlKeys: 0,
      affectedThreadIds: [],
      affectedMessageIds: [],
      stoppedReason: null,
    }),

    // FTS5 search indexing
    upsertSearchItems: async () => ({
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      evictedByCapCount: 0,
      chunksCommitted: 0,
      stoppedReason: null,
    }),
    upsertSearchFromConversations: async () => ({
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      evictedByCapCount: 0,
      chunksCommitted: 0,
      stoppedReason: null,
    }),
    upsertSearchFromMessages: async () => ({
      ok: true,
      writtenCount: 0,
      skippedFencedCount: 0,
      skippedStaleCount: 0,
      evictedByCapCount: 0,
      chunksCommitted: 0,
      stoppedReason: null,
    }),

    // Phase 1 sync reconciliation delegate
    reconcileSyncChanges: async () => undefined,

    // Background prefetch & visible-push warming
    prefetchBackground: async (options) => ({
      budget: options?.budget ?? 'full',
      accountsProcessed: 0,
      foldersScanned: 0,
      mailViewsPrefetched: 0,
      conversationsCached: 0,
      messagesCached: 0,
      safeHtmlCached: 0,
      skippedUnsafeHtmlCount: 0,
      prunedConversations: 0,
      prunedMessages: 0,
      sweptOrphanLegacyHtmlKeys: 0,
      stoppedOnDiskFull: false,
      aborted: false,
      staleGeneration: false,
      failedSteps: [],
    }),
    warmNewMailPush: async (options) => ({
      status: 'completed',
      reference: options.reference,
      resolvedMessageId: null,
      resolvedThreadId: null,
      notificationResolved: false,
      inboxSynced: false,
      conversationsCached: 0,
      messagesCached: 0,
      safeHtmlCached: 0,
      skippedUnsafeHtmlCount: 0,
      stoppedOnDiskFull: false,
      aborted: false,
      staleGeneration: false,
      failedSteps: [],
    }),
    warmFollowUpPush: async (options) => ({
      status: 'completed',
      reference: options.reference,
      resolvedFollowUpId: null,
      resolvedMessageId: null,
      resolvedThreadId: null,
      notificationResolved: false,
      followUpsSynced: false,
      conversationsCached: 0,
      messagesCached: 0,
      safeHtmlCached: 0,
      skippedUnsafeHtmlCount: 0,
      stoppedOnDiskFull: false,
      aborted: false,
      staleGeneration: false,
      failedSteps: [],
    }),
  };
  const mail: MailReadThroughStore = Object.freeze({
    ...defaultMail,
    ...overrides.mail,
  });

  const reconcileSyncChanges: MobileAppStores['reconcileSyncChanges'] =
    overrides.reconcileSyncChanges ??
    (async () => ({
      ok: true,
      skipped: false,
      stoppedReason: null,
      processedCount: 0,
      chunksCommitted: 0,
      mailEvicted: 0,
      contactsEvicted: 0,
      calendarEvicted: 0,
      tasksEvicted: 0,
      notesEvicted: 0,
      driveEvicted: 0,
      recentItemsRemoved: 0,
      mailAffectedThreadIds: [],
    }));

  const markSyncTombstones: MobileAppStores['markSyncTombstones'] =
    overrides.markSyncTombstones ??
    (() => {
      const markEpoch = nextFenceToken;
      nextFenceToken += 1;
      return {
        markEpoch,
        markedCount: 0,
        notifiedDriveIds: new Set<string>(),
        alreadyMarked: true,
      };
    });

  return Object.freeze({
    search,
    calendar,
    tasks,
    contacts,
    drive,
    notes,
    mail,
    reconcileSyncChanges,
    markSyncTombstones,
  });
}

/**
 * Deferred promise helper for deterministic, zero-sleep async coordination in tests.
 */
export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
  readonly isSettled: () => boolean;
}

export function createDeferred<T = void>(): Deferred<T> {
  let settled = false;
  let resolveFn!: (value: T | PromiseLike<T>) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = (value) => {
      settled = true;
      resolve(value);
    };
    rejectFn = (reason) => {
      settled = true;
      reject(reason);
    };
  });
  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
    isSettled: () => settled,
  };
}

/**
 * Flushes pending microtask turns deterministically with zero wall-clock sleeps.
 */
export async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

interface ScheduledFakeTimer {
  readonly id: number;
  readonly runAtMs: number;
  readonly callback: () => void;
}

/**
 * Deterministic injectable `SyncClock` with zero wall-clock waits.
 */
export interface FakeSyncClock extends SyncClock {
  setNow(epochMs: number): void;
  advanceBy(ms: number): Promise<void>;
  advanceBySync(ms: number): void;
  pendingTimerCount(): number;
  nextTimerDelayMs(): number | null;
}

export function createFakeSyncClock(
  initialEpochMs = Date.parse('2026-01-15T12:00:00.000Z'),
): FakeSyncClock {
  let currentMs = initialEpochMs;
  let nextId = 1;
  const timers = new Map<number, ScheduledFakeTimer>();

  function popNextDueTimer(targetMs: number): ScheduledFakeTimer | null {
    let earliest: ScheduledFakeTimer | null = null;
    for (const timer of timers.values()) {
      if (timer.runAtMs > targetMs) {
        continue;
      }
      if (
        earliest === null ||
        timer.runAtMs < earliest.runAtMs ||
        (timer.runAtMs === earliest.runAtMs && timer.id < earliest.id)
      ) {
        earliest = timer;
      }
    }
    if (earliest) {
      timers.delete(earliest.id);
    }
    return earliest;
  }

  return {
    now: () => currentMs,
    nowIso: () => new Date(currentMs).toISOString(),
    setTimeout(callback: () => void, delayMs: number): SyncTimerHandle {
      const id = nextId;
      nextId += 1;
      const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
      timers.set(id, {
        id,
        runAtMs: currentMs + safeDelay,
        callback,
      });
      return id as unknown as SyncTimerHandle;
    },
    clearTimeout(handle: SyncTimerHandle): void {
      timers.delete(handle as unknown as number);
    },
    setNow(epochMs: number): void {
      currentMs = epochMs;
    },
    advanceBySync(ms: number): void {
      const targetMs = currentMs + Math.max(0, ms);
      for (;;) {
        const next = popNextDueTimer(targetMs);
        if (!next) {
          break;
        }
        currentMs = Math.max(currentMs, next.runAtMs);
        next.callback();
      }
      currentMs = targetMs;
    },
    async advanceBy(ms: number): Promise<void> {
      const targetMs = currentMs + Math.max(0, ms);
      for (;;) {
        const next = popNextDueTimer(targetMs);
        if (!next) {
          break;
        }
        currentMs = Math.max(currentMs, next.runAtMs);
        next.callback();
        await flushMicrotasks(4);
      }
      currentMs = targetMs;
      await flushMicrotasks(4);
    },
    pendingTimerCount: () => timers.size,
    nextTimerDelayMs(): number | null {
      let earliestRunAt: number | null = null;
      for (const timer of timers.values()) {
        if (earliestRunAt === null || timer.runAtMs < earliestRunAt) {
          earliestRunAt = timer.runAtMs;
        }
      }
      return earliestRunAt === null ? null : Math.max(0, earliestRunAt - currentMs);
    },
  };
}

export interface TestForegroundLifecycleController extends ForegroundLifecycleSource {
  setState(next: ForegroundAppState): void;
  getListenerCount(): number;
}

export function createTestForegroundLifecycle(
  initial: ForegroundAppState = 'foreground',
): TestForegroundLifecycleController {
  let state: ForegroundAppState = initial;
  const listeners = new Set<(next: ForegroundAppState) => void>();

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setState(next) {
      if (state === next) {
        return;
      }
      state = next;
      for (const listener of [...listeners]) {
        if (listeners.has(listener)) {
          listener(next);
        }
      }
    },
    getListenerCount: () => listeners.size,
  };
}

export interface TestAppStateSourceController extends RuntimeAppStateSource {
  setState(next: RuntimeAppStateStatus): void;
  getListenerCount(): number;
}

export function createTestAppStateSource(
  initial: RuntimeAppStateStatus = 'active',
): TestAppStateSourceController {
  let state: RuntimeAppStateStatus = initial;
  const listeners = new Set<(next: RuntimeAppStateStatus) => void>();

  return {
    getCurrentState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setState(next) {
      if (state === next) {
        return;
      }
      state = next;
      for (const listener of [...listeners]) {
        if (listeners.has(listener)) {
          listener(next);
        }
      }
    },
    getListenerCount: () => listeners.size,
  };
}

export interface TestLinkingSourceController extends ExternalIntentLinkingSource {
  emitUrl(url: string): void;
  setInitialUrl(url: string | null): void;
  getListenerCount(): number;
}

export function createTestLinkingSource(
  initialUrl: string | null = null,
): TestLinkingSourceController {
  let currentInitialUrl = initialUrl;
  const listeners = new Set<(event: { readonly url: string }) => void>();

  return {
    async getInitialURL() {
      return currentInitialUrl;
    },
    addEventListener(_type, listener) {
      listeners.add(listener);
      return {
        remove() {
          listeners.delete(listener);
        },
      };
    },
    emitUrl(url) {
      for (const listener of [...listeners]) {
        if (listeners.has(listener)) {
          listener({ url });
        }
      }
    },
    setInitialUrl(url) {
      currentInitialUrl = url;
    },
    getListenerCount: () => listeners.size,
  };
}

export interface TestLocalNotificationTapSourceController extends LocalNotificationTapSource {
  emitTap(event: NotificationTapEvent): void;
  setInitialTap(event: NotificationTapEvent | null): void;
  getListenerCount(): number;
}

export function createTestLocalNotificationTapSource(
  initialTap: NotificationTapEvent | null = null,
): TestLocalNotificationTapSourceController {
  let currentInitialTap = initialTap;
  const listeners = new Set<(event: NotificationTapEvent) => void>();

  return {
    async getLastNotificationTap() {
      return currentInitialTap;
    },
    addNotificationTapListener(listener) {
      listeners.add(listener);
      return {
        remove() {
          listeners.delete(listener);
        },
      };
    },
    emitTap(event) {
      for (const listener of [...listeners]) {
        if (listeners.has(listener)) {
          listener(event);
        }
      }
    },
    setInitialTap(event) {
      currentInitialTap = event;
    },
    getListenerCount: () => listeners.size,
  };
}

export interface TestNetworkPortController extends NetworkStatePort {
  setState(next: Partial<NetworkStateSnapshot>): void;
  getCurrentState(): NetworkStateSnapshot;
  getListenerCount(): number;
}

export function createTestNetworkPort(
  initial: Partial<NetworkStateSnapshot> = {},
): TestNetworkPortController {
  let state: NetworkStateSnapshot = {
    isConnected: initial.isConnected ?? true,
    isInternetReachable: initial.isInternetReachable ?? true,
    kind: initial.kind ?? 'wifi',
  };
  const listeners = new Set<(next: NetworkStateSnapshot) => void>();

  return {
    async getState(): Promise<NetworkStateSnapshot> {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setState(next) {
      state = { ...state, ...next };
      for (const listener of [...listeners]) {
        if (listeners.has(listener)) {
          listener(state);
        }
      }
    },
    getCurrentState: () => state,
    getListenerCount: () => listeners.size,
  };
}

export interface TestBackgroundTaskAdapterController extends BackgroundMailSendTaskAdapter {
  setStatus(status: number): void;
  emitExpiration(event?: BackgroundTaskExpirationEvent): void;
  getRegisteredTasks(): ReadonlyMap<string, BackgroundTaskRegisterOptions | undefined>;
  getExpirationListenerCount(): number;
  invokeDefinedTask(taskName: string, body?: BackgroundTaskExecutionBody): Promise<number>;
}

export function createTestBackgroundTaskAdapter(
  initialStatus: number = BACKGROUND_TASK_STATUS.Available,
): TestBackgroundTaskAdapterController {
  let status = initialStatus;
  const defined = new Map<string, (body?: BackgroundTaskExecutionBody) => Promise<number>>();
  const registered = new Map<string, BackgroundTaskRegisterOptions | undefined>();
  const expirationListeners = new Set<(event?: BackgroundTaskExpirationEvent) => void>();

  return {
    defineTask(taskName, executor) {
      defined.set(taskName, executor);
    },
    isTaskDefined(taskName) {
      return defined.has(taskName);
    },
    async getStatusAsync() {
      return status;
    },
    async isTaskRegisteredAsync(taskName) {
      return registered.has(taskName);
    },
    async getTaskOptionsAsync(taskName) {
      return registered.get(taskName) ?? null;
    },
    async registerTaskAsync(taskName, options) {
      registered.set(taskName, options);
    },
    async unregisterTaskAsync(taskName) {
      registered.delete(taskName);
    },
    addExpirationListener(listener) {
      expirationListeners.add(listener);
      return {
        remove() {
          expirationListeners.delete(listener);
        },
      };
    },
    setStatus(nextStatus) {
      status = nextStatus;
    },
    emitExpiration(event) {
      for (const listener of [...expirationListeners]) {
        if (expirationListeners.has(listener)) {
          listener(event);
        }
      }
    },
    getRegisteredTasks: () => registered,
    getExpirationListenerCount: () => expirationListeners.size,
    async invokeDefinedTask(taskName, body) {
      const executor = defined.get(taskName);
      if (!executor) {
        throw new Error(`Background task "${taskName}" is not defined`);
      }
      return executor(body);
    },
  };
}

export interface TestNotificationsAdapterController extends WaitingReminderNotificationsAdapter {
  setPermissions(next: NotificationPermissionSnapshot): void;
  getScheduled(): readonly ScheduleLocalNotificationRequest[];
  getCancelledIds(): readonly string[];
  getCancelAllCount(): number;
  getPermissionRequestCount(): number;
}

export function createTestNotificationsAdapter(
  initialPermissions: NotificationPermissionSnapshot = { granted: true },
): TestNotificationsAdapterController {
  let permissions = initialPermissions;
  const scheduled = new Map<string, ScheduleLocalNotificationRequest>();
  const cancelledIds: string[] = [];
  let cancelAllCount = 0;
  let permissionRequestCount = 0;

  return {
    async getPermissionsAsync() {
      return permissions;
    },
    async requestPermissionsAsync() {
      permissionRequestCount += 1;
      return permissions;
    },
    async scheduleNotificationAsync(request) {
      scheduled.set(request.identifier, request);
      return request.identifier;
    },
    async cancelScheduledNotificationAsync(identifier) {
      scheduled.delete(identifier);
      cancelledIds.push(identifier);
    },
    async getAllScheduledNotificationsAsync(): Promise<readonly ScheduledWaitingNotification[]> {
      return [...scheduled.values()].map((item) => ({
        identifier: item.identifier,
        data: item.data,
      }));
    },
    async cancelAllScheduledNotificationsAsync() {
      scheduled.clear();
      cancelAllCount += 1;
    },
    async dismissAllNotificationsAsync() {
      // No-op in memory harness.
    },
    setPermissions(next) {
      permissions = next;
    },
    getScheduled: () => [...scheduled.values()],
    getCancelledIds: () => [...cancelledIds],
    getCancelAllCount: () => cancelAllCount,
    getPermissionRequestCount: () => permissionRequestCount,
  };
}

export interface TestFilesProviderPortController extends FilesProviderPort {
  readonly enableHistory: readonly boolean[];
  readonly driveChangeBatches: readonly (readonly SyncChangeItem[] | undefined)[];
  getTeardownCount(): number;
  isEnabled(): boolean;
}

export function createTestFilesProviderPort(
  options: {
    readonly platform?: FilesProviderPort['platform'];
    readonly supported?: boolean;
    readonly resolveConflictHandoffStore?: FilesProviderPort['resolveConflictHandoffStore'];
  } = {},
): TestFilesProviderPortController {
  let enabled = false;
  let teardownCount = 0;
  const enableHistory: boolean[] = [];
  const driveChangeBatches: (readonly SyncChangeItem[] | undefined)[] = [];

  return {
    platform: options.platform ?? 'ios',
    supported: options.supported ?? true,
    async setEnabled(nextEnabled) {
      enabled = nextEnabled;
      enableHistory.push(nextEnabled);
    },
    async notifyDriveChanges(changes) {
      driveChangeBatches.push(changes);
      return enabled;
    },
    async teardown() {
      enabled = false;
      teardownCount += 1;
    },
    ...(options.resolveConflictHandoffStore
      ? { resolveConflictHandoffStore: options.resolveConflictHandoffStore }
      : {}),
    enableHistory,
    driveChangeBatches,
    getTeardownCount: () => teardownCount,
    isEnabled: () => enabled,
  };
}

export interface TestUiShellPortController extends UiShellPort {
  readonly appliedThemes: readonly UiShellThemeAppearance[];
  readonly navigations: readonly {
    readonly app: RuntimeAppId;
    readonly options?: NavigateToAppOptions;
  }[];
  readonly openComposers: readonly (ComposerSeed | undefined)[];
  readonly openImports: readonly ImportSheetRequest[];
  readonly notificationToasts: readonly NotificationTapToast[];
  readonly externalIntentToasts: readonly ExternalIntentToast[];
  getThemeResetCount(): number;
  getAuthorizedImageCacheClearCount(): number;
  getAuthorizedImageAuthRefreshCount(): number;
  getWipeResetCount(): number;
  getBoundTapRouter(): NotificationTapRouter | null;
  setActiveApp(app: RuntimeAppId | null): void;
}

export function createTestUiShellPort(
  initialActiveApp: RuntimeAppId | null = 'email',
): TestUiShellPortController {
  let activeApp: RuntimeAppId | null = initialActiveApp;
  let themeResetCount = 0;
  let authorizedImageCacheClearCount = 0;
  let authorizedImageAuthRefreshCount = 0;
  let wipeResetCount = 0;
  let boundTapRouter: NotificationTapRouter | null = null;

  const appliedThemes: UiShellThemeAppearance[] = [];
  const navigations: { readonly app: RuntimeAppId; readonly options?: NavigateToAppOptions }[] = [];
  const openComposers: (ComposerSeed | undefined)[] = [];
  const openImports: ImportSheetRequest[] = [];
  const notificationToasts: NotificationTapToast[] = [];
  const externalIntentToasts: ExternalIntentToast[] = [];
  const activeAppListeners = new Set<(app: RuntimeAppId | null) => void>();

  return {
    applyTheme(appearance) {
      appliedThemes.push(appearance);
    },
    resetTheme() {
      themeResetCount += 1;
    },
    navigateToApp(app, options) {
      navigations.push({ app, ...(options ? { options } : {}) });
    },
    getActiveApp: () => activeApp,
    subscribeActiveApp(listener) {
      activeAppListeners.add(listener);
      return () => {
        activeAppListeners.delete(listener);
      };
    },
    openComposer(seed) {
      openComposers.push(seed);
    },
    openImportSheet(request) {
      openImports.push(request);
    },
    showNotificationTapToast(toast) {
      notificationToasts.push(toast);
    },
    showExternalIntentToast(toast) {
      externalIntentToasts.push(toast);
    },
    clearAuthorizedImageCache() {
      authorizedImageCacheClearCount += 1;
    },
    notifyAuthorizedImageAuthRefreshed() {
      authorizedImageAuthRefreshCount += 1;
    },
    resetOnWipe() {
      wipeResetCount += 1;
    },
    onBindTapRouter(tapRouter) {
      boundTapRouter = tapRouter;
    },
    appliedThemes,
    navigations,
    openComposers,
    openImports,
    notificationToasts,
    externalIntentToasts,
    getThemeResetCount: () => themeResetCount,
    getAuthorizedImageCacheClearCount: () => authorizedImageCacheClearCount,
    getAuthorizedImageAuthRefreshCount: () => authorizedImageAuthRefreshCount,
    getWipeResetCount: () => wipeResetCount,
    getBoundTapRouter: () => boundTapRouter,
    setActiveApp(app) {
      if (activeApp === app) {
        return;
      }
      activeApp = app;
      for (const listener of [...activeAppListeners]) {
        if (activeAppListeners.has(listener)) {
          listener(app);
        }
      }
    },
  };
}

export interface TestLocalAuthenticatorController extends LocalAuthenticator {
  setEnrolledLevel(level: number): void;
  setNextResult(result: LocalAuthAttemptResult): void;
  getAuthenticateCount(): number;
}

export function createTestLocalAuthenticator(
  initialEnrolledLevel = 2,
  initialResult: LocalAuthAttemptResult = { success: true },
): TestLocalAuthenticatorController {
  let enrolledLevel = initialEnrolledLevel;
  let nextResult: LocalAuthAttemptResult = initialResult;
  let authenticateCount = 0;

  return {
    async getEnrolledLevel() {
      return enrolledLevel;
    },
    async authenticate() {
      authenticateCount += 1;
      return nextResult;
    },
    setEnrolledLevel(level) {
      enrolledLevel = level;
    },
    setNextResult(result) {
      nextResult = result;
    },
    getAuthenticateCount: () => authenticateCount,
  };
}

export interface TestScreenPrivacyController extends ScreenPrivacyAdapter {
  readonly history: readonly boolean[];
  isEnabled(): boolean;
}

export function createTestScreenPrivacy(): TestScreenPrivacyController {
  let enabled = false;
  const history: boolean[] = [];

  return {
    async setEnabled(nextEnabled) {
      enabled = nextEnabled;
      history.push(nextEnabled);
    },
    history,
    isEnabled: () => enabled,
  };
}

export interface CreateTestRuntimePortsOptions {
  readonly platform?: string;
  readonly initialEpochMs?: number;
  readonly initialForeground?: ForegroundAppState;
  readonly initialAppState?: RuntimeAppStateStatus;
  readonly initialNetwork?: Partial<NetworkStateSnapshot>;
  readonly initialPowerState?: DevicePowerState;
  readonly authBridgeOptions?: MemoryAuthStoreBridgeOptions;
  readonly pushBridgeOptions?: MemoryOutpostPushBridgeOptions;
  readonly filesProviderOptions?: {
    readonly platform?: FilesProviderPort['platform'];
    readonly supported?: boolean;
    readonly resolveConflictHandoffStore?: FilesProviderPort['resolveConflictHandoffStore'];
  };
  readonly fetchImpl?: typeof fetch;
  readonly transportOverrides?: Partial<InstanceTransportPort>;
  readonly platformOverrides?: Partial<LocalPlatformPort>;
  readonly nativeOverrides?: Partial<OsNativePort>;
  readonly dogfoodOta?: DogfoodOtaPort;
}

export interface TestRuntimePortsHarness {
  readonly ports: MobileWorkspaceRuntimePorts;
  readonly tempRootDir: string;
  readonly storageRoots: StorageRootPaths;
  readonly clock: FakeSyncClock;
  readonly authBridge: MemoryAuthStoreBridge;
  readonly pushBridge: MemoryOutpostPushBridge;
  readonly foregroundLifecycle: TestForegroundLifecycleController;
  readonly appStateSource: TestAppStateSourceController;
  readonly network: TestNetworkPortController;
  readonly backgroundTaskAdapter: TestBackgroundTaskAdapterController;
  readonly notificationsAdapter: TestNotificationsAdapterController;
  readonly localAuthenticator: TestLocalAuthenticatorController;
  readonly screenPrivacy: TestScreenPrivacyController;
  readonly filesProvider: TestFilesProviderPortController;
  readonly uiShell: TestUiShellPortController;
  setPowerState(next: DevicePowerState): void;
  getDetachedUiResetCount(): number;
  getCancelNativeTransfersCount(): number;
  getClearNativeDurableIntakeCount(): number;
  getClearNativeShareHandoffCount(): number;
  cleanup(): Promise<void>;
}

function defaultTestFetch(): Promise<Response> {
  return Promise.reject(
    new Error('Unexpected network call in test runtime harness (provide fetchImpl override)'),
  );
}

/**
 * Builds a complete, deterministic, React-free four-port test harness backed by
 * real `node-sqlite-adapter` inside an isolated temporary directory and an
 * injectable `FakeSyncClock`.
 *
 * Strictly excluded from production barrel exports so `node-sqlite-adapter`
 * never enters the mobile app bundle.
 */
export async function createTestRuntimePorts(
  options: CreateTestRuntimePortsOptions = {},
): Promise<TestRuntimePortsHarness> {
  const tempRootDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-runtime-'));
  const storageRoots: StorageRootPaths = {
    persistentBaseDir: path.join(tempRootDir, 'persistent'),
    cacheBaseDir: path.join(tempRootDir, 'cache'),
    handoffBaseDir: path.join(tempRootDir, 'handoff'),
  };

  const clock = createFakeSyncClock(options.initialEpochMs);
  const authBridge = createMemoryAuthStoreBridge({
    now: () => clock.now(),
    ...options.authBridgeOptions,
  });
  const pushBridge = createMemoryOutpostPushBridge(options.pushBridgeOptions);
  const foregroundLifecycle = createTestForegroundLifecycle(
    options.initialForeground ?? 'foreground',
  );
  const appStateSource = createTestAppStateSource(options.initialAppState ?? 'active');
  const network = createTestNetworkPort(options.initialNetwork);
  const backgroundTaskAdapter = createTestBackgroundTaskAdapter();
  const notificationsAdapter = createTestNotificationsAdapter();
  const localAuthenticator = createTestLocalAuthenticator();
  const screenPrivacy = createTestScreenPrivacy();
  const filesProvider = createTestFilesProviderPort(options.filesProviderOptions);
  const uiShell = createTestUiShellPort();

  let powerState: DevicePowerState = options.initialPowerState ?? UNKNOWN_DEVICE_POWER_STATE;
  let detachedUiResetCount = 0;
  let cancelNativeTransfersCount = 0;
  let clearNativeDurableIntakeCount = 0;
  let clearNativeShareHandoffCount = 0;

  const transport: InstanceTransportPort = {
    fetchImpl: options.fetchImpl ?? (defaultTestFetch as typeof fetch),
    cancelNativeTransfers: async () => {
      cancelNativeTransfersCount += 1;
    },
    ...options.transportOverrides,
  };

  const platform: LocalPlatformPort = {
    platform: options.platform ?? 'ios',
    sqliteDriver: createNodeSqliteDriver(),
    filesystem: createNodeStorageFilesystem(),
    textFileStore: createNodeTextFileStore(),
    binaryFileStore: createNodeBinaryFileStore(),
    resolveStorageRoots: () => storageRoots,
    clock,
    network,
    readPowerState: async () => powerState,
    runDetachedUiReset: () => {
      detachedUiResetCount += 1;
    },
    ...options.platformOverrides,
  };

  const native: OsNativePort = {
    authBridge,
    isAuthBridgeAvailable: () => true,
    pushBridge,
    getPushAppId: () => 'com.tumbleweedlabs.outpost',
    getTimeZone: () => 'UTC',
    backgroundTaskAdapter,
    notificationsAdapter,
    foregroundLifecycle,
    appStateSource,
    localAuthenticator,
    screenPrivacy,
    filesProvider,
    dogfoodOta: options.dogfoodOta ?? { isDev: true, compileTimeEnabled: false },
    clearNativeDurableIntake: async () => {
      clearNativeDurableIntakeCount += 1;
    },
    clearNativeShareHandoff: async () => {
      clearNativeShareHandoffCount += 1;
    },
    ...options.nativeOverrides,
  };

  return {
    ports: { transport, platform, native },
    tempRootDir,
    storageRoots,
    clock,
    authBridge,
    pushBridge,
    foregroundLifecycle,
    appStateSource,
    network,
    backgroundTaskAdapter,
    notificationsAdapter,
    localAuthenticator,
    screenPrivacy,
    filesProvider,
    uiShell,
    setPowerState(next) {
      powerState = next;
    },
    getDetachedUiResetCount: () => detachedUiResetCount,
    getCancelNativeTransfersCount: () => cancelNativeTransfersCount,
    getClearNativeDurableIntakeCount: () => clearNativeDurableIntakeCount,
    getClearNativeShareHandoffCount: () => clearNativeShareHandoffCount,
    async cleanup() {
      await rm(tempRootDir, { recursive: true, force: true });
    },
  };
}

/**
 * Creates a `MobileWorkspaceRuntime` wired to a `TestRuntimePortsHarness` with
 * optional runtime options and internal session-starter overrides for deterministic
 * framework-free Jest tests.
 */
export function createTestWorkspaceRuntime(
  harness: Pick<TestRuntimePortsHarness, 'ports'>,
  options: CreateMobileWorkspaceRuntimeOptions = {},
  internals: CreateMobileWorkspaceRuntimeInternals = {},
): MobileWorkspaceRuntime {
  return createMobileWorkspaceRuntime(harness.ports, options, internals);
}

/**
 * Event-driven snapshot waiter (zero `setTimeout` polling).
 * Resolves immediately if the current snapshot already satisfies `predicate`,
 * otherwise subscribes to `runtime.subscribe(...)` until a matching snapshot
 * is published.
 */
export function waitForSnapshot(
  runtime: Pick<MobileWorkspaceRuntime, 'getSnapshot' | 'subscribe'>,
  predicate: (snapshot: WorkspaceRuntimeSnapshot) => boolean,
  options: { readonly signal?: AbortSignal } = {},
): Promise<WorkspaceRuntimeSnapshot> {
  const current = runtime.getSnapshot();
  if (predicate(current)) {
    return Promise.resolve(current);
  }
  if (options.signal?.aborted) {
    return Promise.reject(new Error('waitForSnapshot aborted before matching snapshot'));
  }
  return new Promise<WorkspaceRuntimeSnapshot>((resolve, reject) => {
    const cleanup = () => {
      unsubscribe();
      options.signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('waitForSnapshot aborted before matching snapshot'));
    };
    const unsubscribe = runtime.subscribe(() => {
      const next = runtime.getSnapshot();
      if (predicate(next)) {
        cleanup();
        resolve(next);
      }
    });
    options.signal?.addEventListener('abort', onAbort, { once: true });
  });
}
