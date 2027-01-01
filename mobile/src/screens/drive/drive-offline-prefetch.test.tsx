import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import {
  QueryClient,
  QueryClientProvider,
  onlineManager,
  type InfiniteData,
  type QueryKey,
} from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import { WorkspaceRuntimeProvider, createStaticWorkspaceRuntime } from '@/core';
import {
  DEFAULT_APP_PREFERENCES,
  type MobileAppStores,
  type SessionTeardownCallback,
} from '@/core/runtime/app-stores';
import { driveQueryKeys, type DriveItem, type DriveListing } from '@/drive';
import { createDiskFullGuard, openCacheDatabase, type CacheStore } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { createMobileAppStores } from '@/stores';
import { runDriveBackgroundPrefetch } from '@/sync/drive-background-prefetch';
import { ThemeProvider } from '@/theme';

import { DriveScreen, type DriveScreenProps } from './DriveScreen';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

function makeDriveItem(
  id: string,
  kind: 'folder' | 'file',
  name: string,
  pathStr: string,
  extra: Partial<DriveItem> = {},
): DriveItem {
  return {
    id,
    kind,
    name,
    path: pathStr,
    hidden: false,
    starred: false,
    size_bytes: kind === 'folder' ? 0 : 1024,
    ...extra,
  };
}

function createTestDriveStores(
  cacheStore: CacheStore,
  apiClient: OutpostApiClient,
): {
  readonly stores: MobileAppStores;
  readonly teardown: () => Promise<void>;
} {
  const teardowns = new Set<SessionTeardownCallback>();
  const stores = createMobileAppStores({
    scope: { instanceUrl: 'https://outpost.test', familyId: 'fam_drive', userId: 'usr_drive' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
    httpTransport: {
      instanceUrl: 'https://outpost.test',
      getAccessToken: () => 'tok_drive',
      fetchImpl: globalThis.fetch,
      protocolRevision: 1,
    },
    createDiskFullGuard: (opts) => createDiskFullGuard(opts),
    getPreferences: async () => DEFAULT_APP_PREFERENCES,
    registerSessionTeardown: (fn) => {
      teardowns.add(fn);
      return () => {
        teardowns.delete(fn);
      };
    },
  });
  return {
    stores,
    teardown: async () => {
      for (const fn of teardowns) {
        await Promise.resolve(fn());
      }
      teardowns.clear();
    },
  };
}

function createPrefetchApiClient(treeItems: readonly DriveItem[]): OutpostApiClient {
  const starredItems = treeItems.filter((item) => item.starred);
  const recentItems = treeItems.filter((item) => item.kind === 'file');
  return {
    GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
      const q = opts?.params?.query ?? {};
      if (url === '/api/v1/drive/items' && q.recursive === true) {
        return {
          response: new Response(null, { status: 200, headers: { 'X-Outpost-Latest-Seq': '10' } }),
          data: { items: treeItems, breadcrumbs: [], has_more: false, next_cursor: null },
        };
      }
      if (url === '/api/v1/sync/changes') {
        return {
          response: new Response(null, { status: 200 }),
          data: { items: [], latest_seq: 10, has_more: false },
        };
      }
      if (url === '/api/v1/drive/items' && (q.view === 'recent' || q.view === 'starred')) {
        const items = q.view === 'recent' ? recentItems : starredItems;
        return {
          response: new Response(null, { status: 200 }),
          data: { items, breadcrumbs: [], has_more: false, next_cursor: null },
        };
      }
      if (url === '/api/v1/drive/tags') {
        return { response: new Response(null, { status: 200 }), data: { items: [] } };
      }
      throw new Error(`Unexpected background GET ${url}`);
    }),
  } as unknown as OutpostApiClient;
}

function renderDriveScreen(
  queryClient: QueryClient,
  props: DriveScreenProps,
  stores: MobileAppStores,
) {
  const runtime = createStaticWorkspaceRuntime({
    queryClient,
    activeWorkspace: {
      stores,
    },
  });
  return render(
    <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
      <ThemeProvider initialMode="light">
        <WorkspaceRuntimeProvider runtime={runtime}>
          <QueryClientProvider client={queryClient}>
            <DriveScreen {...props} />
          </QueryClientProvider>
        </WorkspaceRuntimeProvider>
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('DriveScreen offline prefetch & snapshot-bridge smoke suite (#1747)', () => {
  let tempDir: string;

  beforeEach(async () => {
    onlineManager.setOnline(true);
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-offline-smoke-'));
  });

  afterEach(async () => {
    onlineManager.setOnline(true);
    await rm(tempDir, { recursive: true, force: true });
  });

  it('seeds QueryClient via runDriveBackgroundPrefetch({ stores }) and opens prefetched folders offline with zero network calls', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const treeItems: DriveItem[] = [
      makeDriveItem('fld_projects', 'folder', 'Projects', 'Projects'),
      makeDriveItem('fld_2026', 'folder', '2026', 'Projects/2026', { parent_id: 'fld_projects' }),
      makeDriveItem('fil_roadmap', 'file', 'Q4-Roadmap.pdf', 'Projects/2026/Q4-Roadmap.pdf', {
        parent_id: 'fld_2026',
        starred: true,
        size_bytes: 2048,
        modified_at: '2026-12-20T09:00:00Z',
      }),
    ];
    const { stores, teardown } = createTestDriveStores(
      cacheStore,
      createPrefetchApiClient(treeItems),
    );
    const seededQC = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const persistedKeys: QueryKey[] = [];

    try {
      const prefetchRes = await runDriveBackgroundPrefetch({
        stores,
        queryClient: seededQC,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
        budget: 'full',
        onPersistQueryKey: async (queryKey) => {
          persistedKeys.push(queryKey);
        },
      });
      expect(prefetchRes.treeComplete).toBe(true);
      expect(prefetchRes.failedSteps).toEqual([]);

      const rootKey = driveQueryKeys.listing('folder', null, 'name', 'asc', false);
      const seededRoot = seededQC.getQueryData<InfiniteData<DriveListing, string | null>>(rootKey);
      expect(seededRoot?.pages[0]?.items?.map((item) => item.name)).toEqual(['Projects']);
      expect(seededQC.getQueryState(rootKey)?.dataUpdatedAt).toBe(0);
      expect(persistedKeys).toContainEqual(rootKey);
      expect(persistedKeys).toContainEqual(
        driveQueryKeys.listing('recent', null, 'modified', 'desc', false),
      );
      expect(persistedKeys).toContainEqual(
        driveQueryKeys.listing('starred', null, 'name', 'asc', false),
      );

      const nestedStoreListing = await stores.drive.readListing({
        view: 'folder',
        folderId: 'fld_2026',
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(nestedStoreListing.hasCachedData).toBe(true);
      expect(nestedStoreListing.listing.breadcrumbs?.map((b) => b.name)).toEqual([
        'Projects',
        '2026',
      ]);

      const offlineApiClient = {
        GET: jest.fn(async (url: string) => {
          throw new Error(`Network must not be called while offline: ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const rendered = await renderDriveScreen(
        seededQC,
        {
          apiClient: offlineApiClient,
          cacheStore,
          isOffline: true,
        },
        stores,
      );
      try {
        await waitFor(() => {
          expect(screen.getByText('Projects')).toBeTruthy();
          expect(screen.getByText('1 item')).toBeTruthy();
        });
        await fireEvent.press(screen.getByText('Projects'));
        await waitFor(() => {
          expect(screen.getByText('2026')).toBeTruthy();
        });
        await fireEvent.press(screen.getByText('2026'));
        await waitFor(() => {
          expect(screen.getByText('Q4-Roadmap.pdf')).toBeTruthy();
        });
        expect(offlineApiClient.GET).not.toHaveBeenCalled();
      } finally {
        await rendered.unmount();
      }
    } finally {
      seededQC.clear();
      await teardown();
      await cacheStore.close();
    }
  });

  it('paints a prefetched folder immediately on online open while live refresh is in flight, then swaps in fresh items', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const docsFolder = makeDriveItem('fld_docs', 'folder', 'Docs', 'Docs');
    const cachedItem = makeDriveItem(
      'fil_cached_v1',
      'file',
      'CachedDraft.md',
      'Docs/CachedDraft.md',
      {
        parent_id: 'fld_docs',
        size_bytes: 512,
        modified_at: '2026-12-19T09:00:00Z',
      },
    );
    const freshItem = makeDriveItem(
      'fil_fresh_v2',
      'file',
      'FreshFromServer.md',
      'Docs/FreshFromServer.md',
      { parent_id: 'fld_docs', modified_at: '2026-12-20T12:00:00Z' },
    );

    const { stores, teardown } = createTestDriveStores(
      cacheStore,
      createPrefetchApiClient([docsFolder, cachedItem]),
    );
    const onlineQC = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      await runDriveBackgroundPrefetch({
        stores,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
      });

      let releaseLiveListing!: () => void;
      const liveGate = new Promise<void>((resolve) => {
        releaseLiveListing = resolve;
      });
      const onlineApi = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            const q = opts?.params?.query ?? {};
            if (url === '/api/v1/drive/items' && q.parent_id === 'fld_docs') {
              await liveGate;
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [cachedItem, freshItem],
                  breadcrumbs: [{ id: 'fld_docs', name: 'Docs', path: 'Docs' }],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (url === '/api/v1/me/preferences') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  etag: '"p1"',
                  drive_layout: 'list',
                  drive_root_layout: 'default',
                  show_hidden_files: false,
                },
              };
            }
            if (url === '/api/v1/me/capabilities') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
                  features: { share_links: true },
                  limits: { share_max_lifetime_hours: 720 },
                },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          },
        ),
      } as unknown as OutpostApiClient;

      const { stores: onlineStores, teardown: teardownOnline } = createTestDriveStores(
        cacheStore,
        onlineApi,
      );
      const rendered = await renderDriveScreen(
        onlineQC,
        {
          apiClient: onlineApi,
          cacheStore,
          isOffline: false,
          routeFolderId: 'fld_docs',
        },
        onlineStores,
      );
      try {
        await waitFor(() => {
          expect(screen.getByText('CachedDraft.md')).toBeTruthy();
        });
        expect(screen.queryByText('FreshFromServer.md')).toBeNull();
        expect(screen.queryByTestId('drive-loading')).toBeNull();

        releaseLiveListing();
        await waitFor(() => {
          expect(screen.getByText('FreshFromServer.md')).toBeTruthy();
        });
      } finally {
        await rendered.unmount();
        await teardownOnline();
      }

      // Network failure while online falls back cleanly to cache.db and auto-refreshes on reconnect.
      let networkOnline = false;
      const flakyApi = {
        GET: jest.fn(
          async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
            if (!networkOnline) {
              throw new TypeError('Network request failed');
            }
            const q = opts?.params?.query ?? {};
            if (url === '/api/v1/drive/items' && q.parent_id === 'fld_docs') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    makeDriveItem(
                      'fil_reconnected',
                      'file',
                      'ReconnectedFile.md',
                      'Docs/ReconnectedFile.md',
                      { parent_id: 'fld_docs', modified_at: '2026-12-20T12:30:00Z' },
                    ),
                  ],
                  breadcrumbs: [{ id: 'fld_docs', name: 'Docs', path: 'Docs' }],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (url === '/api/v1/me/preferences') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  etag: '"p1"',
                  drive_layout: 'list',
                  drive_root_layout: 'default',
                  show_hidden_files: false,
                },
              };
            }
            if (url === '/api/v1/me/capabilities') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
                  features: { share_links: true },
                  limits: { share_max_lifetime_hours: 720 },
                },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          },
        ),
      } as unknown as OutpostApiClient;

      const reconnectQC = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const { stores: flakyStores, teardown: teardownFlaky } = createTestDriveStores(
        cacheStore,
        flakyApi,
      );
      const reconnectRendered = await renderDriveScreen(
        reconnectQC,
        {
          apiClient: flakyApi,
          cacheStore,
          isOffline: false,
          routeFolderId: 'fld_docs',
        },
        flakyStores,
      );
      try {
        await waitFor(() => {
          expect(screen.getByText('CachedDraft.md')).toBeTruthy();
        });
        expect(screen.queryByTestId('drive-error')).toBeNull();

        networkOnline = true;
        await act(async () => {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        });

        await waitFor(() => {
          expect(screen.getByText('ReconnectedFile.md')).toBeTruthy();
        });
      } finally {
        await reconnectRendered.unmount();
        await teardownFlaky();
        reconnectQC.clear();
      }
    } finally {
      onlineQC.clear();
      await teardown();
      await cacheStore.close();
    }
  });
});
