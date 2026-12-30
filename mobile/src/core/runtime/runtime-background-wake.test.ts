import { hashKey, type QueryClient } from '@tanstack/react-query';

import { MOBILE_CAPABILITIES } from '../../auth/capabilities';
import { AUTH_LOCK_TIMEOUT_ERROR_CODE } from '../../auth/store';
import {
  createFileWipeInProgressMarkerStore,
  createSessionMetadataStore,
} from '../../auth/wipe';
import { LOCAL_REMINDER_ID_PREFIX } from '../../notifications/local-reminders-seam';
import {
  BACKGROUND_MAIL_SEND_TASK_NAME,
  BACKGROUND_TASK_RESULT,
  BACKGROUND_TASK_STATUS,
} from '../../queue/background-mail-send';
import { BACKGROUND_REFRESH_LOCK_TIMEOUT_MS } from '../../queue/background-refresh';
import { MAIL_PENDING_ACTIONS } from '../../queue/mail-replay-rules';
import { WAITING_MAIL_REMINDER_ID_PREFIX } from '../../queue/waiting-reminder';
import { openCacheDatabase } from '../../storage/cache-db';
import { openDurableDatabase } from '../../storage/durable-db';
import { buildStorageLayout } from '../../storage/paths';
import { openMobileStorage } from '../../storage/storage';
import type { SqliteDatabase } from '../../storage/types';
import type { AppPreferencesSnapshot, CreateAppStoresContext } from './app-stores';
import {
  executeRuntimeBackgroundTask,
  registerRuntimeBackgroundTask,
} from './background-wake';
import type { StartedRuntimeSession } from './create-runtime';
import { ME_PREFERENCES_QUERY_KEY } from './session-lifecycle';
import {
  createDeferred,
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

function wrapSqliteDatabaseClose(
  handle: SqliteDatabase,
  onClose: () => void,
): SqliteDatabase {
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

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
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

      const runtime = createTestWorkspaceRuntime({ ports }, {}, { sessionStarter: sessionStarterSpy });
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

      const createAppStoresSpy = jest.fn(() => ({}));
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

      const runtime = createTestWorkspaceRuntime({ ports }, { createAppStores: createAppStoresSpy });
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
        return {};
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
          expect(
            harness.backgroundTaskAdapter.isTaskDefined(BACKGROUND_MAIL_SEND_TASK_NAME),
          ).toBe(true);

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
});
