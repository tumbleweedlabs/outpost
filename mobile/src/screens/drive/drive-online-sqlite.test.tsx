import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  getCachedDriveItem,
  openCacheDatabase,
  upsertCachedDriveItems,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ThemeProvider } from '@/theme';

import { DriveOverlayPreview } from './DriveOverlayPreview';
import { DriveScreen } from './DriveScreen';
import type { DriveItem, DriveTag } from './drive-logic';
import {
  driveItemToCachedInput,
  driveQueryKeys,
  useDriveItemDetailQuery,
  useDriveTaggedQuery,
  useDriveTagsQuery,
  writeCachedDriveTagsToDb,
} from './drive-queries';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDriveItem(id: string, name: string, extra: Partial<DriveItem> = {}): DriveItem {
  return {
    id,
    kind: 'file',
    name,
    path: name,
    hidden: false,
    starred: false,
    size_bytes: 1024,
    modified_at: '2026-12-20T10:00:00Z',
    ...extra,
  };
}

describe('Online SQLite-first Mobile Drive reads (#1405)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-online-sqlite-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('paints Drive tags, tagged items (including nested tags), and item details immediately from cache.db while online with HTTP pending, then reconciles quietly', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const cachedTag: DriveTag = { path: 'work', count: 2 };
      const liveTag: DriveTag = { path: 'work', count: 3 };
      const cachedTaggedDirect = makeDriveItem('fil_direct', 'Quarterly.pdf', {
        tags: ['work'],
      });
      const cachedTaggedNested = makeDriveItem('fil_nested', 'Subproject.md', {
        tags: ['work/q4'],
      });
      const liveTagged = makeDriveItem('fil_live', 'FreshTagged.pdf', {
        tags: ['work'],
      });
      const cachedDetail = makeDriveItem('fil_detail', 'CachedSpec.pdf', {
        size_bytes: 2048,
      });
      const liveDetail = makeDriveItem('fil_detail', 'LiveSpec.pdf', {
        size_bytes: 4096,
      });

      await writeCachedDriveTagsToDb(cacheStore, [cachedTag]);
      await upsertCachedDriveItems(cacheStore, [
        driveItemToCachedInput(cachedTaggedDirect),
        driveItemToCachedInput(cachedTaggedNested),
        driveItemToCachedInput(cachedDetail),
      ]);

      const tagsGate = createDeferred<void>();
      const taggedGate = createDeferred<void>();
      const detailGate = createDeferred<void>();

      const apiClient = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/drive/tags') {
            await tagsGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [liveTag] },
            };
          }
          if (url === '/api/v1/drive/search') {
            await taggedGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: liveTagged.id,
                    name: liveTagged.name,
                    path: liveTagged.path,
                    kind: liveTagged.kind,
                    size_bytes: liveTagged.size_bytes,
                    modified_at: liveTagged.modified_at,
                    starred: false,
                    hidden: false,
                    tags: liveTagged.tags,
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/drive/items/{id}') {
            await detailGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: liveDetail,
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      function Probe() {
        const tags = useDriveTagsQuery(apiClient, { cacheStore, isOffline: false });
        const tagged = useDriveTaggedQuery({
          apiClient,
          tag: 'work',
          showHidden: false,
          sort: 'name',
          order: 'asc',
          cacheStore,
          isOffline: false,
        });
        const detail = useDriveItemDetailQuery({
          apiClient,
          itemId: 'fil_detail',
          cacheStore,
          isOffline: false,
        });

        const taggedNames = (tagged.data?.pages ?? [])
          .flatMap((p) => p.items)
          .map((item) => item.name)
          .join('|');

        return (
          <View>
            <Text testID="tag-summary">
              {tags.data?.[0] ? `${tags.data[0].path}:${tags.data[0].count}` : 'none'}
            </Text>
            <Text testID="tagged-names">{taggedNames || 'none'}</Text>
            <Text testID="detail-name">{detail.data?.name ?? 'none'}</Text>
          </View>
        );
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );

      try {
        // All 3 hooks paint immediately from cache.db while live HTTP calls are held pending.
        await waitFor(() => {
          expect(screen.getByTestId('tag-summary').props.children).toBe('work:2');
          expect(screen.getByTestId('tagged-names').props.children).toBe(
            'Quarterly.pdf|Subproject.md',
          );
          expect(screen.getByTestId('detail-name').props.children).toBe('CachedSpec.pdf');
        });

        // Release live HTTP responses: all 3 reconcile quietly to fresh server data.
        tagsGate.resolve();
        taggedGate.resolve();
        detailGate.resolve();

        await waitFor(() => {
          expect(screen.getByTestId('tag-summary').props.children).toBe('work:3');
          expect(screen.getByTestId('tagged-names').props.children).toBe('FreshTagged.pdf');
          expect(screen.getByTestId('detail-name').props.children).toBe('LiveSpec.pdf');
        });
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('evicts stale cached Drive item detail on live 404 and clears seeded QueryClient data', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const ghost = makeDriveItem('fil_deleted', 'Ghost.pdf');
      await upsertCachedDriveItems(cacheStore, [driveItemToCachedInput(ghost)]);

      const gate = createDeferred<void>();
      const apiClient = {
        GET: jest.fn(async () => {
          await gate.promise;
          return {
            response: new Response(null, { status: 404 }),
            error: { detail: 'Item not found' },
          };
        }),
      } as unknown as OutpostApiClient;

      function Probe() {
        const detail = useDriveItemDetailQuery({
          apiClient,
          itemId: 'fil_deleted',
          cacheStore,
          isOffline: false,
        });
        return (
          <Text testID="drive-detail-state">
            {detail.isError ? 'error' : (detail.data?.name ?? 'empty')}
          </Text>
        );
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByTestId('drive-detail-state').props.children).toBe('Ghost.pdf');
        });

        gate.resolve();
        await waitFor(() => {
          expect(screen.getByTestId('drive-detail-state').props.children).toBe('error');
        });

        expect(await getCachedDriveItem(cacheStore, 'fil_deleted')).toBeNull();
        expect(queryClient.getQueryData(driveQueryKeys.item('fil_deleted'))).toBeUndefined();
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('paints DriveOverlayPreview folder children immediately from drive_cached_items while online with HTTP pending, then reconciles quietly', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const folderItem = makeDriveItem('fld_overlay', 'Contracts', {
        kind: 'folder',
        path: 'Contracts',
      });
      const cachedChild = makeDriveItem('fil_cached_child', 'CachedContract.pdf', {
        parent_id: 'fld_overlay',
        path: 'Contracts/CachedContract.pdf',
      });
      const liveChild = makeDriveItem('fil_live_child', 'LiveSignedContract.pdf', {
        parent_id: 'fld_overlay',
        path: 'Contracts/LiveSignedContract.pdf',
      });

      await upsertCachedDriveItems(cacheStore, [
        driveItemToCachedInput(folderItem),
        driveItemToCachedInput(cachedChild),
      ]);

      const folderGate = createDeferred<void>();
      const apiClient = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/drive/items') {
            await folderGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [cachedChild, liveChild],
                breadcrumbs: [{ id: 'fld_overlay', name: 'Contracts', hidden: false }],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/me/capabilities') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                capabilities: [],
                features: { share_links: false },
                limits: { share_max_lifetime_hours: 720 },
              },
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], has_more: false, next_cursor: null },
          };
        }),
      } as unknown as OutpostApiClient;

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={queryClient}>
              <DriveOverlayPreview
                item={folderItem}
                apiClient={apiClient}
                cacheStore={cacheStore}
                isOffline={false}
                onClose={jest.fn()}
                onOpenNestedItem={jest.fn()}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        // Folder child from drive_cached_items paints immediately while live HTTP is pending.
        await waitFor(() => {
          expect(screen.getByText('CachedContract.pdf')).toBeTruthy();
        });
        expect(screen.queryByText('LiveSignedContract.pdf')).toBeNull();

        // Release live HTTP response: fresh child reconciles quietly.
        folderGate.resolve();
        await waitFor(() => {
          expect(screen.getByText('LiveSignedContract.pdf')).toBeTruthy();
        });
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('paints DriveScreen tags and tagged view immediately from cache.db while online with HTTP pending, then reconciles quietly', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const cachedTag: DriveTag = { path: 'design', count: 1 };
      const cachedDoc = makeDriveItem('fil_design_cached', 'CachedMockup.png', {
        tags: ['design'],
      });
      const liveDoc = makeDriveItem('fil_design_live', 'LiveFinalMockup.png', {
        tags: ['design'],
      });

      await writeCachedDriveTagsToDb(cacheStore, [cachedTag]);
      await upsertCachedDriveItems(cacheStore, [driveItemToCachedInput(cachedDoc)]);

      const tagsGate = createDeferred<void>();
      const taggedGate = createDeferred<void>();

      const apiClient = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/drive/tags') {
            await tagsGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [{ path: 'design', count: 2 }] },
            };
          }
          if (url === '/api/v1/drive/search') {
            await taggedGate.promise;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: liveDoc.id,
                    name: liveDoc.name,
                    path: liveDoc.path,
                    kind: liveDoc.kind,
                    size_bytes: liveDoc.size_bytes,
                    modified_at: liveDoc.modified_at,
                    starred: false,
                    hidden: false,
                    tags: liveDoc.tags,
                  },
                ],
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
                capabilities: [],
                features: { share_links: false },
                limits: { share_max_lifetime_hours: 720 },
              },
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
          };
        }),
      } as unknown as OutpostApiClient;

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={queryClient}>
              <DriveScreen apiClient={apiClient} cacheStore={cacheStore} isOffline={false} />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        // Open drawer and tap cached #design tag while live /api/v1/drive/tags is still held!
        await fireEvent.press(screen.getByTestId('drive-drawer-toggle'));
        await waitFor(() => {
          expect(screen.getByTestId('drive-drawer-tag-design')).toBeTruthy();
        });
        await fireEvent.press(screen.getByTestId('drive-drawer-tag-design'));

        // Cached tagged item paints immediately while live /api/v1/drive/search is held!
        await waitFor(() => {
          expect(screen.getByText('CachedMockup.png')).toBeTruthy();
        });
        expect(screen.queryByText('LiveFinalMockup.png')).toBeNull();

        tagsGate.resolve();
        taggedGate.resolve();

        await waitFor(() => {
          expect(screen.getByText('LiveFinalMockup.png')).toBeTruthy();
        });
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('preserves write_etag, mime_type, and explicit_tags in drive_cached_items when opening a Drive tag view online', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const richItem = makeDriveItem('fil_rich', 'Budget.xlsx', {
        mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        write_etag: '"we-rich-123"',
        tags: ['finance', 'auto-tag'],
        explicit_tags: ['finance'],
      });
      await upsertCachedDriveItems(cacheStore, [driveItemToCachedInput(richItem)]);

      const apiClient = {
        GET: jest.fn(async () => ({
          response: new Response(null, { status: 200 }),
          data: {
            items: [
              {
                id: 'fil_rich',
                name: 'Budget.xlsx',
                path: 'Budget.xlsx',
                kind: 'file',
                size_bytes: 1024,
                modified_at: '2026-12-20T10:00:00Z',
                starred: false,
                hidden: false,
                tags: ['finance', 'auto-tag'],
              },
            ],
            has_more: false,
            next_cursor: null,
          },
        })),
      } as unknown as OutpostApiClient;

      function Probe() {
        const tagged = useDriveTaggedQuery({
          apiClient,
          tag: 'finance',
          showHidden: false,
          sort: 'name',
          order: 'asc',
          cacheStore,
          isOffline: false,
        });
        const count = (tagged.data?.pages ?? []).reduce((sum, p) => sum + p.items.length, 0);
        return <Text testID="rich-count">{String(count)}</Text>;
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const view = await render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );

      try {
        await waitFor(() => {
          expect(apiClient.GET).toHaveBeenCalledTimes(1);
          expect(screen.getByTestId('rich-count').props.children).toBe('1');
        });
        const stored = await getCachedDriveItem<DriveItem>(cacheStore, 'fil_rich');
        expect(stored?.writeEtag).toBe('"we-rich-123"');
        expect(stored?.item.write_etag).toBe('"we-rich-123"');
        expect(stored?.item.explicit_tags).toEqual(['finance']);
        expect(stored?.item.mime_type).toBe(
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('paginates cached DriveOverlayPreview folders past 100 items cleanly without repeating page 1', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const folderItem = makeDriveItem('fld_big', 'Archive', {
        kind: 'folder',
        path: 'Archive',
      });
      const children: DriveItem[] = Array.from({ length: 105 }, (_, idx) => {
        const num = String(idx + 1).padStart(3, '0');
        return makeDriveItem(`fil_${num}`, `File-${num}.txt`, {
          parent_id: 'fld_big',
          path: `Archive/File-${num}.txt`,
        });
      });

      await upsertCachedDriveItems(cacheStore, [
        driveItemToCachedInput(folderItem),
        ...children.map(driveItemToCachedInput),
      ]);

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });

      const view = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={queryClient}>
              <DriveOverlayPreview
                item={folderItem}
                apiClient={null}
                cacheStore={cacheStore}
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
          const firstLoad = queryClient.getQueryData<{
            readonly pages: readonly { readonly items?: readonly DriveItem[] }[];
          }>(['drive', 'overlay-folder', 'fld_big', false]);
          expect(firstLoad?.pages?.[0]?.items).toHaveLength(100);
        });
        await fireEvent(screen.getByTestId('drive-folder-overlay-list'), 'endReached');

        await waitFor(() => {
          const cachedData = queryClient.getQueryData<{
            readonly pages: readonly {
              readonly items?: readonly DriveItem[];
              readonly has_more?: boolean;
            }[];
          }>(['drive', 'overlay-folder', 'fld_big', false]);
          expect(cachedData?.pages).toHaveLength(2);
          expect(cachedData?.pages[1]?.has_more).toBe(false);
        });
        const cachedData = queryClient.getQueryData<{
          readonly pages: readonly { readonly items?: readonly DriveItem[] }[];
        }>(['drive', 'overlay-folder', 'fld_big', false]);
        expect(cachedData?.pages).toHaveLength(2);
        expect(cachedData?.pages[0]?.items).toHaveLength(100);
        expect(cachedData?.pages[1]?.items).toHaveLength(5);
        expect(cachedData?.pages[1]?.items?.map((i) => i.name)).toEqual([
          'File-101.txt',
          'File-102.txt',
          'File-103.txt',
          'File-104.txt',
          'File-105.txt',
        ]);
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });
});
