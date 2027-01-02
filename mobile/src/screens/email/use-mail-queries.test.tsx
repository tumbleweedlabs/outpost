import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getQuerySeq, type OutpostApiClient } from '@outpost/api-client';
import {
  QueryClient,
  QueryClientProvider,
  hashKey,
  onlineManager,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react-native';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import { WorkspaceRuntimeProvider, createStaticWorkspaceRuntime } from '@/core';
import { DEFAULT_APP_PREFERENCES, type SessionTeardownCallback } from '@/core/runtime/app-stores';
import { createDeferred, createTestMobileAppStores } from '@/core/runtime/test-harness';
import {
  MAIL_QUERY_KEYS,
  serializeMailSelection,
  type CachedSafeMailHtmlDocument,
  type EmailListItem,
  type MailAccountResource,
  type MailConversation,
  type MailDraftsViewPage,
  type MailFolderResource,
  type MailFollowUpCounts,
  type MailFollowUpListResponse,
  type MailListPageResult,
  type MailMessageDetail,
  type MailOutboxResource,
  type MailScheduledPage,
  type MailSelection,
  type MailSnoozeCounts,
  type MailVIPListResponse,
  type MailViewResource,
} from '@/mail/domain';
import { prepareMailHtmlDocument, type PreparedMailHtml } from '@/mail/html-pipeline';
import { createDiskFullGuard, openCacheDatabase, type CacheStore } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import {
  MailRequestError,
  createMobileAppStores,
  type FetchMailListPageResult,
  type FetchMailMessageHtmlResult,
  type MailMetadataFetchResult,
  type MailReadThroughStore,
} from '@/stores';

import {
  useMailAccountsQuery,
  useMailConversationQuery,
  useMailDraftsViewQuery,
  useMailFoldersQuery,
  useMailFollowUpCountsQuery,
  useMailFollowUpsQuery,
  useMailListInfiniteQuery,
  useMailMessageDetailQuery,
  useMailMessageHtmlQuery,
  useMailOutboxQuery,
  useMailScheduledQuery,
  useMailSnoozeCountsQuery,
  useMailViewsQuery,
  useMailVipsQuery,
  type UseMailConversationQueryOptions,
  type UseMailListInfiniteQueryOptions,
  type UseMailMessageDetailQueryOptions,
  type UseMailMessageHtmlQueryOptions,
  type UseMailMessageHtmlQueryResult,
} from './use-mail-queries';

const EMPTY_CACHE_WRITE = {
  status: 'scheduled' as const,
  committed: false,
  writtenCount: 0,
  skippedFencedCount: 0,
  skippedStaleCount: 0,
};

function metadataOk<T>(data: T, latestSeq: string | null = null): MailMetadataFetchResult<T> {
  return {
    data,
    latestSeq,
    fromCache: false,
    cacheWrite: EMPTY_CACHE_WRITE,
  };
}

function listOk(
  page: MailListPageResult,
  latestSeq: string | null = null,
): FetchMailListPageResult {
  return {
    page,
    latestSeq,
    fromCache: false,
    cacheWrite: EMPTY_CACHE_WRITE,
  };
}

function newQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Infinity,
      },
    },
  });
}

function makeAccount(
  id: string,
  overrides: Partial<MailAccountResource> = {},
): MailAccountResource {
  return {
    id,
    name: `Account ${id}`,
    email: `${id}@example.com`,
    protocol: 'imap',
    status: 'connected',
    include_in_all_inboxes: true,
    ...overrides,
  } as MailAccountResource;
}

function makeFolder(
  id: string,
  accountId: string,
  role: string,
  overrides: Partial<MailFolderResource> = {},
): MailFolderResource {
  return {
    id,
    account_id: accountId,
    name: role ? role[0]!.toUpperCase() + role.slice(1) : id,
    display_name: role ? role[0]!.toUpperCase() + role.slice(1) : id,
    role,
    selectable: true,
    unread_count: 0,
    total_count: 1,
    ...overrides,
  } as MailFolderResource;
}

function makeListItem(id: string, overrides: Partial<EmailListItem> = {}): EmailListItem {
  return {
    id,
    mode: 'grouped',
    threadId: id,
    accountId: 'mac_1',
    folderId: 'mfl_inbox_1',
    latestMessageId: `msg_${id}`,
    messageIds: [`msg_${id}`],
    subject: `Subject ${id}`,
    snippet: `Snippet ${id}`,
    from: { name: 'Sender', address: 'sender@example.com' },
    participants: [{ name: 'Sender', address: 'sender@example.com' }],
    receivedAt: '2026-12-20T10:00:00Z',
    sortAt: '2026-12-20T10:00:00Z',
    messageCount: 1,
    unreadCount: 1,
    hasDraft: false,
    draftId: null,
    draftSnippet: null,
    draftUpdatedAt: null,
    draftCount: 0,
    snoozedUntil: null,
    canMoveToInbox: false,
    isRead: false,
    isFlagged: false,
    isPinned: false,
    hasAttachments: false,
    ...overrides,
  };
}

function makeConversation(id: string, overrides: Partial<MailConversation> = {}): MailConversation {
  return {
    id,
    account_id: 'mac_1',
    subject: `Conversation ${id}`,
    drafts: [],
    messages: [
      {
        id: `msg_${id}`,
        thread_id: id,
        account_id: 'mac_1',
        folder_id: 'mfl_inbox_1',
        etag: '"e1"',
        uid: 1,
        subject: `Conversation ${id}`,
        snippet: 'Hello',
        from: { name: 'Alice', address: 'alice@example.com' },
        to: [{ name: 'Bob', address: 'bob@example.com' }],
        received_at: '2026-12-20T10:00:00Z',
        sort_at: '2026-12-20T10:00:00Z',
        size_bytes: 120,
        is_read: false,
        is_flagged: false,
        is_pinned: false,
        is_answered: false,
        is_draft: false,
        is_sent: false,
        has_attachments: false,
        has_html: true,
        copy_ids: [`msg_${id}`],
      },
    ],
    ...overrides,
  } as MailConversation;
}

function makeMessageDetail(
  id: string,
  overrides: Partial<MailMessageDetail> = {},
): MailMessageDetail {
  return {
    id,
    thread_id: `thr_${id}`,
    account_id: 'mac_1',
    folder_id: 'mfl_inbox_1',
    etag: '"m1"',
    uid: 10,
    subject: `Message ${id}`,
    snippet: 'Body preview',
    body_text: 'Plain body',
    from: { name: 'Alice', address: 'alice@example.com' },
    to: [{ name: 'Bob', address: 'bob@example.com' }],
    cc: [],
    bcc: [],
    reply_to: [],
    received_at: '2026-12-20T10:00:00Z',
    sort_at: '2026-12-20T10:00:00Z',
    size_bytes: 256,
    is_read: false,
    is_flagged: false,
    is_pinned: false,
    is_answered: false,
    is_draft: false,
    is_sent: false,
    has_attachments: false,
    has_html: true,
    copy_ids: [id],
    ...overrides,
  } as MailMessageDetail;
}

function makePreparedHtml(
  messageId: string,
  options: { readonly loadRemote?: boolean; readonly bodyText?: string } = {},
): PreparedMailHtml {
  const loadRemote = Boolean(options.loadRemote);
  return prepareMailHtmlDocument(
    {
      id: messageId,
      html: `<html><head></head><body><p>${options.bodyText ?? (loadRemote ? 'Remote HTML' : 'Blocked Safe HTML')}</p></body></html>`,
      content_security_policy: loadRemote
        ? "default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'"
        : "default-src 'none'; img-src data:; style-src 'unsafe-inline'",
      remote_content_blocked: !loadRemote,
      blocked_remote_count: loadRemote ? 0 : 2,
      inline_images: [],
      remote_images_loaded: loadRemote,
      remote_image_count: loadRemote ? 2 : 0,
      sender_address: 'alice@example.com',
      sender_always_loads: false,
    },
    { instanceUrl: 'https://mail.outpost.test' },
  );
}

function makeSafeCachedHtml(messageId: string, bodyText: string): CachedSafeMailHtmlDocument {
  return makePreparedHtml(messageId, {
    loadRemote: false,
    bodyText,
  }) as unknown as CachedSafeMailHtmlDocument;
}

function createRealMailStores(cacheStore: CacheStore, apiClient: OutpostApiClient) {
  const teardowns = new Set<SessionTeardownCallback>();
  const stores = createMobileAppStores({
    scope: { instanceUrl: 'https://mail.outpost.test', familyId: 'fam_mail', userId: 'usr_mail' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
    httpTransport: {
      instanceUrl: 'https://mail.outpost.test',
      getAccessToken: () => 'tok_mail',
      fetchImpl: globalThis.fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard: (opts) => createDiskFullGuard(opts),
    getPreferences: async () => DEFAULT_APP_PREFERENCES,
    registerSessionTeardown: (fn) => {
      teardowns.add(fn);
      return () => {
        teardowns.delete(fn);
      };
    },
  });
  return {
    stores,
    teardown: async () => {
      for (const fn of teardowns) {
        await Promise.resolve(fn());
      }
      teardowns.clear();
    },
  };
}

describe('use-mail-queries thin Email React Query hooks (#1792)', () => {
  let tempDir: string;

  beforeEach(async () => {
    onlineManager.setOnline(true);
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-hooks-'));
  });

  afterEach(async () => {
    onlineManager.setOnline(true);
    jest.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('seeds all 10 metadata queries from activeWorkspace.stores.mail via useSeedQueryFromCache, reconciles quietly, records query seq, and enforces hasData + enabled', async () => {
    const qc = newQueryClient();
    const cachedAccount = makeAccount('mac_cached');
    const liveAccount = makeAccount('mac_live');
    const cachedFolder = makeFolder('mfl_cached', 'mac_cached', 'inbox');
    const liveFolder = makeFolder('mfl_live', 'mac_live', 'inbox');
    const cachedView = { id: 'mv_cached', name: 'Newsletters' } as MailViewResource;
    const liveView = { id: 'mv_live', name: 'Receipts' } as MailViewResource;
    const cachedFollowUpCounts: MailFollowUpCounts = { due_count: 1, waiting_count: 2 };
    const liveFollowUpCounts: MailFollowUpCounts = { due_count: 3, waiting_count: 4 };
    const cachedSnoozeCounts: MailSnoozeCounts = { conversation_count: 2, message_count: 3 };
    const liveSnoozeCounts: MailSnoozeCounts = { conversation_count: 5, message_count: 6 };
    const cachedDrafts: MailDraftsViewPage = {
      items: [],
      has_more: false,
      next_cursor: null,
      total_count: 1,
    };
    const liveDrafts: MailDraftsViewPage = {
      items: [],
      has_more: false,
      next_cursor: null,
      total_count: 2,
    };
    const cachedScheduled: MailScheduledPage = {
      items: [],
      has_more: false,
      next_cursor: null,
      total_count: 1,
    };
    const liveScheduled: MailScheduledPage = {
      items: [],
      has_more: false,
      next_cursor: null,
      total_count: 3,
    };
    const cachedOutbox = [{ id: 'out_cached' } as unknown as MailOutboxResource];
    const liveOutbox = [{ id: 'out_live' } as unknown as MailOutboxResource];
    const cachedVips: MailVIPListResponse = {
      items: [],
      resolved_emails: ['vip-cached@example.com'],
    };
    const liveVips: MailVIPListResponse = {
      items: [],
      resolved_emails: ['vip-live@example.com'],
    };
    const cachedFollowUps: MailFollowUpListResponse = {
      due: [],
      waiting: [],
      due_count: 1,
      waiting_count: 0,
    };
    const liveFollowUps: MailFollowUpListResponse = {
      due: [],
      waiting: [],
      due_count: 2,
      waiting_count: 1,
    };

    const accountsDef = createDeferred<MailMetadataFetchResult<readonly MailAccountResource[]>>();
    const foldersDef = createDeferred<MailMetadataFetchResult<readonly MailFolderResource[]>>();
    const viewsDef = createDeferred<MailMetadataFetchResult<readonly MailViewResource[]>>();
    const followUpCountsDef = createDeferred<MailMetadataFetchResult<MailFollowUpCounts>>();
    const snoozeCountsDef = createDeferred<MailMetadataFetchResult<MailSnoozeCounts>>();
    const draftsDef = createDeferred<MailMetadataFetchResult<MailDraftsViewPage>>();
    const scheduledDef = createDeferred<MailMetadataFetchResult<MailScheduledPage>>();
    const outboxDef = createDeferred<MailMetadataFetchResult<readonly MailOutboxResource[]>>();
    const vipsDef = createDeferred<MailMetadataFetchResult<MailVIPListResponse>>();
    const followUpsDef = createDeferred<MailMetadataFetchResult<MailFollowUpListResponse>>();

    const mailStore: MailReadThroughStore = createTestMobileAppStores({
      mail: {
        readAccounts: jest.fn(async () => [cachedAccount]),
        readFolders: jest.fn(async () => [cachedFolder]),
        readViews: jest.fn(async () => [cachedView]),
        readFollowUpCounts: jest.fn(async () => cachedFollowUpCounts),
        readSnoozeCounts: jest.fn(async () => cachedSnoozeCounts),
        readDraftsView: jest.fn(async () => cachedDrafts),
        readScheduled: jest.fn(async () => cachedScheduled),
        readOutbox: jest.fn(async () => []), // Empty array MUST be skipped by hasData!
        readVips: jest.fn(async () => cachedVips),
        readFollowUps: jest.fn(async () => cachedFollowUps),
        fetchAccounts: jest.fn(() => accountsDef.promise),
        fetchFolders: jest.fn(() => foldersDef.promise),
        fetchViews: jest.fn(() => viewsDef.promise),
        fetchFollowUpCounts: jest.fn(() => followUpCountsDef.promise),
        fetchSnoozeCounts: jest.fn(() => snoozeCountsDef.promise),
        fetchDraftsView: jest.fn(() => draftsDef.promise),
        fetchScheduled: jest.fn(() => scheduledDef.promise),
        fetchOutbox: jest.fn(() => outboxDef.promise),
        fetchVips: jest.fn(() => vipsDef.promise),
        fetchFollowUps: jest.fn(() => followUpsDef.promise),
      },
    }).mail;

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    const runtime = createStaticWorkspaceRuntime({
      queryClient: qc,
      signedInSession: { apiClient },
      activeWorkspace: { stores: createTestMobileAppStores({ mail: mailStore }) },
    });

    interface ProbeSnapshot {
      accounts: UseQueryResult<readonly MailAccountResource[], Error>;
      folders: UseQueryResult<readonly MailFolderResource[], Error>;
      views: UseQueryResult<readonly MailViewResource[], Error>;
      followUpCounts: UseQueryResult<MailFollowUpCounts, Error>;
      snoozeCounts: UseQueryResult<MailSnoozeCounts, Error>;
      draftsView: UseQueryResult<MailDraftsViewPage, Error>;
      scheduled: UseQueryResult<MailScheduledPage, Error>;
      outbox: UseQueryResult<readonly MailOutboxResource[], Error>;
      vips: UseQueryResult<MailVIPListResponse, Error>;
      followUps: UseQueryResult<MailFollowUpListResponse, Error>;
    }
    let snap!: ProbeSnapshot;

    function Probe({ followUpsEnabled }: { readonly followUpsEnabled: boolean }) {
      snap = {
        accounts: useMailAccountsQuery(),
        folders: useMailFoldersQuery(),
        views: useMailViewsQuery(),
        followUpCounts: useMailFollowUpCountsQuery(),
        snoozeCounts: useMailSnoozeCountsQuery(),
        draftsView: useMailDraftsViewQuery(),
        scheduled: useMailScheduledQuery(),
        outbox: useMailOutboxQuery(),
        vips: useMailVipsQuery(),
        followUps: useMailFollowUpsQuery({ enabled: followUpsEnabled }),
      };
      return null;
    }

    const view = await render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={qc}>
          <Probe followUpsEnabled={false} />
        </QueryClientProvider>
      </WorkspaceRuntimeProvider>,
    );

    try {
      await waitFor(() => {
        expect(snap.accounts.data).toEqual([cachedAccount]);
        expect(snap.folders.data).toEqual([cachedFolder]);
        expect(snap.views.data).toEqual([cachedView]);
        expect(snap.followUpCounts.data).toEqual(cachedFollowUpCounts);
        expect(snap.snoozeCounts.data).toEqual(cachedSnoozeCounts);
        expect(snap.draftsView.data).toEqual(cachedDrafts);
        expect(snap.scheduled.data).toEqual(cachedScheduled);
        expect(snap.vips.data).toEqual(cachedVips);
      });

      // Seeded entries carry updatedAt === 0 so live fetches still reconcile quietly.
      expect(snap.accounts.dataUpdatedAt).toBe(0);
      // Outbox returned [] -> hasData skipped seeding while live fetch is still pending.
      expect(qc.getQueryData(MAIL_QUERY_KEYS.outbox)).toBeUndefined();
      // Follow-ups was disabled -> zero readFollowUps / fetchFollowUps calls.
      expect(mailStore.readFollowUps).not.toHaveBeenCalled();
      expect(mailStore.fetchFollowUps).not.toHaveBeenCalled();
      expect(mailStore.fetchAccounts).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundCacheWrite: true }),
      );

      // Enable followUps and verify frame-1 seed + live fetch.
      await view.rerender(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <QueryClientProvider client={qc}>
            <Probe followUpsEnabled />
          </QueryClientProvider>
        </WorkspaceRuntimeProvider>,
      );

      await waitFor(() => {
        expect(snap.followUps.data).toEqual(cachedFollowUps);
        expect(mailStore.fetchFollowUps).toHaveBeenCalledTimes(1);
      });

      // Resolve all 10 live fetches with X-Outpost-Latest-Seq values.
      await act(async () => {
        accountsDef.resolve(metadataOk([liveAccount], '101'));
        foldersDef.resolve(metadataOk([liveFolder], '102'));
        viewsDef.resolve(metadataOk([liveView], '103'));
        followUpCountsDef.resolve(metadataOk(liveFollowUpCounts, '104'));
        snoozeCountsDef.resolve(metadataOk(liveSnoozeCounts, '105'));
        draftsDef.resolve(metadataOk(liveDrafts, '106'));
        scheduledDef.resolve(metadataOk(liveScheduled, '107'));
        outboxDef.resolve(metadataOk(liveOutbox, '108'));
        vipsDef.resolve(metadataOk(liveVips, '109'));
        followUpsDef.resolve(metadataOk(liveFollowUps, '110'));
      });

      await waitFor(() => {
        expect(snap.accounts.data).toEqual([liveAccount]);
        expect(snap.folders.data).toEqual([liveFolder]);
        expect(snap.views.data).toEqual([liveView]);
        expect(snap.followUpCounts.data).toEqual(liveFollowUpCounts);
        expect(snap.snoozeCounts.data).toEqual(liveSnoozeCounts);
        expect(snap.draftsView.data).toEqual(liveDrafts);
        expect(snap.scheduled.data).toEqual(liveScheduled);
        expect(snap.outbox.data).toEqual(liveOutbox);
        expect(snap.vips.data).toEqual(liveVips);
        expect(snap.followUps.data).toEqual(liveFollowUps);
      });

      expect(snap.accounts.dataUpdatedAt).toBeGreaterThan(0);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.accounts))).toBe(101n);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.folders))).toBe(102n);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.views))).toBe(103n);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.followUpCounts))).toBe(104n);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.snoozeCounts))).toBe(105n);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.draftsView))).toBe(106n);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.scheduled))).toBe(107n);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.outbox))).toBe(108n);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.vips))).toBe(109n);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.followUps))).toBe(110n);

      // Verify non-empty cached Outbox seeds QueryClient immediately while live fetch is pending.
      const outboxQc = newQueryClient();
      const outboxPendingDef =
        createDeferred<MailMetadataFetchResult<readonly MailOutboxResource[]>>();
      const outboxStore = createTestMobileAppStores({
        mail: {
          readOutbox: jest.fn(async () => cachedOutbox),
          fetchOutbox: jest.fn(() => outboxPendingDef.promise),
        },
      }).mail;
      let outboxOnly!: UseQueryResult<readonly MailOutboxResource[], Error>;
      function OutboxProbe() {
        outboxOnly = useMailOutboxQuery({ apiClient, mailStore: outboxStore });
        return null;
      }
      const outboxView = await render(
        <QueryClientProvider client={outboxQc}>
          <OutboxProbe />
        </QueryClientProvider>,
      );
      try {
        await waitFor(() => {
          expect(outboxOnly.data).toEqual(cachedOutbox);
          expect(outboxOnly.dataUpdatedAt).toBe(0);
        });
      } finally {
        await outboxView.unmount();
        outboxQc.clear();
      }
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('re-triggers useSeedQueryFromCache via seedVersion when mailStore transitions null -> ready while live requests stay pending', async () => {
    const qc = newQueryClient();
    const accountsDef = createDeferred<{
      readonly response: Response;
      readonly data: { readonly items: MailAccountResource[] };
    }>();
    const apiClient = {
      GET: jest.fn(() => accountsDef.promise),
    } as unknown as OutpostApiClient;

    const cachedAccount = makeAccount('mac_hydrated_seed');
    const mailStore = createTestMobileAppStores({
      mail: {
        readAccounts: jest.fn(async () => [cachedAccount]),
        fetchAccounts: jest.fn(async () => metadataOk([makeAccount('mac_live')])),
      },
    }).mail;

    let latest!: UseQueryResult<readonly MailAccountResource[], Error>;
    function Probe({ store }: { readonly store: MailReadThroughStore | null }) {
      latest = useMailAccountsQuery({ apiClient, mailStore: store });
      return null;
    }

    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe store={null} />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => expect(apiClient.GET).toHaveBeenCalledTimes(1));
      expect(latest.data).toBeUndefined();

      // Transition mailStore from null -> ready while live fetch is still pending.
      await view.rerender(
        <QueryClientProvider client={qc}>
          <Probe store={mailStore} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(latest.data).toEqual([cachedAccount]);
        expect(latest.dataUpdatedAt).toBe(0);
      });
      expect(mailStore.readAccounts).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('honors onlineManager.isOnline() across metadata, list, conversation, detail, and HTML hooks without network calls, then refetches on reconnect', async () => {
    const qc = newQueryClient();
    const cachedAccount = makeAccount('mac_off');
    const liveAccount = makeAccount('mac_reconnected');
    const cachedConv = makeConversation('thr_off');
    const cachedMsg = makeMessageDetail('msg_off');
    const cachedHtml = makePreparedHtml('msg_off', { loadRemote: false, bodyText: 'Offline Safe' });
    const cachedSafeHtml = cachedHtml as unknown as CachedSafeMailHtmlDocument;

    const mailStore = createTestMobileAppStores({
      mail: {
        readAccounts: jest.fn(async () => [cachedAccount]),
        fetchAccounts: jest.fn(async () => metadataOk([liveAccount], '201')),
        readConversation: jest.fn(async () => cachedConv),
        fetchConversation: jest.fn(async () => ({
          conversation: cachedConv,
          latestSeq: '202',
          fromCache: false,
          notFound: false,
          cacheWrite: EMPTY_CACHE_WRITE,
        })),
        readMessageDetail: jest.fn(async () => cachedMsg),
        fetchMessageDetail: jest.fn(async () => ({
          message: cachedMsg,
          latestSeq: '203',
          fromCache: false,
          notFound: false,
          cacheWrite: EMPTY_CACHE_WRITE,
        })),
        readSafeHtml: jest.fn(async () => cachedSafeHtml),
        fetchMessageHtml: jest.fn(async () => ({
          html: cachedHtml,
          latestSeq: '204',
          fromCache: false,
          notFound: false,
          hasUnresolvedInlineImages: false,
          cacheWrite: EMPTY_CACHE_WRITE,
        })),
      },
    }).mail;

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    onlineManager.setOnline(false);

    let accountsRes!: UseQueryResult<readonly MailAccountResource[], Error>;
    let convRes!: UseQueryResult<MailConversation | null, Error>;
    let msgRes!: UseQueryResult<MailMessageDetail | null, Error>;
    let htmlRes!: UseMailMessageHtmlQueryResult;

    function Probe() {
      // Notice `isOffline` is NOT set — offline detection comes purely from `onlineManager.isOnline() === false`.
      accountsRes = useMailAccountsQuery({ apiClient, mailStore });
      convRes = useMailConversationQuery({ apiClient, mailStore, threadId: 'thr_off' });
      msgRes = useMailMessageDetailQuery({ apiClient, mailStore, messageId: 'msg_off' });
      htmlRes = useMailMessageHtmlQuery({
        apiClient,
        mailStore,
        messageId: 'msg_off',
        hasHtml: true,
        loadRemote: true,
      });
      return null;
    }

    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(accountsRes.data).toEqual([cachedAccount]);
        expect(convRes.data?.id).toBe('thr_off');
        expect(msgRes.data?.id).toBe('msg_off');
        expect(htmlRes.preparedHtml?.html).toContain('Offline Safe');
      });

      // Zero live network fetches while onlineManager is offline.
      expect(mailStore.fetchAccounts).not.toHaveBeenCalled();
      expect(mailStore.fetchConversation).not.toHaveBeenCalled();
      expect(mailStore.fetchMessageDetail).not.toHaveBeenCalled();
      expect(mailStore.fetchMessageHtml).not.toHaveBeenCalled();
      expect(htmlRes.effectiveLoadRemote).toBe(false);

      // Reconnecting via onlineManager triggers refetchOnReconnect: 'always'.
      await act(async () => {
        onlineManager.setOnline(true);
      });

      await waitFor(() => {
        expect(accountsRes.data).toEqual([liveAccount]);
        expect(mailStore.fetchAccounts).toHaveBeenCalledTimes(1);
        expect(mailStore.fetchConversation).toHaveBeenCalledTimes(1);
        expect(mailStore.fetchMessageDetail).toHaveBeenCalledTimes(1);
      });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('falls back cleanly to online-only reads when ActiveWorkspace is null (signed_in_hydrating / storage_error) across metadata, list, conversation, detail, and HTML hooks', async () => {
    const qc = newQueryClient();
    const conv404NotFound = jest.fn();
    const msg404NotFound = jest.fn();
    const observedConvQueries: unknown[] = [];

    const apiClient = {
      GET: jest.fn(
        async (route: string, init?: { params?: { path?: { id?: string }; query?: unknown } }) => {
          const headers = { 'X-Outpost-Latest-Seq': '505' };
          if (route === '/api/v1/mail/accounts') {
            return {
              response: new Response(null, { status: 200, headers }),
              data: { items: [makeAccount('mac_null_ws')] },
            };
          }
          if (route === '/api/v1/mail/conversations') {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '510' },
              }),
              data: {
                items: [
                  {
                    id: 'thr_null_ws',
                    account_id: 'mac_null_ws',
                    subject: 'Null Workspace Thread',
                    snippet: 'Online fallback works',
                    latest_message_id: 'msg_null_ws',
                    latest_at: '2026-12-20T12:00:00Z',
                    sort_at: '2026-12-20T12:00:00Z',
                    message_count: 1,
                    is_read: false,
                    is_flagged: false,
                    is_pinned: false,
                    has_attachments: false,
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (route === '/api/v1/mail/conversations/{id}') {
            observedConvQueries.push(init?.params?.query);
            if (init?.params?.path?.id === 'thr_missing') {
              return { response: new Response(null, { status: 404 }), data: undefined };
            }
            return {
              response: new Response(null, { status: 200, headers }),
              data: makeConversation('thr_trash_null_ws'),
            };
          }
          if (route === '/api/v1/mail/messages/{id}') {
            if (init?.params?.path?.id === 'msg_missing') {
              return { response: new Response(null, { status: 404 }), data: undefined };
            }
            return {
              response: new Response(null, { status: 200, headers }),
              data: makeMessageDetail('msg_null_ws'),
            };
          }
          if (route === '/api/v1/mail/messages/{id}/html') {
            if (init?.params?.path?.id === 'msg_html_404') {
              return { response: new Response(null, { status: 404 }), data: undefined };
            }
            return {
              response: new Response(null, { status: 200, headers }),
              data: {
                id: 'msg_null_ws',
                html: '<p>Online Null Workspace HTML</p>',
                content_security_policy:
                  "default-src 'none'; img-src data:; style-src 'unsafe-inline'",
                remote_content_blocked: true,
                blocked_remote_count: 0,
                inline_images: [],
                remote_images_loaded: false,
                remote_image_count: 0,
                sender_address: 'alice@example.com',
                sender_always_loads: false,
              },
            };
          }
          return { response: new Response(null, { status: 404 }), data: undefined };
        },
      ),
    } as unknown as OutpostApiClient;

    // ActiveWorkspace is intentionally null (signed_in_hydrating).
    const runtime = createStaticWorkspaceRuntime({
      queryClient: qc,
      signedInSession: { apiClient },
      activeWorkspace: null,
    });

    let accountsRes!: UseQueryResult<readonly MailAccountResource[], Error>;
    let listRes!: UseInfiniteQueryResult<InfiniteData<MailListPageResult>, Error>;
    let convRes!: UseQueryResult<MailConversation | null, Error>;
    let conv404Res!: UseQueryResult<MailConversation | null, Error>;
    let msg404Res!: UseQueryResult<MailMessageDetail | null, Error>;
    let htmlOkRes!: UseMailMessageHtmlQueryResult;
    let html404Res!: UseMailMessageHtmlQueryResult;

    const selection: MailSelection = { kind: 'unified', id: 'all_inboxes' };

    function Probe() {
      accountsRes = useMailAccountsQuery();
      listRes = useMailListInfiniteQuery({
        selection,
        grouping: true,
      });
      convRes = useMailConversationQuery({
        threadId: 'thr_trash_null_ws',
        includeTrash: true,
      });
      conv404Res = useMailConversationQuery({
        threadId: 'thr_missing',
        onNotFound: conv404NotFound,
      });
      msg404Res = useMailMessageDetailQuery({
        messageId: 'msg_missing',
        onNotFound: msg404NotFound,
      });
      htmlOkRes = useMailMessageHtmlQuery({
        messageId: 'msg_null_ws',
        hasHtml: true,
        loadRemote: false,
      });
      html404Res = useMailMessageHtmlQuery({
        messageId: 'msg_html_404',
        hasHtml: true,
        loadRemote: false,
      });
      return null;
    }

    const view = await render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={qc}>
          <Probe />
        </QueryClientProvider>
      </WorkspaceRuntimeProvider>,
    );

    try {
      await waitFor(() => {
        expect(accountsRes.data?.map((a) => a.id)).toEqual(['mac_null_ws']);
        expect(listRes.data?.pages[0]?.items.map((i) => i.id)).toEqual(['thr_null_ws']);
        expect(convRes.data?.id).toBe('thr_trash_null_ws');
        expect(conv404Res.isSuccess).toBe(true);
        expect(msg404Res.isSuccess).toBe(true);
        expect(htmlOkRes.preparedHtml?.html).toContain('Online Null Workspace HTML');
        expect(html404Res.blockedHtmlQuery.isSuccess).toBe(true);
      });

      expect(observedConvQueries).toContainEqual({ include_trash: true });
      expect(conv404Res.data).toBeNull();
      expect(conv404NotFound).toHaveBeenCalledTimes(1);
      expect(msg404Res.data).toBeNull();
      expect(msg404NotFound).toHaveBeenCalledTimes(1);
      expect(html404Res.blockedHtmlQuery.data).toBeNull();
      expect(html404Res.blockedHtmlQuery.isError).toBe(false);
      expect(
        getQuerySeq(
          qc,
          hashKey(MAIL_QUERY_KEYS.list(serializeMailSelection(selection), true, 'default')),
        ),
      ).toBe(510n);
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('passes includeTrash and onNotFound for Trash and Spam conversation & message reads via stores.mail', async () => {
    const qc = newQueryClient();
    const convNotFound = jest.fn();
    const msgNotFound = jest.fn();

    const apiClient = {
      GET: jest.fn(
        async (
          route: string,
          init?: { params?: { path?: { id?: string }; query?: { include_trash?: boolean } } },
        ) => {
          if (route === '/api/v1/mail/conversations/{id}') {
            if (init?.params?.path?.id === 'thr_trash_live' && init?.params?.query?.include_trash) {
              return {
                response: new Response(null, {
                  status: 200,
                  headers: { 'X-Outpost-Latest-Seq': '301' },
                }),
                data: makeConversation('thr_trash_live'),
              };
            }
            return { response: new Response(null, { status: 404 }), data: undefined };
          }
          if (route === '/api/v1/mail/messages/{id}') {
            if (init?.params?.path?.id === 'msg_spam_live') {
              return {
                response: new Response(null, {
                  status: 200,
                  headers: { 'X-Outpost-Latest-Seq': '302' },
                }),
                data: makeMessageDetail('msg_spam_live'),
              };
            }
            return { response: new Response(null, { status: 404 }), data: undefined };
          }
          return { response: new Response(null, { status: 404 }), data: undefined };
        },
      ),
    } as unknown as OutpostApiClient;

    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'trash-spam.db'),
      driver: createNodeSqliteDriver(),
    });
    const { stores, teardown } = createRealMailStores(cacheStore, apiClient);

    let trashConv!: UseQueryResult<MailConversation | null, Error>;
    let deletedConv!: UseQueryResult<MailConversation | null, Error>;
    let spamMsg!: UseQueryResult<MailMessageDetail | null, Error>;
    let deletedMsg!: UseQueryResult<MailMessageDetail | null, Error>;

    function Probe(props: {
      readonly convOpts: UseMailConversationQueryOptions;
      readonly deletedConvOpts: UseMailConversationQueryOptions;
      readonly msgOpts: UseMailMessageDetailQueryOptions;
      readonly deletedMsgOpts: UseMailMessageDetailQueryOptions;
    }) {
      trashConv = useMailConversationQuery(props.convOpts);
      deletedConv = useMailConversationQuery(props.deletedConvOpts);
      spamMsg = useMailMessageDetailQuery(props.msgOpts);
      deletedMsg = useMailMessageDetailQuery(props.deletedMsgOpts);
      return null;
    }

    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe
          convOpts={{
            apiClient,
            mailStore: stores.mail,
            threadId: 'thr_trash_live',
            includeTrash: true,
          }}
          deletedConvOpts={{
            apiClient,
            mailStore: stores.mail,
            threadId: 'thr_deleted_404',
            includeTrash: true,
            onNotFound: convNotFound,
          }}
          msgOpts={{
            apiClient,
            mailStore: stores.mail,
            messageId: 'msg_spam_live',
            includeTrash: true,
            staleTime: 30_000,
          }}
          deletedMsgOpts={{
            apiClient,
            mailStore: stores.mail,
            messageId: 'msg_deleted_404',
            includeTrash: true,
            onNotFound: msgNotFound,
          }}
        />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(trashConv.data?.id).toBe('thr_trash_live');
        expect(deletedConv.isSuccess).toBe(true);
        expect(spamMsg.data?.id).toBe('msg_spam_live');
        expect(deletedMsg.isSuccess).toBe(true);
      });

      expect(deletedConv.data).toBeNull();
      expect(convNotFound).toHaveBeenCalledTimes(1);
      expect(deletedMsg.data).toBeNull();
      expect(msgNotFound).toHaveBeenCalledTimes(1);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.conversation('thr_trash_live')))).toBe(301n);
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.message('msg_spam_live')))).toBe(302n);
    } finally {
      await view.unmount();
      qc.clear();
      await teardown();
      await cacheStore.close();
    }
  });

  it('gates unified-view SQLite reads on loaded accounts/folders and re-reads offline once folders finish loading', async () => {
    const qc = newQueryClient();
    const networkSpy = jest.fn(async () => {
      throw new Error('Must not call network while offline');
    });
    const apiClient = { GET: networkSpy } as unknown as OutpostApiClient;

    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'unified-offline.db'),
      driver: createNodeSqliteDriver(),
    });
    const { stores, teardown } = createRealMailStores(cacheStore, apiClient);

    const includedAccount = makeAccount('mac_1', { include_in_all_inboxes: true });
    const excludedAccount = makeAccount('mac_2', { include_in_all_inboxes: false });
    const inbox1 = makeFolder('mfl_inbox_1', 'mac_1', 'inbox');
    const inbox2 = makeFolder('mfl_inbox_2', 'mac_2', 'inbox');
    const trash1 = makeFolder('mfl_trash_1', 'mac_1', 'trash');

    await stores.mail.upsertConversations([
      {
        threadId: 'thr_included',
        accountId: 'mac_1',
        primaryFolderId: 'mfl_inbox_1',
        folderIds: ['mfl_inbox_1'],
        subject: 'Included Inbox Thread',
        latestAt: '2026-12-20T12:00:00Z',
        latestAtMs: Date.parse('2026-12-20T12:00:00Z'),
        isRead: false,
        isFlagged: false,
      },
      {
        threadId: 'thr_excluded_account',
        accountId: 'mac_2',
        primaryFolderId: 'mfl_inbox_2',
        folderIds: ['mfl_inbox_2'],
        subject: 'Excluded Account Thread',
        latestAt: '2026-12-20T11:00:00Z',
        latestAtMs: Date.parse('2026-12-20T11:00:00Z'),
        isRead: false,
        isFlagged: false,
      },
      {
        threadId: 'thr_in_trash',
        accountId: 'mac_1',
        primaryFolderId: 'mfl_trash_1',
        folderIds: ['mfl_trash_1'],
        subject: 'Trashed Thread',
        latestAt: '2026-12-20T13:00:00Z',
        latestAtMs: Date.parse('2026-12-20T13:00:00Z'),
        isRead: true,
        isFlagged: false,
      },
    ]);

    onlineManager.setOnline(false);

    let listRes!: UseInfiniteQueryResult<InfiniteData<MailListPageResult>, Error>;
    function Probe(props: UseMailListInfiniteQueryOptions) {
      listRes = useMailListInfiniteQuery(props);
      return null;
    }

    const selection: MailSelection = { kind: 'unified', id: 'all_inboxes' };

    // 1. Mount offline before folders load: unified view MUST return empty until folders load.
    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe
          apiClient={apiClient}
          mailStore={stores.mail}
          selection={selection}
          grouping
          accounts={[]}
          folders={[]}
        />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(listRes.isSuccess).toBe(true);
        expect(listRes.data?.pages[0]?.items).toEqual([]);
      });
      expect(networkSpy).not.toHaveBeenCalled();

      // 2. Folders & accounts finish loading offline -> automatic offline re-read runs and resolves inbox filter!
      await view.rerender(
        <QueryClientProvider client={qc}>
          <Probe
            apiClient={apiClient}
            mailStore={stores.mail}
            selection={selection}
            grouping
            accounts={[includedAccount, excludedAccount]}
            folders={[inbox1, inbox2, trash1]}
          />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(listRes.data?.pages[0]?.items.map((i) => i.id)).toEqual(['thr_included']);
      });
      expect(networkSpy).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
      qc.clear();
      await teardown();
      await cacheStore.close();
    }
  });

  it('derives offline pagination offsets from loadedItemCount, never sends cache: cursors online, keeps current list on empty offline read, and records minimum query seq across pages', async () => {
    const qc = newQueryClient();
    const item1 = makeListItem('thr_1');
    const item2 = makeListItem('thr_2');
    const item3 = makeListItem('thr_3');
    const readListPageCalls: unknown[] = [];

    let returnEmptyOffline = false;
    const mailStore = createTestMobileAppStores({
      mail: {
        readListPage: jest.fn(async (opts) => {
          readListPageCalls.push(opts);
          if (returnEmptyOffline) {
            return { items: [], nextCursor: null, hasMore: false, totalCount: 0 };
          }
          if (opts.cursor === 'cache:2' || opts.loadedItemCount === 2) {
            return { items: [item3], nextCursor: null, hasMore: false, totalCount: 1 };
          }
          return { items: [], nextCursor: null, hasMore: false, totalCount: 0 };
        }),
        fetchListPage: jest.fn(async (opts) => {
          if (!opts.cursor) {
            return listOk(
              { items: [item1, item2], nextCursor: 'srv_cursor_2', hasMore: true, totalCount: 2 },
              '400',
            );
          }
          return listOk(
            { items: [item3], nextCursor: 'cache:3', hasMore: true, totalCount: 1 },
            '450',
          );
        }),
      },
    }).mail;

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    const selection: MailSelection = { kind: 'folder', id: 'mfl_inbox_1' };
    const listKey = MAIL_QUERY_KEYS.list(serializeMailSelection(selection), true, 'default');

    let listRes!: UseInfiniteQueryResult<InfiniteData<MailListPageResult>, Error>;
    let draftsListRes!: UseInfiniteQueryResult<InfiniteData<MailListPageResult>, Error>;

    function Probe({ isOffline }: { readonly isOffline: boolean }) {
      listRes = useMailListInfiniteQuery({
        apiClient,
        mailStore,
        isOffline,
        selection,
        grouping: true,
      });
      // Non-standard selection ('drafts') stays disabled.
      draftsListRes = useMailListInfiniteQuery({
        apiClient,
        mailStore,
        isOffline,
        selection: { kind: 'unified', id: 'drafts' },
        grouping: true,
      });
      return null;
    }

    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe isOffline={false} />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(listRes.data?.pages[0]?.items.map((i) => i.id)).toEqual(['thr_1', 'thr_2']);
      });
      expect(draftsListRes.fetchStatus).toBe('idle');
      expect(getQuerySeq(qc, hashKey(listKey))).toBe(400n);

      // Transition offline after loading live page 1 (which had live `srv_cursor_2`):
      // getNextPageParam MUST synthesize `cache:2` from loaded items, and fetchNextPage
      // MUST pass `cursor: 'cache:2'` and `loadedItemCount: 2` to `stores.mail.readListPage`.
      await view.rerender(
        <QueryClientProvider client={qc}>
          <Probe isOffline />
        </QueryClientProvider>,
      );

      await act(async () => {
        await listRes.fetchNextPage();
      });

      await waitFor(() => {
        expect(listRes.data?.pages).toHaveLength(2);
        expect(listRes.data?.pages[1]?.items.map((i) => i.id)).toEqual(['thr_3']);
      });
      expect(readListPageCalls).toContainEqual(
        expect.objectContaining({
          cursor: 'cache:2',
          loadedItemCount: 2,
        }),
      );

      // Refetching page 1 offline when readListPage returns empty MUST preserve current page 1 items.
      returnEmptyOffline = true;
      await act(async () => {
        await listRes.refetch();
      });

      expect(listRes.data?.pages[0]?.items.map((i) => i.id)).toEqual(['thr_1', 'thr_2']);

      // Verify online `getNextPageParam` never forwards a `cache:` cursor to the live server
      // and `recordQuerySeq` keeps the minimum watermark across pages (400 < 450 -> stays 400).
      const qc2 = newQueryClient();
      let listRes2!: UseInfiniteQueryResult<InfiniteData<MailListPageResult>, Error>;
      function OnlineProbe() {
        listRes2 = useMailListInfiniteQuery({
          apiClient,
          mailStore,
          isOffline: false,
          selection,
          grouping: true,
        });
        return null;
      }
      const view2 = await render(
        <QueryClientProvider client={qc2}>
          <OnlineProbe />
        </QueryClientProvider>,
      );
      try {
        await waitFor(() => {
          expect(listRes2.data?.pages[0]?.items.map((i) => i.id)).toEqual(['thr_1', 'thr_2']);
          expect(listRes2.hasNextPage).toBe(true);
        });
        await act(async () => {
          await listRes2.fetchNextPage();
        });
        await waitFor(() => {
          expect(listRes2.data?.pages).toHaveLength(2);
        });
        // Page 2 returned nextCursor: 'cache:3' while online -> hasNextPage MUST be false!
        expect(listRes2.hasNextPage).toBe(false);
        // Page 1 seq (400) < Page 2 seq (450) -> minimum watermark remains 400n.
        expect(getQuerySeq(qc2, hashKey(listKey))).toBe(400n);
      } finally {
        await view2.unmount();
        qc2.clear();
      }
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('enforces dual safe-HTML contract: blockedHtmlQuery stays disabled when remote images are allowed while seeded readSafeHtml serves as frame-1 fallback until remoteHtmlQuery resolves', async () => {
    const qc = newQueryClient();
    const cachedSafeHtml = makeSafeCachedHtml('msg_html_1', 'Seeded Safe Frame 1');
    const liveRemoteHtml = makePreparedHtml('msg_html_1', {
      loadRemote: true,
      bodyText: 'Live Remote Upgraded',
    });
    const remoteDef = createDeferred<FetchMailMessageHtmlResult>();

    const fetchMessageHtml = jest.fn(async (opts: { readonly loadRemote?: boolean }) => {
      if (opts.loadRemote) {
        return remoteDef.promise;
      }
      throw new Error('blockedHtmlQuery must stay disabled when remote images are allowed');
    });

    const mailStore = createTestMobileAppStores({
      mail: {
        readSafeHtml: jest.fn(async () => cachedSafeHtml),
        fetchMessageHtml,
      },
    }).mail;

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    let htmlRes!: UseMailMessageHtmlQueryResult;

    function Probe(props: UseMailMessageHtmlQueryOptions) {
      htmlRes = useMailMessageHtmlQuery(props);
      return null;
    }

    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe
          apiClient={apiClient}
          mailStore={mailStore}
          messageId="msg_html_1"
          hasHtml
          mayHaveHtml
          loadRemote
          workspaceId="usr_1"
        />
      </QueryClientProvider>,
    );

    try {
      // Frame 1: blockedHtmlQuery stays disabled (never calls fetchMessageHtml with loadRemote: false),
      // yet its seeded readSafeHtml data paints immediately via preparedHtml while remoteHtmlQuery is pending!
      await waitFor(() => {
        expect(htmlRes.preparedHtml?.html).toContain('Seeded Safe Frame 1');
        expect(htmlRes.blockedHtmlQuery.data?.html).toContain('Seeded Safe Frame 1');
        expect(fetchMessageHtml).toHaveBeenCalledTimes(1);
      });

      expect(htmlRes.effectiveLoadRemote).toBe(true);
      expect(htmlRes.blockedHtmlQuery.fetchStatus).toBe('idle');
      expect(htmlRes.remoteHtmlQuery.fetchStatus).toBe('fetching');
      expect(fetchMessageHtml).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: 'msg_html_1',
          loadRemote: true,
          persist: false,
        }),
      );
      expect(fetchMessageHtml).not.toHaveBeenCalledWith(
        expect.objectContaining({ loadRemote: false }),
      );

      // Resolve remoteHtmlQuery -> preparedHtml upgrades smoothly to remote HTML.
      await act(async () => {
        remoteDef.resolve({
          html: liveRemoteHtml,
          latestSeq: '601',
          fromCache: false,
          notFound: false,
          hasUnresolvedInlineImages: false,
          cacheWrite: EMPTY_CACHE_WRITE,
        });
      });

      await waitFor(() => {
        expect(htmlRes.preparedHtml?.html).toContain('Live Remote Upgraded');
        expect(htmlRes.remoteHtmlQuery.data?.html).toContain('Live Remote Upgraded');
      });
      expect(getQuerySeq(qc, hashKey(MAIL_QUERY_KEYS.messageHtml('msg_html_1', true)))).toBe(601n);
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('returns null on HTML 404 while throwing on non-404 HTML errors so the seeded cached body remains visible', async () => {
    const qc = newQueryClient();
    const cachedSafeHtml = makeSafeCachedHtml('msg_html_500', 'Cached Body Survives 500');

    const mailStore = createTestMobileAppStores({
      mail: {
        readSafeHtml: jest.fn(async (id: string) =>
          id === 'msg_html_500' ? cachedSafeHtml : null,
        ),
        fetchMessageHtml: jest.fn(async (opts: { readonly messageId: string }) => {
          if (opts.messageId === 'msg_html_404') {
            return {
              html: null,
              latestSeq: '701',
              fromCache: false,
              notFound: true,
              hasUnresolvedInlineImages: false,
              cacheWrite: EMPTY_CACHE_WRITE,
            };
          }
          throw new MailRequestError(500, 'Internal Server Error');
        }),
      },
    }).mail;

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    let res404!: UseMailMessageHtmlQueryResult;
    let res500!: UseMailMessageHtmlQueryResult;

    function Probe() {
      res404 = useMailMessageHtmlQuery({
        apiClient,
        mailStore,
        messageId: 'msg_html_404',
        hasHtml: true,
        loadRemote: false,
      });
      res500 = useMailMessageHtmlQuery({
        apiClient,
        mailStore,
        messageId: 'msg_html_500',
        hasHtml: true,
        loadRemote: false,
      });
      return null;
    }

    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(res404.blockedHtmlQuery.isSuccess).toBe(true);
        expect(res500.blockedHtmlQuery.isError).toBe(true);
      });

      // 404 resolves cleanly to null (not an error).
      expect(res404.blockedHtmlQuery.data).toBeNull();
      expect(res404.blockedHtmlQuery.isError).toBe(false);
      expect(res404.preparedHtml).toBeNull();

      // 500 throws (isError: true), keeping the seeded cached safe HTML visible on screen!
      expect(res500.blockedHtmlQuery.error).toBeInstanceOf(MailRequestError);
      expect(res500.blockedHtmlQuery.data?.html).toContain('Cached Body Survives 500');
      expect(res500.preparedHtml?.html).toContain('Cached Body Survives 500');
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('seeds cached safe HTML while mayHaveHtml is true before hasHtml confirms, and keeps cached body visible when remoteHtmlQuery throws non-404 while returning null on remote 404', async () => {
    const qc = newQueryClient();
    const cachedSafeHtml = makeSafeCachedHtml('msg_remote_err', 'Safe Fallback On Remote Error');
    const fetchMessageHtml = jest.fn(
      async (opts: { readonly messageId: string; readonly loadRemote?: boolean }) => {
        if (opts.messageId === 'msg_remote_404' && opts.loadRemote) {
          return {
            html: null,
            latestSeq: '702',
            fromCache: false,
            notFound: true,
            hasUnresolvedInlineImages: false,
            cacheWrite: EMPTY_CACHE_WRITE,
          };
        }
        throw new MailRequestError(502, 'Bad Gateway');
      },
    );

    const mailStore = createTestMobileAppStores({
      mail: {
        readSafeHtml: jest.fn(async (id: string) =>
          id === 'msg_remote_err' ? cachedSafeHtml : null,
        ),
        fetchMessageHtml,
      },
    }).mail;

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    let preDetailRes!: UseMailMessageHtmlQueryResult;
    let remote404Res!: UseMailMessageHtmlQueryResult;
    let remoteErrRes!: UseMailMessageHtmlQueryResult;

    function Probe() {
      // Before detail loads: hasHtml=false, mayHaveHtml=true -> seeds from cache without live fetch.
      preDetailRes = useMailMessageHtmlQuery({
        apiClient,
        mailStore,
        messageId: 'msg_remote_err',
        hasHtml: false,
        mayHaveHtml: true,
        loadRemote: false,
      });
      remote404Res = useMailMessageHtmlQuery({
        apiClient,
        mailStore,
        messageId: 'msg_remote_404',
        hasHtml: true,
        loadRemote: true,
      });
      remoteErrRes = useMailMessageHtmlQuery({
        apiClient,
        mailStore,
        messageId: 'msg_remote_err',
        hasHtml: true,
        loadRemote: true,
      });
      return null;
    }

    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(preDetailRes.preparedHtml?.html).toContain('Safe Fallback On Remote Error');
        expect(remote404Res.remoteHtmlQuery.isSuccess).toBe(true);
        expect(remoteErrRes.remoteHtmlQuery.isError).toBe(true);
      });

      // Remote 404 resolves cleanly to null; remote 502 throws while keeping seeded safe HTML visible.
      expect(remote404Res.remoteHtmlQuery.data).toBeNull();
      expect(remote404Res.remoteHtmlQuery.isError).toBe(false);
      expect(remoteErrRes.remoteHtmlQuery.error).toBeInstanceOf(MailRequestError);
      expect(remoteErrRes.preparedHtml?.html).toContain('Safe Fallback On Remote Error');
      expect(fetchMessageHtml).not.toHaveBeenCalledWith(
        expect.objectContaining({ loadRemote: false }),
      );
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('seeds cached metadata on live fetch error when QueryClient has no entry yet and supports direct fetchImpl HTML fallback when ActiveWorkspace is null', async () => {
    const qc = newQueryClient();
    const cachedAccount = makeAccount('mac_err_fallback');
    const mailStore = createTestMobileAppStores({
      mail: {
        // Return null on first seed read (empty before error), then cached on catch fallback.
        readAccounts: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce([cachedAccount]),
        fetchAccounts: jest.fn(async () => {
          throw new Error('Transient transport error');
        }),
      },
    }).mail;

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    const directFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('msg_direct_404')) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 500 });
    }) as unknown as typeof fetch;

    let accountsRes!: UseQueryResult<readonly MailAccountResource[], Error>;
    let direct404Res!: UseMailMessageHtmlQueryResult;
    let direct500Res!: UseMailMessageHtmlQueryResult;

    function Probe() {
      accountsRes = useMailAccountsQuery({ apiClient, mailStore });
      direct404Res = useMailMessageHtmlQuery({
        apiClient: null,
        mailStore: null,
        messageId: 'msg_direct_404',
        hasHtml: true,
        instanceUrl: 'https://mail.outpost.test',
        getAccessToken: async () => 'tok_direct',
        fetchImpl: directFetch,
      });
      direct500Res = useMailMessageHtmlQuery({
        apiClient: null,
        mailStore: null,
        messageId: 'msg_direct_500',
        hasHtml: true,
        instanceUrl: 'https://mail.outpost.test',
        getAccessToken: async () => 'tok_direct',
        fetchImpl: directFetch,
      });
      return null;
    }

    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(accountsRes.isError).toBe(true);
        expect(direct404Res.blockedHtmlQuery.isSuccess).toBe(true);
        expect(direct500Res.blockedHtmlQuery.isError).toBe(true);
      });

      expect(accountsRes.data).toEqual([cachedAccount]);
      expect(accountsRes.dataUpdatedAt).toBe(0);
      expect(direct404Res.blockedHtmlQuery.data).toBeNull();
      expect(direct500Res.blockedHtmlQuery.error).toBeInstanceOf(MailRequestError);
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('refetches live when only isOffline flips true -> false, preserves multi-page lists on online fromCache fallback, throws on no-store metadata 5xx, keeps in-memory conversation/message/HTML on 5xx or offline cache miss, and skips seq recording on failed HTML', async () => {
    const qc = newQueryClient();
    const cachedAccount = makeAccount('mac_flip_cached');
    const liveAccount = makeAccount('mac_flip_live');
    const item1 = makeListItem('thr_p1_1');
    const item2 = makeListItem('thr_p1_2');
    const item3 = makeListItem('thr_p2_1');
    const liveConv = makeConversation('thr_keep_500');
    const liveMsg = makeMessageDetail('msg_keep_500');
    const liveHtml = makePreparedHtml('msg_keep_html', {
      loadRemote: false,
      bodyText: 'In-Memory Unpersisted HTML',
    });

    let listPage1FallbackFromCache = false;
    let conv500 = false;
    let msg500 = false;

    const mailStore = createTestMobileAppStores({
      mail: {
        readAccounts: jest.fn(async () => [cachedAccount]),
        fetchAccounts: jest.fn(async () => metadataOk([liveAccount], '801')),
        readListPage: jest.fn(async () => ({
          items: [item1],
          nextCursor: 'cache:1',
          hasMore: true,
          totalCount: 1,
        })),
        fetchListPage: jest.fn(async (opts) => {
          if (listPage1FallbackFromCache) {
            return {
              page: {
                items: [item1],
                nextCursor: 'cache:1',
                hasMore: true,
                totalCount: 1,
              },
              latestSeq: null,
              fromCache: true,
              cacheWrite: EMPTY_CACHE_WRITE,
            };
          }
          if (!opts.cursor) {
            return listOk(
              { items: [item1, item2], nextCursor: 'srv_p2', hasMore: true, totalCount: 2 },
              '802',
            );
          }
          return listOk(
            { items: [item3], nextCursor: 'srv_p3', hasMore: true, totalCount: 1 },
            '803',
          );
        }),
        readConversation: jest.fn(async () => null),
        fetchConversation: jest.fn(async () => {
          if (conv500) {
            return {
              conversation: null,
              latestSeq: null,
              fromCache: false,
              notFound: false,
              status: 500,
              cacheWrite: EMPTY_CACHE_WRITE,
            };
          }
          return {
            conversation: liveConv,
            latestSeq: '804',
            fromCache: false,
            notFound: false,
            status: 200,
            cacheWrite: EMPTY_CACHE_WRITE,
          };
        }),
        readMessageDetail: jest.fn(async () => null),
        fetchMessageDetail: jest.fn(async () => {
          if (msg500) {
            return {
              message: null,
              latestSeq: null,
              fromCache: false,
              notFound: false,
              status: 500,
              cacheWrite: EMPTY_CACHE_WRITE,
            };
          }
          return {
            message: liveMsg,
            latestSeq: '805',
            fromCache: false,
            notFound: false,
            status: 200,
            cacheWrite: EMPTY_CACHE_WRITE,
          };
        }),
        readSafeHtml: jest.fn(async () => null),
        fetchMessageHtml: jest.fn(async () => ({
          html: liveHtml,
          latestSeq: '806',
          fromCache: false,
          notFound: false,
          hasUnresolvedInlineImages: true,
          cacheWrite: EMPTY_CACHE_WRITE,
        })),
      },
    }).mail;

    const apiClient = { GET: jest.fn() } as unknown as OutpostApiClient;
    const selection: MailSelection = { kind: 'folder', id: 'mfl_inbox_1' };

    let accountsRes!: UseQueryResult<readonly MailAccountResource[], Error>;
    let listRes!: UseInfiniteQueryResult<InfiniteData<MailListPageResult>, Error>;
    let convRes!: UseQueryResult<MailConversation | null, Error>;
    let msgRes!: UseQueryResult<MailMessageDetail | null, Error>;
    let htmlRes!: UseMailMessageHtmlQueryResult;

    function Probe({ isOffline }: { readonly isOffline: boolean }) {
      accountsRes = useMailAccountsQuery({ apiClient, mailStore, isOffline });
      listRes = useMailListInfiniteQuery({
        apiClient,
        mailStore,
        isOffline,
        selection,
        grouping: true,
      });
      convRes = useMailConversationQuery({
        apiClient,
        mailStore,
        isOffline,
        threadId: 'thr_keep_500',
      });
      msgRes = useMailMessageDetailQuery({
        apiClient,
        mailStore,
        isOffline,
        messageId: 'msg_keep_500',
      });
      htmlRes = useMailMessageHtmlQuery({
        apiClient,
        mailStore,
        isOffline,
        messageId: 'msg_keep_html',
        hasHtml: true,
        loadRemote: false,
      });
      return null;
    }

    // 1. Start offline via `isOffline` prop ONLY (while `onlineManager.isOnline()` stays true).
    const view = await render(
      <QueryClientProvider client={qc}>
        <Probe isOffline />
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(accountsRes.data).toEqual([cachedAccount]);
        expect(listRes.data?.pages[0]?.items.map((i) => i.id)).toEqual(['thr_p1_1']);
      });
      expect(mailStore.fetchAccounts).not.toHaveBeenCalled();
      expect(mailStore.fetchListPage).not.toHaveBeenCalled();
      expect(mailStore.fetchConversation).not.toHaveBeenCalled();
      expect(mailStore.fetchMessageHtml).not.toHaveBeenCalled();

      // 2. Flip ONLY `isOffline` prop from true -> false: MUST hit live store fetches (not stale offline closure).
      await view.rerender(
        <QueryClientProvider client={qc}>
          <Probe isOffline={false} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(accountsRes.data).toEqual([liveAccount]);
        expect(listRes.data?.pages[0]?.items.map((i) => i.id)).toEqual(['thr_p1_1', 'thr_p1_2']);
        expect(convRes.data?.id).toBe('thr_keep_500');
        expect(msgRes.data?.id).toBe('msg_keep_500');
        expect(htmlRes.preparedHtml?.html).toContain('In-Memory Unpersisted HTML');
      });

      // 3. Load page 2, then simulate a transient server error returning `fromCache: true` on page 1 refresh:
      //    MUST throw so both loaded pages and `hasNextPage` survive intact (never shrinks to 1 page).
      await act(async () => {
        await listRes.fetchNextPage();
      });
      await waitFor(() => {
        expect(listRes.data?.pages).toHaveLength(2);
        expect(listRes.hasNextPage).toBe(true);
        expect(listRes.isError).toBe(false);
      });

      listPage1FallbackFromCache = true;
      await act(async () => {
        await listRes.refetch();
      });
      await waitFor(() => {
        expect(listRes.isError).toBe(true);
      });
      expect(listRes.data?.pages).toHaveLength(2);
      expect(listRes.hasNextPage).toBe(true);

      // 4. Server 500 with store cache miss on conversation & message MUST keep the open in-memory copy.
      conv500 = true;
      msg500 = true;
      await act(async () => {
        await Promise.all([convRes.refetch(), msgRes.refetch()]);
      });
      expect(convRes.data?.id).toBe('thr_keep_500');
      expect(msgRes.data?.id).toBe('msg_keep_500');

      // 5. Offline HTML refetch when safe_html wasn't persisted MUST keep the visible in-memory HTML body.
      await view.rerender(
        <QueryClientProvider client={qc}>
          <Probe isOffline />
        </QueryClientProvider>,
      );
      await act(async () => {
        await htmlRes.blockedHtmlQuery.refetch();
      });
      expect(htmlRes.preparedHtml?.html).toContain('In-Memory Unpersisted HTML');

      // 6. No-store metadata 500 throws instead of caching `[]`, so subsequent null -> ready store hydration still seeds,
      //    and no-store HTML 500 with X-Outpost-Latest-Seq does NOT record the sequence watermark.
      const startupQc = newQueryClient();
      const api500 = {
        GET: jest.fn(async () => ({
          response: new Response(null, { status: 500, headers: { 'X-Outpost-Latest-Seq': '999' } }),
          data: undefined,
        })),
      } as unknown as OutpostApiClient;
      let startupAccounts!: UseQueryResult<readonly MailAccountResource[], Error>;
      let startupHtml500!: UseMailMessageHtmlQueryResult;

      function StartupProbe({ store }: { readonly store: MailReadThroughStore | null }) {
        startupAccounts = useMailAccountsQuery({ apiClient: api500, mailStore: store });
        startupHtml500 = useMailMessageHtmlQuery({
          apiClient: api500,
          mailStore: null,
          messageId: 'msg_no_store_500',
          hasHtml: true,
        });
        return null;
      }

      const startupView = await render(
        <QueryClientProvider client={startupQc}>
          <StartupProbe store={null} />
        </QueryClientProvider>,
      );
      try {
        await waitFor(() => {
          expect(startupAccounts.isError).toBe(true);
          expect(startupHtml500.blockedHtmlQuery.isError).toBe(true);
        });
        expect(startupQc.getQueryData(MAIL_QUERY_KEYS.accounts)).toBeUndefined();
        expect(
          getQuerySeq(startupQc, hashKey(MAIL_QUERY_KEYS.messageHtml('msg_no_store_500', false))),
        ).toBeUndefined();

        const lateStore = createTestMobileAppStores({
          mail: {
            readAccounts: jest.fn(async () => [cachedAccount]),
            fetchAccounts: jest.fn(
              () =>
                createDeferred<MailMetadataFetchResult<readonly MailAccountResource[]>>().promise,
            ),
          },
        }).mail;

        await startupView.rerender(
          <QueryClientProvider client={startupQc}>
            <StartupProbe store={lateStore} />
          </QueryClientProvider>,
        );
        await waitFor(() => {
          expect(startupAccounts.data).toEqual([cachedAccount]);
        });
      } finally {
        await startupView.unmount();
        startupQc.clear();
      }
    } finally {
      await view.unmount();
      qc.clear();
    }
  });
});
