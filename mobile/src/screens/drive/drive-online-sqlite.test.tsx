import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { WorkspaceRuntimeProvider, createStaticWorkspaceRuntime } from '@/core';
import { DEFAULT_APP_PREFERENCES, type SessionTeardownCallback } from '@/core/runtime/app-stores';
import { createDeferred, createTestMobileAppStores } from '@/core/runtime/test-harness';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  enqueueDriveFolderCreate,
  registerDriveReplayRules,
} from '@/queue';
import {
  createDiskFullGuard,
  openCacheDatabase,
  openDurableDatabase,
  upsertDriveSearchItems,
  type CacheStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import {
  createMobileAppStores,
  writeCachedDriveTagsTx,
  writeCachedDriveTreeMetaTx,
  writeCachedDriveViewSnapshotTx,
  type DriveReadThroughStore,
  type DriveStoreFetchResult,
} from '@/stores';
import { ThemeProvider } from '@/theme';

import { DriveOverlayPreview } from './DriveOverlayPreview';
import type { DriveItem, DriveListing, DriveTag } from './drive-logic';
import {
  driveQueryKeys,
  setDriveFolderLayout,
  useDriveFolderChildrenQuery,
  useDriveItemDetailQuery,
  useDriveListingQuery,
  useDriveTaggedQuery,
  useDriveTagsQuery,
} from './drive-queries';
import { executeDriveMoveToTrash } from './drive-trash-actions';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

const makeItem = (id: string, name: string, extra: Partial<DriveItem> = {}): DriveItem => ({
  id,
  kind: 'file',
  name,
  path: name,
  hidden: false,
  starred: false,
  size_bytes: 1024,
  modified_at: '2026-12-20T10:00:00Z',
  ...extra,
});

const fetchOk = <T,>(data: T): DriveStoreFetchResult<T> => ({
  data,
  latestSeq: null,
  cacheWrite: {
    status: 'scheduled',
    committed: false,
    writtenCount: 0,
    fencedDroppedCount: 0,
    staleDroppedCount: 0,
    droppedByFence: false,
  },
});

const newQc = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });

function makeMockDriveStore(overrides: Partial<DriveReadThroughStore> = {}): DriveReadThroughStore {
  return createTestMobileAppStores({ drive: overrides }).drive;
}

function makeSeededDriveStore(
  label: string,
  extra: Partial<DriveReadThroughStore> = {},
): DriveReadThroughStore {
  return makeMockDriveStore({
    readListing: jest.fn(async () => ({
      listing: {
        items: [makeItem(`f_${label}`, `${label}Root.pdf`)],
        breadcrumbs: [],
        has_more: false,
        next_cursor: null,
      },
      hasCachedData: true,
    })),
    readFolderChildren: jest.fn(async () => ({
      items: [makeItem(`d_${label}`, `${label}Folder`, { kind: 'folder' })],
      hasCachedData: true,
    })),
    readTags: jest.fn(async () => [{ path: `${label}-tag`, count: 1 }]),
    readTagged: jest.fn(async () => ({
      items: [makeItem(`t_${label}`, `${label}Tagged.md`)],
      next_cursor: null,
      has_more: false,
      hasCachedData: true,
    })),
    readItem: jest.fn(async () => makeItem(`i_${label}`, `${label}Detail.pdf`)),
    ...extra,
  });
}

function createRealDriveStores(cacheStore: CacheStore, apiClient: OutpostApiClient) {
  const teardowns = new Set<SessionTeardownCallback>();
  const stores = createMobileAppStores({
    scope: { instanceUrl: 'https://demo.outpost.test', familyId: 'fam_drive', userId: 'usr_drive' },
    storage: { cache: cacheStore },
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => [],
    httpTransport: {
      instanceUrl: 'https://demo.outpost.test',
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
      for (const fn of teardowns) await Promise.resolve(fn());
      teardowns.clear();
    },
  };
}

function DriveHooksProbe({
  apiClient,
  driveStore,
}: {
  readonly apiClient: OutpostApiClient | null;
  readonly driveStore?: DriveReadThroughStore | null;
}) {
  const opt = driveStore !== undefined ? { driveStore } : {};
  const listing = useDriveListingQuery({
    apiClient,
    view: 'folder',
    folderId: null,
    sort: 'name',
    order: 'asc',
    showHidden: false,
    ...opt,
  });
  const folders = useDriveFolderChildrenQuery({
    apiClient,
    parentId: null,
    showHidden: false,
    ...opt,
  });
  const tags = useDriveTagsQuery(apiClient, opt);
  const tagged = useDriveTaggedQuery({
    apiClient,
    tag: 'work',
    showHidden: false,
    sort: 'name',
    order: 'asc',
    ...opt,
  });
  const detail = useDriveItemDetailQuery({ apiClient, itemId: 'fil_det', ...opt });

  return (
    <View>
      <Text testID="listing">
        {listing.data?.pages[0]?.items?.map((i) => i.name).join(',') ?? 'empty'}
      </Text>
      <Text testID="folders">{folders.data?.map((i) => i.name).join(',') ?? 'empty'}</Text>
      <Text testID="tags">
        {tags.data?.map((t) => `${t.path}:${t.count}`).join(',') ?? 'empty'}
      </Text>
      <Text testID="tagged">
        {tagged.data?.pages[0]?.items?.map((i) => i.name).join(',') ?? 'empty'}
      </Text>
      <Text testID="detail">{detail.data?.name ?? 'empty'}</Text>
    </View>
  );
}

describe('Drive query hooks, overlay preview & trash actions on stores.drive (#1748)', () => {
  let tempDir: string;

  beforeEach(async () => {
    onlineManager.setOnline(true);
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-online-sqlite-'));
  });

  afterEach(async () => {
    onlineManager.setOnline(true);
    jest.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('seeds all 5 Drive hooks from WorkspaceRuntimeProvider stores.drive via useSeedQueryFromCache, passes backgroundCacheWrite: true, and persists folder layout via setDriveFolderLayout', async () => {
    const qc = newQc();
    const listingDef = createDeferred<DriveStoreFetchResult<DriveListing>>();
    const foldersDef = createDeferred<DriveStoreFetchResult<DriveItem[]>>();
    const tagsDef = createDeferred<DriveStoreFetchResult<DriveTag[]>>();
    const taggedDef =
      createDeferred<
        DriveStoreFetchResult<{ items: DriveItem[]; next_cursor: string | null; has_more: boolean }>
      >();
    const detailDef = createDeferred<DriveStoreFetchResult<DriveItem>>();

    const driveStore = makeSeededDriveStore('Cached', {
      readListing: jest.fn(async () => ({
        listing: {
          items: [makeItem('fil_c', 'CachedRoot.pdf')],
          breadcrumbs: [],
          has_more: true,
          next_cursor: 'cache:50',
        },
        hasCachedData: true,
      })),
      fetchListing: jest.fn(() => listingDef.promise),
      fetchFolderChildren: jest.fn(() => foldersDef.promise),
      fetchTags: jest.fn(() => tagsDef.promise),
      fetchTagged: jest.fn(() => taggedDef.promise),
      fetchItem: jest.fn(() => detailDef.promise),
      writeFolderLayout: jest.fn(async () => ({ committed: true }) as never),
    });

    const apiClient = {
      GET: jest.fn(),
      PUT: jest.fn(async () => ({ response: new Response(null, { status: 204 }) })),
    } as unknown as OutpostApiClient;
    const runtime = createStaticWorkspaceRuntime({
      queryClient: qc,
      signedInSession: { apiClient },
      activeWorkspace: { stores: createTestMobileAppStores({ drive: driveStore }) },
    });

    const view = await render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={qc}>
          <DriveHooksProbe apiClient={apiClient} />
        </QueryClientProvider>
      </WorkspaceRuntimeProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('listing').props.children).toBe('CachedRoot.pdf');
        expect(screen.getByTestId('folders').props.children).toBe('CachedFolder');
        expect(screen.getByTestId('tags').props.children).toBe('Cached-tag:1');
        expect(screen.getByTestId('tagged').props.children).toBe('CachedTagged.md');
        expect(screen.getByTestId('detail').props.children).toBe('CachedDetail.pdf');
      });

      const seeded = qc.getQueryData<{ readonly pages: readonly DriveListing[] }>(
        driveQueryKeys.listing('folder', null, 'name', 'asc', false),
      );
      expect(seeded?.pages[0]?.has_more).toBe(false);
      expect(seeded?.pages[0]?.next_cursor).toBeNull();
      expect(driveStore.fetchListing).toHaveBeenCalledWith(
        expect.objectContaining({ view: 'folder', folderId: null, backgroundCacheWrite: true }),
      );
      expect(driveStore.fetchFolderChildren).toHaveBeenCalledWith(
        expect.objectContaining({ parentId: null, backgroundCacheWrite: true }),
      );
      expect(driveStore.fetchTags).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundCacheWrite: true }),
      );
      expect(driveStore.fetchTagged).toHaveBeenCalledWith(
        expect.objectContaining({ tag: 'work', backgroundCacheWrite: true }),
      );
      expect(driveStore.fetchItem).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'fil_det', backgroundCacheWrite: true }),
      );
      expect(apiClient.GET).not.toHaveBeenCalled();

      await act(async () => {
        listingDef.resolve(
          fetchOk({
            items: [makeItem('fil_l', 'LiveRoot.pdf')],
            breadcrumbs: [],
            has_more: false,
            next_cursor: null,
          }),
        );
        foldersDef.resolve(fetchOk([makeItem('fld_l', 'LiveFolder', { kind: 'folder' })]));
        tagsDef.resolve(fetchOk([{ path: 'work', count: 3 }]));
        taggedDef.resolve(
          fetchOk({
            items: [makeItem('fil_tl', 'LiveTagged.md')],
            next_cursor: null,
            has_more: false,
          }),
        );
        detailDef.resolve(fetchOk(makeItem('fil_det', 'LiveDetail.pdf')));
      });

      await waitFor(() => {
        expect(screen.getByTestId('listing').props.children).toBe('LiveRoot.pdf');
        expect(screen.getByTestId('folders').props.children).toBe('LiveFolder');
        expect(screen.getByTestId('tags').props.children).toBe('work:3');
        expect(screen.getByTestId('tagged').props.children).toBe('LiveTagged.md');
        expect(screen.getByTestId('detail').props.children).toBe('LiveDetail.pdf');
      });

      const invalidateSpy = jest.spyOn(qc, 'invalidateQueries');
      await setDriveFolderLayout(apiClient, 'fld_l', 'grid', false, {
        driveStore,
        queryClient: qc,
      });
      expect(driveStore.writeFolderLayout).toHaveBeenCalledWith('fld_l', 'grid');
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: driveQueryKeys.all });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('falls back to online-only apiClient when stores === null, never poisons QueryClient offline, seeds on null -> ready, and re-seeds on store swap via seedVersion', async () => {
    const onlineQc = newQc();
    const onlineApi = {
      GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
        if (url === '/api/v1/drive/items') {
          const foldersOnly = Boolean(opts?.params?.query?.folders_only);
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                foldersOnly
                  ? makeItem('fld_on', 'OnlineFolder', { kind: 'folder' })
                  : makeItem('fil_on', 'OnlineRoot.pdf'),
              ],
              breadcrumbs: [],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (url === '/api/v1/drive/tags') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [{ path: 'online', count: 1 }] },
          };
        }
        if (url === '/api/v1/drive/search') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [makeItem('fil_ton', 'OnlineTagged.md')],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (url === '/api/v1/drive/items/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: makeItem('fil_det', 'OnlineDetail.pdf'),
          };
        }
        throw new Error(`Unexpected GET ${url}`);
      }),
    } as unknown as OutpostApiClient;

    const onlineView = await render(
      <QueryClientProvider client={onlineQc}>
        <DriveHooksProbe apiClient={onlineApi} driveStore={null} />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByTestId('listing').props.children).toBe('OnlineRoot.pdf');
        expect(screen.getByTestId('folders').props.children).toBe('OnlineFolder');
        expect(screen.getByTestId('tags').props.children).toBe('online:1');
        expect(screen.getByTestId('tagged').props.children).toBe('OnlineTagged.md');
        expect(screen.getByTestId('detail').props.children).toBe('OnlineDetail.pdf');
      });
    } finally {
      await onlineView.unmount();
      onlineQc.clear();
    }

    // Offline with stores === null never poisons QueryClient; null -> storeA seeds immediately.
    onlineManager.setOnline(false);
    const offlineQc = newQc();
    const offlineApi = { GET: jest.fn() } as unknown as OutpostApiClient;
    const storeA = makeSeededDriveStore('StoreA');
    const offlineView = await render(
      <QueryClientProvider client={offlineQc}>
        <DriveHooksProbe apiClient={offlineApi} driveStore={null} />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => {
        expect(
          offlineQc.getQueryState(driveQueryKeys.listing('folder', null, 'name', 'asc', false))
            ?.status,
        ).toBe('error');
        expect(offlineQc.getQueryState(driveQueryKeys.item('fil_det'))?.status).toBe('error');
      });
      expect(
        offlineQc.getQueryData(driveQueryKeys.listing('folder', null, 'name', 'asc', false)),
      ).toBeUndefined();

      await offlineView.rerender(
        <QueryClientProvider client={offlineQc}>
          <DriveHooksProbe apiClient={offlineApi} driveStore={storeA} />
        </QueryClientProvider>,
      );
      await waitFor(() => {
        expect(screen.getByTestId('listing').props.children).toBe('StoreARoot.pdf');
        expect(screen.getByTestId('folders').props.children).toBe('StoreAFolder');
        expect(screen.getByTestId('tags').props.children).toBe('StoreA-tag:1');
        expect(screen.getByTestId('tagged').props.children).toBe('StoreATagged.md');
        expect(screen.getByTestId('detail').props.children).toBe('StoreADetail.pdf');
      });
      expect(offlineApi.GET).not.toHaveBeenCalled();
    } finally {
      await offlineView.unmount();
      offlineQc.clear();
    }

    // Workspace swap (emptyStoreA -> storeB) while fetches stay pending re-seeds via seedVersion.
    onlineManager.setOnline(true);
    const swapQc = newQc();
    const pending = () => new Promise<never>(() => undefined);
    const emptyA = makeMockDriveStore({
      readListing: jest.fn(async () => ({
        listing: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
        hasCachedData: false,
      })),
      readFolderChildren: jest.fn(async () => ({ items: [], hasCachedData: false })),
      readTags: jest.fn(async () => null),
      readTagged: jest.fn(async () => ({
        items: [],
        next_cursor: null,
        has_more: false,
        hasCachedData: false,
      })),
      readItem: jest.fn(async () => null),
      fetchListing: jest.fn(pending),
      fetchFolderChildren: jest.fn(pending),
      fetchTags: jest.fn(pending),
      fetchTagged: jest.fn(pending),
      fetchItem: jest.fn(pending),
    });
    const storeB = makeSeededDriveStore('StoreB', {
      fetchListing: jest.fn(pending),
      fetchFolderChildren: jest.fn(pending),
      fetchTags: jest.fn(pending),
      fetchTagged: jest.fn(pending),
      fetchItem: jest.fn(pending),
    });

    const swapView = await render(
      <QueryClientProvider client={swapQc}>
        <DriveHooksProbe apiClient={offlineApi} driveStore={emptyA} />
      </QueryClientProvider>,
    );
    try {
      await waitFor(() => expect(emptyA.readListing).toHaveBeenCalledTimes(1));
      await swapView.rerender(
        <QueryClientProvider client={swapQc}>
          <DriveHooksProbe apiClient={offlineApi} driveStore={storeB} />
        </QueryClientProvider>,
      );
      await waitFor(() => {
        expect(screen.getByTestId('listing').props.children).toBe('StoreBRoot.pdf');
        expect(screen.getByTestId('folders').props.children).toBe('StoreBFolder');
        expect(screen.getByTestId('tags').props.children).toBe('StoreB-tag:1');
        expect(screen.getByTestId('tagged').props.children).toBe('StoreBTagged.md');
        expect(screen.getByTestId('detail').props.children).toBe('StoreBDetail.pdf');
      });
    } finally {
      await swapView.unmount();
      swapQc.clear();
    }
  });

  it('evicts cached Drive item on live 404, preserves rich bulk fields on tagged fetches, and serves offline Recent/Starred + complete-tree empty folders end-to-end via real stores.drive', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const gate404 = createDeferred<void>();
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/drive/items/{id}') {
          await gate404.promise;
          return {
            response: new Response(null, { status: 404 }),
            error: { detail: 'Item not found' },
          };
        }
        if (url === '/api/v1/drive/search') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [makeItem('fil_rich', 'Budget.xlsx', { tags: ['finance', 'auto-tag'] })],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        throw new Error(`Unexpected GET ${url}`);
      }),
    } as unknown as OutpostApiClient;

    const { stores, teardown } = createRealDriveStores(cacheStore, apiClient);
    const qc = newQc();

    try {
      const recentFile = makeItem('fil_recent', 'RecentNote.md');
      const starredFile = makeItem('fil_starred', 'StarredSpec.pdf', { starred: true });
      const emptyFolder = makeItem('fld_empty', 'EmptyFolder', {
        kind: 'folder',
        path: 'EmptyFolder',
      });
      await stores.drive.upsertCachedItems([
        makeItem('fil_deleted', 'Ghost.pdf'),
        makeItem('fil_rich', 'Budget.xlsx', {
          mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          write_etag: '"we-rich-123"',
          tags: ['finance', 'auto-tag'],
          explicit_tags: ['finance'],
        }),
        recentFile,
        starredFile,
        emptyFolder,
      ]);
      await cacheStore.withTransaction(async (tx) => {
        const now = '2026-12-20T12:00:00.000Z';
        await writeCachedDriveTagsTx(tx, [{ path: 'finance', count: 1 }], now);
        await writeCachedDriveViewSnapshotTx(
          tx,
          'recent',
          false,
          { items: [recentFile], hasMore: false },
          now,
        );
        await writeCachedDriveViewSnapshotTx(
          tx,
          'starred',
          false,
          { items: [starredFile], hasMore: false },
          now,
        );
        await writeCachedDriveTreeMetaTx(
          tx,
          { complete: true, strategy: 'recursive', syncedAt: now, itemCount: 5 },
          now,
        );
      });

      function Probe() {
        const detail = useDriveItemDetailQuery({
          apiClient,
          itemId: 'fil_deleted',
          driveStore: stores.drive,
        });
        const tagged = useDriveTaggedQuery({
          apiClient,
          tag: 'finance',
          showHidden: false,
          sort: 'name',
          order: 'asc',
          driveStore: stores.drive,
        });
        const recent = useDriveListingQuery({
          apiClient: null,
          view: 'recent',
          folderId: null,
          sort: 'modified',
          order: 'desc',
          showHidden: false,
          driveStore: stores.drive,
          isOffline: true,
        });
        const starred = useDriveListingQuery({
          apiClient: null,
          view: 'starred',
          folderId: null,
          sort: 'name',
          order: 'asc',
          showHidden: false,
          driveStore: stores.drive,
          isOffline: true,
        });
        const emptyList = useDriveListingQuery({
          apiClient: null,
          view: 'folder',
          folderId: 'fld_empty',
          sort: 'name',
          order: 'asc',
          showHidden: false,
          driveStore: stores.drive,
          isOffline: true,
        });
        const emptySub = useDriveFolderChildrenQuery({
          apiClient: null,
          parentId: 'fld_empty',
          showHidden: false,
          driveStore: stores.drive,
          isOffline: true,
        });
        return (
          <View>
            <Text testID="detail-404">
              {detail.isError ? 'error' : (detail.data?.name ?? 'empty')}
            </Text>
            <Text testID="tagged-count">
              {String((tagged.data?.pages ?? []).reduce((n, p) => n + p.items.length, 0))}
            </Text>
            <Text testID="recent">
              {recent.data?.pages[0]?.items?.map((i) => i.name).join(',') ?? ''}
            </Text>
            <Text testID="starred">
              {starred.data?.pages[0]?.items?.map((i) => i.name).join(',') ?? ''}
            </Text>
            <Text testID="empty-folder">
              {emptyList.isSuccess
                ? `${emptyList.data.pages[0]?.breadcrumbs?.map((b) => b.name).join('/')}:${emptyList.data.pages[0]?.items?.length ?? -1}`
                : 'loading'}
            </Text>
            <Text testID="empty-sub">
              {emptySub.isSuccess ? String(emptySub.data.length) : 'loading'}
            </Text>
          </View>
        );
      }

      const view = await render(
        <QueryClientProvider client={qc}>
          <Probe />
        </QueryClientProvider>,
      );
      try {
        await waitFor(() => {
          expect(screen.getByTestId('detail-404').props.children).toBe('Ghost.pdf');
          expect(screen.getByTestId('tagged-count').props.children).toBe('1');
          expect(screen.getByTestId('recent').props.children).toBe('RecentNote.md');
          expect(screen.getByTestId('starred').props.children).toBe('StarredSpec.pdf');
          expect(screen.getByTestId('empty-folder').props.children).toBe('EmptyFolder:0');
          expect(screen.getByTestId('empty-sub').props.children).toBe('0');
        });
        gate404.resolve();
        await waitFor(() => expect(screen.getByTestId('detail-404').props.children).toBe('error'));
        expect(await stores.drive.readItem('fil_deleted')).toBeNull();
        expect(qc.getQueryData(driveQueryKeys.item('fil_deleted'))).toBeUndefined();

        const storedRich = await stores.drive.readItem('fil_rich');
        expect(storedRich?.write_etag).toBe('"we-rich-123"');
        expect(storedRich?.explicit_tags).toEqual(['finance']);
        expect(storedRich?.mime_type).toBe(
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
      } finally {
        await view.unmount();
      }
    } finally {
      qc.clear();
      await teardown();
      await cacheStore.close();
    }
  });

  it('migrates DriveOverlayPreview onto stores.drive (frame-1 seed, search-fallback merge, pagination past 100 items) and forwards driveStore through executeDriveMoveToTrash', async () => {
    const driver = createNodeSqliteDriver();
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });
    const durableStore = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver,
    });

    const folderItem = makeItem('fld_big', 'Archive', { kind: 'folder', path: 'Archive' });
    const bulkChildren = Array.from({ length: 103 }, (_, idx) => {
      const num = String(idx + 1).padStart(3, '0');
      return makeItem(`fil_${num}`, `File-${num}.txt`, {
        parent_id: 'fld_big',
        path: `Archive/File-${num}.txt`,
      });
    });
    const liveChild = makeItem('fil_live', 'LiveSignedContract.pdf', {
      parent_id: 'fld_big',
      path: 'Archive/LiveSignedContract.pdf',
    });

    const folderGate = createDeferred<void>();
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/drive/items') {
          await folderGate.promise;
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [bulkChildren[0]!, liveChild],
              breadcrumbs: [{ id: 'fld_big', name: 'Archive', hidden: false }],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        return {
          response: new Response(null, { status: 200 }),
          data: { items: [], has_more: false, next_cursor: null },
        };
      }),
    } as unknown as OutpostApiClient;

    const { stores, teardown } = createRealDriveStores(cacheStore, apiClient);
    const qc = newQc();

    try {
      await stores.drive.upsertCachedItems([folderItem, ...bulkChildren]);
      await upsertDriveSearchItems(cacheStore, [
        {
          itemId: 'fil_104',
          parentId: 'fld_big',
          kind: 'file',
          name: 'File-104.txt',
          path: 'Archive/File-104.txt',
          sizeBytes: 512,
          starred: false,
          hidden: false,
          tags: [],
          modifiedAt: '2026-12-20T10:00:00Z',
        },
        {
          itemId: 'fil_105',
          parentId: 'fld_big',
          kind: 'file',
          name: 'File-105.txt',
          path: 'Archive/File-105.txt',
          sizeBytes: 512,
          starred: false,
          hidden: false,
          tags: [],
          modifiedAt: '2026-12-20T10:00:00Z',
        },
      ]);

      // 1) Offline overlay merges bulk + search fallback and paginates past 100 without repeating page 1.
      const offlineView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={qc}>
              <DriveOverlayPreview
                item={folderItem}
                apiClient={null}
                driveStore={stores.drive}
                isOffline
                onClose={jest.fn()}
                onOpenNestedItem={jest.fn()}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      try {
        await waitFor(() => {
          expect(screen.getByTestId('drive-folder-overlay-list')).toBeTruthy();
          const data = qc.getQueryData<{ readonly pages: readonly DriveListing[] }>([
            'drive',
            'overlay-folder',
            'fld_big',
            false,
          ]);
          expect(data?.pages?.[0]?.items).toHaveLength(100);
        });
        await fireEvent(screen.getByTestId('drive-folder-overlay-list'), 'endReached');
        await waitFor(() => {
          const data = qc.getQueryData<{ readonly pages: readonly DriveListing[] }>([
            'drive',
            'overlay-folder',
            'fld_big',
            false,
          ]);
          expect(data?.pages).toHaveLength(2);
          expect(data?.pages[1]?.has_more).toBe(false);
          expect(data?.pages[1]?.items?.map((i) => i.name)).toEqual([
            'File-101.txt',
            'File-102.txt',
            'File-103.txt',
            'File-104.txt',
            'File-105.txt',
          ]);
        });
      } finally {
        await offlineView.unmount();
        qc.clear();
      }

      // 2) Online overlay paints immediately from stores.drive while HTTP is held, then reconciles.
      const onlineView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={qc}>
              <DriveOverlayPreview
                item={folderItem}
                apiClient={apiClient}
                driveStore={stores.drive}
                isOffline={false}
                onClose={jest.fn()}
                onOpenNestedItem={jest.fn()}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      try {
        await waitFor(() => expect(screen.getByText('File-001.txt')).toBeTruthy());
        expect(screen.queryByText('LiveSignedContract.pdf')).toBeNull();
        folderGate.resolve();
        await waitFor(() => expect(screen.getByText('LiveSignedContract.pdf')).toBeTruthy());
      } finally {
        await onlineView.unmount();
        qc.clear();
      }

      // 3) executeDriveMoveToTrash forwards driveStore for bulk-table causal ancestry resolution.
      const registry = createPendingChangesRegistry();
      registerDriveReplayRules(registry, { durableStore, cacheStore, driveStore: stores.drive });
      const queueEngine = createPendingChangesEngine({
        instanceUrl: 'https://demo.outpost.test',
        durableStore,
        cacheStore,
        registry,
        authSession: {
          state: { status: 'signed_out', reason: 'initial' },
          getAccessToken: async () => null,
          refreshSession: async () => ({ status: 'transient_error', error: new Error('offline') }),
          signOut: async () => undefined,
        },
      });
      await queueEngine.start();
      try {
        const anc = makeItem('fld_anc', 'Ancestor', { kind: 'folder', path: 'Ancestor' });
        const mid = makeItem('fld_mid', 'Middle', {
          kind: 'folder',
          parent_id: 'fld_anc',
          path: 'Ancestor/Middle',
        });
        await stores.drive.upsertCachedItems([anc, mid]);
        await cacheStore.withTransaction(async (tx) => {
          await tx.run('DELETE FROM drive_search_items WHERE item_id = ?', ['fld_mid']);
        });
        const created = await enqueueDriveFolderCreate(queueEngine, durableStore, {
          name: 'Leaf',
          parentId: 'fld_mid',
        });
        const moved = await executeDriveMoveToTrash([anc], {
          getLiveConnection: () => ({ apiClient: null, isOffline: true }),
          queryClient: qc,
          queueEngine,
          durableStore,
          driveStore: stores.drive,
          toastIdPrefix: 'drive-overlay-trash-test',
        });
        expect(moved).toBe(true);
        const trashRow = queueEngine
          .getSnapshot()
          .items.find((r) => r.action === 'drive.item.trash');
        expect(trashRow?.dependsOnIds).toContain(created.record.id);
      } finally {
        await queueEngine.stop();
      }
    } finally {
      qc.clear();
      await teardown();
      await cacheStore.close();
      await durableStore.close();
    }
  });

  it('keeps cached DriveOverlayPreview folder rows visible on 503, surfaces error view on 404, and avoids poisoning QueryClient offline when driveStore transitions null -> ready', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const folderItem = makeItem('fld_resilient', 'Specs', { kind: 'folder', path: 'Specs' });
    const cachedChild = makeItem('fil_cached_spec', 'Spec-14.md', {
      parent_id: 'fld_resilient',
      path: 'Specs/Spec-14.md',
    });

    let serverStatus = 503;
    let gate = createDeferred<void>();
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/drive/items') {
          await gate.promise;
          return {
            response: new Response(null, { status: serverStatus }),
            error: { detail: serverStatus === 404 ? 'Folder not found' : 'Service unavailable' },
          };
        }
        return {
          response: new Response(null, { status: 200 }),
          data: { items: [], has_more: false, next_cursor: null },
        };
      }),
    } as unknown as OutpostApiClient;

    const { stores, teardown } = createRealDriveStores(cacheStore, apiClient);

    try {
      await stores.drive.upsertCachedItems([folderItem, cachedChild]);

      // 1) Transient 503 falls back to cached folder listing instead of replacing it with an error screen.
      const qc503 = newQc();
      const view503 = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={qc503}>
              <DriveOverlayPreview
                item={folderItem}
                apiClient={apiClient}
                driveStore={stores.drive}
                isOffline={false}
                onClose={jest.fn()}
                onOpenNestedItem={jest.fn()}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      try {
        await waitFor(() => expect(screen.getByText('Spec-14.md')).toBeTruthy());
        gate.resolve();
        await waitFor(() =>
          expect(apiClient.GET).toHaveBeenCalledWith('/api/v1/drive/items', expect.anything()),
        );
        await waitFor(() => {
          expect(screen.getByText('Spec-14.md')).toBeTruthy();
          expect(screen.queryByTestId('drive-folder-overlay-error')).toBeNull();
        });
      } finally {
        await view503.unmount();
        qc503.clear();
      }

      // 2) Terminal 404 hides stale seeded rows and renders the folder error view.
      serverStatus = 404;
      gate = createDeferred<void>();
      const qc404 = newQc();
      const view404 = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={qc404}>
              <DriveOverlayPreview
                item={folderItem}
                apiClient={apiClient}
                driveStore={stores.drive}
                isOffline={false}
                onClose={jest.fn()}
                onOpenNestedItem={jest.fn()}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      try {
        await waitFor(() => expect(screen.getByText('Spec-14.md')).toBeTruthy());
        gate.resolve();
        await waitFor(() => {
          expect(screen.getByTestId('drive-folder-overlay-error')).toBeTruthy();
          expect(screen.queryByText('Spec-14.md')).toBeNull();
        });
      } finally {
        await view404.unmount();
        qc404.clear();
      }

      // 3) Offline with driveStore === null does NOT poison QueryClient, so null -> ready seeds immediately.
      const qcOffline = newQc();
      const renderOffline = (driveStore: DriveReadThroughStore | null) => (
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={qcOffline}>
              <DriveOverlayPreview
                item={folderItem}
                apiClient={null}
                driveStore={driveStore}
                isOffline
                onClose={jest.fn()}
                onOpenNestedItem={jest.fn()}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>
      );
      const viewOffline = await render(renderOffline(null));
      try {
        await waitFor(() => {
          expect(screen.getByTestId('drive-folder-overlay-error')).toBeTruthy();
        });
        expect(
          qcOffline.getQueryData(['drive', 'overlay-folder', 'fld_resilient', false]),
        ).toBeUndefined();

        await viewOffline.rerender(renderOffline(stores.drive));
        await waitFor(() => {
          expect(screen.getByText('Spec-14.md')).toBeTruthy();
          expect(screen.queryByTestId('drive-folder-overlay-error')).toBeNull();
        });
      } finally {
        await viewOffline.unmount();
        qcOffline.clear();
      }
    } finally {
      await teardown();
      await cacheStore.close();
    }
  });
});
