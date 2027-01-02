/** @jest-environment node */
import { LATEST_SEQ_HEADER } from '@outpost/api-client';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '../../auth/capabilities';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  MAIL_CACHED_ACCOUNTS_KEY,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT,
  SHORT_BUDGET_NEWEST_MESSAGE_LIMIT,
  mailFolderBackfillStateKey,
  mailHtmlCacheKey,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
  type MailAccountResource,
  type MailConversation,
  type MailConversationMessage,
  type MailConversationSummary,
  type MailFolderResource,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailViewResource,
} from '../../mail/domain';
import { DEFAULT_BLOCKED_CSP } from '../../mail/html-pipeline';
import { createDiskFullGuard } from '../../storage/disk-full';
import { readCacheValue } from '../core/cache-values';
import {
  createDeferred,
  createStoreCoreTestContext,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createMailFetchOperations, type MailFetchOperations } from './mail-fetch';
import {
  createMailPrefetchOperations,
  type MailBackgroundPrefetchStepEvent,
  type MailPrefetchOperations,
} from './mail-prefetch';
import { createMailReader, type MailReader } from './mail-reads';
import { createMailSearchIndexer, type MailSearchIndexer } from './mail-search-index';
import { createMailSqliteWriter, type MailSqliteWriter } from './mail-sqlite';
import { createMailWriteEpochTracker, type MailWriteEpochTracker } from './mail-write-epoch';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function jsonResponse(
  body: unknown,
  init?: { readonly status?: number; readonly seq?: string | number },
): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (init?.seq !== undefined) {
    headers[LATEST_SEQ_HEADER] = String(init.seq);
  }
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers,
  });
}

function makeSqliteFullError(): Error {
  return Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
    code: 'SQLITE_FULL',
    errcode: 13,
  });
}

function makeAccount(
  id: string,
  localCopyWindow: MailAccountResource['local_copy_window'] = '90d',
): MailAccountResource {
  return {
    id,
    email: `${id}@example.test`,
    display_name: `Account ${id}`,
    provider: 'imap',
    include_in_all_inboxes: true,
    local_copy_window: localCopyWindow,
    state: 'connected',
  } as unknown as MailAccountResource;
}

function makeFolder(
  id: string,
  accountId: string,
  role: string,
  displayName = role,
  selectable = true,
): MailFolderResource {
  return {
    id,
    account_id: accountId,
    role,
    display_name: displayName,
    selectable,
    unread_count: 1,
    total_count: 5,
  } as unknown as MailFolderResource;
}

function makeView(
  id: string,
  name: string,
  kind: 'builtin' | 'rule' = 'builtin',
  overrides?: Partial<MailViewResource>,
): MailViewResource {
  return {
    id,
    name,
    kind,
    hidden: false,
    unread_conversations: 1,
    unread_messages: 1,
    total_conversations: 2,
    total_messages: 2,
    supports_overrides: kind === 'builtin',
    ...overrides,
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
    is_read: false,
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

function makeSafeHtmlPayload(id: string, htmlBody = `<p>Safe ${id}</p>`) {
  return {
    id,
    html: `<!DOCTYPE html><html><head></head><body>${htmlBody}</body></html>`,
    content_security_policy: DEFAULT_BLOCKED_CSP,
    remote_content_blocked: true,
    blocked_remote_count: 1,
    inline_images: [],
    remote_images_loaded: false,
    remote_image_count: 1,
    sender_address: 'sender@example.test',
    sender_always_loads: false,
  };
}

function makeUnsafeRemoteProxyHtmlPayload(id: string) {
  return {
    id,
    html: '<!DOCTYPE html><html><body><img src="/api/v1/mail/remote-image?u=https://x.test/a.png&amp;sig=signed24h"/></body></html>',
    content_security_policy: "default-src 'none'; img-src data: 'self'; script-src 'none'",
    remote_content_blocked: false,
    blocked_remote_count: 0,
    inline_images: [],
    remote_images_loaded: true,
    remote_image_count: 1,
    sender_address: 'trusted@example.test',
    sender_always_loads: true,
  };
}

type FetchHandler = (url: URL, init?: RequestInit) => Promise<Response> | Response;

interface MailPrefetchTestEnv {
  readonly harness: StoreCoreTestContext;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly reader: MailReader;
  readonly sqlite: MailSqliteWriter;
  readonly searchIndexer: MailSearchIndexer;
  readonly fetches: MailFetchOperations;
  readonly prefetch: MailPrefetchOperations;
  readonly getPreferencesSpy: jest.Mock<Promise<AppPreferencesSnapshot>, []>;
  readonly setFetchHandler: (handler: FetchHandler) => void;
  readonly cleanup: () => Promise<void>;
}

async function createMailPrefetchEnv(options?: {
  readonly capabilities?: CapabilitySource;
  readonly preferences?: Partial<AppPreferencesSnapshot>;
  readonly fetchHandler?: FetchHandler;
  readonly onTransactionStart?: (txNumber: number) => void;
}): Promise<MailPrefetchTestEnv> {
  let activeHandler: FetchHandler =
    options?.fetchHandler ??
    (() => jsonResponse({ items: [], has_more: false, next_cursor: null }));

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return activeHandler(new URL(rawUrl), init);
  };

  const harness = await createStoreCoreTestContext({
    fetchImpl,
    capabilities: options?.capabilities ?? ['mail'],
    preferences: options?.preferences,
    onTransactionStart: options?.onTransactionStart,
  });

  const getPreferencesSpy = jest.fn(() => harness.ctx.getPreferences());
  const writeEpoch = createMailWriteEpochTracker();
  const sqliteCtx = { core: harness.core, userId: harness.scope.userId, writeEpoch };
  const reader = createMailReader(sqliteCtx);
  const sqlite = createMailSqliteWriter(sqliteCtx);
  const searchIndexer = createMailSearchIndexer(sqliteCtx);
  const fetches = createMailFetchOperations({
    core: harness.core,
    userId: harness.scope.userId,
    writeEpoch,
    apiClient: harness.apiClient,
    backgroundApiClient: harness.backgroundApiClient,
    httpTransport: harness.ctx.httpTransport,
    getCapabilities: harness.ctx.getCapabilities,
  });
  const prefetch = createMailPrefetchOperations({
    core: harness.core,
    userId: harness.scope.userId,
    writeEpoch,
    apiClient: harness.apiClient,
    backgroundApiClient: harness.backgroundApiClient,
    fetches,
    reader,
    sqlite,
    searchIndexer,
    getCapabilities: harness.ctx.getCapabilities,
    getPreferences: getPreferencesSpy,
  });

  return {
    harness,
    writeEpoch,
    reader,
    sqlite,
    searchIndexer,
    fetches,
    prefetch,
    getPreferencesSpy,
    setFetchHandler: (next) => {
      activeHandler = next;
    },
    cleanup: () => harness.cleanup(),
  };
}

describe('stores.mail background prefetch (prefetchBackground, #1786)', () => {
  it('resolves per-account Local-Copy Window days and cutoffs (30d, 90d default, 1y, all -> 365d)', () => {
    expect(DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS).toBe(90);
    expect(MOBILE_MAIL_PREFETCH_MAX_DAYS).toBe(365);
    expect(resolveMobileMailPrefetchWindowDays('30d')).toBe(30);
    expect(resolveMobileMailPrefetchWindowDays('90d')).toBe(90);
    expect(resolveMobileMailPrefetchWindowDays(undefined)).toBe(90);
    expect(resolveMobileMailPrefetchWindowDays('1y')).toBe(365);
    expect(resolveMobileMailPrefetchWindowDays('all')).toBe(365);
    expect(resolveMobileMailPrefetchCutoffMs('30d', NOW)).toBe(NOW - 30 * DAY_MS);
    expect(resolveMobileMailPrefetchCutoffMs('90d', NOW)).toBe(NOW - 90 * DAY_MS);
    expect(resolveMobileMailPrefetchCutoffMs('1y', NOW)).toBe(NOW - 365 * DAY_MS);
    expect(resolveMobileMailPrefetchCutoffMs('all', NOW)).toBe(NOW - 365 * DAY_MS);
  });

  it('cold headless wake reads mail_conversation_grouping and mail_hidden_views from ctx.getPreferences() with zero QueryClient, emits incremental onStep payloads with latestSeq for all 10 metadata endpoints + Inbox + Mail Views, and honors explicit overrides', async () => {
    const recentIso = new Date(NOW - 1 * DAY_MS).toISOString();
    const requestedPaths: string[] = [];

    const env = await createMailPrefetchEnv({
      capabilities: ['mail', MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
      preferences: {
        mail_conversation_grouping: false,
        mail_hidden_views: ['newsletters'],
      },
      fetchHandler: (url) => {
        requestedPaths.push(`${url.pathname}${url.search}`);
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] }, { seq: 101 });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse(
            { items: [makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox')] },
            { seq: 102 },
          );
        }
        if (url.pathname === '/api/v1/mail/views') {
          return jsonResponse(
            {
              items: [
                makeView('newsletters', 'Newsletters', 'builtin'),
                makeView('vip', 'VIP', 'builtin'),
                makeView('rule_finance', 'Finance', 'rule'),
              ],
            },
            { seq: 103 },
          );
        }
        if (url.pathname === '/api/v1/mail/follow-ups/counts') {
          return jsonResponse({ due_count: 2, waiting_count: 3 }, { seq: 104 });
        }
        if (url.pathname === '/api/v1/mail/snoozes/counts') {
          return jsonResponse({ conversation_count: 1, message_count: 4 }, { seq: 105 });
        }
        if (url.pathname === '/api/v1/mail/vips') {
          return jsonResponse(
            {
              items: [{ id: 'vip_1', email_address: 'boss@example.test' }],
              resolved_emails: ['boss@example.test'],
            },
            { seq: 106 },
          );
        }
        if (url.pathname === '/api/v1/mail/follow-ups') {
          return jsonResponse(
            { due: [{ id: 'mfu_1' }], waiting: [], due_count: 1, waiting_count: 0 },
            { seq: 107 },
          );
        }
        if (url.pathname === '/api/v1/mail/drafts/view') {
          return jsonResponse(
            { items: [{ id: 'drf_1' }], has_more: false, next_cursor: null, total_count: 1 },
            { seq: 108 },
          );
        }
        if (url.pathname === '/api/v1/mail/scheduled') {
          return jsonResponse(
            { items: [{ id: 'sch_1' }], has_more: false, next_cursor: null, total_count: 1 },
            { seq: 109 },
          );
        }
        if (url.pathname === '/api/v1/mail/outbox') {
          return jsonResponse({ items: [{ id: 'obx_1', subject: 'Queued' }] }, { seq: 110 });
        }
        if (url.pathname === '/api/v1/mail/messages') {
          return jsonResponse(
            {
              items: [makeMessageSummary('msg_flat_1', 'thr_1', 'acc_1', 'fld_inbox', recentIso)],
              has_more: false,
              next_cursor: null,
            },
            { seq: 111 },
          );
        }
        if (url.pathname === '/api/v1/mail/views/vip/messages') {
          return jsonResponse(
            {
              items: [
                makeMessageSummary('msg_vip_1', 'thr_vip', 'acc_1', 'fld_inbox', recentIso, {
                  views: ['vip'],
                }),
              ],
              has_more: false,
              next_cursor: null,
            },
            { seq: 112 },
          );
        }
        if (url.pathname === '/api/v1/mail/views/rule_finance/messages') {
          return jsonResponse(
            {
              items: [
                makeMessageSummary('msg_fin_1', 'thr_fin', 'acc_1', 'fld_inbox', recentIso, {
                  views: ['rule_finance'],
                }),
              ],
              has_more: false,
              next_cursor: null,
            },
            { seq: 113 },
          );
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          return jsonResponse({ items: [], has_more: false, next_cursor: null }, { seq: 114 });
        }
        return jsonResponse({ error: 'not found' }, { status: 404 });
      },
    });

    try {
      const steps: MailBackgroundPrefetchStepEvent[] = [];
      const res = await env.prefetch.prefetchBackground({
        budget: 'short',
        now: () => NOW,
        onStep: (event) => {
          steps.push(event);
        },
      });

      expect(res.stoppedOnDiskFull).toBe(false);
      expect(res.aborted).toBe(false);
      expect(res.staleGeneration).toBe(false);
      expect(res.failedSteps).toEqual([]);
      expect(res.mailViewsPrefetched).toBe(2);
      expect(env.getPreferencesSpy).toHaveBeenCalledTimes(1);

      // Flat Inbox & flat visible Mail Views were fetched; hidden `newsletters` was skipped!
      expect(
        requestedPaths.some((p) => p.startsWith('/api/v1/mail/messages?view=all_inboxes')),
      ).toBe(true);
      expect(requestedPaths.some((p) => p.startsWith('/api/v1/mail/views/vip/messages'))).toBe(
        true,
      );
      expect(
        requestedPaths.some((p) => p.startsWith('/api/v1/mail/views/rule_finance/messages')),
      ).toBe(true);
      expect(requestedPaths.some((p) => p.includes('/views/newsletters/'))).toBe(false);

      // Every metadata endpoint + Inbox + visible Mail Views emitted incremental onStep events with latestSeq.
      const stepSeqByKey = new Map<string, string | null>();
      for (const s of steps) {
        const key = s.kind === 'mail_view_page' ? `${s.kind}:${s.viewId}` : s.kind;
        stepSeqByKey.set(key, s.latestSeq);
      }
      expect(stepSeqByKey.get('accounts')).toBe('101');
      expect(stepSeqByKey.get('folders')).toBe('102');
      expect(stepSeqByKey.get('views')).toBe('103');
      expect(stepSeqByKey.get('follow_up_counts')).toBe('104');
      expect(stepSeqByKey.get('snooze_counts')).toBe('105');
      expect(stepSeqByKey.get('vips')).toBe('106');
      expect(stepSeqByKey.get('follow_ups')).toBe('107');
      expect(stepSeqByKey.get('drafts_view')).toBe('108');
      expect(stepSeqByKey.get('scheduled')).toBe('109');
      expect(stepSeqByKey.get('outbox')).toBe('110');
      expect(stepSeqByKey.get('inbox_page')).toBe('111');
      expect(stepSeqByKey.get('mail_view_page:vip')).toBe('112');
      expect(stepSeqByKey.get('mail_view_page:rule_finance')).toBe('113');

      const inboxStep = steps.find((s) => s.kind === 'inbox_page');
      expect(inboxStep).toMatchObject({
        kind: 'inbox_page',
        grouping: false,
        sort: 'default',
        latestSeq: '111',
      });

      // All 10 metadata keys persisted to SQLite.
      expect(await env.reader.readAccounts()).toHaveLength(1);
      expect(await env.reader.readFolders()).toHaveLength(1);
      expect(await env.reader.readViews()).toHaveLength(3);
      expect(await env.reader.readFollowUpCounts()).toEqual({ due_count: 2, waiting_count: 3 });
      expect(await env.reader.readSnoozeCounts()).toEqual({
        conversation_count: 1,
        message_count: 4,
      });
      expect((await env.reader.readVips())?.resolved_emails).toEqual(['boss@example.test']);
      expect((await env.reader.readFollowUps())?.due_count).toBe(1);
      expect((await env.reader.readDraftsView())?.total_count).toBe(1);
      expect((await env.reader.readScheduled())?.total_count).toBe(1);
      expect(await env.reader.readOutbox()).toHaveLength(1);

      // Flat Mail View links persisted in mail_cached_message_views!
      const cachedVipMsgs = await env.reader.listCachedMessages({ viewId: 'vip' });
      expect(cachedVipMsgs.map((m) => m.messageId)).toEqual(['msg_vip_1']);
      const cachedFinMsgs = await env.reader.listCachedMessages({ viewId: 'rule_finance' });
      expect(cachedFinMsgs.map((m) => m.messageId)).toEqual(['msg_fin_1']);

      // Explicit overrides skip calling ctx.getPreferences() and override both grouping and hidden views.
      requestedPaths.length = 0;
      env.getPreferencesSpy.mockClear();
      env.setFetchHandler((url) => {
        requestedPaths.push(`${url.pathname}${url.search}`);
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [] });
        }
        if (url.pathname === '/api/v1/mail/views') {
          return jsonResponse({
            items: [
              makeView('vip', 'VIP', 'builtin'),
              makeView('newsletters', 'Newsletters', 'builtin'),
            ],
          });
        }
        if (url.pathname === '/api/v1/mail/views/newsletters/conversations') {
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        return jsonResponse({ items: [] });
      });

      const overrideRes = await env.prefetch.prefetchBackground({
        budget: 'short',
        isGrouped: true,
        hiddenMailViews: ['vip'],
        now: NOW,
      });
      expect(overrideRes.mailViewsPrefetched).toBe(1);
      expect(env.getPreferencesSpy).not.toHaveBeenCalled();
      expect(
        requestedPaths.some((p) => p.startsWith('/api/v1/mail/conversations?view=all_inboxes')),
      ).toBe(true);
      expect(
        requestedPaths.some((p) => p.startsWith('/api/v1/mail/views/newsletters/conversations')),
      ).toBe(true);
      expect(requestedPaths.some((p) => p.includes('/views/vip/'))).toBe(false);
    } finally {
      await env.cleanup();
    }
  });

  it('enforces fair multi-account Inbox-first folder ordering, per-account Local-Copy Window caps (30d vs all->365d), and ADR-0034 safe-HTML rejection', async () => {
    const recentIso = new Date(NOW - 5 * DAY_MS).toISOString();
    const withinYearIso = new Date(NOW - 200 * DAY_MS).toISOString();
    const overYearIso = new Date(NOW - 400 * DAY_MS).toISOString();
    const over30dIso = new Date(NOW - 45 * DAY_MS).toISOString();

    const scannedFoldersInOrder: string[] = [];

    const convDetails: Record<
      string,
      {
        accountId: string;
        folderId: string;
        msgId: string;
        dateIso: string;
        unsafeHtml?: boolean;
        noHtml?: boolean;
      }
    > = {
      thr_all_inbox: {
        accountId: 'acc_all',
        folderId: 'fld_all_inbox',
        msgId: 'msg_all_inbox',
        dateIso: recentIso,
      },
      thr_all_archive: {
        accountId: 'acc_all',
        folderId: 'fld_all_archive',
        msgId: 'msg_all_archive',
        dateIso: withinYearIso,
        unsafeHtml: true,
      },
      thr_30d_inbox: {
        accountId: 'acc_30d',
        folderId: 'fld_30d_inbox',
        msgId: 'msg_30d_inbox',
        dateIso: recentIso,
      },
      thr_30d_sent: {
        accountId: 'acc_30d',
        folderId: 'fld_30d_sent',
        msgId: 'msg_30d_sent',
        dateIso: recentIso,
        noHtml: true,
      },
    };

    const env = await createMailPrefetchEnv({
      fetchHandler: (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({
            items: [makeAccount('acc_all', 'all'), makeAccount('acc_30d', '30d')],
          });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({
            items: [
              // Deliberately scrambled order + non-selectable folder
              makeFolder('fld_all_trash', 'acc_all', 'trash', 'Trash'),
              makeFolder('fld_all_archive', 'acc_all', 'archive', 'Archive'),
              makeFolder('fld_all_noselect', 'acc_all', 'custom', 'Container', false),
              makeFolder('fld_all_inbox', 'acc_all', 'inbox', 'Inbox'),
              makeFolder('fld_30d_sent', 'acc_30d', 'sent', 'Sent'),
              makeFolder('fld_30d_inbox', 'acc_30d', 'inbox', 'Inbox'),
            ],
          });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          const cursor = url.searchParams.get('cursor');
          if (!folderId) {
            return jsonResponse({ items: [], has_more: false, next_cursor: null });
          }
          if (!cursor) {
            scannedFoldersInOrder.push(folderId);
          }
          if (folderId === 'fld_all_inbox') {
            return jsonResponse({
              items: [
                // Old pinned item MUST NOT halt pagination!
                makeConvSummary('thr_pinned_old', 'acc_all', overYearIso, {
                  latest_message_id: 'msg_pinned_old',
                  is_pinned: true,
                }),
                makeConvSummary('thr_all_inbox', 'acc_all', recentIso, {
                  latest_message_id: 'msg_all_inbox',
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          if (folderId === 'fld_all_archive') {
            if (!cursor) {
              return jsonResponse({
                items: [
                  makeConvSummary('thr_all_archive', 'acc_all', withinYearIso, {
                    latest_message_id: 'msg_all_archive',
                  }),
                ],
                has_more: true,
                next_cursor: 'cur_arch_p2',
              });
            }
            return jsonResponse({
              items: [
                makeConvSummary('thr_over_year', 'acc_all', overYearIso, {
                  latest_message_id: 'msg_over_year',
                }),
              ],
              has_more: true,
              next_cursor: 'cur_arch_p3_never_fetched',
            });
          }
          if (folderId === 'fld_30d_inbox') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_30d_inbox', 'acc_30d', recentIso, {
                  latest_message_id: 'msg_30d_inbox',
                }),
                makeConvSummary('thr_30d_too_old', 'acc_30d', over30dIso, {
                  latest_message_id: 'msg_30d_too_old',
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          if (folderId === 'fld_30d_sent') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_30d_sent', 'acc_30d', recentIso, {
                  latest_message_id: 'msg_30d_sent',
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        if (url.pathname.startsWith('/api/v1/mail/conversations/')) {
          const id = url.pathname.split('/').pop()!;
          const meta = convDetails[id];
          if (!meta) return jsonResponse({ detail: 'missing' }, { status: 404 });
          return jsonResponse(
            makeConversation(id, meta.accountId, [
              makeConvMessage(meta.msgId, id, meta.accountId, meta.folderId, meta.dateIso, {
                has_html: true,
              }),
            ]),
          );
        }
        if (url.pathname.endsWith('/html')) {
          const segments = url.pathname.split('/');
          const id = segments[segments.length - 2]!;
          const meta = Object.values(convDetails).find((v) => v.msgId === id);
          if (meta?.noHtml) {
            return jsonResponse({ detail: 'no html part' }, { status: 404 });
          }
          if (meta?.unsafeHtml) {
            return jsonResponse(makeUnsafeRemoteProxyHtmlPayload(id));
          }
          return jsonResponse(makeSafeHtmlPayload(id));
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          const entry = Object.entries(convDetails).find(([, v]) => v.msgId === id);
          if (!entry) return jsonResponse({ detail: 'missing' }, { status: 404 });
          const [thrId, meta] = entry;
          return jsonResponse(
            makeMessageDetail(id, thrId, meta.accountId, meta.folderId, meta.dateIso, {
              has_html: true,
            }),
          );
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      const res = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });

      expect(res.stoppedOnDiskFull).toBe(false);
      expect(res.failedSteps).toEqual([]);
      expect(res.accountsProcessed).toBe(2);

      // Fair Inbox-first ordering: BOTH accounts' Inboxes come before ANY non-Inbox folder;
      // non-selectable container skipped; trash comes after archive.
      expect(scannedFoldersInOrder).toEqual([
        'fld_all_inbox',
        'fld_30d_inbox',
        'fld_all_archive',
        'fld_all_trash',
        'fld_30d_sent',
      ]);

      // Local-Copy Window enforcement: 200d within 365d cap cached; 400d and 45d (for 30d account) skipped.
      expect((await env.reader.readCachedConversation('thr_all_inbox'))?.detail).toBeTruthy();
      expect((await env.reader.readCachedConversation('thr_all_archive'))?.detail).toBeTruthy();
      expect((await env.reader.readCachedConversation('thr_30d_inbox'))?.detail).toBeTruthy();
      expect((await env.reader.readCachedConversation('thr_30d_sent'))?.detail).toBeTruthy();
      expect(await env.reader.readCachedConversation('thr_over_year')).toBeNull();
      expect(await env.reader.readCachedConversation('thr_30d_too_old')).toBeNull();

      // Safe HTML persisted for blocked responses; signed proxy HTML refused and counted;
      // 404 /html did not fail or evict msg_30d_sent.
      expect((await env.reader.readSafeHtml('msg_all_inbox'))?.html).toContain(
        'Safe msg_all_inbox',
      );
      expect((await env.reader.readSafeHtml('msg_30d_inbox'))?.html).toContain(
        'Safe msg_30d_inbox',
      );
      expect(await env.reader.readSafeHtml('msg_all_archive')).toBeNull();
      expect(res.skippedUnsafeHtmlCount).toBe(1);
      expect(res.safeHtmlCached).toBe(2);
      expect((await env.reader.readCachedMessage('msg_30d_sent'))?.detail).toBeTruthy();
    } finally {
      await env.cleanup();
    }
  });

  it('preserves existing Mail View links for Drafts/Trash/Spam via skipAuthoritativeEmptyViews while authoritatively clearing Inbox view links when mail_view_summaries is enabled', async () => {
    const recentIso = new Date(NOW - 1 * DAY_MS).toISOString();
    const convFetchQueries: Record<string, string> = {};

    const env = await createMailPrefetchEnv({
      capabilities: ['mail', MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
      fetchHandler: (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({
            items: [
              makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox'),
              makeFolder('fld_drafts', 'acc_1', 'drafts', 'Drafts'),
              makeFolder('fld_trash', 'acc_1', 'trash', 'Trash'),
              makeFolder('fld_spam', 'acc_1', 'spam', 'Spam'),
            ],
          });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          if (folderId === 'fld_inbox') {
            // Omitted `views` in Inbox with mail_view_summaries -> authoritative empty clear!
            return jsonResponse({
              items: [
                makeConvSummary('thr_inbox', 'acc_1', recentIso, {
                  latest_message_id: 'msg_inbox',
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          if (folderId === 'fld_drafts') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_draft', 'acc_1', recentIso, {
                  latest_message_id: 'msg_draft',
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          if (folderId === 'fld_trash') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_trash', 'acc_1', recentIso, {
                  latest_message_id: 'msg_trash',
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          if (folderId === 'fld_spam') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_spam', 'acc_1', recentIso, { latest_message_id: 'msg_spam' }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        if (url.pathname.startsWith('/api/v1/mail/conversations/')) {
          const id = url.pathname.split('/').pop()!;
          convFetchQueries[id] = url.search;
          const folderById: Record<string, string> = {
            thr_inbox: 'fld_inbox',
            thr_draft: 'fld_drafts',
            thr_trash: 'fld_trash',
            thr_spam: 'fld_spam',
          };
          const msgId = `msg_${id.replace(/^thr_/, '')}`;
          return jsonResponse(
            makeConversation(id, 'acc_1', [
              makeConvMessage(msgId, id, 'acc_1', folderById[id]!, recentIso, { has_html: false }),
            ]),
          );
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          const thrId = `thr_${id.replace(/^msg_/, '')}`;
          const folderById: Record<string, string> = {
            msg_inbox: 'fld_inbox',
            msg_draft: 'fld_drafts',
            msg_trash: 'fld_trash',
            msg_spam: 'fld_spam',
          };
          return jsonResponse(
            makeMessageDetail(id, thrId, 'acc_1', folderById[id]!, recentIso, { has_html: false }),
          );
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      // Pre-seed all 4 conversations & messages with `viewIds: ['vip']`.
      await env.sqlite.upsertConversations([
        {
          threadId: 'thr_inbox',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          viewIds: ['vip'],
          subject: 'Inbox',
          latestAt: recentIso,
        },
        {
          threadId: 'thr_draft',
          accountId: 'acc_1',
          primaryFolderId: 'fld_drafts',
          folderIds: ['fld_drafts'],
          viewIds: ['vip'],
          subject: 'Draft',
          latestAt: recentIso,
        },
        {
          threadId: 'thr_trash',
          accountId: 'acc_1',
          primaryFolderId: 'fld_trash',
          folderIds: ['fld_trash'],
          viewIds: ['vip'],
          subject: 'Trash',
          latestAt: recentIso,
        },
        {
          threadId: 'thr_spam',
          accountId: 'acc_1',
          primaryFolderId: 'fld_spam',
          folderIds: ['fld_spam'],
          viewIds: ['vip'],
          subject: 'Spam',
          latestAt: recentIso,
        },
      ]);
      await env.sqlite.upsertMessages([
        {
          messageId: 'msg_inbox',
          threadId: 'thr_inbox',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: recentIso,
          viewIds: ['vip'],
        },
        {
          messageId: 'msg_draft',
          threadId: 'thr_draft',
          accountId: 'acc_1',
          folderId: 'fld_drafts',
          dateIso: recentIso,
          viewIds: ['vip'],
        },
        {
          messageId: 'msg_trash',
          threadId: 'thr_trash',
          accountId: 'acc_1',
          folderId: 'fld_trash',
          dateIso: recentIso,
          viewIds: ['vip'],
        },
        {
          messageId: 'msg_spam',
          threadId: 'thr_spam',
          accountId: 'acc_1',
          folderId: 'fld_spam',
          dateIso: recentIso,
          viewIds: ['vip'],
        },
      ]);

      const res = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(res.failedSteps).toEqual([]);

      // Trash and Spam fetched with include_trash=true.
      expect(convFetchQueries.thr_trash).toBe('?include_trash=true');
      expect(convFetchQueries.thr_spam).toBe('?include_trash=true');
      expect(convFetchQueries.thr_inbox).toBe('');

      // Drafts, Trash, and Spam preserved their 'vip' view memberships; Inbox cleared it!
      const vipConvs = await env.reader.listCachedConversations({ viewId: 'vip' });
      expect(vipConvs.map((c) => c.threadId).sort()).toEqual([
        'thr_draft',
        'thr_spam',
        'thr_trash',
      ]);

      const vipMsgs = await env.reader.listCachedMessages({ viewId: 'vip' });
      expect(vipMsgs.map((m) => m.messageId).sort()).toEqual([
        'msg_draft',
        'msg_spam',
        'msg_trash',
      ]);
    } finally {
      await env.cleanup();
    }
  });

  it('caps short budget at 15 conversations and 25 messages, scans Inbox page 1 only, and bypasses short caps for targeted delta refreshes', async () => {
    const recentIso = new Date(NOW - 1 * DAY_MS).toISOString();
    const convDetailFetched: string[] = [];
    const msgDetailFetched: string[] = [];
    const scannedFolders: string[] = [];
    const viewCalls: string[] = [];

    // 20 conversations, each with 2 messages (40 total messages).
    const inboxSummaries = Array.from({ length: 20 }, (_, i) => {
      const idx = i + 1;
      const iso = new Date(NOW - idx * 60_000).toISOString();
      return makeConvSummary(`thr_${idx}`, 'acc_1', iso, {
        latest_message_id: `msg_${idx}_a`,
        message_count: 2,
      });
    });

    const env = await createMailPrefetchEnv({
      fetchHandler: (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({
            items: [
              makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox'),
              makeFolder('fld_archive', 'acc_1', 'archive', 'Archive'),
            ],
          });
        }
        if (url.pathname === '/api/v1/mail/views') {
          return jsonResponse({ items: [makeView('vip', 'VIP', 'builtin')] });
        }
        if (url.pathname.startsWith('/api/v1/mail/views/')) {
          viewCalls.push(url.pathname);
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          if (folderId) {
            scannedFolders.push(`${folderId}:${url.searchParams.get('cursor') ?? 'p1'}`);
            return jsonResponse({
              items: inboxSummaries,
              has_more: true,
              next_cursor: 'cur_page_2_should_not_fetch',
            });
          }
          return jsonResponse({ items: inboxSummaries, has_more: false, next_cursor: null });
        }
        if (url.pathname.startsWith('/api/v1/mail/conversations/')) {
          const id = url.pathname.split('/').pop()!;
          convDetailFetched.push(id);
          return jsonResponse(
            makeConversation(id, 'acc_1', [
              makeConvMessage(
                `msg_${id.replace(/^thr_/, '')}_a`,
                id,
                'acc_1',
                'fld_inbox',
                recentIso,
                {
                  has_html: false,
                },
              ),
              makeConvMessage(
                `msg_${id.replace(/^thr_/, '')}_b`,
                id,
                'acc_1',
                'fld_inbox',
                recentIso,
                {
                  has_html: false,
                },
              ),
            ]),
          );
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          msgDetailFetched.push(id);
          const thrId = id === 'msg_delta_1' ? 'thr_delta_parent' : `thr_${id.split('_')[1]}`;
          return jsonResponse(
            makeMessageDetail(id, thrId, 'acc_1', 'fld_inbox', recentIso, { has_html: false }),
          );
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      const shortRes = await env.prefetch.prefetchBackground({ budget: 'short', now: NOW });
      expect(shortRes.failedSteps).toEqual([]);
      expect(scannedFolders).toEqual(['fld_inbox:p1']);
      expect(convDetailFetched).toHaveLength(SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT);
      expect(msgDetailFetched).toHaveLength(SHORT_BUDGET_NEWEST_MESSAGE_LIMIT);

      // All 20 summaries cached even though detail hydration stopped at 15/25!
      const allCached = await env.reader.listCachedConversations({
        folderId: 'fld_inbox',
        limit: 50,
      });
      expect(allCached).toHaveLength(20);
      expect((await env.reader.readCachedConversation('thr_15'))?.detail).toBeTruthy();
      expect((await env.reader.readCachedConversation('thr_16'))?.detail).toBeNull();

      // Targeted delta refresh skips Mail View fan-out and force-refreshes targetMessageIds + discovered parent thread.
      convDetailFetched.length = 0;
      msgDetailFetched.length = 0;
      viewCalls.length = 0;

      const deltaRes = await env.prefetch.prefetchBackground({
        budget: 'short',
        now: NOW,
        targetMessageIds: ['msg_delta_1'],
        targetThreadIds: ['thr_20'],
      });
      expect(deltaRes.failedSteps).toEqual([]);
      expect(viewCalls).toEqual([]);
      expect(msgDetailFetched).toContain('msg_delta_1');
      expect(convDetailFetched).toContain('thr_delta_parent');
      expect(convDetailFetched).toContain('thr_20');
      expect((await env.reader.readCachedConversation('thr_20'))?.detail).toBeTruthy();
    } finally {
      await env.cleanup();
    }
  });

  it('captures a fresh fenceToken per page (never one run-level token) and preserves newer head threads during folder link reconciliation', async () => {
    const p1Iso = new Date(NOW - 1 * DAY_MS).toISOString();
    const p2Iso = new Date(NOW - 5 * DAY_MS).toISOString();
    const brandNewIso = new Date(NOW - 1_000).toISOString();

    const p1Gate = createDeferred<void>();
    const p1Entered = createDeferred<void>();

    const env = await createMailPrefetchEnv({
      fetchHandler: async (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox')] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          const cursor = url.searchParams.get('cursor');
          if (!folderId) {
            return jsonResponse({ items: [], has_more: false, next_cursor: null });
          }
          if (!cursor) {
            p1Entered.resolve();
            await p1Gate.promise;
            return jsonResponse({
              items: [
                makeConvSummary('thr_p1_deleted', 'acc_1', p1Iso, {
                  latest_message_id: 'msg_p1_del',
                }),
                makeConvSummary('thr_p1_keep', 'acc_1', p1Iso, {
                  latest_message_id: 'msg_p1_keep',
                }),
              ],
              has_more: true,
              next_cursor: 'cur_p2',
            });
          }
          // Page 2 returns thr_p2_recreated which was fenced BEFORE Page 2 GET started.
          return jsonResponse({
            items: [
              makeConvSummary('thr_p2_recreated', 'acc_1', p2Iso, {
                latest_message_id: 'msg_p2_rec',
              }),
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname.startsWith('/api/v1/mail/conversations/')) {
          const id = url.pathname.split('/').pop()!;
          const msgId = `msg_${id.replace(/^thr_/, '')}`;
          return jsonResponse(
            makeConversation(id, 'acc_1', [
              makeConvMessage(msgId, id, 'acc_1', 'fld_inbox', p1Iso, { has_html: false }),
            ]),
          );
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          const thrId = `thr_${id.replace(/^msg_/, '')}`;
          return jsonResponse(
            makeMessageDetail(id, thrId, 'acc_1', 'fld_inbox', p1Iso, { has_html: false }),
          );
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      // Pre-seed an archived thread that is no longer in fld_inbox on server -> should drop link.
      await env.sqlite.upsertConversations([
        {
          threadId: 'thr_archived_away',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Archived elsewhere',
          latestAt: p1Iso,
        },
      ]);

      const prefetchPromise = env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      await p1Entered.promise;

      // While Page 1 GET is in flight:
      // 1. Sync delete fences thr_p1_deleted -> Page 1 MUST NOT resurrect it!
      env.harness.core.fences.fenceId('mail', 'thr_p1_deleted');
      // 2. Earlier delete fences thr_p2_recreated BEFORE Page 2 captures its fresh fenceToken ->
      //    Page 2 captures a fresh token > this fence epoch, so thr_p2_recreated MUST be cached!
      env.harness.core.fences.fenceId('mail', 'thr_p2_recreated');
      // 3. A brand-new push-warmed thread commits into fld_inbox AFTER Page 1 started ->
      //    head reconciliation uses firstPageFenceToken so thr_arrived_mid_scan MUST keep its link!
      await env.sqlite.upsertConversations([
        {
          threadId: 'thr_arrived_mid_scan',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Arrived mid scan',
          latestAt: brandNewIso,
        },
      ]);

      p1Gate.resolve();
      const res = await prefetchPromise;
      expect(res.failedSteps).toEqual([]);

      // Page 1 fenced deletion was NOT resurrected.
      expect(await env.reader.readCachedConversation('thr_p1_deleted')).toBeNull();
      // Page 2 fresh fenceToken allowed genuinely live thr_p2_recreated to persist.
      expect((await env.reader.readCachedConversation('thr_p2_recreated'))?.detail).toBeTruthy();
      // Head reconciliation stripped stale thr_archived_away while preserving thr_arrived_mid_scan!
      const inboxIds = (await env.reader.listCachedConversations({ folderId: 'fld_inbox' }))
        .map((c) => c.threadId)
        .sort();
      expect(inboxIds).toEqual(['thr_arrived_mid_scan', 'thr_p1_keep', 'thr_p2_recreated']);
    } finally {
      await env.cleanup();
    }
  });

  it('supports mail:prefetch:folder:* checkpoint resume, steady-state stop, new-reply detection, and Local-Copy Window expansion (30d -> 90d)', async () => {
    const recentIso = new Date(NOW - 2 * DAY_MS).toISOString();
    const day20Iso = new Date(NOW - 20 * DAY_MS).toISOString();
    const day50Iso = new Date(NOW - 50 * DAY_MS).toISOString();
    const ancientIso = new Date(NOW - 500 * DAY_MS).toISOString();

    let accountWindow: MailAccountResource['local_copy_window'] = '30d';
    const controller1 = new AbortController();
    let abortedOnce = false;
    const observedArchiveCursors: (string | null)[] = [];

    const env = await createMailPrefetchEnv({
      fetchHandler: (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', accountWindow)] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({
            items: [
              makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox'),
              makeFolder('fld_archive', 'acc_1', 'archive', 'Archive'),
            ],
          });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          const cursor = url.searchParams.get('cursor');
          if (!folderId) {
            return jsonResponse({ items: [], has_more: false, next_cursor: null });
          }
          if (folderId === 'fld_inbox') {
            return jsonResponse({
              items: [
                // Cached thread thr_reply now has a new reply msg_r2!
                makeConvSummary('thr_reply', 'acc_1', recentIso, {
                  latest_message_id: 'msg_r2',
                  message_count: 2,
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          if (folderId === 'fld_archive') {
            observedArchiveCursors.push(cursor);
            if (!cursor) {
              return jsonResponse({
                items: [
                  // Resurfaced thread (ancient latest_at, recent sort_at) MUST NOT cut off pagination!
                  makeConvSummary('thr_resurfaced', 'acc_1', ancientIso, {
                    latest_message_id: 'msg_resurfaced',
                    sort_at: recentIso,
                  }),
                  makeConvSummary('thr_p1', 'acc_1', recentIso, { latest_message_id: 'msg_p1' }),
                ],
                has_more: true,
                next_cursor: 'cur_p2',
              });
            }
            if (cursor === 'cur_p2') {
              return jsonResponse({
                items: [
                  makeConvSummary('thr_p2', 'acc_1', day20Iso, { latest_message_id: 'msg_p2' }),
                ],
                has_more: true,
                next_cursor: 'cur_p3',
              });
            }
            if (cursor === 'cur_p3') {
              return jsonResponse({
                items: [
                  makeConvSummary('thr_p3', 'acc_1', day50Iso, { latest_message_id: 'msg_p3' }),
                ],
                has_more: false,
                next_cursor: null,
              });
            }
          }
        }
        if (url.pathname.startsWith('/api/v1/mail/conversations/')) {
          const id = url.pathname.split('/').pop()!;
          if (id === 'thr_p2' && !abortedOnce) {
            abortedOnce = true;
            controller1.abort();
          }
          if (id === 'thr_reply') {
            return jsonResponse(
              makeConversation('thr_reply', 'acc_1', [
                makeConvMessage('msg_r2', 'thr_reply', 'acc_1', 'fld_inbox', recentIso, {
                  has_html: false,
                }),
                makeConvMessage('msg_r1', 'thr_reply', 'acc_1', 'fld_inbox', day20Iso, {
                  has_html: false,
                }),
              ]),
            );
          }
          const dt = id === 'thr_p3' ? day50Iso : id === 'thr_p2' ? day20Iso : recentIso;
          const msgId = `msg_${id.replace(/^thr_/, '')}`;
          return jsonResponse(
            makeConversation(id, 'acc_1', [
              makeConvMessage(msgId, id, 'acc_1', 'fld_archive', dt, { has_html: false }),
            ]),
          );
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          const thrId =
            id === 'msg_r1' || id === 'msg_r2' ? 'thr_reply' : `thr_${id.replace(/^msg_/, '')}`;
          const folderId = thrId === 'thr_reply' ? 'fld_inbox' : 'fld_archive';
          const dt = id === 'msg_p3' ? day50Iso : id === 'msg_p2' ? day20Iso : recentIso;
          return jsonResponse(
            makeMessageDetail(id, thrId, 'acc_1', folderId, dt, { has_html: false }),
          );
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      // Pre-seed thr_reply with only msg_r1.
      await env.sqlite.upsertConversations([
        {
          threadId: 'thr_reply',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Reply thread',
          latestAt: day20Iso,
          summary: makeConvSummary('thr_reply', 'acc_1', day20Iso, {
            latest_message_id: 'msg_r1',
            message_count: 1,
          }),
          detail: makeConversation('thr_reply', 'acc_1', [
            makeConvMessage('msg_r1', 'thr_reply', 'acc_1', 'fld_inbox', day20Iso, {
              has_html: false,
            }),
          ]),
        },
      ]);

      // Wakeup 1 (30d): aborts while hydrating page 2 -> saves resumeCursor: 'cur_p2'.
      const run1 = await env.prefetch.prefetchBackground({
        budget: 'full',
        signal: controller1.signal,
        now: NOW,
      });
      expect(run1.aborted).toBe(true);

      // New reply msg_r2 detected and hydrated!
      const updatedReply = await env.reader.readConversation('thr_reply');
      expect(updatedReply?.messages?.map((m) => m.id)).toEqual(['msg_r2', 'msg_r1']);

      const stateAfterRun1 = await readCacheValue<{
        resumeCursor: string | null;
        completedWindowDays: number | null;
      }>(env.harness.cache, mailFolderBackfillStateKey('fld_archive'));
      expect(stateAfterRun1?.resumeCursor).toBe('cur_p2');
      expect(stateAfterRun1?.completedWindowDays).toBeNull();

      // Wakeup 2 (30d): head scan stops on cached page 1 without overwriting cur_p2,
      // resumes cur_p2 -> cur_p3 (50d > 30d cutoff stops!), marks completedWindowDays: 30.
      const beforeRun2 = observedArchiveCursors.length;
      const run2 = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(run2.aborted).toBe(false);
      expect(observedArchiveCursors.slice(beforeRun2)).toEqual([null, 'cur_p2', 'cur_p3']);
      expect(await env.reader.readCachedConversation('thr_p2')).not.toBeNull();
      expect(await env.reader.readCachedConversation('thr_p3')).toBeNull();

      const stateAfterRun2 = await readCacheValue<{
        resumeCursor: string | null;
        completedWindowDays: number | null;
      }>(env.harness.cache, mailFolderBackfillStateKey('fld_archive'));
      expect(stateAfterRun2?.resumeCursor).toBeNull();
      expect(stateAfterRun2?.completedWindowDays).toBe(30);

      // Wakeup 3 (steady-state 30d): stops at page 1 because already backfilled for 30d!
      const beforeRun3 = observedArchiveCursors.length;
      const run3 = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(run3.failedSteps).toEqual([]);
      expect(observedArchiveCursors.slice(beforeRun3)).toEqual([null]);

      // Wakeup 4 (window expanded 30d -> 90d): scans PAST cached page 1 & 2 to cache thr_p3 (50d old)!
      accountWindow = '90d';
      const beforeRun4 = observedArchiveCursors.length;
      const run4 = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(run4.failedSteps).toEqual([]);
      expect(observedArchiveCursors.slice(beforeRun4)).toEqual([null, 'cur_p2', 'cur_p3']);
      expect((await env.reader.readCachedConversation('thr_p3'))?.detail).toBeTruthy();

      const stateAfterRun4 = await readCacheValue<{
        resumeCursor: string | null;
        completedWindowDays: number | null;
      }>(env.harness.cache, mailFolderBackfillStateKey('fld_archive'));
      expect(stateAfterRun4?.resumeCursor).toBeNull();
      expect(stateAfterRun4?.completedWindowDays).toBe(90);
    } finally {
      await env.cleanup();
    }
  });

  it('runs retention pruning + cross-account orphaned legacy mail:html:* sweep ONLY on full budget using the minimum/longest-window safe cutoff across all accounts', async () => {
    const day5Iso = new Date(NOW - 5 * DAY_MS).toISOString();
    const day45Iso = new Date(NOW - 45 * DAY_MS).toISOString();
    const day60Iso = new Date(NOW - 60 * DAY_MS).toISOString();
    const day120Iso = new Date(NOW - 120 * DAY_MS).toISOString();
    const day400Iso = new Date(NOW - 400 * DAY_MS).toISOString();

    const env = await createMailPrefetchEnv({
      fetchHandler: (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({
            items: [makeAccount('acc_30d', '30d'), makeAccount('acc_all', 'all')],
          });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      // Seed per-account out-of-window and in-window rows.
      await env.sqlite.upsertConversations([
        {
          threadId: 'thr_30d_expired',
          accountId: 'acc_30d',
          primaryFolderId: 'fld_1',
          folderIds: ['fld_1'],
          subject: 'Expired 30d',
          latestAt: day45Iso,
        },
        {
          threadId: 'thr_all_keep',
          accountId: 'acc_all',
          primaryFolderId: 'fld_2',
          folderIds: ['fld_2'],
          subject: 'Keep 120d',
          latestAt: day120Iso,
        },
        {
          threadId: 'thr_all_expired',
          accountId: 'acc_all',
          primaryFolderId: 'fld_2',
          folderIds: ['fld_2'],
          subject: 'Expired 400d',
          latestAt: day400Iso,
        },
      ]);
      await env.sqlite.upsertMessages([
        {
          messageId: 'msg_30d_expired',
          threadId: 'thr_30d_expired',
          accountId: 'acc_30d',
          folderId: 'fld_1',
          dateIso: day45Iso,
        },
        {
          messageId: 'msg_all_keep',
          threadId: 'thr_all_keep',
          accountId: 'acc_all',
          folderId: 'fld_2',
          dateIso: day120Iso,
        },
        {
          messageId: 'msg_all_expired',
          threadId: 'thr_all_expired',
          accountId: 'acc_all',
          folderId: 'fld_2',
          dateIso: day400Iso,
        },
        // Indexed live message whose legacy HTML key happens to have an old updated_at (must NOT be swept as orphan).
        {
          messageId: 'msg_indexed_live',
          threadId: 'thr_all_keep',
          accountId: 'acc_all',
          folderId: 'fld_2',
          dateIso: day5Iso,
        },
      ]);

      // Seed legacy `cache_values` `mail:html:*` rows directly with explicit `updated_at` timestamps:
      const orphan60dKey = mailHtmlCacheKey(env.harness.scope.userId, 'msg_orphan_60d');
      const orphan400dKey = mailHtmlCacheKey(env.harness.scope.userId, 'msg_orphan_400d');
      const indexedOldKey = mailHtmlCacheKey(env.harness.scope.userId, 'msg_indexed_live');

      await env.harness.cache.setValue(orphan60dKey, { messageId: 'msg_orphan_60d' }, day60Iso);
      await env.harness.cache.setValue(orphan400dKey, { messageId: 'msg_orphan_400d' }, day400Iso);
      await env.harness.cache.setValue(indexedOldKey, { messageId: 'msg_indexed_live' }, day400Iso);

      // 1. Short budget MUST NOT prune or sweep anything!
      const shortRes = await env.prefetch.prefetchBackground({ budget: 'short', now: NOW });
      expect(shortRes.prunedConversations).toBe(0);
      expect(shortRes.prunedMessages).toBe(0);
      expect(shortRes.sweptOrphanLegacyHtmlKeys).toBe(0);
      expect(await env.reader.readCachedConversation('thr_30d_expired')).not.toBeNull();
      expect(await env.harness.cache.getValue(orphan400dKey)).not.toBeNull();

      // 2. Full budget prunes each account by its own cutoff AND sweeps orphaned legacy
      //    `mail:html:*` strictly using min(cutoff_30d, cutoff_365d) = now - 365d!
      const fullRes = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(fullRes.prunedConversations).toBe(2);
      expect(fullRes.prunedMessages).toBe(2);
      expect(fullRes.sweptOrphanLegacyHtmlKeys).toBe(1);

      expect(await env.reader.readCachedConversation('thr_30d_expired')).toBeNull();
      expect(await env.reader.readCachedConversation('thr_all_expired')).toBeNull();
      expect(await env.reader.readCachedConversation('thr_all_keep')).not.toBeNull();

      // 60d orphan survived because acc_all's 365d window protects unindexed legacy HTML!
      expect(await env.harness.cache.getValue(orphan60dKey)).not.toBeNull();
      // 400d orphan was swept (older than ALL accounts' cutoffs).
      expect(await env.harness.cache.getValue(orphan400dKey)).toBeNull();
      // Indexed message's legacy key was NOT swept as an orphan.
      expect(await env.harness.cache.getValue(indexedOldKey)).not.toBeNull();
    } finally {
      await env.cleanup();
    }
  });

  it('halts cleanly on rebuild-generation mismatch, caller abort / teardownSignal, and per-run DiskFullGuard mid-chunk failure without latching the session', async () => {
    const recentIso = new Date(NOW - 1 * DAY_MS).toISOString();
    let requestCount = 0;

    const env = await createMailPrefetchEnv({
      fetchHandler: (url) => {
        requestCount += 1;
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox')] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          return jsonResponse({
            items: [makeConvSummary('thr_1', 'acc_1', recentIso, { latest_message_id: 'msg_1' })],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/api/v1/mail/conversations/thr_1') {
          return jsonResponse(
            makeConversation('thr_1', 'acc_1', [
              makeConvMessage('msg_1', 'thr_1', 'acc_1', 'fld_inbox', recentIso, {
                has_html: false,
              }),
            ]),
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_1') {
          return jsonResponse(
            makeMessageDetail('msg_1', 'thr_1', 'acc_1', 'fld_inbox', recentIso, {
              has_html: false,
            }),
          );
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      // 1. Stale pre-captured generation stops immediately with zero network requests.
      const stalePre = await env.prefetch.prefetchBackground({
        expectedGeneration: env.harness.cache.getRebuildGeneration() - 1,
        now: NOW,
      });
      expect(stalePre.staleGeneration).toBe(true);
      expect(requestCount).toBe(0);

      // 2. Mid-run cache.rebuild() halts cleanly and prevents stale rows from landing in rebuilt DB.
      const rebuildGate = createDeferred<void>();
      const foldersEntered = createDeferred<void>();
      const origHandler = env.setFetchHandler;
      origHandler(async (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          foldersEntered.resolve();
          await rebuildGate.promise;
          return jsonResponse({ items: [makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox')] });
        }
        return jsonResponse({ items: [] });
      });

      const midRebuildPromise = env.prefetch.prefetchBackground({ budget: 'short', now: NOW });
      await foldersEntered.promise;
      await env.harness.cache.rebuild();
      rebuildGate.resolve();

      const midRebuildRes = await midRebuildPromise;
      expect(midRebuildRes.staleGeneration).toBe(true);
      // Rebuilt DB has NO folders or accounts written by the stale run!
      expect(await env.reader.readFolders()).toBeNull();
      expect(await env.harness.cache.getValue(MAIL_CACHED_ACCOUNTS_KEY)).toBeNull();

      // 3. Per-run DiskFullGuard: SQLITE_FULL mid-run stops cleanly WITHOUT latching the session!
      env.setFetchHandler((url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox')] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          return jsonResponse({
            items: [makeConvSummary('thr_1', 'acc_1', recentIso, { latest_message_id: 'msg_1' })],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/api/v1/mail/conversations/thr_1') {
          return jsonResponse(
            makeConversation('thr_1', 'acc_1', [
              makeConvMessage('msg_1', 'thr_1', 'acc_1', 'fld_inbox', recentIso, {
                has_html: false,
              }),
            ]),
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_1') {
          return jsonResponse(
            makeMessageDetail('msg_1', 'thr_1', 'acc_1', 'fld_inbox', recentIso, {
              has_html: false,
            }),
          );
        }
        return jsonResponse({ items: [] });
      });

      // Inject SQLITE_FULL on the very next SQLite transaction (accounts write).
      env.harness.sqlite.failNextTransaction(makeSqliteFullError());
      const diskFullRes = await env.prefetch.prefetchBackground({ budget: 'short', now: NOW });
      expect(diskFullRes.stoppedOnDiskFull).toBe(true);
      expect(env.harness.diskFullErrors.length).toBeGreaterThanOrEqual(1);
      expect(await env.reader.readCachedConversation('thr_1')).toBeNull();

      // Next run on the SAME store instance uses a fresh per-run DiskFullGuard and succeeds!
      const recoveryRes = await env.prefetch.prefetchBackground({ budget: 'short', now: NOW });
      expect(recoveryRes.stoppedOnDiskFull).toBe(false);
      expect(recoveryRes.failedSteps).toEqual([]);
      expect((await env.reader.readCachedConversation('thr_1'))?.detail).toBeTruthy();

      // Also verify onStep disk-full containment with an explicit per-run guard.
      const guard = createDiskFullGuard();
      const onStepDiskFullRes = await env.prefetch.prefetchBackground({
        budget: 'short',
        now: NOW,
        diskFullGuard: guard,
        onStep: async () => {
          throw makeSqliteFullError();
        },
      });
      expect(onStepDiskFullRes.stoppedOnDiskFull).toBe(true);
      expect(guard.isDiskFull()).toBe(true);

      // 4. Mid-chunk SQLITE_FULL during a multi-chunk folder conversation upsert (>50 items)
      //    stops cleanly mid-chunk without throwing or latching the session!
      const manySummaries = Array.from({ length: 65 }, (_, i) =>
        makeConvSummary(
          `thr_chunk_${i + 1}`,
          'acc_1',
          new Date(NOW - (i + 1) * 1000).toISOString(),
          {
            latest_message_id: `msg_chunk_${i + 1}`,
          },
        ),
      );
      env.setFetchHandler((url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox')] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          if (url.searchParams.get('folder_id') === 'fld_inbox') {
            return jsonResponse({ items: manySummaries, has_more: false, next_cursor: null });
          }
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        return jsonResponse({ items: [] });
      });

      // Reset tx counts and fail on the 2nd chunk of folder conversation upserts:
      // tx 1..10 are metadata (accounts, folders, 8 best-effort), tx 11 is chunk 1 (50 rows),
      // tx 12 is chunk 2 (15 rows) -> fail tx 12 with SQLITE_FULL!
      env.harness.sqlite.resetCounts();
      env.harness.sqlite.failOnTransactionNumber(12, makeSqliteFullError());
      const midChunkRes = await env.prefetch.prefetchBackground({ budget: 'short', now: NOW });
      expect(midChunkRes.stoppedOnDiskFull).toBe(true);
      expect(midChunkRes.conversationsCached).toBe(50);

      // Subsequent run on the same store recovers cleanly with a fresh per-run guard!
      const afterMidChunkRecovery = await env.prefetch.prefetchBackground({
        budget: 'short',
        now: NOW,
      });
      expect(afterMidChunkRecovery.stoppedOnDiskFull).toBe(false);
      expect(
        (await env.reader.listCachedConversations({ folderId: 'fld_inbox', limit: 100 })).length,
      ).toBeGreaterThanOrEqual(65);

      // 5. teardownSignal aborts immediately and cleanly.
      env.harness.teardownAbortController.abort();
      const teardownRes = await env.prefetch.prefetchBackground({ budget: 'short', now: NOW });
      expect(teardownRes.aborted).toBe(true);
      expect(teardownRes.accountsProcessed).toBe(0);
    } finally {
      await env.cleanup();
    }
  });

  it('clears view links cleanly on Mail View HTTP 404 without recording a failure, supports grouped Mail View prefetch + link reconciliation, and emits deduplicated inboxTargets', async () => {
    const recentIso = new Date(NOW - 1 * DAY_MS).toISOString();
    const olderIso = new Date(NOW - 2 * DAY_MS).toISOString();

    const env = await createMailPrefetchEnv({
      capabilities: ['mail', MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
      fetchHandler: (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [] });
        }
        if (url.pathname === '/api/v1/mail/views') {
          return jsonResponse({
            items: [
              makeView('vip', 'VIP', 'builtin'),
              makeView('rule_deleted', 'Deleted Rule', 'rule'),
            ],
          });
        }
        if (url.pathname === '/api/v1/mail/views/vip/conversations') {
          return jsonResponse(
            {
              items: [makeConvSummary('thr_vip_live', 'acc_1', recentIso, { views: ['vip'] })],
              has_more: false,
              next_cursor: null,
            },
            { seq: 201 },
          );
        }
        if (url.pathname === '/api/v1/mail/views/rule_deleted/conversations') {
          return jsonResponse({ detail: 'view gone' }, { status: 404 });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          return jsonResponse({ items: [], has_more: false, next_cursor: null }, { seq: 202 });
        }
        if (url.pathname === '/api/v1/mail/messages') {
          return jsonResponse({ items: [], has_more: false, next_cursor: null }, { seq: 203 });
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      // Pre-seed stale view memberships for both `vip` and `rule_deleted`.
      await env.sqlite.upsertConversations([
        {
          threadId: 'thr_vip_stale',
          accountId: 'acc_1',
          primaryFolderId: 'fld_1',
          folderIds: ['fld_1'],
          viewIds: ['vip'],
          subject: 'No longer VIP',
          latestAt: olderIso,
        },
        {
          threadId: 'thr_rule_gone',
          accountId: 'acc_1',
          primaryFolderId: 'fld_1',
          folderIds: ['fld_1'],
          viewIds: ['rule_deleted'],
          subject: 'Was in deleted rule view',
          latestAt: olderIso,
        },
      ]);

      const steps: MailBackgroundPrefetchStepEvent[] = [];
      const res = await env.prefetch.prefetchBackground({
        budget: 'short',
        isGrouped: true,
        hiddenMailViews: [],
        inboxTargets: [
          { grouping: true, sort: 'default' },
          { grouping: true, sort: 'default' },
          { grouping: false, sort: 'newest' },
        ],
        now: NOW,
        onStep: (event) => {
          steps.push(event);
        },
      });

      expect(res.failedSteps).toEqual([]);
      expect(res.mailViewsPrefetched).toBe(1);

      // Deduplicated inboxTargets emitted exactly 2 inbox_page steps with their own latestSeq.
      const inboxSteps = steps.filter((s) => s.kind === 'inbox_page');
      expect(inboxSteps).toHaveLength(2);
      expect(inboxSteps[0]).toMatchObject({ grouping: true, sort: 'default', latestSeq: '202' });
      expect(inboxSteps[1]).toMatchObject({ grouping: false, sort: 'newest', latestSeq: '203' });

      // Grouped VIP view reconciled stale thr_vip_stale away and kept thr_vip_live.
      expect(
        (await env.reader.listCachedConversations({ viewId: 'vip' })).map((c) => c.threadId),
      ).toEqual(['thr_vip_live']);
      // 404 on rule_deleted cleared its links cleanly without failing.
      expect(await env.reader.listCachedConversations({ viewId: 'rule_deleted' })).toEqual([]);
    } finally {
      await env.cleanup();
    }
  });

  it('does not overwrite a concurrent read/flag update with stale page summary fields under a newer convFenceToken (Finding 1) and refreshes cached conversation bodies when read/flag changes arrive (Finding 10)', async () => {
    const recentIso = new Date(NOW - 1 * DAY_MS).toISOString();
    const conv1Entered = createDeferred<void>();
    const conv1Gate = createDeferred<void>();
    let liveReadFlagApplied = false;

    const env = await createMailPrefetchEnv({
      fetchHandler: async (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox')] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          if (!folderId) {
            return jsonResponse({ items: [], has_more: false, next_cursor: null });
          }
          // Page GET returns thr_2 as unread & unflagged (before live read/flag change).
          return jsonResponse({
            items: [
              makeConvSummary('thr_1', 'acc_1', recentIso, {
                latest_message_id: 'msg_1',
                is_read: false,
                is_flagged: false,
              }),
              makeConvSummary('thr_2', 'acc_1', recentIso, {
                latest_message_id: 'msg_2',
                is_read: false,
                is_flagged: false,
              }),
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/api/v1/mail/conversations/thr_1') {
          conv1Entered.resolve();
          await conv1Gate.promise;
          return jsonResponse(
            makeConversation('thr_1', 'acc_1', [
              makeConvMessage('msg_1', 'thr_1', 'acc_1', 'fld_inbox', recentIso, {
                is_read: false,
                is_flagged: false,
                has_html: false,
              }),
            ]),
          );
        }
        if (url.pathname === '/api/v1/mail/conversations/thr_2') {
          // Server returns fresh conversation reflecting the user's live read + flag change.
          return jsonResponse(
            makeConversation('thr_2', 'acc_1', [
              makeConvMessage('msg_2', 'thr_2', 'acc_1', 'fld_inbox', recentIso, {
                is_read: liveReadFlagApplied,
                is_flagged: liveReadFlagApplied,
                has_html: false,
              }),
            ]),
          );
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          const thrId = id === 'msg_1' ? 'thr_1' : 'thr_2';
          const isMsg2 = id === 'msg_2';
          return jsonResponse(
            makeMessageDetail(id, thrId, 'acc_1', 'fld_inbox', recentIso, {
              is_read: isMsg2 && liveReadFlagApplied,
              is_flagged: isMsg2 && liveReadFlagApplied,
              has_html: false,
            }),
          );
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      const runPromise = env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      await conv1Entered.promise;

      // While thr_1 hydrates, the user reads + flags thr_2 (commits BEFORE thr_2 captures convFenceToken).
      liveReadFlagApplied = true;
      await env.sqlite.upsertConversations([
        {
          threadId: 'thr_2',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Thread thr_2',
          latestAt: recentIso,
          isRead: true,
          isFlagged: true,
          summary: makeConvSummary('thr_2', 'acc_1', recentIso, {
            latest_message_id: 'msg_2',
            is_read: true,
            is_flagged: true,
          }),
        },
      ]);

      conv1Gate.resolve();
      const res = await runPromise;
      expect(res.failedSteps).toEqual([]);

      // Fresh read/flag state AND live summary survived (NOT undone by stale page summary).
      const cached2 = await env.reader.readCachedConversation<
        MailConversationSummary,
        MailConversation
      >('thr_2');
      expect(cached2?.isRead).toBe(true);
      expect(cached2?.isFlagged).toBe(true);
      expect(cached2?.summary?.is_read).toBe(true);
      expect(cached2?.summary?.is_flagged).toBe(true);
      expect(cached2?.detail?.messages?.[0]?.is_read).toBe(true);

      // Finding 10: A subsequent run where thr_1 was read & flagged on Web refreshes
      // the cached conversation detail & message detail even though latest_message_id is unchanged.
      env.setFetchHandler((url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox')] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          if (!folderId) return jsonResponse({ items: [], has_more: false, next_cursor: null });
          return jsonResponse({
            items: [
              makeConvSummary('thr_1', 'acc_1', recentIso, {
                latest_message_id: 'msg_1',
                is_read: true,
                is_flagged: true,
              }),
              makeConvSummary('thr_2', 'acc_1', recentIso, {
                latest_message_id: 'msg_2',
                is_read: true,
                is_flagged: true,
              }),
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/api/v1/mail/conversations/thr_1') {
          return jsonResponse(
            makeConversation('thr_1', 'acc_1', [
              makeConvMessage('msg_1', 'thr_1', 'acc_1', 'fld_inbox', recentIso, {
                is_read: true,
                is_flagged: true,
                has_html: false,
              }),
            ]),
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_1') {
          return jsonResponse(
            makeMessageDetail('msg_1', 'thr_1', 'acc_1', 'fld_inbox', recentIso, {
              is_read: true,
              is_flagged: true,
              has_html: false,
            }),
          );
        }
        return jsonResponse({ items: [] });
      });

      const res2 = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(res2.failedSteps).toEqual([]);
      const updated1 = await env.reader.readCachedConversation('thr_1');
      expect(updated1?.detail?.messages?.[0]?.is_read).toBe(true);
      expect(updated1?.detail?.messages?.[0]?.is_flagged).toBe(true);
      expect((await env.reader.readCachedMessage('msg_1'))?.detail?.is_read).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it('halts checkpoint advancement on transient page-2 hydration 503 (Finding 2), preserves interrupted head catch-up gaps via headIncomplete (Finding 3), and clears rejected 400 resume cursors (Finding 6)', async () => {
    const recentIso = new Date(NOW - 1 * DAY_MS).toISOString();
    const midIso = new Date(NOW - 10 * DAY_MS).toISOString();
    const olderIso = new Date(NOW - 20 * DAY_MS).toISOString();

    let failThrP2 = true;
    const env = await createMailPrefetchEnv({
      fetchHandler: (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [makeFolder('fld_arch', 'acc_1', 'archive', 'Archive')] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          const cursor = url.searchParams.get('cursor');
          if (!folderId) return jsonResponse({ items: [], has_more: false, next_cursor: null });
          if (!cursor) {
            return jsonResponse({
              items: [
                makeConvSummary('thr_p1', 'acc_1', recentIso, { latest_message_id: 'msg_p1' }),
              ],
              has_more: true,
              next_cursor: 'cur_p2',
            });
          }
          if (cursor === 'cur_p2') {
            return jsonResponse({
              items: [makeConvSummary('thr_p2', 'acc_1', midIso, { latest_message_id: 'msg_p2' })],
              has_more: true,
              next_cursor: 'cur_p3',
            });
          }
          if (cursor === 'cur_p3') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_p3', 'acc_1', olderIso, { latest_message_id: 'msg_p3' }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
        }
        if (url.pathname.startsWith('/api/v1/mail/conversations/')) {
          const id = url.pathname.split('/').pop()!;
          if (id === 'thr_p2' && failThrP2) {
            return jsonResponse({ detail: 'temporary outage' }, { status: 503 });
          }
          const msgId = `msg_${id.replace(/^thr_/, '')}`;
          return jsonResponse(
            makeConversation(id, 'acc_1', [
              makeConvMessage(msgId, id, 'acc_1', 'fld_arch', midIso, { has_html: false }),
            ]),
          );
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          const thrId = `thr_${id.replace(/^msg_/, '')}`;
          return jsonResponse(
            makeMessageDetail(id, thrId, 'acc_1', 'fld_arch', midIso, { has_html: false }),
          );
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      // Finding 2: thr_p2 returns 503 on page 2 -> resumeCursor MUST stay at 'cur_p2' (NOT 'cur_p3' or null!).
      await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      const stateAfter503 = await readCacheValue<{
        resumeCursor: string | null;
        completedWindowDays: number | null;
      }>(env.harness.cache, mailFolderBackfillStateKey('fld_arch'));
      expect(stateAfter503?.resumeCursor).toBe('cur_p2');
      expect(stateAfter503?.completedWindowDays).toBeNull();
      expect((await env.reader.readCachedConversation('thr_p2'))?.detail).toBeNull();

      // Next run recovers: retries cur_p2, hydrates thr_p2, and marks window complete!
      failThrP2 = false;
      const recovered = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(recovered.failedSteps).toEqual([]);
      expect((await env.reader.readCachedConversation('thr_p2'))?.detail).toBeTruthy();
      const stateAfterRecover = await readCacheValue<{
        resumeCursor: string | null;
        completedWindowDays: number | null;
      }>(env.harness.cache, mailFolderBackfillStateKey('fld_arch'));
      expect(stateAfterRecover?.resumeCursor).toBeNull();
      expect(stateAfterRecover?.completedWindowDays).toBe(90);

      // Finding 3: Interrupted head catch-up with 2 new pages before saved deep cursor 'cur_deep'.
      await env.harness.cache.setValue(
        mailFolderBackfillStateKey('fld_arch'),
        {
          data: {
            resumeCursor: 'cur_deep',
            completedWindowDays: null,
            headIncomplete: false,
            updatedAt: recentIso,
          },
          cachedAt: recentIso,
        },
        recentIso,
      );

      const abortController = new AbortController();
      let abortedHeadPage2 = false;
      env.setFetchHandler((url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [makeFolder('fld_arch', 'acc_1', 'archive', 'Archive')] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          const cursor = url.searchParams.get('cursor');
          if (!folderId) return jsonResponse({ items: [], has_more: false, next_cursor: null });
          if (!cursor) {
            return jsonResponse({
              items: [
                makeConvSummary('thr_new_head_1', 'acc_1', recentIso, {
                  latest_message_id: 'msg_nh1',
                }),
              ],
              has_more: true,
              next_cursor: 'cur_new_head_2',
            });
          }
          if (cursor === 'cur_new_head_2') {
            if (!abortedHeadPage2) {
              abortedHeadPage2 = true;
              abortController.abort();
              return jsonResponse({ items: [], has_more: true, next_cursor: 'cur_deep' });
            }
            return jsonResponse({
              items: [
                makeConvSummary('thr_new_head_2', 'acc_1', recentIso, {
                  latest_message_id: 'msg_nh2',
                }),
              ],
              has_more: true,
              next_cursor: 'cur_deep',
            });
          }
          if (cursor === 'cur_deep') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_deep_1', 'acc_1', olderIso, {
                  latest_message_id: 'msg_deep_1',
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
        }
        if (url.pathname.startsWith('/api/v1/mail/conversations/')) {
          const id = url.pathname.split('/').pop()!;
          const msgId = `msg_${id.replace(/^thr_/, '')}`;
          return jsonResponse(
            makeConversation(id, 'acc_1', [
              makeConvMessage(msgId, id, 'acc_1', 'fld_arch', recentIso, { has_html: false }),
            ]),
          );
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          const thrId = `thr_${id.replace(/^msg_/, '')}`;
          return jsonResponse(
            makeMessageDetail(id, thrId, 'acc_1', 'fld_arch', recentIso, { has_html: false }),
          );
        }
        return jsonResponse({ items: [] });
      });

      const headInterrupted = await env.prefetch.prefetchBackground({
        budget: 'full',
        signal: abortController.signal,
        now: NOW,
      });
      expect(headInterrupted.aborted).toBe(true);
      const stateAfterHeadAbort = await readCacheValue<{
        resumeCursor: string | null;
        headIncomplete?: boolean;
      }>(env.harness.cache, mailFolderBackfillStateKey('fld_arch'));
      expect(stateAfterHeadAbort?.resumeCursor).toBe('cur_deep');
      expect(stateAfterHeadAbort?.headIncomplete).toBe(true);
      expect(await env.reader.readCachedConversation('thr_new_head_2')).toBeNull();

      // Next wakeup MUST NOT stop at already-cached head page 1; it bridges cur_new_head_2 AND cur_deep!
      const headRecovered = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(headRecovered.failedSteps).toEqual([]);
      expect((await env.reader.readCachedConversation('thr_new_head_2'))?.detail).toBeTruthy();
      expect((await env.reader.readCachedConversation('thr_deep_1'))?.detail).toBeTruthy();

      // Finding 6: Rejected 400 saved resume cursor clears poison cursor and completes rescan.
      await env.harness.cache.setValue(
        mailFolderBackfillStateKey('fld_arch'),
        {
          data: {
            resumeCursor: 'cur_malformed_legacy',
            completedWindowDays: null,
            headIncomplete: false,
            updatedAt: recentIso,
          },
          cachedAt: recentIso,
        },
        recentIso,
      );

      env.setFetchHandler((url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [makeFolder('fld_arch', 'acc_1', 'archive', 'Archive')] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          const cursor = url.searchParams.get('cursor');
          if (!folderId) return jsonResponse({ items: [], has_more: false, next_cursor: null });
          if (cursor === 'cur_malformed_legacy') {
            return jsonResponse({ detail: 'invalid cursor format' }, { status: 400 });
          }
          return jsonResponse({
            items: [
              makeConvSummary('thr_clean_rescan', 'acc_1', recentIso, {
                latest_message_id: 'msg_clean',
              }),
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/api/v1/mail/conversations/thr_clean_rescan') {
          return jsonResponse(
            makeConversation('thr_clean_rescan', 'acc_1', [
              makeConvMessage('msg_clean', 'thr_clean_rescan', 'acc_1', 'fld_arch', recentIso, {
                has_html: false,
              }),
            ]),
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_clean') {
          return jsonResponse(
            makeMessageDetail('msg_clean', 'thr_clean_rescan', 'acc_1', 'fld_arch', recentIso, {
              has_html: false,
            }),
          );
        }
        return jsonResponse({ items: [] });
      });

      const rescanRes = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(rescanRes.failedSteps).toEqual([]);
      expect((await env.reader.readCachedConversation('thr_clean_rescan'))?.detail).toBeTruthy();
      const finalState = await readCacheValue<{
        resumeCursor: string | null;
        completedWindowDays: number | null;
      }>(env.harness.cache, mailFolderBackfillStateKey('fld_arch'));
      expect(finalState?.resumeCursor).toBeNull();
      expect(finalState?.completedWindowDays).toBe(90);
    } finally {
      await env.cleanup();
    }
  });

  it('contains non-disk-full SQLite errors per prune/folder step (Finding 4), honors Trash/Drafts rules on targeted refresh & mixed Inbox+Trash threads (Findings 5 & 9), allocates multi-account short caps round-robin (Finding 8), and stops cleanly on mid-run teardownSignal', async () => {
    const recentIso = new Date(NOW - 1 * DAY_MS).toISOString();
    const convQueries: string[] = [];

    const env = await createMailPrefetchEnv({
      capabilities: ['mail', MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES],
      fetchHandler: (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({
            items: [makeAccount('acc_1', '90d'), makeAccount('acc_2', '90d')],
          });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({
            items: [
              makeFolder('fld_1_inbox', 'acc_1', 'inbox', 'Inbox'),
              makeFolder('fld_1_trash', 'acc_1', 'trash', 'Trash'),
              makeFolder('fld_2_inbox', 'acc_2', 'inbox', 'Inbox'),
            ],
          });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          if (folderId === 'fld_1_inbox') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_mix', 'acc_1', recentIso, {
                  latest_message_id: 'msg_mix_inbox',
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          if (folderId === 'fld_1_trash') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_mix', 'acc_1', recentIso, {
                  latest_message_id: 'msg_mix_trash',
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          if (folderId === 'fld_2_inbox') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_acc2_ok', 'acc_2', recentIso, {
                  latest_message_id: 'msg_acc2_ok',
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        if (url.pathname.startsWith('/api/v1/mail/conversations/')) {
          const id = url.pathname.split('/').pop()!;
          convQueries.push(`${id}${url.search}`);
          if (id === 'thr_mix') {
            const includeTrash = url.searchParams.get('include_trash') === 'true';
            const msgs = includeTrash
              ? [
                  makeConvMessage('msg_mix_inbox', 'thr_mix', 'acc_1', 'fld_1_inbox', recentIso, {
                    has_html: false,
                  }),
                  makeConvMessage('msg_mix_trash', 'thr_mix', 'acc_1', 'fld_1_trash', recentIso, {
                    has_html: false,
                  }),
                ]
              : [
                  makeConvMessage('msg_mix_inbox', 'thr_mix', 'acc_1', 'fld_1_inbox', recentIso, {
                    has_html: false,
                  }),
                ];
            return jsonResponse(makeConversation('thr_mix', 'acc_1', msgs));
          }
          if (id === 'thr_target_trash') {
            if (url.searchParams.get('include_trash') !== 'true') {
              return jsonResponse({ detail: 'not found without include_trash' }, { status: 404 });
            }
            return jsonResponse(
              makeConversation('thr_target_trash', 'acc_1', [
                makeConvMessage(
                  'msg_target_trash',
                  'thr_target_trash',
                  'acc_1',
                  'fld_1_trash',
                  recentIso,
                  {
                    has_html: false,
                  },
                ),
              ]),
            );
          }
          return jsonResponse(
            makeConversation(id, 'acc_2', [
              makeConvMessage('msg_acc2_ok', id, 'acc_2', 'fld_2_inbox', recentIso, {
                has_html: false,
              }),
            ]),
          );
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          if (id === 'msg_target_trash') {
            return jsonResponse(
              makeMessageDetail(id, 'thr_target_trash', 'acc_1', 'fld_1_trash', recentIso, {
                has_html: false,
              }),
            );
          }
          if (id === 'msg_mix_trash') {
            return jsonResponse(
              makeMessageDetail(id, 'thr_mix', 'acc_1', 'fld_1_trash', recentIso, {
                has_html: false,
              }),
            );
          }
          if (id === 'msg_mix_inbox') {
            return jsonResponse(
              makeMessageDetail(id, 'thr_mix', 'acc_1', 'fld_1_inbox', recentIso, {
                has_html: false,
              }),
            );
          }
          return jsonResponse(
            makeMessageDetail(id, 'thr_acc2_ok', 'acc_2', 'fld_2_inbox', recentIso, {
              has_html: false,
            }),
          );
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      // Findings 5 & 9: Pre-seed a Trash thread with 'vip' view link; targeted delta refresh
      // MUST fetch with include_trash=true and preserve 'vip' view link!
      await env.sqlite.upsertConversations([
        {
          threadId: 'thr_target_trash',
          accountId: 'acc_1',
          primaryFolderId: 'fld_1_trash',
          folderIds: ['fld_1_trash'],
          viewIds: ['vip'],
          subject: 'Trashed VIP',
          latestAt: recentIso,
        },
      ]);
      await env.sqlite.upsertMessages([
        {
          messageId: 'msg_target_trash',
          threadId: 'thr_target_trash',
          accountId: 'acc_1',
          folderId: 'fld_1_trash',
          dateIso: recentIso,
          viewIds: ['vip'],
        },
      ]);

      // Finding 4: Inject a non-disk-full SQLite error on prune for acc_1 (tx 7 on targeted run:
      // accounts, folders, views, fu_counts, sn_counts, vips = 6, then target msg/conv, then prune).
      // Use a clean dedicated test for non-disk-full SQLite error on prune/folder:
      const targetedRes = await env.prefetch.prefetchBackground({
        budget: 'full',
        targetMessageIds: ['msg_target_trash'],
        now: NOW,
      });
      expect(targetedRes.failedSteps).toEqual([]);

      // Spec C1: thr_target_trash tried normal GET first, fell back to include_trash=true on 404,
      // and kept its 'vip' view!
      expect(convQueries).toContain('thr_target_trash');
      expect(convQueries).toContain('thr_target_trash?include_trash=true');
      expect((await env.reader.readCachedConversation('thr_target_trash'))?.detail).toBeTruthy();
      expect(
        (await env.reader.listCachedConversations({ viewId: 'vip' })).map((c) => c.threadId),
      ).toContain('thr_target_trash');
      expect(
        (await env.reader.listCachedMessages({ viewId: 'vip' })).map((m) => m.messageId),
      ).toContain('msg_target_trash');

      // Spec C1: Mixed Inbox+Trash backfill NEVER overwrites thr_mix detail_json with trashed messages,
      // while still hydrating the individual trashed message for Trash access.
      expect(convQueries).toContain('thr_mix');
      expect((await env.reader.readConversation('thr_mix'))?.messages?.map((m) => m.id)).toEqual([
        'msg_mix_inbox',
      ]);
      expect((await env.reader.readMessageDetail('msg_mix_trash'))?.id).toBe('msg_mix_trash');

      // Finding 4: Non-disk-full SQLite error on acc_1's prune does NOT reject prefetchBackground
      // and still completes acc_2's folder backfill!
      env.harness.sqlite.resetCounts();
      // Metadata: accounts(1), folders(2), 8 parallel best-effort(3..10) -> acc_1 prune is tx 11!
      env.harness.sqlite.failOnTransactionNumber(11, new Error('SQLITE_BUSY: database is locked'));
      const busyRes = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(busyRes.stoppedOnDiskFull).toBe(false);
      expect(busyRes.failedSteps).toContain('mail:prune:acc_1');
      expect((await env.reader.readCachedConversation('thr_acc2_ok'))?.detail).toBeTruthy();

      // Finding 8: Multi-account short budget distributes 15 conversation slots round-robin!
      const acc1Summaries = Array.from({ length: 12 }, (_, i) =>
        makeConvSummary(`thr_a1_${i + 1}`, 'acc_1', recentIso, {
          latest_message_id: `msg_a1_${i + 1}`,
        }),
      );
      const acc2Summaries = Array.from({ length: 12 }, (_, i) =>
        makeConvSummary(`thr_a2_${i + 1}`, 'acc_2', recentIso, {
          latest_message_id: `msg_a2_${i + 1}`,
        }),
      );
      const shortHydratedOrder: string[] = [];

      env.setFetchHandler((url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({
            items: [makeAccount('acc_1', '90d'), makeAccount('acc_2', '90d')],
          });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({
            items: [
              makeFolder('fld_1_inbox', 'acc_1', 'inbox', 'Inbox'),
              makeFolder('fld_2_inbox', 'acc_2', 'inbox', 'Inbox'),
            ],
          });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          if (folderId === 'fld_1_inbox') {
            return jsonResponse({ items: acc1Summaries, has_more: false, next_cursor: null });
          }
          if (folderId === 'fld_2_inbox') {
            return jsonResponse({ items: acc2Summaries, has_more: false, next_cursor: null });
          }
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        if (url.pathname.startsWith('/api/v1/mail/conversations/')) {
          const id = url.pathname.split('/').pop()!;
          shortHydratedOrder.push(id);
          const accId = id.startsWith('thr_a1_') ? 'acc_1' : 'acc_2';
          const fldId = accId === 'acc_1' ? 'fld_1_inbox' : 'fld_2_inbox';
          const msgId = id.replace(/^thr_/, 'msg_');
          return jsonResponse(
            makeConversation(id, accId, [
              makeConvMessage(msgId, id, accId, fldId, recentIso, { has_html: false }),
            ]),
          );
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          const thrId = id.replace(/^msg_/, 'thr_');
          const accId = id.startsWith('msg_a1_') ? 'acc_1' : 'acc_2';
          const fldId = accId === 'acc_1' ? 'fld_1_inbox' : 'fld_2_inbox';
          return jsonResponse(
            makeMessageDetail(id, thrId, accId, fldId, recentIso, { has_html: false }),
          );
        }
        return jsonResponse({ items: [] });
      });

      const multiShortRes = await env.prefetch.prefetchBackground({ budget: 'short', now: NOW });
      expect(multiShortRes.failedSteps).toEqual([]);
      expect(shortHydratedOrder).toHaveLength(SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT);
      const a1Count = shortHydratedOrder.filter((id) => id.startsWith('thr_a1_')).length;
      const a2Count = shortHydratedOrder.filter((id) => id.startsWith('thr_a2_')).length;
      expect(a1Count).toBe(8);
      expect(a2Count).toBe(7);

      // Mid-run teardownSignal abort stops promptly, blocks later writes, and leaves usable checkpoint!
      const p2Entered = createDeferred<void>();
      env.setFetchHandler((url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [makeFolder('fld_td', 'acc_1', 'archive', 'Archive')] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          const cursor = url.searchParams.get('cursor');
          if (!folderId) return jsonResponse({ items: [], has_more: false, next_cursor: null });
          if (!cursor) {
            return jsonResponse({
              items: [
                makeConvSummary('thr_td_1', 'acc_1', recentIso, { latest_message_id: 'msg_td_1' }),
              ],
              has_more: true,
              next_cursor: 'cur_td_2',
            });
          }
          p2Entered.resolve();
          env.harness.teardownAbortController.abort();
          return jsonResponse({
            items: [
              makeConvSummary('thr_td_2', 'acc_1', recentIso, { latest_message_id: 'msg_td_2' }),
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/api/v1/mail/conversations/thr_td_1') {
          return jsonResponse(
            makeConversation('thr_td_1', 'acc_1', [
              makeConvMessage('msg_td_1', 'thr_td_1', 'acc_1', 'fld_td', recentIso, {
                has_html: false,
              }),
            ]),
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_td_1') {
          return jsonResponse(
            makeMessageDetail('msg_td_1', 'thr_td_1', 'acc_1', 'fld_td', recentIso, {
              has_html: false,
            }),
          );
        }
        return jsonResponse({ items: [] });
      });

      const tdRes = await env.prefetch.prefetchBackground({ budget: 'full', now: NOW });
      expect(tdRes.aborted).toBe(true);
      expect((await env.reader.readCachedConversation('thr_td_1'))?.detail).toBeTruthy();
      expect(await env.reader.readCachedConversation('thr_td_2')).toBeNull();
      const tdCheckpoint = await readCacheValue<{ resumeCursor: string | null }>(
        env.harness.cache,
        mailFolderBackfillStateKey('fld_td'),
      );
      expect(tdCheckpoint?.resumeCursor).toBe('cur_td_2');
    } finally {
      await env.cleanup();
    }
  });

  it('keeps trashed messages out of mixed Inbox+Trash threads during targeted delta refresh and multi-folder backfill while hydrating Trash-only threads via 404 fallback (Spec C1)', async () => {
    const recentIso = new Date(NOW - 1 * DAY_MS).toISOString();
    const convQueries: string[] = [];

    const env = await createMailPrefetchEnv({
      fetchHandler: (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({
            items: [
              makeFolder('fld_inbox', 'acc_1', 'inbox', 'Inbox'),
              makeFolder('fld_trash', 'acc_1', 'trash', 'Trash'),
            ],
          });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          const folderId = url.searchParams.get('folder_id');
          if (folderId === 'fld_inbox') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_mixed', 'acc_1', recentIso, {
                  latest_message_id: 'msg_mixed_inbox',
                  message_count: 1,
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          if (folderId === 'fld_trash') {
            return jsonResponse({
              items: [
                makeConvSummary('thr_mixed', 'acc_1', recentIso, {
                  latest_message_id: 'msg_mixed_trash',
                  message_count: 1,
                }),
                makeConvSummary('thr_trash_only', 'acc_1', recentIso, {
                  latest_message_id: 'msg_trash_only',
                  message_count: 1,
                }),
              ],
              has_more: false,
              next_cursor: null,
            });
          }
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        if (url.pathname.startsWith('/api/v1/mail/conversations/')) {
          const id = url.pathname.split('/').pop()!;
          const includeTrash = url.searchParams.get('include_trash') === 'true';
          convQueries.push(`${id}${url.search}`);
          if (id === 'thr_mixed') {
            const msgs = includeTrash
              ? [
                  makeConvMessage('msg_mixed_inbox', 'thr_mixed', 'acc_1', 'fld_inbox', recentIso, {
                    has_html: false,
                  }),
                  makeConvMessage('msg_mixed_trash', 'thr_mixed', 'acc_1', 'fld_trash', recentIso, {
                    has_html: false,
                  }),
                ]
              : [
                  makeConvMessage('msg_mixed_inbox', 'thr_mixed', 'acc_1', 'fld_inbox', recentIso, {
                    has_html: false,
                  }),
                ];
            return jsonResponse(makeConversation('thr_mixed', 'acc_1', msgs));
          }
          if (id === 'thr_trash_only') {
            if (!includeTrash) {
              return jsonResponse({ detail: 'not found' }, { status: 404 });
            }
            return jsonResponse(
              makeConversation('thr_trash_only', 'acc_1', [
                makeConvMessage(
                  'msg_trash_only',
                  'thr_trash_only',
                  'acc_1',
                  'fld_trash',
                  recentIso,
                  { has_html: false },
                ),
              ]),
            );
          }
          return jsonResponse({ detail: 'not found' }, { status: 404 });
        }
        if (url.pathname.startsWith('/api/v1/mail/messages/')) {
          const id = url.pathname.split('/').pop()!;
          if (id === 'msg_mixed_inbox') {
            return jsonResponse(
              makeMessageDetail(id, 'thr_mixed', 'acc_1', 'fld_inbox', recentIso, {
                has_html: false,
              }),
            );
          }
          if (id === 'msg_mixed_trash') {
            return jsonResponse(
              makeMessageDetail(id, 'thr_mixed', 'acc_1', 'fld_trash', recentIso, {
                has_html: false,
              }),
            );
          }
          if (id === 'msg_trash_only') {
            return jsonResponse(
              makeMessageDetail(id, 'thr_trash_only', 'acc_1', 'fld_trash', recentIso, {
                has_html: false,
              }),
            );
          }
          return jsonResponse({ detail: 'not found' }, { status: 404 });
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      // (a) Targeted delta refresh: mixed thread uses normal GET only; Trash-only thread falls back on 404.
      const targetedRes = await env.prefetch.prefetchBackground({
        budget: 'short',
        targetThreadIds: ['thr_mixed', 'thr_trash_only'],
        now: NOW,
      });
      expect(targetedRes.failedSteps).toEqual([]);
      expect(convQueries).toContain('thr_mixed');
      expect(convQueries).not.toContain('thr_mixed?include_trash=true');
      expect(convQueries).toContain('thr_trash_only');
      expect(convQueries).toContain('thr_trash_only?include_trash=true');
      expect((await env.reader.readConversation('thr_mixed'))?.messages?.map((m) => m.id)).toEqual([
        'msg_mixed_inbox',
      ]);
      expect(
        (await env.reader.readConversation('thr_trash_only'))?.messages?.map((m) => m.id),
      ).toEqual(['msg_trash_only']);

      // (b) Multi-folder Inbox + Trash full backfill preserves normal detail for thr_mixed
      //     while hydrating msg_mixed_trash and Trash-only thr_trash_only cleanly.
      convQueries.length = 0;
      const backfillRes = await env.prefetch.prefetchBackground({
        budget: 'full',
        now: NOW,
      });
      expect(backfillRes.failedSteps).toEqual([]);
      expect((await env.reader.readConversation('thr_mixed'))?.messages?.map((m) => m.id)).toEqual([
        'msg_mixed_inbox',
      ]);
      expect((await env.reader.readMessageDetail('msg_mixed_trash'))?.id).toBe('msg_mixed_trash');
      expect(
        (await env.reader.readConversation('thr_trash_only'))?.messages?.map((m) => m.id),
      ).toEqual(['msg_trash_only']);
    } finally {
      await env.cleanup();
    }
  });

  it('races emitStep against signal/teardown abort so a stalled onStep callback cannot hang teardown drain (Standards #5)', async () => {
    const stepEntered = createDeferred<void>();
    const releaseStep = createDeferred<void>();

    const env = await createMailPrefetchEnv({
      fetchHandler: (url) => {
        if (url.pathname === '/api/v1/mail/accounts') {
          return jsonResponse({ items: [makeAccount('acc_1', '90d')] });
        }
        return jsonResponse({ items: [] });
      },
    });

    try {
      const runPromise = env.prefetch.prefetchBackground({
        budget: 'short',
        now: NOW,
        onStep: async () => {
          stepEntered.resolve();
          await releaseStep.promise;
        },
      });

      await stepEntered.promise;
      env.harness.teardownAbortController.abort();

      const res = await runPromise;
      expect(res.aborted).toBe(true);

      // Even if the abandoned callback rejects later, it must not cause an unhandled rejection.
      releaseStep.reject(new Error('late abandoned onStep rejection'));
      await Promise.resolve();
    } finally {
      await env.cleanup();
    }
  });
});
