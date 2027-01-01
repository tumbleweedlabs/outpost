import { APIError, type OutpostApiClient } from '@outpost/api-client';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import {
  createStaticWorkspaceRuntime,
  WorkspaceRuntimeProvider,
  type MobileAppStores,
} from '@/core';
import { createTestMobileAppStores } from '@/core/runtime/test-harness';
import { openInAppLink, OverlayDetailHost } from '@/navigation';
import type {
  ContactsReadThroughStore,
  ContactsStoreFetchResult,
  FetchContactGroupsData,
} from '@/stores';
import { ThemeProvider } from '@/theme';

import { ContactDetailPane, registerContactsOverlayRenderer } from './ContactDetailPane';
import { ContactsScreen } from './ContactsScreen';
import {
  contactsQueryKeys,
  fetchContactDetail,
  useAddressBooksQuery,
  useAllContactGroupsQuery,
  useContactDetailQuery,
  useContactsIndexQuery,
  useContactsListQuery,
  type AddressBook,
  type ContactDetail,
  type ContactDetailResult,
  type ContactPageResult,
  type ContactsIndex,
  type ContactSummary,
  type GroupSummary,
} from './contacts-queries';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fetchOk<T>(data: T): ContactsStoreFetchResult<T> {
  return {
    data,
    latestSeq: null,
    cacheCommitted: false,
    cacheWriteOutcome: 'scheduled',
  };
}

function makeBook(id: string, name: string): AddressBook {
  return {
    id,
    name,
    slug: id,
    color: '#3b82f6',
    contact_count: 2,
    dav_exposed: true,
    photos_writable: true,
    writable: true,
  };
}

function makeGroup(id: string, bookId: string, name: string): GroupSummary {
  return {
    id,
    address_book_id: bookId,
    name,
    member_count: 1,
    etag: `"g-${id}"`,
  };
}

function makeContactSummary(
  id: string,
  firstName: string,
  lastName: string,
  extra: Partial<ContactSummary> = {},
): ContactSummary {
  return {
    id,
    address_book_id: 'ab_personal',
    display_name: `${firstName} ${lastName}`,
    first_name: firstName,
    last_name: lastName,
    organization: 'Analytical Engine',
    email: `${firstName.toLowerCase()}@example.test`,
    etag: `"e-${id}"`,
    ...extra,
  };
}

function makeContactDetail(summary: ContactSummary, noteText: string): ContactDetail {
  return {
    id: summary.id,
    address_book_id: summary.address_book_id,
    display_name: summary.display_name,
    first_name: summary.first_name ?? '',
    last_name: summary.last_name ?? '',
    organization: summary.organization ?? '',
    email: summary.email,
    phone: summary.phone,
    etag: summary.etag,
    has_photo: false,
    details: [
      ...(summary.email
        ? [{ kind: 'EMAIL' as const, line: 1, label: 'Work', value: summary.email }]
        : []),
      { kind: 'NOTE' as const, line: 2, label: '', value: noteText },
    ],
  };
}

describe('Contacts query hooks & screens wiring onto stores.contacts + useSeedQueryFromCache (#1732)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    jest.restoreAllMocks();
  });

  it('seeds all 5 hooks from WorkspaceRuntimeProvider stores.contacts via useSeedQueryFromCache while live fetches are pending, passes backgroundCacheWrite: true, and reconciles quietly', async () => {
    const cachedBook = makeBook('ab_personal', 'Cached Personal');
    const liveBook = makeBook('ab_personal', 'Live Personal');
    const cachedGroup = makeGroup('grp_team', 'ab_personal', 'Cached Core Team');
    const liveGroup = makeGroup('grp_team', 'ab_personal', 'Live Core Team');
    const cachedAda = makeContactSummary('cnt_ada', 'Ada', 'Lovelace');
    const cachedZoe = makeContactSummary('cnt_zoe', 'Zoe', 'Adams');
    const liveAda = makeContactSummary('cnt_ada', 'Ada', 'Lovelace-Live', { etag: '"e-ada-v2"' });
    const cachedAdaDetail = makeContactDetail(cachedAda, 'Cached pioneer note');
    const liveAdaDetail = makeContactDetail(liveAda, 'Live updated note');

    const booksDef = createDeferred<ContactsStoreFetchResult<AddressBook[]>>();
    const groupsDef = createDeferred<ContactsStoreFetchResult<FetchContactGroupsData>>();
    const indexDef = createDeferred<ContactsStoreFetchResult<ContactsIndex>>();
    const pageDef = createDeferred<ContactsStoreFetchResult<ContactPageResult>>();
    const detailDef = createDeferred<ContactsStoreFetchResult<ContactDetailResult>>();

    const fetchAddressBooks = jest.fn(() => booksDef.promise);
    const fetchGroups = jest.fn(() => groupsDef.promise);
    const fetchIndex = jest.fn(() => indexDef.promise);
    const fetchPage = jest.fn(() => pageDef.promise);
    const fetchContactDetailMock = jest.fn(() => detailDef.promise);
    const readPage = jest.fn(async () => ({
      items: [cachedZoe, cachedAda],
      has_more: true,
      next_cursor: 'cache:2',
    }));

    const stores = createTestMobileAppStores({
      contacts: {
        readAddressBooks: jest.fn(async () => [cachedBook]),
        readGroupsIfPresent: jest.fn(async () => ({ ab_personal: [cachedGroup] })),
        readIndex: jest.fn(async () => ({
          total_count: 2,
          sections: [
            { letter: 'A', count: 1, offset: 0, start_cursor: 'cur_a' },
            { letter: 'L', count: 1, offset: 1, start_cursor: 'cur_l' },
          ],
        })),
        readPage,
        readContact: jest.fn(async () => ({
          contactId: cachedAda.id,
          addressBookId: cachedAda.address_book_id,
          displayName: cachedAda.display_name ?? '',
          firstName: cachedAda.first_name ?? '',
          lastName: cachedAda.last_name ?? '',
          groupIds: ['grp_team'],
          summary: cachedAda,
          detail: { card: cachedAdaDetail, etag: cachedAdaDetail.etag },
          etag: cachedAda.etag,
          cachedAt: '2026-12-20T00:00:00.000Z',
        })),
        fetchAddressBooks,
        fetchGroups,
        fetchIndex,
        fetchPage,
        fetchContactDetail: fetchContactDetailMock,
      },
    });

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const runtime = createStaticWorkspaceRuntime({
      queryClient,
      signedInSession: { apiClient },
      activeWorkspace: { stores },
    });

    function Probe() {
      const books = useAddressBooksQuery(apiClient);
      const groups = useAllContactGroupsQuery(apiClient, books.data ?? []);
      const index = useContactsIndexQuery(
        apiClient,
        { kind: 'book', bookId: 'ab_personal' },
        'last',
      );
      const list = useContactsListQuery(
        apiClient,
        { kind: 'book', bookId: 'ab_personal' },
        'last',
        null,
      );
      const detail = useContactDetailQuery(apiClient, 'cnt_ada');

      const listNames = (list.data?.pages ?? [])
        .flatMap((p) => p.items)
        .map((c) => c.display_name)
        .join('|');
      const noteField = detail.data?.card.details?.find((d) => d.kind === 'NOTE')?.value ?? 'none';

      return (
        <View>
          <Text testID="book-name">{books.data?.[0]?.name ?? 'none'}</Text>
          <Text testID="group-name">{groups.data?.ab_personal?.[0]?.name ?? 'none'}</Text>
          <Text testID="index-count">{String(index.data?.total_count ?? -1)}</Text>
          <Text testID="list-names">{listNames || 'none'}</Text>
          <Text testID="list-has-next">{String(Boolean(list.hasNextPage))}</Text>
          <Text testID="detail-note">{noteField}</Text>
        </View>
      );
    }

    const view = await render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>
      </WorkspaceRuntimeProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('book-name').props.children).toBe('Cached Personal');
        expect(screen.getByTestId('group-name').props.children).toBe('Cached Core Team');
        expect(screen.getByTestId('index-count').props.children).toBe('2');
        expect(screen.getByTestId('list-names').props.children).toBe('Zoe Adams|Ada Lovelace');
        expect(screen.getByTestId('detail-note').props.children).toBe('Cached pioneer note');
      });

      // Synthetic `cache:` next_cursor is suppressed while online so page 1 never duplicates.
      expect(screen.getByTestId('list-has-next').props.children).toBe('false');
      expect(readPage).toHaveBeenCalledWith(
        expect.objectContaining({ requireExactAnchorMatch: true }),
      );
      expect(fetchAddressBooks).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundCacheWrite: true }),
      );
      expect(fetchGroups).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({ backgroundCacheWrite: true }),
      );
      expect(fetchIndex).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundCacheWrite: true }),
      );
      expect(fetchPage).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundCacheWrite: true }),
      );
      expect(fetchContactDetailMock).toHaveBeenCalledWith(
        expect.objectContaining({ contactId: 'cnt_ada', backgroundCacheWrite: true }),
      );
      expect(apiClient.GET).not.toHaveBeenCalled();

      booksDef.resolve(fetchOk([liveBook]));
      groupsDef.resolve(fetchOk({ groupsByBook: { ab_personal: [liveGroup] }, failedBookIds: [] }));
      indexDef.resolve(
        fetchOk({
          total_count: 1,
          sections: [{ letter: 'L', count: 1, offset: 0, start_cursor: 'cur_live' }],
        }),
      );
      pageDef.resolve(fetchOk({ items: [liveAda], has_more: false, next_cursor: null }));
      detailDef.resolve(fetchOk({ card: liveAdaDetail, etag: '"e-ada-v2"' }));

      await waitFor(() => {
        expect(screen.getByTestId('book-name').props.children).toBe('Live Personal');
        expect(screen.getByTestId('group-name').props.children).toBe('Live Core Team');
        expect(screen.getByTestId('index-count').props.children).toBe('1');
        expect(screen.getByTestId('list-names').props.children).toBe('Ada Lovelace-Live');
        expect(screen.getByTestId('detail-note').props.children).toBe('Live updated note');
      });
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('clears stale seeded QueryClient data on useContactDetailQuery HTTP 404', async () => {
    const ghost = makeContactSummary('cnt_deleted', 'Ghost', 'User');
    const ghostDetail = makeContactDetail(ghost, 'Stale note');
    const gate = createDeferred<ContactsStoreFetchResult<ContactDetailResult>>();

    const stores = createTestMobileAppStores({
      contacts: {
        readContact: jest.fn(async () => ({
          contactId: ghost.id,
          addressBookId: ghost.address_book_id,
          displayName: ghost.display_name ?? '',
          firstName: ghost.first_name ?? '',
          lastName: ghost.last_name ?? '',
          groupIds: [],
          summary: ghost,
          detail: { card: ghostDetail, etag: ghostDetail.etag },
          etag: ghost.etag,
          cachedAt: '2026-12-20T00:00:00.000Z',
        })),
        fetchContactDetail: jest.fn(() => gate.promise),
      },
    });

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    function Probe() {
      const detail = useContactDetailQuery(apiClient, 'cnt_deleted', stores.contacts, true, false);
      return (
        <Text testID="contact-state">
          {detail.isError ? 'error' : (detail.data?.card.display_name ?? 'empty')}
        </Text>
      );
    }

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('contact-state').props.children).toBe('Ghost User');
      });

      gate.reject(new APIError(404, 'not_found', 'Contact not found'));
      await waitFor(() => {
        expect(screen.getByTestId('contact-state').props.children).toBe('error');
      });

      expect(queryClient.getQueryData(contactsQueryKeys.detail('cnt_deleted'))).toBeUndefined();
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('falls back cleanly to online-only apiClient reads when stores === null and re-seeds when contactsStore changes (seedVersion)', async () => {
    const book = makeBook('ab_personal', 'Online Only Personal');
    const ada = makeContactSummary('cnt_ada', 'Ada', 'Lovelace');
    const adaDetail = makeContactDetail(ada, 'Direct API note');

    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/address-books') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [book], has_more: false, next_cursor: null },
          };
        }
        if (url === '/api/v1/contacts/{id}') {
          return {
            response: new Response(null, { status: 200, headers: { ETag: '"e-direct"' } }),
            data: adaDetail,
          };
        }
        throw new Error(`Unexpected GET ${url}`);
      }),
    } as unknown as OutpostApiClient;

    // Direct helper fallback when contactsStore is null.
    const directDetail = await fetchContactDetail(apiClient, 'cnt_ada', null);
    expect(directDetail).toEqual({ card: adaDetail, etag: '"e-direct"' });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    function Probe({ store }: { readonly store: ContactsReadThroughStore | null }) {
      const books = useAddressBooksQuery(apiClient, {
        contactsStore: store,
        isOffline: false,
      });
      return <Text testID="books">{books.data?.[0]?.name ?? 'none'}</Text>;
    }

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <Probe store={null} />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('books').props.children).toBe('Online Only Personal');
      });
    } finally {
      await view.unmount();
      queryClient.clear();
    }

    // Swapping from an empty contactsStore A to populated contactsStore B while online with
    // the live fetch still pending must re-seed QueryClient strictly via `seedVersion: contactsStore`.
    const pendingFetchA = createDeferred<ContactsStoreFetchResult<AddressBook[]>>();
    const pendingFetchB = createDeferred<ContactsStoreFetchResult<AddressBook[]>>();
    const readBooksA = jest.fn(async () => []);
    const readBooksB = jest.fn(async () => [makeBook('ab_swapped', 'Swapped Store Book')]);
    const storeA = createTestMobileAppStores({
      contacts: {
        readAddressBooks: readBooksA,
        fetchAddressBooks: jest.fn(() => pendingFetchA.promise),
      },
    }).contacts;
    const storeB = createTestMobileAppStores({
      contacts: {
        readAddressBooks: readBooksB,
        fetchAddressBooks: jest.fn(() => pendingFetchB.promise),
      },
    }).contacts;

    const seedQC = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const seedView = await render(
      <QueryClientProvider client={seedQC}>
        <Probe store={storeA} />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(readBooksA).toHaveBeenCalledTimes(1);
      });
      expect(screen.getByTestId('books').props.children).toBe('none');

      await seedView.rerender(
        <QueryClientProvider client={seedQC}>
          <Probe store={storeB} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(readBooksB).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('books').props.children).toBe('Swapped Store Book');
      });
    } finally {
      await seedView.unmount();
      seedQC.clear();
    }
  });

  it('wires ContactsScreen, ContactDetailPane, and registerContactsOverlayRenderer onto activeWorkspace.stores.contacts while translating online cache-cursor letter jumps', async () => {
    const book = makeBook('ab_personal', 'Personal');
    const ada = makeContactSummary('cnt_ada', 'Ada', 'Lovelace');
    const zelda = makeContactSummary('cnt_z_1', 'Zelda', 'Zero');
    const zeldaLive = makeContactSummary('cnt_z_live', 'Zelda', 'LiveServer');
    const adaDetail = makeContactDetail(ada, 'Instant Store Contact Note');
    const liveAdaDetail = makeContactDetail(ada, 'Live Reconciled Contact Note');

    const indexGate = createDeferred<ContactsStoreFetchResult<ContactsIndex>>();
    const detailGate = createDeferred<ContactsStoreFetchResult<ContactDetailResult>>();
    const observedFetchCursors: (string | null | undefined)[] = [];

    const stores = createTestMobileAppStores({
      contacts: {
        readAddressBooks: jest.fn(async () => [book]),
        readGroups: jest.fn(async () => ({ ab_personal: [] })),
        readGroupsIfPresent: jest.fn(async () => ({ ab_personal: [] })),
        readIndex: jest.fn(async () => ({
          total_count: 101,
          sections: [
            { letter: 'A', count: 100, offset: 0, start_cursor: 'cache:0' },
            { letter: 'Z', count: 1, offset: 100, start_cursor: 'cache:100' },
          ],
        })),
        readPage: jest.fn(async ({ cursor }) => ({
          items: cursor === 'cache:100' ? [zelda] : [ada],
          has_more: false,
          next_cursor: null,
        })),
        readContact: jest.fn(async () => ({
          contactId: ada.id,
          addressBookId: ada.address_book_id,
          displayName: ada.display_name ?? '',
          firstName: ada.first_name ?? '',
          lastName: ada.last_name ?? '',
          groupIds: [],
          summary: ada,
          detail: { card: adaDetail, etag: adaDetail.etag },
          etag: ada.etag,
          cachedAt: '2026-12-20T00:00:00.000Z',
        })),
        fetchAddressBooks: jest.fn(async () => fetchOk([book])),
        fetchGroups: jest.fn(async () =>
          fetchOk({ groupsByBook: { ab_personal: [] }, failedBookIds: [] }),
        ),
        fetchIndex: jest.fn(() => indexGate.promise),
        fetchPage: jest.fn(async ({ cursor }) => {
          observedFetchCursors.push(cursor);
          return fetchOk({
            items: cursor === 'srv_z' ? [zeldaLive] : [ada],
            has_more: false,
            next_cursor: null,
          });
        }),
        fetchContactDetail: jest.fn(() => detailGate.promise),
      },
    });

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const runtime = createStaticWorkspaceRuntime({
      queryClient,
      signedInSession: { apiClient },
      activeWorkspace: { stores: stores as unknown as MobileAppStores },
    });

    // 1. ContactsScreen picks up activeWorkspace.stores.contacts and translates a cache:100 jump to srv_z.
    const screenView = await render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={queryClient}>
              <ContactsScreen
                apiClient={apiClient}
                capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
                isOffline={false}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>
      </WorkspaceRuntimeProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Ada Lovelace')).toBeTruthy();
        expect(screen.getByTestId('alphabet-rail-letter-Z')).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('alphabet-rail-letter-Z'));
      await waitFor(() => {
        expect(screen.getByText('Zelda Zero')).toBeTruthy();
      });

      indexGate.resolve(
        fetchOk({
          total_count: 101,
          sections: [
            { letter: 'A', count: 100, offset: 0, start_cursor: 'srv_a' },
            { letter: 'Z', count: 1, offset: 100, start_cursor: 'srv_z' },
          ],
        }),
      );

      await waitFor(() => {
        expect(screen.getByText('Zelda LiveServer')).toBeTruthy();
      });
      expect(observedFetchCursors).toContain('srv_z');
    } finally {
      await screenView.unmount();
    }

    // 2. ContactDetailPane & Contact overlay renderer resolve activeWorkspace.stores.contacts automatically.
    const unregister = registerContactsOverlayRenderer({
      getApiClient: () => apiClient,
    });
    const overlayView = await render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={queryClient}>
              <OverlayDetailHost />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>
      </WorkspaceRuntimeProvider>,
    );

    try {
      await act(async () => {
        openInAppLink('/contacts/cnt_ada', { label: 'Ada Lovelace' });
      });

      await waitFor(() => {
        expect(screen.getByText('Instant Store Contact Note')).toBeTruthy();
      });
      expect(screen.queryByText('Live Reconciled Contact Note')).toBeNull();

      detailGate.resolve(fetchOk({ card: liveAdaDetail, etag: '"e-v2"' }));
      await waitFor(() => {
        expect(screen.getByText('Live Reconciled Contact Note')).toBeTruthy();
      });
    } finally {
      await overlayView.unmount();
      unregister();
      queryClient.clear();
    }

    // 3. Direct ContactDetailPane keeps legacy cacheStore prop non-breaking.
    const directQC = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const directView = await render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={directQC}>
              <ContactDetailPane
                contactId="cnt_ada"
                summary={ada}
                books={[book]}
                groupsByBook={{ ab_personal: [] }}
                apiClient={apiClient}
                cacheStore={null}
                isOffline
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>
      </WorkspaceRuntimeProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Instant Store Contact Note')).toBeTruthy();
      });
    } finally {
      await directView.unmount();
      directQC.clear();
    }
  });
});
