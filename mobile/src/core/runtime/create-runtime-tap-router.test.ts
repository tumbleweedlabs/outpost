import { QueryObserver } from '@tanstack/react-query';

import { createSessionMetadataStore } from '../../auth/wipe';
import type { AuthCredentialRecord } from '../contracts';
import { createDefaultMobileAppStores } from './app-stores';
import {
  createTestRuntimePorts,
  createTestWorkspaceRuntime,
  waitForSnapshot,
} from './test-harness';

function makeAuthRecord(overrides: Partial<AuthCredentialRecord> = {}): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.test',
    clientId: 'outpost-mobile',
    familyId: 'oaf_tap_1',
    refreshToken: 'ref_tap_1',
    accessToken: 'acc_tap_1',
    accessExpiresAt: new Date(Date.parse('2026-01-15T13:00:00.000Z')).toISOString(),
    pendingAttemptId: null,
    ...overrides,
  };
}

function makeSseResponse(signal?: AbortSignal | null): Response {
  const stream = new ReadableStream({
    start(controller) {
      if (signal?.aborted) {
        try {
          controller.close();
        } catch {
          // Already closed.
        }
        return;
      }
      signal?.addEventListener(
        'abort',
        () => {
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        },
        { once: true },
      );
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('createMobileWorkspaceRuntime tapRouter stores.mail wiring (#1791)', () => {
  it('wires activeWorkspace.stores.mail and cachedCapabilities into the bound NotificationTapRouter', async () => {
    const conversationPayload = {
      id: 'thr_rt_1',
      account_id: 'acc_rt_1',
      subject: 'Runtime tap thread',
      messages: [
        {
          id: 'msg_rt_in_thr',
          thread_id: 'thr_rt_1',
          account_id: 'acc_rt_1',
          folder_id: 'fld_inbox',
          subject: 'Runtime tap thread',
          snippet: 'Persisted via stores.mail',
          received_at: '2026-12-24T09:00:00Z',
          is_read: false,
          is_flagged: false,
          has_html: false,
        },
      ],
    };
    const messagePayload = {
      id: 'msg_rt_2',
      thread_id: 'thr_rt_2',
      account_id: 'acc_rt_1',
      folder_id: 'fld_inbox',
      subject: 'Runtime tap message',
      text_body: 'Persisted via stores.mail',
      received_at: '2026-12-24T09:05:00Z',
      is_read: false,
      is_flagged: true,
      has_html: false,
      views: ['vw_focus'],
    };

    const capabilities = ['mobile_oauth', 'mobile_pairing', 'mobile_push', 'mail_view_summaries'];
    const fetchImpl: typeof fetch = jest.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const signal =
          init?.signal ??
          (typeof input !== 'string' && !(input instanceof URL) ? input.signal : undefined);

        if (url.includes('/api/v1/events')) {
          return makeSseResponse(signal);
        }
        if (url.includes('/api/v1/sync/changes')) {
          return new Response(JSON.stringify({ items: [], latest_seq: 1, has_more: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/v1/meta')) {
          return new Response(
            JSON.stringify({
              server_version: '1.4.0',
              mobile_protocol_revision: 1,
              min_mobile_protocol_revision: 1,
              capabilities,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return new Response(
            JSON.stringify({
              capabilities,
              features: { mobile_push: false },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/me')) {
          return new Response(
            JSON.stringify({
              id: 'usr_tap_1',
              email: 'maya@example.test',
              username: 'maya',
              display_name: 'Maya Lin',
              is_admin: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/v1/mail/conversations/thr_rt_1')) {
          return new Response(JSON.stringify(conversationPayload), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'X-Outpost-Seq': '51' },
          });
        }
        if (url.endsWith('/api/v1/mail/messages/msg_rt_2')) {
          return new Response(JSON.stringify(messagePayload), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'X-Outpost-Seq': '52' },
          });
        }
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    );

    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialRecord: makeAuthRecord(),
        initialInstallMarker: true,
      },
      fetchImpl,
    });

    const pendingWrites: Promise<unknown>[] = [];

    try {
      await createSessionMetadataStore(
        harness.storageRoots,
        harness.ports.platform.textFileStore,
      ).write({
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_tap_1',
        userId: 'usr_tap_1',
        email: 'maya@example.test',
        displayName: 'Maya Lin',
        isAdmin: false,
      });

      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: (ctx) => {
          const stores = createDefaultMobileAppStores(ctx);
          const wrappedMail: typeof stores.mail = Object.freeze({
            ...stores.mail,
            upsertConversations: (...args: Parameters<typeof stores.mail.upsertConversations>) => {
              const p = stores.mail.upsertConversations(...args);
              pendingWrites.push(p);
              return p;
            },
            upsertMessages: (...args: Parameters<typeof stores.mail.upsertMessages>) => {
              const p = stores.mail.upsertMessages(...args);
              pendingWrites.push(p);
              return p;
            },
          });
          return Object.freeze({ ...stores, mail: wrappedMail });
        },
      });
      try {
        const detach = runtime.attachForeground(harness.uiShell);
        try {
          const snap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          const queryClient = runtime.getQueryClient();
          // Wait deterministically for `/api/v1/me/capabilities` to populate `cachedCapabilities`.
          if (!queryClient.getQueryData(['me', 'capabilities'])) {
            await new Promise<void>((resolve) => {
              const observer = new QueryObserver(queryClient, {
                queryKey: ['me', 'capabilities'],
                enabled: false,
              });
              const unsub = observer.subscribe((res) => {
                if (res.data) {
                  unsub();
                  resolve();
                }
              });
              if (queryClient.getQueryData(['me', 'capabilities'])) {
                unsub();
                resolve();
              }
            });
          }

          const mailStore = snap.activeWorkspace!.stores.mail;
          const tapRouter = harness.uiShell.getBoundTapRouter()!;
          expect(tapRouter).not.toBeNull();

          // Seed a stale view link on `thr_rt_1` to confirm `getCapabilities` clears it on tap.
          await mailStore.upsertConversations([
            {
              threadId: 'thr_rt_1',
              accountId: 'acc_rt_1',
              primaryFolderId: 'fld_inbox',
              folderIds: ['fld_inbox'],
              viewIds: ['vw_newsletters'],
              subject: 'Runtime tap thread',
              latestAt: '2026-12-24T09:00:00Z',
            },
          ]);
          pendingWrites.length = 0;

          const threadRes = await tapRouter.handleTap({
            launchMode: 'warm_tap',
            eventType: 'mail',
            targetKind: 'mail_thread',
            targetId: 'thr_rt_1',
            url: '/mail?message=thr_rt_1',
          });
          expect(threadRes).toMatchObject({
            status: 'opened_item',
            target: { kind: 'email-thread', id: 'thr_rt_1' },
          });

          const msgRes = await tapRouter.handleTap({
            launchMode: 'warm_tap',
            eventType: 'mail',
            targetKind: 'mail_message',
            targetId: 'msg_rt_2',
            url: '/mail?message=msg_rt_2',
          });
          expect(msgRes).toMatchObject({
            status: 'opened_item',
            target: { kind: 'email-message', id: 'msg_rt_2' },
          });

          expect(pendingWrites).toHaveLength(2);
          await Promise.all(pendingWrites);

          const storedConv = await mailStore.readConversation('thr_rt_1');
          const storedMsg = await mailStore.readMessageDetail('msg_rt_2');
          expect(storedConv).toEqual(conversationPayload);
          expect(storedMsg).toEqual(messagePayload);
          expect(await mailStore.listCachedConversations({ viewId: 'vw_newsletters' })).toEqual([]);
          expect(
            (await mailStore.listCachedMessages({ viewId: 'vw_focus' })).map((m) => m.messageId),
          ).toEqual(['msg_rt_2']);
        } finally {
          detach();
        }
      } finally {
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });
});
