/** @jest-environment node */
import { LATEST_SEQ_HEADER, type OutpostApiClient } from '@outpost/api-client';

import type { SessionTeardownCallback } from '../../core/runtime/app-stores';
import type {
  MailAccountResource,
  MailConversation,
  MailDraftsViewPage,
  MailFolderResource,
  MailFollowUpCounts,
  MailFollowUpListResponse,
  MailMessageDetail,
  MailOutboxResource,
  MailScheduledPage,
  MailSnoozeCounts,
  MailVIPListResponse,
  MailViewResource,
} from '../../mail/domain';
import { DEFAULT_BLOCKED_CSP } from '../../mail/html-pipeline';
import { createSyncReconcileCoordinator } from '../core/reconcile-coordinator';
import {
  createDeferred,
  createStoreCoreTestContext,
  createStrictSyncReconcileStoreDelegates,
} from '../core/test-harness';
import { createMailReadThroughStore, type MailReadThroughStore } from './index';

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

describe('createMailReadThroughStore assembly (#1787)', () => {
  it('exposes the complete frozen MailReadThroughStore surface and wires metadata, reads, fetches, projections, FTS5, sync reconciliation, prefetch, and push warm', async () => {
    const ctx = await createStoreCoreTestContext();
    const accounts: MailAccountResource[] = [
      {
        id: 'acc_1',
        email: 'alice@example.test',
        display_name: 'Alice',
        provider: 'imap',
        include_in_all_inboxes: true,
        local_copy_window: '90d',
        state: 'connected',
      } as unknown as MailAccountResource,
    ];
    const folders: MailFolderResource[] = [
      {
        id: 'fld_inbox',
        account_id: 'acc_1',
        role: 'inbox',
        display_name: 'Inbox',
        selectable: true,
        unread_count: 1,
        total_count: 1,
      } as unknown as MailFolderResource,
    ];
    const views: MailViewResource[] = [
      { id: 'vw_focus', name: 'Focus', slug: 'focus' } as unknown as MailViewResource,
    ];
    const followUpCounts = { due_count: 2, waiting_count: 1 } as unknown as MailFollowUpCounts;
    const snoozeCounts = { snoozed_count: 3 } as unknown as MailSnoozeCounts;
    const vips = { items: [] } as unknown as MailVIPListResponse;
    const followUps = { due: [], waiting: [] } as unknown as MailFollowUpListResponse;
    const draftsView = { items: [], has_more: false } as unknown as MailDraftsViewPage;
    const scheduled = { items: [], has_more: false } as unknown as MailScheduledPage;
    const outbox: MailOutboxResource[] = [];

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        switch (route) {
          case '/api/v1/mail/accounts':
            return { response: jsonResponse({}, { seq: 10 }), data: { items: accounts } };
          case '/api/v1/mail/folders':
            return { response: jsonResponse({}, { seq: 11 }), data: { items: folders } };
          case '/api/v1/mail/views':
            return { response: jsonResponse({}, { seq: 12 }), data: { items: views } };
          case '/api/v1/mail/follow-ups/counts':
            return { response: jsonResponse({}, { seq: 13 }), data: followUpCounts };
          case '/api/v1/mail/snoozes/counts':
            return { response: jsonResponse({}, { seq: 14 }), data: snoozeCounts };
          case '/api/v1/mail/vips':
            return { response: jsonResponse({}, { seq: 15 }), data: vips };
          case '/api/v1/mail/follow-ups':
            return { response: jsonResponse({}, { seq: 16 }), data: followUps };
          case '/api/v1/mail/drafts/view':
            return { response: jsonResponse({}, { seq: 17 }), data: draftsView };
          case '/api/v1/mail/scheduled':
            return { response: jsonResponse({}, { seq: 18 }), data: scheduled };
          case '/api/v1/mail/outbox':
            return { response: jsonResponse({}, { seq: 19 }), data: { items: outbox } };
          case '/api/v1/mail/conversations':
            return {
              response: jsonResponse({}, { seq: 20 }),
              data: { items: [], has_more: false, next_cursor: null },
            };
          case '/api/v1/mail/messages/{id}':
            return {
              response: jsonResponse({}, { seq: 21 }),
              data: {
                id: 'msg_1',
                thread_id: 'thr_1',
                account_id: 'acc_1',
                folder_id: 'fld_inbox',
                subject: 'Assembled store test',
                text_body: 'Hello world',
                received_at: '2026-12-23T10:00:00.000Z',
                is_read: false,
                is_flagged: false,
                has_html: true,
              } as unknown as MailMessageDetail,
            };
          case '/api/v1/mail/messages/{id}/html':
            return {
              response: jsonResponse({}, { seq: 22 }),
              data: {
                id: 'msg_1',
                html: '<!DOCTYPE html><html><body><p>Hello world</p></body></html>',
                content_security_policy: DEFAULT_BLOCKED_CSP,
                remote_content_blocked: true,
                blocked_remote_count: 0,
                inline_images: [],
                remote_images_loaded: false,
                remote_image_count: 0,
                sender_address: 'alice@example.test',
                sender_always_loads: false,
              },
            };
          case '/api/v1/mail/conversations/{id}':
            return {
              response: jsonResponse({}, { seq: 23 }),
              data: {
                id: 'thr_1',
                account_id: 'acc_1',
                subject: 'Assembled store test',
                drafts: [],
                messages: [
                  {
                    id: 'msg_1',
                    thread_id: 'thr_1',
                    account_id: 'acc_1',
                    folder_id: 'fld_inbox',
                    subject: 'Assembled store test',
                    snippet: 'Hello world',
                    received_at: '2026-12-23T10:00:00.000Z',
                    is_read: false,
                    is_flagged: false,
                    has_html: true,
                  },
                ],
              } as unknown as MailConversation,
            };
          case '/api/v1/push/notifications/{id}':
            return {
              response: jsonResponse({}),
              data: {
                type: 'mail',
                target_kind: 'mail_message',
                target_id: 'msg_1',
                resolved: false,
              },
            };
          default:
            return { response: jsonResponse({}, { status: 404 }) };
        }
      }),
    } as unknown as OutpostApiClient;

    try {
      const store: MailReadThroughStore = createMailReadThroughStore({
        core: ctx.core,
        userId: 'usr_1',
        apiClient,
        backgroundApiClient: apiClient,
        getCapabilities: () => [],
      });

      expect(Object.isFrozen(store)).toBe(true);
      expect(typeof store.captureFenceToken()).toBe('number');
      expect(store.captureGeneration()).toBe(ctx.cache.getRebuildGeneration());

      // All 10 metadata fetchers + readers
      expect((await store.fetchAccounts()).latestSeq).toBe('10');
      expect(await store.readAccounts()).toEqual(accounts);
      expect((await store.fetchFolders()).latestSeq).toBe('11');
      expect(await store.readFolders()).toEqual(folders);
      expect((await store.fetchViews()).latestSeq).toBe('12');
      expect(await store.readViews()).toEqual(views);
      expect((await store.fetchFollowUpCounts()).latestSeq).toBe('13');
      expect(await store.readFollowUpCounts()).toEqual(followUpCounts);
      expect((await store.fetchSnoozeCounts()).latestSeq).toBe('14');
      expect(await store.readSnoozeCounts()).toEqual(snoozeCounts);
      expect((await store.fetchVips()).latestSeq).toBe('15');
      expect(await store.readVips()).toEqual(vips);
      expect((await store.fetchFollowUps()).latestSeq).toBe('16');
      expect(await store.readFollowUps()).toEqual(followUps);
      expect((await store.fetchDraftsView()).latestSeq).toBe('17');
      expect(await store.readDraftsView()).toEqual(draftsView);
      expect((await store.fetchScheduled()).latestSeq).toBe('18');
      expect(await store.readScheduled()).toEqual(scheduled);
      expect((await store.fetchOutbox()).latestSeq).toBe('19');
      expect(await store.readOutbox()).toEqual(outbox);

      // Push warm + local reads + FTS5 indexing
      const pushRes = await store.warmNewMailPush({ reference: 'prf_assembled' });
      expect(pushRes.status).toBe('completed');
      expect(await store.readMessageDetail('msg_1')).toMatchObject({ id: 'msg_1' });
      expect(await store.readConversation('thr_1')).toMatchObject({ id: 'thr_1' });
      expect(await store.readMessagesByThread('thr_1')).toHaveLength(1);
      expect(await store.readSafeHtml('msg_1')).not.toBeNull();

      const ftsRes = await store.upsertSearchItems([
        {
          messageId: 'msg_1',
          threadId: 'thr_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Assembled store test',
          senderName: 'Alice',
          senderAddress: 'alice@example.test',
          snippet: 'Hello world',
          date: '2026-12-23T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ]);
      expect(ftsRes.ok).toBe(true);
      expect(ftsRes.writtenCount).toBe(1);

      // Coordinator sync delete shares the exact write-epoch + tombstone fence state with fetches:
      // capture a pre-delete fenceToken, run sync delete, then verify stale fetch cannot resurrect.
      const preDeleteToken = store.captureFenceToken();
      const coordinator = createSyncReconcileCoordinator({
        cache: ctx.core.cache,
        queue: ctx.core.queue,
        fences: ctx.core.fences,
        storeDelegates: createStrictSyncReconcileStoreDelegates({
          mail: store.reconcileSyncChanges,
        }),
      });
      const reconcileRes = await coordinator.reconcileSyncChanges([
        {
          seq: 50,
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: 'msg_1',
          op: 'delete',
        },
      ]);
      expect(reconcileRes.ok).toBe(true);
      expect(await store.readMessageDetail('msg_1')).toBeNull();
      expect(await store.readSafeHtml('msg_1')).toBeNull();

      // A stale write captured before the sync delete must NOT resurrect msg_1.
      const staleFetch = await store.fetchMessageDetail({
        messageId: 'msg_1',
        fenceToken: preDeleteToken,
      });
      expect(staleFetch.cacheWrite.committed).toBe(false);
      expect(await store.readMessageDetail('msg_1')).toBeNull();

      // Background prefetch runs cleanly through the assembled store.
      const prefetchRes = await store.prefetchBackground({ budget: 'short' });
      expect(prefetchRes.aborted).toBe(false);
      expect(prefetchRes.stoppedOnDiskFull).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  });

  it('aborts and drains active warmNewMailPush runs during registerSessionTeardown strictly before close', async () => {
    const ctx = await createStoreCoreTestContext();
    const teardownCallbacks: SessionTeardownCallback[] = [];
    const requestStarted = createDeferred<void>();

    const apiClient = {
      GET: jest.fn(async (_route: string, opts?: { signal?: AbortSignal }) => {
        requestStarted.resolve();
        await new Promise<void>((_resolve, reject) => {
          if (opts?.signal?.aborted) {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            return;
          }
          opts?.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
        return { response: jsonResponse({}) };
      }),
    } as unknown as OutpostApiClient;

    try {
      const store = createMailReadThroughStore({
        core: ctx.core,
        userId: 'usr_1',
        apiClient,
        backgroundApiClient: apiClient,
        registerSessionTeardown: (fn) => {
          teardownCallbacks.push(fn);
          return () => undefined;
        },
      });

      let pushSettled = false;
      const pushPromise = store.warmNewMailPush({ reference: 'prf_teardown' }).then((res) => {
        pushSettled = true;
        return res;
      });

      await requestStarted.promise;
      expect(pushSettled).toBe(false);
      expect(teardownCallbacks).toHaveLength(1);

      // Running teardown callback must abort AND await settlement of the active push warm.
      await teardownCallbacks[0]!();
      expect(pushSettled).toBe(true);

      const pushRes = await pushPromise;
      expect(pushRes.status).toBe('aborted');
      expect(pushRes.aborted).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it('does not hang registerSessionTeardown when a push-warm onStep callback stalls', async () => {
    const ctx = await createStoreCoreTestContext();
    const teardownCallbacks: SessionTeardownCallback[] = [];
    const stepEntered = createDeferred<void>();
    const neverResolves = new Promise<void>(() => undefined);

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: jsonResponse({}),
            data: { type: 'mail', target_kind: 'mail_message', target_id: 'msg_1', resolved: true },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return { response: jsonResponse({}, { seq: 1 }), data: { items: [] } };
        }
        return { response: jsonResponse({}, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    try {
      const store = createMailReadThroughStore({
        core: ctx.core,
        userId: 'usr_1',
        apiClient,
        backgroundApiClient: apiClient,
        registerSessionTeardown: (fn) => {
          teardownCallbacks.push(fn);
          return () => undefined;
        },
      });

      const runPromise = store.warmNewMailPush({
        reference: 'prf_stalled_step',
        onStep: async () => {
          stepEntered.resolve();
          await neverResolves;
        },
      });

      await stepEntered.promise;
      await teardownCallbacks[0]!();
      const res = await runPromise;
      expect(res.status).toBe('aborted');
      expect(res.aborted).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it('isolates write epochs and tombstone fences across two store instances (ADR-0036)', async () => {
    const ctxA = await createStoreCoreTestContext();
    const ctxB = await createStoreCoreTestContext();
    const dummyApi = { GET: jest.fn() } as unknown as OutpostApiClient;

    try {
      const storeA = createMailReadThroughStore({
        core: ctxA.core,
        userId: 'usr_a',
        apiClient: dummyApi,
        backgroundApiClient: dummyApi,
      });
      const storeB = createMailReadThroughStore({
        core: ctxB.core,
        userId: 'usr_b',
        apiClient: dummyApi,
        backgroundApiClient: dummyApi,
      });

      await storeA.upsertMessages([
        {
          messageId: 'msg_shared_id',
          threadId: 'thr_1',
          accountId: 'acc_1',
          folderId: 'fld_1',
          dateIso: '2026-12-23T10:00:00.000Z',
          isRead: false,
          isFlagged: false,
          detail: { id: 'msg_shared_id', subject: 'User A' },
        },
      ]);
      await storeA.evictMessages(['msg_shared_id'], { fence: true });

      // Store B is completely unaffected by Store A's fence/epoch for the same ID.
      const resB = await storeB.upsertMessages([
        {
          messageId: 'msg_shared_id',
          threadId: 'thr_1',
          accountId: 'acc_1',
          folderId: 'fld_1',
          dateIso: '2026-12-23T10:00:00.000Z',
          isRead: false,
          isFlagged: false,
          detail: { id: 'msg_shared_id', subject: 'User B' },
        },
      ]);
      expect(resB.writtenCount).toBe(1);
      expect(await storeA.readMessageDetail('msg_shared_id')).toBeNull();
      expect(await storeB.readMessageDetail('msg_shared_id')).toMatchObject({
        id: 'msg_shared_id',
        subject: 'User B',
      });
    } finally {
      await ctxA.cleanup();
      await ctxB.cleanup();
    }
  });
});
