import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient, type OutpostApiClient, type components } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type React from 'react';
import { Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  WorkspaceRuntimeProvider,
  createStaticWorkspaceRuntime,
  type CreateStaticWorkspaceRuntimeOptions,
} from '@/core';
import { DEFAULT_APP_PREFERENCES, type SessionTeardownCallback } from '@/core/runtime/app-stores';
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
  upsertCachedDriveItems,
  upsertDriveItemsFromListing,
  type CacheStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import {
  createMobileAppStores,
  type DriveReadThroughStore,
  type OfflineSearchStore,
} from '@/stores';
import { ThemeProvider } from '@/theme';

import { DriveFilePickerSheet } from './DriveFilePickerSheet';
import { DriveFolderPickerSheet } from './DriveSheets';
import { useDriveItemsByIdQuery } from './drive-offline';
import { clearDrivePickerMemory } from './drive-picker-memory';

type Item = components['schemas']['Item'];

const NOW = '2026-12-20T12:00:00Z';

function makeFolder(id: string, name: string, parentId?: string): Item {
  return {
    id,
    kind: 'folder',
    name,
    path: parentId ? `Projects/${name}` : name,
    hidden: false,
    starred: false,
    size_bytes: 0,
    ...(parentId ? { parent_id: parentId } : {}),
  };
}

function makeFile(id: string, name: string, sizeBytes: number, parentId?: string): Item {
  return {
    id,
    kind: 'file',
    name,
    path: parentId ? `Projects/${name}` : name,
    hidden: false,
    starred: false,
    size_bytes: sizeBytes,
    modified_at: NOW,
    ...(parentId ? { parent_id: parentId } : {}),
  };
}

async function seedBulkOnlyDriveItems(store: CacheStore, items: readonly Item[]): Promise<void> {
  await upsertCachedDriveItems(
    store,
    items.map((item) => ({
      itemId: item.id,
      parentId: item.parent_id ?? null,
      kind: item.kind,
      name: item.name,
      path: item.path,
      mimeType: item.mime_type ?? '',
      sizeBytes: item.size_bytes,
      starred: item.starred,
      hidden: item.hidden,
      modifiedAt: item.modified_at ?? '',
      etag: item.write_etag ?? null,
      writeEtag: item.write_etag ?? null,
      item,
    })),
  );
}

function createFakeDriveClient(options?: {
  readonly failCreateFolderMessage?: string;
  readonly holdCreateFolder?: () => Promise<void>;
}) {
  const root: Item[] = [
    makeFolder('fld_projects', 'Projects'),
    makeFile('itm_root_pdf', 'Receipt.pdf', 120_000),
    makeFile('itm_huge_zip', 'Archive.zip', 50 * 1024 * 1024),
  ];
  const projects: Item[] = [
    makeFolder('fld_invoices', 'Invoices', 'fld_projects'),
    makeFile('itm_q4', 'Q4-Plan.md', 4096, 'fld_projects'),
  ];
  const invoices: Item[] = [makeFile('itm_inv1', 'Invoice-01.pdf', 32_000, 'fld_invoices')];
  const foldersByParent = new Map<string, Item[]>([
    ['root', root],
    ['fld_projects', projects],
    ['fld_invoices', invoices],
  ]);
  const createdRequests: { name: string; parent_id?: string }[] = [];
  let createdSeq = 0;

  const fakeFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.pathname === '/api/v1/drive/items') {
      const parentId = url.searchParams.get('parent_id');
      const foldersOnly = url.searchParams.get('folders_only') === 'true';
      let items = [...(foldersByParent.get(parentId ?? 'root') ?? [])];
      if (foldersOnly) {
        items = items.filter((item) => item.kind === 'folder');
      }
      return new Response(
        JSON.stringify({ items, has_more: false, next_cursor: null, breadcrumbs: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'POST' && url.pathname === '/api/v1/drive/items/folders') {
      const rawBody = req ? await req.text() : typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(rawBody || '{}') as { name: string; parent_id?: string };
      createdRequests.push(body);
      if (options?.holdCreateFolder) {
        await options.holdCreateFolder();
      }
      if (options?.failCreateFolderMessage) {
        return new Response(JSON.stringify({ detail: options.failCreateFolderMessage }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      createdSeq += 1;
      const id = `fld_created_${createdSeq}`;
      const created = makeFolder(id, body.name, body.parent_id);
      const bucketKey = body.parent_id ?? 'root';
      const bucket = foldersByParent.get(bucketKey) ?? [];
      bucket.push(created);
      foldersByParent.set(bucketKey, bucket);
      foldersByParent.set(id, []);
      return new Response(JSON.stringify(created), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
  };

  return {
    apiClient: createOutpostClient({ baseUrl: 'https://outpost.example.test', fetch: fakeFetch }),
    createdRequests,
  };
}

const SAFE_AREA_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, bottom: 34, left: 0, right: 0 },
};

describe('DriveFolderPickerSheet and DriveFilePickerSheet', () => {
  let dir: string;
  let cacheStore: CacheStore;
  const storeTeardowns: (() => Promise<void>)[] = [];

  function createPickerRuntime(
    apiClient: OutpostApiClient | null,
    extra: CreateStaticWorkspaceRuntimeOptions = {},
  ) {
    const fallbackClient =
      apiClient ??
      ({
        GET: async () => {
          throw new Error('Offline picker test must not call network');
        },
      } as unknown as OutpostApiClient);
    const teardowns = new Set<SessionTeardownCallback>();
    const stores = createMobileAppStores({
      scope: { instanceUrl: 'https://outpost.example.test', familyId: 'fam_p', userId: 'usr_p' },
      storage: { cache: cacheStore },
      apiClient: fallbackClient,
      backgroundApiClient: fallbackClient,
      getCapabilities: () => [],
      httpTransport: {
        instanceUrl: 'https://outpost.example.test',
        getAccessToken: () => 'tok_p',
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
    storeTeardowns.push(async () => {
      for (const fn of teardowns) {
        await Promise.resolve(fn());
      }
      teardowns.clear();
    });
    return createStaticWorkspaceRuntime({
      ...extra,
      activeWorkspace: {
        stores,
        ...extra.activeWorkspace,
      },
    });
  }

  function renderWithStores(
    queryClient: QueryClient,
    apiClient: OutpostApiClient | null,
    element: React.ReactElement,
    runtimeOptions?: CreateStaticWorkspaceRuntimeOptions,
  ) {
    const runtime = createPickerRuntime(apiClient, runtimeOptions);
    return render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <WorkspaceRuntimeProvider runtime={runtime}>
            <QueryClientProvider client={queryClient}>{element}</QueryClientProvider>
          </WorkspaceRuntimeProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
  }

  beforeEach(async () => {
    clearDrivePickerMemory();
    onlineManager.setOnline(true);
    dir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-pickers-'));
    const opened = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    cacheStore = opened.store;
  });

  afterEach(async () => {
    onlineManager.setOnline(true);
    clearDrivePickerMemory();
    while (storeTeardowns.length > 0) {
      await storeTeardowns.pop()!();
    }
    await cacheStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('remembers the last destination folder per device in DriveFolderPickerSheet', async () => {
    const { apiClient } = createFakeDriveClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onConfirm = jest.fn();

    const first = await renderWithStores(
      queryClient,
      apiClient,
      <DriveFolderPickerSheet
        visible
        title="Save to Drive"
        confirmLabel="Save"
        apiClient={apiClient}
        cacheStore={cacheStore}
        showHidden={false}
        rememberLastDestination
        memoryKey="mail-save-to-drive"
        onConfirm={onConfirm}
        onDismiss={() => undefined}
      />,
    );

    await fireEvent.press(await screen.findByTestId('drive-folder-picker-folder-fld_projects'));
    await fireEvent.press(await screen.findByTestId('drive-folder-picker-folder-fld_invoices'));
    expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe('Invoices');
    await fireEvent.press(screen.getByTestId('drive-folder-picker-confirm'));
    expect(onConfirm).toHaveBeenCalledWith('fld_invoices');
    await first.unmount();

    // Even after clearing in-memory state (simulating app restart), cacheStore restores Invoices!
    clearDrivePickerMemory();
    const onConfirm2 = jest.fn();
    const second = await renderWithStores(
      queryClient,
      apiClient,
      <DriveFolderPickerSheet
        visible
        title="Save to Drive"
        confirmLabel="Save"
        apiClient={apiClient}
        cacheStore={cacheStore}
        showHidden={false}
        rememberLastDestination
        memoryKey="mail-save-to-drive"
        onConfirm={onConfirm2}
        onDismiss={() => undefined}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe('Invoices'),
    );
    await fireEvent.press(screen.getByTestId('drive-folder-picker-confirm'));
    expect(onConfirm2).toHaveBeenCalledWith('fld_invoices');
    await second.unmount();
    queryClient.clear();
  });

  it('browses folders, enforces maxFileBytes, and selects files in DriveFilePickerSheet', async () => {
    const { apiClient } = createFakeDriveClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onConfirm = jest.fn();

    const view = await renderWithStores(
      queryClient,
      apiClient,
      <DriveFilePickerSheet
        visible
        apiClient={apiClient}
        cacheStore={cacheStore}
        maxFileBytes={25 * 1024 * 1024}
        onConfirm={onConfirm}
        onDismiss={() => undefined}
      />,
    );

    expect(await screen.findByText('Receipt.pdf')).toBeTruthy();
    // Archive.zip exceeds 25 MiB cap and stays disabled.
    expect(
      screen.getByTestId('drive-file-picker-item-itm_huge_zip').props.accessibilityState?.disabled,
    ).toBe(true);

    await fireEvent.press(screen.getByTestId('drive-file-picker-item-itm_root_pdf'));
    await fireEvent.press(screen.getByTestId('drive-file-picker-item-fld_projects'));
    await fireEvent.press(await screen.findByTestId('drive-file-picker-item-itm_q4'));

    await fireEvent.press(screen.getByTestId('drive-file-picker-confirm'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm.mock.calls[0]![0].map((item: Item) => item.id)).toEqual([
      'itm_root_pdf',
      'itm_q4',
    ]);
    await view.unmount();
    queryClient.clear();
  });

  it('reads offline Drive items from cacheStore even when TanStack Query is offline (networkMode: always)', async () => {
    await upsertDriveItemsFromListing(cacheStore, [
      makeFile('itm_offline_1', 'BoardingPass.pdf', 88_000),
    ]);
    onlineManager.setOnline(false);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onConfirm = jest.fn();

    const view = await renderWithStores(
      queryClient,
      null,
      <DriveFilePickerSheet
        visible
        apiClient={null}
        cacheStore={cacheStore}
        isOffline
        onConfirm={onConfirm}
        onDismiss={() => undefined}
      />,
    );

    expect(await screen.findByText('BoardingPass.pdf')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-file-picker-item-itm_offline_1'));
    await fireEvent.press(screen.getByTestId('drive-file-picker-confirm'));
    expect(onConfirm.mock.calls[0]![0].map((item: Item) => item.id)).toEqual(['itm_offline_1']);
    await view.unmount();
    queryClient.clear();
  });

  it('creates a new folder inline inside DriveFolderPickerSheet, validates name, auto-navigates into it, and invalidates folder queries', async () => {
    const { apiClient, createdRequests } = createFakeDriveClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onConfirm = jest.fn();

    const view = await renderWithStores(
      queryClient,
      apiClient,
      <DriveFolderPickerSheet
        visible
        title="Save receipt.pdf to Drive"
        confirmLabel="Save"
        apiClient={apiClient}
        cacheStore={cacheStore}
        rememberLastDestination
        memoryKey="mail-save-to-drive"
        onConfirm={onConfirm}
        onDismiss={() => undefined}
        testID="mail-save-to-drive-picker"
      />,
    );

    // Navigate into Projects, then open inline New folder.
    await fireEvent.press(
      await screen.findByTestId('mail-save-to-drive-picker-folder-fld_projects'),
    );
    expect(screen.getByTestId('mail-save-to-drive-picker-current').props.children).toBe('Projects');

    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-new-folder-button'));
    expect(screen.getByTestId('mail-save-to-drive-picker-new-folder-form')).toBeTruthy();

    // Invalid name shows validation error and never posts.
    await fireEvent.changeText(
      screen.getByTestId('mail-save-to-drive-picker-new-folder-input'),
      'Bad/Name',
    );
    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-new-folder-submit'));
    expect(screen.getByTestId('mail-save-to-drive-picker-new-folder-error')).toHaveTextContent(
      'Names can’t contain / or \\.',
    );
    expect(createdRequests).toHaveLength(0);

    // Valid name creates the folder under Projects, closes the form, and navigates into it.
    await fireEvent.changeText(
      screen.getByTestId('mail-save-to-drive-picker-new-folder-input'),
      '  Q1 Receipts  ',
    );
    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-new-folder-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('mail-save-to-drive-picker-current').props.children).toBe(
        'Q1 Receipts',
      ),
    );
    expect(createdRequests).toEqual([{ name: 'Q1 Receipts', parent_id: 'fld_projects' }]);
    expect(screen.queryByTestId('mail-save-to-drive-picker-new-folder-form')).toBeNull();

    // Navigating back up shows the newly created folder in Projects because folder queries were invalidated.
    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-up'));
    expect(
      await screen.findByTestId('mail-save-to-drive-picker-folder-fld_created_1'),
    ).toBeTruthy();

    // Re-entering and confirming returns the new folder ID.
    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-folder-fld_created_1'));
    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-confirm'));
    expect(onConfirm).toHaveBeenCalledWith('fld_created_1');

    await view.unmount();
    queryClient.clear();
  });

  it('handles offline state and server errors cleanly for inline New folder in DriveFolderPickerSheet', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Offline / null client disables New folder cleanly.
    const offlineView = await renderWithStores(
      queryClient,
      null,
      <DriveFolderPickerSheet
        visible
        title="Move item"
        confirmLabel="Move"
        apiClient={null}
        onConfirm={() => undefined}
        onDismiss={() => undefined}
      />,
    );
    expect(
      screen.getByTestId('drive-folder-picker-new-folder-button').props.accessibilityState
        ?.disabled,
    ).toBe(true);
    await offlineView.unmount();

    // Server error surfaces inline and keeps the user in the current folder.
    const { apiClient } = createFakeDriveClient({
      failCreateFolderMessage: 'A folder with this name already exists.',
    });
    const errorView = await renderWithStores(
      queryClient,
      apiClient,
      <DriveFolderPickerSheet
        visible
        title="Move item"
        confirmLabel="Move"
        apiClient={apiClient}
        onConfirm={() => undefined}
        onDismiss={() => undefined}
      />,
    );

    await fireEvent.press(screen.getByTestId('drive-folder-picker-new-folder-button'));
    await fireEvent.changeText(
      screen.getByTestId('drive-folder-picker-new-folder-input'),
      'Projects',
    );
    await fireEvent.press(screen.getByTestId('drive-folder-picker-new-folder-submit'));

    expect(await screen.findByTestId('drive-folder-picker-new-folder-error')).toHaveTextContent(
      'A folder with this name already exists.',
    );
    expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe('All files');

    await errorView.unmount();
    queryClient.clear();
  });

  it('disables Up and folder navigation while creating a folder and disables New folder when reachability is offline', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 1. Live apiClient + reachability 'offline' disables New folder cleanly.
    const { apiClient: liveClient } = createFakeDriveClient();
    const offlineReachView = await renderWithStores(
      queryClient,
      liveClient,
      <DriveFolderPickerSheet
        visible
        title="Save to Drive"
        confirmLabel="Save"
        apiClient={liveClient}
        onConfirm={() => undefined}
        onDismiss={() => undefined}
      />,
      { reachability: { status: 'offline', lastReachableAt: null, reason: 'network_offline' } },
    );
    expect(
      screen.getByTestId('drive-folder-picker-new-folder-button').props.accessibilityState
        ?.disabled,
    ).toBe(true);
    await offlineReachView.unmount();

    // 2. While folder creation is in flight, Up button and folder rows are disabled so trail cannot drift.
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const { apiClient: heldClient } = createFakeDriveClient({
      holdCreateFolder: () => createGate,
    });

    const view = await renderWithStores(
      queryClient,
      heldClient,
      <DriveFolderPickerSheet
        visible
        title="Move item"
        confirmLabel="Move"
        apiClient={heldClient}
        onConfirm={() => undefined}
        onDismiss={() => undefined}
      />,
    );

    await fireEvent.press(await screen.findByTestId('drive-folder-picker-folder-fld_projects'));
    expect(await screen.findByTestId('drive-folder-picker-folder-fld_invoices')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('drive-folder-picker-new-folder-button'));
    await fireEvent.changeText(
      screen.getByTestId('drive-folder-picker-new-folder-input'),
      'Archive',
    );
    fireEvent.press(screen.getByTestId('drive-folder-picker-new-folder-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('drive-folder-picker-up').props.accessibilityState?.disabled).toBe(
        true,
      ),
    );
    expect(
      screen.getByTestId('drive-folder-picker-folder-fld_invoices').props.accessibilityState
        ?.disabled,
    ).toBe(true);

    // Tapping Up while creating must not navigate away from Projects.
    await fireEvent.press(screen.getByTestId('drive-folder-picker-up'));
    expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe('Projects');

    releaseCreate();
    await waitFor(() =>
      expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe('Archive'),
    );

    await view.unmount();
    queryClient.clear();
  });

  it('filters files via SingleLineSearchInput in DriveFilePickerSheet without lineHeight/vertical-padding drift', async () => {
    const { apiClient } = createFakeDriveClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = await renderWithStores(
      queryClient,
      apiClient,
      <DriveFilePickerSheet
        visible
        apiClient={apiClient}
        cacheStore={cacheStore}
        onConfirm={() => undefined}
        onDismiss={() => undefined}
      />,
    );

    expect(await screen.findByText('Receipt.pdf')).toBeTruthy();
    const searchInput = screen.getByTestId('drive-file-picker-search');
    expect(searchInput.props.multiline).toBe(false);
    // SingleLineSearchInput strips lineHeight and vertical padding so placeholder & text stay vertically aligned.
    const flattened = Object.assign(
      {},
      ...(Array.isArray(searchInput.props.style)
        ? searchInput.props.style.flat().filter(Boolean)
        : [searchInput.props.style]),
    ) as Record<string, unknown>;
    expect(flattened.lineHeight).toBeUndefined();
    expect(flattened.paddingTop).toBe(0);
    expect(flattened.paddingBottom).toBe(0);

    await fireEvent.changeText(searchInput, 'Receipt');
    expect(screen.getByText('Receipt.pdf')).toBeTruthy();
    expect(screen.queryByText('Projects')).toBeNull();

    await fireEvent.press(screen.getByTestId('drive-file-picker-clear-search'));
    expect(screen.getByText('Projects')).toBeTruthy();

    await view.unmount();
    queryClient.clear();
  });

  it('useDriveItemsByIdQuery reads richer bulk rows + search fallback via stores.drive.readItemsByIds and refreshes live items via stores.drive.fetchItem (with online-only fallback when driveStore is null)', async () => {
    const bulkRichItem: Item = {
      ...makeFile('itm_bulk_rich', 'Contract.pdf', 12_345),
      mime_type: 'application/pdf',
      write_etag: 'etag_bulk_v1',
      explicit_tags: ['legal'],
      tags: ['legal'],
    };
    const searchOnlyItem = makeFile('itm_search_only', 'SearchMemo.txt', 512);
    await seedBulkOnlyDriveItems(cacheStore, [bulkRichItem]);
    await upsertDriveItemsFromListing(cacheStore, [searchOnlyItem]);

    function Probe(props: {
      readonly ids: readonly string[];
      readonly apiClient: OutpostApiClient | null;
      readonly driveStore?: DriveReadThroughStore | null;
      readonly isOffline: boolean;
    }) {
      const query = useDriveItemsByIdQuery({
        listKey: 'offline-items',
        ids: props.ids,
        fallback: (id) => makeFile(id, `Fallback ${id}`, 0),
        apiClient: props.apiClient,
        ...(props.driveStore !== undefined ? { driveStore: props.driveStore } : {}),
        isOffline: props.isOffline,
        enabled: true,
      });
      return <Text testID="probe-data">{JSON.stringify(query.data ?? null)}</Text>;
    }

    // 1. Offline: defaults to workspace stores.drive.readItemsByIds (no cacheStore prop needed),
    // returning richer bulk fields (write_etag, explicit_tags) + search fallback + fallback(id).
    const offlineQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const offlineView = await renderWithStores(
      offlineQc,
      null,
      <Probe
        ids={['itm_bulk_rich', 'itm_search_only', 'itm_missing']}
        apiClient={null}
        isOffline
      />,
    );
    await waitFor(() => {
      const raw = screen.getByTestId('probe-data').props.children as string;
      const parsed = JSON.parse(raw) as Item[] | null;
      expect(parsed?.map((i) => i.id)).toEqual(['itm_bulk_rich', 'itm_search_only', 'itm_missing']);
      expect(parsed?.[0]?.write_etag).toBe('etag_bulk_v1');
      expect(parsed?.[0]?.explicit_tags).toEqual(['legal']);
      expect(parsed?.[1]?.name).toBe('SearchMemo.txt');
      expect(parsed?.[2]?.name).toBe('Fallback itm_missing');
    });
    await offlineView.unmount();
    offlineQc.clear();

    // 2. Online with stores.drive: useSeedQueryFromCache paints cached SQLite rows before HTTP
    // resolves, then stores.drive.fetchItem swaps in the live refresh (falling back to cached row
    // on 503 and to fallback(id) on confirmed 404 eviction).
    let releaseLiveFetch!: () => void;
    const liveFetchGate = new Promise<void>((resolve) => {
      releaseLiveFetch = resolve;
    });
    const liveRefreshed: Item = {
      ...bulkRichItem,
      name: 'Contract-v2.pdf',
      write_etag: 'etag_live_v2',
    };
    const fakeFetch: typeof fetch = async (input) => {
      await liveFetchGate;
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/drive/items/itm_bulk_rich') {
        expect(url.searchParams.get('show_hidden')).toBe('true');
        return new Response(JSON.stringify(liveRefreshed), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.pathname === '/api/v1/drive/items/itm_search_only') {
        return new Response(JSON.stringify({ detail: 'Temporary outage' }), {
          status: 503,
          headers: { 'content-type': 'application/problem+json' },
        });
      }
      if (url.pathname === '/api/v1/drive/items/itm_deleted') {
        return new Response(JSON.stringify({ detail: 'Not found' }), {
          status: 404,
          headers: { 'content-type': 'application/problem+json' },
        });
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };
    await seedBulkOnlyDriveItems(cacheStore, [makeFile('itm_deleted', 'Deleted.pdf', 100)]);
    const onlineClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fakeFetch,
    });
    const onlineQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onlineView = await renderWithStores(
      onlineQc,
      onlineClient,
      <Probe
        ids={['itm_bulk_rich', 'itm_search_only', 'itm_deleted']}
        apiClient={onlineClient}
        isOffline={false}
      />,
    );

    // Before HTTP resolves, frame-1 cache seeding renders cached SQLite rows immediately.
    await waitFor(() => {
      const raw = screen.getByTestId('probe-data').props.children as string;
      const parsed = JSON.parse(raw) as Item[] | null;
      expect(parsed?.map((i) => i.name)).toEqual(['Contract.pdf', 'SearchMemo.txt', 'Deleted.pdf']);
      expect(parsed?.[0]?.write_etag).toBe('etag_bulk_v1');
    });

    // Release HTTP and assert live refresh / 503 fallback / 404 eviction swap in cleanly.
    releaseLiveFetch();
    await waitFor(() => {
      const raw = screen.getByTestId('probe-data').props.children as string;
      const parsed = JSON.parse(raw) as Item[] | null;
      expect(parsed?.map((i) => i.name)).toEqual([
        'Contract-v2.pdf',
        'SearchMemo.txt',
        'Fallback itm_deleted',
      ]);
      expect(parsed?.[0]?.write_etag).toBe('etag_live_v2');
    });
    await onlineView.unmount();
    onlineQc.clear();

    // 3. Online with driveStore: null falls back cleanly to online-only apiClient without cache.
    const noStoreQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const noStoreView = await renderWithStores(
      noStoreQc,
      onlineClient,
      <Probe
        ids={['itm_bulk_rich']}
        apiClient={onlineClient}
        driveStore={null}
        isOffline={false}
      />,
    );
    await waitFor(() => {
      const raw = screen.getByTestId('probe-data').props.children as string;
      const parsed = JSON.parse(raw) as Item[] | null;
      expect(parsed?.map((i) => i.name)).toEqual(['Contract-v2.pdf']);
    });
    await noStoreView.unmount();
    noStoreQc.clear();
  });

  it('DriveFolderPickerSheet browses offline folders via stores.drive.readFolderChildren (bulk + search fallback, respecting showHidden) and passes driveStore to enqueueDriveFolderCreate', async () => {
    const durableStore = await openDurableDatabase({
      dbPath: path.join(dir, 'durable.db'),
      driver: createNodeSqliteDriver(),
    });
    const registry = createPendingChangesRegistry();
    registerDriveReplayRules(registry, { durableStore });
    const queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.test',
      durableStore,
      cacheStore,
      registry,
      authSession: {
        state: {
          status: 'signed_in',
          instanceUrl: 'https://outpost.example.test',
          familyId: 'fam_p',
          userId: 'usr_p',
          protocolStatus: 'compatible',
          capabilities: [],
        },
        getAccessToken: async () => 'tok_p',
        refreshSession: async () => ({
          status: 'ok',
          accessToken: 'tok_p',
          accessExpiresAt: '2026-12-20T12:00:00Z',
        }),
        signOut: async () => undefined,
      },
      fetchImpl: async () => new Response(null, { status: 503 }),
    });
    await queueEngine.start();

    // Seed an offline-queued root folder, a bulk-only cached subfolder under it, a search-only
    // grandchild folder, and a hidden folder so both tables and causal ancestry are exercised.
    const rootQueued = await enqueueDriveFolderCreate(queueEngine, durableStore, {
      name: 'Queued Root',
      parentId: null,
    });
    const bulkMidFolder = makeFolder('fld_bulk_mid', 'Bulk Mid', rootQueued.localFolderId);
    const hiddenFolder: Item = {
      ...makeFolder('fld_hidden', '.SecretFolder'),
      hidden: true,
    };
    const searchLeafFolder = makeFolder('fld_search_leaf', 'Search Leaf', 'fld_bulk_mid');
    await seedBulkOnlyDriveItems(cacheStore, [bulkMidFolder, hiddenFolder]);
    await upsertDriveItemsFromListing(cacheStore, [searchLeafFolder]);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onConfirm = jest.fn();

    try {
      const view = await renderWithStores(
        queryClient,
        null,
        <DriveFolderPickerSheet
          visible
          title="Move item"
          confirmLabel="Move"
          apiClient={null}
          showHidden={false}
          isOffline
          queueEngine={queueEngine}
          durableStore={durableStore}
          onConfirm={onConfirm}
          onDismiss={() => undefined}
        />,
      );

      // Root shows the queued folder and hides .SecretFolder.
      await fireEvent.press(
        await screen.findByTestId(`drive-folder-picker-folder-${rootQueued.localFolderId}`),
      );
      expect(screen.queryByTestId('drive-folder-picker-folder-fld_hidden')).toBeNull();

      // Inside Queued Root, stores.drive.readFolderChildren finds bulk-only fld_bulk_mid!
      await fireEvent.press(await screen.findByTestId('drive-folder-picker-folder-fld_bulk_mid'));

      // Inside fld_bulk_mid, includeSearchFallback: true finds search-only fld_search_leaf!
      expect(await screen.findByTestId('drive-folder-picker-folder-fld_search_leaf')).toBeTruthy();

      // Creating a new offline folder inside fld_bulk_mid passes driveStore to enqueueDriveFolderCreate
      // so causal ancestry walks fld_bulk_mid -> rootQueued.localFolderId in drive_cached_items.
      await fireEvent.press(screen.getByTestId('drive-folder-picker-new-folder-button'));
      await fireEvent.changeText(
        screen.getByTestId('drive-folder-picker-new-folder-input'),
        'Offline Child',
      );
      await fireEvent.press(screen.getByTestId('drive-folder-picker-new-folder-submit'));

      await waitFor(() =>
        expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe(
          'Offline Child',
        ),
      );

      const queuedItems = queueEngine.getSnapshot().items;
      const childRecord = queuedItems.find((row) => row.displayLabel?.includes('Offline Child'));
      expect(childRecord).toBeDefined();
      expect(childRecord?.dependsOnIds).toContain(rootQueued.record.id);

      await view.unmount();
    } finally {
      queueEngine.stop();
      queryClient.clear();
      await durableStore.close();
    }
  });

  it('DriveFilePickerSheet browses offline folders via stores.drive.readListing (bulk + search fallback) and searches offline via stores.search.searchDrive without cacheStore prop', async () => {
    const bulkFolder = makeFolder('fld_bulk_docs', 'Bulk Docs');
    const bulkFile: Item = {
      ...makeFile('itm_bulk_budget', 'Annual-Budget.xlsx', 42_000),
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      write_etag: 'etag_budget_1',
    };
    const searchChildFile: Item = {
      ...makeFile('itm_search_receipt', '2026-Q4-Receipt.pdf', 18_000, 'fld_bulk_docs'),
      path: 'Bulk Docs/2026-Q4-Receipt.pdf',
      tags: ['taxes'],
    };
    const hiddenFile: Item = {
      ...makeFile('itm_hidden_secret', '.SecretTax.pdf', 9_000),
      hidden: true,
      tags: ['taxes'],
    };

    await seedBulkOnlyDriveItems(cacheStore, [bulkFolder, bulkFile, hiddenFile]);
    await upsertDriveItemsFromListing(cacheStore, [searchChildFile, hiddenFile]);
    onlineManager.setOnline(false);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onConfirm = jest.fn();

    const view = await renderWithStores(
      queryClient,
      null,
      <DriveFilePickerSheet
        visible
        apiClient={null}
        isOffline
        showHidden={false}
        onConfirm={onConfirm}
        onDismiss={() => undefined}
      />,
    );

    // Offline root browsing reads drive_cached_items via stores.drive.readListing (no cacheStore prop).
    expect(await screen.findByText('Bulk Docs')).toBeTruthy();
    expect(await screen.findByText('Annual-Budget.xlsx')).toBeTruthy();
    expect(screen.queryByText('.SecretTax.pdf')).toBeNull();

    // Opening bulk-only folder merges search-only child via includeSearchFallback: true.
    await fireEvent.press(screen.getByTestId('drive-file-picker-item-fld_bulk_docs'));
    expect(await screen.findByText('2026-Q4-Receipt.pdf')).toBeTruthy();

    // Typing an FTS5 tag query ("taxes") runs stores.search.searchDrive and surfaces the match
    // while keeping hidden files excluded.
    await fireEvent.press(screen.getByTestId('drive-file-picker-up'));
    await fireEvent.changeText(screen.getByTestId('drive-file-picker-search'), 'taxes');
    expect(await screen.findByText('2026-Q4-Receipt.pdf')).toBeTruthy();
    expect(screen.queryByText('.SecretTax.pdf')).toBeNull();

    await fireEvent.press(screen.getByTestId('drive-file-picker-item-itm_search_receipt'));
    await fireEvent.press(screen.getByTestId('drive-file-picker-confirm'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm.mock.calls[0]![0].map((item: Item) => item.id)).toEqual([
      'itm_search_receipt',
    ]);

    await view.unmount();
    queryClient.clear();

    // Explicit searchStore prop override is respected and preserves mediaType -> mime_type.
    const searchDrive = jest.fn<
      ReturnType<OfflineSearchStore['searchDrive']>,
      Parameters<OfflineSearchStore['searchDrive']>
    >(async () => [
      {
        itemId: 'itm_override',
        parentId: null,
        kind: 'file',
        name: 'OverrideHit.pdf',
        path: 'OverrideHit.pdf',
        extension: 'pdf',
        mediaType: 'application/pdf',
        sizeBytes: 1024,
        starred: false,
        hidden: false,
        tags: [],
        modifiedAt: NOW,
        etag: null,
        rank: -1,
      },
    ]);
    const overrideSearchStore = { searchDrive } as unknown as OfflineSearchStore;
    const overrideConfirm = jest.fn();
    const overrideQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const overrideView = await renderWithStores(
      overrideQc,
      null,
      <DriveFilePickerSheet
        visible
        apiClient={null}
        isOffline
        searchStore={overrideSearchStore}
        onConfirm={overrideConfirm}
        onDismiss={() => undefined}
      />,
    );
    await fireEvent.changeText(screen.getByTestId('drive-file-picker-search'), 'override');
    expect(await screen.findByText('OverrideHit.pdf')).toBeTruthy();
    expect(searchDrive).toHaveBeenCalledWith('override', { limit: 100, includeHidden: false });
    await fireEvent.press(screen.getByTestId('drive-file-picker-item-itm_override'));
    await fireEvent.press(screen.getByTestId('drive-file-picker-confirm'));
    expect(overrideConfirm).toHaveBeenCalledTimes(1);
    expect(overrideConfirm.mock.calls[0]![0]).toEqual([
      expect.objectContaining({
        id: 'itm_override',
        name: 'OverrideHit.pdf',
        mime_type: 'application/pdf',
      }),
    ]);
    await overrideView.unmount();
    overrideQc.clear();
  });
});
