import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { DEFAULT_APP_PREFERENCES } from '@/core/runtime/app-stores';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerContactsReplayRules,
} from '@/queue';
import {
  createDiskFullGuard,
  listRecentOpenedItems,
  openCacheDatabase,
  openDurableDatabase,
  recordRecentOpenedItem,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { createMobileAppStores } from '@/stores';
import { resetToastStore, showToast } from '@/surfaces';
import { getToastStoreSnapshot } from '@/surfaces/toast-store';

import {
  createContact,
  deleteContact,
  editContact,
  exportContactsVCard,
  restoreContactsTrashItem,
  runBulkDelete,
  type ContactDetail,
} from './contacts-queries';
import {
  executeContactsDelete,
  type ContactDeleteTarget,
  type LiveContactsConnection,
} from './contacts-trash-actions';

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers:
      body === undefined ? headers : { 'Content-Type': 'application/json', ...(headers ?? {}) },
  });
}

function makeContactDetail(
  overrides: Partial<ContactDetail> & { readonly id: string },
): ContactDetail {
  return {
    address_book_id: 'ab_1',
    display_name: 'Ada Lovelace',
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engine',
    email: 'ada@example.com',
    phone: '+1-555-0101',
    etag: '"e1"',
    has_photo: false,
    details: [
      { kind: 'EMAIL', line: 1, label: 'Work', value: overrides.email ?? 'ada@example.com' },
      { kind: 'TEL', line: 2, label: 'Mobile', value: overrides.phone ?? '+1-555-0101' },
    ],
    ...overrides,
  };
}

async function createContactsStoreHarness(fetchImpl?: typeof fetch) {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-contacts-store-'));
  const driver = createNodeSqliteDriver();
  const openedCache = await openCacheDatabase({
    dbPath: path.join(dir, 'cache.db'),
    driver,
  });
  const cacheStore = openedCache.store;
  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
    fetch: fetchImpl ?? (async () => json({ title: 'Unexpected fetch' }, 500)),
  });
  const teardownCallbacks: (() => void | Promise<void>)[] = [];
  const stores = createMobileAppStores({
    scope: { instanceUrl: 'https://outpost.example.test', familyId: 'oaf_test', userId: 'usr_1' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => [],
    httpTransport: {
      instanceUrl: 'https://outpost.example.test',
      getAccessToken: () => 'tok',
      fetchImpl: fetchImpl ?? globalThis.fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard: (opts) => createDiskFullGuard(opts),
    getPreferences: async () => DEFAULT_APP_PREFERENCES,
    registerSessionTeardown: (fn) => {
      teardownCallbacks.push(fn);
      return () => undefined;
    },
  });

  return {
    apiClient,
    cacheStore,
    stores,
    contactsStore: stores.contacts,
    searchStore: stores.search,
    async cleanup() {
      for (const fn of [...teardownCallbacks].reverse()) {
        await fn();
      }
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function createOfflineTestQueue(options?: { readonly startEngine?: boolean }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-contacts-trash-'));
  const driver = createNodeSqliteDriver();
  const durableStore = await openDurableDatabase({
    dbPath: path.join(dir, 'durable.db'),
    driver,
  });
  const cacheStore = (
    await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver,
    })
  ).store;

  const dummyClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    auth: { mode: 'bearer', getAccessToken: async () => 'token-1' },
    fetch: async () => new Response(null, { status: 204 }),
  });
  const teardownCallbacks: (() => void | Promise<void>)[] = [];
  const stores = createMobileAppStores({
    scope: { instanceUrl: 'https://outpost.example.test', familyId: 'oaf_test', userId: 'usr_1' },
    storage: { cache: cacheStore },
    apiClient: dummyClient,
    backgroundApiClient: dummyClient,
    getCapabilities: () => [],
    httpTransport: {
      instanceUrl: 'https://outpost.example.test',
      getAccessToken: () => 'token-1',
      fetchImpl: globalThis.fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard: (opts) => createDiskFullGuard(opts),
    getPreferences: async () => DEFAULT_APP_PREFERENCES,
    registerSessionTeardown: (fn) => {
      teardownCallbacks.push(fn);
      return () => undefined;
    },
  });

  const registry = createPendingChangesRegistry();
  registerContactsReplayRules(registry, { contactsStore: stores.contacts });

  const queueRequests: { method: string; pathname: string }[] = [];
  let queueHandler: (method: string, pathname: string) => Response = () =>
    new Response(null, { status: 204 });

  let now = 1_700_000_000_000;
  const engine = createPendingChangesEngine({
    instanceUrl: 'https://outpost.example.test',
    durableStore,
    cacheStore,
    registry,
    authSession: {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_test',
        userId: 'usr_1',
        protocolStatus: 'compatible',
        capabilities: [],
      },
      getAccessToken: async () => 'token-1',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'token-2',
        accessExpiresAt: '2026-12-21T00:00:00Z',
      }),
      signOut: async () => undefined,
    },
    clock: {
      now: () => now,
      nowIso: () => new Date(now).toISOString(),
      setTimeout: () => ({ id: 1 }) as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => undefined,
    },
    fetchImpl: async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      queueRequests.push({ method: req.method.toUpperCase(), pathname: url.pathname });
      return queueHandler(req.method.toUpperCase(), url.pathname);
    },
  });

  if (options?.startEngine) {
    await engine.start();
  }

  return {
    engine,
    cacheStore,
    stores,
    contactsStore: stores.contacts,
    searchStore: stores.search,
    queueRequests,
    setQueueHandler(next: (method: string, pathname: string) => Response) {
      queueHandler = next;
    },
    async cleanup() {
      await engine.stop();
      for (const fn of [...teardownCallbacks].reverse()) {
        await fn();
      }
      await cacheStore.close();
      await durableStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('contacts-trash-actions & batch vCard export', () => {
  beforeEach(() => {
    resetToastStore();
  });

  afterEach(() => {
    resetToastStore();
  });

  it('exports multiple contacts as one vCard bundle via POST /api/v1/contacts/export', async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const text = await req.text();
      calls.push({
        method: req.method.toUpperCase(),
        path: url.pathname,
        body: text ? JSON.parse(text) : undefined,
      });
      return new Response(
        'BEGIN:VCARD\r\nFN:Ada Lovelace\r\nEND:VCARD\r\nBEGIN:VCARD\r\nFN:Alan Turing\r\nEND:VCARD\r\n',
        { status: 200, headers: { 'Content-Type': 'text/vcard' } },
      );
    };
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
      fetch: fakeFetch,
    });

    const vcf = await exportContactsVCard(apiClient, ['cnt_ada', 'cnt_alan']);
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/v1/contacts/export',
        body: { contact_ids: ['cnt_ada', 'cnt_alan'] },
      },
    ]);
    expect(vcf).toContain('FN:Ada Lovelace');
    expect(vcf).toContain('FN:Alan Turing');
  });

  it('runs online bulk delete with unified Trash toast and live Undo restore, projecting atomic eviction and server-reassigned restore into stores.contacts', async () => {
    const requests: { method: string; path: string; body: unknown }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const raw = req.method === 'GET' ? '' : await req.text();
      requests.push({
        method: req.method.toUpperCase(),
        path: url.pathname,
        body: raw ? JSON.parse(raw) : undefined,
      });
      if (req.method === 'POST' && url.pathname.endsWith('/contacts/bulk')) {
        return json({ count: 2 }, 200);
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/contacts/trash/cnt_1/restore') {
        const restored = makeContactDetail({
          id: 'cnt_1_restored',
          address_book_id: 'ab_1',
          display_name: 'Ada Lovelace',
          first_name: 'Ada',
          last_name: 'Lovelace',
          email: 'ada@example.com',
          etag: '"e1-restored"',
        });
        return json(restored, 200, { ETag: '"e1-restored"' });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/contacts/trash/cnt_2/restore') {
        const restored = makeContactDetail({
          id: 'cnt_2',
          address_book_id: 'ab_1',
          display_name: 'Alan Turing',
          first_name: 'Alan',
          last_name: 'Turing',
          email: 'alan@example.com',
          etag: '"e2-restored"',
        });
        return json(restored, 200, { ETag: '"e2-restored"' });
      }
      return json({ title: 'Not found' }, 404);
    };
    const harness = await createContactsStoreHarness(fakeFetch);
    const queryClient = new QueryClient();
    const committed: string[][] = [];
    const serverRestored: string[][] = [];
    const targets: ContactDeleteTarget[] = [
      { id: 'cnt_1', addressBookId: 'ab_1', displayName: 'Ada Lovelace', etag: '"e1"' },
      { id: 'cnt_2', addressBookId: 'ab_1', displayName: 'Alan Turing', etag: '"e2"' },
    ];

    try {
      await harness.contactsStore.upsertFromDetail(
        makeContactDetail({ id: 'cnt_1', display_name: 'Ada Lovelace', email: 'ada@example.com' }),
        '"e1"',
      );
      await harness.contactsStore.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_2',
          display_name: 'Alan Turing',
          first_name: 'Alan',
          last_name: 'Turing',
          email: 'alan@example.com',
          etag: '"e2"',
        }),
        '"e2"',
      );
      await recordRecentOpenedItem(harness.cacheStore, {
        pillar: 'contacts',
        itemId: 'cnt_1',
        title: 'Ada Lovelace',
        route: '/contacts/cnt_1',
      });
      await recordRecentOpenedItem(harness.cacheStore, {
        pillar: 'contacts',
        itemId: 'cnt_2',
        title: 'Alan Turing',
        route: '/contacts/cnt_2',
      });

      const ok = await executeContactsDelete(targets, {
        getLiveConnection: () => ({
          apiClient: harness.apiClient,
          isOffline: false,
          contactsStore: harness.contactsStore,
        }),
        queryClient,
        contactsStore: harness.contactsStore,
        queueEngine: null,
        toastIdPrefix: 'contacts-test',
        onCommitted: (ids) => committed.push([...ids]),
        onServerRestored: (ids) => serverRestored.push([...ids]),
      });

      expect(ok).toBe(true);
      expect(committed).toEqual([['cnt_1', 'cnt_2']]);

      // Bulk cache, offline FTS5 search index, and recent_opened_items are evicted atomically.
      expect(await harness.contactsStore.readContact('cnt_1')).toBeNull();
      expect(await harness.contactsStore.readContact('cnt_2')).toBeNull();
      expect(await harness.searchStore.searchContacts('Ada')).toEqual([]);
      expect(await harness.searchStore.searchContacts('Alan')).toEqual([]);
      expect(await listRecentOpenedItems(harness.cacheStore, { pillar: 'contacts' })).toEqual([]);

      const toast = getToastStoreSnapshot().toasts[0];
      expect(toast?.message).toBe('Moved 2 contacts to Trash');
      expect(toast?.action?.label).toBe('Undo');

      await toast?.action?.run();
      expect(
        requests
          .filter((r) => r.method === 'POST' && r.path.endsWith('/restore'))
          .map((r) => r.path),
      ).toEqual(['/api/v1/contacts/trash/cnt_1/restore', '/api/v1/contacts/trash/cnt_2/restore']);
      expect(serverRestored).toEqual([['cnt_1_restored', 'cnt_2']]);

      // Undo restore projects atomically under the server-returned Contact ID (including reassigned IDs).
      expect(await harness.contactsStore.readContact('cnt_1')).toBeNull();
      const restoredAda = await harness.contactsStore.readContact('cnt_1_restored');
      expect(restoredAda?.etag).toBe('"e1-restored"');
      expect(restoredAda?.detail?.card.display_name).toBe('Ada Lovelace');
      const restoredAlan = await harness.contactsStore.readContact('cnt_2');
      expect(restoredAlan?.etag).toBe('"e2-restored"');
      expect(
        (await harness.searchStore.searchContacts('Ada')).map((hit) => hit.contactId),
      ).toContain('cnt_1_restored');
      expect(
        (await harness.searchStore.searchContacts('Alan')).map((hit) => hit.contactId),
      ).toContain('cnt_2');
    } finally {
      await harness.cleanup();
      queryClient.clear();
    }
  });

  it('queues offline delete with · Offline toast, cancels pre-dispatch by ID, and evicts + restores via stores.contacts when replayed', async () => {
    const queue = await createOfflineTestQueue({ startEngine: false });
    const queryClient = new QueryClient();
    try {
      let liveConn: LiveContactsConnection = {
        apiClient: null,
        isOffline: true,
        contactsStore: queue.contactsStore,
      };
      const restoredLocal: string[][] = [];

      // Seed Alan Turing in bulk cache, FTS5, and recent_opened_items so replay eviction is proven.
      await queue.contactsStore.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_alan',
          address_book_id: 'ab_personal',
          display_name: 'Alan Turing',
          first_name: 'Alan',
          last_name: 'Turing',
          email: 'alan@example.com',
          etag: '"etag-alan"',
        }),
        '"etag-alan"',
      );
      await recordRecentOpenedItem(queue.cacheStore, {
        pillar: 'contacts',
        itemId: 'cnt_alan',
        title: 'Alan Turing',
        route: '/contacts/cnt_alan',
      });

      // 1) Pre-dispatch cancel-by-ID Undo restores locally with zero network requests.
      const ok1 = await executeContactsDelete(
        [
          {
            id: 'cnt_ada',
            addressBookId: 'ab_personal',
            displayName: 'Ada Lovelace',
            etag: '"etag-ada"',
          },
        ],
        {
          getLiveConnection: () => liveConn,
          queryClient,
          contactsStore: queue.contactsStore,
          queueEngine: queue.engine,
          toastIdPrefix: 'contacts-offline-1',
          onOfflineUndoCancelled: (ids) => restoredLocal.push([...ids]),
        },
      );
      expect(ok1).toBe(true);
      const toast1 = getToastStoreSnapshot().toasts[0];
      expect(toast1?.message).toBe('Moved "Ada Lovelace" to Trash · Offline');
      expect(queue.engine.getSnapshot().items).toHaveLength(1);

      await toast1?.action?.run();
      expect(queue.engine.getSnapshot().items).toHaveLength(0);
      expect(restoredLocal).toEqual([['cnt_ada']]);
      expect(queue.queueRequests).toHaveLength(0);

      // 2) Delete while offline, then reconnect and drain, then tap Undo -> reads LIVE client & restores on server!
      resetToastStore();
      const ok2 = await executeContactsDelete(
        [
          {
            id: 'cnt_alan',
            addressBookId: 'ab_personal',
            displayName: 'Alan Turing',
            etag: '"etag-alan"',
          },
        ],
        {
          getLiveConnection: () => liveConn,
          queryClient,
          contactsStore: queue.contactsStore,
          queueEngine: queue.engine,
          toastIdPrefix: 'contacts-offline-2',
        },
      );
      expect(ok2).toBe(true);
      const toast2 = getToastStoreSnapshot().toasts[0];
      expect(toast2?.message).toBe('Moved "Alan Turing" to Trash · Offline');

      // Reconnect: update liveConn and flush queue so the delete completes on server.
      const restorePaths: string[] = [];
      const restoreFetch: typeof fetch = async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const url = new URL(req.url);
        restorePaths.push(`${req.method.toUpperCase()} ${url.pathname}`);
        return json(
          makeContactDetail({
            id: 'cnt_alan_restored',
            address_book_id: 'ab_personal',
            display_name: 'Alan Turing',
            first_name: 'Alan',
            last_name: 'Turing',
            email: 'alan@example.com',
            etag: '"etag-alan-restored"',
          }),
          200,
          { ETag: '"etag-alan-restored"' },
        );
      };
      const reconnectedClient = createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        auth: { mode: 'bearer', getAccessToken: async () => 'tok-live' },
        fetch: restoreFetch,
      });
      liveConn = {
        apiClient: reconnectedClient,
        isOffline: false,
        contactsStore: queue.contactsStore,
      };

      await queue.engine.start();
      await queue.engine.flush();
      expect(queue.queueRequests).toEqual([
        { method: 'DELETE', pathname: '/api/v1/contacts/cnt_alan' },
      ]);

      // Replay rule evicted bulk cache, FTS5, and recent_opened_items atomically via { contactsStore }.
      expect(await queue.contactsStore.readContact('cnt_alan')).toBeNull();
      expect(await queue.searchStore.searchContacts('Alan')).toEqual([]);
      expect(await listRecentOpenedItems(queue.cacheStore, { pillar: 'contacts' })).toEqual([]);

      // Tap Undo after delete already completed -> onNeedsServerRestore uses LIVE reconnectedClient & projects restored contact!
      await toast2?.action?.run();
      expect(restorePaths).toEqual(['POST /api/v1/contacts/trash/cnt_alan/restore']);
      const restored = await queue.contactsStore.readContact('cnt_alan_restored');
      expect(restored?.etag).toBe('"etag-alan-restored"');
      expect(
        (await queue.searchStore.searchContacts('Alan')).map((hit) => hit.contactId),
      ).toContain('cnt_alan_restored');
    } finally {
      await queue.cleanup();
      queryClient.clear();
    }
  });

  it('rolls back earlier queued deletes atomically if a mid-batch offline enqueue fails', async () => {
    const queue = await createOfflineTestQueue({ startEngine: false });
    const queryClient = new QueryClient();
    const rolledBack: string[][] = [];
    try {
      const ok = await executeContactsDelete(
        [
          { id: 'cnt_ok', addressBookId: 'ab_1', displayName: 'Good', etag: '"e1"' },
          { id: 'cnt_bad', addressBookId: 'ab_1', displayName: 'Missing ETag', etag: '' },
        ],
        {
          getLiveConnection: () => ({ apiClient: null, isOffline: true }),
          queryClient,
          queueEngine: queue.engine,
          toastIdPrefix: 'contacts-rollback',
          onOfflineUndoCancelled: (ids) => rolledBack.push([...ids]),
        },
      );
      expect(ok).toBe(false);
      expect(queue.engine.getSnapshot().items).toHaveLength(0);
      expect(rolledBack).toEqual([['cnt_ok']]);
      const errorToast = getToastStoreSnapshot().toasts[0];
      expect(errorToast?.tone).toBe('error');
      expect(errorToast?.message).toBe(
        'Could not queue delete offline. Sync contacts and try again.',
      );
      expect(showToast).toBeDefined();
    } finally {
      await queue.cleanup();
      queryClient.clear();
    }
  });

  it('provides Undo for succeeded books when a multi-book bulk delete partially fails', async () => {
    const restorePaths: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname === '/api/v1/address-books/ab_1/contacts/bulk') {
        return json({ count: 1 }, 200);
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/address-books/ab_2/contacts/bulk') {
        return json({ title: 'Server Error', detail: 'Upstream book unavailable' }, 500);
      }
      if (req.method === 'POST' && url.pathname.endsWith('/restore')) {
        restorePaths.push(url.pathname);
        return json(
          makeContactDetail({
            id: 'cnt_1',
            address_book_id: 'ab_1',
            display_name: 'Ada Lovelace',
            etag: '"e1-restored"',
          }),
          200,
          { ETag: '"e1-restored"' },
        );
      }
      return json({ title: 'Not found' }, 404);
    };
    const harness = await createContactsStoreHarness(fakeFetch);
    const queryClient = new QueryClient();
    const committed: string[][] = [];
    try {
      await harness.contactsStore.upsertFromDetail(
        makeContactDetail({ id: 'cnt_1', address_book_id: 'ab_1', display_name: 'Ada Lovelace' }),
        '"e1"',
      );
      await harness.contactsStore.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_2',
          address_book_id: 'ab_2',
          display_name: 'Alan Turing',
          first_name: 'Alan',
          last_name: 'Turing',
          etag: '"e2"',
        }),
        '"e2"',
      );

      const ok = await executeContactsDelete(
        [
          { id: 'cnt_1', addressBookId: 'ab_1', displayName: 'Ada Lovelace', etag: '"e1"' },
          { id: 'cnt_2', addressBookId: 'ab_2', displayName: 'Alan Turing', etag: '"e2"' },
        ],
        {
          getLiveConnection: () => ({
            apiClient: harness.apiClient,
            isOffline: false,
            contactsStore: harness.contactsStore,
          }),
          queryClient,
          contactsStore: harness.contactsStore,
          queueEngine: null,
          toastIdPrefix: 'contacts-partial',
          onCommitted: (ids) => committed.push([...ids]),
        },
      );

      expect(ok).toBe(false);
      expect(committed).toEqual([['cnt_1']]);
      expect(await harness.contactsStore.readContact('cnt_1')).toBeNull();
      expect(await harness.contactsStore.readContact('cnt_2')).not.toBeNull();

      const toasts = getToastStoreSnapshot().toasts;
      const undoToast = toasts.find((t) => t.action?.label === 'Undo');
      const errorToast = toasts.find((t) => t.tone === 'error');
      expect(undoToast?.message).toBe('Moved "Ada Lovelace" to Trash');
      expect(undoToast?.detail).toContain('Could not delete 1 other contact');
      expect(errorToast).toBeDefined();

      await undoToast?.action?.run();
      expect(restorePaths).toEqual(['/api/v1/contacts/trash/cnt_1/restore']);
      expect((await harness.contactsStore.readContact('cnt_1'))?.etag).toBe('"e1-restored"');
    } finally {
      await harness.cleanup();
      queryClient.clear();
    }
  });

  it('captures fetchToken and expectedGeneration before HTTP across create, edit, single/bulk delete, and Undo restore', async () => {
    const editGate: { release: (() => void) | null } = { release: null };
    const editEnteredGate: { resolve: (() => void) | null } = { resolve: null };
    const editEntered = new Promise<void>((resolve) => {
      editEnteredGate.resolve = resolve;
    });
    const deleteGate: { release: (() => void) | null } = { release: null };
    const deleteEnteredGate: { resolve: (() => void) | null } = { resolve: null };
    const deleteEntered = new Promise<void>((resolve) => {
      deleteEnteredGate.resolve = resolve;
    });

    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const method = req.method.toUpperCase();

      if (method === 'POST' && url.pathname === '/api/v1/address-books/ab_1/contacts') {
        const created = makeContactDetail({
          id: 'cnt_grace',
          address_book_id: 'ab_1',
          display_name: 'Grace Hopper',
          first_name: 'Grace',
          last_name: 'Hopper',
          email: 'grace@navy.mil',
          etag: '"e-grace-1"',
        });
        return json(created, 201, { ETag: '"e-grace-1"' });
      }
      if (method === 'PATCH' && url.pathname === '/api/v1/contacts/cnt_grace') {
        editEnteredGate.resolve?.();
        await new Promise<void>((resolve) => {
          editGate.release = resolve;
        });
        const edited = makeContactDetail({
          id: 'cnt_grace',
          address_book_id: 'ab_1',
          display_name: 'Rear Admiral Grace Hopper',
          first_name: 'Grace',
          last_name: 'Hopper',
          email: 'grace@navy.mil',
          etag: '"e-grace-2"',
        });
        return json(edited, 200, { ETag: '"e-grace-2"' });
      }
      if (method === 'DELETE' && url.pathname === '/api/v1/contacts/cnt_ada') {
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE' && url.pathname === '/api/v1/contacts/cnt_stale_gen') {
        deleteEnteredGate.resolve?.();
        await new Promise<void>((resolve) => {
          deleteGate.release = resolve;
        });
        return new Response(null, { status: 204 });
      }
      if (method === 'POST' && url.pathname === '/api/v1/address-books/ab_1/contacts/bulk') {
        return json({ count: 1 }, 200);
      }
      if (method === 'POST' && url.pathname === '/api/v1/contacts/trash/cnt_ada/restore') {
        const restored = makeContactDetail({
          id: 'cnt_ada_new',
          address_book_id: 'ab_1',
          display_name: 'Ada Restored',
          first_name: 'Ada',
          last_name: 'Restored',
          email: 'ada.restored@example.com',
          etag: '"e-ada-restored"',
        });
        return json(restored, 200, { ETag: '"e-ada-restored"' });
      }
      return json({ title: 'Not found' }, 404);
    };

    const harness = await createContactsStoreHarness(fakeFetch);
    try {
      // 1) createContact atomically updates bulk cache + offline FTS5 search index.
      const created = await createContact(
        harness.apiClient,
        'ab_1',
        { first_name: 'Grace', last_name: 'Hopper' },
        'idem-grace',
        harness.contactsStore,
      );
      expect(created.card.id).toBe('cnt_grace');
      expect((await harness.contactsStore.readContact('cnt_grace'))?.etag).toBe('"e-grace-1"');
      expect(
        (await harness.searchStore.searchContacts('grace@navy.mil')).map((h) => h.contactId),
      ).toContain('cnt_grace');

      // 2) editContact captures fetchToken BEFORE PATCH: a concurrent remote delete fences cnt_grace so edit does NOT resurrect it.
      const editPromise = editContact(
        harness.apiClient,
        'cnt_grace',
        '"e-grace-1"',
        { first_name: 'Grace', name_prefix: 'Rear Admiral' },
        harness.contactsStore,
      );
      await editEntered;
      await harness.stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_grace',
          op: 'delete',
        },
      ]);
      editGate.release?.();
      await editPromise;

      expect(await harness.contactsStore.readContact('cnt_grace')).toBeNull();
      expect(await harness.searchStore.searchContacts('Grace')).toEqual([]);

      // 3) deleteContact evicts bulk + FTS5 + recent_opened_items atomically, and restoreContactsTrashItem projects server-reassigned ID.
      await harness.contactsStore.upsertFromDetail(
        makeContactDetail({ id: 'cnt_ada', address_book_id: 'ab_1', display_name: 'Ada Lovelace' }),
        '"e-ada-1"',
      );
      await recordRecentOpenedItem(harness.cacheStore, {
        pillar: 'contacts',
        itemId: 'cnt_ada',
        title: 'Ada Lovelace',
        route: '/contacts/cnt_ada',
      });

      await deleteContact(harness.apiClient, 'cnt_ada', '"e-ada-1"', 'keep', harness.contactsStore);
      expect(await harness.contactsStore.readContact('cnt_ada')).toBeNull();
      expect(await harness.searchStore.searchContacts('Ada')).toEqual([]);
      expect(await listRecentOpenedItems(harness.cacheStore, { pillar: 'contacts' })).toEqual([]);

      const restored = await restoreContactsTrashItem(
        harness.apiClient,
        'cnt_ada',
        harness.contactsStore,
      );
      expect(restored.id).toBe('cnt_ada_new');
      expect((await harness.contactsStore.readContact('cnt_ada_new'))?.etag).toBe(
        '"e-ada-restored"',
      );
      expect(
        (await harness.searchStore.searchContacts('ada.restored@example.com')).map(
          (h) => h.contactId,
        ),
      ).toContain('cnt_ada_new');

      // 4) runBulkDelete evicts bulk + FTS5 atomically.
      const deletedCount = await runBulkDelete(
        harness.apiClient,
        [
          {
            id: 'cnt_ada_new',
            address_book_id: 'ab_1',
            display_name: 'Ada Restored',
            first_name: 'Ada',
            last_name: 'Restored',
            organization: '',
            email: 'ada.restored@example.com',
            phone: '',
            etag: '"e-ada-restored"',
          },
        ],
        harness.contactsStore,
      );
      expect(deletedCount).toBe(1);
      expect(await harness.contactsStore.readContact('cnt_ada_new')).toBeNull();
      expect(await harness.searchStore.searchContacts('Ada')).toEqual([]);

      // 5) deleteContact captures expectedGeneration BEFORE DELETE so a rebuild mid-flight skips stale SQLite eviction cleanly.
      const deletePromise = deleteContact(
        harness.apiClient,
        'cnt_stale_gen',
        '"e-stale"',
        undefined,
        harness.contactsStore,
      );
      await deleteEntered;
      await harness.cacheStore.rebuild();
      await harness.contactsStore.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_stale_gen',
          address_book_id: 'ab_1',
          display_name: 'Fresh Post-Rebuild Contact',
          etag: '"e-fresh-after-rebuild"',
        }),
        '"e-fresh-after-rebuild"',
      );
      deleteGate.release?.();
      await deletePromise;

      const afterRebuild = await harness.contactsStore.readContact('cnt_stale_gen');
      expect(afterRebuild?.etag).toBe('"e-fresh-after-rebuild"');
    } finally {
      editGate.release?.();
      deleteGate.release?.();
      await harness.cleanup();
    }
  });

  it('reports partial chunk deletions (>200 contacts) with Undo, eviction, and list refresh when chunk 1 succeeds and chunk 2 fails', async () => {
    const bulkCallCounts: number[] = [];
    const restoreIds: string[] = [];
    let bulkCallIndex = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const method = req.method.toUpperCase();
      if (method === 'POST' && url.pathname === '/api/v1/address-books/ab_1/contacts/bulk') {
        const raw = await req.text();
        const body = JSON.parse(raw) as { contacts: { id: string }[] };
        bulkCallCounts.push(body.contacts.length);
        bulkCallIndex += 1;
        if (bulkCallIndex === 1) {
          return json({ count: body.contacts.length }, 200);
        }
        return json({ title: 'Server Error', detail: 'Second chunk failed' }, 500);
      }
      const restoreMatch = /^\/api\/v1\/contacts\/trash\/([^/]+)\/restore$/.exec(url.pathname);
      if (method === 'POST' && restoreMatch) {
        const restoredId = restoreMatch[1]!;
        restoreIds.push(restoredId);
        return json(
          makeContactDetail({
            id: restoredId,
            address_book_id: 'ab_1',
            display_name: `Person ${restoredId}`,
            etag: `"e-${restoredId}-restored"`,
          }),
          200,
          { ETag: `"e-${restoredId}-restored"` },
        );
      }
      return json({ title: 'Not found' }, 404);
    };

    const harness = await createContactsStoreHarness(fakeFetch);
    const queryClient = new QueryClient();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const committed: string[][] = [];

    try {
      // Seed representative contacts from chunk 1 (cnt_001, cnt_200) and chunk 2 (cnt_201).
      await harness.contactsStore.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_001',
          address_book_id: 'ab_1',
          display_name: 'Person 001',
          etag: '"e-1"',
        }),
        '"e-1"',
      );
      await harness.contactsStore.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_200',
          address_book_id: 'ab_1',
          display_name: 'Person 200',
          etag: '"e-200"',
        }),
        '"e-200"',
      );
      await harness.contactsStore.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_201',
          address_book_id: 'ab_1',
          display_name: 'Person 201',
          etag: '"e-201"',
        }),
        '"e-201"',
      );

      const targets: ContactDeleteTarget[] = Array.from({ length: 201 }, (_, idx) => {
        const num = String(idx + 1).padStart(3, '0');
        return {
          id: `cnt_${num}`,
          addressBookId: 'ab_1',
          displayName: `Person ${num}`,
          etag: `"e-${idx + 1}"`,
        };
      });

      const ok = await executeContactsDelete(targets, {
        getLiveConnection: () => ({
          apiClient: harness.apiClient,
          isOffline: false,
          contactsStore: harness.contactsStore,
        }),
        queryClient,
        contactsStore: harness.contactsStore,
        queueEngine: null,
        toastIdPrefix: 'contacts-multi-chunk',
        onCommitted: (ids) => committed.push([...ids]),
      });

      expect(ok).toBe(false);
      expect(bulkCallCounts).toEqual([200, 1]);
      expect(committed).toHaveLength(1);
      expect(committed[0]).toHaveLength(200);
      expect(committed[0]?.[0]).toBe('cnt_001');
      expect(committed[0]?.[199]).toBe('cnt_200');
      expect(invalidateSpy).toHaveBeenCalled();

      // Chunk 1 contacts are evicted; chunk 2 contact remains cached!
      expect(await harness.contactsStore.readContact('cnt_001')).toBeNull();
      expect(await harness.contactsStore.readContact('cnt_200')).toBeNull();
      expect((await harness.contactsStore.readContact('cnt_201'))?.etag).toBe('"e-201"');

      // Toast offers Undo for the 200 deleted contacts and reports the 1 failed contact.
      const toasts = getToastStoreSnapshot().toasts;
      const undoToast = toasts.find((t) => t.action?.label === 'Undo');
      const errorToast = toasts.find((t) => t.tone === 'error');
      expect(undoToast?.message).toBe('Moved 200 contacts to Trash');
      expect(undoToast?.detail).toContain('Could not delete 1 other contact');
      expect(errorToast).toBeDefined();

      // Tapping Undo restores all 200 deleted contacts back into stores.contacts.
      await undoToast?.action?.run();
      expect(restoreIds).toHaveLength(200);
      expect(restoreIds[0]).toBe('cnt_001');
      expect(restoreIds[199]).toBe('cnt_200');
      expect((await harness.contactsStore.readContact('cnt_001'))?.etag).toBe(
        '"e-cnt_001-restored"',
      );
      expect((await harness.contactsStore.readContact('cnt_200'))?.etag).toBe(
        '"e-cnt_200-restored"',
      );
    } finally {
      await harness.cleanup();
      queryClient.clear();
    }
  });
});
