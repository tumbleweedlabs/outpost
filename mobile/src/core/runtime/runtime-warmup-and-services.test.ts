import { hashKey, QueryObserver } from '@tanstack/react-query';

import { createFileWipeInProgressMarkerStore, createSessionMetadataStore } from '../../auth/wipe';
import {
  FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
  resolveFilesProviderConflictHandoffRoot,
  type FilesProviderConflictEnvelope,
} from '../../files-provider/conflict-handoff-schema';
import { createFilesProviderConflictHandoffStore } from '../../files-provider/conflict-handoff-storage';
import {
  LOCAL_REMINDER_ID_PREFIX,
  type LocalRemindersControllerHandle,
  type LocalRemindersFactory,
  type LocalRemindersRefreshOptions,
  type LocalRemindersRuntimeContext,
} from '../../notifications/local-reminders-seam';
import { MAIL_PENDING_ACTIONS } from '../../queue/mail-replay-rules';
import { WAITING_MAIL_REMINDER_ID_PREFIX } from '../../queue/waiting-reminder';
import {
  SHARE_HANDOFF_SCHEMA_VERSION,
  resolveShareHandoffRootDir,
  type ShareHandoffCapture,
} from '../../share-handoff/schema';
import { createShareHandoffStore } from '../../share-handoff/storage';
import {
  DEVICE_SETTING_KEYS,
  createDeviceSettingsStore,
} from '../../storage/device-settings-store';
import { openMobileStorage } from '../../storage/storage';
import type { SyncChangeItem } from '../../sync/types';
import {
  ALL_WARMUP_PILLARS,
  type WarmupPillar,
  type WarmupPillarRunContext,
  type WarmupPillarRunner,
} from '../../sync/warmup-coordinator';
import type { AuthCredentialRecord } from '../contracts';
import { createDefaultMobileAppStores } from './app-stores';
import { DELTA_BACKED_QUERY_STALE_TIME_MS } from './helpers';
import type { CreateRuntimeWarmupRunnersContext, RuntimeInactiveTabRefreshContext } from './ports';
import { ME_PREFERENCES_QUERY_KEY } from './session-lifecycle';
import {
  createDeferred,
  createTestLinkingSource,
  createTestLocalNotificationTapSource,
  createTestRuntimePorts,
  createTestWorkspaceRuntime,
  flushMicrotasks,
  waitForSnapshot,
} from './test-harness';

function waitForQueueItem(
  queueEngine: {
    getSnapshot(): { readonly items: readonly { readonly id: string }[] };
    subscribe(listener: () => void): () => void;
  },
  id: string,
): Promise<void> {
  if (queueEngine.getSnapshot().items.some((item) => item.id === id)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const unsub = queueEngine.subscribe(() => {
      if (queueEngine.getSnapshot().items.some((item) => item.id === id)) {
        unsub();
        resolve();
      }
    });
  });
}

function waitForFileDeleted(
  deletedFiles: Set<string>,
  listeners: Set<() => void>,
  predicate: (filePath: string) => boolean,
): Promise<void> {
  for (const filePath of deletedFiles) {
    if (predicate(filePath)) {
      return Promise.resolve();
    }
  }
  return new Promise<void>((resolve) => {
    const listener = () => {
      for (const filePath of deletedFiles) {
        if (predicate(filePath)) {
          listeners.delete(listener);
          resolve();
          return;
        }
      }
    };
    listeners.add(listener);
  });
}

function makeAuthRecord(overrides: Partial<AuthCredentialRecord> = {}): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.test',
    clientId: 'outpost-mobile',
    familyId: 'oaf_srv_1',
    refreshToken: 'ref_srv_1',
    accessToken: 'acc_srv_1',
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

function createSignedInFetch(
  options: {
    readonly userId?: string;
    readonly capabilities?: readonly string[];
    readonly mobilePushEnabled?: boolean;
    readonly onSyncChanges?: () => Response | Promise<Response>;
    readonly onRequest?: (
      url: string,
      method: string,
      init?: RequestInit,
    ) => Response | Promise<Response> | null | undefined;
  } = {},
): typeof fetch {
  const userId = options.userId ?? 'usr_srv_1';
  const capabilities = options.capabilities ?? [
    'mobile_oauth',
    'mobile_pairing',
    'mobile_push',
    'drive_write_etag',
  ];
  const mobilePushEnabled = options.mobilePushEnabled ?? false;

  return jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method =
      init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET');
    const signal =
      init?.signal ??
      (typeof input !== 'string' && !(input instanceof URL) ? input.signal : undefined);

    const custom = await options.onRequest?.(url, method, init);
    if (custom) {
      return custom;
    }

    if (url.includes('/api/v1/events')) {
      return makeSseResponse(signal);
    }
    if (url.includes('/api/v1/sync/changes')) {
      if (options.onSyncChanges) {
        return options.onSyncChanges();
      }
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
          features: { mobile_push: mobilePushEnabled },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/v1/me')) {
      return new Response(
        JSON.stringify({
          id: userId,
          email: 'maya@example.test',
          username: 'maya',
          display_name: 'Maya Lin',
          is_admin: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/v1/push/devices') && method === 'GET') {
      return new Response(
        JSON.stringify({
          items: [],
          mobile_push_enabled: mobilePushEnabled,
          mobile_push_revoked: false,
          web_push_enabled: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

describe('MobileWorkspaceRuntime foreground warmup & services (#1650)', () => {
  describe('waitingMailReminder, pushManager, localReminders & Available Offline preferences', () => {
    it('attaches waitingMailReminder strictly after queueEngine.start() so pre-existing queued mail never prompts for notification permissions on launch, while newly queued offline mail schedules and cancels cleanly', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });
      // Start with undetermined notification permission so any launch prompt would be observable.
      harness.notificationsAdapter.setPermissions({
        granted: false,
        canAskAgain: true,
        status: 'undetermined',
      });

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        // Pre-seed a queued offline `mail.draft.send` row in durable.db before runtime boot.
        const preStorage = await openMobileStorage({
          roots: harness.storageRoots,
          scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_srv_1' },
          driver: harness.ports.platform.sqliteDriver,
          filesystem: harness.ports.platform.filesystem,
          now: () => harness.clock.nowIso(),
        });
        await preStorage.durable.enqueuePendingChange({
          id: 'chg_preexisting_send',
          itemKey: 'mail:draft:preexisting',
          entityType: 'mail',
          entityId: 'draft_preexisting',
          action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
          payload: { localDraftId: 'draft_preexisting' },
          idempotencyKey: 'idem_preexisting',
          createdAt: harness.clock.nowIso(),
        });
        await preStorage.close();

        // Start offline so queueEngine doesn't replay the pre-existing row immediately.
        harness.network.setState({ isConnected: false, isInternetReachable: false });

        const runtime = createTestWorkspaceRuntime(harness);
        try {
          const readySnap = await waitForSnapshot(
            runtime,
            (s) => s.phase.kind === 'ready' && s.activeWorkspace?.waitingMailReminder !== null,
          );
          await flushMicrotasks(20);

          // Pre-existing row MUST NOT have prompted for notification permissions or scheduled a reminder.
          expect(harness.notificationsAdapter.getPermissionRequestCount()).toBe(0);
          expect(harness.notificationsAdapter.getScheduled()).toHaveLength(0);

          // Now grant permission on next prompt and enqueue a NEW offline mail.draft.send row.
          harness.notificationsAdapter.setPermissions({
            granted: true,
            canAskAgain: true,
            status: 'granted',
          });
          const queueEngine = readySnap.activeWorkspace!.queueEngine;
          await queueEngine.enqueue({
            id: 'chg_new_offline_send',
            itemKey: 'mail:draft:new_1',
            entityType: 'mail',
            entityId: 'draft_new_1',
            action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
            payload: { localDraftId: 'draft_new_1' },
            idempotencyKey: 'idem_new_1',
          });
          await flushMicrotasks(20);

          expect(harness.notificationsAdapter.getScheduled()).toHaveLength(1);
          expect(harness.notificationsAdapter.getScheduled()[0]?.identifier).toBe(
            `${WAITING_MAIL_REMINDER_ID_PREFIX}chg_new_offline_send`,
          );

          // Cancelling/removing the queued email immediately cancels its reminder.
          await queueEngine.discardItem('chg_new_offline_send');
          await flushMicrotasks(20);
          expect(harness.notificationsAdapter.getScheduled()).toHaveLength(0);
          expect(harness.notificationsAdapter.getCancelledIds()).toContain(
            `${WAITING_MAIL_REMINDER_ID_PREFIX}chg_new_offline_send`,
          );
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('attaches pushManager and localReminders reactively while isolating a throwing localRemindersFactory so startup continues and later valid factories mount', async () => {
      let factoryListener: ((factory: LocalRemindersFactory | null) => void) | null = null;
      const throwingFactory: LocalRemindersFactory = () => {
        throw new Error('Synthetic localRemindersFactory crash');
      };

      let nextSyncChanges: SyncChangeItem[] = [];
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch({
          onSyncChanges: () => {
            const items = nextSyncChanges;
            nextSyncChanges = [];
            return new Response(JSON.stringify({ items, latest_seq: 10, has_more: false }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
        }),
        nativeOverrides: {
          localRemindersFactory: throwingFactory,
          subscribeLocalRemindersFactory: (listener) => {
            factoryListener = listener;
            return () => {
              if (factoryListener === listener) {
                factoryListener = null;
              }
            };
          },
        },
      });

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        try {
          const snap = await waitForSnapshot(
            runtime,
            (s) => s.phase.kind === 'ready' && s.activeWorkspace?.pushManager !== null,
          );
          await flushMicrotasks(20);

          // Throwing factory was isolated: session is ready, pushManager attached, localReminders stays null.
          expect(snap.phase.kind).toBe('ready');
          expect(snap.activeWorkspace?.pushManager).not.toBeNull();
          expect(snap.activeWorkspace?.localReminders).toBeNull();

          // Later, a working factory registers reactively and attaches cleanly.
          const refreshes: (LocalRemindersRefreshOptions | undefined)[] = [];
          const receivedChanges: SyncChangeItem[] = [];
          let cancelCalls = 0;
          let disposeCalls = 0;
          let unsubscribeChanges: (() => void) | null = null;
          const captured: { ctx: LocalRemindersRuntimeContext | null } = { ctx: null };

          const workingHandle: LocalRemindersControllerHandle = {
            async refresh(opts) {
              refreshes.push(opts);
            },
            async cancelAllLocalReminders() {
              cancelCalls += 1;
            },
            dispose() {
              disposeCalls += 1;
              unsubscribeChanges?.();
            },
          };

          factoryListener!((ctx) => {
            captured.ctx = ctx;
            unsubscribeChanges = ctx.subscribeSyncChanges((changes) => {
              receivedChanges.push(...changes);
            });
            return workingHandle;
          });

          const mountedSnap = await waitForSnapshot(
            runtime,
            (s) => s.activeWorkspace?.localReminders === workingHandle,
          );
          await flushMicrotasks(10);
          expect(mountedSnap.activeWorkspace?.localReminders).toBe(workingHandle);
          expect(captured.ctx?.pushManager).toBe(mountedSnap.activeWorkspace?.pushManager);
          expect(refreshes).toContainEqual({ reason: 'launch' });

          // Foreground return refreshes local reminders and delivers sync changes.
          nextSyncChanges = [
            {
              seq: 42,
              pillar: 'calendar',
              resource_type: 'event',
              resource_id: 'evt_rem_1',
              op: 'upsert',
            },
          ];
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await flushMicrotasks(30);

          expect(refreshes).toContainEqual({ reason: 'foreground' });
          expect(receivedChanges.some((c) => c.resource_id === 'evt_rem_1')).toBe(true);

          // Terminal sign-out cancels local reminders before disposal.
          await runtime.signOut();
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out');
          expect(cancelCalls).toBeGreaterThanOrEqual(1);
          expect(disposeCalls).toBeGreaterThanOrEqual(1);
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('wires pushManager to backgroundApiClient so HTTP 502 on POST /api/v1/push/mobile/devices keeps Instance reachability online with zero reconnect loop (#1461)', async () => {
      let pushPostCount = 0;
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        pushBridgeOptions: {
          initialTokenInfo: {
            platform: 'ios',
            token: 'apns-token-502',
            apnsEnvironment: 'production',
          },
        },
        fetchImpl: createSignedInFetch({
          mobilePushEnabled: true,
          onRequest: (url, method) => {
            if (url.endsWith('/api/v1/push/mobile/devices') && method === 'POST') {
              pushPostCount += 1;
              return new Response(
                JSON.stringify({ code: 'relay_unavailable', title: 'Push relay unavailable' }),
                { status: 502, headers: { 'Content-Type': 'application/json' } },
              );
            }
            return null;
          },
        }),
      });

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        const seenReachability: string[] = [];
        const unsub = runtime.subscribe(() => {
          seenReachability.push(runtime.getSnapshot().reachability.status);
        });

        try {
          const snap = await waitForSnapshot(
            runtime,
            (s) =>
              s.phase.kind === 'ready' &&
              s.activeWorkspace?.pushManager !== null &&
              s.reachability.status === 'online',
          );

          // Wait for pushManager check-in to observe the 502 error cleanly.
          const pushManager = snap.activeWorkspace!.pushManager!;
          if (pushManager.getSnapshot().lastError !== 'Push registration failed (502)') {
            await new Promise<void>((resolve) => {
              const unsubPush = pushManager.subscribe((next) => {
                if (next.lastError === 'Push registration failed (502)') {
                  unsubPush();
                  resolve();
                }
              });
            });
          }
          await flushMicrotasks(20);

          expect(pushPostCount).toBe(1);
          expect(runtime.getSnapshot().reachability.status).toBe('online');
          expect(seenReachability).not.toContain('offline');
          expect(seenReachability).not.toContain('reconnecting');

          // An unrelated foreground GET returns 200 and does NOT trigger a push retry loop.
          const meRes = await snap.signedInSession!.apiClient.GET('/api/v1/me');
          expect(meRes.response.status).toBe(200);
          await flushMicrotasks(20);
          expect(pushPostCount).toBe(1);
          expect(runtime.getSnapshot().reachability.status).toBe('online');
        } finally {
          unsub();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('owns registerBackgroundAvailableOffline reading show_hidden_files via getPreferences (persisted cache.db snapshot & live QueryClient updates) and unregisters on teardown', async () => {
      let registeredGetShowHidden: (() => boolean) | null = null;
      let unregisterCount = 0;

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
        transportOverrides: {
          registerBackgroundAvailableOffline: (_manager, opts) => {
            registeredGetShowHidden = opts.getShowHidden;
            return () => {
              unregisterCount += 1;
            };
          },
        },
      });

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        // Pre-seed `show_hidden_files: true` in cache.db `query_snapshots` before boot.
        const preStorage = await openMobileStorage({
          roots: harness.storageRoots,
          scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_srv_1' },
          driver: harness.ports.platform.sqliteDriver,
          filesystem: harness.ports.platform.filesystem,
          now: () => harness.clock.nowIso(),
        });
        await preStorage.cache.saveQuerySnapshot({
          queryHash: hashKey(ME_PREFERENCES_QUERY_KEY),
          queryKey: ME_PREFERENCES_QUERY_KEY,
          data: { show_hidden_files: true },
          dataUpdatedAt: harness.clock.now(),
          etag: null,
          latestSeq: null,
          persistedAt: harness.clock.nowIso(),
        });
        await preStorage.close();

        const runtime = createTestWorkspaceRuntime(harness);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(15);

          expect(registeredGetShowHidden).not.toBeNull();
          expect(registeredGetShowHidden!()).toBe(true);

          // Live update in QueryClient flips show_hidden_files immediately.
          runtime.getQueryClient().setQueryData(ME_PREFERENCES_QUERY_KEY, {
            show_hidden_files: false,
          });
          await flushMicrotasks(10);
          expect(registeredGetShowHidden!()).toBe(false);

          await runtime.dispose();
          expect(unregisterCount).toBe(1);
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe('share handoffs, Files-provider conflict handoffs & User Story 13 App Lock deferral', () => {
    function makeScratchpadShareCapture(
      id: string,
      overrides: Partial<Extract<ShareHandoffCapture, { readonly kind: 'scratchpad_append' }>> = {},
    ): Extract<ShareHandoffCapture, { readonly kind: 'scratchpad_append' }> {
      return {
        schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
        captureId: id,
        idempotencyKey: `idem_${id}`,
        instanceUrl: 'https://outpost.example.test',
        userId: 'usr_srv_1',
        createdAt: '2026-01-15T12:00:00.000Z',
        kind: 'scratchpad_append',
        payload: { text: `Captured note ${id}` },
        ...overrides,
      };
    }

    function makeConflictEnvelope(conflictId: string): FilesProviderConflictEnvelope {
      return {
        schemaVersion: FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
        conflictId,
        idempotencyKey: `idem_fp_${conflictId}`,
        instanceUrl: 'https://outpost.example.test',
        userId: 'usr_srv_1',
        source: 'ios_file_provider',
        mutationKind: 'file_edit',
        conflictKind: 'version_conflict',
        itemId: `itm_${conflictId}`,
        itemKind: 'file',
        itemName: `${conflictId}.md`,
        parentId: null,
        mimeType: 'text/markdown',
        createdAt: '2026-01-15T12:00:00.000Z',
        localVersion: {
          contentText: `Local edits ${conflictId}`,
          modifiedAt: '2026-01-15T12:00:00.000Z',
          baseWriteEtag: '"etag-old"',
        },
        serverVersion: {
          contentText: `Server edits ${conflictId}`,
          writeEtag: '"etag-new"',
          modifiedAt: '2026-01-15T12:00:00.000Z',
        },
      };
    }

    it('ingests share handoffs and Files-provider conflict handoffs on session start and foreground return', async () => {
      const deletedFiles = new Set<string>();
      const deleteListeners = new Set<() => void>();
      const baseHarness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });
      const baseTextFiles = baseHarness.ports.platform.textFileStore;
      const harness = {
        ...baseHarness,
        ports: {
          ...baseHarness.ports,
          platform: {
            ...baseHarness.ports.platform,
            textFileStore: {
              ...baseTextFiles,
              deleteFile: async (filePath: string) => {
                await baseTextFiles.deleteFile(filePath);
                deletedFiles.add(filePath);
                for (const listener of [...deleteListeners]) {
                  listener();
                }
              },
            },
          },
        },
      };
      // Keep offline so ingested Pending Changes stay observable in durable.db without replaying.
      harness.network.setState({ isConnected: false, isInternetReachable: false });

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const shareStore = createShareHandoffStore({
          handoffRootDir: resolveShareHandoffRootDir(harness.storageRoots),
          filesystem: harness.ports.platform.filesystem,
          textFiles: harness.ports.platform.textFileStore,
        });
        const conflictStore = createFilesProviderConflictHandoffStore({
          handoffRootDir: resolveFilesProviderConflictHandoffRoot(harness.storageRoots),
          filesystem: harness.ports.platform.filesystem,
          textFiles: harness.ports.platform.textFileStore,
          binaryFiles: harness.ports.platform.binaryFileStore,
        });

        // Stage initial share capture + cross-account capture + Files-provider conflict before launch.
        await shareStore.writeCapture(makeScratchpadShareCapture('launch_cap_1'));
        await shareStore.writeCapture(
          makeScratchpadShareCapture('wrong_user_cap', { userId: 'usr_other' }),
        );
        await conflictStore.writeConflict(makeConflictEnvelope('fp_launch_1'));

        const runtime = createTestWorkspaceRuntime(harness);
        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          const snap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          const queueEngine = snap.activeWorkspace!.queueEngine;
          await Promise.all([
            waitForQueueItem(queueEngine, 'share_cap_launch_cap_1'),
            waitForQueueItem(queueEngine, 'chg_fp_fp_launch_1'),
            waitForFileDeleted(deletedFiles, deleteListeners, (p) =>
              p.endsWith('launch_cap_1.json'),
            ),
            waitForFileDeleted(deletedFiles, deleteListeners, (p) =>
              p.endsWith('wrong_user_cap.json'),
            ),
            waitForFileDeleted(deletedFiles, deleteListeners, (p) =>
              p.endsWith('fp_launch_1.json'),
            ),
          ]);

          const durable = snap.activeWorkspace!.storage.durable;
          const driveStaging = snap.activeWorkspace!.driveStagingStore;

          expect(await durable.getPendingChangeById('share_cap_launch_cap_1')).not.toBeNull();
          expect(await durable.getPendingChangeById('share_cap_wrong_user_cap')).toBeNull();
          expect(await shareStore.listCaptureFiles()).toHaveLength(0);

          expect(await driveStaging.getConflictByConflictId('fp_launch_1')).not.toBeNull();
          expect(await conflictStore.listConflictFiles()).toHaveLength(0);

          // Stage a second share capture & second Files-provider conflict while backgrounded.
          harness.foregroundLifecycle.setState('background');
          await shareStore.writeCapture(makeScratchpadShareCapture('resume_cap_2'));
          await conflictStore.writeConflict(makeConflictEnvelope('fp_resume_2'));

          harness.foregroundLifecycle.setState('foreground');
          await Promise.all([
            waitForQueueItem(queueEngine, 'share_cap_resume_cap_2'),
            waitForQueueItem(queueEngine, 'chg_fp_fp_resume_2'),
            waitForFileDeleted(deletedFiles, deleteListeners, (p) =>
              p.endsWith('resume_cap_2.json'),
            ),
            waitForFileDeleted(deletedFiles, deleteListeners, (p) =>
              p.endsWith('fp_resume_2.json'),
            ),
          ]);

          expect(await durable.getPendingChangeById('share_cap_resume_cap_2')).not.toBeNull();
          expect(await shareStore.listCaptureFiles()).toHaveLength(0);
          expect(await driveStaging.getConflictByConflictId('fp_resume_2')).not.toBeNull();
          expect(await conflictStore.listConflictFiles()).toHaveLength(0);
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('enforces User Story 13 across slow storage (signed_in_hydrating) and locked App Lock: defers deep links, notification taps, and share handoffs until unlock', async () => {
      const linking = createTestLinkingSource(
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.test&path=%2Ftasks',
      );
      const localTapSource = createTestLocalNotificationTapSource({
        notificationId: 'outpost-waiting-mail-send:chg_1',
        localKind: 'waiting_mail_send',
        launchMode: 'cold_launch',
      });
      const openEntered = createDeferred<void>();
      const openGate = createDeferred<void>();
      let firstOpen = true;

      const baseHarness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
        nativeOverrides: {
          linkingSource: linking,
          localNotificationTapSource: localTapSource,
        },
      });
      // Enable App Lock in shared metadata mirror BEFORE storage opens!
      await baseHarness.authBridge.setSharedAppLock?.({
        appLockEnabled: true,
        updatedAt: '2026-01-15T12:00:00.000Z',
      });

      const baseDriver = baseHarness.ports.platform.sqliteDriver;
      const slowDriver = {
        ...baseDriver,
        async open(dbPath: string) {
          if (firstOpen) {
            firstOpen = false;
            openEntered.resolve();
            await openGate.promise;
          }
          return baseDriver.open(dbPath);
        },
      };
      const harness = {
        ...baseHarness,
        ports: {
          ...baseHarness.ports,
          platform: {
            ...baseHarness.ports.platform,
            sqliteDriver: slowDriver,
          },
        },
      };

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        // Pre-seed durable.db with app_lock_enabled = true so hydrateFromSettings keeps it locked.
        const preStorage = await openMobileStorage({
          roots: harness.storageRoots,
          scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_srv_1' },
          driver: baseDriver,
          filesystem: harness.ports.platform.filesystem,
          now: () => harness.clock.nowIso(),
        });
        await createDeviceSettingsStore({
          durableStore: preStorage.durable,
          now: () => harness.clock.nowIso(),
        }).setBoolean(DEVICE_SETTING_KEYS.appLockEnabled, true);
        await preStorage.close();

        const shareStore = createShareHandoffStore({
          handoffRootDir: resolveShareHandoffRootDir(harness.storageRoots),
          filesystem: harness.ports.platform.filesystem,
          textFiles: harness.ports.platform.textFileStore,
        });
        await shareStore.writeCapture(makeScratchpadShareCapture('locked_slow_cap'));

        const runtime = createTestWorkspaceRuntime(harness, {
          coldLaunchHydrationTimeoutMs: 1_500,
        });
        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          // Wait deterministically until storage open has entered and armed the 1.5s splash cap.
          await openEntered.promise;
          await harness.clock.advanceBy(1_500);

          const hydratingSnap = await waitForSnapshot(
            runtime,
            (s) => s.phase.kind === 'signed_in_hydrating',
          );
          expect(hydratingSnap.appLock?.isLocked()).toBe(true);
          // All three routes/handoffs stay deferred during signed_in_hydrating while locked!
          expect(harness.uiShell.navigations).toHaveLength(0);
          expect(await shareStore.listCaptureFiles()).toHaveLength(1);

          // Now let storage open finish -> phase transitions to ready, STILL locked!
          openGate.resolve();
          const readyLockedSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(30);
          expect(readyLockedSnap.appLock?.isLocked()).toBe(true);
          expect(harness.uiShell.navigations).toHaveLength(0);
          expect(await shareStore.listCaptureFiles()).toHaveLength(1);

          // Unlock App Lock -> deep link, notification tap, and share handoff ALL flush!
          const unlocked = await readyLockedSnap.appLock!.unlock();
          expect(unlocked).toBe(true);
          await waitForQueueItem(
            readyLockedSnap.activeWorkspace!.queueEngine,
            'share_cap_locked_slow_cap',
          );
          await flushMicrotasks(30);

          expect(harness.uiShell.navigations.map((n) => n.app)).toEqual(
            expect.arrayContaining(['tasks', 'email']),
          );
          expect(
            await readyLockedSnap.activeWorkspace!.storage.durable.getPendingChangeById(
              'share_cap_locked_slow_cap',
            ),
          ).not.toBeNull();
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('enforces User Story 13 across storage_error, shielded (inactive) App Lock, cancel, and sign-out', async () => {
      const linking = createTestLinkingSource(null);
      const localTapSource = createTestLocalNotificationTapSource(null);
      let failStorageOpen = true;

      const baseHarness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
        nativeOverrides: {
          linkingSource: linking,
          localNotificationTapSource: localTapSource,
        },
      });
      await baseHarness.authBridge.setSharedAppLock?.({
        appLockEnabled: true,
        updatedAt: '2026-01-15T12:00:00.000Z',
      });

      const baseDriver = baseHarness.ports.platform.sqliteDriver;
      const flakyDriver = {
        ...baseDriver,
        async open(dbPath: string) {
          if (failStorageOpen) {
            throw new Error('SQLITE_CANTOPEN: synthetic storage failure');
          }
          return baseDriver.open(dbPath);
        },
      };
      const harness = {
        ...baseHarness,
        ports: {
          ...baseHarness.ports,
          platform: {
            ...baseHarness.ports.platform,
            sqliteDriver: flakyDriver,
          },
        },
      };

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        // Pre-seed durable.db with App Lock enabled & 60s grace timeout so inactive shields without locking.
        const preStorage = await openMobileStorage({
          roots: harness.storageRoots,
          scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_srv_1' },
          driver: baseDriver,
          filesystem: harness.ports.platform.filesystem,
          now: () => harness.clock.nowIso(),
        });
        const preSettings = createDeviceSettingsStore({
          durableStore: preStorage.durable,
          now: () => harness.clock.nowIso(),
        });
        await preSettings.setBoolean(DEVICE_SETTING_KEYS.appLockEnabled, true);
        await preSettings.setNumber(DEVICE_SETTING_KEYS.appLockTimeoutSeconds, 60);
        await preStorage.close();

        const shareStore = createShareHandoffStore({
          handoffRootDir: resolveShareHandoffRootDir(harness.storageRoots),
          filesystem: harness.ports.platform.filesystem,
          textFiles: harness.ports.platform.textFileStore,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          // 1. Storage fails -> enters storage_error while App Lock is primed & locked.
          const errSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'storage_error');
          expect(errSnap.appLock?.isLocked()).toBe(true);

          linking.emitUrl(
            'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.test&path=%2Fnotes',
          );
          localTapSource.emitTap({
            notificationId: 'outpost-waiting-mail-send:chg_err',
            localKind: 'waiting_mail_send',
            launchMode: 'warm_tap',
          });
          await shareStore.writeCapture(makeScratchpadShareCapture('err_locked_cap'));
          await flushMicrotasks(20);
          expect(harness.uiShell.navigations).toHaveLength(0);
          expect(await shareStore.listCaptureFiles()).toHaveLength(1);

          // 2. Cancelling unlock clears pending deep links & notification taps!
          harness.localAuthenticator.setNextResult({ success: false, error: 'user_cancel' });
          expect(await errSnap.appLock!.unlock()).toBe(false);
          await flushMicrotasks(10);

          // Recover storage & unlock -> cancelled routes MUST NOT fire, while share capture still ingests!
          failStorageOpen = false;
          runtime.retryStartupStorage();
          const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(20);
          expect(readySnap.appLock?.isLocked()).toBe(true);
          expect(harness.uiShell.navigations).toHaveLength(0);

          harness.localAuthenticator.setNextResult({ success: true });
          expect(await readySnap.appLock!.unlock()).toBe(true);
          await waitForQueueItem(
            readySnap.activeWorkspace!.queueEngine,
            'share_cap_err_locked_cap',
          );
          await flushMicrotasks(20);
          expect(harness.uiShell.navigations).toHaveLength(0);
          expect(
            await readySnap.activeWorkspace!.storage.durable.getPendingChangeById(
              'share_cap_err_locked_cap',
            ),
          ).not.toBeNull();

          // 3. Shielded state (AppState = 'inactive' while unlocked with 60s timeout):
          //    enabled=true, locked=false, shieldVisible=true -> defers cleanly until 'active'!
          harness.appStateSource.setState('inactive');
          expect(readySnap.appLock!.getSnapshot().locked).toBe(false);
          expect(readySnap.appLock!.getSnapshot().shieldVisible).toBe(true);

          linking.emitUrl(
            'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.test&path=%2Fcontacts',
          );
          localTapSource.emitTap({
            notificationId: 'outpost-waiting-mail-send:chg_shield',
            localKind: 'waiting_mail_send',
            launchMode: 'warm_tap',
          });
          await shareStore.writeCapture(makeScratchpadShareCapture('shield_cap'));
          await flushMicrotasks(20);
          expect(harness.uiShell.navigations).toHaveLength(0);
          expect(await shareStore.listCaptureFiles()).toHaveLength(1);

          // Returning to 'active' clears the shield and flushes all three!
          harness.appStateSource.setState('active');
          await waitForQueueItem(readySnap.activeWorkspace!.queueEngine, 'share_cap_shield_cap');
          await flushMicrotasks(20);
          expect(readySnap.appLock!.getSnapshot().shieldVisible).toBe(false);
          expect(harness.uiShell.navigations.map((n) => n.app)).toEqual(
            expect.arrayContaining(['contacts', 'email']),
          );
          expect(
            await readySnap.activeWorkspace!.storage.durable.getPendingChangeById(
              'share_cap_shield_cap',
            ),
          ).not.toBeNull();

          // 4. Sign-out while locked clears pending routes so nothing leaks after sign-out.
          harness.appStateSource.setState('background');
          await harness.clock.advanceBy(65_000);
          harness.appStateSource.setState('active');
          expect(readySnap.appLock!.isLocked()).toBe(true);

          const navCountBeforeSignOut = harness.uiShell.navigations.length;
          linking.emitUrl(
            'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.test&path=%2Fdrive',
          );
          localTapSource.emitTap({
            notificationId: 'outpost-waiting-mail-send:chg_signout',
            localKind: 'waiting_mail_send',
            launchMode: 'warm_tap',
          });
          await flushMicrotasks(15);

          await runtime.signOut();
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out');
          await flushMicrotasks(20);
          expect(harness.uiShell.navigations).toHaveLength(navCountBeforeSignOut);
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('keeps all five zero-caller internals private behind the runtime seam and binds tapRouter only via UiShellPort.onBindTapRouter', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        try {
          const snap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          const privateInternals = [
            'httpScheduler',
            'notesHydrator',
            'tapRouter',
            'externalIntentCoordinator',
            'shareHandoffIngestor',
          ];

          for (const key of privateInternals) {
            expect(key in snap).toBe(false);
            expect(key in snap.signedInSession!).toBe(false);
            expect(key in snap.activeWorkspace!).toBe(false);
          }

          // Before attachForeground, tapRouter is not bound.
          expect(harness.uiShell.getBoundTapRouter()).toBeNull();

          const detach = runtime.attachForeground(harness.uiShell);
          expect(harness.uiShell.getBoundTapRouter()).not.toBeNull();
          expect(typeof harness.uiShell.getBoundTapRouter()!.handleTap).toBe('function');

          detach();
          expect(harness.uiShell.getBoundTapRouter()).toBeNull();
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe('6-App WarmupCoordinator, storm-free resume, Low Power Mode, reconnect, VPN probes & live Appearance sync', () => {
    it('runs 6-App WarmupCoordinator with active-tab priority (via UiShellPort) and Mail-last inactive prefetch ordering, firing zero extra runs on empty foreground resume', async () => {
      const startOrder: WarmupPillar[] = [];
      let activeCompletedBeforeInactive = false;
      let activeDone = false;
      const capturedWarmup: { ctx: CreateRuntimeWarmupRunnersContext | null } = { ctx: null };
      const allSixFinished = createDeferred<void>();
      let completedCount = 0;

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        initialPowerState: {
          batteryLevel: 0.85,
          charging: false,
          lowPowerMode: false,
        },
        fetchImpl: createSignedInFetch(),
        transportOverrides: {
          createWarmupRunners: (ctx) => {
            capturedWarmup.ctx = ctx;
            const runners: Partial<Record<WarmupPillar, WarmupPillarRunner>> = {};
            for (const pillar of ALL_WARMUP_PILLARS) {
              runners[pillar] = async (runCtx: WarmupPillarRunContext) => {
                startOrder.push(pillar);
                if (runCtx.isActivePillar) {
                  await Promise.resolve();
                  activeDone = true;
                } else if (activeDone) {
                  activeCompletedBeforeInactive = true;
                }
                await Promise.resolve();
                completedCount += 1;
                if (completedCount === ALL_WARMUP_PILLARS.length) {
                  allSixFinished.resolve();
                }
                return { ok: true };
              };
            }
            return runners;
          },
        },
      });
      // Active App is Calendar (non-Mail) so Calendar runs first and Mail runs LAST!
      harness.uiShell.setActiveApp('calendar');

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await allSixFinished.promise;
          await flushMicrotasks(20);

          expect('notesHydrator' in (capturedWarmup.ctx ?? {})).toBe(false);
          expect(capturedWarmup.ctx?.stores).toBe(readySnap.activeWorkspace!.stores);
          expect(typeof capturedWarmup.ctx?.stores.search.searchUnified).toBe('function');
          expect(typeof capturedWarmup.ctx?.stores.tasks.readView).toBe('function');
          expect(typeof capturedWarmup.ctx?.stores.notes.prefetchBackground).toBe('function');
          expect(typeof capturedWarmup.ctx?.stores.notes.queueSyncChanges).toBe('function');
          expect(typeof capturedWarmup.ctx?.stores.reconcileSyncChanges).toBe('function');
          expect(typeof capturedWarmup.ctx?.stores.markSyncTombstones).toBe('function');
          // Active tab (`calendar`) runs FIRST before any inactive App starts.
          expect(startOrder[0]).toBe('calendar');
          expect(activeCompletedBeforeInactive).toBe(true);
          // Mail runs LAST among the 5 inactive Apps (after contacts, tasks, drive, notes).
          expect(startOrder[startOrder.length - 1]).toBe('mail');
          expect([...startOrder].sort()).toEqual([...ALL_WARMUP_PILLARS].sort());

          // Subsequent foreground resume when all 6 Apps are already hydrated fires zero extra runs.
          const runsBeforeResume = startOrder.length;
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await flushMicrotasks(20);
          expect(startOrder).toHaveLength(runsBeforeResume);
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('keeps foreground resume storm-free: zero duplicate tab query refetches on empty delta, focused tab refetches on delta, inactive tab stays quiet until UiShellPort switches focus', async () => {
      let syncChangesCalls = 0;
      let nextSyncChanges: SyncChangeItem[] = [];
      let syncWaiter: (() => void) | null = null;

      const waitForNextSync = () =>
        new Promise<void>((resolve) => {
          syncWaiter = resolve;
        });

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch({
          onSyncChanges: () => {
            syncChangesCalls += 1;
            const items = nextSyncChanges;
            nextSyncChanges = [];
            const notify = syncWaiter;
            syncWaiter = null;
            if (notify) {
              void Promise.resolve().then(notify);
            }
            return new Response(
              JSON.stringify({ items, latest_seq: 100 + syncChangesCalls, has_more: false }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          },
        }),
      });
      harness.uiShell.setActiveApp('email');

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        const qc = runtime.getQueryClient();
        expect(qc.getDefaultOptions().queries?.refetchOnWindowFocus).toBe(false);
        const staleTime = qc.getDefaultOptions().queries?.staleTime;
        expect(typeof staleTime).toBe('function');
        if (typeof staleTime === 'function') {
          expect(staleTime({ queryKey: ['mail', 'list', 'unified:all_inboxes'] } as never)).toBe(
            DELTA_BACKED_QUERY_STALE_TIME_MS,
          );
          expect(staleTime({ queryKey: ['unified-search', 'online', 'q'] } as never)).toBe(0);
        }

        const fetches = { mail: 0, calendar: 0 };
        const mailObserver = new QueryObserver(qc, {
          queryKey: ['mail', 'list', 'unified:all_inboxes'],
          staleTime: 0,
          queryFn: async () => ++fetches.mail,
        });
        const calObserver = new QueryObserver(qc, {
          queryKey: ['calendar', 'occurrences', '2026-01-01', '2026-01-31'],
          staleTime: 0,
          queryFn: async () => ++fetches.calendar,
        });
        const unsubMail = mailObserver.subscribe(() => undefined);
        const unsubCal = calObserver.subscribe(() => undefined);

        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(20);
          expect(fetches).toEqual({ mail: 1, calendar: 1 });

          // 1. Background -> foreground with ZERO deltas: delta catch-up runs, ZERO tab refetches!
          const emptySyncDone = waitForNextSync();
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await emptySyncDone;
          await flushMicrotasks(20);
          expect(fetches).toEqual({ mail: 1, calendar: 1 });

          // 2. Background -> foreground with Mail (active) + Calendar (inactive) deltas:
          //    focused Mail refetches immediately; inactive Calendar stays invalidated until focused.
          nextSyncChanges = [
            {
              seq: 201,
              pillar: 'mail',
              resource_type: 'mail_message',
              resource_id: 'msg_storm_1',
              op: 'upsert',
            },
            {
              seq: 202,
              pillar: 'calendar',
              resource_type: 'event',
              resource_id: 'evt_storm_1',
              op: 'upsert',
            },
          ];
          const deltaSyncDone = waitForNextSync();
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await deltaSyncDone;
          await flushMicrotasks(20);

          expect(fetches.mail).toBe(2);
          expect(fetches.calendar).toBe(1);
          expect(
            qc.getQueryState(['calendar', 'occurrences', '2026-01-01', '2026-01-31'])
              ?.isInvalidated,
          ).toBe(true);

          // 3. Switching active tab to Calendar reconciles Calendar without refetching Mail.
          harness.uiShell.setActiveApp('calendar');
          await flushMicrotasks(20);
          expect(fetches.calendar).toBe(2);
          expect(fetches.mail).toBe(2);
        } finally {
          unsubMail();
          unsubCal();
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('defers inactive warm-up and quiet inactive refreshes under <20% unplugged battery or Low Power Mode, warms newly focused App immediately, and recovers when power returns', async () => {
      const warmupRuns: { pillar: WarmupPillar; isActive: boolean; reason: string }[] = [];
      const inactiveRefreshes: WarmupPillar[] = [];
      let nextSyncChanges: SyncChangeItem[] = [];
      let syncWaiter: (() => void) | null = null;
      const waitForNextSync = () =>
        new Promise<void>((resolve) => {
          syncWaiter = resolve;
        });

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        initialPowerState: {
          batteryLevel: 0.14,
          charging: false,
          lowPowerMode: false,
        },
        fetchImpl: createSignedInFetch({
          onSyncChanges: () => {
            const items = nextSyncChanges;
            nextSyncChanges = [];
            const notify = syncWaiter;
            syncWaiter = null;
            if (notify) {
              void Promise.resolve().then(notify);
            }
            return new Response(JSON.stringify({ items, latest_seq: 50, has_more: false }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
        }),
        transportOverrides: {
          createWarmupRunners: () => {
            const runners: Partial<Record<WarmupPillar, WarmupPillarRunner>> = {};
            for (const pillar of ALL_WARMUP_PILLARS) {
              runners[pillar] = async (runCtx) => {
                warmupRuns.push({
                  pillar,
                  isActive: runCtx.isActivePillar,
                  reason: runCtx.reason,
                });
                return { ok: true };
              };
            }
            return runners;
          },
          runInactiveTabPillarRefresh: async (ctx: RuntimeInactiveTabRefreshContext) => {
            inactiveRefreshes.push(ctx.pillar);
          },
        },
      });
      harness.uiShell.setActiveApp('calendar');

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(25);

          // 1. At 14% unplugged: active Calendar warms; all 5 inactive Apps defer.
          expect(warmupRuns).toEqual([{ pillar: 'calendar', isActive: true, reason: 'sign_in' }]);

          // 2. Low Power Mode enabled (even while plugged in at 90%):
          //    inactive deltas for Mail & Tasks do NOT run quiet background refresh.
          harness.setPowerState({ batteryLevel: 0.9, charging: true, lowPowerMode: true });
          nextSyncChanges = [
            {
              seq: 51,
              pillar: 'mail',
              resource_type: 'mail_message',
              resource_id: 'msg_lpm_1',
              op: 'upsert',
            },
            {
              seq: 52,
              pillar: 'tasks',
              resource_type: 'task',
              resource_id: 'tsk_lpm_1',
              op: 'upsert',
            },
          ];
          const lpmSyncDone = waitForNextSync();
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await lpmSyncDone;
          await flushMicrotasks(25);
          expect(warmupRuns).toHaveLength(1);
          expect(inactiveRefreshes).toEqual([]);

          // 3. Switching active tab to Email while STILL in Low Power Mode warms Mail immediately!
          harness.uiShell.setActiveApp('email');
          await flushMicrotasks(25);
          expect(warmupRuns).toEqual([
            { pillar: 'calendar', isActive: true, reason: 'sign_in' },
            { pillar: 'mail', isActive: true, reason: 'tab_focus' },
          ]);

          // 4. Turning off Low Power Mode while plugged in (even at 14%) drains all deferred inactive Apps!
          harness.setPowerState({ batteryLevel: 0.14, charging: true, lowPowerMode: false });
          const recoverSyncDone = waitForNextSync();
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await recoverSyncDone;
          await flushMicrotasks(35);

          const hydratedSet = new Set(warmupRuns.map((r) => r.pillar));
          expect([...hydratedSet].sort()).toEqual([...ALL_WARMUP_PILLARS].sort());

          // 5. Under normal power, an inactive Tasks delta DOES trigger quiet inactive-tab refresh!
          nextSyncChanges = [
            {
              seq: 53,
              pillar: 'tasks',
              resource_type: 'task',
              resource_id: 'tsk_normal_1',
              op: 'upsert',
            },
          ];
          const normalDeltaDone = waitForNextSync();
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await normalDeltaDone;
          await flushMicrotasks(25);
          expect(inactiveRefreshes).toContain('tasks');
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('routes live Notes sync hydration through stores.notes.queueSyncChanges (with Low Power Mode deferral) and omits notesHydrator from warmup & inactive-tab callbacks (#1769)', async () => {
      let nextSyncChanges: SyncChangeItem[] = [];
      let syncWaiter: (() => void) | null = null;
      const waitForNextSync = () =>
        new Promise<void>((resolve) => {
          syncWaiter = resolve;
        });

      const queuedNoteSyncChanges: SyncChangeItem[][] = [];
      const capturedWarmupCtxs: CreateRuntimeWarmupRunnersContext[] = [];
      const capturedInactiveRefreshCtxs: RuntimeInactiveTabRefreshContext[] = [];
      let inactiveRefreshWaiter: (() => void) | null = null;
      const waitForInactivePillars = (expectedPillars: readonly string[]) => {
        if (expectedPillars.every((p) => capturedInactiveRefreshCtxs.some((c) => c.pillar === p))) {
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          inactiveRefreshWaiter = () => {
            if (
              expectedPillars.every((p) => capturedInactiveRefreshCtxs.some((c) => c.pillar === p))
            ) {
              inactiveRefreshWaiter = null;
              resolve();
            }
          };
        });
      };

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        initialPowerState: {
          batteryLevel: 0.9,
          charging: true,
          lowPowerMode: false,
        },
        fetchImpl: createSignedInFetch({
          onSyncChanges: () => {
            const items = nextSyncChanges;
            nextSyncChanges = [];
            const notify = syncWaiter;
            syncWaiter = null;
            if (notify) {
              queueMicrotask(notify);
            }
            return new Response(JSON.stringify({ items, latest_seq: 60, has_more: false }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
        }),
        transportOverrides: {
          createWarmupRunners: (ctx) => {
            capturedWarmupCtxs.push(ctx);
            const runners: Partial<Record<WarmupPillar, WarmupPillarRunner>> = {};
            for (const pillar of ALL_WARMUP_PILLARS) {
              runners[pillar] = async () => ({ ok: true });
            }
            return runners;
          },
          runInactiveTabPillarRefresh: async (ctx) => {
            capturedInactiveRefreshCtxs.push(ctx);
            inactiveRefreshWaiter?.();
          },
        },
      });
      harness.uiShell.setActiveApp('calendar');

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness, {
          createAppStores: (storeCtx) => {
            const realStores = createDefaultMobileAppStores(storeCtx);
            return Object.freeze({
              ...realStores,
              notes: Object.freeze({
                ...realStores.notes,
                queueSyncChanges: (
                  changes: Parameters<typeof realStores.notes.queueSyncChanges>[0],
                ) => {
                  queuedNoteSyncChanges.push(changes as SyncChangeItem[]);
                },
              }),
            });
          },
        });
        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(25);

          expect(capturedWarmupCtxs).toHaveLength(1);
          expect('notesHydrator' in capturedWarmupCtxs[0]!).toBe(false);

          // 1. Inactive Notes delta under Low Power Mode defers instead of calling stores.notes.queueSyncChanges.
          harness.setPowerState({ batteryLevel: 0.9, charging: true, lowPowerMode: true });
          nextSyncChanges = [
            {
              seq: 61,
              pillar: 'notes',
              resource_type: 'note_metadata',
              resource_id: 'nte_lpm_1',
              op: 'upsert',
            },
          ];
          const lpmSync = waitForNextSync();
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await lpmSync;
          await flushMicrotasks(25);
          expect(queuedNoteSyncChanges).toEqual([]);

          // 2. Switching focus to Notes while still in Low Power Mode queues Notes deltas directly via stores.notes.queueSyncChanges.
          harness.uiShell.setActiveApp('notes');
          nextSyncChanges = [
            {
              seq: 62,
              pillar: 'notes',
              resource_type: 'note_metadata',
              resource_id: 'nte_focus_1',
              op: 'upsert',
            },
          ];
          const focusedSync = waitForNextSync();
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await focusedSync;
          await flushMicrotasks(25);
          expect(queuedNoteSyncChanges).toEqual([
            [
              expect.objectContaining({
                pillar: 'notes',
                resource_type: 'note_metadata',
                resource_id: 'nte_focus_1',
              }),
            ],
          ]);

          // 3. Under normal power with Calendar focused, inactive Notes and Mail deltas trigger
          //    stores.notes.queueSyncChanges and runInactiveTabPillarRefresh without notesHydrator.
          harness.setPowerState({ batteryLevel: 0.9, charging: true, lowPowerMode: false });
          harness.uiShell.setActiveApp('calendar');
          queuedNoteSyncChanges.length = 0;
          capturedInactiveRefreshCtxs.length = 0;
          nextSyncChanges = [
            {
              seq: 63,
              pillar: 'notes',
              resource_type: 'note_metadata',
              resource_id: 'nte_bg_1',
              op: 'upsert',
            },
            {
              seq: 64,
              pillar: 'mail',
              resource_type: 'mail_message',
              resource_id: 'msg_bg_1',
              op: 'upsert',
            },
          ];
          const normalSync = waitForNextSync();
          const bothRefreshesDone = waitForInactivePillars(['mail', 'notes']);
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await normalSync;
          await bothRefreshesDone;

          expect(queuedNoteSyncChanges).toEqual([
            [
              expect.objectContaining({
                pillar: 'notes',
                resource_type: 'note_metadata',
                resource_id: 'nte_bg_1',
              }),
            ],
          ]);
          expect(capturedInactiveRefreshCtxs.map((c) => c.pillar).sort()).toEqual([
            'mail',
            'notes',
          ]);
          for (const refreshCtx of capturedInactiveRefreshCtxs) {
            expect('notesHydrator' in refreshCtx).toBe(false);
          }
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('restarts 6-App hydration on reconnect (offline -> online) and cache.db rebuild', async () => {
      let serverReachable = false;
      const hydratedPillars: WarmupPillar[] = [];
      let waitForSixResolve: (() => void) | null = null;
      const resetSixWaiter = () =>
        new Promise<void>((resolve) => {
          waitForSixResolve = resolve;
        });

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        initialNetwork: {
          isConnected: false,
          isInternetReachable: false,
          kind: 'unknown',
        },
        initialPowerState: {
          batteryLevel: 0.8,
          charging: false,
          lowPowerMode: false,
        },
        fetchImpl: createSignedInFetch({
          onRequest: () => {
            if (!serverReachable) {
              throw new TypeError('Network request failed');
            }
            return null;
          },
        }),
        transportOverrides: {
          createWarmupRunners: () => {
            const runners: Partial<Record<WarmupPillar, WarmupPillarRunner>> = {};
            for (const pillar of ALL_WARMUP_PILLARS) {
              runners[pillar] = async () => {
                if (!serverReachable) {
                  return { ok: false };
                }
                hydratedPillars.push(pillar);
                if (new Set(hydratedPillars).size === ALL_WARMUP_PILLARS.length) {
                  const done = waitForSixResolve;
                  waitForSixResolve = null;
                  done?.();
                }
                return { ok: true };
              };
            }
            return runners;
          },
        },
      });
      harness.uiShell.setActiveApp('email');

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          const snap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(20);
          // Advance fake clock past reachability's offline debounce so status enters 'offline'.
          await harness.clock.advanceBy(5_000);
          expect(runtime.getSnapshot().reachability.status).toBe('offline');
          expect(hydratedPillars).toEqual([]);

          // Network & server come back online -> reachability recovers offline -> online,
          // restarting hydration across all 6 Apps.
          const reconnectDone = resetSixWaiter();
          serverReachable = true;
          harness.network.setState({
            isConnected: true,
            isInternetReachable: true,
            kind: 'wifi',
          });
          snap.activeWorkspace!.syncEngine.triggerSyncNow();
          await waitForSnapshot(runtime, (s) => s.reachability.status === 'online');
          await reconnectDone;
          expect([...new Set(hydratedPillars)].sort()).toEqual([...ALL_WARMUP_PILLARS].sort());

          // cache.db rebuild resets hydration state and re-hydrates all 6 Apps.
          hydratedPillars.length = 0;
          const rebuildDone = resetSixWaiter();
          await snap.activeWorkspace!.storage.rebuildCache();
          await rebuildDone;
          expect([...new Set(hydratedPillars)].sort()).toEqual([...ALL_WARMUP_PILLARS].sort());
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('triggers an immediate VPN/Tailscale path-change sync probe when OS network stays connected (true -> true)', async () => {
      let syncChangesCalls = 0;
      let syncWaiter: (() => void) | null = null;
      const waitForNextSync = () =>
        new Promise<void>((resolve) => {
          syncWaiter = resolve;
        });

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        initialNetwork: {
          isConnected: true,
          isInternetReachable: true,
          kind: 'wifi',
        },
        fetchImpl: createSignedInFetch({
          onSyncChanges: () => {
            syncChangesCalls += 1;
            const notify = syncWaiter;
            syncWaiter = null;
            if (notify) {
              void Promise.resolve().then(notify);
            }
            return new Response(
              JSON.stringify({ items: [], latest_seq: syncChangesCalls, has_more: false }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          },
        }),
      });

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(20);
          const callsBeforePathChange = syncChangesCalls;

          // VPN/Tailscale toggle fires a network-path event while Wi-Fi remains connected (true -> true).
          const probeDone = waitForNextSync();
          harness.network.setState({
            isConnected: true,
            isInternetReachable: true,
            kind: 'wifi',
          });
          await probeDone;
          expect(syncChangesCalls).toBeGreaterThan(callsBeforePathChange);
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('runs live Appearance sync on sign-in, foreground resume, and SSE/delta preferences invalidations, applying theme and persisting pre-first-paint cache', async () => {
      let currentServerTheme: {
        theme: 'graphite' | 'cobalt' | 'evergreen';
        mode: 'light' | 'dark' | 'system';
        surface: 'inset' | 'hybrid' | 'flat';
        etag: string;
      } = {
        theme: 'cobalt',
        mode: 'dark',
        surface: 'hybrid',
        etag: '"pref-v1"',
      };
      const syncTriggers: (SyncChangeItem | undefined)[] = [];
      let nextSyncChanges: SyncChangeItem[] = [];
      const themeAppliedWaiters: { readonly paletteId: string; readonly resolve: () => void }[] =
        [];

      const waitForThemeApplied = (paletteId: string): Promise<void> => {
        if (harness.uiShell.appliedThemes.some((t) => t.paletteId === paletteId)) {
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          themeAppliedWaiters.push({ paletteId, resolve });
        });
      };

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch({
          onSyncChanges: () => {
            const items = nextSyncChanges;
            nextSyncChanges = [];
            return new Response(JSON.stringify({ items, latest_seq: 90, has_more: false }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
          onRequest: (url) => {
            if (url.endsWith('/api/v1/me/preferences')) {
              return new Response(JSON.stringify(currentServerTheme), {
                status: 200,
                headers: {
                  'Content-Type': 'application/json',
                  ETag: currentServerTheme.etag,
                },
              });
            }
            return null;
          },
        }),
        transportOverrides: {
          createLiveAppearanceSync: ({ apiClient, getAppearanceCacheStore, onApply }) => ({
            async sync(trigger) {
              syncTriggers.push(trigger?.syncChange);
              const res = await apiClient.GET('/api/v1/me/preferences');
              if (!res.response.ok || !res.data) {
                return;
              }
              const next = {
                paletteId: res.data.theme as 'graphite' | 'cobalt' | 'evergreen',
                mode: res.data.mode as 'light' | 'dark' | 'system',
                desktopSurface: res.data.surface as 'inset' | 'hybrid' | 'flat',
                etag: res.data.etag ?? null,
              };
              await getAppearanceCacheStore()
                ?.write(next)
                .catch(() => undefined);
              onApply(next);
              for (let i = themeAppliedWaiters.length - 1; i >= 0; i -= 1) {
                if (themeAppliedWaiters[i]!.paletteId === next.paletteId) {
                  const waiter = themeAppliedWaiters.splice(i, 1)[0]!;
                  waiter.resolve();
                }
              }
            },
          }),
        },
      });

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          const snap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');

          // 1. Synced after sign-in / profile refresh and applied via UiShellPort.applyTheme.
          await waitForThemeApplied('cobalt');
          expect(harness.uiShell.appliedThemes).toContainEqual({
            paletteId: 'cobalt',
            mode: 'dark',
            desktopSurface: 'hybrid',
          });
          expect(await snap.appearanceCache?.read()).toMatchObject({
            paletteId: 'cobalt',
            mode: 'dark',
            desktopSurface: 'hybrid',
          });

          // 2. Foreground resume syncs updated server Appearance.
          currentServerTheme = {
            theme: 'evergreen',
            mode: 'light',
            surface: 'flat',
            etag: '"pref-v2"',
          };
          const evergreenApplied = waitForThemeApplied('evergreen');
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await evergreenApplied;
          expect(harness.uiShell.appliedThemes).toContainEqual({
            paletteId: 'evergreen',
            mode: 'light',
            desktopSurface: 'flat',
          });

          // 3. Delta / SSE preferences invalidation passes `syncChange` to live Appearance sync!
          currentServerTheme = {
            theme: 'graphite',
            mode: 'system',
            surface: 'inset',
            etag: '"pref-v3"',
          };
          nextSyncChanges = [
            {
              seq: 91,
              pillar: 'settings',
              resource_type: 'preferences',
              resource_id: 'me',
              op: 'upsert',
              etag: '"pref-v3"',
            },
          ];
          const graphiteApplied = waitForThemeApplied('graphite');
          snap.activeWorkspace!.syncEngine.triggerSyncNow();
          await graphiteApplied;

          expect(syncTriggers.some((c) => c?.seq === 91 && c.resource_type === 'preferences')).toBe(
            true,
          );
          expect(harness.uiShell.appliedThemes[harness.uiShell.appliedThemes.length - 1]).toEqual({
            paletteId: 'graphite',
            mode: 'system',
            desktopSurface: 'inset',
          });
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe('critic review regression coverage (#1650)', () => {
    it('Finding 1 (HIGH): defers share handoffs while uiShell === null so staged shares are never deleted before attachForeground delivers them', async () => {
      const deletedFiles = new Set<string>();
      const deleteListeners = new Set<() => void>();
      const baseHarness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });
      const baseTextFiles = baseHarness.ports.platform.textFileStore;
      const harness = {
        ...baseHarness,
        ports: {
          ...baseHarness.ports,
          platform: {
            ...baseHarness.ports.platform,
            textFileStore: {
              ...baseTextFiles,
              deleteFile: async (filePath: string) => {
                await baseTextFiles.deleteFile(filePath);
                deletedFiles.add(filePath);
                for (const listener of [...deleteListeners]) {
                  listener();
                }
              },
            },
          },
        },
      };

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const shareStore = createShareHandoffStore({
          handoffRootDir: resolveShareHandoffRootDir(harness.storageRoots),
          filesystem: harness.ports.platform.filesystem,
          textFiles: harness.ports.platform.textFileStore,
        });
        await shareStore.writeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'mail_share_headless_1',
          idempotencyKey: 'idem_mail_share_1',
          instanceUrl: 'https://outpost.example.test',
          userId: 'usr_srv_1',
          createdAt: '2026-01-15T12:00:00.000Z',
          kind: 'mail_compose',
          payload: {
            subject: 'Shared Link',
            body: 'https://example.org',
          },
        });

        // Boot to `ready` WITHOUT attaching a UiShellPort!
        const runtime = createTestWorkspaceRuntime(harness);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(30);

          // Capture MUST stay safely on disk while uiShell is null.
          expect(harness.uiShell.openComposers).toHaveLength(0);
          expect(await shareStore.listCaptureFiles()).toHaveLength(1);

          // Also verify foreground return while still detached does NOT delete the share.
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await flushMicrotasks(30);
          expect(harness.uiShell.openComposers).toHaveLength(0);
          expect(await shareStore.listCaptureFiles()).toHaveLength(1);

          // Now attach UiShellPort -> share delivers to openComposer and cleans up from disk!
          const detachShell = runtime.attachForeground(harness.uiShell);
          try {
            await waitForFileDeleted(deletedFiles, deleteListeners, (p) =>
              p.endsWith('mail_share_headless_1.json'),
            );
            expect(harness.uiShell.openComposers).toHaveLength(1);
            expect(harness.uiShell.openComposers[0]).toMatchObject({
              mode: 'new',
              source: 'share',
              subject: 'Shared Link',
              body: 'https://example.org',
            });
            expect(await shareStore.listCaptureFiles()).toHaveLength(0);
          } finally {
            detachShell();
          }
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('Finding 2 (MEDIUM): cancels scheduled LOCAL_REMINDER_ID_PREFIX notifications during terminal wipe even when signing out from storage_error with no live localReminders handle', async () => {
      const baseHarness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });
      const baseDriver = baseHarness.ports.platform.sqliteDriver;
      const harness = {
        ...baseHarness,
        ports: {
          ...baseHarness.ports,
          platform: {
            ...baseHarness.ports.platform,
            sqliteDriver: {
              ...baseDriver,
              async open() {
                throw new Error('SQLITE_CANTOPEN: forced storage_error');
              },
            },
          },
        },
      };

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        // Pre-seed scheduled calendar & task local reminders in the OS scheduler.
        const calReminderId = `${LOCAL_REMINDER_ID_PREFIX}calendar:evt_secret_1`;
        const taskReminderId = `${LOCAL_REMINDER_ID_PREFIX}task:tsk_secret_2`;
        await harness.notificationsAdapter.scheduleNotificationAsync({
          identifier: calReminderId,
          title: 'Private board meeting',
          body: 'Starts in 15m',
          triggerAtMs: harness.clock.now() + 15 * 60_000,
          delaySeconds: 900,
          channelId: 'outpost-local-reminders',
          data: { kind: 'local_reminder', targetKind: 'calendar_event', targetId: 'evt_secret_1' },
        });
        await harness.notificationsAdapter.scheduleNotificationAsync({
          identifier: taskReminderId,
          title: 'Confidential task',
          body: 'Due soon',
          triggerAtMs: harness.clock.now() + 30 * 60_000,
          delaySeconds: 1800,
          channelId: 'outpost-local-reminders',
          data: { kind: 'local_reminder', targetKind: 'task', targetId: 'tsk_secret_2' },
        });

        const runtime = createTestWorkspaceRuntime(harness);
        try {
          const errSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'storage_error');
          expect(errSnap.activeWorkspace).toBeNull();

          await runtime.signOut();
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out');

          expect(harness.notificationsAdapter.getCancelledIds()).toEqual(
            expect.arrayContaining([calReminderId, taskReminderId]),
          );
          expect(harness.notificationsAdapter.getScheduled()).toHaveLength(0);
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('Finding 3 (MEDIUM): blocks late in-flight live Appearance sync from resurrecting QueryClient, appearanceCache, or UI theme after sign-out wipe', async () => {
      const prefsGate = createDeferred<void>();
      const prefsEntered = createDeferred<void>();
      const syncCompleted = createDeferred<void>();

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
        transportOverrides: {
          createLiveAppearanceSync: ({ queryClient, getAppearanceCacheStore, onApply }) => ({
            async sync() {
              // Capture store reference BEFORE awaiting network (simulating real controller holding ref across await).
              const capturedStore = getAppearanceCacheStore();
              prefsEntered.resolve();
              await prefsGate.promise;

              const staleAppearance = {
                paletteId: 'cobalt' as const,
                mode: 'dark' as const,
                desktopSurface: 'hybrid' as const,
                etag: '"stale-etag"',
              };
              queryClient.setQueryData(ME_PREFERENCES_QUERY_KEY, {
                theme: 'cobalt',
                mode: 'dark',
                surface: 'hybrid',
                etag: '"stale-etag"',
              });
              await capturedStore?.write(staleAppearance);
              onApply(staleAppearance);
              syncCompleted.resolve();
            },
          }),
        },
      });

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await prefsEntered.promise;

          // Sign out while Appearance sync is in flight.
          await runtime.signOut();
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out');
          const themesBeforeResolve = harness.uiShell.appliedThemes.length;

          // Release the stale in-flight Appearance sync after wipe completed.
          prefsGate.resolve();
          await syncCompleted.promise;
          await flushMicrotasks(20);

          // All three side effects MUST be strictly blocked!
          expect(runtime.getQueryClient().getQueryData(ME_PREFERENCES_QUERY_KEY)).toBeUndefined();
          expect(await readySnap.appearanceCache?.read()).toBeNull();
          expect(harness.uiShell.appliedThemes).toHaveLength(themesBeforeResolve);
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('Finding 4 (MEDIUM): warms the visible App immediately when UiShellPort attaches after session reaches ready under Low Power Mode', async () => {
      const warmupRuns: { pillar: WarmupPillar; isActive: boolean; reason: string }[] = [];
      const driveWarmed = createDeferred<void>();

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        initialPowerState: {
          batteryLevel: 0.12,
          charging: false,
          lowPowerMode: true,
        },
        fetchImpl: createSignedInFetch(),
        transportOverrides: {
          createWarmupRunners: () => {
            const runners: Partial<Record<WarmupPillar, WarmupPillarRunner>> = {};
            for (const pillar of ALL_WARMUP_PILLARS) {
              runners[pillar] = async (runCtx) => {
                warmupRuns.push({
                  pillar,
                  isActive: runCtx.isActivePillar,
                  reason: runCtx.reason,
                });
                if (pillar === 'drive') {
                  driveWarmed.resolve();
                }
                return { ok: true };
              };
            }
            return runners;
          },
        },
      });
      harness.uiShell.setActiveApp('drive');

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        // Boot to `ready` BEFORE attachForeground under Low Power Mode -> all 6 Apps defer.
        const runtime = createTestWorkspaceRuntime(harness);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(25);
          expect(warmupRuns).toEqual([]);

          // Attaching UiShellPort with activeApp === 'drive' warms Drive immediately!
          const detachShell = runtime.attachForeground(harness.uiShell);
          try {
            await driveWarmed.promise;
            await flushMicrotasks(15);
            expect(warmupRuns).toEqual([{ pillar: 'drive', isActive: true, reason: 'tab_focus' }]);
          } finally {
            detachShell();
          }
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('Finding 5 (LOW): isolates throwing optional post-ready services so a healthy ready session never falls into storage_error and sibling services still attach', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
        transportOverrides: {
          registerBackgroundAvailableOffline: () => {
            throw new Error('Synthetic Available Offline registration failure');
          },
          createWarmupRunners: () => {
            throw new Error('Synthetic warmup runner factory failure');
          },
        },
      });

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_srv_1',
          userId: 'usr_srv_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
          isAdmin: false,
        });

        const runtime = createTestWorkspaceRuntime(harness);
        try {
          const snap = await waitForSnapshot(
            runtime,
            (s) => s.phase.kind === 'ready' && s.activeWorkspace?.pushManager !== null,
          );
          await flushMicrotasks(20);

          // Session stayed `ready` with zero startupStorageErrors, and sibling services still attached!
          expect(runtime.getSnapshot().phase.kind).toBe('ready');
          expect(runtime.getSnapshot().startupStorageErrors).toHaveLength(0);
          expect(snap.activeWorkspace?.waitingMailReminder).not.toBeNull();
          expect(snap.activeWorkspace?.pushManager).not.toBeNull();
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('Finding 6 (LOW): flushes cold-launch deep links on both general boot failure and startup wipe recovery failure', async () => {
      // 1. General boot failure (resolveStorageRoots throws).
      const linkingGeneral = createTestLinkingSource(
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.test&path=%2Ftasks',
      );
      const generalHarness = await createTestRuntimePorts({
        nativeOverrides: { linkingSource: linkingGeneral },
        platformOverrides: {
          resolveStorageRoots: () => {
            throw new Error('Synthetic storage roots failure');
          },
        },
      });
      try {
        const runtime = createTestWorkspaceRuntime(generalHarness);
        const detachShell = runtime.attachForeground(generalHarness.uiShell);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out');
          await flushMicrotasks(20);
          expect(generalHarness.uiShell.externalIntentToasts).toContainEqual({
            message: 'Sign in to Outpost to open this link.',
          });
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await generalHarness.cleanup();
      }

      // 2. Repeated startup wipe recovery failure (initial URL resolves during recovery before signed_out).
      const wipeInitialUrlGate = createDeferred<string | null>();
      const linkingWipeFail = createTestLinkingSource(null);
      const deferredWipeLinking = {
        ...linkingWipeFail,
        getInitialURL: () => wipeInitialUrlGate.promise,
      };
      const baseWipeHarness = await createTestRuntimePorts({
        nativeOverrides: { linkingSource: deferredWipeLinking },
      });
      const markerStore = createFileWipeInProgressMarkerStore(
        baseWipeHarness.storageRoots,
        baseWipeHarness.ports.platform.textFileStore,
      );
      await markerStore.write({ reason: 'user_sign_out' });

      const baseFs = baseWipeHarness.ports.platform.filesystem;
      const wipeFailHarness = {
        ...baseWipeHarness,
        ports: {
          ...baseWipeHarness.ports,
          platform: {
            ...baseWipeHarness.ports.platform,
            filesystem: {
              ...baseFs,
              remove: async () => {
                if (
                  !wipeInitialUrlGate.isSettled() &&
                  baseWipeHarness.screenPrivacy.history.length >= 2
                ) {
                  // Deliver cold-launch URL during the second wipe attempt's storage stage
                  // (after the second appLock.reset(), still in `booting`).
                  wipeInitialUrlGate.resolve(
                    'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.test&path=%2Fnotes',
                  );
                }
                throw new Error('EPERM: persistent wipe recovery failure');
              },
            },
          },
        },
      };
      try {
        const runtime = createTestWorkspaceRuntime(wipeFailHarness);
        const detachShell = runtime.attachForeground(wipeFailHarness.uiShell);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out');
          await flushMicrotasks(20);
          expect(wipeFailHarness.uiShell.externalIntentToasts).toContainEqual({
            message: 'Sign in to Outpost to open this link.',
          });
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await baseWipeHarness.cleanup();
      }
    });

    it('Finding 7 (LOW): detaches prior active-app subscription when re-attaching the same UiShellPort instance twice and protects the new binding from stale detach()', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      let activeSubscriptions = 0;
      let totalSubscriptions = 0;
      let totalUnsubscribes = 0;
      const trackedShell = {
        ...harness.uiShell,
        subscribeActiveApp(
          listener: (
            app: 'email' | 'calendar' | 'contacts' | 'tasks' | 'drive' | 'notes' | null,
          ) => void,
        ) {
          activeSubscriptions += 1;
          totalSubscriptions += 1;
          const unsub = harness.uiShell.subscribeActiveApp(listener);
          let removed = false;
          return () => {
            if (removed) {
              return;
            }
            removed = true;
            activeSubscriptions -= 1;
            totalUnsubscribes += 1;
            unsub();
          };
        },
      };

      try {
        const runtime = createTestWorkspaceRuntime(harness);
        try {
          const detachFirst = runtime.attachForeground(trackedShell);
          expect(activeSubscriptions).toBe(1);
          expect(harness.uiShell.getBoundTapRouter()).not.toBeNull();

          // Re-attaching the EXACT SAME shell object must clean up the first subscription!
          const detachSecond = runtime.attachForeground(trackedShell);
          expect(totalSubscriptions).toBe(2);
          expect(totalUnsubscribes).toBe(1);
          expect(activeSubscriptions).toBe(1);
          expect(harness.uiShell.getBoundTapRouter()).not.toBeNull();

          // Calling the stale first detach must NOT tear down the active second binding.
          detachFirst();
          expect(activeSubscriptions).toBe(1);
          expect(harness.uiShell.getBoundTapRouter()).not.toBeNull();

          // Calling the active second detach cleans up completely.
          detachSecond();
          expect(activeSubscriptions).toBe(0);
          expect(totalUnsubscribes).toBe(2);
          expect(harness.uiShell.getBoundTapRouter()).toBeNull();
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('reconciles Tasks via stores.reconcileSyncChanges once per batch (skipping duplicate Tasks branch in makePillarReconcileHandler) while legacy pillars still run reconcilePillarCacheChange even when active or in Low Power Mode (#1652, #1696)', async () => {
      const reconciled: { readonly pillar: string; readonly id: string; readonly op: string }[] =
        [];
      const reconcileStores: unknown[] = [];
      const storeReconcileBatches: string[][] = [];
      const quietRefreshes: string[] = [];
      const quietRefreshStores: unknown[] = [];
      let lowPowerMode = false;
      let deltaBatch = 0;

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch({
          onSyncChanges: () => {
            deltaBatch += 1;
            if (deltaBatch === 1) {
              return new Response(
                JSON.stringify({
                  latest_seq: 10,
                  has_more: false,
                  items: [
                    {
                      seq: 10,
                      pillar: 'calendar',
                      resource_type: 'event',
                      resource_id: 'evt_active_1',
                      op: 'delete',
                    },
                  ],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
              );
            }
            if (deltaBatch === 2) {
              return new Response(
                JSON.stringify({
                  latest_seq: 15,
                  has_more: false,
                  items: [
                    {
                      seq: 11,
                      pillar: 'calendar',
                      resource_type: 'event',
                      resource_id: 'evt_lpm_1',
                      op: 'delete',
                    },
                    {
                      seq: 12,
                      pillar: 'contacts',
                      resource_type: 'contact',
                      resource_id: 'cnt_lpm_1',
                      op: 'delete',
                    },
                    {
                      seq: 13,
                      pillar: 'tasks',
                      resource_type: 'task',
                      resource_id: 'tsk_lpm_1',
                      op: 'delete',
                    },
                    {
                      seq: 14,
                      pillar: 'drive',
                      resource_type: 'item',
                      resource_id: 'drv_lpm_1',
                      op: 'delete',
                    },
                    {
                      seq: 15,
                      pillar: 'drive',
                      resource_type: 'storage',
                      resource_id: 'quota',
                      op: 'upsert',
                    },
                  ],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
              );
            }
            return new Response(JSON.stringify({ latest_seq: 15, has_more: false, items: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
        }),
        platformOverrides: {
          readPowerState: async () => ({
            batteryLevel: lowPowerMode ? 0.1 : 0.9,
            charging: !lowPowerMode,
            lowPowerMode,
          }),
        },
        transportOverrides: {
          reconcilePillarCacheChange: async ({ pillar, change, stores }) => {
            reconcileStores.push(stores);
            reconciled.push({ pillar, id: change.resource_id, op: change.op });
          },
          runInactiveTabPillarRefresh: async ({ pillar, stores }) => {
            quietRefreshStores.push(stores);
            quietRefreshes.push(pillar);
          },
        },
      });

      try {
        // Calendar is the active App on screen during batch 1 -> quiet refresh MUST be skipped,
        // yet reconcilePillarCacheChange MUST still run for the deleted calendar event!
        harness.uiShell.setActiveApp('calendar');
        const runtime = createTestWorkspaceRuntime(harness, {
          createAppStores: (ctx) => {
            const real = createDefaultMobileAppStores(ctx);
            return {
              ...real,
              reconcileSyncChanges: async (changes, opts) => {
                storeReconcileBatches.push(
                  changes.map((c) => `${c.pillar}:${c.resource_id}:${c.op}`),
                );
                return real.reconcileSyncChanges(changes, opts);
              },
            };
          },
        });
        const detachShell = runtime.attachForeground(harness.uiShell);
        try {
          const snap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await flushMicrotasks(25);

          expect(storeReconcileBatches).toEqual([['calendar:evt_active_1:delete']]);
          expect(reconciled).toContainEqual({
            pillar: 'calendar',
            id: 'evt_active_1',
            op: 'delete',
          });
          expect(quietRefreshes).not.toContain('calendar');

          // Switch active App to email and enable Low Power Mode so quiet refresh is deferred
          // for all inactive Apps during batch 2 -> `stores.reconcileSyncChanges` runs ONCE for
          // the entire batch (owning Tasks reconciliation without invoking `reconcilePillarCacheChange`
          // for `tasks`), while legacy Calendar, Contacts, and Drive items still reconcile and
          // Drive `storage` is skipped.
          lowPowerMode = true;
          harness.uiShell.setActiveApp('email');
          snap.activeWorkspace!.syncEngine.triggerSyncNow();
          await flushMicrotasks(35);

          expect(storeReconcileBatches).toHaveLength(2);
          expect(storeReconcileBatches[1]).toContain('tasks:tsk_lpm_1:delete');
          expect(reconciled).toHaveLength(4);
          expect(reconcileStores).toHaveLength(4);
          for (const seenStores of reconcileStores) {
            expect(seenStores).toBe(snap.activeWorkspace!.stores);
          }
          expect(quietRefreshStores).toEqual([]);
          expect(reconciled).toEqual(
            expect.arrayContaining([
              { pillar: 'calendar', id: 'evt_active_1', op: 'delete' },
              { pillar: 'calendar', id: 'evt_lpm_1', op: 'delete' },
              { pillar: 'contacts', id: 'cnt_lpm_1', op: 'delete' },
              { pillar: 'drive', id: 'drv_lpm_1', op: 'delete' },
            ]),
          );
          expect(reconciled.some((entry) => entry.pillar === 'tasks')).toBe(false);
          expect(quietRefreshes).toEqual([]);
        } finally {
          detachShell();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });
  });
});
