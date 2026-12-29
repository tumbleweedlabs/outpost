import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import type { components } from '../api/schema';
import { attachQueryPersistence } from '../cache/query-persistence';
import type { QuerySnapshot, UserCacheStore } from '../cache/types';
import * as toastMod from '../components/ui/toast';
import { driveNotesOptimisticScope } from '../lib/optimistic';
import { notesListQueryKey, type ListedNote, type NoteDocument, type NoteList } from './api';
import { moveNotesWithUndo } from './move-dialog';
import {
  beginNotesOptimistic,
  createNoteRenameTransform,
  executeOptimisticNoteFolderRename,
  executeOptimisticNoteFolderTrash,
  executeOptimisticNotesPin,
  executeOptimisticNotesTrash,
} from './optimistic';
import { deletedNotesKey, executeNotePermanentDelete } from './recently-deleted';

type NoteFolderList = components['schemas']['NoteFolderList'];
type TrashListing = components['schemas']['TrashListing'];

const userID = 'usr_notes_opt';

function makeNote(overrides: Partial<ListedNote> & Pick<ListedNote, 'id' | 'title'>): ListedNote {
  const name = overrides.name ?? `${overrides.title}.md`;
  return {
    name,
    path: `Notes/${name}`,
    parent_id: 'fld_notes',
    pinned: false,
    modified_at: '2026-12-01T10:00:00Z',
    size_bytes: 64,
    ...overrides,
  };
}

function makeNoteList(items: ListedNote[]): InfiniteData<NoteList> {
  return {
    pages: [{ items, has_more: false, next_cursor: null }],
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

describe('Notes optimistic mutations with rollback and error toast', () => {
  it('optimistically pins/unpins single & batch notes without polluting IndexedDB, and rolls back with error toast on rejection', async () => {
    const qc = new QueryClient();
    const { store, puts } = makeFakeStore(userID);
    const detach = attachQueryPersistence(qc, store);
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'toast-pin');

    const n1 = makeNote({ id: 'n_1', title: 'Alpha', pinned: false });
    const n2 = makeNote({ id: 'n_2', title: 'Beta', pinned: false });
    const allKey = notesListQueryKey(userID, {
      view: 'all',
      parentID: null,
      sort: 'modified',
      direct: false,
      preview: true,
      pinned: false,
      serverRecent: false,
    });
    const pinnedKey = notesListQueryKey(userID, {
      view: 'all',
      parentID: null,
      sort: 'modified',
      direct: false,
      preview: true,
      pinned: true,
      serverRecent: false,
    });
    const foldersKey = ['notes', userID, 'folders'] as const;

    qc.setQueryData(allKey, makeNoteList([n1, n2]));
    qc.setQueryData(pinnedKey, makeNoteList([]));
    qc.setQueryData<NoteFolderList>(foldersKey, {
      items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
      note_counts: [{ folder_id: 'fld_notes', count: 2 }],
      pinned_count: 0,
    });
    puts.length = 0;

    const req1 = deferred<{ error: unknown; response: Response }>();
    const req2 = deferred<{ error: unknown; response: Response }>();
    vi.spyOn(apiClient, 'PUT')
      .mockReturnValueOnce(req1.promise as never)
      .mockReturnValueOnce(req2.promise as never);

    const pending = executeOptimisticNotesPin(qc, userID, {
      notes: [n1, n2],
      pinned: true,
      fullNotes: [n1, n2],
    });

    // Immediate optimistic update before server responds, zero IDB writes.
    expect(
      qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items?.map((n) => n.pinned),
    ).toEqual([true, true]);
    expect(
      qc.getQueryData<InfiniteData<NoteList>>(pinnedKey)?.pages[0]?.items?.map((n) => n.id),
    ).toEqual(['n_1', 'n_2']);
    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.pinned_count).toBe(2);
    expect(puts).toHaveLength(0);

    // Server rejects req1 while req2 is still in flight -> batch pin uses Promise.allSettled,
    // so rollback waits until req2 settles instead of racing with a half-finished refetch.
    req1.resolve({
      error: { detail: 'Write error' },
      response: new Response(null, { status: 500 }),
    });
    await Promise.resolve();
    expect(toastSpy).not.toHaveBeenCalled();

    req2.resolve({ error: undefined, response: new Response(null, { status: 204 }) });
    expect(await pending).toBe(false);

    expect(
      qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items?.map((n) => n.pinned),
    ).toEqual([false, false]);
    expect(qc.getQueryData<InfiniteData<NoteList>>(pinnedKey)?.pages[0]?.items).toEqual([]);
    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.pinned_count).toBe(0);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        message: 'Could not pin 2 notes',
        detail: 'Write error',
      }),
    );

    detach();
  });

  it('optimistically renames notes and note folders, rolling back with error toast on rejection', async () => {
    const qc = new QueryClient();
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'toast-rename');

    const note = makeNote({
      id: 'n_1',
      title: 'Draft',
      name: 'Draft.md',
      path: 'Notes/Work/Draft.md',
      parent_id: 'fld_work',
    });
    const allKey = notesListQueryKey(userID, {
      view: 'all',
      parentID: null,
      sort: 'modified',
      direct: false,
      preview: true,
      pinned: false,
      serverRecent: false,
    });
    const docKey = ['notes', userID, 'note', 'n_1'] as const;
    const foldersKey = ['notes', userID, 'folders'] as const;

    qc.setQueryData(allKey, makeNoteList([note]));
    qc.setQueryData<NoteDocument>(docKey, {
      id: 'n_1',
      name: 'Draft.md',
      title: 'Draft',
      path: 'Notes/Work/Draft.md',
      parent_id: 'fld_work',
      in_note_folder: true,
      content: '# Draft',
      etag: '"v1"',
      modified_at: '2026-12-01T10:00:00Z',
      size_bytes: 7,
    });
    qc.setQueryData<NoteFolderList>(foldersKey, {
      items: [{ id: 'fld_work', name: 'Work', path: 'Notes/Work' }],
      note_counts: [{ folder_id: 'fld_work', count: 1 }],
      pinned_count: 0,
    });

    // Note rename transform + rollback
    const txNote = beginNotesOptimistic(
      qc,
      userID,
      createNoteRenameTransform(
        userID,
        { id: 'n_1', name: 'Draft.md', path: 'Notes/Work/Draft.md' },
        'Published.md',
      ),
    );
    expect(qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items?.[0]?.title).toBe(
      'Published',
    );
    expect(qc.getQueryData<NoteDocument>(docKey)?.path).toBe('Notes/Work/Published.md');
    txNote.rollback();
    expect(qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items?.[0]?.title).toBe(
      'Draft',
    );
    expect(qc.getQueryData<NoteDocument>(docKey)?.path).toBe('Notes/Work/Draft.md');

    // Note folder rename via real executor with server rejection
    const req = deferred<{ data: undefined; error: unknown; response: Response }>();
    vi.spyOn(apiClient, 'PATCH').mockReturnValueOnce(req.promise as never);

    const pending = executeOptimisticNoteFolderRename(qc, userID, {
      folder: { id: 'fld_work', name: 'Work', path: 'Notes/Work' },
      nextName: 'Projects',
    });

    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.items?.[0]?.name).toBe('Projects');
    expect(qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items?.[0]?.path).toBe(
      'Notes/Projects/Draft.md',
    );

    req.resolve({
      data: undefined,
      error: { detail: 'Folder name already exists' },
      response: new Response(null, { status: 409 }),
    });
    expect(await pending).toBe(false);

    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.items?.[0]?.name).toBe('Work');
    expect(qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items?.[0]?.path).toBe(
      'Notes/Work/Draft.md',
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        message: 'Could not rename “Work”',
        detail: 'Folder name already exists',
      }),
    );
  });

  it('optimistically moves single & batch notes with moveNotesWithUndo, rolling back with error toast on rejection', async () => {
    const qc = new QueryClient();
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'notes-move');

    const n1 = makeNote({
      id: 'n_1',
      title: 'Alpha',
      path: 'Notes/Alpha.md',
      parent_id: 'fld_notes',
    });
    const n2 = makeNote({
      id: 'n_2',
      title: 'Beta',
      path: 'Notes/Beta.md',
      parent_id: 'fld_notes',
    });
    const srcKey = notesListQueryKey(userID, {
      view: 'all',
      parentID: 'fld_notes',
      sort: 'modified',
      direct: true,
      preview: true,
      pinned: false,
      serverRecent: false,
    });
    const dstKey = notesListQueryKey(userID, {
      view: 'all',
      parentID: 'fld_work',
      sort: 'modified',
      direct: true,
      preview: true,
      pinned: false,
      serverRecent: false,
    });
    const foldersKey = ['notes', userID, 'folders'] as const;

    qc.setQueryData(srcKey, makeNoteList([n1, n2]));
    qc.setQueryData(dstKey, makeNoteList([]));
    qc.setQueryData<NoteFolderList>(foldersKey, {
      items: [
        { id: 'fld_notes', name: 'Notes', path: 'Notes' },
        { id: 'fld_work', name: 'Work', path: 'Notes/Work' },
      ],
      note_counts: [
        { folder_id: 'fld_notes', count: 2 },
        { folder_id: 'fld_work', count: 0 },
      ],
      pinned_count: 0,
    });

    const req = deferred<{ data: undefined; error: unknown; response: Response }>();
    vi.spyOn(apiClient, 'POST').mockReturnValueOnce(req.promise as never);

    await moveNotesWithUndo({
      notes: [n1, n2],
      destination: 'fld_work',
      destinationName: 'Work',
      queryClient: qc,
      userID,
      after: vi.fn(),
    });

    expect(qc.getQueryData<InfiniteData<NoteList>>(srcKey)?.pages[0]?.items).toEqual([]);
    expect(
      qc.getQueryData<InfiniteData<NoteList>>(dstKey)?.pages[0]?.items?.map((n) => n.id),
    ).toEqual(['n_1', 'n_2']);
    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.note_counts).toEqual([
      { folder_id: 'fld_notes', count: 0 },
      { folder_id: 'fld_work', count: 2 },
    ]);

    req.resolve({
      data: undefined,
      error: { detail: 'Folder locked' },
      response: new Response(null, { status: 423 }),
    });

    await vi.waitFor(() => {
      const errorCall = toastSpy.mock.calls.find(([arg]) => arg.tone === 'error')?.[0];
      expect(errorCall).toMatchObject({
        tone: 'error',
        message: 'Could not move 2 notes',
        detail: 'Folder locked',
      });
      expect(errorCall?.id).toBeUndefined();
    });

    expect(
      qc.getQueryData<InfiniteData<NoteList>>(srcKey)?.pages[0]?.items?.map((n) => n.id),
    ).toEqual(['n_1', 'n_2']);
    expect(qc.getQueryData<InfiniteData<NoteList>>(dstKey)?.pages[0]?.items).toEqual([]);
  });

  it('optimistically moves single & batch notes to Trash with rollback + error toast, while Delete permanently stays strictly server-confirmed', async () => {
    const qc = new QueryClient();
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'notes-trash');

    const n1 = makeNote({ id: 'n_1', title: 'Alpha', pinned: true, parent_id: 'fld_notes' });
    const n2 = makeNote({ id: 'n_2', title: 'Beta', pinned: false, parent_id: 'fld_notes' });
    const allKey = notesListQueryKey(userID, {
      view: 'all',
      parentID: null,
      sort: 'modified',
      direct: false,
      preview: true,
      pinned: false,
      serverRecent: false,
    });
    const foldersKey = ['notes', userID, 'folders'] as const;
    const deletedKey = [...deletedNotesKey(userID), 'Notes'] as const;

    qc.setQueryData(allKey, makeNoteList([n1, n2]));
    qc.setQueryData<NoteFolderList>(foldersKey, {
      items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
      note_counts: [{ folder_id: 'fld_notes', count: 2 }],
      pinned_count: 1,
    });
    qc.setQueryData<InfiniteData<TrashListing>>(deletedKey, {
      pages: [
        {
          items: [
            {
              id: 'tr_note',
              kind: 'file',
              original_path: 'Notes/Old.md',
              size_bytes: 12,
              expires_at: '2027-01-01T00:00:00Z',
            },
          ],
          retention_days: 30,
          has_more: false,
          next_cursor: null,
        },
      ],
      pageParams: [undefined],
    });

    const req = deferred<{ data: undefined; error: unknown; response: Response }>();
    vi.spyOn(apiClient, 'POST').mockReturnValueOnce(req.promise as never);

    const pending = executeOptimisticNotesTrash(qc, userID, {
      notes: [n1, n2],
      toastID: 'notes-trash',
    });

    expect(qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items).toEqual([]);
    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.note_counts).toEqual([
      { folder_id: 'fld_notes', count: 0 },
    ]);
    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.pinned_count).toBe(0);
    expect(
      qc.getQueryData<InfiniteData<TrashListing>>(deletedKey)?.pages[0]?.items?.map((i) => i.id),
    ).toEqual(['tr_note']);

    req.resolve({
      data: undefined,
      error: { detail: 'Disk full' },
      response: new Response(null, { status: 507 }),
    });
    expect(await pending).toBe(false);

    expect(
      qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items?.map((n) => n.id),
    ).toEqual(['n_1', 'n_2']);
    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.note_counts).toEqual([
      { folder_id: 'fld_notes', count: 2 },
    ]);
    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.pinned_count).toBe(1);
    const trashErrorCall = toastSpy.mock.calls.find(([arg]) => arg.tone === 'error')?.[0];
    expect(trashErrorCall).toMatchObject({
      tone: 'error',
      message: 'Could not move 2 notes to Trash',
      detail: 'Disk full',
    });
    expect(trashErrorCall?.id).toBeUndefined();

    // Permanent delete in Notes Trash (real executeNotePermanentDelete) stays strictly server-confirmed.
    // (Notes Trash only exposes per-item Delete permanently; Empty Trash lives in Drive Trash.)
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const purgeReq = deferred<{ data: undefined; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'DELETE').mockReturnValueOnce(purgeReq.promise as never);

    const p = executeNotePermanentDelete(qc, userID, 'tr_note');
    expect(
      qc.getQueryData<InfiniteData<TrashListing>>(deletedKey)?.pages[0]?.items?.map((i) => i.id),
    ).toEqual(['tr_note']);
    expect(invalidateSpy).not.toHaveBeenCalled();
    purgeReq.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await expect(p).resolves.toBe(false);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notes', userID] });
  });

  it('rolls back Notes folder Move to Trash cleanly on HTTP error and releases the optimistic scope', async () => {
    const qc = new QueryClient();
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'notes-trash');

    const workNote = makeNote({
      id: 'n_work',
      title: 'Roadmap',
      path: 'Notes/Work/Roadmap.md',
      parent_id: 'fld_work',
    });
    const allKey = notesListQueryKey(userID, {
      view: 'all',
      parentID: null,
      sort: 'modified',
      direct: false,
      preview: true,
      pinned: false,
      serverRecent: false,
    });
    const foldersKey = ['notes', userID, 'folders'] as const;

    qc.setQueryData(allKey, makeNoteList([workNote]));
    qc.setQueryData<NoteFolderList>(foldersKey, {
      items: [
        { id: 'fld_notes', name: 'Notes', path: 'Notes' },
        { id: 'fld_work', name: 'Work', path: 'Notes/Work' },
      ],
      note_counts: [{ folder_id: 'fld_work', count: 1 }],
      pinned_count: 0,
    });

    const req = deferred<{ data: undefined; error: unknown; response: Response }>();
    vi.spyOn(apiClient, 'POST').mockReturnValueOnce(req.promise as never);

    const pending = executeOptimisticNoteFolderTrash(qc, userID, {
      folder: { id: 'fld_work', name: 'Work', path: 'Notes/Work' },
      toastID: 'notes-trash',
    });

    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.items?.map((f) => f.id)).toEqual([
      'fld_notes',
    ]);
    expect(qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items).toEqual([]);

    // Server returns HTTP 500 -> must roll back folder & notes, show error toast, and clear active scope!
    req.resolve({
      data: undefined,
      error: { detail: 'Folder busy' },
      response: new Response(null, { status: 500 }),
    });
    expect(await pending).toBe(false);

    expect(qc.getQueryData<NoteFolderList>(foldersKey)?.items?.map((f) => f.id)).toEqual([
      'fld_notes',
      'fld_work',
    ]);
    expect(
      qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items?.map((n) => n.id),
    ).toEqual(['n_work']);
    expect(driveNotesOptimisticScope(qc, userID).activeCount()).toBe(0);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        message: 'Could not move “Work” to Trash',
        detail: 'Folder busy',
      }),
    );
  });

  it('serializes rapid pin/unpin toggles on the same Note', async () => {
    const qc = new QueryClient();
    const n1 = makeNote({ id: 'n_1', title: 'Alpha', pinned: false });
    const allKey = notesListQueryKey(userID, {
      view: 'all',
      parentID: null,
      sort: 'modified',
      direct: false,
      preview: true,
      pinned: false,
      serverRecent: false,
    });
    qc.setQueryData(allKey, makeNoteList([n1]));

    const put1 = deferred<{ error: undefined; response: Response }>();
    const put2 = deferred<{ error: undefined; response: Response }>();
    const putSpy = vi
      .spyOn(apiClient, 'PUT')
      .mockReturnValueOnce(put1.promise as never)
      .mockReturnValueOnce(put2.promise as never);

    const pinPending = executeOptimisticNotesPin(qc, userID, {
      notes: [n1],
      pinned: true,
      fullNotes: [n1],
    });
    const unpinPending = executeOptimisticNotesPin(qc, userID, {
      notes: [{ ...n1, pinned: true }],
      pinned: false,
    });

    expect(qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items?.[0]?.pinned).toBe(
      false,
    );
    expect(putSpy).toHaveBeenCalledTimes(1);

    put1.resolve({ error: undefined, response: new Response(null, { status: 204 }) });
    await vi.waitFor(() => expect(putSpy).toHaveBeenCalledTimes(2));
    put2.resolve({ error: undefined, response: new Response(null, { status: 204 }) });
    expect(await Promise.all([pinPending, unpinPending])).toEqual([true, true]);
    expect(qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items?.[0]?.pinned).toBe(
      false,
    );
  });

  it('preserves a newer Notes mutation when an older concurrent mutation fails', async () => {
    const qc = new QueryClient();
    vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'toast-conc');

    const n1 = makeNote({ id: 'n_1', title: 'Alpha', pinned: false });
    const n2 = makeNote({ id: 'n_2', title: 'Beta', pinned: false });
    const allKey = notesListQueryKey(userID, {
      view: 'all',
      parentID: null,
      sort: 'modified',
      direct: false,
      preview: true,
      pinned: false,
      serverRecent: false,
    });
    qc.setQueryData(allKey, makeNoteList([n1, n2]));

    const pinReq = deferred<{ error: unknown; response: Response }>();
    const trashReq = deferred<{ data: unknown; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'PUT').mockReturnValueOnce(pinReq.promise as never);
    vi.spyOn(apiClient, 'POST').mockReturnValueOnce(trashReq.promise as never);

    const pinPending = executeOptimisticNotesPin(qc, userID, {
      notes: [n1],
      pinned: true,
      fullNotes: [n1],
    });
    const trashPending = executeOptimisticNotesTrash(qc, userID, {
      notes: [n2],
      toastID: 'notes-trash',
    });

    expect(qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items).toMatchObject([
      { id: 'n_1', pinned: true },
    ]);

    // Trash N2 succeeds; Pin N1 fails -> N1 unpins, N2 stays trashed!
    trashReq.resolve({
      data: { items: [] },
      error: undefined,
      response: new Response(null, { status: 200 }),
    });
    expect(await trashPending).toBe(true);

    pinReq.resolve({
      error: { detail: 'Pin failed' },
      response: new Response(null, { status: 500 }),
    });
    expect(await pinPending).toBe(false);

    expect(qc.getQueryData<InfiniteData<NoteList>>(allKey)?.pages[0]?.items).toMatchObject([
      { id: 'n_1', pinned: false },
    ]);
  });
});
