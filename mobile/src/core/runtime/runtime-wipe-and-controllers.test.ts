import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type * as Updates from 'expo-updates';

import * as OutpostAppIcon from '../../../modules/outpost-app-icon/src';
import { createMemoryOutpostBuildProvenanceBridge } from '../../../modules/outpost-build-provenance/src';
import * as authWipe from '../../auth/wipe';
import {
  createFileWipeInProgressMarkerStore,
  createPreFirstPaintAppearanceStore,
  createSessionMetadataStore,
  createUserPhotoCacheStore,
} from '../../auth/wipe';
import { BACKGROUND_MAIL_SEND_TASK_NAME } from '../../queue/background-mail-send';
import { WAITING_MAIL_REMINDER_ID_PREFIX } from '../../queue/waiting-reminder';
import {
  createDeviceSettingsStore,
  DEVICE_SETTING_KEYS,
} from '../../storage/device-settings-store';
import { openMobileStorage } from '../../storage/storage';
import {
  getFocusedTabPillar,
  isTabFocused,
  resetTabFocusState,
  setTabFocused,
  subscribeTabFocusChange,
} from '../../sync/invalidation';
import type { DogfoodOtaUpdatesAdapter } from '../../updates/dogfood-ota-controller';
import {
  getBoundedAuthorizedImageCache,
  setBoundedAuthorizedImageCache,
} from '../authorized-image-cache';
import type { AuthCredentialRecord } from '../contracts';
import type { RuntimeSessionStartContext } from './create-runtime';
import { createMobileQueryClient, resolveNativeTransferStorageDirs } from './helpers';
import { registerRuntimeTerminalWipe } from './terminal-wipe';
import {
  createDeferred,
  createTestMobileAppStores,
  createTestRuntimePorts,
  createTestUiShellPort,
  createTestWorkspaceRuntime,
  flushMicrotasks,
  waitForSnapshot,
} from './test-harness';
import { createTerminalWipeCoordinator } from './wipe-coordinator';
import type { ActiveWorkspace, WorkspaceScope } from './types';

function makeAuthRecord(overrides: Partial<AuthCredentialRecord> = {}): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.test',
    clientId: 'outpost-mobile',
    familyId: 'oaf_wipe_1',
    refreshToken: 'ref_wipe_1',
    accessToken: 'acc_wipe_1',
    accessExpiresAt: new Date(Date.parse('2026-01-15T12:30:00.000Z')).toISOString(),
    pendingAttemptId: null,
    ...overrides,
  };
}

function createStubActiveWorkspace(
  scope: WorkspaceScope,
  overrides: Partial<ActiveWorkspace> = {},
): ActiveWorkspace {
  return {
    scope,
    storage: {} as ActiveWorkspace['storage'],
    automaticFileCache: {} as ActiveWorkspace['automaticFileCache'],
    driveTransferManager: {} as ActiveWorkspace['driveTransferManager'],
    mailStagingStore: {} as ActiveWorkspace['mailStagingStore'],
    wave2StagingStore: {} as ActiveWorkspace['wave2StagingStore'],
    notesStagingStore: {} as ActiveWorkspace['notesStagingStore'],
    driveStagingStore: {} as ActiveWorkspace['driveStagingStore'],
    syncEngine: {} as ActiveWorkspace['syncEngine'],
    queueEngine: {} as ActiveWorkspace['queueEngine'],
    stores: createTestMobileAppStores(),
    waitingMailReminder: null,
    pushManager: null,
    localReminders: null,
    ...overrides,
  };
}

function createSignedInFetch(
  options: {
    readonly capabilities?: readonly string[];
    readonly serverVersion?: string;
    readonly maxSimpleUploadBytes?: number;
    readonly tusChunkBytes?: number;
  } = {},
): typeof fetch {
  const capabilities = options.capabilities ?? ['drive_write_etag', 'mobile_push'];
  const serverVersion = options.serverVersion ?? '1.0.5';
  return jest.fn(async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/v1/meta')) {
      return new Response(
        JSON.stringify({
          server_version: serverVersion,
          mobile_protocol_revision: 1,
          min_mobile_protocol_revision: 1,
          warn_mobile_protocol_revision: 1,
          capabilities,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/api/v1/me/capabilities')) {
      return new Response(
        JSON.stringify({
          capabilities,
          limits: {
            max_simple_upload_bytes: options.maxSimpleUploadBytes ?? 25 * 1024 * 1024,
            tus_chunk_bytes: options.tusChunkBytes ?? 4 * 1024 * 1024,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/v1/me')) {
      return new Response(
        JSON.stringify({
          id: 'usr_wipe_1',
          email: 'maya@example.test',
          username: 'maya',
          display_name: 'Maya Lin',
          is_admin: true,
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

describe('MobileWorkspaceRuntime ordered terminal wipe & process controllers', () => {
  describe('ordered terminal wipe', () => {
    it('executes credentials -> storage -> cache -> cleanup in order, awaits session teardown & registerSessionTeardown before file deletion, and resets all runtime internals and UI singletons', async () => {
      const events: string[] = [];
      const baseHarness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      const baseFs = baseHarness.ports.platform.filesystem;
      const trackingFs = {
        ...baseFs,
        remove: async (targetPath: string) => {
          if (!events.includes('storage:remove')) {
            events.push('storage:remove');
          }
          return baseFs.remove(targetPath);
        },
      };

      const harness = {
        ...baseHarness,
        ports: {
          ...baseHarness.ports,
          platform: {
            ...baseHarness.ports.platform,
            filesystem: trackingFs,
          },
        },
      };

      const teardownStarted = createDeferred<void>();
      const teardownGate = createDeferred<void>();
      const clearCredsOrig = harness.authBridge.clearCredentials.bind(harness.authBridge);
      jest.spyOn(harness.authBridge, 'clearCredentials').mockImplementation(async () => {
        events.push('credentials:clearCredentials');
        await clearCredsOrig();
      });
      const wipePushKeyOrig = harness.pushBridge.wipeDevicePushKey.bind(harness.pushBridge);
      jest.spyOn(harness.pushBridge, 'wipeDevicePushKey').mockImplementation(async () => {
        events.push('credentials:wipeDevicePushKey');
        await wipePushKeyOrig();
      });
      const clearBadgeOrig = harness.pushBridge.clearAllNotificationsAndBadge.bind(
        harness.pushBridge,
      );
      jest
        .spyOn(harness.pushBridge, 'clearAllNotificationsAndBadge')
        .mockImplementation(async () => {
          events.push('cache:clearNotificationsAndBadge');
          await clearBadgeOrig();
        });
      const filesTeardownOrig = harness.filesProvider.teardown.bind(harness.filesProvider);
      jest.spyOn(harness.filesProvider, 'teardown').mockImplementation(async () => {
        events.push('credentials:teardownFilesProvider');
        await filesTeardownOrig();
      });
      const resetThemeOrig = harness.uiShell.resetTheme.bind(harness.uiShell);
      jest.spyOn(harness.uiShell, 'resetTheme').mockImplementation(() => {
        events.push('cleanup:resetTheme');
        resetThemeOrig();
      });
      const resetOnWipeOrig = harness.uiShell.resetOnWipe.bind(harness.uiShell);
      jest.spyOn(harness.uiShell, 'resetOnWipe').mockImplementation(() => {
        events.push('cleanup:resetOnWipe');
        resetOnWipeOrig();
      });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        const appearanceStore = createPreFirstPaintAppearanceStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        const photoCacheStore = createUserPhotoCacheStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
          email: 'maya@example.test',
          displayName: 'Maya Lin',
        });
        await appearanceStore.write({
          paletteId: 'nordic',
          mode: 'dark',
          desktopSurface: 'flat',
          syncWithAccount: true,
        });
        await photoCacheStore.write({
          etag: '"avatar-1"',
          dataUri: 'data:image/png;base64,AAAA',
        });
        await harness.authBridge.setSharedAppLock?.({ appLockEnabled: true });
        // Pre-seed authoritative durable.db App Lock setting matching the shared mirror.
        const preSeedStorage = await openMobileStorage({
          roots: harness.storageRoots,
          scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_wipe_1' },
          driver: harness.ports.platform.sqliteDriver,
          filesystem: baseFs,
        });
        await createDeviceSettingsStore({ durableStore: preSeedStorage.durable }).setBoolean(
          DEVICE_SETTING_KEYS.appLockEnabled,
          true,
        );
        await preSeedStorage.close();
        await harness.backgroundTaskAdapter.registerTaskAsync(BACKGROUND_MAIL_SEND_TASK_NAME, {
          minimumInterval: 15,
        });
        await harness.notificationsAdapter.scheduleNotificationAsync({
          identifier: `${WAITING_MAIL_REMINDER_ID_PREFIX}pc_1`,
          title: 'Outpost',
          body: 'Waiting',
          triggerAtMs: harness.clock.now() + 7_200_000,
          delaySeconds: 7200,
          channelId: 'outpost-waiting-mail-send',
          data: { kind: 'waiting_mail_send' },
        });
        setBoundedAuthorizedImageCache('https://outpost.example.test/api/v1/me/photo', {
          kind: 'raster',
          uri: 'data:image/png;base64,BBBB',
        });

        let capturedStartCtx: RuntimeSessionStartContext | null = null;
        let openAttempt = 0;
        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => {
              openAttempt += 1;
              if (openAttempt === 1) {
                throw new Error('transient first storage open failure');
              }
              capturedStartCtx = ctx;
              const storage = await openMobileStorage({
                roots: ctx.roots,
                scope: ctx.scope,
                driver: ctx.ports.platform.sqliteDriver,
                filesystem: ctx.ports.platform.filesystem,
              });
              ctx.registerSessionTeardown(async () => {
                events.push('credentials:sessionTeardownCallback:start');
                teardownStarted.resolve();
                await teardownGate.promise;
                events.push('credentials:sessionTeardownCallback:end');
              });
              return {
                workspace: createStubActiveWorkspace(ctx.scope, { storage }),
                dispose: async () => {
                  events.push('credentials:sessionDispose');
                  await storage.close();
                },
              };
            },
          },
        );

        const detach = runtime.attachForeground(harness.uiShell);
        try {
          // First attempt hits storage_error so startupStorageErrors is populated.
          const errSnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'storage_error');
          expect(errSnap.startupStorageErrors).toHaveLength(1);
          // Even under storage_error (before durable.db opens), App Lock is already primed!
          expect(errSnap.appLock?.getSnapshot()).toMatchObject({
            enabled: true,
            locked: true,
            shieldVisible: true,
            hydrated: false,
          });

          // Retry succeeds -> ready with real SQLite opened and profile/capabilities hydrated.
          runtime.retryStartupStorage();
          const readySnap = await waitForSnapshot(
            runtime,
            (s) =>
              s.phase.kind === 'ready' &&
              s.signedInSession?.userProfile?.displayName === 'Maya Lin' &&
              (capturedStartCtx?.getCapabilitiesLoaded() ?? false),
          );

          expect(capturedStartCtx!.getDriveLimits()).toEqual({
            maxSimpleUploadBytes: 25 * 1024 * 1024,
            tusChunkBytes: 4 * 1024 * 1024,
          });
          expect(capturedStartCtx!.getCapabilities()).toEqual(['drive_write_etag', 'mobile_push']);
          expect(readySnap.reachability.status).toBe('online');
          expect(readySnap.appLock?.getSnapshot()).toMatchObject({
            hydrated: true,
            enabled: true,
            locked: true,
          });
          await readySnap.signedInSession!.driveFolderSnapshotPublisher.recordLastUsedFolderId(
            { instanceUrl: 'https://outpost.example.test', userId: 'usr_wipe_1' },
            'fld_work',
          );
          expect((await harness.authBridge.getSharedDriveFolders?.())?.lastUsedFolderId).toBe(
            'fld_work',
          );
          runtime.getQueryClient().setQueryData(['drive', 'list'], [{ id: 'itm_1' }]);

          const durableDbPath = readySnap.activeWorkspace!.storage.layout.durableDbPath;
          expect(await baseFs.exists(durableDbPath)).toBe(true);

          // Trigger sign-out: wipe MUST block before file deletion until session teardown callback resolves.
          const signOutPromise = runtime.signOut();
          await teardownStarted.promise;
          await flushMicrotasks(20);
          expect(events).toContain('credentials:sessionTeardownCallback:start');
          expect(events).not.toContain('storage:remove');

          teardownGate.resolve();
          await signOutPromise;

          // Verify strict stage ordering:
          // session teardown callback -> session dispose -> clearCredentials / teardownFilesProvider / wipeDevicePushKey
          // -> storage:remove -> cache:clearNotificationsAndBadge -> cleanup:resetTheme -> cleanup:resetOnWipe.
          const idxTeardownEnd = events.indexOf('credentials:sessionTeardownCallback:end');
          const idxSessionDispose = events.indexOf('credentials:sessionDispose');
          const idxClearCreds = events.indexOf('credentials:clearCredentials');
          const idxFilesTeardown = events.indexOf('credentials:teardownFilesProvider');
          const idxPushKey = events.indexOf('credentials:wipeDevicePushKey');
          const idxStorageRemove = events.indexOf('storage:remove');
          const idxClearBadge = events.indexOf('cache:clearNotificationsAndBadge');
          const idxResetTheme = events.indexOf('cleanup:resetTheme');
          const idxResetOnWipe = events.indexOf('cleanup:resetOnWipe');

          expect(idxTeardownEnd).toBeGreaterThan(-1);
          expect(idxSessionDispose).toBeGreaterThan(idxTeardownEnd);
          expect(idxStorageRemove).toBeGreaterThan(idxSessionDispose);
          expect(idxStorageRemove).toBeGreaterThan(idxClearCreds);
          expect(idxStorageRemove).toBeGreaterThan(idxFilesTeardown);
          expect(idxStorageRemove).toBeGreaterThan(idxPushKey);
          expect(idxClearBadge).toBeGreaterThan(idxStorageRemove);
          expect(idxResetTheme).toBeGreaterThan(idxClearBadge);
          expect(idxResetOnWipe).toBeGreaterThan(idxResetTheme);

          // Storage, caches, background tasks, notifications, push key, and marker all cleaned.
          expect(await baseFs.exists(durableDbPath)).toBe(false);
          expect(await sessionMetaStore.read()).toBeNull();
          expect(await appearanceStore.read()).toBeNull();
          expect(await photoCacheStore.read()).toBeNull();
          expect(harness.backgroundTaskAdapter.getRegisteredTasks().size).toBe(0);
          expect(harness.notificationsAdapter.getScheduled()).toHaveLength(0);
          expect(runtime.getQueryClient().getQueryData(['drive', 'list'])).toBeUndefined();
          expect(runtime.getQueryClient().getQueryData(['me', 'capabilities'])).toBeUndefined();
          expect(
            getBoundedAuthorizedImageCache('https://outpost.example.test/api/v1/me/photo'),
          ).toBeUndefined();
          expect(
            await createFileWipeInProgressMarkerStore(
              harness.storageRoots,
              harness.ports.platform.textFileStore,
            ).read(),
          ).toBeNull();

          // All runtime internals reset cleanly.
          const postWipe = runtime.getSnapshot();
          expect(postWipe.phase).toEqual({ kind: 'signed_out', reason: 'user_sign_out' });
          expect(postWipe.signedInSession).toBeNull();
          expect(postWipe.activeWorkspace).toBeNull();
          expect(postWipe.startupStorageErrors).toEqual([]);
          expect(postWipe.retryingStartupStorage).toBe(false);
          expect(postWipe.reachability).toEqual({
            status: 'unknown',
            lastReachableAt: null,
            reason: null,
          });
          expect(capturedStartCtx!.getCapabilities()).toEqual([]);
          expect(capturedStartCtx!.getCapabilitiesLoaded()).toBe(false);
          expect(capturedStartCtx!.getDriveLimits()).toBeNull();
          expect(postWipe.appLock?.getSnapshot()).toMatchObject({
            hydrated: false,
            enabled: false,
            locked: false,
            shieldVisible: false,
          });
          expect(harness.screenPrivacy.isEnabled()).toBe(false);
          expect(await harness.authBridge.getSharedAppLock?.()).toEqual({ appLockEnabled: false });
          expect(await harness.authBridge.getSharedCapabilities?.()).toBeNull();
          expect(await harness.authBridge.getSharedDriveFolders?.()).toBeNull();
          expect(harness.uiShell.getWipeResetCount()).toBe(1);
          expect(harness.getDetachedUiResetCount()).toBe(0);
        } finally {
          teardownGate.resolve();
          detach();
          await runtime.dispose();
        }
      } finally {
        await baseHarness.cleanup();
      }
    });

    it('coalesces concurrent terminal wipe triggers (duplicate signOut and concurrent auth revocation) into one pass', async () => {
      const teardownStarted = createDeferred<void>();
      const teardownGate = createDeferred<void>();
      const revocationMarkerPersisted = createDeferred<void>();
      let teardownStarts = 0;
      let trackRevocationWrites = false;
      let revocationMarkerWrites = 0;
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      const originalWriteText = harness.ports.platform.textFileStore.writeText.bind(
        harness.ports.platform.textFileStore,
      );
      jest
        .spyOn(harness.ports.platform.textFileStore, 'writeText')
        .mockImplementation(async (filePath, content) => {
          await originalWriteText(filePath, content);
          if (trackRevocationWrites && filePath.includes('outpost-wipe-in-progress.json')) {
            revocationMarkerWrites += 1;
            // handleExternalRevocation writes the wipe marker once in onBeforeClearCredentials
            // and once in executeTerminalWipe right before calling wipeCoordinator.triggerWipe().
            if (revocationMarkerWrites >= 2) {
              revocationMarkerPersisted.resolve();
            }
          }
        });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => {
              ctx.registerSessionTeardown(async () => {
                teardownStarts += 1;
                teardownStarted.resolve();
                await teardownGate.promise;
              });
              return {
                workspace: createStubActiveWorkspace(ctx.scope),
                dispose: async () => undefined,
              };
            },
          },
        );
        const detach = runtime.attachForeground(harness.uiShell);
        const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');

        // Start duplicate signOut calls first and pause the active wipe inside teardown
        // before triggering concurrent auth revocation so both triggers deterministically
        // overlap inside TerminalWipeCoordinator regardless of disk/CPU scheduling.
        const p1 = runtime.signOut();
        const p2 = runtime.signOut();
        await teardownStarted.promise;

        trackRevocationWrites = true;
        const p3 = readySnap.authStore!.handleExternalRevocation('auth_revoked');
        await revocationMarkerPersisted.promise;
        // Let handleExternalRevocation enter wipeCoordinator.triggerWipe() on the next microtask.
        await Promise.resolve();
        await Promise.resolve();

        teardownGate.resolve();
        await Promise.all([p1, p2, p3]);

        expect(teardownStarts).toBe(1);
        expect(harness.uiShell.getWipeResetCount()).toBe(1);
        expect(harness.filesProvider.getTeardownCount()).toBe(1);

        detach();
        await runtime.dispose();
      } finally {
        await harness.cleanup();
      }
    });

    it('preserves the durable wipe marker when wipeDevicePushKey fails and clears it on next cold launch (M4)', async () => {
      let failPushKeyWipe = true;
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      const originalWipePushKey = harness.pushBridge.wipeDevicePushKey.bind(harness.pushBridge);
      jest.spyOn(harness.pushBridge, 'wipeDevicePushKey').mockImplementation(async () => {
        if (failPushKeyWipe) {
          throw new Error('keychain push key delete failed');
        }
        return originalWipePushKey();
      });

      try {
        const markerStore = createFileWipeInProgressMarkerStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime1 = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );
        await waitForSnapshot(runtime1, (s) => s.phase.kind === 'ready');

        await expect(runtime1.signOut()).rejects.toThrow(
          /keychain push key delete failed|Multiple errors/,
        );
        expect((await markerStore.read())?.reason).toBe('user_sign_out');
        await runtime1.dispose();

        // Next cold launch finishes wipe recovery and clears the retained marker.
        failPushKeyWipe = false;
        const runtime2 = createTestWorkspaceRuntime(harness);
        const recoveredSnap = await waitForSnapshot(runtime2, (s) => s.splashReleased);
        expect(recoveredSnap.phase).toEqual({ kind: 'signed_out', reason: 'initial' });
        expect(await markerStore.read()).toBeNull();
        await runtime2.dispose();
      } finally {
        await harness.cleanup();
      }
    });

    it('retains the durable wipe marker on critical wipe failure and finishes recovery on next cold launch', async () => {
      let failRemove = true;
      const baseHarness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });
      const baseFs = baseHarness.ports.platform.filesystem;
      const flakyFs = {
        ...baseFs,
        remove: async (targetPath: string) => {
          if (failRemove) {
            throw new Error('critical EIO during wipe');
          }
          return baseFs.remove(targetPath);
        },
      };
      const harness = {
        ...baseHarness,
        ports: {
          ...baseHarness.ports,
          platform: {
            ...baseHarness.ports.platform,
            filesystem: flakyFs,
          },
        },
      };

      try {
        const markerStore = createFileWipeInProgressMarkerStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime1 = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => {
              const storage = await openMobileStorage({
                roots: ctx.roots,
                scope: ctx.scope,
                driver: ctx.ports.platform.sqliteDriver,
                filesystem: baseFs,
              });
              return {
                workspace: createStubActiveWorkspace(ctx.scope, { storage }),
                dispose: async () => {
                  await storage.close();
                },
              };
            },
          },
        );

        const readySnap = await waitForSnapshot(runtime1, (s) => s.phase.kind === 'ready');
        const dbPath = readySnap.activeWorkspace!.storage.layout.durableDbPath;
        expect(await baseFs.exists(dbPath)).toBe(true);

        // Critical storage failure during signOut retains the durable wipe marker on disk.
        await expect(runtime1.signOut()).rejects.toThrow(
          /critical EIO during wipe|Multiple errors/,
        );
        const retainedMarker = await markerStore.read();
        expect(retainedMarker).not.toBeNull();
        expect(retainedMarker?.reason).toBe('user_sign_out');
        expect(await baseFs.exists(dbPath)).toBe(true);
        await runtime1.dispose();

        // Next cold launch with healthy filesystem resumes wipe from the marker and clears it.
        failRemove = false;
        const runtime2 = createTestWorkspaceRuntime(harness);
        const recoveredSnap = await waitForSnapshot(runtime2, (s) => s.splashReleased);
        expect(recoveredSnap.phase).toEqual({ kind: 'signed_out', reason: 'initial' });
        expect(await markerStore.read()).toBeNull();
        expect(await baseFs.exists(dbPath)).toBe(false);
        await runtime2.dispose();
      } finally {
        await baseHarness.cleanup();
      }
    });

    it('runs detached terminal wipe safely via runDetachedUiReset when no UiShellPort is attached and drops stale pending theme', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      try {
        const appearanceStore = createPreFirstPaintAppearanceStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await appearanceStore.write({
          paletteId: 'evergreen',
          mode: 'dark',
          desktopSurface: 'hybrid',
          syncWithAccount: true,
        });
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });
        setBoundedAuthorizedImageCache('https://outpost.example.test/api/v1/img', {
          kind: 'raster',
          uri: 'data:image/png;base64,CCCC',
        });

        // Deliberately NEVER call attachForeground before signOut (detached runtime).
        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );
        await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');

        await runtime.signOut();

        expect(harness.getDetachedUiResetCount()).toBe(1);
        expect(harness.uiShell.getWipeResetCount()).toBe(0);
        expect(
          getBoundedAuthorizedImageCache('https://outpost.example.test/api/v1/img'),
        ).toBeUndefined();
        expect(await appearanceStore.read()).toBeNull();

        // Attaching a UiShellPort after detached wipe must NOT replay the wiped pre-first-paint theme.
        const detach = runtime.attachForeground(harness.uiShell);
        expect(harness.uiShell.appliedThemes).toEqual([]);
        detach();
        await runtime.dispose();
      } finally {
        await harness.cleanup();
      }
    });

    it.each(['ios', 'android'] as const)(
      'cleans all %s native transfer staging directories on terminal wipe',
      async (targetPlatform) => {
        const harness = await createTestRuntimePorts({
          platform: targetPlatform,
          authBridgeOptions: {
            initialRecord: makeAuthRecord(),
            initialInstallMarker: true,
          },
          fetchImpl: createSignedInFetch(),
        });

        try {
          const sessionMetaStore = createSessionMetadataStore(
            harness.storageRoots,
            harness.ports.platform.textFileStore,
          );
          await sessionMetaStore.write({
            instanceUrl: 'https://outpost.example.test',
            familyId: 'oaf_wipe_1',
            userId: 'usr_wipe_1',
          });

          const stagingDirs = resolveNativeTransferStorageDirs(
            harness.storageRoots,
            targetPlatform,
          );
          expect(stagingDirs.length).toBeGreaterThanOrEqual(4);
          for (const dir of stagingDirs) {
            await mkdir(dir, { recursive: true });
            await writeFile(path.join(dir, 'secret-payload.bin'), 'private-bytes', 'utf8');
          }

          const runtime = createTestWorkspaceRuntime(
            harness,
            {},
            {
              sessionStarter: async (ctx) => ({
                workspace: createStubActiveWorkspace(ctx.scope),
                dispose: async () => undefined,
              }),
            },
          );
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');

          await runtime.signOut();

          for (const dir of stagingDirs) {
            expect(await harness.ports.platform.filesystem.exists(dir)).toBe(false);
          }

          await runtime.dispose();
        } finally {
          await harness.cleanup();
        }
      },
    );

    it('awaits an already in-flight session teardown before deleting storage files on wipe', async () => {
      const events: string[] = [];
      const inFlightTeardownStarted = createDeferred<void>();
      const inFlightTeardownGate = createDeferred<void>();

      const baseHarness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });
      const baseFs = baseHarness.ports.platform.filesystem;
      const trackingFs = {
        ...baseFs,
        remove: async (targetPath: string) => {
          if (!events.includes('storage:remove')) {
            events.push('storage:remove');
          }
          return baseFs.remove(targetPath);
        },
      };
      const harness = {
        ...baseHarness,
        ports: {
          ...baseHarness.ports,
          platform: {
            ...baseHarness.ports.platform,
            filesystem: trackingFs,
          },
        },
      };

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => {
                events.push('inFlightDispose:start');
                inFlightTeardownStarted.resolve();
                await inFlightTeardownGate.promise;
                events.push('inFlightDispose:end');
              },
            }),
          },
        );
        try {
          const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');

          // Transition to app_too_old starts an async session teardown in flight.
          readySnap.authStore!.markAppTooOld({ minMobileProtocolRevision: 2 });
          await inFlightTeardownStarted.promise;
          expect(events).toEqual(['inFlightDispose:start']);

          // Trigger terminal wipe while that earlier teardown is still in flight.
          const wipePromise = runtime.signOut();
          await flushMicrotasks(20);
          expect(events).not.toContain('storage:remove');

          inFlightTeardownGate.resolve();
          await wipePromise;

          expect(events.indexOf('inFlightDispose:end')).toBeGreaterThan(-1);
          expect(events.indexOf('storage:remove')).toBeGreaterThan(
            events.indexOf('inFlightDispose:end'),
          );
        } finally {
          inFlightTeardownGate.resolve();
          await runtime.dispose();
        }
      } finally {
        await baseHarness.cleanup();
      }
    });
  });

  describe('App Lock cold-launch priming & appStateSource lifecycle', () => {
    it('primes App Lock from getSharedAppLock() before durable.db opens, reconciles timeoutSeconds from durable.db, and enforces background grace via appStateSource + FakeSyncClock', async () => {
      const storageOpenGate = createDeferred<void>();
      const starterEntered = createDeferred<void>();
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });
        await harness.authBridge.setSharedAppLock?.({ appLockEnabled: true });

        // Pre-seed durable.db with appLockEnabled=true and a 60-second grace timeout.
        const seedStorage = await openMobileStorage({
          roots: harness.storageRoots,
          scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_wipe_1' },
          driver: harness.ports.platform.sqliteDriver,
          filesystem: harness.ports.platform.filesystem,
        });
        const seedSettings = createDeviceSettingsStore({ durableStore: seedStorage.durable });
        await seedSettings.setBoolean(DEVICE_SETTING_KEYS.appLockEnabled, true);
        await seedSettings.setNumber(DEVICE_SETTING_KEYS.appLockTimeoutSeconds, 60);
        await seedStorage.close();

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => {
              starterEntered.resolve();
              // Pause strictly BEFORE opening durable.db so we prove priming happened first.
              await storageOpenGate.promise;
              const storage = await openMobileStorage({
                roots: ctx.roots,
                scope: ctx.scope,
                driver: ctx.ports.platform.sqliteDriver,
                filesystem: ctx.ports.platform.filesystem,
              });
              return {
                workspace: createStubActiveWorkspace(ctx.scope, { storage }),
                dispose: async () => {
                  await storage.close();
                },
              };
            },
          },
        );

        try {
          await starterEntered.promise;
          const primedSnap = runtime.getSnapshot().appLock!.getSnapshot();
          expect(primedSnap).toMatchObject({
            hydrated: false,
            enabled: true,
            locked: true,
            shieldVisible: true,
          });
          expect(runtime.getSnapshot().appLock!.isLocked()).toBe(true);
          expect(harness.screenPrivacy.isEnabled()).toBe(true);

          // Now allow durable.db to open and hydrate authoritative timeoutSeconds = 60.
          storageOpenGate.resolve();
          const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          const appLock = readySnap.appLock!;
          expect(appLock.getSnapshot()).toMatchObject({
            hydrated: true,
            enabled: true,
            timeoutSeconds: 60,
            locked: true,
            shieldVisible: true,
          });

          // Unlock via injected localAuthenticator.
          expect(await appLock.unlock()).toBe(true);
          expect(appLock.getSnapshot()).toMatchObject({ locked: false, shieldVisible: false });

          // Transient inactive raises privacy shield without locking; returning active clears it.
          harness.appStateSource.setState('inactive');
          expect(appLock.getSnapshot()).toMatchObject({ locked: false, shieldVisible: true });
          harness.appStateSource.setState('active');
          expect(appLock.getSnapshot()).toMatchObject({ locked: false, shieldVisible: false });

          // Background for 30s (< 60s grace) -> remains unlocked on active return.
          harness.appStateSource.setState('background');
          expect(appLock.getSnapshot()).toMatchObject({ locked: false, shieldVisible: true });
          await harness.clock.advanceBy(30_000);
          harness.appStateSource.setState('active');
          expect(appLock.getSnapshot()).toMatchObject({ locked: false, shieldVisible: false });

          // Background for 60s (>= 60s grace) -> locks on active return.
          harness.appStateSource.setState('background');
          await harness.clock.advanceBy(60_000);
          harness.appStateSource.setState('active');
          expect(appLock.getSnapshot()).toMatchObject({ locked: true, shieldVisible: true });
        } finally {
          storageOpenGate.resolve();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('primes App Lock from getSharedAppLock() when recovering from locked_credentials via retryCredentialUnlock()', async () => {
      const storageOpenGate = createDeferred<void>();
      const starterEntered = createDeferred<void>();
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
          initialTemporarilyUnavailableError: { message: 'Locked before first unlock' },
        },
        fetchImpl: createSignedInFetch(),
      });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });
        await harness.authBridge.setSharedAppLock?.({ appLockEnabled: true });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => {
              starterEntered.resolve();
              await storageOpenGate.promise;
              return {
                workspace: createStubActiveWorkspace(ctx.scope),
                dispose: async () => undefined,
              };
            },
          },
        );

        try {
          const lockedSnap = await waitForSnapshot(
            runtime,
            (s) => s.phase.kind === 'locked_credentials',
          );
          expect(lockedSnap.appLock!.getSnapshot().enabled).toBe(false);

          harness.authBridge.clearTemporarilyUnavailable();
          await runtime.retryCredentialUnlock();
          await starterEntered.promise;

          expect(runtime.getSnapshot().appLock!.getSnapshot()).toMatchObject({
            enabled: true,
            locked: true,
            shieldVisible: true,
          });
          expect(harness.screenPrivacy.isEnabled()).toBe(true);
        } finally {
          storageOpenGate.resolve();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe('process-scoped dogfoodOta controller', () => {
    it('runs launch check, debounces foreground-resume checks via FakeSyncClock, downloads updates, survives Fast Refresh detach/reattach, and disposes cleanly on dispose()', async () => {
      const manifest = {
        id: '55555555-6666-4777-8888-999999999999',
        extra: {
          expoClient: {
            extra: {
              outpostBuild: { gitSha: 'ddddddd4444444ddddddd4444444ddddddd44444' },
            },
          },
        },
      } as unknown as Updates.Manifest;

      const updates: DogfoodOtaUpdatesAdapter & {
        readonly checkForUpdateAsync: jest.Mock;
        readonly fetchUpdateAsync: jest.Mock;
        readonly reloadAsync: jest.Mock;
      } = {
        isEnabled: true,
        updateId: null,
        runtimeVersion: 'fp-12345678',
        isEmbeddedLaunch: true,
        isEmergencyLaunch: false,
        emergencyLaunchReason: null,
        manifest: {},
        checkForUpdateAsync: jest
          .fn()
          .mockResolvedValueOnce({
            isAvailable: false,
            manifest: undefined,
            isRollBackToEmbedded: false,
            reason: 'noUpdateAvailableOnServer',
          })
          .mockResolvedValueOnce({
            isAvailable: true,
            manifest,
            isRollBackToEmbedded: false,
            reason: undefined,
          }),
        fetchUpdateAsync: jest.fn(async (): Promise<Updates.UpdateFetchResult> => ({
          isNew: true,
          manifest,
          isRollBackToEmbedded: false,
        })),
        reloadAsync: jest.fn(async () => undefined),
      };

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: null,
          initialInstallMarker: true,
        },
        dogfoodOta: {
          isDev: false,
          compileTimeEnabled: true,
          updates,
          buildProvenance: createMemoryOutpostBuildProvenanceBridge({
            nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
            buildChannel: 'dogfood',
          }),
          resumeCooldownMs: 60_000,
        },
      });

      try {
        const runtime = createTestWorkspaceRuntime(harness);
        const detach1 = runtime.attachForeground(harness.uiShell);
        try {
          const snap = await waitForSnapshot(runtime, (s) => s.splashReleased);
          const ota = snap.dogfoodOta;
          expect(ota).not.toBeNull();
          await flushMicrotasks(10);

          expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);
          expect(ota!.getSnapshot()).toMatchObject({
            enabled: true,
            status: 'idle',
            pendingUpdateId: null,
          });

          // Foreground resume within 60s cooldown is throttled (no second network check).
          await harness.clock.advanceBy(30_000);
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await flushMicrotasks(10);
          expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

          // Fast Refresh detach + reattach preserves the live dogfoodOta instance and subscription.
          detach1();
          const detach2 = runtime.attachForeground(harness.uiShell);
          expect(runtime.getSnapshot().dogfoodOta).toBe(ota);

          // Advancing FakeSyncClock past cooldown triggers resume check + silent download.
          await harness.clock.advanceBy(30_000);
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await flushMicrotasks(20);

          expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
          expect(updates.fetchUpdateAsync).toHaveBeenCalledTimes(1);
          expect(ota!.getSnapshot()).toMatchObject({
            enabled: true,
            status: 'ready',
            pendingUpdateId: '55555555-6666-4777-8888-999999999999',
            pendingGitSha: 'ddddddd4444444ddddddd4444444ddddddd44444',
          });

          detach2();
          await runtime.dispose();

          // After dispose(), dogfoodOta ignores foreground transitions and manual checks.
          await harness.clock.advanceBy(120_000);
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await flushMicrotasks(10);
          expect(updates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
          expect(await ota!.checkForUpdate()).toEqual({ kind: 'disposed' });
        } finally {
          detach1();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it.each([
      {
        label: '__DEV__ builds',
        dogfoodOta: {
          isDev: true,
          compileTimeEnabled: true,
          buildProvenance: createMemoryOutpostBuildProvenanceBridge({
            nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
            buildChannel: 'dogfood',
          }),
        },
      },
      {
        label: 'compile-time disabled builds',
        dogfoodOta: {
          isDev: false,
          compileTimeEnabled: false,
          buildProvenance: createMemoryOutpostBuildProvenanceBridge({
            nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
            buildChannel: 'dogfood',
          }),
        },
      },
      {
        label: 'public release builds',
        dogfoodOta: {
          isDev: false,
          compileTimeEnabled: true,
          buildProvenance: createMemoryOutpostBuildProvenanceBridge({
            nativeGitSha: 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111',
            buildChannel: 'release',
          }),
        },
      },
    ])('stays strictly inert in $label with zero update checks', async ({ dogfoodOta }) => {
      const updates: DogfoodOtaUpdatesAdapter & {
        readonly checkForUpdateAsync: jest.Mock;
        readonly fetchUpdateAsync: jest.Mock;
        readonly reloadAsync: jest.Mock;
      } = {
        isEnabled: true,
        updateId: null,
        runtimeVersion: 'fp-12345678',
        isEmbeddedLaunch: true,
        isEmergencyLaunch: false,
        emergencyLaunchReason: null,
        manifest: {},
        checkForUpdateAsync: jest.fn(),
        fetchUpdateAsync: jest.fn(),
        reloadAsync: jest.fn(),
      };

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: null,
          initialInstallMarker: true,
        },
        dogfoodOta: {
          ...dogfoodOta,
          updates,
        },
      });

      try {
        const runtime = createTestWorkspaceRuntime(harness);
        try {
          const snap = await waitForSnapshot(runtime, (s) => s.splashReleased);
          expect(snap.dogfoodOta).not.toBeNull();
          expect(snap.dogfoodOta!.getSnapshot().enabled).toBe(false);

          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          await flushMicrotasks(10);

          expect(await snap.dogfoodOta!.checkForUpdate()).toEqual({ kind: 'disabled' });
          expect(updates.checkForUpdateAsync).not.toHaveBeenCalled();
          expect(updates.fetchUpdateAsync).not.toHaveBeenCalled();
          expect(updates.reloadAsync).not.toHaveBeenCalled();
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe('process-scoped filesProvider controller & drive_write_etag mirroring', () => {
    it('reconciles persisted driveInFilesApp=true from durable.db, mirrors drive_write_etag capabilities, filters/coalesces Drive sync changes, and tears down on sign-out', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        filesProviderOptions: { platform: 'ios', supported: true },
        fetchImpl: createSignedInFetch({
          capabilities: ['drive_write_etag', 'scratchpad_append'],
          serverVersion: '1.0.5',
        }),
      });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        // Pre-seed durable.db with "Drive in Files app" enabled.
        const seedStorage = await openMobileStorage({
          roots: harness.storageRoots,
          scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_wipe_1' },
          driver: harness.ports.platform.sqliteDriver,
          filesystem: harness.ports.platform.filesystem,
        });
        await createDeviceSettingsStore({ durableStore: seedStorage.durable }).setBoolean(
          DEVICE_SETTING_KEYS.driveInFilesApp,
          true,
        );
        await seedStorage.close();

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => {
              const storage = await openMobileStorage({
                roots: ctx.roots,
                scope: ctx.scope,
                driver: ctx.ports.platform.sqliteDriver,
                filesystem: ctx.ports.platform.filesystem,
              });
              return {
                workspace: createStubActiveWorkspace(ctx.scope, { storage }),
                dispose: async () => {
                  await storage.close();
                },
              };
            },
          },
        );

        try {
          const readySnap = await waitForSnapshot(
            runtime,
            (s) =>
              s.phase.kind === 'ready' &&
              s.authState.status === 'signed_in' &&
              s.authState.capabilities.includes('drive_write_etag'),
          );

          const fp = readySnap.filesProvider;
          expect(fp).not.toBeNull();
          expect(fp!.isEnabled()).toBe(true);
          expect(fp!.getSnapshot()).toMatchObject({
            platform: 'ios',
            supported: true,
            hydrated: true,
            enabled: true,
            updating: false,
            lastError: null,
          });
          expect(harness.filesProvider.isEnabled()).toBe(true);
          expect(harness.filesProvider.enableHistory).toEqual([true]);

          // drive_write_etag capability mirrored to shared metadata for native extensions.
          const sharedCaps = await harness.authBridge.getSharedCapabilities?.();
          expect(sharedCaps?.capabilities).toContain('drive_write_etag');
          expect(sharedCaps?.serverVersion).toBe('1.0.5');

          // Non-Drive & Scratchpad changes are ignored without signaling native Files.
          expect(
            await fp!.notifyDriveChanges([
              {
                seq: 1,
                pillar: 'email',
                resource_type: 'message',
                resource_id: 'msg_1',
                op: 'upsert',
              },
              {
                seq: 2,
                pillar: 'notes',
                resource_type: 'scratchpad',
                resource_id: 'sp_1',
                op: 'upsert',
              },
            ]),
          ).toBe(false);
          expect(harness.filesProvider.driveChangeBatches).toHaveLength(0);

          // Synchronous burst of Drive + Markdown Note changes coalesces into one native signal.
          const [ok1, ok2] = await Promise.all([
            fp!.notifyDriveChanges([
              {
                seq: 3,
                pillar: 'drive',
                resource_type: 'file',
                resource_id: 'itm_1',
                parent_id: 'fld_a',
                op: 'upsert',
              },
            ]),
            fp!.notifyDriveChanges([
              {
                seq: 4,
                pillar: 'notes',
                resource_type: 'note',
                resource_id: 'note_1',
                parent_id: 'fld_notes',
                op: 'upsert',
              },
            ]),
          ]);
          expect(ok1).toBe(true);
          expect(ok2).toBe(true);
          expect(harness.filesProvider.driveChangeBatches).toHaveLength(1);
          expect(harness.filesProvider.driveChangeBatches[0]).toHaveLength(2);

          // Sign-out tears down Files provider state, native port, and shared capabilities.
          await runtime.signOut();
          expect(fp!.isEnabled()).toBe(false);
          expect(fp!.getSnapshot()).toMatchObject({
            hydrated: false,
            enabled: false,
            lastError: null,
          });
          expect(harness.filesProvider.isEnabled()).toBe(false);
          expect(harness.filesProvider.getTeardownCount()).toBe(1);
          expect(await harness.authBridge.getSharedCapabilities?.()).toBeNull();
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('keeps native Files disabled by default, overwrites stale drive_write_etag for older servers, and rolls back native enable on DB persistence failure', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        filesProviderOptions: { platform: 'android', supported: true },
        fetchImpl: createSignedInFetch({
          capabilities: ['mobile_push'],
          serverVersion: '1.0.4',
        }),
      });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });
        // Seed stale drive_write_etag from a prior session to prove older server overwrites it.
        await harness.authBridge.setSharedCapabilities?.({
          instanceUrl: 'https://outpost.example.test',
          capabilities: ['drive_write_etag'],
          serverVersion: '1.0.5',
          updatedAt: '2026-01-10T00:00:00.000Z',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => {
              const storage = await openMobileStorage({
                roots: ctx.roots,
                scope: ctx.scope,
                driver: ctx.ports.platform.sqliteDriver,
                filesystem: ctx.ports.platform.filesystem,
              });
              return {
                workspace: createStubActiveWorkspace(ctx.scope, { storage }),
                dispose: async () => {
                  await storage.close();
                },
              };
            },
          },
        );

        try {
          const readySnap = await waitForSnapshot(
            runtime,
            (s) =>
              s.phase.kind === 'ready' &&
              s.authState.status === 'signed_in' &&
              s.authState.capabilities.includes('mobile_push') &&
              !s.authState.capabilities.includes('drive_write_etag'),
          );

          const fp = readySnap.filesProvider!;
          expect(fp.isEnabled()).toBe(false);
          expect(fp.getSnapshot()).toMatchObject({
            platform: 'android',
            supported: true,
            hydrated: true,
            enabled: false,
          });
          expect(harness.filesProvider.isEnabled()).toBe(false);
          expect(
            await fp.notifyDriveChanges([
              {
                seq: 10,
                pillar: 'drive',
                resource_type: 'file',
                resource_id: 'itm_disabled',
                op: 'upsert',
              },
            ]),
          ).toBe(false);
          expect(harness.filesProvider.driveChangeBatches).toHaveLength(0);

          const sharedCaps = await harness.authBridge.getSharedCapabilities?.();
          expect(sharedCaps?.capabilities).toEqual(['mobile_push']);
          expect(sharedCaps?.serverVersion).toBe('1.0.4');

          // Failing DB persistence rolls back the native Files enable toggle.
          const failingSettings = {
            getBoolean: async () => false,
            setBoolean: async () => {
              throw new Error('SQLITE_FULL');
            },
            getNumber: async () => 0,
            setNumber: async () => undefined,
          };
          const toggleResult = await fp.setEnabled(true, failingSettings);
          expect(toggleResult).toEqual({ ok: false, error: 'SQLITE_FULL' });
          expect(fp.isEnabled()).toBe(false);
          expect(harness.filesProvider.isEnabled()).toBe(false);
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe('access-token cache clearing (#1311), appearanceCache & no unintended app-icon sync, and Fast Refresh vs dispose()', () => {
    it('clears authStore.clearAccessTokenCache() synchronously before notifying subscribers on every foreground/background transition and picks up rotated/revoked tokens immediately (#1311)', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord({ accessToken: 'at_initial_fg' }),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );

        try {
          const readySnap = await waitForSnapshot(
            runtime,
            (s) => s.phase.kind === 'ready' && s.signedInSession?.userProfile?.id === 'usr_wipe_1',
          );
          const store = readySnap.authStore!;

          // 1. Verify strict synchronous ordering: clearAccessTokenCache() runs BEFORE subscribers.
          const order: string[] = [];
          const origClear = store.clearAccessTokenCache.bind(store);
          const clearSpy = jest.spyOn(store, 'clearAccessTokenCache').mockImplementation(() => {
            order.push('clearAccessTokenCache');
            origClear();
          });
          const unsub = runtime.subscribe(() => {
            order.push(`subscriber:${runtime.getSnapshot().foregroundState}`);
          });

          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          unsub();
          clearSpy.mockRestore();

          expect(order).toEqual([
            'clearAccessTokenCache',
            'subscriber:background',
            'clearAccessTokenCache',
            'subscriber:foreground',
          ]);

          // 2. Verify real cache behavior: foreground reads hit cache once, then extension
          // rotation in background is observed immediately upon foreground return.
          store.clearAccessTokenCache();
          const readSpy = jest.spyOn(harness.authBridge, 'readCredentials');
          expect(await store.getAccessToken()).toBe('at_initial_fg');
          expect(await store.getAccessToken()).toBe('at_initial_fg');
          expect(readSpy).toHaveBeenCalledTimes(1);

          harness.foregroundLifecycle.setState('background');
          await harness.authBridge.saveCredentials(
            makeAuthRecord({ accessToken: 'at_rotated_by_extension' }),
          );
          harness.foregroundLifecycle.setState('foreground');

          expect(await store.getAccessToken()).toBe('at_rotated_by_extension');
          expect(readSpy).toHaveBeenCalledTimes(2);

          // 3. Extension revocation in background is observed immediately upon foreground return.
          harness.foregroundLifecycle.setState('background');
          await harness.authBridge.clearCredentials();
          harness.foregroundLifecycle.setState('foreground');

          expect(await store.getAccessToken()).toBeNull();
          expect(runtime.getSnapshot().phase).toEqual({
            kind: 'signed_out',
            reason: 'auth_revoked',
          });
          readSpy.mockRestore();
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('hydrates appearanceCache without triggering unintended app-icon sync across boot, foreground transitions, Fast Refresh, and terminal wipe', async () => {
      const syncIconSpy = jest.spyOn(OutpostAppIcon, 'syncAppIconForTheme').mockResolvedValue(true);

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      try {
        const appearanceStore = createPreFirstPaintAppearanceStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await appearanceStore.write({
          paletteId: 'evergreen',
          mode: 'dark',
          desktopSurface: 'flat',
          syncWithAccount: true,
        });
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );
        const detach1 = runtime.attachForeground(harness.uiShell);
        try {
          const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          expect(readySnap.appearanceCache).not.toBeNull();
          expect(harness.uiShell.appliedThemes).toContainEqual({
            paletteId: 'evergreen',
            mode: 'dark',
            desktopSurface: 'flat',
            syncWithAccount: true,
          });
          expect(syncIconSpy).not.toHaveBeenCalled();

          // Background/foreground transitions and Fast Refresh detach/reattach never sync app icon.
          harness.foregroundLifecycle.setState('background');
          harness.foregroundLifecycle.setState('foreground');
          detach1();
          const detach2 = runtime.attachForeground(harness.uiShell);
          expect(syncIconSpy).not.toHaveBeenCalled();

          // Sign-out resets theme and clears appearanceCache without syncing app icon.
          await runtime.signOut();
          expect(harness.uiShell.getThemeResetCount()).toBe(1);
          expect(await appearanceStore.read()).toBeNull();
          expect(syncIconSpy).not.toHaveBeenCalled();

          detach2();
        } finally {
          detach1();
          await runtime.dispose();
        }
      } finally {
        syncIconSpy.mockRestore();
        await harness.cleanup();
      }
    });

    it('re-applies persisted appearanceCache theme when a fresh UiShellPort attaches after boot (Fast Refresh / Activity recreation) and drops stale reads on wipe (#1654 Finding 1)', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      try {
        const appearanceStore = createPreFirstPaintAppearanceStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await appearanceStore.write({
          paletteId: 'tokyo-night',
          mode: 'dark',
          desktopSurface: 'hybrid',
          syncWithAccount: false,
        });
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );
        const detach1 = runtime.attachForeground(harness.uiShell);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          expect(harness.uiShell.appliedThemes).toContainEqual({
            paletteId: 'tokyo-night',
            mode: 'dark',
            desktopSurface: 'hybrid',
            syncWithAccount: false,
          });

          // Simulate Fast Refresh / Android Activity recreation: unmount old shell, mount fresh shell.
          detach1();
          const themeReapplied = createDeferred<void>();
          const baseRemountedShell = createTestUiShellPort();
          const remountedShell = {
            ...baseRemountedShell,
            applyTheme(appearance: Parameters<typeof baseRemountedShell.applyTheme>[0]) {
              baseRemountedShell.applyTheme(appearance);
              themeReapplied.resolve();
            },
          };
          const detach2 = runtime.attachForeground(remountedShell);
          await themeReapplied.promise;

          expect(remountedShell.appliedThemes).toEqual([
            {
              paletteId: 'tokyo-night',
              mode: 'dark',
              desktopSurface: 'hybrid',
              syncWithAccount: false,
            },
          ]);

          // Guard against wipe racing with re-attach appearance read: a stalled read started
          // before signOut() must NOT re-apply the wiped theme once it resolves.
          const readGate = createDeferred<void>();
          const originalReadText = harness.ports.platform.textFileStore.readText.bind(
            harness.ports.platform.textFileStore,
          );
          let holdAppearanceRead = true;
          const readSpy = jest
            .spyOn(harness.ports.platform.textFileStore, 'readText')
            .mockImplementation(async (filePath) => {
              const value = await originalReadText(filePath);
              if (holdAppearanceRead && filePath.includes('outpost-appearance-cache.json')) {
                holdAppearanceRead = false;
                await readGate.promise;
              }
              return value;
            });

          detach2();
          const postWipeShell = createTestUiShellPort();
          const detach3 = runtime.attachForeground(postWipeShell);
          await runtime.signOut();
          readGate.resolve();
          await flushMicrotasks();

          expect(postWipeShell.appliedThemes).toEqual([]);
          expect(postWipeShell.getThemeResetCount()).toBe(1);

          readSpy.mockRestore();
          detach3();
        } finally {
          detach1();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('preserves the active App in the shared tab-focus registry across Fast Refresh detach/re-attach (#1654 Finding 3)', async () => {
      resetTabFocusState();
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      const makeRegistryBackedShell = () => {
        const base = createTestUiShellPort();
        const mapPillar = (p: string | null) =>
          p === 'mail'
            ? ('email' as const)
            : p === 'calendar' ||
                p === 'contacts' ||
                p === 'tasks' ||
                p === 'drive' ||
                p === 'notes'
              ? p
              : null;
        return {
          ...base,
          getActiveApp: () => mapPillar(getFocusedTabPillar()),
          subscribeActiveApp: (listener: (app: ReturnType<typeof mapPillar>) => void) => {
            let last = mapPillar(getFocusedTabPillar());
            return subscribeTabFocusChange(() => {
              const next = mapPillar(getFocusedTabPillar());
              if (next === last) return;
              last = next;
              listener(next);
            });
          },
        };
      };

      try {
        await createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        ).write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );
        const shell1 = makeRegistryBackedShell();
        const detach1 = runtime.attachForeground(shell1);
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          setTabFocused('drive', true);
          expect(isTabFocused('drive')).toBe(true);
          expect(shell1.getActiveApp()).toBe('drive');

          // Detach must NOT clear the shared focus registry entry written by mounted screens.
          detach1();
          expect(isTabFocused('drive')).toBe(true);
          expect(getFocusedTabPillar()).toBe('drive');

          // Re-attaching a fresh shell immediately sees the preserved active App.
          const shell2 = makeRegistryBackedShell();
          const detach2 = runtime.attachForeground(shell2);
          expect(shell2.getActiveApp()).toBe('drive');
          expect(isTabFocused('drive')).toBe(true);
          detach2();
        } finally {
          detach1();
          await runtime.dispose();
          resetTabFocusState();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('preserves live runtime, controllers, active session, and foreground QueryClient across Fast Refresh detach/attachForeground and tears everything down cleanly on dispose()', async () => {
      let sessionDisposeCount = 0;
      let teardownCallbackCount = 0;

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => {
              ctx.registerSessionTeardown(async () => {
                teardownCallbackCount += 1;
              });
              return {
                workspace: createStubActiveWorkspace(ctx.scope),
                dispose: async () => {
                  sessionDisposeCount += 1;
                },
              };
            },
          },
        );

        try {
          const shell1 = harness.uiShell;
          const shell2 = createTestUiShellPort('drive');
          const detach1 = runtime.attachForeground(shell1);
          const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');

          const qc = runtime.getQueryClient();
          qc.setQueryData(['mail', 'threads'], [{ id: 'thr_1' }]);
          const { appLock, dogfoodOta, appearanceCache, filesProvider } = readySnap;

          // Detach shell1 (Fast Refresh unmount): runtime, controllers, session, and QueryClient stay intact.
          detach1();
          expect(sessionDisposeCount).toBe(0);
          expect(teardownCallbackCount).toBe(0);
          expect(runtime.getSnapshot().phase.kind).toBe('ready');
          expect(runtime.getQueryClient()).toBe(qc);
          expect(qc.getQueryData(['mail', 'threads'])).toEqual([{ id: 'thr_1' }]);
          expect(runtime.getSnapshot().appLock).toBe(appLock);
          expect(runtime.getSnapshot().dogfoodOta).toBe(dogfoodOta);
          expect(runtime.getSnapshot().appearanceCache).toBe(appearanceCache);
          expect(runtime.getSnapshot().filesProvider).toBe(filesProvider);

          // Reattach shell2 (Fast Refresh remount); stale detach1() must not detach shell2.
          const detach2 = runtime.attachForeground(shell2);
          detach1();
          expect(qc.getQueryData(['mail', 'threads'])).toEqual([{ id: 'thr_1' }]);

          // Confirm shell2 is actively attached by checking that listeners remain active before dispose.
          expect(harness.foregroundLifecycle.getListenerCount()).toBeGreaterThan(0);
          expect(harness.appStateSource.getListenerCount()).toBeGreaterThan(0);
          expect(harness.network.getListenerCount()).toBeGreaterThan(0);

          // Full dispose() tears down session, QueryClient, dogfoodOta, and every OS listener cleanly.
          detach2();
          await runtime.dispose();

          expect(teardownCallbackCount).toBe(1);
          expect(sessionDisposeCount).toBe(1);
          expect(qc.getQueryData(['mail', 'threads'])).toBeUndefined();
          expect(harness.foregroundLifecycle.getListenerCount()).toBe(0);
          expect(harness.appStateSource.getListenerCount()).toBe(0);
          expect(harness.network.getListenerCount()).toBe(0);
          expect(await dogfoodOta!.checkForUpdate()).toEqual({ kind: 'disposed' });
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe('critic review regression tests (Findings A–F)', () => {
    it.each(['signOut', 'dispose'] as const)(
      'Finding A: %s does not deadlock when replacement session B is waiting on session A teardown',
      async (action) => {
        const events: string[] = [];
        const sessionADisposeStarted = createDeferred<void>();
        const sessionADisposeGate = createDeferred<void>();

        const baseHarness = await createTestRuntimePorts({
          authBridgeOptions: {
            initialRecord: makeAuthRecord({ familyId: 'oaf_a' }),
            initialInstallMarker: true,
          },
          fetchImpl: createSignedInFetch(),
        });
        const baseFs = baseHarness.ports.platform.filesystem;
        const trackingFs = {
          ...baseFs,
          remove: async (targetPath: string) => {
            if (!events.includes('storage:remove')) {
              events.push('storage:remove');
            }
            return baseFs.remove(targetPath);
          },
        };
        const harness = {
          ...baseHarness,
          ports: {
            ...baseHarness.ports,
            platform: {
              ...baseHarness.ports.platform,
              filesystem: trackingFs,
            },
          },
        };

        try {
          const sessionMetaStore = createSessionMetadataStore(
            harness.storageRoots,
            harness.ports.platform.textFileStore,
          );
          await sessionMetaStore.write({
            instanceUrl: 'https://outpost.example.test',
            familyId: 'oaf_a',
            userId: 'usr_wipe_1',
          });

          let startCount = 0;
          const runtime = createTestWorkspaceRuntime(
            harness,
            {},
            {
              sessionStarter: async (ctx) => {
                startCount += 1;
                const runIndex = startCount;
                const storage = await openMobileStorage({
                  roots: ctx.roots,
                  scope: ctx.scope,
                  driver: ctx.ports.platform.sqliteDriver,
                  filesystem: baseFs,
                });
                return {
                  workspace: createStubActiveWorkspace(ctx.scope, { storage }),
                  dispose: async () => {
                    events.push(`session${runIndex}:dispose:start`);
                    if (runIndex === 1) {
                      sessionADisposeStarted.resolve();
                      await sessionADisposeGate.promise;
                    }
                    await storage.close();
                    events.push(`session${runIndex}:dispose:end`);
                  },
                };
              },
            },
          );

          try {
            const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
            const durableDbPath = readySnap.activeWorkspace!.storage.layout.durableDbPath;
            expect(await baseFs.exists(durableDbPath)).toBe(true);

            // Step 1: Transition to app_too_old so session A starts tearing down in flight.
            readySnap.authStore!.markAppTooOld({ minMobileProtocolRevision: 2 });
            await sessionADisposeStarted.promise;

            // Step 2: Re-enter signed_in with replacement session B while session A is still tearing down.
            // Session B enters runStart and awaits session A's in-flight teardown.
            await readySnap.authStore!.setSignedInCredentials(
              makeAuthRecord({ familyId: 'oaf_b' }),
              { userId: 'usr_wipe_1' },
            );
            await flushMicrotasks(10);

            // Step 3: Trigger signOut() or dispose() while replacement session B is waiting on A.
            const actionPromise = action === 'signOut' ? runtime.signOut() : runtime.dispose();
            if (action === 'signOut') {
              // Synchronize deterministically on reconcilePostBootAuthState entering signed_out
              // (which aborts replacement session B and adds B's teardown to inFlightSessionTeardowns)
              // while session A's teardown is still blocked on sessionADisposeGate.
              await waitForSnapshot(runtime, (s) => s.phase.kind === 'signed_out');
            }
            await flushMicrotasks(10);
            expect(events).not.toContain('storage:remove');

            // Releasing session A's teardown must allow B to abort without self-deadlocking.
            sessionADisposeGate.resolve();
            await actionPromise;

            expect(startCount).toBe(1);
            expect(events).toContain('session1:dispose:end');
            if (action === 'signOut') {
              expect(events.indexOf('storage:remove')).toBeGreaterThan(
                events.indexOf('session1:dispose:end'),
              );
              expect(await baseFs.exists(durableDbPath)).toBe(false);
              expect(runtime.getSnapshot().phase).toEqual({
                kind: 'signed_out',
                reason: 'user_sign_out',
              });
            }
          } finally {
            sessionADisposeGate.resolve();
            await runtime.dispose();
          }
        } finally {
          await baseHarness.cleanup();
        }
      },
    );

    it('Finding B: cancels native transfers strictly before file deletion on both normal wipe and cold-launch startup wipe recovery', async () => {
      const events: string[] = [];
      const baseHarness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
        transportOverrides: {
          cancelNativeTransfers: async () => {
            events.push('credentials:cancelNativeTransfers');
          },
        },
      });
      const baseFs = baseHarness.ports.platform.filesystem;
      const trackingFs = {
        ...baseFs,
        remove: async (targetPath: string) => {
          events.push('storage:remove');
          return baseFs.remove(targetPath);
        },
      };
      const harness = {
        ...baseHarness,
        ports: {
          ...baseHarness.ports,
          platform: {
            ...baseHarness.ports.platform,
            filesystem: trackingFs,
          },
        },
      };

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        // 1. Normal sign-out wipe cancels native transfers strictly before deleting storage.
        const runtime1 = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );
        try {
          await waitForSnapshot(runtime1, (s) => s.phase.kind === 'ready');
          await runtime1.signOut();

          const idxCancel = events.indexOf('credentials:cancelNativeTransfers');
          const idxRemove = events.indexOf('storage:remove');
          expect(idxCancel).toBeGreaterThan(-1);
          expect(idxRemove).toBeGreaterThan(idxCancel);
        } finally {
          await runtime1.dispose();
        }

        // 2. Cold-launch startup wipe recovery also cancels native transfers before deleting storage.
        events.length = 0;
        const markerStore = createFileWipeInProgressMarkerStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await markerStore.write({ reason: 'auth_revoked' });

        const runtime2 = createTestWorkspaceRuntime(harness);
        try {
          await waitForSnapshot(runtime2, (s) => s.splashReleased);

          const idxCancel = events.indexOf('credentials:cancelNativeTransfers');
          const idxRemove = events.indexOf('storage:remove');
          expect(idxCancel).toBeGreaterThan(-1);
          expect(idxRemove).toBeGreaterThan(idxCancel);
          expect(await markerStore.read()).toBeNull();
        } finally {
          await runtime2.dispose();
        }
      } finally {
        await baseHarness.cleanup();
      }
    });

    it('Finding C: waits for in-flight filesProvider.setEnabled(true) before calling port.teardown() on signOut so Files access never remains enabled', async () => {
      const enableStarted = createDeferred<void>();
      const enableGate = createDeferred<void>();
      const events: string[] = [];
      let nativeEnabled = false;

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
        nativeOverrides: {
          filesProvider: {
            platform: 'ios',
            supported: true,
            async setEnabled(nextEnabled) {
              events.push(`setEnabled:${nextEnabled}:start`);
              if (nextEnabled) {
                enableStarted.resolve();
                await enableGate.promise;
              }
              nativeEnabled = nextEnabled;
              events.push(`setEnabled:${nextEnabled}:end`);
            },
            async notifyDriveChanges() {
              return nativeEnabled;
            },
            async teardown() {
              events.push('teardown');
              nativeEnabled = false;
            },
          },
        },
      });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );
        try {
          const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          const fp = readySnap.filesProvider!;

          // Start toggling Files provider on, then trigger signOut while native enable is in flight.
          const togglePromise = fp.setEnabled(true, null);
          await enableStarted.promise;
          expect(fp.getSnapshot().updating).toBe(true);

          const teardownEntered = createDeferred<void>();
          const unsubFp = fp.subscribe(() => {
            if (!fp.getSnapshot().updating) {
              teardownEntered.resolve();
            }
          });

          const signOutPromise = runtime.signOut();
          await teardownEntered.promise;
          unsubFp();
          await flushMicrotasks(10);
          // port.teardown() must NOT have fired before the in-flight setEnabled(true) settles.
          expect(events).not.toContain('teardown');

          enableGate.resolve();
          const [toggleResult] = await Promise.all([togglePromise, signOutPromise]);

          expect(toggleResult.ok).toBe(false);
          expect(events.indexOf('teardown')).toBeGreaterThan(events.indexOf('setEnabled:true:end'));
          expect(nativeEnabled).toBe(false);
          expect(fp.isEnabled()).toBe(false);
          expect(harness.clock.pendingTimerCount()).toBe(0);
        } finally {
          enableGate.resolve();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('Finding C (bounded timeout): a stuck native Files setEnabled(true) does not hang signOut once FakeSyncClock advances past settle timeout', async () => {
      const enableStarted = createDeferred<void>();
      let teardownCalls = 0;

      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
        nativeOverrides: {
          filesProvider: {
            platform: 'ios',
            supported: true,
            async setEnabled() {
              enableStarted.resolve();
              // Permanently hung native promise that never settles.
              return new Promise<void>(() => undefined);
            },
            async notifyDriveChanges() {
              return false;
            },
            async teardown() {
              teardownCalls += 1;
            },
          },
        },
      });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );
        try {
          const readySnap = await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          const fp = readySnap.filesProvider!;

          void fp.setEnabled(true, null);
          await enableStarted.promise;
          expect(fp.getSnapshot().updating).toBe(true);

          const teardownEntered = createDeferred<void>();
          const unsubFp = fp.subscribe(() => {
            if (!fp.getSnapshot().updating) {
              teardownEntered.resolve();
            }
          });

          const signOutPromise = runtime.signOut();
          await teardownEntered.promise;
          unsubFp();
          await flushMicrotasks(10);
          expect(teardownCalls).toBe(0);
          expect(harness.clock.pendingTimerCount()).toBeGreaterThan(0);

          // Advancing FakeSyncClock past the bounded settle timeout completes teardown cleanly.
          await harness.clock.advanceBy(2_000);
          await signOutPromise;

          expect(teardownCalls).toBe(1);
          expect(fp.isEnabled()).toBe(false);
          expect(runtime.getSnapshot().phase).toEqual({
            kind: 'signed_out',
            reason: 'user_sign_out',
          });
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('Finding D: preserves explicit full refresh (undefined) when batched with a targeted Drive change in either order', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        filesProviderOptions: { platform: 'android', supported: true },
        fetchImpl: createSignedInFetch(),
      });

      try {
        const runtime = createTestWorkspaceRuntime(harness);
        try {
          await waitForSnapshot(runtime, (s) => s.splashReleased);
          const fp = runtime.getSnapshot().filesProvider!;
          expect((await fp.setEnabled(true, null)).ok).toBe(true);

          const targetedChange = {
            seq: 1,
            pillar: 'drive',
            resource_type: 'file',
            resource_id: 'itm_1',
            parent_id: 'fld_sub',
            op: 'upsert' as const,
          };

          // Targeted change followed by explicit full refresh in the same tick -> flushes undefined.
          await Promise.all([fp.notifyDriveChanges([targetedChange]), fp.notifyDriveChanges()]);
          expect(harness.filesProvider.driveChangeBatches).toEqual([undefined]);

          // Explicit full refresh followed by targeted change in the same tick -> flushes undefined.
          await Promise.all([fp.notifyDriveChanges(), fp.notifyDriveChanges([targetedChange])]);
          expect(harness.filesProvider.driveChangeBatches).toEqual([undefined, undefined]);
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('Finding E: awaits a registerSessionTeardown callback registered while draining before session dispose and storage deletion', async () => {
      const events: string[] = [];
      const lateCallbackStarted = createDeferred<void>();
      const lateCallbackGate = createDeferred<void>();

      const baseHarness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });
      const baseFs = baseHarness.ports.platform.filesystem;
      const trackingFs = {
        ...baseFs,
        remove: async (targetPath: string) => {
          if (!events.includes('storage:remove')) {
            events.push('storage:remove');
          }
          return baseFs.remove(targetPath);
        },
      };
      const harness = {
        ...baseHarness,
        ports: {
          ...baseHarness.ports,
          platform: {
            ...baseHarness.ports.platform,
            filesystem: trackingFs,
          },
        },
      };

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => {
              ctx.registerSessionTeardown(async () => {
                events.push('teardown1:start');
                // Register a second teardown callback dynamically while draining is active.
                ctx.registerSessionTeardown(async () => {
                  events.push('teardown2:start');
                  lateCallbackStarted.resolve();
                  await lateCallbackGate.promise;
                  events.push('teardown2:end');
                });
                events.push('teardown1:end');
              });
              return {
                workspace: createStubActiveWorkspace(ctx.scope),
                dispose: async () => {
                  events.push('session:dispose');
                },
              };
            },
          },
        );

        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');

          const signOutPromise = runtime.signOut();
          await lateCallbackStarted.promise;
          await flushMicrotasks(20);
          expect(events).not.toContain('session:dispose');
          expect(events).not.toContain('storage:remove');

          lateCallbackGate.resolve();
          await signOutPromise;

          expect(events.indexOf('teardown2:end')).toBeGreaterThan(events.indexOf('teardown1:end'));
          expect(events.indexOf('session:dispose')).toBeGreaterThan(
            events.indexOf('teardown2:end'),
          );
          expect(events.indexOf('storage:remove')).toBeGreaterThan(
            events.indexOf('session:dispose'),
          );
        } finally {
          lateCallbackGate.resolve();
          await runtime.dispose();
        }
      } finally {
        await baseHarness.cleanup();
      }
    });

    it('Finding F: still emits post-wipe signed_out snapshot to subscribers when UiShellPort.resetOnWipe() throws', async () => {
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      try {
        const sessionMetaStore = createSessionMetadataStore(
          harness.storageRoots,
          harness.ports.platform.textFileStore,
        );
        await sessionMetaStore.write({
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_wipe_1',
          userId: 'usr_wipe_1',
        });

        jest.spyOn(harness.uiShell, 'resetOnWipe').mockImplementation(() => {
          throw new Error('UI singleton reset boom');
        });

        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );
        const detach = runtime.attachForeground(harness.uiShell);
        const observedPhases: string[] = [];
        const observedReachability: string[] = [];
        const unsub = runtime.subscribe(() => {
          const snap = runtime.getSnapshot();
          observedPhases.push(snap.phase.kind);
          observedReachability.push(snap.reachability.status);
        });

        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          observedPhases.length = 0;
          observedReachability.length = 0;

          await expect(runtime.signOut()).rejects.toThrow('UI singleton reset boom');

          // Subscribers MUST have received the final post-wipe signed_out snapshot with reset internals.
          expect(observedPhases[observedPhases.length - 1]).toBe('signed_out');
          expect(observedReachability[observedReachability.length - 1]).toBe('unknown');
          expect(runtime.getSnapshot()).toMatchObject({
            phase: { kind: 'signed_out', reason: 'user_sign_out' },
            signedInSession: null,
            activeWorkspace: null,
            startupStorageErrors: [],
            reachability: { status: 'unknown', lastReachableAt: null, reason: null },
          });
        } finally {
          unsub();
          detach();
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('invokes OsNativePort clearNativeDurableIntake and clearNativeShareHandoff during the storage wipe stage', async () => {
      const events: string[] = [];
      const harness = await createTestRuntimePorts({
        authBridgeOptions: {
          initialRecord: makeAuthRecord(),
          initialInstallMarker: true,
        },
        fetchImpl: createSignedInFetch(),
      });

      const origClearCreds = harness.authBridge.clearCredentials.bind(harness.authBridge);
      jest.spyOn(harness.authBridge, 'clearCredentials').mockImplementation(async () => {
        events.push('credentials:clearCredentials');
        await origClearCreds();
      });
      const origClearIntake = harness.ports.native.clearNativeDurableIntake!;
      jest
        .spyOn(harness.ports.native, 'clearNativeDurableIntake' as never)
        .mockImplementation((async () => {
          events.push('storage:clearNativeDurableIntake');
          await origClearIntake();
        }) as never);
      const origClearHandoff = harness.ports.native.clearNativeShareHandoff!;
      jest
        .spyOn(harness.ports.native, 'clearNativeShareHandoff' as never)
        .mockImplementation((async () => {
          events.push('storage:clearNativeShareHandoff');
          await origClearHandoff();
        }) as never);
      const origClearBadge = harness.pushBridge.clearAllNotificationsAndBadge.bind(
        harness.pushBridge,
      );
      jest
        .spyOn(harness.pushBridge, 'clearAllNotificationsAndBadge')
        .mockImplementation(async () => {
          events.push('cache:clearNotificationsAndBadge');
          await origClearBadge();
        });

      try {
        const runtime = createTestWorkspaceRuntime(
          harness,
          {},
          {
            sessionStarter: async (ctx) => ({
              workspace: createStubActiveWorkspace(ctx.scope),
              dispose: async () => undefined,
            }),
          },
        );
        try {
          await waitForSnapshot(runtime, (s) => s.phase.kind === 'ready');
          await runtime.signOut();

          expect(harness.getClearNativeDurableIntakeCount()).toBe(1);
          expect(harness.getClearNativeShareHandoffCount()).toBe(1);

          const idxCreds = events.indexOf('credentials:clearCredentials');
          const idxIntake = events.indexOf('storage:clearNativeDurableIntake');
          const idxHandoff = events.indexOf('storage:clearNativeShareHandoff');
          const idxCache = events.indexOf('cache:clearNotificationsAndBadge');

          expect(idxCreds).toBeGreaterThan(-1);
          expect(idxIntake).toBeGreaterThan(idxCreds);
          expect(idxHandoff).toBeGreaterThan(idxCreds);
          expect(idxCache).toBeGreaterThan(idxIntake);
          expect(idxCache).toBeGreaterThan(idxHandoff);
        } finally {
          await runtime.dispose();
        }
      } finally {
        await harness.cleanup();
      }
    });

    it('does not replace omitted clearDurableIntake / clearShareHandoff hooks with no-ops in registerRuntimeTerminalWipe', async () => {
      const harness = await createTestRuntimePorts();
      const spy = jest.spyOn(authWipe, 'registerDeviceWipeParticipants');
      try {
        const wipeCoordinator = createTerminalWipeCoordinator();
        const queryClient = createMobileQueryClient();
        const unregister = registerRuntimeTerminalWipe({
          wipeCoordinator,
          roots: harness.storageRoots,
          platform: harness.ports.platform.platform,
          filesystem: harness.ports.platform.filesystem,
          queryClient,
          backgroundTaskAdapter: harness.backgroundTaskAdapter,
          notificationsAdapter: harness.notificationsAdapter,
          getAuthStore: () => null,
          stopSessionAndTimers: async () => undefined,
          resetProcessControllers: async () => undefined,
          teardownFilesProvider: async () => undefined,
          wipeDevicePushKey: async () => undefined,
          clearNotificationsAndBadge: async () => undefined,
          appearanceCacheStore: createPreFirstPaintAppearanceStore(
            harness.storageRoots,
            harness.ports.platform.textFileStore,
          ),
          sessionMetadataStore: createSessionMetadataStore(
            harness.storageRoots,
            harness.ports.platform.textFileStore,
          ),
          userPhotoCacheStore: createUserPhotoCacheStore(
            harness.storageRoots,
            harness.ports.platform.textFileStore,
          ),
          onResetTheme: () => undefined,
          resetRuntimeInternals: () => undefined,
          getUiShell: () => null,
          onAfterWipeEmit: () => undefined,
        });
        try {
          expect(spy).toHaveBeenCalledTimes(1);
          const passedOptions = spy.mock.calls[0]![0];
          expect('clearDurableIntake' in passedOptions).toBe(false);
          expect('clearShareHandoff' in passedOptions).toBe(false);
        } finally {
          unregister();
          queryClient.clear();
        }
      } finally {
        spy.mockRestore();
        await harness.cleanup();
      }
    });
  });
});
