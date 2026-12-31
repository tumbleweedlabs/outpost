import { act, render, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createMemoryDocumentsProviderBridge } from '../../modules/outpost-documents-provider/src';
import {
  createMemoryFileProviderBridge,
  DEFAULT_FILE_PROVIDER_DOMAIN_ID,
} from '../../modules/outpost-file-provider/src';
import {
  RootProviders,
  useOptionalMobileRuntime,
  useWorkspaceSelector,
  type AuthCredentialRecord,
} from '../core';
import { createMobileWorkspaceRuntime } from '../core/runtime/create-runtime';
import { createTestRuntimePorts } from '../core/runtime/test-harness';
import { createLiveFilesProviderPort } from '../core/runtime-live/live-adapters';
import { createDeviceSettingsStore, DEVICE_SETTING_KEYS, openMobileStorage } from '../storage';
import type { FilesProviderController } from './index';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 20, right: 0, bottom: 20, left: 0 },
};

function makeCredentialRecord(): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.test',
    clientId: 'outpost-mobile',
    familyId: 'oaf_files_rt_1',
    refreshToken: 'ref_files_1',
    accessToken: 'acc_files_1',
    accessExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    pendingAttemptId: null,
  };
}

function createDriveSyncFetch(driveChange: {
  readonly seq: number;
  readonly resourceId: string;
  readonly parentId: string;
}): typeof fetch {
  let servedDelta = false;
  return jest.fn(async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/v1/meta')) {
      return new Response(
        JSON.stringify({
          server_version: '1.0.5',
          mobile_protocol_revision: 1,
          min_mobile_protocol_revision: 1,
          warn_mobile_protocol_revision: 1,
          capabilities: ['drive_write_etag', 'scratchpad_append'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/api/v1/me/capabilities')) {
      return new Response(JSON.stringify({ capabilities: ['drive_write_etag'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/api/v1/me')) {
      return new Response(
        JSON.stringify({
          id: 'usr_maya',
          email: 'maya@example.test',
          username: 'maya',
          display_name: 'Maya',
          is_admin: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/api/v1/sync/changes')) {
      const items = servedDelta
        ? []
        : [
            {
              seq: driveChange.seq,
              pillar: 'drive',
              resource_type: 'file',
              resource_id: driveChange.resourceId,
              parent_id: driveChange.parentId,
              op: 'upsert',
            },
          ];
      servedDelta = true;
      return new Response(JSON.stringify({ items, latest_seq: driveChange.seq, has_more: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/v1/events')) {
      const signal = input instanceof Request ? input.signal : undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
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
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'X-Outpost-Latest-Seq': String(driveChange.seq),
          },
        },
      );
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

describe('RootProviders + live FilesProviderPort integration (#1246 / #1654)', () => {
  it('reconciles persisted iOS File Provider toggle, mirrors drive_write_etag, signals Drive sync commits, and tears down on sign-out', async () => {
    const fileProvider = createMemoryFileProviderBridge();
    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialInstallMarker: true,
        initialRecord: makeCredentialRecord(),
      },
      fetchImpl: createDriveSyncFetch({
        seq: 101,
        resourceId: 'itm_ios_1',
        parentId: 'itm_dir_projects',
      }),
      nativeOverrides: {
        filesProvider: createLiveFilesProviderPort({
          platform: 'ios',
          fileProvider,
        }),
      },
    });

    try {
      const preSeed = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await createDeviceSettingsStore({ durableStore: preSeed.durable }).setBoolean(
        DEVICE_SETTING_KEYS.driveInFilesApp,
        true,
      );
      await preSeed.cache.setSyncCursor('100', '2026-12-22T00:00:00.000Z');
      await preSeed.close();

      const runtime = createMobileWorkspaceRuntime(harness.ports);
      const observed: { controller: FilesProviderController | null; legacyMatches: boolean } = {
        controller: null,
        legacyMatches: false,
      };

      function Probe() {
        const controller = useWorkspaceSelector((s) => s.filesProvider);
        const legacy = useOptionalMobileRuntime();
        observed.controller = controller;
        observed.legacyMatches = legacy?.filesProvider === controller;
        return <Text>{controller?.isEnabled() ? 'enabled' : 'disabled'}</Text>;
      }

      const view = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <RootProviders runtime={runtime} pushBridge={harness.pushBridge}>
            <Probe />
          </RootProviders>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(async () => {
          expect(observed.controller?.isEnabled()).toBe(true);
          expect(observed.legacyMatches).toBe(true);
          expect((await harness.authBridge.getSharedCapabilities?.())?.capabilities).toContain(
            'drive_write_etag',
          );
          expect(await fileProvider.listDomains()).toEqual([
            { id: DEFAULT_FILE_PROVIDER_DOMAIN_ID, displayName: 'Outpost Drive' },
          ]);
          expect(fileProvider.getSignals()).toContainEqual({
            domainId: DEFAULT_FILE_PROVIDER_DOMAIN_ID,
            containerIdentifier: 'workingSet',
          });
        });

        await act(async () => {
          await runtime.signOut();
        });
        expect(await fileProvider.listDomains()).toEqual([]);
        expect(observed.controller?.isEnabled()).toBe(false);
        expect(await harness.authBridge.getSharedCapabilities?.()).toBeNull();
      } finally {
        await view.unmount();
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('reconciles persisted Android DocumentsProvider toggle, notifies changed folder, and tears down on sign-out', async () => {
    const documentsProvider = createMemoryDocumentsProviderBridge();
    const harness = await createTestRuntimePorts({
      authBridgeOptions: {
        initialInstallMarker: true,
        initialRecord: makeCredentialRecord(),
      },
      fetchImpl: createDriveSyncFetch({
        seq: 201,
        resourceId: 'itm_android_1',
        parentId: 'itm_folder_docs',
      }),
      nativeOverrides: {
        filesProvider: createLiveFilesProviderPort({
          platform: 'android',
          documentsProvider,
        }),
      },
    });

    try {
      const preSeed = await openMobileStorage({
        roots: harness.storageRoots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' },
        driver: harness.ports.platform.sqliteDriver,
        filesystem: harness.ports.platform.filesystem,
      });
      await createDeviceSettingsStore({ durableStore: preSeed.durable }).setBoolean(
        DEVICE_SETTING_KEYS.driveInFilesApp,
        true,
      );
      await preSeed.cache.setSyncCursor('200', '2026-12-22T00:00:00.000Z');
      await preSeed.close();

      const runtime = createMobileWorkspaceRuntime(harness.ports);
      const view = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <RootProviders runtime={runtime} pushBridge={harness.pushBridge}>
            <Text>android-files</Text>
          </RootProviders>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(async () => {
          expect(await documentsProvider.isEnabled()).toBe(true);
          expect(documentsProvider.getDocumentNotifications()).toContain('itm_folder_docs');
        });

        await act(async () => {
          await runtime.signOut();
        });
        expect(await documentsProvider.isEnabled()).toBe(false);
        expect(runtime.getSnapshot().filesProvider?.isEnabled()).toBe(false);
      } finally {
        await view.unmount();
        await runtime.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });
});
