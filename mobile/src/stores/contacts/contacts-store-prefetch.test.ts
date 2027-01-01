/** @jest-environment node */
import { createOutpostClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import type {
  AddressBook,
  ContactDetail,
  ContactsIndex,
  ContactSummary,
  GroupSummary,
} from '../../contacts';
import {
  createDiskFullGuard,
  createSyncReconcileCoordinator,
  type StoreSyncChange,
} from '../core/index';
import {
  createDeferred,
  createStoreCoreTestContext,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createOfflineSearchStore } from '../search';
import {
  createContactsReadThroughStore,
  MAX_DELTA_CONTACT_DETAIL_FETCHES,
  type ContactsPrefetchStepEvent,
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
    ],
    ...overrides,
  };
}

interface PrefetchHarness {
  readonly env: StoreCoreTestContext;
  readonly store: ContactsReadThroughStore;
  readonly search: ReturnType<typeof createOfflineSearchStore>;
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

async function createPrefetchHarness(options?: {
  readonly capabilities?: CapabilitySource;
  readonly getCapabilities?: () => CapabilitySource;
}): Promise<PrefetchHarness> {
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
    capabilities: options?.capabilities,
    fetchImpl: makeFetch('fg'),
    coreBundleOptions: {
      onBackgroundError: (error) => {
        backgroundErrors.push(error);
      },
    },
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

  const store = createContactsReadThroughStore({
    core: env.core,
    apiClient,
    backgroundApiClient,
    getCapabilities: options?.getCapabilities ?? env.ctx.getCapabilities,
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
  });
  const search = createOfflineSearchStore({ cache: env.cache });

  return {
    env,
    store,
    search,
    fgRequests,
    bgRequests,
    backgroundErrors,
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('ContactsReadThroughStore — prefetchBackground (#1728)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(options?: {
    readonly capabilities?: CapabilitySource;
    readonly getCapabilities?: () => CapabilitySource;
  }): Promise<PrefetchHarness> {
    const h = await createPrefetchHarness(options);
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.cleanup();
    }
  });

  it('runs short vs full budgets, defaults hasUnifiedContacts from getCapabilities(), emits incremental onStep in order, and sweeps stale bulk + search-only rows while preserving concurrent writes', async () => {
    const h = await setup({
      capabilities: ['mobile_oauth', 'unified_contacts'],
    });

    const book1 = makeBook({ id: 'ab_1', name: 'Personal', contact_count: 2 });
    const book2 = makeBook({ id: 'ab_2', name: 'Work', contact_count: 1 });
    const grp1 = makeGroup({
      id: 'grp_family',
      address_book_id: 'ab_1',
      name: 'Family',
      member_count: 1,
    });
    const ada = makeContactSummary({
      id: 'cnt_ada',
      address_book_id: 'ab_1',
      display_name: 'Ada Lovelace',
      first_name: 'Ada',
      last_name: 'Lovelace',
      etag: '"etag-ada-1"',
    });
    const grace = makeContactSummary({
      id: 'cnt_grace',
      address_book_id: 'ab_2',
      display_name: 'Grace Hopper',
      first_name: 'Grace',
      last_name: 'Hopper',
      etag: '"etag-grace-1"',
    });
    const adaDetail = makeContactDetail({
      id: 'cnt_ada',
      address_book_id: 'ab_1',
      display_name: 'Ada Lovelace',
      first_name: 'Ada',
      last_name: 'Lovelace',
      etag: '"etag-ada-1"',
    });

    // Seed stale cached bulk contact, stale search-only contact, and concurrently created contact.
    await h.store.upsertFromDetail(
      makeContactDetail({
        id: 'cnt_stale_bulk',
        address_book_id: 'ab_1',
        display_name: 'Stale Bulk',
        first_name: 'Stale',
        last_name: 'Bulk',
      }),
      '"etag-stale"',
      { now: '2026-12-20T11:00:00.000Z' },
    );
    await h.env.cache.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO contacts_search_items (
          contact_id, address_book_id, group_ids_json, display_name, first_name, last_name,
          organization, emails_json, emails_text, phones_json, phones_text, etag, indexed_at
        ) VALUES (?, ?, '[]', 'Stale SearchOnly', 'Stale', 'SearchOnly', '', '[]', '', '[]', '', '"s1"', ?)`,
        ['cnt_stale_search_only', 'ab_1', '2026-12-20T11:00:00.000Z'],
      );
    });
    await h.store.upsertFromDetail(
      makeContactDetail({
        id: 'cnt_concurrent',
        address_book_id: 'ab_1',
        display_name: 'Concurrent New',
        first_name: 'Concurrent',
        last_name: 'New',
      }),
      '"etag-concurrent"',
      { now: '2026-12-20T12:05:00.000Z' },
    );

    const index: ContactsIndex = {
      total_count: 2,
      sections: [
        { letter: 'A', count: 1, offset: 0, start_cursor: 'cur_a' },
        { letter: 'G', count: 1, offset: 1, start_cursor: 'cur_g' },
      ],
    };

    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1, book2], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [grp1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_2/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/contacts/index') {
        return jsonResponse(index);
      }
      if (url.pathname === '/api/v1/contacts') {
        return jsonResponse({ items: [ada, grace], has_more: false, next_cursor: null });
      }
      if (
        url.pathname === '/api/v1/address-books/ab_1/contacts' &&
        url.searchParams.get('group_id') === 'grp_family'
      ) {
        return jsonResponse({ items: [ada], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/contacts/cnt_ada') {
        return jsonResponse(adaDetail, { headers: { ETag: '"etag-ada-1"' } });
      }
      throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
    });

    // 1. Short budget: uses background client + unified endpoint, does NOT sweep or hydrate groups.
    const shortSteps: ContactsPrefetchStepEvent['kind'][] = [];
    const shortRes = await h.store.prefetchBackground({
      budget: 'short',
      targetContactIds: ['cnt_ada'],
      now: '2026-12-20T12:00:00.000Z',
      onStep: (step) => {
        shortSteps.push(step.kind);
      },
    });

    expect(shortRes.status).toBe('completed');
    expect(shortRes.stoppedOnDiskFull).toBe(false);
    expect(shortRes.aborted).toBe(false);
    expect(shortRes.failedSteps).toEqual([]);
    expect(shortRes.booksCount).toBe(2);
    expect(shortRes.groupsCount).toBe(1);
    expect(shortRes.contactsCached).toBe(2);
    expect(shortRes.detailsHydrated).toBe(1);
    expect(shortSteps).toEqual(['address_books', 'groups', 'index', 'list', 'detail']);
    expect(h.fgRequests).toEqual([]);
    expect(h.bgRequests.some((r) => r.startsWith('/api/v1/contacts?'))).toBe(true);
    // Short budget did NOT sweep stale contacts or hydrate group memberships.
    expect(await h.store.readContact('cnt_stale_bulk')).not.toBeNull();
    expect(
      (await h.search.searchContacts('SearchOnly')).map((hit) => hit.contactId),
    ).toEqual(['cnt_stale_search_only']);
    expect((await h.store.readContact('cnt_ada'))?.groupIds).toEqual([]);

    // 2. Full budget: sweeps both stale bulk and stale search-only rows, preserves concurrent write,
    //    hydrates group memberships across bulk + FTS5, and skips already-fresh cnt_ada detail.
    const fullRes = await h.store.prefetchBackground({
      budget: 'full',
      targetContactIds: ['cnt_ada'],
      now: '2026-12-20T12:00:00.000Z',
    });

    expect(fullRes.status).toBe('completed');
    expect(fullRes.failedSteps).toEqual([]);
    expect(fullRes.detailsHydrated).toBe(0);
    expect(fullRes.detailsSkippedFresh).toBe(1);
    expect(await h.store.readContact('cnt_stale_bulk')).toBeNull();
    expect(await h.search.searchContacts('SearchOnly')).toEqual([]);
    expect(await h.store.readContact('cnt_concurrent')).not.toBeNull();
    expect((await h.store.readContact('cnt_ada'))?.groupIds).toEqual(['grp_family']);
    expect(
      (await h.search.searchContacts('Ada', { groupId: 'grp_family' })).map((hit) => hit.contactId),
    ).toEqual(['cnt_ada']);
  });

  it('defaults hasUnifiedContacts to false when getCapabilities() omits unified_contacts and falls back to per-book scopes', async () => {
    const h = await setup({
      capabilities: ['mobile_oauth'],
    });

    const book1 = makeBook({ id: 'ab_1', name: 'Personal' });
    const book2 = makeBook({ id: 'ab_2', name: 'Work' });
    const c1 = makeContactSummary({ id: 'cnt_1', address_book_id: 'ab_1', display_name: 'Alice' });
    const c2 = makeContactSummary({ id: 'cnt_2', address_book_id: 'ab_2', display_name: 'Bob' });

    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1, book2], has_more: false, next_cursor: null });
      }
      if (url.pathname.endsWith('/groups')) {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 1, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_2/contacts/index') {
        return jsonResponse({ total_count: 1, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        return jsonResponse({ items: [c1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_2/contacts') {
        return jsonResponse({ items: [c2], has_more: false, next_cursor: null });
      }
      throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
    });

    const listScopeKeys: string[] = [];
    const res = await h.store.prefetchBackground({
      budget: 'short',
      onStep: (step) => {
        if (step.kind === 'list') {
          listScopeKeys.push(step.scopeKey);
        }
      },
    });

    expect(res.status).toBe('completed');
    expect(res.contactsCached).toBe(2);
    expect(listScopeKeys).toEqual(['ab_1', 'ab_2']);
    expect(h.bgRequests.some((r) => r.startsWith('/api/v1/contacts?'))).toBe(false);
    expect(await h.store.readContact('cnt_1')).not.toBeNull();
    expect(await h.store.readContact('cnt_2')).not.toBeNull();
  });

  it('skips reconcileObservedContacts when pagination hits maxPagesPerScope with has_more: true, encounters a malformed repeated cursor, or fails a scope', async () => {
    const h = await setup({ capabilities: ['mobile_oauth'] });
    const book1 = makeBook({ id: 'ab_1', name: 'Personal' });
    const p1Contact = makeContactSummary({
      id: 'cnt_p1',
      address_book_id: 'ab_1',
      display_name: 'Page One',
    });

    await h.store.upsertFromDetail(
      makeContactDetail({
        id: 'cnt_beyond_cap',
        address_book_id: 'ab_1',
        display_name: 'Beyond Cap',
      }),
      '"etag-beyond"',
      { now: '2026-12-20T11:00:00.000Z' },
    );

    // 1. Page cap with has_more: true
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 2, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        return jsonResponse({ items: [p1Contact], has_more: true, next_cursor: 'cur_page_2' });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    const capRes = await h.store.prefetchBackground({
      budget: 'full',
      maxPagesPerScope: 1,
      now: '2026-12-20T12:00:00.000Z',
    });
    expect(capRes.status).toBe('completed');
    expect(capRes.contactsCached).toBe(1);
    expect(await h.store.readContact('cnt_beyond_cap')).not.toBeNull();

    // 2. Malformed server pagination (`has_more: true` with repeated cursor) exits safely without sweeping.
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 2, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        const cursor = url.searchParams.get('cursor');
        return jsonResponse({
          items: [p1Contact],
          has_more: true,
          next_cursor: cursor ?? 'cur_loop',
        });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    const loopRes = await h.store.prefetchBackground({
      budget: 'full',
      maxPagesPerScope: 5,
      now: '2026-12-20T12:00:00.000Z',
    });
    expect(loopRes.status).toBe('completed');
    expect(await h.store.readContact('cnt_beyond_cap')).not.toBeNull();

    // 3. Scope fetch failure records failedSteps and skips sweep.
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 2, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        return jsonResponse({ message: 'upstream error' }, { status: 500 });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    const failRes = await h.store.prefetchBackground({
      budget: 'full',
      now: '2026-12-20T12:00:00.000Z',
    });
    expect(failRes.status).toBe('failed');
    expect(failRes.failedSteps).toContain('contacts:ab_1');
    expect(await h.store.readContact('cnt_beyond_cap')).not.toBeNull();
  });

  it('builds observedIds and the empty-books check strictly from raw server responses (immune to tombstone fences)', async () => {
    const h = await setup({ capabilities: ['mobile_oauth'] });
    const book1 = makeBook({ id: 'ab_1', name: 'Personal' });
    const fencedContact = makeContactSummary({
      id: 'cnt_fenced_live',
      address_book_id: 'ab_1',
      display_name: 'Fenced Live',
    });
    const unfencedContact = makeContactSummary({
      id: 'cnt_other',
      address_book_id: 'ab_1',
      display_name: 'Other Live',
    });

    // Seed both contacts before runStartedAt.
    await h.store.upsertFromDetail(
      makeContactDetail({
        id: 'cnt_fenced_live',
        address_book_id: 'ab_1',
        display_name: 'Fenced Live',
      }),
      '"etag-f1"',
      { now: '2026-12-20T11:00:00.000Z' },
    );
    await h.store.upsertFromDetail(
      makeContactDetail({
        id: 'cnt_deleted_stale',
        address_book_id: 'ab_1',
        display_name: 'Deleted Stale',
      }),
      '"etag-stale"',
      { now: '2026-12-20T11:00:00.000Z' },
    );

    // 1. Mid-flight fence on cnt_fenced_live causes fetchPage's SQLite write to drop it,
    //    but observedIds MUST still contain cnt_fenced_live from the raw server page so
    //    reconcileObservedContacts preserves cnt_fenced_live while sweeping cnt_deleted_stale.
    const pageGate = createDeferred<void>();
    const pageEntered = createDeferred<void>();

    h.setHandler(async (url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 2, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        pageEntered.resolve();
        await pageGate.promise;
        return jsonResponse({
          items: [fencedContact, unfencedContact],
          has_more: false,
          next_cursor: null,
        });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    const runPromise = h.store.prefetchBackground({
      budget: 'full',
      now: '2026-12-20T12:00:00.000Z',
    });
    await pageEntered.promise;
    // Fence cnt_fenced_live mid-fetch without deleting its SQLite row (simulating e.g.
    // a fence-table overflow floor or an immediately restored row).
    h.env.core.fences.fenceId('contacts', 'cnt_fenced_live');
    pageGate.resolve();

    const res = await runPromise;
    expect(res.status).toBe('completed');
    expect(res.contactsCached).toBe(2);
    expect(await h.store.readContact('cnt_fenced_live')).not.toBeNull();
    expect(await h.store.readContact('cnt_other')).not.toBeNull();
    expect(await h.store.readContact('cnt_deleted_stale')).toBeNull();

    // 2. Mid-flight fence on book1 causes fetchAddressBooks's SQLite write to skip writing
    //    (all books fenced), but the empty-books check uses the raw server list ([book1])
    //    and MUST NOT enter the empty-books sweep branch.
    const booksGate = createDeferred<void>();
    const booksEntered = createDeferred<void>();
    h.setHandler(async (url) => {
      if (url.pathname === '/api/v1/address-books') {
        booksEntered.resolve();
        await booksGate.promise;
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 2, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        return jsonResponse({
          items: [fencedContact, unfencedContact],
          has_more: false,
          next_cursor: null,
        });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    const bookFenceRun = h.store.prefetchBackground({
      budget: 'full',
      now: '2026-12-20T12:00:00.000Z',
    });
    await booksEntered.promise;
    h.env.core.fences.fenceId('contacts', 'ab_1');
    booksGate.resolve();

    const bookFenceRes = await bookFenceRun;
    expect(bookFenceRes.status).toBe('completed');
    expect(bookFenceRes.booksCount).toBe(1);
    expect(await h.store.readContact('cnt_other')).not.toBeNull();
  });

  it('sweeps stale contacts and clears cached groups when the server returns an empty Address Books list, while respecting sweepUnobserved: false and preserving concurrent contacts', async () => {
    const h = await setup();
    const book1 = makeBook({ id: 'ab_1', name: 'Old Book' });
    const grp1 = makeGroup({ id: 'grp_old', address_book_id: 'ab_1', name: 'Old Group' });

    // Seed cached book, group, stale contact, and concurrent contact.
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [grp1], has_more: false, next_cursor: null });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    await h.store.fetchAddressBooks({ now: '2026-12-20T11:00:00.000Z' });
    await h.store.fetchGroups([book1], { now: '2026-12-20T11:00:00.000Z' });
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_old', address_book_id: 'ab_1', display_name: 'Old Contact' }),
      '"e-old"',
      { now: '2026-12-20T11:00:00.000Z' },
    );
    await h.store.upsertFromDetail(
      makeContactDetail({
        id: 'cnt_concurrent',
        address_book_id: 'ab_new',
        display_name: 'New Concurrent',
      }),
      '"e-new"',
      { now: '2026-12-20T12:05:00.000Z' },
    );

    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    // With sweepUnobserved: false -> clears groups, emits address_books + empty groups steps, preserves cnt_old.
    const emptySteps: ContactsPrefetchStepEvent[] = [];
    const noSweepRes = await h.store.prefetchBackground({
      budget: 'full',
      sweepUnobserved: false,
      now: '2026-12-20T12:00:00.000Z',
      onStep: (step) => {
        emptySteps.push(step);
      },
    });
    expect(noSweepRes.status).toBe('completed');
    expect(noSweepRes.booksCount).toBe(0);
    expect(emptySteps.map((s) => s.kind)).toEqual(['address_books', 'groups']);
    expect(emptySteps[1]).toMatchObject({
      kind: 'groups',
      bookIdsKey: '',
      groupsByBook: {},
      failedBookIds: [],
    });
    expect(await h.store.readAddressBooks()).toEqual([]);
    expect(await h.store.readGroups()).toEqual({});
    expect(await h.store.readContact('cnt_old')).not.toBeNull();

    // Non-disk SQLite error during empty-books sweep records 'reconcile' in failedSteps (L1).
    let txCalls = 0;
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        // Fail the 3rd transaction (1: write books, 2: write empty groups, 3: reconcileObservedContacts).
        txCalls = h.env.sqlite.getTransactionCount();
        h.env.sqlite.failOnTransactionNumber(txCalls + 3, new Error('SQLITE_BUSY: database is locked'));
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const failedSweepRes = await h.store.prefetchBackground({
      budget: 'full',
      now: '2026-12-20T12:00:00.000Z',
    });
    expect(failedSweepRes.status).toBe('failed');
    expect(failedSweepRes.stoppedOnDiskFull).toBe(false);
    expect(failedSweepRes.failedSteps).toContain('reconcile');
    h.env.sqlite.clearFaults();

    // Default sweep enabled -> sweeps cnt_old while preserving cnt_concurrent.
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const sweepRes = await h.store.prefetchBackground({
      budget: 'full',
      now: '2026-12-20T12:00:00.000Z',
    });
    expect(sweepRes.status).toBe('completed');
    expect(sweepRes.booksCount).toBe(0);
    expect(await h.store.readContact('cnt_old')).toBeNull();
    expect(await h.search.searchContacts('Old Contact')).toEqual([]);
    expect(await h.store.readContact('cnt_concurrent')).not.toBeNull();
  });

  it('syncs Contact Group memberships across both bulk and FTS5, clears empty groups, skips capped groups, and preserves cached groups when a book fails', async () => {
    const h = await setup({ capabilities: ['mobile_oauth'] });
    const book1 = makeBook({ id: 'ab_1', name: 'Personal' });
    const book2 = makeBook({ id: 'ab_2', name: 'Work' });
    const grpFamily = makeGroup({
      id: 'grp_family',
      address_book_id: 'ab_1',
      name: 'Family',
      member_count: 1,
    });
    const grpEmpty = makeGroup({
      id: 'grp_empty',
      address_book_id: 'ab_1',
      name: 'Empty',
      member_count: 0,
    });
    const grpCapped = makeGroup({
      id: 'grp_capped',
      address_book_id: 'ab_1',
      name: 'Huge',
      member_count: 200,
    });
    const grpWork = makeGroup({
      id: 'grp_work',
      address_book_id: 'ab_2',
      name: 'Engineering',
      member_count: 1,
    });

    const ada = makeContactSummary({
      id: 'cnt_ada',
      address_book_id: 'ab_1',
      display_name: 'Ada Lovelace',
    });
    const grace = makeContactSummary({
      id: 'cnt_grace',
      address_book_id: 'ab_1',
      display_name: 'Grace Hopper',
    });
    const linus = makeContactSummary({
      id: 'cnt_linus',
      address_book_id: 'ab_2',
      display_name: 'Linus Torvalds',
    });

    // Seed initial groups and memberships (including stale grp_empty & existing grp_capped membership).
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_ada', address_book_id: 'ab_1', display_name: 'Ada Lovelace' }),
      '"e-ada"',
      { groupIds: ['grp_empty', 'grp_capped'], now: '2026-12-20T11:00:00.000Z' },
    );
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_grace', address_book_id: 'ab_1', display_name: 'Grace Hopper' }),
      '"e-grace"',
      { groupIds: ['grp_family', 'grp_capped'], now: '2026-12-20T11:00:00.000Z' },
    );
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_linus', address_book_id: 'ab_2', display_name: 'Linus Torvalds' }),
      '"e-linus"',
      { groupIds: ['grp_work'], now: '2026-12-20T11:00:00.000Z' },
    );

    // Pre-cache book2's grp_work so we can prove partial failure preserves it.
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [grpFamily, grpEmpty, grpCapped], has_more: false });
      }
      if (url.pathname === '/api/v1/address-books/ab_2/groups') {
        return jsonResponse({ items: [grpWork], has_more: false });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    await h.store.fetchGroups([book1, book2], { now: '2026-12-20T11:00:00.000Z' });

    // Now fail book2's groups request while book1 succeeds.
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1, book2], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({
          items: [grpFamily, grpEmpty, grpCapped],
          has_more: false,
          next_cursor: null,
        });
      }
      if (url.pathname === '/api/v1/address-books/ab_2/groups') {
        return jsonResponse({ message: 'temp error' }, { status: 500 });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 2, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_2/contacts/index') {
        return jsonResponse({ total_count: 1, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        const groupId = url.searchParams.get('group_id');
        if (groupId === 'grp_family') {
          return jsonResponse({ items: [ada], has_more: false, next_cursor: null });
        }
        if (groupId === 'grp_capped') {
          // Hits maxPagesPerScope = 1 with has_more: true -> MUST NOT clobber grace's grp_capped membership!
          return jsonResponse({ items: [ada], has_more: true, next_cursor: 'cur_2' });
        }
        return jsonResponse({ items: [ada, grace], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_2/contacts') {
        return jsonResponse({ items: [linus], has_more: false, next_cursor: null });
      }
      throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
    });

    const res = await h.store.prefetchBackground({
      budget: 'full',
      maxPagesPerScope: 1,
      now: '2026-12-20T12:00:00.000Z',
    });

    expect(res.status).toBe('failed');
    expect(res.failedSteps).toEqual(['groups']);
    // Cached groups for failed ab_2 preserved; ab_1 updated.
    const groups = await h.store.readGroups([book1, book2]);
    expect(groups.ab_2?.map((g) => g.id)).toEqual(['grp_work']);
    expect(groups.ab_1?.map((g) => g.id)).toEqual(['grp_family', 'grp_empty', 'grp_capped']);
    // grp_family synced to [ada] across bulk & FTS5 (grace removed); grp_empty cleared from ada;
    // grp_capped untouched on grace (because capped); grp_work untouched on linus (because book2 groups failed).
    expect((await h.store.readContact('cnt_ada'))?.groupIds.slice().sort()).toEqual([
      'grp_capped',
      'grp_family',
    ]);
    expect((await h.store.readContact('cnt_grace'))?.groupIds).toEqual(['grp_capped']);
    expect((await h.store.readContact('cnt_linus'))?.groupIds).toEqual(['grp_work']);
    expect(
      (await h.search.searchContacts('Ada', { groupId: 'grp_family' })).map((x) => x.contactId),
    ).toEqual(['cnt_ada']);
    expect(await h.search.searchContacts('Grace', { groupId: 'grp_family' })).toEqual([]);
    expect(await h.search.searchContacts('Ada', { groupId: 'grp_empty' })).toEqual([]);
  });

  it('caps targetContactIds at 10, skips fresh ETags, re-hydrates stale detail.etag !== row.etag, and handles single-target 404 without aborting remaining targets', async () => {
    const h = await setup({ capabilities: ['mobile_oauth'] });
    const book1 = makeBook({ id: 'ab_1', name: 'Personal' });

    // Seed:
    // - cnt_1: fresh detail (detail.etag === row.etag === '"etag-1"') -> MUST SKIP
    // - cnt_2: stale detail (detail.etag === '"etag-2-v1"', row.etag updated to '"etag-2-v2"' via sync upsert) -> MUST RE-HYDRATE
    // - cnt_3: 404 on detail fetch -> evicts & fences without stopping cnt_4..cnt_10
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_1', address_book_id: 'ab_1', etag: '"etag-1"' }),
      '"etag-1"',
      { now: '2026-12-20T11:00:00.000Z' },
    );
    await h.store.upsertFromDetail(
      makeContactDetail({
        id: 'cnt_2',
        address_book_id: 'ab_1',
        display_name: 'Old Name',
        etag: '"etag-2-v1"',
      }),
      '"etag-2-v1"',
      { now: '2026-12-20T11:00:00.000Z' },
    );
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_3', address_book_id: 'ab_1', etag: '"etag-3-v1"' }),
      '"etag-3-v1"',
      { now: '2026-12-20T11:00:00.000Z' },
    );

    // Apply sync delta upsert updating row.etag on cnt_2 and cnt_3 while keeping stale detail_json readable offline.
    const coordinator = createSyncReconcileCoordinator({
      cache: h.env.core.cache,
      queue: h.env.core.queue,
      fences: h.env.core.fences,
      storeDelegates: { contacts: h.store.reconcileSyncChanges },
    });
    const syncChanges: StoreSyncChange[] = [
      {
        seq: 1,
        pillar: 'contacts',
        resource_type: 'contact',
        resource_id: 'cnt_2',
        parent_id: 'ab_1',
        op: 'upsert',
        etag: '"etag-2-v2"',
      },
      {
        seq: 2,
        pillar: 'contacts',
        resource_type: 'contact',
        resource_id: 'cnt_3',
        parent_id: 'ab_1',
        op: 'upsert',
        etag: '"etag-3-v2"',
      },
    ];
    await coordinator.reconcileSyncChanges(syncChanges);

    // Confirm precondition: cnt_2 has stale detail (detail.etag !== row.etag).
    const before2 = await h.store.readContact('cnt_2');
    expect(before2?.etag).toBe('"etag-2-v2"');
    expect(before2?.detail?.etag).toBe('"etag-2-v1"');

    const fetchedDetailIds: string[] = [];
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 1, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      const match = /^\/api\/v1\/contacts\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const id = match[1]!;
        fetchedDetailIds.push(id);
        if (id === 'cnt_3') {
          return jsonResponse({ message: 'Not Found' }, { status: 404 });
        }
        const etag = id === 'cnt_2' ? '"etag-2-v2"' : `"etag-${id}-fresh"`;
        return jsonResponse(
          makeContactDetail({
            id,
            address_book_id: 'ab_1',
            display_name: id === 'cnt_2' ? 'Updated Name' : `Contact ${id}`,
            etag,
          }),
          { headers: { ETag: etag } },
        );
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    // Supply 13 unique IDs (plus duplicates and whitespace) -> capped at 10 (cnt_1..cnt_10).
    const targets = [
      ' cnt_1 ',
      'cnt_1',
      'cnt_2',
      'cnt_3',
      'cnt_4',
      'cnt_5',
      'cnt_6',
      'cnt_7',
      'cnt_8',
      'cnt_9',
      'cnt_10',
      'cnt_11',
      'cnt_12',
      'cnt_13',
      '   ',
    ];
    expect(MAX_DELTA_CONTACT_DETAIL_FETCHES).toBe(10);

    const detailStepIds: string[] = [];
    const res = await h.store.prefetchBackground({
      budget: 'short',
      targetContactIds: targets,
      onStep: (step) => {
        if (step.kind === 'detail') {
          detailStepIds.push(step.contactId);
        }
      },
    });

    expect(res.status).toBe('completed');
    // cnt_1 skipped fresh; cnt_2..cnt_10 fetched (9 HTTP calls); cnt_11..cnt_13 excluded by 10-cap.
    expect(fetchedDetailIds).toEqual([
      'cnt_2',
      'cnt_3',
      'cnt_4',
      'cnt_5',
      'cnt_6',
      'cnt_7',
      'cnt_8',
      'cnt_9',
      'cnt_10',
    ]);
    expect(res.detailsSkippedFresh).toBe(1);
    // cnt_3 returned 404 -> evicted, 8 hydrated cleanly.
    expect(res.detailsHydrated).toBe(8);
    expect(detailStepIds).toEqual([
      'cnt_2',
      'cnt_4',
      'cnt_5',
      'cnt_6',
      'cnt_7',
      'cnt_8',
      'cnt_9',
      'cnt_10',
    ]);

    const after2 = await h.store.readContact('cnt_2');
    expect(after2?.detail?.etag).toBe('"etag-2-v2"');
    expect(after2?.detail?.card.display_name).toBe('Updated Name');
    expect(await h.store.readContact('cnt_3')).toBeNull();
    expect(await h.store.readContact('cnt_11')).toBeNull();
  });

  it('supports sign-in warm-up mode (no sweep, no group hydration, bounded detailConcurrency, in-memory + cold SQLite fresh-ETag skip, and stoppedOnDiskFull)', async () => {
    const h = await setup({ capabilities: ['mobile_oauth', 'unified_contacts'] });
    const book1 = makeBook({ id: 'ab_1', name: 'Personal' });
    const book2 = makeBook({ id: 'ab_2', name: 'Work' });
    const grp1 = makeGroup({
      id: 'grp_family',
      address_book_id: 'ab_1',
      name: 'Family',
      member_count: 2,
    });

    const summaries = [1, 2, 3, 4, 5].map((n) =>
      makeContactSummary({
        id: `cnt_${n}`,
        address_book_id: n <= 3 ? 'ab_1' : 'ab_2',
        display_name: `Person ${n}`,
        etag: `"etag-${n}-v1"`,
      }),
    );

    // Seed:
    // - cnt_stale_unobserved: MUST NOT be swept in warm-up mode (`sweepUnobserved: false`)
    // - cnt_2: already fresh in SQLite (`etag-2-v1`) -> skipped on cold launch
    // - cnt_3: stale detail in SQLite (`detail.etag === '"etag-3-old"'`, `row.etag === '"etag-3-v1"'`) -> MUST RE-HYDRATE
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_stale_unobserved', address_book_id: 'ab_1' }),
      '"e-stale"',
      { now: '2026-12-20T10:00:00.000Z' },
    );
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_2', address_book_id: 'ab_1', etag: '"etag-2-v1"' }),
      '"etag-2-v1"',
      { now: '2026-12-20T10:00:00.000Z' },
    );
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_3', address_book_id: 'ab_1', etag: '"etag-3-old"' }),
      '"etag-3-old"',
      { now: '2026-12-20T10:00:00.000Z' },
    );
    const coordinator = createSyncReconcileCoordinator({
      cache: h.env.core.cache,
      queue: h.env.core.queue,
      fences: h.env.core.fences,
      storeDelegates: { contacts: h.store.reconcileSyncChanges },
    });
    await coordinator.reconcileSyncChanges([
      {
        seq: 1,
        pillar: 'contacts',
        resource_type: 'contact',
        resource_id: 'cnt_3',
        parent_id: 'ab_1',
        op: 'upsert',
        etag: '"etag-3-v1"',
      },
    ]);

    let inFlightDetails = 0;
    let maxInFlightDetails = 0;
    const detailGates = new Map<string, ReturnType<typeof createDeferred<void>>>();
    const firstBatchEntered = createDeferred<void>();
    const fetchedIds: string[] = [];

    h.setHandler(async (url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1, book2], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [grp1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_2/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/contacts/index') {
        return jsonResponse({ total_count: 5, sections: [] });
      }
      if (url.pathname === '/api/v1/contacts') {
        return jsonResponse({ items: summaries, has_more: false, next_cursor: null });
      }
      const match = /^\/api\/v1\/contacts\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const id = match[1]!;
        fetchedIds.push(id);
        inFlightDetails += 1;
        if (inFlightDetails > maxInFlightDetails) {
          maxInFlightDetails = inFlightDetails;
        }
        if (fetchedIds.length === 2) {
          firstBatchEntered.resolve();
        }
        const gate = detailGates.get(id);
        if (gate) {
          await gate.promise;
        }
        inFlightDetails -= 1;
        const summary = summaries.find((s) => s.id === id)!;
        return jsonResponse(
          makeContactDetail({
            id,
            address_book_id: summary.address_book_id,
            display_name: summary.display_name,
            etag: summary.etag,
          }),
          { headers: { ETag: summary.etag } },
        );
      }
      throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
    });

    // Gate cnt_3 and cnt_4 (the first two non-skipped contacts: cnt_1 skipped in-memory, cnt_2 skipped in SQLite).
    detailGates.set('cnt_3', createDeferred<void>());
    detailGates.set('cnt_4', createDeferred<void>());

    const warmupPromise = h.store.prefetchBackground({
      budget: 'full',
      sweepUnobserved: false,
      hydrateGroupMemberships: false,
      hydrateAllDetails: true,
      detailConcurrency: 2,
      now: '2026-12-20T12:00:00.000Z',
      isDetailFreshInMemory: (contactId, expectedEtag) =>
        contactId === 'cnt_1' && expectedEtag === '"etag-1-v1"',
    });

    await firstBatchEntered.promise;
    // With detailConcurrency: 2, cnt_5 must NOT start while cnt_3 and cnt_4 are in flight.
    expect(fetchedIds).toEqual(['cnt_3', 'cnt_4']);
    expect(maxInFlightDetails).toBe(2);

    detailGates.get('cnt_3')!.resolve();
    detailGates.get('cnt_4')!.resolve();

    const warmupRes = await warmupPromise;
    expect(warmupRes.status).toBe('completed');
    expect(warmupRes.stoppedOnDiskFull).toBe(false);
    expect(warmupRes.contactsCached).toBe(5);
    expect(warmupRes.detailsSkippedFresh).toBe(2); // cnt_1 (in-memory) + cnt_2 (SQLite)
    expect(warmupRes.detailsHydrated).toBe(3); // cnt_3 (stale detail), cnt_4, cnt_5
    expect(maxInFlightDetails).toBe(2);
    // Group membership endpoint was NEVER called and stale unobserved contact was NOT swept.
    expect(h.bgRequests.some((r) => r.includes('group_id='))).toBe(false);
    expect(await h.store.readContact('cnt_stale_unobserved')).not.toBeNull();
    expect((await h.store.readContact('cnt_3'))?.detail?.etag).toBe('"etag-3-v1"');

    // Disk-full during warm-up detail hydration halts cleanly and reports stoppedOnDiskFull: true.
    detailGates.clear();
    const summariesV2 = summaries.map((s) => ({ ...s, etag: `${s.etag}-v2` }));
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1, book2], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [grp1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_2/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/contacts/index') {
        return jsonResponse({ total_count: 5, sections: [] });
      }
      if (url.pathname === '/api/v1/contacts') {
        return jsonResponse({ items: summariesV2, has_more: false, next_cursor: null });
      }
      const match = /^\/api\/v1\/contacts\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const id = match[1]!;
        // Fail the SQLite transaction right as detail hydration tries to commit.
        h.env.sqlite.failNextTransaction(
          Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
            code: 'SQLITE_FULL',
          }),
        );
        const s = summariesV2.find((x) => x.id === id)!;
        return jsonResponse(
          makeContactDetail({ id, address_book_id: s.address_book_id, etag: s.etag }),
          { headers: { ETag: s.etag } },
        );
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    const diskFullWarmup = await h.store.prefetchBackground({
      budget: 'full',
      sweepUnobserved: false,
      hydrateGroupMemberships: false,
      hydrateAllDetails: true,
      detailConcurrency: 1,
    });
    expect(diskFullWarmup.status).toBe('disk_full');
    expect(diskFullWarmup.stoppedOnDiskFull).toBe(true);
  });

  it('halts cleanly on disk-full (pre-tripped guard, SQLite write, and onStep persistence), respects abort, teardown, stale generation, 401/426, and explicit foreground client', async () => {
    const h = await setup({ capabilities: ['mobile_oauth'] });
    const book1 = makeBook({ id: 'ab_1', name: 'Personal' });
    const grpKeep = makeGroup({ id: 'grp_keep', address_book_id: 'ab_1', name: 'VIPs' });
    const c1 = makeContactSummary({ id: 'cnt_1', address_book_id: 'ab_1', display_name: 'Alice' });

    // Seed cached group & contact for abort/preservation assertions.
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [grpKeep], has_more: false });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    await h.store.fetchGroups([book1], { now: '2026-12-20T11:00:00.000Z' });
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_keep', address_book_id: 'ab_1', display_name: 'Keep Me' }),
      '"e-keep"',
      { now: '2026-12-20T11:00:00.000Z' },
    );

    // 1. Pre-tripped DiskFullGuard makes zero HTTP requests and halts without throwing.
    const tripped = createDiskFullGuard();
    await tripped.run(async () => {
      throw Object.assign(new Error('SQLITE_FULL'), { code: 'SQLITE_FULL' });
    });
    const bgBefore = h.bgRequests.length;
    const preTrippedRes = await h.store.prefetchBackground({ diskFullGuard: tripped });
    expect(preTrippedRes.status).toBe('disk_full');
    expect(preTrippedRes.stoppedOnDiskFull).toBe(true);
    expect(h.bgRequests.length).toBe(bgBefore);

    // 2. onStep throwing SQLITE_FULL halts immediately without throwing.
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      throw new Error(`Should not proceed after onStep disk-full: ${url.pathname}`);
    });
    const stepDiskFullRes = await h.store.prefetchBackground({
      onStep: () => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      },
    });
    expect(stepDiskFullRes.status).toBe('disk_full');
    expect(stepDiskFullRes.stoppedOnDiskFull).toBe(true);

    // 3. Abort during groups preserves cached groups and skips sweep.
    const abortGroupsCtrl = new AbortController();
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        abortGroupsCtrl.abort();
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const abortGroupsRes = await h.store.prefetchBackground({
      budget: 'full',
      signal: abortGroupsCtrl.signal,
      now: '2026-12-20T12:00:00.000Z',
    });
    expect(abortGroupsRes.status).toBe('aborted');
    expect(abortGroupsRes.aborted).toBe(true);
    expect(abortGroupsRes.failedSteps).toEqual([]);
    expect((await h.store.readGroups([book1])).ab_1?.map((g) => g.id)).toEqual(['grp_keep']);
    expect(await h.store.readContact('cnt_keep')).not.toBeNull();

    // 4. Abort during list pagination skips sweep.
    const abortListCtrl = new AbortController();
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [grpKeep], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 1, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        abortListCtrl.abort();
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const abortListRes = await h.store.prefetchBackground({
      budget: 'full',
      signal: abortListCtrl.signal,
      now: '2026-12-20T12:00:00.000Z',
    });
    expect(abortListRes.status).toBe('aborted');
    expect(abortListRes.aborted).toBe(true);
    expect(await h.store.readContact('cnt_keep')).not.toBeNull();

    // 5. Stale rebuild generation stops immediately and skips sweep.
    const genGate = createDeferred<void>();
    const genEntered = createDeferred<void>();
    h.setHandler(async (url) => {
      if (url.pathname === '/api/v1/address-books') {
        genEntered.resolve();
        await genGate.promise;
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      throw new Error(`Should not proceed after generation bump: ${url.pathname}`);
    });
    const genPromise = h.store.prefetchBackground({
      budget: 'full',
      now: '2026-12-20T12:00:00.000Z',
    });
    await genEntered.promise;
    await h.env.cache.rebuild();
    genGate.resolve();
    const genRes = await genPromise;
    expect(genRes.status).toBe('stale_generation');
    expect(await h.store.readAddressBooks()).toEqual([]);

    // 6. HTTP 401 -> unauthorized; HTTP 426 -> app_too_old + onAppTooOld callback.
    h.setHandler(() => jsonResponse({ message: 'Unauthorized' }, { status: 401 }));
    const unauthRes = await h.store.prefetchBackground({ budget: 'short' });
    expect(unauthRes.status).toBe('unauthorized');

    const appTooOldCalls: unknown[] = [];
    h.setHandler(() =>
      jsonResponse(
        { code: 'app_too_old', min_mobile_protocol_revision: 99, detail: 'Update required' },
        { status: 426 },
      ),
    );
    const tooOldRes = await h.store.prefetchBackground({
      budget: 'short',
      onAppTooOld: (details) => {
        appTooOldCalls.push(details);
      },
    });
    expect(tooOldRes.status).toBe('app_too_old');
    expect(appTooOldCalls).toHaveLength(1);

    // 7. Explicit client: 'foreground' uses apiClient instead of backgroundApiClient.
    h.fgRequests.length = 0;
    h.bgRequests.length = 0;
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 1, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        return jsonResponse({ items: [c1], has_more: false, next_cursor: null });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const fgRes = await h.store.prefetchBackground({
      budget: 'short',
      client: 'foreground',
    });
    expect(fgRes.status).toBe('completed');
    expect(h.fgRequests.length).toBeGreaterThan(0);
    expect(h.bgRequests).toEqual([]);

    // 8. Session teardown signal aborts an in-flight prefetch cleanly.
    const teardownGate = createDeferred<void>();
    const teardownEntered = createDeferred<void>();
    h.setHandler(async (url) => {
      if (url.pathname === '/api/v1/address-books') {
        teardownEntered.resolve();
        await teardownGate.promise;
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      throw new Error(`Should not proceed after teardown: ${url.pathname}`);
    });
    const teardownRun = h.store.prefetchBackground({ budget: 'full' });
    await teardownEntered.promise;
    const teardownDone = h.env.runSessionTeardown();
    teardownGate.resolve();
    const [teardownRes] = await Promise.all([teardownRun, teardownDone]);
    expect(teardownRes.status).toBe('aborted');
    expect(teardownRes.aborted).toBe(true);
  });

  it('completes a multi-page run with minimum latestSeq across pages, contiguous pageParams, and post-sweep preservation (M1, L7)', async () => {
    const h = await setup({ capabilities: ['mobile_oauth'] });
    const book1 = makeBook({ id: 'ab_1', name: 'Personal' });
    const c1 = makeContactSummary({
      id: 'cnt_p1',
      address_book_id: 'ab_1',
      display_name: 'Alice Page1',
      first_name: 'Alice',
      last_name: 'Page1',
    });
    const c2 = makeContactSummary({
      id: 'cnt_p2',
      address_book_id: 'ab_1',
      display_name: 'Zoe Page2',
      first_name: 'Zoe',
      last_name: 'Page2',
    });

    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_stale', address_book_id: 'ab_1', display_name: 'Stale Gone' }),
      '"e-stale"',
      { now: '2026-12-20T11:00:00.000Z' },
    );

    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 2, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return jsonResponse(
            { items: [c1], has_more: true, next_cursor: 'cursor-2' },
            { headers: { 'X-Outpost-Latest-Seq': '10' } },
          );
        }
        if (cursor === 'cursor-2') {
          return jsonResponse(
            { items: [c2], has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '12' } },
          );
        }
      }
      throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
    });

    const listSteps: Extract<ContactsPrefetchStepEvent, { readonly kind: 'list' }>[] = [];
    const res = await h.store.prefetchBackground({
      budget: 'full',
      now: '2026-12-20T12:00:00.000Z',
      onStep: (step) => {
        if (step.kind === 'list') {
          listSteps.push(step);
        }
      },
    });

    expect(res.status).toBe('completed');
    expect(res.contactsCached).toBe(2);
    expect(listSteps).toHaveLength(1);
    expect(listSteps[0]!.pages).toHaveLength(2);
    expect(listSteps[0]!.pages[0]!.items.map((x) => x.id)).toEqual(['cnt_p1']);
    expect(listSteps[0]!.pages[1]!.items.map((x) => x.id)).toEqual(['cnt_p2']);
    expect(listSteps[0]!.pageParams).toEqual([null, 'cursor-2']);
    expect(listSteps[0]!.latestSeq).toBe('10');
    expect(await h.store.readContact('cnt_p1')).not.toBeNull();
    expect(await h.store.readContact('cnt_p2')).not.toBeNull();
    expect(await h.store.readContact('cnt_stale')).toBeNull();
  });

  it('prevents background group hydration from undoing concurrent user projectGroupMembership edits (empty and non-empty groups) and records non-disk group-member write errors (M2, L2)', async () => {
    const h = await setup({ capabilities: ['mobile_oauth'] });
    const book1 = makeBook({ id: 'ab_1', name: 'Personal' });
    const grpEmpty = makeGroup({
      id: 'grp_empty',
      address_book_id: 'ab_1',
      name: 'Empty Now Edited',
      member_count: 0,
    });
    const grpTeam = makeGroup({
      id: 'grp_team',
      address_book_id: 'ab_1',
      name: 'Team',
      member_count: 1,
    });
    const grpFail = makeGroup({
      id: 'grp_fail',
      address_book_id: 'ab_1',
      name: 'Failing Write',
      member_count: 0,
    });

    const ada = makeContactSummary({
      id: 'cnt_ada',
      address_book_id: 'ab_1',
      display_name: 'Ada Lovelace',
    });
    const grace = makeContactSummary({
      id: 'cnt_grace',
      address_book_id: 'ab_1',
      display_name: 'Grace Hopper',
    });

    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_ada', address_book_id: 'ab_1', display_name: 'Ada Lovelace' }),
      '"e-ada"',
      { now: '2026-12-20T11:00:00.000Z' },
    );
    await h.store.upsertFromDetail(
      makeContactDetail({ id: 'cnt_grace', address_book_id: 'ab_1', display_name: 'Grace Hopper' }),
      '"e-grace"',
      { now: '2026-12-20T11:00:00.000Z' },
    );

    const groupsReturned = createDeferred<void>();
    const listGate = createDeferred<void>();
    const teamPageEntered = createDeferred<void>();
    const teamPageGate = createDeferred<void>();

    h.setHandler(async (url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [grpEmpty, grpTeam, grpFail], has_more: false });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 2, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        const groupId = url.searchParams.get('group_id');
        if (groupId === 'grp_team') {
          teamPageEntered.resolve();
          await teamPageGate.promise;
          // Server returns stale snapshot [ada] from before user added grace to grp_team.
          return jsonResponse({ items: [ada], has_more: false, next_cursor: null });
        }
        groupsReturned.resolve();
        await listGate.promise;
        return jsonResponse({ items: [ada, grace], has_more: false, next_cursor: null });
      }
      throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
    });

    const runPromise = h.store.prefetchBackground({
      budget: 'full',
      now: '2026-12-20T12:00:00.000Z',
    });

    // Wait until fetchGroups returned member_count: 0 for grp_empty, then user interactively adds ada to grp_empty.
    await groupsReturned.promise;
    await h.store.projectGroupMembership('grp_empty', ['cnt_ada'], 'add', {
      addressBookId: 'ab_1',
    });
    listGate.resolve();

    // Wait until grp_team hydration HTTP fetch is in flight, then user interactively adds grace to grp_team.
    await teamPageEntered.promise;
    await h.store.projectGroupMembership('grp_team', ['cnt_grace'], 'add', {
      addressBookId: 'ab_1',
    });
    // Also inject a non-disk SQLite error on the next transaction (which will be grp_fail's setGroupMembers).
    h.env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));
    teamPageGate.resolve();

    const res = await runPromise;
    expect(res.status).toBe('failed');
    expect(res.stoppedOnDiskFull).toBe(false);
    expect(res.failedSteps).toContain('group_members:grp_fail');
    // Neither concurrent user edit was undone by background group hydration!
    expect((await h.store.readContact('cnt_ada'))?.groupIds).toEqual(['grp_empty']);
    expect((await h.store.readContact('cnt_grace'))?.groupIds).toEqual(['grp_team']);
    expect(
      (await h.search.searchContacts('Ada', { groupId: 'grp_empty' })).map((x) => x.contactId),
    ).toEqual(['cnt_ada']);
    expect(
      (await h.search.searchContacts('Grace', { groupId: 'grp_team' })).map((x) => x.contactId),
    ).toEqual(['cnt_grace']);
  });

  it('emits already-committed pages when a scope stops early (abort / 401), keeps fenced interior pages contiguous without cursor gaps, and isolates non-disk onStep / isDetailFreshInMemory throws (L3, L4, L6)', async () => {
    const h = await setup({ capabilities: ['mobile_oauth'] });
    const book1 = makeBook({ id: 'ab_1', name: 'Personal' });
    const c1 = makeContactSummary({ id: 'cnt_1', address_book_id: 'ab_1', display_name: 'One' });
    const c2 = makeContactSummary({
      id: 'cnt_2_fenced',
      address_book_id: 'ab_1',
      display_name: 'Two Fenced',
    });
    const c3 = makeContactSummary({ id: 'cnt_3', address_book_id: 'ab_1', display_name: 'Three' });

    // 1. L3: Page 1 commits, page 2 aborts -> list step still emits page 1.
    const abortCtrl = new AbortController();
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 2, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        if (!url.searchParams.get('cursor')) {
          return jsonResponse(
            { items: [c1], has_more: true, next_cursor: 'cur_2' },
            { headers: { 'X-Outpost-Latest-Seq': '20' } },
          );
        }
        abortCtrl.abort();
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const earlyAbortLists: Extract<ContactsPrefetchStepEvent, { readonly kind: 'list' }>[] = [];
    const earlyAbortRes = await h.store.prefetchBackground({
      budget: 'short',
      signal: abortCtrl.signal,
      onStep: (step) => {
        if (step.kind === 'list') {
          earlyAbortLists.push(step);
        }
      },
    });
    expect(earlyAbortRes.status).toBe('aborted');
    expect(earlyAbortLists).toHaveLength(1);
    expect(earlyAbortLists[0]!.pages.map((p) => p.items.map((x) => x.id))).toEqual([['cnt_1']]);
    expect(earlyAbortLists[0]!.pageParams).toEqual([null]);

    // 2. L4: 3-page scope where interior page 2 has only a fenced contact -> pages/pageParams stay contiguous
    //    with an empty items array on page 2 and zero leaked fenced items.
    const p2Entered = createDeferred<void>();
    const p2Gate = createDeferred<void>();
    h.setHandler(async (url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 3, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return jsonResponse({ items: [c1], has_more: true, next_cursor: 'c2' });
        }
        if (cursor === 'c2') {
          p2Entered.resolve();
          await p2Gate.promise;
          return jsonResponse({ items: [c2], has_more: true, next_cursor: 'c3' });
        }
        if (cursor === 'c3') {
          return jsonResponse({ items: [c3], has_more: false, next_cursor: null });
        }
      }
      throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
    });
    const contiguousLists: Extract<ContactsPrefetchStepEvent, { readonly kind: 'list' }>[] = [];
    const contiguousPromise = h.store.prefetchBackground({
      budget: 'full',
      onStep: (step) => {
        if (step.kind === 'list') {
          contiguousLists.push(step);
        }
      },
    });
    await p2Entered.promise;
    h.env.core.fences.fenceId('contacts', 'cnt_2_fenced');
    p2Gate.resolve();
    const contiguousRes = await contiguousPromise;
    expect(contiguousRes.status).toBe('completed');
    expect(contiguousLists).toHaveLength(1);
    expect(contiguousLists[0]!.pageParams).toEqual([null, 'c2', 'c3']);
    expect(contiguousLists[0]!.pages.map((p) => p.items.map((x) => x.id))).toEqual([
      ['cnt_1'],
      [],
      ['cnt_3'],
    ]);
    expect(contiguousLists[0]!.pages[1]!.next_cursor).toBe('c3');

    // 3. L6: Non-disk onStep errors record failedSteps consistently and continue; throwing isDetailFreshInMemory
    //    never crashes sibling warm-up workers.
    h.setHandler((url) => {
      if (url.pathname === '/api/v1/address-books') {
        return jsonResponse({ items: [book1], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/groups') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts/index') {
        return jsonResponse({ total_count: 2, sections: [] });
      }
      if (url.pathname === '/api/v1/address-books/ab_1/contacts') {
        return jsonResponse({ items: [c1, c3], has_more: false, next_cursor: null });
      }
      const match = /^\/api\/v1\/contacts\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const id = match[1]!;
        return jsonResponse(
          makeContactDetail({ id, address_book_id: 'ab_1', etag: `"fresh-${id}"` }),
          { headers: { ETag: `"fresh-${id}"` } },
        );
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    const seenKinds: ContactsPrefetchStepEvent['kind'][] = [];
    const l6Res = await h.store.prefetchBackground({
      budget: 'full',
      sweepUnobserved: false,
      hydrateGroupMemberships: false,
      hydrateAllDetails: true,
      detailConcurrency: 2,
      isDetailFreshInMemory: (contactId) => {
        if (contactId === 'cnt_1') {
          throw new Error('corrupt in-memory cache');
        }
        return false;
      },
      onStep: (step) => {
        seenKinds.push(step.kind);
        if (step.kind === 'address_books' || step.kind === 'index') {
          throw new Error(`non-disk bridge failure on ${step.kind}`);
        }
      },
    });
    expect(l6Res.status).toBe('failed');
    expect(l6Res.stoppedOnDiskFull).toBe(false);
    expect(l6Res.failedSteps).toContain('address_books');
    expect(l6Res.failedSteps).toContain('index:ab_1');
    // Subsequent steps still ran and sibling worker hydrated cnt_3 cleanly despite cnt_1 throwing in isDetailFreshInMemory!
    expect(seenKinds).toEqual(['address_books', 'groups', 'index', 'list', 'detail']);
    expect(l6Res.detailsHydrated).toBe(1);
    expect((await h.store.readContact('cnt_3'))?.detail?.etag).toBe('"fresh-cnt_3"');
  });
});
