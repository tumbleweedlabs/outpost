import type { OutpostApiClient } from '@outpost/api-client';
import * as Application from 'expo-application';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

import * as OutpostAuthStoreModule from '../../modules/outpost-auth-store/src';
import { createMemoryOutpostPushBridge } from '../../modules/outpost-push/src';
import { getOAuthIdentityConfig } from '../auth/oauth';
import { createPushManager } from '../notifications/push-manager';
import {
  BACKGROUND_TASK_STATUS,
  type BackgroundMailSendTaskAdapter,
  type BackgroundTaskExecutionBody,
} from '../queue/background-mail-send';
import { isDevDiagnosticsEnabled } from '../screens/dev-diagnostics/dev-diagnostics';
import type { MeCapabilities } from '../settings/me-capabilities';
import * as ExpoStorageModule from '../storage/expo-sqlite-adapter';
import type { OutpostRuntimeIdentity } from './contracts';
import { createMobileWorkspaceRuntime } from './runtime/create-runtime';
import { createLiveWorkspaceRuntimePorts } from './runtime-live/live-adapters';
import { defineLiveBackgroundTask } from './runtime-live/live-runtime';
import {
  getRuntimeAppId,
  getRuntimeIdentityVariant,
  getRuntimeIosAppGroup,
  resolveRuntimeIdentity,
} from './runtime-identity';

jest.mock('expo-constants', () => {
  const actual = jest.requireActual('expo-constants');
  const mockConstants = {
    ...actual.default,
    expoConfig: null as Record<string, unknown> | null,
  };
  return {
    __esModule: true,
    ...actual,
    default: mockConstants,
  };
});

jest.mock('../storage/expo-sqlite-adapter', () => {
  const actual = jest.requireActual('../storage/expo-sqlite-adapter');
  return {
    __esModule: true,
    ...actual,
    getDefaultExpoStorageRoots: jest.fn(actual.getDefaultExpoStorageRoots),
    createExpoStorageFilesystem: jest.fn(() => ({
      exists: async () => false,
      ensureDir: async () => undefined,
      remove: async () => undefined,
      listDir: async () => [],
      getSizeBytes: async () => 0,
    })),
    createExpoTextFileStore: jest.fn(() => ({
      readText: async () => null,
      writeText: async () => undefined,
      deleteFile: async () => undefined,
    })),
    createExpoBinaryFileStore: jest.fn(() => ({
      readBytes: async () => null,
      writeBytes: async () => undefined,
      deleteFile: async () => undefined,
    })),
  };
});

jest.mock('../../modules/outpost-auth-store/src', () => {
  const actual = jest.requireActual('../../modules/outpost-auth-store/src');
  return {
    __esModule: true,
    ...actual,
    isNativeOutpostAuthStoreAvailable: jest.fn(actual.isNativeOutpostAuthStoreAvailable),
    createNativeAuthStoreBridge: jest.fn(actual.createNativeAuthStoreBridge),
  };
});

const PROD_EMBEDDED_IDENTITY: OutpostRuntimeIdentity = {
  variant: 'production',
  displayName: 'Outpost',
  publisherAccountType: 'individual',
  iosTeamId: '89YC3TME7T',
  ios: {
    bundleIdentifier: 'com.tumbleweedlabs.outpost',
    appGroup: 'group.com.tumbleweedlabs.outpost',
    keychainAccessGroup: '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
  },
  android: {
    applicationId: 'com.tumbleweedlabs.outpost',
  },
  oauth: {
    clientId: 'outpost-mobile',
    scopes: ['workspace:read', 'workspace:write', 'offline_access'],
    scheme: 'com.tumbleweedlabs.outpost',
    redirectUri: 'com.tumbleweedlabs.outpost:/oauth/callback',
  },
  pushRelayUrl: 'https://push.outpost.tumbleweedlabs.com',
};

const DEV_EMBEDDED_IDENTITY: OutpostRuntimeIdentity = {
  variant: 'development',
  displayName: 'Outpost Dev',
  publisherAccountType: 'individual',
  iosTeamId: '89YC3TME7T',
  ios: {
    bundleIdentifier: 'com.tumbleweedlabs.outpost.dev',
    appGroup: 'group.com.tumbleweedlabs.outpost.dev',
    keychainAccessGroup: '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev',
  },
  android: {
    applicationId: 'com.tumbleweedlabs.outpost.dev',
  },
  oauth: {
    clientId: 'outpost-mobile',
    scopes: ['workspace:read', 'workspace:write', 'offline_access'],
    scheme: 'com.tumbleweedlabs.outpost.dev',
    redirectUri: 'com.tumbleweedlabs.outpost.dev:/oauth/callback',
  },
  pushRelayUrl: 'https://push.outpost.tumbleweedlabs.com',
};

const CUSTOM_EMBEDDED_IDENTITY: OutpostRuntimeIdentity = {
  variant: 'development',
  displayName: 'Acme Outpost',
  publisherAccountType: 'individual',
  iosTeamId: 'ACME123456',
  ios: {
    bundleIdentifier: 'com.acme.outpost',
    appGroup: 'group.com.acme.outpost',
    keychainAccessGroup: '$(AppIdentifierPrefix)com.acme.outpost',
  },
  android: {
    applicationId: 'com.acme.outpost',
  },
  oauth: {
    clientId: 'acme-mobile',
    scopes: ['workspace:read', 'offline_access'],
    scheme: 'com.acme.outpost',
    redirectUri: 'com.acme.outpost:/oauth/callback',
  },
  pushRelayUrl: 'https://push.acme.example',
};

function withMockedRuntimeEnv(
  config: {
    readonly platform?: 'ios' | 'android';
    readonly nativeApplicationId?: string | null;
    readonly embeddedIdentity?: OutpostRuntimeIdentity | null;
  },
  fn: () => void | Promise<void>,
): void | Promise<void> {
  const originalPlatform = Platform.OS;
  const mutableApp = Application as { applicationId: string | null };
  const originalAppId = mutableApp.applicationId;
  const mutableConstants = Constants as unknown as { expoConfig: Record<string, unknown> | null };
  const originalExpoConfig = mutableConstants.expoConfig;

  const restore = () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform });
    mutableApp.applicationId = originalAppId;
    mutableConstants.expoConfig = originalExpoConfig;
  };

  if (config.platform !== undefined) {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: config.platform });
  }
  if (config.nativeApplicationId !== undefined) {
    mutableApp.applicationId = config.nativeApplicationId;
  }
  if (config.embeddedIdentity !== undefined) {
    mutableConstants.expoConfig = config.embeddedIdentity
      ? { extra: { outpostIdentity: config.embeddedIdentity } }
      : null;
  }

  try {
    const result = fn();
    if (result && typeof (result as Promise<void>).finally === 'function') {
      return (result as Promise<void>).finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

describe('runtime-identity native-first resolver (#1461)', () => {
  it('mocks expo-application applicationId to null in Jest so jest-expo "mock" placeholder never leaks', () => {
    expect(Application.applicationId).toBeNull();
  });

  it('prefers recognized native production ID over contradictory development embedded config on iOS and Android', () => {
    for (const platform of ['ios', 'android'] as const) {
      withMockedRuntimeEnv(
        {
          platform,
          nativeApplicationId: 'com.tumbleweedlabs.outpost',
          embeddedIdentity: DEV_EMBEDDED_IDENTITY,
        },
        () => {
          const resolved = resolveRuntimeIdentity();
          expect(resolved.source).toBe('native_manifest');
          expect(resolved.variant).toBe('production');
          expect(resolved.appId).toBe('com.tumbleweedlabs.outpost');
          expect(resolved.iosAppGroup).toBe('group.com.tumbleweedlabs.outpost');
          expect(resolved.oauth).toEqual({
            variant: 'production',
            clientId: 'outpost-mobile',
            scopes: ['workspace:read', 'workspace:write', 'offline_access'],
            scheme: 'com.tumbleweedlabs.outpost',
            redirectUri: 'com.tumbleweedlabs.outpost:/oauth/callback',
          });
          expect(resolved.isKnownDevelopmentBuild).toBe(false);
          expect(getRuntimeAppId()).toBe('com.tumbleweedlabs.outpost');
          expect(getRuntimeIosAppGroup()).toBe('group.com.tumbleweedlabs.outpost');
          expect(getRuntimeIdentityVariant()).toBe('production');

          // Consumers agree with native production identity
          expect(getOAuthIdentityConfig().redirectUri).toBe(
            'com.tumbleweedlabs.outpost:/oauth/callback',
          );
          expect(getOAuthIdentityConfig().variant).toBe('production');
          expect(isDevDiagnosticsEnabled({ isDev: false })).toBe(false);
        },
      );
    }
  });

  it('prefers recognized native development ID over contradictory production embedded config on iOS and Android', () => {
    for (const platform of ['ios', 'android'] as const) {
      withMockedRuntimeEnv(
        {
          platform,
          nativeApplicationId: 'com.tumbleweedlabs.outpost.dev',
          embeddedIdentity: PROD_EMBEDDED_IDENTITY,
        },
        () => {
          const resolved = resolveRuntimeIdentity();
          expect(resolved.source).toBe('native_manifest');
          expect(resolved.variant).toBe('development');
          expect(resolved.appId).toBe('com.tumbleweedlabs.outpost.dev');
          expect(resolved.iosAppGroup).toBe('group.com.tumbleweedlabs.outpost.dev');
          expect(resolved.oauth?.redirectUri).toBe(
            'com.tumbleweedlabs.outpost.dev:/oauth/callback',
          );
          expect(resolved.isKnownDevelopmentBuild).toBe(true);

          expect(getOAuthIdentityConfig().redirectUri).toBe(
            'com.tumbleweedlabs.outpost.dev:/oauth/callback',
          );
          expect(getOAuthIdentityConfig().variant).toBe('development');
          expect(isDevDiagnosticsEnabled({ isDev: false })).toBe(true);
        },
      );
    }
  });

  it('preserves unknown non-empty native ID verbatim, reads non-ID fields from embedded config, and keeps Dev Diagnostics strictly false', () => {
    for (const platform of ['ios', 'android'] as const) {
      withMockedRuntimeEnv(
        {
          platform,
          nativeApplicationId: 'com.acme.outpost.resigned',
          embeddedIdentity: CUSTOM_EMBEDDED_IDENTITY,
        },
        () => {
          const resolved = resolveRuntimeIdentity();
          expect(resolved.source).toBe('native_custom');
          expect(resolved.appId).toBe('com.acme.outpost.resigned');
          expect(resolved.variant).toBeNull();
          expect(resolved.isKnownDevelopmentBuild).toBe(false);
          expect(resolved.iosAppGroup).toBe('group.com.acme.outpost');
          expect(resolved.oauth).toEqual({
            variant: 'production',
            clientId: 'acme-mobile',
            scopes: ['workspace:read', 'offline_access'],
            scheme: 'com.acme.outpost',
            redirectUri: 'com.acme.outpost:/oauth/callback',
          });
          expect(getOAuthIdentityConfig()).toEqual({
            variant: 'production',
            clientId: 'acme-mobile',
            scopes: ['workspace:read', 'offline_access'],
            scheme: 'com.acme.outpost',
            redirectUri: 'com.acme.outpost:/oauth/callback',
          });
          // Even though embedded config declared variant='development', unknown native ID keeps Dev Diagnostics strictly false.
          expect(isDevDiagnosticsEnabled({ isDev: false })).toBe(false);
        },
      );
    }

    // Without embedded config, never substitute com.tumbleweedlabs.outpost
    withMockedRuntimeEnv(
      {
        platform: 'ios',
        nativeApplicationId: 'com.acme.outpost.bare',
        embeddedIdentity: null,
      },
      () => {
        const resolved = resolveRuntimeIdentity();
        expect(resolved.source).toBe('native_custom');
        expect(resolved.appId).toBe('com.acme.outpost.bare');
        expect(resolved.iosAppGroup).toBeNull();
        expect(resolved.oauth).toBeNull();
        expect(resolved.variant).toBeNull();
        expect(getOAuthIdentityConfig()).toEqual({
          variant: 'production',
          clientId: 'outpost-mobile',
          scopes: ['workspace:read', 'workspace:write', 'offline_access'],
          scheme: 'com.acme.outpost.bare',
          redirectUri: 'com.acme.outpost.bare:/oauth/callback',
        });
        expect(isDevDiagnosticsEnabled({ isDev: false })).toBe(false);
      },
    );
  });

  it('falls back to embedded config when native applicationId is null/empty, and returns null appId when both are absent', () => {
    for (const emptyNativeId of [null, '', '   '] as const) {
      withMockedRuntimeEnv(
        {
          platform: 'ios',
          nativeApplicationId: emptyNativeId,
          embeddedIdentity: DEV_EMBEDDED_IDENTITY,
        },
        () => {
          const resolved = resolveRuntimeIdentity();
          expect(resolved.source).toBe('embedded_config');
          expect(resolved.variant).toBe('development');
          expect(resolved.appId).toBe('com.tumbleweedlabs.outpost.dev');
          expect(resolved.iosAppGroup).toBe('group.com.tumbleweedlabs.outpost.dev');
          expect(isDevDiagnosticsEnabled({ isDev: false })).toBe(true);
        },
      );
    }

    withMockedRuntimeEnv(
      {
        platform: 'android',
        nativeApplicationId: null,
        embeddedIdentity: PROD_EMBEDDED_IDENTITY,
      },
      () => {
        const resolved = resolveRuntimeIdentity();
        expect(resolved.source).toBe('embedded_config');
        expect(resolved.appId).toBe('com.tumbleweedlabs.outpost');
        expect(resolved.variant).toBe('production');
      },
    );

    withMockedRuntimeEnv(
      {
        platform: 'ios',
        nativeApplicationId: null,
        embeddedIdentity: null,
      },
      () => {
        const resolved = resolveRuntimeIdentity();
        expect(resolved.source).toBe('unavailable');
        expect(resolved.appId).toBeNull();
        expect(resolved.iosAppGroup).toBeNull();
        expect(resolved.variant).toBeNull();
        expect(resolved.oauth).toBeNull();
        expect(isDevDiagnosticsEnabled({ isDev: false })).toBe(false);
      },
    );
  });

  it('push-manager default getAppId uses native identity and fails locally before signing/POSTing when appId is empty', async () => {
    const caps = {
      capabilities: ['mobile_oauth', 'mobile_push'],
      features: { mobile_push: true },
    } as unknown as MeCapabilities;
    const perms = {
      getPermissionsAsync: jest.fn(async () => ({
        granted: true,
        status: 'granted',
        canAskAgain: true,
      })),
      requestPermissionsAsync: jest.fn(async () => ({
        granted: true,
        status: 'granted',
        canAskAgain: true,
      })),
    };

    // 1. Native production ID overrides stale dev embedded config in push registration POST.
    await withMockedRuntimeEnv(
      {
        platform: 'ios',
        nativeApplicationId: 'com.tumbleweedlabs.outpost',
        embeddedIdentity: DEV_EMBEDDED_IDENTITY,
      },
      async () => {
        const pushBridge = createMemoryOutpostPushBridge({
          initialTokenInfo: {
            platform: 'ios',
            token: 'apns-prod-token-1',
            apnsEnvironment: 'production',
          },
        });
        const postMock = jest.fn(async () => ({
          response: { ok: true, status: 201 },
          data: {
            challenge_pending: false,
            relay_instance_id_hash: 'aa'.repeat(32),
            device: {
              id: 'mpd_prod_1',
              platform: 'ios',
              app_id: 'com.tumbleweedlabs.outpost',
              device_label: 'iPhone',
              enabled: true,
              os_notifications_enabled: true,
              registration_state: 'active',
              timezone: 'UTC',
              created_at: '2026-12-26T00:00:00Z',
              current: true,
            },
          },
        }));
        const apiClient = {
          GET: jest.fn(async () => ({
            response: { ok: true, status: 200 },
            data: {
              items: [],
              mobile_push_enabled: true,
              mobile_push_revoked: false,
              web_push_enabled: false,
            },
          })),
          POST: postMock,
          PATCH: jest.fn(),
        } as unknown as OutpostApiClient;

        const manager = createPushManager({
          getApiClient: () => apiClient,
          pushBridge,
          permissionsAdapter: perms,
          getCapabilities: () => caps,
        });
        await manager.start();
        expect(postMock).toHaveBeenCalledTimes(1);
        const sentBody = (
          postMock.mock.calls[0] as unknown as [string, { body: Record<string, unknown> }]
        )[1].body;
        expect(sentBody.app_id).toBe('com.tumbleweedlabs.outpost');
        manager.dispose();
      },
    );

    // 2. Empty native + empty embedded config fails locally with clear lastError BEFORE signing or POSTing.
    await withMockedRuntimeEnv(
      {
        platform: 'ios',
        nativeApplicationId: null,
        embeddedIdentity: null,
      },
      async () => {
        const pushBridge = createMemoryOutpostPushBridge({
          initialTokenInfo: {
            platform: 'ios',
            token: 'apns-prod-token-2',
            apnsEnvironment: 'production',
          },
        });
        const signSpy = jest.spyOn(pushBridge, 'signRegistration');
        const postMock = jest.fn();
        const apiClient = {
          GET: jest.fn(async () => ({
            response: { ok: true, status: 200 },
            data: {
              items: [],
              mobile_push_enabled: true,
              mobile_push_revoked: false,
              web_push_enabled: false,
            },
          })),
          POST: postMock,
          PATCH: jest.fn(),
        } as unknown as OutpostApiClient;

        const manager = createPushManager({
          getApiClient: () => apiClient,
          pushBridge,
          permissionsAdapter: perms,
          getCapabilities: () => caps,
        });
        const snapshot = await manager.start();
        expect(signSpy).not.toHaveBeenCalled();
        expect(postMock).not.toHaveBeenCalled();
        expect(snapshot.lastError).toMatch(/app identifier|app id/i);
        expect(snapshot.remotePushActive).toBe(false);
        manager.dispose();
      },
    );
  });

  it('MobileWorkspaceRuntime foreground boot and both headless runBackgroundWake paths pass native-resolved ios.appGroup over contradictory embedded config', async () => {
    await withMockedRuntimeEnv(
      {
        platform: 'ios',
        nativeApplicationId: 'com.tumbleweedlabs.outpost',
        embeddedIdentity: DEV_EMBEDDED_IDENTITY,
      },
      async () => {
        const rootsSpy = ExpoStorageModule.getDefaultExpoStorageRoots as jest.Mock;
        const authAvailSpy = OutpostAuthStoreModule.isNativeOutpostAuthStoreAvailable as jest.Mock;
        const authBridgeSpy = OutpostAuthStoreModule.createNativeAuthStoreBridge as jest.Mock;

        rootsSpy.mockClear();
        rootsSpy.mockResolvedValue({
          persistentBaseDir: '/tmp/outpost-id-test/persistent',
          cacheBaseDir: '/tmp/outpost-id-test/cache',
          handoffBaseDir: '/tmp/outpost-id-test/handoff',
        });
        authAvailSpy.mockReturnValue(true);
        authBridgeSpy.mockReturnValue({
          getInstallMarker: async () => true,
          setInstallMarker: async () => undefined,
          readCredentials: async () => ({ status: 'empty' }),
          saveCredentials: async () => undefined,
          clearCredentials: async () => undefined,
          getSignInMarker: async () => ({ signedIn: false, instanceUrl: null, familyId: null }),
        } as unknown as ReturnType<typeof OutpostAuthStoreModule.createNativeAuthStoreBridge>);

        let capturedExecutor: ((body?: BackgroundTaskExecutionBody) => Promise<number>) | null =
          null;
        const fakeTaskAdapter: BackgroundMailSendTaskAdapter = {
          defineTask: (_name, executor) => {
            capturedExecutor = executor;
          },
          isTaskDefined: () => capturedExecutor !== null,
          getStatusAsync: async () => BACKGROUND_TASK_STATUS.Available,
          isTaskRegisteredAsync: async () => true,
          registerTaskAsync: async () => undefined,
          unregisterTaskAsync: async () => undefined,
        };

        // 1. Foreground runtime boot resolves native production appGroup, not stale dev embedded config.
        const foregroundRuntime = createMobileWorkspaceRuntime(
          createLiveWorkspaceRuntimePorts({
            platform: { loadNetworkModule: async () => null },
            native: {
              foregroundLifecycle: {
                getState: () => 'foreground',
                subscribe: () => () => undefined,
              },
              backgroundTaskAdapter: fakeTaskAdapter,
              pushBridge: createMemoryOutpostPushBridge(),
            },
          }),
        );

        try {
          if (!foregroundRuntime.getSnapshot().splashReleased) {
            await new Promise<void>((resolve) => {
              const unsub = foregroundRuntime.subscribe(() => {
                if (foregroundRuntime.getSnapshot().splashReleased) {
                  unsub();
                  resolve();
                }
              });
            });
          }
          expect(rootsSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              appGroup: 'group.com.tumbleweedlabs.outpost',
              platform: 'ios',
            }),
          );
        } finally {
          await foregroundRuntime.dispose();
        }

        // 2 & 3. Both headless background wake sites (periodic app_refresh + push_new_mail)
        // via defineLiveBackgroundTask -> runBackgroundWake with zero ambient globals.
        const backgroundRuntime = createMobileWorkspaceRuntime(
          createLiveWorkspaceRuntimePorts({
            platform: { loadNetworkModule: async () => null },
            native: {
              foregroundLifecycle: {
                getState: () => 'background',
                subscribe: () => () => undefined,
              },
              backgroundTaskAdapter: fakeTaskAdapter,
              pushBridge: createMemoryOutpostPushBridge(),
            },
          }),
        );

        try {
          rootsSpy.mockClear();
          authAvailSpy.mockClear();
          defineLiveBackgroundTask({
            adapter: fakeTaskAdapter,
            getRuntime: () => backgroundRuntime,
          });
          expect(capturedExecutor).not.toBeNull();

          const periodicResult = await capturedExecutor!({ data: { trigger: 'app_refresh' } });
          expect(periodicResult).toBe(1);
          expect(authAvailSpy).toHaveBeenCalled();
          expect(rootsSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              appGroup: 'group.com.tumbleweedlabs.outpost',
              platform: 'ios',
            }),
          );

          rootsSpy.mockClear();
          const wakeResult = await capturedExecutor!({
            data: {
              trigger: 'push_new_mail',
              eventType: 'mail',
              reference: 'msg_1',
            },
          });
          expect(wakeResult).toBe(1);
          expect(rootsSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              appGroup: 'group.com.tumbleweedlabs.outpost',
              platform: 'ios',
            }),
          );
        } finally {
          await backgroundRuntime.dispose();
          rootsSpy.mockReset();
          authAvailSpy.mockReset();
          authBridgeSpy.mockReset();
        }
      },
    );
  });
});
