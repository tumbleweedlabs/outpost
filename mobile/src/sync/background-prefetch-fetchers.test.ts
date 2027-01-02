import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getQuerySeq, type OutpostApiClient } from '@outpost/api-client';
import { hashKey, QueryClient } from '@tanstack/react-query';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '../auth/capabilities';
import { CALENDAR_QUERY_KEYS } from '../calendar-primitives/query-keys';
import { contactsQueryKeys } from '../contacts';
import {
  DEFAULT_APP_PREFERENCES,
  type AppPreferencesSnapshot,
  type AuthenticatedHttpTransport,
  type MobileAppStores,
} from '../core/runtime/app-stores';
import { NOTES_QUERY_KEYS, noteItemFromOffline, type NoteOfflineSummary } from '../notes';
import { createTestMobileAppStores } from '../core/runtime/test-harness';
import {
  DRIVE_PREFERENCES_QUERY_KEY,
  driveQueryKeys,
  type DriveItem,
  type DriveListing,
} from '../drive';
import { MAIL_QUERY_KEYS } from '../mail/domain';
import { openCacheDatabase, type CacheStore } from '../storage/cache-db';
import { createDiskFullGuard } from '../storage/disk-full';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { createMobileAppStores, DEFAULT_PAGED_TASKS_LIMIT, readCacheValue } from '../stores';
import { TASKS_QUERY_KEYS } from '../tasks';
import { DEFAULT_INBOX_SELECTION_KEY } from './background-prefetch';
import {
  createBackgroundPrefetchFetchers,
  createCalendarBackgroundPrefetchRunner,
  createContactsBackgroundPrefetchRunner,
  createDriveBackgroundPrefetchRunner,
  createMailBackgroundPrefetchRunner,
  createNotesBackgroundPrefetchRunner,
  createTasksBackgroundPrefetchRunner,
} from './background-prefetch-fetchers';
import { runNotesBackgroundPrefetch } from './notes-background-prefetch';
import {
  CALENDAR_PREFETCH_FUTURE_DAYS,
  CALENDAR_PREFETCH_PAST_DAYS,
  resolveCalendarPrefetchRange,
  runCalendarBackgroundPrefetch,
} from './calendar-background-prefetch';
import {
  runContactsBackgroundPrefetch,
  runContactsWarmupPrefetch,
} from './contacts-background-prefetch';
import { runDriveBackgroundPrefetch } from './drive-background-prefetch';
import {
  createInactiveTabInvalidationRegistry,
  invalidateQueriesForChanges,
  resetTabFocusState,
  setTabFocused,
} from './invalidation';
import {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
  runMailBackgroundPrefetch,
  runPushMailFollowUpPrefetch,
  runPushNewMailPrefetch,
} from './mail-background-prefetch';
import { runTasksBackgroundPrefetch } from './tasks-background-prefetch';

function createTestStores(
  cacheStore: CacheStore,
  apiClient: OutpostApiClient,
  options?: {
    readonly getCapabilities?: () => CapabilitySource;
    readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
    readonly httpTransport?: Partial<AuthenticatedHttpTransport>;
  },
): MobileAppStores {
  return createMobileAppStores({
    scope: { instanceUrl: 'https://outpost.test', familyId: 'fam_1', userId: 'usr_1' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: options?.getCapabilities ?? (() => []),
    httpTransport: {
      instanceUrl: options?.httpTransport?.instanceUrl ?? 'https://outpost.test',
      // Default to `null` so mock `apiClient.GET('/api/v1/mail/messages/{id}/html')`
      // tests do not hit real `globalThis.fetch` unless a test injects `fetchImpl` + token.
      getAccessToken: options?.httpTransport?.getAccessToken ?? (() => null),
      fetchImpl: options?.httpTransport?.fetchImpl ?? globalThis.fetch,
      protocolRevision: options?.httpTransport?.protocolRevision ?? 1,
    },
    createDiskFullGuard: (opts) => createDiskFullGuard(opts),
    getPreferences: options?.getPreferences ?? (async () => DEFAULT_APP_PREFERENCES),
    registerSessionTeardown: () => () => undefined,
  });
}

function createFakeApiClient() {
  const calls: { url: string; query: Record<string, unknown> }[] = [];
  const apiClient = {
    GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
      calls.push({ url, query: opts?.params?.query ?? {} });
      const body =
        url === '/api/v1/tasks'
          ? {
              items: [{ id: 'tsk_1', title: 'Check the ferry timetable' }],
              has_more: false,
              next_cursor: null,
            }
          : url === '/api/v1/calendar/occurrences'
            ? { items: [], has_more: false, next_cursor: null }
            : { items: [], has_more: false, next_cursor: null };
      const headers =
        url === '/api/v1/mail/conversations'
          ? { 'X-Outpost-Latest-Seq': '42' }
          : url === '/api/v1/mail/messages'
            ? { 'X-Outpost-Latest-Seq': '43' }
            : undefined;
      return { data: body, response: new Response(null, { status: 200, headers }) };
    }),
  } as unknown as OutpostApiClient;
  return { apiClient, calls };
}

describe('createBackgroundPrefetchFetchers', () => {
  it('refetches the All Inboxes list via stores.mail as one fresh page and records latestSeq on QueryClient', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-prefetch-mail-fetcher-'));
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    try {
      const { apiClient, calls } = createFakeApiClient();
      const stores = createTestStores(store, apiClient);
      const fetcherFor = createBackgroundPrefetchFetchers({ stores, queryClient });

      const groupedKey = [
        'mail',
        'list',
        DEFAULT_INBOX_SELECTION_KEY,
        'grouped',
        'default',
      ] as const;
      const flatKey = ['mail', 'list', DEFAULT_INBOX_SELECTION_KEY, 'flat', 'newest'] as const;
      const grouped = fetcherFor(groupedKey);
      const flat = fetcherFor(flatKey);
      expect(grouped).not.toBeNull();
      expect(flat).not.toBeNull();

      await expect(grouped!(undefined)).resolves.toEqual({
        pages: [{ items: [], nextCursor: null, hasMore: false, totalCount: 0 }],
        pageParams: [undefined],
      });
      await expect(flat!(undefined)).resolves.toEqual({
        pages: [{ items: [], nextCursor: null, hasMore: false, totalCount: 0 }],
        pageParams: [undefined],
      });
      expect(getQuerySeq(queryClient, hashKey(groupedKey))).toBe(42n);
      expect(getQuerySeq(queryClient, hashKey(flatKey))).toBe(43n);
      expect(calls).toEqual([
        {
          url: '/api/v1/mail/conversations',
          query: expect.objectContaining({ view: 'all_inboxes' }),
        },
        {
          url: '/api/v1/mail/messages',
          query: expect.objectContaining({ view: 'all_inboxes', sort: 'newest' }),
        },
      ]);
      expect(calls[0]?.query).not.toHaveProperty('cursor');
    } finally {
      queryClient.clear();
      await store.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('refetches Calendar ranges and open Task lists with the parameters in their keys', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-prefetch-fetchers-'));
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    try {
      const { apiClient, calls } = createFakeApiClient();
      const stores = createTestStores(store, apiClient);
      const fetcherFor = createBackgroundPrefetchFetchers({ stores });

      const calendarRange = await fetcherFor([
        'calendar',
        'occurrences',
        '2026-12-14',
        '2026-12-21',
        'Asia/Tokyo',
      ])!(undefined);
      const tasks = await fetcherFor(['tasks', 'list', 'all', 'Europe/Oslo', 'travel'])!(undefined);

      expect(calls[0]).toEqual({
        url: '/api/v1/calendar/occurrences',
        query: expect.objectContaining({ timezone: 'Asia/Tokyo' }),
      });
      expect(calendarRange).toEqual({ items: [], incomplete: false });
      expect(calls[1]).toEqual({
        url: '/api/v1/tasks',
        query: expect.objectContaining({ view: 'board', timezone: 'Europe/Oslo', tag: ['travel'] }),
      });
      expect(tasks).toEqual([{ id: 'tsk_1', title: 'Check the ferry timetable' }]);
    } finally {
      await store.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects when stores.mail.fetchListPage falls back to cached data on 503 instead of reporting a fresh refresh', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-prefetch-mail-503-'));
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    try {
      const apiClient = {
        GET: jest.fn(async () => ({
          data: undefined,
          response: new Response(null, { status: 503 }),
        })),
      } as unknown as OutpostApiClient;
      const stores = createTestStores(store, apiClient);
      // Warm SQLite cache so `fetchListPage` returns `{ fromCache: true }` on HTTP 503.
      await stores.mail.writeAccounts([
        {
          id: 'acc_1',
          email: 'ada@example.test',
          include_in_all_inboxes: true,
          local_copy_window: '90d',
          state: 'ready',
        } as never,
      ]);
      await stores.mail.writeFolders([
        {
          id: 'fld_inbox',
          account_id: 'acc_1',
          role: 'inbox',
          display_name: 'Inbox',
          imap_name: 'INBOX',
          delimiter: '/',
          selectable: true,
          unread_count: 1,
          total_count: 1,
        },
      ]);
      await stores.mail.upsertConversations([
        {
          threadId: 'thr_warm',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Cached before 503',
          latestAt: '2026-12-20T10:00:00Z',
          summary: {
            id: 'thr_warm',
            account_id: 'acc_1',
            latest_message_id: 'msg_warm',
            subject: 'Cached before 503',
            snippet: 'Warm cache',
            latest_at: '2026-12-20T10:00:00Z',
            sort_at: '2026-12-20T10:00:00Z',
            is_read: false,
            is_flagged: false,
            is_pinned: false,
            has_attachments: false,
            message_count: 1,
            unread_count: 1,
          },
        },
      ]);

      const fetcherFor = createBackgroundPrefetchFetchers({ stores, queryClient });
      const groupedKey = [
        'mail',
        'list',
        DEFAULT_INBOX_SELECTION_KEY,
        'grouped',
        'default',
      ] as const;
      const grouped = fetcherFor(groupedKey);
      expect(grouped).not.toBeNull();
      await expect(grouped!(undefined)).rejects.toThrow(/503/i);
      expect(getQuerySeq(queryClient, hashKey(groupedKey))).toBeUndefined();

      // Also verify the explicit `fromCache: true` guard when a store returns cached fallback data.
      const fallbackStores = createTestMobileAppStores({
        mail: {
          fetchListPage: jest.fn(async () => ({
            page: { items: [], nextCursor: null, hasMore: false, totalCount: 0 },
            latestSeq: null,
            fromCache: true,
            cacheWrite: {
              status: 'none' as const,
              committed: false,
              writtenCount: 0,
              skippedFencedCount: 0,
              skippedStaleCount: 0,
            },
          })),
        },
      });
      const fallbackFetcher = createBackgroundPrefetchFetchers({
        stores: fallbackStores,
        queryClient,
      })(groupedKey);
      expect(fallbackFetcher).not.toBeNull();
      await expect(fallbackFetcher!(undefined)).rejects.toThrow(/cached data/i);
      expect(getQuerySeq(queryClient, hashKey(groupedKey))).toBeUndefined();
    } finally {
      queryClient.clear();
      await store.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('has no fetch code for anything else, including other mailboxes, mail/tasks/calendar without stores, and malformed keys', () => {
    const fetcherFor = createBackgroundPrefetchFetchers({});
    expect(
      fetcherFor(['mail', 'list', DEFAULT_INBOX_SELECTION_KEY, 'grouped', 'default']),
    ).toBeNull();
    expect(fetcherFor(['mail', 'list', 'folder:mfl_archive', 'grouped', 'default'])).toBeNull();
    expect(
      fetcherFor(['mail', 'list', DEFAULT_INBOX_SELECTION_KEY, 'grouped', 'oldest']),
    ).toBeNull();
    expect(fetcherFor(['tasks', 'list', 'all', 'UTC'])).toBeNull();
    expect(fetcherFor(['tasks', 'paged', 'archive', 'UTC', 50])).toBeNull();
    expect(fetcherFor(['calendar', 'occurrences', '2026-12-14', '2026-12-21', 'UTC'])).toBeNull();
    expect(fetcherFor(['calendar', 'occurrences', 20261214])).toBeNull();
    expect(fetcherFor(['drive', 'list', 'root'])).toBeNull();
  });
});

describe('Mail background prefetch (1-year cap, short vs full budget, safe HTML, disk-full guard)', () => {
  const NOW = Date.parse('2026-12-20T12:00:00.000Z');
  const DAY_MS = 24 * 60 * 60 * 1000;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-prefetch-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('respects each account Local-Copy Window (default 90d) and caps "all" accounts at 1 year max', () => {
    expect(DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS).toBe(90);
    expect(MOBILE_MAIL_PREFETCH_MAX_DAYS).toBe(365);
    expect(resolveMobileMailPrefetchWindowDays('30d')).toBe(30);
    expect(resolveMobileMailPrefetchWindowDays('90d')).toBe(90);
    expect(resolveMobileMailPrefetchWindowDays(undefined)).toBe(90);
    expect(resolveMobileMailPrefetchWindowDays('1y')).toBe(365);
    expect(resolveMobileMailPrefetchWindowDays('all')).toBe(365);
    expect(resolveMobileMailPrefetchCutoffMs('30d', NOW)).toBe(NOW - 30 * DAY_MS);
    expect(resolveMobileMailPrefetchCutoffMs('all', NOW)).toBe(NOW - 365 * DAY_MS);
  });

  it('short daytime bursts refresh folders, counts, and newest Inbox mail without crawling Archive backfill', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'short.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const requestedUrls: string[] = [];
    const apiClient = {
      GET: jest.fn(
        async (
          url: string,
          opts?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> } },
        ) => {
          const folderId = opts?.params?.query?.folder_id;
          const id = opts?.params?.path?.id;
          requestedUrls.push(
            `${url}${id ? `:${id}` : ''}${folderId ? `?folder=${String(folderId)}` : ''}`,
          );

          if (url === '/api/v1/mail/accounts') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'acc_1',
                    email: 'alex@example.com',
                    include_in_all_inboxes: true,
                    local_copy_window: '90d',
                    state: 'connected',
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/mail/folders') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'fld_inbox',
                    account_id: 'acc_1',
                    role: 'inbox',
                    display_name: 'Inbox',
                    selectable: true,
                    unread_count: 2,
                    total_count: 10,
                  },
                  {
                    id: 'fld_archive',
                    account_id: 'acc_1',
                    role: 'archive',
                    display_name: 'Archive',
                    selectable: true,
                    unread_count: 0,
                    total_count: 200,
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/mail/views') {
            return { response: new Response(null, { status: 200 }), data: { items: [] } };
          }
          if (url === '/api/v1/mail/follow-ups/counts') {
            return {
              response: new Response(null, { status: 200 }),
              data: { due_count: 1, waiting_count: 2 },
            };
          }
          if (url === '/api/v1/mail/snoozes/counts') {
            return {
              response: new Response(null, { status: 200 }),
              data: { conversation_count: 0, message_count: 0 },
            };
          }
          if (url === '/api/v1/mail/vips') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], resolved_emails: [] },
            };
          }
          if (url === '/api/v1/mail/conversations') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'thr_new',
                    account_id: 'acc_1',
                    latest_message_id: 'msg_new',
                    subject: 'Fresh daytime message',
                    snippet: 'Hello',
                    latest_at: '2026-12-20T11:30:00.000Z',
                    sort_at: '2026-12-20T11:30:00.000Z',
                    is_read: false,
                    is_flagged: false,
                    is_pinned: false,
                    has_attachments: true,
                    message_count: 1,
                    unread_count: 1,
                  },
                ],
                has_more: true,
                next_cursor: 'cur_page_2',
              },
            };
          }
          if (url === '/api/v1/mail/conversations/{id}') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id: 'thr_new',
                account_id: 'acc_1',
                subject: 'Fresh daytime message',
                drafts: [],
                messages: [
                  {
                    id: 'msg_new',
                    thread_id: 'thr_new',
                    account_id: 'acc_1',
                    folder_id: 'fld_inbox',
                    etag: 'etag_new',
                    subject: 'Fresh daytime message',
                    snippet: 'Hello',
                    received_at: '2026-12-20T11:30:00.000Z',
                    sort_at: '2026-12-20T11:30:00.000Z',
                    is_read: false,
                    is_flagged: false,
                    is_pinned: false,
                    is_answered: false,
                    is_draft: false,
                    is_sent: false,
                    has_attachments: true,
                    has_html: true,
                    size_bytes: 1024,
                    uid: 1,
                    copy_ids: ['msg_new'],
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/mail/messages/{id}') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id: 'msg_new',
                thread_id: 'thr_new',
                account_id: 'acc_1',
                folder_id: 'fld_inbox',
                etag: 'etag_new',
                subject: 'Fresh daytime message',
                snippet: 'Hello',
                body_text: 'Plain body',
                body_fetched: true,
                received_at: '2026-12-20T11:30:00.000Z',
                is_read: false,
                is_flagged: false,
                is_pinned: false,
                is_answered: false,
                is_draft: false,
                has_attachments: true,
                has_html: true,
                attachments: [
                  {
                    id: 'att_1',
                    filename: 'report.pdf',
                    size_bytes: 50000,
                    content_type: 'application/pdf',
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/mail/messages/{id}/html') {
            expect(opts?.params?.query?.load_remote).not.toBe(true);
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id: 'msg_new',
                html: '<!DOCTYPE html><html><head></head><body><p>Safe daytime HTML</p></body></html>',
                content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
                remote_content_blocked: true,
                blocked_remote_count: 1,
                inline_images: [],
                remote_images_loaded: false,
                remote_image_count: 1,
                sender_address: 'sender@example.com',
                sender_always_loads: false,
              },
            };
          }
          return { response: new Response(null, { status: 404 }) };
        },
      ),
    } as unknown as OutpostApiClient;

    try {
      const stores = createTestStores(store, apiClient, {
        httpTransport: { instanceUrl: 'https://mail.outpost.test' },
      });
      const persistedKeys: unknown[] = [];
      const runMailPrefetch = createMailBackgroundPrefetchRunner({
        stores,
        queryClient,
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      const result = await runMailPrefetch({
        budget: 'short',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });

      expect(result.stoppedOnDiskFull).toBe(false);
      // Unvisited Mail tab metadata & Inbox page 1 seeded into QueryClient + persisted.
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.folders)).toHaveLength(2);
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.followUpCounts)).toEqual({
        due_count: 1,
        waiting_count: 2,
      });
      expect(
        queryClient.getQueryData(
          MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, true, 'default'),
        ),
      ).toBeDefined();
      expect(persistedKeys.length).toBeGreaterThanOrEqual(3);

      // Newest conversation JSON, message JSON, and safe HTML cached in indexed bulk tables.
      expect((await stores.mail.readCachedConversation('thr_new'))?.detail).toBeTruthy();
      expect((await stores.mail.readCachedMessage('msg_new'))?.detail).toBeTruthy();
      expect((await stores.mail.readSafeHtml('msg_new'))?.html).toContain('Safe daytime HTML');

      // Short burst did NOT crawl Archive folder or download attachments.
      expect(requestedUrls.some((u) => u.includes('folder=fld_archive'))).toBe(false);
      expect(requestedUrls.some((u) => u.includes('attachments'))).toBe(false);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('full backfill walks folders up to each account Local-Copy Window (capped at 1y for "all"), refuses remote-proxy HTML, prunes out-of-window rows, and resumes after abort', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'full.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const recentIso = new Date(NOW - 5 * DAY_MS).toISOString();
    const withinYearIso = new Date(NOW - 200 * DAY_MS).toISOString();
    const overYearIso = new Date(NOW - 400 * DAY_MS).toISOString();
    const over30dIso = new Date(NOW - 45 * DAY_MS).toISOString();

    const makeConvSummary = (
      id: string,
      accountId: string,
      msgId: string,
      latestAt: string,
      isPinned = false,
    ) => ({
      id,
      account_id: accountId,
      latest_message_id: msgId,
      subject: `Subject ${id}`,
      snippet: `Snippet ${id}`,
      latest_at: latestAt,
      sort_at: latestAt,
      is_read: false,
      is_flagged: false,
      is_pinned: isPinned,
      has_attachments: false,
      message_count: 1,
      unread_count: 1,
    });

    const convDetails: Record<
      string,
      { accountId: string; folderId: string; msgId: string; dateIso: string; unsafeHtml?: boolean }
    > = {
      thr_all_1: {
        accountId: 'acc_all',
        folderId: 'fld_all_inbox',
        msgId: 'msg_all_1',
        dateIso: recentIso,
      },
      thr_all_2: {
        accountId: 'acc_all',
        folderId: 'fld_all_archive',
        msgId: 'msg_all_2',
        dateIso: withinYearIso,
        unsafeHtml: true,
      },
      thr_30d_1: {
        accountId: 'acc_30d',
        folderId: 'fld_30d_inbox',
        msgId: 'msg_30d_1',
        dateIso: recentIso,
      },
    };

    const apiClient = {
      GET: jest.fn(
        async (
          url: string,
          opts?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> } },
        ) => {
          if (url === '/api/v1/mail/accounts') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'acc_all',
                    email: 'all@example.com',
                    include_in_all_inboxes: true,
                    local_copy_window: 'all',
                    state: 'connected',
                  },
                  {
                    id: 'acc_30d',
                    email: 'short@example.com',
                    include_in_all_inboxes: true,
                    local_copy_window: '30d',
                    state: 'connected',
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/mail/folders') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'fld_all_inbox',
                    account_id: 'acc_all',
                    role: 'inbox',
                    display_name: 'Inbox',
                    selectable: true,
                    unread_count: 1,
                    total_count: 1,
                  },
                  {
                    id: 'fld_all_archive',
                    account_id: 'acc_all',
                    role: 'archive',
                    display_name: 'Archive',
                    selectable: true,
                    unread_count: 0,
                    total_count: 2,
                  },
                  {
                    id: 'fld_30d_inbox',
                    account_id: 'acc_30d',
                    role: 'inbox',
                    display_name: 'Inbox',
                    selectable: true,
                    unread_count: 1,
                    total_count: 2,
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/mail/views') {
            return { response: new Response(null, { status: 200 }), data: { items: [] } };
          }
          if (url === '/api/v1/mail/follow-ups/counts') {
            return {
              response: new Response(null, { status: 200 }),
              data: { due_count: 0, waiting_count: 0 },
            };
          }
          if (url === '/api/v1/mail/snoozes/counts') {
            return {
              response: new Response(null, { status: 200 }),
              data: { conversation_count: 0, message_count: 0 },
            };
          }
          if (url === '/api/v1/mail/vips') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], resolved_emails: [] },
            };
          }
          if (url === '/api/v1/mail/conversations') {
            const folderId = opts?.params?.query?.folder_id;
            const cursor = opts?.params?.query?.cursor;
            if (!folderId) {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    makeConvSummary('thr_all_1', 'acc_all', 'msg_all_1', recentIso),
                    makeConvSummary('thr_30d_1', 'acc_30d', 'msg_30d_1', recentIso),
                  ],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (folderId === 'fld_all_inbox') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    // Old pinned item at top must NOT prematurely halt pagination!
                    makeConvSummary(
                      'thr_pinned_old',
                      'acc_all',
                      'msg_pinned_old',
                      overYearIso,
                      true,
                    ),
                    makeConvSummary('thr_all_1', 'acc_all', 'msg_all_1', recentIso),
                  ],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (folderId === 'fld_all_archive') {
              if (!cursor) {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [makeConvSummary('thr_all_2', 'acc_all', 'msg_all_2', withinYearIso)],
                    has_more: true,
                    next_cursor: 'cur_archive_p2',
                  },
                };
              }
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    makeConvSummary('thr_over_year', 'acc_all', 'msg_over_year', overYearIso),
                  ],
                  has_more: true,
                  next_cursor: 'cur_archive_p3_should_not_fetch',
                },
              };
            }
            if (folderId === 'fld_30d_inbox') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    makeConvSummary('thr_30d_1', 'acc_30d', 'msg_30d_1', recentIso),
                    makeConvSummary('thr_30d_too_old', 'acc_30d', 'msg_30d_too_old', over30dIso),
                  ],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
          }
          if (url === '/api/v1/mail/conversations/{id}') {
            const id = opts?.params?.path?.id ?? '';
            const meta = convDetails[id];
            if (!meta) return { response: new Response(null, { status: 404 }) };
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id,
                account_id: meta.accountId,
                subject: `Subject ${id}`,
                drafts: [],
                messages: [
                  {
                    id: meta.msgId,
                    thread_id: id,
                    account_id: meta.accountId,
                    folder_id: meta.folderId,
                    etag: `etag_${meta.msgId}`,
                    subject: `Subject ${id}`,
                    snippet: `Snippet ${id}`,
                    received_at: meta.dateIso,
                    sort_at: meta.dateIso,
                    is_read: false,
                    is_flagged: false,
                    is_pinned: false,
                    is_answered: false,
                    is_draft: false,
                    is_sent: false,
                    has_attachments: false,
                    has_html: true,
                    size_bytes: 512,
                    uid: 1,
                    copy_ids: [meta.msgId],
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/mail/messages/{id}') {
            const id = opts?.params?.path?.id ?? '';
            const entry = Object.entries(convDetails).find(([, v]) => v.msgId === id);
            if (!entry) return { response: new Response(null, { status: 404 }) };
            const [thrId, meta] = entry;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id,
                thread_id: thrId,
                account_id: meta.accountId,
                folder_id: meta.folderId,
                etag: `etag_${id}`,
                subject: `Subject ${thrId}`,
                snippet: `Snippet ${thrId}`,
                body_text: `Body ${id}`,
                body_fetched: true,
                received_at: meta.dateIso,
                is_read: false,
                is_flagged: false,
                is_pinned: false,
                is_answered: false,
                is_draft: false,
                has_attachments: false,
                has_html: true,
                attachments: [],
              },
            };
          }
          if (url === '/api/v1/mail/messages/{id}/html') {
            const id = opts?.params?.path?.id ?? '';
            const entry = Object.values(convDetails).find((v) => v.msgId === id);
            if (entry?.unsafeHtml) {
              // Simulate sender_always_loads=true returning signed proxy URLs: MUST NOT be persisted!
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  id,
                  html: '<!DOCTYPE html><html><body><img src="/api/v1/mail/remote-image?u=https://x.test/a.png&amp;sig=signed24h"/></body></html>',
                  content_security_policy:
                    "default-src 'none'; img-src data: 'self'; script-src 'none'",
                  remote_content_blocked: false,
                  blocked_remote_count: 0,
                  inline_images: [],
                  remote_images_loaded: true,
                  remote_image_count: 1,
                  sender_address: 'trusted@example.com',
                  sender_always_loads: true,
                },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id,
                html: `<!DOCTYPE html><html><head></head><body><p>Safe ${id}</p></body></html>`,
                content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
                remote_content_blocked: true,
                blocked_remote_count: 0,
                inline_images: [],
                remote_images_loaded: false,
                remote_image_count: 0,
                sender_address: 'sender@example.com',
                sender_always_loads: false,
              },
            };
          }
          return { response: new Response(null, { status: 404 }) };
        },
      ),
    } as unknown as OutpostApiClient;

    try {
      const stores = createTestStores(store, apiClient, {
        httpTransport: { instanceUrl: 'https://mail.outpost.test' },
      });

      // Seed an out-of-window cached row (> 1 year old) to verify pruning.
      await stores.mail.upsertConversations([
        {
          threadId: 'thr_ancient',
          accountId: 'acc_all',
          primaryFolderId: 'fld_all_archive',
          folderIds: ['fld_all_archive'],
          subject: '2024 receipt',
          latestAt: '2024-06-01T10:00:00.000Z',
          summary: { id: 'thr_ancient' },
        },
      ]);
      await stores.mail.upsertMessages([
        {
          messageId: 'msg_ancient',
          threadId: 'thr_ancient',
          accountId: 'acc_all',
          folderId: 'fld_all_archive',
          dateIso: '2024-06-01T10:00:00.000Z',
        },
      ]);

      const runMailPrefetch = createMailBackgroundPrefetchRunner({
        stores,
        queryClient,
      });

      const result = await runMailPrefetch({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });

      expect(result.stoppedOnDiskFull).toBe(false);
      // Out-of-window ancient row pruned.
      expect(await stores.mail.readCachedConversation('thr_ancient')).toBeNull();
      expect(await stores.mail.readCachedMessage('msg_ancient')).toBeNull();

      // In-window conversations & messages cached across Inbox and Archive.
      expect((await stores.mail.readCachedConversation('thr_all_1'))?.detail).toBeTruthy();
      expect((await stores.mail.readCachedConversation('thr_all_2'))?.detail).toBeTruthy();
      expect((await stores.mail.readCachedConversation('thr_30d_1'))?.detail).toBeTruthy();
      expect(
        (await stores.mail.listCachedConversations({ folderId: 'fld_all_archive' })).map(
          (c) => c.threadId,
        ),
      ).toEqual(['thr_all_2']);

      // Strictly stopped at 1y cap for "all" account and 30d window for "30d" account.
      expect(await stores.mail.readCachedConversation('thr_over_year')).toBeNull();
      expect(await stores.mail.readCachedConversation('thr_30d_too_old')).toBeNull();

      // Safe blocked HTML persisted for msg_all_1 & msg_30d_1; signed proxy HTML refused for msg_all_2!
      expect((await stores.mail.readSafeHtml('msg_all_1'))?.html).toContain('Safe msg_all_1');
      expect((await stores.mail.readSafeHtml('msg_30d_1'))?.html).toContain('Safe msg_30d_1');
      expect(await stores.mail.readSafeHtml('msg_all_2')).toBeNull();
      expect(result.skippedUnsafeHtmlCount).toBe(1);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('stops cleanly on SQLITE_FULL without throwing or breaking the app', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'disk-full.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    jest.spyOn(store, 'withTransaction').mockImplementation(async () => {
      throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
        code: 'SQLITE_FULL',
      });
    });

    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/mail/accounts') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'acc_1',
                  email: 'a@example.com',
                  include_in_all_inboxes: true,
                  local_copy_window: '90d',
                  state: 'connected',
                },
              ],
            },
          };
        }
        if (url === '/api/v1/mail/folders') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'fld_inbox',
                  account_id: 'acc_1',
                  role: 'inbox',
                  display_name: 'Inbox',
                  selectable: true,
                  unread_count: 1,
                  total_count: 1,
                },
              ],
            },
          };
        }
        if (url === '/api/v1/mail/conversations') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'thr_1',
                  account_id: 'acc_1',
                  latest_message_id: 'msg_1',
                  subject: 'Disk full test',
                  snippet: 'Hi',
                  latest_at: '2026-12-20T11:00:00.000Z',
                  sort_at: '2026-12-20T11:00:00.000Z',
                  is_read: false,
                  is_flagged: false,
                  is_pinned: false,
                  has_attachments: false,
                  message_count: 1,
                  unread_count: 1,
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        return { response: new Response(null, { status: 200 }), data: { items: [] } };
      }),
    } as unknown as OutpostApiClient;

    try {
      const diskFullGuard = createDiskFullGuard();
      const stores = createTestStores(store, apiClient, {
        httpTransport: { instanceUrl: 'https://mail.outpost.test' },
      });
      const runMailPrefetch = createMailBackgroundPrefetchRunner({
        stores,
        queryClient,
      });

      const result = await runMailPrefetch({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard,
      });

      expect(result.stoppedOnDiskFull).toBe(true);
      expect(diskFullGuard.isDiskFull()).toBe(true);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('resumes multi-page full backfill across wakeups from the saved deep cursor without overwriting it on head scan, picks up new replies, removes archived threads, and handles resurfaced old sort_at threads', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'resume-and-edge-cases.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const recentIso = new Date(NOW - 2 * DAY_MS).toISOString();
    const midIso = new Date(NOW - 20 * DAY_MS).toISOString();
    const olderIso = new Date(NOW - 40 * DAY_MS).toISOString();
    const ancientIso = new Date(NOW - 500 * DAY_MS).toISOString();

    const controller1 = new AbortController();
    let abortedOnce = false;
    const observedArchiveCursors: (string | undefined)[] = [];

    const makeConvSummary = (
      id: string,
      msgId: string,
      latestAt: string,
      opts?: { sortAt?: string; messageCount?: number },
    ) => ({
      id,
      account_id: 'acc_1',
      latest_message_id: msgId,
      subject: id,
      snippet: id,
      latest_at: latestAt,
      sort_at: opts?.sortAt ?? latestAt,
      is_read: true,
      is_flagged: false,
      is_pinned: false,
      has_attachments: false,
      message_count: opts?.messageCount ?? 1,
      unread_count: 0,
    });

    const apiClient = {
      GET: jest.fn(
        async (
          url: string,
          opts?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> } },
        ) => {
          if (url === '/api/v1/mail/accounts') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'acc_1',
                    email: 'a@example.com',
                    include_in_all_inboxes: true,
                    local_copy_window: '90d',
                    state: 'connected',
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/mail/folders') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'fld_inbox',
                    account_id: 'acc_1',
                    role: 'inbox',
                    display_name: 'Inbox',
                    selectable: true,
                    unread_count: 0,
                    total_count: 1,
                  },
                  {
                    id: 'fld_archive',
                    account_id: 'acc_1',
                    role: 'archive',
                    display_name: 'Archive',
                    selectable: true,
                    unread_count: 0,
                    total_count: 3,
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/mail/conversations') {
            const folderId = opts?.params?.query?.folder_id;
            const cursor = opts?.params?.query?.cursor as string | undefined;
            if (!folderId) {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [], has_more: false, next_cursor: null },
              };
            }
            if (folderId === 'fld_inbox') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    // New reply msg_r2 arrived on cached thread thr_reply!
                    makeConvSummary('thr_reply', 'msg_r2', recentIso, { messageCount: 2 }),
                  ],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (folderId === 'fld_archive') {
              observedArchiveCursors.push(cursor);
              if (!cursor) {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [
                      // Old resurfaced/draft-bumped thread with ancient latest_at but recent sort_at MUST NOT cut off pagination!
                      makeConvSummary('thr_resurfaced', 'msg_resurfaced', ancientIso, {
                        sortAt: recentIso,
                      }),
                      makeConvSummary('thr_p1', 'msg_p1', recentIso),
                    ],
                    has_more: true,
                    next_cursor: 'cur_page_2',
                  },
                };
              }
              if (cursor === 'cur_page_2') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [makeConvSummary('thr_p2', 'msg_p2', midIso)],
                    has_more: true,
                    next_cursor: 'cur_page_3',
                  },
                };
              }
              if (cursor === 'cur_page_3') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [makeConvSummary('thr_p3', 'msg_p3', olderIso)],
                    has_more: false,
                    next_cursor: null,
                  },
                };
              }
            }
          }
          if (url === '/api/v1/mail/conversations/{id}') {
            const id = opts?.params?.path?.id ?? '';
            if (id === 'thr_p2' && !abortedOnce) {
              // Abort AFTER page 1 persisted cur_page_2 and while hydrating page 2!
              abortedOnce = true;
              controller1.abort();
            }
            if (id === 'thr_reply') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  id: 'thr_reply',
                  account_id: 'acc_1',
                  subject: 'Ongoing thread',
                  drafts: [],
                  messages: [
                    {
                      id: 'msg_r2',
                      thread_id: 'thr_reply',
                      account_id: 'acc_1',
                      folder_id: 'fld_inbox',
                      etag: 'e_r2',
                      subject: 'Re: Ongoing thread',
                      snippet: 'New reply',
                      received_at: recentIso,
                      sort_at: recentIso,
                      is_read: false,
                      is_flagged: false,
                      is_pinned: false,
                      is_answered: false,
                      is_draft: false,
                      is_sent: false,
                      has_attachments: false,
                      has_html: false,
                      size_bytes: 100,
                      uid: 2,
                      copy_ids: ['msg_r2'],
                    },
                    {
                      id: 'msg_r1',
                      thread_id: 'thr_reply',
                      account_id: 'acc_1',
                      folder_id: 'fld_inbox',
                      etag: 'e_r1',
                      subject: 'Ongoing thread',
                      snippet: 'First',
                      received_at: midIso,
                      sort_at: midIso,
                      is_read: true,
                      is_flagged: false,
                      is_pinned: false,
                      is_answered: false,
                      is_draft: false,
                      is_sent: false,
                      has_attachments: false,
                      has_html: false,
                      size_bytes: 100,
                      uid: 1,
                      copy_ids: ['msg_r1'],
                    },
                  ],
                },
              };
            }
            const msgId = `msg_${id.replace(/^thr_/, '')}`;
            const dt = id === 'thr_p3' ? olderIso : id === 'thr_p2' ? midIso : recentIso;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id,
                account_id: 'acc_1',
                subject: id,
                drafts: [],
                messages: [
                  {
                    id: msgId,
                    thread_id: id,
                    account_id: 'acc_1',
                    folder_id: 'fld_archive',
                    etag: `e_${msgId}`,
                    subject: id,
                    snippet: id,
                    received_at: dt,
                    sort_at: dt,
                    is_read: true,
                    is_flagged: false,
                    is_pinned: false,
                    is_answered: false,
                    is_draft: false,
                    is_sent: false,
                    has_attachments: false,
                    has_html: false,
                    size_bytes: 100,
                    uid: 1,
                    copy_ids: [msgId],
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/mail/messages/{id}') {
            const id = opts?.params?.path?.id ?? '';
            const thrId =
              id === 'msg_r1' || id === 'msg_r2' ? 'thr_reply' : `thr_${id.replace(/^msg_/, '')}`;
            const folderId = thrId === 'thr_reply' ? 'fld_inbox' : 'fld_archive';
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id,
                thread_id: thrId,
                account_id: 'acc_1',
                folder_id: folderId,
                etag: `e_${id}`,
                subject: thrId,
                snippet: thrId,
                body_text: `Body ${id}`,
                body_fetched: true,
                received_at: recentIso,
                is_read: true,
                is_flagged: false,
                is_pinned: false,
                is_answered: false,
                is_draft: false,
                has_attachments: false,
                has_html: false,
                attachments: [],
              },
            };
          }
          return { response: new Response(null, { status: 200 }), data: { items: [] } };
        },
      ),
    } as unknown as OutpostApiClient;

    try {
      const stores = createTestStores(store, apiClient, {
        httpTransport: { instanceUrl: 'https://mail.outpost.test' },
      });

      // Pre-cache:
      // 1. thr_reply with only msg_r1 (so wakeup must detect new reply msg_r2!)
      // 2. thr_archived_away in fld_inbox (no longer in Inbox on server -> must drop fld_inbox link!)
      await stores.mail.upsertConversations([
        {
          threadId: 'thr_reply',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Ongoing thread',
          latestAt: midIso,
          summary: { id: 'thr_reply', latest_message_id: 'msg_r1', message_count: 1 },
          detail: {
            id: 'thr_reply',
            account_id: 'acc_1',
            subject: 'Ongoing thread',
            drafts: [],
            messages: [
              {
                id: 'msg_r1',
                thread_id: 'thr_reply',
                account_id: 'acc_1',
                folder_id: 'fld_inbox',
                received_at: midIso,
              },
            ],
          },
        },
        {
          threadId: 'thr_archived_away',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Archived on Web',
          latestAt: recentIso,
          summary: { id: 'thr_archived_away', latest_message_id: 'msg_arch' },
        },
      ]);

      const runMailPrefetch = createMailBackgroundPrefetchRunner({
        stores,
        queryClient,
      });

      // Wakeup 1:
      // - Picks up new reply msg_r2 on cached thr_reply
      // - Removes archived thr_archived_away from fld_inbox
      // - Does NOT stop on old resurfaced thread thr_resurfaced, persists cur_page_2, then aborts on page 2.
      const first = await runMailPrefetch({
        budget: 'full',
        signal: controller1.signal,
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(first.aborted).toBe(true);

      // Finding #3: cached thread picked up new reply msg_r2!
      const updatedReply = await stores.mail.readCachedConversation<
        { id: string },
        { messages: { id: string }[] }
      >('thr_reply');
      expect(updatedReply?.detail?.messages.map((m) => m.id)).toEqual(['msg_r2', 'msg_r1']);
      expect(await stores.mail.readCachedMessage('msg_r2')).not.toBeNull();

      // Finding #6: archived thread was removed from fld_inbox!
      expect(
        (await stores.mail.listCachedConversations({ folderId: 'fld_inbox' })).map(
          (c) => c.threadId,
        ),
      ).toEqual(['thr_reply']);

      // Finding #8 & #17: cur_page_2 was saved before abort, and page 3 hasn't been cached yet.
      const savedState = await readCacheValue<{ resumeCursor: string | null }>(
        store,
        'mail:prefetch:folder:fld_archive',
      );
      expect(savedState?.resumeCursor).toBe('cur_page_2');
      expect(await stores.mail.readCachedConversation('thr_p3')).toBeNull();

      // Wakeup 2: head scan stops on already-cached page 1 without overwriting cur_page_2,
      // then resumes at cur_page_2 -> cur_page_3 and completes backfill!
      const cursorsBeforeSecond = observedArchiveCursors.length;
      const second = await runMailPrefetch({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(second.aborted).toBe(false);
      expect(await stores.mail.readCachedConversation('thr_p3')).not.toBeNull();
      const secondRunCursors = observedArchiveCursors.slice(cursorsBeforeSecond);
      expect(secondRunCursors).toEqual([undefined, 'cur_page_2', 'cur_page_3']);

      const completedState = await readCacheValue<{
        resumeCursor: string | null;
        completedWindowDays: number | null;
      }>(store, 'mail:prefetch:folder:fld_archive');
      expect(completedState?.resumeCursor).toBeNull();
      expect(completedState?.completedWindowDays).toBe(90);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('bridges incremental stores.mail.prefetchBackground onStep snapshots into QueryClient with latestSeq, preserves multi-page Inbox, guards stale Mail View updates, and surfaces staleGeneration (#1789)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    try {
      const inboxFlatNewestKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, false, 'newest');
      const inboxMidFlightKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, false, 'default');
      const inboxScrolledKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, true, 'default');
      const vipViewKey = MAIL_QUERY_KEYS.list('mail_view:vip', false, 'default');
      const staleViewKey = MAIL_QUERY_KEYS.list('mail_view:mrl_1', false, 'default');

      queryClient.setQueryData(['me', 'preferences'], {
        mail_conversation_grouping: false,
        mail_hidden_views: ['newsletters'],
      });
      queryClient.setQueryData(inboxFlatNewestKey, {
        pages: [{ items: [], nextCursor: null, hasMore: false, totalCount: 0 }],
        pageParams: [undefined],
      });
      queryClient.setQueryData(inboxMidFlightKey, {
        pages: [{ items: [], nextCursor: null, hasMore: false, totalCount: 0 }],
        pageParams: [undefined],
      });
      queryClient.setQueryData(inboxScrolledKey, {
        pages: [
          { items: [], nextCursor: 'cur_2', hasMore: true, totalCount: 50 },
          { items: [], nextCursor: null, hasMore: false, totalCount: 25 },
        ],
        pageParams: [undefined, 'cur_2'],
      });
      queryClient.setQueryData(vipViewKey, {
        pages: [{ items: [], nextCursor: null, hasMore: false, totalCount: 0 }],
        pageParams: [undefined],
      });
      queryClient.setQueryData(staleViewKey, {
        pages: [{ items: [], nextCursor: null, hasMore: false, totalCount: 0 }],
        pageParams: [undefined],
      });
      queryClient.setQueryData(MAIL_QUERY_KEYS.followUps, { due: [], waiting: [] });

      const samplePage = {
        items: [],
        nextCursor: 'cur_next',
        hasMore: true,
        totalCount: 1,
      };
      const persistedKeys: unknown[] = [];
      let returnStaleGeneration = false;
      const prefetchBackground = jest.fn(async (opts) => {
        await opts?.onStep?.({ kind: 'accounts', items: [], latestSeq: '10' });
        await opts?.onStep?.({ kind: 'folders', items: [], latestSeq: '11' });
        await opts?.onStep?.({ kind: 'views', items: [], latestSeq: '12' });
        await opts?.onStep?.({
          kind: 'follow_up_counts',
          counts: { due_count: 2, waiting_count: 1 },
          latestSeq: '13',
        });
        await opts?.onStep?.({
          kind: 'snooze_counts',
          counts: { conversation_count: 1, message_count: 1 },
          latestSeq: '14',
        });
        await opts?.onStep?.({
          kind: 'vips',
          vips: { items: [], resolved_emails: ['boss@example.test'] },
          latestSeq: '15',
        });
        await opts?.onStep?.({
          kind: 'follow_ups',
          followUps: { due: [], waiting: [] },
          latestSeq: '16',
        });
        await opts?.onStep?.({
          kind: 'drafts_view',
          page: { items: [], has_more: false, next_cursor: null },
          latestSeq: '17',
        });
        await opts?.onStep?.({
          kind: 'scheduled',
          page: { items: [], has_more: false, next_cursor: null },
          latestSeq: '18',
        });
        await opts?.onStep?.({
          kind: 'outbox',
          items: [],
          latestSeq: '19',
        });
        await opts?.onStep?.({
          kind: 'inbox_page',
          grouping: false,
          sort: 'newest',
          page: samplePage,
          latestSeq: '20',
        });
        // Simulate a newer foreground mutation updating `inboxMidFlightKey` while prefetch was in flight.
        queryClient.setQueryData(
          inboxMidFlightKey,
          {
            pages: [{ items: [], nextCursor: 'live_inbox', hasMore: true, totalCount: 3 }],
            pageParams: [undefined],
          },
          { updatedAt: Date.now() + 10_000 },
        );
        await opts?.onStep?.({
          kind: 'inbox_page',
          grouping: false,
          sort: 'default',
          page: samplePage,
          latestSeq: '20',
        });
        await opts?.onStep?.({
          kind: 'inbox_page',
          grouping: true,
          sort: 'default',
          page: samplePage,
          latestSeq: '21',
        });
        // Simulate a concurrent foreground update to `staleViewKey` mid-flight.
        queryClient.setQueryData(
          staleViewKey,
          {
            pages: [{ items: [], nextCursor: 'live', hasMore: true, totalCount: 5 }],
            pageParams: [undefined],
          },
          { updatedAt: Date.now() + 10_000 },
        );
        await opts?.onStep?.({
          kind: 'mail_view_page',
          viewId: 'vip',
          grouping: false,
          sort: 'default',
          page: samplePage,
          latestSeq: '22',
        });
        await opts?.onStep?.({
          kind: 'mail_view_page',
          viewId: 'mrl_1',
          grouping: false,
          sort: 'default',
          page: samplePage,
          latestSeq: '23',
        });
        await opts?.onStep?.({
          kind: 'mail_view_page',
          viewId: 'unvisited',
          grouping: false,
          sort: 'default',
          page: samplePage,
          latestSeq: '24',
        });
        return {
          budget: opts?.budget ?? 'full',
          accountsProcessed: 1,
          foldersScanned: 1,
          mailViewsPrefetched: 3,
          conversationsCached: 0,
          messagesCached: 0,
          safeHtmlCached: 0,
          skippedUnsafeHtmlCount: 0,
          prunedConversations: 0,
          prunedMessages: 0,
          sweptOrphanLegacyHtmlKeys: 0,
          stoppedOnDiskFull: false,
          aborted: false,
          staleGeneration: returnStaleGeneration,
          failedSteps: [],
        };
      });

      const stores = createTestMobileAppStores({
        mail: { prefetchBackground },
      });
      const runner = createMailBackgroundPrefetchRunner({
        stores,
        queryClient,
        capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      const res = await runner({
        budget: 'short',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(res.failedSteps).toEqual([]);
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          budget: 'short',
          capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
          isGrouped: false,
          hiddenMailViews: ['newsletters'],
          inboxTargets: [
            { grouping: false, sort: 'newest' },
            { grouping: false, sort: 'default' },
            { grouping: true, sort: 'default' },
          ],
        }),
      );

      // Compact launch snapshots persisted in step order with latestSeq recorded.
      expect(persistedKeys).toEqual([
        MAIL_QUERY_KEYS.accounts,
        MAIL_QUERY_KEYS.folders,
        MAIL_QUERY_KEYS.views,
        MAIL_QUERY_KEYS.followUpCounts,
        MAIL_QUERY_KEYS.snoozeCounts,
        MAIL_QUERY_KEYS.vips,
        inboxFlatNewestKey,
      ]);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.accounts))).toBe(10n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.folders))).toBe(11n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.views))).toBe(12n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.followUpCounts))).toBe(13n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.snoozeCounts))).toBe(14n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.vips))).toBe(15n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.followUps))).toBe(16n);
      expect(getQuerySeq(queryClient, hashKey(inboxFlatNewestKey))).toBe(20n);
      expect(getQuerySeq(queryClient, hashKey(vipViewKey))).toBe(22n);

      // Unloaded secondary lists (draftsView, scheduled, outbox) and unvisited Mail Views stay unseeded.
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.draftsView)).toBeUndefined();
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.scheduled)).toBeUndefined();
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.outbox)).toBeUndefined();
      expect(
        queryClient.getQueryData(MAIL_QUERY_KEYS.list('mail_view:unvisited', false, 'default')),
      ).toBeUndefined();

      // Multi-page scrolled Inbox stays at 2 pages (invalidated rather than collapsed),
      // and single-page Inbox updated mid-flight is NOT clobbered.
      const scrolledAfter = queryClient.getQueryData<{ readonly pages: readonly unknown[] }>(
        inboxScrolledKey,
      );
      expect(scrolledAfter?.pages).toHaveLength(2);
      expect(queryClient.getQueryState(inboxScrolledKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryData(inboxMidFlightKey)).toEqual({
        pages: [{ items: [], nextCursor: 'live_inbox', hasMore: true, totalCount: 3 }],
        pageParams: [undefined],
      });

      // Loaded single-page VIP view updated; view updated mid-flight was NOT clobbered.
      expect(queryClient.getQueryData(vipViewKey)).toEqual({
        pages: [samplePage],
        pageParams: [undefined],
      });
      expect(queryClient.getQueryData(staleViewKey)).toEqual({
        pages: [{ items: [], nextCursor: 'live', hasMore: true, totalCount: 5 }],
        pageParams: [undefined],
      });

      // Runner surfaces staleGeneration as `mail:stale_generation` when failedSteps is empty.
      returnStaleGeneration = true;
      const staleRes = await runner({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(staleRes.failedSteps).toEqual(['mail:stale_generation']);
    } finally {
      queryClient.clear();
    }
  });
});

describe('Calendar (±1y), Contacts, and Tasks background prefetch (#1326)', () => {
  const NOW = Date.parse('2026-12-20T12:00:00.000Z');
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-cct-prefetch-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Calendar: prefetches calendars list and ±1y occurrences, never evicts past events once cached, supports on-demand beyond window, and reconciles deletes', async () => {
    const range = resolveCalendarPrefetchRange(NOW, 'UTC', 'full');
    expect(CALENDAR_PREFETCH_PAST_DAYS).toBe(365);
    expect(CALENDAR_PREFETCH_FUTURE_DAYS).toBe(365);
    expect(range.start).toBe('2025-12-20');
    expect(range.end).toBe('2027-12-21');

    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'calendar.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const requestedChunks: { start: string; end: string }[] = [];
      const apiClient = {
        GET: jest.fn(
          async (
            url: string,
            opts?: { params?: { path?: { id?: string }; query?: Record<string, string> } },
          ) => {
            if (url === '/api/v1/calendars') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      id: 'cal_work',
                      name: 'Work',
                      slug: 'work',
                      color: '#3b82f6',
                      order: 0,
                      hidden: false,
                      read_only: false,
                      dav_exposed: true,
                      etag: '"c1"',
                    },
                  ],
                },
              };
            }
            if (url === '/api/v1/calendar/occurrences') {
              const start = opts?.params?.query?.start ?? '';
              const end = opts?.params?.query?.end ?? '';
              requestedChunks.push({ start, end });
              const items = [];
              if (start <= '2026-01-15' && end > '2026-01-15') {
                items.push({
                  id: 'evt_past_in_window',
                  calendar_id: 'cal_work',
                  summary: 'Q1 Kickoff',
                  start: '2026-01-15T09:00:00Z',
                  end: '2026-01-15T10:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: '"e-q1"',
                });
              }
              if (start <= '2027-11-10' && end > '2027-11-10') {
                items.push({
                  id: 'evt_future_in_window',
                  calendar_id: 'cal_work',
                  summary: 'Annual Summit 2027',
                  start: '2027-11-10T14:00:00Z',
                  end: '2027-11-10T15:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: '"e-2027"',
                });
              }
              if (start <= '2029-03-05' && end > '2029-03-05') {
                items.push({
                  id: 'evt_beyond_window',
                  calendar_id: 'cal_work',
                  summary: 'Far Future 2029',
                  start: '2029-03-05T10:00:00Z',
                  end: '2029-03-05T11:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: '"e-2029"',
                });
              }
              return {
                response: new Response(null, { status: 200 }),
                data: { items, incomplete: false, next_cursor: null },
              };
            }
            if (url === '/api/v1/calendar/events/{id}') {
              const id = opts?.params?.path?.id ?? '';
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  id,
                  calendar_id: 'cal_work',
                  summary: 'Updated Summit',
                  start: '2027-11-10T14:00:00Z',
                  end: '2027-11-10T15:00:00Z',
                  etag: '"e-2027-v2"',
                },
              };
            }
            throw new Error(`Unexpected GET ${url}`);
          },
        ),
      } as unknown as OutpostApiClient;

      const stores = createTestStores(store, apiClient);

      // Seed an older past event (2 years ago) that must NEVER be evicted by ±1y refresh.
      await stores.calendar.upsertCachedOccurrences(
        [
          {
            id: 'evt_old_past',
            calendar_id: 'cal_work',
            summary: 'Historical Milestone 2024',
            start: '2024-06-10T10:00:00Z',
            end: '2024-06-10T11:00:00Z',
            editable_start: true,
            recurring: false,
            etag: '"past-1"',
          },
        ],
        { timezone: 'UTC' },
      );

      // Pre-seed an overlapping cached QueryClient occurrence window so we verify incremental persistence.
      const q1Key = CALENDAR_QUERY_KEYS.occurrences('2026-01-01', '2026-02-01', 'UTC');
      queryClient.setQueryData(q1Key, { items: [], incomplete: false });
      const persistedKeys: unknown[] = [];

      const runner = createCalendarBackgroundPrefetchRunner({
        stores,
        queryClient,
        timezone: 'UTC',
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      const res = await runner({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });

      expect(res.stoppedOnDiskFull).toBe(false);
      expect(res.failedSteps).toEqual([]);
      expect(res.calendarsCount).toBe(1);
      expect(requestedChunks[0]?.start).toBe('2025-12-20');
      expect(requestedChunks[requestedChunks.length - 1]?.end).toBe('2027-12-21');
      expect(persistedKeys).toEqual([CALENDAR_QUERY_KEYS.calendars, q1Key]);
      expect(queryClient.getQueryData(q1Key)).toEqual({
        items: [expect.objectContaining({ id: 'evt_past_in_window', summary: 'Q1 Kickoff' })],
        incomplete: false,
      });

      // Full-fidelity calendars list + both ±1y events are cached in cache.db.
      const cachedCalendars = await stores.calendar.readCalendars();
      expect(cachedCalendars.map((c) => c.name)).toEqual(['Work']);

      const q1 = await stores.calendar.readOccurrencesRange({
        start: '2026-01-01',
        end: '2026-02-01',
        timezone: 'UTC',
      });
      expect(q1.items.map((e) => e.summary)).toEqual(['Q1 Kickoff']);

      const nextYear = await stores.calendar.readOccurrencesRange({
        start: '2027-11-01',
        end: '2027-12-01',
        timezone: 'UTC',
      });
      expect(nextYear.items.map((e) => e.summary)).toEqual(['Annual Summit 2027']);

      // Past event from 2024 was NEVER evicted!
      const historical = await stores.calendar.readOccurrencesRange({
        start: '2024-06-01',
        end: '2024-07-01',
        timezone: 'UTC',
      });
      expect(historical.items.map((e) => e.summary)).toEqual(['Historical Milestone 2024']);

      // Beyond-window range fetches on demand and persists into calendar_cached_occurrences.
      await stores.calendar.fetchOccurrencesRange({
        start: '2029-03-01',
        end: '2029-03-31',
        timezone: 'UTC',
      });
      const beyond = await stores.calendar.readOccurrencesRange({
        start: '2029-03-01',
        end: '2029-03-31',
        timezone: 'UTC',
      });
      expect(beyond.items.map((e) => e.summary)).toEqual(['Far Future 2029']);

      // Short quiet delta refresh caches targeted event detail into calendar_cached_events.
      const deltaRes = await runCalendarBackgroundPrefetch({
        stores,
        queryClient,
        timezone: 'UTC',
        budget: 'short',
        now: () => NOW,
        targetEventIds: ['evt_future_in_window'],
      });
      expect(deltaRes.eventsHydrated).toBe(1);
      expect((await stores.calendar.readEventDetail('evt_future_in_window'))?.etag).toBe(
        '"e-2027-v2"',
      );
      expect(
        queryClient.getQueryData(CALENDAR_QUERY_KEYS.eventDetail('evt_future_in_window', '')),
      ).toMatchObject({ id: 'evt_future_in_window', etag: '"e-2027-v2"' });

      // Delete tombstone reconciler evicts deleted events and calendars immediately.
      await stores.reconcileSyncChanges([
        {
          seq: 1,
          pillar: 'calendar',
          resource_type: 'event',
          resource_id: 'evt_future_in_window',
          op: 'delete',
        },
      ]);
      expect(await stores.calendar.readEventDetail('evt_future_in_window')).toBeNull();
      const afterDel = await stores.calendar.readOccurrencesRange({
        start: '2027-11-01',
        end: '2027-12-01',
        timezone: 'UTC',
      });
      expect(afterDel.items).toHaveLength(0);

      // Adapter surfaces unauthorized (401), app_too_old (426), and stale_generation in failedSteps
      // while leaving aborted empty.
      const makeErrorApiClient = (status: number) =>
        ({
          GET: jest.fn(async () => ({
            response: new Response(
              JSON.stringify(
                status === 426
                  ? { code: 'app_too_old', min_mobile_protocol_revision: 9 }
                  : { code: 'unauthorized' },
              ),
              { status, headers: { 'Content-Type': 'application/json' } },
            ),
            error:
              status === 426
                ? { code: 'app_too_old', min_mobile_protocol_revision: 9 }
                : { code: 'unauthorized' },
          })),
        }) as unknown as OutpostApiClient;

      const unauthRes = await runCalendarBackgroundPrefetch({
        stores: createTestStores(store, makeErrorApiClient(401)),
        timezone: 'UTC',
        budget: 'short',
        now: () => NOW,
      });
      expect(unauthRes.status).toBe('unauthorized');
      expect(unauthRes.failedSteps).toEqual(['calendar:unauthorized']);

      const tooOldRes = await runCalendarBackgroundPrefetch({
        stores: createTestStores(store, makeErrorApiClient(426)),
        timezone: 'UTC',
        budget: 'short',
        now: () => NOW,
      });
      expect(tooOldRes.status).toBe('app_too_old');
      expect(tooOldRes.failedSteps).toEqual(['calendar:app_too_old']);

      const staleStores = createTestMobileAppStores({
        calendar: {
          prefetchBackground: async () => ({
            status: 'stale_generation',
            timezone: 'UTC',
            calendarsCount: 0,
            occurrencesCached: 0,
            eventsHydrated: 0,
            birthdaysCount: 0,
            rangeStart: '2026-11-05',
            rangeEnd: '2027-02-04',
            stoppedOnDiskFull: false,
            aborted: false,
            failedSteps: [],
          }),
        },
      });
      const staleRes = await runCalendarBackgroundPrefetch({
        stores: staleStores,
        timezone: 'UTC',
        budget: 'short',
        now: () => NOW,
      });
      expect(staleRes.status).toBe('stale_generation');
      expect(staleRes.failedSteps).toEqual(['calendar:stale_generation']);

      const abortedController = new AbortController();
      abortedController.abort();
      const abortedRes = await runner({
        budget: 'short',
        nowMs: NOW,
        signal: abortedController.signal,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(abortedRes.status).toBe('aborted');
      expect(abortedRes.failedSteps).toEqual([]);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('Calendar snapshot bridge patches all overlapping QueryClient windows with true incomplete status, preserves outside-overlap events, patches birthdays, and delegates timezone resolution to stores.calendar when omitted (#1718)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const coveredKey = CALENDAR_QUERY_KEYS.occurrences('2026-12-10', '2026-12-20', 'UTC');
      const partialKey = CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2026-12-20', 'UTC');
      const disjointKey = CALENDAR_QUERY_KEYS.occurrences('2026-09-01', '2026-09-30', 'UTC');
      const bdayCoveredKey = CALENDAR_QUERY_KEYS.birthdays('2026-12-01', '2026-12-31');

      queryClient.setQueryData(coveredKey, { items: [], incomplete: false });
      queryClient.setQueryData(partialKey, {
        items: [
          {
            id: 'evt_early_dec',
            calendar_id: 'cal_work',
            summary: 'Early Dec Outside Step',
            start: '2026-12-03T10:00:00Z',
            end: '2026-12-03T11:00:00Z',
            editable_start: true,
            recurring: false,
            etag: '"early"',
          },
        ],
        incomplete: false,
      });
      queryClient.setQueryData(disjointKey, {
        items: [
          {
            id: 'evt_sep',
            calendar_id: 'cal_work',
            summary: 'September Event',
            start: '2026-09-10T10:00:00Z',
            end: '2026-09-10T11:00:00Z',
            editable_start: true,
            recurring: false,
            etag: '"sep"',
          },
        ],
        incomplete: false,
      });
      queryClient.setQueryData(bdayCoveredKey, []);

      const persistedKeys: unknown[] = [];
      let receivedTimezone: string | null | undefined = 'sentinel';
      const stores = createTestMobileAppStores({
        calendar: {
          prefetchBackground: async (opts) => {
            receivedTimezone = opts?.timezone;
            await opts?.onStep?.({
              kind: 'occurrences',
              items: [
                {
                  id: 'evt_mid_dec',
                  calendar_id: 'cal_work',
                  summary: 'Mid Dec Incomplete',
                  start: '2026-12-15T10:00:00Z',
                  end: '2026-12-15T11:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: '"mid"',
                },
              ],
              rangeStart: '2026-12-10',
              rangeEnd: '2026-12-25',
              timezone: 'America/Denver',
              incomplete: true,
              latestSeq: '42',
            });
            await opts?.onStep?.({
              kind: 'birthdays',
              items: [
                { contact_id: 'cnt_1', summary: 'Maya', date: '2026-12-18' },
                { contact_id: 'cnt_2', summary: 'Outside', date: '2027-01-05' },
              ],
              from: '2026-12-01',
              to: '2027-01-31',
              latestSeq: '43',
            });
            return {
              status: 'completed',
              timezone: 'America/Denver',
              calendarsCount: 0,
              occurrencesCached: 1,
              eventsHydrated: 0,
              birthdaysCount: 2,
              rangeStart: '2026-12-10',
              rangeEnd: '2026-12-25',
              stoppedOnDiskFull: false,
              aborted: false,
              failedSteps: [],
            };
          },
        },
      });

      const res = await runCalendarBackgroundPrefetch({
        stores,
        queryClient,
        budget: 'short',
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      expect(res.status).toBe('completed');
      // Omitting timezone and having no cached ['me','preferences'] leaves timezone undefined
      // so stores.calendar.prefetchBackground resolves calendar_timezone via its own getPreferences().
      expect(receivedTimezone).toBeUndefined();
      // Fully-covered window receives true `incomplete: true` (never hardcoded false).
      expect(queryClient.getQueryData(coveredKey)).toEqual({
        items: [expect.objectContaining({ id: 'evt_mid_dec' })],
        incomplete: true,
      });
      // Partially-overlapping window retains outside events, merges step events, and propagates `incomplete: true`.
      expect(queryClient.getQueryData(partialKey)).toEqual({
        items: expect.arrayContaining([
          expect.objectContaining({ id: 'evt_early_dec' }),
          expect.objectContaining({ id: 'evt_mid_dec' }),
        ]),
        incomplete: true,
      });
      // Disjoint window is untouched.
      expect(queryClient.getQueryData(disjointKey)).toEqual({
        items: [expect.objectContaining({ id: 'evt_sep' })],
        incomplete: false,
      });
      // Overlapping birthdays window is patched with in-range birthdays and persisted.
      expect(queryClient.getQueryData(bdayCoveredKey)).toEqual([
        { contact_id: 'cnt_1', summary: 'Maya', date: '2026-12-18' },
      ]);
      expect(persistedKeys).toEqual([coveredKey, partialKey, bdayCoveredKey]);
    } finally {
      queryClient.clear();
    }
  });

  it('Calendar snapshot bridge preserves isInvalidated & dataUpdatedAt on partial occurrence/birthday patches, deduplicates rescheduled events on incomplete steps, and merges complete partial windows cleanly (#1718 critic)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      // 1. Incomplete partial occurrence step + partial birthday step on invalidated partial windows:
      //    - Preserves `isInvalidated === true` and `dataUpdatedAt` BEFORE `onPersistQueryKey`.
      //    - Drops old-start duplicate of rescheduled event on `incomplete: true` while keeping truncated sibling.
      //    - Replaces in-step birthdays while keeping outside-step birthdays.
      const partialOccKey = CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2026-12-20', 'UTC');
      const partialBdayKey = CALENDAR_QUERY_KEYS.birthdays('2026-11-15', '2026-12-31');
      const priorOccUpdatedAt = 1_700_000_000_000;
      const priorBdayUpdatedAt = 1_700_000_000_500;

      queryClient.setQueryData(
        partialOccKey,
        {
          items: [
            {
              id: 'evt_outside_early',
              calendar_id: 'cal_work',
              summary: 'Early Dec Outside',
              start: '2026-12-03T10:00:00Z',
              end: '2026-12-03T11:00:00Z',
              editable_start: true,
              recurring: false,
              etag: '"early"',
            },
            {
              id: 'evt_rescheduled',
              calendar_id: 'cal_work',
              summary: 'Standup (old slot)',
              start: '2026-12-12T10:00:00Z',
              end: '2026-12-12T11:00:00Z',
              editable_start: true,
              recurring: false,
              etag: '"v1"',
            },
            {
              id: 'evt_truncated_keep',
              calendar_id: 'cal_work',
              summary: 'Truncated Sibling',
              start: '2026-12-18T10:00:00Z',
              end: '2026-12-18T11:00:00Z',
              editable_start: true,
              recurring: false,
              etag: '"trunc"',
            },
          ],
          incomplete: false,
        },
        { updatedAt: priorOccUpdatedAt },
      );
      await queryClient.invalidateQueries({
        queryKey: partialOccKey,
        exact: true,
        refetchType: 'none',
      });

      queryClient.setQueryData(
        partialBdayKey,
        [
          { contact_id: 'cnt_nov', summary: 'Nov Outside Step', date: '2026-11-20' },
          { contact_id: 'cnt_stale_dec', summary: 'Removed Dec Birthday', date: '2026-12-10' },
        ],
        { updatedAt: priorBdayUpdatedAt },
      );
      await queryClient.invalidateQueries({
        queryKey: partialBdayKey,
        exact: true,
        refetchType: 'none',
      });

      const persistObservedStates: {
        readonly key: unknown;
        readonly isInvalidated: boolean | undefined;
        readonly dataUpdatedAt: number | undefined;
      }[] = [];

      const incompleteStores = createTestMobileAppStores({
        calendar: {
          prefetchBackground: async (opts) => {
            await opts?.onStep?.({
              kind: 'occurrences',
              items: [
                {
                  id: 'evt_rescheduled',
                  calendar_id: 'cal_work',
                  summary: 'Standup (new slot)',
                  start: '2026-12-16T10:00:00Z',
                  end: '2026-12-16T11:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: '"v2"',
                },
              ],
              rangeStart: '2026-12-10',
              rangeEnd: '2026-12-25',
              timezone: 'UTC',
              incomplete: true,
              latestSeq: '50',
            });
            await opts?.onStep?.({
              kind: 'birthdays',
              items: [
                { contact_id: 'cnt_fresh_dec', summary: 'Fresh Dec Birthday', date: '2026-12-18' },
                { contact_id: 'cnt_jan_out', summary: 'Outside Query End', date: '2027-01-05' },
              ],
              from: '2026-12-01',
              to: '2027-01-31',
              latestSeq: '51',
            });
            return {
              status: 'completed',
              timezone: 'UTC',
              calendarsCount: 0,
              occurrencesCached: 1,
              eventsHydrated: 0,
              birthdaysCount: 2,
              rangeStart: '2026-12-10',
              rangeEnd: '2026-12-25',
              stoppedOnDiskFull: false,
              aborted: false,
              failedSteps: [],
            };
          },
        },
      });

      await runCalendarBackgroundPrefetch({
        stores: incompleteStores,
        queryClient,
        budget: 'short',
        onPersistQueryKey: async (key) => {
          const state = queryClient.getQueryState(key);
          persistObservedStates.push({
            key,
            isInvalidated: state?.isInvalidated,
            dataUpdatedAt: state?.dataUpdatedAt,
          });
        },
      });

      // Partial windows preserved invalidation & dataUpdatedAt BEFORE onPersistQueryKey ran.
      expect(persistObservedStates).toEqual([
        { key: partialOccKey, isInvalidated: true, dataUpdatedAt: priorOccUpdatedAt },
        { key: partialBdayKey, isInvalidated: true, dataUpdatedAt: priorBdayUpdatedAt },
      ]);
      expect(queryClient.getQueryState(partialOccKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(partialOccKey)?.dataUpdatedAt).toBe(priorOccUpdatedAt);
      expect(queryClient.getQueryState(partialBdayKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(partialBdayKey)?.dataUpdatedAt).toBe(priorBdayUpdatedAt);

      // Rescheduled event appears ONLY once (at the new slot); outside & truncated events stay.
      const mergedIncomplete = queryClient.getQueryData<{
        readonly items: readonly { readonly id: string; readonly start: string }[];
        readonly incomplete: boolean;
      }>(partialOccKey);
      expect(mergedIncomplete?.incomplete).toBe(true);
      expect(mergedIncomplete?.items.map((item) => `${item.id}@${item.start}`)).toEqual([
        'evt_rescheduled@2026-12-16T10:00:00Z',
        'evt_outside_early@2026-12-03T10:00:00Z',
        'evt_truncated_keep@2026-12-18T10:00:00Z',
      ]);

      // Partial birthdays merge kept Nov outside-step birthday, dropped stale Dec birthday, added fresh Dec birthday.
      expect(queryClient.getQueryData(partialBdayKey)).toEqual([
        { contact_id: 'cnt_nov', summary: 'Nov Outside Step', date: '2026-11-20' },
        { contact_id: 'cnt_fresh_dec', summary: 'Fresh Dec Birthday', date: '2026-12-18' },
      ]);

      // 2. Complete (`incomplete: false`) step on a partial occurrence window removes stale in-range
      //    events while keeping outside-range events and preserving invalidation + dataUpdatedAt.
      const completePartialKey = CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2026-12-20', 'UTC');
      const priorCompleteUpdatedAt = 1_700_000_001_000;
      queryClient.setQueryData(
        completePartialKey,
        {
          items: [
            {
              id: 'evt_keep_outside',
              calendar_id: 'cal_work',
              summary: 'Kept Outside Step',
              start: '2026-12-04T09:00:00Z',
              end: '2026-12-04T10:00:00Z',
              editable_start: true,
              recurring: false,
              etag: '"out"',
            },
            {
              id: 'evt_cancelled_in_range',
              calendar_id: 'cal_work',
              summary: 'Cancelled In Step',
              start: '2026-12-14T09:00:00Z',
              end: '2026-12-14T10:00:00Z',
              editable_start: true,
              recurring: false,
              etag: '"gone"',
            },
          ],
          incomplete: false,
        },
        { updatedAt: priorCompleteUpdatedAt },
      );

      const completeStores = createTestMobileAppStores({
        calendar: {
          prefetchBackground: async (opts) => {
            await opts?.onStep?.({
              kind: 'occurrences',
              items: [
                {
                  id: 'evt_fresh_in_range',
                  calendar_id: 'cal_work',
                  summary: 'Fresh In Step',
                  start: '2026-12-15T11:00:00Z',
                  end: '2026-12-15T12:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: '"fresh"',
                },
              ],
              rangeStart: '2026-12-10',
              rangeEnd: '2026-12-25',
              timezone: 'UTC',
              incomplete: false,
              latestSeq: '60',
            });
            return {
              status: 'completed',
              timezone: 'UTC',
              calendarsCount: 0,
              occurrencesCached: 1,
              eventsHydrated: 0,
              birthdaysCount: 0,
              rangeStart: '2026-12-10',
              rangeEnd: '2026-12-25',
              stoppedOnDiskFull: false,
              aborted: false,
              failedSteps: [],
            };
          },
        },
      });

      await runCalendarBackgroundPrefetch({
        stores: completeStores,
        queryClient,
        budget: 'short',
      });

      const mergedComplete = queryClient.getQueryData<{
        readonly items: readonly { readonly id: string }[];
        readonly incomplete: boolean;
      }>(completePartialKey);
      expect(mergedComplete?.incomplete).toBe(false);
      expect(mergedComplete?.items.map((item) => item.id)).toEqual([
        'evt_fresh_in_range',
        'evt_keep_outside',
      ]);
      expect(queryClient.getQueryState(completePartialKey)?.dataUpdatedAt).toBe(
        priorCompleteUpdatedAt,
      );
    } finally {
      queryClient.clear();
    }
  });

  it('Calendar snapshot bridge preserves cached occurrences, deduplicates by (id, recurrence_id), and preserves dataUpdatedAt & isInvalidated when a fully covered window receives an incomplete step (#1708 review)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const coveredKey = CALENDAR_QUERY_KEYS.occurrences('2026-12-10', '2026-12-20', 'UTC');
      const emptyCoveredKey = CALENDAR_QUERY_KEYS.occurrences('2026-12-12', '2026-12-18', 'UTC');
      const priorUpdatedAt = 1_700_000_002_000;

      queryClient.setQueryData(
        coveredKey,
        {
          items: [
            {
              id: 'evt_omitted_truncated',
              calendar_id: 'cal_work',
              summary: 'Omitted By Truncation',
              start: '2026-12-11T10:00:00Z',
              end: '2026-12-11T11:00:00Z',
              editable_start: true,
              recurring: false,
              etag: '"omit-1"',
            },
            {
              id: 'evt_series',
              recurrence_id: '2026-12-14T09:00:00Z',
              calendar_id: 'cal_work',
              summary: 'Weekly Sync (old time)',
              start: '2026-12-14T09:00:00Z',
              end: '2026-12-14T10:00:00Z',
              editable_start: true,
              recurring: true,
              etag: '"rec-v1"',
            },
            {
              id: 'evt_series',
              recurrence_id: '2026-12-17T09:00:00Z',
              calendar_id: 'cal_work',
              summary: 'Weekly Sync (second instance)',
              start: '2026-12-17T09:00:00Z',
              end: '2026-12-17T10:00:00Z',
              editable_start: true,
              recurring: true,
              etag: '"rec-2"',
            },
          ],
          incomplete: false,
        },
        { updatedAt: priorUpdatedAt },
      );
      await queryClient.invalidateQueries({
        queryKey: coveredKey,
        exact: true,
        refetchType: 'none',
      });
      // Seed an existing cache entry with undefined data (e.g. pending query) that is also fully covered.
      queryClient.getQueryCache().build(queryClient, { queryKey: emptyCoveredKey });

      const persistObserved: {
        readonly key: unknown;
        readonly isInvalidated: boolean | undefined;
        readonly dataUpdatedAt: number | undefined;
      }[] = [];

      const stores = createTestMobileAppStores({
        calendar: {
          prefetchBackground: async (opts) => {
            await opts?.onStep?.({
              kind: 'occurrences',
              items: [
                {
                  id: 'evt_series',
                  recurrence_id: '2026-12-14T09:00:00Z',
                  calendar_id: 'cal_work',
                  summary: 'Weekly Sync (rescheduled)',
                  start: '2026-12-15T11:00:00Z',
                  end: '2026-12-15T12:00:00Z',
                  editable_start: true,
                  recurring: true,
                  etag: '"rec-v2"',
                },
                {
                  id: 'evt_new_in_step',
                  calendar_id: 'cal_work',
                  summary: 'Fresh Event',
                  start: '2026-12-16T14:00:00Z',
                  end: '2026-12-16T15:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: '"new-1"',
                },
              ],
              rangeStart: '2026-12-01',
              rangeEnd: '2026-12-31',
              timezone: 'UTC',
              incomplete: true,
              latestSeq: '70',
            });
            return {
              status: 'completed',
              timezone: 'UTC',
              calendarsCount: 0,
              occurrencesCached: 2,
              eventsHydrated: 0,
              birthdaysCount: 0,
              rangeStart: '2026-12-01',
              rangeEnd: '2026-12-31',
              stoppedOnDiskFull: false,
              aborted: false,
              failedSteps: [],
            };
          },
        },
      });

      await runCalendarBackgroundPrefetch({
        stores,
        queryClient,
        budget: 'short',
        onPersistQueryKey: async (key) => {
          const state = queryClient.getQueryState(key);
          persistObserved.push({
            key,
            isInvalidated: state?.isInvalidated,
            dataUpdatedAt: state?.dataUpdatedAt,
          });
        },
      });

      // Invalidated state and dataUpdatedAt were preserved BEFORE onPersistQueryKey ran.
      expect(persistObserved[0]).toEqual({
        key: coveredKey,
        isInvalidated: true,
        dataUpdatedAt: priorUpdatedAt,
      });
      expect(queryClient.getQueryState(coveredKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(coveredKey)?.dataUpdatedAt).toBe(priorUpdatedAt);

      // Previously cached omitted occurrences & other recurrence instances stay;
      // rescheduled occurrence is deduplicated by (id, recurrence_id) and updated; incomplete is true.
      const patched = queryClient.getQueryData<{
        readonly items: readonly {
          readonly id: string;
          readonly recurrence_id?: string;
          readonly start: string;
          readonly summary: string;
        }[];
        readonly incomplete: boolean;
      }>(coveredKey);
      expect(patched?.incomplete).toBe(true);
      expect(
        patched?.items.map((item) => `${item.id}#${item.recurrence_id ?? ''}@${item.start}`),
      ).toEqual([
        'evt_series#2026-12-14T09:00:00Z@2026-12-15T11:00:00Z',
        'evt_new_in_step#@2026-12-16T14:00:00Z',
        'evt_omitted_truncated#@2026-12-11T10:00:00Z',
        'evt_series#2026-12-17T09:00:00Z@2026-12-17T09:00:00Z',
      ]);

      // Fully covered query with undefined prior data receives the filtered incomplete payload cleanly.
      const seededEmpty = queryClient.getQueryData<{
        readonly items: readonly { readonly id: string }[];
        readonly incomplete: boolean;
      }>(emptyCoveredKey);
      expect(seededEmpty?.incomplete).toBe(true);
      expect(seededEmpty?.items.map((item) => item.id)).toEqual(['evt_series', 'evt_new_in_step']);
      expect(persistObserved.map((entry) => entry.key)).toEqual([coveredKey, emptyCoveredKey]);
    } finally {
      queryClient.clear();
    }
  });

  it('Contacts: prefetches Address Books, Contact Groups, A-Z index, list metadata, and group memberships; stops cleanly on disk-full', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'contacts.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const apiClient = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            if (url === '/api/v1/address-books') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      id: 'ab_personal',
                      name: 'Personal',
                      slug: 'personal',
                      color: '#3b82f6',
                      contact_count: 2,
                      dav_exposed: true,
                      photos_writable: true,
                      writable: true,
                    },
                  ],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (url === '/api/v1/address-books/{id}/groups') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      id: 'grp_family',
                      address_book_id: 'ab_personal',
                      name: 'Family',
                      member_count: 1,
                      etag: '"g1"',
                    },
                  ],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (url === '/api/v1/address-books/{id}/contacts/index') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  total_count: 2,
                  sections: [
                    { letter: 'A', count: 1, offset: 0, start_cursor: 'cur_a' },
                    { letter: 'G', count: 1, offset: 1, start_cursor: 'cur_g' },
                  ],
                },
              };
            }
            if (url === '/api/v1/address-books/{id}/contacts') {
              const groupId = opts?.params?.query?.group_id;
              const ada = {
                id: 'cnt_ada',
                address_book_id: 'ab_personal',
                display_name: 'Ada Lovelace',
                first_name: 'Ada',
                last_name: 'Lovelace',
                organization: 'Analytical Engine',
                email: 'ada@example.test',
                etag: '"c-ada"',
              };
              const grace = {
                id: 'cnt_grace',
                address_book_id: 'ab_personal',
                display_name: 'Grace Hopper',
                first_name: 'Grace',
                last_name: 'Hopper',
                organization: 'Navy',
                email: 'grace@example.test',
                etag: '"c-grace"',
              };
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: groupId === 'grp_family' ? [ada] : [ada, grace],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (url === '/api/v1/contacts/{id}') {
              const contactId =
                (opts as { params?: { path?: { id?: string } } } | undefined)?.params?.path?.id ??
                '';
              if (contactId === 'cnt_ada') {
                return {
                  response: new Response(null, { status: 200, headers: { ETag: '"c-ada"' } }),
                  data: {
                    id: 'cnt_ada',
                    address_book_id: 'ab_personal',
                    display_name: 'Ada Lovelace',
                    first_name: 'Ada',
                    last_name: 'Lovelace',
                    organization: 'Analytical Engine',
                    email: 'ada@example.test',
                    etag: '"c-ada"',
                    has_photo: false,
                    details: [{ kind: 'EMAIL', line: 1, label: 'Work', value: 'ada@example.test' }],
                  },
                };
              }
              if (contactId === 'cnt_grace') {
                return {
                  response: new Response(null, { status: 200, headers: { ETag: '"c-grace"' } }),
                  data: {
                    id: 'cnt_grace',
                    address_book_id: 'ab_personal',
                    display_name: 'Grace Hopper',
                    first_name: 'Grace',
                    last_name: 'Hopper',
                    organization: 'Navy',
                    email: 'grace@example.test',
                    etag: '"c-grace"',
                    has_photo: false,
                    details: [
                      { kind: 'EMAIL', line: 1, label: 'Work', value: 'grace@example.test' },
                    ],
                  },
                };
              }
            }
            throw new Error(`Unexpected GET ${url}`);
          },
        ),
      } as unknown as OutpostApiClient;

      const stores = createTestStores(store, apiClient);
      const persistedKeys: unknown[] = [];
      const runner = createContactsBackgroundPrefetchRunner({
        stores,
        queryClient,
        hasUnifiedContacts: true,
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      const res = await runner({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });

      expect(res.status).toBe('completed');
      expect(res.stoppedOnDiskFull).toBe(false);
      expect(res.failedSteps).toEqual([]);
      expect(res.booksCount).toBe(1);
      expect(res.groupsCount).toBe(1);
      expect(res.contactsCached).toBe(2);

      // Each completed step persisted its compact launch snapshot incrementally via onStep.
      expect(persistedKeys).toEqual([
        contactsQueryKeys.addressBooks(),
        contactsQueryKeys.groups('ab_personal'),
        contactsQueryKeys.index('ab_personal', 'first', null),
        contactsQueryKeys.list('ab_personal', 'first', null, null),
      ]);

      expect((await stores.contacts.readAddressBooks()).map((b) => b.name)).toEqual(['Personal']);
      expect((await stores.contacts.readGroups()).ab_personal?.map((g) => g.name)).toEqual([
        'Family',
      ]);
      expect(
        (
          await stores.contacts.readIndex({
            scope: { kind: 'book', bookId: 'ab_personal' },
            sort: 'first',
          })
        ).total_count,
      ).toBe(2);
      expect(
        (
          await stores.contacts.readPage({
            scope: { kind: 'group', bookId: 'ab_personal', groupId: 'grp_family' },
            sort: 'first',
          })
        ).items.map((c) => c.id),
      ).toEqual(['cnt_ada']);

      // Reconcile delete tombstone via stores.reconcileSyncChanges removes contact immediately.
      await stores.reconcileSyncChanges([
        {
          seq: 10,
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_grace',
          op: 'delete',
        },
      ]);
      expect(await stores.contacts.readContact('cnt_grace')).toBeNull();
      expect(await stores.contacts.readContact('cnt_ada')).not.toBeNull();

      // Warm-up bridge hydrates full details into QueryClient (never persisting detail keys)
      // and skips fresh ETags in memory on repeat runs.
      const warmupPersistedKeys: unknown[] = [];
      const warmup1 = await runContactsWarmupPrefetch({
        stores,
        queryClient,
        hasUnifiedContacts: true,
        detailConcurrency: 2,
        onPersistQueryKey: async (key) => {
          warmupPersistedKeys.push(key);
        },
      });
      expect(warmup1.status).toBe('completed');
      expect(warmup1.detailsHydrated).toBe(2);
      expect(warmup1.detailsSkippedFresh).toBe(0);
      expect(queryClient.getQueryData(contactsQueryKeys.detail('cnt_ada'))).toEqual(
        expect.objectContaining({ etag: '"c-ada"' }),
      );
      expect(warmupPersistedKeys).toEqual([
        contactsQueryKeys.addressBooks(),
        contactsQueryKeys.groups('ab_personal'),
        contactsQueryKeys.index('ab_personal', 'first', null),
        contactsQueryKeys.list('ab_personal', 'first', null, null),
      ]);

      const warmup2 = await runContactsWarmupPrefetch({
        stores,
        queryClient,
        hasUnifiedContacts: true,
        detailConcurrency: 2,
      });
      expect(warmup2.status).toBe('completed');
      expect(warmup2.detailsHydrated).toBe(0);
      expect(warmup2.detailsSkippedFresh).toBe(2);

      // Disk-full guard trips cleanly without throwing.
      const tripped = createDiskFullGuard();
      await tripped.run(async () => {
        throw Object.assign(new Error('SQLITE_FULL'), { code: 'SQLITE_FULL' });
      });
      const halted = await runContactsBackgroundPrefetch({
        stores,
        diskFullGuard: tripped,
      });
      expect(halted.stoppedOnDiskFull).toBe(true);

      // Runner records failed steps on 401 (unauthorized) and 426 (app_too_old) while leaving aborted empty.
      const makeErrorApiClient = (status: number) =>
        ({
          GET: jest.fn(async () => ({
            response: new Response(
              JSON.stringify(
                status === 426
                  ? { code: 'app_too_old', min_mobile_protocol_revision: 9 }
                  : { code: 'unauthorized' },
              ),
              { status, headers: { 'Content-Type': 'application/json' } },
            ),
            error:
              status === 426
                ? { code: 'app_too_old', min_mobile_protocol_revision: 9 }
                : { code: 'unauthorized' },
          })),
        }) as unknown as OutpostApiClient;

      const unauthRunner = createContactsBackgroundPrefetchRunner({
        stores: createTestStores(store, makeErrorApiClient(401)),
        hasUnifiedContacts: true,
      });
      const unauthRes = await unauthRunner({
        budget: 'short',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(unauthRes.status).toBe('unauthorized');
      expect(unauthRes.failedSteps).toEqual(['contacts:unauthorized']);

      const tooOldRunner = createContactsBackgroundPrefetchRunner({
        stores: createTestStores(store, makeErrorApiClient(426)),
        hasUnifiedContacts: true,
      });
      const tooOldRes = await tooOldRunner({
        budget: 'short',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(tooOldRes.status).toBe('app_too_old');
      expect(tooOldRes.failedSteps).toEqual(['contacts:app_too_old']);

      const abortedController = new AbortController();
      abortedController.abort();
      const abortedRes = await runner({
        budget: 'short',
        nowMs: NOW,
        signal: abortedController.signal,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(abortedRes.status).toBe('aborted');
      expect(abortedRes.failedSteps).toEqual([]);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('Tasks: prefetches Stages, Today, Upcoming, All Tasks (view=board), and Archive page 1 only; reconciles deletes and halts on disk-full', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'tasks.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const requestedViews: string[] = [];
      const makeTask = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
        id,
        task_number: 1,
        ref: `T-${id}`,
        column_id: 'col_inbox',
        title,
        description: '',
        priority: 'none',
        position: 'a0',
        has_recurrence: false,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-20T00:00:00Z',
        version: 1,
        etag: `"e-${id}"`,
        ...extra,
      });

      const apiClient = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            if (url === '/api/v1/tasks/columns') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      id: 'col_inbox',
                      name: 'Inbox',
                      position: 'a0',
                      role: 'inbox',
                      task_count: 2,
                      created_at: '2026-12-01T00:00:00Z',
                      updated_at: '2026-12-01T00:00:00Z',
                      etag: '"s1"',
                    },
                    {
                      id: 'col_done',
                      name: 'Done',
                      position: 'a1',
                      role: 'done',
                      task_count: 0,
                      created_at: '2026-12-01T00:00:00Z',
                      updated_at: '2026-12-01T00:00:00Z',
                      etag: '"s2"',
                    },
                  ],
                },
              };
            }
            if (url === '/api/v1/tasks/counts') {
              return {
                response: new Response(null, { status: 200 }),
                data: { today: 1, upcoming: 1, all: 2, archive: 1, trash: 0 },
              };
            }
            if (url === '/api/v1/tasks/tags') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [{ tag: 'home', count: 1 }] },
              };
            }
            if (url === '/api/v1/tasks') {
              const view = String(opts?.params?.query?.view ?? '');
              const after = opts?.params?.query?.after;
              requestedViews.push(`${view}${after ? ':p2' : ''}`);
              if (view === 'today') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [makeTask('t_today', 'Buy coffee beans', { due_date: '2026-12-20' })],
                    has_more: false,
                    next_cursor: null,
                  },
                };
              }
              if (view === 'upcoming') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [makeTask('t_upcoming', 'Renew passport', { due_date: '2026-12-24' })],
                    has_more: false,
                    next_cursor: null,
                  },
                };
              }
              if (view === 'board') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [
                      makeTask('t_today', 'Buy coffee beans', { due_date: '2026-12-20' }),
                      makeTask('t_upcoming', 'Renew passport', { due_date: '2026-12-24' }),
                    ],
                    has_more: false,
                    next_cursor: null,
                  },
                };
              }
              if (view === 'archive') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: {
                    items: [
                      makeTask('t_archived', 'Filed taxes', {
                        completed_at: '2026-12-18T10:00:00Z',
                        archived_at: '2026-12-19T10:00:00Z',
                      }),
                    ],
                    // Even when has_more is true, prefetch fetches page 1 ONLY!
                    has_more: true,
                    next_cursor: 'cur_archive_p2',
                  },
                };
              }
            }
            throw new Error(`Unexpected GET ${url}`);
          },
        ),
      } as unknown as OutpostApiClient;

      const stores = createTestStores(store, apiClient);
      const persistedKeys: unknown[] = [];
      const runner = createTasksBackgroundPrefetchRunner({
        stores,
        queryClient,
        timezone: 'UTC',
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      const res = await runner({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });

      expect(res.stoppedOnDiskFull).toBe(false);
      expect(res.failedSteps).toEqual([]);
      expect(res.stagesCount).toBe(2);
      expect(res.todayCount).toBe(1);
      expect(res.upcomingCount).toBe(1);
      expect(res.allCount).toBe(2);
      expect(res.archiveCount).toBe(1);
      // Verify exact API views requested (including board + archive page 1 ONLY, never archive:p2).
      expect(requestedViews).toEqual(['today', 'upcoming', 'board', 'archive']);
      // Each completed step persisted its snapshot incrementally via onStep.
      expect(persistedKeys).toEqual([
        TASKS_QUERY_KEYS.stages('UTC'),
        TASKS_QUERY_KEYS.counts('UTC'),
        TASKS_QUERY_KEYS.tags,
        TASKS_QUERY_KEYS.list('today', 'UTC'),
        TASKS_QUERY_KEYS.list('upcoming', 'UTC'),
        TASKS_QUERY_KEYS.list('all', 'UTC'),
        TASKS_QUERY_KEYS.paged('archive', 'UTC', DEFAULT_PAGED_TASKS_LIMIT),
      ]);

      expect((await stores.tasks.readStages()).map((s) => s.name)).toEqual(['Inbox', 'Done']);
      expect((await stores.tasks.readView('today')).map((t) => t.title)).toEqual([
        'Buy coffee beans',
      ]);
      expect((await stores.tasks.readView('upcoming')).map((t) => t.title)).toEqual([
        'Renew passport',
      ]);
      expect((await stores.tasks.readView('all')).map((t) => t.id)).toEqual([
        't_today',
        't_upcoming',
      ]);
      expect((await stores.tasks.readArchivePage1()).items?.map((t) => t.title)).toEqual([
        'Filed taxes',
      ]);
      expect(
        queryClient.getQueryData(
          TASKS_QUERY_KEYS.paged('archive', 'UTC', DEFAULT_PAGED_TASKS_LIMIT),
        ),
      ).toBeDefined();

      // Reconcile delete tombstone removes deleted task from cached lists immediately.
      await stores.reconcileSyncChanges([
        { seq: 20, pillar: 'tasks', resource_type: 'task', resource_id: 't_today', op: 'delete' },
      ]);
      expect((await stores.tasks.readView('today')).map((t) => t.id)).toEqual([]);
      expect((await stores.tasks.readView('all')).map((t) => t.id)).toEqual(['t_upcoming']);

      // Disk-full halts cleanly without throwing.
      const fullCacheStore: CacheStore = Object.assign(Object.create(store), {
        withTransaction: jest.fn(async () => {
          throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
            code: 'SQLITE_FULL',
          });
        }),
      });
      const fullStores = createTestStores(fullCacheStore, apiClient);
      const diskFullRes = await runTasksBackgroundPrefetch({
        stores: fullStores,
        timezone: 'UTC',
      });
      expect(diskFullRes.stoppedOnDiskFull).toBe(true);

      // Runner records a failed step on 401 (unauthorized) and 426 (app_too_old) so
      // background-wake never misreports Tasks as refreshed, while leaving aborted empty.
      const makeErrorApiClient = (status: number) =>
        ({
          GET: jest.fn(async () => ({
            response: new Response(
              JSON.stringify(
                status === 426
                  ? { code: 'app_too_old', min_mobile_protocol_revision: 9 }
                  : { code: 'unauthorized' },
              ),
              { status, headers: { 'Content-Type': 'application/json' } },
            ),
            error:
              status === 426
                ? { code: 'app_too_old', min_mobile_protocol_revision: 9 }
                : { code: 'unauthorized' },
          })),
        }) as unknown as OutpostApiClient;

      const unauthRunner = createTasksBackgroundPrefetchRunner({
        stores: createTestStores(store, makeErrorApiClient(401)),
        timezone: 'UTC',
      });
      const unauthRes = await unauthRunner({
        budget: 'short',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(unauthRes.status).toBe('unauthorized');
      expect(unauthRes.failedSteps).toEqual(['tasks:unauthorized']);

      const tooOldRunner = createTasksBackgroundPrefetchRunner({
        stores: createTestStores(store, makeErrorApiClient(426)),
        timezone: 'UTC',
      });
      const tooOldRes = await tooOldRunner({
        budget: 'short',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(tooOldRes.status).toBe('app_too_old');
      expect(tooOldRes.failedSteps).toEqual(['tasks:app_too_old']);

      const abortedController = new AbortController();
      abortedController.abort();
      const abortedRes = await runner({
        budget: 'short',
        nowMs: NOW,
        signal: abortedController.signal,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(abortedRes.status).toBe('aborted');
      expect(abortedRes.failedSteps).toEqual([]);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('guards critic edge cases: preserves cached groups on failure/abort, skips reconcile at page cap & for concurrent contacts, evicts rescheduled events, widens on recurring series delta, and prunes nested subtasks', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'edge-cases.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      // 1. Contacts: failed or aborted groups fetch preserves cached groups and records failure.
      let failGroups = false;
      let abortGroups = false;
      const groupsController = new AbortController();
      const contactsApi = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/address-books') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'ab_1',
                    name: 'Personal',
                    slug: 'personal',
                    color: '#3b82f6',
                    contact_count: 1,
                    dav_exposed: true,
                    photos_writable: true,
                    writable: true,
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/address-books/{id}/groups') {
            if (abortGroups) {
              groupsController.abort();
              throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
            }
            if (failGroups) {
              return {
                response: new Response(null, { status: 500 }),
                data: undefined,
                error: { message: 'boom' },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'grp_keep',
                    address_book_id: 'ab_1',
                    name: 'VIPs',
                    member_count: 0,
                    etag: '"g1"',
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/address-books/{id}/contacts/index') {
            return {
              response: new Response(null, { status: 200 }),
              data: { total_count: 1, sections: [] },
            };
          }
          if (url === '/api/v1/address-books/{id}/contacts') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'cnt_p1',
                    address_book_id: 'ab_1',
                    display_name: 'Page One',
                    first_name: 'Page',
                    last_name: 'One',
                    organization: '',
                    email: 'p1@example.test',
                    etag: '"e1"',
                  },
                ],
                has_more: true,
                next_cursor: 'cur_page_2',
              },
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const contactsStores = createTestStores(store, contactsApi);

      // Seed existing beyond-cap contact + concurrently created contact.
      await contactsStores.contacts.upsertFromDetail(
        {
          id: 'cnt_beyond_cap',
          address_book_id: 'ab_1',
          display_name: 'Beyond Cap',
          first_name: 'Beyond',
          last_name: 'Cap',
          organization: '',
          email: '',
          etag: '"e2"',
          has_photo: false,
          details: [],
        },
        '"e2"',
        { now: '2026-12-20T11:00:00.000Z' },
      );

      // Run with maxPagesPerScope = 1 while has_more: true -> must NOT delete cnt_beyond_cap!
      const capRes = await runContactsBackgroundPrefetch({
        stores: contactsStores,
        queryClient,
        hasUnifiedContacts: false,
        budget: 'full',
        maxPagesPerScope: 1,
        now: () => NOW,
      });
      expect((await contactsStores.contacts.readGroups()).ab_1?.map((g) => g.name)).toEqual([
        'VIPs',
      ]);
      expect(await contactsStores.contacts.readContact('cnt_beyond_cap')).not.toBeNull();
      expect(capRes.contactsCached).toBe(1);

      // Failed groups fetch preserves cached 'VIPs' group and records 'groups' failure.
      failGroups = true;
      const failGroupRes = await runContactsBackgroundPrefetch({
        stores: contactsStores,
        hasUnifiedContacts: false,
        budget: 'short',
        now: () => NOW,
      });
      expect(failGroupRes.failedSteps).toContain('groups');
      expect((await contactsStores.contacts.readGroups()).ab_1?.map((g) => g.name)).toEqual([
        'VIPs',
      ]);

      // Aborted groups fetch also preserves cached 'VIPs' group.
      failGroups = false;
      abortGroups = true;
      await runContactsBackgroundPrefetch({
        stores: contactsStores,
        hasUnifiedContacts: false,
        budget: 'short',
        signal: groupsController.signal,
        now: () => NOW,
      });
      expect((await contactsStores.contacts.readGroups()).ab_1?.map((g) => g.name)).toEqual([
        'VIPs',
      ]);

      // 2. Calendar: rescheduled event clears old-time occurrence via foreground fetch & delta upsert.
      const calApi = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/calendars') {
            return { response: new Response(null, { status: 200 }), data: { items: [] } };
          }
          if (url === '/api/v1/calendar/occurrences') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'evt_fg',
                    calendar_id: 'cal_work',
                    summary: 'New Slot',
                    start: '2029-05-06T10:00:00Z',
                    end: '2029-05-06T11:00:00Z',
                    editable_start: true,
                    recurring: false,
                    etag: '"fg-2"',
                  },
                ],
                incomplete: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/calendar/events/{id}') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id: 'evt_series',
                calendar_id: 'cal_work',
                summary: 'Weekly Standup',
                start: '2024-01-01T09:00:00Z',
                end: '2024-01-01T09:30:00Z',
                recurrence: { frequency: 'weekly', interval: 1 },
                etag: '"ser-2"',
              },
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const edgeCalendarStores = createTestStores(store, calApi);
      await edgeCalendarStores.calendar.upsertCachedOccurrences(
        [
          {
            id: 'evt_move',
            calendar_id: 'cal_work',
            summary: 'Moved Meeting',
            start: '2026-12-22T10:00:00Z',
            end: '2026-12-22T11:00:00Z',
            editable_start: true,
            recurring: false,
            etag: '"v1"',
          },
        ],
        { timezone: 'UTC' },
      );

      // Delta upsert with new etag immediately evicts stale v1 occurrence.
      await edgeCalendarStores.reconcileSyncChanges([
        {
          seq: 5,
          pillar: 'calendar',
          resource_type: 'event',
          resource_id: 'evt_move',
          parent_id: 'cal_work',
          etag: '"v2"',
          op: 'upsert',
        },
      ]);
      const afterMoveDelta = await edgeCalendarStores.calendar.readOccurrencesRange({
        start: '2026-12-22',
        end: '2026-12-23',
        timezone: 'UTC',
      });
      expect(afterMoveDelta.items).toHaveLength(0);

      // Foreground fetchOccurrencesRange replaces range so rescheduled events don't duplicate.
      await edgeCalendarStores.calendar.upsertCachedOccurrences(
        [
          {
            id: 'evt_fg',
            calendar_id: 'cal_work',
            summary: 'Old Slot',
            start: '2029-05-05T10:00:00Z',
            end: '2029-05-05T11:00:00Z',
            editable_start: true,
            recurring: false,
            etag: '"fg-1"',
          },
        ],
        { timezone: 'UTC' },
      );

      await edgeCalendarStores.calendar.fetchOccurrencesRange({
        start: '2029-05-01',
        end: '2029-05-15',
        timezone: 'UTC',
      });
      const fgMay = await edgeCalendarStores.calendar.readOccurrencesRange({
        start: '2029-05-01',
        end: '2029-05-15',
        timezone: 'UTC',
      });
      expect(fgMay.items.map((i) => i.start)).toEqual(['2029-05-06T10:00:00Z']);

      // Recurring series changed during short delta widens to full ±1y window.
      const widened = await runCalendarBackgroundPrefetch({
        stores: edgeCalendarStores,
        timezone: 'UTC',
        budget: 'short',
        now: () => NOW,
        targetEventIds: ['evt_series'],
      });
      expect(widened.rangeStart).toBe('2025-12-20');
      expect(widened.rangeEnd).toBe('2027-12-21');

      // 3. Tasks: deleting a nested subtask removes it from cached parent subtasks.
      const edgeTasksStores = createTestStores(store, {} as OutpostApiClient);
      await edgeTasksStores.tasks.upsertCachedTasks(
        [
          {
            id: 't_parent',
            task_number: 1,
            ref: 'T-1',
            column_id: 'col_inbox',
            title: 'Parent',
            description: '',
            priority: 'none',
            position: 'a0',
            has_recurrence: false,
            created_at: new Date(NOW).toISOString(),
            updated_at: new Date(NOW).toISOString(),
            version: 1,
            etag: '"e-parent"',
            subtasks: [
              {
                id: 't_sub_drop',
                task_number: 2,
                ref: 'T-2',
                parent_id: 't_parent',
                column_id: 'col_inbox',
                title: 'Removed Sub',
                description: '',
                priority: 'none',
                position: 'a0',
                has_recurrence: false,
                created_at: new Date(NOW).toISOString(),
                updated_at: new Date(NOW).toISOString(),
                version: 1,
                etag: '"e-sub-drop"',
              },
              {
                id: 't_sub_keep',
                task_number: 3,
                ref: 'T-3',
                parent_id: 't_parent',
                column_id: 'col_inbox',
                title: 'Kept Sub',
                description: '',
                priority: 'none',
                position: 'a1',
                has_recurrence: false,
                created_at: new Date(NOW).toISOString(),
                updated_at: new Date(NOW).toISOString(),
                version: 1,
                etag: '"e-sub-keep"',
              },
            ],
          },
        ],
        { now: new Date(NOW).toISOString() },
      );
      await edgeTasksStores.reconcileSyncChanges([
        {
          seq: 99,
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 't_sub_drop',
          op: 'delete',
        },
      ]);
      const afterSubPrune = await edgeTasksStores.tasks.readTask('t_parent');
      expect(afterSubPrune?.subtasks?.map((s) => s.id)).toEqual(['t_sub_keep']);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });
});

describe('Drive full-tree background prefetch & delta sync (#1327)', () => {
  let tempDir: string;

  beforeEach(async () => {
    resetTabFocusState();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-prefetch-'));
  });

  afterEach(async () => {
    resetTabFocusState();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('uses GET /api/v1/drive/items?recursive=true when drive_recursive_list is advertised, replays /api/v1/sync/changes?since=<page1_seq>&pillars=drive, derives folder counts locally, and fetches Recent & Starred separately', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const requestedUrls: string[] = [];
      const recursiveQueries: Record<string, unknown>[] = [];
      const syncChangeQueries: Record<string, unknown>[] = [];

      // Recursive pages omit item_count and has_subfolders per #1284.
      const page1Items: DriveItem[] = [
        {
          id: 'itm_01_fld_projects',
          kind: 'folder',
          name: 'Projects',
          path: 'Projects',
          hidden: false,
          starred: false,
          size_bytes: 0,
        },
        {
          id: 'itm_02_fld_2026',
          parent_id: 'itm_01_fld_projects',
          kind: 'folder',
          name: '2026',
          path: 'Projects/2026',
          hidden: false,
          starred: true,
          size_bytes: 0,
        },
        {
          id: 'itm_03_stale_child',
          parent_id: 'itm_01_fld_projects',
          kind: 'file',
          name: 'OldName.txt',
          path: 'Projects/OldName.txt',
          hidden: false,
          starred: false,
          size_bytes: 512,
          modified_at: '2026-12-19T10:00:00Z',
        },
      ];
      const page2Items: DriveItem[] = [
        {
          id: 'itm_04_spec',
          parent_id: 'itm_02_fld_2026',
          kind: 'file',
          name: 'Spec.pdf',
          path: 'Projects/2026/Spec.pdf',
          hidden: false,
          starred: true,
          size_bytes: 4096,
          modified_at: '2026-12-20T09:00:00Z',
        },
        {
          id: 'itm_05_hidden',
          parent_id: 'itm_01_fld_projects',
          kind: 'file',
          name: '.env',
          path: 'Projects/.env',
          hidden: true,
          starred: false,
          size_bytes: 128,
          modified_at: '2026-12-18T08:00:00Z',
        },
        {
          id: 'itm_06_trashed_midpage',
          parent_id: 'itm_02_fld_2026',
          kind: 'file',
          name: 'Gone.txt',
          path: 'Projects/2026/Gone.txt',
          hidden: false,
          starred: false,
          size_bytes: 64,
          modified_at: '2026-12-17T08:00:00Z',
        },
      ];

      // Post-rename / mid-pagination live state for items replayed via /api/v1/sync/changes.
      const liveItemsById = new Map<string, DriveItem>([
        [
          'itm_03_stale_child',
          {
            id: 'itm_03_stale_child',
            parent_id: 'itm_02_fld_2026',
            kind: 'file',
            name: 'RenamedMoved.md',
            path: 'Projects/2026/RenamedMoved.md',
            hidden: false,
            starred: false,
            size_bytes: 1024,
            modified_at: '2026-12-20T11:00:00Z',
          },
        ],
        [
          'itm_07_added_midpage',
          {
            id: 'itm_07_added_midpage',
            kind: 'file',
            name: 'RootReadme.md',
            path: 'RootReadme.md',
            hidden: false,
            starred: false,
            size_bytes: 256,
            modified_at: '2026-12-20T11:30:00Z',
          },
        ],
      ]);

      const apiClient = {
        GET: jest.fn(
          async (
            url: string,
            opts?: { params?: { query?: Record<string, unknown>; path?: Record<string, string> } },
          ) => {
            requestedUrls.push(url);
            const q = opts?.params?.query ?? {};

            if (url === '/api/v1/drive/items' && q.recursive === true) {
              recursiveQueries.push({ ...q });
              // Enforce #1284's strict query contract.
              expect(q).not.toHaveProperty('parent_id');
              expect(q).not.toHaveProperty('view');
              expect(q).not.toHaveProperty('folders_only');
              expect(q).not.toHaveProperty('sort');
              expect(q).not.toHaveProperty('order');

              if (!q.cursor) {
                return {
                  response: new Response(null, {
                    status: 200,
                    headers: { 'X-Outpost-Latest-Seq': '42' },
                  }),
                  data: {
                    items: page1Items,
                    breadcrumbs: [],
                    has_more: true,
                    next_cursor: 'rec_cur_2',
                  },
                };
              }
              expect(q.cursor).toBe('rec_cur_2');
              return {
                response: new Response(null, {
                  status: 200,
                  headers: { 'X-Outpost-Latest-Seq': '45' },
                }),
                data: {
                  items: page2Items,
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }

            if (url === '/api/v1/sync/changes') {
              syncChangeQueries.push({ ...q });
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      seq: 43,
                      pillar: 'drive',
                      resource_type: 'item',
                      resource_id: 'itm_03_stale_child',
                      op: 'upsert',
                    },
                    {
                      seq: 44,
                      pillar: 'drive',
                      resource_type: 'item',
                      resource_id: 'itm_06_trashed_midpage',
                      op: 'delete',
                    },
                    {
                      seq: 45,
                      pillar: 'drive',
                      resource_type: 'item',
                      resource_id: 'itm_07_added_midpage',
                      op: 'upsert',
                    },
                    {
                      seq: 46,
                      pillar: 'drive',
                      resource_type: 'item',
                      resource_id: 'itm_08_deleted_before_fetch',
                      op: 'upsert',
                    },
                  ],
                  latest_seq: 46,
                  has_more: false,
                },
              };
            }

            if (url === '/api/v1/drive/items/{id}') {
              const id = opts?.params?.path?.id ?? '';
              const live = liveItemsById.get(id);
              if (!live) {
                return {
                  response: new Response(null, { status: 404 }),
                  error: { detail: 'Not found' },
                };
              }
              return {
                response: new Response(null, { status: 200 }),
                data: live,
              };
            }

            if (url === '/api/v1/drive/items' && q.view === 'recent') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [liveItemsById.get('itm_07_added_midpage')!, page2Items[0]!],
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }

            if (url === '/api/v1/drive/items' && q.view === 'starred') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [page1Items[1]!, page2Items[0]!],
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }

            if (url === '/api/v1/drive/tags') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [{ path: 'work', count: 2 }] },
              };
            }

            throw new Error(`Unexpected GET ${url} ${JSON.stringify(q)}`);
          },
        ),
      } as unknown as OutpostApiClient;

      const stores = createTestStores(store, apiClient);
      const persistedKeys: unknown[] = [];
      const runner = createDriveBackgroundPrefetchRunner({
        stores,
        queryClient,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      const res = await runner({
        budget: 'full',
        diskFullGuard: createDiskFullGuard(),
        nowMs: Date.parse('2026-12-20T12:00:00Z'),
      });

      expect(res.strategy).toBe('recursive');
      expect(res.treeComplete).toBe(true);
      expect(res.recursivePagesFetched).toBe(2);
      expect(res.deltaChangesReplayed).toBe(4);
      expect(res.recentCount).toBe(2);
      expect(res.starredCount).toBe(2);
      expect(res.tagsCount).toBe(1);
      expect(res.stoppedOnDiskFull).toBe(false);
      expect(res.failedSteps).toEqual([]);

      // Zero file-byte download calls.
      expect(requestedUrls.some((u) => u.includes('download'))).toBe(false);
      // Delta replay started from page 1's X-Outpost-Latest-Seq (42) with pillars=drive.
      expect(syncChangeQueries).toEqual([{ since: 42, pillars: 'drive', limit: 200 }]);
      expect(recursiveQueries).toHaveLength(2);

      // Reconciled tree reflects mid-pagination move/rename, add, and delete!
      expect(await stores.drive.readItem('itm_06_trashed_midpage')).toBeNull();
      expect((await stores.drive.readItem('itm_03_stale_child'))?.path).toBe(
        'Projects/2026/RenamedMoved.md',
      );
      expect((await stores.drive.readItem('itm_07_added_midpage'))?.name).toBe('RootReadme.md');

      // Derived per-folder counts & breadcrumbs work offline without server summary subqueries.
      const { listing: rootListing } = await stores.drive.readListing({
        view: 'folder',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(rootListing.items?.map((i) => i.name)).toEqual(['Projects', 'RootReadme.md']);
      // Projects contains only `2026` visible (hidden `.env` excluded, `OldName.txt` moved into 2026).
      expect(rootListing.items?.[0]?.item_count).toBe(1);
      expect(rootListing.items?.[0]?.has_subfolders).toBe(true);

      // With showHidden: true, Projects count includes `.env`.
      const { listing: rootWithHidden } = await stores.drive.readListing({
        view: 'folder',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: true,
      });
      expect(rootWithHidden.items?.[0]?.item_count).toBe(2);

      // Unvisited nested folder `2026` has exact breadcrumbs and locally sorted children.
      const { listing: nestedBySize } = await stores.drive.readListing({
        view: 'folder',
        folderId: 'itm_02_fld_2026',
        sort: 'size',
        order: 'desc',
        showHidden: false,
      });
      expect(nestedBySize.breadcrumbs).toEqual([
        { id: 'itm_01_fld_projects', name: 'Projects', hidden: false },
        { id: 'itm_02_fld_2026', name: '2026', hidden: false },
      ]);
      expect(nestedBySize.items?.map((i) => i.name)).toEqual(['Spec.pdf', 'RenamedMoved.md']);

      // Recent and Starred were fetched separately and persisted.
      const { listing: cachedRecent } = await stores.drive.readListing({
        view: 'recent',
        folderId: null,
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      expect(cachedRecent.items?.map((i) => i.id)).toEqual(['itm_07_added_midpage', 'itm_04_spec']);
      const { listing: cachedStarred } = await stores.drive.readListing({
        view: 'starred',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(cachedStarred.items?.map((i) => i.id)).toEqual(['itm_02_fld_2026', 'itm_04_spec']);

      expect(queryClient.getQueryData(driveQueryKeys.tags)).toEqual([{ path: 'work', count: 2 }]);
      expect(persistedKeys.length).toBeGreaterThanOrEqual(4);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('falls back to capped-concurrency BFS folder listing when drive_recursive_list is absent and never exceeds bfsConcurrency', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      // Tree: root -> 5 folders (f1..f5) -> f1 has child subfolder f1a -> file deep.txt
      const folderContents = new Map<string, DriveItem[]>([
        [
          '',
          ['f1', 'f2', 'f3', 'f4', 'f5'].map((id) => ({
            id,
            kind: 'folder' as const,
            name: `Folder-${id}`,
            path: `Folder-${id}`,
            hidden: false,
            starred: false,
            size_bytes: 0,
            item_count: 1,
            has_subfolders: id === 'f1',
          })),
        ],
        [
          'f1',
          [
            {
              id: 'f1a',
              parent_id: 'f1',
              kind: 'folder',
              name: 'NestedA',
              path: 'Folder-f1/NestedA',
              hidden: false,
              starred: false,
              size_bytes: 0,
            },
          ],
        ],
        [
          'f1a',
          [
            {
              id: 'fil_deep',
              parent_id: 'f1a',
              kind: 'file',
              name: 'DeepNotes.md',
              path: 'Folder-f1/NestedA/DeepNotes.md',
              hidden: false,
              starred: true,
              size_bytes: 500,
              modified_at: '2026-12-20T10:00:00Z',
            },
          ],
        ],
        [
          'f2',
          [
            {
              id: 'fil_f2',
              parent_id: 'f2',
              kind: 'file',
              name: 'Budget.csv',
              path: 'Folder-f2/Budget.csv',
              hidden: false,
              starred: false,
              size_bytes: 300,
              modified_at: '2026-12-19T10:00:00Z',
            },
          ],
        ],
        ['f3', []],
        ['f4', []],
        // f5 simulates a subfolder deleted mid-walk (404) — should not fail the walk.
      ]);

      let inFlight = 0;
      let peakInFlight = 0;
      const pendingResolvers: (() => void)[] = [];

      const apiClient = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            const q = opts?.params?.query ?? {};
            expect(q.recursive).toBeUndefined();

            if (url === '/api/v1/drive/items' && q.view === 'folder') {
              const parentId = typeof q.parent_id === 'string' ? q.parent_id : '';
              inFlight += 1;
              peakInFlight = Math.max(peakInFlight, inFlight);
              // Hold sibling folders f1 & f2 until both BFS workers overlap deterministically (zero timers).
              if (parentId === 'f1' || parentId === 'f2') {
                await new Promise<void>((resolve) => {
                  pendingResolvers.push(resolve);
                  if (pendingResolvers.length >= 2) {
                    while (pendingResolvers.length > 0) {
                      pendingResolvers.shift()!();
                    }
                  }
                });
              } else {
                await Promise.resolve();
              }
              inFlight -= 1;

              if (parentId === 'f5') {
                return {
                  response: new Response(null, { status: 404 }),
                  error: { detail: 'Folder not found' },
                };
              }
              return {
                response: new Response(null, {
                  status: 200,
                  headers: { 'X-Outpost-Latest-Seq': '20' },
                }),
                data: {
                  items: folderContents.get(parentId) ?? [],
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }

            if (url === '/api/v1/sync/changes') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [], latest_seq: 20, has_more: false },
              };
            }

            if (url === '/api/v1/drive/items' && q.view === 'recent') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: folderContents.get('f1a') ?? [],
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (url === '/api/v1/drive/items' && q.view === 'starred') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: folderContents.get('f1a') ?? [],
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (url === '/api/v1/drive/tags') {
              return { response: new Response(null, { status: 200 }), data: { items: [] } };
            }
            throw new Error(`Unexpected GET ${url}`);
          },
        ),
      } as unknown as OutpostApiClient;

      const bfsInitialStores = createTestStores(store, apiClient);
      const res = await runDriveBackgroundPrefetch({
        stores: bfsInitialStores,
        capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH], // no drive_recursive_list
        bfsConcurrency: 2,
        budget: 'full',
      });

      expect(res.strategy).toBe('bfs');
      expect(res.treeComplete).toBe(true);
      expect(res.failedSteps).toEqual([]);
      expect(res.stoppedOnDiskFull).toBe(false);
      // Strictly capped at bfsConcurrency = 2, and exercised parallel workers.
      expect(peakInFlight).toBe(2);
      expect(res.foldersVisited).toBe(7); // root + f1..f5 + f1a

      // Deep nested file and its full breadcrumb trail are cached; 404 folder f5 was removed.
      expect(await bfsInitialStores.drive.readItem('fil_deep')).not.toBeNull();
      expect(await bfsInitialStores.drive.readItem('f5')).toBeNull();
      expect(
        (
          await bfsInitialStores.drive.readListing({
            view: 'folder',
            folderId: 'f1a',
            sort: 'name',
            order: 'asc',
            showHidden: false,
          })
        ).listing.breadcrumbs,
      ).toEqual([
        { id: 'f1', name: 'Folder-f1', hidden: false },
        { id: 'f1a', name: 'NestedA', hidden: false },
      ]);

      // Partial BFS capped by maxBfsFolders persists a checkpoint so the next run
      // resumes and completes the remaining folders instead of restarting from root.
      const visitedInResumeTest: string[] = [];
      const resumeApi = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            const q = opts?.params?.query ?? {};
            if (url === '/api/v1/drive/items' && q.view === 'folder') {
              const parentId = typeof q.parent_id === 'string' ? q.parent_id : '';
              visitedInResumeTest.push(parentId || 'root');
              return {
                response: new Response(null, {
                  status: 200,
                  headers: { 'X-Outpost-Latest-Seq': '30' },
                }),
                data: {
                  items: parentId === 'f5' ? [] : (folderContents.get(parentId) ?? []),
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (url === '/api/v1/sync/changes') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [], latest_seq: 30, has_more: false },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          },
        ),
      } as unknown as OutpostApiClient;

      const resumeStores = createTestStores(store, resumeApi);
      const pass1 = await runDriveBackgroundPrefetch({
        stores: resumeStores,
        capabilities: [],
        bfsConcurrency: 1,
        maxBfsFolders: 3,
      });
      expect(pass1.treeComplete).toBe(false);
      expect(pass1.foldersVisited).toBe(3);
      expect(visitedInResumeTest).toEqual(['root', 'f1', 'f2']);
      // Previously cached deep file is still preserved during partial pass.
      expect(await resumeStores.drive.readItem('fil_deep')).not.toBeNull();

      visitedInResumeTest.length = 0;
      const pass2 = await runDriveBackgroundPrefetch({
        stores: resumeStores,
        capabilities: [],
        bfsConcurrency: 1,
        maxBfsFolders: 10,
      });
      expect(pass2.treeComplete).toBe(true);
      expect(pass2.failedSteps).toEqual([]);
      // Resumed directly at the remaining unvisited folders without re-visiting root/f1/f2!
      expect(visitedInResumeTest).not.toContain('root');
      expect(visitedInResumeTest).toContain('f3');
      expect(visitedInResumeTest).toContain('f1a');
      expect(await resumeStores.drive.readItem('fil_deep')).not.toBeNull();
    } finally {
      await store.close();
    }
  });

  it('saves incremental progress on abort, reconciles BFS mid-walk moves via delta replay, serializes overlapping runs, avoids re-listing on small deltas, and never marks unlisted folders empty', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const inspectStores = createTestStores(store, {
        GET: jest.fn(),
      } as unknown as OutpostApiClient);
      // 1. Unlisted folder in an incomplete cache must NOT report hasCachedData=true ("empty"),
      // and partial child rows must NOT override a server-provided item_count.
      await inspectStores.drive.upsertCachedItems([
        {
          id: 'fld_big',
          kind: 'folder',
          name: 'BigFolder',
          path: 'BigFolder',
          hidden: false,
          starred: false,
          size_bytes: 0,
          item_count: 200,
          has_subfolders: true,
        },
        {
          id: 'fld_unlisted',
          kind: 'folder',
          name: 'NeverOpened',
          path: 'NeverOpened',
          hidden: false,
          starred: false,
          size_bytes: 0,
          item_count: 15,
        },
        {
          id: 'fil_partial_one',
          parent_id: 'fld_big',
          kind: 'file',
          name: 'One.txt',
          path: 'BigFolder/One.txt',
          hidden: false,
          starred: false,
          size_bytes: 10,
        },
      ]);

      const unlistedMeta = await inspectStores.drive.readListing({
        view: 'folder',
        folderId: 'fld_unlisted',
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(unlistedMeta.hasCachedData).toBe(false);

      const { listing: partialRoot } = await inspectStores.drive.readListing({
        view: 'folder',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      // Incomplete tree preserves server item_count (200), never replacing with partial child count (1).
      expect(partialRoot.items?.find((i) => i.id === 'fld_big')?.item_count).toBe(200);

      // 2. Aborted run still persists Recent, Starred, and page 1 fetched before abort.
      const abortCtrl = new AbortController();
      const abortApi = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            const q = opts?.params?.query ?? {};
            if (url === '/api/v1/drive/items' && q.view === 'recent') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      id: 'fil_recent_abort',
                      kind: 'file',
                      name: 'RecentBeforeAbort.txt',
                      path: 'RecentBeforeAbort.txt',
                      hidden: false,
                      starred: false,
                      size_bytes: 20,
                    },
                  ],
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (url === '/api/v1/drive/items' && q.view === 'starred') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
              };
            }
            if (url === '/api/v1/drive/items' && q.recursive === true) {
              if (!q.cursor) {
                return {
                  response: new Response(null, {
                    status: 200,
                    headers: { 'X-Outpost-Latest-Seq': '50' },
                  }),
                  data: {
                    items: [
                      {
                        id: 'fil_page1_saved',
                        kind: 'file',
                        name: 'Page1Saved.txt',
                        path: 'Page1Saved.txt',
                        hidden: false,
                        starred: false,
                        size_bytes: 30,
                      },
                    ],
                    breadcrumbs: [],
                    has_more: true,
                    next_cursor: 'cur_page2',
                  },
                };
              }
              abortCtrl.abort();
              throw new DOMException('Aborted', 'AbortError');
            }
            return { response: new Response(null, { status: 200 }), data: { items: [] } };
          },
        ),
      } as unknown as OutpostApiClient;

      const abortStores = createTestStores(store, abortApi);
      const abortedRes = await runDriveBackgroundPrefetch({
        stores: abortStores,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
        signal: abortCtrl.signal,
      });
      expect(abortedRes.treeComplete).toBe(false);
      expect(abortedRes.aborted).toBe(true);
      expect(abortedRes.recentCount).toBe(1);
      expect(await abortStores.drive.readItem('fil_page1_saved')).not.toBeNull();
      const { listing: recentAfterAbort } = await abortStores.drive.readListing({
        view: 'recent',
        folderId: null,
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      expect(recentAfterAbort.items?.map((i) => i.id)).toEqual(['fil_recent_abort']);

      // 3. BFS fallback catches a file moved from unvisited folder B into already-visited folder A
      // via X-Outpost-Latest-Seq + /api/v1/sync/changes, preserves concurrent foreground writes
      // newer than startedAt, and never resurrects an item deleted mid-run.
      const runStartMs = Date.parse('2026-12-20T12:00:00.000Z');
      const movedItem: DriveItem = {
        id: 'fil_moved_bfs',
        parent_id: 'fld_a',
        kind: 'file',
        name: 'MovedMidWalk.txt',
        path: 'A/MovedMidWalk.txt',
        hidden: false,
        starred: false,
        size_bytes: 99,
      };
      const deletedMidRunItem: DriveItem = {
        id: 'fil_deleted_midrun',
        parent_id: 'fld_b',
        kind: 'file',
        name: 'DeletedMidRun.txt',
        path: 'B/DeletedMidRun.txt',
        hidden: false,
        starred: false,
        size_bytes: 11,
      };

      let bfsStores!: MobileAppStores;
      const bfsMoveApi = {
        GET: jest.fn(
          async (
            url: string,
            opts?: { params?: { query?: Record<string, unknown>; path?: Record<string, string> } },
          ) => {
            const q = opts?.params?.query ?? {};
            if (url === '/api/v1/drive/items' && q.view === 'folder') {
              const parentId = typeof q.parent_id === 'string' ? q.parent_id : '';
              if (!parentId) {
                return {
                  response: new Response(null, {
                    status: 200,
                    headers: { 'X-Outpost-Latest-Seq': '60' },
                  }),
                  data: {
                    items: [
                      {
                        id: 'fld_a',
                        kind: 'folder',
                        name: 'A',
                        path: 'A',
                        hidden: false,
                        starred: false,
                        size_bytes: 0,
                      },
                      {
                        id: 'fld_b',
                        kind: 'folder',
                        name: 'B',
                        path: 'B',
                        hidden: false,
                        starred: false,
                        size_bytes: 0,
                      },
                    ],
                    breadcrumbs: [],
                    has_more: false,
                    next_cursor: null,
                  },
                };
              }
              if (parentId === 'fld_a') {
                // Simulate a newer foreground write + a mid-run delete while BFS is running.
                await bfsStores.drive.upsertCachedItems(
                  [
                    {
                      id: 'fil_fg_newer',
                      kind: 'file',
                      name: 'NewForeground.txt',
                      path: 'NewForeground.txt',
                      hidden: false,
                      starred: false,
                      size_bytes: 42,
                    },
                  ],
                  { now: '2026-12-20T12:00:05.000Z' },
                );
                await bfsStores.reconcileSyncChanges([
                  {
                    seq: 62,
                    pillar: 'drive',
                    resource_type: 'item',
                    resource_id: 'fil_deleted_midrun',
                    op: 'delete',
                  },
                ]);
                return {
                  response: new Response(null, {
                    status: 200,
                    headers: { 'X-Outpost-Latest-Seq': '60' },
                  }),
                  data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
                };
              }
              if (parentId === 'fld_b') {
                // `fil_moved_bfs` already moved out of B into A before B was visited!
                return {
                  response: new Response(null, {
                    status: 200,
                    headers: { 'X-Outpost-Latest-Seq': '61' },
                  }),
                  data: {
                    items: [deletedMidRunItem],
                    breadcrumbs: [],
                    has_more: false,
                    next_cursor: null,
                  },
                };
              }
            }
            if (url === '/api/v1/sync/changes') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      seq: 61,
                      pillar: 'drive',
                      resource_type: 'item',
                      resource_id: 'fil_moved_bfs',
                      op: 'upsert',
                    },
                  ],
                  latest_seq: 61,
                  has_more: false,
                },
              };
            }
            if (url === '/api/v1/drive/items/{id}' && opts?.params?.path?.id === 'fil_moved_bfs') {
              return { response: new Response(null, { status: 200 }), data: movedItem };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          },
        ),
      } as unknown as OutpostApiClient;

      bfsStores = createTestStores(store, bfsMoveApi);
      const [bfsRes1, bfsRes2] = await Promise.all([
        runDriveBackgroundPrefetch({
          stores: bfsStores,
          capabilities: [],
          bfsConcurrency: 1,
          now: () => runStartMs,
        }),
        runDriveBackgroundPrefetch({
          stores: bfsStores,
          capabilities: [],
          bfsConcurrency: 1,
          now: () => runStartMs + 1000,
        }),
      ]);
      expect(bfsRes1.treeComplete).toBe(true);
      expect(bfsRes1.deltaChangesReplayed).toBe(1);
      expect(bfsRes2.treeComplete).toBe(true);
      // Moved file caught by BFS delta replay; foreground write preserved; mid-run delete not resurrected!
      expect((await bfsStores.drive.readItem('fil_moved_bfs'))?.parent_id).toBe('fld_a');
      expect(await bfsStores.drive.readItem('fil_fg_newer')).not.toBeNull();
      expect(await bfsStores.drive.readItem('fil_deleted_midrun')).toBeNull();

      // 4. Short-budget quiet delta on a complete tree fetches ONLY targetItemIds (no tree re-list!).
      const incrementalCalls: string[] = [];
      const incrementalApi = {
        GET: jest.fn(
          async (
            url: string,
            opts?: { params?: { query?: Record<string, unknown>; path?: Record<string, string> } },
          ) => {
            const q = opts?.params?.query ?? {};
            incrementalCalls.push(`${url}?${JSON.stringify(q)}`);
            if (url === '/api/v1/drive/items/{id}' && opts?.params?.path?.id === 'fil_moved_bfs') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  ...movedItem,
                  name: 'RenamedIncrementally.txt',
                  path: 'A/RenamedIncrementally.txt',
                },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          },
        ),
      } as unknown as OutpostApiClient;

      const incStores = createTestStores(store, incrementalApi);
      const incRes = await runDriveBackgroundPrefetch({
        stores: incStores,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
        budget: 'short',
        targetItemIds: ['fil_moved_bfs'],
      });
      expect(incRes.strategy).toBe('incremental');
      expect(incRes.recursivePagesFetched).toBe(0);
      expect(incRes.foldersVisited).toBe(0);
      expect(incrementalCalls.some((c) => c.includes('"recursive":true'))).toBe(false);
      expect((await incStores.drive.readItem('fil_moved_bfs'))?.name).toBe(
        'RenamedIncrementally.txt',
      );
    } finally {
      await store.close();
    }
  });

  it('reconciles Drive delete tombstones across drive_cached_items and Recent/Starred, respects diskFullGuard, and coalesces quiet inactive-tab refreshes', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const apiStub = { GET: jest.fn() } as unknown as OutpostApiClient;
      const stores = createTestStores(store, apiStub);

      await stores.drive.upsertCachedItems([
        {
          id: 'fld_alpha',
          kind: 'folder',
          name: 'Alpha',
          path: 'Alpha',
          hidden: false,
          starred: false,
          size_bytes: 0,
        },
        {
          id: 'fld_sub',
          parent_id: 'fld_alpha',
          kind: 'folder',
          name: 'Sub',
          path: 'Alpha/Sub',
          hidden: false,
          starred: false,
          size_bytes: 0,
        },
        {
          id: 'fil_grandchild',
          parent_id: 'fld_sub',
          kind: 'file',
          name: 'Grandchild.pdf',
          path: 'Alpha/Sub/Grandchild.pdf',
          hidden: false,
          starred: true,
          size_bytes: 100,
        },
        {
          id: 'fil_keep',
          kind: 'file',
          name: 'Keep.txt',
          path: 'Keep.txt',
          hidden: false,
          starred: true,
          size_bytes: 50,
        },
      ]);
      await store.setValue('drive:cached:view:starred:visible', {
        items: [
          {
            id: 'fil_grandchild',
            parent_id: 'fld_sub',
            kind: 'file',
            name: 'Grandchild.pdf',
            path: 'Alpha/Sub/Grandchild.pdf',
            hidden: false,
            starred: true,
            size_bytes: 100,
          },
          {
            id: 'fil_keep',
            kind: 'file',
            name: 'Keep.txt',
            path: 'Keep.txt',
            hidden: false,
            starred: true,
            size_bytes: 50,
          },
        ],
        cachedAt: '2026-12-20T00:00:00Z',
      });

      // Deleting parent folder `fld_alpha` deletes nested grandchildren AND prunes Starred snapshot.
      await stores.reconcileSyncChanges([
        { seq: 10, pillar: 'drive', resource_type: 'item', resource_id: 'fld_alpha', op: 'delete' },
      ]);
      expect(await stores.drive.readItem('fld_alpha')).toBeNull();
      expect(await stores.drive.readItem('fil_grandchild')).toBeNull();
      expect(await stores.drive.readItem('fil_keep')).not.toBeNull();
      const { listing: starredAfterDelete } = await stores.drive.readListing({
        view: 'starred',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(starredAfterDelete.items?.map((i) => i.id)).toEqual(['fil_keep']);

      // Pre-tripped diskFullGuard stops cleanly without modifying or deleting cached rows.
      const trippedGuard = createDiskFullGuard();
      await trippedGuard.run(async () => {
        throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 });
      });
      const fullOutcome = await runDriveBackgroundPrefetch({
        stores,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
        diskFullGuard: trippedGuard,
      });
      expect(fullOutcome.stoppedOnDiskFull).toBe(true);
      expect(apiStub.GET).not.toHaveBeenCalled();
      expect(
        (
          await stores.drive.readListing({
            view: 'folder',
            folderId: null,
            sort: 'name',
            order: 'asc',
            showHidden: true,
          })
        ).listing.items?.map((item) => item.id),
      ).toEqual(['fil_keep']);

      // Quiet inactive-tab registry coalesces Drive deltas when Drive is inactive and skips when active.
      const refreshSpy = jest.fn(async () => undefined);
      const inactiveReg = createInactiveTabInvalidationRegistry({
        pillars: {
          drive: {
            reconcile: async (change) => {
              const rt = change.resource_type.trim().toLowerCase();
              if (rt === 'storage' || rt === 'trash_item') {
                return false;
              }
              if (change.op === 'delete') {
                await stores.reconcileSyncChanges([change]);
              }
            },
            refresh: refreshSpy,
          },
        },
      });

      // Focused Drive tab skips quiet refresh.
      setTabFocused('drive', true);
      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 11,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'fil_keep',
            op: 'upsert',
          },
        ],
        inactiveReg.registry,
        { stores },
      );
      await inactiveReg.waitForIdle('drive');
      expect(refreshSpy).not.toHaveBeenCalled();

      // Inactive Drive tab ignores storage-only deltas and refreshes once for coalesced item deltas.
      setTabFocused('drive', false);
      await invalidateQueriesForChanges(
        queryClient,
        [{ seq: 12, pillar: 'drive', resource_type: 'storage', resource_id: 'ws_1', op: 'upsert' }],
        inactiveReg.registry,
        { stores },
      );
      await inactiveReg.waitForIdle('drive');
      expect(refreshSpy).not.toHaveBeenCalled();

      await invalidateQueriesForChanges(
        queryClient,
        [
          { seq: 13, pillar: 'drive', resource_type: 'item', resource_id: 'fil_a', op: 'upsert' },
          { seq: 14, pillar: 'drive', resource_type: 'item', resource_id: 'fil_b', op: 'upsert' },
        ],
        inactiveReg.registry,
        { stores },
      );
      await inactiveReg.waitForIdle('drive');
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      inactiveReg.dispose();
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('bridges incremental onStep snapshots via syncQueryClientEntry (preserving multi-page scroll state, resolving showHidden hint, propagating disk-full, and surfacing stale_generation) (#1746)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const recentListing: DriveListing = {
      items: [
        {
          id: 'fil_recent_1',
          kind: 'file',
          name: 'Recent.md',
          path: 'Recent.md',
          hidden: false,
          starred: false,
          size_bytes: 128,
        },
      ],
      breadcrumbs: [],
      has_more: false,
      next_cursor: null,
    };
    const rootListing: DriveListing = {
      items: [
        {
          id: 'fld_root_1',
          kind: 'folder',
          name: 'RootFolder',
          path: 'RootFolder',
          hidden: false,
          starred: false,
          size_bytes: 0,
        },
      ],
      breadcrumbs: [],
      has_more: false,
      next_cursor: null,
    };

    try {
      // Pre-populate a scrolled 2-page root listing and a preferences hint (`show_hidden_files: true`).
      const rootKey = driveQueryKeys.listing('folder', null, 'name', 'asc', true);
      const recentKey = driveQueryKeys.listing('recent', null, 'modified', 'desc', true);
      queryClient.setQueryData(DRIVE_PREFERENCES_QUERY_KEY, { show_hidden_files: true });
      const multiPageData = {
        pages: [
          { items: [], breadcrumbs: [], has_more: true, next_cursor: 'cur_2' },
          { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
        ],
        pageParams: [null, 'cur_2'],
      };
      queryClient.setQueryData(rootKey, multiPageData);

      const persistedKeys: unknown[] = [];
      const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
      const prefetchBackground = jest.fn(async (opts) => {
        const showHidden = opts?.showHidden ?? false;
        await opts?.onStep?.({
          kind: 'recent',
          showHidden,
          listing: recentListing,
          latestSeq: '1',
        });
        await opts?.onStep?.({
          kind: 'root_listing',
          showHidden,
          listing: rootListing,
        });
        return {
          strategy: 'recursive' as const,
          treeComplete: true,
          itemsCached: 2,
          foldersVisited: 0,
          recursivePagesFetched: 1,
          deltaChangesReplayed: 0,
          recentCount: 1,
          starredCount: 0,
          tagsCount: 0,
          stoppedOnDiskFull: false,
          aborted: false,
          staleGeneration: false,
          skippedSweepDueToFenceDrop: false,
          failedSteps: [],
        };
      });

      const fakeStores = {
        drive: { prefetchBackground },
      } as unknown as Pick<MobileAppStores, 'drive'>;

      await runDriveBackgroundPrefetch({
        stores: fakeStores,
        queryClient,
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      // Resolved showHidden hint from QueryClient preferences.
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({ showHidden: true }),
      );
      // Empty recent entry was seeded with updatedAt: 0 and persisted.
      expect(queryClient.getQueryData(recentKey)).toEqual({
        pages: [recentListing],
        pageParams: [null],
      });
      expect(queryClient.getQueryState(recentKey)?.dataUpdatedAt).toBe(0);
      expect(persistedKeys).toEqual([recentKey]);

      // Multi-page scrolled root listing was invalidated instead of collapsed or persisted!
      expect(queryClient.getQueryData(rootKey)).toEqual(multiPageData);
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: rootKey, exact: true });

      // When showHidden is absent from both options and QueryClient preferences, passes undefined
      // so `stores.drive.prefetchBackground` consults `ctx.getPreferences()`.
      queryClient.clear();
      prefetchBackground.mockClear();
      await runDriveBackgroundPrefetch({
        stores: fakeStores,
        queryClient,
      });
      expect(prefetchBackground).toHaveBeenCalledWith(
        expect.objectContaining({ showHidden: undefined }),
      );

      // Existing entry WITHOUT `onPersistQueryKey` invalidates instead of overwriting live state.
      invalidateSpy.mockClear();
      const existingRecentKey = driveQueryKeys.listing('recent', null, 'modified', 'desc', false);
      const staleRecentData = {
        pages: [{ items: [], breadcrumbs: [], has_more: false, next_cursor: null }],
        pageParams: [null],
      };
      queryClient.setQueryData(existingRecentKey, staleRecentData);
      await runDriveBackgroundPrefetch({
        stores: fakeStores,
        queryClient,
      });
      expect(queryClient.getQueryData(existingRecentKey)).toEqual(staleRecentData);
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: existingRecentKey, exact: true });

      // Disk-full error thrown by `onPersistQueryKey` propagates to `stores.drive.prefetchBackground`
      // so the run stops immediately with `stoppedOnDiskFull: true`.
      const { store: diskFullStore } = await openCacheDatabase({
        dbPath: path.join(tempDir, 'disk-full-bridge.db'),
        driver: createNodeSqliteDriver(),
      });
      try {
        queryClient.clear();
        const diskFullApi = {
          GET: jest.fn(
            async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
              const q = opts?.params?.query ?? {};
              if (url === '/api/v1/drive/items' && q.view === 'recent') {
                return {
                  response: new Response(null, { status: 200 }),
                  data: recentListing,
                };
              }
              throw new Error(`Should not fetch ${url} after disk-full in onPersistQueryKey`);
            },
          ),
        } as unknown as OutpostApiClient;
        const diskFullRes = await runDriveBackgroundPrefetch({
          stores: createTestStores(diskFullStore, diskFullApi),
          queryClient,
          onPersistQueryKey: async () => {
            throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
              errcode: 13,
            });
          },
        });
        expect(diskFullRes.stoppedOnDiskFull).toBe(true);
        expect(diskFullApi.GET).toHaveBeenCalledTimes(1);
      } finally {
        await diskFullStore.close();
      }

      // `createDriveBackgroundPrefetchRunner` maps `staleGeneration: true` to a failed step
      // while leaving `aborted: true` with empty `failedSteps`.
      const staleRunner = createDriveBackgroundPrefetchRunner({
        stores: {
          drive: {
            prefetchBackground: jest.fn(async () => ({
              strategy: 'recursive' as const,
              treeComplete: false,
              itemsCached: 0,
              foldersVisited: 0,
              recursivePagesFetched: 0,
              deltaChangesReplayed: 0,
              recentCount: 0,
              starredCount: 0,
              tagsCount: 0,
              stoppedOnDiskFull: false,
              aborted: false,
              staleGeneration: true,
              skippedSweepDueToFenceDrop: false,
              failedSteps: [],
            })),
          },
        } as unknown as Pick<MobileAppStores, 'drive'>,
      });
      const staleRes = await staleRunner({
        budget: 'short',
        nowMs: Date.parse('2026-12-20T12:00:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(staleRes.failedSteps).toEqual(['drive:stale_generation']);

      const abortedRunner = createDriveBackgroundPrefetchRunner({
        stores: {
          drive: {
            prefetchBackground: jest.fn(async () => ({
              strategy: 'recursive' as const,
              treeComplete: false,
              itemsCached: 0,
              foldersVisited: 0,
              recursivePagesFetched: 0,
              deltaChangesReplayed: 0,
              recentCount: 0,
              starredCount: 0,
              tagsCount: 0,
              stoppedOnDiskFull: false,
              aborted: true,
              staleGeneration: false,
              skippedSweepDueToFenceDrop: false,
              failedSteps: [],
            })),
          },
        } as unknown as Pick<MobileAppStores, 'drive'>,
      });
      const abortedRes = await abortedRunner({
        budget: 'short',
        nowMs: Date.parse('2026-12-20T12:00:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(abortedRes.failedSteps).toEqual([]);
    } finally {
      queryClient.clear();
    }
  });
});

describe('runPushNewMailPrefetch (#1333)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-push-mail-wake-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('resolves opaque reference, syncs Inbox list, and caches target message JSON, conversation JSON, and safe load_remote=false HTML without remote proxy URLs', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const persistedKeys: (readonly unknown[])[] = [];
    const seenRequests: { readonly route: string; readonly params?: unknown }[] = [];

    const apiClient = {
      GET: jest.fn(async (route: string, opts?: { params?: Record<string, unknown> }) => {
        seenRequests.push({ route, params: opts?.params });
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              type: 'mail',
              event_type: 'mail',
              id: 'msg_push_1',
              reference: 'prf_newmail_001',
              collapse_id: 'op_newmail_001',
              target_kind: 'mail_message',
              target_id: 'msg_push_1',
              title: 'Alice Chen',
              body: 'Updated itinerary',
              url: '/mail?message=msg_push_1',
              tag: 'outpost-mail-msg_push_1',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return {
            response: new Response(null, {
              status: 200,
              headers: { 'X-Outpost-Latest-Seq': '71' },
            }),
            data: {
              items: [
                {
                  id: 'fld_inbox',
                  account_id: 'acc_1',
                  role: 'inbox',
                  display_name: 'Inbox',
                  selectable: true,
                  unread_count: 1,
                  total_count: 1,
                },
              ],
            },
          };
        }
        if (route === '/api/v1/mail/conversations') {
          return {
            response: new Response(null, {
              status: 200,
              headers: { 'X-Outpost-Latest-Seq': '72' },
            }),
            data: {
              items: [
                {
                  id: 'thr_push_1',
                  account_id: 'acc_1',
                  latest_message_id: 'msg_push_1',
                  subject: 'Updated itinerary',
                  snippet: 'Flight leaves at 9am',
                  latest_at: '2026-12-23T10:15:00Z',
                  sort_at: '2026-12-23T10:15:00Z',
                  is_read: false,
                  is_flagged: false,
                  is_pinned: false,
                  has_attachments: false,
                  message_count: 1,
                  unread_count: 1,
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          return {
            response: new Response(null, {
              status: 200,
              headers: { 'X-Outpost-Latest-Seq': '73' },
            }),
            data: {
              id: 'msg_push_1',
              thread_id: 'thr_push_1',
              account_id: 'acc_1',
              folder_id: 'fld_inbox',
              subject: 'Updated itinerary',
              text_body: 'Flight leaves at 9am',
              received_at: '2026-12-23T10:15:00Z',
              is_read: false,
              is_flagged: false,
              has_html: true,
              etag: 'etag_msg_1',
            },
          };
        }
        if (route === '/api/v1/mail/messages/{id}/html') {
          const loadRemote = (opts?.params as { query?: { load_remote?: boolean } })?.query
            ?.load_remote;
          expect(loadRemote).not.toBe(true);
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'msg_push_1',
              html: '<!DOCTYPE html><html><head></head><body><p>Flight leaves at <strong>9am</strong>.</p></body></html>',
              content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
              remote_content_blocked: true,
              blocked_remote_count: 1,
              inline_images: [],
              remote_images_loaded: false,
              remote_image_count: 1,
              sender_address: 'alice@example.com',
              sender_always_loads: false,
            },
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: new Response(null, {
              status: 200,
              headers: { 'X-Outpost-Latest-Seq': '74' },
            }),
            data: {
              id: 'thr_push_1',
              account_id: 'acc_1',
              subject: 'Updated itinerary',
              messages: [
                {
                  id: 'msg_push_1',
                  thread_id: 'thr_push_1',
                  account_id: 'acc_1',
                  folder_id: 'fld_inbox',
                  subject: 'Updated itinerary',
                  snippet: 'Flight leaves at 9am',
                  received_at: '2026-12-23T10:15:00Z',
                  is_read: false,
                  is_flagged: false,
                  has_html: true,
                },
              ],
            },
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    try {
      const stores = createTestStores(store, apiClient, {
        httpTransport: { instanceUrl: 'https://mail.example.test' },
      });
      const result = await runPushNewMailPrefetch({
        stores,
        reference: 'prf_newmail_001',
        queryClient,
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      expect(result.status).toBe('completed');
      expect(result.resolvedMessageId).toBe('msg_push_1');
      expect(result.resolvedThreadId).toBe('thr_push_1');
      expect(result.inboxSynced).toBe(true);
      expect(result.messagesCached).toBeGreaterThanOrEqual(1);
      expect(result.conversationsCached).toBeGreaterThanOrEqual(1);
      expect(result.safeHtmlCached).toBe(1);
      expect(result.skippedUnsafeHtmlCount).toBe(0);

      // Verify reference resolution endpoint was called first.
      expect(seenRequests[0]).toEqual({
        route: '/api/v1/push/notifications/{id}',
        params: { path: { id: 'prf_newmail_001' }, query: { type: 'mail' } },
      });

      // Verify cache.db holds the Inbox list conversation, full message JSON, conversation JSON, and safe HTML.
      const cachedMsg = await stores.mail.readCachedMessage('msg_push_1');
      expect(cachedMsg?.detail).toMatchObject({
        id: 'msg_push_1',
        text_body: 'Flight leaves at 9am',
      });
      const cachedConv = await stores.mail.readCachedConversation('thr_push_1');
      expect(cachedConv?.detail).toMatchObject({ id: 'thr_push_1', subject: 'Updated itinerary' });
      const cachedHtml = await stores.mail.readSafeHtml('msg_push_1');
      expect(cachedHtml).not.toBeNull();
      expect(cachedHtml?.remoteImagesLoaded).toBe(false);
      expect(cachedHtml?.html).toContain('Flight leaves at');

      // Verify QueryClient + compact launch snapshots + latestSeq were updated.
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.message('msg_push_1'))).toMatchObject({
        id: 'msg_push_1',
      });
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.conversation('thr_push_1'))).toMatchObject({
        id: 'thr_push_1',
      });
      const inboxKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, true, 'default');
      expect(persistedKeys).toContainEqual(MAIL_QUERY_KEYS.folders);
      expect(persistedKeys).toContainEqual(inboxKey);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.folders))).toBe(71n);
      expect(getQuerySeq(queryClient, hashKey(inboxKey))).toBe(72n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.message('msg_push_1')))).toBe(73n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.conversation('thr_push_1')))).toBe(
        74n,
      );
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('never persists unsafe HTML carrying signed remote-image proxy URLs (ADR-0034) and defers when foreground becomes active', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-unsafe.db'),
      driver: createNodeSqliteDriver(),
    });

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              type: 'mail',
              event_type: 'mail',
              id: 'msg_proxy_1',
              target_kind: 'mail_message',
              target_id: 'msg_proxy_1',
              url: '/mail?message=msg_proxy_1',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return { response: new Response(null, { status: 200 }), data: { items: [] } };
        }
        if (route === '/api/v1/mail/conversations') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], has_more: false, next_cursor: null },
          };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'msg_proxy_1',
              thread_id: 'thr_proxy_1',
              account_id: 'acc_1',
              folder_id: 'fld_inbox',
              subject: 'Allowed sender newsletter',
              received_at: '2026-12-23T10:20:00Z',
              is_read: false,
              is_flagged: false,
              has_html: true,
            },
          };
        }
        if (route === '/api/v1/mail/messages/{id}/html') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'msg_proxy_1',
              html: '<!DOCTYPE html><html><body><img src="/api/v1/mail/remote-image?sig=signed-url-never-cache"/></body></html>',
              content_security_policy:
                "default-src 'none'; img-src data: 'self'; script-src 'none'",
              remote_content_blocked: false,
              blocked_remote_count: 0,
              inline_images: [],
              remote_images_loaded: true,
              remote_image_count: 1,
              sender_address: 'news@example.com',
              sender_always_loads: true,
            },
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'thr_proxy_1',
              account_id: 'acc_1',
              subject: 'Allowed sender newsletter',
              messages: [],
            },
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    try {
      const unsafeStores = createTestStores(store, apiClient, {
        httpTransport: { instanceUrl: 'https://mail.example.test' },
      });
      const unsafeResult = await runPushNewMailPrefetch({
        stores: unsafeStores,
        reference: 'prf_unsafe_html',
      });
      expect(unsafeResult.status).toBe('completed');
      expect(unsafeResult.safeHtmlCached).toBe(0);
      expect(unsafeResult.skippedUnsafeHtmlCount).toBe(1);
      expect(await unsafeStores.mail.readSafeHtml('msg_proxy_1')).toBeNull();

      // Immediate foreground deferral skips all network/DB calls.
      const fgApi = { GET: jest.fn() } as unknown as OutpostApiClient;
      const fgStores = createTestStores(store, fgApi);
      const fgResult = await runPushNewMailPrefetch({
        stores: fgStores,
        reference: 'prf_fg_defer',
        isForeground: () => true,
      });
      expect(fgResult.status).toBe('deferred_foreground');
      expect(fgApi.GET).not.toHaveBeenCalled();

      // 404 push reference still syncs the Inbox list before returning not_found,
      // and never collapses a multi-page scrolled Inbox already loaded in QueryClient.
      const scrolledQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const inboxKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, true, 'default');
      scrolledQueryClient.setQueryData(inboxKey, {
        pages: [
          { items: [], nextCursor: 'cur_2', hasMore: true, totalCount: 50 },
          { items: [], nextCursor: null, hasMore: false, totalCount: 25 },
        ],
        pageParams: [undefined, 'cur_2'],
      });
      const notFoundApi = {
        GET: jest.fn(async (route: string) => {
          if (route === '/api/v1/push/notifications/{id}') {
            return { response: new Response(null, { status: 404 }) };
          }
          if (route === '/api/v1/mail/folders') {
            return { response: new Response(null, { status: 200 }), data: { items: [] } };
          }
          if (route === '/api/v1/mail/conversations') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], has_more: false, next_cursor: null },
            };
          }
          return { response: new Response(null, { status: 404 }) };
        }),
      } as unknown as OutpostApiClient;

      try {
        const notFoundStores = createTestStores(store, notFoundApi);
        const notFoundRes = await runPushNewMailPrefetch({
          stores: notFoundStores,
          reference: 'prf_expired_404',
          queryClient: scrolledQueryClient,
        });
        expect(notFoundRes.status).toBe('not_found');
        expect(notFoundRes.inboxSynced).toBe(true);
        // Multi-page scrolled Inbox stays intact (2 pages) instead of resetting to 1 page,
        // and is marked invalidated for next foreground focus.
        const afterPages = scrolledQueryClient.getQueryData<{ readonly pages: readonly unknown[] }>(
          inboxKey,
        );
        expect(afterPages?.pages).toHaveLength(2);
        expect(scrolledQueryClient.getQueryState(inboxKey)?.isInvalidated).toBe(true);
      } finally {
        scrolledQueryClient.clear();
      }
    } finally {
      await store.close();
    }
  });

  it('bridges runPushNewMailPrefetch and runPushMailFollowUpPrefetch step events without clobbering mid-flight Inbox mutations (#1790)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const inboxKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, false, 'newest');
    const initialPage = { items: [], nextCursor: null, hasMore: false, totalCount: 0 };
    const foregroundPage = { items: [], nextCursor: null, hasMore: false, totalCount: 99 };
    queryClient.setQueryData(inboxKey, { pages: [initialPage], pageParams: [undefined] });
    queryClient.setQueryData(['me', 'preferences'], { mail_conversation_grouping: false });

    const persistedKeys: unknown[] = [];
    const warmNewMailPush = jest.fn(async (opts) => {
      // Simulate a newer foreground Inbox write landing mid-flight before the push step commits.
      queryClient.setQueryData(
        inboxKey,
        { pages: [foregroundPage], pageParams: [undefined] },
        { updatedAt: Date.now() + 1_000 },
      );
      await opts.onStep?.({
        kind: 'inbox_page',
        grouping: false,
        sort: 'newest',
        page: initialPage,
        latestSeq: '80',
        preserveScrolledPagesRefetchType: 'none',
      });
      return {
        status: 'completed' as const,
        reference: opts.reference,
        resolvedMessageId: null,
        resolvedThreadId: null,
        notificationResolved: false,
        inboxSynced: true,
        conversationsCached: 0,
        messagesCached: 0,
        safeHtmlCached: 0,
        skippedUnsafeHtmlCount: 0,
        stoppedOnDiskFull: false,
        aborted: false,
        staleGeneration: false,
        failedSteps: [],
      };
    });
    const warmFollowUpPush = jest.fn(async (opts) => {
      await opts.onStep?.({
        kind: 'follow_ups',
        followUps: { due: [], due_count: 0, waiting: [], waiting_count: 0 },
        latestSeq: '81',
      });
      await opts.onStep?.({
        kind: 'follow_up_counts',
        counts: { due: 0, pending: 0, total: 0 },
        latestSeq: '82',
      });
      return {
        status: 'completed' as const,
        reference: opts.reference,
        resolvedFollowUpId: null,
        resolvedMessageId: null,
        resolvedThreadId: null,
        notificationResolved: false,
        followUpsSynced: true,
        conversationsCached: 0,
        messagesCached: 0,
        safeHtmlCached: 0,
        skippedUnsafeHtmlCount: 0,
        stoppedOnDiskFull: false,
        aborted: false,
        staleGeneration: false,
        failedSteps: [],
      };
    });
    const stores = createTestMobileAppStores({
      mail: { warmNewMailPush, warmFollowUpPush },
    });

    try {
      await runPushNewMailPrefetch({
        stores,
        reference: 'prf_midflight_1',
        queryClient,
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      expect(warmNewMailPush).toHaveBeenCalledWith(
        expect.objectContaining({
          isGrouped: false,
          inboxTargets: [{ grouping: false, sort: 'newest' }],
        }),
      );
      expect(
        queryClient.getQueryData<{ readonly pages: readonly { readonly totalCount: number }[] }>(
          inboxKey,
        )?.pages[0]?.totalCount,
      ).toBe(99);
      expect(persistedKeys).toEqual([]);

      await runPushMailFollowUpPrefetch({
        stores,
        reference: 'prf_fu_bridge_1',
        queryClient,
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });
      expect(persistedKeys).toEqual([MAIL_QUERY_KEYS.followUps, MAIL_QUERY_KEYS.followUpCounts]);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.followUps))).toBe(81n);
      expect(getQuerySeq(queryClient, hashKey(MAIL_QUERY_KEYS.followUpCounts))).toBe(82n);
    } finally {
      queryClient.clear();
    }
  });

  it('keeps folders and follow_up_counts snapshot persistence best-effort on non-disk-full errors while stopping on SQLITE_FULL (#1790)', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-best-effort-persist.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              type: 'mail_followup',
              event_type: 'mail_followup',
              id: 'mfu_best_effort',
              target_kind: 'mail_followup',
              target_id: 'mfu_best_effort',
              url: '/mail?view=follow_ups',
              resolved: true,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return { response: new Response(null, { status: 200 }), data: { items: [] } };
        }
        if (route === '/api/v1/mail/conversations') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], has_more: false, next_cursor: null },
          };
        }
        if (route === '/api/v1/mail/follow-ups') {
          return {
            response: new Response(null, { status: 200 }),
            data: { due: [], due_count: 0, waiting: [], waiting_count: 0 },
          };
        }
        if (route === '/api/v1/mail/follow-ups/counts') {
          return {
            response: new Response(null, { status: 200 }),
            data: { due: 0, pending: 0, total: 0 },
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    try {
      const stores = createTestStores(store, apiClient);

      // Non-disk-full snapshot persistence failure on `folders` does not fail the push warm.
      const mailRes = await runPushNewMailPrefetch({
        stores,
        reference: 'prf_best_effort_mail',
        queryClient,
        onPersistQueryKey: async (key) => {
          if (hashKey(key) === hashKey(MAIL_QUERY_KEYS.folders)) {
            throw new Error('SQLITE_BUSY: database is locked');
          }
        },
      });
      expect(mailRes.status).toBe('completed');
      expect(mailRes.failedSteps).toEqual([]);

      // Non-disk-full snapshot persistence failure on `follow_up_counts` does not fail the push warm.
      const fuRes = await runPushMailFollowUpPrefetch({
        stores,
        reference: 'prf_best_effort_fu',
        queryClient,
        onPersistQueryKey: async (key) => {
          if (hashKey(key) === hashKey(MAIL_QUERY_KEYS.followUpCounts)) {
            throw new Error('SQLITE_BUSY: database is locked');
          }
        },
      });
      expect(fuRes.status).toBe('completed');
      expect(fuRes.failedSteps).toEqual([]);

      // Disk-full (`SQLITE_FULL`) on `folders` still rethrows and halts with `disk_full`.
      const diskFullRes = await runPushNewMailPrefetch({
        stores,
        reference: 'prf_disk_full_folders',
        queryClient,
        onPersistQueryKey: async (key) => {
          if (hashKey(key) === hashKey(MAIL_QUERY_KEYS.folders)) {
            throw new Error('SQLITE_FULL: database or disk is full');
          }
        },
      });
      expect(diskFullRes.status).toBe('disk_full');
      expect(diskFullRes.stoppedOnDiskFull).toBe(true);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });
});

describe('Notes background & quiet inactive-tab prefetch (#1331)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-bg-prefetch-'));
  });

  afterEach(async () => {
    resetTabFocusState();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('caches Notes folder tree, list page 1, tags, Scratchpad, and Markdown bodies even when unvisited, and stops cleanly on disk-full', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const persistedKeys: unknown[][] = [];

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/notes/folders') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
              note_counts: [{ folder_id: 'fld_notes', count: 1 }],
              pinned_count: 1,
            },
          };
        }
        if (route === '/api/v1/drive/items') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], next_cursor: null },
          };
        }
        if (route === '/api/v1/notes') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'nte_bg_1',
                  title: 'Prefetched Note',
                  name: 'Prefetched Note.md',
                  path: 'Notes/Prefetched Note.md',
                  rel_path: 'Prefetched Note.md',
                  parent_id: 'fld_notes',
                  note_folder_id: 'fld_notes',
                  pinned: true,
                  modified_at: '2026-12-23T10:00:00Z',
                  preview_markdown: 'Body line',
                  size_bytes: 9,
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (route === '/api/v1/notes/tags') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [{ path: 'work', count: 1 }] },
          };
        }
        if (route === '/api/v1/notes/scratchpad') {
          return {
            response: new Response(null, { status: 200 }),
            data: { content: 'Warm scratchpad', etag: '"sp1"', updated_at: '2026-12-23T10:00:00Z' },
          };
        }
        throw new Error(`Unexpected GET ${route}`);
      }),
      POST: jest.fn(async (route: string) => {
        if (route === '/api/v1/notes/batch') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'nte_bg_1',
                  title: 'Prefetched Note',
                  name: 'Prefetched Note.md',
                  path: 'Notes/Prefetched Note.md',
                  rel_path: 'Prefetched Note.md',
                  parent_id: 'fld_notes',
                  note_folder_id: 'fld_notes',
                  in_note_folder: true,
                  pinned: true,
                  tags: ['work'],
                  headings: [],
                  content: 'Body line',
                  etag: '"nb1"',
                  modified_at: '2026-12-23T10:00:00Z',
                  size_bytes: 9,
                },
              ],
              missing_ids: [],
              truncated_ids: [],
            },
          };
        }
        throw new Error(`Unexpected POST ${route}`);
      }),
    } as unknown as OutpostApiClient;

    try {
      const stores = createTestStores(store, apiClient, {
        getCapabilities: () => [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
      });
      const runner = createNotesBackgroundPrefetchRunner({
        stores,
        queryClient,
        capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
        onPersistQueryKey: async (key) => {
          persistedKeys.push([...key]);
        },
      });
      const outcome = await runner({
        budget: 'full',
        diskFullGuard: createDiskFullGuard(),
        nowMs: Date.parse('2026-12-23T10:00:00Z'),
      });
      expect(outcome.stoppedOnDiskFull).toBe(false);
      expect(outcome.aborted).toBe(false);
      expect(outcome.staleGeneration).toBe(false);
      expect(outcome.failedSteps).toEqual([]);
      expect(outcome.foldersCount).toBe(1);
      expect(outcome.notesCount).toBe(1);
      expect(outcome.tagsCount).toBe(1);
      expect(outcome.scratchpadRefreshed).toBe(true);
      expect(outcome.hydratedNoteIds).toEqual(['nte_bg_1']);

      // Folders snapshot, Scratchpad cache, and offline note body all landed in stores.notes.
      expect(await stores.notes.readFolderTreeSnapshot()).toMatchObject({
        items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
      });
      expect(await stores.notes.readScratchpad()).toMatchObject({
        content: 'Warm scratchpad',
        etag: '"sp1"',
      });
      expect(queryClient.getQueryData([...NOTES_QUERY_KEYS.folders, 'live'])).toMatchObject({
        items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
      });
      expect(queryClient.getQueryData([...NOTES_QUERY_KEYS.folders, 'snapshot'])).toMatchObject({
        items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
      });
      expect(queryClient.getQueryData(NOTES_QUERY_KEYS.tags)).toEqual([{ tag: 'work', count: 1 }]);
      expect(queryClient.getQueryData(NOTES_QUERY_KEYS.offline)).toEqual(
        (await stores.notes.readOfflineSummaries()).map(noteItemFromOffline),
      );
      expect(persistedKeys).toEqual([
        [...NOTES_QUERY_KEYS.folders, 'live'],
        [...NOTES_QUERY_KEYS.folders, 'snapshot'],
        ['notes', 'list', 'all', 'modified', [], false],
        [...NOTES_QUERY_KEYS.tags],
        [...NOTES_QUERY_KEYS.offline],
      ]);

      // Reads `notes_sort` from QueryClient's preferences cache and passes it through.
      persistedKeys.length = 0;
      queryClient.setQueryData(NOTES_QUERY_KEYS.preferences, { notes_sort: 'name' });
      const nameSortOutcome = await runner({
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
        nowMs: Date.parse('2026-12-23T10:02:00Z'),
      });
      expect(nameSortOutcome.stoppedOnDiskFull).toBe(false);
      expect(nameSortOutcome.failedSteps).toEqual([]);
      const nameListKey = ['notes', 'list', 'all', 'name', [], false] as const;
      expect(queryClient.getQueryData(nameListKey)).toMatchObject({
        pages: [{ items: [{ id: 'nte_bg_1' }] }],
        pageParams: [undefined],
      });
      expect(persistedKeys).toContainEqual([...nameListKey]);
      queryClient.removeQueries({ queryKey: NOTES_QUERY_KEYS.preferences, exact: true });

      // Short budget (iOS BGAppRefreshTask) still hydrates changed Note bodies (M4),
      // and never shrinks an already-loaded multi-page list in QueryClient (L6).
      const listKey = ['notes', 'list', 'all', 'modified', [], false] as const;
      queryClient.setQueryData(listKey, {
        pages: [
          { items: [], has_more: true, next_cursor: 'c1' },
          { items: [], has_more: false },
        ],
        pageParams: [undefined, 'c1'],
      });
      persistedKeys.length = 0;
      const shortOutcome = await runner({
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
        nowMs: Date.parse('2026-12-23T10:05:00Z'),
      });
      expect(shortOutcome.stoppedOnDiskFull).toBe(false);
      expect(shortOutcome.failedSteps).toEqual([]);
      const cachedListAfterShort = queryClient.getQueryData<{ pages: unknown[] }>(listKey);
      expect(cachedListAfterShort?.pages).toHaveLength(2);
      expect(persistedKeys).not.toContainEqual([...listKey]);

      // Pre-tripped diskFullGuard stops cleanly with zero network calls.
      const trippedGuard = createDiskFullGuard();
      await trippedGuard.run(async () => {
        throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 });
      });
      const apiStub = { GET: jest.fn(), POST: jest.fn() } as unknown as OutpostApiClient;
      const stubStores = createTestStores(store, apiStub);
      const diskFullRes = await runNotesBackgroundPrefetch({
        stores: stubStores,
        diskFullGuard: trippedGuard,
      });
      expect(diskFullRes.stoppedOnDiskFull).toBe(true);
      expect(apiStub.GET).not.toHaveBeenCalled();

      // Disk-full thrown by `onPersistQueryKey` during incremental step bridging halts immediately.
      const midRunApi = {
        GET: jest.fn(async (route: string) => {
          if (route === '/api/v1/notes/folders') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], note_counts: [], pinned_count: 0 },
            };
          }
          throw new Error(`Should not fetch ${route} after disk-full in onPersistQueryKey`);
        }),
        POST: jest.fn(),
      } as unknown as OutpostApiClient;
      const midRunRes = await runNotesBackgroundPrefetch({
        stores: createTestStores(store, midRunApi),
        queryClient,
        onPersistQueryKey: async () => {
          throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 });
        },
      });
      expect(midRunRes.stoppedOnDiskFull).toBe(true);
      expect(midRunApi.GET).toHaveBeenCalledTimes(1);

      // `createNotesBackgroundPrefetchRunner` maps `staleGeneration: true` to a failed step
      // while leaving `aborted: true` with empty `failedSteps`.
      const staleRunner = createNotesBackgroundPrefetchRunner({
        stores: {
          notes: {
            prefetchBackground: jest.fn(async () => ({
              foldersCount: 0,
              notesCount: 0,
              tagsCount: 0,
              hydratedNoteIds: [],
              scratchpadRefreshed: false,
              stoppedOnDiskFull: false,
              aborted: false,
              staleGeneration: true,
              failedSteps: [],
            })),
          },
        } as unknown as Pick<MobileAppStores, 'notes'>,
      });
      const staleRes = await staleRunner({
        budget: 'short',
        nowMs: Date.parse('2026-12-23T10:10:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(staleRes.failedSteps).toEqual(['notes:stale_generation']);

      const abortedRunner = createNotesBackgroundPrefetchRunner({
        stores: {
          notes: {
            prefetchBackground: jest.fn(async () => ({
              foldersCount: 0,
              notesCount: 0,
              tagsCount: 0,
              hydratedNoteIds: [],
              scratchpadRefreshed: false,
              stoppedOnDiskFull: false,
              aborted: true,
              staleGeneration: false,
              failedSteps: [],
            })),
          },
        } as unknown as Pick<MobileAppStores, 'notes'>,
      });
      const abortedRes = await abortedRunner({
        budget: 'short',
        nowMs: Date.parse('2026-12-23T10:11:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(abortedRes.failedSteps).toEqual([]);

      // Thin bridge maps all incremental `onStep` events directly into QueryClient without touching cache.db.
      const sampleSummary: NoteOfflineSummary = {
        noteId: 'nte_step_1',
        title: 'Step Note',
        name: 'Step Note.md',
        path: 'Notes/Step Note.md',
        relPath: 'Step Note.md',
        parentId: 'fld_notes',
        noteFolderId: 'fld_notes',
        pinned: false,
        tags: ['alpha'],
        contentPrefix: 'Hello step',
        contentBytes: 10,
        etag: '"st1"',
        modifiedAt: '2026-12-23T10:00:00Z',
        lastOpenedMs: 0,
      };
      const prefetchSpy = jest.fn(async (opts) => {
        await opts?.onStep?.({ kind: 'offline_summaries', summaries: [sampleSummary] });
        return {
          foldersCount: 0,
          notesCount: 0,
          tagsCount: 0,
          hydratedNoteIds: ['nte_step_1'],
          scratchpadRefreshed: false,
          stoppedOnDiskFull: false,
          aborted: false,
          staleGeneration: false,
          failedSteps: [],
        };
      });
      const mockStores = createTestMobileAppStores({
        notes: { prefetchBackground: prefetchSpy },
      });
      queryClient.setQueryData(NOTES_QUERY_KEYS.preferences, { notes_sort: 'created' });
      const bridgeRes = await runNotesBackgroundPrefetch({
        stores: mockStores,
        queryClient,
        capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
        budget: 'short',
        targetNoteIds: ['nte_step_1'],
        hydrateAllBodies: false,
      });
      expect(bridgeRes.hydratedNoteIds).toEqual(['nte_step_1']);
      expect(prefetchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sort: 'created',
          budget: 'short',
          capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
          targetNoteIds: ['nte_step_1'],
          hydrateAllBodies: false,
        }),
      );
      expect(queryClient.getQueryData(NOTES_QUERY_KEYS.offline)).toEqual([
        noteItemFromOffline(sampleSummary),
      ]);

      // Quiet inactive-tab invalidation skips when Notes is focused and runs once when inactive.
      const notesRefreshSpy = jest.fn(async () => undefined);
      const inactiveReg = createInactiveTabInvalidationRegistry({
        pillars: { notes: { refresh: notesRefreshSpy } },
      });
      setTabFocused('notes', true);
      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 20,
            pillar: 'notes',
            resource_type: 'note_metadata',
            resource_id: 'nte_bg_1',
            op: 'upsert',
          },
        ],
        inactiveReg.registry,
        { stores: mockStores },
      );
      await inactiveReg.waitForIdle('notes');
      expect(notesRefreshSpy).not.toHaveBeenCalled();

      setTabFocused('notes', false);
      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 21,
            pillar: 'notes',
            resource_type: 'note_metadata',
            resource_id: 'nte_bg_1',
            op: 'upsert',
          },
          {
            seq: 22,
            pillar: 'notes',
            resource_type: 'scratchpad',
            resource_id: 'scratchpad',
            op: 'upsert',
          },
        ],
        inactiveReg.registry,
        { stores: mockStores },
      );
      await inactiveReg.waitForIdle('notes');
      expect(notesRefreshSpy).toHaveBeenCalledTimes(1);
      inactiveReg.dispose();
    } finally {
      queryClient.clear();
      await store.close();
    }
  });
});

describe('Mail Views join-table population and prefetch (#1402)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-views-prefetch-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('prefetches page 1 of every visible built-in and Mail Rule-backed Mail View during short and full Mail prefetch and populates join tables from views summaries (#1402)', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'mail-views-prefetch.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    queryClient.setQueryData(['me', 'preferences'], {
      mail_conversation_grouping: true,
      mail_hidden_views: ['newsletters'],
    });

    const requestedViews: string[] = [];
    let vipItems: unknown[] = [
      {
        id: 'thr_vip_summary',
        account_id: 'acc_1',
        latest_message_id: 'msg_vip_1',
        subject: 'Board memo',
        snippet: 'See attached',
        latest_at: '2026-12-23T09:00:00Z',
        sort_at: '2026-12-23T09:00:00Z',
        is_read: false,
        is_flagged: false,
        is_pinned: false,
        has_attachments: false,
        message_count: 1,
        unread_count: 1,
        views: ['vip'],
      },
      {
        id: 'thr_vip_stale',
        account_id: 'acc_1',
        latest_message_id: 'msg_vip_stale',
        subject: 'Will leave VIP',
        snippet: 'Old VIP thread',
        latest_at: '2026-12-22T09:00:00Z',
        sort_at: '2026-12-22T09:00:00Z',
        is_read: true,
        is_flagged: false,
        is_pinned: false,
        has_attachments: false,
        message_count: 1,
        unread_count: 0,
      },
    ];

    const apiClient = {
      GET: jest.fn(
        async (
          route: string,
          opts?: { params?: { path?: { id?: string }; query?: Record<string, unknown> } },
        ) => {
          if (route === '/api/v1/mail/accounts') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'acc_1',
                    email: 'maya@example.test',
                    include_in_all_inboxes: true,
                    local_copy_window: '90d',
                  },
                ],
              },
            };
          }
          if (route === '/api/v1/mail/folders') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'fld_inbox',
                    account_id: 'acc_1',
                    role: 'inbox',
                    display_name: 'Inbox',
                    selectable: true,
                    unread_count: 2,
                    total_count: 10,
                  },
                  {
                    id: 'fld_trash',
                    account_id: 'acc_1',
                    role: 'trash',
                    display_name: 'Trash',
                    selectable: true,
                    unread_count: 0,
                    total_count: 0,
                  },
                ],
              },
            };
          }
          if (route === '/api/v1/mail/views') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'vip',
                    kind: 'builtin',
                    name: 'VIP',
                    hidden: false,
                    supports_overrides: false,
                    unread_conversations: 1,
                    unread_messages: 1,
                  },
                  {
                    id: 'newsletters',
                    kind: 'builtin',
                    name: 'Newsletters',
                    hidden: false,
                    supports_overrides: true,
                    unread_conversations: 0,
                    unread_messages: 0,
                  },
                  {
                    id: 'purchases',
                    kind: 'builtin',
                    name: 'Purchases',
                    hidden: true,
                    supports_overrides: true,
                    unread_conversations: 0,
                    unread_messages: 0,
                  },
                  {
                    id: 'mrl_finance',
                    kind: 'rule',
                    name: 'Finance',
                    hidden: false,
                    supports_overrides: true,
                    unread_conversations: 1,
                    unread_messages: 1,
                  },
                ],
              },
            };
          }
          if (route === '/api/v1/mail/follow-ups/counts') {
            return {
              response: new Response(null, { status: 200 }),
              data: { due_count: 1, waiting_count: 0 },
            };
          }
          if (route === '/api/v1/mail/snoozes/counts') {
            return {
              response: new Response(null, { status: 200 }),
              data: { conversation_count: 0, message_count: 0 },
            };
          }
          if (route === '/api/v1/mail/vips') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], resolved_emails: ['ceo@example.test'] },
            };
          }
          if (route === '/api/v1/mail/views/{id}/conversations') {
            const viewId = opts?.params?.path?.id ?? '';
            requestedViews.push(`grouped:${viewId}`);
            if (viewId === 'vip') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: vipItems, has_more: false, next_cursor: null },
              };
            }
            if (viewId === 'mrl_finance') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      id: 'thr_rule_1',
                      account_id: 'acc_1',
                      latest_message_id: 'msg_rule_1',
                      subject: 'Q4 Invoice',
                      snippet: 'Paid in full',
                      latest_at: '2026-12-23T08:00:00Z',
                      sort_at: '2026-12-23T08:00:00Z',
                      is_read: false,
                      is_flagged: false,
                      is_pinned: false,
                      has_attachments: false,
                      message_count: 1,
                      unread_count: 1,
                    },
                  ],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            return { response: new Response(null, { status: 404 }) };
          }
          if (route === '/api/v1/mail/views/{id}/messages') {
            const viewId = opts?.params?.path?.id ?? '';
            requestedViews.push(`flat:${viewId}`);
            if (viewId === 'vip') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      id: 'msg_flat_vip',
                      thread_id: 'thr_vip_summary',
                      account_id: 'acc_1',
                      folder_id: 'fld_inbox',
                      etag: 'e_flat',
                      uid: 11,
                      subject: 'Flat VIP memo',
                      snippet: 'Flat snippet',
                      received_at: '2026-12-23T09:00:00Z',
                      sort_at: '2026-12-23T09:00:00Z',
                      size_bytes: 512,
                      is_read: false,
                      is_flagged: false,
                      is_pinned: false,
                      is_answered: false,
                      is_draft: false,
                      has_attachments: false,
                      has_html: false,
                      views: ['vip'],
                    },
                  ],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], has_more: false, next_cursor: null },
            };
          }
          if (route === '/api/v1/mail/conversations') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'thr_from_additive_summary',
                    account_id: 'acc_1',
                    latest_message_id: 'msg_add_1',
                    subject: 'Flight confirmation',
                    snippet: 'Booked',
                    latest_at: '2026-12-23T07:00:00Z',
                    sort_at: '2026-12-23T07:00:00Z',
                    is_read: true,
                    is_flagged: false,
                    is_pinned: false,
                    has_attachments: false,
                    message_count: 1,
                    unread_count: 0,
                    views: ['invites'],
                  },
                  {
                    id: 'thr_from_detail',
                    account_id: 'acc_1',
                    latest_message_id: 'msg_detail_1',
                    subject: 'Order shipped',
                    snippet: 'Tracking #123',
                    latest_at: '2026-12-23T06:00:00Z',
                    sort_at: '2026-12-23T06:00:00Z',
                    is_read: true,
                    is_flagged: false,
                    is_pinned: false,
                    has_attachments: false,
                    message_count: 1,
                    unread_count: 0,
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (route === '/api/v1/mail/conversations/{id}') {
            const id = opts?.params?.path?.id ?? '';
            if (id === 'thr_from_detail') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  id: 'thr_from_detail',
                  account_id: 'acc_1',
                  subject: 'Order shipped',
                  views: ['purchases'],
                  messages: [
                    {
                      id: 'msg_detail_1',
                      thread_id: 'thr_from_detail',
                      account_id: 'acc_1',
                      folder_id: 'fld_inbox',
                      etag: 'e_det',
                      uid: 21,
                      subject: 'Order shipped',
                      snippet: 'Tracking #123',
                      received_at: '2026-12-23T06:00:00Z',
                      sort_at: '2026-12-23T06:00:00Z',
                      size_bytes: 512,
                      is_read: true,
                      is_flagged: false,
                      is_pinned: false,
                      is_answered: false,
                      is_draft: false,
                      has_attachments: false,
                      has_html: false,
                      copy_ids: ['msg_detail_1'],
                      is_sent: false,
                      views: ['purchases'],
                    },
                  ],
                },
              };
            }
            // Transient 503 on thr_from_additive_summary ensures detail_json stays null,
            // proving stores.mail.readListPage reads mail_cached_conversation_views from
            // additive summary.views alone without needing detail_json.
            return { response: new Response(null, { status: 503 }) };
          }
          if (route === '/api/v1/mail/messages/{id}') {
            const id = opts?.params?.path?.id ?? '';
            if (id === 'msg_detail_1') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  id: 'msg_detail_1',
                  thread_id: 'thr_from_detail',
                  account_id: 'acc_1',
                  folder_id: 'fld_inbox',
                  etag: 'e_det',
                  uid: 21,
                  subject: 'Order shipped',
                  snippet: 'Tracking #123',
                  text_body: 'Tracking #123',
                  received_at: '2026-12-23T06:00:00Z',
                  size_bytes: 512,
                  is_read: true,
                  is_flagged: false,
                  is_pinned: false,
                  is_answered: false,
                  is_draft: false,
                  has_attachments: false,
                  has_html: false,
                  views: ['purchases'],
                },
              };
            }
            return { response: new Response(null, { status: 503 }) };
          }
          return { response: new Response(null, { status: 404 }) };
        },
      ),
    } as unknown as OutpostApiClient;

    try {
      const stores = createTestStores(store, apiClient, {
        httpTransport: { instanceUrl: 'https://mail.outpost.test' },
      });
      const runMailPrefetch = createMailBackgroundPrefetchRunner({
        stores,
        queryClient,
      });

      // Daytime short budget prefetches page 1 of every visible built-in & rule view, skipping hidden ones.
      const shortRes = await runMailPrefetch({
        budget: 'short',
        nowMs: Date.parse('2026-12-23T10:00:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(shortRes.stoppedOnDiskFull).toBe(false);
      expect(requestedViews).toEqual(['grouped:vip', 'grouped:mrl_finance']);

      // Indexed stores.mail.readListPage serves VIP, rule view, and additive summary views even without detail_json or folders!
      const vipPage = await stores.mail.readListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: true,
      });
      expect(vipPage.items.map((i) => i.id)).toEqual(['thr_vip_summary', 'thr_vip_stale']);

      const rulePage = await stores.mail.readListPage({
        selection: { kind: 'mail_view', id: 'mrl_finance' },
        grouping: true,
      });
      expect(rulePage.items.map((i) => i.id)).toEqual(['thr_rule_1']);

      const additivePage = await stores.mail.readListPage({
        selection: { kind: 'mail_view', id: 'invites' },
        grouping: true,
      });
      expect(additivePage.items.map((i) => i.id)).toEqual(['thr_from_additive_summary']);
      expect(
        (await stores.mail.readCachedConversation('thr_from_additive_summary'))?.detail,
      ).toBeNull();

      // Detail hydration also populates both mail_cached_conversation_views and mail_cached_message_views!
      const detailViewPage = await stores.mail.readListPage({
        selection: { kind: 'mail_view', id: 'purchases' },
        grouping: true,
      });
      expect(detailViewPage.items.map((i) => i.id)).toEqual(['thr_from_detail']);
      const detailFlatViewPage = await stores.mail.readListPage({
        selection: { kind: 'mail_view', id: 'purchases' },
        grouping: false,
      });
      expect(detailFlatViewPage.items.map((i) => i.id)).toEqual(['msg_detail_1']);

      // Subsequent full run reconciles removed view memberships cleanly.
      vipItems = [vipItems[0]!];
      requestedViews.length = 0;
      const fullRes = await runMailPrefetch({
        budget: 'full',
        nowMs: Date.parse('2026-12-23T10:05:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(fullRes.stoppedOnDiskFull).toBe(false);
      expect(requestedViews).toEqual(['grouped:vip', 'grouped:mrl_finance']);

      const vipAfterReconcile = await stores.mail.readListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: true,
      });
      expect(vipAfterReconcile.items.map((i) => i.id)).toEqual(['thr_vip_summary']);

      // Flat mode prefetches /views/{id}/messages into mail_cached_message_views.
      queryClient.setQueryData(['me', 'preferences'], {
        mail_conversation_grouping: false,
        mail_hidden_views: ['newsletters'],
      });
      requestedViews.length = 0;
      await runMailPrefetch({
        budget: 'short',
        nowMs: Date.parse('2026-12-23T10:10:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(requestedViews).toEqual(['flat:vip', 'flat:mrl_finance']);

      const flatVipPage = await stores.mail.readListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: false,
      });
      expect(flatVipPage.items.map((i) => i.id)).toEqual(['msg_flat_vip']);

      // Targeted quiet inactive-tab delta refresh skips the full Mail View fan-out loop (Finding 5).
      queryClient.setQueryData(['me', 'preferences'], {
        mail_conversation_grouping: true,
        mail_hidden_views: ['newsletters'],
      });
      requestedViews.length = 0;
      const targetedRes = await runMailPrefetch({
        budget: 'short',
        nowMs: Date.parse('2026-12-23T10:15:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(targetedRes.mailViewsPrefetched).toBe(2);
      expect(requestedViews).toEqual(['grouped:vip', 'grouped:mrl_finance']);

      requestedViews.length = 0;
      const targetedDeltaRes = await runMailBackgroundPrefetch({
        stores,
        queryClient,
        budget: 'short',
        targetThreadIds: ['thr_from_detail'],
        now: () => Date.parse('2026-12-23T10:16:00Z'),
        diskFullGuard: createDiskFullGuard(),
      });
      expect(targetedDeltaRes.mailViewsPrefetched).toBe(0);
      expect(requestedViews).toEqual([]);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('preserves cached Mail View links on older servers without mail_view_summaries and clears them when capability is present (#1402)', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'mail-views-legacy-server.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const legacyApi = {
        GET: jest.fn(async (route: string) => {
          if (route === '/api/v1/mail/conversations/{id}') {
            // Older server omits `views` on detail payload.
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id: 'thr_legacy_1',
                account_id: 'acc_1',
                subject: 'Legacy VIP',
                messages: [],
              },
            };
          }
          if (route === '/api/v1/mail/views/{id}/conversations') {
            // Page 1 has only pinned items + has_more: true -> must NOT wipe deep page-2 links.
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'thr_legacy_1',
                    account_id: 'acc_1',
                    latest_message_id: 'msg_1',
                    subject: 'Legacy VIP',
                    snippet: '',
                    latest_at: '2026-12-23T09:00:00Z',
                    sort_at: '2026-12-23T09:00:00Z',
                    is_read: true,
                    is_flagged: false,
                    is_pinned: true,
                    has_attachments: false,
                    message_count: 1,
                    unread_count: 0,
                  },
                ],
                has_more: true,
                next_cursor: 'cur_2',
              },
            };
          }
          return { response: new Response(null, { status: 404 }) };
        }),
      } as unknown as OutpostApiClient;

      const stores = createTestStores(store, legacyApi);
      await stores.mail.upsertConversations([
        {
          threadId: 'thr_legacy_1',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          latestAt: '2026-12-23T09:00:00Z',
          viewIds: ['vip'],
          summary: { id: 'thr_legacy_1', subject: 'Legacy VIP' },
        },
        {
          threadId: 'thr_page2_deep',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          latestAt: '2026-12-10T09:00:00Z',
          viewIds: ['vip'],
          summary: { id: 'thr_page2_deep', subject: 'Deep VIP' },
        },
      ]);

      // Without mail_view_summaries, fetching a thread without `views` keeps its cached VIP link.
      await stores.mail.fetchConversation({
        threadId: 'thr_legacy_1',
        capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
      });
      expect(
        (await stores.mail.listCachedConversations({ viewId: 'vip' })).map((c) => c.threadId),
      ).toEqual(['thr_legacy_1', 'thr_page2_deep']);

      // All-pinned page 1 with has_more: true keeps deep page-2 view links intact.
      await stores.mail.fetchListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: true,
      });
      expect(
        (await stores.mail.listCachedConversations({ viewId: 'vip' })).map((c) => c.threadId),
      ).toEqual(['thr_legacy_1', 'thr_page2_deep']);

      // With mail_view_summaries advertised, omitted `views` authoritatively clears the link.
      await stores.mail.fetchConversation({
        threadId: 'thr_legacy_1',
        capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
      });
      expect(
        (await stores.mail.listCachedConversations({ viewId: 'vip' })).map((c) => c.threadId),
      ).toEqual(['thr_page2_deep']);
    } finally {
      await store.close();
    }
  });

  it('requests inline_cid=true during mail background prefetch when mail_html_inline_cid is advertised and caches server-inlined safe HTML with zero cid: fetches (#1403)', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'mail-inline-cid-prefetch.db'),
      driver: createNodeSqliteDriver(),
    });
    const pngBase64 = 'iVBORw0KGgoAAAAN';
    const seenFetchUrls: string[] = [];

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/mail/accounts') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'acc_1',
                  email: 'alex@example.com',
                  include_in_all_inboxes: true,
                  local_copy_window: '90d',
                  state: 'connected',
                },
              ],
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'fld_inbox',
                  account_id: 'acc_1',
                  display_name: 'Inbox',
                  role: 'inbox',
                  selectable: true,
                  unread_count: 1,
                  total_count: 1,
                },
              ],
            },
          };
        }
        if (route === '/api/v1/mail/views') {
          return { response: new Response(null, { status: 200 }), data: { items: [] } };
        }
        if (route === '/api/v1/mail/conversations') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'thr_cid_1',
                  account_id: 'acc_1',
                  latest_message_id: 'msg_cid_1',
                  subject: 'Inline CID Mail',
                  snippet: 'Logo attached',
                  latest_at: '2026-12-23T10:00:00Z',
                  sort_at: '2026-12-23T10:00:00Z',
                  is_read: false,
                  is_flagged: false,
                  is_pinned: false,
                  has_attachments: false,
                  message_count: 1,
                  unread_count: 1,
                },
              ],
              has_more: false,
            },
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'thr_cid_1',
              account_id: 'acc_1',
              subject: 'Inline CID Mail',
              drafts: [],
              messages: [
                {
                  id: 'msg_cid_1',
                  thread_id: 'thr_cid_1',
                  account_id: 'acc_1',
                  folder_id: 'fld_inbox',
                  subject: 'Inline CID Mail',
                  snippet: 'Logo attached',
                  received_at: '2026-12-23T10:00:00Z',
                  sort_at: '2026-12-23T10:00:00Z',
                  has_html: true,
                },
              ],
            },
          };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'msg_cid_1',
              thread_id: 'thr_cid_1',
              account_id: 'acc_1',
              folder_id: 'fld_inbox',
              subject: 'Inline CID Mail',
              received_at: '2026-12-23T10:00:00Z',
              has_html: true,
              body_fetched: true,
            },
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenFetchUrls.push(url);
      if (url === 'https://mail.outpost.test/api/v1/mail/messages/msg_cid_1/html?inline_cid=true') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: async () => ({
            id: 'msg_cid_1',
            html: `<!DOCTYPE html><html><head></head><body><img src="data:image/png;base64,${pngBase64}"/></body></html>`,
            content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
            remote_content_blocked: false,
            blocked_remote_count: 0,
            inline_images: [],
            remote_images_loaded: false,
            remote_image_count: 0,
            sender_address: 'sender@example.com',
            sender_always_loads: false,
          }),
        } as unknown as Response;
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as unknown as typeof fetch;

    try {
      const stores = createTestStores(store, apiClient, {
        getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_HTML_INLINE_CID],
        httpTransport: {
          instanceUrl: 'https://mail.outpost.test',
          getAccessToken: async () => 'tok-1',
          fetchImpl,
          protocolRevision: 1,
        },
      });
      const result = await runMailBackgroundPrefetch({
        stores,
        capabilities: [MOBILE_CAPABILITIES.MAIL_HTML_INLINE_CID],
        budget: 'short',
        now: () => Date.parse('2026-12-24T12:00:00Z'),
      });

      expect(result.safeHtmlCached).toBe(1);
      expect(seenFetchUrls).toEqual([
        'https://mail.outpost.test/api/v1/mail/messages/msg_cid_1/html?inline_cid=true',
      ]);
      const cachedSafeHtml = (await stores.mail.readSafeHtml('msg_cid_1')) as {
        html?: string;
        inlineImagesEmbedded?: number;
      } | null;
      expect(cachedSafeHtml?.html).toContain(`src="data:image/png;base64,${pngBase64}"`);
      expect(cachedSafeHtml?.inlineImagesEmbedded).toBe(1);
    } finally {
      await store.close();
    }
  });
});
