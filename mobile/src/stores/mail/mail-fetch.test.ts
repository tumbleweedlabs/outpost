/** @jest-environment node */
import { LATEST_SEQ_HEADER, createOutpostClient } from '@outpost/api-client';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '../../auth/capabilities';
import { MOBILE_PROTOCOL_HEADER } from '../../core/http';
import type { AuthenticatedHttpTransport } from '../../core/runtime/app-stores';
import {
  CACHE_MAIL_CURSOR_PREFIX,
  MAIL_CACHED_ACCOUNTS_KEY,
  MAIL_CACHED_DRAFTS_VIEW_KEY,
  MAIL_CACHED_FOLDERS_KEY,
  MAIL_CACHED_FOLLOW_UPS_KEY,
  MAIL_CACHED_FOLLOW_UP_COUNTS_KEY,
  MAIL_CACHED_OUTBOX_KEY,
  MAIL_CACHED_SCHEDULED_KEY,
  MAIL_CACHED_SNOOZE_COUNTS_KEY,
  MAIL_CACHED_VIEWS_KEY,
  MAIL_CACHED_VIPS_KEY,
  mailHtmlCacheKey,
  type CachedSafeMailHtmlDocument,
  type MailAccountResource,
  type MailConversation,
  type MailConversationMessage,
  type MailConversationSummary,
  type MailDraftsViewPage,
  type MailFolderResource,
  type MailFollowUpCounts,
  type MailFollowUpListResponse,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailOutboxResource,
  type MailScheduledPage,
  type MailSnoozeCounts,
  type MailVIPListResponse,
  type MailViewResource,
} from '../../mail/domain';
import { DEFAULT_BLOCKED_CSP, type MailMessageHtmlResource } from '../../mail/html-pipeline';
import { createDiskFullGuard } from '../../storage/disk-full';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import {
  MailRequestError,
  createMailFetchOperations,
  type MailFetchOperations,
} from './mail-fetch';
import { createMailReader, type MailReader } from './mail-reads';
import { createMailSearchIndexer, type MailSearchIndexer } from './mail-search-index';
import { MAIL_WRITE_LANE, createMailSqliteWriter, type MailSqliteWriter } from './mail-sqlite';
import { createMailWriteEpochTracker, type MailWriteEpochTracker } from './mail-write-epoch';

// Minimal valid 1x1 PNG raster bytes for magic-byte sniffing in inline `cid:` tests.
const TINY_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde,
]);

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

function makeSqliteFullError(): Error {
  return Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 });
}

function makeAccount(id: string, includeInAllInboxes = true): MailAccountResource {
  return {
    id,
    email: `${id}@example.test`,
    display_name: `Account ${id}`,
    provider: 'imap',
    include_in_all_inboxes: includeInAllInboxes,
  } as unknown as MailAccountResource;
}

function makeFolder(
  id: string,
  accountId: string,
  role: string,
  displayName = role,
): MailFolderResource {
  return {
    id,
    account_id: accountId,
    role,
    display_name: displayName,
    selectable: true,
    unread_count: 1,
    total_count: 5,
  } as unknown as MailFolderResource;
}

function makeView(id: string, name: string): MailViewResource {
  return {
    id,
    name,
    kind: 'built_in',
    unread_count: 2,
    total_count: 4,
  } as unknown as MailViewResource;
}

function makeConvSummary(
  id: string,
  accountId: string,
  latestAt: string,
  overrides?: Partial<MailConversationSummary>,
): MailConversationSummary {
  return {
    id,
    latest_message_id: `msg_${id}`,
    account_id: accountId,
    subject: `Subject ${id}`,
    snippet: `Snippet ${id}`,
    from: { name: 'Sender', address: 'sender@example.test' },
    participants: [{ name: 'Sender', address: 'sender@example.test' }],
    latest_at: latestAt,
    sort_at: latestAt,
    is_read: false,
    is_flagged: false,
    is_pinned: false,
    has_attachments: false,
    message_count: 1,
    unread_count: 1,
    ...overrides,
  } as unknown as MailConversationSummary;
}

function makeMessageSummary(
  id: string,
  threadId: string,
  accountId: string,
  folderId: string,
  receivedAt: string,
  overrides?: Partial<MailMessageSummary>,
): MailMessageSummary {
  return {
    id,
    thread_id: threadId,
    account_id: accountId,
    folder_id: folderId,
    subject: `Subject ${id}`,
    snippet: `Snippet ${id}`,
    from: { name: 'Sender', address: 'sender@example.test' },
    received_at: receivedAt,
    sort_at: receivedAt,
    is_read: false,
    is_flagged: false,
    is_pinned: false,
    has_attachments: false,
    ...overrides,
  } as unknown as MailMessageSummary;
}

function makeConvMessage(
  id: string,
  threadId: string,
  accountId: string,
  folderId: string,
  receivedAt: string,
  overrides?: Partial<MailConversationMessage>,
): MailConversationMessage {
  return {
    id,
    thread_id: threadId,
    account_id: accountId,
    folder_id: folderId,
    etag: `etag_${id}`,
    uid: 10,
    subject: `Subject ${id}`,
    snippet: `Snippet ${id}`,
    from: { name: 'Alice', address: 'alice@example.test' },
    to: [{ name: 'Bob', address: 'bob@example.test' }],
    received_at: receivedAt,
    sort_at: receivedAt,
    size_bytes: 512,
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
  } as unknown as MailConversationMessage;
}

function makeConversation(
  id: string,
  accountId: string,
  messages: readonly MailConversationMessage[],
  overrides?: Partial<MailConversation>,
): MailConversation {
  return {
    id,
    account_id: accountId,
    subject: `Thread ${id}`,
    drafts: [],
    messages: [...messages],
    ...overrides,
  } as unknown as MailConversation;
}

function makeMessageDetail(
  id: string,
  threadId: string,
  accountId: string,
  folderId: string,
  receivedAt: string,
  overrides?: Partial<MailMessageDetail>,
): MailMessageDetail {
  return {
    id,
    thread_id: threadId,
    account_id: accountId,
    folder_id: folderId,
    etag: `etag_${id}`,
    uid: 42,
    subject: `Detail ${id}`,
    snippet: `Detail snippet ${id}`,
    from: { name: 'Alice', address: 'alice@example.test' },
    to: [{ name: 'Bob', address: 'bob@example.test' }],
    received_at: receivedAt,
    size_bytes: 1024,
    is_read: true,
    is_flagged: false,
    is_pinned: false,
    is_answered: false,
    is_draft: false,
    is_sent: false,
    has_attachments: false,
    has_html: true,
    text_body: `Plain body for ${id}`,
    attachments: [],
    ...overrides,
  } as unknown as MailMessageDetail;
}

function makeSafeHtmlDoc(
  messageId: string,
  html = `<p>Safe body ${messageId}</p>`,
): CachedSafeMailHtmlDocument {
  return {
    messageId,
    html,
    remoteImagesLoaded: false,
    securityPolicy: { mode: 'blocked' },
  };
}

function makeRawHtmlResource(
  id: string,
  overrides?: Partial<MailMessageHtmlResource>,
): MailMessageHtmlResource {
  return {
    id,
    html: `<p>Sanitized HTML ${id}</p>`,
    content_security_policy: DEFAULT_BLOCKED_CSP,
    remote_content_blocked: true,
    blocked_remote_count: 1,
    inline_images: [],
    remote_images_loaded: false,
    remote_image_count: 1,
    sender_address: 'alice@example.test',
    sender_always_loads: false,
    ...overrides,
  };
}

interface RecordedRequest {
  readonly url: URL;
  readonly headers: Headers;
  readonly client: 'fg' | 'bg' | 'transport';
}

interface MailFetchHarness {
  readonly env: StoreCoreTestContext;
  readonly fetches: MailFetchOperations;
  readonly writer: MailSqliteWriter;
  readonly reader: MailReader;
  readonly searchIndexer: MailSearchIndexer;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly fgRequests: RecordedRequest[];
  readonly bgRequests: RecordedRequest[];
  readonly transportRequests: RecordedRequest[];
  readonly backgroundErrors: unknown[];
  setCapabilities(caps: CapabilitySource): void;
  setHandler(
    fn: (
      url: URL,
      init: RequestInit | undefined,
      client: 'fg' | 'bg' | 'transport',
      headers: Headers,
    ) => Promise<Response> | Response,
  ): void;
}

async function createMailFetchHarness(options?: {
  readonly userId?: string;
  readonly capabilities?: CapabilitySource;
  readonly disableHttpTransport?: boolean;
  readonly accessToken?: string | null;
  readonly onTransactionStart?: (txNumber: number) => void;
}): Promise<MailFetchHarness> {
  const fgRequests: RecordedRequest[] = [];
  const bgRequests: RecordedRequest[] = [];
  const transportRequests: RecordedRequest[] = [];
  const backgroundErrors: unknown[] = [];
  let capabilities: CapabilitySource = options?.capabilities;

  let handler: (
    url: URL,
    init: RequestInit | undefined,
    client: 'fg' | 'bg' | 'transport',
    headers: Headers,
  ) => Promise<Response> | Response = (url) => {
    throw new Error(`Unhandled test HTTP request: ${url.toString()}`);
  };

  const makeFetch = (client: 'fg' | 'bg' | 'transport'): typeof fetch => {
    return async (input, init) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      const headers = new Headers(
        typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined,
      );
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => {
          headers.set(key, value);
        });
      }
      const bucket =
        client === 'fg' ? fgRequests : client === 'bg' ? bgRequests : transportRequests;
      bucket.push({ url: parsed, headers, client });
      return handler(parsed, init, client, headers);
    };
  };

  const userId = options?.userId ?? 'usr_mail_fetch';
  const env = await createStoreCoreTestContext({
    scope: { userId },
    fetchImpl: makeFetch('fg'),
    onTransactionStart: options?.onTransactionStart,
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

  const writeEpoch = createMailWriteEpochTracker();
  const sqliteCtx = { core: env.core, userId, writeEpoch };
  const writer = createMailSqliteWriter(sqliteCtx);
  const reader = createMailReader(sqliteCtx);
  const searchIndexer = createMailSearchIndexer(sqliteCtx);

  const httpTransport: AuthenticatedHttpTransport | null = options?.disableHttpTransport
    ? null
    : {
        instanceUrl: env.scope.instanceUrl,
        getAccessToken: () =>
          options?.accessToken !== undefined ? options.accessToken : 'transport-bearer-token',
        fetchImpl: makeFetch('transport'),
        protocolRevision: 3,
      };

  const fetches = createMailFetchOperations({
    core: env.core,
    userId,
    writeEpoch,
    apiClient,
    backgroundApiClient,
    httpTransport,
    getCapabilities: () => capabilities,
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
  });

  return {
    env,
    fetches,
    writer,
    reader,
    searchIndexer,
    writeEpoch,
    fgRequests,
    bgRequests,
    transportRequests,
    backgroundErrors,
    setCapabilities: (caps) => {
      capabilities = caps;
    },
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('stores.mail Instance fetch-and-cache operations & ADR-0034 safe-HTML fetching (#1784)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(
    options?: Parameters<typeof createMailFetchHarness>[0],
  ): Promise<MailFetchHarness> {
    const h = await createMailFetchHarness(options);
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()!.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // 1. All 10 metadata fetchers
  // ---------------------------------------------------------------------------
  describe('10 metadata fetchers', () => {
    it('fetches, persists, returns latestSeq, and falls back offline/5xx across all 10 metadata endpoints', async () => {
      const h = await setup();

      const accountsData = [makeAccount('mac_1')];
      const foldersData = [makeFolder('mfl_in', 'mac_1', 'inbox', 'Inbox')];
      const viewsData = [makeView('vip', 'VIP')];
      const followUpCountsData: MailFollowUpCounts = { due_count: 2, waiting_count: 3 };
      const snoozeCountsData: MailSnoozeCounts = { conversation_count: 1, message_count: 4 };
      const vipsData: MailVIPListResponse = {
        items: [
          {
            id: 'vip_1',
            email_address: 'boss@example.test',
          } as MailVIPListResponse['items'][number],
        ],
        resolved_emails: ['boss@example.test'],
      };
      const followUpsData: MailFollowUpListResponse = {
        due: [],
        waiting: [],
        due_count: 2,
        waiting_count: 3,
      };
      const draftsViewData: MailDraftsViewPage = {
        items: [],
        has_more: false,
        next_cursor: null,
        total_count: 1,
      };
      const scheduledData: MailScheduledPage = {
        items: [],
        has_more: false,
        next_cursor: null,
        total_count: 2,
      };
      const outboxData = [{ id: 'out_1', status: 'queued' } as unknown as MailOutboxResource];

      let failWith503 = false;
      h.setHandler((url) => {
        if (failWith503) {
          return jsonResponse({ detail: 'Unavailable' }, { status: 503 });
        }
        switch (url.pathname) {
          case '/api/v1/mail/accounts':
            return jsonResponse(
              { items: accountsData },
              { headers: { [LATEST_SEQ_HEADER]: '101' } },
            );
          case '/api/v1/mail/folders':
            return jsonResponse(
              { items: foldersData },
              { headers: { [LATEST_SEQ_HEADER]: '102' } },
            );
          case '/api/v1/mail/views':
            return jsonResponse({ items: viewsData }, { headers: { [LATEST_SEQ_HEADER]: '103' } });
          case '/api/v1/mail/follow-ups/counts':
            return jsonResponse(followUpCountsData, { headers: { [LATEST_SEQ_HEADER]: '104' } });
          case '/api/v1/mail/snoozes/counts':
            return jsonResponse(snoozeCountsData, { headers: { [LATEST_SEQ_HEADER]: '105' } });
          case '/api/v1/mail/vips':
            return jsonResponse(vipsData, { headers: { [LATEST_SEQ_HEADER]: '106' } });
          case '/api/v1/mail/follow-ups':
            return jsonResponse(followUpsData, { headers: { [LATEST_SEQ_HEADER]: '107' } });
          case '/api/v1/mail/drafts/view':
            return jsonResponse(draftsViewData, { headers: { [LATEST_SEQ_HEADER]: '108' } });
          case '/api/v1/mail/scheduled':
            return jsonResponse(scheduledData, { headers: { [LATEST_SEQ_HEADER]: '109' } });
          case '/api/v1/mail/outbox':
            return jsonResponse({ items: outboxData }, { headers: { [LATEST_SEQ_HEADER]: '110' } });
          default:
            return jsonResponse({ detail: 'Not Found' }, { status: 404 });
        }
      });

      const rAccounts = await h.fetches.fetchAccounts();
      const rFolders = await h.fetches.fetchFolders();
      const rViews = await h.fetches.fetchViews();
      const rFuCounts = await h.fetches.fetchFollowUpCounts();
      const rSnzCounts = await h.fetches.fetchSnoozeCounts();
      const rVips = await h.fetches.fetchVips();
      const rFollowUps = await h.fetches.fetchFollowUps();
      const rDrafts = await h.fetches.fetchDraftsView();
      const rScheduled = await h.fetches.fetchScheduled();
      const rOutbox = await h.fetches.fetchOutbox({ client: 'background' });

      expect(rAccounts).toMatchObject({ data: accountsData, latestSeq: '101', fromCache: false });
      expect(rFolders).toMatchObject({ data: foldersData, latestSeq: '102', fromCache: false });
      expect(rViews).toMatchObject({ data: viewsData, latestSeq: '103', fromCache: false });
      expect(rFuCounts).toMatchObject({
        data: followUpCountsData,
        latestSeq: '104',
        fromCache: false,
      });
      expect(rSnzCounts).toMatchObject({
        data: snoozeCountsData,
        latestSeq: '105',
        fromCache: false,
      });
      expect(rVips).toMatchObject({ data: vipsData, latestSeq: '106', fromCache: false });
      expect(rFollowUps).toMatchObject({ data: followUpsData, latestSeq: '107', fromCache: false });
      expect(rDrafts).toMatchObject({ data: draftsViewData, latestSeq: '108', fromCache: false });
      expect(rScheduled).toMatchObject({ data: scheduledData, latestSeq: '109', fromCache: false });
      expect(rOutbox).toMatchObject({ data: outboxData, latestSeq: '110', fromCache: false });
      expect(h.bgRequests.map((r) => r.url.pathname)).toEqual(['/api/v1/mail/outbox']);

      // Verify offline reads serve cached data without touching the network.
      const prevFgCount = h.fgRequests.length;
      const offAccounts = await h.fetches.fetchAccounts({ isOffline: true });
      const offFolders = await h.fetches.fetchFolders({ isOffline: true });
      const offViews = await h.fetches.fetchViews({ isOffline: true });
      const offFuCounts = await h.fetches.fetchFollowUpCounts({ isOffline: true });
      const offSnzCounts = await h.fetches.fetchSnoozeCounts({ isOffline: true });
      const offVips = await h.fetches.fetchVips({ isOffline: true });
      const offFollowUps = await h.fetches.fetchFollowUps({ isOffline: true });
      const offDrafts = await h.fetches.fetchDraftsView({ isOffline: true });
      const offScheduled = await h.fetches.fetchScheduled({ isOffline: true });
      const offOutbox = await h.fetches.fetchOutbox({ isOffline: true });

      expect(h.fgRequests.length).toBe(prevFgCount);
      expect(offAccounts).toMatchObject({ data: accountsData, latestSeq: null, fromCache: true });
      expect(offFolders).toMatchObject({ data: foldersData, latestSeq: null, fromCache: true });
      expect(offViews).toMatchObject({ data: viewsData, latestSeq: null, fromCache: true });
      expect(offFuCounts).toMatchObject({
        data: followUpCountsData,
        latestSeq: null,
        fromCache: true,
      });
      expect(offSnzCounts).toMatchObject({
        data: snoozeCountsData,
        latestSeq: null,
        fromCache: true,
      });
      expect(offVips).toMatchObject({ data: vipsData, latestSeq: null, fromCache: true });
      expect(offFollowUps).toMatchObject({ data: followUpsData, latestSeq: null, fromCache: true });
      expect(offDrafts).toMatchObject({ data: draftsViewData, latestSeq: null, fromCache: true });
      expect(offScheduled).toMatchObject({ data: scheduledData, latestSeq: null, fromCache: true });
      expect(offOutbox).toMatchObject({ data: outboxData, latestSeq: null, fromCache: true });

      // Verify 5xx falls back to cached data across all 10 metadata endpoints.
      failWith503 = true;
      expect(await h.fetches.fetchAccounts()).toMatchObject({
        data: accountsData,
        latestSeq: null,
        fromCache: true,
      });
      expect(await h.fetches.fetchFolders()).toMatchObject({
        data: foldersData,
        latestSeq: null,
        fromCache: true,
      });
      expect(await h.fetches.fetchViews()).toMatchObject({
        data: viewsData,
        latestSeq: null,
        fromCache: true,
      });
      expect(await h.fetches.fetchFollowUpCounts()).toMatchObject({
        data: followUpCountsData,
        latestSeq: null,
        fromCache: true,
      });
      expect(await h.fetches.fetchSnoozeCounts()).toMatchObject({
        data: snoozeCountsData,
        latestSeq: null,
        fromCache: true,
      });
      expect(await h.fetches.fetchVips()).toMatchObject({
        data: vipsData,
        latestSeq: null,
        fromCache: true,
      });
      expect(await h.fetches.fetchFollowUps()).toMatchObject({
        data: followUpsData,
        latestSeq: null,
        fromCache: true,
      });
      expect(await h.fetches.fetchDraftsView()).toMatchObject({
        data: draftsViewData,
        latestSeq: null,
        fromCache: true,
      });
      expect(await h.fetches.fetchScheduled()).toMatchObject({
        data: scheduledData,
        latestSeq: null,
        fromCache: true,
      });
      expect(await h.fetches.fetchOutbox()).toMatchObject({
        data: outboxData,
        latestSeq: null,
        fromCache: true,
      });
    });

    it('reads legacy unboxed cache_values on offline fallback, throws on 401/426 and uncached 5xx, and contains disk-full errors', async () => {
      const h = await setup();

      // Seed legacy unboxed JSON written prior to Spec 16.
      await h.env.cache.setValue(MAIL_CACHED_ACCOUNTS_KEY, [makeAccount('mac_legacy')]);
      const offline = await h.fetches.fetchAccounts({ isOffline: true });
      expect(offline.data.map((a) => a.id)).toEqual(['mac_legacy']);
      expect(offline.fromCache).toBe(true);

      // 401 and 426 throw MailRequestError (never masked with stale cache).
      h.setHandler(() => jsonResponse({ detail: 'Unauthorized' }, { status: 401 }));
      await expect(h.fetches.fetchAccounts()).rejects.toMatchObject({
        name: 'MailRequestError',
        status: 401,
      });

      // Uncached 503 throws MailRequestError.
      h.setHandler(() => jsonResponse({ detail: 'Down' }, { status: 503 }));
      await expect(h.fetches.fetchFolders()).rejects.toBeInstanceOf(MailRequestError);

      // Disk-full error during write-through is contained and returns live server data.
      h.setHandler(() =>
        jsonResponse(
          { items: [makeFolder('mfl_1', 'mac_1', 'inbox')] },
          { headers: { [LATEST_SEQ_HEADER]: '200' } },
        ),
      );
      const guard = createDiskFullGuard();
      h.env.sqlite.failNextTransaction(makeSqliteFullError());
      const res = await h.fetches.fetchFolders({ diskFullGuard: guard });
      expect(res.data).toHaveLength(1);
      expect(res.latestSeq).toBe('200');
      expect(res.cacheWrite.committed).toBe(false);
      expect(res.cacheWrite.skipReason).toBe('disk_full');
      expect(guard.isDiskFull()).toBe(true);

      // Sanity-check empty offline defaults when cache_values is empty.
      await h.env.cache.rebuild();
      expect((await h.fetches.fetchAccounts({ isOffline: true })).data).toEqual([]);
      expect((await h.fetches.fetchFollowUpCounts({ isOffline: true })).data).toEqual({
        due_count: 0,
        waiting_count: 0,
      });
      expect((await h.fetches.fetchSnoozeCounts({ isOffline: true })).data).toEqual({
        conversation_count: 0,
        message_count: 0,
      });
      expect((await h.fetches.fetchVips({ isOffline: true })).data).toEqual({
        items: [],
        resolved_emails: [],
      });
      expect((await h.fetches.fetchFollowUps({ isOffline: true })).data).toEqual({
        due: [],
        waiting: [],
        due_count: 0,
        waiting_count: 0,
      });
      expect((await h.fetches.fetchDraftsView({ isOffline: true })).data).toEqual({
        items: [],
        has_more: false,
        next_cursor: null,
        total_count: 0,
      });
      expect((await h.fetches.fetchScheduled({ isOffline: true })).data).toEqual({
        items: [],
        has_more: false,
        next_cursor: null,
        total_count: 0,
      });
      expect((await h.fetches.fetchOutbox({ isOffline: true })).data).toEqual([]);
      expect(MAIL_CACHED_FOLDERS_KEY).toBeTruthy();
      expect(MAIL_CACHED_VIEWS_KEY).toBeTruthy();
      expect(MAIL_CACHED_FOLLOW_UP_COUNTS_KEY).toBeTruthy();
      expect(MAIL_CACHED_SNOOZE_COUNTS_KEY).toBeTruthy();
      expect(MAIL_CACHED_VIPS_KEY).toBeTruthy();
      expect(MAIL_CACHED_FOLLOW_UPS_KEY).toBeTruthy();
      expect(MAIL_CACHED_DRAFTS_VIEW_KEY).toBeTruthy();
      expect(MAIL_CACHED_SCHEDULED_KEY).toBeTruthy();
      expect(MAIL_CACHED_OUTBOX_KEY).toBeTruthy();
    });
  });

  // ---------------------------------------------------------------------------
  // 2. fetchListPage (all 4 branches, cursor guard, 404 clearing, hydration)
  // ---------------------------------------------------------------------------
  describe('fetchListPage', () => {
    it('handles all 4 grouped/flat standard & Mail View branches, strips cache:* cursors, hydrates bulk + FTS5, and reconciles Mail View links on page 1', async () => {
      const h = await setup({ capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES] });
      const folders = [
        makeFolder('mfl_in', 'mac_1', 'inbox', 'Inbox'),
        makeFolder('mfl_trash', 'mac_1', 'trash', 'Trash'),
      ];

      // Seed stale conversation & message view memberships that page 1 should reconcile away.
      await h.writer.upsertConversations([
        {
          threadId: 'thr_stale_vip',
          accountId: 'mac_1',
          subject: 'Stale VIP thread',
          latestAt: '2026-04-12T10:00:00.000Z',
          viewIds: ['vip'],
          summary: makeConvSummary('thr_stale_vip', 'mac_1', '2026-04-12T10:00:00.000Z'),
        },
        {
          threadId: 'thr_older_vip',
          accountId: 'mac_1',
          subject: 'Older VIP thread beyond page 1',
          latestAt: '2026-04-01T10:00:00.000Z',
          viewIds: ['vip'],
          summary: makeConvSummary('thr_older_vip', 'mac_1', '2026-04-01T10:00:00.000Z'),
        },
      ]);
      await h.writer.upsertMessages([
        {
          messageId: 'msg_stale_vip',
          threadId: 'thr_stale_vip',
          accountId: 'mac_1',
          folderId: 'mfl_in',
          dateIso: '2026-04-12T10:00:00.000Z',
          viewIds: ['vip'],
          summary: makeMessageSummary(
            'msg_stale_vip',
            'thr_stale_vip',
            'mac_1',
            'mfl_in',
            '2026-04-12T10:00:00.000Z',
          ),
        },
      ]);

      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/conversations') {
          return jsonResponse(
            {
              items: [
                makeConvSummary('thr_in_1', 'mac_1', '2026-04-13T10:00:00.000Z', {
                  subject: 'Quarterly Budget',
                  views: ['vip'],
                }),
              ],
              next_cursor: 'srv_cur_1',
              has_more: true,
            },
            { headers: { [LATEST_SEQ_HEADER]: '201' } },
          );
        }
        if (url.pathname === '/api/v1/mail/messages') {
          return jsonResponse(
            {
              items: [
                makeMessageSummary(
                  'msg_flat_1',
                  'thr_flat_1',
                  'mac_1',
                  'mfl_in',
                  '2026-04-13T11:00:00.000Z',
                  { subject: 'Flat Invoice', views: ['purchases'] },
                ),
              ],
              next_cursor: null,
              has_more: false,
            },
            { headers: { [LATEST_SEQ_HEADER]: '202' } },
          );
        }
        if (url.pathname === '/api/v1/mail/views/vip/conversations') {
          return jsonResponse(
            {
              items: [
                makeConvSummary('thr_vip_live', 'mac_1', '2026-04-10T10:00:00.000Z', {
                  subject: 'VIP Proposal',
                }),
              ],
              next_cursor: 'vip_cur_2',
              has_more: true,
            },
            { headers: { [LATEST_SEQ_HEADER]: '203' } },
          );
        }
        if (url.pathname === '/api/v1/mail/views/vip/messages') {
          return jsonResponse(
            {
              items: [
                makeMessageSummary(
                  'msg_vip_live',
                  'thr_vip_live',
                  'mac_1',
                  'mfl_in',
                  '2026-04-13T12:00:00.000Z',
                  { subject: 'VIP Flat Note' },
                ),
              ],
              next_cursor: null,
              has_more: false,
            },
            { headers: { [LATEST_SEQ_HEADER]: '204' } },
          );
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      // Branch 1: Grouped standard folder (with cache:* cursor that MUST NOT be sent to server)
      const groupedStd = await h.fetches.fetchListPage({
        selection: { kind: 'folder', id: 'mfl_in' },
        grouping: true,
        cursor: `${CACHE_MAIL_CURSOR_PREFIX}50`,
        folders,
      });
      expect(groupedStd.latestSeq).toBe('201');
      expect(groupedStd.page.items.map((i) => i.id)).toEqual(['thr_in_1']);
      expect(groupedStd.page.nextCursor).toBe('srv_cur_1');
      expect(h.fgRequests[0]!.url.searchParams.get('folder_id')).toBe('mfl_in');
      expect(h.fgRequests[0]!.url.searchParams.get('cursor')).toBeNull();

      // Branch 2: Flat standard unified with sort='newest'
      const flatStd = await h.fetches.fetchListPage({
        selection: { kind: 'unified', id: 'all_inboxes' },
        grouping: false,
        sort: 'newest',
        cursor: `${CACHE_MAIL_CURSOR_PREFIX}25`,
        folders,
      });
      expect(flatStd.latestSeq).toBe('202');
      expect(flatStd.page.items.map((i) => i.id)).toEqual(['msg_flat_1']);
      expect(h.fgRequests[1]!.url.searchParams.get('view')).toBe('all_inboxes');
      expect(h.fgRequests[1]!.url.searchParams.get('sort')).toBe('newest');
      expect(h.fgRequests[1]!.url.searchParams.get('cursor')).toBeNull();

      // Branch 3: Grouped Mail View (page 1 reconciles strict `>` boundary: removes thr_stale_vip, keeps thr_older_vip)
      const groupedView = await h.fetches.fetchListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: true,
        cursor: `${CACHE_MAIL_CURSOR_PREFIX}10`,
        folders,
      });
      expect(groupedView.latestSeq).toBe('203');
      expect(groupedView.page.items.map((i) => i.id)).toEqual(['thr_vip_live']);
      expect(h.fgRequests[2]!.url.searchParams.get('cursor')).toBeNull();

      const vipConvsAfter = await h.reader.listCachedConversations({ viewId: 'vip' });
      expect(vipConvsAfter.map((c) => c.threadId)).toEqual(['thr_vip_live', 'thr_older_vip']);
      // Folderless Mail View row preserved with empty primaryFolderId.
      const vipLiveRow = await h.reader.readCachedConversation('thr_vip_live');
      expect(vipLiveRow?.primaryFolderId).toBe('');

      // Branch 4: Flat Mail View (has_more=false -> full clear of stale msg_stale_vip)
      const flatView = await h.fetches.fetchListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: false,
        folders,
      });
      expect(flatView.latestSeq).toBe('204');
      expect(flatView.page.items.map((i) => i.id)).toEqual(['msg_vip_live']);
      const vipMsgsAfter = await h.reader.listCachedMessages({ viewId: 'vip' });
      expect(vipMsgsAfter.map((m) => m.messageId)).toEqual(['msg_vip_live']);

      // Verify FTS5 search index was hydrated for all 4 branches (empty folder_id preserved for Mail View).
      const ftsRows = await h.env.cache.withDatabase((db) =>
        db.getAll<{
          readonly message_id: string;
          readonly folder_id: string;
          readonly subject: string;
        }>('SELECT message_id, folder_id, subject FROM mail_search_items ORDER BY message_id ASC'),
      );
      expect(ftsRows).toEqual([
        { message_id: 'msg_flat_1', folder_id: 'mfl_in', subject: 'Flat Invoice' },
        { message_id: 'msg_thr_in_1', folder_id: 'mfl_in', subject: 'Quarterly Budget' },
        { message_id: 'msg_thr_vip_live', folder_id: '', subject: 'VIP Proposal' },
        { message_id: 'msg_vip_live', folder_id: 'mfl_in', subject: 'VIP Flat Note' },
      ]);
    });

    it('clears view links on Mail View 404, preserves cached folder mail on folder-list 404, and falls back to SQLite offline and on 5xx', async () => {
      const h = await setup();
      const folders = [
        makeFolder('mfl_in', 'mac_1', 'inbox', 'Inbox'),
        makeFolder('mfl_custom', 'mac_1', '', 'Projects'),
      ];

      await h.writer.upsertConversations([
        {
          threadId: 'thr_view_gone',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in'],
          latestAt: '2026-04-12T10:00:00.000Z',
          viewIds: ['rule_deleted'],
          summary: makeConvSummary('thr_view_gone', 'mac_1', '2026-04-12T10:00:00.000Z'),
        },
        {
          threadId: 'thr_custom_only',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_custom',
          folderIds: ['mfl_custom'],
          latestAt: '2026-04-12T11:00:00.000Z',
          summary: makeConvSummary('thr_custom_only', 'mac_1', '2026-04-12T11:00:00.000Z'),
        },
      ]);
      await h.writer.upsertMessages([
        {
          messageId: 'msg_view_gone',
          threadId: 'thr_view_gone',
          accountId: 'mac_1',
          folderId: 'mfl_in',
          dateIso: '2026-04-12T10:00:00.000Z',
          viewIds: ['rule_deleted'],
          summary: makeMessageSummary(
            'msg_view_gone',
            'thr_view_gone',
            'mac_1',
            'mfl_in',
            '2026-04-12T10:00:00.000Z',
          ),
        },
        {
          messageId: 'msg_custom_1',
          threadId: 'thr_custom_only',
          accountId: 'mac_1',
          folderId: 'mfl_custom',
          dateIso: '2026-04-12T11:00:00.000Z',
          summary: makeMessageSummary(
            'msg_custom_1',
            'thr_custom_only',
            'mac_1',
            'mfl_custom',
            '2026-04-12T11:00:00.000Z',
          ),
        },
      ]);
      await h.env.cache.setValue(
        mailHtmlCacheKey('usr_mail_fetch', 'msg_custom_1'),
        makeSafeHtmlDoc('msg_custom_1'),
      );

      // 404 on grouped Mail View clears conversation view links.
      h.setHandler(() => jsonResponse({ detail: 'View not found' }, { status: 404 }));
      await expect(
        h.fetches.fetchListPage({
          selection: { kind: 'mail_view', id: 'rule_deleted' },
          grouping: true,
        }),
      ).rejects.toMatchObject({ name: 'MailRequestError', status: 404 });
      expect(await h.reader.listCachedConversations({ viewId: 'rule_deleted' })).toEqual([]);
      // Underlying conversation row itself survives view-link clear.
      expect(await h.reader.readCachedConversation('thr_view_gone')).not.toBeNull();

      // 404 on flat Mail View clears message view links.
      await expect(
        h.fetches.fetchListPage({
          selection: { kind: 'mail_view', id: 'rule_deleted' },
          grouping: false,
        }),
      ).rejects.toMatchObject({ name: 'MailRequestError', status: 404 });
      expect(await h.reader.listCachedMessages({ viewId: 'rule_deleted' })).toEqual([]);

      // 404 on folder list throws without wiping offline folder copies (folder deletions
      // arrive via delta sync `mail_folder` deletes, so a proxy/restart 404 must never wipe mail).
      const preFolderToken = h.env.core.fences.captureFetchToken();
      await expect(
        h.fetches.fetchListPage({
          selection: { kind: 'folder', id: 'mfl_custom' },
          grouping: true,
          folders,
        }),
      ).rejects.toMatchObject({ name: 'MailRequestError', status: 404 });
      expect(await h.reader.readCachedConversation('thr_custom_only')).not.toBeNull();
      expect(await h.reader.readCachedMessage('msg_custom_1')).not.toBeNull();
      expect(
        await h.env.cache.getValue(mailHtmlCacheKey('usr_mail_fetch', 'msg_custom_1')),
      ).not.toBeNull();
      expect(h.env.core.fences.isIdFenced('mail', 'mfl_custom', preFolderToken)).toBe(false);

      // Offline fallback reads directly from SQLite.
      const offlinePage = await h.fetches.fetchListPage({
        selection: { kind: 'folder', id: 'mfl_in' },
        grouping: true,
        isOffline: true,
        folders,
      });
      expect(offlinePage.fromCache).toBe(true);
      expect(offlinePage.latestSeq).toBeNull();
      expect(offlinePage.page.items.map((i) => i.id)).toEqual(['thr_view_gone']);

      // 5xx falls back to SQLite when cached rows exist, throws when cache is empty.
      h.setHandler(() => jsonResponse({ detail: 'Server Error' }, { status: 502 }));
      const fallback5xx = await h.fetches.fetchListPage({
        selection: { kind: 'folder', id: 'mfl_in' },
        grouping: true,
        folders,
      });
      expect(fallback5xx.fromCache).toBe(true);
      expect(fallback5xx.latestSeq).toBeNull();
      expect(fallback5xx.page.items.map((i) => i.id)).toEqual(['thr_view_gone']);

      await expect(
        h.fetches.fetchListPage({
          selection: { kind: 'folder', id: 'mfl_empty' },
          grouping: true,
          folders,
        }),
      ).rejects.toMatchObject({ name: 'MailRequestError', status: 502 });
    });
  });

  // ---------------------------------------------------------------------------
  // 3. fetchConversation & fetchMessageDetail
  // ---------------------------------------------------------------------------
  describe('fetchConversation & fetchMessageDetail', () => {
    it('supports includeTrash, authoritative mergeFolderIds: false + viewIds when mail_view_summaries is advertised, offline & 5xx fallbacks, and latestSeq', async () => {
      const h = await setup({ capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES] });

      // Pre-seed thread in Inbox + VIP view; authoritative conversation fetch moves it to Archive & clears VIP.
      await h.writer.upsertConversations([
        {
          threadId: 'thr_move',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in'],
          latestAt: '2026-04-10T10:00:00.000Z',
          viewIds: ['vip'],
          summary: makeConvSummary('thr_move', 'mac_1', '2026-04-10T10:00:00.000Z'),
        },
      ]);

      const convMsg = makeConvMessage(
        'msg_move_1',
        'thr_move',
        'mac_1',
        'mfl_archive',
        '2026-04-13T09:00:00.000Z',
      );
      const convDetail = makeConversation('thr_move', 'mac_1', [convMsg]);
      const msgDetail = makeMessageDetail(
        'msg_move_1',
        'thr_move',
        'mac_1',
        'mfl_archive',
        '2026-04-13T09:00:00.000Z',
        { views: ['newsletters'] },
      );

      let mode: 'ok' | '500' = 'ok';
      h.setHandler((url) => {
        if (mode === '500') {
          return jsonResponse({ detail: 'Boom' }, { status: 500 });
        }
        if (url.pathname === '/api/v1/mail/conversations/thr_move') {
          return jsonResponse(convDetail, { headers: { [LATEST_SEQ_HEADER]: '301' } });
        }
        if (url.pathname === '/api/v1/mail/messages/msg_move_1') {
          return jsonResponse(msgDetail, { headers: { [LATEST_SEQ_HEADER]: '302' } });
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      const convRes = await h.fetches.fetchConversation({
        threadId: 'thr_move',
        includeTrash: true,
      });
      expect(convRes.latestSeq).toBe('301');
      expect(convRes.fromCache).toBe(false);
      expect(convRes.conversation?.id).toBe('thr_move');
      expect(h.fgRequests[0]!.url.searchParams.get('include_trash')).toBe('true');

      // Authoritative mergeFolderIds: false dropped stale mfl_in, and mail_view_summaries cleared stale vip!
      const cachedConv = await h.reader.readCachedConversation('thr_move');
      expect(cachedConv?.folderIds).toEqual(['mfl_archive']);
      expect(cachedConv?.primaryFolderId).toBe('mfl_archive');
      expect(await h.reader.listCachedConversations({ viewId: 'vip' })).toEqual([]);

      const msgRes = await h.fetches.fetchMessageDetail({ messageId: 'msg_move_1' });
      expect(msgRes.latestSeq).toBe('302');
      expect(msgRes.message?.text_body).toBe('Plain body for msg_move_1');
      expect(
        (await h.reader.listCachedMessages({ viewId: 'newsletters' })).map((m) => m.messageId),
      ).toEqual(['msg_move_1']);

      // Offline fallback returns cached detail without hitting network.
      const beforeOffline = h.fgRequests.length;
      const offConv = await h.fetches.fetchConversation({ threadId: 'thr_move', isOffline: true });
      const offMsg = await h.fetches.fetchMessageDetail({
        messageId: 'msg_move_1',
        isOffline: true,
      });
      expect(h.fgRequests.length).toBe(beforeOffline);
      expect(offConv).toMatchObject({ fromCache: true, latestSeq: null });
      expect(offConv.conversation?.id).toBe('thr_move');
      expect(offMsg).toMatchObject({ fromCache: true, latestSeq: null });
      expect(offMsg.message?.id).toBe('msg_move_1');

      // 5xx fallback returns cached detail.
      mode = '500';
      const err500Conv = await h.fetches.fetchConversation({ threadId: 'thr_move' });
      const err500Msg = await h.fetches.fetchMessageDetail({ messageId: 'msg_move_1' });
      expect(err500Conv).toMatchObject({ fromCache: true, latestSeq: null });
      expect(err500Conv.conversation?.id).toBe('thr_move');
      expect(err500Msg).toMatchObject({ fromCache: true, latestSeq: null });
      expect(err500Msg.message?.id).toBe('msg_move_1');
    });

    it('atomically evicts, fences mail, clears recents/FTS5, and deletes exact legacy mail:html:* keys on 404 (even without indexed message rows)', async () => {
      const h = await setup();

      // Seed a conversation whose detail.messages references msg_legacy_only (with NO row in mail_cached_messages)
      // plus msg_indexed, recents, FTS5, and both user-scoped & default legacy mail:html:* keys.
      await h.writer.upsertConversations([
        {
          threadId: 'thr_404',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in'],
          latestAt: '2026-04-12T10:00:00.000Z',
          detail: makeConversation('thr_404', 'mac_1', [
            makeConvMessage(
              'msg_legacy_only',
              'thr_404',
              'mac_1',
              'mfl_in',
              '2026-04-12T10:00:00.000Z',
            ),
            makeConvMessage(
              'msg_indexed',
              'thr_404',
              'mac_1',
              'mfl_in',
              '2026-04-12T09:00:00.000Z',
            ),
          ]),
        },
      ]);
      await h.writer.upsertMessages([
        {
          messageId: 'msg_indexed',
          threadId: 'thr_404',
          accountId: 'mac_1',
          folderId: 'mfl_in',
          dateIso: '2026-04-12T09:00:00.000Z',
          detail: makeMessageDetail(
            'msg_indexed',
            'thr_404',
            'mac_1',
            'mfl_in',
            '2026-04-12T09:00:00.000Z',
          ),
        },
      ]);
      await h.searchIndexer.upsertSearchItems([
        {
          messageId: 'msg_indexed',
          threadId: 'thr_404',
          accountId: 'mac_1',
          folderId: 'mfl_in',
          subject: 'To be evicted',
          senderName: 'Alice',
          senderAddress: 'alice@example.test',
          snippet: 'gone soon',
          date: '2026-04-12T09:00:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
      ]);
      await h.env.cache.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, opened_at)
           VALUES ('mail:thr_404', 'mail', 'thr_404', 'Thread 404', '2026-04-12T10:00:00.000Z'),
                  ('mail:msg_legacy_only', 'mail', 'msg_legacy_only', 'Msg Legacy', '2026-04-12T10:00:00.000Z'),
                  ('mail:msg_single_404', 'mail', 'msg_single_404', 'Single 404', '2026-04-12T10:00:00.000Z')`,
        );
      });
      await h.env.cache.setValue(
        mailHtmlCacheKey('usr_mail_fetch', 'msg_legacy_only'),
        makeSafeHtmlDoc('msg_legacy_only'),
      );
      await h.env.cache.setValue(
        mailHtmlCacheKey('default', 'msg_legacy_only'),
        makeSafeHtmlDoc('msg_legacy_only'),
      );
      await h.env.cache.setValue(
        mailHtmlCacheKey('usr_mail_fetch', 'msg_single_404'),
        makeSafeHtmlDoc('msg_single_404'),
      );
      await h.env.cache.setValue(
        mailHtmlCacheKey('default', 'msg_single_404'),
        makeSafeHtmlDoc('msg_single_404'),
      );

      h.setHandler(() =>
        jsonResponse(
          { detail: 'Not Found' },
          { status: 404, headers: { [LATEST_SEQ_HEADER]: '404' } },
        ),
      );

      const preToken = h.env.core.fences.captureFetchToken();
      let convNotFoundCalled = false;
      const conv404 = await h.fetches.fetchConversation({
        threadId: 'thr_404',
        onNotFound: () => {
          convNotFoundCalled = true;
        },
      });
      expect(convNotFoundCalled).toBe(true);
      expect(conv404).toMatchObject({ conversation: null, notFound: true, latestSeq: '404' });
      expect(await h.reader.readCachedConversation('thr_404')).toBeNull();
      expect(await h.reader.readCachedMessage('msg_indexed')).toBeNull();
      expect(await h.reader.readSafeHtml('msg_legacy_only')).toBeNull();
      expect(
        await h.env.cache.getValue(mailHtmlCacheKey('usr_mail_fetch', 'msg_legacy_only')),
      ).toBeNull();
      expect(await h.env.cache.getValue(mailHtmlCacheKey('default', 'msg_legacy_only'))).toBeNull();
      expect(h.env.core.fences.isIdFenced('mail', 'thr_404', preToken)).toBe(true);

      // Single message 404 also cleans exact legacy mail:html:* keys & fences message even with no indexed row.
      let msgNotFoundCalled = false;
      const msg404 = await h.fetches.fetchMessageDetail({
        messageId: 'msg_single_404',
        onNotFound: () => {
          msgNotFoundCalled = true;
        },
      });
      expect(msgNotFoundCalled).toBe(true);
      expect(msg404).toMatchObject({ message: null, notFound: true, latestSeq: '404' });
      expect(
        await h.env.cache.getValue(mailHtmlCacheKey('usr_mail_fetch', 'msg_single_404')),
      ).toBeNull();
      expect(await h.env.cache.getValue(mailHtmlCacheKey('default', 'msg_single_404'))).toBeNull();
      expect(h.env.core.fences.isIdFenced('mail', 'msg_single_404', preToken)).toBe(true);

      const remainingRecents = await h.env.cache.withDatabase((db) =>
        db.getAll<{ readonly item_id: string }>(
          "SELECT item_id FROM recent_opened_items WHERE pillar = 'mail'",
        ),
      );
      expect(remainingRecents).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // 4. fetchMessageHtml (ADR-0034 safe HTML vs loadRemote: true vs fallback)
  // ---------------------------------------------------------------------------
  describe('fetchMessageHtml (ADR-0034)', () => {
    it('uses ctx.httpTransport Bearer fetchImpl + mail_html_inline_cid gating, embeds cid: images, persists safe HTML on mail lane, and returns latestSeq', async () => {
      const h = await setup({ capabilities: [MOBILE_CAPABILITIES.MAIL_HTML_INLINE_CID] });

      await h.writer.upsertMessages([
        {
          messageId: 'msg_html_1',
          threadId: 'thr_1',
          accountId: 'mac_1',
          folderId: 'mfl_in',
          dateIso: '2026-04-13T10:00:00.000Z',
          detail: makeMessageDetail(
            'msg_html_1',
            'thr_1',
            'mac_1',
            'mfl_in',
            '2026-04-13T10:00:00.000Z',
          ),
        },
      ]);

      h.setHandler((url, _init, client) => {
        if (url.pathname === '/api/v1/mail/messages/msg_html_1/html') {
          return jsonResponse(
            makeRawHtmlResource('msg_html_1', {
              html: '<p>Hello <img src="/api/v1/mail/messages/msg_html_1/inline?cid=logo"></p>',
              inline_images: [
                {
                  content_id: 'logo',
                  url: '/api/v1/mail/messages/msg_html_1/inline?cid=logo',
                },
              ],
            }),
            { headers: { [LATEST_SEQ_HEADER]: '501' } },
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_html_1/inline') {
          expect(client).toBe('transport');
          return new Response(TINY_PNG_BYTES, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      const res = await h.fetches.fetchMessageHtml({
        messageId: 'msg_html_1',
        loadRemote: false,
      });

      expect(res.latestSeq).toBe('501');
      expect(res.notFound).toBe(false);
      expect(res.hasUnresolvedInlineImages).toBe(false);
      expect(res.html?.inlineImagesEmbedded).toBe(1);
      expect(res.html?.html).toContain('data:image/png;base64,');
      expect(res.cacheWrite.committed).toBe(true);
      expect(res.cacheWrite.location).toBe('indexed');

      // Verify Bearer token, protocol header, and inline_cid=true were sent on httpTransport.
      expect(h.transportRequests[0]!.url.searchParams.get('inline_cid')).toBe('true');
      expect(h.transportRequests[0]!.url.searchParams.get('load_remote')).toBeNull();
      expect(h.transportRequests[0]!.headers.get('Authorization')).toBe(
        'Bearer transport-bearer-token',
      );
      expect(h.transportRequests[0]!.headers.get(MOBILE_PROTOCOL_HEADER)).toBe('3');
      expect(h.fgRequests).toHaveLength(0);

      // Verify persisted safe HTML can be read offline.
      const cached = await h.reader.readSafeHtml('msg_html_1');
      expect(cached?.html).toContain('data:image/png;base64,');
    });

    it('omits inline_cid when capability is absent, falls back to apiClient and skips persistence when inline_images.length > 0', async () => {
      const h = await setup({
        capabilities: [],
        disableHttpTransport: true,
      });

      // Pre-seed a complete cached safe-HTML copy to verify partial apiClient fallback NEVER overwrites it.
      await h.writer.saveSafeHtml(
        'msg_cid_fallback',
        makeSafeHtmlDoc('msg_cid_fallback', '<p>Complete cached</p>'),
      );

      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/messages/msg_cid_fallback/html') {
          return jsonResponse(
            makeRawHtmlResource('msg_cid_fallback', {
              html: '<p>Partial <img src="/api/v1/mail/messages/msg_cid_fallback/inline?cid=pic"></p>',
              inline_images: [
                { content_id: 'pic', url: '/api/v1/mail/messages/msg_cid_fallback/inline?cid=pic' },
              ],
            }),
            { headers: { [LATEST_SEQ_HEADER]: '502' } },
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_no_cid/html') {
          return jsonResponse(
            makeRawHtmlResource('msg_no_cid', {
              html: '<p>Clean no-cid HTML</p>',
              inline_images: [],
            }),
            { headers: { [LATEST_SEQ_HEADER]: '503' } },
          );
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      const partial = await h.fetches.fetchMessageHtml({
        messageId: 'msg_cid_fallback',
        loadRemote: false,
      });
      expect(partial.latestSeq).toBe('502');
      expect(partial.hasUnresolvedInlineImages).toBe(true);
      expect(partial.cacheWrite.status).toBe('none');
      expect(partial.cacheWrite.committed).toBe(false);
      expect(h.fgRequests[0]!.url.searchParams.get('inline_cid')).toBeNull();

      // Existing complete cached HTML was NOT overwritten by the partial fallback.
      expect((await h.reader.readSafeHtml('msg_cid_fallback'))?.html).toBe(
        '<p>Complete cached</p>',
      );

      // apiClient fallback WITH inline_images.length === 0 DOES persist to legacy cache_values key.
      const clean = await h.fetches.fetchMessageHtml({
        messageId: 'msg_no_cid',
        loadRemote: false,
      });
      expect(clean.latestSeq).toBe('503');
      expect(clean.hasUnresolvedInlineImages).toBe(false);
      expect(clean.cacheWrite.committed).toBe(true);
      expect(clean.cacheWrite.location).toBe('legacy');
      expect((await h.reader.readSafeHtml('msg_no_cid'))?.html).toContain('Clean no-cid HTML');
    });

    it('strictly NEVER persists loadRemote: true or allowed-sender proxy HTML, returns null on 404, and throws on non-404 errors', async () => {
      const h = await setup();

      await h.writer.upsertMessages([
        {
          messageId: 'msg_remote_1',
          threadId: 'thr_r',
          accountId: 'mac_1',
          folderId: 'mfl_in',
          dateIso: '2026-04-13T10:00:00.000Z',
          detail: makeMessageDetail(
            'msg_remote_1',
            'thr_r',
            'mac_1',
            'mfl_in',
            '2026-04-13T10:00:00.000Z',
          ),
        },
      ]);

      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/messages/msg_remote_1/html') {
          return jsonResponse(
            makeRawHtmlResource('msg_remote_1', {
              html: '<p><img src="/api/v1/mail/remote-image?sig=secret24h"></p>',
              content_security_policy: "default-src 'none'; img-src 'self' data:",
              remote_content_blocked: false,
              blocked_remote_count: 0,
              remote_images_loaded: true,
              remote_image_count: 1,
            }),
            { headers: { [LATEST_SEQ_HEADER]: '504' } },
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_plain_404/html') {
          return jsonResponse(
            { detail: 'No HTML part' },
            { status: 404, headers: { [LATEST_SEQ_HEADER]: '505' } },
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_err_500/html') {
          return jsonResponse({ detail: 'Server failed' }, { status: 500 });
        }
        return jsonResponse({ detail: 'Unauthorized' }, { status: 401 });
      });

      // loadRemote: true strictly NEVER persists to mail_cached_messages or cache_values.
      const remoteRes = await h.fetches.fetchMessageHtml({
        messageId: 'msg_remote_1',
        loadRemote: true,
        persist: true, // even if caller passes persist: true!
      });
      expect(remoteRes.latestSeq).toBe('504');
      expect(remoteRes.html?.remoteImagesLoaded).toBe(true);
      expect(remoteRes.html?.html).toContain('/api/v1/mail/remote-image?sig=secret24h');
      expect(remoteRes.cacheWrite.status).toBe('none');
      expect(remoteRes.cacheWrite.committed).toBe(false);
      expect(await h.reader.readSafeHtml('msg_remote_1')).toBeNull();
      expect(
        await h.env.cache.getValue(mailHtmlCacheKey('usr_mail_fetch', 'msg_remote_1')),
      ).toBeNull();

      // Even when loadRemote: false, if server returned remote_images_loaded: true (allowed sender), NEVER persist!
      const allowedSenderRes = await h.fetches.fetchMessageHtml({
        messageId: 'msg_remote_1',
        loadRemote: false,
      });
      expect(allowedSenderRes.html?.remoteImagesLoaded).toBe(true);
      expect(allowedSenderRes.cacheWrite.committed).toBe(false);
      expect(await h.reader.readSafeHtml('msg_remote_1')).toBeNull();
      expect(
        await h.env.cache.getValue(mailHtmlCacheKey('usr_mail_fetch', 'msg_remote_1')),
      ).toBeNull();

      // 404 returns null without throwing and WITHOUT fencing/evicting the message.
      const preToken = h.env.core.fences.captureFetchToken();
      const res404 = await h.fetches.fetchMessageHtml({
        messageId: 'msg_plain_404',
        loadRemote: false,
      });
      expect(res404).toMatchObject({ html: null, notFound: true, latestSeq: '505' });
      expect(h.env.core.fences.isIdFenced('mail', 'msg_plain_404', preToken)).toBe(false);

      // Non-404 errors (500, 401) throw!
      await expect(
        h.fetches.fetchMessageHtml({ messageId: 'msg_err_500', loadRemote: false }),
      ).rejects.toMatchObject({ name: 'MailRequestError', status: 500 });
      await expect(
        h.fetches.fetchMessageHtml({ messageId: 'msg_err_401', loadRemote: true }),
      ).rejects.toMatchObject({ name: 'MailRequestError', status: 401 });
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Required concurrency, fencing, generation, epoch & teardown regressions
  // ---------------------------------------------------------------------------
  describe('concurrency, fencing, generation, write-order epoch & teardown regressions', () => {
    it('never holds the mail lane across network calls', async () => {
      const h = await setup();
      const networkEntered = createDeferred<void>();
      const releaseNetwork = createDeferred<Response>();

      h.setHandler(() => {
        networkEntered.resolve();
        return releaseNetwork.promise;
      });

      const pendingFetch = h.fetches.fetchAccounts();
      await networkEntered.promise;

      // While network call is blocked, an independent write on the 'mail' lane MUST complete immediately.
      const writeResult = await h.writer.saveSafeHtml(
        'msg_independent',
        makeSafeHtmlDoc('msg_independent'),
      );
      expect(writeResult.saved).toBe(true);

      releaseNetwork.resolve(
        jsonResponse(
          { items: [makeAccount('mac_1')] },
          { headers: { [LATEST_SEQ_HEADER]: '601' } },
        ),
      );
      const res = await pendingFetch;
      expect(res.data).toHaveLength(1);
    });

    it('blocks a safe-HTML save when a concurrent sync delete fences the message (or parent thread) mid-fetch', async () => {
      const h = await setup();

      // Seed message row first.
      await h.writer.upsertMessages([
        {
          messageId: 'msg_race_html',
          threadId: 'thr_race_html',
          accountId: 'mac_1',
          folderId: 'mfl_in',
          dateIso: '2026-04-13T10:00:00.000Z',
          detail: makeMessageDetail(
            'msg_race_html',
            'thr_race_html',
            'mac_1',
            'mfl_in',
            '2026-04-13T10:00:00.000Z',
          ),
        },
      ]);

      const htmlFetchEntered = createDeferred<void>();
      const releaseHtmlFetch = createDeferred<Response>();

      h.setHandler(() => {
        htmlFetchEntered.resolve();
        return releaseHtmlFetch.promise;
      });

      // Start fetchMessageHtml (captures pre-fetch token T1 before network).
      const pendingHtml = h.fetches.fetchMessageHtml({
        messageId: 'msg_race_html',
        threadId: 'thr_race_html',
        folderId: 'mfl_in',
        accountId: 'mac_1',
        loadRemote: false,
      });
      await htmlFetchEntered.promise;

      // Concurrent sync delete fences ('mail', 'msg_race_html') at T2 > T1 and evicts message.
      const evictRes = await h.writer.evictMessages(['msg_race_html'], { fence: true });
      expect(evictRes.ok).toBe(true);
      expect(evictRes.deletedMessages).toBe(1);

      // Now HTML network response arrives and tries to persist.
      releaseHtmlFetch.resolve(
        jsonResponse(makeRawHtmlResource('msg_race_html', { html: '<p>Zombie HTML</p>' }), {
          headers: { [LATEST_SEQ_HEADER]: '602' },
        }),
      );

      const res = await pendingHtml;
      expect(res.html?.html).toContain('Zombie HTML');
      expect(res.cacheWrite.committed).toBe(false);
      expect(res.cacheWrite.rejectedReason).toBe('fenced');

      // Neither indexed safe_html_json nor legacy mail:html:* key was written!
      expect(await h.reader.readSafeHtml('msg_race_html')).toBeNull();
      expect(
        await h.env.cache.getValue(mailHtmlCacheKey('usr_mail_fetch', 'msg_race_html')),
      ).toBeNull();
    });

    it('handles a folder delete racing a multi-folder fetch (strips fenced folder, keeps surviving folder, skips single-folder rows, keeps folderless Mail View rows)', async () => {
      const h = await setup();

      const convEntered = createDeferred<void>();
      const releaseConv = createDeferred<Response>();
      const listEntered = createDeferred<void>();
      const releaseList = createDeferred<Response>();
      const viewEntered = createDeferred<void>();
      const releaseView = createDeferred<Response>();

      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/conversations/thr_multi') {
          convEntered.resolve();
          return releaseConv.promise;
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          listEntered.resolve();
          return releaseList.promise;
        }
        if (url.pathname === '/api/v1/mail/views/vip/conversations') {
          viewEntered.resolve();
          return releaseView.promise;
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      // Launch all 3 fetches BEFORE folder delete (all capture T1).
      const pendingMultiConv = h.fetches.fetchConversation({ threadId: 'thr_multi' });
      const pendingDeletedFolderList = h.fetches.fetchListPage({
        selection: { kind: 'folder', id: 'mfl_deleted' },
        grouping: true,
      });
      const pendingViewList = h.fetches.fetchListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: true,
      });

      await Promise.all([convEntered.promise, listEntered.promise, viewEntered.promise]);

      // Concurrent folder delete fences ONLY 'mfl_deleted' at T2 > T1 and evicts it.
      await h.writer.evictByFolder('mfl_deleted', { fence: true });

      // Resolve all 3 fetches now.
      releaseConv.resolve(
        jsonResponse(
          makeConversation('thr_multi', 'mac_1', [
            makeConvMessage(
              'msg_in_deleted',
              'thr_multi',
              'mac_1',
              'mfl_deleted',
              '2026-04-13T10:00:00.000Z',
            ),
            makeConvMessage(
              'msg_in_inbox',
              'thr_multi',
              'mac_1',
              'mfl_inbox',
              '2026-04-13T09:00:00.000Z',
            ),
          ]),
        ),
      );
      releaseList.resolve(
        jsonResponse({
          items: [makeConvSummary('thr_only_deleted', 'mac_1', '2026-04-13T10:00:00.000Z')],
          has_more: false,
          next_cursor: null,
        }),
      );
      releaseView.resolve(
        jsonResponse({
          items: [makeConvSummary('thr_folderless_vip', 'mac_1', '2026-04-13T10:00:00.000Z')],
          has_more: false,
          next_cursor: null,
        }),
      );

      await Promise.all([pendingMultiConv, pendingDeletedFolderList, pendingViewList]);

      // 1. Multi-folder conversation survives with 'mfl_deleted' stripped & primary promoted to 'mfl_inbox'.
      const multiConv = await h.reader.readCachedConversation('thr_multi');
      expect(multiConv?.folderIds).toEqual(['mfl_inbox']);
      expect(multiConv?.primaryFolderId).toBe('mfl_inbox');
      expect(await h.reader.readCachedMessage('msg_in_deleted')).toBeNull();
      expect(await h.reader.readCachedMessage('msg_in_inbox')).not.toBeNull();

      // 2. Single-folder fetch for 'mfl_deleted' dropped completely (all folders fenced).
      expect(await h.reader.readCachedConversation('thr_only_deleted')).toBeNull();

      // 3. Folderless Mail View row survived (Rule 3).
      const folderless = await h.reader.readCachedConversation('thr_folderless_vip');
      expect(folderless).not.toBeNull();
      expect(folderless?.primaryFolderId).toBe('');
    });

    it('discards stale pre-rebuild writes across metadata, list, conversation, detail, and safe-HTML fetches when cache.rebuild() runs mid-flight', async () => {
      const h = await setup();

      const gates = {
        accounts: createDeferred<void>(),
        list: createDeferred<void>(),
        conv: createDeferred<void>(),
        msg: createDeferred<void>(),
        html: createDeferred<void>(),
      };
      const releases = {
        accounts: createDeferred<Response>(),
        list: createDeferred<Response>(),
        conv: createDeferred<Response>(),
        msg: createDeferred<Response>(),
        html: createDeferred<Response>(),
      };

      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          gates.accounts.resolve();
          return releases.accounts.promise;
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          gates.list.resolve();
          return releases.list.promise;
        }
        if (url.pathname === '/api/v1/mail/conversations/thr_gen') {
          gates.conv.resolve();
          return releases.conv.promise;
        }
        if (url.pathname === '/api/v1/mail/messages/msg_gen') {
          gates.msg.resolve();
          return releases.msg.promise;
        }
        if (url.pathname === '/api/v1/mail/messages/msg_gen_html/html') {
          gates.html.resolve();
          return releases.html.promise;
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      const pAccounts = h.fetches.fetchAccounts();
      const pList = h.fetches.fetchListPage({
        selection: { kind: 'folder', id: 'mfl_in' },
        grouping: true,
      });
      const pConv = h.fetches.fetchConversation({ threadId: 'thr_gen' });
      const pMsg = h.fetches.fetchMessageDetail({ messageId: 'msg_gen' });
      const pHtml = h.fetches.fetchMessageHtml({ messageId: 'msg_gen_html', loadRemote: false });

      await Promise.all(Object.values(gates).map((g) => g.promise));

      // Trigger cache.rebuild() mid-flight (bumps rebuild generation).
      await h.env.cache.rebuild();

      releases.accounts.resolve(jsonResponse({ items: [makeAccount('mac_stale')] }));
      releases.list.resolve(
        jsonResponse({
          items: [makeConvSummary('thr_list_stale', 'mac_1', '2026-04-13T10:00:00.000Z')],
          has_more: false,
          next_cursor: null,
        }),
      );
      releases.conv.resolve(
        jsonResponse(
          makeConversation('thr_gen', 'mac_1', [
            makeConvMessage(
              'msg_conv_stale',
              'thr_gen',
              'mac_1',
              'mfl_in',
              '2026-04-13T10:00:00.000Z',
            ),
          ]),
        ),
      );
      releases.msg.resolve(
        jsonResponse(
          makeMessageDetail('msg_gen', 'thr_gen', 'mac_1', 'mfl_in', '2026-04-13T10:00:00.000Z'),
        ),
      );
      releases.html.resolve(jsonResponse(makeRawHtmlResource('msg_gen_html')));

      const [rAccounts, rList, rConv, rMsg, rHtml] = await Promise.all([
        pAccounts,
        pList,
        pConv,
        pMsg,
        pHtml,
      ]);

      expect(rAccounts.cacheWrite.skipReason).toBe('stale_generation');
      expect(rList.cacheWrite.skipReason).toBe('stale_generation');
      expect(rConv.cacheWrite.skipReason).toBe('stale_generation');
      expect(rMsg.cacheWrite.skipReason).toBe('stale_generation');
      expect(rHtml.cacheWrite.skipReason).toBe('stale_generation');

      // Rebuilt DB contains ZERO stale pre-rebuild data.
      expect(await h.reader.readAccounts()).toBeNull();
      expect(await h.reader.readCachedConversation('thr_list_stale')).toBeNull();
      expect(await h.reader.readCachedConversation('thr_gen')).toBeNull();
      expect(await h.reader.readCachedMessage('msg_gen')).toBeNull();
      expect(await h.reader.readSafeHtml('msg_gen_html')).toBeNull();
    });

    it('protects against out-of-order responses via write-order epochs (metadata, conversation, detail, safe HTML) without blocking concurrent detail + HTML fetches', async () => {
      const h = await setup();

      const oldAccountsEntered = createDeferred<void>();
      const releaseOldAccounts = createDeferred<Response>();
      let accountsCall = 0;

      const oldMsgEntered = createDeferred<void>();
      const releaseOldMsg = createDeferred<Response>();
      let msgCall = 0;

      const oldHtmlEntered = createDeferred<void>();
      const releaseOldHtml = createDeferred<Response>();
      let htmlCall = 0;

      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          accountsCall += 1;
          if (accountsCall === 1) {
            oldAccountsEntered.resolve();
            return releaseOldAccounts.promise;
          }
          return jsonResponse({ items: [makeAccount('mac_new')] });
        }
        if (url.pathname === '/api/v1/mail/messages/msg_order') {
          msgCall += 1;
          if (msgCall === 1) {
            oldMsgEntered.resolve();
            return releaseOldMsg.promise;
          }
          return jsonResponse(
            makeMessageDetail(
              'msg_order',
              'thr_order',
              'mac_1',
              'mfl_in',
              '2026-04-13T10:00:00.000Z',
              {
                text_body: 'NEWER BODY',
              },
            ),
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_order/html') {
          htmlCall += 1;
          if (htmlCall === 1) {
            oldHtmlEntered.resolve();
            return releaseOldHtml.promise;
          }
          return jsonResponse(makeRawHtmlResource('msg_order', { html: '<p>NEWER HTML</p>' }));
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      // 1. Metadata out-of-order: start slow old fetch (T1), run fast new fetch (T2), then resolve T1.
      const pOldAccounts = h.fetches.fetchAccounts();
      await oldAccountsEntered.promise;
      await h.fetches.fetchAccounts();
      releaseOldAccounts.resolve(jsonResponse({ items: [makeAccount('mac_old')] }));
      const oldAccRes = await pOldAccounts;
      expect(oldAccRes.cacheWrite.committed).toBe(false);
      expect(oldAccRes.cacheWrite.skippedStaleCount).toBe(1);
      expect((await h.reader.readAccounts())?.map((a) => a.id)).toEqual(['mac_new']);

      // 2. Message detail out-of-order: start slow old fetch (T1), run fast new fetch (T2), then resolve T1.
      const pOldMsg = h.fetches.fetchMessageDetail({ messageId: 'msg_order' });
      await oldMsgEntered.promise;
      await h.fetches.fetchMessageDetail({ messageId: 'msg_order' });
      releaseOldMsg.resolve(
        jsonResponse(
          makeMessageDetail(
            'msg_order',
            'thr_order',
            'mac_1',
            'mfl_in',
            '2026-04-13T10:00:00.000Z',
            {
              text_body: 'STALE OLD BODY',
            },
          ),
        ),
      );
      const oldMsgRes = await pOldMsg;
      expect(oldMsgRes.cacheWrite.committed).toBe(false);
      expect(oldMsgRes.cacheWrite.skippedStaleCount).toBe(1);
      expect((await h.reader.readMessageDetail('msg_order'))?.text_body).toBe('NEWER BODY');

      // 3. Safe HTML out-of-order: start slow old HTML fetch (T1), run fast new HTML fetch (T2), then resolve T1.
      const pOldHtml = h.fetches.fetchMessageHtml({ messageId: 'msg_order', loadRemote: false });
      await oldHtmlEntered.promise;
      const newHtmlRes = await h.fetches.fetchMessageHtml({
        messageId: 'msg_order',
        loadRemote: false,
      });
      expect(newHtmlRes.cacheWrite.committed).toBe(true);
      releaseOldHtml.resolve(
        jsonResponse(makeRawHtmlResource('msg_order', { html: '<p>STALE OLD HTML</p>' })),
      );
      const oldHtmlRes = await pOldHtml;
      expect(oldHtmlRes.cacheWrite.committed).toBe(false);
      expect(oldHtmlRes.cacheWrite.rejectedReason).toBe('stale_epoch');
      expect((await h.reader.readSafeHtml('msg_order'))?.html).toContain('NEWER HTML');

      // 4. Independent safe-HTML vs detail epochs: a newer detail fetch (T_detail) does NOT block an older HTML fetch (T_html) for a fresh message.
      const tokenForHtml = h.env.core.fences.captureFetchToken();
      const tokenForDetail = h.env.core.fences.captureFetchToken();
      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/messages/msg_pair') {
          return jsonResponse(
            makeMessageDetail(
              'msg_pair',
              'thr_pair',
              'mac_1',
              'mfl_in',
              '2026-04-13T10:00:00.000Z',
            ),
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_pair/html') {
          return jsonResponse(makeRawHtmlResource('msg_pair', { html: '<p>Pair Safe HTML</p>' }));
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });
      await h.fetches.fetchMessageDetail({ messageId: 'msg_pair', fenceToken: tokenForDetail });
      const pairHtml = await h.fetches.fetchMessageHtml({
        messageId: 'msg_pair',
        loadRemote: false,
        fenceToken: tokenForHtml,
      });
      expect(pairHtml.cacheWrite.committed).toBe(true);
      expect((await h.reader.readSafeHtml('msg_pair'))?.html).toContain('Pair Safe HTML');
    });

    it('drains active background Mail fetch writes strictly before storage.close() and skips post-teardown writes cleanly', async () => {
      const h = await setup();

      // Hold the 'mail' lane inside an active SQLite transaction to simulate an in-flight write during teardown.
      const txEntered = createDeferred<void>();
      const releaseTx = createDeferred<void>();

      const activeWritePromise = h.env.core.queue.runTransaction(
        async (tx) => {
          h.env.events.push('mail-tx:start');
          txEntered.resolve();
          await releaseTx.promise;
          await tx.run(
            `INSERT INTO cache_values (key, value_json, updated_at)
             VALUES ('mail:test:active', '1', '2026-04-13T10:00:00.000Z')
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
          );
          h.env.events.push('mail-tx:end');
        },
        { laneKey: MAIL_WRITE_LANE },
      );

      await txEntered.promise;

      // Schedule a background cache write behind the active transaction via fetchAccounts.
      h.setHandler(() =>
        jsonResponse(
          { items: [makeAccount('mac_queued')] },
          { headers: { [LATEST_SEQ_HEADER]: '701' } },
        ),
      );
      const scheduledRes = await h.fetches.fetchAccounts({ backgroundCacheWrite: true });
      expect(scheduledRes.cacheWrite.status).toBe('scheduled');

      // Initiate session teardown: MUST wait for activeWritePromise before calling storage.close().
      let teardownResolved = false;
      const teardownPromise = h.env.runSessionTeardown().then(() => {
        teardownResolved = true;
      });
      await flushMicrotasks(20);

      expect(teardownResolved).toBe(false);
      expect(h.env.events).toContain('mail-tx:start');
      expect(h.env.events).toContain('teardown:start');
      expect(h.env.events).not.toContain('teardown:done');
      expect(h.env.events).not.toContain('storage:close');

      // Release active write -> teardown drains and ONLY THEN closes storage.
      releaseTx.resolve();
      await activeWritePromise;
      await teardownPromise;

      expect(teardownResolved).toBe(true);
      expect(h.env.events).toEqual([
        'mail-tx:start',
        'teardown:start',
        'mail-tx:end',
        'teardown:done',
        'storage:close',
      ]);

      // Any fetch completing AFTER teardown skips SQLite cleanly without throwing against the closed DB.
      const postTeardown = await h.fetches.fetchAccounts();
      expect(postTeardown.data).toHaveLength(1);
      expect(postTeardown.cacheWrite.committed).toBe(false);
      expect(postTeardown.cacheWrite.skipReason).toBe('teardown');
    });

    it('preserves views for Trash/Drafts/Spam (skipAuthoritativeEmptyViews) and legacy servers lacking mail_view_summaries, and respects network/abort fallback rules', async () => {
      const h = await setup({ capabilities: [MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES] });
      const folders = [
        makeFolder('mfl_in', 'mac_1', 'inbox', 'Inbox'),
        makeFolder('mfl_trash', 'mac_1', 'trash', 'Trash'),
      ];

      await h.writer.upsertConversations([
        {
          threadId: 'thr_trash_view',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_trash',
          folderIds: ['mfl_trash'],
          latestAt: '2026-04-12T10:00:00.000Z',
          viewIds: ['vip'],
          summary: makeConvSummary('thr_trash_view', 'mac_1', '2026-04-12T10:00:00.000Z'),
        },
        {
          threadId: 'thr_in_view',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in'],
          latestAt: '2026-04-12T10:00:00.000Z',
          viewIds: ['vip'],
          summary: makeConvSummary('thr_in_view', 'mac_1', '2026-04-12T10:00:00.000Z'),
        },
      ]);

      h.setHandler((url) => {
        if (
          url.pathname === '/api/v1/mail/conversations' &&
          url.searchParams.get('folder_id') === 'mfl_trash'
        ) {
          return jsonResponse({
            items: [makeConvSummary('thr_trash_view', 'mac_1', '2026-04-13T10:00:00.000Z')],
            has_more: false,
            next_cursor: null,
          });
        }
        if (
          url.pathname === '/api/v1/mail/conversations' &&
          url.searchParams.get('folder_id') === 'mfl_in'
        ) {
          return jsonResponse({
            items: [makeConvSummary('thr_in_view', 'mac_1', '2026-04-13T10:00:00.000Z')],
            has_more: false,
            next_cursor: null,
          });
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      // Trash folder omits `views` -> skipAuthoritativeEmptyViews keeps existing 'vip' link.
      await h.fetches.fetchListPage({
        selection: { kind: 'folder', id: 'mfl_trash' },
        grouping: true,
        folders,
      });
      expect(
        (await h.reader.listCachedConversations({ viewId: 'vip' })).map((c) => c.threadId),
      ).toContain('thr_trash_view');

      // Inbox folder omits `views` with mail_view_summaries -> authoritatively clears 'vip' link.
      await h.fetches.fetchListPage({
        selection: { kind: 'folder', id: 'mfl_in' },
        grouping: true,
        folders,
      });
      expect(
        (await h.reader.listCachedConversations({ viewId: 'vip' })).map((c) => c.threadId),
      ).toEqual(['thr_trash_view']);

      // Network error falls back to cached conversation; AbortError ALWAYS throws even when cached.
      await h.writer.upsertConversations([
        {
          threadId: 'thr_net',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in'],
          latestAt: '2026-04-12T10:00:00.000Z',
          detail: makeConversation('thr_net', 'mac_1', [
            makeConvMessage('msg_net', 'thr_net', 'mac_1', 'mfl_in', '2026-04-12T10:00:00.000Z'),
          ]),
        },
      ]);
      h.setHandler(() => Promise.reject(new TypeError('Network unreachable')));
      const netFallback = await h.fetches.fetchConversation({ threadId: 'thr_net' });
      expect(netFallback.fromCache).toBe(true);
      expect(netFallback.conversation?.id).toBe('thr_net');

      const abortController = new AbortController();
      abortController.abort();
      h.setHandler(() =>
        Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
      );
      await expect(
        h.fetches.fetchConversation({ threadId: 'thr_net', signal: abortController.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });

      // Offline HTML reads cached safe HTML for loadRemote: false and returns null for loadRemote: true.
      await h.writer.saveSafeHtml(
        'msg_off_html',
        makeSafeHtmlDoc('msg_off_html', '<p>Offline safe</p>'),
      );
      const offSafe = await h.fetches.fetchMessageHtml({
        messageId: 'msg_off_html',
        loadRemote: false,
        isOffline: true,
      });
      expect(offSafe).toMatchObject({ fromCache: true, latestSeq: null });
      expect(offSafe.html?.html).toBe('<p>Offline safe</p>');

      const offRemote = await h.fetches.fetchMessageHtml({
        messageId: 'msg_off_html',
        loadRemote: true,
        isOffline: true,
      });
      expect(offRemote).toMatchObject({ html: null, fromCache: false, latestSeq: null });
    });

    it('blocks safe-HTML save on parent thread delete, prevents stale 404 from evicting a newer conversation, and protects conversation write-order epochs', async () => {
      const h = await setup();

      // 1. Parent thread sync delete racing safe-HTML save (even when messageId itself is not fenced).
      const htmlEntered = createDeferred<void>();
      const releaseHtml = createDeferred<Response>();
      h.setHandler(() => {
        htmlEntered.resolve();
        return releaseHtml.promise;
      });
      const pendingHtml = h.fetches.fetchMessageHtml({
        messageId: 'msg_parent_fenced',
        threadId: 'thr_parent_fenced',
        accountId: 'mac_1',
        folderId: 'mfl_in',
        loadRemote: false,
      });
      await htmlEntered.promise;
      await h.writer.evictByThread('thr_parent_fenced', { fence: true });
      releaseHtml.resolve(jsonResponse(makeRawHtmlResource('msg_parent_fenced')));
      const htmlRes = await pendingHtml;
      expect(htmlRes.cacheWrite.committed).toBe(false);
      expect(htmlRes.cacheWrite.rejectedReason).toBe('fenced');
      expect(await h.reader.readSafeHtml('msg_parent_fenced')).toBeNull();

      // 2. Out-of-order fetchConversation & stale 404 must never overwrite/evict a newer committed thread.
      const oldToken = h.env.core.fences.captureFetchToken();
      const newToken = h.env.core.fences.captureFetchToken();
      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/conversations/thr_epoch') {
          return jsonResponse(
            makeConversation(
              'thr_epoch',
              'mac_1',
              [
                makeConvMessage(
                  'msg_ep',
                  'thr_epoch',
                  'mac_1',
                  'mfl_in',
                  '2026-04-13T10:00:00.000Z',
                ),
              ],
              { subject: 'Newest Subject' },
            ),
          );
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });
      await h.fetches.fetchConversation({ threadId: 'thr_epoch', fenceToken: newToken });

      // Stale older fetch returns old subject -> skipped as stale.
      h.setHandler(() =>
        jsonResponse(
          makeConversation(
            'thr_epoch',
            'mac_1',
            [makeConvMessage('msg_ep', 'thr_epoch', 'mac_1', 'mfl_in', '2026-04-13T08:00:00.000Z')],
            { subject: 'Stale Subject' },
          ),
        ),
      );
      const staleConv = await h.fetches.fetchConversation({
        threadId: 'thr_epoch',
        fenceToken: oldToken,
      });
      expect(staleConv.cacheWrite.committed).toBe(false);
      expect((await h.reader.readConversation('thr_epoch'))?.subject).toBe('Newest Subject');

      // Stale older 404 does NOT evict the newer committed conversation!
      h.setHandler(() => jsonResponse({ detail: 'Not Found' }, { status: 404 }));
      const stale404 = await h.fetches.fetchConversation({
        threadId: 'thr_epoch',
        fenceToken: oldToken,
      });
      expect(stale404.notFound).toBe(true);
      expect((await h.reader.readConversation('thr_epoch'))?.subject).toBe('Newest Subject');
    });

    it('blocks older Mail View pages from resurrecting cleared view links while allowing deeper page-2 links after a page-1 refresh (M1, L4)', async () => {
      const h = await setup();

      const oldPage1Token = h.env.core.fences.captureFetchToken();
      const oldPage2Token = h.env.core.fences.captureFetchToken();
      const newPage1Token = h.env.core.fences.captureFetchToken();

      // Newer page-1 grouped & flat Mail View refreshes commit first (containing only live items).
      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/views/vip/conversations') {
          return jsonResponse({
            items: [makeConvSummary('thr_live', 'mac_1', '2026-04-13T10:00:00.000Z')],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/api/v1/mail/views/vip/messages') {
          return jsonResponse({
            items: [
              makeMessageSummary(
                'msg_live',
                'thr_live',
                'mac_1',
                'mfl_in',
                '2026-04-13T10:00:00.000Z',
              ),
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      await h.fetches.fetchListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: true,
        fenceToken: newPage1Token,
      });
      await h.fetches.fetchListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: false,
        fenceToken: newPage1Token,
      });

      // Older page-1 responses arrive late with stale items not in the newer page-1 -> MUST NOT link them to 'vip'!
      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/views/vip/conversations') {
          return jsonResponse({
            items: [makeConvSummary('thr_removed_from_vip', 'mac_1', '2026-04-12T10:00:00.000Z')],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/api/v1/mail/views/vip/messages') {
          return jsonResponse({
            items: [
              makeMessageSummary(
                'msg_removed_from_vip',
                'thr_removed_from_vip',
                'mac_1',
                'mfl_in',
                '2026-04-12T10:00:00.000Z',
              ),
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      await h.fetches.fetchListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: true,
        fenceToken: oldPage1Token,
      });
      await h.fetches.fetchListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: false,
        fenceToken: oldPage1Token,
      });

      expect(
        (await h.reader.listCachedConversations({ viewId: 'vip' })).map((c) => c.threadId),
      ).toEqual(['thr_live']);
      expect(
        (await h.reader.listCachedMessages({ viewId: 'vip' })).map((m) => m.messageId),
      ).toEqual(['msg_live']);

      // Older page 2+ (with cursor) STILL links deeper items after a page-1 refresh (not a 404 delete).
      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/views/vip/conversations') {
          return jsonResponse({
            items: [makeConvSummary('thr_page2_deep', 'mac_1', '2026-04-01T10:00:00.000Z')],
            has_more: false,
            next_cursor: null,
          });
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });
      await h.fetches.fetchListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: true,
        cursor: 'srv_page_2',
        fenceToken: oldPage2Token,
      });
      expect(
        (await h.reader.listCachedConversations({ viewId: 'vip' })).map((c) => c.threadId),
      ).toEqual(['thr_live', 'thr_page2_deep']);

      // Confirmed view 404 in grouped mode clears BOTH conversation AND message links (L4),
      // even for items with newer unrelated writes, AND blocks an older page 2+ from re-linking!
      const stalePage2AfterDeleteToken = h.env.core.fences.captureFetchToken();
      const deleteToken = h.env.core.fences.captureFetchToken();
      h.setHandler(() => jsonResponse({ detail: 'View deleted' }, { status: 404 }));
      await expect(
        h.fetches.fetchListPage({
          selection: { kind: 'mail_view', id: 'vip' },
          grouping: true,
          fenceToken: deleteToken,
        }),
      ).rejects.toMatchObject({ name: 'MailRequestError', status: 404 });

      expect(await h.reader.listCachedConversations({ viewId: 'vip' })).toEqual([]);
      expect(await h.reader.listCachedMessages({ viewId: 'vip' })).toEqual([]);

      h.setHandler(() =>
        jsonResponse({
          items: [makeConvSummary('thr_zombie_page2', 'mac_1', '2026-03-01T10:00:00.000Z')],
          has_more: false,
          next_cursor: null,
        }),
      );
      await h.fetches.fetchListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: true,
        cursor: 'srv_page_2',
        fenceToken: stalePage2AfterDeleteToken,
      });
      expect(await h.reader.listCachedConversations({ viewId: 'vip' })).toEqual([]);
    });

    it('skips message writes on a stale conversation response, confirms include_trash on 404, cleans merged thread aliases, and isolates throwing onNotFound (M2, M3, L2, L3, L5)', async () => {
      const h = await setup();

      // M2: Newer conversation has only [msg_kept]; stale older response also contains [msg_removed].
      const oldConvToken = h.env.core.fences.captureFetchToken();
      const newConvToken = h.env.core.fences.captureFetchToken();
      h.setHandler(() =>
        jsonResponse(
          makeConversation('thr_m2', 'mac_1', [
            makeConvMessage('msg_kept', 'thr_m2', 'mac_1', 'mfl_in', '2026-04-13T10:00:00.000Z'),
          ]),
        ),
      );
      await h.fetches.fetchConversation({ threadId: 'thr_m2', fenceToken: newConvToken });

      h.setHandler(() =>
        jsonResponse(
          makeConversation('thr_m2', 'mac_1', [
            makeConvMessage('msg_kept', 'thr_m2', 'mac_1', 'mfl_in', '2026-04-13T10:00:00.000Z'),
            makeConvMessage('msg_removed', 'thr_m2', 'mac_1', 'mfl_in', '2026-04-12T10:00:00.000Z'),
          ]),
        ),
      );
      const staleM2 = await h.fetches.fetchConversation({
        threadId: 'thr_m2',
        fenceToken: oldConvToken,
      });
      expect(staleM2.cacheWrite.committed).toBe(false);
      expect(await h.reader.readCachedMessage('msg_removed')).toBeNull();

      // M3: Thread moved to Trash returns 404 without include_trash, 200 with include_trash=true -> NOT evicted/fenced!
      await h.writer.upsertConversations([
        {
          threadId: 'thr_trash_only',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in'],
          latestAt: '2026-04-12T10:00:00.000Z',
          detail: makeConversation('thr_trash_only', 'mac_1', [
            makeConvMessage(
              'msg_trashed',
              'thr_trash_only',
              'mac_1',
              'mfl_in',
              '2026-04-12T10:00:00.000Z',
            ),
          ]),
        },
      ]);
      const preTrashToken = h.env.core.fences.captureFetchToken();
      h.setHandler((url) => {
        if (
          url.pathname === '/api/v1/mail/conversations/thr_trash_only' &&
          url.searchParams.get('include_trash') === 'true'
        ) {
          return jsonResponse(
            makeConversation('thr_trash_only', 'mac_1', [
              makeConvMessage(
                'msg_trashed',
                'thr_trash_only',
                'mac_1',
                'mfl_trash',
                '2026-04-12T10:00:00.000Z',
              ),
            ]),
            { headers: { [LATEST_SEQ_HEADER]: '801' } },
          );
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      const trash404 = await h.fetches.fetchConversation({
        threadId: 'thr_trash_only',
        includeTrash: false,
      });
      expect(trash404).toMatchObject({ conversation: null, notFound: true, latestSeq: '801' });
      expect(h.env.core.fences.isIdFenced('mail', 'thr_trash_only', preTrashToken)).toBe(false);
      const cachedTrash = await h.reader.readCachedConversation('thr_trash_only');
      expect(cachedTrash?.folderIds).toEqual(['mfl_trash']);
      expect(cachedTrash?.primaryFolderId).toBe('mfl_trash');

      // L2: A throwing onNotFound callback STILL completes eviction & fencing.
      await h.writer.upsertConversations([
        {
          threadId: 'thr_throw_cb',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in'],
          latestAt: '2026-04-12T10:00:00.000Z',
          detail: makeConversation('thr_throw_cb', 'mac_1', [
            makeConvMessage(
              'msg_throw_cb',
              'thr_throw_cb',
              'mac_1',
              'mfl_in',
              '2026-04-12T10:00:00.000Z',
            ),
          ]),
        },
      ]);
      h.setHandler(() => jsonResponse({ detail: 'Not Found' }, { status: 404 }));
      const throwCbRes = await h.fetches.fetchConversation({
        threadId: 'thr_throw_cb',
        includeTrash: true,
        onNotFound: () => {
          throw new Error('UI callback boom');
        },
      });
      expect(throwCbRes.notFound).toBe(true);
      expect(await h.reader.readCachedConversation('thr_throw_cb')).toBeNull();
      expect(h.backgroundErrors.length).toBeGreaterThanOrEqual(1);

      // L3: Single message 404 prunes the deleted message from mail_cached_conversations.detail_json.
      await h.writer.upsertConversations([
        {
          threadId: 'thr_l3',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in'],
          latestAt: '2026-04-12T10:00:00.000Z',
          detail: makeConversation('thr_l3', 'mac_1', [
            makeConvMessage('msg_l3_gone', 'thr_l3', 'mac_1', 'mfl_in', '2026-04-12T10:00:00.000Z'),
            makeConvMessage('msg_l3_stay', 'thr_l3', 'mac_1', 'mfl_in', '2026-04-11T10:00:00.000Z'),
          ]),
        },
      ]);
      await h.writer.upsertMessages([
        {
          messageId: 'msg_l3_gone',
          threadId: 'thr_l3',
          accountId: 'mac_1',
          folderId: 'mfl_in',
          dateIso: '2026-04-12T10:00:00.000Z',
          detail: makeMessageDetail(
            'msg_l3_gone',
            'thr_l3',
            'mac_1',
            'mfl_in',
            '2026-04-12T10:00:00.000Z',
          ),
        },
      ]);
      const msgL3Res = await h.fetches.fetchMessageDetail({ messageId: 'msg_l3_gone' });
      expect(msgL3Res.notFound).toBe(true);
      expect((await h.reader.readConversation('thr_l3'))?.messages?.map((m) => m.id)).toEqual([
        'msg_l3_stay',
      ]);

      // L5: Merged thread alias (GET /conversations/thr_old returns id: thr_merged) removes obsolete thr_old row.
      await h.writer.upsertConversations([
        {
          threadId: 'thr_old_alias',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in'],
          latestAt: '2026-04-12T10:00:00.000Z',
          summary: makeConvSummary('thr_old_alias', 'mac_1', '2026-04-12T10:00:00.000Z'),
        },
      ]);
      h.setHandler(() =>
        jsonResponse(
          makeConversation('thr_merged_target', 'mac_1', [
            makeConvMessage(
              'msg_merged',
              'thr_merged_target',
              'mac_1',
              'mfl_in',
              '2026-04-13T10:00:00.000Z',
            ),
          ]),
        ),
      );
      await h.fetches.fetchConversation({ threadId: 'thr_old_alias' });
      expect(await h.reader.readCachedConversation('thr_old_alias')).toBeNull();
      expect(await h.reader.readCachedConversation('thr_merged_target')).not.toBeNull();
    });

    it('blocks orphan safe-HTML save on folder delete without caller parent IDs, protects against transient inline-image failures, preserves 2xx parse errors, and reports partial chunk commits (M4, M5, L1, L6, L7)', async () => {
      const h = await setup();

      // M4: fetchMessageHtml called with NO parent IDs while folder delete evicts the message row mid-flight.
      await h.writer.upsertMessages([
        {
          messageId: 'msg_m4_no_parents',
          threadId: 'thr_m4',
          accountId: 'mac_1',
          folderId: 'mfl_m4_gone',
          dateIso: '2026-04-13T10:00:00.000Z',
          detail: makeMessageDetail(
            'msg_m4_no_parents',
            'thr_m4',
            'mac_1',
            'mfl_m4_gone',
            '2026-04-13T10:00:00.000Z',
          ),
        },
      ]);
      const m4Entered = createDeferred<void>();
      const releaseM4 = createDeferred<Response>();
      h.setHandler(() => {
        m4Entered.resolve();
        return releaseM4.promise;
      });
      const pM4 = h.fetches.fetchMessageHtml({
        messageId: 'msg_m4_no_parents',
        loadRemote: false,
      });
      await m4Entered.promise;
      await h.writer.evictByFolder('mfl_m4_gone', { fence: true });
      releaseM4.resolve(jsonResponse(makeRawHtmlResource('msg_m4_no_parents')));
      const m4Res = await pM4;
      expect(m4Res.cacheWrite.committed).toBe(false);
      expect(m4Res.cacheWrite.rejectedReason).toBe('fenced');
      expect(await h.reader.readSafeHtml('msg_m4_no_parents')).toBeNull();
      expect(
        await h.env.cache.getValue(mailHtmlCacheKey('usr_mail_fetch', 'msg_m4_no_parents')),
      ).toBeNull();

      // M5: Transient 503 on inline cid: image skips persistence (preserving complete cached copy),
      // while permanent 404 on inline cid: image still saves.
      await h.writer.saveSafeHtml(
        'msg_m5_transient',
        makeSafeHtmlDoc('msg_m5_transient', '<p>Complete cached M5</p>'),
      );
      h.setHandler((url) => {
        if (url.pathname === '/api/v1/mail/messages/msg_m5_transient/html') {
          return jsonResponse(
            makeRawHtmlResource('msg_m5_transient', {
              html: '<p><img src="/api/v1/mail/messages/msg_m5_transient/inline?cid=pic"></p>',
              inline_images: [
                { content_id: 'pic', url: '/api/v1/mail/messages/msg_m5_transient/inline?cid=pic' },
              ],
            }),
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_m5_transient/inline') {
          return new Response('temporary failure', { status: 503 });
        }
        if (url.pathname === '/api/v1/mail/messages/msg_m5_perm404/html') {
          return jsonResponse(
            makeRawHtmlResource('msg_m5_perm404', {
              html: '<p><img src="/api/v1/mail/messages/msg_m5_perm404/inline?cid=missing"></p>',
              inline_images: [
                {
                  content_id: 'missing',
                  url: '/api/v1/mail/messages/msg_m5_perm404/inline?cid=missing',
                },
              ],
            }),
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_m5_perm404/inline') {
          return new Response('not found', { status: 404 });
        }
        if (url.pathname === '/api/v1/mail/messages/msg_l6_badjson/html') {
          return new Response('not-valid-json{', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return jsonResponse({ detail: 'Not Found' }, { status: 404 });
      });

      const transientRes = await h.fetches.fetchMessageHtml({
        messageId: 'msg_m5_transient',
        loadRemote: false,
      });
      expect(transientRes.hasUnresolvedInlineImages).toBe(true);
      expect(transientRes.cacheWrite.committed).toBe(false);
      expect((await h.reader.readSafeHtml('msg_m5_transient'))?.html).toBe(
        '<p>Complete cached M5</p>',
      );

      const permSkipRes = await h.fetches.fetchMessageHtml({
        messageId: 'msg_m5_perm404',
        loadRemote: false,
      });
      expect(permSkipRes.hasUnresolvedInlineImages).toBe(false);
      expect(permSkipRes.cacheWrite.committed).toBe(true);

      // L6: 200 response with invalid JSON rethrows original SyntaxError (NOT MailRequestError(200)).
      let badJsonErr: unknown;
      try {
        await h.fetches.fetchMessageHtml({ messageId: 'msg_l6_badjson', loadRemote: false });
      } catch (err) {
        badJsonErr = err;
      }
      expect(badJsonErr).not.toBeInstanceOf(MailRequestError);
      expect(badJsonErr).toMatchObject({ name: 'SyntaxError' });

      // L1: Older folder 404 does NOT evict a folder loaded by a newer list fetch.
      const oldFolder404Token = h.env.core.fences.captureFetchToken();
      const newFolderOkToken = h.env.core.fences.captureFetchToken();
      h.setHandler(() =>
        jsonResponse({
          items: [makeConvSummary('thr_l1_keep', 'mac_1', '2026-04-13T10:00:00.000Z')],
          has_more: false,
          next_cursor: null,
        }),
      );
      await h.fetches.fetchListPage({
        selection: { kind: 'folder', id: 'mfl_l1' },
        grouping: true,
        fenceToken: newFolderOkToken,
      });
      h.setHandler(() => jsonResponse({ detail: 'Not Found' }, { status: 404 }));
      await expect(
        h.fetches.fetchListPage({
          selection: { kind: 'folder', id: 'mfl_l1' },
          grouping: true,
          fenceToken: oldFolder404Token,
        }),
      ).rejects.toMatchObject({ name: 'MailRequestError', status: 404 });
      expect(await h.reader.readCachedConversation('thr_l1_keep')).not.toBeNull();

      // L7: Partial chunked write that commits chunk 1 and hits disk_full on chunk 2 reports committed: true + skipReason.
      h.setHandler(() =>
        jsonResponse({
          items: [
            makeConvSummary('thr_l7_1', 'mac_1', '2026-04-13T10:00:00.000Z'),
            makeConvSummary('thr_l7_2', 'mac_1', '2026-04-13T09:00:00.000Z'),
          ],
          has_more: false,
          next_cursor: null,
        }),
      );
      const nextTxNum = h.env.sqlite.getTransactionCount() + 2;
      h.env.sqlite.failOnTransactionNumber(nextTxNum, makeSqliteFullError());
      const partialRes = await h.fetches.fetchListPage({
        selection: { kind: 'folder', id: 'mfl_l7' },
        grouping: true,
        chunkSize: 1,
      });
      expect(partialRes.cacheWrite.committed).toBe(true);
      expect(partialRes.cacheWrite.writtenCount).toBe(1);
      expect(partialRes.cacheWrite.skipReason).toBe('disk_full');
      expect(partialRes.cacheWrite.status).toBe('skipped');
    });

    it('strips stale views, decrements message_count, evicts empty parent conversations, and blocks stale conversation fetches after message 404 (Standards #1)', async () => {
      const h = await setup();

      // 1. Multi-message thread: message 404 strips stale detail.views, decrements summary & detail
      //    message_count, prunes unused folder link, and advances thread write epoch.
      await h.writer.upsertConversations([
        {
          threadId: 'thr_m404_multi',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in', 'mfl_sent'],
          latestAt: '2026-04-12T10:00:00.000Z',
          summary: makeConvSummary('thr_m404_multi', 'mac_1', '2026-04-12T10:00:00.000Z', {
            message_count: 2,
          }),
          detail: {
            ...makeConversation('thr_m404_multi', 'mac_1', [
              makeConvMessage(
                'msg_m404_gone',
                'thr_m404_multi',
                'mac_1',
                'mfl_in',
                '2026-04-12T10:00:00.000Z',
              ),
              makeConvMessage(
                'msg_m404_stay',
                'thr_m404_multi',
                'mac_1',
                'mfl_sent',
                '2026-04-11T10:00:00.000Z',
              ),
            ]),
            views: ['vip', 'notifications'],
            message_count: 2,
          } as MailConversation,
        },
      ]);
      await h.writer.upsertMessages([
        {
          messageId: 'msg_m404_gone',
          threadId: 'thr_m404_multi',
          accountId: 'mac_1',
          folderId: 'mfl_in',
          dateIso: '2026-04-12T10:00:00.000Z',
          detail: makeMessageDetail(
            'msg_m404_gone',
            'thr_m404_multi',
            'mac_1',
            'mfl_in',
            '2026-04-12T10:00:00.000Z',
          ),
        },
      ]);

      const staleConvToken = h.env.core.fences.captureFetchToken();
      h.setHandler(() => jsonResponse({ detail: 'Not Found' }, { status: 404 }));

      const multi404 = await h.fetches.fetchMessageDetail({ messageId: 'msg_m404_gone' });
      expect(multi404.notFound).toBe(true);

      const patchedConv = await h.reader.readCachedConversation<
        MailConversationSummary,
        MailConversation & { readonly message_count?: number }
      >('thr_m404_multi');
      expect(patchedConv).not.toBeNull();
      expect(patchedConv?.primaryFolderId).toBe('mfl_sent');
      expect(patchedConv?.folderIds).toEqual(['mfl_sent']);
      expect(patchedConv?.summary?.message_count).toBe(1);
      expect(patchedConv?.detail?.views).toBeUndefined();
      expect(patchedConv?.detail?.message_count).toBe(1);
      expect(patchedConv?.detail?.messages?.map((m) => m.id)).toEqual(['msg_m404_stay']);

      // Stale pre-404 conversation fetch MUST be rejected by the thread write epoch!
      expect(h.writeEpoch.isThreadStale('thr_m404_multi', staleConvToken)).toBe(true);
      h.setHandler(() =>
        jsonResponse(
          makeConversation('thr_m404_multi', 'mac_1', [
            makeConvMessage(
              'msg_m404_gone',
              'thr_m404_multi',
              'mac_1',
              'mfl_in',
              '2026-04-12T10:00:00.000Z',
            ),
            makeConvMessage(
              'msg_m404_stay',
              'thr_m404_multi',
              'mac_1',
              'mfl_sent',
              '2026-04-11T10:00:00.000Z',
            ),
          ]),
        ),
      );
      const staleFetchRes = await h.fetches.fetchConversation({
        threadId: 'thr_m404_multi',
        fenceToken: staleConvToken,
      });
      expect(staleFetchRes.cacheWrite.skippedStaleCount).toBe(1);
      expect(
        (await h.reader.readConversation('thr_m404_multi'))?.messages?.map((m) => m.id),
      ).toEqual(['msg_m404_stay']);

      // 2. Last-message 404 evicts the parent conversation row completely and records thread epoch.
      await h.writer.upsertConversations([
        {
          threadId: 'thr_m404_last',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_in',
          folderIds: ['mfl_in'],
          viewIds: ['vip'],
          latestAt: '2026-04-12T10:00:00.000Z',
          summary: makeConvSummary('thr_m404_last', 'mac_1', '2026-04-12T10:00:00.000Z', {
            message_count: 1,
          }),
          detail: makeConversation('thr_m404_last', 'mac_1', [
            makeConvMessage(
              'msg_m404_only',
              'thr_m404_last',
              'mac_1',
              'mfl_in',
              '2026-04-12T10:00:00.000Z',
            ),
          ]),
        },
      ]);
      await h.writer.upsertMessages([
        {
          messageId: 'msg_m404_only',
          threadId: 'thr_m404_last',
          accountId: 'mac_1',
          folderId: 'mfl_in',
          dateIso: '2026-04-12T10:00:00.000Z',
          detail: makeMessageDetail(
            'msg_m404_only',
            'thr_m404_last',
            'mac_1',
            'mfl_in',
            '2026-04-12T10:00:00.000Z',
          ),
        },
      ]);

      const staleLastToken = h.env.core.fences.captureFetchToken();
      h.setHandler(() => jsonResponse({ detail: 'Not Found' }, { status: 404 }));
      const last404 = await h.fetches.fetchMessageDetail({ messageId: 'msg_m404_only' });
      expect(last404.notFound).toBe(true);
      expect(await h.reader.readCachedConversation('thr_m404_last')).toBeNull();
      expect(h.writeEpoch.isThreadStale('thr_m404_last', staleLastToken)).toBe(true);
    });
  });
});
