/** @jest-environment node */
import { createOutpostClient, isAPIError } from '@outpost/api-client';

import {
  getContactBucketLetter,
  type AddressBook,
  type ContactDetail,
  type ContactsIndex,
  type ContactSummary,
  type GroupSummary,
} from '../../contacts';
import { CACHE_SCHEMA_VERSION } from '../../storage/cache-db';
import type { MobileAppStores } from '../../core/runtime/app-stores';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createMobileAppStores } from '../index';
import {
  CONTACTS_CACHED_ADDRESS_BOOKS_KEY,
  CONTACTS_CACHED_GROUPS_KEY,
  contactsCachedIndexKey,
  type ContactsReadThroughStore,
} from './index';

function jsonResponse(
  body: unknown,
  init?: { readonly status?: number; readonly headers?: Record<string, string> },
): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
}

function makeBook(overrides: Partial<AddressBook> & { readonly id: string }): AddressBook {
  return {
    name: `Book ${overrides.id}`,
    slug: overrides.id,
    color: '#3b82f6',
    contact_count: 0,
    dav_exposed: true,
    photos_writable: true,
    writable: true,
    ...overrides,
  };
}

function makeGroup(
  overrides: Partial<GroupSummary> & { readonly id: string; readonly name: string },
): GroupSummary {
  return {
    address_book_id: 'ab_1',
    member_count: 0,
    etag: `etag_${overrides.id}`,
    ...overrides,
  };
}

function makeContactSummary(
  overrides: Partial<ContactSummary> & { readonly id: string; readonly address_book_id: string },
): ContactSummary {
  return {
    display_name: `Contact ${overrides.id}`,
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engine',
    email: `${overrides.id}@example.com`,
    phone: '+1 (415) 555-0192',
    etag: `etag_${overrides.id}_v1`,
    ...overrides,
  };
}

function makeContactDetail(
  overrides: Partial<ContactDetail> & { readonly id: string; readonly address_book_id: string },
): ContactDetail {
  return {
    display_name: `Contact ${overrides.id}`,
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engine',
    email: `${overrides.id}@example.com`,
    phone: '+1 (415) 555-0192',
    etag: `etag_${overrides.id}_v1`,
    details: [
      { kind: 'EMAIL', line: 1, label: 'Work', value: `${overrides.id}@example.com` },
      { kind: 'EMAIL', line: 2, label: 'Home', value: `${overrides.id}.alt@example.org` },
      { kind: 'TEL', line: 3, label: 'Mobile', value: '+1 (415) 555-0192' },
      { kind: 'TEL', line: 4, label: 'Work', value: '+44 20 7946 0958' },
    ],
    ...overrides,
  };
}

function makeDiskFullError(): Error {
  return new Error('SQLITE_FULL: database or disk is full');
}

interface ContactsStoreHarness {
  readonly env: StoreCoreTestContext;
  readonly stores: MobileAppStores;
  readonly store: ContactsReadThroughStore;
  readonly search: MobileAppStores['search'];
  readonly fgRequests: string[];
  readonly bgRequests: string[];
  readonly backgroundErrors: unknown[];
  setHandler(
    fn: (
      url: URL,
      init: RequestInit | undefined,
      client: 'fg' | 'bg',
    ) => Promise<Response> | Response,
  ): void;
}

async function createContactsStoreHarness(options?: {
  readonly instanceUrl?: string;
  readonly userId?: string;
}): Promise<ContactsStoreHarness> {
  const fgRequests: string[] = [];
  const bgRequests: string[] = [];
  const backgroundErrors: unknown[] = [];
  let handler: (
    url: URL,
    init: RequestInit | undefined,
    client: 'fg' | 'bg',
  ) => Promise<Response> | Response = (url) => {
    throw new Error(`Unhandled test HTTP request: ${url.toString()}`);
  };

  const makeFetch = (client: 'fg' | 'bg'): typeof fetch => {
    return async (input, init) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      (client === 'fg' ? fgRequests : bgRequests).push(`${parsed.pathname}${parsed.search}`);
      return handler(parsed, init, client);
    };
  };

  const env = await createStoreCoreTestContext({
    scope: {
      ...(options?.instanceUrl ? { instanceUrl: options.instanceUrl } : {}),
      ...(options?.userId ? { userId: options.userId } : {}),
    },
    fetchImpl: makeFetch('fg'),
  });
  const apiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
    fetch: makeFetch('fg'),
  });
  const backgroundApiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'bg-token' },
    fetch: makeFetch('bg'),
  });

  const stores = createMobileAppStores(
    {
      ...env.ctx,
      apiClient,
      backgroundApiClient,
    },
    {
      onBackgroundError: (error) => {
        backgroundErrors.push(error);
      },
    },
  );

  return {
    env,
    stores,
    store: stores.contacts,
    search: stores.search,
    fgRequests,
    bgRequests,
    backgroundErrors,
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('ContactsReadThroughStore — reads, fetches & HTTP 404 fences (#1725)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(options?: {
    readonly instanceUrl?: string;
    readonly userId?: string;
  }): Promise<ContactsStoreHarness> {
    const h = await createContactsStoreHarness(options);
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.cleanup();
    }
  });

  describe('metadata reads & fetches (address books, groups, index)', () => {
    it('keeps CACHE_SCHEMA_VERSION at 6 and exposes monotonic capture helpers', async () => {
      const { store } = await setup();
      expect(CACHE_SCHEMA_VERSION).toBe(6);
      const t1 = store.captureFenceToken();
      const t2 = store.captureFenceToken();
      expect(t2).toBeGreaterThan(t1);
      expect(store.captureGeneration()).toBeGreaterThanOrEqual(0);
    });

    it('fetches paginated Address Books, caches canonical envelope, filters fenced book IDs on write while returning raw server books', async () => {
      const { stores, store, fgRequests, bgRequests, setHandler } = await setup();
      const book1 = makeBook({ id: 'ab_1', name: 'Personal' });
      const book2 = makeBook({ id: 'ab_2', name: 'Work' });
      const gate = createDeferred<void>();

      setHandler(async (url) => {
        if (url.pathname === '/api/v1/address-books') {
          const cursor = url.searchParams.get('cursor');
          if (!cursor) {
            return jsonResponse(
              { items: [book1], has_more: true, next_cursor: 'p2' },
              { headers: { 'X-Outpost-Latest-Seq': '50' } },
            );
          }
          await gate.promise;
          return jsonResponse(
            { items: [book2], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '42' } },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const pending = store.fetchAddressBooks({ client: 'background' });
      // Fence book2 while fetchAddressBooks is still in flight.
      stores.markSyncTombstones([
        { pillar: 'contacts', resource_type: 'address_book', resource_id: 'ab_2', op: 'delete' },
      ]);
      gate.resolve();

      const res = await pending;
      expect(bgRequests).toEqual([
        '/api/v1/address-books?limit=100',
        '/api/v1/address-books?limit=100&cursor=p2',
      ]);
      expect(fgRequests).toEqual([]);
      // Raw server books returned so full-sweep empty checks never react to fences.
      expect(res.data).toEqual([book1, book2]);
      expect(res.latestSeq).toBe('42');
      expect(res.cacheCommitted).toBe(true);
      expect(res.cacheWriteOutcome).toBe('committed');

      // Cache excludes fenced ab_2.
      expect(await store.readAddressBooks()).toEqual([book1]);
    });

    it('reads legacy wrapped and legacy unboxed Address Books, Groups, and Index rows without schema bump', async () => {
      const { env, store } = await setup();
      const book1 = makeBook({ id: 'ab_1' });
      const book2 = makeBook({ id: 'ab_2' });
      const grp1 = makeGroup({ id: 'grp_1', name: 'Family' });

      // Legacy wrapped `{ books, cachedAt }`
      await env.cache.setValue(CONTACTS_CACHED_ADDRESS_BOOKS_KEY, {
        books: [book1],
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      expect(await store.readAddressBooks()).toEqual([book1]);

      // Legacy unboxed `AddressBook[]`
      await env.cache.setValue(CONTACTS_CACHED_ADDRESS_BOOKS_KEY, [book1, book2]);
      expect(await store.readAddressBooks()).toEqual([book1, book2]);

      // Absent groups -> readGroupsIfPresent returns null, readGroups returns empty map for books
      expect(await store.readGroupsIfPresent([book1])).toBeNull();
      expect(await store.readGroups([book1])).toEqual({ ab_1: [] });

      // Legacy wrapped `{ groupsByBook, cachedAt }`
      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        groupsByBook: { ab_1: [grp1] },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      expect(await store.readGroupsIfPresent([book1, book2])).toEqual({
        ab_1: [grp1],
        ab_2: [],
      });

      // Legacy unboxed `Record<string, GroupSummary[]>`
      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, { ab_2: [grp1] });
      expect(await store.readGroups([book1, book2])).toEqual({
        ab_1: [],
        ab_2: [grp1],
      });

      // Legacy unboxed `ContactsIndex`
      const legacyIndex: ContactsIndex = {
        total_count: 2,
        sections: [{ letter: 'A', count: 2, offset: 0, start_cursor: 'srv_a' }],
      };
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', null), legacyIndex);
      expect(
        await store.readIndex({ scope: { kind: 'book', bookId: 'ab_1' }, sort: 'first' }),
      ).toEqual(legacyIndex);
    });

    it('fetchGroups preserves cached groups on partial failure, skips write on all-fail, rethrows on abort without overwriting cache, strips fenced groups, and writes on empty books', async () => {
      const { env, store, setHandler } = await setup();
      const book1 = makeBook({ id: 'ab_1' });
      const book2 = makeBook({ id: 'ab_2' });
      const gCached = makeGroup({ id: 'grp_cached', name: 'Old Work' });
      const gLive = makeGroup({ id: 'grp_live', name: 'Family' });
      const gFenced = makeGroup({ id: 'grp_fenced', name: 'Deleted Group' });

      // Seed prior cached groups.
      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        data: { ab_1: [], ab_2: [gCached] },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      // 1. Partial failure: ab_1 succeeds (with one fenced group), ab_2 fails 500 -> preserves ab_2 cached groups, strips fenced group on write.
      const gate = createDeferred<void>();
      setHandler(async (url) => {
        if (url.pathname === '/api/v1/address-books/ab_1/groups') {
          await gate.promise;
          return jsonResponse(
            { items: [gLive, gFenced], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '77' } },
          );
        }
        if (url.pathname === '/api/v1/address-books/ab_2/groups') {
          return jsonResponse({ title: 'boom' }, { status: 500 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const pending = store.fetchGroups([book1, book2]);
      await store.removeGroup('grp_fenced');
      gate.resolve();

      const partial = await pending;
      expect(partial.data.failedBookIds).toEqual(['ab_2']);
      expect(partial.data.groupsByBook).toEqual({
        ab_1: [gLive, gFenced],
        ab_2: [gCached],
      });
      expect(partial.latestSeq).toBe('77');
      expect(partial.cacheCommitted).toBe(true);
      expect(await store.readGroups([book1, book2])).toEqual({
        ab_1: [gLive],
        ab_2: [gCached],
      });

      // 2. All-fail: does NOT overwrite cache.
      setHandler(() => jsonResponse({ title: 'down' }, { status: 503 }));
      const allFailed = await store.fetchGroups([book1, book2]);
      expect(allFailed.data.failedBookIds).toEqual(['ab_1', 'ab_2']);
      expect(allFailed.cacheCommitted).toBe(false);
      expect(allFailed.cacheWriteOutcome).toBe('skipped');
      expect(await store.readGroups([book1, book2])).toEqual({
        ab_1: [gLive],
        ab_2: [gCached],
      });

      // 3. Abort: rethrows without overwriting cache.
      const abortController = new AbortController();
      setHandler((_url, init) => {
        if (init?.signal?.aborted) {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          throw err;
        }
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      });
      abortController.abort();
      await expect(
        store.fetchGroups([book1, book2], { signal: abortController.signal }),
      ).rejects.toThrow();
      expect(await store.readGroups([book1, book2])).toEqual({
        ab_1: [gLive],
        ab_2: [gCached],
      });

      // 4. Empty book list: writes empty map cleanly.
      const emptyRes = await store.fetchGroups([]);
      expect(emptyRes.data).toEqual({ groupsByBook: {}, failedBookIds: [] });
      expect(emptyRes.cacheCommitted).toBe(true);
      expect(await store.readGroupsIfPresent()).toEqual({});
    });

    it('fetchGroups re-reads failed-book cached groups inside the write transaction and never supersedes fences for failed books', async () => {
      const { env, store, setHandler } = await setup();
      const book1 = makeBook({ id: 'ab_1' });
      const book2 = makeBook({ id: 'ab_2' });
      const g1New = makeGroup({ id: 'grp_1_new', name: 'New Family', address_book_id: 'ab_1' });
      const g2Keep = makeGroup({ id: 'grp_2_keep', name: 'Kept Work', address_book_id: 'ab_2' });
      const g2Removed = makeGroup({
        id: 'grp_2_removed',
        name: 'Removed Mid-Flight',
        address_book_id: 'ab_2',
      });

      // Seed cached groups for both books.
      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        data: { ab_1: [], ab_2: [g2Keep, g2Removed] },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      // Record older fences on both grp_1_new and grp_2_keep BEFORE fetchGroups captures its token.
      const tokenBeforeFences = store.captureFenceToken();
      await store.removeGroup('grp_1_new');
      await store.removeGroup('grp_2_keep');

      // Seed cached groups for both books after removeGroup prunes cache_values.
      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        data: { ab_1: [], ab_2: [g2Keep, g2Removed] },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      const gate = createDeferred<void>();
      setHandler(async (url) => {
        if (url.pathname === '/api/v1/address-books/ab_1/groups') {
          await gate.promise;
          return jsonResponse({ items: [g1New], has_more: false, next_cursor: null });
        }
        if (url.pathname === '/api/v1/address-books/ab_2/groups') {
          await gate.promise;
          return jsonResponse({ title: 'upstream error' }, { status: 500 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const pending = store.fetchGroups([book1, book2]);

      // Simulate a concurrent/queued group removal in ab_2 while fetchGroups is in flight.
      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        data: { ab_1: [], ab_2: [g2Keep] },
        cachedAt: '2026-12-02T00:00:00.000Z',
      });

      gate.resolve();
      const res = await pending;

      expect(res.data.failedBookIds).toEqual(['ab_2']);
      expect(res.cacheCommitted).toBe(true);
      // Queued removal of grp_2_removed MUST NOT be overwritten by stale pre-fetch cache!
      expect(await store.readGroups([book1, book2])).toEqual({
        ab_1: [g1New],
        ab_2: [g2Keep],
      });
      // Older fence on succeeded book's grp_1_new WAS superseded.
      const probeGrp1 = await store.projectGroupMembership('grp_1_new', ['__probe__'], 'remove', {
        fetchToken: tokenBeforeFences,
      });
      expect(probeGrp1.droppedByFence).toBe(false);
      // Older fence on failed book's grp_2_keep MUST NOT be superseded!
      const probeGrp2 = await store.projectGroupMembership('grp_2_keep', ['__probe__'], 'remove', {
        fetchToken: tokenBeforeFences,
      });
      expect(probeGrp2.droppedByFence).toBe(true);
    });

    it('fetchGroups with backgroundCacheWrite does not mutate returned groupsByBook (even when frozen) while preserving failed-book cached groups in SQLite', async () => {
      const { env, store, backgroundErrors, setHandler } = await setup();
      const book1 = makeBook({ id: 'ab_1' });
      const book2 = makeBook({ id: 'ab_2' });
      const g1Old = makeGroup({ id: 'grp_1_old', name: 'Old Family', address_book_id: 'ab_1' });
      const g1New = makeGroup({ id: 'grp_1_new', name: 'New Family', address_book_id: 'ab_1' });
      const g2Keep = makeGroup({ id: 'grp_2_keep', name: 'Kept Work', address_book_id: 'ab_2' });
      const g2Removed = makeGroup({
        id: 'grp_2_removed',
        name: 'Removed Mid-Flight',
        address_book_id: 'ab_2',
      });

      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        data: { ab_1: [g1Old], ab_2: [g2Keep, g2Removed] },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      const httpEntered = createDeferred<void>();
      const releaseHttp = createDeferred<void>();
      let enteredCount = 0;

      setHandler(async (url) => {
        enteredCount += 1;
        if (enteredCount === 2) {
          httpEntered.resolve();
        }
        await releaseHttp.promise;
        if (url.pathname === '/api/v1/address-books/ab_1/groups') {
          return jsonResponse({ items: [g1New], has_more: false, next_cursor: null });
        }
        if (url.pathname === '/api/v1/address-books/ab_2/groups') {
          return jsonResponse({ title: 'upstream error' }, { status: 500 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const pending = store.fetchGroups([book1, book2], { backgroundCacheWrite: true });
      await httpEntered.promise;

      // Update ab_2's cached groups mid-flight and hold SQLite open so the scheduled
      // background write cannot run until AFTER we freeze `res.data.groupsByBook`.
      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        data: { ab_1: [g1Old], ab_2: [g2Keep] },
        cachedAt: '2026-12-02T00:00:00.000Z',
      });

      const txEntered = createDeferred<void>();
      const releaseTx = createDeferred<void>();
      const holdTx = env.cache.withTransaction(async () => {
        txEntered.resolve();
        await releaseTx.promise;
      });
      await txEntered.promise;

      releaseHttp.resolve();
      const res = await pending;
      expect(res.cacheCommitted).toBe(false);
      expect(res.cacheWriteOutcome).toBe('scheduled');
      expect(res.data.failedBookIds).toEqual(['ab_2']);
      expect(res.data.groupsByBook).toEqual({
        ab_1: [g1New],
        ab_2: [g2Keep, g2Removed],
      });

      // Freeze returned object immediately; the background write MUST NOT mutate it or throw.
      Object.freeze(res.data.groupsByBook);

      releaseTx.resolve();
      await holdTx;

      // Deterministically drain the `contacts:groups` write lane (strict FIFO).
      await store.removeGroup('__drain_noop__', { fence: false, priority: 'background' });

      expect(backgroundErrors).toEqual([]);
      // Returned object stayed untouched, while SQLite committed ab_1 and preserved ab_2's latest cache.
      expect(res.data.groupsByBook).toEqual({
        ab_1: [g1New],
        ab_2: [g2Keep, g2Removed],
      });
      expect(await store.readGroups([book1, book2])).toEqual({
        ab_1: [g1New],
        ab_2: [g2Keep],
      });
    });

    it('fetchIndex caches A-Z index and skips cache write if target book or group is fenced', async () => {
      const { stores, store, setHandler } = await setup();
      const idx: ContactsIndex = {
        total_count: 3,
        sections: [{ letter: 'A', count: 3, offset: 0, start_cursor: 'cur_a' }],
      };

      const gate = createDeferred<void>();
      setHandler(async (url) => {
        if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
          await gate.promise;
          return jsonResponse(idx, { headers: { 'X-Outpost-Latest-Seq': '91' } });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Fence target group mid-flight -> write skipped.
      const pendingFenced = store.fetchIndex({
        scope: { kind: 'group', bookId: 'ab_1', groupId: 'grp_1' },
        sort: 'first',
      });
      await store.removeGroup('grp_1');
      gate.resolve();
      const fencedRes = await pendingFenced;
      expect(fencedRes.data).toEqual(idx);
      expect(fencedRes.latestSeq).toBe('91');
      expect(fencedRes.cacheCommitted).toBe(false);
      expect(fencedRes.cacheWriteOutcome).toBe('skipped');
      expect(
        await store.readIndex({
          scope: { kind: 'group', bookId: 'ab_1', groupId: 'grp_1' },
          sort: 'first',
        }),
      ).toEqual({ total_count: 0, sections: [] });

      // Fence target book -> write skipped as well.
      stores.markSyncTombstones([
        {
          pillar: 'contacts',
          resource_type: 'address_book',
          resource_id: 'ab_fenced',
          op: 'delete',
        },
      ]);
      setHandler(() => jsonResponse(idx));
      const bookFencedRes = await store.fetchIndex({
        scope: { kind: 'book', bookId: 'ab_fenced' },
        sort: 'first',
      });
      expect(bookFencedRes.cacheCommitted).toBe(true); // token captured AFTER fence!

      // Fence book AFTER capture -> skipped.
      const bookGate = createDeferred<void>();
      setHandler(async () => {
        await bookGate.promise;
        return jsonResponse(idx, { headers: { 'X-Outpost-Latest-Seq': '92' } });
      });
      const pendingBookFenced = store.fetchIndex({
        scope: { kind: 'book', bookId: 'ab_2' },
        sort: 'last',
      });
      stores.markSyncTombstones([
        { pillar: 'contacts', resource_type: 'address_book', resource_id: 'ab_2', op: 'delete' },
      ]);
      bookGate.resolve();
      const bookRes = await pendingBookFenced;
      expect(bookRes.cacheCommitted).toBe(false);
      expect(bookRes.cacheWriteOutcome).toBe('skipped');

      // Subsequent fetch on unfenced book scope commits cleanly.
      setHandler(() => jsonResponse(idx, { headers: { 'X-Outpost-Latest-Seq': '93' } }));
      const okRes = await store.fetchIndex({
        scope: { kind: 'book', bookId: 'ab_1' },
        sort: 'last',
      });
      expect(okRes.cacheCommitted).toBe(true);
      expect(okRes.latestSeq).toBe('93');
      expect(
        await store.readIndex({ scope: { kind: 'book', bookId: 'ab_1' }, sort: 'last' }),
      ).toEqual(idx);
    });
  });

  describe('derived index, readPage cursors & strict anchor matching', () => {
    it('derives A-Z index with cache:<offset> cursors when absent and paginates via cache:<offset>, A-Z anchors, loadedItemCount, and requireExactAnchorMatch', async () => {
      const { store, setHandler } = await setup();

      const c1 = makeContactSummary({
        id: 'cnt_1',
        address_book_id: 'ab_1',
        display_name: 'Ada Lovelace',
        first_name: 'Ada',
        last_name: 'Lovelace',
      });
      const c2 = makeContactSummary({
        id: 'cnt_2',
        address_book_id: 'ab_1',
        display_name: 'Élodie Martin',
        first_name: 'Élodie',
        last_name: 'Martin',
      });
      const c3 = makeContactSummary({
        id: 'cnt_3',
        address_book_id: 'ab_2',
        display_name: 'Grace Hopper',
        first_name: 'Grace',
        last_name: 'Hopper',
      });
      const c4 = makeContactSummary({
        id: 'cnt_4',
        address_book_id: 'ab_1',
        display_name: '99 Solutions',
        first_name: '',
        last_name: '',
        organization: '99 Solutions',
      });

      setHandler(() =>
        jsonResponse({ items: [c1, c2, c3, c4], has_more: false, next_cursor: null }),
      );
      await store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });

      // Derived A-Z index (all scope, first sort) aligns offsets with readPage's actual SQLite ORDER BY
      // ('99 solutions' at 0, 'ada' at 1, 'grace' at 2, 'élodie' at 3) and uses encodeLocalCacheCursor.
      const derivedAllFirst = await store.readIndex({ scope: { kind: 'all' }, sort: 'first' });
      expect(derivedAllFirst).toEqual({
        total_count: 4,
        sections: [
          { letter: 'A', count: 1, offset: 1, start_cursor: 'cache:1' },
          { letter: 'E', count: 1, offset: 3, start_cursor: 'cache:3' },
          { letter: 'G', count: 1, offset: 2, start_cursor: 'cache:2' },
          { letter: '#', count: 1, offset: 0, start_cursor: 'cache:0' },
        ],
      });
      for (const section of derivedAllFirst.sections) {
        const landed = await store.readPage({
          scope: { kind: 'all' },
          sort: 'first',
          cursor: section.start_cursor,
          limit: 1,
        });
        expect(landed.items).toHaveLength(1);
        expect(getContactBucketLetter(landed.items[0]!, 'first')).toBe(section.letter);
      }

      // Derived A-Z index (book ab_1, last sort) respects scope and SQLite sort_last order
      // ('99 solutions' at 0, 'lovelace' at 1, 'martin' at 2).
      const derivedBookLast = await store.readIndex({
        scope: { kind: 'book', bookId: 'ab_1' },
        sort: 'last',
      });
      expect(derivedBookLast).toEqual({
        total_count: 3,
        sections: [
          { letter: 'L', count: 1, offset: 1, start_cursor: 'cache:1' },
          { letter: 'M', count: 1, offset: 2, start_cursor: 'cache:2' },
          { letter: '#', count: 1, offset: 0, start_cursor: 'cache:0' },
        ],
      });
      for (const section of derivedBookLast.sections) {
        const landed = await store.readPage({
          scope: { kind: 'book', bookId: 'ab_1' },
          sort: 'last',
          cursor: section.start_cursor,
          limit: 1,
        });
        expect(landed.items).toHaveLength(1);
        expect(getContactBucketLetter(landed.items[0]!, 'last')).toBe(section.letter);
      }

      // Page 1 & Page 2 via cache:<offset> cursor (last sort on all scope: 99 Solutions < Hopper < Lovelace < Martin).
      const page1 = await store.readPage({
        scope: { kind: 'all' },
        sort: 'last',
        limit: 2,
      });
      expect(page1.items.map((c) => c.id)).toEqual(['cnt_4', 'cnt_3']);
      expect(page1.has_more).toBe(true);
      expect(page1.next_cursor).toBe('cache:2');

      const page2 = await store.readPage({
        scope: { kind: 'all' },
        sort: 'last',
        cursor: page1.next_cursor,
        limit: 2,
      });
      expect(page2.items.map((c) => c.id)).toEqual(['cnt_1', 'cnt_2']);
      expect(page2.has_more).toBe(false);
      expect(page2.next_cursor).toBeNull();

      // Cache a server index with opaque server start_cursor values, then resolve A-Z section start_cursor.
      const serverIndex: ContactsIndex = {
        total_count: 4,
        sections: [
          { letter: 'A', count: 1, offset: 1, start_cursor: 'srv_cursor_a' },
          { letter: 'G', count: 1, offset: 2, start_cursor: 'srv_cursor_g' },
        ],
      };
      setHandler(() => jsonResponse(serverIndex));
      await store.fetchIndex({ scope: { kind: 'all' }, sort: 'first' });

      const jumped = await store.readPage({
        scope: { kind: 'all' },
        sort: 'first',
        cursor: 'srv_cursor_g',
        limit: 2,
      });
      // Offset 2 in sort_first order ('99 solutions', 'ada', 'grace', 'élodie'):
      expect(jumped.items.map((c) => c.id)).toEqual(['cnt_3', 'cnt_2']);

      // Unmatched server cursor + loadedItemCount falls back to loadedItemCount (offline scroll continuation).
      const continued = await store.readPage({
        scope: { kind: 'all' },
        sort: 'first',
        cursor: 'srv_unknown_scroll_cursor',
        loadedItemCount: 3,
        limit: 2,
      });
      expect(continued.items.map((c) => c.id)).toEqual(['cnt_2']);

      // Strict requireExactAnchorMatch: true with unmatched server cursor returns EMPTY (never offset 0!).
      const strictMiss = await store.readPage({
        scope: { kind: 'all' },
        sort: 'first',
        cursor: 'srv_unmatched_anchor',
        requireExactAnchorMatch: true,
        limit: 2,
      });
      expect(strictMiss).toEqual({ items: [], next_cursor: null, has_more: false });
    });

    it('readPage computes has_more and next_cursor from raw SQLite rows before skipping corrupt summary_json rows', async () => {
      const { env, store, setHandler } = await setup();
      const c1 = makeContactSummary({
        id: 'cnt_1',
        address_book_id: 'ab_1',
        display_name: 'Alice',
        first_name: 'Alice',
        last_name: 'Alpha',
      });
      const c2 = makeContactSummary({
        id: 'cnt_2',
        address_book_id: 'ab_1',
        display_name: 'Bob',
        first_name: 'Bob',
        last_name: 'Beta',
      });
      const c3 = makeContactSummary({
        id: 'cnt_3',
        address_book_id: 'ab_1',
        display_name: 'Cara',
        first_name: 'Cara',
        last_name: 'Gamma',
      });
      setHandler(() => jsonResponse({ items: [c1, c2, c3], has_more: false, next_cursor: null }));
      await store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });

      // Corrupt row 0's summary_json directly in SQLite.
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          "UPDATE contacts_cached_items SET summary_json = '{not-valid-json' WHERE contact_id = 'cnt_1'",
        );
      });

      const page1 = await store.readPage({ scope: { kind: 'all' }, sort: 'first', limit: 2 });
      expect(page1.items.map((c) => c.id)).toEqual(['cnt_2']);
      expect(page1.has_more).toBe(true);
      expect(page1.next_cursor).toBe('cache:2');

      const page2 = await store.readPage({
        scope: { kind: 'all' },
        sort: 'first',
        cursor: page1.next_cursor,
        limit: 2,
      });
      expect(page2.items.map((c) => c.id)).toEqual(['cnt_3']);
      expect(page2.has_more).toBe(false);
      expect(page2.next_cursor).toBeNull();
    });
  });

  describe('fetchPage atomic bulk + FTS5 hydration, detail/search preservation & fences', () => {
    it('strips cache: cursors before hitting Instance, returns raw items while filtering fenced contactId/addressBookId/groupId on write', async () => {
      const { stores, store, fgRequests, setHandler } = await setup();
      const c1 = makeContactSummary({ id: 'cnt_1', address_book_id: 'ab_1' });
      const cFenced = makeContactSummary({ id: 'cnt_fenced', address_book_id: 'ab_1' });
      const cFencedBook = makeContactSummary({
        id: 'cnt_in_dead_book',
        address_book_id: 'ab_dead',
      });

      const gate = createDeferred<void>();
      setHandler(async () => {
        await gate.promise;
        return jsonResponse(
          { items: [c1, cFenced, cFencedBook], has_more: true, next_cursor: 'srv_p2' },
          { headers: { 'X-Outpost-Latest-Seq': '200' } },
        );
      });

      const pending = store.fetchPage({
        scope: { kind: 'all' },
        sort: 'first',
        cursor: 'cache:50',
        limit: 25,
      });
      stores.markSyncTombstones([
        { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_fenced', op: 'delete' },
        {
          pillar: 'contacts',
          resource_type: 'address_book',
          resource_id: 'ab_dead',
          op: 'delete',
        },
      ]);
      gate.resolve();

      const res = await pending;
      // Synthetic `cache:50` cursor MUST be stripped before calling the Instance.
      expect(fgRequests).toEqual(['/api/v1/contacts?limit=25&sort=first']);
      // Caller still receives raw server items.
      expect(res.data.items.map((c) => c.id)).toEqual(['cnt_1', 'cnt_fenced', 'cnt_in_dead_book']);
      expect(res.data.next_cursor).toBe('srv_p2');
      expect(res.data.has_more).toBe(true);
      expect(res.latestSeq).toBe('200');
      expect(res.cacheCommitted).toBe(true);

      // Only unfenced cnt_1 persisted into both bulk & FTS5.
      expect((await store.readContact('cnt_1'))?.contactId).toBe('cnt_1');
      expect(await store.readContact('cnt_fenced')).toBeNull();
      expect(await store.readContact('cnt_in_dead_book')).toBeNull();

      // Group-scoped fetchPage skips write when scope.groupId is fenced.
      const grpGate = createDeferred<void>();
      setHandler(async () => {
        await grpGate.promise;
        return jsonResponse({
          items: [makeContactSummary({ id: 'cnt_grp_only', address_book_id: 'ab_1' })],
          has_more: false,
          next_cursor: null,
        });
      });
      const pendingGrp = store.fetchPage({
        scope: { kind: 'group', bookId: 'ab_1', groupId: 'grp_dead' },
        sort: 'first',
      });
      await store.removeGroup('grp_dead');
      grpGate.resolve();
      const grpRes = await pendingGrp;
      expect(grpRes.data.items.map((c) => c.id)).toEqual(['cnt_grp_only']);
      expect(grpRes.cacheCommitted).toBe(false);
      expect(grpRes.cacheWriteOutcome).toBe('skipped');
      expect(await store.readContact('cnt_grp_only')).toBeNull();
    });

    it('preserves detail_json and secondary emails/phones on unchanged (book, etag), invalidates on ETag change or book move, resets groups on book move, and merges groups on same-book group fetches', async () => {
      const { store, search, setHandler } = await setup();

      // 1. Hydrate full detail with secondary email & phone in ab_1.
      const detailV1 = makeContactDetail({
        id: 'cnt_1',
        address_book_id: 'ab_1',
        first_name: 'Ada',
        last_name: 'Lovelace',
        email: 'ada@work.example',
        phone: '+1 (415) 555-0192',
        etag: 'etag-v1',
        details: [
          { kind: 'EMAIL', line: 1, label: 'Work', value: 'ada@work.example' },
          { kind: 'EMAIL', line: 2, label: 'Home', value: 'ada.secondary@home.example' },
          { kind: 'TEL', line: 3, label: 'Mobile', value: '+1 (415) 555-0192' },
          { kind: 'TEL', line: 4, label: 'Office', value: '+44 20 7946 0958' },
        ],
      });
      setHandler(() => jsonResponse(detailV1, { headers: { ETag: 'etag-v1' } }));
      await store.fetchContactDetail({ contactId: 'cnt_1' });

      // Offline FTS5 search matches secondary email and country-stripped local phone digits!
      expect((await search.searchContacts('ada.secondary')).map((h) => h.contactId)).toEqual([
        'cnt_1',
      ]);
      expect((await search.searchContacts('4155550192')).map((h) => h.contactId)).toEqual([
        'cnt_1',
      ]);
      expect((await search.searchContacts('2079460958')).map((h) => h.contactId)).toEqual([
        'cnt_1',
      ]);

      // 2. Same-book group fetch (grp_a) with SAME etag -> preserves detail_json + secondary email/phone + adds grp_a.
      const summaryV1 = makeContactSummary({
        id: 'cnt_1',
        address_book_id: 'ab_1',
        first_name: 'Ada',
        last_name: 'Lovelace',
        email: 'ada@work.example',
        phone: '+1 (415) 555-0192',
        etag: 'etag-v1',
      });
      setHandler(() => jsonResponse({ items: [summaryV1], has_more: false, next_cursor: null }));
      await store.fetchPage({
        scope: { kind: 'group', bookId: 'ab_1', groupId: 'grp_a' },
        sort: 'first',
      });

      // Second same-book group fetch (grp_b) merges grp_b WITHOUT clobbering grp_a!
      await store.fetchPage({
        scope: { kind: 'group', bookId: 'ab_1', groupId: 'grp_b' },
        sort: 'first',
      });

      const afterSameVersion = await store.readContact('cnt_1');
      expect(afterSameVersion?.detail?.card.id).toBe('cnt_1');
      expect(afterSameVersion?.groupIds).toEqual(['grp_a', 'grp_b']);
      expect((await search.searchContacts('ada.secondary')).map((h) => h.contactId)).toEqual([
        'cnt_1',
      ]);
      const grpAHits = await search.searchContacts('Ada', { groupId: 'grp_a' });
      const grpBHits = await search.searchContacts('Ada', { groupId: 'grp_b' });
      expect(grpAHits.map((h) => h.contactId)).toEqual(['cnt_1']);
      expect(grpBHits.map((h) => h.contactId)).toEqual(['cnt_1']);

      // Group-scoped readPage sees cnt_1 in both grp_a and grp_b.
      expect(
        (
          await store.readPage({
            scope: { kind: 'group', bookId: 'ab_1', groupId: 'grp_a' },
            sort: 'first',
          })
        ).items.map((c) => c.id),
      ).toEqual(['cnt_1']);
      expect(
        (
          await store.readPage({
            scope: { kind: 'group', bookId: 'ab_1', groupId: 'grp_b' },
            sort: 'first',
          })
        ).items.map((c) => c.id),
      ).toEqual(['cnt_1']);

      // 3. ETag changes in SAME book -> invalidates detail_json, replaces search fields, keeps same-book groups!
      const summaryV2 = makeContactSummary({
        id: 'cnt_1',
        address_book_id: 'ab_1',
        first_name: 'Ada',
        last_name: 'Lovelace',
        email: 'ada.new@work.example',
        phone: '+1 (415) 555-0192',
        etag: 'etag-v2',
      });
      setHandler(() => jsonResponse({ items: [summaryV2], has_more: false, next_cursor: null }));
      await store.fetchPage({ scope: { kind: 'book', bookId: 'ab_1' }, sort: 'first' });

      const afterEtagChange = await store.readContact('cnt_1');
      expect(afterEtagChange?.detail).toBeNull();
      expect(afterEtagChange?.etag).toBe('etag-v2');
      expect(afterEtagChange?.groupIds).toEqual(['grp_a', 'grp_b']);
      expect(await search.searchContacts('ada.secondary')).toEqual([]);
      expect((await search.searchContacts('ada.new')).map((h) => h.contactId)).toEqual(['cnt_1']);

      // 4. Re-hydrate detail in ab_1, then move to ab_2 with SAME etag -> MUST invalidate detail_json, replace search fields, AND reset group_ids_json across both tables!
      const detailV2 = makeContactDetail({
        id: 'cnt_1',
        address_book_id: 'ab_1',
        email: 'ada.new@work.example',
        etag: 'etag-v2',
        details: [
          { kind: 'EMAIL', line: 1, label: 'Work', value: 'ada.new@work.example' },
          { kind: 'EMAIL', line: 2, label: 'Alt', value: 'stale.before.move@example.org' },
        ],
      });
      setHandler(() => jsonResponse(detailV2, { headers: { ETag: 'etag-v2' } }));
      await store.fetchContactDetail({ contactId: 'cnt_1' });
      expect((await store.readContact('cnt_1'))?.groupIds).toEqual(['grp_a', 'grp_b']);
      expect((await search.searchContacts('stale.before.move')).map((h) => h.contactId)).toEqual([
        'cnt_1',
      ]);

      const movedSummarySameEtag = makeContactSummary({
        id: 'cnt_1',
        address_book_id: 'ab_2',
        email: 'ada.moved@example.com',
        etag: 'etag-v2',
      });
      setHandler(() =>
        jsonResponse({ items: [movedSummarySameEtag], has_more: false, next_cursor: null }),
      );
      await store.fetchPage({ scope: { kind: 'book', bookId: 'ab_2' }, sort: 'first' });

      const afterMove = await store.readContact('cnt_1');
      expect(afterMove?.addressBookId).toBe('ab_2');
      expect(afterMove?.detail).toBeNull();
      expect(afterMove?.groupIds).toEqual([]);
      expect(await search.searchContacts('stale.before.move')).toEqual([]);
      expect(await search.searchContacts('Ada', { groupId: 'grp_a' })).toEqual([]);
      expect(
        (await search.searchContacts('ada.moved', { addressBookId: 'ab_2' })).map(
          (h) => h.contactId,
        ),
      ).toEqual(['cnt_1']);
    });
  });

  describe('fetchContactDetail & HTTP 404 atomic cascade, escaped LIKE & fences', () => {
    it('upserts full detail, resets group_ids_json on book change, and skips write if fenced', async () => {
      const { stores, store, search, setHandler } = await setup();

      // Seed cnt_1 in ab_1 with group grp_1.
      setHandler(() =>
        jsonResponse({
          items: [makeContactSummary({ id: 'cnt_1', address_book_id: 'ab_1' })],
          has_more: false,
          next_cursor: null,
        }),
      );
      await store.fetchPage({
        scope: { kind: 'group', bookId: 'ab_1', groupId: 'grp_1' },
        sort: 'first',
      });
      expect((await store.readContact('cnt_1'))?.groupIds).toEqual(['grp_1']);

      // Detail fetch returning ab_2 resets group_ids_json across both tables.
      const movedDetail = makeContactDetail({
        id: 'cnt_1',
        address_book_id: 'ab_2',
        etag: 'etag-moved',
        details: [
          { kind: 'EMAIL', line: 1, label: 'Work', value: 'moved.primary@example.com' },
          { kind: 'EMAIL', line: 2, label: 'Alt', value: 'moved.secondary@example.com' },
        ],
      });
      setHandler(() =>
        jsonResponse(movedDetail, {
          headers: { ETag: 'etag-hdr', 'X-Outpost-Latest-Seq': '301' },
        }),
      );
      const res = await store.fetchContactDetail({ contactId: 'cnt_1' });
      expect(res.data.etag).toBe('etag-hdr');
      expect(res.latestSeq).toBe('301');
      expect(res.cacheCommitted).toBe(true);

      const rec = await store.readContact('cnt_1');
      expect(rec?.addressBookId).toBe('ab_2');
      expect(rec?.etag).toBe('etag-hdr');
      expect(rec?.groupIds).toEqual([]);
      expect(rec?.detail?.card.details).toHaveLength(2);
      expect((await search.searchContacts('moved.secondary')).map((h) => h.contactId)).toEqual([
        'cnt_1',
      ]);
      expect(await search.searchContacts('moved.secondary', { groupId: 'grp_1' })).toEqual([]);

      // Fenced detail fetch skips write.
      const gate = createDeferred<void>();
      setHandler(async () => {
        await gate.promise;
        return jsonResponse(makeContactDetail({ id: 'cnt_fenced', address_book_id: 'ab_1' }), {
          headers: { ETag: 'etag-f' },
        });
      });
      const pending = store.fetchContactDetail({ contactId: 'cnt_fenced' });
      stores.markSyncTombstones([
        { pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_fenced', op: 'delete' },
      ]);
      gate.resolve();
      const fencedRes = await pending;
      expect(fencedRes.cacheCommitted).toBe(false);
      expect(fencedRes.cacheWriteOutcome).toBe('skipped');
      expect(await store.readContact('cnt_fenced')).toBeNull();
    });

    it('on HTTP 404 atomically cascades recent_opened_items before deleting bulk + FTS5 rows, drops affected index keys via escaped LIKE without touching abX1, and fences contactId before rethrowing 404', async () => {
      const { env, store, search, setHandler } = await setup();

      // Seed cnt_1 in ab_1 and cnt_2 in abX1 (to verify `_` escaping in SQL LIKE!).
      const c1 = makeContactSummary({
        id: 'cnt_1',
        address_book_id: 'ab_1',
        display_name: 'Alice One',
        first_name: 'Alice',
        last_name: 'One',
      });
      const c2 = makeContactSummary({
        id: 'cnt_2',
        address_book_id: 'abX1',
        display_name: 'Bob Two',
        first_name: 'Bob',
        last_name: 'Two',
      });
      setHandler(() => jsonResponse({ items: [c1, c2], has_more: false, next_cursor: null }));
      await store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });

      // Seed cached indexes for all, ab_1, ab_1 group, abX1, and ab_10.
      const dummyIndex: ContactsIndex = {
        total_count: 1,
        sections: [{ letter: 'A', count: 1, offset: 0, start_cursor: 'c0' }],
      };
      await env.cache.setValue(contactsCachedIndexKey('all', 'first', null), {
        data: dummyIndex,
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', null), {
        data: dummyIndex,
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'last', 'grp_1'), {
        data: dummyIndex,
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(contactsCachedIndexKey('abX1', 'first', null), {
        data: dummyIndex,
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(contactsCachedIndexKey('ab_10', 'first', null), {
        data: dummyIndex,
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      // Seed recent_opened_items for cnt_1 (contacts), cnt_2 (contacts), and a tasks item with same ID.
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, subtitle, opened_at)
           VALUES ('contacts:cnt_1', 'contacts', 'cnt_1', 'Alice One', '', '2026-12-01T00:00:00.000Z'),
                  ('contacts:cnt_2', 'contacts', 'cnt_2', 'Bob Two', '', '2026-12-01T00:00:00.000Z'),
                  ('tasks:cnt_1', 'tasks', 'cnt_1', 'Unrelated Task', '', '2026-12-01T00:00:00.000Z')`,
        );
      });

      // Start an in-flight stale fetchPage BEFORE the 404 arrives to verify fencing blocks resurrection.
      const stalePageGate = createDeferred<void>();
      setHandler(async (url) => {
        if (url.pathname === '/api/v1/contacts') {
          await stalePageGate.promise;
          return jsonResponse({ items: [c1], has_more: false, next_cursor: null });
        }
        if (url.pathname === '/api/v1/contacts/cnt_1') {
          return jsonResponse({ title: 'Not Found', status: 404 }, { status: 404 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const stalePagePromise = store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });

      // Trigger HTTP 404 on cnt_1.
      let caughtError: unknown;
      try {
        await store.fetchContactDetail({ contactId: 'cnt_1' });
      } catch (err) {
        caughtError = err;
      }
      expect(isAPIError(caughtError)).toBe(true);
      expect((caughtError as { status: number }).status).toBe(404);

      // Immediately after 404 rethrow: bulk, FTS5, recent_opened_items, and affected indexes are gone.
      expect(await store.readContact('cnt_1')).toBeNull();
      expect(await search.searchContacts('Alice')).toEqual([]);
      const remainingRecents = await env.cache.withDatabase((db) =>
        db.getAll<{ item_key: string }>(
          'SELECT item_key FROM recent_opened_items ORDER BY item_key ASC',
        ),
      );
      expect(remainingRecents.map((r) => r.item_key)).toEqual(['contacts:cnt_2', 'tasks:cnt_1']);

      // Escaped LIKE dropped `all` and `ab_1` indexes, while preserving `abX1` and `ab_10`!
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_1', 'last', 'grp_1'))).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('abX1', 'first', null)),
      ).not.toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_10', 'first', null)),
      ).not.toBeNull();

      // Release stale fetchPage -> tombstone fence prevents resurrecting cnt_1!
      stalePageGate.resolve();
      const staleRes = await stalePagePromise;
      expect(staleRes.cacheCommitted).toBe(false);
      expect(staleRes.cacheWriteOutcome).toBe('skipped');
      expect(await store.readContact('cnt_1')).toBeNull();
      expect(await search.searchContacts('Alice')).toEqual([]);
    });

    it('on HTTP 404 for an uncached contact (no local row), drops all cached index keys while preserving address books and groups', async () => {
      const { env, store, setHandler } = await setup();
      const book1 = makeBook({ id: 'ab_1' });
      const grp1 = makeGroup({ id: 'grp_1', name: 'Family', address_book_id: 'ab_1' });
      const dummyIndex: ContactsIndex = {
        total_count: 1,
        sections: [{ letter: 'A', count: 1, offset: 0, start_cursor: 'c0' }],
      };

      await env.cache.setValue(CONTACTS_CACHED_ADDRESS_BOOKS_KEY, {
        data: [book1],
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        data: { ab_1: [grp1] },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(contactsCachedIndexKey('all', 'first', null), {
        data: dummyIndex,
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', null), {
        data: dummyIndex,
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(contactsCachedIndexKey('ab_2', 'last', 'grp_2'), {
        data: dummyIndex,
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      setHandler(() => jsonResponse({ title: 'Not Found', status: 404 }, { status: 404 }));
      await expect(
        store.fetchContactDetail({ contactId: 'cnt_never_cached' }),
      ).rejects.toMatchObject({ status: 404 });

      // All cached index keys dropped because the uncached contact's book is unknown.
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_2', 'last', 'grp_2'))).toBeNull();
      // Non-index metadata keys stay intact.
      expect(await store.readAddressBooks()).toEqual([book1]);
      expect(await store.readGroups([book1])).toEqual({ ab_1: [grp1] });
    });
  });

  describe('rebuild-generation overtake, teardown drain, disk-full recovery & ADR-0036 isolation', () => {
    it('cancels pre-rebuild cache writes when cache.rebuild() overtakes an in-flight fetch and allows post-rebuild fetches to commit', async () => {
      const { env, store, setHandler } = await setup();
      const c1 = makeContactSummary({ id: 'cnt_pre', address_book_id: 'ab_1' });
      const c2 = makeContactSummary({ id: 'cnt_post', address_book_id: 'ab_1' });
      const gate = createDeferred<void>();

      setHandler(async () => {
        await gate.promise;
        return jsonResponse({ items: [c1], has_more: false, next_cursor: null });
      });

      const genBefore = store.captureGeneration();
      const pending = store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });

      // Rebuild cache.db while fetchPage is in flight.
      await env.cache.rebuild();
      expect(store.captureGeneration()).toBeGreaterThan(genBefore);
      gate.resolve();

      const preRebuildRes = await pending;
      expect(preRebuildRes.data.items.map((c) => c.id)).toEqual(['cnt_pre']);
      expect(preRebuildRes.cacheCommitted).toBe(false);
      expect(preRebuildRes.cacheWriteOutcome).toBe('skipped');
      expect(await store.readContact('cnt_pre')).toBeNull();

      // Fresh post-rebuild fetch commits cleanly.
      setHandler(() => jsonResponse({ items: [c2], has_more: false, next_cursor: null }));
      const postRebuildRes = await store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });
      expect(postRebuildRes.cacheCommitted).toBe(true);
      expect((await store.readContact('cnt_post'))?.contactId).toBe('cnt_post');
    });

    it('drains scheduled backgroundCacheWrite cleanly on session teardown before storage.close()', async () => {
      const { env, store, backgroundErrors, setHandler } = await setup();
      const c1 = makeContactSummary({ id: 'cnt_bg', address_book_id: 'ab_1' });
      const c2 = makeContactSummary({ id: 'cnt_bg_after', address_book_id: 'ab_1' });
      setHandler(() => jsonResponse({ items: [c1], has_more: false, next_cursor: null }));

      // Hold SQLite open with an active transaction so the queued backgroundCacheWrite
      // cannot finish before teardown begins and teardown must drain strictly before storage.close().
      const activeWriteEntered = createDeferred<void>();
      const releaseActiveWrite = createDeferred<void>();
      const activeWrite = env.cache.withTransaction(async () => {
        env.events.push('write:start');
        activeWriteEntered.resolve();
        await releaseActiveWrite.promise;
        env.events.push('write:done');
      });
      await activeWriteEntered.promise;

      const res = await store.fetchPage({
        scope: { kind: 'all' },
        sort: 'first',
        backgroundCacheWrite: true,
      });
      expect(res.cacheCommitted).toBe(false);
      expect(res.cacheWriteOutcome).toBe('scheduled');

      // Start session teardown: must NOT call storage.close() while active write is running.
      const teardownPromise = env.runSessionTeardown();
      await flushMicrotasks();
      expect(env.events).toEqual(['write:start', 'teardown:start']);

      // Release active write -> teardown drains and ONLY THEN closes storage.
      releaseActiveWrite.resolve();
      await activeWrite;
      await teardownPromise;
      expect(env.events).toEqual([
        'write:start',
        'teardown:start',
        'write:done',
        'teardown:done',
        'storage:close',
      ]);
      expect(backgroundErrors).toEqual([]);

      // Post-teardown fetches skip cache writes cleanly without errors.
      setHandler(() => jsonResponse({ items: [c2], has_more: false, next_cursor: null }));
      const postTeardown = await store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });
      expect(postTeardown.cacheCommitted).toBe(false);
      expect(postTeardown.cacheWriteOutcome).toBe('skipped');
      expect(backgroundErrors).toEqual([]);
    });

    it('recovers from transient SQLITE_FULL in stateless mode, latches/recovers cleanly with per-run DiskFullGuard, and contains non-disk-full SQLite errors', async () => {
      const { env, store, backgroundErrors, setHandler } = await setup();
      const c1 = makeContactSummary({ id: 'cnt_1', address_book_id: 'ab_1' });
      const c2 = makeContactSummary({ id: 'cnt_2', address_book_id: 'ab_1' });
      const c3 = makeContactSummary({ id: 'cnt_3', address_book_id: 'ab_1' });

      // 1. Stateless disk-full: notifies session onDiskFull, skips write, does NOT latch session.
      setHandler(() => jsonResponse({ items: [c1], has_more: false, next_cursor: null }));
      env.sqlite.failNextTransaction(makeDiskFullError());
      const failedStateless = await store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });
      expect(failedStateless.data.items.map((c) => c.id)).toEqual(['cnt_1']);
      expect(failedStateless.cacheCommitted).toBe(false);
      expect(failedStateless.cacheWriteOutcome).toBe('skipped');
      expect(env.diskFullErrors).toHaveLength(1);
      expect(await store.readContact('cnt_1')).toBeNull();

      // Next stateless fetch recovers immediately once space returns.
      const recovered = await store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });
      expect(recovered.cacheCommitted).toBe(true);
      expect((await store.readContact('cnt_1'))?.contactId).toBe('cnt_1');

      // 2. Per-run DiskFullGuard: trips on first SQLITE_FULL and skips subsequent writes on that guard.
      const perRunGuard = env.ctx.createDiskFullGuard();
      setHandler(() => jsonResponse({ items: [c2], has_more: false, next_cursor: null }));
      env.sqlite.failNextTransaction(makeDiskFullError());
      const tripped = await store.fetchPage({
        scope: { kind: 'all' },
        sort: 'first',
        diskFullGuard: perRunGuard,
      });
      expect(tripped.cacheCommitted).toBe(false);
      expect(perRunGuard.isDiskFull()).toBe(true);

      const txCountBeforeSkipped = env.sqlite.getTransactionCount();
      setHandler(() => jsonResponse({ items: [c3], has_more: false, next_cursor: null }));
      const skippedByGuard = await store.fetchPage({
        scope: { kind: 'all' },
        sort: 'first',
        diskFullGuard: perRunGuard,
      });
      expect(skippedByGuard.cacheCommitted).toBe(false);
      expect(skippedByGuard.cacheWriteOutcome).toBe('skipped');
      expect(env.sqlite.getTransactionCount()).toBe(txCountBeforeSkipped);
      expect(await store.readContact('cnt_3')).toBeNull();

      // Fresh guard commits cleanly once space returns.
      const freshGuard = env.ctx.createDiskFullGuard();
      const freshRes = await store.fetchPage({
        scope: { kind: 'all' },
        sort: 'first',
        diskFullGuard: freshGuard,
      });
      expect(freshRes.cacheCommitted).toBe(true);
      expect((await store.readContact('cnt_3'))?.contactId).toBe('cnt_3');

      // 3. Non-disk-full SQLite error (SQLITE_BUSY) is contained without rejecting live data.
      env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));
      const lockedRes = await store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });
      expect(lockedRes.data.items.map((c) => c.id)).toEqual(['cnt_3']);
      expect(lockedRes.cacheCommitted).toBe(false);
      expect(lockedRes.cacheWriteOutcome).toBe('failed');
      expect(backgroundErrors).toHaveLength(1);
    });

    it('isolates SQLite caches, 404 tombstone fences, rebuild generations, and teardown across two (Instance, User) sessions (ADR-0036)', async () => {
      const sessionA = await setup({
        instanceUrl: 'https://alpha.outpost.test',
        userId: 'user_alpha',
      });
      const sessionB = await setup({
        instanceUrl: 'https://beta.outpost.test',
        userId: 'user_beta',
      });

      const sharedContactA = makeContactSummary({
        id: 'cnt_shared',
        address_book_id: 'ab_1',
        display_name: 'Alpha Shared',
        first_name: 'Alpha',
        last_name: 'Shared',
      });
      const sharedContactB = makeContactSummary({
        id: 'cnt_shared',
        address_book_id: 'ab_1',
        display_name: 'Beta Shared',
        first_name: 'Beta',
        last_name: 'Shared',
      });

      // Seed both sessions with the same contact ID.
      sessionA.setHandler(() =>
        jsonResponse({ items: [sharedContactA], has_more: false, next_cursor: null }),
      );
      sessionB.setHandler(() =>
        jsonResponse({ items: [sharedContactB], has_more: false, next_cursor: null }),
      );
      await sessionA.store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });
      await sessionB.store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });

      // Start in-flight fetch on session B, then 404 `cnt_shared` on session A.
      const gateB = createDeferred<void>();
      sessionB.setHandler(async () => {
        await gateB.promise;
        return jsonResponse(
          makeContactDetail({
            id: 'cnt_shared',
            address_book_id: 'ab_1',
            display_name: 'Beta Updated',
            first_name: 'Beta',
            last_name: 'Updated',
          }),
          { headers: { ETag: 'etag-b2' } },
        );
      });
      const pendingDetailB = sessionB.store.fetchContactDetail({ contactId: 'cnt_shared' });

      sessionA.setHandler(() => jsonResponse({ title: 'Not Found', status: 404 }, { status: 404 }));
      await expect(
        sessionA.store.fetchContactDetail({ contactId: 'cnt_shared' }),
      ).rejects.toThrow();

      // Rebuild + tear down session A while session B is still active.
      await sessionA.env.cache.rebuild();
      await sessionA.env.runSessionTeardown();

      // Release session B -> unaffected by session A's 404 fence, rebuild, or teardown!
      gateB.resolve();
      const resB = await pendingDetailB;
      expect(resB.cacheCommitted).toBe(true);
      expect((await sessionB.store.readContact('cnt_shared'))?.displayName).toBe('Beta Updated');
      expect(await sessionA.store.readContact('cnt_shared')).toBeNull();
    });
  });
});
