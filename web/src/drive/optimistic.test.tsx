import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import type { components } from '../api/schema';
import { attachQueryPersistence } from '../cache/query-persistence';
import type { QuerySnapshot, UserCacheStore } from '../cache/types';
import * as toastMod from '../components/ui/toast';
import { driveListingQueryOptions, type Item } from './listing';
import {
  executeOptimisticDriveMove,
  executeOptimisticDriveRename,
  executeOptimisticDriveStar,
  executeOptimisticDriveTrash,
} from './optimistic';
import { executeDriveTrashPurge } from './trash';

type Listing = components['schemas']['Listing'];
type TrashListing = components['schemas']['TrashListing'];

const userID = 'usr_drive_opt';

function makeItem(overrides: Partial<Item> & Pick<Item, 'id' | 'name' | 'path'>): Item {
  return {
    kind: 'file',
    size_bytes: 128,
    modified_at: '2026-12-01T10:00:00Z',
    hidden: false,
    starred: false,
    parent_id: 'fld_root',
    ...overrides,
  };
}

function makeListing(
  items: Item[],
  breadcrumbs: Listing['breadcrumbs'] = [],
): InfiniteData<Listing> {
  return {
    pages: [{ items, breadcrumbs, has_more: false, next_cursor: null }],
    pageParams: [undefined],
  };
}

function makeFakeStore(uid: string): { store: UserCacheStore; puts: QuerySnapshot[] } {
  const puts: QuerySnapshot[] = [];
  const store = {
    userID: uid,
    isDisabled: () => false,
    getGeneration: () => 1,
    getMode: () => 'idb',
    putSnapshot: vi.fn(async (snap: QuerySnapshot) => {
      puts.push(snap);
    }),
  } as unknown as UserCacheStore;
  return { store, puts };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Drive optimistic mutations with rollback and error toast', () => {
  it('optimistically stars/unstars single & batch items without persisting unconfirmed state, and rolls back with error toast on rejection', async () => {
    const qc = new QueryClient();
    const { store, puts } = makeFakeStore(userID);
    const detach = attachQueryPersistence(qc, store);
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'toast-star');

    const a = makeItem({ id: 'itm_a', name: 'Alpha.txt', path: 'Docs/Alpha.txt', starred: false });
    const b = makeItem({ id: 'itm_b', name: 'Beta.txt', path: 'Docs/Beta.txt', starred: false });
    const folderKey = driveListingQueryOptions(userID, 'fld_root', false, {
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    }).queryKey;
    const starredKey = driveListingQueryOptions(userID, undefined, false, {
      view: 'starred',
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    }).queryKey;

    qc.setQueryData(folderKey, makeListing([a, b]));
    qc.setQueryData(starredKey, makeListing([]));
    puts.length = 0;

    const req = deferred<{ data: undefined; error: unknown; response: Response }>();
    vi.spyOn(apiClient, 'PUT').mockReturnValueOnce(req.promise as never);

    // Trigger batch star — optimistic update happens synchronously before server replies.
    const pending = executeOptimisticDriveStar(qc, userID, { items: [a, b], starred: true });

    expect(
      qc.getQueryData<InfiniteData<Listing>>(folderKey)?.pages[0]?.items?.map((i) => i.starred),
    ).toEqual([true, true]);
    expect(
      qc.getQueryData<InfiniteData<Listing>>(starredKey)?.pages[0]?.items?.map((i) => i.id),
    ).toEqual(['itm_a', 'itm_b']);
    expect(puts).toHaveLength(0);

    // Server rejects -> automatic rollback + error toast, zero IDB pollution.
    req.resolve({
      data: undefined,
      error: { detail: 'Storage read-only' },
      response: new Response(null, { status: 500 }),
    });
    expect(await pending).toBe(false);

    expect(
      qc.getQueryData<InfiniteData<Listing>>(folderKey)?.pages[0]?.items?.map((i) => i.starred),
    ).toEqual([false, false]);
    expect(qc.getQueryData<InfiniteData<Listing>>(starredKey)?.pages[0]?.items).toEqual([]);
    expect(puts).toHaveLength(0);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        message: 'Could not star 2 items',
        detail: 'Storage read-only',
      }),
    );

    // Unstar removes item from Starred view immediately and persists on server confirm.
    qc.setQueryData(folderKey, makeListing([{ ...a, starred: true }, b]));
    qc.setQueryData(starredKey, makeListing([{ ...a, starred: true }]));
    puts.length = 0;

    const okReq = deferred<{ data: undefined; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'PUT').mockReturnValueOnce(okReq.promise as never);
    const unstarPending = executeOptimisticDriveStar(qc, userID, {
      items: [{ ...a, starred: true }],
      starred: false,
    });

    expect(qc.getQueryData<InfiniteData<Listing>>(folderKey)?.pages[0]?.items?.[0]?.starred).toBe(
      false,
    );
    expect(qc.getQueryData<InfiniteData<Listing>>(starredKey)?.pages[0]?.items).toEqual([]);
    expect(puts).toHaveLength(0);

    okReq.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    expect(await unstarPending).toBe(true);
    expect(puts.length).toBeGreaterThan(0);

    detach();
  });

  it('optimistically renames folders/files and descendants, rolling back with error toast on server rejection', async () => {
    const qc = new QueryClient();
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'toast-rename');
    const onRollback = vi.fn();

    const folder = makeItem({
      id: 'fld_reports',
      kind: 'folder',
      name: 'Reports',
      path: 'Reports',
      parent_id: '',
    });
    const child = makeItem({
      id: 'itm_q1',
      name: 'Q1.txt',
      path: 'Reports/Q1.txt',
      parent_id: 'fld_reports',
    });
    const rootKey = driveListingQueryOptions(userID, undefined, false, {
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    }).queryKey;
    const reportsKey = driveListingQueryOptions(userID, 'fld_reports', false, {
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    }).queryKey;

    qc.setQueryData(rootKey, makeListing([folder]));
    qc.setQueryData(
      reportsKey,
      makeListing([child], [{ id: 'fld_reports', name: 'Reports', hidden: false }]),
    );

    const req = deferred<{ data: undefined; error: unknown; response: Response }>();
    vi.spyOn(apiClient, 'PATCH').mockReturnValueOnce(req.promise as never);

    const pending = executeOptimisticDriveRename(qc, userID, {
      item: folder,
      nextName: 'Annual Reports',
      onRollback,
    });

    // Immediate optimistic update before PATCH resolves.
    expect(qc.getQueryData<InfiniteData<Listing>>(rootKey)?.pages[0]?.items?.[0]?.name).toBe(
      'Annual Reports',
    );
    expect(
      qc.getQueryData<InfiniteData<Listing>>(reportsKey)?.pages[0]?.breadcrumbs?.[0]?.name,
    ).toBe('Annual Reports');
    expect(qc.getQueryData<InfiniteData<Listing>>(reportsKey)?.pages[0]?.items?.[0]?.path).toBe(
      'Annual Reports/Q1.txt',
    );

    req.resolve({
      data: undefined,
      error: { detail: 'An item with this name already exists' },
      response: new Response(null, { status: 409 }),
    });
    expect(await pending).toBe(false);

    expect(qc.getQueryData<InfiniteData<Listing>>(rootKey)?.pages[0]?.items?.[0]?.name).toBe(
      'Reports',
    );
    expect(
      qc.getQueryData<InfiniteData<Listing>>(reportsKey)?.pages[0]?.breadcrumbs?.[0]?.name,
    ).toBe('Reports');
    expect(qc.getQueryData<InfiniteData<Listing>>(reportsKey)?.pages[0]?.items?.[0]?.path).toBe(
      'Reports/Q1.txt',
    );
    expect(onRollback).toHaveBeenCalledWith('An item with this name already exists');
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        message: 'Could not rename “Reports”',
        detail: 'An item with this name already exists',
      }),
    );
  });

  it('optimistically moves single and batch items between folders and rolls back with error toast on rejection', async () => {
    const qc = new QueryClient();
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'drive-undo');

    const destFolder = makeItem({
      id: 'fld_archive',
      kind: 'folder',
      name: 'Archive',
      path: 'Archive',
      parent_id: '',
    });
    const a = makeItem({
      id: 'itm_a',
      name: 'Alpha.txt',
      path: 'Docs/Alpha.txt',
      parent_id: 'fld_docs',
    });
    const b = makeItem({
      id: 'itm_b',
      name: 'Beta.txt',
      path: 'Docs/Beta.txt',
      parent_id: 'fld_docs',
    });
    const rootKey = driveListingQueryOptions(userID, undefined, false, {
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    }).queryKey;
    const docsKey = driveListingQueryOptions(userID, 'fld_docs', false, {
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    }).queryKey;
    const archiveKey = driveListingQueryOptions(userID, 'fld_archive', false, {
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    }).queryKey;

    qc.setQueryData(rootKey, makeListing([destFolder]));
    qc.setQueryData(docsKey, makeListing([a, b]));
    qc.setQueryData(archiveKey, makeListing([]));

    const req = deferred<{ data: undefined; error: unknown; response: Response }>();
    vi.spyOn(apiClient, 'POST').mockReturnValueOnce(req.promise as never);

    const pending = executeOptimisticDriveMove(qc, userID, {
      items: [a, b],
      destination: 'fld_archive',
      toastID: 'drive-undo',
    });

    // Immediately moved in UI before POST resolves.
    expect(qc.getQueryData<InfiniteData<Listing>>(docsKey)?.pages[0]?.items).toEqual([]);
    expect(
      qc.getQueryData<InfiniteData<Listing>>(archiveKey)?.pages[0]?.items?.map((i) => i.path),
    ).toEqual(['Archive/Alpha.txt', 'Archive/Beta.txt']);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'drive-undo',
        message: '2 items moved to Archive',
      }),
    );

    // Server rejects -> automatic rollback + independent error toast (never clobbering a newer Undo toast).
    req.resolve({
      data: undefined,
      error: { detail: 'Destination quota exceeded' },
      response: new Response(null, { status: 422 }),
    });
    expect(await pending).toBe(false);

    expect(
      qc.getQueryData<InfiniteData<Listing>>(docsKey)?.pages[0]?.items?.map((i) => i.id),
    ).toEqual(['itm_a', 'itm_b']);
    expect(qc.getQueryData<InfiniteData<Listing>>(archiveKey)?.pages[0]?.items).toEqual([]);
    const errorCall = toastSpy.mock.calls.find(([arg]) => arg.tone === 'error')?.[0];
    expect(errorCall).toMatchObject({
      tone: 'error',
      message: 'Could not move 2 items',
      detail: 'Destination quota exceeded',
    });
    expect(errorCall?.id).toBeUndefined();
  });

  it('optimistically moves single & batch items to Trash with rollback + error toast, while Delete permanently and Empty Trash stay strictly server-confirmed', async () => {
    const qc = new QueryClient();
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'drive-undo');

    const a = makeItem({
      id: 'itm_a',
      name: 'Alpha.txt',
      path: 'Docs/Alpha.txt',
      parent_id: 'fld_docs',
    });
    const b = makeItem({
      id: 'itm_b',
      name: 'Beta.txt',
      path: 'Docs/Beta.txt',
      parent_id: 'fld_docs',
    });
    const docsKey = driveListingQueryOptions(userID, 'fld_docs', false, {
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    }).queryKey;
    const trashKey = ['drive', userID, 'trash'] as const;
    const trashItem: components['schemas']['TrashItem'] = {
      id: 'tr_existing',
      kind: 'file',
      original_path: 'Old.txt',
      size_bytes: 10,
      expires_at: '2027-01-01T00:00:00Z',
    };

    qc.setQueryData(docsKey, makeListing([a, b]));
    qc.setQueryData<InfiniteData<TrashListing>>(trashKey, {
      pages: [
        {
          items: [trashItem],
          retention_days: 30,
          has_more: false,
          next_cursor: null,
        },
      ],
      pageParams: [undefined],
    });

    const req = deferred<{ data: undefined; error: unknown; response: Response }>();
    vi.spyOn(apiClient, 'POST').mockReturnValueOnce(req.promise as never);

    const pending = executeOptimisticDriveTrash(qc, userID, {
      items: [a, b],
      toastID: 'drive-undo',
    });

    // Immediately removed from Drive listing; Drive Trash stays untouched.
    expect(qc.getQueryData<InfiniteData<Listing>>(docsKey)?.pages[0]?.items).toEqual([]);
    expect(
      qc.getQueryData<InfiniteData<TrashListing>>(trashKey)?.pages[0]?.items?.map((i) => i.id),
    ).toEqual(['tr_existing']);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'drive-undo',
        message: 'Moved 2 items to Trash',
      }),
    );

    req.resolve({
      data: undefined,
      error: { detail: 'Storage backend offline' },
      response: new Response(null, { status: 503 }),
    });
    expect(await pending).toBe(false);

    expect(
      qc.getQueryData<InfiniteData<Listing>>(docsKey)?.pages[0]?.items?.map((i) => i.id),
    ).toEqual(['itm_a', 'itm_b']);
    const trashErrorCall = toastSpy.mock.calls.find(([arg]) => arg.tone === 'error')?.[0];
    expect(trashErrorCall).toMatchObject({
      tone: 'error',
      message: 'Could not move 2 items to Trash',
      detail: 'Storage backend offline',
    });
    expect(trashErrorCall?.id).toBeUndefined();

    // Permanent delete and Empty Trash (real executeDriveTrashPurge) stay strictly server-confirmed.
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const deleteDeferred = deferred<{ data: undefined; error: undefined; response: Response }>();
    const emptyDeferred = deferred<{ data: undefined; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'DELETE')
      .mockReturnValueOnce(deleteDeferred.promise as never)
      .mockReturnValueOnce(emptyDeferred.promise as never);

    const purgePromise = executeDriveTrashPurge(qc, userID, { kind: 'item', item: trashItem });
    // While DELETE is in flight, Trash cache is untouched and no invalidation has fired.
    expect(
      qc.getQueryData<InfiniteData<TrashListing>>(trashKey)?.pages[0]?.items?.map((i) => i.id),
    ).toEqual(['tr_existing']);
    expect(invalidateSpy).not.toHaveBeenCalled();
    deleteDeferred.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await expect(purgePromise).resolves.toEqual({
      queued: false,
      notice: 'Item permanently deleted.',
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['drive', userID] });

    invalidateSpy.mockClear();
    const emptyPromise = executeDriveTrashPurge(qc, userID, { kind: 'all' });
    expect(
      qc.getQueryData<InfiniteData<TrashListing>>(trashKey)?.pages[0]?.items?.map((i) => i.id),
    ).toEqual(['tr_existing']);
    expect(invalidateSpy).not.toHaveBeenCalled();
    emptyDeferred.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await expect(emptyPromise).resolves.toEqual({ queued: false, notice: 'Trash emptied.' });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['drive', userID] });
  });

  it('serializes rapid star/unstar toggles on the same Drive item and prevents an older failure from dismissing a newer Undo toast', async () => {
    const qc = new QueryClient();
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'toast-id');
    const closeSpy = vi.spyOn(toastMod, 'closeToast').mockImplementation(() => {});

    const a = makeItem({ id: 'itm_a', name: 'Alpha.txt', path: 'Docs/Alpha.txt', starred: false });
    const b = makeItem({ id: 'itm_b', name: 'Beta.txt', path: 'Docs/Beta.txt', starred: false });
    const docsKey = driveListingQueryOptions(userID, 'fld_docs', false, {
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    }).queryKey;
    qc.setQueryData(docsKey, makeListing([a, b]));

    const put1 = deferred<{ data: undefined; error: undefined; response: Response }>();
    const put2 = deferred<{ data: undefined; error: undefined; response: Response }>();
    const putSpy = vi
      .spyOn(apiClient, 'PUT')
      .mockReturnValueOnce(put1.promise as never)
      .mockReturnValueOnce(put2.promise as never);

    const starPending = executeOptimisticDriveStar(qc, userID, { items: [a], starred: true });
    const unstarPending = executeOptimisticDriveStar(qc, userID, {
      items: [{ ...a, starred: true }],
      starred: false,
    });

    // Immediate UI shows latest choice (unstarred), and only the first PUT is in flight!
    expect(qc.getQueryData<InfiniteData<Listing>>(docsKey)?.pages[0]?.items?.[0]?.starred).toBe(
      false,
    );
    expect(putSpy).toHaveBeenCalledTimes(1);

    put1.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await vi.waitFor(() => expect(putSpy).toHaveBeenCalledTimes(2));
    put2.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    expect(await Promise.all([starPending, unstarPending])).toEqual([true, true]);
    expect(qc.getQueryData<InfiniteData<Listing>>(docsKey)?.pages[0]?.items?.[0]?.starred).toBe(
      false,
    );

    // Overlapping Trash toasts: older failure must NOT close newer Undo toast.
    const trashA = deferred<{ data: undefined; error: unknown; response: Response }>();
    const trashB = deferred<{ data: { items: unknown[] }; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'POST')
      .mockReturnValueOnce(trashA.promise as never)
      .mockReturnValueOnce(trashB.promise as never);

    const trashAPending = executeOptimisticDriveTrash(qc, userID, {
      items: [a],
      toastID: 'drive-undo',
    });
    const trashBPending = executeOptimisticDriveTrash(qc, userID, {
      items: [b],
      toastID: 'drive-undo',
      runUndo: () => {},
    });

    trashB.resolve({
      data: { items: [] },
      error: undefined,
      response: new Response(null, { status: 200 }),
    });
    expect(await trashBPending).toBe(true);
    closeSpy.mockClear();

    trashA.resolve({
      data: undefined,
      error: { detail: 'Locked' },
      response: new Response(null, { status: 423 }),
    });
    expect(await trashAPending).toBe(false);

    expect(closeSpy).not.toHaveBeenCalledWith('drive-undo');
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        message: 'Could not move “Alpha.txt” to Trash',
      }),
    );
  });

  it('handles concurrent Drive mutations so an older failure never rolls back a newer confirmed mutation', async () => {
    const qc = new QueryClient();
    vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'toast-conc');

    const a = makeItem({ id: 'itm_a', name: 'Alpha.txt', path: 'Docs/Alpha.txt', starred: false });
    const b = makeItem({ id: 'itm_b', name: 'Beta.txt', path: 'Docs/Beta.txt', starred: false });
    const docsKey = driveListingQueryOptions(userID, 'fld_docs', false, {
      sort: 'name',
      order: 'asc',
      show_hidden: false,
    }).queryKey;
    qc.setQueryData(docsKey, makeListing([a, b]));

    const starReq = deferred<{ data: undefined; error: unknown; response: Response }>();
    const renameReq = deferred<{ data: Item; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'PUT').mockReturnValueOnce(starReq.promise as never);
    vi.spyOn(apiClient, 'PATCH').mockReturnValueOnce(renameReq.promise as never);

    const starPending = executeOptimisticDriveStar(qc, userID, { items: [a], starred: true });
    const renamePending = executeOptimisticDriveRename(qc, userID, {
      item: b,
      nextName: 'Beta Renamed.txt',
    });

    expect(qc.getQueryData<InfiniteData<Listing>>(docsKey)?.pages[0]?.items).toMatchObject([
      { id: 'itm_a', starred: true },
      { id: 'itm_b', name: 'Beta Renamed.txt' },
    ]);

    // Newer rename succeeds while older star is still in flight.
    renameReq.resolve({
      data: { ...b, name: 'Beta Renamed.txt', path: 'Docs/Beta Renamed.txt' },
      error: undefined,
      response: new Response(null, { status: 200 }),
    });
    expect(await renamePending).toBe(true);

    // Older star fails -> only A rolls back; B keeps its confirmed rename!
    starReq.resolve({
      data: undefined,
      error: { detail: 'Temporary failure' },
      response: new Response(null, { status: 500 }),
    });
    expect(await starPending).toBe(false);

    expect(qc.getQueryData<InfiniteData<Listing>>(docsKey)?.pages[0]?.items).toMatchObject([
      { id: 'itm_a', starred: false },
      { id: 'itm_b', name: 'Beta Renamed.txt' },
    ]);
  });
});
