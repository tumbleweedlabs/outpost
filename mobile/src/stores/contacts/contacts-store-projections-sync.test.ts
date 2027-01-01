/** @jest-environment node */
import { createOutpostClient } from '@outpost/api-client';

import type {
  AddressBook,
  ContactDetail,
  ContactsIndex,
  ContactSummary,
  GroupSummary,
} from '../../contacts';
import { CACHE_SCHEMA_VERSION, serializeCacheFtsWrite } from '../../storage/cache-db';
import { listRecentOpenedItems, recordRecentOpenedItem } from '../../storage/recent-activity';
import type { MobileAppStores } from '../../core/runtime/app-stores';
import {
  createDiskFullGuard,
  DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES,
  type FenceToken,
  type StoreSyncChange,
} from '../core/index';
import {
  createDeferred,
  createStoreCoreTestContext,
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

function makeIndex(totalCount: number, letter = 'A', startCursor = 'srv:A'): ContactsIndex {
  return {
    total_count: totalCount,
    sections:
      totalCount > 0 ? [{ letter, count: totalCount, offset: 0, start_cursor: startCursor }] : [],
  };
}

interface ProjectionsHarness {
  readonly env: StoreCoreTestContext;
  readonly stores: MobileAppStores;
  readonly store: ContactsReadThroughStore;
  readonly search: MobileAppStores['search'];
  readonly backgroundErrors: unknown[];
  setHandler(fn: (url: URL, init: RequestInit | undefined) => Promise<Response> | Response): void;
}

async function isContactFencedAt(
  store: ContactsReadThroughStore,
  contactId: string,
  fetchToken: FenceToken,
): Promise<boolean> {
  const res = await store.projectGroupMembership('__fence_probe_group__', [contactId], 'remove', {
    fetchToken,
  });
  return res.droppedFencedIds.includes(contactId);
}

async function isBookFencedAt(
  store: ContactsReadThroughStore,
  bookId: string,
  fetchToken: FenceToken,
): Promise<boolean> {
  const res = await store.projectGroupMembership(
    '__fence_probe_group__',
    ['__fence_probe_contact__'],
    'add',
    {
      addressBookId: bookId,
      fetchToken,
    },
  );
  return res.droppedByFence;
}

async function isGroupFencedAt(
  store: ContactsReadThroughStore,
  groupId: string,
  fetchToken: FenceToken,
): Promise<boolean> {
  const res = await store.projectGroupMembership(groupId, ['__fence_probe_contact__'], 'remove', {
    fetchToken,
  });
  return res.droppedByFence;
}

async function createHarness(): Promise<ProjectionsHarness> {
  const backgroundErrors: unknown[] = [];
  let handler: (url: URL, init: RequestInit | undefined) => Promise<Response> | Response = (
    url,
  ) => {
    throw new Error(`Unhandled test HTTP request: ${url.toString()}`);
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(new URL(rawUrl), init);
  };

  const env = await createStoreCoreTestContext({
    fetchImpl,
  });
  const apiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
    fetch: fetchImpl,
  });
  const backgroundApiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'bg-token' },
    fetch: fetchImpl,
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
    backgroundErrors,
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('ContactsReadThroughStore — local projections, index invalidation & sync reconciliation (#1727)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(): Promise<ProjectionsHarness> {
    const h = await createHarness();
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()!.cleanup();
    }
  });

  describe('Slice 1: upsertFromDetail & in-flight fetchIndex invalidation guard', () => {
    it('upserts full detail atomically into bulk + FTS5, resets group_ids_json on book change, invalidates affected index keys, and supersedes fence only after commit', async () => {
      const { env, store, search } = await setup();
      expect(CACHE_SCHEMA_VERSION).toBe(6);

      // Seed cached indexes for all, ab_1, abX1 (wildcard trap), ab_2, and group scope.
      await env.cache.setValue(contactsCachedIndexKey('all', 'first', null), makeIndex(99));
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', null), makeIndex(50));
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', 'grp_1'), makeIndex(10));
      await env.cache.setValue(contactsCachedIndexKey('abX1', 'first', null), makeIndex(77));
      await env.cache.setValue(contactsCachedIndexKey('ab_2', 'first', null), makeIndex(20));

      // Create contact in ab_1 with group membership.
      const c1 = makeContactDetail({
        id: 'c_1',
        address_book_id: 'ab_1',
        display_name: 'Grace Hopper',
        first_name: 'Grace',
        last_name: 'Hopper',
        etag: 'etag_v1',
      });
      const createRes = await store.upsertFromDetail(c1, 'etag_v1', {
        fetchToken: store.captureFenceToken(),
        expectedGeneration: store.captureGeneration(),
        groupIds: ['grp_1'],
      });
      expect(createRes.ok).toBe(true);
      expect(createRes.written).toBe(true);
      expect(createRes.droppedByFence).toBe(false);

      const read1 = await store.readContact('c_1');
      expect(read1?.addressBookId).toBe('ab_1');
      expect(read1?.groupIds).toEqual(['grp_1']);
      expect(read1?.detail?.etag).toBe('etag_v1');
      expect((await search.searchContacts('c_1.alt@example.org')).map((h) => h.contactId)).toEqual([
        'c_1',
      ]);

      // All + ab_1 (including group index under ab_1) were invalidated; abX1 and ab_2 stay intact!
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', 'grp_1'))).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('abX1', 'first', null)),
      ).not.toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_2', 'first', null)),
      ).not.toBeNull();

      // Edit contact moving it to ab_2 -> resets group_ids_json in BOTH bulk and FTS5, and drops ab_2 index too.
      const c1Moved = makeContactDetail({
        id: 'c_1',
        address_book_id: 'ab_2',
        display_name: 'Rear Admiral Grace Hopper',
        first_name: 'Grace',
        last_name: 'Hopper',
        etag: 'etag_v2',
      });
      const moveEdit = await store.upsertFromDetail(c1Moved, 'etag_v2', {
        fetchToken: store.captureFenceToken(),
        expectedGeneration: store.captureGeneration(),
      });
      expect(moveEdit.ok).toBe(true);
      expect(moveEdit.written).toBe(true);

      const read2 = await store.readContact('c_1');
      expect(read2?.addressBookId).toBe('ab_2');
      expect(read2?.groupIds).toEqual([]);
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_2', 'first', null))).toBeNull();
      const ftsHitsInOldGroup = await search.searchContacts('Grace', { groupId: 'grp_1' });
      expect(ftsHitsInOldGroup).toEqual([]);
      const ftsHitsInNewBook = await search.searchContacts('Grace', { addressBookId: 'ab_2' });
      expect(ftsHitsInNewBook.map((h) => h.contactId)).toEqual(['c_1']);
    });

    it('drops upsertFromDetail when remote delete syncs while interactive edit is in flight or rebuild generation is stale, and supports Undo restore with reassigned server ID', async () => {
      const { env, stores, store, search } = await setup();

      const original = makeContactDetail({
        id: 'c_race',
        address_book_id: 'ab_1',
        display_name: 'Race Target',
        etag: 'e1',
      });
      await store.upsertFromDetail(original, 'e1');

      // Interactive edit captures fetchToken and expectedGeneration BEFORE sending HTTP request.
      const editToken = store.captureFenceToken();
      const editGen = store.captureGeneration();

      // Remote delete arrives via sync while edit is in flight!
      const syncRes = await stores.reconcileSyncChanges([
        { pillar: 'contacts', resource_type: 'contact', resource_id: 'c_race', op: 'delete' },
      ]);
      expect(syncRes.ok).toBe(true);
      expect(await store.readContact('c_race')).toBeNull();

      // Edit finishes and attempts to project -> MUST be dropped by tombstone fence.
      const editedCard = makeContactDetail({
        id: 'c_race',
        address_book_id: 'ab_1',
        display_name: 'Resurrected Ghost',
        etag: 'e2',
      });
      const droppedEdit = await store.upsertFromDetail(editedCard, 'e2', {
        fetchToken: editToken,
        expectedGeneration: editGen,
      });
      expect(droppedEdit.ok).toBe(true);
      expect(droppedEdit.written).toBe(false);
      expect(droppedEdit.droppedByFence).toBe(true);
      expect(await store.readContact('c_race')).toBeNull();
      expect(await search.searchContacts('Resurrected')).toEqual([]);

      // Also drop when address_book_id is fenced after token capture.
      const bookEditToken = store.captureFenceToken();
      stores.markSyncTombstones([
        {
          pillar: 'contacts',
          resource_type: 'address_book',
          resource_id: 'ab_fenced',
          op: 'delete',
        },
      ]);
      const droppedBook = await store.upsertFromDetail(
        makeContactDetail({ id: 'c_in_fenced_book', address_book_id: 'ab_fenced' }),
        'e1',
        { fetchToken: bookEditToken, expectedGeneration: store.captureGeneration() },
      );
      expect(droppedBook.written).toBe(false);
      expect(droppedBook.droppedByFence).toBe(true);
      expect(await store.readContact('c_in_fenced_book')).toBeNull();

      // Stale rebuild generation drops commit cleanly.
      const staleGen = store.captureGeneration();
      await env.cache.rebuild();
      const staleRes = await store.upsertFromDetail(
        makeContactDetail({ id: 'c_stale_gen', address_book_id: 'ab_1' }),
        'e1',
        { fetchToken: store.captureFenceToken(), expectedGeneration: staleGen },
      );
      expect(staleRes.ok).toBe(false);
      expect(staleRes.skipped).toBe(true);
      expect(staleRes.stoppedReason).toBe('stale_generation');
      expect(await store.readContact('c_stale_gen')).toBeNull();

      // Undo restore after delete with server-reassigned Contact ID projects under the returned ID
      // while keeping the old deleted ID fenced and absent.
      const restoreToken = store.captureFenceToken();
      const restoredCard = makeContactDetail({
        id: 'c_restored_new_id',
        address_book_id: 'ab_1',
        display_name: 'Restored Contact',
        etag: 'e_restored',
      });
      const restoreRes = await store.upsertFromDetail(restoredCard, 'e_restored', {
        fetchToken: restoreToken,
        expectedGeneration: store.captureGeneration(),
      });
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.written).toBe(true);
      expect(restoreRes.contactId).toBe('c_restored_new_id');
      expect(await store.readContact('c_race')).toBeNull();
      expect((await store.readContact('c_restored_new_id'))?.displayName).toBe('Restored Contact');
      expect((await search.searchContacts('Restored Contact')).map((h) => h.contactId)).toEqual([
        'c_restored_new_id',
      ]);

      // Superseding an older fence on same-ID restore happens ONLY AFTER SQLite commit
      // (a failed transaction must leave the fence intact).
      const oldFenceEpoch = stores.markSyncTombstones([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_fail_supersede',
          op: 'delete',
        },
      ]).markEpoch;
      const postFenceToken = store.captureFenceToken();
      const busyErr = new Error('SQLITE_BUSY: database is locked');
      env.sqlite.failNextTransaction(busyErr);
      const failedRestore = await store.upsertFromDetail(
        makeContactDetail({ id: 'c_fail_supersede', address_book_id: 'ab_1' }),
        'e_fail',
        { fetchToken: postFenceToken, expectedGeneration: store.captureGeneration() },
      );
      expect(failedRestore.ok).toBe(false);
      // Fence must still be active for tokens <= oldFenceEpoch because tx did not commit!
      expect(await isContactFencedAt(store, 'c_fail_supersede', oldFenceEpoch)).toBe(true);

      // Once commit succeeds, the older fence is superseded.
      const okRestore = await store.upsertFromDetail(
        makeContactDetail({ id: 'c_fail_supersede', address_book_id: 'ab_1' }),
        'e_ok',
        { fetchToken: postFenceToken, expectedGeneration: store.captureGeneration() },
      );
      expect(okRestore.ok).toBe(true);
      expect(okRestore.written).toBe(true);
      expect(await isContactFencedAt(store, 'c_fail_supersede', oldFenceEpoch)).toBe(false);
    });

    it('drops late v2 upsertFromDetail when a newer v3 sync upsert or sync move landed while the edit was in flight, while allowing same-version SSE echo (Medium #2)', async () => {
      const { stores, store, search } = await setup();

      // Seed v1 contact in ab_1.
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_v_race',
          address_book_id: 'ab_1',
          display_name: 'Version One',
          etag: 'v1',
        }),
        'v1',
      );

      // Interactive v2 edit starts and captures fetchToken before HTTP call.
      const v2EditToken = store.captureFenceToken();
      const v2EditGen = store.captureGeneration();

      // While v2 edit is in flight, sync delivers v3 edit -> row.etag becomes 'v3', detail.etag stays 'v1'.
      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_v_race',
          parent_id: 'ab_1',
          op: 'upsert',
          etag: 'v3',
        },
      ]);
      const afterSync = await store.readContact('c_v_race');
      expect(afterSync?.etag).toBe('v3');
      expect(afterSync?.detail?.etag).toBe('v1');

      // Late v2 edit response arrives -> MUST be dropped so v3 row.etag is NOT regressed
      // and detail.etag !== row.etag continues triggering re-hydration!
      const staleV2 = await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_v_race',
          address_book_id: 'ab_1',
          display_name: 'Stale Version Two',
          etag: 'v2',
        }),
        'v2',
        { fetchToken: v2EditToken, expectedGeneration: v2EditGen },
      );
      expect(staleV2.ok).toBe(true);
      expect(staleV2.written).toBe(false);
      expect(staleV2.droppedAsStale).toBe(true);
      expect(staleV2.droppedByFence).toBe(false);

      const stillV3 = await store.readContact('c_v_race');
      expect(stillV3?.etag).toBe('v3');
      expect(stillV3?.detail?.etag).toBe('v1');
      expect(stillV3?.displayName).toBe('Version One');
      expect(await search.searchContacts('Stale Version Two')).toEqual([]);

      // Also drop a late pre-move edit in ab_1 when sync already moved the contact to ab_2.
      const moveRaceToken = store.captureFenceToken();
      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_v_race',
          parent_id: 'ab_2',
          op: 'upsert',
          etag: 'v4',
        },
      ]);
      const stalePreMove = await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_v_race',
          address_book_id: 'ab_1',
          display_name: 'Pre-Move Edit',
          etag: 'v4',
        }),
        'v4',
        { fetchToken: moveRaceToken, expectedGeneration: store.captureGeneration() },
      );
      expect(stalePreMove.written).toBe(false);
      expect(stalePreMove.droppedAsStale).toBe(true);
      expect((await store.readContact('c_v_race'))?.addressBookId).toBe('ab_2');

      // Same-version SSE echo of OUR OWN edit arriving before our HTTP response still commits cleanly!
      const ownEditToken = store.captureFenceToken();
      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_v_race',
          parent_id: 'ab_2',
          op: 'upsert',
          etag: 'v5',
        },
      ]);
      const ownEditCommit = await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_v_race',
          address_book_id: 'ab_2',
          display_name: 'Own Edit Version Five',
          etag: 'v5',
        }),
        'v5',
        { fetchToken: ownEditToken, expectedGeneration: store.captureGeneration() },
      );
      expect(ownEditCommit.ok).toBe(true);
      expect(ownEditCommit.written).toBe(true);
      expect(ownEditCommit.droppedAsStale).toBe(false);
      expect((await store.readContact('c_v_race'))?.detail?.etag).toBe('v5');
      expect((await store.readContact('c_v_race'))?.displayName).toBe('Own Edit Version Five');

      // Echo-first CREATE: SSE upsert for a brand-new contact arrives before HTTP POST returns ->
      // existingRow is null, but (addressBookId, etag) matches recorded echo -> MUST commit cleanly!
      const createToken = store.captureFenceToken();
      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_echo_create',
          parent_id: 'ab_1',
          op: 'upsert',
          etag: 'ec1',
        },
      ]);
      expect(await store.readContact('c_echo_create')).toBeNull();
      const createCommit = await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_echo_create',
          address_book_id: 'ab_1',
          display_name: 'Echo First Create',
          email: 'echo.create@example.com',
          etag: 'ec1',
        }),
        'ec1',
        { fetchToken: createToken, expectedGeneration: store.captureGeneration() },
      );
      expect(createCommit.ok).toBe(true);
      expect(createCommit.written).toBe(true);
      expect(createCommit.droppedAsStale).toBe(false);
      expect((await store.readContact('c_echo_create'))?.detail?.etag).toBe('ec1');
      expect(
        (await search.searchContacts('echo.create@example.com')).map((h) => h.contactId),
      ).toContain('c_echo_create');

      // Echo-first UNDO RESTORE: contact was deleted locally, restore captures token, SSE echo
      // arrives before HTTP restore returns -> MUST commit cleanly under the restored ID!
      await store.evictContacts(['c_echo_create']);
      expect(await store.readContact('c_echo_create')).toBeNull();
      const restoreEchoToken = store.captureFenceToken();
      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_echo_restored',
          parent_id: 'ab_1',
          op: 'upsert',
          etag: 'er1',
        },
      ]);
      const restoreEchoCommit = await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_echo_restored',
          address_book_id: 'ab_1',
          display_name: 'Echo First Restore',
          email: 'echo.restore@example.com',
          etag: 'er1',
        }),
        'er1',
        { fetchToken: restoreEchoToken, expectedGeneration: store.captureGeneration() },
      );
      expect(restoreEchoCommit.ok).toBe(true);
      expect(restoreEchoCommit.written).toBe(true);
      expect(restoreEchoCommit.droppedAsStale).toBe(false);
      expect((await store.readContact('c_echo_restored'))?.detail?.etag).toBe('er1');
      expect(
        (await search.searchContacts('echo.restore@example.com')).map((h) => h.contactId),
      ).toContain('c_echo_restored');

      // Echo-first STALE version rejection: brand-new contact gets echo v1 AND a newer remote edit v2
      // (or move to ab_2) before HTTP v1 response returns -> stale v1 MUST still be dropped!
      const staleCreateToken = store.captureFenceToken();
      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_echo_stale',
          parent_id: 'ab_1',
          op: 'upsert',
          etag: 's1',
        },
      ]);
      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_echo_stale',
          parent_id: 'ab_1',
          op: 'upsert',
          etag: 's2',
        },
      ]);
      const staleCreateDrop = await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_echo_stale',
          address_book_id: 'ab_1',
          display_name: 'Stale Echo Create',
          etag: 's1',
        }),
        's1',
        { fetchToken: staleCreateToken, expectedGeneration: store.captureGeneration() },
      );
      expect(staleCreateDrop.ok).toBe(true);
      expect(staleCreateDrop.written).toBe(false);
      expect(staleCreateDrop.droppedAsStale).toBe(true);
      expect(await store.readContact('c_echo_stale')).toBeNull();
    });

    it('drops stale in-flight fetchPage items after a sync contact move or newer-ETag sync edit without wiping detail_json, while allowing same-version fetchPage to commit cleanly', async () => {
      const { stores, store, search, setHandler } = await setup();

      // Seed contact in ab_1 with group membership and cached full detail (v1).
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_page_race',
          address_book_id: 'ab_1',
          display_name: 'Ada Original',
          etag: 'v1',
        }),
        'v1',
        { groupIds: ['grp_old'] },
      );

      // 1. Stale in-flight fetchPage started BEFORE a sync `contact` move (ab_1 -> ab_2, etag v2)
      //    must NOT revert address_book_id, etag, or group_ids_json and must NOT wipe detail_json.
      const moveHttpEntered = createDeferred<void>();
      const releaseMoveHttp = createDeferred<void>();
      const stalePreMoveSummary = makeContactSummary({
        id: 'c_page_race',
        address_book_id: 'ab_1',
        display_name: 'Ada Pre-Move Snapshot',
        etag: 'v1',
      });
      const freshCompanionSummary = makeContactSummary({
        id: 'c_page_companion',
        address_book_id: 'ab_1',
        display_name: 'Grace Companion',
        first_name: 'Grace',
        last_name: 'Companion',
        etag: 'comp_v1',
      });

      setHandler(async (url) => {
        if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
          moveHttpEntered.resolve();
          await releaseMoveHttp.promise;
          return jsonResponse({
            items: [stalePreMoveSummary, freshCompanionSummary],
            has_more: false,
            next_cursor: null,
          });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const pendingPreMovePage = store.fetchPage({
        scope: { kind: 'group', bookId: 'ab_1', groupId: 'grp_old' },
        sort: 'first',
      });
      await moveHttpEntered.promise;

      // While fetchPage is in flight, delta sync moves c_page_race to ab_2 (etag v2),
      // resetting group_ids_json = [] and keeping detail_json readable offline.
      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_page_race',
          parent_id: 'ab_2',
          op: 'upsert',
          etag: 'v2',
        },
      ]);

      releaseMoveHttp.resolve();
      const preMoveRes = await pendingPreMovePage;

      // Raw server items are still returned to the caller (matching fence-filter semantics).
      expect(preMoveRes.data.items.map((item) => item.id)).toEqual([
        'c_page_race',
        'c_page_companion',
      ]);
      expect(preMoveRes.cacheCommitted).toBe(true);

      // Fresh companion committed cleanly, while stale c_page_race was skipped!
      expect((await store.readContact('c_page_companion'))?.groupIds).toEqual(['grp_old']);
      const afterPreMovePage = await store.readContact('c_page_race');
      expect(afterPreMovePage?.addressBookId).toBe('ab_2');
      expect(afterPreMovePage?.etag).toBe('v2');
      expect(afterPreMovePage?.groupIds).toEqual([]);
      expect(afterPreMovePage?.detail).not.toBeNull();
      expect(afterPreMovePage?.detail?.card.address_book_id).toBe('ab_2');
      expect(afterPreMovePage?.detail?.etag).toBe('v1');
      expect(await search.searchContacts('Ada Pre-Move Snapshot')).toEqual([]);
      expect(
        (await search.searchContacts('Ada Original', { addressBookId: 'ab_2' })).map(
          (h) => h.contactId,
        ),
      ).toEqual(['c_page_race']);

      // 2. Stale in-flight fetchPage started BEFORE a same-book newer-ETag sync edit (v2 -> v3)
      //    must NOT revert etag or wipe offline-readable detail_json.
      const editHttpEntered = createDeferred<void>();
      const releaseEditHttp = createDeferred<void>();
      const stalePreEditSummary = makeContactSummary({
        id: 'c_page_race',
        address_book_id: 'ab_2',
        display_name: 'Ada Stale V2',
        etag: 'v2',
      });

      setHandler(async (url) => {
        if (url.pathname === '/api/v1/contacts') {
          editHttpEntered.resolve();
          await releaseEditHttp.promise;
          return jsonResponse({
            items: [stalePreEditSummary],
            has_more: false,
            next_cursor: null,
          });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const pendingPreEditPage = store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });
      await editHttpEntered.promise;

      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_page_race',
          parent_id: 'ab_2',
          op: 'upsert',
          etag: 'v3',
        },
      ]);

      releaseEditHttp.resolve();
      const preEditRes = await pendingPreEditPage;

      // Raw items returned, but all items were stale -> skipped persisting.
      expect(preEditRes.data.items.map((item) => item.id)).toEqual(['c_page_race']);
      expect(preEditRes.cacheCommitted).toBe(false);
      expect(preEditRes.cacheWriteOutcome).toBe('skipped');

      const afterPreEditPage = await store.readContact('c_page_race');
      expect(afterPreEditPage?.addressBookId).toBe('ab_2');
      expect(afterPreEditPage?.etag).toBe('v3');
      expect(afterPreEditPage?.detail).not.toBeNull();
      expect(afterPreEditPage?.detail?.etag).toBe('v1');
      expect(afterPreEditPage?.displayName).toBe('Ada Original');

      // 3. Same-version fetchPage whose (address_book_id, etag) matches the synced row (ab_2, v4)
      //    still commits cleanly even when sync echo landed while the fetch was in flight.
      const sameVersionHttpEntered = createDeferred<void>();
      const releaseSameVersionHttp = createDeferred<void>();
      const matchingV4Summary = makeContactSummary({
        id: 'c_page_race',
        address_book_id: 'ab_2',
        display_name: 'Ada Synced V4',
        etag: 'v4',
      });

      setHandler(async (url) => {
        if (url.pathname === '/api/v1/contacts') {
          sameVersionHttpEntered.resolve();
          await releaseSameVersionHttp.promise;
          return jsonResponse({
            items: [matchingV4Summary],
            has_more: false,
            next_cursor: null,
          });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const pendingSameVersionPage = store.fetchPage({ scope: { kind: 'all' }, sort: 'first' });
      await sameVersionHttpEntered.promise;

      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_page_race',
          parent_id: 'ab_2',
          op: 'upsert',
          etag: 'v4',
        },
      ]);

      releaseSameVersionHttp.resolve();
      const sameVersionRes = await pendingSameVersionPage;

      expect(sameVersionRes.cacheCommitted).toBe(true);
      expect(sameVersionRes.cacheWriteOutcome).toBe('committed');
      const afterSameVersion = await store.readContact('c_page_race');
      expect(afterSameVersion?.addressBookId).toBe('ab_2');
      expect(afterSameVersion?.etag).toBe('v4');
      expect(afterSameVersion?.displayName).toBe('Ada Synced V4');
      expect(afterSameVersion?.detail).not.toBeNull();
      expect(afterSameVersion?.detail?.etag).toBe('v1');
      expect(
        (await search.searchContacts('Ada Synced V4', { addressBookId: 'ab_2' })).map(
          (h) => h.contactId,
        ),
      ).toEqual(['c_page_race']);
    });

    it('guards in-flight fetchIndex against overwriting indexes invalidated while the HTTP request was in flight', async () => {
      const { env, stores, store, setHandler } = await setup();
      const gate = createDeferred<void>();

      // Seed a contact and an initial index.
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_idx_1',
          address_book_id: 'ab_1',
          first_name: 'Alice',
          last_name: 'Smith',
          display_name: 'Alice Smith',
        }),
        'e1',
      );
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_idx_2',
          address_book_id: 'ab_1',
          first_name: 'Bob',
          last_name: 'Jones',
          display_name: 'Bob Jones',
        }),
        'e2',
      );

      setHandler(async (url) => {
        if (url.pathname === '/api/v1/contacts/index') {
          await gate.promise;
          return jsonResponse(makeIndex(2, 'A', 'srv:stale'), {
            headers: { 'X-Outpost-Latest-Seq': '10' },
          });
        }
        if (url.pathname === '/api/v1/contacts/c_idx_2') {
          return jsonResponse({ error: 'not found' }, { status: 404 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Start fetchIndex before the 404 eviction happens.
      const pendingIndex = store.fetchIndex({ scope: { kind: 'all' }, sort: 'first' });

      // While fetchIndex is in flight, c_idx_2 returns HTTP 404 (evicting c_idx_2 & invalidating indexes).
      await expect(store.fetchContactDetail({ contactId: 'c_idx_2' })).rejects.toThrow();

      // Now stale fetchIndex resolves with total_count: 2.
      gate.resolve();
      const idxRes = await pendingIndex;
      expect(idxRes.data.total_count).toBe(2);
      expect(idxRes.cacheCommitted).toBe(false);
      expect(idxRes.cacheWriteOutcome).toBe('skipped');

      // cache_values MUST NOT contain the stale total_count=2 index; readIndex derives total_count=1 from SQLite!
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      const derived = await store.readIndex({ scope: { kind: 'all' }, sort: 'first' });
      expect(derived.total_count).toBe(1);

      // A subsequent fetchIndex started AFTER the invalidation commits cleanly.
      setHandler(async (url) => {
        if (url.pathname === '/api/v1/contacts/index') {
          return jsonResponse(makeIndex(1, 'A', 'srv:fresh'), {
            headers: { 'X-Outpost-Latest-Seq': '11' },
          });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });
      const freshRes = await store.fetchIndex({ scope: { kind: 'all' }, sort: 'first' });
      expect(freshRes.cacheCommitted).toBe(true);
      expect(
        (await store.readIndex({ scope: { kind: 'all' }, sort: 'first' })).sections[0]
          ?.start_cursor,
      ).toBe('srv:fresh');

      // Also verify an in-flight fetchIndex is skipped when sync reconciliation invalidates indexes mid-flight.
      const syncGate = createDeferred<void>();
      setHandler(async (url) => {
        if (url.pathname === '/api/v1/contacts/index') {
          await syncGate.promise;
          return jsonResponse(makeIndex(1, 'A', 'srv:stale-after-sync'));
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });
      const pendingBeforeSync = store.fetchIndex({ scope: { kind: 'all' }, sort: 'first' });
      await stores.reconcileSyncChanges([
        { pillar: 'contacts', resource_type: 'contact', resource_id: 'c_idx_1', op: 'delete' },
      ]);
      syncGate.resolve();
      const afterSyncIdx = await pendingBeforeSync;
      expect(afterSyncIdx.cacheCommitted).toBe(false);
      expect(afterSyncIdx.cacheWriteOutcome).toBe('skipped');
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect((await store.readIndex({ scope: { kind: 'all' }, sort: 'first' })).total_count).toBe(
        0,
      );
    });
  });

  describe('Slice 2: evictContacts, evictAddressBook (O(1) book fence), and removeGroup', () => {
    it('evictContacts fences IDs, cascades recent_opened_items before deleting bulk + FTS5, and drops affected index keys (with dropAll fallback when unknown)', async () => {
      const { env, store, search } = await setup();

      const c1 = makeContactDetail({
        id: 'c_ev_1',
        address_book_id: 'ab_1',
        display_name: 'Evict One',
      });
      const c2 = makeContactDetail({
        id: 'c_ev_2',
        address_book_id: 'ab_2',
        display_name: 'Keep Two',
      });
      await store.upsertFromDetail(c1, 'e1');
      await store.upsertFromDetail(c2, 'e2');

      // Seed recent_opened_items for both contacts plus a non-contact pillar item sharing the same ID.
      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_ev_1',
        title: 'Evict One',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_ev_2',
        title: 'Keep Two',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'c_ev_1',
        title: 'Task sharing ID',
      });

      // Seed cached indexes including wildcard traps abX1 and ab%1.
      await env.cache.setValue(contactsCachedIndexKey('all', 'first', null), makeIndex(2));
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', null), makeIndex(1));
      await env.cache.setValue(contactsCachedIndexKey('abX1', 'first', null), makeIndex(9));
      await env.cache.setValue(contactsCachedIndexKey('ab_2', 'first', null), makeIndex(1));

      const preEvictToken = store.captureFenceToken();
      const res = await store.evictContacts(['c_ev_1']);
      expect(res.ok).toBe(true);
      expect(res.deletedIds).toEqual(['c_ev_1']);
      expect(res.bulkDeleted).toBe(1);
      expect(res.ftsDeleted).toBe(1);
      expect(res.recentItemsRemoved).toBe(1);

      expect(await store.readContact('c_ev_1')).toBeNull();
      expect((await store.readContact('c_ev_2'))?.displayName).toBe('Keep Two');
      expect(await search.searchContacts('Evict One')).toEqual([]);
      expect((await search.searchContacts('Keep Two')).map((h) => h.contactId)).toEqual(['c_ev_2']);
      expect(await isContactFencedAt(store, 'c_ev_1', preEvictToken)).toBe(true);
      expect(await isContactFencedAt(store, 'c_ev_2', preEvictToken)).toBe(false);

      // Recents cascaded for c_ev_1 only, preserving c_ev_2 and the tasks item with same ID.
      const recents = await listRecentOpenedItems(env.cache);
      expect(recents.map((r) => `${r.pillar}:${r.itemId}`).sort()).toEqual([
        'contacts:c_ev_2',
        'tasks:c_ev_1',
      ]);

      // Affected indexes dropped, unrelated books preserved.
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', null))).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('abX1', 'first', null)),
      ).not.toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_2', 'first', null)),
      ).not.toBeNull();

      // Evicting `[cachedId, uncachedId]` drops ALL cached indexes because the uncached
      // ID has no local row to reveal its book (Low #4), returns ONLY actually-deleted IDs
      // in `deletedIds` (Low #6), and STILL fences every requested ID!
      await store.upsertFromDetail(
        makeContactDetail({ id: 'c_ev_3', address_book_id: 'ab_1', display_name: 'Evict Three' }),
        'e3',
      );
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', null), makeIndex(1));
      await env.cache.setValue(contactsCachedIndexKey('abX1', 'first', null), makeIndex(9));
      await env.cache.setValue(contactsCachedIndexKey('ab_2', 'first', null), makeIndex(1));

      const mixedEvictRes = await store.evictContacts(['c_ev_3', 'c_never_cached']);
      expect(mixedEvictRes.ok).toBe(true);
      expect(mixedEvictRes.deletedIds).toEqual(['c_ev_3']);
      expect(mixedEvictRes.bulkDeleted).toBe(1);
      expect(mixedEvictRes.ftsDeleted).toBe(1);
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('abX1', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_2', 'first', null))).toBeNull();
      expect(await isContactFencedAt(store, 'c_ev_3', preEvictToken)).toBe(true);
      expect(await isContactFencedAt(store, 'c_never_cached', preEvictToken)).toBe(true);

      // Evicting only uncached IDs returns deletedIds: [] while fencing them.
      const onlyUncachedRes = await store.evictContacts(['c_never_cached_2']);
      expect(onlyUncachedRes.ok).toBe(true);
      expect(onlyUncachedRes.deletedIds).toEqual([]);
      expect(await isContactFencedAt(store, 'c_never_cached_2', preEvictToken)).toBe(true);
    });

    it('evictAddressBook fences ONLY bookId (O(1), immune to 2,048-entry fence overflow), cascades bulk UNION FTS5 recents before delete, prunes books/groups, and uses escaped LIKE', async () => {
      const { env, store, search } = await setup();

      const targetBookId = 'ab_100%_raw';
      const wildcardTrapBookId = 'abX100ZZZ_raw';
      const keepBookId = 'ab_keep';

      // Seed cached books and groups (including legacy shapes to confirm envelope tolerance).
      await env.cache.setValue(CONTACTS_CACHED_ADDRESS_BOOKS_KEY, {
        books: [
          makeBook({ id: targetBookId, name: 'Target Book' }),
          makeBook({ id: wildcardTrapBookId, name: 'Wildcard Trap' }),
          makeBook({ id: keepBookId, name: 'Keep Book' }),
        ],
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        groupsByBook: {
          [targetBookId]: [makeGroup({ id: 'grp_t1', name: 'T1', address_book_id: targetBookId })],
          [wildcardTrapBookId]: [
            makeGroup({ id: 'grp_w1', name: 'W1', address_book_id: wildcardTrapBookId }),
          ],
          [keepBookId]: [makeGroup({ id: 'grp_k1', name: 'K1', address_book_id: keepBookId })],
        },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      // Seed indexes with `_` and `%` wildcard trap book IDs.
      await env.cache.setValue(contactsCachedIndexKey('all', 'first', null), makeIndex(3000));
      await env.cache.setValue(
        contactsCachedIndexKey(targetBookId, 'first', null),
        makeIndex(2100),
      );
      await env.cache.setValue(
        contactsCachedIndexKey(targetBookId, 'last', 'grp_t1'),
        makeIndex(50),
      );
      await env.cache.setValue(
        contactsCachedIndexKey(wildcardTrapBookId, 'first', null),
        makeIndex(5),
      );
      await env.cache.setValue(contactsCachedIndexKey(keepBookId, 'first', null), makeIndex(1));

      // Seed >2,048 contacts in targetBookId (bulk + search-only + bulk-only) to prove O(1) fence immunity!
      const totalInBook = DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES + 52;
      await env.cache.withTransaction(async (tx) => {
        for (let i = 0; i < totalInBook; i += 1) {
          const cid = `c_big_${i}`;
          const summary = makeContactSummary({
            id: cid,
            address_book_id: targetBookId,
            display_name: `Big Contact ${i}`,
          });
          await tx.run(
            `INSERT INTO contacts_cached_items
              (contact_id, address_book_id, display_name, first_name, last_name, sort_first, sort_last, group_ids_json, summary_json, detail_json, etag, cached_at)
             VALUES (?, ?, ?, 'Big', ?, ?, ?, '[]', ?, NULL, 'e1', '2026-12-01T00:00:00.000Z')`,
            [
              cid,
              targetBookId,
              summary.display_name ?? '',
              `${i}`,
              `big\u0000${i}`,
              `${i}\u0000big`,
              JSON.stringify(summary),
            ],
          );
        }
        // Add a bulk-only contact and a search-only contact in targetBookId to verify bulk UNION FTS5 recents cascade.
        await tx.run(
          `INSERT INTO contacts_search_items
            (contact_id, address_book_id, group_ids_json, display_name, first_name, last_name, organization, emails_json, emails_text, phones_json, phones_text, etag, indexed_at)
           VALUES ('c_search_only_in_book', ?, '[]', 'SearchOnly Person', 'SearchOnly', 'Person', '', '[]', '', '[]', '', 'e1', '2026-12-01T00:00:00.000Z')`,
          [targetBookId],
        );
      });

      // Seed one contact in keepBookId.
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_keep_other_book',
          address_book_id: keepBookId,
          display_name: 'Survivor',
        }),
        'e_keep',
      );
      await env.cache.setValue(contactsCachedIndexKey(keepBookId, 'first', null), makeIndex(1));

      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_big_0',
        title: 'Bulk-only recent',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_search_only_in_book',
        title: 'Search-only recent',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_keep_other_book',
        title: 'Survivor recent',
      });

      // Capture an unrelated fetch token BEFORE deleting the 2,100-contact book.
      // If child contact IDs had been fenced, the 2,048-entry cap would overflow
      // and push evictedFloorEpoch past unrelatedToken, falsely fencing c_keep_other_book!
      const unrelatedToken = store.captureFenceToken();

      const res = await store.evictAddressBook(targetBookId);
      expect(res.ok).toBe(true);
      expect(res.bulkDeleted).toBe(totalInBook);
      expect(res.ftsDeleted).toBe(1);
      expect(res.recentItemsRemoved).toBe(2);

      // O(1) fence check: targetBookId fenced, child contact IDs NOT individually fenced,
      // and unrelatedToken for another book is NOT falsely fenced by 2,048-entry overflow!
      expect(await isBookFencedAt(store, targetBookId, unrelatedToken)).toBe(true);
      expect(await isContactFencedAt(store, 'c_big_0', unrelatedToken)).toBe(false);
      expect(await isContactFencedAt(store, 'c_keep_other_book', unrelatedToken)).toBe(false);
      expect(await isBookFencedAt(store, keepBookId, unrelatedToken)).toBe(false);

      // Bulk + FTS5 + recents cleaned cleanly.
      expect(await store.readContact('c_big_0')).toBeNull();
      expect(await search.searchContacts('SearchOnly')).toEqual([]);
      expect((await store.readContact('c_keep_other_book'))?.displayName).toBe('Survivor');
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId)).toEqual([
        'c_keep_other_book',
      ]);

      // Cached books and groups pruned cleanly while preserving wildcardTrapBookId and keepBookId.
      expect((await store.readAddressBooks()).map((b) => b.id)).toEqual([
        wildcardTrapBookId,
        keepBookId,
      ]);
      const remainingGroups = await store.readGroups();
      expect(remainingGroups[targetBookId]).toBeUndefined();
      expect(remainingGroups[wildcardTrapBookId]?.map((g) => g.id)).toEqual(['grp_w1']);
      expect(remainingGroups[keepBookId]?.map((g) => g.id)).toEqual(['grp_k1']);

      // Escaped-LIKE index cleanup dropped `all:*` and `targetBookId:*` ONLY (preserved wildcardTrapBookId and keepBookId!).
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey(targetBookId, 'first', null)),
      ).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey(targetBookId, 'last', 'grp_t1')),
      ).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey(wildcardTrapBookId, 'first', null)),
      ).not.toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey(keepBookId, 'first', null)),
      ).not.toBeNull();
    });

    it('removeGroup fences groupId, strips it from bulk + FTS5 group_ids_json, prunes cached groups, and drops only exact group index keys via escaped LIKE', async () => {
      const { env, store, search } = await setup();

      const targetGroup = 'grp_vip_1%';
      const wildcardTrapGroup = 'grpXvipX1ZZZ';
      const keepGroup = 'grp_keep';

      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        data: {
          ab_1: [
            makeGroup({ id: targetGroup, name: 'VIP', address_book_id: 'ab_1' }),
            makeGroup({ id: wildcardTrapGroup, name: 'Trap', address_book_id: 'ab_1' }),
            makeGroup({ id: keepGroup, name: 'Keep', address_book_id: 'ab_1' }),
          ],
        },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      await store.upsertFromDetail(
        makeContactDetail({ id: 'c_g1', address_book_id: 'ab_1', display_name: 'Member One' }),
        'e1',
        { groupIds: [targetGroup, keepGroup] },
      );
      await store.upsertFromDetail(
        makeContactDetail({ id: 'c_g2', address_book_id: 'ab_1', display_name: 'Trap Member' }),
        'e2',
        { groupIds: [wildcardTrapGroup] },
      );

      // Seed book index, target group indexes (first & last), trap group index, and keep group index.
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', null), makeIndex(2));
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', targetGroup), makeIndex(1));
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'last', targetGroup), makeIndex(1));
      await env.cache.setValue(
        contactsCachedIndexKey('ab_1', 'first', wildcardTrapGroup),
        makeIndex(1),
      );
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', keepGroup), makeIndex(1));

      const preToken = store.captureFenceToken();
      const res = await store.removeGroup(targetGroup);
      expect(res.ok).toBe(true);
      expect(res.bulkUpdated).toBe(1);
      expect(res.ftsUpdated).toBe(1);

      expect(await isGroupFencedAt(store, targetGroup, preToken)).toBe(true);
      expect((await store.readContact('c_g1'))?.groupIds).toEqual([keepGroup]);
      expect((await store.readContact('c_g2'))?.groupIds).toEqual([wildcardTrapGroup]);

      // FTS5 search reflects stripped membership immediately.
      expect(await search.searchContacts('Member', { groupId: targetGroup })).toEqual([]);
      expect(
        (await search.searchContacts('Member', { groupId: keepGroup })).map((h) => h.contactId),
      ).toEqual(['c_g1']);

      // Cached groups pruned cleanly.
      const cachedGroups = await store.readGroups();
      expect(cachedGroups.ab_1?.map((g) => g.id)).toEqual([wildcardTrapGroup, keepGroup]);

      // Only exact targetGroup index keys dropped; book index, wildcard trap group index, and keepGroup index preserved!
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', targetGroup)),
      ).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_1', 'last', targetGroup)),
      ).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', null)),
      ).not.toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', wildcardTrapGroup)),
      ).not.toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', keepGroup)),
      ).not.toBeNull();
    });
  });

  describe('Slice 3: projectContactMove, projectGroupMembership, setGroupMembers & reconcileObservedContacts', () => {
    it('projectContactMove updates address_book_id (plus summary_json & detail_json), resets group_ids_json across bulk + FTS5, drops affected indexes, and respects fences/generation', async () => {
      const { env, stores, store, search } = await setup();

      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_m1',
          address_book_id: 'ab_src',
          display_name: 'Mover One',
          etag: 'e1',
        }),
        'e1',
        { groupIds: ['grp_old'] },
      );
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_m2',
          address_book_id: 'ab_src',
          display_name: 'Mover Two',
          etag: 'e2',
        }),
        'e2',
        { groupIds: ['grp_old'] },
      );

      await env.cache.setValue(contactsCachedIndexKey('all', 'first', null), makeIndex(2));
      await env.cache.setValue(contactsCachedIndexKey('ab_src', 'first', null), makeIndex(2));
      await env.cache.setValue(contactsCachedIndexKey('ab_dst', 'first', null), makeIndex(0));
      await env.cache.setValue(contactsCachedIndexKey('ab_other', 'first', null), makeIndex(5));

      const moveToken = store.captureFenceToken();
      const moveGen = store.captureGeneration();

      // Fence c_m2 while move is in flight -> c_m2 must be skipped while c_m1 moves cleanly!
      stores.markSyncTombstones([
        { pillar: 'contacts', resource_type: 'contact', resource_id: 'c_m2', op: 'delete' },
      ]);

      const res = await store.projectContactMove(['c_m1', 'c_m2'], 'ab_dst', {
        fetchToken: moveToken,
        expectedGeneration: moveGen,
      });
      expect(res.ok).toBe(true);
      expect(res.movedIds).toEqual(['c_m1']);
      expect(res.droppedFencedIds).toEqual(['c_m2']);
      expect(res.bulkUpdated).toBe(1);
      expect(res.ftsUpdated).toBe(1);

      const moved = await store.readContact('c_m1');
      expect(moved?.addressBookId).toBe('ab_dst');
      expect(moved?.summary.address_book_id).toBe('ab_dst');
      expect(moved?.detail?.card.address_book_id).toBe('ab_dst');
      expect(moved?.groupIds).toEqual([]);

      // FTS5 reflects new book and cleared group_ids_json.
      expect(await search.searchContacts('Mover One', { addressBookId: 'ab_src' })).toEqual([]);
      expect(await search.searchContacts('Mover One', { groupId: 'grp_old' })).toEqual([]);
      expect(
        (await search.searchContacts('Mover One', { addressBookId: 'ab_dst' })).map(
          (h) => h.contactId,
        ),
      ).toEqual(['c_m1']);

      // Fenced c_m2 was left untouched.
      const untouched = await store.readContact('c_m2');
      expect(untouched?.addressBookId).toBe('ab_src');
      expect(untouched?.groupIds).toEqual(['grp_old']);

      // Affected indexes dropped, unrelated book index preserved.
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_src', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_dst', 'first', null))).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_other', 'first', null)),
      ).not.toBeNull();

      // Fenced destination book drops the entire move cleanly.
      const dstToken = store.captureFenceToken();
      stores.markSyncTombstones([
        {
          pillar: 'contacts',
          resource_type: 'address_book',
          resource_id: 'ab_deleted_dst',
          op: 'delete',
        },
      ]);
      const blockedDst = await store.projectContactMove(['c_m1'], 'ab_deleted_dst', {
        fetchToken: dstToken,
        expectedGeneration: store.captureGeneration(),
      });
      expect(blockedDst.ok).toBe(true);
      expect(blockedDst.movedIds).toEqual([]);
      expect(blockedDst.droppedFencedIds).toEqual(['c_m1']);
      expect((await store.readContact('c_m1'))?.addressBookId).toBe('ab_dst');
    });

    it('projectGroupMembership adds and removes groupId atomically across bulk + FTS5, drops group indexes, and respects fences', async () => {
      const { env, store, search } = await setup();

      await store.upsertFromDetail(
        makeContactDetail({ id: 'c_gm1', address_book_id: 'ab_1', display_name: 'Group Alpha' }),
        'e1',
        { groupIds: ['grp_existing'] },
      );
      await store.upsertFromDetail(
        makeContactDetail({ id: 'c_gm2', address_book_id: 'ab_1', display_name: 'Group Beta' }),
        'e2',
      );

      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', null), makeIndex(2));
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', 'grp_team'), makeIndex(0));
      await env.cache.setValue(
        contactsCachedIndexKey('ab_1', 'first', 'grp_existing'),
        makeIndex(1),
      );

      const addToken = store.captureFenceToken();
      const addRes = await store.projectGroupMembership('grp_team', ['c_gm1', 'c_gm2'], 'add', {
        fetchToken: addToken,
        expectedGeneration: store.captureGeneration(),
      });
      expect(addRes.ok).toBe(true);
      expect(addRes.bulkUpdated).toBe(2);
      expect(addRes.ftsUpdated).toBe(2);

      expect((await store.readContact('c_gm1'))?.groupIds).toEqual(['grp_existing', 'grp_team']);
      expect((await store.readContact('c_gm2'))?.groupIds).toEqual(['grp_team']);
      expect(
        (await search.searchContacts('Group', { groupId: 'grp_team' }))
          .map((h) => h.contactId)
          .sort(),
      ).toEqual(['c_gm1', 'c_gm2']);

      // Only grp_team index dropped; book index and grp_existing index preserved!
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', 'grp_team')),
      ).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', null)),
      ).not.toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', 'grp_existing')),
      ).not.toBeNull();

      // Remove c_gm1 from grp_team while c_gm2 stays.
      const remRes = await store.projectGroupMembership('grp_team', ['c_gm1'], 'remove', {
        fetchToken: store.captureFenceToken(),
        expectedGeneration: store.captureGeneration(),
      });
      expect(remRes.ok).toBe(true);
      expect((await store.readContact('c_gm1'))?.groupIds).toEqual(['grp_existing']);
      expect((await store.readContact('c_gm2'))?.groupIds).toEqual(['grp_team']);
      expect(
        (await search.searchContacts('Group', { groupId: 'grp_team' })).map((h) => h.contactId),
      ).toEqual(['c_gm2']);

      // Fenced groupId drops membership projection cleanly.
      const fencedGrpToken = store.captureFenceToken();
      await store.removeGroup('grp_team');
      const blocked = await store.projectGroupMembership('grp_team', ['c_gm1'], 'add', {
        fetchToken: fencedGrpToken,
        expectedGeneration: store.captureGeneration(),
      });
      expect(blocked.droppedByFence).toBe(true);
      expect(blocked.bulkUpdated).toBe(0);
      expect((await store.readContact('c_gm1'))?.groupIds).toEqual(['grp_existing']);
    });

    it('setGroupMembers reconciles membership across BOTH bulk and FTS5 while respecting book/group fences and generation', async () => {
      const { env, stores, store, search } = await setup();

      await store.upsertFromDetail(
        makeContactDetail({ id: 'c_sg1', address_book_id: 'ab_1', display_name: 'SyncGrp One' }),
        'e1',
        { groupIds: ['grp_sync', 'grp_keep'] },
      );
      await store.upsertFromDetail(
        makeContactDetail({ id: 'c_sg2', address_book_id: 'ab_1', display_name: 'SyncGrp Two' }),
        'e2',
      );
      // Also seed a search-only row in ab_1 to confirm FTS5 is reconciled even when bulk row is absent.
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO contacts_search_items
            (contact_id, address_book_id, group_ids_json, display_name, first_name, last_name, organization, emails_json, emails_text, phones_json, phones_text, etag, indexed_at)
           VALUES ('c_sg_search_only', 'ab_1', '[]', 'SyncGrp SearchOnly', 'SyncGrp', 'SearchOnly', '', '[]', '', '[]', '', 'e3', '2026-12-01T00:00:00.000Z')`,
        );
      });

      const res = await store.setGroupMembers('grp_sync', ['c_sg2', 'c_sg_search_only'], {
        addressBookId: 'ab_1',
        fetchToken: store.captureFenceToken(),
        expectedGeneration: store.captureGeneration(),
      });
      expect(res.ok).toBe(true);
      expect(res.bulkUpdated).toBe(2); // removed from c_sg1, added to c_sg2
      expect(res.ftsUpdated).toBe(3); // removed from c_sg1, added to c_sg2 & c_sg_search_only

      expect((await store.readContact('c_sg1'))?.groupIds).toEqual(['grp_keep']);
      expect((await store.readContact('c_sg2'))?.groupIds).toEqual(['grp_sync']);
      expect(
        (await search.searchContacts('SyncGrp', { groupId: 'grp_sync' }))
          .map((h) => h.contactId)
          .sort(),
      ).toEqual(['c_sg2', 'c_sg_search_only']);

      // Fenced group or fenced addressBookId skips cleanly.
      const tBeforeFence = store.captureFenceToken();
      stores.markSyncTombstones([
        { pillar: 'contacts', resource_type: 'address_book', resource_id: 'ab_1', op: 'delete' },
      ]);
      const skippedBook = await store.setGroupMembers('grp_sync', ['c_sg1'], {
        addressBookId: 'ab_1',
        fetchToken: tBeforeFence,
      });
      expect(skippedBook.droppedByFence).toBe(true);
      expect((await store.readContact('c_sg1'))?.groupIds).toEqual(['grp_keep']);
    });

    it('never attaches a group from an old Address Book after a Contact moves in projectGroupMembership or setGroupMembers (Low #5)', async () => {
      const { env, store, search } = await setup();

      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        data: {
          ab_old: [makeGroup({ id: 'grp_old_book', name: 'Old Group', address_book_id: 'ab_old' })],
          ab_new: [makeGroup({ id: 'grp_new_book', name: 'New Group', address_book_id: 'ab_new' })],
        },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_moved_away',
          address_book_id: 'ab_new',
          display_name: 'Moved Away',
        }),
        'e1',
      );
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_stayed',
          address_book_id: 'ab_old',
          display_name: 'Stayed Old',
        }),
        'e2',
      );

      // Late interactive add of grp_old_book onto c_moved_away (which is now in ab_new) MUST be skipped!
      const lateAdd = await store.projectGroupMembership(
        'grp_old_book',
        ['c_moved_away', 'c_stayed'],
        'add',
      );
      expect(lateAdd.ok).toBe(true);
      expect((await store.readContact('c_moved_away'))?.groupIds).toEqual([]);
      expect((await store.readContact('c_stayed'))?.groupIds).toEqual(['grp_old_book']);
      expect(
        (await search.searchContacts('Moved Away', { groupId: 'grp_old_book' })).map(
          (h) => h.contactId,
        ),
      ).toEqual([]);

      // Even if a stale row in ab_new somehow retained grp_old_book, setGroupMembers strips it
      // and refuses to attach grp_old_book to c_moved_away!
      await env.cache.withTransaction(async (tx) => {
        await tx.run('UPDATE contacts_cached_items SET group_ids_json = ? WHERE contact_id = ?', [
          JSON.stringify(['grp_old_book', 'grp_new_book']),
          'c_moved_away',
        ]);
        await tx.run('UPDATE contacts_search_items SET group_ids_json = ? WHERE contact_id = ?', [
          JSON.stringify(['grp_old_book', 'grp_new_book']),
          'c_moved_away',
        ]);
      });

      const setRes = await store.setGroupMembers('grp_old_book', ['c_moved_away', 'c_stayed'], {
        addressBookId: 'ab_old',
      });
      expect(setRes.ok).toBe(true);
      expect((await store.readContact('c_moved_away'))?.groupIds).toEqual(['grp_new_book']);
      expect((await store.readContact('c_stayed'))?.groupIds).toEqual(['grp_old_book']);
      expect(
        (await search.searchContacts('Moved Away', { groupId: 'grp_old_book' })).map(
          (h) => h.contactId,
        ),
      ).toEqual([]);
      expect(
        (await search.searchContacts('Moved Away', { groupId: 'grp_new_book' })).map(
          (h) => h.contactId,
        ),
      ).toEqual(['c_moved_away']);
    });

    it('reconcileObservedContacts sweeps bulk (cached_at <= cutoff) UNION search-only (indexed_at <= cutoff), cascades recents before delete, preserves newer rows, and drops affected indexes only when rows deleted', async () => {
      const { env, store, search } = await setup();
      const cutoff = '2026-12-10T10:00:00.000Z';
      const beforeCutoff = '2026-12-10T09:00:00.000Z';
      const afterCutoff = '2026-12-10T11:00:00.000Z';

      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_obs_keep',
          address_book_id: 'ab_1',
          display_name: 'Observed Keep',
        }),
        'e1',
        { now: beforeCutoff },
      );
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_stale_bulk',
          address_book_id: 'ab_1',
          display_name: 'Stale Bulk',
        }),
        'e2',
        { now: beforeCutoff },
      );
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_fresh_midrun',
          address_book_id: 'ab_1',
          display_name: 'Fresh Midrun',
        }),
        'e3',
        { now: afterCutoff },
      );

      // Seed two search-only rows: one before cutoff (should sweep), one after cutoff (must survive).
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO contacts_search_items
            (contact_id, address_book_id, group_ids_json, display_name, first_name, last_name, organization, emails_json, emails_text, phones_json, phones_text, etag, indexed_at)
           VALUES
            ('c_stale_search_only', 'ab_2', '[]', 'Stale SearchOnly', 'Stale', 'SearchOnly', '', '[]', '', '[]', '', 'e4', ?),
            ('c_fresh_search_only', 'ab_2', '[]', 'Fresh SearchOnly', 'Fresh', 'SearchOnly', '', '[]', '', '[]', '', 'e5', ?)`,
          [beforeCutoff, afterCutoff],
        );
      });

      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_stale_bulk',
        title: 'Stale Bulk',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_stale_search_only',
        title: 'Stale SearchOnly',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_fresh_midrun',
        title: 'Fresh Midrun',
      });

      await env.cache.setValue(contactsCachedIndexKey('all', 'first', null), makeIndex(5));
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', null), makeIndex(3));
      await env.cache.setValue(contactsCachedIndexKey('ab_2', 'first', null), makeIndex(2));
      await env.cache.setValue(contactsCachedIndexKey('ab_untouched', 'first', null), makeIndex(7));

      const preSweepToken = store.captureFenceToken();
      const res = await store.reconcileObservedContacts(['c_obs_keep'], {
        onlyAtOrBeforeCachedAt: cutoff,
      });
      expect(res.ok).toBe(true);
      expect([...res.deletedIds].sort()).toEqual(['c_stale_bulk', 'c_stale_search_only']);
      expect(res.bulkDeleted).toBe(1);
      expect(res.ftsDeleted).toBe(2);
      expect(res.recentItemsRemoved).toBe(2);

      // Swept contacts removed from bulk, FTS5, and recents, with NO tombstone fence!
      expect(await store.readContact('c_stale_bulk')).toBeNull();
      expect(await search.searchContacts('Stale')).toEqual([]);
      expect(await isContactFencedAt(store, 'c_stale_bulk', preSweepToken)).toBe(false);
      expect(await isContactFencedAt(store, 'c_stale_search_only', preSweepToken)).toBe(false);

      // Observed + post-cutoff rows preserved cleanly.
      expect((await store.readContact('c_obs_keep'))?.displayName).toBe('Observed Keep');
      expect((await store.readContact('c_fresh_midrun'))?.displayName).toBe('Fresh Midrun');
      expect((await search.searchContacts('Fresh SearchOnly')).map((h) => h.contactId)).toEqual([
        'c_fresh_search_only',
      ]);
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId)).toEqual([
        'c_fresh_midrun',
      ]);

      // Affected indexes (all, ab_1, ab_2) dropped; untouched book preserved.
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_2', 'first', null))).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_untouched', 'first', null)),
      ).not.toBeNull();

      // Re-running sweep when nothing is stale deletes 0 rows and preserves cached indexes!
      await env.cache.setValue(contactsCachedIndexKey('all', 'first', null), makeIndex(2));
      const noopRes = await store.reconcileObservedContacts(['c_obs_keep'], {
        onlyAtOrBeforeCachedAt: cutoff,
      });
      expect(noopRes.ok).toBe(true);
      expect(noopRes.deletedIds).toEqual([]);
      expect(noopRes.indexKeysDeleted).toBe(0);
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).not.toBeNull();
    });

    it('reconcileObservedContacts preserves live Contacts that moved mid-prefetch via projectContactMove or sync move without mutating cached_at (Medium #3)', async () => {
      const { stores, store, search } = await setup();

      const beforeCutoff = '2026-12-10T09:00:00.000Z';
      const cutoff = '2026-12-10T10:00:00.000Z';
      const afterCutoff = '2026-12-10T10:05:00.000Z';

      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_move_local',
          address_book_id: 'ab_2',
          display_name: 'Moved Local',
        }),
        'e1',
        { now: beforeCutoff },
      );
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_move_sync',
          address_book_id: 'ab_2',
          display_name: 'Moved Sync',
        }),
        'e2',
        { now: beforeCutoff },
      );
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_genuinely_gone',
          address_book_id: 'ab_2',
          display_name: 'Gone',
        }),
        'e3',
        { now: beforeCutoff },
      );

      // Mid-run (after cutoff): c_move_local moves via projectContactMove and c_move_sync moves via sync.
      await store.projectContactMove(['c_move_local'], 'ab_1', { now: afterCutoff });
      await stores.reconcileSyncChanges([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_move_sync',
          parent_id: 'ab_1',
          op: 'upsert',
        },
      ]);

      // Neither move mutated cached_at (still beforeCutoff), yet sweep with onlyAtOrBeforeCachedAt=cutoff
      // MUST preserve both moved contacts while deleting c_genuinely_gone!
      expect((await store.readContact('c_move_local'))?.cachedAt).toBe(beforeCutoff);
      expect((await store.readContact('c_move_sync'))?.cachedAt).toBe(beforeCutoff);

      const sweep = await store.reconcileObservedContacts([], {
        onlyAtOrBeforeCachedAt: cutoff,
      });
      expect(sweep.ok).toBe(true);
      expect(sweep.deletedIds).toEqual(['c_genuinely_gone']);
      expect(await store.readContact('c_genuinely_gone')).toBeNull();
      expect((await store.readContact('c_move_local'))?.addressBookId).toBe('ab_1');
      expect((await store.readContact('c_move_sync'))?.addressBookId).toBe('ab_1');
      expect((await search.searchContacts('Moved Local')).map((h) => h.contactId)).toEqual([
        'c_move_local',
      ]);
      expect((await search.searchContacts('Moved Sync')).map((h) => h.contactId)).toEqual([
        'c_move_sync',
      ]);
    });
  });

  describe('Slice 4: reconcileSyncChanges delegate, FTS5 lane serialization & error/disk-full containment', () => {
    it('reconciles contact delete, contact move (changed parent_id + optional newer etag), and same-book newer-etag edit atomically inside coordinator tx', async () => {
      const { env, stores, store, search } = await setup();

      // Seed 3 contacts: one to delete, one to move (+ newer etag), one to edit in same book.
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_del',
          address_book_id: 'ab_1',
          display_name: 'Sync Delete',
          etag: 'ed1',
        }),
        'ed1',
        { groupIds: ['grp_1'] },
      );
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_mov',
          address_book_id: 'ab_1',
          display_name: 'Sync Move',
          etag: 'em1',
        }),
        'em1',
        { groupIds: ['grp_1'] },
      );
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_edt',
          address_book_id: 'ab_keep',
          display_name: 'Sync Edit',
          etag: 'ee1',
        }),
        'ee1',
        { groupIds: ['grp_keep'] },
      );

      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_del',
        title: 'Sync Delete',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_mov',
        title: 'Sync Move',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_edt',
        title: 'Sync Edit',
      });

      await env.cache.setValue(contactsCachedIndexKey('all', 'first', null), makeIndex(3));
      await env.cache.setValue(contactsCachedIndexKey('ab_1', 'first', null), makeIndex(2));
      await env.cache.setValue(contactsCachedIndexKey('ab_2', 'first', null), makeIndex(0));
      await env.cache.setValue(contactsCachedIndexKey('ab_keep', 'first', null), makeIndex(1));

      const preSyncToken = store.captureFenceToken();
      const changes: StoreSyncChange[] = [
        { pillar: 'contacts', resource_type: 'contact', resource_id: 'c_del', op: 'delete' },
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_mov',
          parent_id: 'ab_2',
          op: 'upsert',
          etag: 'em2',
        },
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'c_edt',
          parent_id: 'ab_keep',
          op: 'upsert',
          etag: 'ee2',
        },
      ];

      const res = await stores.reconcileSyncChanges(changes);
      expect(res.ok).toBe(true);
      expect(res.contactsEvicted).toBe(2); // 1 bulk + 1 fts from c_del
      expect(res.recentItemsRemoved).toBe(1);

      // 1. Contact delete: removed from bulk, FTS5, recents, and fenced.
      expect(await store.readContact('c_del')).toBeNull();
      expect(await search.searchContacts('Sync Delete')).toEqual([]);
      expect(await isContactFencedAt(store, 'c_del', preSyncToken)).toBe(true);

      // 2. Contact move (changed parent_id + newer etag): updated in place across bulk & FTS5,
      //    group_ids_json reset to [], etag updated while detail_json stays readable offline
      //    with stale detail.etag !== row.etag, recents kept, NOT fenced.
      const moved = await store.readContact('c_mov');
      expect(moved?.addressBookId).toBe('ab_2');
      expect(moved?.summary.address_book_id).toBe('ab_2');
      expect(moved?.detail?.card.address_book_id).toBe('ab_2');
      expect(moved?.groupIds).toEqual([]);
      expect(moved?.etag).toBe('em2');
      expect(moved?.detail?.etag).toBe('em1'); // stale detail triggers re-hydration while remaining readable offline!
      expect(await isContactFencedAt(store, 'c_mov', preSyncToken)).toBe(false);

      expect(await search.searchContacts('Sync Move', { addressBookId: 'ab_1' })).toEqual([]);
      expect(await search.searchContacts('Sync Move', { groupId: 'grp_1' })).toEqual([]);
      expect(
        (await search.searchContacts('Sync Move', { addressBookId: 'ab_2' })).map(
          (h) => h.contactId,
        ),
      ).toEqual(['c_mov']);

      // 3. Same-book newer-etag edit: row.etag updated to ee2 while detail_json remains readable offline
      //    (detail.etag === 'ee1' !== 'ee2'), FTS5 & group_ids & ab_keep index & recents stay intact!
      const edited = await store.readContact('c_edt');
      expect(edited?.addressBookId).toBe('ab_keep');
      expect(edited?.groupIds).toEqual(['grp_keep']);
      expect(edited?.etag).toBe('ee2');
      expect(edited?.detail?.etag).toBe('ee1');
      expect(edited?.detail?.card.display_name).toBe('Sync Edit');
      expect((await search.searchContacts('Sync Edit')).map((h) => h.contactId)).toEqual(['c_edt']);
      expect(await isContactFencedAt(store, 'c_edt', preSyncToken)).toBe(false);

      // Recents kept for moved + edited contacts, removed only for deleted contact.
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId).sort()).toEqual([
        'c_edt',
        'c_mov',
      ]);

      // Indexes dropped for all, ab_1, ab_2; preserved for ab_keep (same-book edit does not drop index).
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_1', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey('ab_2', 'first', null))).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey('ab_keep', 'first', null)),
      ).not.toBeNull();
    });

    it('reconciles sync address_book delete (O(1) book fence + bulk UNION FTS5 recents cascade + books/groups/index pruning) and sync contact_group/group delete', async () => {
      const { env, stores, store, search } = await setup();

      const delBook = 'ab_sync_del_1';
      const trapBook = 'abXsyncXdelX1';
      const keepBook = 'ab_sync_keep';

      await env.cache.setValue(CONTACTS_CACHED_ADDRESS_BOOKS_KEY, {
        data: [
          makeBook({ id: delBook, name: 'Deleted Book' }),
          makeBook({ id: trapBook, name: 'Trap Book' }),
          makeBook({ id: keepBook, name: 'Keep Book' }),
        ],
        cachedAt: '2026-12-01T00:00:00.000Z',
      });
      await env.cache.setValue(CONTACTS_CACHED_GROUPS_KEY, {
        data: {
          [delBook]: [makeGroup({ id: 'grp_gone_book', name: 'Gone', address_book_id: delBook })],
          [keepBook]: [
            makeGroup({ id: 'grp_del_a', name: 'Del A', address_book_id: keepBook }),
            makeGroup({ id: 'grp_del_b', name: 'Del B', address_book_id: keepBook }),
            makeGroup({ id: 'grp_survive', name: 'Survive', address_book_id: keepBook }),
          ],
        },
        cachedAt: '2026-12-01T00:00:00.000Z',
      });

      // Seed bulk-only & search-only rows in delBook + normal contact in keepBook with 3 groups.
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_in_del_book',
          address_book_id: delBook,
          display_name: 'Book Victim',
        }),
        'e1',
      );
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO contacts_search_items
            (contact_id, address_book_id, group_ids_json, display_name, first_name, last_name, organization, emails_json, emails_text, phones_json, phones_text, etag, indexed_at)
           VALUES ('c_fts_only_del_book', ?, '[]', 'FtsOnly Victim', 'FtsOnly', 'Victim', '', '[]', '', '[]', '', 'e1', '2026-12-01T00:00:00.000Z')`,
          [delBook],
        );
      });
      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_in_keep_book',
          address_book_id: keepBook,
          display_name: 'Group Survivor',
        }),
        'e2',
        { groupIds: ['grp_del_a', 'grp_del_b', 'grp_survive'] },
      );

      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_in_del_book',
        title: 'Book Victim',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_fts_only_del_book',
        title: 'FtsOnly Victim',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'contacts',
        itemId: 'c_in_keep_book',
        title: 'Group Survivor',
      });

      await env.cache.setValue(contactsCachedIndexKey('all', 'first', null), makeIndex(3));
      await env.cache.setValue(contactsCachedIndexKey(delBook, 'first', null), makeIndex(2));
      await env.cache.setValue(contactsCachedIndexKey(trapBook, 'first', null), makeIndex(4));
      await env.cache.setValue(contactsCachedIndexKey(keepBook, 'first', null), makeIndex(1));
      await env.cache.setValue(
        contactsCachedIndexKey(keepBook, 'first', 'grp_del_a'),
        makeIndex(1),
      );
      await env.cache.setValue(
        contactsCachedIndexKey(keepBook, 'first', 'grp_del_b'),
        makeIndex(1),
      );
      await env.cache.setValue(
        contactsCachedIndexKey(keepBook, 'first', 'grp_survive'),
        makeIndex(1),
      );

      const preToken = store.captureFenceToken();
      const res = await stores.reconcileSyncChanges([
        { pillar: 'contacts', resource_type: 'address_book', resource_id: delBook, op: 'delete' },
        {
          pillar: 'contacts',
          resource_type: 'contact_group',
          resource_id: 'grp_del_a',
          op: 'delete',
        },
        { pillar: 'contacts', resource_type: 'group', resource_id: 'grp_del_b', op: 'delete' },
      ]);
      expect(res.ok).toBe(true);
      expect(res.recentItemsRemoved).toBe(2);

      // Deleted book's contacts + recents are gone.
      expect(await store.readContact('c_in_del_book')).toBeNull();
      expect(await search.searchContacts('Victim')).toEqual([]);
      expect((await listRecentOpenedItems(env.cache)).map((r) => r.itemId)).toEqual([
        'c_in_keep_book',
      ]);

      // Surviving contact had BOTH deleted groups stripped from bulk & FTS5 while keeping grp_survive.
      expect((await store.readContact('c_in_keep_book'))?.groupIds).toEqual(['grp_survive']);
      expect(await search.searchContacts('Group Survivor', { groupId: 'grp_del_a' })).toEqual([]);
      expect(await search.searchContacts('Group Survivor', { groupId: 'grp_del_b' })).toEqual([]);
      expect(
        (await search.searchContacts('Group Survivor', { groupId: 'grp_survive' })).map(
          (h) => h.contactId,
        ),
      ).toEqual(['c_in_keep_book']);

      // Cached books & groups pruned.
      expect((await store.readAddressBooks()).map((b) => b.id)).toEqual([trapBook, keepBook]);
      const groups = await store.readGroups();
      expect(groups[delBook]).toBeUndefined();
      expect(groups[keepBook]?.map((g) => g.id)).toEqual(['grp_survive']);

      // Escaped-LIKE index cleanup preserved trapBook, keepBook, and grp_survive indexes.
      expect(await env.cache.getValue(contactsCachedIndexKey('all', 'first', null))).toBeNull();
      expect(await env.cache.getValue(contactsCachedIndexKey(delBook, 'first', null))).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey(keepBook, 'first', 'grp_del_a')),
      ).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey(keepBook, 'first', 'grp_del_b')),
      ).toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey(trapBook, 'first', null)),
      ).not.toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey(keepBook, 'first', null)),
      ).not.toBeNull();
      expect(
        await env.cache.getValue(contactsCachedIndexKey(keepBook, 'first', 'grp_survive')),
      ).not.toBeNull();

      // O(1) address_book fence: delBook fenced, child contacts NOT individually fenced!
      expect(await isBookFencedAt(store, delBook, preToken)).toBe(true);
      expect(await isContactFencedAt(store, 'c_in_del_book', preToken)).toBe(false);
      expect(await isContactFencedAt(store, 'c_fts_only_del_book', preToken)).toBe(false);

      // Both contact_group and group alias deletes fenced in delegate!
      expect(await isGroupFencedAt(store, 'grp_del_a', preToken)).toBe(true);
      expect(await isGroupFencedAt(store, 'grp_del_b', preToken)).toBe(true);
      expect(await isGroupFencedAt(store, 'grp_survive', preToken)).toBe(false);
    });

    it('serializes Contacts projections and sync reconciliation on the shared FTS5 write lane against concurrent legacy serializeCacheFtsWrite writers', async () => {
      const { env, stores, store } = await setup();

      const order: string[] = [];
      const legacyGate = createDeferred<void>();
      const legacyEntered = createDeferred<void>();

      await store.upsertFromDetail(
        makeContactDetail({
          id: 'c_lane_delete_target',
          address_book_id: 'ab_1',
          display_name: 'Lane Delete',
        }),
        'e0',
      );

      // Hold the shared legacy FTS write lane open.
      const legacyPromise = serializeCacheFtsWrite(env.cache, async () => {
        order.push('legacy:start');
        legacyEntered.resolve();
        await legacyGate.promise;
        order.push('legacy:end');
      });

      await legacyEntered.promise;

      // Start both a Contacts projection and a coordinator sync reconciliation while legacy FTS write holds the lane.
      const upsertPromise = store
        .upsertFromDetail(
          makeContactDetail({
            id: 'c_lane',
            address_book_id: 'ab_1',
            display_name: 'Lane Serialized',
          }),
          'e1',
        )
        .then((r) => {
          order.push('store:upsert:done');
          return r;
        });

      const syncPromise = stores
        .reconcileSyncChanges([
          {
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'c_lane_delete_target',
            op: 'delete',
          },
        ])
        .then((r) => {
          order.push('coordinator:sync:done');
          return r;
        });

      // Enqueue and AWAIT an observable non-FTS SQLite write directly on `env.cache` while the
      // legacy FTS gate is held. Because the Contacts upsert was enqueued BEFORE this non-FTS
      // probe, if Contacts had `useFtsLane: false` it would grab CacheStore's SQLite lock and
      // commit BEFORE the non-FTS probe completes. Seeing the probe commit while `c_lane` is
      // still absent in SQLite deterministically proves FTS5 lane serialization (Medium #1).
      await env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT OR REPLACE INTO cache_values (key, value_json, updated_at)
           VALUES ('test:non-fts-probe', '"committed"', '2026-12-01T00:00:00.000Z')`,
        );
        order.push('non-fts:done');
      });
      expect(await env.cache.getValue('test:non-fts-probe')).toBe('committed');
      expect(await store.readContact('c_lane')).toBeNull();
      expect(await store.readContact('c_lane_delete_target')).not.toBeNull();
      expect(order).toEqual(['legacy:start', 'non-fts:done']);

      legacyGate.resolve();
      const [, upsertRes, syncRes] = await Promise.all([legacyPromise, upsertPromise, syncPromise]);
      expect(upsertRes.ok).toBe(true);
      expect(syncRes.ok).toBe(true);
      expect((await store.readContact('c_lane'))?.displayName).toBe('Lane Serialized');
      expect(await store.readContact('c_lane_delete_target')).toBeNull();
      expect(order.slice(0, 3)).toEqual(['legacy:start', 'non-fts:done', 'legacy:end']);
      expect(order.slice(3).sort()).toEqual(['coordinator:sync:done', 'store:upsert:done']);
    });

    it('contains non-disk-full errors via onBackgroundError and contains SQLITE_FULL via DiskFullGuard without poisoning later stateless writes', async () => {
      const { env, store, backgroundErrors } = await setup();
      const busyErr = new Error('SQLITE_BUSY: database is locked');

      env.sqlite.failNextTransaction(busyErr);
      const r1 = await store.upsertFromDetail(
        makeContactDetail({ id: 'c_err', address_book_id: 'ab_1' }),
        'e1',
      );
      expect(r1.ok).toBe(false);
      expect(r1.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const r2 = await store.evictContacts(['c_err']);
      expect(r2.ok).toBe(false);
      expect(r2.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const r3 = await store.evictAddressBook('ab_1');
      expect(r3.ok).toBe(false);
      expect(r3.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const r4 = await store.removeGroup('grp_1');
      expect(r4.ok).toBe(false);
      expect(r4.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const r5 = await store.projectContactMove(['c_err'], 'ab_2');
      expect(r5.ok).toBe(false);
      expect(r5.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const r6 = await store.projectGroupMembership('grp_1', ['c_err'], 'add');
      expect(r6.ok).toBe(false);
      expect(r6.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const r7 = await store.setGroupMembers('grp_1', ['c_err']);
      expect(r7.ok).toBe(false);
      expect(r7.error).toBe(busyErr);

      env.sqlite.failNextTransaction(busyErr);
      const r8 = await store.reconcileObservedContacts([]);
      expect(r8.ok).toBe(false);
      expect(r8.error).toBe(busyErr);

      expect(backgroundErrors).toHaveLength(8);

      // SQLITE_FULL with per-run guard skips cleanly and does not poison subsequent stateless writes.
      const diskFullErr = Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
        errcode: 13,
      });
      const guard = createDiskFullGuard();
      env.sqlite.failNextTransaction(diskFullErr);
      const dfRes = await store.upsertFromDetail(
        makeContactDetail({ id: 'c_df', address_book_id: 'ab_1' }),
        'e1',
        { diskFullGuard: guard },
      );
      expect(dfRes.ok).toBe(false);
      expect(dfRes.skipped).toBe(true);
      expect(dfRes.stoppedReason).toBe('disk_full');
      expect(guard.isDiskFull()).toBe(true);

      // Stateless recovery once disk space returns.
      env.sqlite.clearFaults();
      const recovered = await store.upsertFromDetail(
        makeContactDetail({ id: 'c_df', address_book_id: 'ab_1', display_name: 'Recovered' }),
        'e2',
      );
      expect(recovered.ok).toBe(true);
      expect((await store.readContact('c_df'))?.displayName).toBe('Recovered');
    });
  });
});
