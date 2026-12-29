import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import { createUserCacheStore } from './idb-store';
import {
  contactCardQueryKey,
  contactsBooksQueryKey,
  contactsWindowQueryKey,
  createContactsWarmupTasks,
  isContactTrashedForWarmup,
  markContactsTrashedForWarmup,
} from './prefetch-contacts';
import { createFakeIndexedDB } from './test-idb';
import type { UserCacheStore } from './types';
import {
  createWarmupScheduler,
  type CapabilitiesData,
  type IdleWindowLike,
  type PreferencesData,
} from './warmup';

function jsonOK<T>(data: T, headers?: Record<string, string>) {
  return {
    data,
    error: undefined,
    response: new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
    }),
  };
}

function jsonNotFound() {
  return {
    data: undefined,
    error: { title: 'Not Found', status: 404 },
    response: new Response(JSON.stringify({ title: 'Not Found', status: 404 }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    }),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createImmediateWindow(): IdleWindowLike {
  return {
    requestAnimationFrame(cb) {
      queueMicrotask(() => cb(16));
      return 1;
    },
    cancelAnimationFrame() {},
    requestIdleCallback(cb) {
      queueMicrotask(() => cb({ didTimeout: false, timeRemaining: () => 50 }));
      return 1;
    },
    cancelIdleCallback() {},
    setTimeout(cb: () => void) {
      queueMicrotask(cb);
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout() {},
  };
}

function createScheduler(userID: string, queryClient: QueryClient, store: UserCacheStore) {
  const caps = {
    features: { mail: true, calendar: true, contacts: true, drive: true },
    capabilities: [],
  } as unknown as CapabilitiesData;
  const prefs = {
    calendar_timezone: 'UTC',
    calendar_birthdays_enabled: true,
    calendar_birthdays_visible: true,
    mail_conversation_grouping: true,
    show_hidden_files: false,
    notes_sort: 'modified',
  } as PreferencesData;

  return createWarmupScheduler({
    userID,
    queryClient,
    activeApp: 'contacts',
    getStore: () => store,
    getCapabilities: () => caps,
    getPreferences: () => prefs,
    window: createImmediateWindow(),
    navigator: { connection: { saveData: false, effectiveType: '4g' } },
    initialTasks: createContactsWarmupTasks(),
  });
}

describe('Contacts warmup trashed-contact handling', () => {
  let getSpy: ReturnType<typeof vi.spyOn>;
  const stores: UserCacheStore[] = [];

  async function openStore(userID: string): Promise<UserCacheStore> {
    const store = createUserCacheStore({ userID, indexedDB: createFakeIndexedDB().factory });
    await store.open();
    stores.push(store);
    return store;
  }

  beforeEach(() => {
    getSpy = vi.spyOn(apiClient, 'GET');
  });

  afterEach(() => {
    getSpy.mockRestore();
    while (stores.length > 0) stores.pop()?.close();
  });

  it('skips background card GETs for a trashed contact ID even while contactsWindowQueryKey still holds it, and allows a later warmup run to warm it after restore', async () => {
    const userID = 'usr_trash_skip';
    const qc = new QueryClient();
    const store = await openStore(userID);

    // Seed books and directory cache (simulating the window before list refetch completes).
    qc.setQueryData(contactsBooksQueryKey(userID), {
      pages: [{ items: [{ id: 'book_1', name: 'Friends', writable: true }], next_cursor: null }],
      pageParams: [undefined],
    });
    qc.setQueryData(contactsWindowQueryKey(userID, 'book_1'), {
      pages: [
        {
          items: [
            {
              id: 'cnt_ada',
              address_book_id: 'book_1',
              first_name: 'Ada',
              last_name: 'Lovelace',
              etag: 'e1',
            },
            {
              id: 'cnt_grace',
              address_book_id: 'book_1',
              first_name: 'Grace',
              last_name: 'Hopper',
              etag: 'e2',
            },
          ],
          next_cursor: null,
          has_more: false,
        },
      ],
      pageParams: [undefined],
    });

    markContactsTrashedForWarmup(qc, userID, ['cnt_ada'], true);
    expect(isContactTrashedForWarmup(qc, userID, 'cnt_ada')).toBe(true);

    const cardRequests: string[] = [];
    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { path?: Record<string, string> } },
    ) => {
      if (path === '/api/v1/address-books/{id}/groups') {
        return jsonOK({ items: [], next_cursor: null });
      }
      if (path === '/api/v1/address-books/{id}/contacts/index') {
        return jsonOK({ total_count: 2, sections: [] });
      }
      if (path === '/api/v1/contacts/{id}') {
        const id = init?.params?.path?.id ?? '';
        cardRequests.push(id);
        return jsonOK(
          {
            id,
            address_book_id: 'book_1',
            first_name: id === 'cnt_ada' ? 'Ada' : 'Grace',
            last_name: 'Test',
            details: [],
          },
          { ETag: `"etag-${id}"` },
        );
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    const scheduler = createScheduler(userID, qc, store);
    scheduler.start();
    await scheduler.whenIdle();
    scheduler.stop();

    expect(cardRequests).toEqual(['cnt_grace']);
    expect(qc.getQueryData(contactCardQueryKey(userID, 'cnt_ada'))).toBeUndefined();
    expect(qc.getQueryData(contactCardQueryKey(userID, 'cnt_grace'))).toBeDefined();
    expect(await store.getRecord('contacts', 'contact', 'cnt_ada')).toBeUndefined();
    expect(await store.getRecord('contacts', 'contact', 'cnt_grace')).toBeDefined();

    // After Undo / restore clears the trashed marker, subsequent warmup fetches Ada again.
    markContactsTrashedForWarmup(qc, userID, ['cnt_ada'], false);
    expect(isContactTrashedForWarmup(qc, userID, 'cnt_ada')).toBe(false);

    const schedulerAfterRestore = createScheduler(userID, qc, store);
    schedulerAfterRestore.start();
    await schedulerAfterRestore.whenIdle();
    schedulerAfterRestore.stop();

    expect(cardRequests).toEqual(['cnt_grace', 'cnt_ada']);
    expect(qc.getQueryData(contactCardQueryKey(userID, 'cnt_ada'))).toBeDefined();
  });

  it('skips an already-enqueued card task when the contact is trashed before the card task runs', async () => {
    const userID = 'usr_trash_mid_queue';
    const qc = new QueryClient();
    const store = await openStore(userID);

    const cardRequests: string[] = [];
    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { path?: Record<string, string> } },
    ) => {
      if (path === '/api/v1/address-books') {
        return jsonOK({
          items: [{ id: 'book_1', name: 'Friends', writable: true }],
          next_cursor: null,
        });
      }
      if (path === '/api/v1/address-books/{id}/groups') {
        return jsonOK({ items: [], next_cursor: null });
      }
      if (path === '/api/v1/address-books/{id}/contacts/index') {
        return jsonOK({ total_count: 2, sections: [] });
      }
      if (path === '/api/v1/address-books/{id}/contacts') {
        return jsonOK({
          items: [
            {
              id: 'cnt_first',
              address_book_id: 'book_1',
              first_name: 'Ada',
              last_name: 'Lovelace',
              etag: 'e1',
            },
            {
              id: 'cnt_second',
              address_book_id: 'book_1',
              first_name: 'Grace',
              last_name: 'Hopper',
              etag: 'e2',
            },
          ],
          next_cursor: null,
          has_more: false,
        });
      }
      if (path === '/api/v1/contacts/{id}') {
        const id = init?.params?.path?.id ?? '';
        cardRequests.push(id);
        // While the first card is being fetched (both cards are already enqueued), trash the second contact.
        if (id === 'cnt_first') {
          markContactsTrashedForWarmup(qc, userID, ['cnt_second'], true);
        }
        return jsonOK(
          { id, address_book_id: 'book_1', first_name: id, last_name: 'Test', details: [] },
          { ETag: `"etag-${id}"` },
        );
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    const scheduler = createScheduler(userID, qc, store);
    scheduler.start();
    await scheduler.whenIdle();
    scheduler.stop();

    expect(cardRequests).toEqual(['cnt_first']);
    expect(qc.getQueryData(contactCardQueryKey(userID, 'cnt_first'))).toBeDefined();
    expect(qc.getQueryData(contactCardQueryKey(userID, 'cnt_second'))).toBeUndefined();
  });

  it('tolerates a 404 when a background card GET was already in flight across the delete boundary', async () => {
    const userID = 'usr_trash_inflight_404';
    const qc = new QueryClient();
    const store = await openStore(userID);

    const adaInFlight = deferred<ReturnType<typeof jsonNotFound>>();
    const adaStarted = deferred<void>();
    const cardRequests: string[] = [];

    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { path?: Record<string, string> } },
    ) => {
      if (path === '/api/v1/address-books') {
        return jsonOK({
          items: [{ id: 'book_1', name: 'Friends', writable: true }],
          next_cursor: null,
        });
      }
      if (path === '/api/v1/address-books/{id}/groups') {
        return jsonOK({ items: [], next_cursor: null });
      }
      if (path === '/api/v1/address-books/{id}/contacts/index') {
        return jsonOK({ total_count: 2, sections: [] });
      }
      if (path === '/api/v1/address-books/{id}/contacts') {
        return jsonOK({
          items: [
            {
              id: 'cnt_ada',
              address_book_id: 'book_1',
              first_name: 'Ada',
              last_name: 'Lovelace',
              etag: 'e1',
            },
            {
              id: 'cnt_grace',
              address_book_id: 'book_1',
              first_name: 'Grace',
              last_name: 'Hopper',
              etag: 'e2',
            },
          ],
          next_cursor: null,
          has_more: false,
        });
      }
      if (path === '/api/v1/contacts/{id}') {
        const id = init?.params?.path?.id ?? '';
        cardRequests.push(id);
        if (id === 'cnt_ada') {
          adaStarted.resolve();
          return adaInFlight.promise;
        }
        return jsonOK(
          { id, address_book_id: 'book_1', first_name: 'Grace', last_name: 'Hopper', details: [] },
          { ETag: '"etag-grace"' },
        );
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    const scheduler = createScheduler(userID, qc, store);
    scheduler.start();
    await adaStarted.promise;

    // Contact is trashed while the background GET is already in flight and the server answers 404.
    markContactsTrashedForWarmup(qc, userID, ['cnt_ada'], true);
    adaInFlight.resolve(jsonNotFound());

    await scheduler.whenIdle();
    scheduler.stop();

    expect(cardRequests).toEqual(['cnt_ada', 'cnt_grace']);
    expect(qc.getQueryData(contactCardQueryKey(userID, 'cnt_ada'))).toBeUndefined();
    expect(qc.getQueryData(contactCardQueryKey(userID, 'cnt_grace'))).toBeDefined();
  });

  it('drops a stale 200 card response if the contact was trashed while the background GET was in flight', async () => {
    const userID = 'usr_trash_inflight_200';
    const qc = new QueryClient();
    const store = await openStore(userID);

    const adaInFlight = deferred<ReturnType<typeof jsonOK>>();
    const adaStarted = deferred<void>();

    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { path?: Record<string, string> } },
    ) => {
      if (path === '/api/v1/address-books') {
        return jsonOK({
          items: [{ id: 'book_1', name: 'Friends', writable: true }],
          next_cursor: null,
        });
      }
      if (path === '/api/v1/address-books/{id}/groups') {
        return jsonOK({ items: [], next_cursor: null });
      }
      if (path === '/api/v1/address-books/{id}/contacts/index') {
        return jsonOK({ total_count: 1, sections: [] });
      }
      if (path === '/api/v1/address-books/{id}/contacts') {
        return jsonOK({
          items: [
            {
              id: 'cnt_ada',
              address_book_id: 'book_1',
              first_name: 'Ada',
              last_name: 'Lovelace',
              etag: 'e1',
            },
          ],
          next_cursor: null,
          has_more: false,
        });
      }
      if (path === '/api/v1/contacts/{id}') {
        const id = init?.params?.path?.id ?? '';
        if (id === 'cnt_ada') {
          adaStarted.resolve();
          return adaInFlight.promise;
        }
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    const scheduler = createScheduler(userID, qc, store);
    scheduler.start();
    await adaStarted.promise;

    markContactsTrashedForWarmup(qc, userID, ['cnt_ada'], true);
    adaInFlight.resolve(
      jsonOK(
        {
          id: 'cnt_ada',
          address_book_id: 'book_1',
          first_name: 'Ada',
          last_name: 'Lovelace',
          details: [],
        },
        { ETag: '"etag-ada"' },
      ),
    );

    await scheduler.whenIdle();
    scheduler.stop();

    expect(qc.getQueryData(contactCardQueryKey(userID, 'cnt_ada'))).toBeUndefined();
    const stored = await store.getRecord('contacts', 'contact', 'cnt_ada');
    // Directory wrote core_metadata before trash; detail tier must not be written after trash.
    expect(stored?.tier).not.toBe('detail');
  });

  it('strips contacts trashed mid-warmup from the committed contactsWindowQueryKey pages', async () => {
    const userID = 'usr_trash_mid_window';
    const qc = new QueryClient();
    const store = await openStore(userID);

    const page2Gate = deferred<ReturnType<typeof jsonOK>>();
    const page2Started = deferred<void>();

    getSpy.mockImplementation((async (
      path: string,
      init?: { params?: { query?: { cursor?: string } } },
    ) => {
      if (path === '/api/v1/address-books') {
        return jsonOK({
          items: [{ id: 'book_1', name: 'Friends', writable: true }],
          next_cursor: null,
        });
      }
      if (path === '/api/v1/address-books/{id}/groups') {
        return jsonOK({ items: [], next_cursor: null });
      }
      if (path === '/api/v1/address-books/{id}/contacts/index') {
        return jsonOK({ total_count: 2, sections: [] });
      }
      if (path === '/api/v1/address-books/{id}/contacts') {
        if (!init?.params?.query?.cursor) {
          return jsonOK({
            items: [
              {
                id: 'cnt_ada',
                address_book_id: 'book_1',
                first_name: 'Ada',
                last_name: 'Lovelace',
                etag: 'e1',
              },
            ],
            next_cursor: 'cur_2',
            has_more: true,
          });
        }
        page2Started.resolve();
        return page2Gate.promise;
      }
      if (path === '/api/v1/contacts/{id}') {
        return jsonOK({
          id: 'cnt_grace',
          address_book_id: 'book_1',
          first_name: 'Grace',
          last_name: 'Hopper',
          details: [],
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    }) as never);

    const scheduler = createScheduler(userID, qc, store);
    scheduler.start();
    await page2Started.promise;

    // Trash Ada after page 1 was fetched but before page 2 completes and commits the window.
    markContactsTrashedForWarmup(qc, userID, ['cnt_ada'], true);
    page2Gate.resolve(
      jsonOK({
        items: [
          {
            id: 'cnt_grace',
            address_book_id: 'book_1',
            first_name: 'Grace',
            last_name: 'Hopper',
            etag: 'e2',
          },
        ],
        next_cursor: null,
        has_more: false,
      }),
    );

    await scheduler.whenIdle();
    scheduler.stop();

    const committed = qc.getQueryData<{ pages: Array<{ items: Array<{ id: string }> }> }>(
      contactsWindowQueryKey(userID, 'book_1'),
    );
    const committedIDs = committed?.pages.flatMap((p) => p.items.map((c) => c.id)) ?? [];
    expect(committedIDs).toEqual(['cnt_grace']);
  });
});
