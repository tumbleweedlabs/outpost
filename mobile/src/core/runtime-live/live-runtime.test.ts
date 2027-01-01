import { createSessionMetadataStore } from '../../auth/wipe';
import { BACKGROUND_TASK_RESULT } from '../../queue/background-mail-send';
import {
  createDiskFullGuard,
  getCachedCalendarEvent,
  getCachedContact,
  getCachedDriveItem,
  getCachedMailConversation,
  getCachedMailMessage,
  listCachedCalendarOccurrences,
  upsertCachedCalendarEvents,
  upsertCachedCalendarOccurrences,
  upsertCachedContacts,
  upsertCachedDriveItems,
  upsertCachedMailConversations,
  upsertCachedMailMessages,
} from '../../storage/bulk-cache';
import { openCacheDatabase, type CacheStore } from '../../storage/cache-db';
import { openDurableDatabase } from '../../storage/durable-db';
import { buildStorageLayout } from '../../storage/paths';
import { listRecentOpenedItems, recordRecentOpenedItem } from '../../storage/recent-activity';
import {
  upsertCalendarSearchItems,
  upsertContactSearchItems,
  upsertDriveSearchItems,
  upsertMailSearchItems,
  upsertNotesOfflineText,
} from '../../storage/search-index';
import type { SqliteDatabaseDriver } from '../../storage/types';
import { createFaultInjectingSqliteDriver } from '../../stores/core/test-harness';
import { writeCachedDriveViewSnapshotTx } from '../../stores/drive';
import { readNoteFromStore } from '../../stores/notes';
import type { SyncChangeItem } from '../../sync/types';
import type { MobileAppStores } from '../runtime/app-stores';
import {
  createTestMobileAppStores,
  createTestRuntimePorts,
  createTestWorkspaceRuntime,
  waitForSnapshot,
  type TestRuntimePortsHarness,
} from '../runtime/test-harness';
import type { CreateMobileWorkspaceRuntimeOptions, MobileWorkspaceRuntime } from '../runtime/types';
import {
  createLiveLegacyBulkReconcilers,
  createLiveMobileAppStores,
  getLiveWorkspaceRuntime,
} from './live-runtime';

const BASE_URL = 'https://outpost.example.test';
const INITIAL_EPOCH_MS = Date.parse('2026-01-15T12:00:00.000Z');

type ReconciledApp = 'mail' | 'calendar' | 'contacts' | 'drive';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeAuthRecord(nowMs: number) {
  return {
    instanceUrl: BASE_URL,
    clientId: 'mobile-test-client',
    familyId: 'oaf_live_1',
    accessToken: 'at_live_1',
    refreshToken: 'rt_live_1',
    accessExpiresAt: new Date(nowMs + 15 * 60_000).toISOString(),
    pendingAttemptId: null,
    userId: 'usr_live_1',
    capabilities: ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'],
  };
}

function createSignedInFetch(): typeof fetch {
  return jest.fn(async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/v1/sync/changes')) {
      return jsonResponse({ items: [], has_more: false, latest_seq: 1 });
    }
    if (url.endsWith('/api/v1/meta')) {
      return jsonResponse({
        capabilities: ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'],
        mobile_protocol_revision: 1,
        min_mobile_protocol_revision: 1,
        warn_mobile_protocol_revision: 1,
        server_version: '1.5.0',
      });
    }
    if (url.endsWith('/api/v1/me')) {
      return jsonResponse({
        id: 'usr_live_1',
        email: 'alex@example.test',
        username: 'alex',
        display_name: 'Alex',
        is_admin: false,
      });
    }
    if (url.endsWith('/api/v1/me/capabilities')) {
      return jsonResponse({
        capabilities: ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'],
      });
    }
    if (url.endsWith('/api/v1/health')) {
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ items: [] });
  }) as unknown as typeof fetch;
}

async function seedSessionMetadata(harness: TestRuntimePortsHarness): Promise<void> {
  await createSessionMetadataStore(
    harness.storageRoots,
    harness.ports.platform.textFileStore,
  ).write({
    instanceUrl: BASE_URL,
    familyId: 'oaf_live_1',
    userId: 'usr_live_1',
    email: 'alex@example.test',
    displayName: 'Alex',
  });
}

interface ReconciledAppFixture {
  readonly app: ReconciledApp;
  readonly changes: readonly SyncChangeItem[];
  readonly expectedAffectedThreadIds: readonly string[];
  readonly seed: (cacheStore: CacheStore) => Promise<void>;
  readonly assertSeeded: (cacheStore: CacheStore, stores?: MobileAppStores) => Promise<void>;
  readonly assertEvicted: (cacheStore: CacheStore, stores?: MobileAppStores) => Promise<void>;
}

const RECONCILED_APP_FIXTURES: readonly ReconciledAppFixture[] = [
  {
    app: 'mail',
    changes: [
      {
        seq: 101,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_del_single',
        op: 'delete',
      },
      {
        seq: 102,
        pillar: 'mail',
        resource_type: 'mail_message',
        resource_id: 'msg_del_multi',
        op: 'delete',
      },
    ],
    expectedAffectedThreadIds: ['thr_multi_1'],
    seed: async (cacheStore) => {
      await upsertCachedMailConversations(cacheStore, [
        {
          threadId: 'thr_del_single',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Single message thread',
          detail: {
            id: 'thr_del_single',
            account_id: 'acc_1',
            messages: [{ id: 'msg_del_single', folder_id: 'fld_inbox' }],
          },
        },
        {
          threadId: 'thr_multi_1',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Multi message thread',
          detail: {
            id: 'thr_multi_1',
            account_id: 'acc_1',
            messages: [
              { id: 'msg_del_multi', folder_id: 'fld_inbox' },
              { id: 'msg_keep_multi', folder_id: 'fld_inbox' },
            ],
          },
        },
      ]);
      await upsertCachedMailMessages(cacheStore, [
        {
          messageId: 'msg_del_single',
          threadId: 'thr_del_single',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          summary: { id: 'msg_del_single' },
        },
        {
          messageId: 'msg_del_multi',
          threadId: 'thr_multi_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          summary: { id: 'msg_del_multi' },
        },
        {
          messageId: 'msg_keep_multi',
          threadId: 'thr_multi_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          summary: { id: 'msg_keep_multi' },
        },
      ]);
      await upsertMailSearchItems(cacheStore, [
        {
          messageId: 'msg_del_single',
          threadId: 'thr_del_single',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'SingleDeleteTarget',
          senderName: 'Alice',
          senderAddress: 'alice@example.test',
          snippet: 'Evict me',
          date: '2026-01-15T12:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ]);
    },
    assertSeeded: async (cacheStore, stores) => {
      expect(await getCachedMailMessage(cacheStore, 'msg_del_single')).not.toBeNull();
      expect(await getCachedMailConversation(cacheStore, 'thr_del_single')).not.toBeNull();
      expect(await getCachedMailMessage(cacheStore, 'msg_del_multi')).not.toBeNull();
      if (stores) {
        expect(await stores.search.searchMail('SingleDeleteTarget')).toHaveLength(1);
      }
    },
    assertEvicted: async (cacheStore, stores) => {
      expect(await getCachedMailMessage(cacheStore, 'msg_del_single')).toBeNull();
      expect(await getCachedMailConversation(cacheStore, 'thr_del_single')).toBeNull();
      expect(await getCachedMailMessage(cacheStore, 'msg_del_multi')).toBeNull();
      expect(await getCachedMailMessage(cacheStore, 'msg_keep_multi')).not.toBeNull();
      const survivingMulti = await getCachedMailConversation<
        unknown,
        { readonly messages?: readonly { readonly id: string }[] }
      >(cacheStore, 'thr_multi_1');
      expect(survivingMulti?.detail?.messages?.map((m) => m.id)).toEqual(['msg_keep_multi']);
      if (stores) {
        expect(await stores.search.searchMail('SingleDeleteTarget')).toEqual([]);
      }
    },
  },
  {
    app: 'calendar',
    changes: [
      {
        seq: 103,
        pillar: 'calendar',
        resource_type: 'event',
        resource_id: 'evt_del_1',
        op: 'delete',
      },
    ],
    expectedAffectedThreadIds: [],
    seed: async (cacheStore) => {
      await upsertCachedCalendarEvents(cacheStore, [
        {
          eventId: 'evt_del_1',
          calendarId: 'cal_1',
          payload: { id: 'evt_del_1', calendar_id: 'cal_1', title: 'LegacyCalendarTarget' },
        },
      ]);
      await upsertCachedCalendarOccurrences(cacheStore, [
        {
          eventId: 'evt_del_1',
          calendarId: 'cal_1',
          startIso: '2026-01-15T15:00:00.000Z',
          endIso: '2026-01-15T16:00:00.000Z',
          startMs: INITIAL_EPOCH_MS + 3_600_000,
          endMs: INITIAL_EPOCH_MS + 7_200_000,
          allDay: false,
          payload: { id: 'evt_del_1', title: 'LegacyCalendarTarget' },
        },
      ]);
      await upsertCalendarSearchItems(cacheStore, [
        {
          eventId: 'evt_del_1',
          calendarId: 'cal_1',
          calendarName: 'Work',
          summary: 'LegacyCalendarTarget',
          description: 'Weekly sync',
          location: 'Room 1',
          start: '2026-01-15T15:00:00.000Z',
          end: '2026-01-15T16:00:00.000Z',
          allDay: false,
        },
      ]);
    },
    assertSeeded: async (cacheStore, stores) => {
      expect(await getCachedCalendarEvent(cacheStore, 'evt_del_1')).not.toBeNull();
      expect(
        await listCachedCalendarOccurrences(cacheStore, {
          startMs: INITIAL_EPOCH_MS,
          endMs: INITIAL_EPOCH_MS + 10_000_000,
        }),
      ).toHaveLength(1);
      if (stores) {
        expect(await stores.search.searchCalendar('LegacyCalendarTarget')).toHaveLength(1);
      }
    },
    assertEvicted: async (cacheStore, stores) => {
      expect(await getCachedCalendarEvent(cacheStore, 'evt_del_1')).toBeNull();
      expect(
        await listCachedCalendarOccurrences(cacheStore, {
          startMs: INITIAL_EPOCH_MS,
          endMs: INITIAL_EPOCH_MS + 10_000_000,
        }),
      ).toEqual([]);
      if (stores) {
        expect(await stores.search.searchCalendar('LegacyCalendarTarget')).toEqual([]);
      }
    },
  },
  {
    app: 'contacts',
    changes: [
      {
        seq: 104,
        pillar: 'contacts',
        resource_type: 'contact',
        resource_id: 'cnt_del_1',
        op: 'delete',
      },
    ],
    expectedAffectedThreadIds: [],
    seed: async (cacheStore) => {
      await upsertCachedContacts(cacheStore, [
        {
          contactId: 'cnt_del_1',
          addressBookId: 'ab_1',
          displayName: 'LegacyContactTarget',
          summary: { id: 'cnt_del_1', display_name: 'LegacyContactTarget' },
        },
      ]);
      await upsertContactSearchItems(cacheStore, [
        {
          contactId: 'cnt_del_1',
          addressBookId: 'ab_1',
          displayName: 'LegacyContactTarget',
          emails: ['legacy@example.test'],
          phones: [],
          organization: 'Outpost',
          groupIds: [],
        },
      ]);
    },
    assertSeeded: async (cacheStore, stores) => {
      expect(await getCachedContact(cacheStore, 'cnt_del_1')).not.toBeNull();
      if (stores) {
        expect(await stores.search.searchContacts('LegacyContactTarget')).toHaveLength(1);
      }
    },
    assertEvicted: async (cacheStore, stores) => {
      expect(await getCachedContact(cacheStore, 'cnt_del_1')).toBeNull();
      if (stores) {
        expect(await stores.search.searchContacts('LegacyContactTarget')).toEqual([]);
      }
    },
  },
];

describe('live-runtime default createLiveMobileAppStores factory (#1695, #1717, #1729, #1742, #1765)', () => {
  it('omits Calendar, Contacts, Drive, and Notes from createLiveLegacyBulkReconcilers while keeping Mail legacy reconciler intact (#1717, #1729, #1742, #1765)', () => {
    const legacyReconcilers = createLiveLegacyBulkReconcilers();
    expect(Object.keys(legacyReconcilers).sort()).toEqual(['mail']);
    expect(legacyReconcilers.calendar).toBeUndefined();
    expect(legacyReconcilers.contacts).toBeUndefined();
    expect(legacyReconcilers.drive).toBeUndefined();
    expect('drive' in legacyReconcilers).toBe(false);
    expect(legacyReconcilers.notes).toBeUndefined();
    expect('notes' in legacyReconcilers).toBe(false);
    expect(typeof legacyReconcilers.mail).toBe('function');
  });

  it('defaults getLiveWorkspaceRuntime options.createAppStores to createLiveMobileAppStores', async () => {
    let capturedOptions: CreateMobileWorkspaceRuntimeOptions | undefined;
    const fakeRuntime: MobileWorkspaceRuntime = {
      attachForeground: () => () => undefined,
      runBackgroundWake: async () => ({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'completed',
      }),
      getQueryClient: () => {
        throw new Error('not used');
      },
      getSnapshot: () => {
        throw new Error('not used');
      },
      subscribe: () => () => undefined,
      signOut: async () => undefined,
      refreshUserProfile: async () => false,
      retryCredentialUnlock: async () => undefined,
      retryStartupStorage: () => undefined,
      dispose: async () => undefined,
    };

    const runtime = getLiveWorkspaceRuntime(undefined, {
      createRuntime: (opts) => {
        capturedOptions = opts;
        return fakeRuntime;
      },
    });
    try {
      expect(capturedOptions?.createAppStores).toBe(createLiveMobileAppStores);
    } finally {
      await runtime.dispose();
    }
  });

  it('provides complete frozen calendar, contacts, drive, and notes stubs with partial overrides on createTestMobileAppStores (#1765)', async () => {
    const defaultStores = createTestMobileAppStores();
    expect(Object.isFrozen(defaultStores)).toBe(true);
    expect(Object.isFrozen(defaultStores.calendar)).toBe(true);
    expect(Object.isFrozen(defaultStores.contacts)).toBe(true);
    expect(Object.isFrozen(defaultStores.drive)).toBe(true);
    expect(Object.isFrozen(defaultStores.notes)).toBe(true);
    expect(await defaultStores.calendar.readCalendars()).toEqual([]);
    await expect(defaultStores.calendar.fetchEventDetail('evt_unmocked')).rejects.toThrow(
      'Unexpected calendar.fetchEventDetail(evt_unmocked)',
    );
    expect(await defaultStores.contacts.readAddressBooks()).toEqual([]);
    expect(await defaultStores.contacts.readGroupsIfPresent()).toBeNull();
    await expect(
      defaultStores.contacts.fetchContactDetail({ contactId: 'cnt_unmocked' }),
    ).rejects.toThrow('Unexpected contacts.fetchContactDetail(cnt_unmocked)');
    expect(await defaultStores.notes.readOfflineSummaries()).toEqual([]);
    expect(await defaultStores.notes.readNote('nt_missing')).toBeNull();
    expect(await defaultStores.notes.readNoteForLinkLookup('nt_missing', false)).toBeNull();
    expect(await defaultStores.notes.readFolderTreeSnapshot()).toBeNull();
    expect(await defaultStores.notes.readScratchpad()).toBeNull();
    expect(await defaultStores.notes.readStorageUsage()).toEqual({
      totalBytes: 0,
      noteCount: 0,
      maxBytes: defaultStores.notes.maxBytes,
    });
    expect(await defaultStores.notes.readLastScope()).toBeNull();
    expect(await defaultStores.notes.readLastNoteId()).toBeNull();
    expect(await defaultStores.notes.readRecoveryDraft('nt_missing')).toBeNull();
    await expect(defaultStores.notes.fetchNote({ noteId: 'nt_unmocked' })).rejects.toThrow(
      'Unexpected notes.fetchNote(nt_unmocked)',
    );
    expect(Object.isFrozen(defaultStores.notes.createScratchpadOfflineCache())).toBe(true);
    expect(await defaultStores.notes.hydrateAll()).toMatchObject({
      mode: 'batch',
      hydratedIds: [],
      missingIds: [],
      evictedIds: [],
      totalBytes: 0,
      noteCount: 0,
      aborted: false,
    });

    const customReadCalendars = jest.fn(async () => []);
    const customReadBooks = jest.fn(async () => []);
    const customReadOfflineSummaries = jest.fn(async () => []);
    const overriddenStores = createTestMobileAppStores({
      calendar: { readCalendars: customReadCalendars },
      contacts: { readAddressBooks: customReadBooks },
      notes: { readOfflineSummaries: customReadOfflineSummaries, maxBytes: 1024 },
    });
    expect(Object.isFrozen(overriddenStores.calendar)).toBe(true);
    expect(Object.isFrozen(overriddenStores.contacts)).toBe(true);
    expect(Object.isFrozen(overriddenStores.notes)).toBe(true);
    await overriddenStores.calendar.readCalendars();
    expect(customReadCalendars).toHaveBeenCalledTimes(1);
    expect(await overriddenStores.calendar.readEventDetail('evt_missing')).toBeNull();
    await overriddenStores.contacts.readAddressBooks();
    expect(customReadBooks).toHaveBeenCalledTimes(1);
    expect(await overriddenStores.contacts.readContact('cnt_missing')).toBeNull();
    await overriddenStores.notes.readOfflineSummaries();
    expect(customReadOfflineSummaries).toHaveBeenCalledTimes(1);
    expect(overriddenStores.notes.maxBytes).toBe(1024);
    expect(await overriddenStores.notes.readStorageUsage()).toEqual({
      totalBytes: 0,
      noteCount: 0,
      maxBytes: 1024,
    });
    expect(await overriddenStores.notes.readNote('nt_missing')).toBeNull();
  });

  it.each(RECONCILED_APP_FIXTURES)(
    'evicts deleted $app item from offline SQLite cache via foreground ActiveWorkspace.stores.reconcileSyncChanges',
    async (fixture) => {
      const fetchImpl = createSignedInFetch();
      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });
      await seedSessionMetadata(harness);

      const legacyCalendarSpy = jest.fn(async () => undefined);
      const legacyContactsSpy = jest.fn(async () => undefined);
      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: (ctx) =>
          createLiveMobileAppStores(ctx, {
            legacyBulkReconcilers: {
              calendar: legacyCalendarSpy,
              contacts: legacyContactsSpy,
            },
          }),
      });
      try {
        expect(runtime.getSnapshot().activeWorkspace).toBeNull();
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const { storage, stores } = readySnap.activeWorkspace!;
        expect(Object.isFrozen(stores.calendar)).toBe(true);
        expect(Object.isFrozen(stores.contacts)).toBe(true);

        await fixture.seed(storage.cache);
        await fixture.assertSeeded(storage.cache, stores);

        const reconcileRes = await stores.reconcileSyncChanges(fixture.changes);
        expect(reconcileRes.ok).toBe(true);
        expect(reconcileRes.skipped).toBe(false);
        expect(reconcileRes.mailAffectedThreadIds).toEqual(fixture.expectedAffectedThreadIds);
        expect(legacyCalendarSpy).not.toHaveBeenCalled();
        expect(legacyContactsSpy).not.toHaveBeenCalled();

        await fixture.assertEvicted(storage.cache, stores);
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    },
  );

  it.each(RECONCILED_APP_FIXTURES)(
    'evicts deleted $app item identically during cold headless push_new_mail and periodic read_prefetch wakes',
    async (fixture) => {
      for (const wakeMode of ['push_new_mail', 'periodic_prefetch'] as const) {
        const fetchImpl = createSignedInFetch();
        let observedAffectedThreads: readonly string[] = [];

        const harness = await createTestRuntimePorts({
          initialEpochMs: INITIAL_EPOCH_MS,
          initialForeground: 'background',
          authBridgeOptions: {
            initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
            initialInstallMarker: true,
            fetchImpl,
          },
          fetchImpl,
          transportOverrides: {
            runVisiblePushWarmPrefetch: async (ctx) => {
              const res = await ctx.stores.reconcileSyncChanges(fixture.changes);
              expect(res.ok).toBe(true);
              observedAffectedThreads = res.mailAffectedThreadIds;
              return { status: 'completed' };
            },
            createBackgroundReadPrefetchSteps: (ctx) => ({
              prefetchMail: async () => {
                const res = await ctx.stores.reconcileSyncChanges(fixture.changes);
                expect(res.ok).toBe(true);
                observedAffectedThreads = res.mailAffectedThreadIds;
              },
            }),
          },
        });
        await seedSessionMetadata(harness);

        const layout = buildStorageLayout(harness.storageRoots, {
          instanceUrl: BASE_URL,
          userId: 'usr_live_1',
        });
        const durableStore = await openDurableDatabase({
          dbPath: layout.durableDbPath,
          driver: harness.ports.platform.sqliteDriver,
          now: () => harness.clock.nowIso(),
        });
        await durableStore.close();

        const { store: seedCache } = await openCacheDatabase({
          dbPath: layout.cacheDbPath,
          driver: harness.ports.platform.sqliteDriver,
          now: () => harness.clock.nowIso(),
        });
        try {
          await fixture.seed(seedCache);
          await fixture.assertSeeded(seedCache);
        } finally {
          await seedCache.close();
        }

        const runtime = createTestWorkspaceRuntime(harness, {
          createAppStores: createLiveMobileAppStores,
        });
        try {
          const wakeRes =
            wakeMode === 'push_new_mail'
              ? await runtime.runBackgroundWake({
                  trigger: 'push_new_mail',
                  pushWake: {
                    reference: `prf_live_legacy_${fixture.app}`,
                    collapseId: null,
                    eventType: 'mail',
                  },
                })
              : await runtime.runBackgroundWake({ trigger: 'processing' });

          expect(wakeRes).toEqual({
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          });
          expect(observedAffectedThreads).toEqual(fixture.expectedAffectedThreadIds);

          const { store: verifyCache } = await openCacheDatabase({
            dbPath: layout.cacheDbPath,
            driver: harness.ports.platform.sqliteDriver,
          });
          try {
            await fixture.assertEvicted(verifyCache);
          } finally {
            await verifyCache.close();
          }
        } finally {
          await runtime.dispose();
          await harness.cleanup();
        }
      }
    },
  );

  it('propagates legacy reconciler SQLITE_FULL errors cleanly instead of silently swallowing them (both per-run guard and stateless onDiskFull)', async () => {
    const fetchImpl = createSignedInFetch();
    const diskFullEvents: unknown[] = [];

    const harness = await createTestRuntimePorts({
      initialEpochMs: INITIAL_EPOCH_MS,
      initialForeground: 'foreground',
      authBridgeOptions: {
        initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
        initialInstallMarker: true,
        fetchImpl,
      },
      fetchImpl,
    });
    await seedSessionMetadata(harness);

    const faultySqlite = createFaultInjectingSqliteDriver({
      baseDriver: harness.ports.platform.sqliteDriver,
    });
    const baseDriver = harness.ports.platform.sqliteDriver;
    const selectiveCacheFaultDriver: SqliteDatabaseDriver = {
      ...baseDriver,
      open: (dbPath) =>
        dbPath.endsWith('cache.db') ? faultySqlite.driver.open(dbPath) : baseDriver.open(dbPath),
    };

    const runtime = createTestWorkspaceRuntime(
      {
        ports: {
          ...harness.ports,
          platform: {
            ...harness.ports.platform,
            sqliteDriver: selectiveCacheFaultDriver,
          },
        },
      },
      {
        createAppStores: createLiveMobileAppStores,
        onDiskFull: (err) => diskFullEvents.push(err),
      },
    );

    try {
      const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
      const { storage, stores } = readySnap.activeWorkspace!;

      await upsertCachedMailConversations(storage.cache, [
        {
          threadId: 'thr_diskfull_1',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'DiskFull Target',
          detail: {
            id: 'thr_diskfull_1',
            account_id: 'acc_1',
            messages: [{ id: 'msg_diskfull_1', folder_id: 'fld_inbox' }],
          },
        },
      ]);
      await upsertCachedMailMessages(storage.cache, [
        {
          messageId: 'msg_diskfull_1',
          threadId: 'thr_diskfull_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          summary: { id: 'msg_diskfull_1', subject: 'DiskFull Target' },
        },
      ]);

      const sqliteFullErr = Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
        code: 'SQLITE_FULL',
        errcode: 13,
      });

      // 1. Stateless reconcileSyncChanges: Phase 1 FTS chunk succeeds (tx #1), Phase 2 legacy
      //    mail bulk delete hits SQLITE_FULL (tx #2) -> surfaces stoppedReason: 'disk_full' + onDiskFull!
      faultySqlite.resetCounts();
      faultySqlite.failOnTransactionNumber(2, sqliteFullErr);
      const statelessRes = await stores.reconcileSyncChanges([
        {
          seq: 201,
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: 'msg_diskfull_1',
          op: 'delete',
        },
      ]);
      expect(statelessRes.ok).toBe(false);
      expect(statelessRes.skipped).toBe(true);
      expect(statelessRes.stoppedReason).toBe('disk_full');
      expect(diskFullEvents).toHaveLength(1);

      // 2. Per-run diskFullGuard: latches guard, notifies guard's onDiskFull once, and reports 'disk_full'.
      const perRunErrors: unknown[] = [];
      const perRunGuard = createDiskFullGuard({ onDiskFull: (e) => perRunErrors.push(e) });
      faultySqlite.resetCounts();
      faultySqlite.failOnTransactionNumber(2, sqliteFullErr);
      const guardedRes = await stores.reconcileSyncChanges(
        [
          {
            seq: 202,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_diskfull_1',
            op: 'delete',
          },
        ],
        { diskFullGuard: perRunGuard },
      );
      expect(guardedRes.ok).toBe(false);
      expect(guardedRes.skipped).toBe(true);
      expect(guardedRes.stoppedReason).toBe('disk_full');
      expect(perRunGuard.isDiskFull()).toBe(true);
      expect(perRunErrors).toHaveLength(1);

      // 3. Recovery: once space returns, subsequent reconcileSyncChanges succeeds cleanly.
      faultySqlite.clearFaults();
      const recoveredRes = await stores.reconcileSyncChanges([
        {
          seq: 203,
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: 'msg_diskfull_1',
          op: 'delete',
        },
      ]);
      expect(recoveredRes.ok).toBe(true);
      expect(await getCachedMailMessage(storage.cache, 'msg_diskfull_1')).toBeNull();
      expect(await getCachedMailConversation(storage.cache, 'thr_diskfull_1')).toBeNull();
    } finally {
      await runtime.dispose();
      await harness.cleanup();
    }
  });

  it('removes Phase 2 drive reconciler from createLiveLegacyBulkReconcilers while keeping mail intact (#1742)', () => {
    const legacy = createLiveLegacyBulkReconcilers();
    expect(legacy.drive).toBeUndefined();
    expect('drive' in legacy).toBe(false);
    expect(legacy.calendar).toBeUndefined();
    expect(legacy.contacts).toBeUndefined();
    expect(typeof legacy.mail).toBe('function');
  });

  it('reconciles Drive deletes atomically in Phase 1 via stores.drive across foreground and cold headless wakes in a single transaction (#1742)', async () => {
    const seedDriveSubtree = async (cacheStore: CacheStore) => {
      const folderItem = {
        id: 'fld_live_drive',
        kind: 'folder' as const,
        name: 'ClientDocs',
        path: 'ClientDocs',
        hidden: false,
        starred: true,
        size_bytes: 0,
        modified_at: '2026-01-15T12:00:00.000Z',
      };
      const fileItem = {
        id: 'drv_live_child',
        parent_id: 'fld_live_drive',
        kind: 'file' as const,
        name: 'Phase1DriveTarget.pdf',
        path: 'ClientDocs/Phase1DriveTarget.pdf',
        hidden: false,
        starred: true,
        size_bytes: 512,
        modified_at: '2026-01-15T12:00:00.000Z',
      };
      const noteItem = {
        id: 'drv_live_note',
        parent_id: 'fld_live_drive',
        kind: 'file' as const,
        name: 'Phase1Note.md',
        path: 'ClientDocs/Phase1Note.md',
        hidden: false,
        starred: false,
        size_bytes: 128,
        modified_at: '2026-01-15T12:00:00.000Z',
      };
      await upsertCachedDriveItems(cacheStore, [
        {
          itemId: folderItem.id,
          kind: 'folder',
          name: folderItem.name,
          path: folderItem.path,
          starred: true,
          item: folderItem,
        },
        {
          itemId: fileItem.id,
          parentId: folderItem.id,
          kind: 'file',
          name: fileItem.name,
          path: fileItem.path,
          starred: true,
          item: fileItem,
        },
        {
          itemId: noteItem.id,
          parentId: folderItem.id,
          kind: 'file',
          name: noteItem.name,
          path: noteItem.path,
          item: noteItem,
        },
      ]);
      await upsertDriveSearchItems(cacheStore, [
        {
          itemId: folderItem.id,
          name: folderItem.name,
          path: folderItem.path,
          kind: 'folder',
          extension: '',
          mediaType: '',
          sizeBytes: 0,
          modifiedAt: folderItem.modified_at,
        },
        {
          itemId: fileItem.id,
          parentId: folderItem.id,
          name: fileItem.name,
          path: fileItem.path,
          kind: 'file',
          extension: 'pdf',
          mediaType: 'application/pdf',
          sizeBytes: 512,
          modifiedAt: fileItem.modified_at,
        },
      ]);
      await upsertNotesOfflineText(cacheStore, [
        {
          noteId: noteItem.id,
          parentId: folderItem.id,
          name: noteItem.name,
          path: noteItem.path,
          title: 'Phase1Note',
          content: 'Phase1DriveNestedNoteBody',
          tags: [],
          headings: [],
          modifiedAt: noteItem.modified_at,
        },
      ]);
      await recordRecentOpenedItem(cacheStore, {
        pillar: 'drive',
        itemId: fileItem.id,
        title: fileItem.name,
      });
      await cacheStore.withTransaction(async (tx) => {
        await writeCachedDriveViewSnapshotTx(
          tx,
          'recent',
          false,
          { items: [fileItem], hasMore: false },
          '2026-01-15T12:00:00.000Z',
        );
      });
    };

    const driveDeleteChanges: readonly SyncChangeItem[] = [
      {
        seq: 301,
        pillar: 'drive',
        resource_type: 'item',
        resource_id: 'fld_live_drive',
        op: 'delete',
      },
    ];

    // 1. Foreground session: verify atomic single-transaction Phase 1 eviction (zero Phase 2 tx).
    {
      const fetchImpl = createSignedInFetch();
      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });
      await seedSessionMetadata(harness);

      const trackedSqlite = createFaultInjectingSqliteDriver({
        baseDriver: harness.ports.platform.sqliteDriver,
      });
      const baseDriver = harness.ports.platform.sqliteDriver;
      const selectiveDriver: SqliteDatabaseDriver = {
        ...baseDriver,
        open: (dbPath) =>
          dbPath.endsWith('cache.db') ? trackedSqlite.driver.open(dbPath) : baseDriver.open(dbPath),
      };

      const runtime = createTestWorkspaceRuntime(
        {
          ports: {
            ...harness.ports,
            platform: {
              ...harness.ports.platform,
              sqliteDriver: selectiveDriver,
            },
          },
        },
        { createAppStores: createLiveMobileAppStores },
      );

      try {
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const { storage, stores } = readySnap.activeWorkspace!;

        await seedDriveSubtree(storage.cache);
        expect(await stores.drive.readItem('fld_live_drive')).not.toBeNull();
        expect(await stores.drive.readItem('drv_live_child')).not.toBeNull();
        expect(await stores.search.searchDrive('Phase1DriveTarget')).toHaveLength(1);
        expect(await stores.search.searchNotes('Phase1DriveNestedNoteBody')).toHaveLength(1);
        expect(await listRecentOpenedItems(storage.cache)).toHaveLength(1);

        trackedSqlite.resetCounts();
        const reconcileRes = await stores.reconcileSyncChanges(driveDeleteChanges);
        expect(reconcileRes.ok).toBe(true);
        expect(reconcileRes.chunksCommitted).toBe(1);
        // Strictly 1 SQLite transaction (Phase 1 stores.drive delegate only; zero Phase 2 legacy tx).
        expect(trackedSqlite.getTransactionCount()).toBe(1);

        expect(await getCachedDriveItem(storage.cache, 'fld_live_drive')).toBeNull();
        expect(await getCachedDriveItem(storage.cache, 'drv_live_child')).toBeNull();
        expect(await getCachedDriveItem(storage.cache, 'drv_live_note')).toBeNull();
        expect(await stores.search.searchDrive('Phase1DriveTarget')).toEqual([]);
        expect(await stores.search.searchNotes('Phase1DriveNestedNoteBody')).toEqual([]);
        expect(await listRecentOpenedItems(storage.cache)).toEqual([]);
        const recentSnap = await stores.drive.readListing({
          view: 'recent',
          folderId: null,
          sort: 'modified',
          order: 'desc',
          showHidden: false,
        });
        expect(recentSnap.listing.items).toEqual([]);
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    }

    // 2. Cold headless wakes (`push_new_mail` and `periodic_prefetch`) wire `stores.drive` identically.
    for (const wakeMode of ['push_new_mail', 'periodic_prefetch'] as const) {
      const fetchImpl = createSignedInFetch();
      let sawDriveStore = false;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          runVisiblePushWarmPrefetch: async (ctx) => {
            sawDriveStore = typeof ctx.stores.drive.readItem === 'function';
            const res = await ctx.stores.reconcileSyncChanges(driveDeleteChanges);
            expect(res.ok).toBe(true);
            return { status: 'completed' };
          },
          createBackgroundReadPrefetchSteps: (ctx) => ({
            prefetchDrive: async () => {
              sawDriveStore = typeof ctx.stores.drive.readItem === 'function';
              const res = await ctx.stores.reconcileSyncChanges(driveDeleteChanges);
              expect(res.ok).toBe(true);
            },
          }),
        },
      });
      await seedSessionMetadata(harness);

      const layout = buildStorageLayout(harness.storageRoots, {
        instanceUrl: BASE_URL,
        userId: 'usr_live_1',
      });
      const durableStore = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver: harness.ports.platform.sqliteDriver,
        now: () => harness.clock.nowIso(),
      });
      await durableStore.close();

      const { store: seedCache } = await openCacheDatabase({
        dbPath: layout.cacheDbPath,
        driver: harness.ports.platform.sqliteDriver,
        now: () => harness.clock.nowIso(),
      });
      try {
        await seedDriveSubtree(seedCache);
      } finally {
        await seedCache.close();
      }

      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: createLiveMobileAppStores,
      });
      try {
        const wakeRes =
          wakeMode === 'push_new_mail'
            ? await runtime.runBackgroundWake({
                trigger: 'push_new_mail',
                pushWake: {
                  reference: 'prf_live_drive_phase1',
                  collapseId: null,
                  eventType: 'mail',
                },
              })
            : await runtime.runBackgroundWake({ trigger: 'processing' });

        expect(wakeRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(sawDriveStore).toBe(true);

        const { store: verifyCache } = await openCacheDatabase({
          dbPath: layout.cacheDbPath,
          driver: harness.ports.platform.sqliteDriver,
        });
        try {
          expect(await getCachedDriveItem(verifyCache, 'fld_live_drive')).toBeNull();
          expect(await getCachedDriveItem(verifyCache, 'drv_live_child')).toBeNull();
          expect(await getCachedDriveItem(verifyCache, 'drv_live_note')).toBeNull();
          expect(await listRecentOpenedItems(verifyCache)).toEqual([]);
        } finally {
          await verifyCache.close();
        }
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    }
  });

  it('wires concrete stores.notes and reconciles Notes deletes/pins atomically in Phase 1 across foreground and cold headless wakes (#1765)', async () => {
    const seedNotesState = async (cacheStore: CacheStore) => {
      await upsertNotesOfflineText(cacheStore, [
        {
          noteId: 'nt_live_del',
          parentId: 'fld_live_notes',
          noteFolderId: 'fld_live_notes',
          inNoteFolder: true,
          name: 'DeleteMe.md',
          path: 'Notes/DeleteMe.md',
          relPath: 'DeleteMe.md',
          title: 'DeleteMe',
          content: 'Phase1NotesDeleteBody',
          pinned: false,
          tags: [],
          headings: [],
          etag: 'etag_nt_live_del',
          modifiedAt: '2026-01-15T12:00:00.000Z',
        },
        {
          noteId: 'nt_live_pin',
          parentId: 'fld_live_notes',
          noteFolderId: 'fld_live_notes',
          inNoteFolder: true,
          name: 'PinMe.md',
          path: 'Notes/PinMe.md',
          relPath: 'PinMe.md',
          title: 'PinMe',
          content: 'Phase1NotesPinBody',
          pinned: false,
          tags: [],
          headings: [],
          etag: 'etag_nt_live_pin',
          modifiedAt: '2026-01-15T12:00:00.000Z',
        },
      ]);
      await recordRecentOpenedItem(cacheStore, {
        pillar: 'notes',
        itemId: 'nt_live_del',
        title: 'DeleteMe',
      });
    };

    const notesChanges: readonly SyncChangeItem[] = [
      {
        seq: 401,
        pillar: 'notes',
        resource_type: 'note',
        resource_id: 'nt_live_del',
        op: 'delete',
      },
      {
        seq: 402,
        pillar: 'notes',
        resource_type: 'note_pin',
        resource_id: 'nt_live_pin',
        op: 'upsert',
      },
    ];

    // 1. Foreground session: concrete frozen `stores.notes`, single-transaction Phase 1 reconcile.
    {
      const fetchImpl = createSignedInFetch();
      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });
      await seedSessionMetadata(harness);

      const trackedSqlite = createFaultInjectingSqliteDriver({
        baseDriver: harness.ports.platform.sqliteDriver,
      });
      const baseDriver = harness.ports.platform.sqliteDriver;
      const selectiveDriver: SqliteDatabaseDriver = {
        ...baseDriver,
        open: (dbPath) =>
          dbPath.endsWith('cache.db') ? trackedSqlite.driver.open(dbPath) : baseDriver.open(dbPath),
      };

      const legacyNotesSpy = jest.fn(async () => undefined);
      const runtime = createTestWorkspaceRuntime(
        {
          ports: {
            ...harness.ports,
            platform: {
              ...harness.ports.platform,
              sqliteDriver: selectiveDriver,
            },
          },
        },
        {
          createAppStores: (ctx) =>
            createLiveMobileAppStores(ctx, {
              legacyBulkReconcilers: {
                notes: legacyNotesSpy,
              },
            }),
        },
      );

      try {
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const { storage, stores } = readySnap.activeWorkspace!;
        expect(Object.isFrozen(stores.notes)).toBe(true);

        await seedNotesState(storage.cache);
        expect(await stores.notes.readNote('nt_live_del')).not.toBeNull();
        expect((await stores.notes.readNote('nt_live_pin'))?.pinned).toBe(false);
        expect(await stores.search.searchNotes('Phase1NotesDeleteBody')).toHaveLength(1);
        expect(await listRecentOpenedItems(storage.cache)).toHaveLength(1);

        trackedSqlite.resetCounts();
        const reconcileRes = await stores.reconcileSyncChanges(notesChanges);
        expect(reconcileRes.ok).toBe(true);
        expect(reconcileRes.chunksCommitted).toBe(1);
        expect(reconcileRes.notesEvicted).toBe(1);
        expect(legacyNotesSpy).not.toHaveBeenCalled();
        expect(trackedSqlite.getTransactionCount()).toBe(1);

        expect(await stores.notes.readNote('nt_live_del')).toBeNull();
        expect((await stores.notes.readNote('nt_live_pin'))?.pinned).toBe(true);
        expect(await stores.search.searchNotes('Phase1NotesDeleteBody')).toEqual([]);
        expect(await listRecentOpenedItems(storage.cache)).toEqual([]);
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    }

    // 2. Cold headless wakes (`push_new_mail` and `periodic_prefetch`) wire concrete `stores.notes` identically.
    for (const wakeMode of ['push_new_mail', 'periodic_prefetch'] as const) {
      const fetchImpl = createSignedInFetch();
      let sawConcreteNotesStore = false;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          runVisiblePushWarmPrefetch: async (ctx) => {
            sawConcreteNotesStore =
              Object.isFrozen(ctx.stores.notes) &&
              typeof ctx.stores.notes.readNote === 'function' &&
              typeof ctx.stores.notes.reconcileSyncChanges === 'function';
            const res = await ctx.stores.reconcileSyncChanges(notesChanges);
            expect(res.ok).toBe(true);
            return { status: 'completed' };
          },
          createBackgroundReadPrefetchSteps: (ctx) => ({
            prefetchNotes: async () => {
              sawConcreteNotesStore =
                Object.isFrozen(ctx.stores.notes) &&
                typeof ctx.stores.notes.readNote === 'function' &&
                typeof ctx.stores.notes.reconcileSyncChanges === 'function';
              const res = await ctx.stores.reconcileSyncChanges(notesChanges);
              expect(res.ok).toBe(true);
            },
          }),
        },
      });
      await seedSessionMetadata(harness);

      const layout = buildStorageLayout(harness.storageRoots, {
        instanceUrl: BASE_URL,
        userId: 'usr_live_1',
      });
      const durableStore = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver: harness.ports.platform.sqliteDriver,
        now: () => harness.clock.nowIso(),
      });
      await durableStore.close();

      const { store: seedCache } = await openCacheDatabase({
        dbPath: layout.cacheDbPath,
        driver: harness.ports.platform.sqliteDriver,
        now: () => harness.clock.nowIso(),
      });
      try {
        await seedNotesState(seedCache);
      } finally {
        await seedCache.close();
      }

      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: createLiveMobileAppStores,
      });
      try {
        const wakeRes =
          wakeMode === 'push_new_mail'
            ? await runtime.runBackgroundWake({
                trigger: 'push_new_mail',
                pushWake: {
                  reference: 'prf_live_notes_phase1',
                  collapseId: null,
                  eventType: 'mail',
                },
              })
            : await runtime.runBackgroundWake({ trigger: 'processing' });

        expect(wakeRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(sawConcreteNotesStore).toBe(true);

        const { store: verifyCache } = await openCacheDatabase({
          dbPath: layout.cacheDbPath,
          driver: harness.ports.platform.sqliteDriver,
        });
        try {
          expect(await readNoteFromStore({ cache: verifyCache }, 'nt_live_del')).toBeNull();
          expect((await readNoteFromStore({ cache: verifyCache }, 'nt_live_pin'))?.pinned).toBe(
            true,
          );
          expect(await listRecentOpenedItems(verifyCache)).toEqual([]);
        } finally {
          await verifyCache.close();
        }
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    }
  });
});
