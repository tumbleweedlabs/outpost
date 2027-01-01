import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';

import { NOTE_PENDING_ACTIONS } from '@/queue/notes-replay-rules';
import {
  createNotesQueueHarness,
  json,
  type NotesQueueHarness,
} from '@/queue/notes-queue-test-harness';
import { createDiskFullGuard, openCacheDatabase, type CacheStore } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import {
  createNotesReadThroughStore,
  createStoreCoreBundle,
  type NotesReadThroughStore,
} from '@/stores';
import type {
  SyncEngineEvent,
  SyncEngineEventListener,
  SyncEngineListener,
  SyncEngineSnapshot,
} from '@/sync';

import {
  createMobileNoteRefreshSubscribe,
  createNoteEditorController,
  createNoteRecoveryStorage,
  findTemplateCommand,
  replaceTemplateCommand,
  shownNoteTitle,
  type NoteEditorController,
} from './note-editor-controller';

// -----------------------------------------------------------------------------
// One fake Outpost shared by the editor's API client and the durable queue.
// -----------------------------------------------------------------------------

interface FakeNote {
  id: string;
  title: string;
  content: string;
  version: number;
  parentId: string;
}

function createFakeServer() {
  const notes = new Map<string, FakeNote>();
  const calls: { method: string; path: string; body: unknown; ifMatch: string | null }[] = [];
  let offline = false;
  let created = 0;

  const etag = (note: FakeNote) => `"${note.id}-v${note.version}"`;
  const doc = (note: FakeNote) => ({
    id: note.id,
    title: note.title,
    name: `${note.title}.md`,
    path: `Notes/${note.title}.md`,
    rel_path: `${note.title}.md`,
    parent_id: note.parentId,
    note_folder_id: 'itm_root',
    in_note_folder: true,
    content: note.content,
    etag: etag(note),
    modified_at: '2026-12-20T09:00:00Z',
    size_bytes: note.content.length,
  });

  function handle(
    method: string,
    path: string,
    body: unknown,
    ifMatch: string | null,
    idempotencyKey: string | null,
  ): Response {
    calls.push({ method, path, body, ifMatch });
    if (path === '/api/v1/notes' && method === 'POST') {
      const input = body as {
        name?: string;
        content?: string;
        parent_id?: string;
        template_id?: string;
      };
      // Idempotent like the real server: a replayed key returns the same Note.
      const existing = idempotencyKey
        ? [...notes.values()].find((n) => n.id === `nte_idem_${idempotencyKey}`)
        : null;
      if (existing) return json(doc(existing), 201);
      created += 1;
      const title = input.name
        ? input.name.replace(/\.md$/, '')
        : created === 1
          ? 'Untitled'
          : `Untitled ${created}`;
      const note: FakeNote = {
        id: idempotencyKey ? `nte_idem_${idempotencyKey}` : `nte_new${created}`,
        title,
        content: input.template_id ? `# From ${input.template_id}` : (input.content ?? ''),
        version: 1,
        parentId: input.parent_id ?? 'itm_root',
      };
      notes.set(note.id, note);
      return json(doc(note), 201);
    }
    const templateMatch = /^\/api\/v1\/notes\/([^/]+)\/template$/.exec(path);
    if (templateMatch && method === 'POST') {
      return json({
        content: `## Agenda (${(body as { template_id: string }).template_id})\n- [ ] `,
      });
    }
    const match = /^\/api\/v1\/notes\/([^/]+)$/.exec(path);
    const note = match ? notes.get(match[1]!) : undefined;
    if (match && !note) return json({ title: 'Not found', status: 404, code: 'not_found' }, 404);
    if (note && method === 'GET') return json(doc(note), 200, { ETag: etag(note) });
    if (note && method === 'PUT') {
      if (ifMatch !== etag(note)) {
        return json({ title: 'Changed', status: 412, code: 'version_conflict' }, 412);
      }
      note.content = (body as { content: string }).content;
      note.version += 1;
      const { content: _content, ...meta } = doc(note);
      return json(meta, 200, { ETag: etag(note) });
    }
    if (note && method === 'PATCH') {
      if (ifMatch && ifMatch !== etag(note)) {
        return json({ title: 'Changed', status: 412, code: 'version_conflict' }, 412);
      }
      note.title = (body as { name: string }).name.replace(/\.md$/, '');
      note.version += 1;
      return json({ ...doc(note), link_updates: { updated: 2 } });
    }
    return json({ title: `Unhandled ${method} ${path}`, status: 404 }, 404);
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (offline) throw new TypeError('Network request failed');
    const text = await request.clone().text();
    const url = new URL(request.url);
    return handle(
      request.method.toUpperCase(),
      url.pathname,
      text ? JSON.parse(text) : undefined,
      request.headers.get('If-Match'),
      request.headers.get('Idempotency-Key'),
    );
  };

  return {
    notes,
    calls,
    handle,
    etag,
    setOffline: (next: boolean) => {
      offline = next;
    },
    isOffline: () => offline,
    apiClient: createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fetchImpl,
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    }),
    seed(note: Omit<FakeNote, 'version'>) {
      notes.set(note.id, { ...note, version: 1 });
      return notes.get(note.id)!;
    },
  };
}

type FakeServer = ReturnType<typeof createFakeServer>;

/** Timers fired by the test, never by the wall clock. */
function createManualTimers() {
  let next = 1;
  const pending = new Map<number, () => void>();
  return {
    setTimeout: (callback: () => void) => {
      const id = next++;
      pending.set(id, callback);
      return id;
    },
    clearTimeout: (handle: unknown) => {
      pending.delete(handle as number);
    },
    /** Fires everything due now (callbacks scheduled while firing wait for the next call). */
    fire() {
      const due = [...pending.entries()];
      pending.clear();
      for (const [, callback] of due) callback();
    },
  };
}

let activeTimers: ReturnType<typeof createManualTimers> | null = null;

/**
 * Lets promises and the durable queue settle until `predicate` holds, firing the
 * manual timers each step as "time passing" (no wall-clock deadline).
 */
async function until(predicate: () => boolean, description: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    activeTimers?.fire();
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Never reached: ${description}`);
}

function wireQueue(harness: NotesQueueHarness, server: FakeServer) {
  harness.setFetchHandler((pathname, method) => {
    if (server.isOffline()) throw new TypeError('Network request failed');
    const last = harness.requests.at(-1)!;
    return server.handle(method, pathname, last.body, last.ifMatch, null);
  });
}

async function openTestNotesStore(prefix: string, server: FakeServer) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const { store: cacheStore } = await openCacheDatabase({
    dbPath: path.join(dir, 'cache.db'),
    driver: createNodeSqliteDriver(),
  });
  const core = createStoreCoreBundle({
    storage: { cache: cacheStore } as never,
    createDiskFullGuard: () => createDiskFullGuard(),
    registerSessionTeardown: () => () => undefined,
  });
  const notesStore = createNotesReadThroughStore({
    core,
    apiClient: server.apiClient,
    backgroundApiClient: server.apiClient,
  });
  return {
    core,
    notesStore,
    async cleanup() {
      await core.queue.teardown();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('note editor controller', () => {
  let harness: NotesQueueHarness;
  let server: FakeServer;
  let timers: ReturnType<typeof createManualTimers>;
  const controllers: NoteEditorController[] = [];

  beforeEach(async () => {
    harness = await createNotesQueueHarness();
    server = createFakeServer();
    timers = createManualTimers();
    activeTimers = timers;
    wireQueue(harness, server);
  });

  afterEach(async () => {
    for (const controller of controllers.splice(0))
      await controller.dispose().catch(() => undefined);
    await harness.cleanup();
  });

  function make(options: Partial<Parameters<typeof createNoteEditorController>[0]> = {}) {
    const controller = createNoteEditorController({
      target: { kind: 'note', noteId: 'nte_plan', title: 'Plan' },
      apiClient: server.apiClient,
      notesStore: null,
      engine: harness.engine,
      stagingStore: harness.notesStagingStore,
      isOffline: false,
      timers,
      queueDelayMs: 10,
      ...options,
    });
    controllers.push(controller);
    controller.start();
    return controller;
  }

  it('shows the "Untitled" names as the placeholder and finds /Template lines', () => {
    expect(shownNoteTitle('Untitled')).toBe('');
    expect(shownNoteTitle('Untitled 3')).toBe('');
    expect(shownNoteTitle('Untitled plans')).toBe('Untitled plans');
    expect(findTemplateCommand('one\n/template\nthree')).toEqual({ from: 4, to: 13 });
    expect(findTemplateCommand('see /template inline')).toBeNull();
    expect(replaceTemplateCommand('Intro\n/Template\nEnd', '## Agenda\n- [ ] \n')).toBe(
      'Intro\n## Agenda\n- [ ] \nEnd',
    );
  });

  it('creates nothing for + New until the first character, then creates in the active folder and autosaves', async () => {
    const created: string[] = [];
    const controller = make({
      target: { kind: 'new', parentId: 'itm_work' },
      onCreated: (id) => created.push(id),
    });
    expect(controller.getSnapshot().phase).toBe('blank');
    controller.setTitleDraft('');
    controller.setContent('');
    expect(server.calls).toHaveLength(0);

    controller.setContent('M');
    await until(() => controller.getSnapshot().phase === 'ready', 'new note created and loaded');
    const post = server.calls.find(
      (call) => call.method === 'POST' && call.path === '/api/v1/notes',
    )!;
    expect(post.body).toEqual({ parent_id: 'itm_work', content: 'M', auto_number: true });
    expect(created).toEqual([controller.getSnapshot().serverNoteId]);
    expect(controller.getSnapshot().title).toBe('');

    controller.setContent('Milk');
    timers.fire();
    await until(() => [...server.notes.values()][0]!.content === 'Milk', 'autosave lands');
    const put = server.calls.filter((call) => call.method === 'PUT').at(-1)!;
    expect(put.ifMatch).toBe(`"${created[0]}-v1"`);
  });

  it('keeps the body typed while a new Note is created and loading, and the editor never reloads over it', async () => {
    const controller = make({ target: { kind: 'new', parentId: null } });
    controller.setTitleDraft('W');
    await until(() => controller.getSnapshot().mode === 'live', 'new note created');
    const sourceBefore = controller.getSnapshot().source.revision;
    // Typed before the live session has loaded the new Note.
    expect(controller.getSnapshot().phase).not.toBe('ready');
    controller.setContent('Weekly notes');
    expect(controller.getSnapshot().draft).toBe('Weekly notes');

    const flushed = controller.flush();
    await until(
      () => [...server.notes.values()][0]!.content === 'Weekly notes',
      'typed body saved',
    );
    await flushed;
    expect(controller.getSnapshot()).toMatchObject({ phase: 'ready', draft: 'Weekly notes' });
    // The server's empty copy was never pushed into the editor over the typed text.
    expect(controller.getSnapshot().source.revision).toBe(sourceBefore);
  });

  it('queues text typed during the create when the editor closes before the create returns', async () => {
    const controller = make({ target: { kind: 'new', parentId: null } });
    controller.setContent('F');
    expect(controller.getSnapshot().phase).toBe('creating');
    controller.setContent('First line');
    await controller.dispose();
    const posted = server.calls.find(
      (call) => call.method === 'POST' && call.path === '/api/v1/notes',
    )!;
    expect(posted.body).toMatchObject({ content: 'F' });
    const saves = (await harness.engine.refreshSnapshot()).items.filter(
      (item) => item.action === 'notes.note.save',
    );
    expect(saves.map((item) => (item.payload as { content: string }).content)).toEqual([
      'First line',
    ]);
  });

  it('queues the typed body durably when the editor closes before a new Note has loaded', async () => {
    const controller = make({ target: { kind: 'new', parentId: null } });
    controller.setTitleDraft('W');
    await until(() => controller.getSnapshot().mode === 'live', 'new note created');
    controller.setContent('Typed, then closed');
    await controller.dispose();
    const saves = (await harness.engine.refreshSnapshot()).items.filter(
      (item) => item.action === 'notes.note.save',
    );
    expect(saves.map((item) => (item.payload as { content: string }).content)).toEqual([
      'Typed, then closed',
    ]);
  });

  it('names a + New Note from the title only when the title is committed, and Return then blur renames once', async () => {
    const controller = make({ target: { kind: 'new', parentId: null } });
    controller.setTitleDraft('W');
    await until(() => controller.getSnapshot().mode === 'live', 'new note created');
    controller.setTitleDraft('Weekly');
    await until(() => controller.getSnapshot().phase === 'ready', 'new note loaded');
    // Still typing: the first letter is never committed as the file name.
    expect(server.calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);

    // Return commits and the title field's blur commits the same text right after.
    const [first, second] = await Promise.all([
      controller.commitTitle('Weekly'),
      controller.commitTitle('Weekly'),
    ]);
    expect(first).toBe(true);
    expect(second).toBe(true);
    const patches = server.calls.filter((call) => call.method === 'PATCH');
    expect(patches.map((call) => call.body)).toEqual([{ name: 'Weekly.md' }]);
    expect(controller.getSnapshot().title).toBe('Weekly');
  });

  it('renames the .md from the title and reports the rewritten links', async () => {
    server.seed({ id: 'nte_plan', title: 'Plan', content: 'Body', parentId: 'itm_root' });
    const controller = make();
    await until(() => controller.getSnapshot().phase === 'ready', 'note loaded');
    expect(controller.getSnapshot().title).toBe('Plan');

    await expect(controller.commitTitle('Launch plan')).resolves.toBe(true);
    const patch = server.calls.find((call) => call.method === 'PATCH')!;
    expect(patch.body).toEqual({ name: 'Launch plan.md' });
    expect(patch.ifMatch).toBe('"nte_plan-v1"');
    expect(controller.getSnapshot().title).toBe('Launch plan');
    expect(controller.getSnapshot().notice).toBe('Updated 2 links.');
    // Same title again sends nothing.
    await controller.commitTitle('Launch plan ');
    expect(server.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('opens a two-version compare on 412 and Overwrite saves against the latest version', async () => {
    const note = server.seed({
      id: 'nte_plan',
      title: 'Plan',
      content: 'Original',
      parentId: 'itm_root',
    });
    const controller = make();
    await until(() => controller.getSnapshot().phase === 'ready', 'note loaded');

    // Another device saves first.
    note.content = 'Edited on the web';
    note.version += 1;
    controller.setContent('Edited on the phone');
    timers.fire();
    await until(() => controller.getSnapshot().conflict !== null, 'conflict raised');
    timers.fire();
    await until(() => controller.getSnapshot().conflict?.latest !== null, 'latest version read');
    expect(controller.getSnapshot().conflict).toEqual({
      latest: 'Edited on the web',
      draft: 'Edited on the phone',
      source: 'live',
      pendingChangeId: null,
    });

    await controller.overwrite();
    await until(() => note.content === 'Edited on the phone', 'overwrite lands');
    expect(server.calls.filter((call) => call.method === 'PUT').at(-1)!.ifMatch).toBe(
      '"nte_plan-v2"',
    );
    expect(controller.getSnapshot().conflict).toBeNull();
  });

  it('Save as Conflict Copy keeps the draft as a new Note and reloads the latest', async () => {
    const note = server.seed({
      id: 'nte_plan',
      title: 'Plan',
      content: 'Original',
      parentId: 'itm_root',
    });
    const controller = make();
    await until(() => controller.getSnapshot().phase === 'ready', 'note loaded');
    note.content = 'Theirs';
    note.version += 1;
    controller.setContent('Mine');
    timers.fire();
    await until(() => controller.getSnapshot().conflict !== null, 'conflict raised');

    await controller.saveConflictCopy();
    const copy = [...server.notes.values()].find((n) => n.id !== 'nte_plan')!;
    expect(copy.content).toBe('Mine');
    expect(copy.title).toMatch(/^Plan \(conflict \d{4}-\d{2}-\d{2} \d{2}-\d{2}\)$/);
    expect(controller.getSnapshot().conflict).toBeNull();
    expect(controller.getSnapshot().draft).toBe('Theirs');
  });

  it('queues offline edits durably (one save per pause), then goes live after they land', async () => {
    const note = server.seed({
      id: 'nte_plan',
      title: 'Plan',
      content: 'Original',
      parentId: 'itm_root',
    });
    const controller = make();
    await until(() => controller.getSnapshot().phase === 'ready', 'note loaded');

    server.setOffline(true);
    controller.setOffline(true);
    await until(() => controller.getSnapshot().mode === 'queued', 'switched to the queue');
    controller.setContent('Offline 1');
    timers.fire();
    await until(() => controller.getSnapshot().status === 'queued', 'first edit queued');
    controller.setContent('Offline 1 and 2');
    timers.fire();
    await until(
      () =>
        harness.engine
          .getSnapshot()
          .items.some(
            (item) => (item.payload as { content?: string }).content === 'Offline 1 and 2',
          ),
      'second edit queued',
    );
    const saves = harness.engine
      .getSnapshot()
      .items.filter((item) => item.action === NOTE_PENDING_ACTIONS.NOTE_SAVE);
    expect(saves).toHaveLength(1);
    expect(saves[0]!.ifMatch).toBe('"nte_plan-v1"');
    expect(saves[0]!.payload).toEqual(
      expect.objectContaining({
        serverNoteId: 'nte_plan',
        content: 'Offline 1 and 2',
        baseContent: 'Original',
      }),
    );

    // Online again: the queue lands first, then the live session takes over.
    server.setOffline(false);
    controller.setOffline(false);
    await harness.engine.flush({ ignoreBackoff: true });
    await until(
      () => controller.getSnapshot().mode === 'live',
      'went live after the queue drained',
    );
    await until(() => controller.getSnapshot().phase === 'ready', 'live session ready');
    expect(note.content).toBe('Offline 1 and 2');
    expect(controller.getSnapshot().conflict).toBeNull();
    expect(controller.getSnapshot().draft).toBe('Offline 1 and 2');
    expect(server.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
  });

  it('creates an offline + New through the queue with a local ID and queues the rename', async () => {
    server.setOffline(true);
    const created: string[] = [];
    const controller = make({
      target: { kind: 'new', parentId: 'itm_root' },
      isOffline: true,
      onCreated: (id) => created.push(id),
    });
    controller.setTitleDraft('T');
    await until(() => controller.getSnapshot().localNoteId !== null, 'queued create');
    expect(created[0]).toMatch(/^local_note_/);
    await controller.commitTitle('Trip');
    const actions = harness.engine.getSnapshot().items.map((item) => item.action);
    expect(actions).toEqual([NOTE_PENDING_ACTIONS.NOTE_CREATE, NOTE_PENDING_ACTIONS.NOTE_RETITLE]);
    expect(controller.getSnapshot().title).toBe('Trip');
  });

  it('opens instantaneously from stores.notes even when online, updates last_opened_ms, 3-way merges non-overlapping early edits, and writes live saves straight through to stores.notes (#1331, #1773)', async () => {
    const storeFixture = await openTestNotesStore('outpost-note-controller-cache-', server);
    const { notesStore } = storeFixture;
    let releaseGet: (() => void) | undefined;
    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_plan',
          title: 'Plan',
          name: 'Plan.md',
          path: 'Notes/Plan.md',
          relPath: 'Plan.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          pinned: true,
          tags: ['alpha'],
          content: 'Line 1\nLine 2\nLine 3',
          etag: '"nte_plan-v1"',
          modifiedAt: '2026-12-20T09:00:00Z',
        },
      ]);

      // Server has a newer non-overlapping edit on Line 3, gated behind a deferred read.
      const serverNote = server.seed({
        id: 'nte_plan',
        title: 'Plan',
        content: 'Line 1\nLine 2\nLine 3 (web) #remote',
        parentId: 'itm_root',
      });
      serverNote.version = 2;

      const getGate = new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      let getStarted = false;
      const baseTransport = {
        getNote: async (id: string, signal?: AbortSignal) => {
          getStarted = true;
          await getGate;
          const res = await server.apiClient.GET('/api/v1/notes/{id}', {
            signal,
            params: { path: { id } },
          });
          return res.data!;
        },
        saveNote: async (id: string, content: string, etag: string) => {
          const res = await server.apiClient.PUT('/api/v1/notes/{id}', {
            params: { path: { id }, header: { 'If-Match': etag } },
            body: { content },
          });
          if (!res.response.ok || !res.data)
            throw Object.assign(new Error('conflict'), {
              status: res.response.status,
              code: 'version_conflict',
            });
          return res.data;
        },
        renameNote: async (id: string, name: string, etag?: string) => {
          const res = await server.apiClient.PATCH('/api/v1/notes/{id}', {
            params: { path: { id }, header: etag ? { 'If-Match': etag } : undefined },
            body: { name },
          });
          return res.data!;
        },
        createNote: async (params: Parameters<typeof server.apiClient.POST>[1]) => {
          void params;
          throw new Error('unused');
        },
      };

      const fixedNow = new Date('2026-12-23T12:00:00Z');
      const controller = make({
        notesStore,
        timers: { ...timers, now: () => fixedNow },
        createTransport: () => baseTransport as never,
      });

      // Opens instantaneously from stores.notes BEFORE GET resolves!
      await until(() => controller.getSnapshot().phase === 'ready', 'instant open from store');
      expect(controller.getSnapshot().draft).toBe('Line 1\nLine 2\nLine 3');
      expect(controller.getSnapshot().title).toBe('Plan');

      // last_opened_ms updated via fire-and-forget touchNoteOpened on open.
      let afterOpen = await notesStore.readNote('nte_plan');
      for (let i = 0; i < 50 && afterOpen?.lastOpenedMs !== fixedNow.getTime(); i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        afterOpen = await notesStore.readNote('nte_plan');
      }
      expect(afterOpen?.lastOpenedMs).toBe(fixedNow.getTime());

      // User types on Line 1 BEFORE the network GET returns.
      controller.setContent(
        'Line 1 (phone) #local\nLine 2\nLine 3',
        controller.getSnapshot().source.revision,
      );
      timers.fire();
      await until(() => getStarted, 'background GET started');

      // Release server GET -> silent 3-way merge, NO conflict sheet, autosaves merged doc.
      releaseGet?.();
      await until(
        () => serverNote.content === 'Line 1 (phone) #local\nLine 2\nLine 3 (web) #remote',
        'merged save lands on server',
      );
      expect(controller.getSnapshot().conflict).toBeNull();
      expect(controller.getSnapshot().draft).toBe(
        'Line 1 (phone) #local\nLine 2\nLine 3 (web) #remote',
      );

      // Live save wrote straight through to stores.notes, preserving pinned & last_opened_ms and updating tags.
      const afterSave = await notesStore.readNote('nte_plan');
      expect(afterSave?.content).toBe('Line 1 (phone) #local\nLine 2\nLine 3 (web) #remote');
      expect(afterSave?.etag).toBe('"nte_plan-v3"');
      expect(afterSave?.pinned).toBe(true);
      expect(afterSave?.lastOpenedMs).toBe(fixedNow.getTime());
      expect(afterSave?.tags).toEqual(expect.arrayContaining(['local', 'remote']));

      // Live rename also writes through to stores.notes.
      await expect(controller.commitTitle('Renamed Plan')).resolves.toBe(true);
      const afterRename = await notesStore.readNote('nte_plan');
      expect(afterRename?.title).toBe('Renamed Plan');
      expect(afterRename?.name).toBe('Renamed Plan.md');
      expect(afterRename?.etag).toBe('"nte_plan-v4"');
    } finally {
      releaseGet?.();
      await storeFixture.cleanup();
    }
  });

  it('opens the conflict compare view on online cache-open reconciliation when both sides edited the same line (#1331)', async () => {
    const storeFixture = await openTestNotesStore('outpost-note-controller-conflict-', server);
    const { notesStore } = storeFixture;
    let releaseGet: (() => void) | undefined;
    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_plan',
          title: 'Plan',
          name: 'Plan.md',
          path: 'Notes/Plan.md',
          relPath: 'Plan.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Line 1\nLine 2',
          etag: '"nte_plan-v1"',
          modifiedAt: '2026-12-20T09:00:00Z',
        },
      ]);

      const serverNote = server.seed({
        id: 'nte_plan',
        title: 'Plan',
        content: 'Line 1 (web)\nLine 2',
        parentId: 'itm_root',
      });
      serverNote.version = 2;

      const getGate = new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      const baseTransport = {
        getNote: async (id: string, signal?: AbortSignal) => {
          await getGate;
          const res = await server.apiClient.GET('/api/v1/notes/{id}', {
            signal,
            params: { path: { id } },
          });
          return res.data!;
        },
        saveNote: async () => {
          throw new Error('should not save overlapping edit');
        },
        renameNote: async () => {
          throw new Error('unused');
        },
        createNote: async () => {
          throw new Error('unused');
        },
      };

      const controller = make({
        notesStore,
        createTransport: () => baseTransport as never,
      });

      await until(() => controller.getSnapshot().phase === 'ready', 'instant open from store');
      controller.setContent('Line 1 (phone)\nLine 2', controller.getSnapshot().source.revision);
      releaseGet?.();

      await until(
        () => controller.getSnapshot().conflict !== null,
        'overlapping edit opens conflict',
      );
      expect(controller.getSnapshot().conflict).toEqual({
        latest: 'Line 1 (web)\nLine 2',
        draft: 'Line 1 (phone)\nLine 2',
        source: 'live',
        pendingChangeId: null,
      });
    } finally {
      releaseGet?.();
      await storeFixture.cleanup();
    }
  });

  it('wires subscribeRefresh via MobileSyncEngine SSE events and reconnects to silently 3-way merge remote updates (#1331)', async () => {
    const serverNote = server.seed({
      id: 'nte_plan',
      title: 'Plan',
      content: 'Line 1\nLine 2\nLine 3',
      parentId: 'itm_root',
    });

    const stateListeners = new Set<SyncEngineListener>();
    const eventListeners = new Set<SyncEngineEventListener>();
    let sseState: SyncEngineSnapshot['sseState'] = 'connected';
    const fakeSyncEngine = {
      getSnapshot: (): SyncEngineSnapshot => ({
        cursor: '1',
        sseState,
        lastSyncAt: null,
        reachability: { status: 'online', lastReachableAt: null, reason: null },
        retryAttempt: 0,
        lastError: null,
      }),
      subscribe: (listener: SyncEngineListener) => {
        stateListeners.add(listener);
        return () => stateListeners.delete(listener);
      },
      subscribeEvents: (listener: SyncEngineEventListener) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
    };

    const controller = make({
      subscribeRefresh: createMobileNoteRefreshSubscribe(fakeSyncEngine),
    });
    await until(() => controller.getSnapshot().phase === 'ready', 'initial note loaded');

    // Local user edits Line 1 while remote device edits Line 3 and emits SSE item.changed.
    controller.setContent(
      'Line 1 (phone)\nLine 2\nLine 3',
      controller.getSnapshot().source.revision,
    );
    serverNote.content = 'Line 1\nLine 2\nLine 3 (web)';
    serverNote.version += 1;

    const ev: SyncEngineEvent = {
      event: 'item.changed',
      data: JSON.stringify({
        pillar: 'drive',
        resource_type: 'item',
        resource_id: 'nte_plan',
        op: 'upsert',
      }),
      payload: { pillar: 'drive', resource_type: 'item', resource_id: 'nte_plan', op: 'upsert' },
    };
    for (const listener of eventListeners) listener(ev);

    await until(
      () => serverNote.content === 'Line 1 (phone)\nLine 2\nLine 3 (web)',
      'SSE refresh triggers silent 3-way merge and save',
    );
    expect(controller.getSnapshot().conflict).toBeNull();
    expect(controller.getSnapshot().draft).toBe('Line 1 (phone)\nLine 2\nLine 3 (web)');

    // SSE reconnect (reconnecting -> connected) also refreshes and pulls remote changes.
    serverNote.content = 'Line 1 (phone)\nLine 2 (reconnect)\nLine 3 (web)';
    serverNote.version += 1;
    sseState = 'reconnecting';
    for (const listener of stateListeners) listener(fakeSyncEngine.getSnapshot());
    sseState = 'connected';
    for (const listener of stateListeners) listener(fakeSyncEngine.getSnapshot());

    await until(
      () => controller.getSnapshot().draft === 'Line 1 (phone)\nLine 2 (reconnect)\nLine 3 (web)',
      'reconnect refreshes note',
    );
  });

  it('updates last_opened_ms in stores.notes when opening a Note offline (#1331, #1773)', async () => {
    const storeFixture = await openTestNotesStore('outpost-note-controller-offline-lru-', server);
    const { notesStore } = storeFixture;
    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_plan',
          title: 'Plan',
          name: 'Plan.md',
          path: 'Notes/Plan.md',
          relPath: 'Plan.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Offline body',
          etag: '"nte_plan-v1"',
          modifiedAt: '2026-12-20T09:00:00Z',
        },
      ]);
      const fixedNow = new Date('2026-12-23T15:30:00Z');
      const controller = make({
        notesStore,
        isOffline: true,
        timers: { ...timers, now: () => fixedNow },
      });
      await until(() => controller.getSnapshot().phase === 'ready', 'offline note opened');
      let record = await notesStore.readNote('nte_plan');
      for (let i = 0; i < 50 && record?.lastOpenedMs !== fixedNow.getTime(); i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        record = await notesStore.readNote('nte_plan');
      }
      expect(record?.lastOpenedMs).toBe(fixedNow.getTime());
    } finally {
      await storeFixture.cleanup();
    }
  });

  it('3-way merges a late pre-adopt debounced keystroke instead of overwriting adopted remote lines (H1)', async () => {
    const storeFixture = await openTestNotesStore('outpost-note-controller-pre-adopt-', server);
    const { notesStore } = storeFixture;
    let releaseGet: (() => void) | undefined;
    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_plan',
          title: 'Plan',
          name: 'Plan.md',
          path: 'Notes/Plan.md',
          relPath: 'Plan.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Line 1\nLine 2\nLine 3',
          etag: '"nte_plan-v1"',
          modifiedAt: '2026-12-20T09:00:00Z',
        },
      ]);

      const serverNote = server.seed({
        id: 'nte_plan',
        title: 'Plan',
        content: 'Line 1\nLine 2\nLine 3 (web)',
        parentId: 'itm_root',
      });
      serverNote.version = 2;

      const getGate = new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      const baseTransport = {
        getNote: async (id: string, signal?: AbortSignal) => {
          await getGate;
          const res = await server.apiClient.GET('/api/v1/notes/{id}', {
            signal,
            params: { path: { id } },
          });
          return res.data!;
        },
        saveNote: async (id: string, content: string, etag: string) => {
          const res = await server.apiClient.PUT('/api/v1/notes/{id}', {
            params: { path: { id }, header: { 'If-Match': etag } },
            body: { content },
          });
          if (!res.response.ok || !res.data) {
            throw Object.assign(new Error('conflict'), {
              status: res.response.status,
              code: 'version_conflict',
            });
          }
          return res.data;
        },
        renameNote: async () => {
          throw new Error('unused');
        },
        createNote: async () => {
          throw new Error('unused');
        },
      };

      const controller = make({
        notesStore,
        createTransport: () => baseTransport as never,
      });

      await until(() => controller.getSnapshot().phase === 'ready', 'instant open from store');
      const preAdoptSourceRevision = controller.getSnapshot().source.revision;

      // Background GET returns newer server text BEFORE the 180ms debounced keystroke flushes.
      releaseGet?.();
      await until(
        () => controller.getSnapshot().draft === 'Line 1\nLine 2\nLine 3 (web)',
        'adopted remote text',
      );

      // Now the editor flushes a debounced edit tagged with `preAdoptSourceRevision`:
      // it MUST 3-way merge with the adopted text instead of overwriting Line 3 (web)!
      controller.setContent('Line 1 (phone)\nLine 2\nLine 3', preAdoptSourceRevision);
      timers.fire();
      await until(
        () => serverNote.content === 'Line 1 (phone)\nLine 2\nLine 3 (web)',
        'late pre-adopt keystroke merged and saved',
      );
      expect(controller.getSnapshot().conflict).toBeNull();
      expect(controller.getSnapshot().draft).toBe('Line 1 (phone)\nLine 2\nLine 3 (web)');
    } finally {
      releaseGet?.();
      await storeFixture.cleanup();
    }
  });

  it('merges a held draft typed during queued-to-live handoff with merged replay lines and avoids self-conflicts on repeated offline edits (M3, M5)', async () => {
    const serverNote = server.seed({
      id: 'nte_plan',
      title: 'Plan',
      content: 'Line 1\nLine 2\nLine 3\nLine 4',
      parentId: 'itm_root',
    });
    const controller = make();
    await until(() => controller.getSnapshot().phase === 'ready', 'note loaded');

    server.setOffline(true);
    controller.setOffline(true);
    await until(() => controller.getSnapshot().mode === 'queued', 'entered queued mode');

    // Edit 1 queued against v1.
    controller.setContent('Line 1 (phone-1)\nLine 2\nLine 3\nLine 4');
    timers.fire();
    await until(() => controller.getSnapshot().status === 'queued', 'first edit queued');

    // Server receives a disjoint edit on Line 2 while offline.
    serverNote.content = 'Line 1\nLine 2 (web)\nLine 3\nLine 4';
    serverNote.version = 2;

    // Gate PUT so Save 1 is in_flight when Save 2 and Save 3 are queued (M5).
    let releaseFirstPut: (() => void) | undefined;
    let firstPutSeen = false;
    const firstPutGate = new Promise<void>((resolve) => {
      releaseFirstPut = resolve;
    });
    harness.setFetchHandler(async (pathname, method) => {
      if (server.isOffline()) throw new TypeError('Network request failed');
      const last = harness.requests.at(-1)!;
      if (method === 'PUT' && !firstPutSeen) {
        firstPutSeen = true;
        await firstPutGate;
      }
      return server.handle(method, pathname, last.body, last.ifMatch, null);
    });

    try {
      server.setOffline(false);
      controller.setOffline(false);
      const firstFlush = harness.engine.flush({ ignoreBackoff: true });
      await until(() => firstPutSeen, 'first PUT in flight');

      // While Save 1 is in_flight, user types Edit 2 (queued) and then Edit 3 (replaces pending Edit 2).
      controller.setContent('Line 1 (phone-1)\nLine 2\nLine 3\nLine 4 (phone-2)');
      timers.fire();
      await until(() => harness.engine.getSnapshot().items.length === 2, 'second edit chained');

      controller.setContent('Line 1 (phone-1)\nLine 2\nLine 3\nLine 4 (phone-3)');
      timers.fire();
      await until(
        () =>
          harness.engine
            .getSnapshot()
            .items.some((i) => (i.payload as { content?: string }).content?.includes('phone-3')),
        'third edit replaced pending second edit',
      );

      // Release Save 1 -> merges with Line 2 (web), then Save 3 chains and merges cleanly without self-conflict!
      releaseFirstPut?.();
      await firstFlush;
      await harness.engine.flush({ ignoreBackoff: true });
      await until(() => controller.getSnapshot().mode === 'live', 'went live after drain');
      await until(
        () =>
          controller.getSnapshot().draft ===
          'Line 1 (phone-1)\nLine 2 (web)\nLine 3\nLine 4 (phone-3)',
        'live session loaded merged server text',
      );

      expect(serverNote.content).toBe('Line 1 (phone-1)\nLine 2 (web)\nLine 3\nLine 4 (phone-3)');
      expect(controller.getSnapshot().conflict).toBeNull();
    } finally {
      releaseFirstPut?.();
    }
  });

  it('writes created notes through stores.notes.writeNoteDocument with pre-dispatch fence protection (#1773)', async () => {
    const storeFixture = await openTestNotesStore('outpost-note-controller-create-', server);
    const { notesStore } = storeFixture;
    try {
      const fixedNow = new Date('2026-12-23T16:00:00Z');
      const controller = make({
        target: { kind: 'new', parentId: 'itm_work' },
        notesStore,
        timers: { ...timers, now: () => fixedNow },
      });

      controller.setContent('Fresh body #created');
      await until(() => controller.getSnapshot().phase === 'ready', 'new note created and ready');
      const id = controller.getSnapshot().serverNoteId!;
      const cached = await notesStore.readNote(id);
      expect(cached).not.toBeNull();
      expect(cached!.content).toBe('Fresh body #created');
      expect(cached!.tags).toEqual(['created']);
      expect(cached!.lastOpenedMs).toBe(fixedNow.getTime());
    } finally {
      await storeFixture.cleanup();
    }
  });

  it('routes recovery drafts through stores.notes with serialized clear-after-write ordering, outcome.ok inspection, and in-memory fallback (#1773)', async () => {
    const storeFixture = await openTestNotesStore('outpost-note-controller-recovery-', server);
    const { notesStore } = storeFixture;
    const baseDoc = {
      id: 'nte_plan',
      title: 'Plan',
      name: 'Plan.md',
      path: 'Notes/Plan.md',
      rel_path: 'Plan.md',
      parent_id: 'itm_root',
      note_folder_id: 'itm_root',
      in_note_folder: true,
      content: 'Base',
      etag: '"v1"',
      modified_at: '2026-12-20T09:00:00Z',
      size_bytes: 4,
    };
    const draft1 = { base: baseDoc, content: 'Draft 1', conflicted: false };
    const draft2 = { base: baseDoc, content: 'Draft 2', conflicted: false };

    try {
      // 1. In-memory fallback when notesStore is null.
      const memRecovery = createNoteRecoveryStorage(null, 'nte_plan');
      expect(await memRecovery.readDraft()).toBeUndefined();
      await memRecovery.writeDraft(draft1);
      expect(await memRecovery.readDraft()).toEqual(draft1);
      await memRecovery.clear();
      expect(await memRecovery.readDraft()).toBeUndefined();

      // 2. Serialized clear-after-write through stores.notes: a slow write followed by clear
      //    commits write first and clear second so the draft stays cleared.
      let releaseFirstWrite!: () => void;
      const firstWriteGate = new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      });
      const events: string[] = [];
      const gatedStore: NotesReadThroughStore = {
        ...notesStore,
        writeRecoveryDraft: async (id, draft, opts) => {
          events.push('write:start');
          await firstWriteGate;
          const res = await notesStore.writeRecoveryDraft(id, draft, opts);
          events.push('write:end');
          return res;
        },
        clearRecoveryDraft: async (id, opts) => {
          events.push('clear:start');
          const res = await notesStore.clearRecoveryDraft(id, opts);
          events.push('clear:end');
          return res;
        },
      };

      const recovery = createNoteRecoveryStorage(gatedStore, 'nte_plan');
      const writePromise = recovery.writeDraft(draft1);
      const clearPromise = recovery.clear();
      releaseFirstWrite();
      await Promise.all([writePromise, clearPromise]);

      expect(events).toEqual(['write:start', 'write:end', 'clear:start', 'clear:end']);
      expect(await recovery.readDraft()).toBeUndefined();
      expect(await notesStore.readRecoveryDraft('nte_plan')).toBeNull();

      // 3. Real disk-full skip through stores.notes: writeDraft rejects so createNoteSession
      //    marks local: 'failed', while stores.notes's own session-scoped in-memory fallback
      //    serves reads (and never shadows newer drafts written through another adapter).
      const dfDir = await mkdtemp(path.join(tmpdir(), 'outpost-note-controller-df-'));
      const { store: dfRawCache } = await openCacheDatabase({
        dbPath: path.join(dfDir, 'cache.db'),
        driver: createNodeSqliteDriver(),
      });
      let simulateDiskFull = true;
      const dfCache: CacheStore = Object.assign(Object.create(dfRawCache), {
        withTransaction: <T>(
          fn: Parameters<CacheStore['withTransaction']>[0],
          opts?: Parameters<CacheStore['withTransaction']>[1],
        ) => {
          if (simulateDiskFull) {
            return Promise.reject(new Error('SQLITE_FULL: database or disk is full')) as Promise<T>;
          }
          return dfRawCache.withTransaction(fn, opts);
        },
      });
      const dfCore = createStoreCoreBundle({
        storage: { cache: dfCache } as never,
        createDiskFullGuard: () => createDiskFullGuard(),
        registerSessionTeardown: () => () => undefined,
      });
      const dfStore = createNotesReadThroughStore({
        core: dfCore,
        apiClient: server.apiClient,
        backgroundApiClient: server.apiClient,
      });
      try {
        const adapterA = createNoteRecoveryStorage(dfStore, 'nte_plan');
        const adapterB = createNoteRecoveryStorage(dfStore, 'nte_plan');

        await expect(adapterA.writeDraft(draft1)).rejects.toThrow('SQLITE_FULL');
        expect(await adapterA.readDraft()).toEqual(draft1);
        expect(await dfStore.readRecoveryDraft('nte_plan')).toEqual(draft1);

        // Disk recovers and another adapter saves a newer draft: adapterA must see draft2, not stale draft1.
        simulateDiskFull = false;
        await adapterB.writeDraft(draft2);
        expect(await adapterA.readDraft()).toEqual(draft2);

        // Clearing while disk is full again rejects too, and clears the real store's fallback.
        simulateDiskFull = true;
        await expect(adapterA.clear()).rejects.toThrow('SQLITE_FULL');
        expect(await adapterA.readDraft()).toBeUndefined();
        expect(await dfStore.readRecoveryDraft('nte_plan')).toBeNull();
      } finally {
        await dfCore.queue.teardown();
        await dfRawCache.close();
        await rm(dfDir, { recursive: true, force: true });
      }
    } finally {
      await storeFixture.cleanup();
    }
  });

  it('prevents a slow live getNote write-through from overwriting a newer committed save or resurrecting a deleted note (#1773)', async () => {
    const storeFixture = await openTestNotesStore('outpost-note-controller-fences-', server);
    const { notesStore, core } = storeFixture;
    let releaseGet1: (() => void) | undefined;
    let releaseGet2: (() => void) | undefined;
    try {
      // Case 1: Concurrent delete while getNote is in flight — pre-dispatch fenceToken drops the stale GET write-through.
      server.seed({
        id: 'nte_del_race',
        title: 'Delete Race',
        content: 'Stale GET body',
        parentId: 'itm_root',
      });
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_del_race',
          title: 'Delete Race',
          name: 'Delete Race.md',
          path: 'Notes/Delete Race.md',
          relPath: 'Delete Race.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Cached v1',
          etag: '"nte_del_race-v1"',
          modifiedAt: '2026-12-20T09:00:00Z',
        },
      ]);

      const getGate1 = new Promise<void>((resolve) => {
        releaseGet1 = resolve;
      });
      let get1Started = false;
      let resolveWrite1Called!: () => void;
      const write1Called = new Promise<void>((resolve) => {
        resolveWrite1Called = resolve;
      });
      const spiedStore1: NotesReadThroughStore = {
        ...notesStore,
        writeNoteDocument: async (doc, opts) => {
          const result = await notesStore.writeNoteDocument(doc, opts);
          if (doc.id === 'nte_del_race') resolveWrite1Called();
          return result;
        },
      };

      const controller1 = make({
        target: { kind: 'note', noteId: 'nte_del_race', title: 'Delete Race' },
        notesStore: spiedStore1,
        createTransport: () =>
          ({
            getNote: async (id: string, signal?: AbortSignal) => {
              get1Started = true;
              await getGate1;
              const res = await server.apiClient.GET('/api/v1/notes/{id}', {
                signal,
                params: { path: { id } },
              });
              return res.data!;
            },
            saveNote: async () => {
              throw new Error('unused');
            },
            renameNote: async () => {
              throw new Error('unused');
            },
            createNote: async () => {
              throw new Error('unused');
            },
          }) as never,
      });
      await until(() => controller1.getSnapshot().phase === 'ready', 'instant open (delete case)');
      await until(() => get1Started, 'getNote 1 in flight');

      await notesStore.evictNotes(['nte_del_race'], { fence: true });
      expect(await notesStore.readNote('nte_del_race')).toBeNull();

      releaseGet1?.();
      await write1Called;
      await core.queue.drain();
      expect(await notesStore.readNote('nte_del_race')).toBeNull();

      // Case 2: Newer committed save while getNote is in flight — pre-dispatch write-order token drops the stale GET write-through.
      server.seed({
        id: 'nte_save_race',
        title: 'Save Race',
        content: 'Stale GET body',
        parentId: 'itm_root',
      });
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_save_race',
          title: 'Save Race',
          name: 'Save Race.md',
          path: 'Notes/Save Race.md',
          relPath: 'Save Race.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Cached v1',
          etag: '"nte_save_race-v1"',
          modifiedAt: '2026-12-20T09:00:00Z',
        },
      ]);

      const getGate2 = new Promise<void>((resolve) => {
        releaseGet2 = resolve;
      });
      let get2Started = false;
      let resolveWrite2Called!: () => void;
      const write2Called = new Promise<void>((resolve) => {
        resolveWrite2Called = resolve;
      });
      const spiedStore2: NotesReadThroughStore = {
        ...notesStore,
        writeNoteDocument: async (doc, opts) => {
          const result = await notesStore.writeNoteDocument(doc, opts);
          if (doc.id === 'nte_save_race') resolveWrite2Called();
          return result;
        },
      };

      const controller2 = make({
        target: { kind: 'note', noteId: 'nte_save_race', title: 'Save Race' },
        notesStore: spiedStore2,
        createTransport: () =>
          ({
            getNote: async (id: string, signal?: AbortSignal) => {
              get2Started = true;
              await getGate2;
              const res = await server.apiClient.GET('/api/v1/notes/{id}', {
                signal,
                params: { path: { id } },
              });
              return res.data!;
            },
            saveNote: async () => {
              throw new Error('unused');
            },
            renameNote: async () => {
              throw new Error('unused');
            },
            createNote: async () => {
              throw new Error('unused');
            },
          }) as never,
      });
      await until(() => controller2.getSnapshot().phase === 'ready', 'instant open (save case)');
      await until(() => get2Started, 'getNote 2 in flight');

      await notesStore.writeNoteDocument(
        {
          id: 'nte_save_race',
          title: 'Save Race',
          name: 'Save Race.md',
          path: 'Notes/Save Race.md',
          rel_path: 'Save Race.md',
          parent_id: 'itm_root',
          note_folder_id: 'itm_root',
          in_note_folder: true,
          content: 'Newer committed save body',
          etag: '"nte_save_race-v2"',
          modified_at: '2026-12-20T10:00:00Z',
          size_bytes: 25,
        },
        { confirmedMutation: true },
      );

      releaseGet2?.();
      await write2Called;
      await core.queue.drain();
      const preserved = await notesStore.readNote('nte_save_race');
      expect(preserved?.content).toBe('Newer committed save body');
      expect(preserved?.etag).toBe('"nte_save_race-v2"');
    } finally {
      releaseGet1?.();
      releaseGet2?.();
      await storeFixture.cleanup();
    }
  });

  it('routes default live getNote through stores.notes.fetchNote and evicts + fences on confirmed HTTP 404 for both default and custom transports', async () => {
    const storeFixture = await openTestNotesStore('outpost-note-editor-404-', server);
    const { core, notesStore } = storeFixture;
    try {
      // Seed two cached Notes (and matching recent_opened_items) that are missing (404) on the server.
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_404_default',
          title: 'Deleted Default',
          name: 'Deleted Default.md',
          path: 'Notes/Deleted Default.md',
          relPath: 'Deleted Default.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Cached before remote delete (default transport)',
          etag: '"nte_404_default-v1"',
          modifiedAt: '2026-12-20T09:00:00Z',
        },
        {
          noteId: 'nte_404_custom',
          title: 'Deleted Custom',
          name: 'Deleted Custom.md',
          path: 'Notes/Deleted Custom.md',
          relPath: 'Deleted Custom.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Cached before remote delete (custom transport)',
          etag: '"nte_404_custom-v1"',
          modifiedAt: '2026-12-20T09:00:00Z',
        },
      ]);
      await core.queue.runTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, subtitle, route, metadata_json, opened_at)
           VALUES ('notes:nte_404_default', 'notes', 'nte_404_default', 'Deleted Default', 'Notes/Deleted Default.md', '/notes/nte_404_default', NULL, '2026-12-20T09:00:00Z'),
                  ('notes:nte_404_custom', 'notes', 'nte_404_custom', 'Deleted Custom', 'Notes/Deleted Custom.md', '/notes/nte_404_custom', NULL, '2026-12-20T09:00:00Z')`,
        );
      });

      const pre404Token = core.fences.captureFetchToken();

      // 1. Default API transport routes getNote through stores.notes.fetchNote.
      const fetchNoteSpy = jest.fn((...args: Parameters<NotesReadThroughStore['fetchNote']>) =>
        notesStore.fetchNote(...args),
      );
      const spiedStore: NotesReadThroughStore = {
        ...notesStore,
        fetchNote: fetchNoteSpy,
      };
      const defaultController = make({
        target: { kind: 'note', noteId: 'nte_404_default', title: 'Deleted Default' },
        notesStore: spiedStore,
      });

      await until(
        () => defaultController.getSnapshot().phase === 'missing',
        'default transport transitions to missing on 404',
      );
      await core.queue.drain();

      expect(fetchNoteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          noteId: 'nte_404_default',
          backgroundCacheWrite: true,
        }),
      );
      expect(await notesStore.readNote('nte_404_default')).toBeNull();
      expect(core.fences.isIdFenced('notes', 'nte_404_default', pre404Token)).toBe(true);
      const defaultRecent = await core.cache.withDatabase((db) =>
        db.getFirst<{ readonly cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM recent_opened_items WHERE pillar = 'notes' AND item_id = 'nte_404_default'",
        ),
      );
      expect(defaultRecent?.cnt).toBe(0);

      // 2. Custom injected transport returning HTTP 404 also evicts notes_offline_text + recent_opened_items and fences 'notes'.
      const customController = make({
        target: { kind: 'note', noteId: 'nte_404_custom', title: 'Deleted Custom' },
        notesStore,
        createTransport: () =>
          ({
            getNote: async () => {
              const err = new Error('Not found') as Error & { status: number; code: string };
              err.status = 404;
              err.code = 'not_found';
              throw err;
            },
            saveNote: async () => {
              throw new Error('unused');
            },
            renameNote: async () => {
              throw new Error('unused');
            },
            createNote: async () => {
              throw new Error('unused');
            },
          }) as never,
      });

      await until(
        () => customController.getSnapshot().phase === 'missing',
        'custom transport transitions to missing on 404',
      );
      await core.queue.drain();

      expect(await notesStore.readNote('nte_404_custom')).toBeNull();
      expect(core.fences.isIdFenced('notes', 'nte_404_custom', pre404Token)).toBe(true);
      const customRecent = await core.cache.withDatabase((db) =>
        db.getFirst<{ readonly cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM recent_opened_items WHERE pillar = 'notes' AND item_id = 'nte_404_custom'",
        ),
      );
      expect(customRecent?.cnt).toBe(0);
    } finally {
      await storeFixture.cleanup();
    }
  });
});
