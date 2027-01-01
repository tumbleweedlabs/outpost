import { QueryClient, type QueryKey } from '@tanstack/react-query';

import { createTestMobileAppStores } from '@/core/runtime/test-harness';
import type { ContactsBackgroundPrefetchOptions, ContactsBackgroundPrefetchResult } from '@/stores';
import { runContactsWarmupPrefetch } from '@/sync/contacts-background-prefetch';

import {
  contactsQueryKeys,
  type AddressBook,
  type ContactDetail,
  type ContactSummary,
  type GroupSummary,
} from './contacts-queries';

describe('runContactsWarmupPrefetch adapter smoke (#1732)', () => {
  it('delegates warm-up options to stores.contacts.prefetchBackground, bridges step snapshots into QueryClient + onPersistQueryKey, and checks in-memory ETag freshness', async () => {
    const book: AddressBook = {
      id: 'ab_1',
      name: 'Personal',
      slug: 'personal',
      writable: true,
      photos_writable: true,
      dav_exposed: true,
      contact_count: 1,
      color: '#3b82f6',
    };
    const group: GroupSummary = {
      id: 'grp_1',
      address_book_id: 'ab_1',
      name: 'Core Team',
      member_count: 1,
      etag: '"g1"',
    };
    const summary: ContactSummary = {
      id: 'cnt_1',
      address_book_id: 'ab_1',
      display_name: 'Alice Rivera',
      first_name: 'Alice',
      last_name: 'Rivera',
      organization: '',
      email: 'alice@example.com',
      etag: 'etag_1',
    };
    const detail: ContactDetail = {
      ...summary,
      has_photo: false,
      details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'alice@example.com' }],
    };

    const queryClient = new QueryClient();
    const persistedKeys: QueryKey[] = [];
    const expectedResult: ContactsBackgroundPrefetchResult = {
      status: 'completed',
      booksCount: 1,
      groupsCount: 1,
      contactsCached: 1,
      detailsHydrated: 1,
      detailsSkippedFresh: 0,
      stoppedOnDiskFull: false,
      aborted: false,
      failedSteps: [],
    };

    let capturedOptions: ContactsBackgroundPrefetchOptions | undefined;
    const prefetchBackground = jest.fn(async (opts?: ContactsBackgroundPrefetchOptions) => {
      capturedOptions = opts;
      await opts?.onStep?.({ kind: 'address_books', books: [book], latestSeq: null });
      await opts?.onStep?.({
        kind: 'groups',
        bookIdsKey: 'ab_1',
        groupsByBook: { ab_1: [group] },
        failedBookIds: [],
        latestSeq: null,
      });
      await opts?.onStep?.({
        kind: 'index',
        scope: { kind: 'book', bookId: 'ab_1' },
        scopeKey: 'ab_1',
        sort: 'first',
        groupId: null,
        index: {
          total_count: 1,
          sections: [{ letter: 'A', count: 1, offset: 0, start_cursor: 'cur_a' }],
        },
        latestSeq: null,
      });
      await opts?.onStep?.({
        kind: 'list',
        scope: { kind: 'book', bookId: 'ab_1' },
        scopeKey: 'ab_1',
        sort: 'first',
        groupId: null,
        pages: [{ items: [summary], has_more: false, next_cursor: null }],
        pageParams: [null],
        latestSeq: null,
      });
      await opts?.onStep?.({
        kind: 'detail',
        contactId: 'cnt_1',
        detail: { card: detail, etag: 'etag_1' },
        latestSeq: null,
      });
      return expectedResult;
    });

    const stores = createTestMobileAppStores({
      contacts: { prefetchBackground },
    });

    const controller = new AbortController();
    const result = await runContactsWarmupPrefetch({
      stores,
      queryClient,
      hasUnifiedContacts: true,
      detailConcurrency: 2,
      maxPagesPerScope: 10,
      signal: controller.signal,
      onPersistQueryKey: async (key) => {
        persistedKeys.push(key);
      },
    });

    expect(result).toEqual(expectedResult);
    expect(prefetchBackground).toHaveBeenCalledTimes(1);
    expect(capturedOptions).toMatchObject({
      budget: 'full',
      maxPagesPerScope: 10,
      hasUnifiedContacts: true,
      sweepUnobserved: false,
      hydrateGroupMemberships: false,
      hydrateAllDetails: true,
      detailConcurrency: 2,
      signal: controller.signal,
    });

    // QueryClient receives all 5 bridged snapshot kinds.
    expect(queryClient.getQueryData(contactsQueryKeys.addressBooks())).toEqual([book]);
    expect(queryClient.getQueryData(contactsQueryKeys.groups('ab_1'))).toEqual({ ab_1: [group] });
    expect(queryClient.getQueryData(contactsQueryKeys.index('ab_1', 'first', null))).toEqual({
      total_count: 1,
      sections: [{ letter: 'A', count: 1, offset: 0, start_cursor: 'cur_a' }],
    });
    expect(queryClient.getQueryData(contactsQueryKeys.list('ab_1', 'first', null, null))).toEqual({
      pages: [{ items: [summary], has_more: false, next_cursor: null }],
      pageParams: [null],
    });
    expect(queryClient.getQueryData(contactsQueryKeys.detail('cnt_1'))).toEqual({
      card: detail,
      etag: 'etag_1',
    });

    // Compact launch snapshots persist books/groups/index/list, never full detail payloads.
    expect(persistedKeys).toEqual([
      contactsQueryKeys.addressBooks(),
      contactsQueryKeys.groups('ab_1'),
      contactsQueryKeys.index('ab_1', 'first', null),
      contactsQueryKeys.list('ab_1', 'first', null, null),
    ]);

    // In-memory freshness helper matches cached detail ETag cleanly.
    expect(capturedOptions?.isDetailFreshInMemory?.('cnt_1', 'etag_1')).toBe(true);
    expect(capturedOptions?.isDetailFreshInMemory?.('cnt_1', 'etag_2')).toBe(false);
    expect(capturedOptions?.isDetailFreshInMemory?.('cnt_missing', 'etag_1')).toBe(false);
    expect(capturedOptions?.isDetailFreshInMemory?.('cnt_1', null)).toBe(false);

    queryClient.clear();
  });
});
