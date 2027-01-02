/** @jest-environment node */
import { createOutpostClient } from '@outpost/api-client';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '../../auth/capabilities';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import type { DriveItem, DriveListing, DriveTag } from '../../drive';
import { createDiskFullGuard } from '../../storage/disk-full';
import { listRecentOpenedItems, recordRecentOpenedItem } from '../../storage/recent-activity';
import {
  createSyncReconcileCoordinator,
  type CreateStoreCoreBundleOptions,
  type StoreSyncChange,
  type SyncReconcileCoordinator,
} from '../core';
import {
  createDeferred,
  createStoreCoreTestContext,
  createStrictSyncReconcileStoreDelegates,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { createNotesReadThroughStore, type NotesReadThroughStore } from '../notes';
import { createOfflineSearchStore } from '../search';
import {
  DRIVE_BFS_MAX_PAGES_PER_FOLDER,
  DRIVE_DELTA_REPLAY_MAX_UPSERTS,
  DRIVE_STARRED_MAX_PAGES,
  createDriveReadThroughStore,
  isDriveFolderTreeDirty,
  readCachedDriveViewSnapshot,
  readDriveBfsCheckpoint,
  runDriveFtsTransaction,
  upsertDriveBulkAndSearchItemsTx,
  writeCachedDriveTreeMetaTx,
  type CreateDriveWriteOrderTrackerOptions,
  type DriveBackgroundPrefetchStepEvent,
  type DriveReadThroughStore,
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

function makeListing(
  items: readonly DriveItem[],
  extras?: Partial<Omit<DriveListing, 'items'>>,
): DriveListing {
  return {
    items: [...items],
    breadcrumbs: [],
    has_more: false,
    next_cursor: null,
    ...extras,
  };
}

interface DrivePrefetchHarness {
  readonly env: StoreCoreTestContext;
  readonly store: DriveReadThroughStore;
  readonly notesStore: NotesReadThroughStore;
  readonly coordinator: SyncReconcileCoordinator;
  readonly search: ReturnType<typeof createOfflineSearchStore>;
  readonly fgRequests: URL[];
  readonly bgRequests: URL[];
  readonly backgroundErrors: unknown[];
  setHandler(
    fn: (
      url: URL,
      init: RequestInit | undefined,
      client: 'fg' | 'bg',
    ) => Promise<Response> | Response,
  ): void;
}

async function createDrivePrefetchHarness(options?: {
  readonly capabilities?: CapabilitySource;
  readonly preferences?: Partial<AppPreferencesSnapshot>;
  readonly coreBundleOptions?: CreateStoreCoreBundleOptions;
  readonly writeOrder?: CreateDriveWriteOrderTrackerOptions;
  readonly scope?: { readonly instanceUrl?: string; readonly userId?: string };
  readonly wireCoordinatorHooks?: boolean;
}): Promise<DrivePrefetchHarness> {
  const fgRequests: URL[] = [];
  const bgRequests: URL[] = [];
  const backgroundErrors: unknown[] = [];

  let handler: (
    url: URL,
    init: RequestInit | undefined,
    client: 'fg' | 'bg',
  ) => Promise<Response> | Response = (url) => {
    throw new Error(`Unhandled HTTP request in Drive prefetch test: ${url.toString()}`);
  };

  const makeFetch = (client: 'fg' | 'bg'): typeof fetch => {
    return async (input, init) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      (client === 'fg' ? fgRequests : bgRequests).push(parsed);
      const effectiveSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const normalizedInit: RequestInit | undefined =
        effectiveSignal && init?.signal !== effectiveSignal
          ? { ...init, signal: effectiveSignal }
          : init;
      return handler(parsed, normalizedInit, client);
    };
  };

  const env = await createStoreCoreTestContext({
    scope: options?.scope,
    fetchImpl: makeFetch('fg'),
    capabilities: options?.capabilities ?? ['drive', MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
    preferences: options?.preferences,
    coreBundleOptions: options?.coreBundleOptions,
  });

  const apiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'test-token' },
    fetch: makeFetch('fg'),
  });
  const backgroundApiClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'test-token' },
    fetch: makeFetch('bg'),
  });

  // Wire coordinator with a late-bound drive delegate matching runtime assembly.
  let driveStoreRef: DriveReadThroughStore | null = null;
  const coordinator = createSyncReconcileCoordinator({
    cache: env.core.cache,
    queue: env.core.queue,
    fences: env.core.fences,
    onDiskFull: env.ctx.onDiskFull,
    teardownSignal: env.core.teardownSignal,
    storeDelegates: createStrictSyncReconcileStoreDelegates({
      drive: async (change, context) => {
        if (!driveStoreRef) {
          throw new Error('Drive prefetch test harness store was not initialized before reconcile');
        }
        return driveStoreRef.reconcileSyncChanges(change, context);
      },
    }),
  });

  const wireHooks = options?.wireCoordinatorHooks !== false;
  const store = createDriveReadThroughStore({
    core: env.core,
    apiClient,
    backgroundApiClient,
    getCapabilities: env.ctx.getCapabilities,
    getPreferences: env.ctx.getPreferences,
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
    ...(options?.writeOrder ? { writeOrder: options.writeOrder } : {}),
    ...(wireHooks
      ? {
          registerDriveTombstoneHook: (hook) => coordinator.registerDriveTombstoneHook(hook),
          registerDriveLiveUpsertHook: (hook) => coordinator.registerDriveLiveUpsertHook(hook),
          registerSessionTeardown: env.ctx.registerSessionTeardown,
        }
      : {}),
  });
  driveStoreRef = store;

  const notesStore = createNotesReadThroughStore({
    core: env.core,
    apiClient,
    backgroundApiClient,
    registerSessionTeardown: env.ctx.registerSessionTeardown,
  });

  const search = createOfflineSearchStore({ cache: env.core.cache });

  return {
    env,
    store,
    notesStore,
    coordinator,
    search,
    fgRequests,
    bgRequests,
    backgroundErrors,
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('DriveReadThroughStore prefetchBackground & store assembly (#1741)', () => {
  it('warms Recent -> Starred (paginated) -> recursive=true + delta replay -> tags and emits incremental onStep snapshots using backgroundApiClient', async () => {
    const h = await createDrivePrefetchHarness({
      preferences: { show_hidden_files: true },
    });
    try {
      const folderRoot = makeDriveItem({
        id: 'fld_docs',
        kind: 'folder',
        name: 'Docs',
        path: 'Docs',
      });
      const fileRecent = makeDriveItem({
        id: 'fil_recent',
        parent_id: 'fld_docs',
        name: 'Recent.md',
        path: 'Docs/Recent.md',
        modified_at: '2026-04-12T10:00:00.000Z',
      });
      const fileStar1 = makeDriveItem({
        id: 'fil_star_1',
        name: 'Star1.pdf',
        path: 'Star1.pdf',
        starred: true,
      });
      const fileStar2 = makeDriveItem({
        id: 'fil_star_2',
        name: 'Star2.pdf',
        path: 'Star2.pdf',
        starred: true,
      });
      const fileHidden = makeDriveItem({
        id: 'fil_hidden',
        name: '.env',
        path: '.env',
        hidden: true,
      });
      const tags: DriveTag[] = [
        { path: 'work', count: 2 },
        { path: 'finance', count: 1 },
      ];

      const requestOrder: string[] = [];
      h.setHandler((url) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        const cursor = url.searchParams.get('cursor');

        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          requestOrder.push('recent');
          expect(url.searchParams.get('show_hidden')).toBe('true');
          return jsonResponse(makeListing([fileRecent]), {
            headers: { 'X-Outpost-Latest-Seq': '50' },
          });
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          requestOrder.push(`starred:${cursor ?? 'p1'}`);
          if (!cursor) {
            return jsonResponse(
              makeListing([fileStar1], { has_more: true, next_cursor: 'star_p2' }),
              { headers: { 'X-Outpost-Latest-Seq': '51' } },
            );
          }
          return jsonResponse(makeListing([fileStar2]), {
            headers: { 'X-Outpost-Latest-Seq': '52' },
          });
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          requestOrder.push(`recursive:${cursor ?? 'p1'}`);
          // #1284 strict recursive contract: NEVER send parent_id, view, folders_only, sort, or order.
          expect(url.searchParams.has('parent_id')).toBe(false);
          expect(url.searchParams.has('view')).toBe(false);
          expect(url.searchParams.has('folders_only')).toBe(false);
          expect(url.searchParams.has('sort')).toBe(false);
          expect(url.searchParams.has('order')).toBe(false);
          expect(url.searchParams.get('show_hidden')).toBe('true');

          if (!cursor) {
            return jsonResponse(
              makeListing([folderRoot, fileRecent], { has_more: true, next_cursor: 'rec_p2' }),
              { headers: { 'X-Outpost-Latest-Seq': '100' } },
            );
          }
          return jsonResponse(makeListing([fileStar1, fileStar2, fileHidden]), {
            headers: { 'X-Outpost-Latest-Seq': '101' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          requestOrder.push(`delta:${url.searchParams.get('since')}`);
          expect(url.searchParams.get('pillars')).toBe('drive');
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          requestOrder.push('tags');
          return jsonResponse({ items: tags }, { headers: { 'X-Outpost-Latest-Seq': '102' } });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const steps: DriveBackgroundPrefetchStepEvent[] = [];
      const result = await h.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
        onStep: (event) => {
          steps.push(event);
        },
      });

      expect(result).toEqual({
        strategy: 'recursive',
        treeComplete: true,
        itemsCached: 8, // 1 recent + 2 starred + 5 recursive
        foldersVisited: 0,
        recursivePagesFetched: 2,
        deltaChangesReplayed: 0,
        recentCount: 1,
        starredCount: 2,
        tagsCount: 2,
        stoppedOnDiskFull: false,
        aborted: false,
        staleGeneration: false,
        skippedSweepDueToFenceDrop: false,
        failedSteps: [],
      });

      // Used backgroundApiClient by default and ran in exact order.
      expect(h.fgRequests).toHaveLength(0);
      expect(h.bgRequests.length).toBeGreaterThan(0);
      expect(requestOrder).toEqual([
        'recent',
        'starred:p1',
        'starred:star_p2',
        'recursive:p1',
        'recursive:rec_p2',
        'delta:100',
        'tags',
      ]);

      // All 5 incremental `onStep` launch snapshots emitted in order with `showHidden: true` from preferences.
      expect(steps.map((s) => s.kind)).toEqual([
        'recent',
        'starred',
        'tags',
        'root_listing',
        'root_folders',
      ]);
      expect(steps[0]).toMatchObject({ kind: 'recent', showHidden: true, latestSeq: '50' });
      expect(steps[1]).toMatchObject({ kind: 'starred', showHidden: true, latestSeq: '51' });
      expect(steps[2]).toMatchObject({ kind: 'tags', tags, latestSeq: '102' });
      expect(steps[3]).toMatchObject({ kind: 'root_listing', showHidden: true });
      expect(steps[4]).toMatchObject({ kind: 'root_folders', showHidden: true });

      // Multi-page Starred snapshot persisted ALL 2 starred items with `hasMore: false`.
      const cachedStarred = await h.store.readListing({
        view: 'starred',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: true,
      });
      expect(cachedStarred.hasCachedData).toBe(true);
      expect((cachedStarred.listing.items ?? []).map((i) => i.id)).toEqual([
        'fil_star_1',
        'fil_star_2',
      ]);

      // Tree metadata marked complete and tags readable offline.
      const treeMeta = await h.store.readTreeMeta();
      expect(treeMeta).toEqual({
        complete: true,
        strategy: 'recursive',
        syncedAt: '2026-04-12T12:00:00.000Z',
        itemCount: 5,
      });
      expect(await h.store.readTags()).toEqual(tags);
    } finally {
      await h.env.cleanup();
    }
  });

  it('caps Starred pagination at 20 pages, marks snapshot hasMore=true, and tolerates best-effort tags failure', async () => {
    const h = await createDrivePrefetchHarness();
    try {
      let starredPages = 0;
      const allStarItems: DriveItem[] = Array.from(
        { length: DRIVE_STARRED_MAX_PAGES + 2 },
        (_, idx) =>
          makeDriveItem({
            id: `fil_s_${idx}`,
            name: `Star-${String(idx).padStart(2, '0')}.txt`,
            path: `Star-${String(idx).padStart(2, '0')}.txt`,
            starred: true,
          }),
      );

      h.setHandler((url) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          const idx = starredPages;
          starredPages += 1;
          return jsonResponse(
            makeListing([allStarItems[idx]!], {
              has_more: true,
              next_cursor: `cursor_${starredPages}`,
            }),
          );
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          return jsonResponse(makeListing(allStarItems), {
            headers: { 'X-Outpost-Latest-Seq': '200' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ detail: 'tags unavailable' }, { status: 503 });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const res = await h.store.prefetchBackground({ now: '2026-04-12T12:00:00.000Z' });
      expect(starredPages).toBe(DRIVE_STARRED_MAX_PAGES);
      expect(res.starredCount).toBe(DRIVE_STARRED_MAX_PAGES);
      expect(res.tagsCount).toBe(0);
      expect(res.treeComplete).toBe(true);
      expect(res.failedSteps).toEqual([]);

      // Because Starred snapshot was truncated (`hasMore: true`) and tree is complete,
      // `readListing({ view: 'starred' })` falls back to `drive_cached_items` and sees all 22!
      const cachedStarred = await h.store.readListing({
        view: 'starred',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(cachedStarred.listing.items).toHaveLength(DRIVE_STARRED_MAX_PAGES + 2);
    } finally {
      await h.env.cleanup();
    }
  });

  it('uses incremental fast path for short budget targetItemIds, routes target 404s through evictSubtree, and falls back on folder-tree-dirty or folder path change', async () => {
    const h = await createDrivePrefetchHarness();
    try {
      const folderGone = makeDriveItem({
        id: 'fld_gone',
        kind: 'folder',
        name: 'Gone',
        path: 'Gone',
      });
      const childInGone = makeDriveItem({
        id: 'fil_in_gone',
        parent_id: 'fld_gone',
        name: 'Child.pdf',
        path: 'Gone/Child.pdf',
      });
      const folderWork = makeDriveItem({
        id: 'fld_work',
        kind: 'folder',
        name: 'Work',
        path: 'Work',
      });
      const fileEdit = makeDriveItem({
        id: 'fil_edit',
        parent_id: 'fld_work',
        name: 'Notes.txt',
        path: 'Work/Notes.txt',
        size_bytes: 100,
      });

      // Seed complete tree + nested offline Note + recent opened item.
      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [folderGone, childInGone, folderWork, fileEdit], {
          now: '2026-04-12T10:00:00.000Z',
        });
        await writeCachedDriveTreeMetaTx(
          tx,
          {
            complete: true,
            strategy: 'recursive',
            syncedAt: '2026-04-12T10:00:00.000Z',
            itemCount: 4,
          },
          '2026-04-12T10:00:00.000Z',
        );
      });
      await h.notesStore.upsertOfflineNotes([
        {
          noteId: 'nt_in_gone',
          title: 'Gone Note',
          name: 'Gone Note.md',
          path: 'Gone/Gone Note.md',
          relPath: 'Gone Note.md',
          parentId: 'fld_gone',
          noteFolderId: 'fld_notes',
          content: 'Secret note inside deleted folder',
          etag: '"n1"',
          modifiedAt: '2026-04-12T10:00:00.000Z',
        },
      ]);
      await recordRecentOpenedItem(h.env.core.cache, {
        pillar: 'drive',
        itemId: 'fil_in_gone',
        title: 'Child.pdf',
      });
      await recordRecentOpenedItem(h.env.core.cache, {
        pillar: 'notes',
        itemId: 'nt_in_gone',
        title: 'Gone Note',
      });

      let recursiveCalls = 0;
      const preToken = h.store.captureFenceToken();

      h.setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'recent') {
          return jsonResponse(makeListing([fileEdit]));
        }
        if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items/fil_edit') {
          return jsonResponse({ ...fileEdit, size_bytes: 999 });
        }
        if (url.pathname === '/api/v1/drive/items/fld_gone') {
          return jsonResponse({ detail: 'not found' }, { status: 404 });
        }
        if (
          url.pathname === '/api/v1/drive/items' &&
          url.searchParams.get('recursive') === 'true'
        ) {
          recursiveCalls += 1;
          return jsonResponse(makeListing([folderWork, { ...fileEdit, size_bytes: 999 }]), {
            headers: { 'X-Outpost-Latest-Seq': '300' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      // 1. Incremental fast path succeeds without calling recursive=true, and evicts fld_gone subtree.
      const incRes = await h.store.prefetchBackground({
        budget: 'short',
        targetItemIds: ['fil_edit', 'fld_gone'],
        now: '2026-04-12T12:00:00.000Z',
      });
      expect(incRes.strategy).toBe('incremental');
      expect(incRes.treeComplete).toBe(true);
      expect(recursiveCalls).toBe(0);

      expect((await h.store.readItem('fil_edit'))?.size_bytes).toBe(999);
      expect(await h.store.readItem('fld_gone')).toBeNull();
      expect(await h.store.readItem('fil_in_gone')).toBeNull();
      expect(await h.notesStore.readNote('nt_in_gone')).toBeNull();
      expect(await listRecentOpenedItems(h.env.core.cache)).toEqual([]);
      expect(h.env.core.fences.isIdFenced('drive', 'fld_gone', preToken)).toBe(true);
      expect(h.env.core.fences.isIdFenced('drive', 'fil_in_gone', preToken)).toBe(true);
      expect(h.env.core.fences.isIdFenced('notes', 'nt_in_gone', preToken)).toBe(true);

      // 2. Folder path change during incremental target fetch falls back to full recursive walk.
      const renamedFolder: DriveItem = { ...folderWork, name: 'WorkRenamed', path: 'WorkRenamed' };
      h.setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items/fld_work') {
          return jsonResponse(renamedFolder);
        }
        if (
          url.pathname === '/api/v1/drive/items' &&
          url.searchParams.get('recursive') === 'true'
        ) {
          recursiveCalls += 1;
          return jsonResponse(
            makeListing([
              renamedFolder,
              { ...fileEdit, path: 'WorkRenamed/Notes.txt', size_bytes: 999 },
            ]),
            { headers: { 'X-Outpost-Latest-Seq': '310' } },
          );
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const pathChangeRes = await h.store.prefetchBackground({
        budget: 'short',
        targetItemIds: ['fld_work'],
        now: '2026-04-12T12:05:00.000Z',
      });
      expect(pathChangeRes.strategy).toBe('recursive');
      expect(pathChangeRes.treeComplete).toBe(true);
      expect(recursiveCalls).toBe(1);
      expect((await h.store.readItem('fil_edit'))?.path).toBe('WorkRenamed/Notes.txt');

      // 3. `drive:cached:folder-tree-dirty` marker (set by Phase 1 folder upsert) forces fallback
      //    and is cleared atomically when the verified-complete sweep commits.
      await h.coordinator.reconcileSyncChanges([
        {
          seq: 311,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fld_work',
          etag: '"folder-v2"',
          op: 'upsert',
        },
      ]);
      expect(await isDriveFolderTreeDirty(h.env.core.cache)).toBe(true);

      const dirtyFallbackRes = await h.store.prefetchBackground({
        budget: 'short',
        targetItemIds: ['fil_edit'],
        now: '2026-04-12T12:10:00.000Z',
      });
      expect(dirtyFallbackRes.strategy).toBe('recursive');
      expect(dirtyFallbackRes.treeComplete).toBe(true);
      expect(recursiveCalls).toBe(2);
      expect(await isDriveFolderTreeDirty(h.env.core.cache)).toBe(false);
    } finally {
      await h.env.cleanup();
    }
  });

  it('replays #1284 deltas, restarts once on tooManyUpserts, and skips sweep on malformed pagination cursor', async () => {
    const h = await createDrivePrefetchHarness();
    try {
      const fileOld = makeDriveItem({ id: 'fil_old', name: 'Old.txt', path: 'Old.txt' });
      const fileKeep = makeDriveItem({ id: 'fil_keep', name: 'Keep.txt', path: 'Keep.txt' });
      const fileNew = makeDriveItem({ id: 'fil_new', name: 'New.txt', path: 'New.txt' });
      const fileTrashed = makeDriveItem({
        id: 'fil_trashed',
        name: 'Trashed.txt',
        path: 'Trashed.txt',
      });

      // Seed an old row + a newer concurrent row written AFTER prefetch start.
      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [fileOld], {
          now: '2026-04-12T10:00:00.000Z',
        });
      });

      // Part A: Malformed pagination cursor never sweeps `fil_old` and leaves treeComplete=false.
      h.setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (
          url.pathname === '/api/v1/drive/items' &&
          url.searchParams.get('recursive') === 'true'
        ) {
          return jsonResponse(makeListing([fileKeep], { has_more: true, next_cursor: null }), {
            headers: { 'X-Outpost-Latest-Seq': '400' },
          });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const malformedRes = await h.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
      });
      expect(malformedRes.treeComplete).toBe(false);
      expect(await h.store.readTreeMeta()).toBeNull();
      expect(await h.store.readItem('fil_old')).not.toBeNull();

      // Part B: Attempt 1 hits `tooManyUpserts` (>250); Attempt 2 restarts cleanly, replays
      //         an upsert (`fil_new`) + `trash_item` upsert (`fil_trashed`), sweeps `fil_old`
      //         from bulk & FTS5, and preserves a concurrent newer write (`onlyAtOrBeforeCachedAt`).
      const concurrentNewer = makeDriveItem({
        id: 'fil_concurrent_newer',
        name: 'Concurrent.txt',
        path: 'Concurrent.txt',
      });
      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [concurrentNewer], {
          now: '2026-04-12T12:30:00.000Z',
        });
      });

      let recursiveAttempt = 0;
      const hugeDeltaChanges: StoreSyncChange[] = Array.from(
        { length: DRIVE_DELTA_REPLAY_MAX_UPSERTS + 1 },
        (_, i) => ({
          seq: 501 + i,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: `fil_bulk_${i}`,
          op: 'upsert',
        }),
      );

      h.setHandler((url) => {
        if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (
          url.pathname === '/api/v1/drive/items' &&
          url.searchParams.get('recursive') === 'true'
        ) {
          recursiveAttempt += 1;
          return jsonResponse(makeListing([fileKeep, fileTrashed]), {
            headers: { 'X-Outpost-Latest-Seq': recursiveAttempt === 1 ? '500' : '800' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          const since = url.searchParams.get('since');
          if (since === '500') {
            return jsonResponse({ items: hugeDeltaChanges, has_more: false });
          }
          return jsonResponse({
            items: [
              {
                seq: 801,
                pillar: 'drive',
                resource_type: 'item',
                resource_id: 'fil_new',
                op: 'upsert',
              },
              {
                seq: 802,
                pillar: 'drive',
                resource_type: 'trash_item',
                resource_id: 'fil_trashed',
                op: 'upsert',
              },
            ],
            has_more: false,
          });
        }
        if (url.pathname === '/api/v1/drive/items/fil_new') {
          return jsonResponse(fileNew);
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const restartRes = await h.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
      });
      expect(recursiveAttempt).toBe(2);
      expect(restartRes.treeComplete).toBe(true);
      expect(restartRes.recursivePagesFetched).toBe(2);
      expect(restartRes.deltaChangesReplayed).toBe(DRIVE_DELTA_REPLAY_MAX_UPSERTS + 1 + 2);

      // `fil_old` swept from BOTH bulk and FTS5; `fil_trashed` evicted; `fil_new`, `fil_keep`,
      // and `fil_concurrent_newer` (cached_at > sweepCutoffIso) all preserved!
      expect(await h.store.readItem('fil_old')).toBeNull();
      expect(await h.search.searchDrive('Old')).toEqual([]);
      expect(await h.store.readItem('fil_trashed')).toBeNull();
      expect(await h.store.readItem('fil_keep')).not.toBeNull();
      expect(await h.store.readItem('fil_new')).not.toBeNull();
      expect(await h.store.readItem('fil_concurrent_newer')).not.toBeNull();
      expect((await h.store.readTreeMeta())?.complete).toBe(true);
    } finally {
      await h.env.cleanup();
    }
  });

  it('supports resumable BFS checkpoints (save -> resume -> clear), subfolder 404 handling, and delta replay on older Instances', async () => {
    const h = await createDrivePrefetchHarness({
      capabilities: ['drive'], // No `drive_recursive_list` -> BFS fallback
    });
    try {
      const fldA = makeDriveItem({ id: 'fld_a', kind: 'folder', name: 'A', path: 'A' });
      const fldGone = makeDriveItem({ id: 'fld_gone', kind: 'folder', name: 'Gone', path: 'Gone' });
      const filInA = makeDriveItem({
        id: 'fil_in_a',
        parent_id: 'fld_a',
        name: 'InsideA.txt',
        path: 'A/InsideA.txt',
      });
      const filStale = makeDriveItem({ id: 'fil_stale', name: 'Stale.txt', path: 'Stale.txt' });
      const filDeltaAdded = makeDriveItem({
        id: 'fil_delta_added',
        name: 'AddedMidBfs.txt',
        path: 'AddedMidBfs.txt',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [filStale], {
          now: '2026-04-12T09:00:00.000Z',
        });
      });

      h.setHandler((url) => {
        const view = url.searchParams.get('view');
        const parentId = url.searchParams.get('parent_id');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'folder') {
          if (!parentId) {
            return jsonResponse(makeListing([fldA, fldGone]), {
              headers: { 'X-Outpost-Latest-Seq': '900' },
            });
          }
          if (parentId === 'fld_a') {
            return jsonResponse(makeListing([filInA]));
          }
          if (parentId === 'fld_gone') {
            return jsonResponse({ detail: 'folder deleted' }, { status: 404 });
          }
        }
        if (url.pathname === '/api/v1/sync/changes') {
          expect(url.searchParams.get('since')).toBe('900');
          return jsonResponse({
            items: [
              {
                seq: 901,
                pillar: 'drive',
                resource_type: 'item',
                resource_id: 'fil_delta_added',
                op: 'upsert',
              },
            ],
            has_more: false,
          });
        }
        if (url.pathname === '/api/v1/drive/items/fil_delta_added') {
          return jsonResponse(filDeltaAdded);
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      // Run 1: Hit maxBfsFolders=1 (root only) -> saves checkpoint, does NOT sweep `fil_stale`.
      const run1 = await h.store.prefetchBackground({
        bfsConcurrency: 1,
        maxBfsFolders: 1,
        now: '2026-04-12T12:00:00.000Z',
      });
      expect(run1.strategy).toBe('bfs');
      expect(run1.treeComplete).toBe(false);
      expect(run1.foldersVisited).toBe(1);
      expect(await h.store.readItem('fil_stale')).not.toBeNull();

      const checkpoint = await readDriveBfsCheckpoint(h.env.core.cache);
      expect(checkpoint).not.toBeNull();
      expect(checkpoint?.remainingQueue).toEqual(['fld_a', 'fld_gone']);
      expect(checkpoint?.page1Seq).toBe('900');

      // Run 2: Resumes from checkpoint, visits `fld_a`, handles `fld_gone` 404, replays delta,
      //        clears checkpoint, sweeps `fil_stale`, and marks treeComplete=true.
      const run2 = await h.store.prefetchBackground({
        bfsConcurrency: 1,
        now: '2026-04-12T12:05:00.000Z',
      });
      expect(run2.strategy).toBe('bfs');
      expect(run2.treeComplete).toBe(true);
      expect(run2.foldersVisited).toBe(2);
      expect(run2.deltaChangesReplayed).toBe(1);
      expect(run2.failedSteps).toEqual([]);

      expect(await readDriveBfsCheckpoint(h.env.core.cache)).toBeNull();
      expect(await h.store.readItem('fil_stale')).toBeNull();
      expect(await h.store.readItem('fld_gone')).toBeNull();
      expect(await h.store.readItem('fld_a')).not.toBeNull();
      expect(await h.store.readItem('fil_in_a')).not.toBeNull();
      expect(await h.store.readItem('fil_delta_added')).not.toBeNull();
      expect(await h.store.readTreeMeta()).toMatchObject({
        complete: true,
        strategy: 'bfs',
      });
    } finally {
      await h.env.cleanup();
    }
  });

  it('prevents mid-run delete resurrection and clears deletedDuringRun when a mid-run restore commits via coordinator hooks', async () => {
    const h = await createDrivePrefetchHarness();
    try {
      const fileKeep = makeDriveItem({ id: 'fil_keep', name: 'Keep.txt', path: 'Keep.txt' });
      const fileDeletedMidRun = makeDriveItem({
        id: 'fil_deleted_mid',
        name: 'DeletedMid.txt',
        path: 'DeletedMid.txt',
      });
      const fileRestoredMidRun = makeDriveItem({
        id: 'fil_restored_mid',
        name: 'RestoredMid.txt',
        path: 'RestoredMid.txt',
      });
      const fileDeletedBeforePage2 = makeDriveItem({
        id: 'fil_deleted_p2',
        name: 'DeletedOnP2.txt',
        path: 'DeletedOnP2.txt',
      });

      const page2Gate = createDeferred<void>();
      const page2Entered = createDeferred<void>();

      h.setHandler(async (url) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        const cursor = url.searchParams.get('cursor');

        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          if (!cursor) {
            return jsonResponse(
              makeListing([fileKeep, fileDeletedMidRun, fileRestoredMidRun], {
                has_more: true,
                next_cursor: 'p2',
              }),
              { headers: { 'X-Outpost-Latest-Seq': '1000' } },
            );
          }
          page2Entered.resolve();
          await page2Gate.promise;
          return jsonResponse(makeListing([fileDeletedBeforePage2]), {
            headers: { 'X-Outpost-Latest-Seq': '1001' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          // Server reports the mid-run delete + restore for `fil_restored_mid`.
          return jsonResponse({
            items: [
              {
                seq: 1002,
                pillar: 'drive',
                resource_type: 'trash_item',
                resource_id: 'fil_restored_mid',
                op: 'upsert',
              },
              {
                seq: 1003,
                pillar: 'drive',
                resource_type: 'item',
                resource_id: 'fil_restored_mid',
                op: 'upsert',
              },
            ],
            has_more: false,
          });
        }
        if (url.pathname === '/api/v1/drive/items/fil_restored_mid') {
          return jsonResponse({ ...fileRestoredMidRun, size_bytes: 512 });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const prefetchPromise = h.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
      });

      await page2Entered.promise;

      // 1. Mid-run deletes for `fil_deleted_mid` (already written on p1), `fil_deleted_p2`
      //    (about to arrive on p2), and `fil_restored_mid` (trashed then restored).
      await h.coordinator.reconcileSyncChanges([
        {
          seq: 1001,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fil_deleted_mid',
          op: 'delete',
        },
        {
          seq: 1002,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fil_deleted_p2',
          op: 'delete',
        },
        {
          seq: 1003,
          pillar: 'drive',
          resource_type: 'trash_item',
          resource_id: 'fil_restored_mid',
          op: 'upsert',
        },
      ]);

      // 2. Mid-run restore of `fil_restored_mid` fires coordinator's live-upsert hook,
      //    clearing `fil_restored_mid` from `deletedDuringRun`!
      await h.coordinator.reconcileSyncChanges([
        {
          seq: 1004,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fil_restored_mid',
          op: 'upsert',
        },
      ]);

      page2Gate.resolve();
      const result = await prefetchPromise;

      expect(result.treeComplete).toBe(true);
      expect(await h.store.readItem('fil_keep')).not.toBeNull();
      // Deleted items are NEVER resurrected (neither from page 1 nor page 2).
      expect(await h.store.readItem('fil_deleted_mid')).toBeNull();
      expect(await h.store.readItem('fil_deleted_p2')).toBeNull();
      expect(await h.search.searchDrive('DeletedOnP2')).toEqual([]);
      // Restored item was cleared from `deletedDuringRun`, refetched in delta replay, and survived!
      expect((await h.store.readItem('fil_restored_mid'))?.size_bytes).toBe(512);
    } finally {
      await h.env.cleanup();
    }
  });

  it('captures a fresh fenceToken per page and skips destructive tree sweep & treeMeta.complete when fence cap overflows (evictedFloorEpoch)', async () => {
    // Configure a small fence cap (4) so overflowing `evictedFloorEpoch` is fast and deterministic.
    const h = await createDrivePrefetchHarness({
      coreBundleOptions: { fences: { maxEntries: 4 } },
    });
    try {
      const preExisting = makeDriveItem({
        id: 'fil_preexisting',
        name: 'PreExisting.txt',
        path: 'PreExisting.txt',
      });
      const page1Live = makeDriveItem({
        id: 'fil_page1_live',
        name: 'Page1Live.txt',
        path: 'Page1Live.txt',
      });
      const page2Live = makeDriveItem({
        id: 'fil_page2_live',
        name: 'Page2Live.txt',
        path: 'Page2Live.txt',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [preExisting], {
          now: '2026-04-12T08:00:00.000Z',
        });
      });

      const page1Entered = createDeferred<void>();
      const page1Gate = createDeferred<void>();

      h.setHandler(async (url) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        const cursor = url.searchParams.get('cursor');

        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          if (!cursor) {
            page1Entered.resolve();
            await page1Gate.promise;
            return jsonResponse(makeListing([page1Live], { has_more: true, next_cursor: 'p2' }), {
              headers: { 'X-Outpost-Latest-Seq': '1100' },
            });
          }
          return jsonResponse(makeListing([page2Live]), {
            headers: { 'X-Outpost-Latest-Seq': '1101' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const runPromise = h.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
      });

      await page1Entered.promise;

      // Overflow the Drive tombstone fence cap (maxEntries=4) with 6 unrelated tombstones
      // while page 1 is in flight -> raises `evictedFloorEpoch` past page 1's `fenceToken`!
      for (let i = 0; i < 6; i += 1) {
        h.env.core.fences.fenceId('drive', `fil_unrelated_del_${i}`);
      }

      page1Gate.resolve();
      const result = await runPromise;

      // Page 1's live row was dropped by `evictedFloorEpoch`, whereas Page 2 captured a FRESH
      // `fenceToken > evictedFloorEpoch` and persisted `fil_page2_live`!
      expect(await h.store.readItem('fil_page1_live')).toBeNull();
      expect(await h.store.readItem('fil_page2_live')).not.toBeNull();

      // Because fence overflow dropped a live row, destructive sweep was SKIPPED
      // (`fil_preexisting` survived!) and `treeMeta.complete` was NOT set!
      expect(result.skippedSweepDueToFenceDrop).toBe(true);
      expect(result.treeComplete).toBe(false);
      expect(await h.store.readTreeMeta()).toBeNull();
      expect(await h.store.readItem('fil_preexisting')).not.toBeNull();
    } finally {
      await h.env.cleanup();
    }
  });

  it('captures a fresh fenceToken per BFS folder fetch and skips sweep & treeMeta.complete when fence cap overflows during BFS', async () => {
    const h = await createDrivePrefetchHarness({
      capabilities: ['drive'], // BFS path
      coreBundleOptions: { fences: { maxEntries: 4 } },
    });
    try {
      const preExisting = makeDriveItem({
        id: 'fil_bfs_preexisting',
        name: 'PreExistingBfs.txt',
        path: 'PreExistingBfs.txt',
      });
      const fldSub = makeDriveItem({
        id: 'fld_bfs_sub',
        kind: 'folder',
        name: 'Sub',
        path: 'Sub',
      });
      const filInRoot = makeDriveItem({
        id: 'fil_bfs_root',
        name: 'Root.txt',
        path: 'Root.txt',
      });
      const filInSub = makeDriveItem({
        id: 'fil_bfs_sub_file',
        parent_id: 'fld_bfs_sub',
        name: 'SubFile.txt',
        path: 'Sub/SubFile.txt',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [preExisting], {
          now: '2026-04-12T08:00:00.000Z',
        });
      });

      const subEntered = createDeferred<void>();
      const subGate = createDeferred<void>();

      h.setHandler(async (url) => {
        const view = url.searchParams.get('view');
        const parentId = url.searchParams.get('parent_id');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'folder') {
          if (!parentId) {
            return jsonResponse(makeListing([fldSub, filInRoot]), {
              headers: { 'X-Outpost-Latest-Seq': '1200' },
            });
          }
          if (parentId === 'fld_bfs_sub') {
            subEntered.resolve();
            await subGate.promise;
            return jsonResponse(makeListing([filInSub]));
          }
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const runPromise = h.store.prefetchBackground({
        bfsConcurrency: 1,
        now: '2026-04-12T12:00:00.000Z',
      });

      await subEntered.promise;
      // Overflow the Drive fence cap while `fld_bfs_sub` is in flight!
      for (let i = 0; i < 6; i += 1) {
        h.env.core.fences.fenceId('drive', `fil_bfs_overflow_${i}`);
      }
      subGate.resolve();

      const res = await runPromise;
      expect(res.strategy).toBe('bfs');
      expect(res.skippedSweepDueToFenceDrop).toBe(true);
      expect(res.treeComplete).toBe(false);
      // Root items were cached before overflow; sub file was dropped by overflow; pre-existing NOT swept!
      expect(await h.store.readItem('fil_bfs_root')).not.toBeNull();
      expect(await h.store.readItem('fil_bfs_sub_file')).toBeNull();
      expect(await h.store.readItem('fil_bfs_preexisting')).not.toBeNull();
      expect(await h.store.readTreeMeta()).toBeNull();
    } finally {
      await h.env.cleanup();
    }
  });

  it('serializes overlapping prefetches per store instance while keeping two workspaces completely isolated (ADR-0036)', async () => {
    const wsA = await createDrivePrefetchHarness({
      scope: { instanceUrl: 'https://alpha.example.test', userId: 'usr_a' },
    });
    const wsB = await createDrivePrefetchHarness({
      scope: { instanceUrl: 'https://beta.example.test', userId: 'usr_b' },
    });

    try {
      const wsAGate = createDeferred<void>();
      const wsAEntered = createDeferred<void>();
      const wsATimeline: string[] = [];
      let wsARunCount = 0;

      wsA.setHandler(async (url) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          wsARunCount += 1;
          const runId = wsARunCount;
          wsATimeline.push(`start:${runId}`);
          if (runId === 1) {
            wsAEntered.resolve();
            await wsAGate.promise;
          }
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          return jsonResponse(
            makeListing([makeDriveItem({ id: 'fil_shared_id', name: 'A.txt', path: 'A.txt' })]),
            { headers: { 'X-Outpost-Latest-Seq': '10' } },
          );
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          wsATimeline.push(`end:${wsARunCount}`);
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      wsB.setHandler((url) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          return jsonResponse(
            makeListing([makeDriveItem({ id: 'fil_shared_id', name: 'B.txt', path: 'B.txt' })]),
            { headers: { 'X-Outpost-Latest-Seq': '20' } },
          );
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      // Start run 1 on Workspace A (pauses inside recent).
      const runA1 = wsA.store.prefetchBackground();
      await wsAEntered.promise;

      // Start run 2 on Workspace A (must queue behind run 1) AND run 3 with abort signal (must bail early).
      const runA2 = wsA.store.prefetchBackground();
      const abortRun3 = new AbortController();
      const runA3 = wsA.store.prefetchBackground({ signal: abortRun3.signal });
      abortRun3.abort();
      const resA3 = await runA3;
      expect(resA3.aborted).toBe(true);

      // While Workspace A is blocked AND has a mid-run tombstone for `fil_shared_id`,
      // Workspace B runs immediately in parallel and caches its own `fil_shared_id` untouched!
      wsA.store.notifyDriveTombstones(['fil_shared_id']);
      const resB = await wsB.store.prefetchBackground();
      expect(resB.treeComplete).toBe(true);
      expect((await wsB.store.readItem('fil_shared_id'))?.name).toBe('B.txt');

      // Release Workspace A run 1 -> run 1 finishes before run 2 starts!
      wsAGate.resolve();
      const [resA1, resA2] = await Promise.all([runA1, runA2]);
      expect(resA1.treeComplete).toBe(true);
      expect(resA2.treeComplete).toBe(true);
      expect(wsATimeline).toEqual(['start:1', 'end:1', 'start:2', 'end:2']);
      // Run 2 saw `fil_shared_id` cleanly (run 1's `deletedDuringRun` was scoped strictly to run 1).
      expect((await wsA.store.readItem('fil_shared_id'))?.name).toBe('A.txt');
    } finally {
      await wsA.env.cleanup();
      await wsB.env.cleanup();
    }
  });

  it('halts cleanly on caller abort, rebuild generation overtake, session teardown, and per-run disk-full errors', async () => {
    // 1. Rebuild generation overtake during prefetch discards pre-rebuild writes cleanly.
    const hRebuild = await createDrivePrefetchHarness();
    try {
      const entered = createDeferred<void>();
      const gate = createDeferred<void>();

      hRebuild.setHandler(async (url) => {
        if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'recent') {
          entered.resolve();
          await gate.promise;
          return jsonResponse(
            makeListing([
              makeDriveItem({ id: 'fil_pre_rebuild', name: 'Old.txt', path: 'Old.txt' }),
            ]),
          );
        }
        return jsonResponse(makeListing([]));
      });

      const runPromise = hRebuild.store.prefetchBackground();
      await entered.promise;

      await hRebuild.env.core.cache.rebuild();
      gate.resolve();

      const res = await runPromise;
      expect(res.staleGeneration).toBe(true);
      expect(res.treeComplete).toBe(false);
      expect(await hRebuild.store.readItem('fil_pre_rebuild')).toBeNull();
    } finally {
      await hRebuild.env.cleanup();
    }

    // 2. Per-run DiskFullGuard halts cleanly on SQLITE_FULL and does not permanently poison later runs.
    const hDiskFull = await createDrivePrefetchHarness();
    try {
      hDiskFull.setHandler((url) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(
            makeListing([
              makeDriveItem({ id: 'fil_df', name: 'DiskFull.txt', path: 'DiskFull.txt' }),
            ]),
          );
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          return jsonResponse(
            makeListing([
              makeDriveItem({ id: 'fil_df', name: 'DiskFull.txt', path: 'DiskFull.txt' }),
            ]),
            { headers: { 'X-Outpost-Latest-Seq': '50' } },
          );
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      hDiskFull.env.sqlite.failNextTransaction(
        Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 }),
      );
      const run1Guard = createDiskFullGuard();
      const dfRes = await hDiskFull.store.prefetchBackground({ diskFullGuard: run1Guard });
      expect(dfRes.stoppedOnDiskFull).toBe(true);
      expect(dfRes.treeComplete).toBe(false);
      expect(run1Guard.isDiskFull()).toBe(true);

      // Next run uses a fresh per-run guard and succeeds normally once space returns.
      const recoveryRes = await hDiskFull.store.prefetchBackground();
      expect(recoveryRes.stoppedOnDiskFull).toBe(false);
      expect(recoveryRes.treeComplete).toBe(true);
      expect(await hDiskFull.store.readItem('fil_df')).not.toBeNull();
    } finally {
      await hDiskFull.env.cleanup();
    }

    // 3. Session teardown aborts active prefetch, detaches coordinator hooks, and drains before storage.close().
    const hTeardown = await createDrivePrefetchHarness();
    try {
      const entered = createDeferred<void>();
      hTeardown.setHandler((url, init) => {
        if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'recent') {
          entered.resolve();
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }
        return jsonResponse(makeListing([]));
      });

      const runPromise = hTeardown.store.prefetchBackground();
      await entered.promise;

      await hTeardown.env.runSessionTeardown();
      const res = await runPromise;
      expect(res.aborted).toBe(true);
      expect(res.treeComplete).toBe(false);
      expect(hTeardown.env.events).toEqual(['teardown:start', 'teardown:done', 'storage:close']);
    } finally {
      await hTeardown.env.cleanup();
    }
  });

  it('assembles a frozen DriveReadThroughStore exposing captureFenceToken, captureGeneration, and all read/fetch/projection/reconcile methods', async () => {
    const h = await createDrivePrefetchHarness();
    try {
      expect(Object.isFrozen(h.store)).toBe(true);

      const token1 = h.store.captureFenceToken();
      const token2 = h.store.captureFenceToken();
      expect(token2).toBeGreaterThan(token1);
      expect(h.store.captureGeneration()).toBe(h.env.core.cache.getRebuildGeneration());

      const folder = makeDriveItem({
        id: 'fld_root_sub',
        kind: 'folder',
        name: 'Sub',
        path: 'Sub',
      });
      const pdfFile = makeDriveItem({
        id: 'fil_pdf',
        parent_id: 'fld_root_sub',
        name: 'Report.pdf',
        path: 'Sub/Report.pdf',
        mime_type: 'application/pdf',
      });

      const upsertRes = await h.store.upsertCachedItems([folder, pdfFile]);
      expect(upsertRes.ok).toBe(true);
      expect(upsertRes.writtenCount).toBe(2);

      await h.store.markFolderListed(null);
      expect(await h.store.isFolderListed(null)).toBe(true);
      await h.store.writeFolderLayout('fld_root_sub', 'grid');
      expect(await h.store.readFolderLayout('fld_root_sub')).toBe('grid');

      expect((await h.store.readItemsByIds(['fld_root_sub', 'fil_pdf'])).map((i) => i.id)).toEqual([
        'fld_root_sub',
        'fil_pdf',
      ]);
      expect(await h.store.readParentId('fld_root_sub')).toBeNull();
      expect(await h.store.readParentId('fil_pdf')).toBe('fld_root_sub');
      expect((await h.store.readParentMap()).get('fil_pdf')).toBe('fld_root_sub');

      const nonNotes = await h.store.lookupKnownNonNoteDriveIds(['fld_root_sub', 'fil_pdf']);
      expect(nonNotes.has('fld_root_sub')).toBe(true);
      expect(nonNotes.has('fil_pdf')).toBe(true);

      const evictRes = await h.store.evictSubtree('fld_root_sub');
      expect(evictRes.ok).toBe(true);
      expect(await h.store.readItem('fld_root_sub')).toBeNull();
      expect(await h.store.readItem('fil_pdf')).toBeNull();
    } finally {
      await h.env.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // Critic review regression tests (findings #1–#8)
  // ---------------------------------------------------------------------------

  it('terminates BFS cleanly without looping on missing cursor, repeated cursor, or >25-page folder (finding #1)', async () => {
    // Part A: Missing `next_cursor` on root and repeated `next_cursor` on a subfolder.
    const hCursor = await createDrivePrefetchHarness({ capabilities: ['drive'] });
    try {
      const preExisting = makeDriveItem({
        id: 'fil_bfs_keep',
        name: 'Keep.txt',
        path: 'Keep.txt',
      });
      await runDriveFtsTransaction(hCursor.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [preExisting], {
          now: '2026-04-12T08:00:00.000Z',
        });
      });

      const fldBadRepeat = makeDriveItem({
        id: 'fld_repeat',
        kind: 'folder',
        name: 'Repeat',
        path: 'Repeat',
      });
      const fldBadMissing = makeDriveItem({
        id: 'fld_missing',
        kind: 'folder',
        name: 'Missing',
        path: 'Missing',
      });

      let repeatCalls = 0;
      let missingCalls = 0;

      hCursor.setHandler((url) => {
        const view = url.searchParams.get('view');
        const parentId = url.searchParams.get('parent_id');
        const cursor = url.searchParams.get('cursor');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'folder') {
          if (!parentId) {
            return jsonResponse(makeListing([fldBadRepeat, fldBadMissing]), {
              headers: { 'X-Outpost-Latest-Seq': '2000' },
            });
          }
          if (parentId === 'fld_repeat') {
            repeatCalls += 1;
            // Page 1 returns cursor 'stuck', Page 2 repeats 'stuck'.
            return jsonResponse(
              makeListing([], { has_more: true, next_cursor: cursor ?? 'stuck' }),
            );
          }
          if (parentId === 'fld_missing') {
            missingCalls += 1;
            return jsonResponse(makeListing([], { has_more: true, next_cursor: null }));
          }
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const res = await hCursor.store.prefetchBackground({
        bfsConcurrency: 1,
        now: '2026-04-12T12:00:00.000Z',
      });
      expect(res.strategy).toBe('bfs');
      expect(res.treeComplete).toBe(false);
      // Each broken folder was visited once — never re-queued infinitely!
      expect(repeatCalls).toBe(2);
      expect(missingCalls).toBe(1);
      expect(res.failedSteps).toEqual(
        expect.arrayContaining(['drive:bfs:fld_repeat', 'drive:bfs:fld_missing']),
      );
      expect(await readDriveBfsCheckpoint(hCursor.env.core.cache)).toBeNull();
      expect(await hCursor.store.readTreeMeta()).toBeNull();
      expect(await hCursor.store.readItem('fil_bfs_keep')).not.toBeNull();
    } finally {
      await hCursor.env.cleanup();
    }

    // Part B: Folder exceeding `DRIVE_BFS_MAX_PAGES_PER_FOLDER` (25 pages) fails cleanly once.
    const hCap = await createDrivePrefetchHarness({ capabilities: ['drive'] });
    try {
      const preExisting = makeDriveItem({
        id: 'fil_cap_keep',
        name: 'CapKeep.txt',
        path: 'CapKeep.txt',
      });
      await runDriveFtsTransaction(hCap.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [preExisting], {
          now: '2026-04-12T08:00:00.000Z',
        });
      });

      let rootPageCalls = 0;
      hCap.setHandler((url) => {
        const view = url.searchParams.get('view');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'folder') {
          rootPageCalls += 1;
          return jsonResponse(
            makeListing(
              [
                makeDriveItem({
                  id: `fil_pg_${rootPageCalls}`,
                  name: `Pg${rootPageCalls}.txt`,
                  path: `Pg${rootPageCalls}.txt`,
                }),
              ],
              { has_more: true, next_cursor: `cur_${rootPageCalls}` },
            ),
            { headers: { 'X-Outpost-Latest-Seq': '2100' } },
          );
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const res = await hCap.store.prefetchBackground({
        bfsConcurrency: 1,
        now: '2026-04-12T12:00:00.000Z',
      });
      expect(rootPageCalls).toBe(DRIVE_BFS_MAX_PAGES_PER_FOLDER);
      expect(res.treeComplete).toBe(false);
      expect(res.failedSteps).toContain('drive:bfs:root');
      expect(await readDriveBfsCheckpoint(hCap.env.core.cache)).toBeNull();
      expect(await hCap.store.readTreeMeta()).toBeNull();
      expect(await hCap.store.readItem('fil_cap_keep')).not.toBeNull();
    } finally {
      await hCap.env.cleanup();
    }
  });

  it('marks delta replay incomplete and skips sweep when a non-disk-full SQLite error fails delta-replay persistence on both recursive and BFS paths (finding #2)', async () => {
    for (const mode of ['recursive', 'bfs'] as const) {
      const h = await createDrivePrefetchHarness({
        capabilities:
          mode === 'recursive' ? ['drive', MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST] : ['drive'],
      });
      try {
        const preExisting = makeDriveItem({
          id: `fil_stale_${mode}`,
          name: 'Stale.txt',
          path: 'Stale.txt',
        });
        const liveItem = makeDriveItem({
          id: `fil_live_${mode}`,
          name: 'Live.txt',
          path: 'Live.txt',
        });
        const deltaItem = makeDriveItem({
          id: `fil_delta_${mode}`,
          name: 'Delta.txt',
          path: 'Delta.txt',
        });

        await runDriveFtsTransaction(h.env.core, async (tx) => {
          await upsertDriveBulkAndSearchItemsTx(tx, [preExisting], {
            now: '2026-04-12T08:00:00.000Z',
          });
        });

        h.setHandler((url) => {
          const view = url.searchParams.get('view');
          const recursive = url.searchParams.get('recursive');
          if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
            return jsonResponse(makeListing([]));
          }
          if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
            return jsonResponse(makeListing([]));
          }
          if (
            url.pathname === '/api/v1/drive/items' &&
            (recursive === 'true' || view === 'folder')
          ) {
            return jsonResponse(makeListing([liveItem]), {
              headers: { 'X-Outpost-Latest-Seq': '2200' },
            });
          }
          if (url.pathname === '/api/v1/sync/changes') {
            return jsonResponse({
              items: [
                {
                  seq: 2201,
                  pillar: 'drive',
                  resource_type: 'item',
                  resource_id: deltaItem.id,
                  op: 'upsert',
                },
              ],
              has_more: false,
            });
          }
          if (url.pathname === `/api/v1/drive/items/${deltaItem.id}`) {
            // Fail the next SQLite transaction (the delta-replay upsert) with SQLITE_BUSY!
            h.env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));
            return jsonResponse(deltaItem);
          }
          if (url.pathname === '/api/v1/drive/tags') {
            return jsonResponse({ items: [] });
          }
          return jsonResponse({ detail: 'not found' }, { status: 404 });
        });

        const res = await h.store.prefetchBackground({
          now: '2026-04-12T12:00:00.000Z',
        });
        expect(res.strategy).toBe(mode);
        expect(res.stoppedOnDiskFull).toBe(false);
        expect(res.treeComplete).toBe(false);
        expect(res.failedSteps).toContain('drive:delta_replay');
        expect(await h.store.readTreeMeta()).toBeNull();
        expect(await h.store.readItem(preExisting.id)).not.toBeNull();
      } finally {
        await h.env.cleanup();
      }
    }
  });

  it('never evicts or fences an item restored & re-cached while delta replay is in flight (finding #3)', async () => {
    const h = await createDrivePrefetchHarness();
    try {
      const restoredItem = makeDriveItem({
        id: 'fil_restored_during_delta',
        name: 'Restored.txt',
        path: 'Restored.txt',
        size_bytes: 777,
      });
      const otherDeltaItem = makeDriveItem({
        id: 'fil_other_delta',
        name: 'Other.txt',
        path: 'Other.txt',
      });

      const deltaGetEntered = createDeferred<void>();
      const deltaGetGate = createDeferred<void>();

      h.setHandler(async (url) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          return jsonResponse(makeListing([restoredItem]), {
            headers: { 'X-Outpost-Latest-Seq': '2300' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          // Server reports an older delete for `fil_restored_during_delta` + an upsert for `fil_other_delta`.
          return jsonResponse({
            items: [
              {
                seq: 2301,
                pillar: 'drive',
                resource_type: 'item',
                resource_id: restoredItem.id,
                op: 'delete',
              },
              {
                seq: 2302,
                pillar: 'drive',
                resource_type: 'item',
                resource_id: otherDeltaItem.id,
                op: 'upsert',
              },
            ],
            has_more: false,
          });
        }
        if (url.pathname === `/api/v1/drive/items/${otherDeltaItem.id}`) {
          deltaGetEntered.resolve();
          await deltaGetGate.promise;
          return jsonResponse(otherDeltaItem);
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const prefetchPromise = h.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
      });

      // Wait until delta replay has already queued `fil_restored_during_delta` as a delta delete
      // and is paused fetching `fil_other_delta`.
      await deltaGetEntered.promise;

      // Now restore `fil_restored_during_delta` via live sync upsert AND re-cache its restored row!
      await h.coordinator.reconcileSyncChanges([
        {
          seq: 2303,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: restoredItem.id,
          op: 'upsert',
        },
      ]);
      const restoreToken = h.store.captureFenceToken();
      await h.store.upsertCachedItems([restoredItem], {
        fenceToken: restoreToken,
        now: '2026-04-12T12:01:00.000Z',
      });

      deltaGetGate.resolve();
      const res = await prefetchPromise;

      expect(res.treeComplete).toBe(true);
      // Restored item MUST survive run-end eviction and sweep, and MUST NOT be fenced for post-restore tokens!
      expect((await h.store.readItem(restoredItem.id))?.size_bytes).toBe(777);
      expect(h.env.core.fences.isIdFenced('drive', restoredItem.id, restoreToken)).toBe(false);
    } finally {
      await h.env.cleanup();
    }
  });

  it('does not mark BFS folder listed or tree complete when items are dropped as stale via write-order LRU evictedFloorToken (finding #4)', async () => {
    const h = await createDrivePrefetchHarness({
      capabilities: ['drive'], // BFS path
      writeOrder: { maxEntries: 4 },
    });
    try {
      const preExisting = makeDriveItem({
        id: 'fil_wo_preexisting',
        name: 'PreExisting.txt',
        path: 'PreExisting.txt',
      });
      const fldSub = makeDriveItem({
        id: 'fld_wo_sub',
        kind: 'folder',
        name: 'WoSub',
        path: 'WoSub',
      });
      const filInSub = makeDriveItem({
        id: 'fil_wo_in_sub',
        parent_id: 'fld_wo_sub',
        name: 'MissingIfStale.txt',
        path: 'WoSub/MissingIfStale.txt',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [preExisting], {
          now: '2026-04-12T08:00:00.000Z',
        });
      });

      const subEntered = createDeferred<void>();
      const subGate = createDeferred<void>();

      h.setHandler(async (url) => {
        const view = url.searchParams.get('view');
        const parentId = url.searchParams.get('parent_id');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'folder') {
          if (!parentId) {
            return jsonResponse(makeListing([fldSub]), {
              headers: { 'X-Outpost-Latest-Seq': '2400' },
            });
          }
          if (parentId === 'fld_wo_sub') {
            subEntered.resolve();
            await subGate.promise;
            return jsonResponse(makeListing([filInSub]));
          }
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const runPromise = h.store.prefetchBackground({
        bfsConcurrency: 1,
        now: '2026-04-12T12:00:00.000Z',
      });

      await subEntered.promise;
      // Commit 6 unrelated writes while `fld_wo_sub` is in flight so `writeOrder` (cap 4)
      // advances `evictedFloorToken` strictly past `fld_wo_sub`'s pre-fetch `pageFenceToken`!
      for (let i = 0; i < 6; i += 1) {
        const token = h.store.captureFenceToken();
        await h.store.upsertCachedItems(
          [
            makeDriveItem({
              id: `fil_unrelated_wo_${i}`,
              name: `Unrelated${i}.txt`,
              path: `Unrelated${i}.txt`,
            }),
          ],
          { fenceToken: token, now: '2026-04-12T12:01:00.000Z' },
        );
      }

      subGate.resolve();
      const res = await runPromise;

      expect(res.strategy).toBe('bfs');
      expect(await h.store.readItem('fil_wo_in_sub')).toBeNull();
      // Folder MUST NOT be marked listed (would falsely claim "This folder is empty")!
      expect(await h.store.isFolderListed('fld_wo_sub')).toBe(false);
      // Tree MUST NOT be marked complete and pre-existing rows MUST NOT be swept!
      expect(res.treeComplete).toBe(false);
      expect(await h.store.readTreeMeta()).toBeNull();
      expect(await h.store.readItem('fil_wo_preexisting')).not.toBeNull();
    } finally {
      await h.env.cleanup();
    }
  });

  it('preserves a newer drive:cached:folder-tree-dirty marker written while a full-tree walk is in flight (finding #5)', async () => {
    const h = await createDrivePrefetchHarness();
    try {
      const folder = makeDriveItem({
        id: 'fld_move_race',
        kind: 'folder',
        name: 'MoveRace',
        path: 'MoveRace',
      });
      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [folder], {
          now: '2026-04-12T10:00:00.000Z',
        });
      });

      const deltaEntered = createDeferred<void>();
      const deltaGate = createDeferred<void>();

      h.setHandler(async (url) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          return jsonResponse(makeListing([folder]), {
            headers: { 'X-Outpost-Latest-Seq': '2500' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          deltaEntered.resolve();
          await deltaGate.promise;
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const runPromise = h.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
      });
      await deltaEntered.promise;

      // Sync receives a folder rename/move while delta replay is in flight -> sets a NEW dirty marker.
      await h.coordinator.reconcileSyncChanges([
        {
          seq: 2501,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fld_move_race',
          etag: '"etag-newer-rename"',
          op: 'upsert',
        },
      ]);
      expect(await isDriveFolderTreeDirty(h.env.core.cache)).toBe(true);

      deltaGate.resolve();
      const res = await runPromise;
      expect(res.treeComplete).toBe(true);
      // Sweep MUST NOT clear the newer `folder-tree-dirty` marker written after the walk started!
      expect(await isDriveFolderTreeDirty(h.env.core.cache)).toBe(true);
    } finally {
      await h.env.cleanup();
    }
  });

  it('substitutes fresher drive_cached_items rows and drops unstarred items in multi-page Starred snapshots (finding #6)', async () => {
    const h = await createDrivePrefetchHarness();
    try {
      const starA = makeDriveItem({
        id: 'fil_star_a',
        name: 'OldA.pdf',
        path: 'OldA.pdf',
        starred: true,
      });
      const starB = makeDriveItem({
        id: 'fil_star_b',
        name: 'OldB.pdf',
        path: 'OldB.pdf',
        starred: true,
      });
      const starC = makeDriveItem({
        id: 'fil_star_c',
        name: 'StarC.pdf',
        path: 'StarC.pdf',
        starred: true,
      });

      const page2Entered = createDeferred<void>();
      const page2Gate = createDeferred<void>();

      h.setHandler(async (url) => {
        const view = url.searchParams.get('view');
        const cursor = url.searchParams.get('cursor');
        const recursive = url.searchParams.get('recursive');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          if (!cursor) {
            return jsonResponse(
              makeListing([starA, starB], { has_more: true, next_cursor: 'star_p2' }),
            );
          }
          page2Entered.resolve();
          await page2Gate.promise;
          return jsonResponse(makeListing([starC]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          return jsonResponse(
            makeListing([
              { ...starA, name: 'UnstarredA.pdf', path: 'UnstarredA.pdf', starred: false },
              { ...starB, name: 'RenamedB.pdf', path: 'RenamedB.pdf', starred: true },
              starC,
            ]),
            { headers: { 'X-Outpost-Latest-Seq': '2600' } },
          );
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const runPromise = h.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
      });

      await page2Entered.promise;

      // Between Starred page 1 and page 2, `fil_star_a` is renamed & unstarred and `fil_star_b` is renamed.
      await h.store.upsertCachedItems(
        [
          { ...starA, name: 'UnstarredA.pdf', path: 'UnstarredA.pdf', starred: false },
          { ...starB, name: 'RenamedB.pdf', path: 'RenamedB.pdf', starred: true },
        ],
        { now: '2026-04-12T12:00:05.000Z' },
      );

      page2Gate.resolve();
      const res = await runPromise;
      expect(res.treeComplete).toBe(true);

      const starredListing = await h.store.readListing({
        view: 'starred',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect((starredListing.listing.items ?? []).map((i) => ({ id: i.id, name: i.name }))).toEqual(
        [
          { id: 'fil_star_b', name: 'RenamedB.pdf' },
          { id: 'fil_star_c', name: 'StarC.pdf' },
        ],
      );
    } finally {
      await h.env.cleanup();
    }
  });

  it('excludes Page 1 Starred items (self or parent_id) fenced via markSyncTombstones between Page 1 and Page 2 and refuses to clobber a fresher foreground Starred snapshot', async () => {
    // Part A: `wireCoordinatorHooks: false` ensures `deletedDuringRun` does not mask
    // per-entry `entry.fenceToken` and `parent_id` tombstone fence checks during aggregation.
    const h = await createDrivePrefetchHarness({ wireCoordinatorHooks: false });
    try {
      const starDirect = makeDriveItem({
        id: 'fil_star_direct_del',
        name: 'DirectDel.pdf',
        path: 'DirectDel.pdf',
        starred: true,
      });
      const starInDelFolder = makeDriveItem({
        id: 'fil_star_in_del_folder',
        parent_id: 'fld_star_del_parent',
        name: 'ChildOfDelFolder.pdf',
        path: 'DelParent/ChildOfDelFolder.pdf',
        starred: true,
      });
      const starSurvivor = makeDriveItem({
        id: 'fil_star_survivor',
        name: 'Survivor.pdf',
        path: 'Survivor.pdf',
        starred: true,
      });
      const starPage2 = makeDriveItem({
        id: 'fil_star_p2',
        name: 'Page2Star.pdf',
        path: 'Page2Star.pdf',
        starred: true,
      });

      const page1Entered = createDeferred<void>();
      const page1Gate = createDeferred<void>();

      h.setHandler(async (url) => {
        const view = url.searchParams.get('view');
        const cursor = url.searchParams.get('cursor');
        const recursive = url.searchParams.get('recursive');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          if (!cursor) {
            page1Entered.resolve();
            await page1Gate.promise;
            return jsonResponse(
              makeListing([starDirect, starInDelFolder, starSurvivor], {
                has_more: true,
                next_cursor: 'star_p2',
              }),
            );
          }
          return jsonResponse(makeListing([starPage2]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          return jsonResponse(makeListing([starSurvivor, starPage2]), {
            headers: { 'X-Outpost-Latest-Seq': '2700' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      let snapshotRightAfterStarred: readonly string[] | null = null;
      const runPromise = h.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
        onStep: async (event) => {
          if (event.kind === 'starred') {
            const snap = await readCachedDriveViewSnapshot(h.env.core.cache, 'starred', false);
            snapshotRightAfterStarred = (snap?.items ?? []).map((i) => i.id);
          }
        },
      });

      await page1Entered.promise;

      // After Page 1 captured T1 and BEFORE Page 2 captures T2, fence both `fil_star_direct_del`
      // directly and `fld_star_del_parent` (parent of `fil_star_in_del_folder`) via
      // `markSyncTombstones` so T1 < E < T2.
      h.coordinator.markSyncTombstones([
        {
          seq: 2690,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fil_star_direct_del',
          op: 'delete',
        },
        {
          seq: 2691,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fld_star_del_parent',
          op: 'delete',
        },
      ]);

      page1Gate.resolve();
      const res = await runPromise;
      expect(res.treeComplete).toBe(true);

      // Neither fenced Page 1 item (direct or via parent_id) may be resurrected into the aggregated snapshot.
      expect(snapshotRightAfterStarred).toEqual(['fil_star_survivor', 'fil_star_p2']);
      const finalSnap = await readCachedDriveViewSnapshot(h.env.core.cache, 'starred', false);
      expect((finalSnap?.items ?? []).map((i) => i.id)).toEqual([
        'fil_star_survivor',
        'fil_star_p2',
      ]);
    } finally {
      await h.env.cleanup();
    }

    // Part B: A fresher foreground Starred fetch (T_fg with T1 < T_fg < T2) must NOT be clobbered
    // by the aggregated multi-page Starred snapshot whose Page 1 started at T1.
    const h2 = await createDrivePrefetchHarness();
    try {
      const starP1 = makeDriveItem({
        id: 'fil_star_stale_p1',
        name: 'StaleP1.pdf',
        path: 'StaleP1.pdf',
        starred: true,
      });
      const starP2 = makeDriveItem({
        id: 'fil_star_stale_p2',
        name: 'StaleP2.pdf',
        path: 'StaleP2.pdf',
        starred: true,
      });
      const starFgFresh = makeDriveItem({
        id: 'fil_star_fg_fresh',
        name: 'FgFresh.pdf',
        path: 'FgFresh.pdf',
        starred: true,
      });

      const page1Entered = createDeferred<void>();
      const page1Gate = createDeferred<void>();

      h2.setHandler(async (url, _init, client) => {
        const view = url.searchParams.get('view');
        const cursor = url.searchParams.get('cursor');
        const recursive = url.searchParams.get('recursive');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          if (client === 'fg') {
            return jsonResponse(makeListing([starFgFresh]));
          }
          if (!cursor) {
            page1Entered.resolve();
            await page1Gate.promise;
            return jsonResponse(makeListing([starP1], { has_more: true, next_cursor: 'star_p2' }));
          }
          return jsonResponse(makeListing([starP2]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          return jsonResponse(makeListing([starFgFresh]), {
            headers: { 'X-Outpost-Latest-Seq': '2800' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const runPromise = h2.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
      });

      await page1Entered.promise;
      // Foreground Starred fetch runs after Page 1 captured T1 and before Page 2 captures T2 (T1 < T_fg < T2).
      await h2.store.fetchListing({
        view: 'starred',
        sort: 'name',
        order: 'asc',
        showHidden: false,
        now: '2026-04-12T12:00:05.000Z',
      });

      page1Gate.resolve();
      await runPromise;

      const snap = await readCachedDriveViewSnapshot(h2.env.core.cache, 'starred', false);
      expect((snap?.items ?? []).map((i) => i.id)).toEqual(['fil_star_fg_fresh']);
    } finally {
      await h2.env.cleanup();
    }
  });

  it('catches non-disk-full errors thrown by onStep during root_listing/root_folders without rejecting prefetchBackground (finding #7)', async () => {
    const h = await createDrivePrefetchHarness();
    try {
      const folder = makeDriveItem({
        id: 'fld_root_step',
        kind: 'folder',
        name: 'RootStep',
        path: 'RootStep',
      });

      h.setHandler((url) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          return jsonResponse(makeListing([folder]), {
            headers: { 'X-Outpost-Latest-Seq': '2700' },
          });
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const emittedKinds: string[] = [];
      const res = await h.store.prefetchBackground({
        now: '2026-04-12T12:00:00.000Z',
        onStep: (event) => {
          emittedKinds.push(event.kind);
          if (event.kind === 'root_listing' || event.kind === 'root_folders') {
            throw new Error(`snapshot bridge error on ${event.kind}`);
          }
        },
      });

      expect(res.treeComplete).toBe(true);
      expect(res.stoppedOnDiskFull).toBe(false);
      expect(emittedKinds).toEqual(['recent', 'starred', 'tags', 'root_listing', 'root_folders']);
      expect(h.backgroundErrors).toHaveLength(2);
    } finally {
      await h.env.cleanup();
    }
  });

  it('halts cleanly without sweeping or setting treeMeta.complete when caller AbortController aborts an active run mid-walk (finding #8)', async () => {
    const h = await createDrivePrefetchHarness();
    try {
      const preExisting = makeDriveItem({
        id: 'fil_abort_keep',
        name: 'AbortKeep.txt',
        path: 'AbortKeep.txt',
      });
      const page1Item = makeDriveItem({
        id: 'fil_abort_p1',
        name: 'AbortP1.txt',
        path: 'AbortP1.txt',
      });

      await runDriveFtsTransaction(h.env.core, async (tx) => {
        await upsertDriveBulkAndSearchItemsTx(tx, [preExisting], {
          now: '2026-04-12T08:00:00.000Z',
        });
      });

      const page2Entered = createDeferred<void>();

      h.setHandler((url, init) => {
        const view = url.searchParams.get('view');
        const recursive = url.searchParams.get('recursive');
        const cursor = url.searchParams.get('cursor');
        if (url.pathname === '/api/v1/drive/items' && view === 'recent') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && view === 'starred') {
          return jsonResponse(makeListing([]));
        }
        if (url.pathname === '/api/v1/drive/items' && recursive === 'true') {
          if (!cursor) {
            return jsonResponse(makeListing([page1Item], { has_more: true, next_cursor: 'p2' }), {
              headers: { 'X-Outpost-Latest-Seq': '2800' },
            });
          }
          page2Entered.resolve();
          return new Promise<Response>((_, reject) => {
            if (init?.signal?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }
        return jsonResponse({ detail: 'not found' }, { status: 404 });
      });

      const controller = new AbortController();
      const runPromise = h.store.prefetchBackground({
        signal: controller.signal,
        now: '2026-04-12T12:00:00.000Z',
      });

      await page2Entered.promise;
      controller.abort();

      const res = await runPromise;
      expect(res.aborted).toBe(true);
      expect(res.treeComplete).toBe(false);
      expect(res.failedSteps).toEqual([]);
      // Page 1 progress persisted incrementally, pre-existing row NOT swept, and treeMeta NOT complete!
      expect(await h.store.readItem('fil_abort_p1')).not.toBeNull();
      expect(await h.store.readItem('fil_abort_keep')).not.toBeNull();
      expect(await h.store.readTreeMeta()).toBeNull();
    } finally {
      await h.env.cleanup();
    }
  });
});
