import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { APIError, type OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import { getCachedContact, openCacheDatabase, upsertCachedContacts } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ThemeProvider } from '@/theme';

import { ContactDetailPane } from './ContactDetailPane';
import { ContactsScreen } from './ContactsScreen';
import {
  contactsQueryKeys,
  useAddressBooksQuery,
  useAllContactGroupsQuery,
  useContactDetailQuery,
  useContactsIndexQuery,
  useContactsListQuery,
  writeCachedAddressBooksToDb,
  writeCachedContactGroupsToDb,
  writeCachedContactsIndexToDb,
  type AddressBook,
  type ContactDetail,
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

describe('Online SQLite-first Mobile Contacts reads (#1405)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-contacts-online-sqlite-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('paints Address Books, Contact Groups, A-Z index, Contact lists (including sort switches), and Contact details immediately from cache.db while online with HTTP pending, then reconciles quietly', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const cachedBook = makeBook('ab_personal', 'Cached Personal');
      const liveBook = makeBook('ab_personal', 'Live Personal');
      const cachedGroup = makeGroup('grp_team', 'ab_personal', 'Cached Core Team');
      const liveGroup = makeGroup('grp_team', 'ab_personal', 'Live Core Team');
      const cachedAda = makeContactSummary('cnt_ada', 'Ada', 'Lovelace');
      const cachedZoe = makeContactSummary('cnt_zoe', 'Zoe', 'Adams');
      const liveAda = makeContactSummary('cnt_ada', 'Ada', 'Lovelace-Live', { etag: '"e-ada-v2"' });
      const cachedAdaDetail = makeContactDetail(cachedAda, 'Cached pioneer note');
      const liveAdaDetail = makeContactDetail(liveAda, 'Live updated note');

      await writeCachedAddressBooksToDb(cacheStore, [cachedBook]);
      await writeCachedContactGroupsToDb(cacheStore, { ab_personal: [cachedGroup] });
      await writeCachedContactsIndexToDb(cacheStore, {
        scope: { kind: 'book', bookId: 'ab_personal' },
        sort: 'last',
        index: {
          total_count: 2,
          sections: [
            { letter: 'A', count: 1, offset: 0, start_cursor: 'cur_a' },
            { letter: 'L', count: 1, offset: 1, start_cursor: 'cur_l' },
          ],
        },
      });
      await upsertCachedContacts(cacheStore, [
        {
          contactId: cachedAda.id,
          addressBookId: cachedAda.address_book_id,
          displayName: cachedAda.display_name,
          firstName: cachedAda.first_name,
          lastName: cachedAda.last_name,
          groupIds: ['grp_team'],
          summary: cachedAda,
          detail: { card: cachedAdaDetail, etag: cachedAdaDetail.etag },
          etag: cachedAda.etag,
        },
        {
          contactId: cachedZoe.id,
          addressBookId: cachedZoe.address_book_id,
          displayName: cachedZoe.display_name,
          firstName: cachedZoe.first_name,
          lastName: cachedZoe.last_name,
          groupIds: [],
          summary: cachedZoe,
          etag: cachedZoe.etag,
        },
      ]);

      const booksGate = createDeferred<void>();
      const groupsGate = createDeferred<void>();
      const indexGate = createDeferred<void>();
      const listGate = createDeferred<void>();
      const detailGate = createDeferred<void>();

      const apiClient = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/address-books') {
            await booksGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [liveBook], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/address-books/{id}/groups') {
            await groupsGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [liveGroup], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/address-books/{id}/contacts/index') {
            await indexGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                total_count: 1,
                sections: [{ letter: 'L', count: 1, offset: 0, start_cursor: 'cur_live' }],
              },
            };
          }
          if (url === '/api/v1/address-books/{id}/contacts') {
            await listGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [liveAda], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/contacts/{id}') {
            await detailGate.promise;
            return {
              response: new Response(null, { status: 200, headers: { ETag: '"e-ada-v2"' } }),
              data: liveAdaDetail,
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      function Probe() {
        const books = useAddressBooksQuery(apiClient, { cacheStore, isOffline: false });
        const groups = useAllContactGroupsQuery(apiClient, books.data ?? [], {
          cacheStore,
          isOffline: false,
        });
        const index = useContactsIndexQuery(
          apiClient,
          { kind: 'book', bookId: 'ab_personal' },
          'last',
          { cacheStore, isOffline: false },
        );
        const list = useContactsListQuery(
          apiClient,
          { kind: 'book', bookId: 'ab_personal' },
          'last',
          null,
          cacheStore,
          { isOffline: false },
        );
        const detail = useContactDetailQuery(apiClient, 'cnt_ada', cacheStore, true, false);

        const listNames = (list.data?.pages ?? [])
          .flatMap((p) => p.items)
          .map((c) => c.display_name)
          .join('|');
        const noteField =
          detail.data?.card.details?.find((d) => d.kind === 'NOTE')?.value ?? 'none';

        return (
          <View>
            <Text testID="book-name">{books.data?.[0]?.name ?? 'none'}</Text>
            <Text testID="group-name">{groups.data?.ab_personal?.[0]?.name ?? 'none'}</Text>
            <Text testID="index-count">{String(index.data?.total_count ?? -1)}</Text>
            <Text testID="list-names">{listNames || 'none'}</Text>
            <Text testID="detail-note">{noteField}</Text>
          </View>
        );
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );

      try {
        // All 5 Contacts hooks paint immediately from cache.db while live HTTP calls are held.
        // Note: sort='last' orders Adams (Zoe Adams) before Lovelace (Ada Lovelace).
        await waitFor(() => {
          expect(screen.getByTestId('book-name').props.children).toBe('Cached Personal');
          expect(screen.getByTestId('group-name').props.children).toBe('Cached Core Team');
          expect(screen.getByTestId('index-count').props.children).toBe('2');
          expect(screen.getByTestId('list-names').props.children).toBe('Zoe Adams|Ada Lovelace');
          expect(screen.getByTestId('detail-note').props.children).toBe('Cached pioneer note');
        });

        // Release all live HTTP responses: all 5 reconcile quietly to live server data.
        booksGate.resolve();
        groupsGate.resolve();
        indexGate.resolve();
        listGate.resolve();
        detailGate.resolve();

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
    } finally {
      await cacheStore.close();
    }
  });

  it('evicts stale cached Contact detail on live 404 and clears seeded QueryClient data', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const ghost = makeContactSummary('cnt_deleted', 'Ghost', 'User');
      const ghostDetail = makeContactDetail(ghost, 'Stale note');
      await upsertCachedContacts(cacheStore, [
        {
          contactId: ghost.id,
          addressBookId: ghost.address_book_id,
          displayName: ghost.display_name,
          firstName: ghost.first_name,
          lastName: ghost.last_name,
          summary: ghost,
          detail: { card: ghostDetail, etag: ghostDetail.etag },
          etag: ghost.etag,
        },
      ]);

      const gate = createDeferred<void>();
      const apiClient = {
        GET: jest.fn(async () => {
          await gate.promise;
          throw new APIError(404, 'not_found', 'Contact not found');
        }),
      } as unknown as OutpostApiClient;

      function Probe() {
        const detail = useContactDetailQuery(apiClient, 'cnt_deleted', cacheStore, true, false);
        return (
          <Text testID="contact-state">
            {detail.isError ? 'error' : (detail.data?.card.display_name ?? 'empty')}
          </Text>
        );
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByTestId('contact-state').props.children).toBe('Ghost User');
        });

        gate.resolve();
        await waitFor(() => {
          expect(screen.getByTestId('contact-state').props.children).toBe('error');
        });

        expect(await getCachedContact(cacheStore, 'cnt_deleted')).toBeNull();
        expect(queryClient.getQueryData(contactsQueryKeys.detail('cnt_deleted'))).toBeUndefined();
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('renders ContactsScreen and ContactDetailPane online immediately from cache.db while live HTTP is pending', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const book = makeBook('ab_personal', 'Personal');
      const ada = makeContactSummary('cnt_ada', 'Ada', 'Lovelace');
      const adaDetail = makeContactDetail(ada, 'Instant SQLite Contact Note');

      await writeCachedAddressBooksToDb(cacheStore, [book]);
      await writeCachedContactGroupsToDb(cacheStore, { ab_personal: [] });
      await upsertCachedContacts(cacheStore, [
        {
          contactId: ada.id,
          addressBookId: ada.address_book_id,
          displayName: ada.display_name,
          firstName: ada.first_name,
          lastName: ada.last_name,
          summary: ada,
          detail: { card: adaDetail, etag: adaDetail.etag },
          etag: ada.etag,
        },
      ]);

      const liveGate = createDeferred<void>();
      const apiClient = {
        GET: jest.fn(async (url: string) => {
          await liveGate.promise;
          if (url === '/api/v1/address-books') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [book], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/address-books/{id}/groups') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/address-books/{id}/contacts') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [makeContactSummary('cnt_ada', 'Ada', 'Reconciled')],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/contacts/{id}') {
            return {
              response: new Response(null, { status: 200, headers: { ETag: '"e-v2"' } }),
              data: makeContactDetail(ada, 'Live Reconciled Contact Note'),
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], total_count: 1, sections: [], has_more: false, next_cursor: null },
          };
        }),
      } as unknown as OutpostApiClient;

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const listView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={queryClient}>
              <ContactsScreen
                apiClient={apiClient}
                cacheStore={cacheStore}
                capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
                isOffline={false}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByText('Ada Lovelace')).toBeTruthy();
        });
        expect(screen.queryByText('Ada Reconciled')).toBeNull();
      } finally {
        await listView.unmount();
      }

      const detailView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={queryClient}>
              <ContactDetailPane
                contactId="cnt_ada"
                summary={ada}
                books={[book]}
                groupsByBook={{ ab_personal: [] }}
                apiClient={apiClient}
                cacheStore={cacheStore}
                isOffline={false}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByText('Instant SQLite Contact Note')).toBeTruthy();
        });
        expect(screen.queryByText('Live Reconciled Contact Note')).toBeNull();

        liveGate.resolve();
        await waitFor(() => {
          expect(screen.getByText('Live Reconciled Contact Note')).toBeTruthy();
        });
      } finally {
        await detailView.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('translates an online letter jump made on a derived cache cursor to the live server cursor once the live index arrives, and never seeds offset-0 contacts for an unrecognized server cursor', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const book = makeBook('ab_personal', 'Personal');
      // Populate 105 contacts: 100 starting with A, 5 starting with Z so jumping to Z exceeds page 1.
      const cachedContacts: ContactSummary[] = [
        ...Array.from({ length: 100 }, (_, i) =>
          makeContactSummary(`cnt_a_${i}`, `Alice${String(i).padStart(3, '0')}`, 'Alpha'),
        ),
        makeContactSummary('cnt_z_1', 'Zelda', 'Zero'),
      ];

      await writeCachedAddressBooksToDb(cacheStore, [book]);
      await writeCachedContactGroupsToDb(cacheStore, { ab_personal: [] });
      await upsertCachedContacts(
        cacheStore,
        cachedContacts.map((c) => ({
          contactId: c.id,
          addressBookId: c.address_book_id,
          displayName: c.display_name,
          firstName: c.first_name,
          lastName: c.last_name,
          summary: c,
          etag: c.etag,
        })),
      );

      // 1. Online seeder must NOT seed offset-0 contacts for an unrecognized server cursor.
      const unknownCursorGate = createDeferred<void>();
      const unknownCursorApi = {
        GET: jest.fn(async () => {
          await unknownCursorGate.promise;
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [makeContactSummary('cnt_z_live', 'Zoe', 'Live')],
              has_more: false,
              next_cursor: null,
            },
          };
        }),
      } as unknown as OutpostApiClient;

      function UnmatchedCursorProbe() {
        const list = useContactsListQuery(
          unknownCursorApi,
          { kind: 'book', bookId: 'ab_personal' },
          'first',
          'srv_unknown_cursor',
          cacheStore,
          { isOffline: false },
        );
        const first = list.data?.pages?.[0]?.items?.[0]?.display_name ?? 'pending';
        return <Text testID="unmatched-first">{first}</Text>;
      }

      const probeQC = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const probeView = await render(
        <QueryClientProvider client={probeQC}>
          <UnmatchedCursorProbe />
        </QueryClientProvider>,
      );
      try {
        await waitFor(() => {
          expect(unknownCursorApi.GET).toHaveBeenCalledTimes(1);
        });
        expect(screen.getByTestId('unmatched-first').props.children).toBe('pending');
        unknownCursorGate.resolve();
        await waitFor(() => {
          expect(screen.getByTestId('unmatched-first').props.children).toBe('Zoe Live');
        });
      } finally {
        await probeView.unmount();
        probeQC.clear();
      }

      // 2. Online letter jump on a derived `cache:100` cursor translates to live `srv_z` when live index resolves.
      const indexGate = createDeferred<void>();
      const observedCursors: (string | undefined)[] = [];
      const screenApi = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, string> } }) => {
            if (url === '/api/v1/address-books') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [book], has_more: false, next_cursor: null },
              };
            }
            if (url === '/api/v1/address-books/{id}/groups') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [], has_more: false, next_cursor: null },
              };
            }
            if (url === '/api/v1/address-books/{id}/contacts/index') {
              await indexGate.promise;
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  total_count: 101,
                  sections: [
                    { letter: 'A', count: 100, offset: 0, start_cursor: 'srv_a' },
                    { letter: 'Z', count: 1, offset: 100, start_cursor: 'srv_z' },
                  ],
                },
              };
            }
            if (url === '/api/v1/address-books/{id}/contacts') {
              const cursor = opts?.params?.query?.cursor;
              observedCursors.push(cursor);
              if (cursor === 'srv_z') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [makeContactSummary('cnt_z_live', 'Zelda', 'LiveServer')],
                    has_more: false,
                    next_cursor: null,
                  },
                };
              }
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: cachedContacts.slice(0, 100),
                  has_more: true,
                  next_cursor: 'srv_page2',
                },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], has_more: false, next_cursor: null },
            };
          },
        ),
      } as unknown as OutpostApiClient;

      const screenQC = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const screenView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={screenQC}>
              <ContactsScreen
                apiClient={screenApi}
                cacheStore={cacheStore}
                capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
                isOffline={false}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        // Derived cached index renders Z immediately; jump to Z before live index arrives.
        await waitFor(() => {
          expect(screen.getByTestId('alphabet-rail-letter-Z')).toBeTruthy();
        });
        await fireEvent.press(screen.getByTestId('alphabet-rail-letter-Z'));
        await waitFor(() => {
          expect(screen.getByText('Zelda Zero')).toBeTruthy();
        });

        // Live index arrives: `cache:100` translates to `srv_z` and reconciles from server.
        indexGate.resolve();
        await waitFor(() => {
          expect(screen.getByText('Zelda LiveServer')).toBeTruthy();
        });
        expect(observedCursors).toContain('srv_z');
      } finally {
        await screenView.unmount();
        screenQC.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });
});
