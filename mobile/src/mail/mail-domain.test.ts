/** @jest-environment node */
import * as mailDomain from './domain';
import {
  BUILT_IN_MAIL_VIEWS,
  BUILT_IN_MAIL_VIEW_ORDER,
  CACHE_MAIL_CURSOR_PREFIX,
  DEFAULT_MAIL_SEARCH_RETENTION_CAP,
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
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
  MAIL_PREFETCH_PAGE_SIZE,
  MAIL_QUERY_KEYS,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  REMOTE_IMAGE_PROXY_URL_RE,
  SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT,
  SHORT_BUDGET_NEWEST_MESSAGE_LIMIT,
  allInboxesUnreadCount,
  buildMailFolderTree,
  computeMinNonPinnedTimestampMs,
  containsRemoteImageProxyUrl,
  defaultMailSelection,
  isCacheMailCursor,
  isPinnedFirstSelection,
  isSafeBlockedMailHtmlDocument,
  mailFolderBackfillStateKey,
  mailHtmlCacheKey,
  normalizeCachedConversationRecord,
  normalizeCachedMessageRecord,
  normalizeConversationSummary,
  normalizeMessageSummary,
  orderMailViews,
  parseCacheMailOffsetCursor,
  parseMailTimestampMs,
  resolveCachedMailFolderFilters,
  resolveEffectiveMailLatestAt,
  resolveFolderRole,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
  serializeMailSelection,
  sortOfflineEmailItems,
  type MailAccountResource,
  type MailCachedConversationRecord,
  type MailCachedMessageRecord,
  type MailConversation,
  type MailConversationSummary,
  type MailFolderResource,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailViewResource,
} from './domain';

function makeAccount(
  overrides: Partial<MailAccountResource> & { readonly id: string },
): MailAccountResource {
  return {
    email: `${overrides.id}@example.com`,
    display_name: overrides.id,
    include_in_all_inboxes: true,
    state: 'connected',
    ...overrides,
  } as MailAccountResource;
}

function makeFolder(
  overrides: Partial<MailFolderResource> & {
    readonly id: string;
    readonly account_id: string;
  },
): MailFolderResource {
  return {
    display_name: overrides.id,
    role: '',
    selectable: true,
    unread_count: 0,
    total_count: 0,
    ...overrides,
  } as MailFolderResource;
}

describe('pure mobile/src/mail domain modules (#1779)', () => {
  it('never re-exports UI or storage-coupled symbols from the pure domain barrel', () => {
    const exportedKeys = new Set(Object.keys(mailDomain));
    for (const forbidden of [
      'MailHtmlReader',
      'createMailHtmlOfflineCache',
      'fetchAndPrepareMailHtml',
      'prepareMailHtmlDocument',
      'resolveRowAvatar',
      'shouldStartRowSwipe',
    ]) {
      expect(exportedKeys.has(forbidden)).toBe(false);
    }
  });

  describe('keys, cursors, and prefetch/retention constants', () => {
    it('exports canonical prefetch/retention constants and all 10 MAIL_CACHED_*_KEY values', () => {
      expect(DEFAULT_MAIL_SEARCH_RETENTION_CAP).toBe(5_000);
      expect(DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS).toBe(90);
      expect(MOBILE_MAIL_PREFETCH_MAX_DAYS).toBe(365);
      expect(MAIL_PREFETCH_PAGE_SIZE).toBe(50);
      expect(SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT).toBe(15);
      expect(SHORT_BUDGET_NEWEST_MESSAGE_LIMIT).toBe(25);

      expect(MAIL_CACHED_ACCOUNTS_KEY).toBe('mail:cached:accounts');
      expect(MAIL_CACHED_FOLDERS_KEY).toBe('mail:cached:folders');
      expect(MAIL_CACHED_VIEWS_KEY).toBe('mail:cached:views');
      expect(MAIL_CACHED_FOLLOW_UP_COUNTS_KEY).toBe('mail:cached:follow-ups:counts');
      expect(MAIL_CACHED_SNOOZE_COUNTS_KEY).toBe('mail:cached:snoozes:counts');
      expect(MAIL_CACHED_VIPS_KEY).toBe('mail:cached:vips');
      expect(MAIL_CACHED_FOLLOW_UPS_KEY).toBe('mail:cached:follow-ups');
      expect(MAIL_CACHED_DRAFTS_VIEW_KEY).toBe('mail:cached:drafts:view');
      expect(MAIL_CACHED_SCHEDULED_KEY).toBe('mail:cached:scheduled');
      expect(MAIL_CACHED_OUTBOX_KEY).toBe('mail:cached:outbox');
    });

    it('builds deterministic query keys and cache keys', () => {
      expect(MAIL_QUERY_KEYS.list('unified:all_inboxes', true, 'default')).toEqual([
        'mail',
        'list',
        'unified:all_inboxes',
        'grouped',
        'default',
      ]);
      expect(MAIL_QUERY_KEYS.messageHtml('msg_1', false)).toEqual([
        'mail',
        'message-html',
        'msg_1',
        'blocked',
      ]);
      expect(MAIL_QUERY_KEYS.messageHtml('msg_1', true)).toEqual([
        'mail',
        'message-html',
        'msg_1',
        'remote',
      ]);
      expect(mailHtmlCacheKey('usr_1', 'msg_42')).toBe('mail:html:usr_1:msg_42');
      expect(mailFolderBackfillStateKey(' mfl_inbox ')).toBe('mail:prefetch:folder:mfl_inbox');
    });

    it('recognizes cache cursors and resolves offline pagination offsets', () => {
      expect(CACHE_MAIL_CURSOR_PREFIX).toBe('cache:');
      expect(isCacheMailCursor('cache:50')).toBe(true);
      expect(isCacheMailCursor('srv_cursor_1')).toBe(false);
      expect(isCacheMailCursor(null)).toBe(false);
      expect(isCacheMailCursor(undefined)).toBe(false);

      expect(parseCacheMailOffsetCursor(undefined, 50)).toBe(0);
      expect(parseCacheMailOffsetCursor('cache:100', 50)).toBe(100);
      expect(parseCacheMailOffsetCursor('cache:bad', 50)).toBe(0);
      expect(parseCacheMailOffsetCursor('srv_cursor_1', 75)).toBe(75);
      expect(parseCacheMailOffsetCursor('srv_cursor_1', 0)).toBe(0);
    });
  });

  describe('ADR-0034 safe-HTML guard', () => {
    const safeDoc = {
      messageId: 'msg_1',
      html: '<html><body><p>Hello</p><img src="data:image/png;base64,AA==" /></body></html>',
      remoteImagesLoaded: false as const,
      securityPolicy: { mode: 'blocked' as const },
    };

    it('detects signed remote-image proxy URLs across current and legacy paths', () => {
      expect(REMOTE_IMAGE_PROXY_URL_RE.test('/api/v1/mail/remote-image?sig=abc')).toBe(true);
      expect(containsRemoteImageProxyUrl('<img src="/api/v1/mail/remote-image?sig=abc">')).toBe(
        true,
      );
      expect(
        containsRemoteImageProxyUrl(
          '<img src="https://mail.example.com/api/v1/mail/image-proxy?token=xyz">',
        ),
      ).toBe(true);
      expect(containsRemoteImageProxyUrl('<img src="data:image/png;base64,AAAA">')).toBe(false);
    });

    it('accepts strictly blocked HTML documents and rejects remote, proxy, direct, and forged docs', () => {
      expect(isSafeBlockedMailHtmlDocument(safeDoc)).toBe(true);
      expect(isSafeBlockedMailHtmlDocument(null)).toBe(false);
      expect(isSafeBlockedMailHtmlDocument({ ...safeDoc, remoteImagesLoaded: true })).toBe(false);
      expect(
        isSafeBlockedMailHtmlDocument({ ...safeDoc, securityPolicy: { mode: 'proxy' } }),
      ).toBe(false);
      expect(
        isSafeBlockedMailHtmlDocument({ ...safeDoc, securityPolicy: { mode: 'direct' } }),
      ).toBe(false);
      expect(
        isSafeBlockedMailHtmlDocument({
          ...safeDoc,
          html: '<img src="https://inst.example/api/v1/mail/remote-image?u=1" />',
        }),
      ).toBe(false);
      expect(isSafeBlockedMailHtmlDocument({ ...safeDoc, messageId: 123 })).toBe(false);
    });
  });

  describe('built-in Mail Views and ordering', () => {
    it('defines canonical built-in Mail Views order and orders rule views by position', () => {
      expect(BUILT_IN_MAIL_VIEWS.map((v) => v.id)).toEqual([
        'vip',
        'invites',
        'notifications',
        'newsletters',
        'purchases',
      ]);
      expect(BUILT_IN_MAIL_VIEW_ORDER).toEqual([
        'vip',
        'invites',
        'notifications',
        'newsletters',
        'purchases',
      ]);

      const rawViews = [
        { id: 'purchases', kind: 'builtin', name: 'Purchases', hidden: false },
        { id: 'rule_b', kind: 'rule', name: 'Rule B', hidden: false, position: 2 },
        { id: 'vip', kind: 'builtin', name: 'VIP', hidden: false },
        { id: 'newsletters', kind: 'builtin', name: 'Newsletters', hidden: false },
        { id: 'rule_a', kind: 'rule', name: 'Rule A', hidden: false, position: 1 },
        { id: 'invites', kind: 'builtin', name: 'Invites', hidden: true },
      ] as unknown as (MailViewResource & { readonly position?: number })[];

      const ordered = orderMailViews(rawViews, ['newsletters']);
      expect(ordered.map((v) => v.id)).toEqual(['vip', 'purchases', 'rule_a', 'rule_b']);
    });
  });

  describe('selection, folder filters, timestamps, window cutoffs, and normalization', () => {
    const accounts = [
      makeAccount({ id: 'acc_1', include_in_all_inboxes: true }),
      makeAccount({ id: 'acc_2', include_in_all_inboxes: false }),
    ];
    const folders = [
      makeFolder({ id: 'mfl_in1', account_id: 'acc_1', role: 'inbox', unread_count: 3 }),
      makeFolder({ id: 'mfl_in2', account_id: 'acc_2', role: 'inbox', unread_count: 9 }),
      makeFolder({ id: 'mfl_sent1', account_id: 'acc_1', role: 'sent' }),
      makeFolder({ id: 'mfl_trash1', account_id: 'acc_1', role: 'trash' }),
      makeFolder({ id: 'mfl_spam1', account_id: 'acc_1', role: 'spam' }),
    ];

    it('serializes selections and resolves folder roles, pinned-first, default selection, and unread counts', () => {
      expect(serializeMailSelection({ kind: 'unified', id: 'all_inboxes' })).toBe(
        'unified:all_inboxes',
      );
      expect(serializeMailSelection({ kind: 'mail_view', id: 'vip' })).toBe('mail_view:vip');
      expect(serializeMailSelection({ kind: 'folder', id: 'mfl_in1' })).toBe('folder:mfl_in1');
      expect(serializeMailSelection({ kind: 'follow_ups' })).toBe('follow_ups');

      expect(resolveFolderRole({ kind: 'folder', id: 'mfl_in1' }, folders)).toBe('inbox');
      expect(resolveFolderRole({ kind: 'unified', id: 'all_inboxes' }, folders)).toBe('inbox');
      expect(resolveFolderRole({ kind: 'unified', id: 'all_mail' }, folders)).toBeUndefined();

      expect(isPinnedFirstSelection({ kind: 'unified', id: 'all_inboxes' }, 'inbox')).toBe(true);
      expect(
        isPinnedFirstSelection({ kind: 'unified', id: 'all_inboxes' }, 'inbox', 'newest'),
      ).toBe(false);
      expect(isPinnedFirstSelection({ kind: 'folder', id: 'mfl_sent1' }, 'sent')).toBe(false);

      expect(defaultMailSelection(accounts, folders, 'acc_1')).toEqual({
        kind: 'folder',
        id: 'mfl_in1',
      });
      expect(defaultMailSelection(accounts, folders)).toEqual({
        kind: 'unified',
        id: 'all_inboxes',
      });
      expect(allInboxesUnreadCount(accounts, folders)).toBe(3);
      expect(buildMailFolderTree(folders).map((n) => n.folder.id)).toEqual([
        'mfl_in1',
        'mfl_in2',
        'mfl_sent1',
        'mfl_spam1',
        'mfl_trash1',
      ]);
    });

    it('resolves cached folder filters for folder, mail_view, and unified selections', () => {
      expect(resolveCachedMailFolderFilters({ kind: 'folder', id: 'mfl_in1' })).toEqual({
        folderId: 'mfl_in1',
      });
      expect(resolveCachedMailFolderFilters({ kind: 'mail_view', id: 'vip' }, [], [])).toEqual({
        excludeFolderIds: [],
      });
      expect(
        resolveCachedMailFolderFilters({ kind: 'mail_view', id: 'vip' }, accounts, folders),
      ).toEqual({
        excludeFolderIds: ['mfl_trash1', 'mfl_spam1'],
      });
      expect(resolveCachedMailFolderFilters({ kind: 'unified', id: 'all_inboxes' }, accounts)).toEqual(
        { emptyResult: true },
      );
      expect(
        resolveCachedMailFolderFilters({ kind: 'unified', id: 'all_inboxes' }, accounts, folders),
      ).toEqual({
        folderIds: ['mfl_in1'],
      });
      expect(
        resolveCachedMailFolderFilters({ kind: 'unified', id: 'flagged' }, accounts, folders),
      ).toEqual({
        isFlagged: true,
        excludeFolderIds: ['mfl_trash1', 'mfl_spam1'],
      });
    });

    it('parses timestamps, computes effective latest_at and min non-pinned timestamp, and caps prefetch windows at 365 days', () => {
      expect(parseMailTimestampMs('2026-06-01T12:00:00Z')).toBe(
        Date.parse('2026-06-01T12:00:00Z'),
      );
      expect(parseMailTimestampMs('not-a-date')).toBe(0);
      expect(parseMailTimestampMs(null)).toBe(0);

      expect(
        resolveEffectiveMailLatestAt('2026-06-01T10:00:00Z', '2026-06-01T12:00:00Z'),
      ).toEqual({
        iso: '2026-06-01T12:00:00Z',
        ms: Date.parse('2026-06-01T12:00:00Z'),
      });
      expect(
        resolveEffectiveMailLatestAt('2026-06-01T14:00:00Z', '2026-06-01T12:00:00Z'),
      ).toEqual({
        iso: '2026-06-01T14:00:00Z',
        ms: Date.parse('2026-06-01T14:00:00Z'),
      });

      expect(
        computeMinNonPinnedTimestampMs([
          { is_pinned: true, latest_at: '2026-01-01T00:00:00Z' },
          { is_pinned: false, latest_at: '2026-06-05T00:00:00Z' },
          { is_pinned: false, received_at: '2026-06-02T00:00:00Z' },
        ]),
      ).toBe(Date.parse('2026-06-02T00:00:00Z'));
      expect(
        computeMinNonPinnedTimestampMs([{ is_pinned: true, latest_at: '2026-01-01T00:00:00Z' }]),
      ).toBeNull();

      expect(resolveMobileMailPrefetchWindowDays('30d')).toBe(30);
      expect(resolveMobileMailPrefetchWindowDays('90d')).toBe(90);
      expect(resolveMobileMailPrefetchWindowDays('1y')).toBe(365);
      expect(resolveMobileMailPrefetchWindowDays('all')).toBe(365);
      expect(resolveMobileMailPrefetchWindowDays(undefined)).toBe(90);

      const nowMs = Date.parse('2026-12-31T00:00:00Z');
      expect(resolveMobileMailPrefetchCutoffMs('30d', nowMs)).toBe(
        nowMs - 30 * 24 * 60 * 60 * 1000,
      );
      expect(resolveMobileMailPrefetchCutoffMs('all', nowMs)).toBe(
        nowMs - 365 * 24 * 60 * 60 * 1000,
      );
    });

    it('normalizes summaries and cached records and sorts offline items pinned-first', () => {
      const conv = {
        id: 'thr_1',
        account_id: 'acc_1',
        latest_message_id: 'msg_1',
        subject: '',
        snippet: 'Hi',
        latest_at: '2026-06-01T10:00:00Z',
        is_read: false,
        is_flagged: true,
        is_pinned: true,
        has_attachments: false,
        message_count: 2,
        unread_count: 1,
      } as MailConversationSummary;
      const normalizedConv = normalizeConversationSummary(conv, 'mfl_in1');
      expect(normalizedConv.subject).toBe('(No subject)');
      expect(normalizedConv.folderId).toBe('mfl_in1');
      expect(normalizedConv.messageIds).toEqual(['msg_1']);

      const msg = {
        id: 'msg_2',
        thread_id: 'thr_2',
        account_id: 'acc_1',
        folder_id: 'mfl_in1',
        subject: 'Hello',
        snippet: 'Body',
        received_at: '2026-06-02T10:00:00Z',
        is_read: true,
        is_flagged: false,
        is_pinned: false,
        has_attachments: true,
      } as MailMessageSummary;
      const normalizedMsg = normalizeMessageSummary(msg);
      expect(normalizedMsg.mode).toBe('flat');
      expect(normalizedMsg.unreadCount).toBe(0);

      const cachedConvRec: MailCachedConversationRecord<
        MailConversationSummary,
        MailConversation
      > = {
        threadId: 'thr_1',
        accountId: 'acc_1',
        primaryFolderId: 'mfl_in1',
        folderIds: ['mfl_in1'],
        subject: 'Cached',
        latestAt: '2026-06-01T10:00:00Z',
        latestAtMs: Date.parse('2026-06-01T10:00:00Z'),
        isRead: false,
        isFlagged: true,
        summary: conv,
        detail: null,
        cachedAt: '2026-06-01T10:05:00Z',
      };
      const cachedMsgRec: MailCachedMessageRecord<MailMessageSummary, MailMessageDetail> = {
        messageId: 'msg_2',
        threadId: 'thr_2',
        accountId: 'acc_1',
        folderId: 'mfl_in1',
        dateIso: '2026-06-02T10:00:00Z',
        dateMs: Date.parse('2026-06-02T10:00:00Z'),
        isRead: true,
        isFlagged: false,
        summary: msg,
        detail: null,
        safeHtml: null,
        cachedAt: '2026-06-02T10:05:00Z',
      };

      const sortedPinnedFirst = sortOfflineEmailItems(
        [
          normalizeCachedMessageRecord(cachedMsgRec),
          normalizeCachedConversationRecord(cachedConvRec, ''),
        ],
        true,
      );
      expect(sortedPinnedFirst.map((i) => i.id)).toEqual(['thr_1', 'msg_2']);

      const sortedNewestFirst = sortOfflineEmailItems(sortedPinnedFirst, false);
      expect(sortedNewestFirst.map((i) => i.id)).toEqual(['msg_2', 'thr_1']);
    });
  });
});
