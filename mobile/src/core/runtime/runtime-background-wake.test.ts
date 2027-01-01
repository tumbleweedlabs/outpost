import { createOutpostClient } from '@outpost/api-client';
import { hashKey, type QueryClient } from '@tanstack/react-query';

import { MOBILE_CAPABILITIES } from '../../auth/capabilities';
import { AUTH_LOCK_TIMEOUT_ERROR_CODE } from '../../auth/store';
import { createFileWipeInProgressMarkerStore, createSessionMetadataStore } from '../../auth/wipe';
import { LOCAL_REMINDER_ID_PREFIX } from '../../notifications/local-reminders-seam';
import {
  BACKGROUND_MAIL_SEND_TASK_NAME,
  BACKGROUND_TASK_RESULT,
  BACKGROUND_TASK_STATUS,
} from '../../queue/background-mail-send';
import { BACKGROUND_REFRESH_LOCK_TIMEOUT_MS } from '../../queue/background-refresh';
import { MAIL_PENDING_ACTIONS } from '../../queue/mail-replay-rules';
import * as notesReplayRules from '../../queue/notes-replay-rules';
import { NOTE_PENDING_ACTIONS } from '../../queue/notes-replay-rules';
import {
  createApiScratchpadTransport,
  getSharedScratchpadSession,
} from '../../notes/scratchpad-session';
import { SCRATCHPAD_OFFLINE_CACHE_KEY } from '../../notes';
import { WAITING_MAIL_REMINDER_ID_PREFIX } from '../../queue/waiting-reminder';
import { openCacheDatabase } from '../../storage/cache-db';
import { openDurableDatabase } from '../../storage/durable-db';
import { buildStorageLayout } from '../../storage/paths';
import { openMobileStorage } from '../../storage/storage';
import type { SqliteDatabase } from '../../storage/types';
import {
  createCalendarReadThroughStore,
  createDiskFullGuard,
  createMobileAppStores,
  createStoreCoreBundle,
} from '../../stores';
import type { AppPreferencesSnapshot, CreateAppStoresContext, MobileAppStores } from './app-stores';
import { executeRuntimeBackgroundTask, registerRuntimeBackgroundTask } from './background-wake';
import type { StartedRuntimeSession } from './create-runtime';
import { ME_PREFERENCES_QUERY_KEY } from './session-lifecycle';
import {
  createDeferred,
  createTestMobileAppStores,
  createTestRuntimePorts,
  createTestWorkspaceRuntime,
  flushMicrotasks,
  waitForSnapshot,
  type TestRuntimePortsHarness,
} from './test-harness';

const BASE_URL = 'https://outpost.example.test';
const INITIAL_EPOCH_MS = Date.parse('2026-01-15T12:00:00.000Z');

function makeAuthRecord(
  nowMs: number,
  overrides: Partial<{
    readonly instanceUrl: string;
    readonly familyId: string;
    readonly accessToken: string;
    readonly refreshToken: string;
    readonly accessExpiresAt: string;
    readonly userId: string;
    readonly capabilities: readonly string[];
  }> = {},
) {
  return {
    instanceUrl: overrides.instanceUrl ?? BASE_URL,
    clientId: 'mobile-test-client',
    familyId: overrides.familyId ?? 'oaf_bg_1',
    accessToken: overrides.accessToken ?? 'at_bg_1',
    refreshToken: overrides.refreshToken ?? 'rt_bg_1',
    accessExpiresAt: overrides.accessExpiresAt ?? new Date(nowMs + 15 * 60_000).toISOString(),
    pendingAttemptId: null,
    ...(overrides.userId !== undefined ? { userId: overrides.userId } : { userId: 'usr_bg_1' }),
    ...(overrides.capabilities ? { capabilities: overrides.capabilities } : {}),
  };
}

function wrapSqliteDatabaseClose(handle: SqliteDatabase, onClose: () => void): SqliteDatabase {
  return {
    path: handle.path,
    exec: (sql) => handle.exec(sql),
    run: (sql, params) => handle.run(sql, params),
    getFirst: (sql, params) => handle.getFirst(sql, params),
    getAll: (sql, params) => handle.getAll(sql, params),
    transaction: (fn) => handle.transaction(fn),
    close: async () => {
      onClose();
      return handle.close();
    },
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) },
  });
}

async function seedSessionMetadata(
  harness: TestRuntimePortsHarness,
  overrides: Partial<{
    readonly instanceUrl: string;
    readonly familyId: string;
    readonly userId: string;
  }> = {},
): Promise<void> {
  await createSessionMetadataStore(
    harness.storageRoots,
    harness.ports.platform.textFileStore,
  ).write({
    instanceUrl: overrides.instanceUrl ?? BASE_URL,
    familyId: overrides.familyId ?? 'oaf_bg_1',
    userId: overrides.userId ?? 'usr_bg_1',
    email: 'alex@example.test',
    displayName: 'Alex',
  });
}

async function seedQueuedMailSend(
  harness: TestRuntimePortsHarness,
  options: {
    readonly id?: string;
    readonly serverDraftId?: string;
    readonly localDraftId?: string;
    readonly createdAt?: string;
    readonly includeCacheDb?: boolean;
    readonly syncCursor?: string;
    readonly preferences?: AppPreferencesSnapshot;
  } = {},
) {
  const layout = buildStorageLayout(harness.storageRoots, {
    instanceUrl: BASE_URL,
    userId: 'usr_bg_1',
  });
  const createdAt = options.createdAt ?? harness.clock.nowIso();
  const id = options.id ?? 'pc_mail_send_1';
  const serverDraftId = options.serverDraftId ?? 'drf_srv_1';
  const localDraftId = options.localDraftId ?? 'local_drf_1';

  const durableStore = await openDurableDatabase({
    dbPath: layout.durableDbPath,
    driver: harness.ports.platform.sqliteDriver,
    now: () => createdAt,
  });
  try {
    await durableStore.enqueuePendingChange({
      id,
      itemKey: `mail:draft:${localDraftId}`,
      entityType: 'mail_draft',
      entityId: localDraftId,
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      idempotencyKey: `idem_${id}`,
      payload: {
        localDraftId,
        serverDraftId,
      },
      createdAt,
    });
  } finally {
    await durableStore.close();
  }

  if (options.includeCacheDb) {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: layout.cacheDbPath,
      driver: harness.ports.platform.sqliteDriver,
      now: () => createdAt,
    });
    try {
      if (options.syncCursor) {
        await cacheStore.setSyncCursor(options.syncCursor, createdAt);
      }
      if (options.preferences) {
        await cacheStore.saveQuerySnapshot({
          queryHash: hashKey(ME_PREFERENCES_QUERY_KEY),
          queryKey: ME_PREFERENCES_QUERY_KEY,
          data: options.preferences,
          dataUpdatedAt: harness.clock.now(),
          etag: null,
          latestSeq: null,
          persistedAt: createdAt,
        });
      }
    } finally {
      await cacheStore.close();
    }
  }

  return layout;
}

describe('MobileWorkspaceRuntime runBackgroundWake', () => {
  describe('AC #1: foreground deferral & backgrounded live-session reuse', () => {
    it('defers immediately with deferred_to_foreground during cold boot, storage_error, and ready (gently kicking idle MobileSyncEngine)', async () => {
      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/v1/sync/changes')) {
          return jsonResponse({ items: [], has_more: false, latest_seq: 1 });
        }
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({
            capabilities: ['mail', 'notes'],
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '0.1.0',
          });
        }
        if (url.endsWith('/api/v1/me')) {
          return jsonResponse({
            id: 'usr_bg_1',
            email: 'alex@example.test',
            username: 'alex',
            display_name: 'Alex',
            is_admin: false,
          });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail', 'notes'] });
        }
        if (url.endsWith('/api/v1/health')) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });

      const bootGate = createDeferred<void>();
      let openCount = 0;
      let failFirstOpen = true;
      const baseDriver = harness.ports.platform.sqliteDriver;
      const countingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          openCount += 1;
          if (failFirstOpen) {
            await bootGate.promise;
            failFirstOpen = false;
            throw new Error('simulated storage open failure');
          }
          return baseDriver.open(dbPath);
        },
      };
      const ports = {
        ...harness.ports,
        platform: {
          ...harness.ports.platform,
          sqliteDriver: countingDriver,
        },
      };

      await seedSessionMetadata(harness);

      const runtime = createTestWorkspaceRuntime({ ports });
      try {
        // 1. Cold `booting` while foregrounded -> immediate deferral, zero extra opens.
        await flushMicrotasks(20);
        expect(runtime.getSnapshot().phase.kind).toBe('booting');
        const opensBeforeBootWake = openCount;
        const bootWake = await runtime.runBackgroundWake({ trigger: 'periodic' });
        expect(bootWake).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'deferred_to_foreground',
        });
        expect(openCount).toBe(opensBeforeBootWake);

        // 2. `storage_error` while foregrounded -> immediate deferral, zero extra opens.
        bootGate.resolve();
        await waitForSnapshot(runtime, (s) => s.phase.kind === 'storage_error');
        const opensDuringError = openCount;
        const errorWake = await runtime.runBackgroundWake({
          trigger: 'push_new_mail',
          pushWake: { reference: 'prf_fg_err', collapseId: null, eventType: 'mail' },
        });
        expect(errorWake).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'deferred_to_foreground',
        });
        expect(openCount).toBe(opensDuringError);

        // 3. `ready` while foregrounded -> defers without kicking connected syncEngine,
        //    and gently kicks syncEngine when idle.
        runtime.retryStartupStorage();
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const syncEngine = readySnap.activeWorkspace!.syncEngine;
        const triggerSpy = jest.spyOn(syncEngine, 'triggerSyncNow');
        const getSnapSpy = jest.spyOn(syncEngine, 'getSnapshot');

        getSnapSpy.mockReturnValue({ ...syncEngine.getSnapshot(), sseState: 'connected' });
        const connectedWake = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(connectedWake).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'deferred_to_foreground',
        });
        expect(triggerSpy).not.toHaveBeenCalled();

        getSnapSpy.mockReturnValue({ ...syncEngine.getSnapshot(), sseState: 'idle' });
        const idleWake = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(idleWake).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'deferred_to_foreground',
        });
        expect(triggerSpy).toHaveBeenCalledTimes(1);
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('reuses open storage while backgrounded, sends queued mail, refreshes PendingChangesEngine snapshot, and warms visible push without opening extra SQLite handles', async () => {
      const sentUrls: string[] = [];
      const observedPrefetchBudgets: string[] = [];
      const observedPushWakes: { readonly ref: string; readonly hasDeltaCatchUp: boolean }[] = [];

      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/sync/changes')) {
          return jsonResponse({ items: [], has_more: false, latest_seq: 12 });
        }
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({
            capabilities: [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '0.1.0',
          });
        }
        if (url.endsWith('/api/v1/me')) {
          return jsonResponse({
            id: 'usr_bg_1',
            email: 'alex@example.test',
            username: 'alex',
            display_name: 'Alex',
            is_admin: false,
          });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY] });
        }
        if (method === 'POST' && url.endsWith('/api/v1/mail/drafts/drf_live_bg/send')) {
          sentUrls.push(url);
          return jsonResponse({ queued: true, message_id: 'msg_live_sent' }, 202);
        }
        if (url.endsWith('/api/v1/health')) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS, {
            capabilities: [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
          }),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          createBackgroundReadPrefetchSteps: (ctx) => {
            observedPrefetchBudgets.push(ctx.budget);
            return {};
          },
          runVisiblePushWarmPrefetch: async (ctx) => {
            observedPushWakes.push({
              ref: ctx.reference,
              hasDeltaCatchUp: typeof ctx.runDeltaCatchUp === 'function',
            });
            await ctx.runDeltaCatchUp?.();
            return { status: 'completed' };
          },
        },
      });

      let openCount = 0;
      const baseDriver = harness.ports.platform.sqliteDriver;
      const countingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          openCount += 1;
          return baseDriver.open(dbPath);
        },
      };
      const ports = {
        ...harness.ports,
        platform: {
          ...harness.ports.platform,
          sqliteDriver: countingDriver,
        },
      };

      await seedSessionMetadata(harness);
      const runtime = createTestWorkspaceRuntime({ ports });
      try {
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const workspace = readySnap.activeWorkspace!;
        const opensAfterReady = openCount;

        // Background the app, seed a <24h queued email directly in durable.db + reminder,
        // and refresh queue snapshot so the mounted PendingChangesEngine sees it.
        harness.foregroundLifecycle.setState('background');
        await workspace.storage.durable.enqueuePendingChange({
          id: 'pc_live_send_1',
          itemKey: 'mail:draft:local_live_1',
          entityType: 'mail_draft',
          entityId: 'local_live_1',
          action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
          idempotencyKey: 'idem_live_send_1',
          payload: {
            localDraftId: 'local_live_1',
            serverDraftId: 'drf_live_bg',
          },
          createdAt: harness.clock.nowIso(),
        });
        await workspace.queueEngine.refreshSnapshot();
        expect(workspace.queueEngine.getSnapshot().items.map((i) => i.id)).toContain(
          'pc_live_send_1',
        );

        await harness.notificationsAdapter.scheduleNotificationAsync({
          identifier: `${WAITING_MAIL_REMINDER_ID_PREFIX}pc_live_send_1`,
          title: 'Outpost',
          body: 'Waiting to send',
          triggerAtMs: harness.clock.now() + 7_200_000,
          delaySeconds: 7200,
          channelId: 'outpost-waiting-mail-send',
          data: {
            kind: 'waiting_mail_send',
            pendingChangeId: 'pc_live_send_1',
            localDraftId: 'local_live_1',
            itemKey: 'mail:draft:local_live_1',
          },
        });

        // 1. Periodic background wake reuses open storage, sends the email, cancels its reminder,
        //    and refreshes the mounted PendingChangesEngine snapshot cleanly.
        const periodicRes = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(periodicRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(openCount).toBe(opensAfterReady);
        expect(sentUrls).toEqual([`${BASE_URL}/api/v1/mail/drafts/drf_live_bg/send`]);
        expect(workspace.queueEngine.getSnapshot().items.map((i) => i.id)).not.toContain(
          'pc_live_send_1',
        );
        expect(harness.notificationsAdapter.getScheduled()).toHaveLength(0);
        expect(observedPrefetchBudgets).toEqual(['short']);
        // Live session delta catch-up advances sync cursor in open cache.db.
        expect((await workspace.storage.cache.getSyncCursor())?.lastSeq).toBe('12');

        // 2. Processing wake delivers full budget and still reuses open storage.
        const fullRes = await runtime.runBackgroundWake({ trigger: 'processing' });
        expect(fullRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(observedPrefetchBudgets).toEqual(['short', 'full']);
        expect(openCount).toBe(opensAfterReady);

        // 3. Visible push_new_mail wake reuses open storage + foreground delta catch-up.
        const pushRes = await runtime.runBackgroundWake({
          trigger: 'push_new_mail',
          pushWake: { reference: 'prf_live_1', collapseId: 'c1', eventType: 'mail' },
        });
        expect(pushRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(openCount).toBe(opensAfterReady);
        expect(observedPushWakes).toEqual([{ ref: 'prf_live_1', hasDeltaCatchUp: true }]);
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('gates live-session PendingChangesEngine replays via backgroundGate during background wakes (replaying only safe changes, holding unsafe changes until foreground return) without engaging the gate on foreground deferral', async () => {
      const replayedRequests: string[] = [];
      const bgRsvpReplayedOnForeground = createDeferred<void>();

      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/sync/changes')) {
          return jsonResponse({ items: [], has_more: false, latest_seq: 1 });
        }
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({
            capabilities: [MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY],
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '0.1.0',
          });
        }
        if (url.endsWith('/api/v1/me')) {
          return jsonResponse({
            id: 'usr_bg_1',
            email: 'alex@example.test',
            username: 'alex',
            display_name: 'Alex',
            is_admin: false,
          });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: [MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY] });
        }
        if (method === 'POST' && url.endsWith('/api/v1/mail/messages/actions')) {
          replayedRequests.push('POST /api/v1/mail/messages/actions');
          return jsonResponse({ updated: 1 }, 200);
        }
        if (
          method === 'POST' &&
          url.endsWith('/api/v1/mail/messages/msg_rsvp_fg/invitation/response')
        ) {
          replayedRequests.push('POST /api/v1/mail/messages/msg_rsvp_fg/invitation/response');
          return jsonResponse({ status: 'accepted' }, 200);
        }
        if (
          method === 'POST' &&
          url.endsWith('/api/v1/mail/messages/msg_rsvp_bg/invitation/response')
        ) {
          replayedRequests.push('POST /api/v1/mail/messages/msg_rsvp_bg/invitation/response');
          bgRsvpReplayedOnForeground.resolve();
          return jsonResponse({ status: 'accepted' }, 200);
        }
        if (url.endsWith('/api/v1/health')) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS, {
            capabilities: [MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY],
          }),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });

      await seedSessionMetadata(harness);
      const runtime = createTestWorkspaceRuntime(harness);
      try {
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const workspace = readySnap.activeWorkspace!;

        // 1. Foreground deferral never engages backgroundGate: an unsafe RSVP enqueued in
        //    foreground right after a deferred wake replays immediately.
        const deferredWake = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(deferredWake).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'deferred_to_foreground',
        });

        await workspace.storage.durable.enqueuePendingChange({
          id: 'pc_fg_rsvp_1',
          itemKey: 'mail_invitation:msg_rsvp_fg',
          entityType: 'mail_invitation',
          entityId: 'msg_rsvp_fg',
          action: MAIL_PENDING_ACTIONS.INVITATION_RESPOND,
          idempotencyKey: '55555555-5555-4555-8555-555555555551',
          payload: {
            messageId: 'msg_rsvp_fg',
            status: 'accepted',
            isRecurring: false,
          },
          createdAt: harness.clock.nowIso(),
        });
        await workspace.queueEngine.refreshSnapshot();
        await workspace.queueEngine.flush({ ignoreBackoff: true });
        expect(replayedRequests).toEqual([
          'POST /api/v1/mail/messages/msg_rsvp_fg/invitation/response',
        ]);
        expect(await workspace.storage.durable.listPendingChanges()).toEqual([]);

        // 2. Background the app and queue BOTH a safe triage action (ARCHIVE) and an unsafe
        //    external-notification action (INVITATION_RESPOND).
        harness.foregroundLifecycle.setState('background');
        replayedRequests.length = 0;

        await workspace.storage.durable.enqueuePendingChange({
          id: 'pc_bg_safe_archive',
          itemKey: 'mail_action:archive:msg_arch_1',
          entityType: 'mail_message',
          entityId: 'msg_arch_1',
          action: MAIL_PENDING_ACTIONS.ARCHIVE,
          idempotencyKey: '55555555-5555-4555-8555-555555555552',
          payload: {
            messageIds: ['msg_arch_1'],
          },
          createdAt: harness.clock.nowIso(),
        });
        await workspace.storage.durable.enqueuePendingChange({
          id: 'pc_bg_unsafe_rsvp',
          itemKey: 'mail_invitation:msg_rsvp_bg',
          entityType: 'mail_invitation',
          entityId: 'msg_rsvp_bg',
          action: MAIL_PENDING_ACTIONS.INVITATION_RESPOND,
          idempotencyKey: '55555555-5555-4555-8555-555555555553',
          payload: {
            messageId: 'msg_rsvp_bg',
            status: 'accepted',
            isRecurring: false,
          },
          createdAt: harness.clock.nowIso(),
        });
        await workspace.queueEngine.refreshSnapshot();

        // 3. Background wake engages backgroundGate: ONLY the safe ARCHIVE replays while the
        //    unsafe INVITATION_RESPOND stays held in durable.db.
        const bgWake = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(bgWake).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(replayedRequests).toEqual(['POST /api/v1/mail/messages/actions']);
        const remainingAfterBg = await workspace.storage.durable.listPendingChanges();
        expect(remainingAfterBg.map((row) => ({ id: row.id, status: row.status }))).toEqual([
          { id: 'pc_bg_unsafe_rsvp', status: 'pending' },
        ]);

        // 4. Returning to foreground triggers backgroundGate.onForeground() -> resume(),
        //    replaying the previously held unsafe RSVP automatically.
        harness.foregroundLifecycle.setState('foreground');
        await bgRsvpReplayedOnForeground.promise;
        await flushMicrotasks(20);

        expect(replayedRequests).toEqual([
          'POST /api/v1/mail/messages/actions',
          'POST /api/v1/mail/messages/msg_rsvp_bg/invitation/response',
        ]);
        expect(await workspace.storage.durable.listPendingChanges()).toEqual([]);
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });
  });

  describe('AC #2: cold headless wake guardrails, cache.db-optional mail send, no delta cursor advance & createAppStores', () => {
    it('does NOT run full foreground boot and skips cleanly on wipe marker, unreadable credentials, mismatched metadata, or missing durable.db', async () => {
      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
        },
      });

      const sessionStarterSpy = jest.fn(async (): Promise<StartedRuntimeSession> => {
        throw new Error('foreground sessionStarter must not run on cold background wake');
      });
      const openedPaths: string[] = [];
      const baseDriver = harness.ports.platform.sqliteDriver;
      const trackingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          openedPaths.push(dbPath);
          return baseDriver.open(dbPath);
        },
      };
      const resolveRootsSpy = jest.fn(() => harness.storageRoots);
      const ports = {
        ...harness.ports,
        platform: {
          ...harness.ports.platform,
          resolveStorageRoots: resolveRootsSpy,
          sqliteDriver: trackingDriver,
        },
      };

      const runtime = createTestWorkspaceRuntime(
        { ports },
        {},
        { sessionStarter: sessionStarterSpy },
      );
      try {
        // Construction in background must NOT trigger foreground boot.
        await flushMicrotasks(25);
        expect(resolveRootsSpy).not.toHaveBeenCalled();
        expect(sessionStarterSpy).not.toHaveBeenCalled();
        expect(runtime.getSnapshot().phase.kind).toBe('booting');
        expect(runtime.getSnapshot().splashReleased).toBe(false);
        expect(runtime.getSnapshot().authStore).toBeNull();

        const markerStore = createFileWipeInProgressMarkerStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );

        // Guardrail A: wipe-in-progress marker present -> skips cleanly before opening SQLite.
        await seedSessionMetadata(harness);
        await seedQueuedMailSend(harness);
        await markerStore.write({ reason: 'user_sign_out' });
        expect(await runtime.runBackgroundWake({ trigger: 'app_refresh' })).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'skipped',
        });
        expect(openedPaths).toEqual([]);
        await markerStore.clear();

        // Guardrail B: unreadable/temporarily unavailable credentials -> skips cleanly.
        harness.authBridge.simulateTemporarilyUnavailable('Keychain locked');
        expect(await runtime.runBackgroundWake({ trigger: 'app_refresh' })).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'skipped',
        });
        expect(openedPaths).toEqual([]);
        harness.authBridge.clearTemporarilyUnavailable();

        // Guardrail C: mismatched session metadata (familyId) -> skips cleanly.
        await seedSessionMetadata(harness, { familyId: 'oaf_other_family' });
        expect(await runtime.runBackgroundWake({ trigger: 'app_refresh' })).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'skipped',
        });
        expect(openedPaths).toEqual([]);

        // Guardrail D: missing durable.db -> skips cleanly.
        await seedSessionMetadata(harness, { userId: 'usr_no_db' });
        expect(await runtime.runBackgroundWake({ trigger: 'app_refresh' })).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'skipped',
        });
        expect(openedPaths).toEqual([]);
        expect(sessionStarterSpy).not.toHaveBeenCalled();
        expect(runtime.getSnapshot().authStore).toBeNull();
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('flushes <24h queued mail headlessly WITHOUT requiring cache.db (cache.db-optional) and cancels its waiting-mail reminder', async () => {
      const sentUrls: string[] = [];
      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url.endsWith('/api/v1/mail/drafts/drf_no_cache/send')) {
          sentUrls.push(url);
          return jsonResponse({ queued: true, message_id: 'msg_sent_no_cache' }, 202);
        }
        return jsonResponse({ capabilities: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });

      const createAppStoresSpy = jest.fn(() => createTestMobileAppStores());
      const openedPaths: string[] = [];
      const baseDriver = harness.ports.platform.sqliteDriver;
      const trackingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          openedPaths.push(dbPath);
          return baseDriver.open(dbPath);
        },
      };
      const ports = {
        ...harness.ports,
        platform: {
          ...harness.ports.platform,
          sqliteDriver: trackingDriver,
        },
      };

      await seedSessionMetadata(harness);
      const layout = await seedQueuedMailSend(harness, {
        id: 'pc_no_cache_1',
        serverDraftId: 'drf_no_cache',
        localDraftId: 'local_no_cache',
        includeCacheDb: false,
      });
      await harness.notificationsAdapter.scheduleNotificationAsync({
        identifier: `${WAITING_MAIL_REMINDER_ID_PREFIX}pc_no_cache_1`,
        title: 'Outpost',
        body: 'Waiting',
        triggerAtMs: harness.clock.now() + 7_200_000,
        delaySeconds: 7200,
        channelId: 'outpost-waiting-mail-send',
        data: {
          kind: 'waiting_mail_send',
          pendingChangeId: 'pc_no_cache_1',
          localDraftId: 'local_no_cache',
          itemKey: 'mail:draft:local_no_cache',
        },
      });

      expect(await harness.ports.platform.filesystem.exists(layout.cacheDbPath)).toBe(false);

      const runtime = createTestWorkspaceRuntime(
        { ports },
        { createAppStores: createAppStoresSpy },
      );
      try {
        const res = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(res).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(sentUrls).toEqual([`${BASE_URL}/api/v1/mail/drafts/drf_no_cache/send`]);
        expect(harness.notificationsAdapter.getScheduled()).toHaveLength(0);
        // Only durable.db was opened; cache.db was never opened or created; createAppStores not called.
        expect(openedPaths).toEqual([layout.durableDbPath]);
        expect(await harness.ports.platform.filesystem.exists(layout.cacheDbPath)).toBe(false);
        expect(createAppStoresSpy).not.toHaveBeenCalled();

        // Confirm pending change row was removed from durable.db.
        const verifyDurable = await openDurableDatabase({
          dbPath: layout.durableDbPath,
          driver: baseDriver,
        });
        try {
          expect(await verifyDurable.listPendingChanges()).toHaveLength(0);
        } finally {
          await verifyDurable.close();
        }
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('opens cache.db for cold prefetch and push_new_mail, uses short-lived local QueryClient, invokes createAppStores with headless cache.db getPreferences, drains teardowns before close, and never advances sync_cursor', async () => {
      const requestedUrls: string[] = [];
      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        requestedUrls.push(`${method} ${url}`);
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({ capabilities: ['mail', 'notes'] });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail', 'notes'] });
        }
        if (method === 'POST' && url.endsWith('/api/v1/mail/drafts/drf_with_cache/send')) {
          return jsonResponse({ queued: true, message_id: 'msg_with_cache' }, 202);
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const observedStoreContexts: {
        readonly hasDurable: boolean;
        readonly prefs: AppPreferencesSnapshot;
      }[] = [];
      const teardownEvents: string[] = [];
      const observedPrefetchQueryClients: QueryClient[] = [];
      const observedPushContexts: {
        readonly queryClient: QueryClient | undefined;
        readonly timezone: string | null | undefined;
        readonly isGrouped: boolean | undefined;
        readonly reconcileHeadlessPillarDelta: boolean | undefined;
        readonly hasRunDeltaCatchUp: boolean;
      }[] = [];

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          createBackgroundReadPrefetchSteps: (ctx) => {
            observedPrefetchQueryClients.push(ctx.queryClient);
            ctx.queryClient.setQueryData(['headless-temp'], { transient: true });
            return {
              prefetchMail: async () => undefined,
            };
          },
          runVisiblePushWarmPrefetch: async (ctx) => {
            observedPushContexts.push({
              queryClient: ctx.queryClient,
              timezone: ctx.timezone,
              isGrouped: ctx.isGrouped,
              reconcileHeadlessPillarDelta: ctx.reconcileHeadlessPillarDelta,
              hasRunDeltaCatchUp: typeof ctx.runDeltaCatchUp === 'function',
            });
            return { status: 'completed' };
          },
        },
      });

      await seedSessionMetadata(harness);
      const persistedPrefs: AppPreferencesSnapshot = {
        calendar_timezone: 'America/Denver',
        show_hidden_files: true,
        mail_conversation_grouping: false,
        mail_hidden_views: ['spam'],
      };
      const layout = await seedQueuedMailSend(harness, {
        id: 'pc_with_cache_1',
        serverDraftId: 'drf_with_cache',
        localDraftId: 'local_with_cache',
        includeCacheDb: true,
        syncCursor: '42',
        preferences: persistedPrefs,
      });

      const baseDriver = harness.ports.platform.sqliteDriver;
      const trackingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          const handle = await baseDriver.open(dbPath);
          if (dbPath === layout.cacheDbPath) {
            return wrapSqliteDatabaseClose(handle, () => {
              teardownEvents.push('cache:close');
            });
          }
          return handle;
        },
      };
      const ports = {
        ...harness.ports,
        platform: {
          ...harness.ports.platform,
          sqliteDriver: trackingDriver,
        },
      };

      const createAppStores = (ctx: CreateAppStoresContext) => {
        ctx.registerSessionTeardown(async () => {
          const prefs = await ctx.getPreferences();
          observedStoreContexts.push({
            hasDurable: ctx.storage.durable !== null && ctx.storage.durable !== undefined,
            prefs,
          });
          teardownEvents.push('store:teardown');
        });
        return createTestMobileAppStores();
      };

      const runtime = createTestWorkspaceRuntime({ ports }, { createAppStores });
      try {
        // 1. Cold periodic wake: opens cache.db for read_prefetch, invokes createAppStores,
        //    drains teardown strictly before cache.db close, uses local QueryClient, skips general delta catch-up.
        const periodicRes = await runtime.runBackgroundWake({ trigger: 'processing' });
        expect(periodicRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });

        expect(observedPrefetchQueryClients).toHaveLength(1);
        expect(observedPrefetchQueryClients[0]).not.toBe(runtime.getQueryClient());
        expect(runtime.getQueryClient().getQueryData(['headless-temp'])).toBeUndefined();
        expect(observedStoreContexts).toEqual([{ hasDurable: true, prefs: persistedPrefs }]);
        expect(teardownEvents).toEqual(['store:teardown', 'cache:close']);
        // General delta catch-up MUST NOT have run!
        expect(requestedUrls.some((entry) => entry.includes('/api/v1/sync/changes'))).toBe(false);

        // 2. Cold push_new_mail wake: opens cache.db with durable=null, invokes createAppStores,
        //    passes headless preferences + reconcileHeadlessPillarDelta=true and NO runDeltaCatchUp.
        teardownEvents.length = 0;
        const pushRes = await runtime.runBackgroundWake({
          trigger: 'push_new_mail',
          pushWake: { reference: 'prf_cold_1', collapseId: null, eventType: 'mail' },
        });
        expect(pushRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(observedPushContexts).toHaveLength(1);
        expect(observedPushContexts[0]!.queryClient).not.toBe(runtime.getQueryClient());
        expect(observedPushContexts[0]!.timezone).toBe('America/Denver');
        expect(observedPushContexts[0]!.isGrouped).toBe(false);
        expect(observedPushContexts[0]!.reconcileHeadlessPillarDelta).toBe(true);
        expect(observedPushContexts[0]!.hasRunDeltaCatchUp).toBe(false);
        expect(observedStoreContexts[1]).toEqual({ hasDurable: false, prefs: persistedPrefs });
        expect(teardownEvents).toEqual(['store:teardown', 'cache:close']);

        // Saved sync_cursor in cache.db MUST remain untouched at '42'.
        const { store: verifyCache } = await openCacheDatabase({
          dbPath: layout.cacheDbPath,
          driver: baseDriver,
        });
        try {
          expect((await verifyCache.getSyncCursor())?.lastSeq).toBe('42');
        } finally {
          await verifyCache.close();
        }
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });
  });

  describe('AC #3: mid-wake foregrounding abort & arbiter lease handoff', () => {
    it('aborts an in-flight cold headless wake cleanly on mid-wake foregrounding so foreground storage open acquires the arbiter lease promptly', async () => {
      const timeline: string[] = [];
      const coldPrefetchEntered = createDeferred<void>();
      const releaseColdPrefetch = createDeferred<void>();

      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({
            capabilities: ['mail', 'notes'],
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '0.1.0',
          });
        }
        if (url.endsWith('/api/v1/me')) {
          return jsonResponse({
            id: 'usr_bg_1',
            email: 'alex@example.test',
            username: 'alex',
            display_name: 'Alex',
            is_admin: false,
          });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail', 'notes'] });
        }
        if (url.includes('/api/v1/sync/changes')) {
          return jsonResponse({ items: [], has_more: false, latest_seq: 5 });
        }
        if (url.endsWith('/api/v1/health')) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          createBackgroundReadPrefetchSteps: () => ({
            prefetchMail: async (ctx) => {
              timeline.push('cold:prefetch_entered');
              coldPrefetchEntered.resolve();
              ctx.signal?.addEventListener(
                'abort',
                () => {
                  timeline.push('cold:aborted');
                  releaseColdPrefetch.resolve();
                },
                { once: true },
              );
              await releaseColdPrefetch.promise;
            },
          }),
        },
      });

      await seedSessionMetadata(harness);
      const layout = await seedQueuedMailSend(harness, {
        id: 'pc_mid_abort',
        serverDraftId: 'drf_mid_abort',
        includeCacheDb: true,
      });

      // Remove queued send so cold wake proceeds straight to read_prefetch.
      const cleanupDurable = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver: harness.ports.platform.sqliteDriver,
      });
      await cleanupDurable.removePendingChange('pc_mid_abort');
      await cleanupDurable.close();

      let coldOpenCount = 0;
      const baseDriver = harness.ports.platform.sqliteDriver;
      const trackingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          coldOpenCount += 1;
          const openSeq = coldOpenCount;
          if (openSeq <= 2) {
            timeline.push(`cold:open:${dbPath.endsWith('durable.db') ? 'durable' : 'cache'}`);
          } else {
            timeline.push(`fg:open:${dbPath.endsWith('durable.db') ? 'durable' : 'cache'}`);
          }
          const handle = await baseDriver.open(dbPath);
          return wrapSqliteDatabaseClose(handle, () => {
            if (openSeq <= 2) {
              timeline.push(`cold:close:${dbPath.endsWith('durable.db') ? 'durable' : 'cache'}`);
            }
          });
        },
      };
      const ports = {
        ...harness.ports,
        platform: {
          ...harness.ports.platform,
          sqliteDriver: trackingDriver,
        },
      };

      const runtime = createTestWorkspaceRuntime({ ports });
      try {
        const coldWakePromise = runtime.runBackgroundWake({ trigger: 'processing' });
        await coldPrefetchEntered.promise;

        // App moves to foreground mid-wake: must abort cold wake and start foreground boot
        // which acquires the arbiter lease strictly AFTER cold SQLite handles close!
        harness.foregroundLifecycle.setState('foreground');
        const detach = runtime.attachForeground(harness.uiShell);

        const [coldResult, readySnap] = await Promise.all([
          coldWakePromise,
          waitForSnapshot(runtime, (s) => s.phase.kind === 'ready'),
        ]);

        expect(coldResult).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Failed,
          outcome: 'aborted',
        });
        expect(readySnap.phase.kind).toBe('ready');

        // Verify strict single-writer ordering: BOTH cold handles closed BEFORE any foreground open!
        const lastColdCloseIdx = Math.max(
          timeline.indexOf('cold:close:cache'),
          timeline.indexOf('cold:close:durable'),
        );
        const firstFgOpenIdx = timeline.findIndex((entry) => entry.startsWith('fg:open:'));
        expect(timeline).toContain('cold:aborted');
        expect(lastColdCloseIdx).toBeGreaterThan(-1);
        expect(firstFgOpenIdx).toBeGreaterThan(lastColdCloseIdx);

        detach();
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });
  });

  describe('AC #4: deadlock-free headless terminal auth rejection (invalid_grant & auth.revoked)', () => {
    it('handles invalid_grant on cold periodic wake deadlock-free: writes wipe marker, cancels waiting-mail & local reminders, unregisters task, preserves SQLite files inline, and finishes wipe on next foreground launch', async () => {
      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/oauth/token')) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Revoked' }, 400);
        }
        return jsonResponse({ error: 'unexpected' }, 500);
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          // Expired access token forces refresh -> 400 invalid_grant!
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS, {
            accessExpiresAt: new Date(INITIAL_EPOCH_MS - 60_000).toISOString(),
          }),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });

      await seedSessionMetadata(harness);
      const layout = await seedQueuedMailSend(harness, {
        id: 'pc_revoked_1',
        serverDraftId: 'drf_revoked',
        includeCacheDb: true,
      });

      await harness.backgroundTaskAdapter.registerTaskAsync(BACKGROUND_MAIL_SEND_TASK_NAME, {
        minimumInterval: 15,
        processingInterval: 60,
        processingRequiresExternalPower: true,
      });
      await harness.notificationsAdapter.scheduleNotificationAsync({
        identifier: `${WAITING_MAIL_REMINDER_ID_PREFIX}pc_revoked_1`,
        title: 'Outpost',
        body: 'Waiting mail',
        triggerAtMs: harness.clock.now() + 7_200_000,
        delaySeconds: 7200,
        channelId: 'outpost-waiting-mail-send',
        data: { kind: 'waiting_mail_send' },
      });
      await harness.notificationsAdapter.scheduleNotificationAsync({
        identifier: `${LOCAL_REMINDER_ID_PREFIX}cal_evt_1`,
        title: 'Calendar',
        body: 'Meeting soon',
        triggerAtMs: harness.clock.now() + 600_000,
        delaySeconds: 600,
        channelId: 'outpost-local-reminders',
        data: { kind: 'calendar_reminder' },
      });

      const runtime = createTestWorkspaceRuntime(harness);
      try {
        const wakeRes = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(wakeRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'skipped',
        });

        // 1. Durable wipe-in-progress marker is written on disk.
        const markerStore = createFileWipeInProgressMarkerStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        const marker = await markerStore.read();
        expect(marker).not.toBeNull();
        expect(marker?.reason).toBe('refresh_rejected');

        // 2. Both waiting-mail AND local reminders were cancelled.
        expect(harness.notificationsAdapter.getScheduled()).toHaveLength(0);

        // 3. Background task was unregistered.
        expect(harness.backgroundTaskAdapter.getRegisteredTasks().size).toBe(0);

        // 4. SQLite files were NOT deleted inline (deadlock-free lease release!).
        expect(await harness.ports.platform.filesystem.exists(layout.durableDbPath)).toBe(true);
        expect(await harness.ports.platform.filesystem.exists(layout.cacheDbPath)).toBe(true);

        // 5. Next foreground launch finishes full ordered wipe via runStartupWipeRecovery!
        harness.foregroundLifecycle.setState('foreground');
        const detach = runtime.attachForeground(harness.uiShell);
        const signedOutSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out');
        expect(signedOutSnap.phase.kind).toBe('signed_out');
        expect(await markerStore.read()).toBeNull();
        expect(await harness.ports.platform.filesystem.exists(layout.durableDbPath)).toBe(false);
        expect(await harness.ports.platform.filesystem.exists(layout.cacheDbPath)).toBe(false);
        detach();
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('handles auth.revoked (HTTP 401 problem detail) during cold headless push_new_mail wake deadlock-free without inline file deletion', async () => {
      const fetchImpl = jest.fn(async () =>
        jsonResponse({ code: 'auth.revoked', message: 'Device revoked' }, 401),
      ) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          runVisiblePushWarmPrefetch: async (ctx) => {
            const res = await ctx.fetchImpl!(`${BASE_URL}/api/v1/mail/messages/msg_1`);
            return { status: res.status === 401 ? 'unauthorized' : 'completed' };
          },
        },
      });

      await seedSessionMetadata(harness);
      const layout = await seedQueuedMailSend(harness, { includeCacheDb: true });
      await harness.backgroundTaskAdapter.registerTaskAsync(BACKGROUND_MAIL_SEND_TASK_NAME, {
        minimumInterval: 15,
      });
      await harness.notificationsAdapter.scheduleNotificationAsync({
        identifier: `${LOCAL_REMINDER_ID_PREFIX}tsk_1`,
        title: 'Task',
        body: 'Due soon',
        triggerAtMs: harness.clock.now() + 600_000,
        delaySeconds: 600,
        channelId: 'outpost-local-reminders',
        data: { kind: 'task_reminder' },
      });

      const runtime = createTestWorkspaceRuntime(harness);
      try {
        const res = await runtime.runBackgroundWake({
          trigger: 'push_new_mail',
          pushWake: { reference: 'prf_revoked_1', collapseId: null, eventType: 'mail' },
        });
        expect(res).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'skipped',
        });

        const markerStore = createFileWipeInProgressMarkerStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        const marker = await markerStore.read();
        expect(marker?.reason).toBe('auth_revoked');
        expect(harness.notificationsAdapter.getScheduled()).toHaveLength(0);
        expect(harness.backgroundTaskAdapter.getRegisteredTasks().size).toBe(0);
        expect(await harness.ports.platform.filesystem.exists(layout.cacheDbPath)).toBe(true);
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });
  });

  describe('AC #5: wake coalescing/queueing, queue-time OS expiry, 3s auth lock, push serialization, task re-registration & silent Mail prefetch', () => {
    it('coalesces short onto short/full, queues full behind short, serializes push_new_mail (max concurrency 1) with periodic queued behind push, and honors trigger/reference-scoped OS expiry at queue time', async () => {
      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({ capabilities: ['mail'] });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail'] });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const pushOrder: string[] = [];
      let activePushCount = 0;
      let maxConcurrentPush = 0;
      const firstPushStarted = createDeferred<void>();
      const releaseFirstPush = createDeferred<void>();

      const periodicRuns: string[] = [];
      const shortStarted = createDeferred<void>();
      const releaseShort = createDeferred<void>();
      const processingStarted = createDeferred<void>();
      const releaseProcessing = createDeferred<void>();
      let observedAbortedAfterUnrelatedExpiry = false;
      let observedAbortedAfterMatchingExpiry = false;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          runVisiblePushWarmPrefetch: async (ctx) => {
            activePushCount += 1;
            maxConcurrentPush = Math.max(maxConcurrentPush, activePushCount);
            pushOrder.push(`start:${ctx.reference}`);
            try {
              if (ctx.reference === 'prf_1') {
                firstPushStarted.resolve();
                await releaseFirstPush.promise;
              }
              if (ctx.signal?.aborted) {
                return { status: 'aborted' };
              }
              pushOrder.push(`end:${ctx.reference}`);
              return { status: 'completed' };
            } finally {
              activePushCount -= 1;
            }
          },
          createBackgroundReadPrefetchSteps: (ctx) => ({
            prefetchMail: async (mailCtx) => {
              periodicRuns.push(ctx.budget);
              if (ctx.budget === 'short' && !shortStarted.isSettled()) {
                shortStarted.resolve();
                await releaseShort.promise;
              } else if (ctx.budget === 'full' && !processingStarted.isSettled()) {
                processingStarted.resolve();
                await releaseProcessing.promise;
                observedAbortedAfterUnrelatedExpiry = Boolean(mailCtx.signal?.aborted);
                harness.backgroundTaskAdapter.emitExpiration({ trigger: 'processing' });
                observedAbortedAfterMatchingExpiry = Boolean(mailCtx.signal?.aborted);
              }
            },
          }),
        },
      });

      await seedSessionMetadata(harness);
      const layout = await seedQueuedMailSend(harness, { includeCacheDb: true });
      const cleanDurable = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver: harness.ports.platform.sqliteDriver,
      });
      await cleanDurable.removePendingChange('pc_mail_send_1');
      await cleanDurable.close();

      const runtime = createTestWorkspaceRuntime(harness);
      try {
        // 1. Back-to-back push_new_mail wakes serialize strictly (max concurrency 1),
        //    reference-scoped OS expiry cancels only the matching queued push immediately,
        //    and a trailing periodic wake queues behind the push wakes instead of skipping.
        const p1 = executeRuntimeBackgroundTask(runtime, harness.backgroundTaskAdapter, {
          data: { trigger: 'push_new_mail', reference: 'prf_1', eventType: 'mail' },
        });
        await firstPushStarted.promise;

        const p2 = executeRuntimeBackgroundTask(runtime, harness.backgroundTaskAdapter, {
          data: { trigger: 'push_new_mail', reference: 'prf_2', eventType: 'calendar_reminder' },
        });
        const pExpired = executeRuntimeBackgroundTask(runtime, harness.backgroundTaskAdapter, {
          data: {
            trigger: 'push_new_mail',
            reference: 'prf_expired_in_queue',
            eventType: 'task_reminder',
          },
        });
        const periodicBehindPush = executeRuntimeBackgroundTask(
          runtime,
          harness.backgroundTaskAdapter,
          { data: { trigger: 'app_refresh' } },
        );

        // Coalesced duplicate short periodic wake shares the queued short slot!
        const coalescedShort = executeRuntimeBackgroundTask(
          runtime,
          harness.backgroundTaskAdapter,
          { data: { trigger: 'periodic' } },
        );

        // Full processing wake queues BEHIND the short periodic wake (never swallowed!).
        const fullBehindShort = executeRuntimeBackgroundTask(
          runtime,
          harness.backgroundTaskAdapter,
          { data: { trigger: 'processing' } },
        );

        await flushMicrotasks(15);
        expect(maxConcurrentPush).toBe(1);
        expect(pushOrder).toEqual(['start:prf_1']);

        // Emit reference-scoped expiry for the queued push -> aborts immediately without affecting prf_1 or prf_2!
        harness.backgroundTaskAdapter.emitExpiration({
          trigger: 'push_new_mail',
          reference: 'prf_expired_in_queue',
        });
        expect(await pExpired).toBe(BACKGROUND_TASK_RESULT.Failed);

        releaseFirstPush.resolve();
        expect(await p1).toBe(BACKGROUND_TASK_RESULT.Success);
        expect(await p2).toBe(BACKGROUND_TASK_RESULT.Success);
        expect(maxConcurrentPush).toBe(1);
        expect(pushOrder).toEqual(['start:prf_1', 'end:prf_1', 'start:prf_2', 'end:prf_2']);

        // Now the queued short periodic pass runs (shared by periodicBehindPush & coalescedShort).
        await shortStarted.promise;
        expect(periodicRuns).toEqual(['short']);
        releaseShort.resolve();
        expect(await periodicBehindPush).toBe(BACKGROUND_TASK_RESULT.Success);
        expect(await coalescedShort).toBe(BACKGROUND_TASK_RESULT.Success);

        // Now the queued full processing pass runs. Unrelated app_refresh expiry must NOT abort it;
        // matching processing expiry MUST abort it!
        await processingStarted.promise;
        harness.backgroundTaskAdapter.emitExpiration({ trigger: 'app_refresh' });
        releaseProcessing.resolve();
        expect(await fullBehindShort).toBe(BACKGROUND_TASK_RESULT.Failed);
        expect(observedAbortedAfterUnrelatedExpiry).toBe(false);
        expect(observedAbortedAfterMatchingExpiry).toBe(true);
        expect(periodicRuns).toEqual(['short', 'full']);
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('enforces the 3-second auth-lock timeout on periodic and push_new_mail wakes and skips cleanly when the lock is busy', async () => {
      const observedLockTimeouts: (number | undefined)[] = [];
      const fetchImpl = jest.fn(async () => {
        throw new Error('must not issue network calls when auth lock is busy');
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
        },
        fetchImpl,
      });

      const baseBridge = harness.authBridge;
      const lockBusyBridge = {
        ...baseBridge,
        refresh: async (opts: Parameters<typeof baseBridge.refresh>[0]) => {
          observedLockTimeouts.push(opts?.lockTimeoutMs);
          return {
            status: 'transient_error' as const,
            errorCode: AUTH_LOCK_TIMEOUT_ERROR_CODE,
            message: 'Auth refresh lock held by foreground/NSE',
          };
        },
      };

      await seedSessionMetadata(harness);
      await seedQueuedMailSend(harness, { includeCacheDb: true });

      const runtime = createTestWorkspaceRuntime({
        ports: {
          ...harness.ports,
          native: {
            ...harness.ports.native,
            authBridge: lockBusyBridge,
          },
        },
      });
      try {
        const periodicRes = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(periodicRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'skipped',
        });

        const pushRes = await runtime.runBackgroundWake({
          trigger: 'push_new_mail',
          pushWake: { reference: 'prf_lock_busy', collapseId: null, eventType: 'mail' },
        });
        expect(pushRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'skipped',
        });

        expect(observedLockTimeouts).toEqual([
          BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
          BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
        ]);
        expect(fetchImpl).not.toHaveBeenCalled();
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('idempotently registers the OS background task and re-registers automatically when schedule options change (including on signed-in session start)', async () => {
      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
        },
        fetchImpl: jest.fn(async (input: RequestInfo | URL) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/api/v1/meta')) {
            return jsonResponse({
              capabilities: ['mail'],
              mobile_protocol_revision: 1,
              min_mobile_protocol_revision: 1,
              warn_mobile_protocol_revision: 1,
              server_version: '0.1.0',
            });
          }
          if (url.endsWith('/api/v1/me')) {
            return jsonResponse({
              id: 'usr_bg_1',
              email: 'alex@example.test',
              username: 'alex',
              display_name: 'Alex',
              is_admin: false,
            });
          }
          if (url.endsWith('/api/v1/me/capabilities')) {
            return jsonResponse({ capabilities: ['mail'] });
          }
          if (url.includes('/api/v1/sync/changes')) {
            return jsonResponse({ items: [], has_more: false, latest_seq: 1 });
          }
          return jsonResponse({ items: [] });
        }) as unknown as typeof fetch,
      });

      const registerSpy = jest.spyOn(harness.backgroundTaskAdapter, 'registerTaskAsync');

      try {
        // 1. Direct helper: registers once, skips duplicate identical registration, re-registers on option change.
        expect(
          await registerRuntimeBackgroundTask({
            adapter: harness.backgroundTaskAdapter,
            minimumIntervalMinutes: 15,
            processingIntervalMinutes: 60,
            processingRequiresExternalPower: true,
          }),
        ).toBe(true);
        expect(
          await registerRuntimeBackgroundTask({
            adapter: harness.backgroundTaskAdapter,
            minimumIntervalMinutes: 15,
            processingIntervalMinutes: 60,
            processingRequiresExternalPower: true,
          }),
        ).toBe(true);
        expect(registerSpy).toHaveBeenCalledTimes(1);

        expect(
          await registerRuntimeBackgroundTask({
            adapter: harness.backgroundTaskAdapter,
            minimumIntervalMinutes: 30,
            processingIntervalMinutes: 90,
            processingRequiresExternalPower: false,
          }),
        ).toBe(true);
        expect(registerSpy).toHaveBeenCalledTimes(2);
        expect(
          harness.backgroundTaskAdapter.getRegisteredTasks().get(BACKGROUND_MAIL_SEND_TASK_NAME),
        ).toEqual({
          minimumInterval: 30,
          processingInterval: 90,
          processingRequiresExternalPower: false,
        });

        // 2. Signed-in session startup detects stale options (30/90/false) and re-registers
        //    canonical defaults (15/60/true) + defines runtime task executor cleanly!
        await seedSessionMetadata(harness);
        const runtime = createTestWorkspaceRuntime(harness);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(20);
          expect(registerSpy).toHaveBeenCalledTimes(3);
          expect(
            harness.backgroundTaskAdapter.getRegisteredTasks().get(BACKGROUND_MAIL_SEND_TASK_NAME),
          ).toEqual({
            minimumInterval: 15,
            processingInterval: 60,
            processingRequiresExternalPower: true,
          });
          expect(harness.backgroundTaskAdapter.isTaskDefined(BACKGROUND_MAIL_SEND_TASK_NAME)).toBe(
            true,
          );

          // Restricted status cleanly returns false without registering.
          harness.backgroundTaskAdapter.setStatus(BACKGROUND_TASK_STATUS.Restricted);
          expect(
            await registerRuntimeBackgroundTask({ adapter: harness.backgroundTaskAdapter }),
          ).toBe(false);
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('keeps Mail background prefetch strictly silent (never schedules local new-mail notifications when mobile push is off)', async () => {
      const cachedThreads: string[] = [];
      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({ capabilities: ['mail'] });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail'] });
        }
        if (url.includes('/api/v1/mail/conversations')) {
          return jsonResponse({
            items: [
              {
                id: 'thr_silent_1',
                subject: 'New unread mail during background prefetch',
                is_read: false,
                unread_count: 1,
              },
            ],
            has_more: false,
          });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          createBackgroundReadPrefetchSteps: (ctx) => ({
            prefetchMail: async (mailCtx) => {
              const res = await ctx.fetchImpl(`${ctx.instanceUrl}/api/v1/mail/conversations`, {
                signal: mailCtx.signal,
              });
              const data = (await res.json()) as {
                readonly items: readonly { readonly id: string }[];
              };
              for (const item of data.items) {
                cachedThreads.push(item.id);
                await ctx.cacheStore.setValue(`mail:thread:${item.id}`, item);
              }
            },
          }),
        },
      });

      await seedSessionMetadata(harness);
      const layout = await seedQueuedMailSend(harness, { includeCacheDb: true });
      const cleanDurable = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver: harness.ports.platform.sqliteDriver,
      });
      await cleanDurable.removePendingChange('pc_mail_send_1');
      await cleanDurable.close();

      const runtime = createTestWorkspaceRuntime(harness);
      try {
        const res = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(res).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(cachedThreads).toEqual(['thr_silent_1']);
        // Strictly silent: ZERO local notifications scheduled when mobile push is off!
        expect(harness.notificationsAdapter.getScheduled()).toHaveLength(0);
        expect(harness.notificationsAdapter.getPermissionRequestCount()).toBe(0);

        // Verify unread thread was cached silently in cache.db.
        const verifyStorage = await openMobileStorage({
          roots: harness.storageRoots,
          scope: { instanceUrl: BASE_URL, userId: 'usr_bg_1' },
          driver: harness.ports.platform.sqliteDriver,
          filesystem: harness.ports.platform.filesystem,
        });
        try {
          expect(await verifyStorage.cache.getValue('mail:thread:thr_silent_1')).toEqual({
            id: 'thr_silent_1',
            subject: 'New unread mail during background prefetch',
            is_read: false,
            unread_count: 1,
          });
        } finally {
          await verifyStorage.close();
        }
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });
  });

  describe('Critic review regression coverage (Findings 1-6)', () => {
    it('Finding 1: handles 401 -> invalid_grant during live-session read_prefetch and push_new_mail without deadlocking and deletes durable.db + cache.db', async () => {
      for (const mode of ['read_prefetch', 'push_new_mail'] as const) {
        let triggerRevocation = false;
        const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/api/v1/oauth/token')) {
            return jsonResponse({ error: 'invalid_grant', error_description: 'Revoked' }, 400);
          }
          if (url.endsWith('/api/v1/meta')) {
            return jsonResponse({
              capabilities: ['mail', 'notes'],
              mobile_protocol_revision: 1,
              min_mobile_protocol_revision: 1,
              warn_mobile_protocol_revision: 1,
              server_version: '0.1.0',
            });
          }
          if (url.endsWith('/api/v1/me')) {
            return jsonResponse({
              id: 'usr_bg_1',
              email: 'alex@example.test',
              username: 'alex',
              display_name: 'Alex',
              is_admin: false,
            });
          }
          if (url.endsWith('/api/v1/me/capabilities')) {
            return jsonResponse({ capabilities: ['mail', 'notes'] });
          }
          if (url.includes('/api/v1/sync/changes')) {
            return jsonResponse({ items: [], has_more: false, latest_seq: 1 });
          }
          if (url.endsWith('/api/v1/health')) {
            return jsonResponse({ ok: true });
          }
          if (triggerRevocation && url.includes('/api/v1/mail/')) {
            return jsonResponse({ code: 'unauthorized' }, 401);
          }
          return jsonResponse({ items: [] });
        }) as unknown as typeof fetch;

        const harness = await createTestRuntimePorts({
          initialEpochMs: INITIAL_EPOCH_MS,
          initialForeground: 'foreground',
          authBridgeOptions: {
            initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
            initialInstallMarker: true,
            fetchImpl,
          },
          fetchImpl,
          transportOverrides: {
            createBackgroundReadPrefetchSteps: (ctx) => ({
              prefetchMail: async () => {
                await ctx.apiClient.GET('/api/v1/mail/accounts');
              },
            }),
            runVisiblePushWarmPrefetch: async (ctx) => {
              const res = await ctx.fetchImpl!(`${BASE_URL}/api/v1/mail/messages/msg_1`);
              return { status: res.status === 401 ? 'unauthorized' : 'completed' };
            },
          },
        });

        await seedSessionMetadata(harness);
        const runtime = createTestWorkspaceRuntime(harness);
        const detach = runtime.attachForeground(harness.uiShell);
        try {
          const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          const { durableDbPath, cacheDbPath } = readySnap.activeWorkspace!.storage.layout;

          harness.foregroundLifecycle.setState('background');
          triggerRevocation = true;

          const wakePromise =
            mode === 'read_prefetch'
              ? runtime.runBackgroundWake({ trigger: 'app_refresh' })
              : runtime.runBackgroundWake({
                  trigger: 'push_new_mail',
                  pushWake: { reference: 'prf_live_revoked', collapseId: null, eventType: 'mail' },
                });

          // Both the live wake and the full ordered 4-stage terminal wipe must settle
          // cleanly with zero deadlock (stage 4 `cleanup` calls `resetOnWipe` after
          // stage 2 `storage` deletes `durable.db` and `cache.db`)!
          const [wakeRes, signedOutSnap] = await Promise.all([
            wakePromise,
            waitForSnapshot(
              runtime,
              (s) => s.phase.kind === 'signed_out' && harness.uiShell.getWipeResetCount() >= 1,
            ),
          ]);

          expect(wakeRes.resultCode).toBeDefined();
          expect(signedOutSnap.phase).toEqual({
            kind: 'signed_out',
            reason: 'refresh_rejected',
          });
          expect(await harness.ports.platform.filesystem.exists(durableDbPath)).toBe(false);
          expect(await harness.ports.platform.filesystem.exists(cacheDbPath)).toBe(false);
        } finally {
          detach();
          await runtime.dispose();
          await harness.cleanup();
        }
      }
    });

    it('Finding 2: prevents a cold wake from opening a second SQLite writer during mid-startup backgrounding and mid-teardown gaps', async () => {
      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({
            capabilities: ['mail', 'notes'],
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '0.1.0',
          });
        }
        if (url.endsWith('/api/v1/me')) {
          return jsonResponse({
            id: 'usr_bg_1',
            email: 'alex@example.test',
            username: 'alex',
            display_name: 'Alex',
            is_admin: false,
          });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail', 'notes'] });
        }
        if (url.includes('/api/v1/sync/changes')) {
          return jsonResponse({ items: [], has_more: false, latest_seq: 1 });
        }
        if (url.endsWith('/api/v1/health')) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });

      await seedSessionMetadata(harness);

      const startupPausedAfterOpen = createDeferred<void>();
      const releaseStartup = createDeferred<void>();
      const teardownPausedBeforeClose = createDeferred<void>();
      const releaseTeardown = createDeferred<void>();
      const durableClosedAfterTeardown = createDeferred<void>();

      let openHandleCount = 0;
      let maxConcurrentDurableOpens = 0;
      let currentDurableOpens = 0;
      const baseDriver = harness.ports.platform.sqliteDriver;
      const trackingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          openHandleCount += 1;
          const isDurable = dbPath.endsWith('durable.db');
          if (isDurable) {
            currentDurableOpens += 1;
            maxConcurrentDurableOpens = Math.max(maxConcurrentDurableOpens, currentDurableOpens);
          }
          const handle = await baseDriver.open(dbPath);
          return wrapSqliteDatabaseClose(handle, () => {
            if (isDurable) {
              currentDurableOpens -= 1;
              if (currentDurableOpens === 0) {
                durableClosedAfterTeardown.resolve();
              }
            }
          });
        },
      };

      let pausedMidStartupOnce = false;
      const baseFilesProvider = harness.ports.native.filesProvider;
      const pausingFilesProvider = {
        ...baseFilesProvider,
        setEnabled: async (enabled: boolean) => {
          // Runs strictly AFTER `openMobileStorage` and strictly BEFORE `registerLiveSession`!
          if (!pausedMidStartupOnce) {
            pausedMidStartupOnce = true;
            startupPausedAfterOpen.resolve();
            await releaseStartup.promise;
          }
          return baseFilesProvider.setEnabled(enabled);
        },
      };

      const runtime = createTestWorkspaceRuntime(
        {
          ports: {
            ...harness.ports,
            platform: {
              ...harness.ports.platform,
              sqliteDriver: trackingDriver,
            },
            native: {
              ...harness.ports.native,
              filesProvider: pausingFilesProvider,
            },
          },
        },
        {
          createAppStores: (ctx) => {
            ctx.registerSessionTeardown(async () => {
              teardownPausedBeforeClose.resolve();
              await releaseTeardown.promise;
            });
            return createTestMobileAppStores();
          },
        },
      );

      try {
        // 1. Mid-startup gap: storage is already open, live session not yet registered.
        await startupPausedAfterOpen.promise;
        expect(currentDurableOpens).toBe(1);
        const opensDuringStartup = openHandleCount;

        harness.foregroundLifecycle.setState('background');
        const midStartupWake = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(midStartupWake).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'deferred_to_foreground',
        });
        expect(openHandleCount).toBe(opensDuringStartup);
        expect(maxConcurrentDurableOpens).toBe(1);

        // Release startup -> live session registers and releases the foreground-open lease.
        releaseStartup.resolve();
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const opensAtReady = openHandleCount;

        // 2. Mid-teardown gap (non-wipe `app_too_old` transition while backgrounded):
        //    `unregisterLiveArbiter()` has run, `storage.close()` has NOT run yet!
        readySnap.authStore!.markAppTooOld({
          minMobileProtocolRevision: 99,
          serverVersion: '9.0.0',
        });
        await teardownPausedBeforeClose.promise;
        expect(currentDurableOpens).toBe(1);

        const midTeardownWake = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(midTeardownWake).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'deferred_to_foreground',
        });
        expect(openHandleCount).toBe(opensAtReady);
        expect(maxConcurrentDurableOpens).toBe(1);

        // Release teardown -> `storage.close()` completes and releases closing guard.
        releaseTeardown.resolve();
        await waitForSnapshot(runtime, (s) => s.phase.kind === 'app_too_old');
        await durableClosedAfterTeardown.promise;
        expect(currentDurableOpens).toBe(0);
        expect(maxConcurrentDurableOpens).toBe(1);
      } finally {
        releaseStartup.resolve();
        releaseTeardown.resolve();
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('Finding 3: startup wipe recovery waits for an active cold headless wake to close SQLite before deleting files', async () => {
      const timeline: string[] = [];
      const coldCloseEntered = createDeferred<void>();
      const allowColdCloseFinish = createDeferred<void>();

      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/oauth/token')) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Revoked' }, 400);
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS, {
            accessExpiresAt: new Date(INITIAL_EPOCH_MS - 60_000).toISOString(),
          }),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });

      await seedSessionMetadata(harness);
      const layout = await seedQueuedMailSend(harness, { includeCacheDb: true });

      const baseDriver = harness.ports.platform.sqliteDriver;
      let gatedColdDurableClose = false;
      const trackingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          const handle = await baseDriver.open(dbPath);
          if (dbPath === layout.durableDbPath && !gatedColdDurableClose) {
            gatedColdDurableClose = true;
            return {
              path: handle.path,
              exec: (sql: string) => handle.exec(sql),
              run: (
                sql: string,
                params?: readonly import('../../storage/types').SqliteBindValue[],
              ) => handle.run(sql, params),
              getFirst: <T extends import('../../storage/types').SqliteRow>(
                sql: string,
                params?: readonly import('../../storage/types').SqliteBindValue[],
              ) => handle.getFirst<T>(sql, params),
              getAll: <T extends import('../../storage/types').SqliteRow>(
                sql: string,
                params?: readonly import('../../storage/types').SqliteBindValue[],
              ) => handle.getAll<T>(sql, params),
              transaction: <T>(
                fn: (tx: import('../../storage/types').SqliteTransaction) => Promise<T>,
              ) => handle.transaction(fn),
              close: async () => {
                timeline.push('cold:close_start');
                coldCloseEntered.resolve();
                await allowColdCloseFinish.promise;
                await handle.close();
                timeline.push('cold:close_done');
              },
            };
          }
          return handle;
        },
      };

      const baseFs = harness.ports.platform.filesystem;
      const trackingFs = {
        ...baseFs,
        remove: async (targetPath: string) => {
          if (
            targetPath === layout.durableDbPath ||
            targetPath === layout.cacheDbPath ||
            layout.durableDbPath.startsWith(targetPath)
          ) {
            timeline.push('wipe:remove_sqlite');
          }
          return baseFs.remove(targetPath);
        },
      };

      const runtime = createTestWorkspaceRuntime({
        ports: {
          ...harness.ports,
          platform: {
            ...harness.ports.platform,
            sqliteDriver: trackingDriver,
            filesystem: trackingFs,
          },
        },
      });

      try {
        const coldWakePromise = runtime.runBackgroundWake({ trigger: 'app_refresh' });
        await coldCloseEntered.promise;

        // Wipe marker is already written on disk, while durable.db is STILL open and closing.
        const markerStore = createFileWipeInProgressMarkerStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        expect(await markerStore.read()).not.toBeNull();

        // User foregrounds the app before cold wake finishes closing durable.db.
        harness.foregroundLifecycle.setState('foreground');
        await flushMicrotasks(30);

        // Startup wipe MUST wait for cold wake to close SQLite before deleting files!
        expect(timeline).toEqual(['cold:close_start']);
        expect(await baseFs.exists(layout.durableDbPath)).toBe(true);

        allowColdCloseFinish.resolve();
        const [coldRes, signedOutSnap] = await Promise.all([
          coldWakePromise,
          waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out'),
        ]);

        expect(coldRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'skipped',
        });
        expect(signedOutSnap.phase.kind).toBe('signed_out');
        expect(await baseFs.exists(layout.durableDbPath)).toBe(false);
        expect(await baseFs.exists(layout.cacheDbPath)).toBe(false);
        expect(timeline.indexOf('cold:close_done')).toBeGreaterThan(-1);
        expect(timeline.indexOf('wipe:remove_sqlite')).toBeGreaterThan(
          timeline.indexOf('cold:close_done'),
        );
      } finally {
        allowColdCloseFinish.resolve();
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('Finding 4: attachForeground while backgrounded does NOT start foreground boot or abort an active cold wake, then boots and binds tapRouter on foreground transition', async () => {
      const coldEntered = createDeferred<void>();
      const releaseCold = createDeferred<void>();
      let coldAborted = false;

      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({
            capabilities: ['mail'],
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '0.1.0',
          });
        }
        if (url.endsWith('/api/v1/me')) {
          return jsonResponse({
            id: 'usr_bg_1',
            email: 'alex@example.test',
            username: 'alex',
            display_name: 'Alex',
            is_admin: false,
          });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail'] });
        }
        if (url.includes('/api/v1/sync/changes')) {
          return jsonResponse({ items: [], has_more: false, latest_seq: 1 });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          createBackgroundReadPrefetchSteps: () => ({
            prefetchMail: async (ctx) => {
              coldEntered.resolve();
              ctx.signal?.addEventListener(
                'abort',
                () => {
                  coldAborted = true;
                  releaseCold.resolve();
                },
                { once: true },
              );
              await releaseCold.promise;
            },
          }),
        },
      });

      await seedSessionMetadata(harness);
      const layout = await seedQueuedMailSend(harness, { includeCacheDb: true });
      const cleanDurable = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver: harness.ports.platform.sqliteDriver,
      });
      await cleanDurable.removePendingChange('pc_mail_send_1');
      await cleanDurable.close();

      const runtime = createTestWorkspaceRuntime(harness);
      try {
        const coldWakePromise = runtime.runBackgroundWake({ trigger: 'app_refresh' });
        await coldEntered.promise;

        // Mounting RootProviders (`attachForeground`) while OS is still backgrounded MUST NOT
        // trigger foreground boot or abort the active cold headless wake!
        const detach = runtime.attachForeground(harness.uiShell);
        await flushMicrotasks(25);
        expect(coldAborted).toBe(false);
        expect(runtime.getSnapshot().authStore).toBeNull();
        expect(runtime.getSnapshot().phase.kind).toBe('booting');

        releaseCold.resolve();
        expect(await coldWakePromise).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(runtime.getSnapshot().authStore).toBeNull();

        // Actual foreground transition now starts foreground boot, reaches `ready`,
        // and binds `tapRouter` to the already-attached `uiShell`!
        harness.foregroundLifecycle.setState('foreground');
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        expect(readySnap.phase.kind).toBe('ready');
        expect(harness.uiShell.getBoundTapRouter()).not.toBeNull();
        detach();
      } finally {
        releaseCold.resolve();
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('Finding 5: finishes cold terminal rejection wipe on foreground return AND on retryStartupStorage() after runtime already booted into storage_error', async () => {
      for (const trigger of ['foreground_return', 'retry_button'] as const) {
        let shouldRevokeOnRefresh = false;
        const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/api/v1/oauth/token')) {
            if (shouldRevokeOnRefresh) {
              return jsonResponse({ error: 'invalid_grant', error_description: 'Revoked' }, 400);
            }
            return jsonResponse({
              access_token: 'at_bg_1',
              refresh_token: 'rt_bg_1',
              expires_in: 900,
              family_id: 'oaf_bg_1',
            });
          }
          if (url.endsWith('/api/v1/meta')) {
            return jsonResponse({
              capabilities: ['mail'],
              mobile_protocol_revision: 1,
              min_mobile_protocol_revision: 1,
              warn_mobile_protocol_revision: 1,
              server_version: '0.1.0',
            });
          }
          if (url.endsWith('/api/v1/me')) {
            return jsonResponse({
              id: 'usr_bg_1',
              email: 'alex@example.test',
              username: 'alex',
              display_name: 'Alex',
              is_admin: false,
            });
          }
          return jsonResponse({ capabilities: ['mail'] });
        }) as unknown as typeof fetch;

        const harness = await createTestRuntimePorts({
          initialEpochMs: INITIAL_EPOCH_MS,
          initialForeground: 'foreground',
          authBridgeOptions: {
            initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
            initialInstallMarker: true,
            fetchImpl,
          },
          fetchImpl,
        });

        await seedSessionMetadata(harness);
        const layout = await seedQueuedMailSend(harness, { includeCacheDb: true });

        let failForegroundOpen = true;
        let reopenCallsAfterMarker = 0;
        const baseDriver = harness.ports.platform.sqliteDriver;
        const trackingDriver = {
          ...baseDriver,
          open: async (dbPath: string) => {
            if (failForegroundOpen) {
              throw new Error('simulated initial foreground storage failure');
            }
            if (shouldRevokeOnRefresh && harness.foregroundLifecycle.getState() === 'foreground') {
              reopenCallsAfterMarker += 1;
            }
            return baseDriver.open(dbPath);
          },
        };

        const runtime = createTestWorkspaceRuntime({
          ports: {
            ...harness.ports,
            platform: {
              ...harness.ports.platform,
              sqliteDriver: trackingDriver,
            },
          },
        });

        try {
          // 1. Boot reaches `storage_error` while foregrounded (`bootCompleted === true`).
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'storage_error');
          // Let the initial profile refresh loop settle while token is still fresh.
          await flushMicrotasks(25);

          // 2. Background the app, expire token, and run cold headless wake hitting `invalid_grant`.
          failForegroundOpen = false;
          shouldRevokeOnRefresh = true;
          harness.clock.setNow(INITIAL_EPOCH_MS + 20 * 60_000);
          harness.foregroundLifecycle.setState('background');

          const coldRes = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
          expect(coldRes).toEqual({
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'skipped',
          });

          const markerStore = createFileWipeInProgressMarkerStore(
            harness.storageRoots,
            harness.ports.platform.textFileStore,
          );
          expect(await markerStore.read()).not.toBeNull();
          expect(await harness.ports.platform.filesystem.exists(layout.durableDbPath)).toBe(true);

          // 3. Trigger recovery via either foreground return or explicit `retryStartupStorage()`.
          if (trigger === 'foreground_return') {
            harness.foregroundLifecycle.setState('foreground');
          } else {
            runtime.retryStartupStorage();
          }

          const signedOutSnap = await waitForSnapshot(
            runtime,
            (s) => s.phase.kind === 'signed_out',
          );
          expect(signedOutSnap.phase).toEqual({
            kind: 'signed_out',
            reason: 'refresh_rejected',
          });
          expect(reopenCallsAfterMarker).toBe(0);
          expect(await markerStore.read()).toBeNull();
          expect(await harness.ports.platform.filesystem.exists(layout.durableDbPath)).toBe(false);
          expect(await harness.ports.platform.filesystem.exists(layout.cacheDbPath)).toBe(false);
        } finally {
          await runtime.dispose();
          await harness.cleanup();
        }
      }
    });

    it('Finding 6: skips cold pending_flush when capability fetch fails instead of replaying against stale stored capabilities', async () => {
      const mutationRequests: string[] = [];
      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        if (url.endsWith('/api/v1/meta') || url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ error: 'service_unavailable' }, 503);
        }
        if (method !== 'GET') {
          mutationRequests.push(`${method} ${url}`);
        }
        return jsonResponse({ ok: true });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          // Stale capabilities stored in Keychain MUST NOT be used when capability fetch fails!
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS, {
            capabilities: ['notes', 'tasks', 'mail'],
          }),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });

      await seedSessionMetadata(harness);
      const layout = buildStorageLayout(harness.storageRoots, {
        instanceUrl: BASE_URL,
        userId: 'usr_bg_1',
      });
      const durableStore = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver: harness.ports.platform.sqliteDriver,
        now: () => harness.clock.nowIso(),
      });
      await durableStore.enqueuePendingChange({
        id: 'pc_safe_note_1',
        itemKey: 'notes:note:n1',
        entityType: 'note',
        entityId: 'n1',
        action: NOTE_PENDING_ACTIONS.NOTE_SAVE,
        idempotencyKey: 'idem_note_1',
        payload: {
          noteId: 'n1',
          title: 'Updated offline',
          content: 'Body',
        },
        createdAt: harness.clock.nowIso(),
      });
      await durableStore.close();

      const runtime = createTestWorkspaceRuntime(harness);
      try {
        const res = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(res).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(mutationRequests).toEqual([]);

        const verifyDurable = await openDurableDatabase({
          dbPath: layout.durableDbPath,
          driver: harness.ports.platform.sqliteDriver,
        });
        try {
          const rows = await verifyDurable.listPendingChanges();
          expect(rows.map((r) => ({ id: r.id, status: r.status }))).toEqual([
            { id: 'pc_safe_note_1', status: 'pending' },
          ]);
        } finally {
          await verifyDurable.close();
        }
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });
  });

  describe('Spec 11 (#1695): store wiring across all 4 background-wake sites & teardownSignal drain ordering', () => {
    it('passes the exact headless MobileAppStores bundle into BOTH cold headless branches (push_new_mail and periodic read_prefetch), uses the real stores, aborts teardownSignal, and drains all store teardowns strictly before cache.db close', async () => {
      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({ capabilities: ['mail', 'tasks'] });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail', 'tasks'] });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const createdHeadlessStores: MobileAppStores[] = [];
      const observedPushStores: MobileAppStores[] = [];
      const observedPrefetchStores: MobileAppStores[] = [];
      const timeline: string[] = [];

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          runVisiblePushWarmPrefetch: async (ctx) => {
            observedPushStores.push(ctx.stores);
            const upsertRes = await ctx.stores.tasks.upsertCachedTasks([
              {
                id: 'tsk_headless_push_1',
                task_number: 1,
                ref: 'T-01',
                column_id: 'col_inbox',
                title: 'Warmed by cold push wake',
                description: '',
                priority: 'none',
                position: 'a0',
                has_recurrence: false,
                is_blocked: false,
                created_at: '2026-01-15T12:00:00.000Z',
                updated_at: '2026-01-15T12:00:00.000Z',
                version: 1,
                etag: 'etag_headless_push_1',
              },
            ]);
            expect(upsertRes.ok).toBe(true);
            const calPushRes = await ctx.stores.calendar.upsertCachedEventDocuments([
              {
                id: 'evt_headless_push_1',
                calendar_id: 'cal_work',
                summary: 'Warmed by cold push wake',
                start: '2026-01-15T15:00:00Z',
                end: '2026-01-15T16:00:00Z',
                wall_start: '2026-01-15T15:00:00',
                wall_end: '2026-01-15T16:00:00',
                timezone: 'UTC',
                availability: 'busy',
                editable_start: true,
                recurring: false,
                etag: 'etag_evt_headless_push_1',
                icalendar: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR',
                alarm_offsets: null,
                other_alarms: 0,
                attendees: null,
                can_counter: false,
              },
            ]);
            expect(calPushRes.ok).toBe(true);
            timeline.push('push:stores_used');
            return { status: 'completed' };
          },
          createBackgroundReadPrefetchSteps: (ctx) => {
            observedPrefetchStores.push(ctx.stores);
            return {
              prefetchTasks: async () => {
                const upsertRes = await ctx.stores.tasks.upsertCachedTasks([
                  {
                    id: 'tsk_headless_periodic_1',
                    task_number: 2,
                    ref: 'T-02',
                    column_id: 'col_inbox',
                    title: 'Warmed by cold periodic wake',
                    description: '',
                    priority: 'none',
                    position: 'a1',
                    has_recurrence: false,
                    is_blocked: false,
                    created_at: '2026-01-15T12:00:00.000Z',
                    updated_at: '2026-01-15T12:00:00.000Z',
                    version: 1,
                    etag: 'etag_headless_periodic_1',
                  },
                ]);
                expect(upsertRes.ok).toBe(true);
                const calPeriodicRes = await ctx.stores.calendar.upsertCachedEventDocuments([
                  {
                    id: 'evt_headless_periodic_1',
                    calendar_id: 'cal_work',
                    summary: 'Warmed by cold periodic wake',
                    start: '2026-01-16T15:00:00Z',
                    end: '2026-01-16T16:00:00Z',
                    wall_start: '2026-01-16T15:00:00',
                    wall_end: '2026-01-16T16:00:00',
                    timezone: 'UTC',
                    availability: 'busy',
                    editable_start: true,
                    recurring: false,
                    etag: 'etag_evt_headless_periodic_1',
                    icalendar: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR',
                    alarm_offsets: null,
                    other_alarms: 0,
                    attendees: null,
                    can_counter: false,
                  },
                ]);
                expect(calPeriodicRes.ok).toBe(true);
                timeline.push('periodic:stores_used');
              },
            };
          },
        },
      });

      await seedSessionMetadata(harness);
      const layout = await seedQueuedMailSend(harness, { includeCacheDb: true });
      const cleanDurable = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver: harness.ports.platform.sqliteDriver,
      });
      await cleanDurable.removePendingChange('pc_mail_send_1');
      await cleanDurable.close();

      const baseDriver = harness.ports.platform.sqliteDriver;
      const trackingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          const handle = await baseDriver.open(dbPath);
          if (dbPath === layout.cacheDbPath) {
            return wrapSqliteDatabaseClose(handle, () => {
              timeline.push('cache:close');
            });
          }
          return handle;
        },
      };

      const runtime = createTestWorkspaceRuntime(
        {
          ports: {
            ...harness.ports,
            platform: {
              ...harness.ports.platform,
              sqliteDriver: trackingDriver,
            },
          },
        },
        {
          createAppStores: (ctx) => {
            expect(ctx.teardownSignal).toBeDefined();
            expect(ctx.teardownSignal?.aborted).toBe(false);
            ctx.teardownSignal?.addEventListener(
              'abort',
              () => {
                timeline.push('teardownSignal:aborted');
              },
              { once: true },
            );
            const stores = createMobileAppStores(ctx);
            ctx.registerSessionTeardown(async () => {
              expect(ctx.teardownSignal?.aborted).toBe(true);
              timeline.push('store:teardown');
            });
            createdHeadlessStores.push(stores);
            return stores;
          },
        },
      );

      try {
        // 1. Cold headless push_new_mail branch receives exact bundle from initializeHeadlessCacheStores.
        const pushRes = await runtime.runBackgroundWake({
          trigger: 'push_new_mail',
          pushWake: {
            reference: 'prf_headless_stores_1',
            collapseId: null,
            eventType: 'task_reminder',
          },
        });
        expect(pushRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(createdHeadlessStores).toHaveLength(1);
        expect(observedPushStores).toHaveLength(1);
        expect(observedPushStores[0]).toBe(createdHeadlessStores[0]);
        expect(timeline).toEqual([
          'push:stores_used',
          'teardownSignal:aborted',
          'store:teardown',
          'cache:close',
        ]);

        // 2. Cold headless periodic read_prefetch branch receives exact bundle from initializeHeadlessCacheStores.
        timeline.length = 0;
        const periodicRes = await runtime.runBackgroundWake({ trigger: 'processing' });
        expect(periodicRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });
        expect(createdHeadlessStores).toHaveLength(2);
        expect(observedPrefetchStores).toHaveLength(1);
        expect(observedPrefetchStores[0]).toBe(createdHeadlessStores[1]);
        expect(timeline).toEqual([
          'periodic:stores_used',
          'teardownSignal:aborted',
          'store:teardown',
          'cache:close',
        ]);

        // Confirm both writes persisted cleanly into cache.db via the headless stores.
        const { store: verifyCache } = await openCacheDatabase({
          dbPath: layout.cacheDbPath,
          driver: baseDriver,
        });
        const verifyTeardownController = new AbortController();
        const verifyTeardowns: (() => Promise<void> | void)[] = [];
        const verifyApiClient = createOutpostClient({
          baseUrl: BASE_URL,
          auth: { mode: 'bearer', getAccessToken: async () => 'at_bg_1' },
        });
        const verifyCore = createStoreCoreBundle({
          storage: { cache: verifyCache },
          createDiskFullGuard,
          teardownSignal: verifyTeardownController.signal,
          registerSessionTeardown: (fn) => {
            verifyTeardowns.push(fn);
            return () => undefined;
          },
        });
        const verifyCalendarStore = createCalendarReadThroughStore({
          core: verifyCore,
          apiClient: verifyApiClient,
          backgroundApiClient: verifyApiClient,
        });
        try {
          const rows = await verifyCache.withDatabase((db) =>
            db.getAll<{ readonly task_id: string }>(
              'SELECT task_id FROM tasks_cached_items ORDER BY task_id',
            ),
          );
          expect(rows.map((r) => r.task_id)).toEqual([
            'tsk_headless_periodic_1',
            'tsk_headless_push_1',
          ]);
          const periodicCalEvent =
            await verifyCalendarStore.readEventDetail('evt_headless_periodic_1');
          const pushCalEvent = await verifyCalendarStore.readEventDetail('evt_headless_push_1');
          expect([periodicCalEvent?.id, pushCalEvent?.id]).toEqual([
            'evt_headless_periodic_1',
            'evt_headless_push_1',
          ]);
        } finally {
          verifyTeardownController.abort();
          for (const fn of verifyTeardowns) {
            await Promise.resolve(fn());
          }
          await verifyCache.close();
        }
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('passes the exact ActiveWorkspace.stores bundle (toBe) into BOTH live-session wake branches without constructing a second store bundle, and aborts foreground teardownSignal before draining teardowns and closing storage', async () => {
      const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/v1/sync/changes')) {
          return jsonResponse({ items: [], has_more: false, latest_seq: 3 });
        }
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({
            capabilities: ['mail', 'tasks'],
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '1.5.0',
          });
        }
        if (url.endsWith('/api/v1/me')) {
          return jsonResponse({
            id: 'usr_bg_1',
            email: 'alex@example.test',
            username: 'alex',
            display_name: 'Alex',
            is_admin: false,
          });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail', 'tasks'] });
        }
        if (url.endsWith('/api/v1/health')) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const observedPushStores: MobileAppStores[] = [];
      const observedPrefetchStores: MobileAppStores[] = [];
      const teardownTimeline: string[] = [];

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          runVisiblePushWarmPrefetch: async (ctx) => {
            observedPushStores.push(ctx.stores);
            return { status: 'completed' };
          },
          createBackgroundReadPrefetchSteps: (ctx) => {
            observedPrefetchStores.push(ctx.stores);
            return {};
          },
        },
      });
      await seedSessionMetadata(harness);

      const baseDriver = harness.ports.platform.sqliteDriver;
      const trackingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          const handle = await baseDriver.open(dbPath);
          if (dbPath.endsWith('cache.db')) {
            return wrapSqliteDatabaseClose(handle, () => {
              teardownTimeline.push('fg:cache:close');
            });
          }
          return handle;
        },
      };

      const createAppStoresSpy = jest.fn((ctx: CreateAppStoresContext) => {
        expect(ctx.teardownSignal).toBeDefined();
        expect(ctx.teardownSignal?.aborted).toBe(false);
        ctx.teardownSignal?.addEventListener(
          'abort',
          () => {
            teardownTimeline.push('fg:teardownSignal:aborted');
          },
          { once: true },
        );
        const stores = createMobileAppStores(ctx);
        ctx.registerSessionTeardown(async () => {
          expect(ctx.teardownSignal?.aborted).toBe(true);
          teardownTimeline.push('fg:store:teardown');
        });
        return stores;
      });

      const runtime = createTestWorkspaceRuntime(
        {
          ports: {
            ...harness.ports,
            platform: {
              ...harness.ports.platform,
              sqliteDriver: trackingDriver,
            },
          },
        },
        { createAppStores: createAppStoresSpy },
      );

      try {
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const activeStores = readySnap.activeWorkspace!.stores;
        expect(createAppStoresSpy).toHaveBeenCalledTimes(1);

        // Background the live session and execute BOTH live-session wake branches.
        harness.foregroundLifecycle.setState('background');

        const pushRes = await runtime.runBackgroundWake({
          trigger: 'push_new_mail',
          pushWake: {
            reference: 'prf_live_stores_1',
            collapseId: null,
            eventType: 'task_reminder',
          },
        });
        expect(pushRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });

        const periodicRes = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(periodicRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });

        // Zero second bundle constructed; both live branches received exact ActiveWorkspace.stores!
        expect(createAppStoresSpy).toHaveBeenCalledTimes(1);
        expect(observedPushStores).toHaveLength(1);
        expect(observedPushStores[0]).toBe(activeStores);
        expect(observedPushStores[0]?.calendar).toBe(activeStores.calendar);
        expect(observedPrefetchStores).toHaveLength(1);
        expect(observedPrefetchStores[0]).toBe(activeStores);
        expect(observedPrefetchStores[0]?.calendar).toBe(activeStores.calendar);

        // Disposing the runtime aborts foreground teardownSignal before draining teardowns and closing cache.db.
        await runtime.dispose();
        expect(teardownTimeline).toEqual([
          'fg:teardownSignal:aborted',
          'fg:store:teardown',
          'fg:cache:close',
        ]);
      } finally {
        await runtime.dispose();
        await harness.cleanup();
      }
    });
  });

  describe('Spec 15 (#1770): stores.notes background-wake migration, waitForIdle drain & headless notesStore: null replay', () => {
    it('passes explicit notesStore: null to headless registerNoteReplayRules and replays safe Note saves without opening cache.db', async () => {
      const putRequests: string[] = [];
      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (
          init?.method ??
          (typeof input !== 'string' && !(input instanceof URL) ? input.method : 'GET')
        ).toUpperCase();
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({ capabilities: ['notes'] });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['notes'] });
        }
        if (method === 'PUT' && url.endsWith('/api/v1/notes/nte_headless_1')) {
          putRequests.push(`${method} ${url}`);
          return jsonResponse({
            id: 'nte_headless_1',
            title: 'Headless Save',
            name: 'Headless Save.md',
            path: 'Notes/Headless Save.md',
            rel_path: 'Headless Save.md',
            parent_id: 'fld_notes',
            note_folder_id: 'fld_notes',
            in_note_folder: true,
            content: 'Updated headlessly',
            etag: '"etag_headless_2"',
            modified_at: '2026-01-15T12:05:00.000Z',
            size_bytes: 18,
          });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS, { capabilities: ['notes'] }),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });

      const openedPaths: string[] = [];
      const baseDriver = harness.ports.platform.sqliteDriver;
      const trackingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          openedPaths.push(dbPath);
          return baseDriver.open(dbPath);
        },
      };

      await seedSessionMetadata(harness);
      const layout = buildStorageLayout(harness.storageRoots, {
        instanceUrl: BASE_URL,
        userId: 'usr_bg_1',
      });
      const durableStore = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver: baseDriver,
        now: () => harness.clock.nowIso(),
      });
      try {
        await durableStore.enqueuePendingChange({
          id: 'pc_headless_note_save_1',
          itemKey: 'notes:note:nte_headless_1',
          entityType: 'note',
          entityId: 'nte_headless_1',
          action: NOTE_PENDING_ACTIONS.NOTE_SAVE,
          idempotencyKey: 'idem_headless_note_save_1',
          ifMatch: '"etag_headless_1"',
          payload: {
            serverNoteId: 'nte_headless_1',
            title: 'Headless Save',
            content: 'Updated headlessly',
            baseContent: 'Original',
          },
          createdAt: harness.clock.nowIso(),
        });
      } finally {
        await durableStore.close();
      }

      const registerNoteSpy = jest.spyOn(notesReplayRules, 'registerNoteReplayRules');
      const runtime = createTestWorkspaceRuntime({
        ports: {
          ...harness.ports,
          platform: {
            ...harness.ports.platform,
            sqliteDriver: trackingDriver,
          },
        },
      });
      try {
        const res = await runtime.runBackgroundWake({ trigger: 'app_refresh' });
        expect(res).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });

        expect(registerNoteSpy).toHaveBeenCalledTimes(1);
        const passedDeps = registerNoteSpy.mock.calls[0]?.[1];
        expect(passedDeps).toBeDefined();
        expect('notesStore' in passedDeps!).toBe(true);
        expect(passedDeps?.notesStore).toBeNull();

        expect(putRequests).toEqual([`PUT ${BASE_URL}/api/v1/notes/nte_headless_1`]);
        expect(openedPaths).toEqual([layout.durableDbPath]);
        expect(await harness.ports.platform.filesystem.exists(layout.cacheDbPath)).toBe(false);

        const verifyDurable = await openDurableDatabase({
          dbPath: layout.durableDbPath,
          driver: baseDriver,
        });
        try {
          expect(await verifyDurable.listPendingChanges()).toEqual([]);
        } finally {
          await verifyDurable.close();
        }
      } finally {
        registerNoteSpy.mockRestore();
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('drains stores.notes.waitForIdle() before cold headless wake teardown so queued Note writes finish cleanly', async () => {
      const batchFetchEntered = createDeferred<void>();
      const releaseBatchFetch = createDeferred<void>();
      const timeline: string[] = [];

      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (
          init?.method ??
          (typeof input !== 'string' && !(input instanceof URL) ? input.method : 'GET')
        ).toUpperCase();
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({ capabilities: ['notes', 'notes_batch_content'] });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['notes', 'notes_batch_content'] });
        }
        if (method === 'POST' && url.endsWith('/api/v1/notes/batch')) {
          timeline.push('notes:batch_fetch_start');
          batchFetchEntered.resolve();
          await releaseBatchFetch.promise;
          if (init?.signal?.aborted) {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          timeline.push('notes:batch_fetch_resolve');
          return jsonResponse({
            items: [
              {
                id: 'nte_cold_queued_1',
                title: 'Cold Wake Note',
                name: 'Cold Wake Note.md',
                path: 'Notes/Cold Wake Note.md',
                rel_path: 'Cold Wake Note.md',
                parent_id: 'fld_notes',
                note_folder_id: 'fld_notes',
                in_note_folder: true,
                pinned: false,
                tags: ['cold'],
                headings: [],
                content: '# Cold Wake Note\nPersisted before teardown',
                etag: '"etag_cold_1"',
                modified_at: '2026-01-15T12:00:00.000Z',
              },
            ],
            missing_ids: [],
            truncated_ids: [],
          });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'background',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS, {
            capabilities: ['notes', 'notes_batch_content'],
          }),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          createBackgroundReadPrefetchSteps: (ctx) => ({
            prefetchNotes: async () => {
              // Queue a background Notes sync refresh without awaiting it directly;
              // wake-end `stores.notes.waitForIdle()` must let it finish before teardown aborts!
              ctx.stores.notes.queueSyncChanges([
                {
                  seq: 90,
                  pillar: 'notes',
                  resource_type: 'note_metadata',
                  resource_id: 'nte_cold_queued_1',
                  op: 'upsert',
                },
              ]);
            },
          }),
        },
      });

      await seedSessionMetadata(harness);
      const layout = await seedQueuedMailSend(harness, { includeCacheDb: true });
      const cleanDurable = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver: harness.ports.platform.sqliteDriver,
      });
      await cleanDurable.removePendingChange('pc_mail_send_1');
      await cleanDurable.close();

      const baseDriver = harness.ports.platform.sqliteDriver;
      const trackingDriver = {
        ...baseDriver,
        open: async (dbPath: string) => {
          const handle = await baseDriver.open(dbPath);
          if (dbPath === layout.cacheDbPath) {
            return wrapSqliteDatabaseClose(handle, () => {
              timeline.push('cache:close');
            });
          }
          return handle;
        },
      };

      const runtime = createTestWorkspaceRuntime(
        {
          ports: {
            ...harness.ports,
            platform: {
              ...harness.ports.platform,
              sqliteDriver: trackingDriver,
            },
          },
        },
        {
          createAppStores: (ctx) => {
            ctx.teardownSignal?.addEventListener(
              'abort',
              () => {
                timeline.push('teardownSignal:aborted');
              },
              { once: true },
            );
            const stores = createMobileAppStores(ctx);
            return Object.freeze({
              ...stores,
              notes: Object.freeze({
                ...stores.notes,
                waitForIdle: async (options?: { readonly signal?: AbortSignal }) => {
                  timeline.push('notes:waitForIdle_start');
                  await stores.notes.waitForIdle(options);
                  timeline.push('notes:waitForIdle_done');
                },
              }),
            });
          },
        },
      );

      try {
        const wakePromise = runtime.runBackgroundWake({ trigger: 'processing' });
        await batchFetchEntered.promise;
        await flushMicrotasks(20);
        // Teardown must stay blocked on `stores.notes.waitForIdle()` while the queued
        // Notes batch fetch is in flight.
        expect(timeline).toContain('notes:waitForIdle_start');
        expect(timeline).not.toContain('teardownSignal:aborted');
        expect(timeline).not.toContain('cache:close');
        releaseBatchFetch.resolve();

        const wakeRes = await wakePromise;
        expect(wakeRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });

        const waitDoneIdx = timeline.indexOf('notes:waitForIdle_done');
        const abortIdx = timeline.indexOf('teardownSignal:aborted');
        const closeIdx = timeline.indexOf('cache:close');
        expect(waitDoneIdx).toBeGreaterThan(-1);
        expect(abortIdx).toBeGreaterThan(waitDoneIdx);
        expect(closeIdx).toBeGreaterThan(abortIdx);

        // Verify the queued Note body actually persisted in cache.db before close.
        const { store: verifyCache } = await openCacheDatabase({
          dbPath: layout.cacheDbPath,
          driver: baseDriver,
        });
        try {
          const row = await verifyCache.withDatabase((db) =>
            db.getFirst<{ readonly note_id: string; readonly content: string }>(
              'SELECT note_id, content FROM notes_offline_text WHERE note_id = ?',
              ['nte_cold_queued_1'],
            ),
          );
          expect(row).toEqual({
            note_id: 'nte_cold_queued_1',
            content: '# Cold Wake Note\nPersisted before teardown',
          });
        } finally {
          await verifyCache.close();
        }
      } finally {
        releaseBatchFetch.resolve();
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('routes live-session background wake Scratchpad cache and wake-end waitForIdle through stores.notes', async () => {
      let serveDeltaNote = false;
      const batchFetchEntered = createDeferred<void>();
      const releaseBatchFetch = createDeferred<void>();
      let observedCacheHasTokenCapture: boolean | null = null;
      const createdScratchpadSessions: ReturnType<typeof getSharedScratchpadSession>[] = [];

      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (
          init?.method ??
          (typeof input !== 'string' && !(input instanceof URL) ? input.method : 'GET')
        ).toUpperCase();
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({
            capabilities: ['mail', 'notes', 'notes_batch_content'],
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '1.5.0',
          });
        }
        if (url.endsWith('/api/v1/me')) {
          return jsonResponse({
            id: 'usr_bg_1',
            email: 'alex@example.test',
            username: 'alex',
            display_name: 'Alex',
            is_admin: false,
          });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail', 'notes', 'notes_batch_content'] });
        }
        if (url.includes('/api/v1/sync/changes')) {
          if (serveDeltaNote) {
            serveDeltaNote = false;
            return jsonResponse({
              items: [
                {
                  seq: 5,
                  pillar: 'notes',
                  resource_type: 'note_metadata',
                  resource_id: 'nte_live_wake_1',
                  op: 'upsert',
                },
              ],
              has_more: false,
              latest_seq: 5,
            });
          }
          return jsonResponse({ items: [], has_more: false, latest_seq: 4 });
        }
        if (method === 'POST' && url.endsWith('/api/v1/notes/batch')) {
          batchFetchEntered.resolve();
          await releaseBatchFetch.promise;
          return jsonResponse({
            items: [
              {
                id: 'nte_live_wake_1',
                title: 'Live Wake Note',
                name: 'Live Wake Note.md',
                path: 'Notes/Live Wake Note.md',
                rel_path: 'Live Wake Note.md',
                parent_id: 'fld_notes',
                note_folder_id: 'fld_notes',
                in_note_folder: true,
                pinned: false,
                tags: ['live'],
                headings: [],
                content: '# Live Wake Note\nHydrated before wake settled',
                etag: '"etag_live_wake_1"',
                modified_at: '2026-01-15T12:10:00.000Z',
              },
            ],
            missing_ids: [],
            truncated_ids: [],
          });
        }
        if (url.endsWith('/api/v1/notes/scratchpad')) {
          return jsonResponse({
            content: 'Scratchpad via stores.notes cache',
            etag: '"sp_wake_1"',
            updated_at: '2026-01-15T12:10:00.000Z',
          });
        }
        if (url.endsWith('/api/v1/health')) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS, {
            capabilities: ['mail', 'notes', 'notes_batch_content'],
          }),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
        transportOverrides: {
          createBackgroundReadPrefetchSteps: () => ({}),
          loadScratchpadSession: () => ({
            createApiScratchpadTransport,
            getSharedScratchpadSession: (opts) => {
              observedCacheHasTokenCapture =
                typeof opts.cache?.captureWriteToken === 'function' &&
                typeof opts.cache?.captureGeneration === 'function';
              const session = getSharedScratchpadSession(opts);
              createdScratchpadSessions.push(session);
              return session;
            },
          }),
        },
      });

      await seedSessionMetadata(harness);
      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: (ctx) => createMobileAppStores(ctx),
      });
      try {
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
        const workspace = readySnap.activeWorkspace!;

        harness.foregroundLifecycle.setState('background');
        serveDeltaNote = true;

        let wakeSettled = false;
        const wakePromise = runtime.runBackgroundWake({ trigger: 'app_refresh' }).then((res) => {
          wakeSettled = true;
          return res;
        });

        await batchFetchEntered.promise;
        await flushMicrotasks(20);
        // Wake must still be waiting on `stores.notes.waitForIdle()` while the queued
        // delta-triggered Note hydration is in flight!
        expect(wakeSettled).toBe(false);

        releaseBatchFetch.resolve();
        const wakeRes = await wakePromise;
        expect(wakeRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Success,
          outcome: 'completed',
        });

        expect(observedCacheHasTokenCapture).toBe(true);

        // Hydrated Note and store-enveloped Scratchpad must both be persisted in cache.db.
        const hydrated = await workspace.stores.notes.readNote('nte_live_wake_1');
        expect(hydrated?.content).toBe('# Live Wake Note\nHydrated before wake settled');

        const scratchpad = await workspace.stores.notes.readScratchpad();
        expect(scratchpad).toEqual({
          content: 'Scratchpad via stores.notes cache',
          etag: '"sp_wake_1"',
          updated_at: '2026-01-15T12:10:00.000Z',
        });
        const rawScratchpadRow = await workspace.storage.cache.getValue<Record<string, unknown>>(
          SCRATCHPAD_OFFLINE_CACHE_KEY,
        );
        expect(rawScratchpadRow).toEqual(
          expect.objectContaining({
            data: expect.objectContaining({ content: 'Scratchpad via stores.notes cache' }),
            cachedAt: expect.any(String),
          }),
        );
      } finally {
        releaseBatchFetch.resolve();
        for (const session of createdScratchpadSessions) {
          session.dispose();
        }
        await runtime.dispose();
        await harness.cleanup();
      }
    });

    it('settles a live-session background wake promptly as aborted when the wake expires while stores.notes.waitForIdle() is still blocked', async () => {
      let serveDeltaNote = false;
      const batchFetchEntered = createDeferred<void>();
      const releaseBatchFetch = createDeferred<void>();

      const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (
          init?.method ??
          (typeof input !== 'string' && !(input instanceof URL) ? input.method : 'GET')
        ).toUpperCase();
        if (url.endsWith('/api/v1/meta')) {
          return jsonResponse({
            capabilities: ['mail', 'notes', 'notes_batch_content'],
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
            server_version: '1.5.0',
          });
        }
        if (url.endsWith('/api/v1/me')) {
          return jsonResponse({
            id: 'usr_bg_1',
            email: 'alex@example.test',
            username: 'alex',
            display_name: 'Alex',
            is_admin: false,
          });
        }
        if (url.endsWith('/api/v1/me/capabilities')) {
          return jsonResponse({ capabilities: ['mail', 'notes', 'notes_batch_content'] });
        }
        if (url.includes('/api/v1/sync/changes')) {
          if (serveDeltaNote) {
            serveDeltaNote = false;
            return jsonResponse({
              items: [
                {
                  seq: 8,
                  pillar: 'notes',
                  resource_type: 'note_metadata',
                  resource_id: 'nte_live_abort_1',
                  op: 'upsert',
                },
              ],
              has_more: false,
              latest_seq: 8,
            });
          }
          return jsonResponse({ items: [], has_more: false, latest_seq: 7 });
        }
        if (method === 'POST' && url.endsWith('/api/v1/notes/batch')) {
          batchFetchEntered.resolve();
          await releaseBatchFetch.promise;
          return jsonResponse({
            items: [],
            missing_ids: ['nte_live_abort_1'],
            truncated_ids: [],
          });
        }
        if (url.endsWith('/api/v1/health')) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ items: [] });
      }) as unknown as typeof fetch;

      const harness = await createTestRuntimePorts({
        initialEpochMs: INITIAL_EPOCH_MS,
        initialForeground: 'foreground',
        authBridgeOptions: {
          initialRecord: makeAuthRecord(INITIAL_EPOCH_MS, {
            capabilities: ['mail', 'notes', 'notes_batch_content'],
          }),
          initialInstallMarker: true,
          fetchImpl,
        },
        fetchImpl,
      });

      await seedSessionMetadata(harness);
      const runtime = createTestWorkspaceRuntime(harness, {
        createAppStores: (ctx) => createMobileAppStores(ctx),
      });
      try {
        await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');

        harness.foregroundLifecycle.setState('background');
        serveDeltaNote = true;

        const wakeController = new AbortController();
        const wakePromise = runtime.runBackgroundWake({
          trigger: 'app_refresh',
          signal: wakeController.signal,
        });

        await batchFetchEntered.promise;
        await flushMicrotasks(20);

        // Expire the wake while the session-scoped Notes batch download is still blocked:
        // the live wake must stop waiting on `stores.notes.waitForIdle()` and settle promptly.
        wakeController.abort();
        const wakeRes = await wakePromise;
        expect(wakeRes).toEqual({
          resultCode: BACKGROUND_TASK_RESULT.Failed,
          outcome: 'aborted',
        });
      } finally {
        releaseBatchFetch.resolve();
        await runtime.dispose();
        await harness.cleanup();
      }
    });
  });
});
