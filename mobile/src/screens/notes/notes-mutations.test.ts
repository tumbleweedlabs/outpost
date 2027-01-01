import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createNotesQueueHarness, type NotesQueueHarness } from '@/queue/notes-queue-test-harness';
import { NOTE_PENDING_ACTIONS, enqueueNoteCreate } from '@/queue/notes-replay-rules';
import { createDiskFullGuard, openCacheDatabase, type CacheStore } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import {
  createNotesReadThroughStore,
  createStoreCoreBundle,
  type NotesReadThroughStore,
  type StoreCoreBundle,
} from '@/stores';

import {
  NotesNeedsConnectionError,
  duplicateNote,
  fetchNoteMarkdownForShare,
  renameNote,
  restoreOfflineNoteRecords,
  restoreTrashedNoteIds,
  setNotesPinned,
  tagNotes,
  trashNotes,
  undoTrashNotes,
  type NotesMutationContext,
} from './notes-mutations';
import type { NoteListItem } from './notes-queries';

function listItem(id: string, title: string): NoteListItem {
  return {
    id,
    title,
    name: `${title}.md`,
    path: `Notes/${title}.md`,
    relPath: `${title}.md`,
    parentId: null,
    noteFolderId: null,
    pinned: false,
    modifiedAt: '2026-12-20T09:00:00Z',
    preview: '',
    tags: [],
    sizeBytes: 0,
  };
}

describe('Notes list actions on a Note still only on this device', () => {
  let harness: NotesQueueHarness;
  let onlineRequests: string[];
  let ctx: NotesMutationContext;

  beforeEach(async () => {
    harness = await createNotesQueueHarness();
    onlineRequests = [];
    ctx = {
      // Online: anything sent straight to the server is recorded and fails the test below.
      apiClient: createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        fetch: async (input: Request | string | URL) => {
          onlineRequests.push(String(input instanceof Request ? input.url : input));
          return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
        },
        auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
      }),
      isOffline: false,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore: null,
      queryClient: new QueryClient(),
    };
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it('pins and deletes a local_note_ through its queued create instead of sending the local ID', async () => {
    const { localNoteId } = await enqueueNoteCreate(harness.engine, harness.notesStagingStore, {
      title: 'Groceries',
      content: 'Milk',
    });
    const note = listItem(localNoteId, 'Groceries');

    await expect(setNotesPinned(ctx, [note], true)).resolves.toEqual({ queued: true });
    const pins = (await harness.engine.refreshSnapshot()).items.filter(
      (item) => item.action === NOTE_PENDING_ACTIONS.NOTE_PIN,
    );
    expect(pins).toHaveLength(1);
    expect(pins[0]!.payload).toMatchObject({ localNoteId, pinned: true });
    expect(pins[0]!.payload).not.toHaveProperty('serverNoteId');

    const outcome = await trashNotes(ctx, [note], {
      confirmedShares: true,
      cachedActiveShareCounts: new Map(),
    });
    expect(outcome.kind).toBe('queued');
    expect(onlineRequests).toEqual([]);
  });

  it('duplicates a note online by copying its content with auto_number and Idempotency-Key', async () => {
    const requests: {
      method: string;
      path: string;
      body: unknown;
      idempotencyKey: string | null;
    }[] = [];
    const onlineCtx: NotesMutationContext = {
      ...ctx,
      apiClient: createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        fetch: async (input: Request | string | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(String(input), init);
          const url = new URL(req.url);
          const text = await req.clone().text();
          requests.push({
            method: req.method,
            path: url.pathname,
            body: text ? JSON.parse(text) : undefined,
            idempotencyKey: req.headers.get('Idempotency-Key'),
          });
          if (req.method === 'GET' && url.pathname === '/api/v1/notes/nte_plan') {
            return new Response(
              JSON.stringify({
                id: 'nte_plan',
                title: 'Launch plan',
                name: 'Launch plan.md',
                path: 'Notes/Work/Launch plan.md',
                rel_path: 'Work/Launch plan.md',
                parent_id: 'itm_work',
                note_folder_id: 'itm_root',
                in_note_folder: true,
                content: '# Launch plan\n\nBody #work\n',
                etag: '"v1"',
                modified_at: '2026-12-20T09:00:00Z',
                size_bytes: 26,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"v1"' } },
            );
          }
          if (req.method === 'POST' && url.pathname === '/api/v1/notes') {
            return new Response(
              JSON.stringify({
                id: 'nte_plan_copy',
                title: 'Launch plan copy',
                name: 'Launch plan copy.md',
                path: 'Notes/Work/Launch plan copy.md',
                rel_path: 'Work/Launch plan copy.md',
                parent_id: 'itm_work',
                note_folder_id: 'itm_root',
                in_note_folder: true,
                content: '# Launch plan\n\nBody #work\n',
                etag: '"v1"',
                modified_at: '2026-12-20T09:01:00Z',
                size_bytes: 26,
              }),
              { status: 201, headers: { 'Content-Type': 'application/json', ETag: '"v1"' } },
            );
          }
          return new Response(JSON.stringify({ title: 'not found' }), { status: 404 });
        },
        auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
      }),
    };

    const created = await duplicateNote(onlineCtx, listItem('nte_plan', 'Launch plan'));
    expect(created.id).toBe('nte_plan_copy');
    const post = requests.find((r) => r.method === 'POST' && r.path === '/api/v1/notes')!;
    expect(post.idempotencyKey).toBeTruthy();
    expect(post.body).toEqual({
      parent_id: 'itm_work',
      name: 'Launch plan copy.md',
      content: '# Launch plan\n\nBody #work\n',
      auto_number: true,
    });
  });

  it('renames a note online via PATCH and queues notes.note.retitle offline', async () => {
    const patched: { path: string; body: unknown }[] = [];
    const onlineCtx: NotesMutationContext = {
      ...ctx,
      apiClient: createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        fetch: async (input: Request | string | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(String(input), init);
          const url = new URL(req.url);
          const text = await req.clone().text();
          patched.push({ path: url.pathname, body: text ? JSON.parse(text) : undefined });
          return new Response(
            JSON.stringify({ id: 'nte_plan', title: 'Q1 Roadmap', name: 'Q1 Roadmap.md' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
        auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
      }),
    };

    const onlineRes = await renameNote(
      onlineCtx,
      listItem('nte_plan', 'Launch plan'),
      'Q1 Roadmap',
    );
    expect(onlineRes).toEqual({ changed: true, queued: false, title: 'Q1 Roadmap' });
    expect(patched).toEqual([{ path: '/api/v1/notes/nte_plan', body: { name: 'Q1 Roadmap.md' } }]);

    const unchangedRes = await renameNote(
      onlineCtx,
      listItem('nte_plan', 'Launch plan'),
      'Launch plan',
    );
    expect(unchangedRes).toEqual({ changed: false, queued: false, title: 'Launch plan' });
    expect(patched).toHaveLength(1);

    const offlineRes = await renameNote(
      { ...ctx, isOffline: true },
      listItem('nte_plan', 'Launch plan'),
      'Offline Name',
    );
    expect(offlineRes).toEqual({ changed: true, queued: true, title: 'Offline Name' });
    const retitles = (await harness.engine.refreshSnapshot()).items.filter(
      (item) => item.action === NOTE_PENDING_ACTIONS.NOTE_RETITLE,
    );
    expect(retitles).toHaveLength(1);
    expect(retitles[0]!.payload).toMatchObject({ serverNoteId: 'nte_plan', title: 'Offline Name' });
  });
});

describe('notes-mutations via stores.notes (#1772, #1773)', () => {
  let tempDir: string;
  let cacheStore: CacheStore;
  let core: StoreCoreBundle;
  let notesStore: NotesReadThroughStore;
  let harness: NotesQueueHarness;

  const seedOfflineNote = async (
    overrides: Partial<{
      noteId: string;
      title: string;
      name: string;
      path: string;
      relPath: string;
      pinned: boolean;
      tags: readonly string[];
      content: string;
      etag: string;
    }> = {},
  ) => {
    const noteId = overrides.noteId ?? 'nte_plan';
    const title = overrides.title ?? 'Launch plan';
    const name = overrides.name ?? `${title}.md`;
    const content = overrides.content ?? `# ${title}\n\nBody text\n`;
    await notesStore.upsertOfflineNotes([
      {
        noteId,
        title,
        name,
        path: overrides.path ?? `Notes/Work/${name}`,
        relPath: overrides.relPath ?? `Work/${name}`,
        parentId: 'itm_work',
        noteFolderId: 'itm_root',
        inNoteFolder: true,
        pinned: overrides.pinned ?? false,
        tags: overrides.tags ?? ['work'],
        headings: [],
        content,
        etag: overrides.etag ?? '"v1"',
        modifiedAt: '2026-12-20T09:00:00Z',
        lastOpenedMs: 1_700_000_000_000,
      },
    ]);
  };

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-mutations-store-'));
    const opened = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    cacheStore = opened.store;
    core = createStoreCoreBundle({
      storage: { cache: cacheStore } as never,
      createDiskFullGuard: () => createDiskFullGuard(),
      registerSessionTeardown: () => () => undefined,
    });
    const unusedClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: async () => {
        throw new Error('Unexpected store network request');
      },
    });
    notesStore = createNotesReadThroughStore({
      core,
      apiClient: unusedClient,
      backgroundApiClient: unusedClient,
    });
    harness = await createNotesQueueHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
    await core.queue.teardown();
    await cacheStore.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('routes setNotesPinned through stores.notes without touching cacheStore and respects concurrent delete fences', async () => {
    await seedOfflineNote({ noteId: 'nte_pin', title: 'Pinned Note', pinned: false });

    const offlineCtx: NotesMutationContext = {
      apiClient: null,
      isOffline: true,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore,
      queryClient: new QueryClient(),
    };

    const note = listItem('nte_pin', 'Pinned Note');
    await expect(setNotesPinned(offlineCtx, [note], true)).resolves.toEqual({ queued: true });
    expect((await notesStore.readNote('nte_pin'))?.pinned).toBe(true);

    // Online PUT racing with a concurrent delete: pre-dispatch fence token prevents
    // the stale pin toggle from mutating or bypassing the delete fence.
    const setPinnedSpy = jest.fn((...args: Parameters<NotesReadThroughStore['setNotesPinned']>) =>
      notesStore.setNotesPinned(...args),
    );
    const spiedNotesStore: NotesReadThroughStore = {
      ...notesStore,
      setNotesPinned: setPinnedSpy,
    };
    const onlineCtx: NotesMutationContext = {
      apiClient: createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        fetch: async () => {
          // Concurrent delete fences and evicts the note while PUT /pin is in flight.
          await notesStore.evictNotes(['nte_pin'], { fence: true });
          return new Response(null, { status: 204 });
        },
        auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
      }),
      isOffline: false,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore: spiedNotesStore,
      queryClient: new QueryClient(),
    };

    await expect(setNotesPinned(onlineCtx, [{ ...note, pinned: true }], false)).resolves.toEqual({
      queued: false,
    });
    expect(setPinnedSpy).toHaveBeenCalledTimes(1);
    expect(await notesStore.readNote('nte_pin')).toBeNull();
    const lastResult = await setPinnedSpy.mock.results[0]!.value;
    expect(lastResult.droppedByFenceCount).toBe(1);
  });

  it('evicts and fences on offline trashNotes and supersedes the delete fence cleanly on restoreOfflineNoteRecords Undo', async () => {
    await seedOfflineNote({ noteId: 'nte_undo', title: 'Draft', content: '# Draft\n\nKeep me\n' });
    const preDeleteToken = notesStore.captureFenceToken();

    const offlineCtx: NotesMutationContext = {
      apiClient: null,
      isOffline: true,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore,
      queryClient: new QueryClient(),
    };

    const note = listItem('nte_undo', 'Draft');
    const outcome = await trashNotes(offlineCtx, [note], {
      confirmedShares: false,
      cachedActiveShareCounts: new Map(),
    });
    expect(outcome.kind).toBe('queued');
    if (outcome.kind !== 'queued') throw new Error('expected queued');
    expect(outcome.offlineRecords).toHaveLength(1);
    expect(outcome.offlineRecords[0]!.content).toBe('# Draft\n\nKeep me\n');

    // Note is evicted from SQLite and tombstone-fenced against pre-delete writes.
    expect(await notesStore.readNote('nte_undo')).toBeNull();
    expect(core.fences.isIdFenced('notes', 'nte_undo', preDeleteToken)).toBe(true);
    const staleWrite = await notesStore.upsertOfflineNotes(outcome.offlineRecords, {
      fenceToken: preDeleteToken,
    });
    expect(staleWrite.droppedByFence).toBe(true);
    expect(staleWrite.writtenCount).toBe(0);
    expect(await notesStore.readNote('nte_undo')).toBeNull();

    // Undo (cancelled offline delete): captures a fresh post-delete fence token so
    // upsertOfflineNotes restores the row AND supersedes the delete tombstone fence.
    await restoreOfflineNoteRecords(offlineCtx, outcome.offlineRecords);
    const restored = await notesStore.readNote('nte_undo');
    expect(restored).not.toBeNull();
    expect(restored!.content).toBe('# Draft\n\nKeep me\n');
    expect(core.fences.sizeForApp('notes')).toBe(0);

    // Subsequent writes and pins work cleanly without being blocked by the old delete fence.
    await expect(setNotesPinned(offlineCtx, [note], true)).resolves.toEqual({ queued: true });
    expect((await notesStore.readNote('nte_undo'))?.pinned).toBe(true);
  });

  it('supersedes delete fences in undoTrashNotes (waiting cancel and already-sent server restore) and restoreTrashedNoteIds', async () => {
    await seedOfflineNote({ noteId: 'nte_wait', title: 'Waiting', content: 'Wait body' });
    await seedOfflineNote({ noteId: 'nte_sent', title: 'Sent', content: 'Sent body' });

    const offlineCtx: NotesMutationContext = {
      apiClient: null,
      isOffline: true,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore,
      queryClient: new QueryClient(),
    };

    // Case 1: undoTrashNotes cancels waiting offline delete and supersedes delete fence.
    const waitOutcome = await trashNotes(offlineCtx, [listItem('nte_wait', 'Waiting')], {
      confirmedShares: false,
      cachedActiveShareCounts: new Map(),
    });
    expect(waitOutcome.kind).toBe('queued');
    expect(await notesStore.readNote('nte_wait')).toBeNull();
    expect(core.fences.sizeForApp('notes')).toBe(1);

    await undoTrashNotes(offlineCtx, waitOutcome);
    expect((await notesStore.readNote('nte_wait'))?.content).toBe('Wait body');
    expect(core.fences.sizeForApp('notes')).toBe(0);

    // Case 2: undoTrashNotes when queued delete already completed on server and replay
    // also evicted+fenced the ID during settlement.
    const sentOutcome = await trashNotes(offlineCtx, [listItem('nte_sent', 'Sent')], {
      confirmedShares: false,
      cachedActiveShareCounts: new Map(),
    });
    if (sentOutcome.kind !== 'queued') throw new Error('expected queued');
    // Simulate the queued delete finishing replay (removing it from queue and fencing again).
    await harness.engine.discardItem(sentOutcome.queued[0]!.recordId);
    await notesStore.evictNotes(['nte_sent'], { fence: true });
    const postReplayFenceToken = notesStore.captureFenceToken();
    // Re-fence to ensure a newer fence existed right before undoTrashNotes starts.
    core.fences.fenceId('notes', 'nte_sent');
    expect(core.fences.isIdFenced('notes', 'nte_sent', postReplayFenceToken)).toBe(true);

    const restoredPaths: string[] = [];
    const onlineCtx: NotesMutationContext = {
      ...offlineCtx,
      isOffline: false,
      apiClient: createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        fetch: async (input: Request | string | URL) => {
          const url = new URL(String(input instanceof Request ? input.url : input));
          restoredPaths.push(url.pathname);
          return new Response(JSON.stringify({ item: { id: 'nte_sent' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
        auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
      }),
    };

    await undoTrashNotes(onlineCtx, sentOutcome);
    expect(restoredPaths).toEqual(['/api/v1/drive/trash/nte_sent/restore']);
    expect((await notesStore.readNote('nte_sent'))?.content).toBe('Sent body');
    expect(core.fences.sizeForApp('notes')).toBe(0);

    // Case 3: restoreTrashedNoteIds supersedes delete fence too.
    await notesStore.evictNotes(['nte_sent'], { fence: true });
    expect(await notesStore.readNote('nte_sent')).toBeNull();
    expect(core.fences.sizeForApp('notes')).toBe(1);

    await restoreTrashedNoteIds(onlineCtx, ['nte_sent'], sentOutcome.offlineRecords);
    expect((await notesStore.readNote('nte_sent'))?.content).toBe('Sent body');
    expect(core.fences.sizeForApp('notes')).toBe(0);
  });

  it('projects offline and online renameNote through stores.notes without touching cacheStore and respects concurrent delete fences', async () => {
    await seedOfflineNote({
      noteId: 'nte_ren',
      title: 'Old Title',
      name: 'Old Title.md',
      path: 'Notes/Work/Old Title.md',
      relPath: 'Work/Old Title.md',
    });

    const offlineCtx: NotesMutationContext = {
      apiClient: null,
      isOffline: true,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore,
      queryClient: new QueryClient(),
    };

    await expect(
      renameNote(offlineCtx, listItem('nte_ren', 'Old Title'), 'New Title'),
    ).resolves.toEqual({ changed: true, queued: true, title: 'New Title' });

    const renamed = await notesStore.readNote('nte_ren');
    expect(renamed).toMatchObject({
      title: 'New Title',
      name: 'New Title.md',
      path: 'Notes/Work/New Title.md',
      relPath: 'Work/New Title.md',
    });

    // Online rename racing with a concurrent delete must not resurrect the deleted note.
    const onlineCtx: NotesMutationContext = {
      apiClient: createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        fetch: async () => {
          await notesStore.evictNotes(['nte_ren'], { fence: true });
          return new Response(
            JSON.stringify({ id: 'nte_ren', title: 'Raced Name', name: 'Raced Name.md' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
        auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
      }),
      isOffline: false,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore,
      queryClient: new QueryClient(),
    };

    await renameNote(onlineCtx, listItem('nte_ren', 'New Title'), 'Raced Name');
    expect(await notesStore.readNote('nte_ren')).toBeNull();
  });

  it('uses stores.notes.readNote for fetchNoteMarkdownForShare offline fallback without touching cacheStore', async () => {
    await seedOfflineNote({
      noteId: 'nte_share',
      title: 'Shared Note',
      content: '# Shared Note\n\nOffline markdown\n',
    });

    const markdown = await fetchNoteMarkdownForShare(
      { apiClient: null, isOffline: true, notesStore },
      listItem('nte_share', 'Shared Note'),
    );
    expect(markdown).toBe('# Shared Note\n\nOffline markdown\n');

    // Network failure online also falls back through notesStore.
    const failingApiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: async () => {
        throw new TypeError('Network request failed');
      },
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    });
    const failingNotesStore = createNotesReadThroughStore({
      core,
      apiClient: failingApiClient,
      backgroundApiClient: failingApiClient,
    });
    const fallbackMd = await fetchNoteMarkdownForShare(
      {
        apiClient: failingApiClient,
        isOffline: false,
        notesStore: failingNotesStore,
      },
      listItem('nte_share', 'Shared Note'),
    );
    expect(fallbackMd).toBe('# Shared Note\n\nOffline markdown\n');

    await expect(
      fetchNoteMarkdownForShare(
        { apiClient: null, isOffline: true, notesStore },
        listItem('nte_missing', 'Missing'),
      ),
    ).rejects.toThrow(NotesNeedsConnectionError);
  });

  it('projects offline bulk tagNotes through stores.notes with recomputed contentBytes and zero cacheStore access', async () => {
    const initialContent = '# Tagged\n\nHello world\n';
    await seedOfflineNote({
      noteId: 'nte_tag',
      title: 'Tagged',
      tags: ['home'],
      content: initialContent,
    });
    const before = (await notesStore.readNote('nte_tag'))!;

    const offlineCtx: NotesMutationContext = {
      apiClient: null,
      isOffline: true,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore,
      queryClient: new QueryClient(),
    };

    const note = { ...listItem('nte_tag', 'Tagged'), tags: ['home'] };
    await expect(tagNotes(offlineCtx, [note], ['work'], [])).resolves.toEqual({
      changed: 0,
      queued: 1,
      skipped: 0,
    });
    const afterFirst = (await notesStore.readNote('nte_tag'))!;
    expect(afterFirst.tags).toEqual(['home', 'work']);
    expect(afterFirst.content).toContain('#work');
    expect(afterFirst.contentBytes).toBe(Buffer.byteLength(afterFirst.content, 'utf8'));
    expect(afterFirst.contentBytes).toBeGreaterThan(before.contentBytes);

    // Second offline tag edit builds cleanly on the first projected copy.
    await expect(tagNotes(offlineCtx, [note], ['work/q4'], ['home'])).resolves.toEqual({
      changed: 0,
      queued: 1,
      skipped: 0,
    });
    const afterSecond = (await notesStore.readNote('nte_tag'))!;
    expect(afterSecond.tags).toEqual(['work', 'work/q4']);
    expect(afterSecond.content).toContain('#work');
    expect(afterSecond.content).toContain('#work/q4');
    expect(afterSecond.contentBytes).toBe(Buffer.byteLength(afterSecond.content, 'utf8'));
  });

  it('drops stale offline tagNotes projections when a delete or newer save lands during readNote, and surfaces SQLite read errors', async () => {
    await seedOfflineNote({
      noteId: 'nte_tag_del',
      title: 'Race Delete',
      tags: ['home'],
      content: '# Race Delete\n\nBody\n',
    });

    // Case 1: concurrent delete evicts & fences the note while readNote is pending,
    // yet readNote resolves with the pre-delete snapshot. Pre-read fenceToken must drop the write.
    const deleteDuringReadStore: NotesReadThroughStore = {
      ...notesStore,
      readNote: async (id: string) => {
        const snapshot = await notesStore.readNote(id);
        await notesStore.evictNotes([id], { fence: true });
        return snapshot;
      },
    };
    const deleteRaceCtx: NotesMutationContext = {
      apiClient: null,
      isOffline: true,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore: deleteDuringReadStore,
      queryClient: new QueryClient(),
    };
    await tagNotes(
      deleteRaceCtx,
      [{ ...listItem('nte_tag_del', 'Race Delete'), tags: ['home'] }],
      ['work'],
      [],
    );
    expect(await notesStore.readNote('nte_tag_del')).toBeNull();
    expect(core.fences.sizeForApp('notes')).toBe(1);

    // Case 2: a newer save commits between readNote and upsertOfflineNotes; pre-read
    // writeToken must prevent the older tag snapshot from overwriting the newer body/ETag.
    await seedOfflineNote({
      noteId: 'nte_tag_newer',
      title: 'Newer Save',
      tags: ['home'],
      content: '# Newer Save\n\nOld body\n',
      etag: '"v1"',
    });
    const newerSaveDuringReadStore: NotesReadThroughStore = {
      ...notesStore,
      readNote: async (id: string) => {
        const snapshot = await notesStore.readNote(id);
        await notesStore.upsertOfflineNotes([
          {
            ...snapshot!,
            content: '# Newer Save\n\nFreshly saved body\n',
            etag: '"v2"',
          },
        ]);
        return snapshot;
      },
    };
    await tagNotes(
      { ...deleteRaceCtx, notesStore: newerSaveDuringReadStore },
      [{ ...listItem('nte_tag_newer', 'Newer Save'), tags: ['home'] }],
      ['work'],
      [],
    );
    const preserved = (await notesStore.readNote('nte_tag_newer'))!;
    expect(preserved.content).toBe('# Newer Save\n\nFreshly saved body\n');
    expect(preserved.etag).toBe('"v2"');

    // Case 3: a genuine SQLite read failure surfaces rather than reporting the note as skipped.
    const failingReadStore: NotesReadThroughStore = {
      ...notesStore,
      readNote: async () => {
        throw new Error('SQLITE_CORRUPT');
      },
    };
    await expect(
      tagNotes(
        { ...deleteRaceCtx, notesStore: failingReadStore },
        [listItem('nte_tag_newer', 'Newer Save')],
        ['work'],
        [],
      ),
    ).rejects.toThrow('SQLITE_CORRUPT');
  });

  it('gracefully skips local cache projections when notesStore is null (#1773)', async () => {
    const nullStoreCtx: NotesMutationContext = {
      apiClient: null,
      isOffline: true,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore: null,
      queryClient: new QueryClient(),
    };
    const note = { ...listItem('nte_null_store', 'Null Store'), tags: ['old'] };

    await expect(setNotesPinned(nullStoreCtx, [note], true)).resolves.toEqual({ queued: true });
    await expect(
      fetchNoteMarkdownForShare({ apiClient: null, isOffline: true, notesStore: null }, note),
    ).rejects.toThrow(NotesNeedsConnectionError);

    const trashOutcome = await trashNotes(nullStoreCtx, [note], {
      confirmedShares: false,
      cachedActiveShareCounts: new Map(),
    });
    expect(trashOutcome.kind).toBe('queued');
    if (trashOutcome.kind === 'queued') {
      expect(trashOutcome.offlineRecords).toEqual([]);
      await expect(restoreOfflineNoteRecords(nullStoreCtx, [])).resolves.toBeUndefined();
    }
  });

  it('routes duplicateNote, fetchNoteMarkdownForShare, and tagNotes single-Note GETs through stores.notes.fetchNote({ writeThrough: false }) and evicts + fences on confirmed 404', async () => {
    const missingIds = new Set(['nte_dup_404', 'nte_share_404', 'nte_tag_404']);
    const liveApiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: async (input: Request | string | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const url = new URL(req.url);
        const match = /^\/api\/v1\/notes\/([^/]+)$/.exec(url.pathname);
        if (req.method === 'GET' && match && missingIds.has(match[1]!)) {
          return new Response(JSON.stringify({ detail: 'Note not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ title: 'unexpected' }), { status: 500 });
      },
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    });

    const liveStore = createNotesReadThroughStore({
      core,
      apiClient: liveApiClient,
      backgroundApiClient: liveApiClient,
    });
    const fetchNoteSpy = jest.fn((...args: Parameters<NotesReadThroughStore['fetchNote']>) =>
      liveStore.fetchNote(...args),
    );
    const spiedStore: NotesReadThroughStore = {
      ...liveStore,
      fetchNote: fetchNoteSpy,
    };

    for (const id of missingIds) {
      await seedOfflineNote({ noteId: id, title: `Note ${id}` });
    }
    await core.queue.runTransaction(async (tx) => {
      for (const id of missingIds) {
        await tx.run(
          `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, subtitle, route, metadata_json, opened_at)
           VALUES (?, 'notes', ?, ?, 'Notes/test.md', ?, NULL, '2026-12-20T09:00:00Z')`,
          [`notes:${id}`, id, `Note ${id}`, `/notes/${id}`],
        );
      }
    });

    const pre404Token = core.fences.captureFetchToken();
    const onlineCtx: NotesMutationContext = {
      apiClient: liveApiClient,
      isOffline: false,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      notesStore: spiedStore,
      queryClient: new QueryClient(),
    };

    // 1. duplicateNote
    await expect(
      duplicateNote(onlineCtx, listItem('nte_dup_404', 'Note nte_dup_404')),
    ).rejects.toMatchObject({ name: 'NotesRequestError', status: 404 });

    // 2. fetchNoteMarkdownForShare
    await expect(
      fetchNoteMarkdownForShare(onlineCtx, listItem('nte_share_404', 'Note nte_share_404')),
    ).rejects.toMatchObject({ name: 'NotesRequestError', status: 404 });

    // 3. tagNotes
    await expect(
      tagNotes(onlineCtx, [listItem('nte_tag_404', 'Note nte_tag_404')], ['work'], []),
    ).rejects.toMatchObject({ name: 'NotesRequestError', status: 404 });

    expect(fetchNoteSpy).toHaveBeenCalledTimes(3);
    expect(fetchNoteSpy).toHaveBeenNthCalledWith(1, {
      noteId: 'nte_dup_404',
      writeThrough: false,
    });
    expect(fetchNoteSpy).toHaveBeenNthCalledWith(2, {
      noteId: 'nte_share_404',
      writeThrough: false,
    });
    expect(fetchNoteSpy).toHaveBeenNthCalledWith(3, {
      noteId: 'nte_tag_404',
      writeThrough: false,
    });

    for (const id of missingIds) {
      expect(await liveStore.readNote(id)).toBeNull();
      expect(core.fences.isIdFenced('notes', id, pre404Token)).toBe(true);
      const rec = await cacheStore.withDatabase((db) =>
        db.getFirst<{ readonly cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM recent_opened_items WHERE pillar = 'notes' AND item_id = ?",
          [id],
        ),
      );
      expect(rec?.cnt).toBe(0);
    }
  });
});
