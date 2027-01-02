import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, QueryObserver, useQuery } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';

import { AuthorizedImage, clearAuthorizedImageCache } from '@/core';
import { DEFAULT_APP_PREFERENCES, type SessionTeardownCallback } from '@/core/runtime/app-stores';
import { MAIL_QUERY_KEYS } from '@/screens/email/mail-queries';
import { SEARCH_QUERY_KEYS } from '@/screens/search/search-query';
import {
  createDiskFullGuard,
  listRecentOpenedItems,
  openCacheDatabase,
  recordRecentOpenedItem,
  type CacheStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { createMobileAppStores, type NotesReadThroughStore } from '@/stores';
import { PersonAvatar } from '@/surfaces';
import { ThemeProvider } from '@/theme';

import {
  composeInvalidationRegistries,
  createInactiveTabInvalidationRegistry,
  createMailCacheInvalidationRegistry,
  createNotesHydratorInvalidationRegistry,
  createPreferencesInvalidationRegistry,
  createPushDeviceInvalidationRegistry,
  defaultQueryKeysForChange,
  getFocusedTabPillar,
  getTabPillarForQueryKey,
  invalidateAllSyncQueries,
  invalidateDefaultQueriesForChange,
  invalidateQueriesForChanges,
  invalidateQueriesForOperationalEvent,
  isPushDeviceSyncChange,
  isTabFocused,
  refetchInvalidatedQueriesForPillar,
  resetTabFocusState,
  setPillarSurfaceVisible,
  setTabFocused,
  subscribeTabFocusChange,
  type SyncPillarInvalidationRegistry,
  type SyncReconcileStores,
} from './invalidation';

function createNoopReconcileStores(): SyncReconcileStores {
  return {
    markSyncTombstones: () => ({
      markEpoch: 1,
      markedCount: 0,
      notifiedDriveIds: new Set<string>(),
      alreadyMarked: true,
    }),
    reconcileSyncChanges: async () => ({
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
    }),
  };
}

function createManagedStoresForCache(cacheStore: CacheStore) {
  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
  });
  const teardowns = new Set<SessionTeardownCallback>();
  const stores = createMobileAppStores({
    scope: { instanceUrl: 'https://outpost.example.test', familyId: 'fam_1', userId: 'usr_1' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => [],
    httpTransport: {
      instanceUrl: 'https://outpost.example.test',
      getAccessToken: async () => 'tok',
      fetchImpl: globalThis.fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard: (opts) => createDiskFullGuard(opts),
    getPreferences: async () => DEFAULT_APP_PREFERENCES,
    registerSessionTeardown: (fn) => {
      teardowns.add(fn);
      return () => {
        teardowns.delete(fn);
      };
    },
  });
  return {
    stores,
    dispose: async () => {
      for (const fn of teardowns) {
        await Promise.resolve(fn()).catch(() => undefined);
      }
    },
  };
}

describe('Contacts SSE invalidation & AuthorizedImage cache busting (#1205)', () => {
  beforeEach(() => {
    clearAuthorizedImageCache();
  });

  it('includes Mail, Unified Search, and Calendar photo prefixes in defaultQueryKeysForChange for contacts', () => {
    const keys = defaultQueryKeysForChange({
      seq: 42,
      pillar: 'contacts',
      resource_type: 'contact',
      resource_id: 'cnt_maya',
      op: 'upsert',
    });

    expect(keys).toEqual(
      expect.arrayContaining([
        ['contacts'],
        ['calendar-birthdays'],
        MAIL_QUERY_KEYS.senderPhotosPrefix,
        SEARCH_QUERY_KEYS.senderPhotosPrefix,
        ['calendar', 'attendee-photos'],
      ]),
    );
  });

  it('invalidates Mail, Unified Search, and Calendar sender-photo queries and busts AuthorizedImage cache on Contacts SSE item.changed', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const mailPhotoKey = MAIL_QUERY_KEYS.senderPhotos('maya@example.com|msg_1');
    const searchPhotoKey = SEARCH_QUERY_KEYS.senderPhotos('maya@example.com|msg_1');
    const calPhotoKey = ['calendar', 'attendee-photos', 'maya@example.com'] as const;

    queryClient.setQueryData(mailPhotoKey, {
      'email:maya@example.com': {
        email: 'maya@example.com',
        contact_id: 'cnt_maya',
        photo_url: '/api/v1/contacts/cnt_maya/photo?v=1',
        source: 'contact',
      },
    });
    queryClient.setQueryData(searchPhotoKey, {
      'email:maya@example.com': {
        email: 'maya@example.com',
        contact_id: 'cnt_maya',
        photo_url: '/api/v1/contacts/cnt_maya/photo?v=1',
        source: 'contact',
      },
    });
    queryClient.setQueryData(calPhotoKey, {
      'email:maya@example.com': {
        email: 'maya@example.com',
        contact_id: 'cnt_maya',
        photo_url: '/api/v1/contacts/cnt_maya/photo?v=1',
        source: 'contact',
      },
    });

    const firstPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const updatedJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const callsByUrl: Record<string, number> = {};
    let mayaUpdated = false;

    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      callsByUrl[url] = (callsByUrl[url] ?? 0) + 1;
      if (url.includes('cnt_maya')) {
        const bytes = mayaUpdated ? updatedJpeg : firstPng;
        const mime = mayaUpdated ? 'image/jpeg' : 'image/png';
        return new Response(bytes, { status: 200, headers: { 'Content-Type': mime } });
      }
      if (url.includes('cnt_newly_uploaded')) {
        if (!mayaUpdated) {
          return new Response('', { status: 404 });
        }
        return new Response(updatedJpeg, {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        });
      }
      return new Response(firstPng, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }) as unknown as typeof fetch;

    const view = await render(
      <ThemeProvider initialMode="light">
        <AuthorizedImage
          testID="sse-maya-photo"
          uri="/api/v1/contacts/cnt_maya/photo?v=1"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-sse'}
          fetchImpl={fetchMock}
          fallback={<Text testID="sse-maya-fb">ML</Text>}
        />
        <PersonAvatar
          testID="sse-new-avatar"
          imageTestID="sse-new-avatar-img"
          initialsTestID="sse-new-avatar-initials"
          name="Ada Lovelace"
          email="ada@example.com"
          photoUrl="/api/v1/contacts/cnt_newly_uploaded/photo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-sse'}
          fetchImpl={fetchMock}
        />
        <AuthorizedImage
          testID="sse-other-photo"
          uri="/api/v1/contacts/cnt_other/photo?v=1"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-sse'}
          fetchImpl={fetchMock}
          fallback={<Text testID="sse-other-fb">OT</Text>}
        />
      </ThemeProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('sse-maya-photo').props.source).toEqual({
          uri: 'data:image/png;base64,iVBORw==',
        });
        expect(screen.getByTestId('sse-new-avatar-initials').props.children).toBe('AL');
        expect(screen.getByTestId('sse-other-photo').props.source).toEqual({
          uri: 'data:image/png;base64,iVBORw==',
        });
      });

      // Contacts SSE arrives for Maya (updated photo) and Ada (newly uploaded photo).
      mayaUpdated = true;
      await act(async () => {
        await invalidateQueriesForChanges(
          queryClient,
          [
            {
              seq: 43,
              pillar: 'contacts',
              resource_type: 'contact',
              resource_id: 'cnt_maya',
              op: 'upsert',
            },
            {
              seq: 44,
              pillar: 'contacts',
              resource_type: 'contact',
              resource_id: 'cnt_newly_uploaded',
              op: 'upsert',
            },
          ],
          undefined,
          { stores: createNoopReconcileStores() },
        );
      });

      // All three sender/attendee photo query families are invalidated immediately.
      expect(queryClient.getQueryState(mailPhotoKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(searchPhotoKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(calPhotoKey)?.isInvalidated).toBe(true);

      // Both changed contact photos re-fetch immediately (even Ada's previously 404'd PersonAvatar latch).
      await waitFor(() => {
        expect(screen.getByTestId('sse-maya-photo').props.source).toEqual({
          uri: 'data:image/jpeg;base64,/9j/4A==',
        });
        expect(screen.getByTestId('sse-new-avatar-img').props.source).toEqual({
          uri: 'data:image/jpeg;base64,/9j/4A==',
        });
      });

      // Unrelated contact stayed cached without redundant network requests.
      expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_other/photo?v=1']).toBe(
        1,
      );
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('evicts contact photo cache through invalidateDefaultQueriesForChange and invalidates photo queries on contacts sync.status', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const mailPhotoKey = MAIL_QUERY_KEYS.senderPhotos('bob@example.com|msg_2');
    const searchPhotoKey = SEARCH_QUERY_KEYS.senderPhotos('bob@example.com|msg_2');
    queryClient.setQueryData(mailPhotoKey, {
      'email:bob@example.com': {
        source: 'contact',
        photo_url: '/api/v1/contacts/cnt_bob/photo?v=1',
      },
    });
    queryClient.setQueryData(searchPhotoKey, {
      'email:bob@example.com': {
        source: 'contact',
        photo_url: '/api/v1/contacts/cnt_bob/photo?v=1',
      },
    });

    try {
      invalidateQueriesForOperationalEvent(queryClient, 'sync.status', { pillar: 'contacts' });
      expect(queryClient.getQueryState(mailPhotoKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(searchPhotoKey)?.isInvalidated).toBe(true);

      // Re-seed fresh queries and verify custom-registry helper path (`invalidateDefaultQueriesForChange`) invalidates both.
      queryClient.setQueryData(mailPhotoKey, {
        'email:bob@example.com': {
          source: 'contact',
          photo_url: '/api/v1/contacts/cnt_bob/photo?v=2',
        },
      });
      queryClient.setQueryData(searchPhotoKey, {
        'email:bob@example.com': {
          source: 'contact',
          photo_url: '/api/v1/contacts/cnt_bob/photo?v=2',
        },
      });

      invalidateDefaultQueriesForChange(queryClient, {
        seq: 45,
        pillar: 'contacts',
        resource_type: 'contact',
        resource_id: 'cnt_bob',
        op: 'upsert',
      });
      expect(queryClient.getQueryState(mailPhotoKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(searchPhotoKey)?.isInvalidated).toBe(true);
    } finally {
      queryClient.clear();
    }
  });

  it('deduplicates queryClient.invalidateQueries across large catch-up batches even with custom pillar registries', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const seenChangeIds: string[] = [];

    const customRegistry: SyncPillarInvalidationRegistry = {
      mail: (qc, change) => {
        invalidateDefaultQueriesForChange(qc, change);
        seenChangeIds.push(change.resource_id);
      },
      notes: (qc, change) => {
        invalidateDefaultQueriesForChange(qc, change);
        seenChangeIds.push(change.resource_id);
      },
    };

    const changes = [
      ...Array.from({ length: 150 }, (_, i) => ({
        seq: i + 1,
        pillar: 'mail',
        resource_type: 'message',
        resource_id: `msg_${i + 1}`,
        op: 'upsert' as const,
      })),
      ...Array.from({ length: 50 }, (_, i) => ({
        seq: 151 + i,
        pillar: 'notes',
        resource_type: 'note',
        resource_id: `note_${i + 1}`,
        op: 'upsert' as const,
      })),
    ];

    try {
      await invalidateQueriesForChanges(queryClient, changes, customRegistry, {
        stores: createNoopReconcileStores(),
      });

      // Every custom handler still observed every change in order.
      expect(seenChangeIds).toHaveLength(200);
      // Simple queryKey invalidations were coalesced to once per unique key:
      // ['mail'], ['notes'], ['drive'], ['tags'].
      const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
      expect(invalidatedKeys).toEqual([['mail'], ['notes'], ['drive'], ['tags']]);
    } finally {
      invalidateSpy.mockRestore();
      queryClient.clear();
    }
  });

  it('reconciles Mail bulk cache tombstones and quietly refreshes inactive Mail caches on foreground delta catch-up (#1322)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-invalidation-'));
    const driver = createNodeSqliteDriver();
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { stores, dispose } = createManagedStoresForCache(cacheStore);

    try {
      await stores.mail.upsertConversations([
        {
          threadId: 'thr_single_del',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Single message to delete',
          latestAt: '2026-12-20T10:00:00.000Z',
        },
        {
          threadId: 'thr_multi_del',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Multi-message thread',
          latestAt: '2026-12-20T10:05:00.000Z',
          detail: {
            id: 'thr_multi_del',
            account_id: 'acc_1',
            messages: [
              { id: 'msg_keep', folder_id: 'fld_inbox' },
              { id: 'msg_drop', folder_id: 'fld_inbox' },
            ],
          },
        },
      ]);
      await stores.mail.upsertMessages([
        {
          messageId: 'msg_single_del',
          threadId: 'thr_single_del',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:00:00.000Z',
        },
        {
          messageId: 'msg_keep',
          threadId: 'thr_multi_del',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:05:00.000Z',
        },
        {
          messageId: 'msg_drop',
          threadId: 'thr_multi_del',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:02:00.000Z',
        },
      ]);

      let mailTabActive = false;
      const refreshes: {
        readonly threadIds: readonly string[];
        readonly messageIds: readonly string[];
      }[] = [];

      const mailCache = createMailCacheInvalidationRegistry({
        stores,
        isMailTabActive: () => mailTabActive,
        onInactiveMailRefresh: async ({ threadIds, messageIds }) => {
          refreshes.push({ threadIds: [...threadIds], messageIds: [...messageIds] });
        },
      });

      // 1. Inactive Mail tab receives server `mail_message` delete tombstones + upserts.
      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_single_del',
            op: 'delete',
          },
          {
            seq: 2,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_drop',
            op: 'delete',
          },
          {
            seq: 3,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_new_1',
            op: 'upsert',
          },
          {
            seq: 4,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_new_1',
            op: 'upsert',
          },
        ],
        mailCache.registry,
        { stores },
      );
      await mailCache.waitForIdle();

      // Single-message thread disappears completely when its only message is deleted!
      expect(await stores.mail.readCachedMessage('msg_single_del')).toBeNull();
      expect(await stores.mail.readConversation('thr_single_del')).toBeNull();
      // Multi-message thread immediately prunes deleted msg_drop and queues thr_multi_del for refetch!
      expect(await stores.mail.readCachedMessage('msg_drop')).toBeNull();
      const keptConv = await stores.mail.readConversation('thr_multi_del');
      expect(keptConv?.messages?.map((m) => m.id)).toEqual(['msg_keep']);

      // Coalesced to one quiet inactive refresh with deduplicated IDs.
      expect(refreshes).toEqual([{ threadIds: ['thr_multi_del'], messageIds: ['msg_new_1'] }]);

      // 2. When Mail tab IS active, quiet inactive refresher does NOT run (active queries handle it).
      mailTabActive = true;
      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 6,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_active_1',
            op: 'upsert',
          },
        ],
        mailCache.registry,
        { stores },
      );
      await mailCache.waitForIdle();
      expect(refreshes).toHaveLength(1);

      mailCache.dispose();
    } finally {
      queryClient.clear();
      await dispose();
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('provides a pluggable inactive-tab invalidation fetcher registry for Calendar, Contacts, Tasks, Drive, and Notes (#1326)', async () => {
    resetTabFocusState();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const refreshedByPillar: Record<string, string[][]> = {};
    const reconciledIds: string[] = [];
    let foreground = true;

    const inactiveRegistry = createInactiveTabInvalidationRegistry({
      shouldRunQuietRefresh: () => foreground,
      pillars: {
        calendar: {
          reconcile: (change) => {
            reconciledIds.push(`cal:${change.resource_id}`);
          },
          refresh: async ({ changes }) => {
            refreshedByPillar.calendar = [
              ...(refreshedByPillar.calendar ?? []),
              changes.map((c) => c.resource_id),
            ];
          },
        },
      },
    });

    // Downstream pillars (e.g. Drive #1327, Notes #1331) plug in via `.register()`
    // without editing `invalidation.ts`.
    const unregisterDrive = inactiveRegistry.register('drive', {
      refresh: async ({ changes }) => {
        refreshedByPillar.drive = [
          ...(refreshedByPillar.drive ?? []),
          changes.map((c) => c.resource_id),
        ];
      },
    });
    inactiveRegistry.register('notes', {
      refresh: async ({ changes }) => {
        refreshedByPillar.notes = [
          ...(refreshedByPillar.notes ?? []),
          changes.map((c) => c.resource_id),
        ];
      },
    });

    const composed = composeInvalidationRegistries(inactiveRegistry.registry);

    try {
      const noopStores = createNoopReconcileStores();
      // Calendar is focused; Drive and Notes are inactive.
      setTabFocused('calendar', true);
      expect(isTabFocused('calendar')).toBe(true);
      expect(isTabFocused('drive')).toBe(false);

      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_1',
            op: 'upsert',
          },
          {
            seq: 2,
            pillar: 'drive',
            resource_type: 'drive_item',
            resource_id: 'fil_1',
            op: 'upsert',
          },
          {
            seq: 3,
            pillar: 'drive',
            resource_type: 'drive_item',
            resource_id: 'fil_2',
            op: 'upsert',
          },
          { seq: 4, pillar: 'notes', resource_type: 'note', resource_id: 'not_1', op: 'upsert' },
        ],
        composed,
        { stores: noopStores },
      );
      await inactiveRegistry.waitForIdle();

      // Reconcile ALWAYS runs even when the tab is active, while quiet refresh skips active Calendar.
      expect(reconciledIds).toEqual(['cal:evt_1']);
      expect(refreshedByPillar.calendar).toBeUndefined();
      // Coalesced Drive batch + Notes batch ran quietly because those tabs were inactive.
      expect(refreshedByPillar.drive).toEqual([['fil_1', 'fil_2']]);
      expect(refreshedByPillar.notes).toEqual([['not_1']]);

      // Switching away from Calendar allows quiet Calendar refresh; backgrounding skips all.
      setTabFocused('calendar', false);
      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 5,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_2',
            op: 'upsert',
          },
          {
            seq: 6,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_3',
            op: 'delete',
          },
        ],
        composed,
        { stores: noopStores },
      );
      await inactiveRegistry.waitForIdle('calendar');
      expect(refreshedByPillar.calendar).toEqual([['evt_2', 'evt_3']]);

      foreground = false;
      await invalidateQueriesForChanges(
        queryClient,
        [{ seq: 7, pillar: 'notes', resource_type: 'note', resource_id: 'not_bg', op: 'upsert' }],
        composed,
        { stores: noopStores },
      );
      await inactiveRegistry.waitForIdle();
      expect(refreshedByPillar.notes).toEqual([['not_1']]);

      // Unregistering Drive removes it cleanly from the live registry.
      unregisterDrive();
      expect(Object.hasOwn(inactiveRegistry.registry, 'drive')).toBe(false);

      // Registering a pillar AFTER composeInvalidationRegistries still fires dynamically (#1326).
      foreground = true;
      let resolveReconcile: (() => void) | null = null;
      const reconcileGate = new Promise<void>((resolve) => {
        resolveReconcile = resolve;
      });
      const lateCalls: string[] = [];
      inactiveRegistry.register('drive', {
        reconcile: async (change) => {
          lateCalls.push(`reconcile-start:${change.resource_id}`);
          await reconcileGate;
          lateCalls.push(`reconcile-end:${change.resource_id}`);
        },
        refresh: async ({ changes }) => {
          lateCalls.push(`refresh:${changes.map((c) => c.resource_id).join(',')}`);
        },
      });

      const pendingInvalidation = invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 8,
            pillar: 'drive',
            resource_type: 'drive_item',
            resource_id: 'fil_late',
            op: 'upsert',
          },
        ],
        composed,
        { stores: noopStores },
      );
      let idleDone = false;
      const idlePromise = inactiveRegistry.waitForIdle('drive').then(() => {
        idleDone = true;
      });
      await Promise.resolve();
      // waitForIdle must wait for in-flight reconcile as well as scheduled refresh.
      expect(idleDone).toBe(false);
      resolveReconcile!();
      await pendingInvalidation;
      await idlePromise;
      expect(idleDone).toBe(true);
      expect(lateCalls).toEqual([
        'reconcile-start:fil_late',
        'reconcile-end:fil_late',
        'refresh:fil_late',
      ]);
    } finally {
      inactiveRegistry.dispose();
      resetTabFocusState();
      queryClient.clear();
    }
  });
});

describe('push_device SSE invalidation (#1328)', () => {
  it('maps settings/push_device changes strictly to ["push", "devices"] without over-invalidating unrelated settings queries', async () => {
    const pushChange = {
      seq: 101,
      pillar: 'settings',
      resource_type: 'push_device',
      resource_id: 'mpd_123',
      op: 'upsert' as const,
    };
    const prefsChange = {
      seq: 102,
      pillar: 'settings',
      resource_type: 'preferences',
      resource_id: 'prefs',
      op: 'upsert' as const,
    };

    expect(defaultQueryKeysForChange(pushChange)).toEqual([['push', 'devices']]);
    expect(isPushDeviceSyncChange(pushChange)).toBe(true);
    expect(isPushDeviceSyncChange(prefsChange)).toBe(false);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const notified: string[] = [];
    const registry = createPushDeviceInvalidationRegistry((change) => {
      notified.push(change.resource_id);
    });

    const noopStores = createNoopReconcileStores();
    await invalidateQueriesForChanges(queryClient, [pushChange], registry, { stores: noopStores });

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['push', 'devices'] });
    expect(notified).toEqual(['mpd_123']);

    invalidateSpy.mockClear();
    notified.length = 0;

    await invalidateQueriesForChanges(queryClient, [prefsChange], registry, { stores: noopStores });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['settings'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['me', 'preferences'] });
    expect(notified).toEqual([]);

    queryClient.clear();
  });
});

describe('Split active vs. inactive tab invalidation (#1406)', () => {
  afterEach(() => {
    resetTabFocusState();
  });

  it('uses refetchType "active" for the focused tab and "none" plus coalesced quiet refresh for inactive mounted tabs', async () => {
    resetTabFocusState();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: 5 * 60_000,
          refetchOnWindowFocus: false,
        },
      },
    });

    const fetchCounts = {
      mail: 0,
      calendar: 0,
      drive: 0,
      tasks: 0,
      notes: 0,
      contacts: 0,
    };

    function MountedTabsProbe() {
      const mailQ = useQuery({
        queryKey: ['mail', 'list', 'unified:all_inboxes'],
        queryFn: async () => {
          fetchCounts.mail += 1;
          return `mail-v${fetchCounts.mail}`;
        },
      });
      const calQ = useQuery({
        queryKey: ['calendar', 'occurrences', '2026-12-01', '2026-12-31'],
        queryFn: async () => {
          fetchCounts.calendar += 1;
          return `cal-v${fetchCounts.calendar}`;
        },
      });
      const driveQ = useQuery({
        queryKey: ['drive', 'list', 'root'],
        queryFn: async () => {
          fetchCounts.drive += 1;
          return `drive-v${fetchCounts.drive}`;
        },
      });
      const tasksQ = useQuery({
        queryKey: ['tasks', 'list', 'today'],
        queryFn: async () => {
          fetchCounts.tasks += 1;
          return `tasks-v${fetchCounts.tasks}`;
        },
      });
      const notesQ = useQuery({
        queryKey: ['notes', 'list', 'all'],
        queryFn: async () => {
          fetchCounts.notes += 1;
          return `notes-v${fetchCounts.notes}`;
        },
      });
      const contactsQ = useQuery({
        queryKey: ['contacts', 'list', 'all'],
        queryFn: async () => {
          fetchCounts.contacts += 1;
          return `contacts-v${fetchCounts.contacts}`;
        },
      });

      return (
        <Text testID="mounted-tabs">
          {[mailQ.data, calQ.data, driveQ.data, tasksQ.data, notesQ.data, contactsQ.data].join('|')}
        </Text>
      );
    }

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <MountedTabsProbe />
      </QueryClientProvider>,
    );

    const quietRefreshes: Record<string, string[][]> = {};
    const inactiveRegistry = createInactiveTabInvalidationRegistry({
      pillars: {
        calendar: {
          refresh: async ({ changes }) => {
            quietRefreshes.calendar = [
              ...(quietRefreshes.calendar ?? []),
              changes.map((c) => c.resource_id),
            ];
          },
        },
        drive: {
          refresh: async ({ changes }) => {
            quietRefreshes.drive = [
              ...(quietRefreshes.drive ?? []),
              changes.map((c) => c.resource_id),
            ];
          },
        },
        tasks: {
          refresh: async ({ changes }) => {
            quietRefreshes.tasks = [
              ...(quietRefreshes.tasks ?? []),
              changes.map((c) => c.resource_id),
            ];
          },
        },
        notes: {
          refresh: async ({ changes }) => {
            quietRefreshes.notes = [
              ...(quietRefreshes.notes ?? []),
              changes.map((c) => c.resource_id),
            ];
          },
        },
        contacts: {
          refresh: async ({ changes }) => {
            quietRefreshes.contacts = [
              ...(quietRefreshes.contacts ?? []),
              changes.map((c) => c.resource_id),
            ];
          },
        },
      },
    });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    try {
      await waitFor(() => {
        expect(screen.getByTestId('mounted-tabs').props.children).toBe(
          'mail-v1|cal-v1|drive-v1|tasks-v1|notes-v1|contacts-v1',
        );
      });

      // Focus Mail tab; all other 5 mounted tabs are inactive.
      setTabFocused('mail', true);
      expect(getFocusedTabPillar()).toBe('mail');
      expect(getTabPillarForQueryKey(['calendar-birthdays', '2026-12-01'])).toBe('calendar');
      expect(getTabPillarForQueryKey(['push', 'devices'])).toBeNull();

      await act(async () => {
        await invalidateQueriesForChanges(
          queryClient,
          [
            {
              seq: 1,
              pillar: 'mail',
              resource_type: 'mail_message',
              resource_id: 'msg_1',
              op: 'upsert',
            },
            {
              seq: 2,
              pillar: 'calendar',
              resource_type: 'event',
              resource_id: 'evt_1',
              op: 'upsert',
            },
            {
              seq: 3,
              pillar: 'calendar',
              resource_type: 'event',
              resource_id: 'evt_2',
              op: 'upsert',
            },
            { seq: 4, pillar: 'drive', resource_type: 'item', resource_id: 'fil_1', op: 'upsert' },
            { seq: 5, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_1', op: 'upsert' },
            { seq: 6, pillar: 'notes', resource_type: 'note', resource_id: 'nte_1', op: 'upsert' },
            {
              seq: 7,
              pillar: 'contacts',
              resource_type: 'contact',
              resource_id: 'cnt_1',
              op: 'upsert',
            },
          ],
          inactiveRegistry.registry,
          { stores: createNoopReconcileStores() },
        );
        await inactiveRegistry.waitForIdle();
      });

      // Focused Mail tab refetched immediately with refetchType: 'active'.
      await waitFor(() => {
        expect(fetchCounts.mail).toBe(2);
      });

      // Inactive mounted tabs did NOT fire live observer refetches!
      expect(fetchCounts.calendar).toBe(1);
      expect(fetchCounts.drive).toBe(1);
      expect(fetchCounts.tasks).toBe(1);
      expect(fetchCounts.notes).toBe(1);
      expect(fetchCounts.contacts).toBe(1);

      // Inactive queries WERE marked invalidated (refetchType: 'none') so switching tabs reconciles them.
      expect(
        queryClient.getQueryState(['calendar', 'occurrences', '2026-12-01', '2026-12-31'])
          ?.isInvalidated,
      ).toBe(true);
      expect(queryClient.getQueryState(['drive', 'list', 'root'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['tasks', 'list', 'today'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['notes', 'list', 'all'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['contacts', 'list', 'all'])?.isInvalidated).toBe(true);

      // Verify exact refetchType arguments passed to queryClient.invalidateQueries.
      const callsByRoot = new Map(
        invalidateSpy.mock.calls.map((call) => [JSON.stringify(call[0]?.queryKey), call[0]]),
      );
      expect(callsByRoot.get(JSON.stringify(['mail']))).toEqual({
        queryKey: ['mail'],
        refetchType: 'active',
      });
      expect(callsByRoot.get(JSON.stringify(['mail', 'sender-photos']))).toEqual({
        queryKey: ['mail', 'sender-photos'],
        refetchType: 'active',
      });
      expect(callsByRoot.get(JSON.stringify(['calendar']))).toEqual({
        queryKey: ['calendar'],
        refetchType: 'none',
      });
      expect(callsByRoot.get(JSON.stringify(['calendar-birthdays']))).toEqual({
        queryKey: ['calendar-birthdays'],
        refetchType: 'none',
      });
      expect(callsByRoot.get(JSON.stringify(['drive']))).toEqual({
        queryKey: ['drive'],
        refetchType: 'none',
      });
      expect(callsByRoot.get(JSON.stringify(['tasks']))).toEqual({
        queryKey: ['tasks'],
        refetchType: 'none',
      });
      expect(callsByRoot.get(JSON.stringify(['notes']))).toEqual({
        queryKey: ['notes'],
        refetchType: 'none',
      });
      expect(callsByRoot.get(JSON.stringify(['contacts']))).toEqual({
        queryKey: ['contacts'],
        refetchType: 'none',
      });

      // Coalesced quiet background refreshes ran once per inactive pillar.
      expect(quietRefreshes).toEqual({
        calendar: [['evt_1', 'evt_2']],
        drive: [['fil_1']],
        tasks: [['tsk_1']],
        notes: [['nte_1']],
        contacts: [['cnt_1']],
      });

      // Switching to Calendar reconciles its invalidated query on focus, without refetching already-fresh tabs.
      const focusEvents: { pillar: string; active: boolean }[] = [];
      const unsubFocus = subscribeTabFocusChange((pillar, active) => {
        focusEvents.push({ pillar, active });
      });
      setTabFocused('mail', false);
      setTabFocused('calendar', true);
      unsubFocus();
      expect(focusEvents).toEqual([
        { pillar: 'mail', active: false },
        { pillar: 'calendar', active: true },
      ]);

      await act(async () => {
        refetchInvalidatedQueriesForPillar(queryClient, 'calendar');
      });
      await waitFor(() => {
        expect(fetchCounts.calendar).toBe(2);
      });
      // Re-invoking when Calendar is no longer invalidated fires zero refetches.
      await act(async () => {
        refetchInvalidatedQueriesForPillar(queryClient, 'calendar');
      });
      expect(fetchCounts.calendar).toBe(2);
    } finally {
      invalidateSpy.mockRestore();
      inactiveRegistry.dispose();
      await view.unmount();
      queryClient.clear();
    }
  });

  it('refreshes Mail folder badges on mail.counts_updated without refetching hidden Mail lists when Mail is inactive', async () => {
    resetTabFocusState();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: 5 * 60_000,
          refetchOnWindowFocus: false,
        },
      },
    });
    let listFetches = 0;
    let folderFetches = 0;

    function MailProbe() {
      const listQ = useQuery({
        queryKey: ['mail', 'list', 'unified:all_inboxes'],
        queryFn: async () => {
          listFetches += 1;
          return listFetches;
        },
      });
      const foldersQ = useQuery({
        queryKey: ['mail', 'folders'],
        queryFn: async () => {
          folderFetches += 1;
          return folderFetches;
        },
      });
      return <Text testID="mail-counts-probe">{`${listQ.data}|${foldersQ.data}`}</Text>;
    }

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <MailProbe />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByTestId('mail-counts-probe').props.children).toBe('1|1');
      });

      setTabFocused('calendar', true);
      await act(async () => {
        invalidateQueriesForOperationalEvent(queryClient, 'mail.counts_updated', null);
      });

      await waitFor(() => {
        expect(folderFetches).toBe(2);
      });
      expect(listFetches).toBe(1);
      expect(
        queryClient.getQueryState(['mail', 'list', 'unified:all_inboxes'])?.isInvalidated,
      ).toBe(true);
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('splits invalidateAllSyncQueries so a 410 rebuild only actively refetches the focused tab and non-tab queries', async () => {
    resetTabFocusState();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: 5 * 60_000,
          refetchOnWindowFocus: false,
        },
      },
    });
    const counts = { mail: 0, calendar: 0, prefs: 0 };

    function RebuildProbe() {
      const mailQ = useQuery({
        queryKey: ['mail', 'list', 'unified:all_inboxes'],
        queryFn: async () => ++counts.mail,
      });
      const calQ = useQuery({
        queryKey: ['calendar', 'occurrences', '2026-12-01', '2026-12-31'],
        queryFn: async () => ++counts.calendar,
      });
      const prefsQ = useQuery({
        queryKey: ['me', 'preferences'],
        queryFn: async () => ++counts.prefs,
      });
      return <Text testID="rebuild-probe">{`${mailQ.data}|${calQ.data}|${prefsQ.data}`}</Text>;
    }

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <RebuildProbe />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByTestId('rebuild-probe').props.children).toBe('1|1|1');
      });

      setTabFocused('mail', true);
      await act(async () => {
        invalidateAllSyncQueries(queryClient);
      });

      await waitFor(() => {
        expect(counts.mail).toBe(2);
        expect(counts.prefs).toBe(2);
      });
      expect(counts.calendar).toBe(1);
      expect(
        queryClient.getQueryState(['calendar', 'occurrences', '2026-12-01', '2026-12-31'])
          ?.isInvalidated,
      ).toBe(true);
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('supports async shouldRunQuietRefresh gating (e.g. Low Power Mode deferral) while still reconciling delete tombstones', async () => {
    resetTabFocusState();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let allowQuietRefresh = false;
    const reconciled: string[] = [];
    const refreshed: string[][] = [];

    const registry = createInactiveTabInvalidationRegistry({
      shouldRunQuietRefresh: async () => allowQuietRefresh,
      pillars: {
        calendar: {
          reconcile: (change) => {
            reconciled.push(change.resource_id);
          },
          refresh: async ({ changes }) => {
            refreshed.push(changes.map((c) => c.resource_id));
          },
        },
      },
    });

    try {
      const noopStores = createNoopReconcileStores();
      setTabFocused('mail', true);
      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_del',
            op: 'delete',
          },
        ],
        registry.registry,
        { stores: noopStores },
      );
      await registry.waitForIdle();

      expect(reconciled).toEqual(['evt_del']);
      expect(refreshed).toEqual([]);

      allowQuietRefresh = true;
      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 2,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_up',
            op: 'upsert',
          },
        ],
        registry.registry,
        { stores: noopStores },
      );
      await registry.waitForIdle();

      expect(reconciled).toEqual(['evt_del', 'evt_up']);
      expect(refreshed).toEqual([['evt_up']]);
    } finally {
      registry.dispose();
      queryClient.clear();
    }
  });

  it('keeps shell Tasks badge counts fresh when Tasks is inactive and treats Tasks as active when Workbench drawer is open', async () => {
    resetTabFocusState();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: 5 * 60_000,
          refetchOnWindowFocus: false,
        },
      },
    });
    let listFetches = 0;
    let countsFetches = 0;

    function TasksAndBadgeProbe() {
      const listQ = useQuery({
        queryKey: ['tasks', 'list', 'today'],
        queryFn: async () => ++listFetches,
      });
      const countsQ = useQuery({
        queryKey: ['tasks', 'counts', 'UTC'],
        queryFn: async () => ++countsFetches,
      });
      return <Text testID="tasks-workbench-probe">{`${listQ.data}|${countsQ.data}`}</Text>;
    }

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <TasksAndBadgeProbe />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByTestId('tasks-workbench-probe').props.children).toBe('1|1');
      });

      // Mail is focused and Workbench is closed: Tasks badge refreshes, hidden Tasks list stays quiet.
      const noopStores = createNoopReconcileStores();
      setTabFocused('mail', true);
      await act(async () => {
        await invalidateQueriesForChanges(
          queryClient,
          [{ seq: 1, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_1', op: 'upsert' }],
          undefined,
          { stores: noopStores },
        );
      });
      await waitFor(() => {
        expect(countsFetches).toBe(2);
      });
      expect(listFetches).toBe(1);
      expect(queryClient.getQueryState(['tasks', 'list', 'today'])?.isInvalidated).toBe(true);

      // Opening Workbench drawer makes Tasks visible on screen -> Tasks deltas actively refresh!
      const visibilityEvents: { pillar: string; active: boolean }[] = [];
      const unsub = subscribeTabFocusChange((pillar, active) => {
        visibilityEvents.push({ pillar, active });
      });
      setPillarSurfaceVisible('workbench', 'tasks', true);
      unsub();
      expect(visibilityEvents).toEqual([{ pillar: 'tasks', active: true }]);

      await act(async () => {
        await invalidateQueriesForChanges(
          queryClient,
          [{ seq: 2, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_2', op: 'upsert' }],
          undefined,
          { stores: noopStores },
        );
      });
      await waitFor(() => {
        expect(listFetches).toBe(2);
        expect(countsFetches).toBe(3);
      });

      setPillarSurfaceVisible('workbench', 'tasks', false);
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });
});

describe('Store-backed sync reconciliation cutover (#1696)', () => {
  afterEach(() => {
    resetTabFocusState();
  });

  it('marks tombstones synchronously BEFORE flushRecordedKeys triggers active refetches, fencing stale in-flight fetches without dropping post-fence refetches', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-sync-fence-race-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: 5 * 60_000,
          gcTime: Infinity,
        },
      },
    });

    try {
      const taskV1 = {
        id: 'tsk_race',
        task_number: 42,
        ref: 'T-42',
        column_id: 'col_inbox',
        title: 'Stale pre-delete task',
        description: '',
        priority: 'medium' as const,
        position: 'a0',
        has_recurrence: false,
        is_blocked: false,
        tags: [],
        subtasks: [],
        version: 1,
        etag: '"v1"',
        created_at: '2026-12-20T00:00:00Z',
        updated_at: '2026-12-20T00:00:00Z',
      };
      const taskV2 = {
        ...taskV1,
        title: 'Restored post-fence task',
        version: 2,
        etag: '"v2"',
        updated_at: '2026-12-20T00:05:00Z',
      };

      const order: string[] = [];
      let callCount = 0;
      let resolveStaleResponse!: (res: Response) => void;
      let resolvePostFenceResponse!: (res: Response) => void;
      let notifyStaleStarted!: () => void;
      let notifyPostFenceStarted!: () => void;
      const staleStarted = new Promise<void>((resolve) => {
        notifyStaleStarted = resolve;
      });
      const postFenceStarted = new Promise<void>((resolve) => {
        notifyPostFenceStarted = resolve;
      });

      const fetchImpl: typeof fetch = async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(JSON.stringify(taskV1), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (callCount === 2) {
          order.push('stale_fetch_http_started');
          notifyStaleStarted();
          return new Promise<Response>((resolve) => {
            resolveStaleResponse = resolve;
          });
        }
        order.push('post_fence_refetch_http_started');
        notifyPostFenceStarted();
        return new Promise<Response>((resolve) => {
          resolvePostFenceResponse = resolve;
        });
      };

      const apiClient = createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
        fetch: fetchImpl,
      });

      const realStores = createMobileAppStores({
        scope: { instanceUrl: 'https://outpost.example.test', familyId: 'fam_1', userId: 'usr_1' },
        storage: { cache: cacheStore },
        apiClient,
        backgroundApiClient: apiClient,
        getCapabilities: () => [],
        httpTransport: {
          instanceUrl: 'https://outpost.example.test',
          getAccessToken: async () => 'tok',
          fetchImpl,
          protocolRevision: 1,
        },
        createDiskFullGuard: (opts) => createDiskFullGuard(opts),
        getPreferences: async () => DEFAULT_APP_PREFERENCES,
        registerSessionTeardown: () => () => undefined,
      });

      // Seed `tsk_race` into SQLite + fresh QueryClient cache via callCount === 1.
      const seeded = await realStores.tasks.fetchTask({ idOrRef: 'tsk_race' });
      expect(seeded.cacheCommitted).toBe(true);
      expect((await realStores.tasks.readTask('tsk_race'))?.title).toBe('Stale pre-delete task');
      queryClient.setQueryData(['tasks', 'detail', 'tsk_race'], seeded.data);

      const markSpy = jest.fn((changes) => {
        order.push('markSyncTombstones');
        return realStores.markSyncTombstones(changes);
      });
      const reconcileSpy = jest.fn((changes, opts) => {
        order.push('reconcileSyncChanges');
        return realStores.reconcileSyncChanges(changes, opts);
      });
      const spiedStores = {
        markSyncTombstones: markSpy,
        reconcileSyncChanges: reconcileSpy,
      };

      const invalidateSpy = jest
        .spyOn(queryClient, 'invalidateQueries')
        .mockImplementation((...args) => {
          order.push('flushRecordedKeys:invalidateQueries');
          return QueryClient.prototype.invalidateQueries.apply(queryClient, args);
        });

      let postFenceResultPromise: Promise<
        Awaited<ReturnType<typeof realStores.tasks.fetchTask>>
      > | null = null;

      // Mount an active TanStack Query observer on the already-fresh query so
      // `flushRecordedKeys()` triggers its refetch synchronously upon invalidation.
      const observer = new QueryObserver(queryClient, {
        queryKey: ['tasks', 'detail', 'tsk_race'],
        queryFn: async () => {
          const p = realStores.tasks.fetchTask({ idOrRef: 'tsk_race' });
          postFenceResultPromise = p;
          const res = await p;
          return res.data;
        },
      });
      const unsubscribe = observer.subscribe(() => undefined);

      try {
        // Start a stale in-flight fetch BEFORE the delete tombstone arrives.
        const staleFetchPromise = realStores.tasks.fetchTask({ idOrRef: 'tsk_race' });
        await staleStarted;

        // Deliver a delete tombstone through `invalidateQueriesForChanges(..., { stores })`.
        // `markSyncTombstones` MUST run synchronously BEFORE `flushRecordedKeys()` triggers
        // the active observer's refetch, and `reconcileSyncChanges` MUST run exactly once
        // with the returned `tombstoneMark`.
        const deleteChanges = [
          {
            seq: 10,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_race',
            op: 'delete',
          },
        ];
        const outcome = await invalidateQueriesForChanges(queryClient, deleteChanges, undefined, {
          stores: spiedStores,
        });
        expect(outcome.reconcileResult?.ok).toBe(true);
        expect(markSpy).toHaveBeenCalledTimes(1);
        expect(reconcileSpy).toHaveBeenCalledTimes(1);
        expect(reconcileSpy.mock.calls[0]?.[1]?.tombstoneMark).toEqual(
          markSpy.mock.results[0]?.value,
        );

        // Wait for the active refetch triggered by `flushRecordedKeys()` to hit HTTP.
        await postFenceStarted;

        // Ordering proof: `markSyncTombstones` ran strictly BEFORE `flushRecordedKeys`!
        const markIdx = order.indexOf('markSyncTombstones');
        const flushIdx = order.indexOf('flushRecordedKeys:invalidateQueries');
        const postFenceIdx = order.indexOf('post_fence_refetch_http_started');
        expect(markIdx).toBeGreaterThan(-1);
        expect(flushIdx).toBeGreaterThan(markIdx);
        expect(postFenceIdx).toBeGreaterThan(flushIdx);

        // After delete reconciliation, `tsk_race` is evicted from SQLite.
        expect(await realStores.tasks.readTask('tsk_race')).toBeNull();

        // 1. Stale in-flight fetch resolves AFTER the delete tombstone -> MUST be dropped by fence!
        resolveStaleResponse(
          new Response(JSON.stringify(taskV1), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
        const staleFetchResult = await staleFetchPromise;
        expect(staleFetchResult.cacheCommitted).toBe(false);
        expect(await realStores.tasks.readTask('tsk_race')).toBeNull();

        // 2. Post-fence refetch started by `flushRecordedKeys()` resolves -> MUST commit cleanly!
        resolvePostFenceResponse(
          new Response(JSON.stringify(taskV2), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
        expect(postFenceResultPromise).not.toBeNull();
        const postFenceResult = await postFenceResultPromise!;
        expect(postFenceResult.cacheCommitted).toBe(true);
        expect((await realStores.tasks.readTask('tsk_race'))?.title).toBe(
          'Restored post-fence task',
        );
      } finally {
        unsubscribe();
        invalidateSpy.mockRestore();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('routes mailAffectedThreadIds from stores.reconcileSyncChanges into pendingThreadIds before quiet Mail refresh runs without duplicate Mail bulk reconcile', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-affected-threads-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    try {
      const apiClient = createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
      });

      const stores = createMobileAppStores({
        scope: {
          instanceUrl: 'https://outpost.example.test',
          familyId: 'fam_1',
          userId: 'usr_1',
        },
        storage: { cache: cacheStore },
        apiClient,
        backgroundApiClient: apiClient,
        getCapabilities: () => [],
        httpTransport: {
          instanceUrl: 'https://outpost.example.test',
          getAccessToken: async () => 'tok',
          fetchImpl: globalThis.fetch,
          protocolRevision: 1,
        },
        createDiskFullGuard: (opts) => createDiskFullGuard(opts),
        getPreferences: async () => DEFAULT_APP_PREFERENCES,
        registerSessionTeardown: () => () => undefined,
      });

      await stores.mail.upsertConversations([
        {
          threadId: 'thr_multi_1',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          latestAt: '2026-12-20T10:05:00.000Z',
          detail: {
            id: 'thr_multi_1',
            account_id: 'acc_1',
            messages: [
              { id: 'msg_keep_1', folder_id: 'fld_inbox' },
              { id: 'msg_del_1', folder_id: 'fld_inbox' },
            ],
          },
        },
      ]);
      await stores.mail.upsertMessages([
        {
          messageId: 'msg_keep_1',
          threadId: 'thr_multi_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:05:00.000Z',
        },
        {
          messageId: 'msg_del_1',
          threadId: 'thr_multi_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:02:00.000Z',
        },
      ]);

      const reconcileSpy = jest.fn(stores.reconcileSyncChanges);
      const spiedStores = {
        ...stores,
        reconcileSyncChanges: reconcileSpy,
      };

      const refreshes: {
        readonly threadIds: readonly string[];
        readonly messageIds: readonly string[];
      }[] = [];

      // Even when composed with another registry, `stores.mail` owns reconciliation
      // once in Phase 1 and delivers `mailAffectedThreadIds` into `pendingThreadIds`
      // before quiet Mail refresh runs!
      const mailCache = createMailCacheInvalidationRegistry({
        stores: spiedStores,
        isMailTabActive: () => false,
        onInactiveMailRefresh: async ({ threadIds, messageIds }) => {
          refreshes.push({ threadIds: [...threadIds], messageIds: [...messageIds] });
        },
      });
      const composed = composeInvalidationRegistries(mailCache.registry);

      try {
        const outcome = await invalidateQueriesForChanges(
          queryClient,
          [
            {
              seq: 1,
              pillar: 'mail',
              resource_type: 'mail_message',
              resource_id: 'msg_del_1',
              op: 'delete',
            },
            {
              seq: 2,
              pillar: 'mail',
              resource_type: 'mail_message',
              resource_id: 'msg_new_2',
              op: 'upsert',
            },
          ],
          composed,
          { stores: spiedStores },
        );
        await mailCache.waitForIdle();

        expect(outcome.reconcileResult?.ok).toBe(true);
        expect(outcome.reconcileResult?.chunksCommitted).toBe(1);
        expect(outcome.reconcileResult?.mailEvicted).toBeGreaterThanOrEqual(1);
        expect(outcome.reconcileResult?.mailAffectedThreadIds).toEqual(['thr_multi_1']);
        // Real `stores.mail` reconciliation ran ONCE inside `stores.reconcileSyncChanges`.
        expect(reconcileSpy).toHaveBeenCalledTimes(1);
        expect(await stores.mail.readCachedMessage('msg_del_1')).toBeNull();
        expect(await stores.mail.readCachedMessage('msg_keep_1')).not.toBeNull();
        const survivingThread = await stores.mail.readConversation('thr_multi_1');
        expect(survivingThread?.messages?.map((m) => m.id)).toEqual(['msg_keep_1']);
        expect(refreshes).toEqual([{ threadIds: ['thr_multi_1'], messageIds: ['msg_new_2'] }]);
      } finally {
        mailCache.dispose();
      }
    } finally {
      queryClient.clear();
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('reconciles Mail tombstones through required stores when mail handler is invoked directly outside invalidateQueriesForChanges (#1799)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-direct-handler-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { stores, dispose } = createManagedStoresForCache(cacheStore);

    try {
      await stores.mail.upsertConversations([
        {
          threadId: 'thr_direct_1',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          latestAt: '2026-12-20T10:05:00.000Z',
          detail: {
            id: 'thr_direct_1',
            account_id: 'acc_1',
            messages: [
              { id: 'msg_direct_keep', folder_id: 'fld_inbox' },
              { id: 'msg_direct_del', folder_id: 'fld_inbox' },
            ],
          },
        },
      ]);
      await stores.mail.upsertMessages([
        {
          messageId: 'msg_direct_keep',
          threadId: 'thr_direct_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:05:00.000Z',
        },
        {
          messageId: 'msg_direct_del',
          threadId: 'thr_direct_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:02:00.000Z',
        },
      ]);

      const markSpy = jest.fn((changes) => stores.markSyncTombstones(changes));
      const reconcileSpy = jest.fn(
        (
          changes: Parameters<typeof stores.reconcileSyncChanges>[0],
          opts?: Parameters<typeof stores.reconcileSyncChanges>[1],
        ) => stores.reconcileSyncChanges(changes, opts),
      );
      const refreshes: {
        readonly threadIds: readonly string[];
        readonly messageIds: readonly string[];
      }[] = [];

      const mailCache = createMailCacheInvalidationRegistry({
        stores: {
          markSyncTombstones: markSpy,
          reconcileSyncChanges: reconcileSpy,
        },
        isMailTabActive: () => false,
        onInactiveMailRefresh: async ({ threadIds, messageIds }) => {
          refreshes.push({ threadIds: [...threadIds], messageIds: [...messageIds] });
        },
      });

      try {
        await mailCache.registry.mail?.(queryClient, {
          seq: 1,
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: 'msg_direct_del',
          op: 'delete',
        });
        await mailCache.waitForIdle();

        expect(markSpy).toHaveBeenCalledTimes(1);
        expect(reconcileSpy).toHaveBeenCalledTimes(1);
        expect(await stores.mail.readCachedMessage('msg_direct_del')).toBeNull();
        expect(await stores.mail.readCachedMessage('msg_direct_keep')).not.toBeNull();
        expect(refreshes).toEqual([{ threadIds: ['thr_direct_1'], messageIds: [] }]);
      } finally {
        mailCache.dispose();
      }
    } finally {
      queryClient.clear();
      await dispose();
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('createNotesHydratorInvalidationRegistry (#1768)', () => {
  afterEach(() => {
    resetTabFocusState();
  });

  it('accepts Pick<NotesReadThroughStore, "queueSyncChanges">, preserves default notes/drive invalidations, and forwards only notes/drive changes', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const queuedBatches: { readonly pillar: string; readonly resource_id: string }[][] = [];
    const narrowNotesStore: Pick<NotesReadThroughStore, 'queueSyncChanges'> = {
      queueSyncChanges: (changes) => {
        queuedBatches.push(changes.map((c) => ({ pillar: c.pillar, resource_id: c.resource_id })));
      },
    };
    const registry = createNotesHydratorInvalidationRegistry(narrowNotesStore);

    try {
      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'notes',
            resource_type: 'note_metadata',
            resource_id: 'nte_1',
            op: 'upsert',
          },
          {
            seq: 2,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_note_2',
            op: 'upsert',
          },
          {
            seq: 3,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_ignored',
            op: 'upsert',
          },
        ],
        registry,
        { stores: createNoopReconcileStores() },
      );

      expect(queuedBatches).toEqual([
        [{ pillar: 'notes', resource_id: 'nte_1' }],
        [{ pillar: 'drive', resource_id: 'drv_note_2' }],
      ]);

      const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
      expect(invalidatedKeys).toEqual(
        expect.arrayContaining([['notes'], ['drive'], ['tags'], ['storage-usage'], ['tasks']]),
      );
    } finally {
      invalidateSpy.mockRestore();
      queryClient.clear();
    }
  });

  it('coalesces changed Note upserts through a real stores.notes instance', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-invalidation-store-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const requestedNoteIds: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === '/api/v1/notes/nte_sync_1') {
        requestedNoteIds.push('nte_sync_1');
        return new Response(
          JSON.stringify({
            id: 'nte_sync_1',
            title: 'Synced note',
            name: 'Synced note.md',
            path: 'Notes/Synced note.md',
            rel_path: 'Synced note.md',
            parent_id: 'fld_root',
            note_folder_id: 'fld_root',
            in_note_folder: true,
            content: '# Synced note\nFresh from sync',
            etag: '"e1"',
            modified_at: '2026-12-20T12:00:00Z',
            size_bytes: 29,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ detail: 'not_found' }), { status: 404 });
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
      fetch: fetchImpl,
    });

    const stores = createMobileAppStores({
      scope: { instanceUrl: 'https://outpost.example.test', familyId: 'fam_1', userId: 'usr_1' },
      storage: { cache: cacheStore },
      apiClient,
      backgroundApiClient: apiClient,
      getCapabilities: () => [],
      httpTransport: {
        instanceUrl: 'https://outpost.example.test',
        getAccessToken: async () => 'tok',
        fetchImpl,
        protocolRevision: 1,
      },
      createDiskFullGuard: (opts) => createDiskFullGuard(opts),
      getPreferences: async () => DEFAULT_APP_PREFERENCES,
      registerSessionTeardown: () => () => undefined,
    });

    try {
      const registry = createNotesHydratorInvalidationRegistry(stores.notes);
      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'notes',
            resource_type: 'note_metadata',
            resource_id: 'nte_sync_1',
            op: 'upsert',
          },
        ],
        registry,
        { stores },
      );
      await stores.notes.waitForIdle();

      expect(requestedNoteIds).toEqual(['nte_sync_1']);
      expect(await stores.notes.readNote('nte_sync_1')).toMatchObject({
        noteId: 'nte_sync_1',
        title: 'Synced note',
        content: '# Synced note\nFresh from sync',
      });
    } finally {
      queryClient.clear();
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Mail & Contacts sync invalidation & sender-photos invalidation (#1799)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-sync-invalidation-mail-contacts-'));
  });

  afterEach(async () => {
    resetTabFocusState();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('evicts deleted and moved Email rows via sync invalidation while keeping same-parent updates, empty-folder_id Unified View rows, and composed registries intact', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-mail-sync.db'),
      driver,
    });
    const queryClient = new QueryClient();
    const { stores, dispose } = createManagedStoresForCache(store);

    try {
      await stores.mail.upsertSearchItems([
        {
          messageId: 'msg_delete_me',
          threadId: 'thr_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Alpha delete tombstone',
          senderName: 'Alice',
          senderAddress: 'alice@example.test',
          date: '2026-12-19T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_move_me',
          threadId: 'thr_2',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Alpha moved to trash',
          senderName: 'Bob',
          senderAddress: 'bob@example.test',
          date: '2026-12-19T10:01:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_keep_flag_toggle',
          threadId: 'thr_3',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Alpha stays in inbox',
          senderName: 'Carol',
          senderAddress: 'carol@example.test',
          date: '2026-12-19T10:02:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_in_deleted_folder',
          threadId: 'thr_4',
          accountId: 'acc_1',
          folderId: 'fld_doomed',
          subject: 'Alpha folder wipe',
          senderName: 'Dan',
          senderAddress: 'dan@example.test',
          date: '2026-12-19T10:03:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_in_deleted_account',
          threadId: 'thr_5',
          accountId: 'acc_doomed',
          folderId: 'fld_other',
          subject: 'Alpha account wipe',
          senderName: 'Eve',
          senderAddress: 'eve@example.test',
          date: '2026-12-19T10:04:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
      ]);

      await stores.mail.upsertSearchFromConversations(
        [
          {
            id: 'thr_unified',
            latest_message_id: 'msg_unified',
            account_id: 'acc_1',
            subject: 'Unified view digest',
            participants: [{ name: 'Sam', address: 'sam@example.test' }],
            snippet: 'Unread summary',
            latest_at: '2026-12-19T10:05:00.000Z',
            sort_at: '2026-12-19T10:05:00.000Z',
            is_read: false,
            is_flagged: true,
            has_attachments: true,
          },
        ],
        { folderId: '' },
      );

      await recordRecentOpenedItem(store, {
        pillar: 'mail',
        itemId: 'msg_delete_me',
        title: 'Alpha delete tombstone',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'mail',
        itemId: 'msg_keep_flag_toggle',
        title: 'Alpha stays in inbox',
      });

      queryClient.setQueryData(['mail', 'list'], []);
      queryClient.setQueryData(['me', 'preferences'], { badge_mode: 'count' });

      const prefEvents: string[] = [];
      const composedRegistry = composeInvalidationRegistries(
        createPreferencesInvalidationRegistry((change) => {
          prefEvents.push(change.resource_id);
        }),
      );

      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_delete_me',
            parent_id: 'fld_inbox',
            op: 'delete',
          },
          {
            seq: 2,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_move_me',
            parent_id: 'fld_trash',
            op: 'upsert',
          },
          {
            seq: 3,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_keep_flag_toggle',
            parent_id: 'fld_inbox',
            op: 'upsert',
          },
          {
            seq: 4,
            pillar: 'mail',
            resource_type: 'mail_folder',
            resource_id: 'fld_doomed',
            parent_id: 'acc_1',
            op: 'delete',
          },
          {
            seq: 5,
            pillar: 'mail',
            resource_type: 'mail_account',
            resource_id: 'acc_doomed',
            op: 'delete',
          },
          {
            seq: 6,
            pillar: 'settings',
            resource_type: 'preferences',
            resource_id: 'prefs',
            op: 'upsert',
          },
          {
            seq: 7,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_unified',
            parent_id: 'fld_inbox',
            op: 'upsert',
          },
        ],
        composedRegistry,
        { stores },
      );

      // Only the unchanged-parent mail message remains indexed for 'alpha'.
      expect((await stores.search.searchMail('alpha')).map((h) => h.messageId)).toEqual([
        'msg_keep_flag_toggle',
      ]);

      // Ordinary sync upsert with parent_id='fld_inbox' must NOT evict folder_id='' Unified View rows.
      expect((await stores.search.searchMail('digest')).map((h) => h.messageId)).toEqual([
        'msg_unified',
      ]);

      // Deleted items were also pruned from recently opened items.
      expect((await listRecentOpenedItems(store)).map((i) => i.itemId)).toEqual([
        'msg_keep_flag_toggle',
      ]);

      // TanStack Query invalidations and composed preferences callback still fired cleanly.
      expect(queryClient.getQueryState(['mail', 'list'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['me', 'preferences'])?.isInvalidated).toBe(true);
      expect(prefEvents).toEqual(['prefs']);
    } finally {
      queryClient.clear();
      await dispose();
      await store.close();
    }
  });

  it('reconciles deleted, moved, book-deleted, and group-deleted Contacts via sync invalidation through stores.contacts and stores.search', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-contacts-sync.db'),
      driver,
    });
    const queryClient = new QueryClient();
    const { stores, dispose } = createManagedStoresForCache(store);

    try {
      await stores.contacts.upsertFromDetail(
        {
          id: 'cnt_delete_me',
          address_book_id: 'ab_1',
          display_name: 'Alpha Contact Deleted',
          first_name: 'Alpha',
          last_name: 'Deleted',
          organization: '',
          email: 'del@example.test',
          etag: '"cnt_delete_me-1"',
          details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'del@example.test' }],
        },
        '"cnt_delete_me-1"',
      );
      await stores.contacts.upsertFromDetail(
        {
          id: 'cnt_move_me',
          address_book_id: 'ab_1',
          display_name: 'Alpha Contact Moved',
          first_name: 'Alpha',
          last_name: 'Moved',
          organization: '',
          email: 'move@example.test',
          etag: '"cnt_move_me-1"',
          details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'move@example.test' }],
        },
        '"cnt_move_me-1"',
      );
      await stores.contacts.upsertFromDetail(
        {
          id: 'cnt_group_member',
          address_book_id: 'ab_1',
          display_name: 'Alpha Contact Stays',
          first_name: 'Alpha',
          last_name: 'Stays',
          organization: '',
          email: 'stay@example.test',
          etag: '"cnt_group_member-1"',
          details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'stay@example.test' }],
        },
        '"cnt_group_member-1"',
      );
      await stores.contacts.upsertFromDetail(
        {
          id: 'cnt_book_deleted',
          address_book_id: 'ab_doomed',
          display_name: 'Alpha Book Wiped',
          first_name: 'Alpha',
          last_name: 'Wiped',
          organization: '',
          email: 'book@example.test',
          etag: '"cnt_book_deleted-1"',
          details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'book@example.test' }],
        },
        '"cnt_book_deleted-1"',
      );
      await stores.contacts.setGroupMembers('grp_1', ['cnt_delete_me', 'cnt_move_me'], {
        addressBookId: 'ab_1',
      });
      await stores.contacts.setGroupMembers('grp_doomed', ['cnt_group_member'], {
        addressBookId: 'ab_1',
      });
      await stores.contacts.setGroupMembers('grp_keep', ['cnt_group_member'], {
        addressBookId: 'ab_1',
      });

      await recordRecentOpenedItem(store, {
        pillar: 'contacts',
        itemId: 'cnt_delete_me',
        title: 'Alpha Contact Deleted',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'contacts',
        itemId: 'cnt_group_member',
        title: 'Alpha Contact Stays',
      });

      queryClient.setQueryData(['contacts', 'list'], []);

      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_delete_me',
            parent_id: 'ab_1',
            op: 'delete',
          },
          {
            seq: 2,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_move_me',
            parent_id: 'ab_2',
            op: 'upsert',
          },
          {
            seq: 3,
            pillar: 'contacts',
            resource_type: 'address_book',
            resource_id: 'ab_doomed',
            op: 'delete',
          },
          {
            seq: 4,
            pillar: 'contacts',
            resource_type: 'contact_group',
            resource_id: 'grp_doomed',
            parent_id: 'ab_1',
            op: 'delete',
          },
        ],
        undefined,
        { stores },
      );

      // Moved contact updated in place from ab_1 -> ab_2 (resetting groupIds) while deleted
      // contact & deleted book were evicted from both bulk cache and FTS5.
      const remainingContacts = await stores.search.searchContacts('alpha');
      expect(remainingContacts.map((c) => c.contactId).sort()).toEqual([
        'cnt_group_member',
        'cnt_move_me',
      ]);
      const stayingContact = remainingContacts.find((c) => c.contactId === 'cnt_group_member');
      const movedContact = remainingContacts.find((c) => c.contactId === 'cnt_move_me');
      expect(stayingContact?.addressBookId).toBe('ab_1');
      expect(stayingContact?.groupIds).toEqual(['grp_keep']);
      expect(movedContact?.addressBookId).toBe('ab_2');
      expect(movedContact?.groupIds).toEqual([]);
      expect(
        (await stores.search.searchContacts('alpha', { addressBookId: 'ab_1' })).map(
          (c) => c.contactId,
        ),
      ).toEqual(['cnt_group_member']);
      expect(
        (await stores.search.searchContacts('alpha', { addressBookId: 'ab_2' })).map(
          (c) => c.contactId,
        ),
      ).toEqual(['cnt_move_me']);
      expect(await stores.search.searchContacts('alpha', { groupId: 'grp_doomed' })).toEqual([]);
      expect(await stores.search.searchContacts('alpha', { groupId: 'grp_1' })).toEqual([]);

      expect(await stores.contacts.readContact('cnt_delete_me')).toBeNull();
      expect(await stores.contacts.readContact('cnt_book_deleted')).toBeNull();
      expect(await stores.contacts.readContact('cnt_move_me')).toMatchObject({
        contactId: 'cnt_move_me',
        addressBookId: 'ab_2',
        groupIds: [],
      });
      expect(await stores.contacts.readContact('cnt_group_member')).toMatchObject({
        contactId: 'cnt_group_member',
        addressBookId: 'ab_1',
        groupIds: ['grp_keep'],
      });

      expect((await listRecentOpenedItems(store)).map((i) => i.itemId)).toEqual([
        'cnt_group_member',
      ]);
      expect(queryClient.getQueryState(['contacts', 'list'])?.isInvalidated).toBe(true);
    } finally {
      queryClient.clear();
      await dispose();
      await store.close();
    }
  });

  it('invalidates Mail sender-photos on Contacts changes via sync invalidation', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-sync-sender-photos.db'),
      driver,
    });
    const queryClient = new QueryClient();
    const { stores, dispose } = createManagedStoresForCache(store);

    try {
      // Contacts changes must invalidate Mail sender-photos so updated Contact avatars refresh immediately.
      expect(
        defaultQueryKeysForChange({
          seq: 1,
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_1',
          op: 'upsert',
        }),
      ).toEqual(
        expect.arrayContaining([['contacts'], ['calendar-birthdays'], ['mail', 'sender-photos']]),
      );

      queryClient.setQueryData(['mail', 'sender-photos', 'alice@example.test'], { url: '/photo' });

      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_photo',
            parent_id: 'ab_1',
            op: 'upsert',
          },
        ],
        undefined,
        { stores },
      );

      expect(
        queryClient.getQueryState(['mail', 'sender-photos', 'alice@example.test'])?.isInvalidated,
      ).toBe(true);
    } finally {
      queryClient.clear();
      await dispose();
      await store.close();
    }
  });
});
