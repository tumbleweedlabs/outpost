import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import { requireData, type components } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { MOBILE_CAPABILITIES, hasCapability } from '../../src/auth/capabilities';
import { DEFAULT_APP_PREFERENCES } from '../../src/core/runtime/app-stores';
import { CACHE_SCHEMA_VERSION, openMobileStorage } from '../../src/storage';
import { createDiskFullGuard } from '../../src/storage/disk-full';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import { createMobileAppStores } from '../../src/stores';
import { connectMobileSseStream } from '../../src/sync';
import { runMailBackgroundPrefetch } from '../../src/sync/mail-background-prefetch';
import {
  connectFakeMailAccount,
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

async function syncMailAndWaitFor<T>(
  server: TestOutpostServer,
  session: TestMobileSession,
  accountId: string,
  predicate: () => Promise<T | null>,
  signal?: AbortSignal,
): Promise<T> {
  const streamAbort = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, streamAbort.signal])
    : streamAbort.signal;

  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let resolveFound!: (value: T) => void;
  let rejectFound!: (error: unknown) => void;
  const foundPromise = new Promise<T>((resolve, reject) => {
    resolveFound = resolve;
    rejectFound = reject;
  });

  const finishSuccess = (value: T) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    resolveFound(value);
  };
  const finishError = (error: unknown) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    rejectFound(error);
  };

  const check = () => {
    if (settled) return;
    if (checking) {
      recheckQueued = true;
      return;
    }
    checking = true;
    void (async () => {
      try {
        for (;;) {
          recheckQueued = false;
          if (settled) return;
          const result = await predicate();
          if (result !== null) {
            finishSuccess(result);
            return;
          }
          if (!recheckQueued) return;
        }
      } catch (error) {
        finishError(error);
      } finally {
        checking = false;
      }
    })();
  };

  let syncTriggered = false;
  const streamPromise = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    signal: combinedSignal,
    pillars: ['mail'],
    onOpen() {
      if (!syncTriggered) {
        syncTriggered = true;
        void session.apiClient
          .POST('/api/v1/mail/accounts/{id}/sync', {
            params: { path: { id: accountId } },
          })
          .then((res) => {
            if (res.response.status !== 202) {
              finishError(
                new Error(
                  `POST /api/v1/mail/accounts/${accountId}/sync failed (${res.response.status})`,
                ),
              );
              return;
            }
            check();
          })
          .catch(finishError);
      } else {
        check();
      }
    },
    onEvent() {
      check();
    },
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(
            `Mail SSE stream ended before condition met (${outcome.kind}):\n${server.logs()}`,
          ),
        );
      }
    },
    (error) => {
      finishError(error);
    },
  );

  try {
    return await foundPromise;
  } finally {
    streamAbort.abort();
    await streamPromise;
  }
}

describe('Mobile cache.db v6 schema rebuild, Mail Views join tables, and live server mail_view_summaries (#1402)', () => {
  it('rebuilds cache.db cleanly from v5 to v6 while leaving durable.db and available-offline/ untouched, with indexed query plans', async () => {
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const scope = { instanceUrl: 'https://outpost.local', userId: 'usr_v6' };

    try {
      const storageV5 = await openMobileStorage({
        roots: device.roots,
        scope,
        driver,
        filesystem,
        cacheSchemaVersion: 5,
      });
      const availableOfflineFile = path.join(
        storageV5.layout.availableOfflineDir,
        'preserved-doc.pdf',
      );
      try {
        await storageV5.durable.enqueuePendingChange({
          id: 'chg_v5_durable_intact',
          itemKey: 'task:tsk_1',
          entityType: 'task',
          entityId: 'tsk_1',
          action: 'task.complete',
          payload: { completed: true },
          idempotencyKey: 'idem-v5-v6-int',
        });
        await storageV5.cache.setSyncCursor('999');
        await mkdir(storageV5.layout.availableOfflineDir, { recursive: true });
        await writeFile(availableOfflineFile, 'keep-available-offline-bytes');
      } finally {
        await storageV5.close();
      }

      const storageV6 = await openMobileStorage({
        roots: device.roots,
        scope,
        driver,
        filesystem,
      });
      try {
        assert.equal(CACHE_SCHEMA_VERSION, 6);
        assert.equal(storageV6.cacheRebuiltOnOpen, true);
        assert.equal(storageV6.previousCacheSchemaVersion, 5);
        assert.equal(storageV6.cache.schemaVersion, 6);
        assert.equal(await storageV6.cache.getSyncCursor(), null);

        // durable.db and available-offline/ are completely untouched.
        const durableRow = await storageV6.durable.getPendingChangeById('chg_v5_durable_intact');
        assert.equal(durableRow?.id, 'chg_v5_durable_intact');
        assert.equal(await filesystem.exists(availableOfflineFile), true);
        assert.equal(await readFile(availableOfflineFile, 'utf8'), 'keep-available-offline-bytes');

        // Verify all 4 v6 tables exist and their query plans use dedicated indexes.
        const tables = await storageV6.cache.withDatabase(async (db) => {
          const rows = await db.getAll<{ readonly name: string }>(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
          );
          return new Set(rows.map((r) => r.name));
        });
        assert.ok(tables.has('mail_cached_conversation_views'));
        assert.ok(tables.has('mail_cached_message_views'));
        assert.ok(tables.has('tasks_cached_items'));
        assert.ok(tables.has('tasks_cached_view_order'));

        const plans = await storageV6.cache.withDatabase(async (db) => {
          const convViewPlan = await db.getAll<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN
             SELECT c.thread_id
             FROM mail_cached_conversation_views cv
             JOIN mail_cached_conversations c ON c.thread_id = cv.thread_id
             WHERE cv.view_id = 'vip'
             ORDER BY cv.latest_at_ms DESC, cv.thread_id ASC
             LIMIT 50`,
          );
          const msgViewPlan = await db.getAll<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN
             SELECT m.message_id
             FROM mail_cached_message_views mv
             JOIN mail_cached_messages m ON m.message_id = mv.message_id
             WHERE mv.view_id = 'vip'
             ORDER BY mv.date_ms DESC, mv.message_id ASC
             LIMIT 50`,
          );
          const taskOrderPlan = await db.getAll<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN
             SELECT t.task_id
             FROM tasks_cached_view_order vo
             JOIN tasks_cached_items t ON t.task_id = vo.task_id
             WHERE vo.view_name = 'today'
             ORDER BY vo.ordinal ASC, vo.task_id ASC`,
          );
          const taskRefPlan = await db.getAll<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN
             SELECT task_id FROM tasks_cached_items WHERE task_ref_lower = 't-42'`,
          );
          return {
            convView: convViewPlan.map((r) => r.detail).join('\n'),
            msgView: msgViewPlan.map((r) => r.detail).join('\n'),
            taskOrder: taskOrderPlan.map((r) => r.detail).join('\n'),
            taskRef: taskRefPlan.map((r) => r.detail).join('\n'),
          };
        });
        assert.match(plans.convView, /idx_mail_cached_conv_views_lookup/);
        assert.match(plans.msgView, /idx_mail_cached_msg_views_lookup/);
        assert.match(plans.taskOrder, /idx_tasks_cached_view_order_lookup/);
        assert.match(plans.taskRef, /idx_tasks_cached_items_ref/);
      } finally {
        await storageV6.close();
      }
    } finally {
      await device.cleanup();
    }
  });

  it('populates mail_cached_conversation_views and mail_cached_message_views from live Mail View prefetch, additive mail_view_summaries, and thread/detail loads', async (t) => {
    const server = await startTestOutpostServer({
      fakeMail: true,
      signal: t.signal,
    });
    t.after(() => server.stop());

    const device = await createTempMobileStorageRoots();
    t.after(() => device.cleanup());

    assert.ok(server.fakeMail, 'expected fakeMail server');
    const fakeMail = server.fakeMail;

    const session = await server.bootstrapMobileSession({
      email: 'views-v6@example.test',
      username: 'viewsv6',
    });

    const capsData = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    const hasMailViewSummaries = hasCapability(
      capsData.capabilities,
      MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES,
    );

    const account = await connectFakeMailAccount(session, fakeMail);

    // Register a Mail VIP and a Rule-backed Mail View before delivering messages.
    const vipRes = await session.apiClient.POST('/api/v1/mail/vips', {
      body: { email_address: 'ceo@partner.example' },
    });
    assert.equal(vipRes.response.status, 201);

    const ruleRes = await session.apiClient.POST('/api/v1/mail/rules', {
      body: {
        name: 'Finance Rule',
        match_mode: 'all',
        conditions: [{ field: 'subject', operator: 'contains', value: 'Quarterly Invoice' }],
        actions: [],
        show_as_view: true,
        view_name: 'Finance',
      },
    });
    assert.equal(ruleRes.response.status, 201);
    const createdRule = requireData(ruleRes);

    await fakeMail.deliverMessage({
      from: 'ceo@partner.example',
      to: [fakeMail.username],
      subject: 'Executive VIP Update',
      body: 'Key milestone update from the CEO.',
      date: '2026-12-23T09:00:00Z',
    });
    await fakeMail.deliverMessage({
      from: 'billing@partner.example',
      to: [fakeMail.username],
      subject: 'Quarterly Invoice #402',
      body: 'Attached invoice for Q4.',
      date: '2026-12-23T08:00:00Z',
    });

    // Wait event-driven over Mail SSE until both messages are synced and indexed into views.
    const { folders, vipConv, ruleConv } = await syncMailAndWaitFor<{
      readonly folders: readonly components['schemas']['MailFolderResource'][];
      readonly vipConv: components['schemas']['MailConversationSummary'];
      readonly ruleConv: components['schemas']['MailConversationSummary'];
    }>(
      server,
      session,
      account.id,
      async () => {
        const [foldersRes, vipViewRes, ruleViewRes] = await Promise.all([
          session.apiClient.GET('/api/v1/mail/folders'),
          session.apiClient.GET('/api/v1/mail/views/{id}/conversations', {
            params: { path: { id: 'vip' } },
          }),
          session.apiClient.GET('/api/v1/mail/views/{id}/conversations', {
            params: { path: { id: createdRule.id } },
          }),
        ]);
        const fItems = foldersRes.data?.items ?? [];
        const vItem = vipViewRes.data?.items?.find((c) => c.subject === 'Executive VIP Update');
        const rItem = ruleViewRes.data?.items?.find((c) => c.subject === 'Quarterly Invoice #402');
        if (fItems.length > 0 && vItem && rItem) {
          return { folders: fItems, vipConv: vItem, ruleConv: rItem };
        }
        return null;
      },
      t.signal,
    );

    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver,
      filesystem,
    });
    t.after(() => storage.close());

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    t.after(() => queryClient.clear());

    const teardownFns: (() => void | Promise<void>)[] = [];
    const stores = createMobileAppStores({
      scope: { instanceUrl: server.baseUrl, familyId: 'fam_1', userId: session.userId },
      storage: { cache: storage.cache },
      apiClient: session.apiClient,
      backgroundApiClient: session.apiClient,
      getCapabilities: () => capsData.capabilities,
      httpTransport: {
        instanceUrl: server.baseUrl,
        getAccessToken: () => session.accessToken,
        fetchImpl: globalThis.fetch,
        protocolRevision: 1,
      },
      createDiskFullGuard: (opts) => createDiskFullGuard(opts),
      getPreferences: async () => DEFAULT_APP_PREFERENCES,
      registerSessionTeardown: (fn) => {
        teardownFns.push(fn);
        return () => {
          const idx = teardownFns.indexOf(fn);
          if (idx >= 0) {
            teardownFns.splice(idx, 1);
          }
        };
      },
    });
    t.after(async () => {
      for (const fn of [...teardownFns]) {
        await fn();
      }
    });

    // 1. Daytime short prefetch warms every visible Mail View (built-in VIP + Rule-backed Finance)
    //    and populates mail_cached_conversation_views + mail_cached_message_views!
    const prefetchRes = await runMailBackgroundPrefetch({
      stores,
      queryClient,
      capabilities: capsData.capabilities,
      budget: 'short',
      now: () => Date.parse('2026-12-24T00:00:00Z'),
    });
    assert.equal(prefetchRes.stoppedOnDiskFull, false);
    assert.ok(
      prefetchRes.mailViewsPrefetched >= 2,
      `Expected >=2 visible Mail Views prefetched, got ${prefetchRes.mailViewsPrefetched}`,
    );

    const cachedVipPage = await stores.mail.readListPage({
      selection: { kind: 'mail_view', id: 'vip' },
      grouping: true,
      folders,
    });
    assert.ok(
      cachedVipPage.items.some((i) => i.id === vipConv.id),
      'VIP Mail View must be immediately readable from mail_cached_conversation_views',
    );

    const cachedRulePage = await stores.mail.readListPage({
      selection: { kind: 'mail_view', id: createdRule.id },
      grouping: true,
      folders,
    });
    assert.ok(
      cachedRulePage.items.some((i) => i.id === ruleConv.id),
      'Rule-backed Mail View must be immediately readable from mail_cached_conversation_views',
    );

    // 2. When the server advertises `mail_view_summaries` (#1383, post-v1.0.4), clear cache.db
    //    and prove additive views on regular Inbox fetches populate mail_cached_conversation_views
    //    (grouped) and mail_cached_message_views (flat) without hitting /api/v1/mail/views/{id}/... first.
    if (hasMailViewSummaries) {
      await storage.cache.rebuild();

      await stores.mail.fetchListPage({
        selection: { kind: 'unified', id: 'all_inboxes' },
        grouping: true,
        capabilities: capsData.capabilities,
        folders,
      });
      const vipFromSummary = await stores.mail.readListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: true,
        folders,
      });
      assert.ok(
        vipFromSummary.items.some((i) => i.id === vipConv.id),
        'Additive views on Inbox conversation summaries must populate mail_cached_conversation_views',
      );
      const ruleFromSummary = await stores.mail.readListPage({
        selection: { kind: 'mail_view', id: createdRule.id },
        grouping: true,
        folders,
      });
      assert.ok(
        ruleFromSummary.items.some((i) => i.id === ruleConv.id),
        'Additive views on Inbox conversation summaries must populate rule view membership',
      );

      await stores.mail.fetchListPage({
        selection: { kind: 'unified', id: 'all_inboxes' },
        grouping: false,
        capabilities: capsData.capabilities,
        folders,
      });
      const flatVipFromSummary = await stores.mail.readListPage({
        selection: { kind: 'mail_view', id: 'vip' },
        grouping: false,
        folders,
      });
      assert.ok(
        flatVipFromSummary.items.some((i) => i.id === vipConv.latest_message_id),
        'Additive views on Inbox message summaries must populate mail_cached_message_views',
      );
    }

    // 3. Thread & message detail fetches write to cache.db and read back immediately via
    //    stores.mail.readConversation / stores.mail.readMessageDetail.
    const liveConvRes = await stores.mail.fetchConversation({
      threadId: vipConv.id,
      isOffline: false,
    });
    assert.equal(liveConvRes.conversation?.id, vipConv.id);
    const cachedConv = await stores.mail.readConversation(vipConv.id);
    assert.equal(cachedConv?.id, vipConv.id);
    assert.equal(cachedConv?.subject, 'Executive VIP Update');

    const liveMsgRes = await stores.mail.fetchMessageDetail({
      messageId: vipConv.latest_message_id,
      isOffline: false,
    });
    assert.equal(liveMsgRes.message?.id, vipConv.latest_message_id);
    const cachedMsg = await stores.mail.readMessageDetail(vipConv.latest_message_id);
    assert.equal(cachedMsg?.id, vipConv.latest_message_id);
    assert.match(cachedMsg?.text_body ?? '', /Key milestone update from the CEO/);
  });
});
