/** @jest-environment node */
import { LATEST_SEQ_HEADER, type OutpostApiClient } from '@outpost/api-client';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '../../auth/capabilities';
import type { AppTooOldDetails } from '../../core/contracts';
import type {
  AppPreferencesSnapshot,
  AuthenticatedHttpTransport,
} from '../../core/runtime/app-stores';
import type {
  MailConversation,
  MailFolderResource,
  MailFollowUpCounts,
  MailFollowUpListResponse,
  MailMessageDetail,
} from '../../mail/domain';
import { DEFAULT_BLOCKED_CSP } from '../../mail/html-pipeline';
import { createDiskFullGuard } from '../../storage/disk-full';
import {
  createDeferred,
  createStoreCoreTestContext,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createMailFetchOperations } from './mail-fetch';
import {
  isValidMailPushReference,
  parseMailPushUrl,
  resolveMailPushTarget,
} from './mail-push-target';
import {
  createMailPushWarmOperations,
  type MailPushWarmOperations,
  type MailPushWarmStepEvent,
} from './mail-push-warm';
import { createMailReader, type MailReader } from './mail-reads';
import { createMailWriteEpochTracker } from './mail-write-epoch';

const NOW = Date.parse('2026-12-23T10:30:00.000Z');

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

function makeFolder(id: string, role = 'inbox'): MailFolderResource {
  return {
    id,
    account_id: 'acc_1',
    role,
    display_name: role === 'inbox' ? 'Inbox' : role,
    selectable: true,
    unread_count: 1,
    total_count: 5,
  } as unknown as MailFolderResource;
}

function makeMessageDetail(overrides: Partial<MailMessageDetail> = {}): MailMessageDetail {
  return {
    id: 'msg_push_1',
    thread_id: 'thr_push_1',
    account_id: 'acc_1',
    folder_id: 'fld_inbox',
    subject: 'Updated itinerary',
    text_body: 'Flight leaves at 9am',
    received_at: '2026-12-23T10:15:00.000Z',
    is_read: false,
    is_flagged: false,
    has_html: true,
    etag: 'etag_msg_1',
    ...overrides,
  } as unknown as MailMessageDetail;
}

function makeConversation(overrides: Partial<MailConversation> = {}): MailConversation {
  return {
    id: 'thr_push_1',
    account_id: 'acc_1',
    subject: 'Updated itinerary',
    drafts: [],
    messages: [
      {
        id: 'msg_push_1',
        thread_id: 'thr_push_1',
        account_id: 'acc_1',
        folder_id: 'fld_inbox',
        subject: 'Updated itinerary',
        snippet: 'Flight leaves at 9am',
        received_at: '2026-12-23T10:15:00.000Z',
        is_read: false,
        is_flagged: false,
        has_html: true,
      },
    ],
    ...overrides,
  } as unknown as MailConversation;
}

function makeSafeHtmlPayload(messageId: string, htmlBody = '<p>Safe body</p>') {
  return {
    id: messageId,
    html: `<!DOCTYPE html><html><head></head><body>${htmlBody}</body></html>`,
    content_security_policy: DEFAULT_BLOCKED_CSP,
    remote_content_blocked: true,
    blocked_remote_count: 1,
    inline_images: [],
    remote_images_loaded: false,
    remote_image_count: 1,
    sender_address: 'alice@example.test',
    sender_always_loads: false,
  };
}

interface PushWarmHarness {
  readonly ctx: StoreCoreTestContext;
  readonly reader: MailReader;
  readonly pushWarm: MailPushWarmOperations;
  readonly backgroundErrors: unknown[];
  readonly close: () => Promise<void>;
}

async function createPushWarmHarness(options: {
  readonly apiClient: OutpostApiClient;
  readonly httpTransport?: AuthenticatedHttpTransport | null;
  readonly capabilities?: CapabilitySource;
  readonly preferences?: Partial<AppPreferencesSnapshot>;
  readonly userId?: string;
}): Promise<PushWarmHarness> {
  const ctx = await createStoreCoreTestContext();
  const userId = options.userId ?? 'usr_1';
  const writeEpoch = createMailWriteEpochTracker();
  const sqliteCtx = { core: ctx.core, userId, writeEpoch };
  const reader = createMailReader(sqliteCtx);
  const fetches = createMailFetchOperations({
    core: ctx.core,
    userId,
    writeEpoch,
    apiClient: options.apiClient,
    backgroundApiClient: options.apiClient,
    ...(options.httpTransport !== undefined ? { httpTransport: options.httpTransport } : {}),
    getCapabilities: () => options.capabilities ?? [],
  });
  const backgroundErrors: unknown[] = [];
  const pushWarm = createMailPushWarmOperations({
    core: ctx.core,
    apiClient: options.apiClient,
    backgroundApiClient: options.apiClient,
    fetches,
    getCapabilities: () => options.capabilities ?? [],
    getPreferences: async () => ({
      calendar_timezone: null,
      show_hidden_files: false,
      mail_conversation_grouping: true,
      mail_hidden_views: [],
      ...options.preferences,
    }),
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
  });

  return {
    ctx,
    reader,
    pushWarm,
    backgroundErrors,
    close: () => ctx.cleanup(),
  };
}

describe('mail-push-target', () => {
  it('validates opaque push references and parses Mail URLs and structured targets', () => {
    expect(isValidMailPushReference('prf_newmail_001')).toBe(true);
    expect(isValidMailPushReference('  prf_ok  ')).toBe(true);
    expect(isValidMailPushReference('')).toBe(false);
    expect(isValidMailPushReference('   ')).toBe(false);
    expect(isValidMailPushReference('prf/evil')).toBe(false);
    expect(isValidMailPushReference('prf?x=1')).toBe(false);
    expect(isValidMailPushReference('prf#frag')).toBe(false);

    expect(parseMailPushUrl('/mail?message=msg_1&account_id=acc_1')).toEqual({
      kind: 'email-message',
      id: 'msg_1',
      accountId: 'acc_1',
    });
    expect(parseMailPushUrl('/mail?view=follow_ups&message=thr_9')).toEqual({
      kind: 'email-thread',
      id: 'thr_9',
      view: 'follow_ups',
    });
    expect(
      parseMailPushUrl(
        'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_7&instance=https%3A%2F%2Fmail.example.test',
      ),
    ).toEqual({
      kind: 'email-thread',
      id: 'thr_7',
    });
    expect(parseMailPushUrl('outpost-item://email/msg_4?mid=%3Cabc%40test%3E')).toEqual({
      kind: 'email-message',
      id: 'msg_4',
      messageIdHeader: '<abc@test>',
    });
    expect(parseMailPushUrl('outpost-item://thread/thr_4')).toEqual({
      kind: 'email-thread',
      id: 'thr_4',
    });
    expect(parseMailPushUrl('/calendar?event=evt_1')).toBeNull();

    // Structured push fields
    expect(
      resolveMailPushTarget({
        target_kind: 'mail_followup',
        target_id: 'mfu_42',
        event_type: 'mail_followup',
      }),
    ).toBeNull();
    expect(
      resolveMailPushTarget({
        target_kind: 'mail_followup',
        target_id: 'mfu_42',
        url: '/mail?view=follow_ups&message=msg_sent_1',
      }),
    ).toEqual({
      kind: 'email-message',
      id: 'msg_sent_1',
      view: 'follow_ups',
    });
    expect(
      resolveMailPushTarget({
        target_kind: 'calendar_event',
        target_id: 'evt_1',
        url: '/mail?message=msg_1',
      }),
    ).toBeNull();
  });
});

describe('stores.mail warmNewMailPush (#1787)', () => {
  it('resolves reference, syncs folders & Inbox, warms message + safe HTML + conversation, and emits incremental onStep events with latestSeq & refetchType: none', async () => {
    const seenRoutes: string[] = [];
    const apiClient = {
      GET: jest.fn(async (route: string, opts?: { params?: Record<string, unknown> }) => {
        seenRoutes.push(route);
        if (route === '/api/v1/push/notifications/{id}') {
          expect(opts?.params).toEqual({
            path: { id: 'prf_newmail_001' },
            query: { type: 'mail' },
          });
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail',
              event_type: 'mail',
              id: 'msg_push_1',
              target_kind: 'mail_message',
              target_id: 'msg_push_1',
              url: '/mail?message=msg_push_1',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return {
            response: jsonResponse({}, { seq: 101 }),
            data: { items: [makeFolder('fld_inbox', 'inbox')] },
          };
        }
        if (route === '/api/v1/mail/conversations') {
          return {
            response: jsonResponse({}, { seq: 102 }),
            data: {
              items: [
                {
                  id: 'thr_push_1',
                  account_id: 'acc_1',
                  latest_message_id: 'msg_push_1',
                  subject: 'Updated itinerary',
                  snippet: 'Flight leaves at 9am',
                  latest_at: '2026-12-23T10:15:00.000Z',
                  sort_at: '2026-12-23T10:15:00.000Z',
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
            response: jsonResponse({}, { seq: 103 }),
            data: makeMessageDetail(),
          };
        }
        if (route === '/api/v1/mail/messages/{id}/html') {
          return {
            response: jsonResponse({}, { seq: 104 }),
            data: makeSafeHtmlPayload(
              'msg_push_1',
              '<p>Flight leaves at <strong>9am</strong>.</p>',
            ),
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: jsonResponse({}, { seq: 105 }),
            data: makeConversation(),
          };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const steps: MailPushWarmStepEvent[] = [];
      const result = await harness.pushWarm.warmNewMailPush({
        reference: 'prf_newmail_001',
        now: NOW,
        onStep: (event) => {
          steps.push(event);
        },
      });

      expect(result).toMatchObject({
        status: 'completed',
        reference: 'prf_newmail_001',
        resolvedMessageId: 'msg_push_1',
        resolvedThreadId: 'thr_push_1',
        notificationResolved: false,
        inboxSynced: true,
        conversationsCached: 1,
        messagesCached: 1,
        safeHtmlCached: 1,
        skippedUnsafeHtmlCount: 0,
        stoppedOnDiskFull: false,
        aborted: false,
        staleGeneration: false,
        failedSteps: [],
      });

      expect(seenRoutes).toEqual([
        '/api/v1/push/notifications/{id}',
        '/api/v1/mail/folders',
        '/api/v1/mail/conversations',
        '/api/v1/mail/messages/{id}',
        '/api/v1/mail/messages/{id}/html',
        '/api/v1/mail/conversations/{id}',
      ]);

      // Verify SQLite persistence
      expect(await harness.reader.readFolders()).toHaveLength(1);
      expect(await harness.reader.readMessageDetail('msg_push_1')).toMatchObject({
        id: 'msg_push_1',
        text_body: 'Flight leaves at 9am',
      });
      expect(await harness.reader.readConversation('thr_push_1')).toMatchObject({
        id: 'thr_push_1',
        subject: 'Updated itinerary',
      });
      const cachedHtml = await harness.reader.readSafeHtml('msg_push_1');
      expect(cachedHtml?.remoteImagesLoaded).toBe(false);
      expect(cachedHtml?.html).toContain('Flight leaves at');

      // Verify incremental step events with latestSeq + scrolled-Inbox refetchType: 'none'
      expect(steps.map((s) => s.kind)).toEqual([
        'folders',
        'inbox_page',
        'message_detail',
        'safe_html',
        'conversation',
      ]);
      expect(steps[0]).toMatchObject({ kind: 'folders', latestSeq: '101' });
      expect(steps[1]).toMatchObject({
        kind: 'inbox_page',
        grouping: true,
        sort: 'default',
        latestSeq: '102',
        preserveScrolledPagesRefetchType: 'none',
      });
      expect(steps[2]).toMatchObject({
        kind: 'message_detail',
        messageId: 'msg_push_1',
        latestSeq: '103',
      });
      expect(steps[3]).toMatchObject({
        kind: 'safe_html',
        messageId: 'msg_push_1',
        latestSeq: '104',
      });
      expect(steps[4]).toMatchObject({
        kind: 'conversation',
        threadId: 'thr_push_1',
        latestSeq: '105',
      });
    } finally {
      await harness.close();
    }
  });

  it('handles thread-targeted push by fetching conversation first and warming newest message detail + safe HTML', async () => {
    const apiClient = {
      GET: jest.fn(async (route: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail',
              target_kind: 'mail_thread',
              target_id: 'thr_multi',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return { response: jsonResponse({}), data: { items: [] } };
        }
        if (route === '/api/v1/mail/conversations') {
          return { response: jsonResponse({}), data: { items: [], has_more: false } };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: jsonResponse({}, { seq: 201 }),
            data: makeConversation({
              id: 'thr_multi',
              messages: [
                {
                  id: 'msg_older',
                  thread_id: 'thr_multi',
                  account_id: 'acc_1',
                  folder_id: 'fld_inbox',
                  subject: 'Hi',
                  snippet: 'Old',
                  received_at: '2026-12-20T08:00:00.000Z',
                  is_read: true,
                  is_flagged: false,
                  has_html: true,
                },
                {
                  id: 'msg_newest',
                  thread_id: 'thr_multi',
                  account_id: 'acc_1',
                  folder_id: 'fld_inbox',
                  subject: 'Hi',
                  snippet: 'Newest',
                  received_at: '2026-12-23T09:00:00.000Z',
                  is_read: false,
                  is_flagged: false,
                  has_html: true,
                },
              ] as MailConversation['messages'],
            }),
          };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          expect(opts?.params?.path?.id).toBe('msg_newest');
          return {
            response: jsonResponse({}, { seq: 202 }),
            data: makeMessageDetail({ id: 'msg_newest', thread_id: 'thr_multi' }),
          };
        }
        if (route === '/api/v1/mail/messages/{id}/html') {
          return {
            response: jsonResponse({}, { seq: 203 }),
            data: makeSafeHtmlPayload('msg_newest', '<p>Newest HTML</p>'),
          };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const result = await harness.pushWarm.warmNewMailPush({ reference: 'prf_thr', now: NOW });
      expect(result).toMatchObject({
        status: 'completed',
        resolvedThreadId: 'thr_multi',
        resolvedMessageId: 'msg_newest',
        conversationsCached: 1,
        messagesCached: 1,
        safeHtmlCached: 1,
      });
      expect(await harness.reader.readSafeHtml('msg_newest')).not.toBeNull();
    } finally {
      await harness.close();
    }
  });

  it('handles 426 app_too_old without touching local cache and 401 unauthorized cleanly', async () => {
    const appTooOldCalls: AppTooOldDetails[] = [];
    const api426 = {
      GET: jest.fn(async () => ({
        response: new Response(
          JSON.stringify({
            code: 'app_too_old',
            detail: 'Please update Outpost.',
            min_mobile_protocol_revision: 9,
          }),
          { status: 426, headers: { 'Content-Type': 'application/json' } },
        ),
        error: {
          code: 'app_too_old',
          detail: 'Please update Outpost.',
          min_mobile_protocol_revision: 9,
        },
      })),
    } as unknown as OutpostApiClient;

    const harness426 = await createPushWarmHarness({ apiClient: api426 });
    try {
      await harness426.reader.writeFolders([makeFolder('fld_existing')]);
      const res = await harness426.pushWarm.warmNewMailPush({
        reference: 'prf_426',
        onAppTooOld: (d) => appTooOldCalls.push(d),
      });
      expect(res.status).toBe('app_too_old');
      expect(appTooOldCalls).toHaveLength(1);
      expect(appTooOldCalls[0]?.minMobileProtocolRevision).toBe(9);
      // Local cache untouched per ADR-0037
      expect(await harness426.reader.readFolders()).toHaveLength(1);
    } finally {
      await harness426.close();
    }

    const api401 = {
      GET: jest.fn(async () => ({
        response: jsonResponse({}, { status: 401 }),
      })),
    } as unknown as OutpostApiClient;

    const harness401 = await createPushWarmHarness({ apiClient: api401 });
    try {
      const res = await harness401.pushWarm.warmNewMailPush({ reference: 'prf_401' });
      expect(res.status).toBe('unauthorized');
      expect(res.inboxSynced).toBe(false);
    } finally {
      await harness401.close();
    }
  });

  it('still syncs Inbox on 404/410 push references and returns not_found with refetchType: none hint', async () => {
    for (const status of [404, 410] as const) {
      const apiClient = {
        GET: jest.fn(async (route: string) => {
          if (route === '/api/v1/push/notifications/{id}') {
            return { response: jsonResponse({}, { status }) };
          }
          if (route === '/api/v1/mail/folders') {
            return {
              response: jsonResponse({}, { seq: 11 }),
              data: { items: [makeFolder('fld_inbox')] },
            };
          }
          if (route === '/api/v1/mail/conversations') {
            return {
              response: jsonResponse({}, { seq: 12 }),
              data: {
                items: [
                  {
                    id: 'thr_inbox_1',
                    account_id: 'acc_1',
                    latest_message_id: 'msg_inbox_1',
                    subject: 'Still in inbox',
                    snippet: 'Synced on 404/410',
                    latest_at: '2026-12-23T10:00:00.000Z',
                    sort_at: '2026-12-23T10:00:00.000Z',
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
          throw new Error(`Unexpected route ${route}`);
        }),
      } as unknown as OutpostApiClient;

      const harness = await createPushWarmHarness({ apiClient });
      try {
        const steps: MailPushWarmStepEvent[] = [];
        const res = await harness.pushWarm.warmNewMailPush({
          reference: `prf_expired_${status}`,
          onStep: (event) => {
            steps.push(event);
          },
        });
        expect(res.status).toBe('not_found');
        expect(res.inboxSynced).toBe(true);
        expect(res.conversationsCached).toBe(0);
        expect(res.messagesCached).toBe(0);
        expect(steps).toContainEqual(
          expect.objectContaining({
            kind: 'inbox_page',
            latestSeq: '12',
            preserveScrolledPagesRefetchType: 'none',
          }),
        );
        const cachedConv = await harness.reader.readCachedConversation('thr_inbox_1');
        expect(cachedConv?.subject).toBe('Still in inbox');
      } finally {
        await harness.close();
      }
    }
  });

  it('defers immediately and mid-wake when isForeground() returns true', async () => {
    const idleApi = { GET: jest.fn() } as unknown as OutpostApiClient;
    const immediateHarness = await createPushWarmHarness({ apiClient: idleApi });
    try {
      const res = await immediateHarness.pushWarm.warmNewMailPush({
        reference: 'prf_fg_immediate',
        isForeground: () => true,
      });
      expect(res.status).toBe('deferred_foreground');
      expect(idleApi.GET).not.toHaveBeenCalled();

      // Invalid reference returns not_found with 0 HTTP calls
      const invalidRes = await immediateHarness.pushWarm.warmNewMailPush({
        reference: 'bad/ref',
      });
      expect(invalidRes.status).toBe('not_found');
      expect(idleApi.GET).not.toHaveBeenCalled();
    } finally {
      await immediateHarness.close();
    }

    // Mid-wake deferral right after push reference resolves
    let foreground = false;
    const seenRoutes: string[] = [];
    const midWakeApi = {
      GET: jest.fn(async (route: string) => {
        seenRoutes.push(route);
        if (route === '/api/v1/push/notifications/{id}') {
          foreground = true;
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail',
              target_kind: 'mail_message',
              target_id: 'msg_1',
              resolved: false,
            },
          };
        }
        throw new Error(`Should not have called ${route} after foreground deferral`);
      }),
    } as unknown as OutpostApiClient;

    const midHarness = await createPushWarmHarness({ apiClient: midWakeApi });
    try {
      const res = await midHarness.pushWarm.warmNewMailPush({
        reference: 'prf_fg_mid',
        isForeground: () => foreground,
      });
      expect(res.status).toBe('deferred_foreground');
      expect(seenRoutes).toEqual(['/api/v1/push/notifications/{id}']);
    } finally {
      await midHarness.close();
    }
  });

  it('never persists unsafe HTML carrying signed remote-image proxy URLs (ADR-0034)', async () => {
    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail',
              target_kind: 'mail_message',
              target_id: 'msg_proxy_1',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return { response: jsonResponse({}), data: { items: [] } };
        }
        if (route === '/api/v1/mail/conversations') {
          return { response: jsonResponse({}), data: { items: [], has_more: false } };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          return {
            response: jsonResponse({}),
            data: makeMessageDetail({ id: 'msg_proxy_1', thread_id: 'thr_proxy_1' }),
          };
        }
        if (route === '/api/v1/mail/messages/{id}/html') {
          return {
            response: jsonResponse({}),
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
              sender_address: 'news@example.test',
              sender_always_loads: true,
            },
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: jsonResponse({}),
            data: makeConversation({ id: 'thr_proxy_1', messages: [] }),
          };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const steps: MailPushWarmStepEvent[] = [];
      const res = await harness.pushWarm.warmNewMailPush({
        reference: 'prf_unsafe_html',
        onStep: (e) => {
          steps.push(e);
        },
      });
      expect(res.status).toBe('completed');
      expect(res.safeHtmlCached).toBe(0);
      expect(res.skippedUnsafeHtmlCount).toBe(1);
      expect(await harness.reader.readSafeHtml('msg_proxy_1')).toBeNull();
      expect(steps.some((s) => s.kind === 'safe_html')).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it('discards writes and steps on mid-run rebuild generation bump', async () => {
    const refGate = createDeferred<void>();
    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          await refGate.promise;
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail',
              target_kind: 'mail_message',
              target_id: 'msg_gen_1',
              resolved: false,
            },
          };
        }
        throw new Error(`Should not have reached ${route} after rebuild`);
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const steps: MailPushWarmStepEvent[] = [];
      const runPromise = harness.pushWarm.warmNewMailPush({
        reference: 'prf_rebuild',
        onStep: (e) => {
          steps.push(e);
        },
      });
      await harness.ctx.cache.rebuild();
      refGate.resolve();
      const res = await runPromise;

      expect(res.status).toBe('stale_generation');
      expect(res.staleGeneration).toBe(true);
      expect(steps).toEqual([]);
      expect(await harness.reader.readMessageDetail('msg_gen_1')).toBeNull();
    } finally {
      await harness.close();
    }
  });

  it('contains disk-full errors per run without throwing or latching subsequent runs', async () => {
    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail',
              target_kind: 'mail_message',
              target_id: 'msg_disk_1',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return {
            response: jsonResponse({}, { seq: 50 }),
            data: { items: [makeFolder('fld_inbox')] },
          };
        }
        if (route === '/api/v1/mail/conversations') {
          return { response: jsonResponse({}, { seq: 51 }), data: { items: [], has_more: false } };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          return {
            response: jsonResponse({}, { seq: 52 }),
            data: makeMessageDetail({ id: 'msg_disk_1', has_html: false }),
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: jsonResponse({}, { seq: 53 }),
            data: makeConversation({ id: 'thr_push_1' }),
          };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      // Simulate real SQLite SQLITE_FULL during write on Run 1.
      harness.ctx.sqlite.failNextTransaction(makeSqliteFullError());
      const run1 = await harness.pushWarm.warmNewMailPush({
        reference: 'prf_disk_full',
      });
      expect(run1.status).toBe('disk_full');
      expect(run1.stoppedOnDiskFull).toBe(true);
      expect(run1.messagesCached).toBe(0);

      // Also verify disk-full thrown from onStep is contained per run.
      const run1b = await harness.pushWarm.warmNewMailPush({
        reference: 'prf_disk_full_step',
        onStep: async () => {
          throw makeSqliteFullError();
        },
      });
      expect(run1b.status).toBe('disk_full');
      expect(run1b.stoppedOnDiskFull).toBe(true);

      // Run 2 on the same store succeeds cleanly (session is NOT latched).
      const run2 = await harness.pushWarm.warmNewMailPush({
        reference: 'prf_disk_recovered',
      });
      expect(run2.status).toBe('completed');
      expect(run2.stoppedOnDiskFull).toBe(false);
      expect(run2.messagesCached).toBe(1);
    } finally {
      await harness.close();
    }
  });

  it('aborts cleanly on teardownSignal and supports Bearer httpTransport safe-HTML inline_cid warming', async () => {
    const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      expect(url).not.toContain('load_remote=true');
      expect(url).toContain('inline_cid=true');
      return jsonResponse(makeSafeHtmlPayload('msg_cid_1', '<p>Inline CID safe body</p>'), {
        seq: 77,
      });
    }) as unknown as typeof fetch;

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail',
              target_kind: 'mail_message',
              target_id: 'msg_cid_1',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return { response: jsonResponse({}), data: { items: [] } };
        }
        if (route === '/api/v1/mail/conversations') {
          return { response: jsonResponse({}), data: { items: [], has_more: false } };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          return {
            response: jsonResponse({}),
            data: makeMessageDetail({ id: 'msg_cid_1', thread_id: 'thr_cid_1' }),
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: jsonResponse({}),
            data: makeConversation({ id: 'thr_cid_1' }),
          };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({
      apiClient,
      capabilities: [MOBILE_CAPABILITIES.MAIL_HTML_INLINE_CID],
      httpTransport: {
        instanceUrl: 'https://mail.example.test',
        getAccessToken: () => 'tok_bearer',
        fetchImpl,
        protocolRevision: 3,
      },
    });
    try {
      const okRes = await harness.pushWarm.warmNewMailPush({ reference: 'prf_cid' });
      expect(okRes.status).toBe('completed');
      expect(okRes.safeHtmlCached).toBe(1);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      // Teardown abort prevents any HTTP work.
      harness.ctx.teardownAbortController.abort();
      const abortRes = await harness.pushWarm.warmNewMailPush({ reference: 'prf_after_teardown' });
      expect(abortRes.status).toBe('aborted');
      expect(abortRes.aborted).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('preserves minMobileProtocolRevision on downstream 426 (Inbox list and message detail) and handles downstream 401', async () => {
    const appTooOldCalls: AppTooOldDetails[] = [];
    let mode: 'inbox_426' | 'message_426' | 'empty_426' | 'inbox_401' = 'inbox_426';

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail',
              target_kind: 'mail_message',
              target_id: 'msg_down_1',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return { response: jsonResponse({}), data: { items: [] } };
        }
        if (route === '/api/v1/mail/conversations') {
          if (mode === 'inbox_426') {
            return {
              response: new Response(
                JSON.stringify({ detail: 'Upgrade', min_mobile_protocol_revision: 14 }),
                { status: 426, headers: { 'Content-Type': 'application/json' } },
              ),
              error: { detail: 'Upgrade', min_mobile_protocol_revision: 14 },
            };
          }
          if (mode === 'empty_426') {
            return {
              response: new Response(JSON.stringify({ detail: 'Upgrade' }), {
                status: 426,
                headers: { 'Content-Type': 'application/json' },
              }),
              error: { detail: 'Upgrade' },
            };
          }
          if (mode === 'inbox_401') {
            return { response: jsonResponse({}, { status: 401 }) };
          }
          return { response: jsonResponse({}), data: { items: [], has_more: false } };
        }
        if (route === '/api/v1/mail/messages/{id}' && mode === 'message_426') {
          return {
            response: new Response(
              JSON.stringify({ detail: 'Upgrade', min_mobile_protocol_revision: 15 }),
              { status: 426, headers: { 'Content-Type': 'application/json' } },
            ),
            error: { detail: 'Upgrade', min_mobile_protocol_revision: 15 },
          };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const inbox426 = await harness.pushWarm.warmNewMailPush({
        reference: 'prf_down_1',
        onAppTooOld: (d) => appTooOldCalls.push(d),
      });
      expect(inbox426.status).toBe('app_too_old');
      expect(appTooOldCalls).toEqual([{ minMobileProtocolRevision: 14 }]);

      mode = 'message_426';
      const msg426 = await harness.pushWarm.warmNewMailPush({
        reference: 'prf_down_2',
        onAppTooOld: (d) => appTooOldCalls.push(d),
      });
      expect(msg426.status).toBe('app_too_old');
      expect(appTooOldCalls).toEqual([
        { minMobileProtocolRevision: 14 },
        { minMobileProtocolRevision: 15 },
      ]);

      // Empty downstream 426 body does NOT emit empty `{}` (which would erase a prior revision).
      mode = 'empty_426';
      const empty426 = await harness.pushWarm.warmNewMailPush({
        reference: 'prf_down_empty',
        onAppTooOld: (d) => appTooOldCalls.push(d),
      });
      expect(empty426.status).toBe('app_too_old');
      expect(appTooOldCalls).toHaveLength(2);

      mode = 'inbox_401';
      const inbox401 = await harness.pushWarm.warmNewMailPush({ reference: 'prf_down_401' });
      expect(inbox401.status).toBe('unauthorized');
    } finally {
      await harness.close();
    }
  });

  it('discards an in-flight message detail write when rebuild generation bumps mid-fetch', async () => {
    const msgGate = createDeferred<void>();
    const msgStarted = createDeferred<void>();
    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail',
              target_kind: 'mail_message',
              target_id: 'msg_mid_rebuild',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return { response: jsonResponse({}), data: { items: [] } };
        }
        if (route === '/api/v1/mail/conversations') {
          return { response: jsonResponse({}), data: { items: [], has_more: false } };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          msgStarted.resolve();
          await msgGate.promise;
          return {
            response: jsonResponse({}, { seq: 500 }),
            data: makeMessageDetail({ id: 'msg_mid_rebuild', thread_id: 'thr_mid_rebuild' }),
          };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const steps: MailPushWarmStepEvent[] = [];
      const runPromise = harness.pushWarm.warmNewMailPush({
        reference: 'prf_mid_rebuild',
        onStep: (e) => {
          steps.push(e);
        },
      });
      await msgStarted.promise;
      await harness.ctx.cache.rebuild();
      msgGate.resolve();

      const res = await runPromise;
      expect(res.status).toBe('stale_generation');
      expect(res.staleGeneration).toBe(true);
      expect(res.messagesCached).toBe(0);
      expect(steps.some((s) => s.kind === 'message_detail')).toBe(false);
      expect(await harness.reader.readMessageDetail('msg_mid_rebuild')).toBeNull();
    } finally {
      await harness.close();
    }
  });

  it('skips emitting fully fenced Inbox pages, filters partly fenced Inbox rows, supports multiple inboxTargets, and latches foreground deferral', async () => {
    let fenceMode: 'all' | 'partial' | 'none' = 'all';
    const listGate = createDeferred<void>();
    const listStarted = createDeferred<void>();

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail',
              target_kind: 'mail_message',
              target_id: 'msg_keep',
              resolved: true,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return { response: jsonResponse({}), data: { items: [] } };
        }
        if (route === '/api/v1/mail/conversations') {
          if (fenceMode === 'all') {
            listStarted.resolve();
            await listGate.promise;
            return {
              response: jsonResponse({}, { seq: 601 }),
              data: {
                items: [
                  {
                    id: 'thr_fenced_only',
                    account_id: 'acc_1',
                    latest_message_id: 'msg_fenced_only',
                    subject: 'Deleted thread',
                    snippet: 'Gone',
                    latest_at: '2026-12-23T10:00:00.000Z',
                    sort_at: '2026-12-23T10:00:00.000Z',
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
          if (fenceMode === 'partial') {
            return {
              response: jsonResponse({}, { seq: 602 }),
              data: {
                items: [
                  {
                    id: 'thr_fenced_partial',
                    account_id: 'acc_1',
                    latest_message_id: 'msg_fenced_partial',
                    subject: 'Deleted mid-flight',
                    snippet: 'Gone',
                    latest_at: '2026-12-23T10:01:00.000Z',
                    sort_at: '2026-12-23T10:01:00.000Z',
                    is_read: false,
                    is_flagged: false,
                    is_pinned: false,
                    has_attachments: false,
                    message_count: 1,
                    unread_count: 1,
                  },
                  {
                    id: 'thr_alive',
                    account_id: 'acc_1',
                    latest_message_id: 'msg_alive',
                    subject: 'Still alive',
                    snippet: 'Here',
                    latest_at: '2026-12-23T10:00:00.000Z',
                    sort_at: '2026-12-23T10:00:00.000Z',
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
          return { response: jsonResponse({}, { seq: 603 }), data: { items: [], has_more: false } };
        }
        if (route === '/api/v1/mail/messages') {
          return { response: jsonResponse({}, { seq: 604 }), data: { items: [], has_more: false } };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      // 1. Fully fenced Inbox page: must NOT emit inbox_page or set inboxSynced.
      const fencedSteps: MailPushWarmStepEvent[] = [];
      const fencedRun = harness.pushWarm.warmNewMailPush({
        reference: 'prf_fenced_all',
        onStep: (e) => {
          fencedSteps.push(e);
        },
      });
      await listStarted.promise;
      harness.ctx.core.fences.fenceId('mail', 'thr_fenced_only');
      listGate.resolve();
      const fencedRes = await fencedRun;
      expect(fencedRes.status).toBe('completed');
      expect(fencedRes.inboxSynced).toBe(false);
      expect(fencedSteps.some((s) => s.kind === 'inbox_page')).toBe(false);

      // 2. Partly fenced Inbox page: fenced thread filtered out before emitting inbox_page.
      fenceMode = 'partial';
      const partialSteps: MailPushWarmStepEvent[] = [];
      const partialGate = createDeferred<void>();
      const partialStarted = createDeferred<void>();
      const origGet = apiClient.GET as jest.Mock;
      const origImpl = origGet.getMockImplementation()!;
      origGet.mockImplementation(async (route: string, opts?: unknown) => {
        if (route === '/api/v1/mail/conversations' && fenceMode === 'partial') {
          partialStarted.resolve();
          await partialGate.promise;
        }
        return origImpl(route, opts);
      });
      const partialRun = harness.pushWarm.warmNewMailPush({
        reference: 'prf_fenced_partial',
        onStep: (e) => {
          partialSteps.push(e);
        },
      });
      await partialStarted.promise;
      harness.ctx.core.fences.fenceId('mail', 'thr_fenced_partial');
      partialGate.resolve();
      const partialRes = await partialRun;
      expect(partialRes.status).toBe('completed');
      expect(partialRes.inboxSynced).toBe(true);
      const inboxEvent = partialSteps.find((s) => s.kind === 'inbox_page');
      expect(inboxEvent?.kind).toBe('inbox_page');
      if (inboxEvent?.kind === 'inbox_page') {
        expect(inboxEvent.page.items.map((i) => i.id)).toEqual(['thr_alive']);
      }

      // 3. Multiple inboxTargets variants both fetched and emitted.
      fenceMode = 'none';
      const multiSteps: MailPushWarmStepEvent[] = [];
      const multiRes = await harness.pushWarm.warmNewMailPush({
        reference: 'prf_multi_targets',
        inboxTargets: [
          { grouping: true, sort: 'default' },
          { grouping: false, sort: 'newest' },
          { grouping: true, sort: 'default' },
        ],
        onStep: (e) => {
          multiSteps.push(e);
        },
      });
      expect(multiRes.status).toBe('completed');
      const emittedInboxSteps = multiSteps.filter((s) => s.kind === 'inbox_page');
      expect(emittedInboxSteps).toHaveLength(2);
      expect(emittedInboxSteps[0]).toMatchObject({
        grouping: true,
        sort: 'default',
        latestSeq: '603',
        preserveScrolledPagesRefetchType: 'none',
      });
      expect(emittedInboxSteps[1]).toMatchObject({
        grouping: false,
        sort: 'newest',
        latestSeq: '604',
        preserveScrolledPagesRefetchType: 'none',
      });

      // 4. Transient foreground blip mid-run stays latched as 'deferred_foreground'.
      let fgCallCount = 0;
      const fgBlipRes = await harness.pushWarm.warmNewMailPush({
        reference: 'prf_fg_blip',
        isForeground: () => {
          fgCallCount += 1;
          // Return true right after push ref completes, then false on subsequent calls.
          return fgCallCount === 2;
        },
      });
      expect(fgBlipRes.status).toBe('deferred_foreground');
      expect(fgBlipRes.inboxSynced).toBe(false);
    } finally {
      await harness.close();
    }
  });
});

describe('stores.mail warmFollowUpPush (#1787)', () => {
  it('resolves mfu_* follow-up references via /mail/follow-ups, warms sent message + safe HTML + conversation before badge counts, and emits onStep events', async () => {
    const seenRoutes: string[] = [];
    const followUpsData: MailFollowUpListResponse = {
      due: [
        {
          id: 'mfu_42',
          sent_message_id: 'msg_sent_42',
          thread_id: 'thr_sent_42',
          subject: 'Proposal follow-up',
          remind_at: '2026-12-23T10:00:00.000Z',
        },
      ],
      waiting: [],
    } as unknown as MailFollowUpListResponse;
    const followUpCounts: MailFollowUpCounts = {
      due_count: 1,
      waiting_count: 0,
    } as unknown as MailFollowUpCounts;

    const apiClient = {
      GET: jest.fn(async (route: string, opts?: { params?: Record<string, unknown> }) => {
        seenRoutes.push(route);
        if (route === '/api/v1/push/notifications/{id}') {
          expect(opts?.params).toEqual({
            path: { id: 'prf_mfu_42' },
            query: { type: 'mail_followup' },
          });
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail_followup',
              event_type: 'mail_followup',
              id: 'mfu_42',
              target_kind: 'mail_followup',
              target_id: 'mfu_42',
              url: '/mail?view=follow_ups',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/follow-ups') {
          return { response: jsonResponse({}, { seq: 301 }), data: followUpsData };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          return {
            response: jsonResponse({}, { seq: 302 }),
            data: makeMessageDetail({
              id: 'msg_sent_42',
              thread_id: 'thr_sent_42',
              subject: 'Proposal follow-up',
            }),
          };
        }
        if (route === '/api/v1/mail/messages/{id}/html') {
          return {
            response: jsonResponse({}, { seq: 303 }),
            data: makeSafeHtmlPayload('msg_sent_42', '<p>Checking in on the proposal.</p>'),
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: jsonResponse({}, { seq: 304 }),
            data: makeConversation({
              id: 'thr_sent_42',
              subject: 'Proposal follow-up',
            }),
          };
        }
        if (route === '/api/v1/mail/follow-ups/counts') {
          return { response: jsonResponse({}, { seq: 305 }), data: followUpCounts };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const steps: MailPushWarmStepEvent[] = [];
      const res = await harness.pushWarm.warmFollowUpPush({
        reference: 'prf_mfu_42',
        now: NOW,
        onStep: (event) => {
          steps.push(event);
        },
      });

      expect(res).toMatchObject({
        status: 'completed',
        reference: 'prf_mfu_42',
        resolvedFollowUpId: 'mfu_42',
        resolvedMessageId: 'msg_sent_42',
        resolvedThreadId: 'thr_sent_42',
        notificationResolved: false,
        followUpsSynced: true,
        conversationsCached: 1,
        messagesCached: 1,
        safeHtmlCached: 1,
        skippedUnsafeHtmlCount: 0,
        stoppedOnDiskFull: false,
        aborted: false,
        staleGeneration: false,
        failedSteps: [],
      });

      // Verify exact order: target message/HTML/conversation warmed BEFORE badge counts
      expect(seenRoutes).toEqual([
        '/api/v1/push/notifications/{id}',
        '/api/v1/mail/follow-ups',
        '/api/v1/mail/messages/{id}',
        '/api/v1/mail/messages/{id}/html',
        '/api/v1/mail/conversations/{id}',
        '/api/v1/mail/follow-ups/counts',
      ]);

      expect(await harness.reader.readFollowUps()).toEqual(followUpsData);
      expect(await harness.reader.readFollowUpCounts()).toEqual(followUpCounts);
      expect(await harness.reader.readMessageDetail('msg_sent_42')).toMatchObject({
        id: 'msg_sent_42',
      });
      expect(await harness.reader.readSafeHtml('msg_sent_42')).not.toBeNull();
      expect(steps.map((s) => s.kind)).toEqual([
        'follow_ups',
        'message_detail',
        'safe_html',
        'conversation',
        'follow_up_counts',
      ]);
      expect(steps[0]).toMatchObject({ kind: 'follow_ups', latestSeq: '301' });
      expect(steps[4]).toMatchObject({ kind: 'follow_up_counts', latestSeq: '305' });
    } finally {
      await harness.close();
    }
  });

  it('warms direct sent-message follow-up target FIRST before follow-ups list and counts', async () => {
    const seenRoutes: string[] = [];
    const apiClient = {
      GET: jest.fn(async (route: string) => {
        seenRoutes.push(route);
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: jsonResponse({}),
            data: {
              type: 'mail_followup',
              id: 'mfu_direct',
              target_kind: 'mail_message',
              target_id: 'msg_direct_1',
              url: '/mail?view=follow_ups&message=msg_direct_1',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          return {
            response: jsonResponse({}),
            data: makeMessageDetail({
              id: 'msg_direct_1',
              thread_id: 'thr_direct_1',
              has_html: false,
            }),
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: jsonResponse({}),
            data: makeConversation({ id: 'thr_direct_1' }),
          };
        }
        if (route === '/api/v1/mail/follow-ups') {
          return { response: jsonResponse({}), data: { due: [], waiting: [] } };
        }
        if (route === '/api/v1/mail/follow-ups/counts') {
          return { response: jsonResponse({}), data: { due_count: 0, waiting_count: 0 } };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const res = await harness.pushWarm.warmFollowUpPush({ reference: 'prf_direct' });
      expect(res.status).toBe('completed');
      expect(res.resolvedFollowUpId).toBe('mfu_direct');
      expect(res.resolvedMessageId).toBe('msg_direct_1');
      expect(res.resolvedThreadId).toBe('thr_direct_1');
      expect(seenRoutes).toEqual([
        '/api/v1/push/notifications/{id}',
        '/api/v1/mail/messages/{id}',
        '/api/v1/mail/conversations/{id}',
        '/api/v1/mail/follow-ups',
        '/api/v1/mail/follow-ups/counts',
      ]);
    } finally {
      await harness.close();
    }
  });

  it('handles 426, 401, 404/410, isForeground() deferral, rebuild-generation discard, and disk-full containment in warmFollowUpPush', async () => {
    const appTooOldCalls: AppTooOldDetails[] = [];
    const apiClient = {
      GET: jest.fn(async (route: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (route === '/api/v1/push/notifications/{id}') {
          const ref = opts?.params?.path?.id;
          if (ref === 'prf_426') {
            return {
              response: new Response(
                JSON.stringify({ detail: 'Upgrade', min_mobile_protocol_revision: 12 }),
                { status: 426, headers: { 'Content-Type': 'application/json' } },
              ),
              error: { detail: 'Upgrade', min_mobile_protocol_revision: 12 },
            };
          }
          if (ref === 'prf_401') {
            return { response: jsonResponse({}, { status: 401 }) };
          }
          if (ref === 'prf_410') {
            return { response: jsonResponse({}, { status: 410 }) };
          }
          return {
            response: jsonResponse({}),
            data: { type: 'mail_followup', id: 'mfu_1', resolved: false },
          };
        }
        if (route === '/api/v1/mail/follow-ups') {
          return { response: jsonResponse({}, { seq: 401 }), data: { due: [], waiting: [] } };
        }
        if (route === '/api/v1/mail/follow-ups/counts') {
          return {
            response: jsonResponse({}, { seq: 402 }),
            data: { due_count: 0, waiting_count: 0 },
          };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const res426 = await harness.pushWarm.warmFollowUpPush({
        reference: 'prf_426',
        onAppTooOld: (d) => appTooOldCalls.push(d),
      });
      expect(res426.status).toBe('app_too_old');
      expect(appTooOldCalls[0]?.minMobileProtocolRevision).toBe(12);

      const res401 = await harness.pushWarm.warmFollowUpPush({ reference: 'prf_401' });
      expect(res401.status).toBe('unauthorized');

      const res410 = await harness.pushWarm.warmFollowUpPush({ reference: 'prf_410' });
      expect(res410.status).toBe('not_found');
      expect(res410.followUpsSynced).toBe(true);

      const fgRes = await harness.pushWarm.warmFollowUpPush({
        reference: 'prf_fg',
        isForeground: () => true,
      });
      expect(fgRes.status).toBe('deferred_foreground');

      const staleRes = await harness.pushWarm.warmFollowUpPush({
        reference: 'prf_stale',
        expectedGeneration: harness.ctx.cache.getRebuildGeneration() - 1,
      });
      expect(staleRes.status).toBe('stale_generation');
      expect(staleRes.staleGeneration).toBe(true);

      const trippedGuard = createDiskFullGuard();
      await trippedGuard.run(async () => {
        throw makeSqliteFullError();
      });
      const diskFullRes = await harness.pushWarm.warmFollowUpPush({
        reference: 'prf_disk',
        diskFullGuard: trippedGuard,
      });
      expect(diskFullRes.status).toBe('disk_full');
      expect(diskFullRes.stoppedOnDiskFull).toBe(true);

      // Mid-run SQLite SQLITE_FULL during follow-ups list write is contained per run.
      harness.ctx.sqlite.failNextTransaction(makeSqliteFullError());
      const midDiskFull = await harness.pushWarm.warmFollowUpPush({ reference: 'prf_mid_disk' });
      expect(midDiskFull.status).toBe('disk_full');
      expect(midDiskFull.stoppedOnDiskFull).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('handles mid-run rebuild discard and downstream 401/426 in warmFollowUpPush', async () => {
    const followUpsGate = createDeferred<void>();
    const followUpsStarted = createDeferred<void>();
    let followUpsMode: 'wait_rebuild' | '401' | '426' = 'wait_rebuild';
    const appTooOldCalls: AppTooOldDetails[] = [];

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: jsonResponse({}),
            data: { type: 'mail_followup', id: 'mfu_mid', resolved: false },
          };
        }
        if (route === '/api/v1/mail/follow-ups') {
          if (followUpsMode === 'wait_rebuild') {
            followUpsStarted.resolve();
            await followUpsGate.promise;
            return {
              response: jsonResponse({}, { seq: 701 }),
              data: { due: [], waiting: [] },
            };
          }
          if (followUpsMode === '401') {
            return { response: jsonResponse({}, { status: 401 }) };
          }
          return {
            response: new Response(
              JSON.stringify({ detail: 'Upgrade', min_mobile_protocol_revision: 16 }),
              { status: 426, headers: { 'Content-Type': 'application/json' } },
            ),
            error: { detail: 'Upgrade', min_mobile_protocol_revision: 16 },
          };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const steps: MailPushWarmStepEvent[] = [];
      const rebuildRun = harness.pushWarm.warmFollowUpPush({
        reference: 'prf_fu_rebuild',
        onStep: (e) => {
          steps.push(e);
        },
      });
      await followUpsStarted.promise;
      await harness.ctx.cache.rebuild();
      followUpsGate.resolve();
      const rebuildRes = await rebuildRun;
      expect(rebuildRes.status).toBe('stale_generation');
      expect(rebuildRes.staleGeneration).toBe(true);
      expect(steps).toEqual([]);

      followUpsMode = '401';
      const unauthRes = await harness.pushWarm.warmFollowUpPush({ reference: 'prf_fu_401' });
      expect(unauthRes.status).toBe('unauthorized');

      followUpsMode = '426';
      const oldRes = await harness.pushWarm.warmFollowUpPush({
        reference: 'prf_fu_426',
        onAppTooOld: (d) => appTooOldCalls.push(d),
      });
      expect(oldRes.status).toBe('app_too_old');
      expect(appTooOldCalls).toEqual([{ minMobileProtocolRevision: 16 }]);
    } finally {
      await harness.close();
    }
  });

  it('forwards non-abort push:reference catch errors to onBackgroundError in warmNewMailPush and warmFollowUpPush (Standards #13)', async () => {
    const netErr = new Error('network unreachable');
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    let mode: 'network' | 'abort' = 'network';

    const apiClient = {
      GET: jest.fn(async () => {
        throw mode === 'network' ? netErr : abortErr;
      }),
    } as unknown as OutpostApiClient;

    const harness = await createPushWarmHarness({ apiClient });
    try {
      const mailRes = await harness.pushWarm.warmNewMailPush({ reference: 'prf_net_mail' });
      expect(mailRes.status).toBe('failed');
      expect(mailRes.failedSteps).toEqual(['push:reference']);

      const fuRes = await harness.pushWarm.warmFollowUpPush({ reference: 'prf_net_fu' });
      expect(fuRes.status).toBe('failed');
      expect(fuRes.failedSteps).toEqual(['push:reference']);

      expect(harness.backgroundErrors).toEqual([netErr, netErr]);

      mode = 'abort';
      const abortController = new AbortController();
      const mailAbortPromise = harness.pushWarm.warmNewMailPush({
        reference: 'prf_abort_mail',
        signal: abortController.signal,
      });
      await mailAbortPromise;
      expect(harness.backgroundErrors).toEqual([netErr, netErr]);
    } finally {
      await harness.close();
    }
  });
});
