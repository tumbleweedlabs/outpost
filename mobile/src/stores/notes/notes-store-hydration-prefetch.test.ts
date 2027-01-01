/** @jest-environment node */
import { createOutpostClient, type components } from '@outpost/api-client';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '../../auth/capabilities';
import {
  ALL_NOTES_SCOPE,
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  type ListedNote,
  type NoteFolderList,
  type ScratchpadDocument,
} from '../../notes';
import { createDiskFullGuard } from '../../storage/disk-full';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import { lookupKnownNonNoteDriveIdsFromStore } from '../drive/drive-reads';
import { upsertDriveBulkItemsTx, upsertDriveSearchItemsTx } from '../drive/drive-sqlite';
import {
  createNotesReadThroughStore,
  extractNoteIdsToRefreshFromSyncChanges,
  type NotesBackgroundPrefetchStepEvent,
  type NotesReadThroughStore,
} from './index';

type NoteBatchItem = components['schemas']['NoteBatchItem'];
type NoteDocument = components['schemas']['NoteDocument'];

interface MockServerNote {
  readonly id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly parent_id: string;
  readonly note_folder_id: string;
  readonly in_note_folder: boolean;
  readonly pinned: boolean;
  readonly tags: string[];
  readonly headings: { readonly level: number; readonly line: number; readonly text: string }[];
  readonly content: string;
  readonly etag: string;
  readonly modified_at: string;
}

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

function createAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function makeMockNote(
  id: string,
  title: string,
  content: string,
  modifiedAt: string,
  extra: Partial<MockServerNote> = {},
): MockServerNote {
  return {
    id,
    title,
    name: `${title}.md`,
    path: `Notes/${title}.md`,
    rel_path: `${title}.md`,
    parent_id: 'fld_notes',
    note_folder_id: 'fld_notes',
    in_note_folder: true,
    pinned: false,
    tags: [],
    headings: [],
    content,
    etag: `"etag-${id}-1"`,
    modified_at: modifiedAt,
    ...extra,
  };
}

function toListedNote(note: MockServerNote): ListedNote {
  return {
    id: note.id,
    title: note.title,
    name: note.name,
    path: note.path,
    rel_path: note.rel_path,
    parent_id: note.parent_id,
    note_folder_id: note.note_folder_id,
    pinned: note.pinned,
    size_bytes: Buffer.byteLength(note.content, 'utf8'),
    modified_at: note.modified_at,
  };
}

function toBatchItem(note: MockServerNote): NoteBatchItem {
  return {
    id: note.id,
    title: note.title,
    name: note.name,
    path: note.path,
    rel_path: note.rel_path,
    parent_id: note.parent_id,
    note_folder_id: note.note_folder_id,
    in_note_folder: note.in_note_folder,
    pinned: note.pinned,
    tags: note.tags,
    headings: note.headings,
    content: note.content,
    etag: note.etag,
    modified_at: note.modified_at,
    size_bytes: Buffer.byteLength(note.content, 'utf8'),
  };
}

function toNoteDocument(note: MockServerNote): NoteDocument {
  return {
    id: note.id,
    title: note.title,
    name: note.name,
    path: note.path,
    rel_path: note.rel_path,
    parent_id: note.parent_id,
    note_folder_id: note.note_folder_id,
    in_note_folder: note.in_note_folder,
    content: note.content,
    etag: note.etag,
    modified_at: note.modified_at,
    size_bytes: Buffer.byteLength(note.content, 'utf8'),
  };
}

interface ParsedRequest {
  readonly url: URL;
  readonly method: string;
  readonly signal: AbortSignal | null | undefined;
  readonly readJsonBody: () => Promise<unknown>;
}

function parseFetchArgs(input: RequestInfo | URL, init?: RequestInit): ParsedRequest {
  const req = input instanceof Request ? input : null;
  const rawUrl = req ? req.url : typeof input === 'string' ? input : input.toString();
  const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
  const signal = init?.signal ?? req?.signal;
  return {
    url: new URL(rawUrl),
    method,
    signal,
    readJsonBody: async () => {
      const raw = req ? await req.text() : String(init?.body ?? '{}');
      return JSON.parse(raw || '{}');
    },
  };
}

interface NotesStoreHarness {
  readonly env: StoreCoreTestContext;
  readonly store: NotesReadThroughStore;
  readonly backgroundErrors: unknown[];
  setCapabilities(caps: CapabilitySource): void;
  setHandler(fn: (req: ParsedRequest, client: 'fg' | 'bg') => Promise<Response> | Response): void;
}

async function createNotesStoreHarness(options?: {
  readonly capabilities?: CapabilitySource;
  readonly maxBytes?: number;
  readonly batchSize?: number;
  readonly fallbackConcurrency?: number;
  readonly useTwoTableDriveLookup?: boolean;
  readonly lookupKnownNonNoteDriveIds?: (ids: readonly string[]) => Promise<ReadonlySet<string>>;
}): Promise<NotesStoreHarness> {
  const backgroundErrors: unknown[] = [];
  let capabilities: CapabilitySource = options?.capabilities ?? [
    MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT,
  ];
  let handler: (req: ParsedRequest, client: 'fg' | 'bg') => Promise<Response> | Response = (
    req,
  ) => {
    throw new Error(`Unhandled HTTP ${req.method} ${req.url.toString()}`);
  };

  const makeFetch = (client: 'fg' | 'bg'): typeof fetch => {
    return async (input, init) => {
      const parsed = parseFetchArgs(input, init);
      if (parsed.signal?.aborted) {
        throw createAbortError();
      }
      return handler(parsed, client);
    };
  };

  const env = await createStoreCoreTestContext({
    fetchImpl: makeFetch('fg'),
    capabilities,
  });

  const fgClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'tok' },
    fetch: makeFetch('fg'),
  });
  const bgClient = createOutpostClient({
    baseUrl: env.scope.instanceUrl,
    auth: { mode: 'bearer', getAccessToken: () => 'tok' },
    fetch: makeFetch('bg'),
  });

  const lookupKnownNonNoteDriveIds =
    options?.lookupKnownNonNoteDriveIds ??
    (options?.useTwoTableDriveLookup
      ? (ids: readonly string[]) => lookupKnownNonNoteDriveIdsFromStore({ cache: env.cache }, ids)
      : undefined);

  const store = createNotesReadThroughStore({
    core: env.core,
    apiClient: fgClient,
    backgroundApiClient: bgClient,
    getCapabilities: () => capabilities,
    registerSessionTeardown: env.ctx.registerSessionTeardown,
    ...(lookupKnownNonNoteDriveIds ? { lookupKnownNonNoteDriveIds } : {}),
    ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options?.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    ...(options?.fallbackConcurrency !== undefined
      ? { fallbackConcurrency: options.fallbackConcurrency }
      : {}),
    onBackgroundError: (err) => {
      backgroundErrors.push(err);
    },
  });

  return {
    env,
    store,
    backgroundErrors,
    setCapabilities: (caps) => {
      capabilities = caps;
    },
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('NotesReadThroughStore — hydrateAll & 500 MiB LRU cap (#1764)', () => {
  let harness: NotesStoreHarness;

  afterEach(async () => {
    if (harness) {
      await harness.env.cleanup();
    }
  });

  it('hydrates in retention-priority order (last_opened_ms DESC, modified_ms DESC, note_id ASC), re-queues truncated_ids, and enforces maxBytes LRU without fencing evicted notes', async () => {
    expect(DEFAULT_OFFLINE_NOTES_MAX_BYTES).toBe(500 * 1024 * 1024);

    const notes = new Map<string, MockServerNote>([
      ['nt_b', makeMockNote('nt_b', 'Note B', 'B'.repeat(100), '2026-12-10T10:00:00Z')],
      ['nt_a', makeMockNote('nt_a', 'Note A', 'A'.repeat(100), '2026-12-10T10:00:00Z')],
      ['nt_newest', makeMockNote('nt_newest', 'Newest', 'C'.repeat(100), '2026-12-20T10:00:00Z')],
      ['nt_opened', makeMockNote('nt_opened', 'Opened', 'D'.repeat(100), '2026-11-01T10:00:00Z')],
    ]);

    const batchCalls: string[][] = [];
    const listUrls: string[] = [];

    harness = await createNotesStoreHarness({ maxBytes: 250 });
    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        listUrls.push(req.url.search);
        return jsonResponse({
          items: [...notes.values()].map(toListedNote),
          has_more: false,
          next_cursor: null,
        });
      }
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        const body = (await req.readJsonBody()) as { item_ids?: string[] };
        const requested = body.item_ids ?? [];
        batchCalls.push([...requested]);
        const firstId = requested[0]!;
        const first = notes.get(firstId);
        return jsonResponse({
          items: first ? [toBatchItem(first)] : [],
          missing_ids: first ? [] : [firstId],
          truncated_ids: requested.slice(1),
        });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    await harness.store.upsertOfflineNotes([
      {
        noteId: 'nt_opened',
        title: 'Opened',
        name: 'Opened.md',
        path: 'Notes/Opened.md',
        content: 'old-body',
        etag: '"old"',
        modifiedAt: '2026-10-01T00:00:00Z',
        lastOpenedMs: 9_000,
      },
    ]);

    const res = await harness.store.hydrateAll();
    expect(res.mode).toBe('batch');
    expect(listUrls).toEqual(['?sort=modified&limit=200']);
    // Retention-priority order: nt_opened (last_opened_ms=9000), nt_newest (Dec 20), nt_a (Dec 10, id asc);
    // nt_b skipped because projectedBytes (300) > maxBytes (250).
    expect(batchCalls).toEqual([
      ['nt_opened', 'nt_newest', 'nt_a'],
      ['nt_newest', 'nt_a'],
      ['nt_a'],
    ]);

    const summaries = await harness.store.readOfflineSummaries();
    expect(summaries.map((s) => s.noteId).sort()).toEqual(['nt_newest', 'nt_opened']);
    expect(res.evictedIds).toContain('nt_a');

    // Tightening cap further evicts never-opened (`nt_newest`) first, preserving opened (`nt_opened`).
    const tightRes = await harness.store.hydrateAll({ maxBytes: 120 });
    expect(tightRes.evictedIds).toEqual(['nt_newest']);
    expect((await harness.store.readOfflineSummaries()).map((s) => s.noteId)).toEqual([
      'nt_opened',
    ]);

    // LRU-evicted rows must NEVER be tombstone-fenced so they can re-hydrate later.
    const postEvictToken = harness.store.captureFenceToken();
    expect(harness.env.core.fences.isIdFenced('notes', 'nt_a', postEvictToken)).toBe(false);
    expect(harness.env.core.fences.isIdFenced('notes', 'nt_newest', postEvictToken)).toBe(false);

    // Re-hydrating with a larger budget restores all four notes cleanly.
    const restored = await harness.store.hydrateAll({ maxBytes: 1_000 });
    expect(restored.noteCount).toBe(4);
  });

  it('guards against cursor cycles and missing next_cursor during paged GET /api/v1/notes?sort=modified&limit=200 without pruning unseen cached notes', async () => {
    const note1 = makeMockNote('nt_1', 'Page 1', 'body 1', '2026-12-20T10:00:00Z');
    const note2 = makeMockNote('nt_2', 'Page 2', 'body 2', '2026-12-19T10:00:00Z');
    const notes = new Map([
      ['nt_1', note1],
      ['nt_2', note2],
    ]);
    const listCursors: (string | null)[] = [];

    harness = await createNotesStoreHarness({ maxBytes: 10_000 });
    // Seed an unseen cached Note that must NOT be pruned when pagination terminates early.
    await harness.store.upsertOfflineNotes([
      {
        noteId: 'nt_unseen_valid',
        title: 'Unseen Valid',
        name: 'Unseen Valid.md',
        path: 'Notes/Unseen Valid.md',
        content: 'must survive incomplete listing',
        etag: '"eu"',
        modifiedAt: '2026-12-01T00:00:00Z',
      },
    ]);

    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        const cur = req.url.searchParams.get('cursor');
        listCursors.push(cur);
        if (!cur) {
          return jsonResponse({
            items: [toListedNote(note1)],
            has_more: true,
            next_cursor: 'cur_loop',
          });
        }
        // Server erroneously echoes the same cursor back -> cycle guard must stop without pruning!
        return jsonResponse({
          items: [toListedNote(note2)],
          has_more: true,
          next_cursor: 'cur_loop',
        });
      }
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        const body = (await req.readJsonBody()) as { item_ids?: string[] };
        const items = (body.item_ids ?? [])
          .map((id) => notes.get(id))
          .filter((n): n is MockServerNote => Boolean(n))
          .map(toBatchItem);
        return jsonResponse({ items, missing_ids: [], truncated_ids: [] });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const res = await harness.store.hydrateAll();
    expect(listCursors).toEqual([null, 'cur_loop']);
    expect([...res.hydratedIds].sort()).toEqual(['nt_1', 'nt_2']);
    expect(await harness.store.readNote('nt_unseen_valid')).toMatchObject({
      content: 'must survive incomplete listing',
    });

    // Also verify `has_more: true` with `next_cursor: null` does NOT prune unseen rows.
    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        return jsonResponse({
          items: [toListedNote(note1)],
          has_more: true,
          next_cursor: null,
        });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });
    await harness.store.hydrateAll();
    expect(await harness.store.readNote('nt_unseen_valid')).toMatchObject({
      content: 'must survive incomplete listing',
    });
  });

  it('prunes stale rows absent from complete listing while preserving rows with a committed write epoch newer than the pre-listing token', async () => {
    const serverNote = makeMockNote('nt_keep', 'Keep', 'server keep', '2026-12-20T10:00:00Z');
    const listingEntered = createDeferred();
    const releaseListing = createDeferred();

    harness = await createNotesStoreHarness({ maxBytes: 10_000 });
    // Seed an old stale row that no longer exists on the server.
    await harness.store.upsertOfflineNotes([
      {
        noteId: 'nt_stale_old',
        title: 'Stale Old',
        name: 'Stale Old.md',
        path: 'Notes/Stale Old.md',
        content: 'old stale body',
        etag: '"old"',
        modifiedAt: '2026-11-01T00:00:00Z',
      },
    ]);

    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        listingEntered.resolve();
        await releaseListing.promise;
        return jsonResponse({
          items: [toListedNote(serverNote)],
          has_more: false,
          next_cursor: null,
        });
      }
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        return jsonResponse({
          items: [toBatchItem(serverNote)],
          missing_ids: [],
          truncated_ids: [],
        });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const hydratePromise = harness.store.hydrateAll();
    await listingEntered.promise;

    // While listing is in flight (AFTER pre-listing token was captured), a live
    // create writes `nt_live_created` locally. It is absent from the stale listing
    // response, so prune MUST skip it because its committed write epoch is newer!
    await harness.store.writeNoteDocument(
      toNoteDocument(
        makeMockNote(
          'nt_live_created',
          'Live Created',
          'brand new live body',
          '2026-12-21T00:00:00Z',
        ),
      ),
      { confirmedMutation: true },
    );

    releaseListing.resolve();
    await hydratePromise;

    expect(await harness.store.readNote('nt_stale_old')).toBeNull();
    expect(await harness.store.readNote('nt_live_created')).toMatchObject({
      content: 'brand new live body',
    });
    expect(await harness.store.readNote('nt_keep')).toMatchObject({
      content: 'server keep',
    });
  });

  it('skips unchanged bodies strictly when modified_at and size_bytes match, runs pre-listing-guarded pin-only UPDATE, and self-heals discarded offline edits via size mismatch', async () => {
    const serverSameBodyPinChanged = makeMockNote(
      'nt_pin_only',
      'Pin Only',
      'unchanged body text',
      '2026-12-20T10:00:00Z',
      { pinned: true },
    );
    const serverPinRaced = makeMockNote(
      'nt_pin_raced',
      'Pin Raced',
      'raced body text',
      '2026-12-20T10:00:00Z',
      { pinned: false },
    );
    const serverDiscardedOfflineEdit = makeMockNote(
      'nt_discarded_edit',
      'Discarded Edit',
      'authoritative server body',
      '2026-12-20T10:00:00Z',
      { pinned: false },
    );

    const batchCalls: string[][] = [];
    const listingEntered = createDeferred();
    const releaseListing = createDeferred();

    harness = await createNotesStoreHarness({ maxBytes: 10_000 });
    await harness.store.upsertOfflineNotes([
      {
        noteId: 'nt_pin_only',
        title: 'Pin Only',
        name: 'Pin Only.md',
        path: 'Notes/Pin Only.md',
        content: 'unchanged body text',
        etag: '"e1"',
        modifiedAt: '2026-12-20T10:00:00Z',
        pinned: false, // differs from server pinned: true
      },
      {
        noteId: 'nt_pin_raced',
        title: 'Pin Raced',
        name: 'Pin Raced.md',
        path: 'Notes/Pin Raced.md',
        content: 'raced body text',
        etag: '"e2"',
        modifiedAt: '2026-12-20T10:00:00Z',
        pinned: false,
      },
      {
        noteId: 'nt_discarded_edit',
        title: 'Discarded Edit',
        name: 'Discarded Edit.md',
        path: 'Notes/Discarded Edit.md',
        // Same modified_at as server, but different byte length from a discarded offline edit!
        content: 'discarded local offline edit with extra bytes!!!',
        etag: '"e3"',
        modifiedAt: '2026-12-20T10:00:00Z',
        pinned: false,
      },
    ]);

    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        listingEntered.resolve();
        await releaseListing.promise;
        return jsonResponse({
          items: [
            toListedNote(serverSameBodyPinChanged),
            toListedNote(serverPinRaced),
            toListedNote(serverDiscardedOfflineEdit),
          ],
          has_more: false,
          next_cursor: null,
        });
      }
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        const body = (await req.readJsonBody()) as { item_ids?: string[] };
        batchCalls.push([...(body.item_ids ?? [])]);
        return jsonResponse({
          items: [toBatchItem(serverDiscardedOfflineEdit)],
          missing_ids: [],
          truncated_ids: [],
        });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const hydratePromise = harness.store.hydrateAll();
    await listingEntered.promise;

    // Concurrent pin toggle after pre-listing token MUST win over stale listing's `pinned: false`!
    await harness.store.setNotesPinned('nt_pin_raced', true);

    releaseListing.resolve();
    const res = await hydratePromise;

    // Only `nt_discarded_edit` (size mismatch) should have been fetched; `nt_pin_only` & `nt_pin_raced` skipped body download!
    expect(batchCalls).toEqual([['nt_discarded_edit']]);
    expect(res.hydratedIds).toEqual(['nt_discarded_edit']);

    expect((await harness.store.readNote('nt_pin_only'))?.pinned).toBe(true);
    expect((await harness.store.readNote('nt_pin_raced'))?.pinned).toBe(true);
    expect((await harness.store.readNote('nt_discarded_edit'))?.content).toBe(
      'authoritative server body',
    );
  });

  it('evicts batch missing_ids without fencing and skips missing_ids that have a newer committed write', async () => {
    const batchEntered = createDeferred();
    const releaseBatch = createDeferred();

    harness = await createNotesStoreHarness({ maxBytes: 10_000 });
    await harness.store.upsertOfflineNotes([
      {
        noteId: 'nt_missing_old',
        title: 'Missing Old',
        name: 'Missing Old.md',
        path: 'Notes/Missing Old.md',
        content: 'will be evicted without fence',
        etag: '"e1"',
        modifiedAt: '2026-12-01T00:00:00Z',
      },
      {
        noteId: 'nt_missing_raced',
        title: 'Missing Raced',
        name: 'Missing Raced.md',
        path: 'Notes/Missing Raced.md',
        content: 'old version',
        etag: '"e2"',
        modifiedAt: '2026-12-01T00:00:00Z',
      },
    ]);

    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        batchEntered.resolve();
        await releaseBatch.promise;
        return jsonResponse({
          items: [],
          missing_ids: ['nt_missing_old', 'nt_missing_raced'],
          truncated_ids: [],
        });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const preToken = harness.store.captureFenceToken();
    const refreshPromise = harness.store.refreshNoteIds(['nt_missing_old', 'nt_missing_raced']);
    await batchEntered.promise;

    // A newer live save commits for `nt_missing_raced` while the batch is in flight.
    await harness.store.writeNoteDocument(
      toNoteDocument(
        makeMockNote(
          'nt_missing_raced',
          'Missing Raced',
          'fresh live save',
          '2026-12-22T00:00:00Z',
        ),
      ),
      { confirmedMutation: true },
    );

    releaseBatch.resolve();
    const res = await refreshPromise;

    expect(res.missingIds).toEqual(['nt_missing_old']);
    expect(await harness.store.readNote('nt_missing_old')).toBeNull();
    // Batch missing_ids must NOT tombstone-fence `nt_missing_old`.
    expect(harness.env.core.fences.isIdFenced('notes', 'nt_missing_old', preToken)).toBe(false);
    // Newer committed write for `nt_missing_raced` survived batch missing_ids.
    expect((await harness.store.readNote('nt_missing_raced'))?.content).toBe('fresh live save');
  });

  it('falls back to bounded single-note GETs on absent notes_batch_content or 404/405/501, derives Markdown tags, fences confirmed 404s only, and evicts 413/422 without fencing', async () => {
    const notes = new Map<string, MockServerNote>([
      [
        'nt_ok',
        makeMockNote(
          'nt_ok',
          'Tagged Note',
          '---\ntags:\n  - Sailing\n---\n\nHarbor log #harbor/log #sailing',
          '2026-12-20T10:00:00Z',
          { pinned: true },
        ),
      ],
    ]);

    const batchCalls: string[][] = [];
    const singleCalls: string[] = [];

    // Empty capabilities -> probes /notes/batch once, gets 501, latches single_fallback!
    harness = await createNotesStoreHarness({
      capabilities: [],
      maxBytes: 10_000,
      fallbackConcurrency: 2,
    });

    // Seed rows + recent_opened_items for 404, 413, and 422 notes.
    await harness.store.upsertOfflineNotes([
      {
        noteId: 'nt_404',
        title: 'Deleted',
        name: 'Deleted.md',
        path: 'Notes/Deleted.md',
        content: 'gone',
        etag: '"e404"',
        modifiedAt: '2026-12-01T00:00:00Z',
      },
      {
        noteId: 'nt_413',
        title: 'Too Large',
        name: 'Too Large.md',
        path: 'Notes/Too Large.md',
        content: 'too large',
        etag: '"e413"',
        modifiedAt: '2026-12-01T00:00:00Z',
      },
      {
        noteId: 'nt_422',
        title: 'Non UTF8',
        name: 'Non UTF8.md',
        path: 'Notes/Non UTF8.md',
        content: 'bad encoding',
        etag: '"e422"',
        modifiedAt: '2026-12-01T00:00:00Z',
      },
    ]);
    await harness.env.cache.withTransaction(async (tx) => {
      for (const id of ['nt_404', 'nt_413', 'nt_422']) {
        await tx.run(
          `INSERT OR REPLACE INTO recent_opened_items (item_key, pillar, item_id, title, subtitle, route, metadata_json, opened_at)
           VALUES (?, 'notes', ?, ?, '', ?, NULL, '2026-12-10T00:00:00Z')`,
          [`notes:${id}`, id, id, `/notes/${id}`],
        );
      }
    });

    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        const body = (await req.readJsonBody()) as { item_ids?: string[] };
        batchCalls.push([...(body.item_ids ?? [])]);
        return jsonResponse({ status: 501, title: 'Not Implemented' }, { status: 501 });
      }
      if (req.url.pathname.startsWith('/api/v1/notes/') && req.method === 'GET') {
        const id = decodeURIComponent(req.url.pathname.slice('/api/v1/notes/'.length));
        singleCalls.push(id);
        if (id === 'nt_404') {
          return jsonResponse({ status: 404, title: 'Not Found' }, { status: 404 });
        }
        if (id === 'nt_413') {
          return jsonResponse({ status: 413, title: 'Payload Too Large' }, { status: 413 });
        }
        if (id === 'nt_422') {
          return jsonResponse({ status: 422, title: 'Unprocessable Entity' }, { status: 422 });
        }
        const found = notes.get(id);
        return found
          ? jsonResponse(toNoteDocument(found))
          : jsonResponse({ status: 404, title: 'Not Found' }, { status: 404 });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const staleTokenBeforeFallback = harness.store.captureFenceToken();
    const res = await harness.store.refreshNoteIds(['nt_ok', 'nt_404', 'nt_413', 'nt_422']);
    expect(res.mode).toBe('single_fallback');
    expect(batchCalls).toHaveLength(1);
    expect(singleCalls).toEqual(['nt_ok', 'nt_404', 'nt_413', 'nt_422']);

    // Tags were derived via extractNoteTagsFromMarkdown.
    const storedOk = await harness.store.readNote('nt_ok');
    expect(storedOk?.tags).toEqual(['sailing', 'harbor/log']);

    // All three error notes were evicted from notes_offline_text.
    expect(await harness.store.readNote('nt_404')).toBeNull();
    expect(await harness.store.readNote('nt_413')).toBeNull();
    expect(await harness.store.readNote('nt_422')).toBeNull();

    // Confirmed 404 MUST clear recent_opened_items AND fence `'notes'`.
    // 413 and 422 MUST NOT fence `'notes'` (and keep recents untouched).
    expect(harness.env.core.fences.isIdFenced('notes', 'nt_404', staleTokenBeforeFallback)).toBe(
      true,
    );
    expect(harness.env.core.fences.isIdFenced('notes', 'nt_413', staleTokenBeforeFallback)).toBe(
      false,
    );
    expect(harness.env.core.fences.isIdFenced('notes', 'nt_422', staleTokenBeforeFallback)).toBe(
      false,
    );

    const remainingRecents = await harness.env.cache.withDatabase((db) =>
      db.getAll<{ readonly item_id: string }>(
        "SELECT item_id FROM recent_opened_items WHERE pillar = 'notes' ORDER BY item_id ASC",
      ),
    );
    expect(remainingRecents.map((r) => r.item_id)).toEqual(['nt_413', 'nt_422']);

    // Subsequent refresh skips /notes/batch directly because fallback is latched.
    await harness.store.refreshNoteIds(['nt_ok']);
    expect(batchCalls).toHaveLength(1);
  });

  it('skips POST /api/v1/notes/batch directly when non-empty capabilities omit notes_batch_content', async () => {
    const note = makeMockNote('nt_direct', 'Direct', 'Body #direct', '2026-12-20T10:00:00Z', {
      pinned: true,
    });
    const batchCalls: string[][] = [];
    const singleCalls: string[] = [];

    harness = await createNotesStoreHarness({
      capabilities: [MOBILE_CAPABILITIES.MOBILE_PAIRING],
      maxBytes: 10_000,
    });
    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        return jsonResponse({
          items: [toListedNote(note)],
          has_more: false,
          next_cursor: null,
        });
      }
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        const body = (await req.readJsonBody()) as { item_ids?: string[] };
        batchCalls.push([...(body.item_ids ?? [])]);
        return jsonResponse({ items: [], missing_ids: [], truncated_ids: [] });
      }
      if (req.url.pathname === '/api/v1/notes/nt_direct' && req.method === 'GET') {
        singleCalls.push('nt_direct');
        return jsonResponse(toNoteDocument(note));
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const res = await harness.store.hydrateAll();
    expect(res.mode).toBe('single_fallback');
    expect(batchCalls).toEqual([]);
    expect(singleCalls).toEqual(['nt_direct']);
    expect(await harness.store.readNote('nt_direct')).toMatchObject({
      pinned: true,
      tags: ['direct'],
      content: 'Body #direct',
    });
  });

  it('preserves a pin committed between listing and a later single-note fallback wave', async () => {
    const noteA = makeMockNote('nt_a', 'A', 'body A v2', '2026-12-20T12:00:00Z', {
      pinned: false,
    });
    const noteB = makeMockNote('nt_b', 'B', 'body B v2', '2026-12-19T12:00:00Z', {
      pinned: false,
    });
    const waveAEntered = createDeferred();
    const releaseWaveA = createDeferred();

    harness = await createNotesStoreHarness({
      capabilities: [MOBILE_CAPABILITIES.MOBILE_PAIRING],
      fallbackConcurrency: 1,
      maxBytes: 10_000,
    });
    // Seed existing nt_b with stale content so hydrateAll downloads it in wave 2.
    await harness.store.upsertOfflineNotes([
      {
        noteId: 'nt_b',
        title: 'B',
        name: 'B.md',
        path: 'Notes/B.md',
        content: 'body B v1',
        etag: '"eb1"',
        modifiedAt: '2026-12-18T12:00:00Z',
        pinned: false,
      },
    ]);

    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        return jsonResponse({
          items: [toListedNote(noteA), toListedNote(noteB)],
          has_more: false,
          next_cursor: null,
        });
      }
      if (req.url.pathname === '/api/v1/notes/nt_a' && req.method === 'GET') {
        waveAEntered.resolve();
        await releaseWaveA.promise;
        return jsonResponse(toNoteDocument(noteA));
      }
      if (req.url.pathname === '/api/v1/notes/nt_b' && req.method === 'GET') {
        return jsonResponse(toNoteDocument(noteB));
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const hydratePromise = harness.store.hydrateAll();
    await waveAEntered.promise;

    // User pins nt_b AFTER listing completed and BEFORE wave 2 starts!
    await harness.store.setNotesPinned('nt_b', true);
    releaseWaveA.resolve();
    await hydratePromise;

    expect(await harness.store.readNote('nt_b')).toMatchObject({
      content: 'body B v2',
      pinned: true,
    });
  });

  it('commits successful notes in a single-note fallback wave before throwing on 503/network errors and stops subsequent waves', async () => {
    const noteOk = makeMockNote('nt_ok', 'Ok', 'saved from wave 1', '2026-12-20T12:00:00Z');
    const singleCalls: string[] = [];

    harness = await createNotesStoreHarness({
      capabilities: [MOBILE_CAPABILITIES.MOBILE_PAIRING],
      fallbackConcurrency: 2,
      maxBytes: 10_000,
    });
    harness.setHandler(async (req) => {
      if (req.url.pathname.startsWith('/api/v1/notes/') && req.method === 'GET') {
        const id = decodeURIComponent(req.url.pathname.slice('/api/v1/notes/'.length));
        singleCalls.push(id);
        if (id === 'nt_ok') {
          return jsonResponse(toNoteDocument(noteOk));
        }
        if (id === 'nt_503') {
          return jsonResponse({ status: 503, title: 'Service Unavailable' }, { status: 503 });
        }
        if (id === 'nt_net_fail') {
          throw new TypeError('network down');
        }
        return jsonResponse(
          toNoteDocument(makeMockNote(id, id, 'wave 2 body', '2026-12-20T12:00:00Z')),
        );
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    // Wave 1 has nt_ok + nt_503; Wave 2 has nt_wave2 (must NOT be dispatched).
    await expect(
      harness.store.refreshNoteIds(['nt_ok', 'nt_503', 'nt_wave2']),
    ).rejects.toMatchObject({ status: 503 });
    expect(singleCalls).toEqual(['nt_ok', 'nt_503']);
    // Successful sibling in Wave 1 was committed before throwing!
    expect((await harness.store.readNote('nt_ok'))?.content).toBe('saved from wave 1');
    expect(await harness.store.readNote('nt_wave2')).toBeNull();

    // Also verify thrown network error commits sibling in same wave via Promise.allSettled.
    singleCalls.length = 0;
    const noteOk2 = makeMockNote(
      'nt_ok2',
      'Ok 2',
      'saved despite sibling throw',
      '2026-12-20T12:00:00Z',
    );
    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes/nt_ok2' && req.method === 'GET') {
        singleCalls.push('nt_ok2');
        return jsonResponse(toNoteDocument(noteOk2));
      }
      if (req.url.pathname === '/api/v1/notes/nt_net_fail' && req.method === 'GET') {
        singleCalls.push('nt_net_fail');
        throw new TypeError('network down');
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });
    await expect(
      harness.store.refreshNoteIds(['nt_ok2', 'nt_net_fail', 'nt_wave2']),
    ).rejects.toThrow('network down');
    expect(singleCalls).toEqual(['nt_ok2', 'nt_net_fail']);
    expect((await harness.store.readNote('nt_ok2'))?.content).toBe('saved despite sibling throw');
  });

  it('retries transient truncated-only batch responses once, falls back persistent truncated-only IDs to single-note GETs, and continues remaining chunks', async () => {
    const note1 = makeMockNote(
      'nt_transient',
      'Transient',
      'transient body',
      '2026-12-20T10:00:00Z',
    );
    const note2 = makeMockNote('nt_stuck', 'Stuck', 'stuck body #fallback', '2026-12-20T10:01:00Z');
    const note3 = makeMockNote('nt_rest', 'Rest', 'rest chunk body', '2026-12-20T10:02:00Z');
    const batchCalls: string[][] = [];
    const singleCalls: string[] = [];
    let transientAttempts = 0;

    harness = await createNotesStoreHarness({
      capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
      batchSize: 1,
      maxBytes: 10_000,
    });
    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        const body = (await req.readJsonBody()) as { item_ids?: string[] };
        const ids = body.item_ids ?? [];
        batchCalls.push([...ids]);
        if (ids[0] === 'nt_transient') {
          transientAttempts += 1;
          if (transientAttempts === 1) {
            return jsonResponse({ items: [], missing_ids: [], truncated_ids: ['nt_transient'] });
          }
          return jsonResponse({ items: [toBatchItem(note1)], missing_ids: [], truncated_ids: [] });
        }
        if (ids[0] === 'nt_stuck') {
          // Always returns truncated-only (e.g. repeated ErrContentChanged).
          return jsonResponse({ items: [], missing_ids: [], truncated_ids: ['nt_stuck'] });
        }
        if (ids[0] === 'nt_rest') {
          return jsonResponse({ items: [toBatchItem(note3)], missing_ids: [], truncated_ids: [] });
        }
      }
      if (req.url.pathname === '/api/v1/notes/nt_stuck' && req.method === 'GET') {
        singleCalls.push('nt_stuck');
        return jsonResponse(toNoteDocument(note2));
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const res = await harness.store.refreshNoteIds(['nt_transient', 'nt_stuck', 'nt_rest']);
    expect(res.mode).toBe('batch');
    // nt_transient succeeded on retry #2; nt_stuck retried once then fell back to GET; nt_rest still ran!
    expect(batchCalls).toEqual([
      ['nt_transient'],
      ['nt_transient'],
      ['nt_stuck'],
      ['nt_stuck'],
      ['nt_rest'],
    ]);
    expect(singleCalls).toEqual(['nt_stuck']);
    expect([...res.hydratedIds].sort()).toEqual(['nt_rest', 'nt_stuck', 'nt_transient']);
    expect((await harness.store.readNote('nt_transient'))?.content).toBe('transient body');
    expect(await harness.store.readNote('nt_stuck')).toMatchObject({
      content: 'stuck body #fallback',
      tags: ['fallback'],
    });
    expect((await harness.store.readNote('nt_rest'))?.content).toBe('rest chunk body');
  });

  it('does not prune cached notes when hydrateAll is aborted or cache rebuilds mid-listing', async () => {
    const controller = new AbortController();
    harness = await createNotesStoreHarness({ maxBytes: 10_000 });
    await harness.store.upsertOfflineNotes([
      {
        noteId: 'nt_existing',
        title: 'Existing',
        name: 'Existing.md',
        path: 'Notes/Existing.md',
        content: 'must survive aborted listing',
        etag: '"e1"',
        modifiedAt: '2026-12-01T00:00:00Z',
      },
    ]);

    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        controller.abort();
        return jsonResponse({
          items: [toListedNote(makeMockNote('nt_other', 'Other', 'other', '2026-12-20T00:00:00Z'))],
          has_more: true,
          next_cursor: 'cur_2',
        });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const abortedRes = await harness.store.hydrateAll({ signal: controller.signal });
    expect(abortedRes.aborted).toBe(true);
    expect(await harness.store.readNote('nt_existing')).not.toBeNull();

    // Now simulate cache rebuild mid-listing -> stops cleanly with staleGeneration: true and writes nothing.
    const batchCalls: string[][] = [];
    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        await harness.env.cache.rebuild();
        return jsonResponse({
          items: [
            toListedNote(makeMockNote('nt_after_rebuild', 'After', 'body', '2026-12-20T00:00:00Z')),
          ],
          has_more: false,
          next_cursor: null,
        });
      }
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        const body = (await req.readJsonBody()) as { item_ids?: string[] };
        batchCalls.push([...(body.item_ids ?? [])]);
        return jsonResponse({ items: [], missing_ids: [], truncated_ids: [] });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const rebuiltRes = await harness.store.hydrateAll();
    expect(rebuiltRes.staleGeneration).toBe(true);
    expect(batchCalls).toEqual([]);
    expect(await harness.store.readNote('nt_after_rebuild')).toBeNull();
  });
});

describe('NotesReadThroughStore — two-table Drive filtering, coalesced sync refresh, teardown & no auto-rebuild (#1764)', () => {
  let harness: NotesStoreHarness;

  afterEach(async () => {
    if (harness) {
      await harness.env.cleanup();
    }
  });

  it('filters refreshNoteIds through the canonical two-table lookupKnownNonNoteDriveIds seam (drive_cached_items + drive_search_items, bulk precedence, empty extension preserved)', async () => {
    const notes = new Map<string, MockServerNote>([
      [
        'nt_md_bulk',
        makeMockNote('nt_md_bulk', 'Bulk MD', 'markdown body', '2026-12-20T10:00:00Z'),
      ],
      ['nt_no_ext', makeMockNote('nt_no_ext', 'No Ext', 'no ext body', '2026-12-20T10:00:00Z')],
      ['nt_uncached', makeMockNote('nt_uncached', 'Uncached', 'new note', '2026-12-20T10:00:00Z')],
    ]);
    const batchCalls: string[][] = [];

    harness = await createNotesStoreHarness({
      useTwoTableDriveLookup: true,
      maxBytes: 10_000,
    });

    // Seed both Drive tables:
    // - `drv_bulk_pdf` only in `drive_cached_items` (PDF -> skip!)
    // - `drv_search_folder` only in `drive_search_items` (folder -> skip!)
    // - `drv_bulk_overrides_search`: bulk says `.jpg` (non-note), search says `.md` -> bulk wins -> skip!
    // - `nt_md_bulk`: bulk says `.md` -> keep!
    // - `nt_no_ext`: bulk has no extension -> unknown -> keep!
    // - `nt_uncached`: absent from both tables -> keep!
    await harness.env.cache.withTransaction(async (tx) => {
      await upsertDriveBulkItemsTx(tx, [
        {
          id: 'drv_bulk_pdf',
          kind: 'file',
          name: 'manual.pdf',
          path: 'Docs/manual.pdf',
          size_bytes: 500,
          starred: false,
          hidden: false,
        },
        {
          id: 'drv_bulk_overrides_search',
          kind: 'file',
          name: 'converted.jpg',
          path: 'Photos/converted.jpg',
          size_bytes: 500,
          starred: false,
          hidden: false,
        },
        {
          id: 'nt_md_bulk',
          kind: 'file',
          name: 'Bulk MD.md',
          path: 'Notes/Bulk MD.md',
          size_bytes: 100,
          starred: false,
          hidden: false,
        },
        {
          id: 'nt_no_ext',
          kind: 'file',
          name: 'README',
          path: 'Notes/README',
          size_bytes: 100,
          starred: false,
          hidden: false,
        },
      ]);
      await upsertDriveSearchItemsTx(tx, [
        {
          id: 'drv_search_folder',
          kind: 'folder',
          name: 'Photos',
          path: 'Photos',
          size_bytes: 0,
          starred: false,
          hidden: false,
        },
        {
          id: 'drv_bulk_overrides_search',
          kind: 'file',
          name: 'converted.md',
          path: 'Notes/converted.md',
          size_bytes: 100,
          starred: false,
          hidden: false,
        },
      ]);
    });

    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        const body = (await req.readJsonBody()) as { item_ids?: string[] };
        batchCalls.push([...(body.item_ids ?? [])]);
        const items = (body.item_ids ?? [])
          .map((id) => notes.get(id))
          .filter((n): n is MockServerNote => Boolean(n))
          .map(toBatchItem);
        return jsonResponse({ items, missing_ids: [], truncated_ids: [] });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const res = await harness.store.refreshNoteIds([
      'drv_bulk_pdf',
      'drv_search_folder',
      'drv_bulk_overrides_search',
      'nt_md_bulk',
      'nt_no_ext',
      'nt_uncached',
    ]);

    expect(batchCalls).toEqual([['nt_md_bulk', 'nt_no_ext', 'nt_uncached']]);
    expect([...res.hydratedIds].sort()).toEqual(['nt_md_bulk', 'nt_no_ext', 'nt_uncached']);
  });

  it('coalesces queueSyncChanges bursts into one microtask-batched refresh, drains on waitForIdle and registerSessionTeardown before storage.close(), and omits attachToCacheRebuilds', async () => {
    expect(
      extractNoteIdsToRefreshFromSyncChanges([
        { pillar: 'notes', resource_type: 'note_metadata', resource_id: 'nt_1', op: 'upsert' },
        { pillar: 'drive', resource_type: 'item', resource_id: 'nt_2', op: 'upsert' },
        { pillar: 'notes', resource_type: 'note_metadata', resource_id: 'nt_del', op: 'delete' },
        { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_1', op: 'upsert' },
      ]),
    ).toEqual(['nt_1', 'nt_2']);

    const notes = new Map<string, MockServerNote>([
      ['nt_1', makeMockNote('nt_1', 'One', 'Body 1', '2026-12-20T10:00:00Z')],
      ['nt_2', makeMockNote('nt_2', 'Two', 'Body 2', '2026-12-20T10:01:00Z')],
      ['nt_3', makeMockNote('nt_3', 'Three', 'Body 3', '2026-12-20T10:02:00Z')],
    ]);
    const batchCalls: string[][] = [];

    harness = await createNotesStoreHarness({ maxBytes: 10_000 });
    // Explicitly omit dead `attachToCacheRebuilds()`.
    expect('attachToCacheRebuilds' in harness.store).toBe(false);
    expect(Object.isFrozen(harness.store)).toBe(true);

    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        const body = (await req.readJsonBody()) as { item_ids?: string[] };
        batchCalls.push([...(body.item_ids ?? [])]);
        const items = (body.item_ids ?? [])
          .map((id) => notes.get(id))
          .filter((n): n is MockServerNote => Boolean(n))
          .map(toBatchItem);
        return jsonResponse({ items, missing_ids: [], truncated_ids: [] });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    // Triggering cache.rebuild() must NOT auto-attach or trigger any network hydration.
    await harness.env.cache.rebuild();
    await flushMicrotasks();
    expect(batchCalls).toEqual([]);

    // Burst of synchronous queueSyncChanges calls coalesces into ONE batch request.
    harness.store.queueSyncChanges([
      { pillar: 'drive', resource_type: 'item', resource_id: 'nt_1', op: 'upsert' },
    ]);
    harness.store.queueSyncChanges([
      { pillar: 'notes', resource_type: 'note_metadata', resource_id: 'nt_2', op: 'upsert' },
    ]);
    harness.store.queueSyncChanges([
      { pillar: 'drive', resource_type: 'item', resource_id: 'nt_1', op: 'upsert' },
    ]);

    await harness.store.waitForIdle();
    expect(batchCalls).toEqual([['nt_1', 'nt_2']]);
    expect((await harness.store.readNote('nt_1'))?.content).toBe('Body 1');
    expect((await harness.store.readNote('nt_2'))?.content).toBe('Body 2');

    // Now test teardown abort & drain strictly before `storage.close()`.
    const inFlightStarted = createDeferred();
    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        inFlightStarted.resolve();
        await new Promise<void>((_, reject) => {
          req.signal?.addEventListener('abort', () => reject(createAbortError()), { once: true });
        });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const activeRefresh = harness.store
      .handleSyncChanges([
        { pillar: 'drive', resource_type: 'item', resource_id: 'nt_3', op: 'upsert' },
      ])
      .then((res) => {
        harness.env.events.push('hydration:settled');
        return res;
      });
    await inFlightStarted.promise;

    // Also queue a new microtask flush right before teardown: teardown must cancel it cleanly.
    harness.store.queueSyncChanges([
      { pillar: 'notes', resource_type: 'note_metadata', resource_id: 'nt_1', op: 'upsert' },
    ]);

    await harness.env.runSessionTeardown();
    const teardownResult = await activeRefresh;
    expect(teardownResult.aborted).toBe(true);

    // Hydration settled strictly BEFORE `teardown:done` and the teardown `storage:close`.
    const settledIdx = harness.env.events.indexOf('hydration:settled');
    const teardownDoneIdx = harness.env.events.indexOf('teardown:done');
    const closeIdx = harness.env.events.lastIndexOf('storage:close');
    expect(settledIdx).toBeGreaterThanOrEqual(0);
    expect(settledIdx).toBeLessThan(teardownDoneIdx);
    expect(teardownDoneIdx).toBeLessThan(closeIdx);
  });

  it('assembles all NotesReadThroughStore operations cleanly (storage usage, drafts overlay, prefs, link lookup, scratchpad cache, external write epochs)', async () => {
    harness = await createNotesStoreHarness({ maxBytes: 4096 });
    expect(harness.store.maxBytes).toBe(4096);

    await harness.store.upsertOfflineNotes([
      {
        noteId: 'nt_link',
        title: 'Harbor Plan',
        name: 'Harbor Plan.md',
        path: 'Notes/Harbor Plan.md',
        relPath: 'Harbor Plan.md',
        content: 'Docking steps',
        etag: '"e1"',
        modifiedAt: '2026-12-20T10:00:00Z',
      },
    ]);

    const usage = await harness.store.readStorageUsage();
    expect(usage).toEqual({
      totalBytes: Buffer.byteLength('Docking steps', 'utf8'),
      noteCount: 1,
      maxBytes: 4096,
    });

    expect(await harness.store.readNoteForLinkLookup('Harbor Plan', true)).toMatchObject({
      noteId: 'nt_link',
      title: 'Harbor Plan',
    });

    await harness.store.writeLastScope('pinned');
    expect(await harness.store.readLastScope()).toBe('pinned');
    await harness.store.writeLastNoteId('nt_link');
    expect(await harness.store.readLastNoteId()).toBe('nt_link');

    const draft = {
      content: 'Unsaved typing',
      conflicted: false,
      base: toNoteDocument(
        makeMockNote('nt_link', 'Harbor Plan', 'Docking steps', '2026-12-20T10:00:00Z', {
          etag: '"e1"',
        }),
      ),
      updatedAt: '2026-12-20T10:01:00Z',
    };
    const diskFullErr = Object.assign(new Error('SQLITE_FULL: disk full'), { code: 'SQLITE_FULL' });
    harness.env.sqlite.failNextTransaction(diskFullErr);
    const draftRes = await harness.store.writeRecoveryDraft('nt_link', draft);
    expect(draftRes.ok).toBe(false);
    // In-memory fallback overlay wired into store reads returns the unsaved draft!
    expect(await harness.store.readRecoveryDraft('nt_link')).toEqual(draft);
    await harness.store.clearRecoveryDraft('nt_link');
    expect(await harness.store.readRecoveryDraft('nt_link')).toBeNull();

    const spCache = harness.store.createScratchpadOfflineCache();
    await spCache.write({ content: 'Via adapter', etag: '"sp-a"' });
    expect(await spCache.read()).toEqual({ content: 'Via adapter', etag: '"sp-a"' });

    // External write epoch from Drive folder path-prefix rewrite blocks older batch writes.
    const olderToken = harness.store.captureFenceToken();
    const newerToken = harness.store.captureFenceToken();
    harness.store.recordExternalNoteWrite(['nt_link'], newerToken);
    const staleWrite = await harness.store.writeNoteDocument(
      toNoteDocument(makeMockNote('nt_link', 'Old Path', 'stale body', '2026-12-19T00:00:00Z')),
      { fenceToken: olderToken },
    );
    expect(staleWrite.droppedByStale).toBe(true);
    expect((await harness.store.readNote('nt_link'))?.content).toBe('Docking steps');
  });
});

describe('NotesReadThroughStore — 5-step prefetchBackground (#1764)', () => {
  let harness: NotesStoreHarness;

  afterEach(async () => {
    if (harness) {
      await harness.env.cleanup();
    }
  });

  it('orchestrates folders -> All Notes page 1 (with explicit sort defaulting to modified) -> best-effort tags -> Scratchpad -> hydration + readOfflineSummaries, emitting incremental onStep events', async () => {
    const folderTree: NoteFolderList = {
      items: [{ id: 'fld_notes', name: 'Notes', path: '/Notes' }],
      note_counts: [{ folder_id: 'fld_notes', count: 1 }],
      pinned_count: 1,
    };
    const note1 = makeMockNote('nt_1', 'Alpha', 'Alpha body #work', '2026-12-20T10:00:00Z', {
      pinned: true,
      tags: ['work'],
    });
    const scratchpadDoc: ScratchpadDocument = {
      content: 'Scratchpad thoughts',
      etag: '"sp-1"',
      updated_at: '2026-12-20T10:05:00Z',
    };

    const recordedListSorts: (string | null)[] = [];
    const clientKinds: string[] = [];
    let tagsShouldFail = false;

    harness = await createNotesStoreHarness({ maxBytes: 10_000 });
    harness.setHandler(async (req, client) => {
      clientKinds.push(`${client}:${req.method} ${req.url.pathname}`);
      if (req.url.pathname === '/api/v1/notes/folders') {
        return jsonResponse(folderTree, { headers: { 'X-Outpost-Latest-Seq': '10' } });
      }
      if (req.url.pathname === '/api/v1/drive/items') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        recordedListSorts.push(req.url.searchParams.get('sort'));
        return jsonResponse(
          { items: [toListedNote(note1)], has_more: false, next_cursor: null },
          { headers: { 'X-Outpost-Latest-Seq': '11' } },
        );
      }
      if (req.url.pathname === '/api/v1/notes/tags') {
        if (tagsShouldFail) {
          return jsonResponse({ status: 500, title: 'Tags Unavailable' }, { status: 500 });
        }
        return jsonResponse(
          { items: [{ path: 'work', count: 1 }] },
          { headers: { 'X-Outpost-Latest-Seq': '12' } },
        );
      }
      if (req.url.pathname === '/api/v1/notes/scratchpad') {
        return jsonResponse(scratchpadDoc, { headers: { 'X-Outpost-Latest-Seq': '13' } });
      }
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        return jsonResponse({
          items: [toBatchItem(note1)],
          missing_ids: [],
          truncated_ids: [],
        });
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const events: NotesBackgroundPrefetchStepEvent[] = [];
    const res = await harness.store.prefetchBackground({
      onStep: (ev) => {
        events.push(ev);
      },
    });

    expect(res).toEqual({
      foldersCount: 1,
      notesCount: 1,
      tagsCount: 1,
      hydratedNoteIds: ['nt_1'],
      scratchpadRefreshed: true,
      stoppedOnDiskFull: false,
      aborted: false,
      staleGeneration: false,
      failedSteps: [],
    });
    expect(events.map((e) => e.kind)).toEqual([
      'folders',
      'list',
      'tags',
      'scratchpad',
      'offline_summaries',
    ]);
    // Step 2 defaulted sort to 'modified' (for list page 1) and Step 5 queried sort='modified' for hydration.
    expect(recordedListSorts).toEqual(['modified', 'modified']);
    // Background client lane is used by default.
    expect(clientKinds.every((k) => k.startsWith('bg:'))).toBe(true);
    // Cached folder tree & scratchpad persisted to cache.db.
    expect(await harness.store.readFolderTreeSnapshot()).toEqual(folderTree);
    expect(await harness.store.readScratchpad()).toEqual(scratchpadDoc);

    // Explicit `sort: 'name'`, best-effort tags failure, foreground `refreshScratchpad` override,
    // and `targetNoteIds` incremental refresh (instead of full `hydrateAll`).
    tagsShouldFail = true;
    recordedListSorts.length = 0;
    const customScratchpadCalls: (AbortSignal | undefined)[] = [];
    const step2Events: NotesBackgroundPrefetchStepEvent[] = [];

    const res2 = await harness.store.prefetchBackground({
      sort: 'name',
      targetNoteIds: ['nt_1'],
      refreshScratchpad: async (sig) => {
        customScratchpadCalls.push(sig);
      },
      onStep: (ev) => {
        step2Events.push(ev);
      },
    });

    expect(res2.failedSteps).toEqual([]); // tags failure is best-effort
    expect(res2.scratchpadRefreshed).toBe(true);
    expect(res2.hydratedNoteIds).toEqual(['nt_1']);
    expect(customScratchpadCalls).toHaveLength(1);
    expect(recordedListSorts).toEqual(['name']);
    expect(step2Events.map((e) => e.kind)).toEqual([
      'folders',
      'list',
      'scratchpad',
      'offline_summaries',
    ]);
    const listStep = step2Events.find((e) => e.kind === 'list');
    expect(listStep?.kind === 'list' && listStep.request).toEqual({
      scopeId: ALL_NOTES_SCOPE,
      tags: [],
      sort: 'name',
      serverRecent: false,
    });
  });

  it('halts prefetchBackground cleanly on abort, cache rebuild, teardown, and tripped per-run DiskFullGuard without latching the session', async () => {
    const folderTree: NoteFolderList = {
      items: [{ id: 'fld_notes', name: 'Notes', path: '/Notes' }],
      note_counts: [{ folder_id: 'fld_notes', count: 1 }],
      pinned_count: 0,
    };

    harness = await createNotesStoreHarness({ maxBytes: 10_000 });
    const visitedPaths: string[] = [];

    // 1. Caller abort during Step 1 stops remaining steps cleanly.
    const abortCtrl = new AbortController();
    harness.setHandler(async (req) => {
      visitedPaths.push(req.url.pathname);
      if (req.url.pathname === '/api/v1/notes/folders') {
        abortCtrl.abort();
        return jsonResponse(folderTree);
      }
      throw new Error(`Should not have reached ${req.url.pathname}`);
    });
    const abortedRes = await harness.store.prefetchBackground({ signal: abortCtrl.signal });
    expect(abortedRes.aborted).toBe(true);
    expect(visitedPaths).toEqual(['/api/v1/notes/folders']);

    // 2. Cache rebuild mid-prefetch halts remaining steps with staleGeneration: true.
    visitedPaths.length = 0;
    harness.setHandler(async (req) => {
      visitedPaths.push(req.url.pathname);
      if (req.url.pathname === '/api/v1/notes/folders') {
        return jsonResponse(folderTree);
      }
      if (req.url.pathname === '/api/v1/drive/items') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (req.url.pathname === '/api/v1/notes') {
        await harness.env.cache.rebuild();
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      throw new Error(`Should not have reached ${req.url.pathname}`);
    });
    const rebuiltSteps: string[] = [];
    const rebuiltRes = await harness.store.prefetchBackground({
      onStep: (ev) => {
        rebuiltSteps.push(ev.kind);
      },
    });
    expect(rebuiltRes.staleGeneration).toBe(true);
    expect(rebuiltSteps).toEqual(['folders']);
    expect(visitedPaths).not.toContain('/api/v1/notes/tags');
    expect(visitedPaths).not.toContain('/api/v1/notes/scratchpad');

    // 3. Tripped per-run DiskFullGuard during Step 1 SQLite write halts cleanly without latching session.
    visitedPaths.length = 0;
    const diskFullErr = Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
      code: 'SQLITE_FULL',
    });
    harness.env.sqlite.failNextTransaction(diskFullErr);
    harness.setHandler(async (req) => {
      visitedPaths.push(req.url.pathname);
      if (req.url.pathname === '/api/v1/notes/folders') {
        return jsonResponse(folderTree);
      }
      if (req.url.pathname === '/api/v1/drive/items') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      throw new Error(`Should not have reached ${req.url.pathname}`);
    });

    const perRunGuard = createDiskFullGuard();
    const diskFullRes = await harness.store.prefetchBackground({ diskFullGuard: perRunGuard });
    expect(diskFullRes.stoppedOnDiskFull).toBe(true);
    expect(perRunGuard.isDiskFull()).toBe(true);
    expect(visitedPaths).not.toContain('/api/v1/notes');

    // Subsequent store write succeeds normally (session is NOT permanently latched!).
    const writeAfter = await harness.store.writeScratchpad({
      content: 'Works again once disk space returns',
      etag: '"sp-2"',
      updated_at: '2026-12-20T12:00:00Z',
    });
    expect(writeAfter.written).toBe(true);
    expect((await harness.store.readScratchpad())?.content).toBe(
      'Works again once disk space returns',
    );

    // 4. Session teardownSignal halts prefetchBackground cleanly without network calls.
    visitedPaths.length = 0;
    harness.env.teardownAbortController.abort();
    const teardownRes = await harness.store.prefetchBackground();
    expect(teardownRes.aborted).toBe(true);
    expect(visitedPaths).toEqual([]);
  });

  it('respects hydrateAllBodies: false by waiting for idle and reading offline summaries without calling GET /api/v1/notes for hydration', async () => {
    const folderTree: NoteFolderList = {
      items: [{ id: 'fld_notes', name: 'Notes', path: '/Notes' }],
      note_counts: [{ folder_id: 'fld_notes', count: 1 }],
      pinned_count: 0,
    };
    const scratchpadDoc: ScratchpadDocument = {
      content: 'Quiet refresh',
      etag: '"sp-q"',
      updated_at: '2026-12-20T10:00:00Z',
    };
    const notesListLimits: (string | null)[] = [];

    harness = await createNotesStoreHarness({ maxBytes: 10_000 });
    await harness.store.upsertOfflineNotes([
      {
        noteId: 'nt_cached',
        title: 'Cached',
        name: 'Cached.md',
        path: 'Notes/Cached.md',
        content: 'already cached offline',
        etag: '"ec"',
        modifiedAt: '2026-12-20T09:00:00Z',
      },
    ]);

    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes/folders') {
        return jsonResponse(folderTree);
      }
      if (req.url.pathname === '/api/v1/drive/items') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        notesListLimits.push(req.url.searchParams.get('limit'));
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (req.url.pathname === '/api/v1/notes/tags') {
        return jsonResponse({ items: [] });
      }
      if (req.url.pathname === '/api/v1/notes/scratchpad') {
        return jsonResponse(scratchpadDoc);
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const events: NotesBackgroundPrefetchStepEvent[] = [];
    const res = await harness.store.prefetchBackground({
      hydrateAllBodies: false,
      onStep: (ev) => {
        events.push(ev);
      },
    });

    expect(res.failedSteps).toEqual([]);
    expect(res.hydratedNoteIds).toEqual([]);
    // Only Step 2 called GET /api/v1/notes (limit=100), never hydrateAll (limit=200).
    expect(notesListLimits).toEqual(['100']);
    const offlineEvent = events.find((e) => e.kind === 'offline_summaries');
    expect(
      offlineEvent?.kind === 'offline_summaries' && offlineEvent.summaries.map((s) => s.noteId),
    ).toEqual(['nt_cached']);

    // When `hydrateAllBodies: false` is waiting on an unrelated in-flight refresh,
    // aborting the caller's signal resolves prefetch immediately instead of hanging.
    const refreshEntered = createDeferred();
    const releaseRefresh = createDeferred();
    harness.setHandler(async (req) => {
      if (req.url.pathname === '/api/v1/notes/batch' && req.method === 'POST') {
        refreshEntered.resolve();
        await releaseRefresh.promise;
        return jsonResponse({ items: [], missing_ids: [], truncated_ids: [] });
      }
      if (req.url.pathname === '/api/v1/notes/folders') {
        return jsonResponse(folderTree);
      }
      if (req.url.pathname === '/api/v1/drive/items') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (req.url.pathname === '/api/v1/notes' && req.method === 'GET') {
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      }
      if (req.url.pathname === '/api/v1/notes/tags') {
        return jsonResponse({ items: [] });
      }
      if (req.url.pathname === '/api/v1/notes/scratchpad') {
        return jsonResponse(scratchpadDoc);
      }
      throw new Error(`Unexpected ${req.method} ${req.url.pathname}`);
    });

    const unrelatedRefresh = harness.store.refreshNoteIds(['nt_cached']);
    await refreshEntered.promise;

    const prefetchAbort = new AbortController();
    const prefetchPromise = harness.store.prefetchBackground({
      hydrateAllBodies: false,
      signal: prefetchAbort.signal,
    });
    await flushMicrotasks(20);
    prefetchAbort.abort();

    // Must resolve immediately even while `unrelatedRefresh` is still blocked!
    const abortedPrefetch = await prefetchPromise;
    expect(abortedPrefetch.aborted).toBe(true);

    releaseRefresh.resolve();
    await unrelatedRefresh;
  });
});
