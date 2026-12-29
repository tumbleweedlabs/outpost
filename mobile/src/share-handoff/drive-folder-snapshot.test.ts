import type { OutpostApiClient } from '@outpost/api-client';

import {
  createMemoryAuthStoreBridge,
  type SharedDriveFolderSnapshot,
} from '../../modules/outpost-auth-store/src';
import {
  MAX_SHARED_DRIVE_FOLDERS,
  createCoalescedDriveSnapshotRefresher,
  createDriveFolderSnapshotPublisher,
} from './drive-folder-snapshot';

function makeFolderItem(overrides: {
  id: string;
  name: string;
  parent_id?: string | null;
  path?: string | null;
  kind?: 'folder' | 'file';
  trashed_at?: string | null;
}) {
  return {
    id: overrides.id,
    name: overrides.name,
    kind: overrides.kind ?? 'folder',
    parent_id: overrides.parent_id ?? null,
    path: overrides.path ?? `/${overrides.name}`,
    trashed_at: overrides.trashed_at ?? null,
  };
}

describe('Drive folder-tree snapshot publisher (#1241)', () => {
  it('exports a lightweight folder-only snapshot into SharedMetadataStorage and merges refreshed branches', async () => {
    const bridge = createMemoryAuthStoreBridge();
    let tick = 0;
    const publisher = createDriveFolderSnapshotPublisher({
      readSnapshot: () => bridge.getSharedDriveFolders!(),
      writeSnapshot: (snapshot) => bridge.setSharedDriveFolders!(snapshot),
      now: () => `2026-12-22T09:00:0${tick++}.000Z`,
    });

    const scope = {
      instanceUrl: 'https://outpost.example.com/',
      userId: 'usr_alice',
    };

    // Initial root refresh includes both folders and files; only non-trashed folders export.
    const first = await publisher.publishFoldersFromItems(
      scope,
      [
        makeFolderItem({ id: 'fld_work', name: 'Work', parent_id: null, path: '/Work' }),
        makeFolderItem({ id: 'fld_alpha', name: 'Alpha', parent_id: null, path: '/Alpha' }),
        makeFolderItem({ id: 'fil_1', name: 'budget.pdf', kind: 'file', parent_id: null }),
        makeFolderItem({
          id: 'fld_deleted',
          name: 'Old',
          parent_id: null,
          trashed_at: '2026-12-21T00:00:00.000Z',
        }),
      ],
      { mode: 'merge', refreshedParentId: null },
    );

    expect(first.instanceUrl).toBe('https://outpost.example.com');
    expect(first.userId).toBe('usr_alice');
    expect(first.folders).toEqual([
      { id: 'fld_alpha', name: 'Alpha', parentId: null, path: '/Alpha' },
      { id: 'fld_work', name: 'Work', parentId: null, path: '/Work' },
    ]);

    // User chooses a subfolder under Work and refreshes Work's children.
    await publisher.publishFoldersFromItems(
      scope,
      [
        makeFolderItem({
          id: 'fld_receipts',
          name: 'Receipts',
          parent_id: 'fld_work',
          path: '/Work/Receipts',
        }),
        makeFolderItem({
          id: 'fld_specs',
          name: 'Specs',
          parent_id: 'fld_work',
          path: '/Work/Specs',
        }),
      ],
      { mode: 'merge', refreshedParentId: 'fld_work' },
    );
    await publisher.recordLastUsedFolderId(scope, 'fld_receipts');

    let persisted = await bridge.getSharedDriveFolders!();
    expect(persisted?.lastUsedFolderId).toBe('fld_receipts');
    expect(persisted?.folders.map((f) => f.id)).toEqual([
      'fld_alpha',
      'fld_work',
      'fld_receipts',
      'fld_specs',
    ]);

    // Work refreshes again and Receipts was deleted; Specs renamed -> Alpha stays untouched,
    // Receipts is pruned, and lastUsedFolderId is cleared because it no longer exists.
    await publisher.publishFoldersFromItems(
      scope,
      [
        makeFolderItem({
          id: 'fld_specs',
          name: 'Architecture Specs',
          parent_id: 'fld_work',
          path: '/Work/Architecture Specs',
        }),
      ],
      { mode: 'merge', refreshedParentId: 'fld_work' },
    );

    persisted = await bridge.getSharedDriveFolders!();
    expect(persisted?.folders).toEqual([
      { id: 'fld_alpha', name: 'Alpha', parentId: null, path: '/Alpha' },
      { id: 'fld_work', name: 'Work', parentId: null, path: '/Work' },
      {
        id: 'fld_specs',
        name: 'Architecture Specs',
        parentId: 'fld_work',
        path: '/Work/Architecture Specs',
      },
    ]);
    expect(persisted?.lastUsedFolderId).toBeUndefined();
  });

  it('never merges folders across different accounts or instances', async () => {
    const snapshots: SharedDriveFolderSnapshot[] = [];
    let current: SharedDriveFolderSnapshot | null = null;
    const publisher = createDriveFolderSnapshotPublisher({
      readSnapshot: async () => current,
      writeSnapshot: async (snap) => {
        current = snap;
        snapshots.push(snap);
      },
      now: () => '2026-12-22T09:15:00.000Z',
    });

    await publisher.publishFoldersFromItems(
      { instanceUrl: 'https://a.example.com', userId: 'usr_a' },
      [makeFolderItem({ id: 'fld_secret_a', name: 'Private A' })],
      { mode: 'merge', refreshedParentId: null },
    );
    await publisher.recordLastUsedFolderId(
      { instanceUrl: 'https://a.example.com', userId: 'usr_a' },
      'fld_secret_a',
    );

    // Account B refreshes root -> must NOT inherit Account A's folders or lastUsedFolderId!
    const snapB = await publisher.publishFoldersFromItems(
      { instanceUrl: 'https://a.example.com', userId: 'usr_b' },
      [makeFolderItem({ id: 'fld_b', name: 'Docs B' })],
      { mode: 'merge', refreshedParentId: null },
    );

    expect(snapB.userId).toBe('usr_b');
    expect(snapB.folders).toEqual([
      { id: 'fld_b', name: 'Docs B', parentId: null, path: '/Docs B' },
    ]);
    expect(snapB.lastUsedFolderId).toBeUndefined();
    expect(snapshots.at(-1)?.folders.some((f) => f.id === 'fld_secret_a')).toBe(false);
  });

  it('refreshes the lightweight folder tree breadth-first from the Drive API and preserves lastUsedFolderId', async () => {
    const bridge = createMemoryAuthStoreBridge();
    const publisher = createDriveFolderSnapshotPublisher({
      readSnapshot: () => bridge.getSharedDriveFolders!(),
      writeSnapshot: (snap) => bridge.setSharedDriveFolders!(snap),
      now: () => '2026-12-22T09:30:00.000Z',
    });

    const scope = { instanceUrl: 'https://outpost.example.com', userId: 'usr_alice' };
    await publisher.recordLastUsedFolderId(scope, 'fld_sub');

    const apiClient = {
      GET: jest.fn(
        async (_path: string, opts?: { params?: { query?: { parent_id?: string } } }) => {
          const parentId = opts?.params?.query?.parent_id ?? null;
          if (parentId === null) {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  makeFolderItem({
                    id: 'fld_root1',
                    name: 'Projects',
                    parent_id: null,
                    path: '/Projects',
                  }),
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (parentId === 'fld_root1') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  makeFolderItem({
                    id: 'fld_sub',
                    name: 'Wave 5',
                    parent_id: 'fld_root1',
                    path: '/Projects/Wave 5',
                  }),
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], has_more: false, next_cursor: null },
          };
        },
      ),
    } as unknown as OutpostApiClient;

    const refreshed = await publisher.refreshFromApi(scope, apiClient);
    expect(refreshed.folders).toEqual([
      { id: 'fld_root1', name: 'Projects', parentId: null, path: '/Projects' },
      { id: 'fld_sub', name: 'Wave 5', parentId: 'fld_root1', path: '/Projects/Wave 5' },
    ]);
    expect(refreshed.lastUsedFolderId).toBe('fld_sub');
    expect(refreshed.folders.length).toBeLessThanOrEqual(MAX_SHARED_DRIVE_FOLDERS);
  });

  it('coalesces 20 concurrent refreshFromApi calls into at most 2 sequential refreshes (initial + 1 trailing)', async () => {
    const bridge = createMemoryAuthStoreBridge();
    const publisher = createDriveFolderSnapshotPublisher({
      readSnapshot: () => bridge.getSharedDriveFolders!(),
      writeSnapshot: (snap) => bridge.setSharedDriveFolders!(snap),
      now: () => '2026-12-22T09:40:00.000Z',
    });

    const scope = { instanceUrl: 'https://outpost.example.com', userId: 'usr_alice' };
    let rootRefreshStarts = 0;
    let inFlightRootRefreshes = 0;
    let maxConcurrentRootRefreshes = 0;
    let releaseFirstRoot!: () => void;
    const firstRootGate = new Promise<void>((resolve) => {
      releaseFirstRoot = resolve;
    });

    const apiClient = {
      GET: jest.fn(
        async (_path: string, opts?: { params?: { query?: { parent_id?: string } } }) => {
          const parentId = opts?.params?.query?.parent_id ?? null;
          if (parentId === null) {
            rootRefreshStarts += 1;
            inFlightRootRefreshes += 1;
            maxConcurrentRootRefreshes = Math.max(
              maxConcurrentRootRefreshes,
              inFlightRootRefreshes,
            );
            const runNumber = rootRefreshStarts;
            if (runNumber === 1) {
              await firstRootGate;
            }
            inFlightRootRefreshes -= 1;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  makeFolderItem({
                    id: `fld_run_${runNumber}`,
                    name: `Run ${runNumber}`,
                    parent_id: null,
                    path: `/Run ${runNumber}`,
                  }),
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], has_more: false, next_cursor: null },
          };
        },
      ),
    } as unknown as OutpostApiClient;

    const calls = Array.from({ length: 20 }, () => publisher.refreshFromApi(scope, apiClient));
    // First crawl is in flight; none of the 19 concurrent callers launched parallel crawls.
    expect(rootRefreshStarts).toBe(1);
    expect(maxConcurrentRootRefreshes).toBe(1);

    releaseFirstRoot();
    const results = await Promise.all(calls);

    expect(rootRefreshStarts).toBe(2);
    expect(maxConcurrentRootRefreshes).toBe(1);
    expect(results[0]?.folders.map((f) => f.id)).toEqual(['fld_run_1']);
    for (let i = 1; i < results.length; i += 1) {
      expect(results[i]?.folders.map((f) => f.id)).toEqual(['fld_run_2']);
    }
    const persisted = await bridge.getSharedDriveFolders!();
    expect(persisted?.folders.map((f) => f.id)).toEqual(['fld_run_2']);
  });

  it('respects caller AbortSignals without clobbering stored snapshots or breaking sibling coalesced callers', async () => {
    const bridge = createMemoryAuthStoreBridge();
    const publisher = createDriveFolderSnapshotPublisher({
      readSnapshot: () => bridge.getSharedDriveFolders!(),
      writeSnapshot: (snap) => bridge.setSharedDriveFolders!(snap),
      now: () => '2026-12-22T09:45:00.000Z',
    });

    const scope = { instanceUrl: 'https://outpost.example.com', userId: 'usr_alice' };
    await publisher.publishFoldersFromItems(
      scope,
      [makeFolderItem({ id: 'fld_existing', name: 'Existing' })],
      { mode: 'replace' },
    );

    const apiGet = jest.fn(
      async (
        _path: string,
        opts?: { signal?: AbortSignal; params?: { query?: { parent_id?: string } } },
      ) => {
        if (opts?.signal?.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        return {
          response: new Response(null, { status: 200 }),
          data: {
            items: opts?.params?.query?.parent_id
              ? []
              : [makeFolderItem({ id: 'fld_fresh', name: 'Fresh' })],
            has_more: false,
            next_cursor: null,
          },
        };
      },
    );
    const apiClient = { GET: apiGet } as unknown as OutpostApiClient;

    // 1. Pre-aborted signal makes zero API calls and leaves existing snapshot intact.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      publisher.refreshFromApi(scope, apiClient, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(apiGet).not.toHaveBeenCalled();
    expect((await bridge.getSharedDriveFolders!())?.folders.map((f) => f.id)).toEqual([
      'fld_existing',
    ]);

    // 2. Aborting sole in-flight caller aborts the underlying request and leaves existing snapshot intact.
    let sawSignal: AbortSignal | undefined;
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const slowClient = {
      GET: jest.fn(async (_path: string, opts?: { signal?: AbortSignal }) => {
        sawSignal = opts?.signal;
        await hold;
        if (opts?.signal?.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        return {
          response: new Response(null, { status: 200 }),
          data: { items: [], has_more: false, next_cursor: null },
        };
      }),
    } as unknown as OutpostApiClient;

    const soleController = new AbortController();
    const solePromise = publisher.refreshFromApi(scope, slowClient, {
      signal: soleController.signal,
    });
    soleController.abort();
    expect(sawSignal?.aborted).toBe(true);
    releaseHold();
    await expect(solePromise).rejects.toMatchObject({ name: 'AbortError' });
    expect((await bridge.getSharedDriveFolders!())?.folders.map((f) => f.id)).toEqual([
      'fld_existing',
    ]);

    // 3. Aborting one trailing caller rejects only that caller while the remaining trailing caller succeeds.
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let runs = 0;
    const mixedClient = {
      GET: jest.fn(
        async (_path: string, opts?: { params?: { query?: { parent_id?: string } } }) => {
          if (!opts?.params?.query?.parent_id) {
            runs += 1;
            if (runs === 1) await firstHold;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [makeFolderItem({ id: `fld_v${runs}`, name: `V${runs}` })],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], has_more: false, next_cursor: null },
          };
        },
      ),
    } as unknown as OutpostApiClient;

    const first = publisher.refreshFromApi(scope, mixedClient);
    const canceledTrailingCtrl = new AbortController();
    const canceledTrailing = publisher.refreshFromApi(scope, mixedClient, {
      signal: canceledTrailingCtrl.signal,
    });
    const liveTrailing = publisher.refreshFromApi(scope, mixedClient);
    canceledTrailingCtrl.abort();
    await expect(canceledTrailing).rejects.toMatchObject({ name: 'AbortError' });

    releaseFirst();
    const [firstSnap, liveSnap] = await Promise.all([first, liveTrailing]);
    expect(runs).toBe(2);
    expect(firstSnap.folders.map((f) => f.id)).toEqual(['fld_v1']);
    expect(liveSnap.folders.map((f) => f.id)).toEqual(['fld_v2']);
  });

  it('coalesces a burst of Drive delta triggers into a single refresh and cancels cleanly on teardown', async () => {
    jest.useFakeTimers();
    try {
      const refreshFromApi = jest.fn(async () => ({
        instanceUrl: 'https://outpost.example.com',
        userId: 'usr_alice',
        folders: [],
        updatedAt: '2026-12-22T09:50:00.000Z',
      }));
      const publisher = { refreshFromApi } as unknown as ReturnType<
        typeof createDriveFolderSnapshotPublisher
      >;
      const apiClient = {} as OutpostApiClient;
      const scope = { instanceUrl: 'https://outpost.example.com', userId: 'usr_alice' };

      const refresher = createCoalescedDriveSnapshotRefresher({
        getPublisher: () => publisher,
        debounceMs: 150,
        maxWaitMs: 1000,
      });

      // Simulate an initial Showcase sign-in delta burst of 80 Drive changes.
      for (let i = 0; i < 80; i += 1) {
        refresher.schedule(scope, apiClient);
      }
      expect(refreshFromApi).not.toHaveBeenCalled();

      jest.advanceTimersByTime(150);
      expect(refreshFromApi).toHaveBeenCalledTimes(1);
      const passedSignal = (refreshFromApi.mock.calls[0] as unknown[] | undefined)?.[2] as
        | { signal?: AbortSignal }
        | undefined;
      expect(passedSignal?.signal?.aborted).toBe(false);

      // Scheduling another burst and cancelling before the window elapses fires 0 refreshes
      // and aborts any previously issued refresh signal.
      for (let i = 0; i < 20; i += 1) {
        refresher.schedule(scope, apiClient);
      }
      refresher.cancel();
      expect(passedSignal?.signal?.aborted).toBe(true);

      jest.advanceTimersByTime(2000);
      expect(refreshFromApi).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects asynchronously on invalid scope and preserves existing folders on non-OK HTTP response', async () => {
    let persisted: SharedDriveFolderSnapshot | null = {
      instanceUrl: 'https://outpost.example.com',
      userId: 'usr_alice',
      folders: [{ id: 'fld_keep', name: 'Keep', parentId: null, path: '/Keep' }],
      updatedAt: '2026-12-25T00:00:00.000Z',
    };
    const publisher = createDriveFolderSnapshotPublisher({
      readSnapshot: async () => persisted,
      writeSnapshot: async (snapshot) => {
        persisted = snapshot;
      },
      now: () => '2026-12-25T12:00:00.000Z',
    });

    const failingApi = {
      GET: jest.fn(async () => ({
        response: new Response(null, { status: 503 }),
        data: undefined,
      })),
    } as unknown as OutpostApiClient;

    // Invalid scope must reject asynchronously rather than throwing synchronously past .catch().
    await expect(
      publisher.refreshFromApi({ instanceUrl: 'not-a-url', userId: 'usr_alice' }, failingApi),
    ).rejects.toThrow();

    // Non-OK HTTP listing must reject instead of overwriting saved folders with an empty list.
    await expect(
      publisher.refreshFromApi(
        { instanceUrl: 'https://outpost.example.com', userId: 'usr_alice' },
        failingApi,
      ),
    ).rejects.toThrow(/HTTP 503/);
    expect(persisted?.folders.map((f) => f.id)).toEqual(['fld_keep']);
  });
});
