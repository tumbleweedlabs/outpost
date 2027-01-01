import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';

import type { ContactDetail, ContactsIndex } from '../contacts';
import { DEFAULT_APP_PREFERENCES, type MobileAppStores } from '../core/runtime/app-stores';
import {
  createDiskFullGuard,
  listRecentOpenedItems,
  openCacheDatabase,
  openDurableDatabase,
  recordRecentOpenedItem,
} from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { contactsCachedIndexKey, createMobileAppStores } from '../stores';
import { isSafeBackgroundReplay } from './background-refresh';
import {
  CONTACTS_PENDING_ACTIONS,
  contactQueueKey,
  enqueueContactDelete,
  registerContactsReplayRules,
} from './contacts-replay-rules';
import { createPendingChangesEngine } from './engine';
import { createPendingChangesRegistry } from './registry';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeContactDetail(
  overrides: Partial<ContactDetail> & { readonly id: string; readonly address_book_id: string },
): ContactDetail {
  return {
    display_name: 'Ada Lovelace',
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engine',
    email: `${overrides.id}@example.com`,
    phone: '+1-555-0101',
    etag: `"etag-${overrides.id}-1"`,
    details: [
      { kind: 'EMAIL', line: 1, label: 'Work', value: `${overrides.id}@example.com` },
      { kind: 'TEL', line: 2, label: 'Mobile', value: '+1-555-0101' },
    ],
    ...overrides,
  };
}

function makeIndex(totalCount: number, letter = 'A', startCursor = 'srv:A'): ContactsIndex {
  return {
    total_count: totalCount,
    sections:
      totalCount > 0 ? [{ letter, count: totalCount, offset: 0, start_cursor: startCursor }] : [],
  };
}

interface RecordedQueueRequest {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly ifMatch: string | null;
}

async function createContactsQueueHarness(options?: {
  readonly startEngine?: boolean;
  readonly includeCacheStore?: boolean;
  readonly wireContactsStore?: boolean;
}) {
  const includeCacheStore = options?.includeCacheStore !== false;
  const wireContactsStore = options?.wireContactsStore ?? includeCacheStore;

  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-contacts-queue-'));
  const driver = createNodeSqliteDriver();
  const durableStore = await openDurableDatabase({
    dbPath: path.join(dir, 'durable.db'),
    driver,
  });
  const cacheStore = includeCacheStore
    ? (
        await openCacheDatabase({
          dbPath: path.join(dir, 'cache.db'),
          driver,
        })
      ).store
    : null;

  const requests: RecordedQueueRequest[] = [];
  let handler: (req: RecordedQueueRequest) => Response | Promise<Response> = () =>
    new Response(null, { status: 404 });

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const recorded: RecordedQueueRequest = {
      method: request.method.toUpperCase(),
      pathname: url.pathname,
      search: url.search,
      ifMatch: request.headers.get('if-match'),
    };
    requests.push(recorded);
    return handler(recorded);
  };

  const teardownCallbacks = new Set<() => void | Promise<void>>();
  const teardownController = new AbortController();

  let stores: MobileAppStores | null = null;
  if (cacheStore) {
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: async () => 'token-contacts' },
      fetch: fetchImpl,
    });
    stores = createMobileAppStores({
      scope: {
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_contacts_test',
        userId: 'usr_1',
      },
      storage: {
        cache: cacheStore,
        durable: durableStore,
      },
      apiClient,
      backgroundApiClient: apiClient,
      getCapabilities: () => [],
      httpTransport: {
        instanceUrl: 'https://outpost.example.test',
        getAccessToken: async () => 'token-contacts',
        fetchImpl,
        protocolRevision: 1,
      },
      createDiskFullGuard: (guardOptions) => createDiskFullGuard(guardOptions),
      getPreferences: async () => DEFAULT_APP_PREFERENCES,
      registerSessionTeardown: (fn) => {
        teardownCallbacks.add(fn);
        return () => {
          teardownCallbacks.delete(fn);
        };
      },
      teardownSignal: teardownController.signal,
    });
  }

  const registry = createPendingChangesRegistry();
  if (wireContactsStore && stores) {
    registerContactsReplayRules(registry, { contactsStore: stores.contacts });
  } else {
    registerContactsReplayRules(registry);
  }

  let now = 1_700_000_000_000;
  const engine = createPendingChangesEngine({
    instanceUrl: 'https://outpost.example.test',
    durableStore,
    ...(cacheStore ? { cacheStore } : {}),
    registry,
    authSession: {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_contacts_test',
        userId: 'usr_1',
        protocolStatus: 'compatible',
        capabilities: [],
      },
      getAccessToken: async () => 'token-contacts',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'token-contacts-2',
        accessExpiresAt: '2026-12-20T10:00:00.000Z',
      }),
      signOut: async () => undefined,
    },
    clock: {
      now: () => now,
      nowIso: () => new Date(now).toISOString(),
      setTimeout: () => ({ id: 1 }) as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => undefined,
    },
    fetchImpl,
  });

  if (options?.startEngine !== false) {
    await engine.start();
  }

  return {
    engine,
    durableStore,
    cacheStore,
    stores,
    requests,
    setFetchHandler(next: (req: RecordedQueueRequest) => Response | Promise<Response>) {
      handler = next;
    },
    async cleanup() {
      await engine.stop();
      teardownController.abort();
      for (const fn of [...teardownCallbacks]) {
        await fn();
      }
      if (cacheStore) {
        await cacheStore.close();
      }
      await durableStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('Contacts replay rules (offline delete + cancel-by-ID)', () => {
  it('enqueues contacts.contact.delete and cancels cleanly by ID before dispatch with zero network calls', async () => {
    const harness = await createContactsQueueHarness({ startEngine: false });
    try {
      const record = await enqueueContactDelete(harness.engine, {
        contactId: 'cnt_ada',
        addressBookId: 'ab_personal',
        displayName: 'Ada Lovelace',
        ifMatch: '"etag-ada-1"',
      });

      expect(record.action).toBe(CONTACTS_PENDING_ACTIONS.CONTACT_DELETE);
      expect(record.entityType).toBe('contact');
      expect(record.entityId).toBe('cnt_ada');
      expect(record.itemKey).toBe(contactQueueKey('cnt_ada'));
      expect(record.ifMatch).toBe('"etag-ada-1"');
      expect(isSafeBackgroundReplay(record)).toBe(true);

      const cancelled = await harness.engine.cancelItem(record.id);
      expect(cancelled).toMatchObject({ status: 'cancelled', id: record.id });
      expect(harness.requests).toHaveLength(0);
      expect(harness.engine.getSnapshot().items).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('replays DELETE /api/v1/contacts/{id} with If-Match and following_tasks_action, atomically evicts bulk, FTS5, recents, and stale A-Z indexes via stores.contacts, and fences stale upserts', async () => {
    const harness = await createContactsQueueHarness({ startEngine: false });
    try {
      const stores = harness.stores!;
      const cacheStore = harness.cacheStore!;

      const adaCard = makeContactDetail({
        id: 'cnt_ada',
        address_book_id: 'ab_personal',
        display_name: 'Ada Lovelace',
        first_name: 'Ada',
        last_name: 'Lovelace',
        email: 'ada@example.com',
        etag: '"etag-ada-1"',
      });
      const graceCard = makeContactDetail({
        id: 'cnt_grace',
        address_book_id: 'ab_other',
        display_name: 'Grace Hopper',
        first_name: 'Grace',
        last_name: 'Hopper',
        email: 'grace@example.com',
        etag: '"etag-grace-1"',
      });

      await stores.contacts.upsertFromDetail(adaCard, '"etag-ada-1"');
      await stores.contacts.upsertFromDetail(graceCard, '"etag-grace-1"');

      await recordRecentOpenedItem(cacheStore, {
        pillar: 'contacts',
        itemId: 'cnt_ada',
        title: 'Ada Lovelace',
      });
      await recordRecentOpenedItem(cacheStore, {
        pillar: 'contacts',
        itemId: 'cnt_grace',
        title: 'Grace Hopper',
      });
      await recordRecentOpenedItem(cacheStore, {
        pillar: 'tasks',
        itemId: 'cnt_ada',
        title: 'Task sharing ID',
      });

      await cacheStore.setValue(contactsCachedIndexKey('all', 'first', null), makeIndex(2));
      await cacheStore.setValue(
        contactsCachedIndexKey('ab_personal', 'first', null),
        makeIndex(1, 'A'),
      );
      await cacheStore.setValue(
        contactsCachedIndexKey('ab_other', 'first', null),
        makeIndex(1, 'G'),
      );

      // Capture a pre-delete fence token representing an in-flight read/upsert started
      // before the offline delete replayed.
      const staleFetchToken = stores.contacts.captureFenceToken();

      expect(await stores.contacts.readContact('cnt_ada')).not.toBeNull();
      expect((await stores.search.searchContacts('Ada')).map((h) => h.contactId)).toEqual([
        'cnt_ada',
      ]);

      harness.setFetchHandler((req) => {
        if (req.method === 'DELETE' && req.pathname === '/api/v1/contacts/cnt_ada') {
          return new Response(null, { status: 204 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueContactDelete(harness.engine, {
        contactId: 'cnt_ada',
        addressBookId: 'ab_personal',
        displayName: 'Ada Lovelace',
        ifMatch: '"etag-ada-1"',
        followingTasksAction: 'keep',
      });

      await harness.engine.start();
      const snap = await harness.engine.flush();
      expect(snap.items).toHaveLength(0);
      expect(harness.requests).toEqual([
        {
          method: 'DELETE',
          pathname: '/api/v1/contacts/cnt_ada',
          search: '?following_tasks_action=keep',
          ifMatch: '"etag-ada-1"',
        },
      ]);

      // Atomic eviction across contacts_cached_items, contacts_search_items, and recent_opened_items.
      expect(await stores.contacts.readContact('cnt_ada')).toBeNull();
      expect(await stores.search.searchContacts('Ada')).toEqual([]);

      const { bulkIds, searchIds, recentKeys } = await cacheStore.withDatabase(async (db) => {
        const bulk = await db.getAll<{ readonly contact_id: string }>(
          'SELECT contact_id FROM contacts_cached_items ORDER BY contact_id ASC',
        );
        const search = await db.getAll<{ readonly contact_id: string }>(
          'SELECT contact_id FROM contacts_search_items ORDER BY contact_id ASC',
        );
        const recent = await db.getAll<{ readonly pillar: string; readonly item_id: string }>(
          'SELECT pillar, item_id FROM recent_opened_items ORDER BY pillar ASC, item_id ASC',
        );
        return {
          bulkIds: bulk.map((row) => row.contact_id),
          searchIds: search.map((row) => row.contact_id),
          recentKeys: recent.map((row) => `${row.pillar}:${row.item_id}`),
        };
      });
      expect(bulkIds).toEqual(['cnt_grace']);
      expect(searchIds).toEqual(['cnt_grace']);
      expect(recentKeys).toEqual(['contacts:cnt_grace', 'tasks:cnt_ada']);

      const recents = await listRecentOpenedItems(cacheStore);
      expect(recents.map((item) => `${item.pillar}:${item.itemId}`).sort()).toEqual([
        'contacts:cnt_grace',
        'tasks:cnt_ada',
      ]);

      // Stale cached A-Z index keys for affected scopes are dropped while unrelated books stay intact.
      expect(await cacheStore.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect(
        await cacheStore.getValue(contactsCachedIndexKey('ab_personal', 'first', null)),
      ).toBeNull();
      expect(
        await cacheStore.getValue(contactsCachedIndexKey('ab_other', 'first', null)),
      ).not.toBeNull();

      // Tombstone fencing rejects a stale pre-delete upsert of cnt_ada.
      const staleUpsert = await stores.contacts.upsertFromDetail(adaCard, '"etag-ada-1"', {
        fetchToken: staleFetchToken,
      });
      expect(staleUpsert.droppedByFence).toBe(true);
      expect(staleUpsert.written).toBe(false);
      expect(await stores.contacts.readContact('cnt_ada')).toBeNull();
      expect(await stores.search.searchContacts('Ada')).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });

  it('completes quietly on 404/410 (evicting and fencing cached state) and marks conflict on 412/428 without evicting', async () => {
    const harness = await createContactsQueueHarness({ startEngine: false });
    try {
      const stores = harness.stores!;
      const goneCard = makeContactDetail({
        id: 'cnt_gone',
        address_book_id: 'ab_personal',
        display_name: 'Gone Contact',
        etag: '"etag-gone"',
      });
      const staleCard = makeContactDetail({
        id: 'cnt_stale',
        address_book_id: 'ab_personal',
        display_name: 'Stale Contact',
        etag: '"etag-v1"',
      });
      await stores.contacts.upsertFromDetail(goneCard, '"etag-gone"');
      await stores.contacts.upsertFromDetail(staleCard, '"etag-v1"');

      const preReplayToken = stores.contacts.captureFenceToken();

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/contacts/cnt_gone') {
          return json({ title: 'Not found' }, 404);
        }
        if (req.pathname === '/api/v1/contacts/cnt_stale') {
          return json(
            {
              title: 'Precondition Failed',
              detail: 'Contact changed elsewhere.',
              current_etag: '"etag-v2"',
            },
            412,
          );
        }
        if (req.pathname === '/api/v1/contacts/cnt_missing_etag') {
          return json({ title: 'Precondition Required' }, 428);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueContactDelete(harness.engine, {
        contactId: 'cnt_gone',
        addressBookId: 'ab_personal',
        displayName: 'Gone Contact',
        ifMatch: '"etag-gone"',
      });
      await enqueueContactDelete(harness.engine, {
        contactId: 'cnt_stale',
        addressBookId: 'ab_personal',
        displayName: 'Stale Contact',
        ifMatch: '"etag-v1"',
      });
      await enqueueContactDelete(harness.engine, {
        contactId: 'cnt_missing_etag',
        addressBookId: 'ab_personal',
        displayName: 'Missing ETag Contact',
        ifMatch: '"etag-old"',
      });

      await harness.engine.start();
      const snap = await harness.engine.flush();
      expect(snap.items.map((item) => ({ id: item.entityId, status: item.status }))).toEqual([
        { id: 'cnt_stale', status: 'conflict' },
        { id: 'cnt_missing_etag', status: 'conflict' },
      ]);

      // 404 completion evicts and fences cnt_gone.
      expect(await stores.contacts.readContact('cnt_gone')).toBeNull();
      expect(await stores.search.searchContacts('Gone Contact')).toEqual([]);
      const staleUpsertGone = await stores.contacts.upsertFromDetail(goneCard, '"etag-gone"', {
        fetchToken: preReplayToken,
      });
      expect(staleUpsertGone.droppedByFence).toBe(true);

      // 412 conflict leaves cnt_stale intact in cache and unfenced.
      expect(await stores.contacts.readContact('cnt_stale')).not.toBeNull();
      expect((await stores.search.searchContacts('Stale Contact')).map((h) => h.contactId)).toEqual(
        ['cnt_stale'],
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('replays cleanly as a no-op when contactsStore is omitted (cold headless pending_flush without cache.db or direct registration without deps)', async () => {
    // 1. Cold headless wake: no cacheStore opened, no contactsStore passed.
    const headless = await createContactsQueueHarness({
      startEngine: false,
      includeCacheStore: false,
      wireContactsStore: false,
    });
    try {
      headless.setFetchHandler((req) => {
        if (req.method === 'DELETE' && req.pathname === '/api/v1/contacts/cnt_headless') {
          return new Response(null, { status: 204 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueContactDelete(headless.engine, {
        contactId: 'cnt_headless',
        addressBookId: 'ab_personal',
        displayName: 'Headless Contact',
        ifMatch: '"etag-headless-1"',
      });

      await headless.engine.start();
      const snap = await headless.engine.flush();
      expect(snap.items).toHaveLength(0);
      expect(headless.requests).toHaveLength(1);
    } finally {
      await headless.cleanup();
    }

    // 2. cacheStore present, but registerContactsReplayRules called without contactsStore:
    // onSuccessCache must be a safe no-op (no legacy storage/search-index fallback).
    const noStore = await createContactsQueueHarness({
      startEngine: false,
      includeCacheStore: true,
      wireContactsStore: false,
    });
    try {
      const stores = noStore.stores!;
      await stores.contacts.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_noop',
          address_book_id: 'ab_personal',
          display_name: 'Noop Contact',
          etag: '"etag-noop-1"',
        }),
        '"etag-noop-1"',
      );

      noStore.setFetchHandler((req) => {
        if (req.method === 'DELETE' && req.pathname === '/api/v1/contacts/cnt_noop') {
          return new Response(null, { status: 204 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueContactDelete(noStore.engine, {
        contactId: 'cnt_noop',
        addressBookId: 'ab_personal',
        displayName: 'Noop Contact',
        ifMatch: '"etag-noop-1"',
      });

      await noStore.engine.start();
      const snap = await noStore.engine.flush();
      expect(snap.items).toHaveLength(0);
      // Because contactsStore was omitted, onSuccessCache did not call legacy search-index eviction.
      expect(await stores.contacts.readContact('cnt_noop')).not.toBeNull();
      expect(
        (await stores.search.searchContacts('Noop Contact')).map((h) => h.contactId),
      ).toEqual(['cnt_noop']);
    } finally {
      await noStore.cleanup();
    }
  });
});
