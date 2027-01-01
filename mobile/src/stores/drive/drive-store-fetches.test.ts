/** @jest-environment node */
import { createOutpostClient } from '@outpost/api-client';

import {
  DriveRequestError,
  type DriveItem,
  type DriveListing,
  type DriveSearchHit,
  type DriveTag,
} from '../../drive';
import { serializeCacheFtsWrite } from '../../storage/cache-db';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import {
  DRIVE_FOLDER_CHILDREN_MAX_PAGES,
  createDriveFetchOperations,
  createDriveWriteOrderTracker,
  evictDriveSubtreeInTx,
  isDriveFolderListedFromStore,
  isDriveFoldersOnlyListedFromStore,
  readDriveFolderChildrenFromStore,
  readDriveFolderLayoutFromStore,
  readDriveItemFromStore,
  readDriveListingFromStore,
  readDriveTaggedFromStore,
  readDriveTagsFromStore,
  reconcileDriveBulkTreeTx,
  runDriveFtsTransaction,
  upsertDriveBulkAndSearchItemsTx,
  writeCachedDriveViewSnapshotTx,
  type DriveFetchOperations,
  type DriveWriteOrderTracker,
} from './index';

function jsonResponse(
  body: unknown,
  init?: { readonly status?: number; readonly headers?: Record<string, string> },
): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
}

function makeDriveItem(
  overrides: Partial<DriveItem> & Pick<DriveItem, 'id' | 'name' | 'path'>,
): DriveItem {
  return {
    kind: 'file',
    hidden: false,
    starred: false,
    size_bytes: 256,
    modified_at: '2026-04-10T12:00:00.000Z',
    ...overrides,
  };
}

function makeSearchHit(
  overrides: Partial<DriveSearchHit> & Pick<DriveSearchHit, 'id' | 'name' | 'path'>,
): DriveSearchHit {
  return {
    kind: 'file',
    hidden: false,
    in_trash: false,
    media_category: 'other',
    name_highlight: { text: overrides.name, spans: null },
    path_highlight: { text: overrides.path, spans: null },
    starred: false,
    size_bytes: 128,
    modified_at: '2026-04-10T12:00:00.000Z',
    tags: [],
    ...overrides,
  };
}

interface DriveFetchHarness {
  readonly env: StoreCoreTestContext;
  readonly fetches: DriveFetchOperations;
  readonly writeOrder: DriveWriteOrderTracker;
  readonly fgRequests: URL[];
  readonly bgRequests: URL[];
  readonly backgroundErrors: unknown[];
  readonly tombstoneNotifications: (readonly string[])[];
  setHandler(
    fn: (
      url: URL,
      init: RequestInit | undefined,
      client: 'fg' | 'bg',
    ) => Promise<Response> | Response,
  ): void;
}

async function createDriveFetchHarness(options?: {
  readonly onTransactionStart?: (txNumber: number) => void;
  readonly writeOrderMaxEntries?: number;
}): Promise<DriveFetchHarness> {
  const fgRequests: URL[] = [];
  const bgRequests: URL[] = [];
  const backgroundErrors: unknown[] = [];
  const tombstoneNotifications: (readonly string[])[] = [];

  let handler: (
    url: URL,
    init: RequestInit | undefined,
    client: 'fg' | 'bg',
  ) => Promise<Response> | Response = (url) => {
    throw new Error(`Unhandled test HTTP request: ${url.toString()}`);
  };

  const makeFetch = (client: 'fg' | 'bg'): typeof fetch => {
    return async (input, init) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      (client === 'fg' ? fgRequests : bgRequests).push(parsed);
      return handler(parsed, init, client);
    };
  };

  const env = await createStoreCoreTestContext({
    fetchImpl: makeFetch('fg'),
    onTransactionStart: options?.onTransactionStart,
    coreBundleOptions: {
      onBackgroundError: (error) => {
        backgroundErrors.push(error);
      },
    },
  });

  const apiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'fg-token' },
    fetch: makeFetch('fg'),
  });
  const backgroundApiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'bg-token' },
    fetch: makeFetch('bg'),
  });

  const writeOrder = createDriveWriteOrderTracker(
    options?.writeOrderMaxEntries !== undefined
      ? { maxEntries: options.writeOrderMaxEntries }
      : undefined,
  );
  const fetches = createDriveFetchOperations({
    core: env.core,
    apiClient,
    backgroundApiClient,
    writeOrder,
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
    onDriveTombstones: (deletedIds) => {
      tombstoneNotifications.push([...deletedIds]);
    },
  });

  return {
    env,
    fetches,
    writeOrder,
    fgRequests,
    bgRequests,
    backgroundErrors,
    tombstoneNotifications,
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('Drive store Instance fetch-and-cache operations (#1739)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(options?: {
    readonly onTransactionStart?: (txNumber: number) => void;
    readonly writeOrderMaxEntries?: number;
  }): Promise<DriveFetchHarness> {
    const h = await createDriveFetchHarness(options);
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.cleanup();
    }
  });

  describe('fetchListing & fetchTags', () => {
    it('fetches folder, Recent, and Starred listings, caches bulk+FTS+page-1 metadata, resets folder_layout when omitted, selects fg/bg clients, and parses latestSeq', async () => {
      const { env, fetches, fgRequests, bgRequests, setHandler } = await setup();

      const folderItem = makeDriveItem({
        id: 'f_docs',
        kind: 'folder',
        name: 'Docs',
        path: '/Docs',
        size_bytes: 0,
      });
      const fileInFolder = makeDriveItem({
        id: 'd_spec',
        kind: 'file',
        parent_id: 'f_docs',
        name: 'spec.pdf',
        path: '/Docs/spec.pdf',
        mime_type: 'application/pdf',
        write_etag: '"etag-spec-1"',
        starred: true,
        tags: ['#project'],
      });
      const recentFile = makeDriveItem({
        id: 'd_recent',
        kind: 'file',
        name: 'recent.txt',
        path: '/recent.txt',
        modified_at: '2026-04-12T08:00:00.000Z',
      });
      const recentPage2File = makeDriveItem({
        id: 'd_recent_p2',
        kind: 'file',
        name: 'recent-p2.txt',
        path: '/recent-p2.txt',
        modified_at: '2026-04-11T08:00:00.000Z',
      });

      let docsLayout: 'grid' | undefined = 'grid';

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items') {
          const view = url.searchParams.get('view');
          const parentId = url.searchParams.get('parent_id');
          const cursor = url.searchParams.get('cursor');
          if (view === 'folder' && parentId === 'f_docs') {
            const page: DriveListing = {
              items: [fileInFolder],
              breadcrumbs: [{ id: 'f_docs', name: 'Docs', hidden: false }],
              ...(docsLayout ? { folder_layout: docsLayout } : {}),
              has_more: false,
              next_cursor: null,
            };
            return jsonResponse(page, { headers: { 'X-Outpost-Latest-Seq': '201' } });
          }
          if (view === 'recent') {
            if (cursor === 'cur_r2') {
              return jsonResponse(
                {
                  items: [recentPage2File],
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                } satisfies DriveListing,
                { headers: { 'X-Outpost-Latest-Seq': '204' } },
              );
            }
            const page: DriveListing = {
              items: [recentFile],
              breadcrumbs: [],
              has_more: true,
              next_cursor: 'cur_r2',
            };
            return jsonResponse(page, { headers: { 'X-Outpost-Latest-Seq': '202' } });
          }
          if (view === 'starred') {
            const page: DriveListing = {
              items: [fileInFolder],
              breadcrumbs: [],
              has_more: true,
              next_cursor: 'srv_cur_2',
            };
            return jsonResponse(page, { headers: { 'X-Outpost-Latest-Seq': '203' } });
          }
          if (view === 'folder' && !parentId) {
            return jsonResponse(
              {
                items: [folderItem],
                breadcrumbs: [],
                has_more: false,
                next_cursor: null,
              } satisfies DriveListing,
              { headers: { 'X-Outpost-Latest-Seq': '200' } },
            );
          }
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Root folder via foreground client (default) — strips local `cache:*` cursor.
      const rootRes = await fetches.fetchListing({
        view: 'folder',
        folderId: null,
        cursor: 'cache:50',
      });
      expect(rootRes.latestSeq).toBe('200');
      expect(rootRes.cacheWrite.committed).toBe(true);
      expect(rootRes.data.items).toEqual([folderItem]);
      expect(fgRequests[0]?.searchParams.get('cursor')).toBeNull();
      expect(await isDriveFolderListedFromStore(env.core, null)).toBe(true);

      // Nested folder with saved `folder_layout: 'grid'`
      const folderRes = await fetches.fetchListing({
        view: 'folder',
        folderId: 'f_docs',
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(folderRes.latestSeq).toBe('201');
      expect(folderRes.cacheWrite.committed).toBe(true);
      expect(await isDriveFolderListedFromStore(env.core, 'f_docs')).toBe(true);
      expect(await readDriveFolderLayoutFromStore(env.core, 'f_docs')).toBe('grid');
      expect(await readDriveItemFromStore(env.core, 'd_spec')).toMatchObject({
        id: 'd_spec',
        write_etag: '"etag-spec-1"',
      });

      // Reset folder_layout to default (omitted by server) -> clears cached override
      docsLayout = undefined;
      await fetches.fetchListing({ view: 'folder', folderId: 'f_docs' });
      expect(await readDriveFolderLayoutFromStore(env.core, 'f_docs')).toBeUndefined();

      // Recent page 1 via background client
      const recentRes = await fetches.fetchListing({
        view: 'recent',
        sort: 'modified',
        order: 'desc',
        showHidden: false,
        client: 'background',
      });
      expect(recentRes.latestSeq).toBe('202');
      expect(bgRequests).toHaveLength(1);
      expect(fgRequests).toHaveLength(3);

      // Recent page 2 upserts item into bulk+FTS without overwriting page 1 snapshot
      const recentP2Res = await fetches.fetchListing({
        view: 'recent',
        sort: 'modified',
        order: 'desc',
        showHidden: false,
        cursor: 'cur_r2',
      });
      expect(recentP2Res.latestSeq).toBe('204');
      expect(await readDriveItemFromStore(env.core, 'd_recent_p2')).toMatchObject({
        id: 'd_recent_p2',
      });
      const cachedRecent = await readDriveListingFromStore(env.core, {
        view: 'recent',
        folderId: null,
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      expect(cachedRecent.hasCachedData).toBe(true);
      expect((cachedRecent.listing.items ?? []).map((i) => i.id)).toEqual(['d_recent']);

      // Starred via foreground client
      const starredRes = await fetches.fetchListing({
        view: 'starred',
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(starredRes.latestSeq).toBe('203');
      const cachedStarred = await readDriveListingFromStore(env.core, {
        view: 'starred',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(cachedStarred.hasCachedData).toBe(true);
      expect((cachedStarred.listing.items ?? []).map((i) => i.id)).toEqual(['d_spec']);

      // Verify FTS5 rows were indexed atomically alongside bulk cache
      const searchCount = await env.cache.withDatabase((db) =>
        db.getFirst<{ readonly cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM drive_search_items WHERE item_id IN (?, ?, ?)',
          ['d_spec', 'd_recent', 'd_recent_p2'],
        ),
      );
      expect(searchCount?.cnt).toBe(3);
    });

    it('fetches and caches Drive tags and surfaces structured DriveRequestError on HTTP failure', async () => {
      const { env, fetches, setHandler } = await setup();

      const tags: DriveTag[] = [
        { path: 'finance', count: 3 },
        { path: 'work/q2', count: 5 },
      ];

      let failNext = false;
      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/tags') {
          if (failNext) {
            return jsonResponse(
              { detail: 'Tags unavailable', code: 'drive_unavailable' },
              { status: 503 },
            );
          }
          expect(url.searchParams.get('sort')).toBe('name');
          expect(url.searchParams.get('limit')).toBe('200');
          return jsonResponse({ items: tags }, { headers: { 'X-Outpost-Latest-Seq': '310' } });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const res = await fetches.fetchTags();
      expect(res.data).toEqual(tags);
      expect(res.latestSeq).toBe('310');
      expect(res.cacheWrite.committed).toBe(true);
      expect(await readDriveTagsFromStore(env.core)).toEqual(tags);

      failNext = true;
      await expect(fetches.fetchTags()).rejects.toMatchObject({
        name: 'DriveRequestError',
        status: 503,
        message: 'Tags unavailable',
        code: 'drive_unavailable',
      });
      await expect(fetches.fetchTags()).rejects.toBeInstanceOf(DriveRequestError);
    });
  });

  describe('fetchFolderChildren', () => {
    it('pages up to 20 pages of folders_only=true, caches bulk+FTS atomically, and marks parent listed', async () => {
      const { env, fetches, fgRequests, setHandler } = await setup();

      let pageCalls = 0;
      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items') {
          expect(url.searchParams.get('folders_only')).toBe('true');
          expect(url.searchParams.get('parent_id')).toBe('f_parent');
          expect(url.searchParams.get('sort')).toBe('name');
          expect(url.searchParams.get('order')).toBe('asc');
          pageCalls += 1;
          const folder = makeDriveItem({
            id: `sub_${pageCalls}`,
            kind: 'folder',
            parent_id: 'f_parent',
            name: `Folder ${String(pageCalls).padStart(2, '0')}`,
            path: `/Parent/Folder ${String(pageCalls).padStart(2, '0')}`,
            size_bytes: 0,
          });
          // Server keeps advertising has_more=true beyond 20 pages to verify hard cap.
          return jsonResponse(
            {
              items: [folder],
              breadcrumbs: [],
              has_more: true,
              next_cursor: `cur_${pageCalls + 1}`,
            } satisfies DriveListing,
            { headers: { 'X-Outpost-Latest-Seq': String(500 + pageCalls) } },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const res = await fetches.fetchFolderChildren({
        parentId: 'f_parent',
        showHidden: false,
      });

      expect(pageCalls).toBe(DRIVE_FOLDER_CHILDREN_MAX_PAGES);
      expect(fgRequests).toHaveLength(20);
      expect(res.data).toHaveLength(20);
      // Tracks minimum X-Outpost-Latest-Seq across pages (page 1 = 501)
      expect(res.latestSeq).toBe('501');
      expect(res.cacheWrite.committed).toBe(true);
      expect(res.cacheWrite.writtenCount).toBe(20);
      expect(await isDriveFoldersOnlyListedFromStore(env.core, 'f_parent')).toBe(true);
      // Full folder-listed marker must NOT be set by folders_only=true fetches.
      expect(await isDriveFolderListedFromStore(env.core, 'f_parent')).toBe(false);

      const cachedChildren = await readDriveFolderChildrenFromStore(env.core, {
        parentId: 'f_parent',
        showHidden: false,
      });
      expect(cachedChildren.hasCachedData).toBe(true);
      expect(cachedChildren.items).toHaveLength(20);
    });

    it('uses dedicated folders-listed marker so expanding a file-only folder never reports it as empty in readListing, and clears the marker on eviction and tree reconcile', async () => {
      const { env, fetches, setHandler } = await setup();

      const fileOnlyFolderA = makeDriveItem({
        id: 'f_files_only_a',
        kind: 'folder',
        name: 'Photos',
        path: '/Photos',
        size_bytes: 0,
      });
      const fileOnlyFolderB = makeDriveItem({
        id: 'f_files_only_b',
        kind: 'folder',
        name: 'Archive',
        path: '/Archive',
        size_bytes: 0,
      });
      await runDriveFtsTransaction(env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [fileOnlyFolderA, fileOnlyFolderB]);
      });

      setHandler(() =>
        jsonResponse({
          items: [],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );

      // 1. Expand folder A via fetchFolderChildren (0 subfolders).
      await fetches.fetchFolderChildren({ parentId: 'f_files_only_a', showHidden: false });
      expect(await isDriveFoldersOnlyListedFromStore(env.core, 'f_files_only_a')).toBe(true);
      expect(await isDriveFolderListedFromStore(env.core, 'f_files_only_a')).toBe(false);

      // Drawer folder tree knows there are 0 subfolders (`hasCachedData: true`).
      expect(
        await readDriveFolderChildrenFromStore(env.core, {
          parentId: 'f_files_only_a',
          showHidden: false,
        }),
      ).toEqual({ items: [], hasCachedData: true });

      // Full folder browser MUST NOT falsely claim "This folder is empty"!
      const fullListingRead = await readDriveListingFromStore(env.core, {
        view: 'folder',
        folderId: 'f_files_only_a',
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(fullListingRead.hasCachedData).toBe(false);

      // 2. Also verify fetchListing with `foldersOnly: true` uses the folders-listed marker only.
      await fetches.fetchListing({
        view: 'folder',
        folderId: 'f_files_only_b',
        foldersOnly: true,
        showHidden: false,
      });
      expect(await isDriveFoldersOnlyListedFromStore(env.core, 'f_files_only_b')).toBe(true);
      expect(await isDriveFolderListedFromStore(env.core, 'f_files_only_b')).toBe(false);
      expect(
        (
          await readDriveListingFromStore(env.core, {
            view: 'folder',
            folderId: 'f_files_only_b',
            sort: 'name',
            order: 'asc',
            showHidden: false,
          })
        ).hasCachedData,
      ).toBe(false);

      // 3. Subtree eviction clears `drive:cached:folders-listed:<id>`.
      await runDriveFtsTransaction(env.core, async (tx) => {
        await evictDriveSubtreeInTx(tx, ['f_files_only_a']);
      });
      expect(await isDriveFoldersOnlyListedFromStore(env.core, 'f_files_only_a')).toBe(false);

      // 4. Full-tree bulk sweep (`reconcileDriveBulkTreeTx`) clears `drive:cached:folders-listed:<id>`.
      await runDriveFtsTransaction(env.core, async (tx) => {
        await reconcileDriveBulkTreeTx(tx, []);
      });
      expect(await isDriveFoldersOnlyListedFromStore(env.core, 'f_files_only_b')).toBe(false);
    });

    it('skips writes and does not mark parent listed if parent folder was fenced mid-flight', async () => {
      const { env, fetches, setHandler } = await setup();
      const gate = createDeferred<Response>();

      setHandler(() => gate.promise);

      const promise = fetches.fetchFolderChildren({ parentId: 'f_deleted', showHidden: false });
      await flushMicrotasks();

      // Parent folder deleted while fetchFolderChildren is in flight.
      env.core.fences.fenceId('drive', 'f_deleted');

      gate.resolve(
        jsonResponse({
          items: [
            makeDriveItem({
              id: 'sub_orphan',
              kind: 'folder',
              parent_id: 'f_deleted',
              name: 'Orphan',
              path: '/Deleted/Orphan',
              size_bytes: 0,
            }),
          ],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );

      const res = await promise;
      expect(res.cacheWrite.committed).toBe(false);
      expect(res.cacheWrite.droppedByFence).toBe(true);
      expect(await readDriveItemFromStore(env.core, 'sub_orphan')).toBeNull();
      expect(await isDriveFoldersOnlyListedFromStore(env.core, 'f_deleted')).toBe(false);
      expect(await isDriveFolderListedFromStore(env.core, 'f_deleted')).toBe(false);
    });
  });

  describe('fetchRecursivePage (#1284 strict contract)', () => {
    it('strictly enforces recursive=true query params, clamps limit, returns { listing, latestSeq }, and writes bulk+FTS in bounded chunks', async () => {
      const { env, fetches, bgRequests, setHandler } = await setup();

      const items: DriveItem[] = Array.from({ length: 30 }, (_, idx) =>
        makeDriveItem({
          id: `rec_${idx + 1}`,
          name: `file-${idx + 1}.txt`,
          path: `/file-${idx + 1}.txt`,
        }),
      );

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items') {
          // Strict #1284 query contract assertions:
          expect(url.searchParams.get('recursive')).toBe('true');
          expect(url.searchParams.get('show_hidden')).toBe('true');
          expect(url.searchParams.get('cursor')).toBe('cur_rec_1');
          expect(url.searchParams.get('limit')).toBe('1000'); // clamped from 5000 -> 1000
          expect(url.searchParams.has('parent_id')).toBe(false);
          expect(url.searchParams.has('view')).toBe(false);
          expect(url.searchParams.has('folders_only')).toBe(false);
          expect(url.searchParams.has('sort')).toBe(false);
          expect(url.searchParams.has('order')).toBe(false);
          return jsonResponse(
            {
              items,
              breadcrumbs: [],
              has_more: true,
              next_cursor: 'cur_rec_2',
            } satisfies DriveListing,
            { headers: { 'X-Outpost-Latest-Seq': '9001' } },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const txBefore = env.sqlite.getTransactionCount();
      const res = await fetches.fetchRecursivePage({
        client: 'background',
        showHidden: true,
        cursor: 'cur_rec_1',
        limit: 5000,
        chunkSize: 10,
        excludeIds: new Set(['rec_5']),
      });

      expect(bgRequests).toHaveLength(1);
      expect(res.latestSeq).toBe('9001');
      expect(res.listing.items).toHaveLength(30);
      expect(res.listing.next_cursor).toBe('cur_rec_2');
      expect(res.cacheWrite.committed).toBe(true);
      expect(res.cacheWrite.writtenCount).toBe(29);
      expect(res.cacheWrite.fencedDroppedCount).toBe(1);
      expect(res.cacheWrite.droppedByFence).toBe(true);
      // 30 items at chunkSize 10 -> 3 chunk transactions
      expect(env.sqlite.getTransactionCount() - txBefore).toBe(3);

      expect(await readDriveItemFromStore(env.core, 'rec_1')).toMatchObject({ id: 'rec_1' });
      expect(await readDriveItemFromStore(env.core, 'rec_5')).toBeNull();
      expect(await readDriveItemFromStore(env.core, 'rec_30')).toMatchObject({ id: 'rec_30' });
    });
  });

  describe('fetchTagged (FTS5-only writes)', () => {
    it('writes ONLY to drive_search_items and never overwrites richer drive_cached_items fields', async () => {
      const { env, fetches, setHandler } = await setup();

      // Pre-seed rich bulk row in `drive_cached_items` with write_etag, mime_type, explicit_tags, folder summary.
      const richCachedFile = makeDriveItem({
        id: 'd_rich',
        kind: 'file',
        parent_id: 'f_work',
        name: 'budget.xlsx',
        path: '/Work/budget.xlsx',
        mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        write_etag: '"rich-etag-99"',
        tags: ['finance', 'q2'],
        explicit_tags: ['finance'],
        size_bytes: 4096,
      });
      const richCachedFolder = makeDriveItem({
        id: 'f_tagged_folder',
        kind: 'folder',
        name: 'Invoices',
        path: '/Invoices',
        size_bytes: 0,
        item_count: 14,
        has_subfolders: true,
        write_etag: '"folder-etag-7"',
        tags: ['finance'],
        explicit_tags: ['finance'],
      });
      await runDriveFtsTransaction(env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [richCachedFile, richCachedFolder]);
      });

      const hits: DriveSearchHit[] = [
        makeSearchHit({
          id: 'd_rich',
          parent_id: 'f_work',
          name: 'budget.xlsx',
          path: '/Work/budget.xlsx',
          size_bytes: 4096,
          tags: ['finance', 'q2', 'audited'],
        }),
        makeSearchHit({
          id: 'f_tagged_folder',
          kind: 'folder',
          name: 'Invoices',
          path: '/Invoices',
          size_bytes: 0,
          tags: ['finance'],
        }),
        makeSearchHit({
          id: 'd_search_only',
          name: 'receipt.pdf',
          path: '/receipt.pdf',
          size_bytes: 512,
          tags: ['finance'],
        }),
      ];

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/search') {
          expect(url.searchParams.getAll('tag')).toEqual(['finance']);
          expect(url.searchParams.get('sort')).toBe('newest');
          expect(url.searchParams.get('include_hidden')).toBe('true');
          return jsonResponse(
            { items: hits, has_more: false, next_cursor: null },
            { headers: { 'X-Outpost-Latest-Seq': '412' } },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const res = await fetches.fetchTagged({
        tag: 'finance',
        sort: 'modified',
        order: 'desc',
        showHidden: true,
      });

      expect(res.latestSeq).toBe('412');
      expect(res.data.items.map((i) => i.id)).toEqual([
        'd_rich',
        'f_tagged_folder',
        'd_search_only',
      ]);
      expect(res.cacheWrite.committed).toBe(true);
      expect(res.cacheWrite.writtenCount).toBe(3);

      // Rich `drive_cached_items` fields MUST be completely untouched!
      const bulkRows = await env.cache.withDatabase((db) =>
        db.getAll<{
          readonly item_id: string;
          readonly item_json: string;
          readonly write_etag: string | null;
        }>('SELECT item_id, item_json, write_etag FROM drive_cached_items ORDER BY item_id ASC'),
      );
      expect(bulkRows.map((r) => r.item_id)).toEqual(['d_rich', 'f_tagged_folder']);
      const richFileAfter = JSON.parse(bulkRows[0]!.item_json) as DriveItem;
      expect(richFileAfter.write_etag).toBe('"rich-etag-99"');
      expect(richFileAfter.mime_type).toBe(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      expect(richFileAfter.explicit_tags).toEqual(['finance']);

      const richFolderAfter = JSON.parse(bulkRows[1]!.item_json) as DriveItem;
      expect(richFolderAfter.item_count).toBe(14);
      expect(richFolderAfter.has_subfolders).toBe(true);
      expect(richFolderAfter.write_etag).toBe('"folder-etag-7"');

      // Meanwhile `drive_search_items` WAS updated with `d_search_only` and new tag `audited`!
      const taggedRead = await readDriveTaggedFromStore(env.core, {
        tag: 'finance',
        showHidden: true,
        sort: 'name',
        order: 'asc',
      });
      expect(taggedRead.items.map((i) => i.id)).toEqual([
        'f_tagged_folder',
        'd_rich',
        'd_search_only',
      ]);
      const searchRichRow = await env.cache.withDatabase((db) =>
        db.getFirst<{ readonly tags_json: string }>(
          'SELECT tags_json FROM drive_search_items WHERE item_id = ?',
          ['d_rich'],
        ),
      );
      expect(JSON.parse(searchRichRow!.tags_json)).toEqual(['finance', 'q2', 'audited']);
    });
  });

  describe('fetchItem & hidden-item 404 safety', () => {
    async function seedHiddenFolderWithNoteAndSnapshots(env: StoreCoreTestContext): Promise<void> {
      const hiddenFolder = makeDriveItem({
        id: 'f_secret',
        kind: 'folder',
        name: '.secret',
        path: '/.secret',
        hidden: true,
        size_bytes: 0,
      });
      const nestedNote = makeDriveItem({
        id: 'n_secret_note',
        kind: 'file',
        parent_id: 'f_secret',
        name: 'keys.md',
        path: '/.secret/keys.md',
        hidden: true,
        starred: true,
      });
      const nestedPdf = makeDriveItem({
        id: 'd_secret_pdf',
        kind: 'file',
        parent_id: 'f_secret',
        name: 'backup.pdf',
        path: '/.secret/backup.pdf',
        hidden: true,
      });
      const movedOutFile = makeDriveItem({
        id: 'd_moved_out',
        kind: 'file',
        parent_id: 'f_public',
        name: 'safe.txt',
        // Stale path still starts with `/.secret/`, but parent moved to `f_public`.
        path: '/.secret/safe.txt',
        hidden: false,
      });
      const publicFolder = makeDriveItem({
        id: 'f_public',
        kind: 'folder',
        name: 'Public',
        path: '/Public',
        hidden: false,
        size_bytes: 0,
      });

      await runDriveFtsTransaction(env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [
          hiddenFolder,
          nestedNote,
          nestedPdf,
          publicFolder,
          movedOutFile,
        ]);
        await tx.run(
          `INSERT INTO notes_offline_text (
            note_id, title, name, path, rel_path, parent_id, note_folder_id,
            in_note_folder, pinned, tags_json, tags_text, headings_json,
            content, content_bytes, etag, modified_at, modified_ms, last_opened_ms, indexed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            'n_secret_note',
            'keys',
            'keys.md',
            '/.secret/keys.md',
            '.secret/keys.md',
            'f_secret',
            'f_secret',
            1,
            0,
            '[]',
            '',
            '[]',
            'top secret notes',
            16,
            'etag-note-1',
            '2026-04-10T12:00:00.000Z',
            Date.parse('2026-04-10T12:00:00.000Z'),
            0,
            '2026-04-10T12:00:00.000Z',
          ],
        );
        await tx.run(
          `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, subtitle, route, metadata_json, opened_at)
           VALUES ('drive:f_secret', 'drive', 'f_secret', '.secret', '/.secret', '/drive/f_secret', NULL, '2026-04-10T12:00:00.000Z'),
                  ('drive:d_secret_pdf', 'drive', 'd_secret_pdf', 'backup.pdf', '/.secret/backup.pdf', '/drive/d_secret_pdf', NULL, '2026-04-10T12:00:00.000Z'),
                  ('notes:n_secret_note', 'notes', 'n_secret_note', 'keys', '/.secret/keys.md', '/notes/n_secret_note', NULL, '2026-04-10T12:00:00.000Z'),
                  ('drive:d_moved_out', 'drive', 'd_moved_out', 'safe.txt', '/Public/safe.txt', '/drive/d_moved_out', NULL, '2026-04-10T12:00:00.000Z')`,
        );
        await writeCachedDriveViewSnapshotTx(tx, 'recent', true, {
          items: [nestedNote, nestedPdf, movedOutFile],
          hasMore: false,
        });
        await writeCachedDriveViewSnapshotTx(tx, 'starred', true, {
          items: [nestedNote, movedOutFile],
          hasMore: false,
        });
      });
    }

    it('hidden-item 404 regression: when showHidden is false/omitted and probe with show_hidden=true returns 200, leaves cache & fences untouched and still throws 404 without leaking', async () => {
      const { env, fetches, fgRequests, tombstoneNotifications, setHandler } = await setup();
      await seedHiddenFolderWithNoteAndSnapshots(env);

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items/f_secret') {
          if (url.searchParams.get('show_hidden') === 'true') {
            return jsonResponse(
              makeDriveItem({
                id: 'f_secret',
                kind: 'folder',
                name: '.secret',
                path: '/.secret',
                hidden: true,
                size_bytes: 0,
              }),
            );
          }
          return jsonResponse({ detail: 'Item not found' }, { status: 404 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const preToken = env.core.fences.captureFetchToken();

      let caught: unknown;
      try {
        await fetches.fetchItem({ id: 'f_secret', showHidden: false });
      } catch (err) {
        caught = err;
      }

      // Must still throw 404 DriveRequestError and never return/leak the hidden item!
      expect(caught).toBeInstanceOf(DriveRequestError);
      expect(caught).toMatchObject({ status: 404, message: 'Item not found' });

      // Sent primary request (without show_hidden) then probe (with show_hidden=true).
      expect(fgRequests).toHaveLength(2);
      expect(fgRequests[0]?.searchParams.get('show_hidden')).toBeNull();
      expect(fgRequests[1]?.searchParams.get('show_hidden')).toBe('true');

      // Zero fences recorded, zero tombstone notifications, and ALL cached rows survive!
      expect(env.core.fences.isIdFenced('drive', 'f_secret', preToken)).toBe(false);
      expect(env.core.fences.isIdFenced('notes', 'n_secret_note', preToken)).toBe(false);
      expect(tombstoneNotifications).toEqual([]);

      expect(await readDriveItemFromStore(env.core, 'f_secret')).not.toBeNull();
      expect(await readDriveItemFromStore(env.core, 'n_secret_note')).not.toBeNull();
      expect(await readDriveItemFromStore(env.core, 'd_secret_pdf')).not.toBeNull();
      const noteRow = await env.cache.withDatabase((db) =>
        db.getFirst<{ readonly note_id: string }>(
          'SELECT note_id FROM notes_offline_text WHERE note_id = ?',
          ['n_secret_note'],
        ),
      );
      expect(noteRow?.note_id).toBe('n_secret_note');
      const recents = await env.cache.withDatabase((db) =>
        db.getAll<{ readonly item_id: string }>('SELECT item_id FROM recent_opened_items'),
      );
      expect(recents).toHaveLength(4);
    });

    it('also leaves cache untouched when show_hidden=true probe fails with 500 or network error', async () => {
      const { env, fetches, tombstoneNotifications, setHandler } = await setup();
      await seedHiddenFolderWithNoteAndSnapshots(env);

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items/f_secret') {
          if (url.searchParams.get('show_hidden') === 'true') {
            return jsonResponse({ detail: 'Transient server error' }, { status: 500 });
          }
          return jsonResponse({ detail: 'Item not found' }, { status: 404 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await expect(fetches.fetchItem({ id: 'f_secret' })).rejects.toMatchObject({
        name: 'DriveRequestError',
        status: 404,
      });
      expect(tombstoneNotifications).toEqual([]);
      expect(await readDriveItemFromStore(env.core, 'f_secret')).not.toBeNull();
      expect(await readDriveItemFromStore(env.core, 'n_secret_note')).not.toBeNull();
    });

    it('confirmed 404 (via show_hidden=true probe): synchronously fences drive+notes before eviction completes, atomically evicts subtree/Notes/recents/snapshots (preserving moved-away file), and notifies prefetch observer post-commit', async () => {
      const { env, fetches, fgRequests, tombstoneNotifications, setHandler } = await setup();
      await seedHiddenFolderWithNoteAndSnapshots(env);

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items/f_secret') {
          return jsonResponse({ detail: 'Gone' }, { status: 404 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const pre404Token = env.core.fences.captureFetchToken();

      // Hold the FTS lane open so we can verify synchronous fencing BEFORE SQLite eviction finishes!
      const ftsEntered = createDeferred<void>();
      const ftsRelease = createDeferred<void>();
      const holdLane = serializeCacheFtsWrite(env.cache, async () => {
        ftsEntered.resolve();
        await ftsRelease.promise;
      });
      await ftsEntered.promise;

      const fetchPromise = fetches.fetchItem({ id: 'f_secret', showHidden: false });
      await flushMicrotasks(20);

      // Both primary and probe completed, and synchronous fence MUST ALREADY be active
      // while SQLite eviction is still waiting behind the FTS lane!
      expect(fgRequests).toHaveLength(2);
      expect(env.core.fences.isIdFenced('drive', 'f_secret', pre404Token)).toBe(true);
      expect(env.core.fences.isIdFenced('notes', 'f_secret', pre404Token)).toBe(true);
      // Post-commit observer must NOT have fired yet before transaction commits!
      expect(tombstoneNotifications).toEqual([]);

      // Release FTS lane so eviction commits.
      ftsRelease.resolve();
      await holdLane;

      await expect(fetchPromise).rejects.toMatchObject({
        name: 'DriveRequestError',
        status: 404,
        message: 'Gone',
      });

      // Discovered descendants MUST be fenced in BOTH `'drive'` and `'notes'`!
      expect(env.core.fences.isIdFenced('drive', 'n_secret_note', pre404Token)).toBe(true);
      expect(env.core.fences.isIdFenced('notes', 'n_secret_note', pre404Token)).toBe(true);
      expect(env.core.fences.isIdFenced('drive', 'd_secret_pdf', pre404Token)).toBe(true);
      expect(env.core.fences.isIdFenced('notes', 'd_secret_pdf', pre404Token)).toBe(true);
      // Moved-away item MUST NOT be fenced or evicted!
      expect(env.core.fences.isIdFenced('drive', 'd_moved_out', pre404Token)).toBe(false);

      // Verify atomic eviction across all 5 tables/snapshots:
      expect(await readDriveItemFromStore(env.core, 'f_secret')).toBeNull();
      expect(await readDriveItemFromStore(env.core, 'n_secret_note')).toBeNull();
      expect(await readDriveItemFromStore(env.core, 'd_secret_pdf')).toBeNull();
      expect(await readDriveItemFromStore(env.core, 'd_moved_out')).not.toBeNull();

      const searchRemaining = await env.cache.withDatabase((db) =>
        db.getAll<{ readonly item_id: string }>(
          'SELECT item_id FROM drive_search_items ORDER BY item_id ASC',
        ),
      );
      expect(searchRemaining.map((r) => r.item_id)).toEqual(['d_moved_out', 'f_public']);

      const notesRemaining = await env.cache.withDatabase((db) =>
        db.getAll<{ readonly note_id: string }>('SELECT note_id FROM notes_offline_text'),
      );
      expect(notesRemaining).toEqual([]);

      const recentsRemaining = await env.cache.withDatabase((db) =>
        db.getAll<{ readonly item_id: string }>('SELECT item_id FROM recent_opened_items'),
      );
      expect(recentsRemaining.map((r) => r.item_id)).toEqual(['d_moved_out']);

      const recentSnap = await readDriveListingFromStore(env.core, {
        view: 'recent',
        folderId: null,
        sort: 'modified',
        order: 'desc',
        showHidden: true,
      });
      expect((recentSnap.listing.items ?? []).map((i) => i.id)).toEqual(['d_moved_out']);

      const starredSnap = await readDriveListingFromStore(env.core, {
        view: 'starred',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: true,
      });
      expect((starredSnap.listing.items ?? []).map((i) => i.id)).toEqual(['d_moved_out']);

      // Post-commit observer fired once with folder + discovered descendants (excluding moved-away file).
      expect(tombstoneNotifications).toHaveLength(1);
      expect(new Set(tombstoneNotifications[0])).toEqual(
        new Set(['f_secret', 'n_secret_note', 'd_secret_pdf']),
      );
    });

    it('confirmed 404 when caller already passed showHidden: true skips redundant probe and evicts immediately', async () => {
      const { env, fetches, fgRequests, tombstoneNotifications, setHandler } = await setup();
      await seedHiddenFolderWithNoteAndSnapshots(env);

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items/f_secret') {
          expect(url.searchParams.get('show_hidden')).toBe('true');
          return jsonResponse({ detail: 'Not found' }, { status: 404 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      await expect(fetches.fetchItem({ id: 'f_secret', showHidden: true })).rejects.toMatchObject({
        name: 'DriveRequestError',
        status: 404,
      });

      // Exactly 1 HTTP request — no redundant probe!
      expect(fgRequests).toHaveLength(1);
      expect(await readDriveItemFromStore(env.core, 'f_secret')).toBeNull();
      expect(tombstoneNotifications).toHaveLength(1);
    });

    it('on confirmed 404 with transient disk-full during eviction: still fences synchronously, skips post-commit observer, notifies onDiskFull, and throws 404', async () => {
      const { env, fetches, tombstoneNotifications, setHandler } = await setup();
      await seedHiddenFolderWithNoteAndSnapshots(env);

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items/f_secret') {
          return jsonResponse({ detail: 'Deleted' }, { status: 404 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const preToken = env.core.fences.captureFetchToken();
      env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));

      await expect(fetches.fetchItem({ id: 'f_secret', showHidden: true })).rejects.toMatchObject({
        name: 'DriveRequestError',
        status: 404,
        message: 'Deleted',
      });

      expect(env.core.fences.isIdFenced('drive', 'f_secret', preToken)).toBe(true);
      expect(env.core.fences.isIdFenced('notes', 'f_secret', preToken)).toBe(true);
      expect(env.diskFullErrors).toHaveLength(1);
      // Transaction did not commit -> post-commit observer must NOT have fired!
      expect(tombstoneNotifications).toEqual([]);
    });

    it('does not probe or evict on non-404 errors (e.g. 403 Forbidden)', async () => {
      const { env, fetches, fgRequests, setHandler } = await setup();
      await seedHiddenFolderWithNoteAndSnapshots(env);

      setHandler(() => jsonResponse({ detail: 'Forbidden' }, { status: 403 }));

      await expect(fetches.fetchItem({ id: 'f_secret', showHidden: false })).rejects.toMatchObject({
        name: 'DriveRequestError',
        status: 403,
        message: 'Forbidden',
      });
      expect(fgRequests).toHaveLength(1);
      expect(await readDriveItemFromStore(env.core, 'f_secret')).not.toBeNull();
    });

    it('skips fencing and eviction when a delayed confirmed 404 arrives after a newer write already restored the item', async () => {
      const { env, fetches, tombstoneNotifications, setHandler } = await setup();

      const stale404Gate = createDeferred<Response>();
      let calls = 0;
      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items/d_revived') {
          calls += 1;
          if (calls === 1) {
            return stale404Gate.promise;
          }
          return jsonResponse(
            makeDriveItem({
              id: 'd_revived',
              name: 'revived.pdf',
              path: '/revived.pdf',
              write_etag: '"etag-revived"',
            }),
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Stale fetch starts first (captures earlier fenceToken).
      const stalePromise = fetches.fetchItem({ id: 'd_revived', showHidden: true });
      await flushMicrotasks();

      // 2. Newer fetch starts and commits the restored item.
      const newerRes = await fetches.fetchItem({ id: 'd_revived', showHidden: true });
      expect(newerRes.cacheWrite.committed).toBe(true);

      // 3. Stale fetch resolves with confirmed 404 -> must NOT evict or fence the restored item!
      const checkToken = env.core.fences.captureFetchToken();
      stale404Gate.resolve(jsonResponse({ detail: 'Not found' }, { status: 404 }));

      await expect(stalePromise).rejects.toMatchObject({
        name: 'DriveRequestError',
        status: 404,
      });
      expect(await readDriveItemFromStore(env.core, 'd_revived')).toMatchObject({
        id: 'd_revived',
        name: 'revived.pdf',
        write_etag: '"etag-revived"',
      });
      expect(env.core.fences.isIdFenced('drive', 'd_revived', checkToken)).toBe(false);
      expect(env.core.fences.isIdFenced('notes', 'd_revived', checkToken)).toBe(false);
      expect(tombstoneNotifications).toEqual([]);
    });
  });

  describe('tombstone fences, write-order epochs, rebuild overtake, teardown drain & disk-full recovery', () => {
    it('filters per-ID tombstone fences inside tx and supersedes fences ONLY after commit (no unconditional clears)', async () => {
      const { env, fetches, setHandler } = await setup();

      const itemA = makeDriveItem({ id: 'd_a', name: 'a.txt', path: '/a.txt' });
      const itemB = makeDriveItem({ id: 'd_b', name: 'b.txt', path: '/b.txt' });

      const staleGate = createDeferred<Response>();

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items') {
          return staleGate.promise;
        }
        if (url.pathname === '/api/v1/drive/items/d_a') {
          return jsonResponse(
            makeDriveItem({ id: 'd_a', name: 'a-restored.txt', path: '/a-restored.txt' }),
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Start listing before fence arrives.
      const staleListingPromise = fetches.fetchListing({ view: 'folder', folderId: null });
      await flushMicrotasks();

      // 2. Fence `d_a` while listing is in flight.
      const fenceEpoch = env.core.fences.fenceId('drive', 'd_a');
      expect(fenceEpoch).toBeGreaterThan(0);

      staleGate.resolve(
        jsonResponse({
          items: [itemA, itemB],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );
      const staleRes = await staleListingPromise;
      expect(staleRes.cacheWrite.committed).toBe(true);
      expect(staleRes.cacheWrite.writtenCount).toBe(1);
      expect(staleRes.cacheWrite.fencedDroppedCount).toBe(1);
      expect(staleRes.cacheWrite.droppedByFence).toBe(true);
      expect(await readDriveItemFromStore(env.core, 'd_a')).toBeNull();
      expect(await readDriveItemFromStore(env.core, 'd_b')).toMatchObject({ id: 'd_b' });
      // Fence for `d_a` must STILL be present!
      expect(env.core.fences.sizeForApp('drive')).toBe(1);

      // 3. Post-fence fetchItem whose SQLite tx fails with disk-full MUST NOT supersede fence!
      env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
      const failedPostFence = await fetches.fetchItem({ id: 'd_a', showHidden: true });
      expect(failedPostFence.cacheWrite.committed).toBe(false);
      expect(failedPostFence.cacheWrite.skipReason).toBe('disk_full');
      expect(env.core.fences.sizeForApp('drive')).toBe(1);

      // 4. Post-fence fetchItem that commits cleanly DOES supersede the fence via `supersedeId`!
      const committedPostFence = await fetches.fetchItem({ id: 'd_a', showHidden: true });
      expect(committedPostFence.cacheWrite.committed).toBe(true);
      expect(await readDriveItemFromStore(env.core, 'd_a')).toMatchObject({
        id: 'd_a',
        name: 'a-restored.txt',
      });
      expect(env.core.fences.sizeForApp('drive')).toBe(0);
    });

    it('fetchTagged does not supersede drive fences, so an older pre-delete listing stays blocked after a restore + tag search', async () => {
      const { env, fetches, setHandler } = await setup();
      const staleListingGate = createDeferred<Response>();

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items') {
          return staleListingGate.promise;
        }
        if (url.pathname === '/api/v1/drive/search') {
          return jsonResponse({
            items: [
              makeSearchHit({
                id: 'd_restored',
                name: 'restored-new.pdf',
                path: '/restored-new.pdf',
                tags: ['important'],
              }),
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.pathname === '/api/v1/drive/items/d_restored') {
          return jsonResponse(
            makeDriveItem({
              id: 'd_restored',
              name: 'restored-new.pdf',
              path: '/restored-new.pdf',
              write_etag: '"etag-restored"',
              tags: ['important'],
            }),
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Pre-delete listing starts (token T1).
      const staleListingPromise = fetches.fetchListing({ view: 'folder', folderId: null });
      await flushMicrotasks();

      // 2. Item is deleted and fenced at epoch T2 > T1.
      env.core.fences.fenceId('drive', 'd_restored');

      // 3. Item is restored; post-fence fetchTagged (token T3 > T2) writes FTS-only and MUST NOT clear the fence.
      const taggedRes = await fetches.fetchTagged({ tag: 'important' });
      expect(taggedRes.cacheWrite.committed).toBe(true);
      expect(taggedRes.cacheWrite.writtenCount).toBe(1);
      expect(env.core.fences.sizeForApp('drive')).toBe(1);

      // 4. Stale pre-delete listing (token T1) lands -> MUST still be dropped by the fence!
      staleListingGate.resolve(
        jsonResponse({
          items: [
            makeDriveItem({
              id: 'd_restored',
              name: 'stale-pre-delete.pdf',
              path: '/stale-pre-delete.pdf',
              write_etag: '"etag-stale"',
            }),
          ],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );
      const staleRes = await staleListingPromise;
      expect(staleRes.cacheWrite.fencedDroppedCount).toBe(1);
      expect(staleRes.cacheWrite.writtenCount).toBe(0);

      // Bulk table still empty (stale pre-delete row did NOT land), FTS keeps restored name!
      const bulkCount = await env.cache.withDatabase((db) =>
        db.getFirst<{ readonly cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM drive_cached_items WHERE item_id = ?',
          ['d_restored'],
        ),
      );
      expect(bulkCount?.cnt).toBe(0);
      expect(await readDriveItemFromStore(env.core, 'd_restored')).toMatchObject({
        id: 'd_restored',
        name: 'restored-new.pdf',
      });

      // 5. Subsequent post-fence bulk fetchItem commits and supersedes the fence cleanly.
      const bulkRes = await fetches.fetchItem({ id: 'd_restored', showHidden: true });
      expect(bulkRes.cacheWrite.committed).toBe(true);
      expect(env.core.fences.sizeForApp('drive')).toBe(0);
    });

    it('rejects older-page writes against newer committed writes across bulk, FTS5, and Recent snapshots', async () => {
      const { env, fetches, setHandler } = await setup();

      const oldListingGate = createDeferred<Response>();

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items') {
          return oldListingGate.promise;
        }
        if (url.pathname === '/api/v1/drive/items/d_1') {
          return jsonResponse(
            makeDriveItem({
              id: 'd_1',
              name: 'renamed-newer.txt',
              path: '/renamed-newer.txt',
              write_etag: '"etag-v2"',
            }),
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Start older Recent listing (captures earlier fenceToken).
      const oldListingPromise = fetches.fetchListing({
        view: 'recent',
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      await flushMicrotasks();

      // 2. Newer fetchItem starts & commits BEFORE old listing finishes.
      const newerRes = await fetches.fetchItem({ id: 'd_1', showHidden: true });
      expect(newerRes.cacheWrite.committed).toBe(true);
      expect(await readDriveItemFromStore(env.core, 'd_1')).toMatchObject({
        name: 'renamed-newer.txt',
        write_etag: '"etag-v2"',
      });

      // 3. Old listing resolves with stale `d_1` plus brand-new `d_2`.
      oldListingGate.resolve(
        jsonResponse({
          items: [
            makeDriveItem({
              id: 'd_1',
              name: 'old-name.txt',
              path: '/old-name.txt',
              write_etag: '"etag-v1"',
            }),
            makeDriveItem({
              id: 'd_2',
              name: 'fresh-sibling.txt',
              path: '/fresh-sibling.txt',
            }),
          ],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );

      const oldRes = await oldListingPromise;
      expect(oldRes.cacheWrite.committed).toBe(true);
      expect(oldRes.cacheWrite.writtenCount).toBe(1);
      expect(oldRes.cacheWrite.staleDroppedCount).toBe(1);

      // `d_1` retains its newer name in bulk, FTS5, AND the Recent snapshot!
      expect(await readDriveItemFromStore(env.core, 'd_1')).toMatchObject({
        name: 'renamed-newer.txt',
        write_etag: '"etag-v2"',
      });
      expect(await readDriveItemFromStore(env.core, 'd_2')).toMatchObject({
        name: 'fresh-sibling.txt',
      });
      const searchRow = await env.cache.withDatabase((db) =>
        db.getFirst<{ readonly name: string }>(
          'SELECT name FROM drive_search_items WHERE item_id = ?',
          ['d_1'],
        ),
      );
      expect(searchRow?.name).toBe('renamed-newer.txt');

      const recentSnap = await readDriveListingFromStore(env.core, {
        view: 'recent',
        folderId: null,
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      expect((recentSnap.listing.items ?? []).map((i) => ({ id: i.id, name: i.name }))).toEqual([
        { id: 'd_1', name: 'renamed-newer.txt' },
        { id: 'd_2', name: 'fresh-sibling.txt' },
      ]);

      // Verify fetchTagged respects newer writeOrder without blocking concurrent bulk writes.
      const concurrentListingGate = createDeferred<Response>();
      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items') {
          return concurrentListingGate.promise;
        }
        if (url.pathname === '/api/v1/drive/search') {
          return jsonResponse({
            items: [
              makeSearchHit({
                id: 'd_3',
                name: 'tagged.pdf',
                path: '/tagged.pdf',
                tags: ['tax'],
              }),
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const bulkListingPromise = fetches.fetchListing({ view: 'folder', folderId: null });
      await flushMicrotasks();

      // fetchTagged starts AFTER bulkListing and commits FTS-only first.
      const taggedRes = await fetches.fetchTagged({ tag: 'tax' });
      expect(taggedRes.cacheWrite.committed).toBe(true);

      // Concurrent bulkListing resolves and MUST still populate rich `drive_cached_items`!
      concurrentListingGate.resolve(
        jsonResponse({
          items: [
            makeDriveItem({
              id: 'd_3',
              name: 'tagged.pdf',
              path: '/tagged.pdf',
              mime_type: 'application/pdf',
              write_etag: '"etag-d3-rich"',
              tags: ['tax'],
              explicit_tags: ['tax'],
            }),
          ],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );
      const bulkAfterTag = await bulkListingPromise;
      expect(bulkAfterTag.cacheWrite.committed).toBe(true);
      expect(bulkAfterTag.cacheWrite.writtenCount).toBe(1);
      expect(await readDriveItemFromStore(env.core, 'd_3')).toMatchObject({
        id: 'd_3',
        write_etag: '"etag-d3-rich"',
        mime_type: 'application/pdf',
      });
    });

    it('drops stale-substituted items from Starred/Recent snapshots when the fresher cached row no longer matches view membership (unstarred or hidden)', async () => {
      const { env, fetches, setHandler } = await setup();

      const oldStarredGate = createDeferred<Response>();
      const oldRecentGate = createDeferred<Response>();

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items') {
          if (url.searchParams.get('view') === 'starred') {
            return oldStarredGate.promise;
          }
          if (url.searchParams.get('view') === 'recent') {
            return oldRecentGate.promise;
          }
        }
        if (url.pathname === '/api/v1/drive/items/d_unstarred') {
          return jsonResponse(
            makeDriveItem({
              id: 'd_unstarred',
              name: 'unstarred.pdf',
              path: '/unstarred.pdf',
              starred: false,
            }),
          );
        }
        if (url.pathname === '/api/v1/drive/items/d_now_hidden') {
          return jsonResponse(
            makeDriveItem({
              id: 'd_now_hidden',
              name: '.secret.txt',
              path: '/.secret.txt',
              hidden: true,
            }),
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Start older Starred & visible Recent listings before newer writes commit.
      const oldStarredPromise = fetches.fetchListing({
        view: 'starred',
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      const oldRecentPromise = fetches.fetchListing({
        view: 'recent',
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      await flushMicrotasks();

      // 2. Newer fetchItems commit: `d_unstarred` is no longer starred; `d_now_hidden` became hidden.
      await fetches.fetchItem({ id: 'd_unstarred', showHidden: true });
      await fetches.fetchItem({ id: 'd_now_hidden', showHidden: true });

      // 3. Stale listings land with old `starred: true` / `hidden: false` flags.
      oldStarredGate.resolve(
        jsonResponse({
          items: [
            makeDriveItem({
              id: 'd_unstarred',
              name: 'unstarred.pdf',
              path: '/unstarred.pdf',
              starred: true,
            }),
            makeDriveItem({
              id: 'd_still_starred',
              name: 'keep.pdf',
              path: '/keep.pdf',
              starred: true,
            }),
          ],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );
      oldRecentGate.resolve(
        jsonResponse({
          items: [
            makeDriveItem({
              id: 'd_now_hidden',
              name: 'was-visible.txt',
              path: '/was-visible.txt',
              hidden: false,
            }),
            makeDriveItem({
              id: 'd_still_visible',
              name: 'visible.txt',
              path: '/visible.txt',
              hidden: false,
            }),
          ],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );

      await Promise.all([oldStarredPromise, oldRecentPromise]);

      const starredSnap = await readDriveListingFromStore(env.core, {
        view: 'starred',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect((starredSnap.listing.items ?? []).map((i) => i.id)).toEqual(['d_still_starred']);

      const recentSnap = await readDriveListingFromStore(env.core, {
        view: 'recent',
        folderId: null,
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      expect((recentSnap.listing.items ?? []).map((i) => i.id)).toEqual(['d_still_visible']);
    });

    it('prevents older overlapping responses from overwriting newer committed Recent snapshots, folder_layout, and tags', async () => {
      const { env, fetches, setHandler } = await setup();

      const oldRecentGate = createDeferred<Response>();
      const oldLayoutGate = createDeferred<Response>();
      const oldTagsGate = createDeferred<Response>();
      let recentCalls = 0;
      let layoutCalls = 0;
      let tagsCalls = 0;

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items') {
          if (url.searchParams.get('view') === 'recent') {
            recentCalls += 1;
            if (recentCalls === 1) {
              return oldRecentGate.promise;
            }
            return jsonResponse({
              items: [makeDriveItem({ id: 'd_new_recent', name: 'new.txt', path: '/new.txt' })],
              breadcrumbs: [],
              has_more: false,
              next_cursor: null,
            } satisfies DriveListing);
          }
          if (url.searchParams.get('parent_id') === 'f_layout') {
            layoutCalls += 1;
            if (layoutCalls === 1) {
              return oldLayoutGate.promise;
            }
            return jsonResponse({
              items: [],
              breadcrumbs: [],
              folder_layout: 'grid',
              has_more: false,
              next_cursor: null,
            } satisfies DriveListing);
          }
        }
        if (url.pathname === '/api/v1/drive/tags') {
          tagsCalls += 1;
          if (tagsCalls === 1) {
            return oldTagsGate.promise;
          }
          return jsonResponse({
            items: [{ path: 'newer-tag', count: 9 }] satisfies DriveTag[],
          });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Start older overlapping requests first.
      const oldRecentPromise = fetches.fetchListing({
        view: 'recent',
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      const oldLayoutPromise = fetches.fetchListing({
        view: 'folder',
        folderId: 'f_layout',
      });
      const oldTagsPromise = fetches.fetchTags();
      await flushMicrotasks();

      // Newer requests commit first.
      await fetches.fetchListing({
        view: 'recent',
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      await fetches.fetchListing({ view: 'folder', folderId: 'f_layout' });
      await fetches.fetchTags();

      // Resolve older overlapping requests with stale payloads.
      oldRecentGate.resolve(
        jsonResponse({
          items: [makeDriveItem({ id: 'd_old_recent', name: 'old.txt', path: '/old.txt' })],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );
      oldLayoutGate.resolve(
        jsonResponse({
          items: [],
          breadcrumbs: [],
          folder_layout: 'list',
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );
      oldTagsGate.resolve(
        jsonResponse({
          items: [{ path: 'stale-tag', count: 1 }] satisfies DriveTag[],
        }),
      );

      const [, , oldTagsRes] = await Promise.all([
        oldRecentPromise,
        oldLayoutPromise,
        oldTagsPromise,
      ]);

      expect(oldTagsRes.cacheWrite.committed).toBe(false);
      expect(oldTagsRes.cacheWrite.staleDroppedCount).toBe(1);
      expect(await readDriveTagsFromStore(env.core)).toEqual([{ path: 'newer-tag', count: 9 }]);
      expect(await readDriveFolderLayoutFromStore(env.core, 'f_layout')).toBe('grid');
      const recentSnap = await readDriveListingFromStore(env.core, {
        view: 'recent',
        folderId: null,
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      expect((recentSnap.listing.items ?? []).map((i) => i.id)).toEqual(['d_new_recent']);
    });

    it('does not mark a folder listed when staleDropped items were rejected only by LRU evictedFloorToken and do not exist in drive_cached_items', async () => {
      const { env, fetches, setHandler } = await setup({ writeOrderMaxEntries: 2 });

      const earlyListingGate = createDeferred<Response>();
      const earlyFoldersGate = createDeferred<Response>();

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items') {
          if (url.searchParams.get('folders_only') === 'true') {
            return earlyFoldersGate.promise;
          }
          return earlyListingGate.promise;
        }
        if (url.pathname.startsWith('/api/v1/drive/items/d_u')) {
          const id = url.pathname.split('/').pop()!;
          return jsonResponse(makeDriveItem({ id, name: `${id}.txt`, path: `/${id}.txt` }));
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Start early folder listing & folder children fetches (capture tokens 1 & 2).
      const earlyListingPromise = fetches.fetchListing({
        view: 'folder',
        folderId: 'f_lru',
        showHidden: false,
      });
      const earlyFoldersPromise = fetches.fetchFolderChildren({
        parentId: 'f_lru',
        showHidden: false,
      });
      await flushMicrotasks();

      // 2. Commit 3 unrelated items to overflow `maxEntries: 2`, raising `evictedFloorToken`.
      await fetches.fetchItem({ id: 'd_u1', showHidden: true });
      await fetches.fetchItem({ id: 'd_u2', showHidden: true });
      await fetches.fetchItem({ id: 'd_u3', showHidden: true });

      // 3. Resolve early fetches with items that are NOT in `drive_cached_items`.
      earlyListingGate.resolve(
        jsonResponse({
          items: [
            makeDriveItem({
              id: 'd_never_cached',
              parent_id: 'f_lru',
              name: 'missing.pdf',
              path: '/LRU/missing.pdf',
            }),
          ],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );
      earlyFoldersGate.resolve(
        jsonResponse({
          items: [
            makeDriveItem({
              id: 'f_never_cached_sub',
              kind: 'folder',
              parent_id: 'f_lru',
              name: 'Sub',
              path: '/LRU/Sub',
              size_bytes: 0,
            }),
          ],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );

      const [listingRes, foldersRes] = await Promise.all([
        earlyListingPromise,
        earlyFoldersPromise,
      ]);
      expect(listingRes.cacheWrite.staleDroppedCount).toBe(1);
      expect(foldersRes.cacheWrite.staleDroppedCount).toBe(1);

      // Neither folder-listed nor folders-listed may be set because those items are absent from bulk cache!
      expect(await isDriveFolderListedFromStore(env.core, 'f_lru')).toBe(false);
      expect(await isDriveFoldersOnlyListedFromStore(env.core, 'f_lru')).toBe(false);
    });

    it('discards pre-rebuild writes when cache.rebuild() overtakes an in-flight fetch', async () => {
      const { env, fetches, writeOrder, setHandler } = await setup();
      const gate = createDeferred<Response>();

      setHandler(() => gate.promise);

      const fetchPromise = fetches.fetchListing({ view: 'folder', folderId: null });
      await flushMicrotasks();

      // Trigger cache rebuild while network request is in flight!
      await env.cache.rebuild();

      gate.resolve(
        jsonResponse({
          items: [makeDriveItem({ id: 'd_pre_rebuild', name: 'stale.txt', path: '/stale.txt' })],
          breadcrumbs: [],
          has_more: false,
          next_cursor: null,
        } satisfies DriveListing),
      );

      const res = await fetchPromise;
      expect(res.data.items).toHaveLength(1);
      expect(res.cacheWrite.committed).toBe(false);
      expect(res.cacheWrite.status).toBe('skipped');
      expect(res.cacheWrite.skipReason).toBe('stale_generation');

      // Fresh rebuilt DB must remain untouched and writeOrder must not record uncommitted IDs.
      expect(await readDriveItemFromStore(env.core, 'd_pre_rebuild')).toBeNull();
      expect(await isDriveFolderListedFromStore(env.core, null)).toBe(false);
      expect(writeOrder.getCommittedToken('d_pre_rebuild')).toBeUndefined();
    });

    it('drains active backgroundCacheWrite transactions strictly before storage.close() on session teardown and cancels queued writes', async () => {
      const { env, fetches, setHandler } = await setup();

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items/d_bg1') {
          return jsonResponse(makeDriveItem({ id: 'd_bg1', name: 'bg1.txt', path: '/bg1.txt' }));
        }
        if (url.pathname === '/api/v1/drive/items/d_bg2') {
          return jsonResponse(makeDriveItem({ id: 'd_bg2', name: 'bg2.txt', path: '/bg2.txt' }));
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // Intercept `cache.withTransaction` so write #1 deterministically pauses INSIDE
      // its active SQLite transaction while write #2 stays queued behind it.
      const txEntered = createDeferred<void>();
      const releaseTx = createDeferred<void>();
      const origWithTransaction = env.cache.withTransaction.bind(env.cache);
      let interceptedFirst = false;
      (env.cache as { withTransaction: typeof env.cache.withTransaction }).withTransaction = (
        fn,
        txOptions,
      ) =>
        origWithTransaction(async (tx) => {
          if (!interceptedFirst) {
            interceptedFirst = true;
            env.events.push('drive-write:tx-start');
            txEntered.resolve();
            await releaseTx.promise;
            const res = await fn(tx);
            env.events.push('drive-write:tx-finish');
            return res;
          }
          return fn(tx);
        }, txOptions);

      const txCountBefore = env.sqlite.getTransactionCount();
      const bg1 = await fetches.fetchItem({
        id: 'd_bg1',
        showHidden: true,
        backgroundCacheWrite: true,
      });
      const bg2 = await fetches.fetchItem({
        id: 'd_bg2',
        showHidden: true,
        backgroundCacheWrite: true,
      });
      expect(bg1.cacheWrite.status).toBe('scheduled');
      expect(bg2.cacheWrite.status).toBe('scheduled');

      // Wait until write #1 is actively inside SQLite (write #2 is queued behind it).
      await txEntered.promise;

      // Start session teardown (which drains queue then closes storage).
      let teardownSettled = false;
      const teardownPromise = env.runSessionTeardown().then(() => {
        teardownSettled = true;
      });
      await flushMicrotasks(20);

      // Teardown AND storage.close() MUST remain blocked while write #1 is still in-flight!
      expect(teardownSettled).toBe(false);
      expect(env.events).toContain('teardown:start');
      expect(env.events).not.toContain('teardown:done');
      expect(env.events).not.toContain('storage:close');

      // Release write #1 -> teardown completes strictly AFTER write #1 finishes and BEFORE storage.close().
      releaseTx.resolve();
      await teardownPromise;

      expect(teardownSettled).toBe(true);
      const startIdx = env.events.indexOf('drive-write:tx-start');
      const teardownStartIdx = env.events.indexOf('teardown:start');
      const finishIdx = env.events.indexOf('drive-write:tx-finish');
      const teardownDoneIdx = env.events.indexOf('teardown:done');
      const closeIdx = env.events.indexOf('storage:close');
      expect(startIdx).toBeGreaterThanOrEqual(0);
      expect(teardownStartIdx).toBeGreaterThan(startIdx);
      expect(finishIdx).toBeGreaterThan(teardownStartIdx);
      expect(teardownDoneIdx).toBeGreaterThan(finishIdx);
      expect(closeIdx).toBeGreaterThan(teardownDoneIdx);

      // Queued write #2 was cancelled on teardown and NEVER opened a SQLite transaction!
      expect(env.sqlite.getTransactionCount() - txCountBefore).toBe(1);
    });

    it('contains transient disk-full without latching the session and recovers on subsequent writes, while honoring optional per-run DiskFullGuard', async () => {
      const { env, fetches, setHandler } = await setup();

      setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items/d_df1') {
          return jsonResponse(makeDriveItem({ id: 'd_df1', name: 'df1.txt', path: '/df1.txt' }));
        }
        if (url.pathname === '/api/v1/drive/items/d_df2') {
          return jsonResponse(makeDriveItem({ id: 'd_df2', name: 'df2.txt', path: '/df2.txt' }));
        }
        if (url.pathname === '/api/v1/drive/items/d_df3') {
          return jsonResponse(makeDriveItem({ id: 'd_df3', name: 'df3.txt', path: '/df3.txt' }));
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Default stateless write hits transient SQLITE_FULL -> contains cleanly & reports onDiskFull.
      env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
      const df1 = await fetches.fetchItem({ id: 'd_df1', showHidden: true });
      expect(df1.data.id).toBe('d_df1');
      expect(df1.cacheWrite.committed).toBe(false);
      expect(df1.cacheWrite.status).toBe('skipped');
      expect(df1.cacheWrite.skipReason).toBe('disk_full');
      expect(env.diskFullErrors).toHaveLength(1);
      expect(await readDriveItemFromStore(env.core, 'd_df1')).toBeNull();

      // 2. Space returns -> next default write recovers immediately (session NOT latched!).
      const df2 = await fetches.fetchItem({ id: 'd_df2', showHidden: true });
      expect(df2.cacheWrite.committed).toBe(true);
      expect(await readDriveItemFromStore(env.core, 'd_df2')).toMatchObject({ id: 'd_df2' });

      // 3. Optional per-run DiskFullGuard latches ONLY that run!
      const runGuard = env.core.createDiskFullGuard();
      env.sqlite.failNextTransaction(new Error('ENOSPC: no space left on device'));
      const guarded1 = await fetches.fetchItem({
        id: 'd_df1',
        showHidden: true,
        diskFullGuard: runGuard,
      });
      expect(guarded1.cacheWrite.skipReason).toBe('disk_full');
      expect(runGuard.isDiskFull()).toBe(true);

      const txBeforeShortCircuit = env.sqlite.getTransactionCount();
      const guarded2 = await fetches.fetchItem({
        id: 'd_df3',
        showHidden: true,
        diskFullGuard: runGuard,
      });
      expect(guarded2.cacheWrite.skipReason).toBe('disk_full');
      // Short-circuited before even opening a SQLite transaction!
      expect(env.sqlite.getTransactionCount()).toBe(txBeforeShortCircuit);

      // Independent fetch without that latched runGuard succeeds normally!
      const recovered = await fetches.fetchItem({ id: 'd_df3', showHidden: true });
      expect(recovered.cacheWrite.committed).toBe(true);
      expect(await readDriveItemFromStore(env.core, 'd_df3')).toMatchObject({ id: 'd_df3' });
    });
  });
});
