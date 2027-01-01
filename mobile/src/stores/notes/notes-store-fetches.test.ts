/** @jest-environment node */
import { createOutpostClient } from '@outpost/api-client';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '../../auth/capabilities';
import { MOBILE_REQUEST_PRIORITY_HEADER } from '../../core/http';
import {
  ALL_NOTES_SCOPE,
  NOTE_FOLDER_LISTING_CONCURRENCY,
  NOTE_FOLDER_TREE_LIMIT,
  NOTES_PAGE_LIMIT,
  NotesRequestError,
  PINNED_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  type NoteFolderList,
  type ScratchpadDocument,
} from '../../notes';
import { serializeCacheFtsWrite } from '../../storage/cache-db';
import { createDiskFullGuard } from '../../storage/disk-full';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from '../core/test-harness';
import {
  createNotesFetchOperations,
  type NoteDocument,
  type NotesFetchOperations,
} from './notes-fetches';
import {
  readFolderTreeSnapshotFromStore,
  readNoteFromStore,
  readScratchpadFromStore,
} from './notes-reads';
import { writeScratchpadInStore } from './notes-scratchpad-drafts';
import {
  runNotesFtsTransaction,
  upsertNotesOfflineTextTx,
  type NoteOfflineUpsertInput,
} from './notes-sqlite';
import { createNotesWriteOrderTracker, type NotesWriteOrderTracker } from './notes-write-epoch';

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

function makeNoteDoc(overrides: Partial<NoteDocument> & Pick<NoteDocument, 'id'>): NoteDocument {
  const content = overrides.content ?? `# Title\n\nBody for ${overrides.id}`;
  return {
    title: overrides.title ?? `Note ${overrides.id}`,
    name: overrides.name ?? `${overrides.id}.md`,
    path: overrides.path ?? `/Notes/${overrides.id}.md`,
    rel_path: overrides.rel_path ?? `${overrides.id}.md`,
    parent_id: overrides.parent_id ?? 'fld_root',
    note_folder_id: overrides.note_folder_id ?? 'fld_root',
    in_note_folder: overrides.in_note_folder ?? true,
    content,
    etag: overrides.etag ?? `etag_${overrides.id}`,
    modified_at: overrides.modified_at ?? '2026-04-12T12:00:00.000Z',
    size_bytes: overrides.size_bytes ?? Buffer.byteLength(content, 'utf8'),
    ...overrides,
  };
}

function makeOfflineNoteInput(
  overrides: Partial<NoteOfflineUpsertInput> & Pick<NoteOfflineUpsertInput, 'noteId'>,
): NoteOfflineUpsertInput {
  return {
    title: overrides.title ?? `Note ${overrides.noteId}`,
    name: overrides.name ?? `${overrides.noteId}.md`,
    path: overrides.path ?? `/Notes/${overrides.noteId}.md`,
    relPath: overrides.relPath ?? `${overrides.noteId}.md`,
    parentId: overrides.parentId ?? 'fld_root',
    noteFolderId: overrides.noteFolderId ?? 'fld_root',
    inNoteFolder: overrides.inNoteFolder ?? true,
    pinned: overrides.pinned ?? false,
    tags: overrides.tags ?? [],
    headings: overrides.headings ?? [],
    content: overrides.content ?? `Body for ${overrides.noteId}`,
    etag: overrides.etag ?? `etag_${overrides.noteId}`,
    modifiedAt: overrides.modifiedAt ?? '2026-04-01T12:00:00.000Z',
    lastOpenedMs: overrides.lastOpenedMs ?? 0,
    ...overrides,
  };
}

interface RecordedRequest {
  readonly url: URL;
  readonly headers: Headers;
  readonly client: 'fg' | 'bg';
}

interface NotesFetchHarness {
  readonly env: StoreCoreTestContext;
  readonly fetches: NotesFetchOperations;
  readonly writeOrder: NotesWriteOrderTracker;
  readonly fgRequests: RecordedRequest[];
  readonly bgRequests: RecordedRequest[];
  readonly backgroundErrors: unknown[];
  setCapabilities(caps: CapabilitySource): void;
  setHandler(
    fn: (
      url: URL,
      init: RequestInit | undefined,
      client: 'fg' | 'bg',
      headers: Headers,
    ) => Promise<Response> | Response,
  ): void;
}

async function createNotesFetchHarness(options?: {
  readonly capabilities?: CapabilitySource;
  readonly maxBytes?: number;
  readonly writeOrderMaxEntries?: number;
  readonly onTransactionStart?: (txNumber: number) => void;
}): Promise<NotesFetchHarness> {
  const fgRequests: RecordedRequest[] = [];
  const bgRequests: RecordedRequest[] = [];
  const backgroundErrors: unknown[] = [];
  let capabilities: CapabilitySource = options?.capabilities;

  let handler: (
    url: URL,
    init: RequestInit | undefined,
    client: 'fg' | 'bg',
    headers: Headers,
  ) => Promise<Response> | Response = (url) => {
    throw new Error(`Unhandled test HTTP request: ${url.toString()}`);
  };

  const makeFetch = (client: 'fg' | 'bg'): typeof fetch => {
    return async (input, init) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      const headers = new Headers(
        typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined,
      );
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => {
          headers.set(key, value);
        });
      }
      (client === 'fg' ? fgRequests : bgRequests).push({ url: parsed, headers, client });
      return handler(parsed, init, client, headers);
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

  const writeOrder = createNotesWriteOrderTracker(
    options?.writeOrderMaxEntries !== undefined
      ? { maxEntries: options.writeOrderMaxEntries }
      : undefined,
  );

  const fetches = createNotesFetchOperations({
    core: env.core,
    apiClient,
    backgroundApiClient,
    writeOrder,
    getCapabilities: () => capabilities,
    ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
  });

  return {
    env,
    fetches,
    writeOrder,
    fgRequests,
    bgRequests,
    backgroundErrors,
    setCapabilities: (caps) => {
      capabilities = caps;
    },
    setHandler: (fn) => {
      handler = fn;
    },
  };
}

describe('Notes store Instance fetch-and-cache operations (#1762)', () => {
  const contexts: StoreCoreTestContext[] = [];

  async function setup(options?: {
    readonly capabilities?: CapabilitySource;
    readonly maxBytes?: number;
    readonly writeOrderMaxEntries?: number;
    readonly onTransactionStart?: (txNumber: number) => void;
  }): Promise<NotesFetchHarness> {
    const h = await createNotesFetchHarness(options);
    contexts.push(h.env);
    return h;
  }

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.cleanup();
    }
  });

  describe('fetchFolderTree', () => {
    it('fetches registered roots + bounded BFS subfolders (concurrency 2, background priority header, skipping 404 subfolders) and caches notes.folders_snapshot', async () => {
      const { env, fetches, fgRequests, bgRequests, setHandler } = await setup();

      let activeSubfolderRequests = 0;
      let peakSubfolderConcurrency = 0;
      const subfolderPriorityHeaders: (string | null)[] = [];
      const wave1BatchStarted = createDeferred<void>();
      const subCStarted = createDeferred<void>();
      const level1Gates = new Map<string, ReturnType<typeof createDeferred<Response>>>([
        ['sub_a', createDeferred<Response>()],
        ['sub_b', createDeferred<Response>()],
        ['sub_c', createDeferred<Response>()],
      ]);

      setHandler(async (url, _init, _client, headers) => {
        if (url.pathname === '/api/v1/notes/folders') {
          const rootList: NoteFolderList = {
            items: [{ id: 'fld_root', name: 'Notes', path: '/Notes' }],
            note_counts: [
              { folder_id: 'fld_root', count: 2 },
              { folder_id: 'sub_a', count: 1 },
            ],
            pinned_count: 1,
          };
          return jsonResponse(rootList, { headers: { 'X-Outpost-Latest-Seq': '500' } });
        }

        if (url.pathname === '/api/v1/drive/items') {
          expect(url.searchParams.get('folders_only')).toBe('true');
          subfolderPriorityHeaders.push(headers.get(MOBILE_REQUEST_PRIORITY_HEADER));
          const parentId = url.searchParams.get('parent_id');
          const cursor = url.searchParams.get('cursor');

          if (parentId === 'fld_root') {
            if (!cursor) {
              return jsonResponse(
                {
                  items: [
                    {
                      id: 'sub_a',
                      kind: 'folder',
                      name: 'Alpha',
                      path: '/Notes/Alpha',
                      has_subfolders: true,
                    },
                    {
                      id: 'sub_b',
                      kind: 'folder',
                      name: 'Beta',
                      path: '/Notes/Beta',
                      has_subfolders: true,
                    },
                    {
                      id: 'file_ignored',
                      kind: 'file',
                      name: 'readme.md',
                      path: '/Notes/readme.md',
                    },
                  ],
                  has_more: true,
                  next_cursor: 'cur_root_p2',
                },
                { headers: { 'X-Outpost-Latest-Seq': '498' } },
              );
            }
            return jsonResponse(
              {
                items: [
                  {
                    id: 'sub_c',
                    kind: 'folder',
                    name: 'Gamma',
                    path: '/Notes/Gamma',
                    has_subfolders: true,
                  },
                  {
                    id: 'sub_leaf',
                    kind: 'folder',
                    name: 'Leaf',
                    path: '/Notes/Leaf',
                    has_subfolders: false,
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
              { headers: { 'X-Outpost-Latest-Seq': '499' } },
            );
          }

          if (parentId && level1Gates.has(parentId)) {
            activeSubfolderRequests += 1;
            peakSubfolderConcurrency = Math.max(peakSubfolderConcurrency, activeSubfolderRequests);
            if (activeSubfolderRequests === NOTE_FOLDER_LISTING_CONCURRENCY) {
              wave1BatchStarted.resolve();
            }
            if (parentId === 'sub_c') {
              subCStarted.resolve();
            }
            try {
              return await level1Gates.get(parentId)!.promise;
            } finally {
              activeSubfolderRequests -= 1;
            }
          }

          throw new Error(`Unexpected parent_id: ${parentId}`);
        }

        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const fetchPromise = fetches.fetchFolderTree();
      await wave1BatchStarted.promise;

      // Wave 1 has 3 children with has_subfolders !== false (sub_a, sub_b, sub_c);
      // concurrency cap of 2 means sub_a and sub_b are in flight while sub_c waits.
      expect(peakSubfolderConcurrency).toBe(NOTE_FOLDER_LISTING_CONCURRENCY);
      expect(activeSubfolderRequests).toBe(2);

      // sub_a returns a nested folder, sub_b vanished with HTTP 404 (skipped cleanly).
      level1Gates.get('sub_a')!.resolve(
        jsonResponse({
          items: [
            {
              id: 'sub_a1',
              kind: 'folder',
              name: 'Deep',
              path: '/Notes/Alpha/Deep',
              has_subfolders: false,
            },
          ],
          has_more: false,
          next_cursor: null,
        }),
      );
      level1Gates
        .get('sub_b')!
        .resolve(jsonResponse({ detail: 'Folder vanished' }, { status: 404 }));
      await subCStarted.promise;

      // Now sub_c is dispatched.
      expect(activeSubfolderRequests).toBe(1);
      level1Gates
        .get('sub_c')!
        .resolve(jsonResponse({ items: [], has_more: false, next_cursor: null }));

      const res = await fetchPromise;
      expect(peakSubfolderConcurrency).toBe(2);
      expect(subfolderPriorityHeaders.every((v) => v === 'background')).toBe(true);
      // sub_leaf had has_subfolders: false so it was never queried for children.
      expect(fgRequests.some((r) => r.url.searchParams.get('parent_id') === 'sub_leaf')).toBe(
        false,
      );
      expect(bgRequests).toHaveLength(0);

      expect(res.latestSeq).toBe('498');
      expect(res.cacheWrite.committed).toBe(true);
      expect(res.cacheWrite.writtenCount).toBe(6);
      expect(res.data.items?.map((f) => f.id)).toEqual([
        'fld_root',
        'sub_a',
        'sub_b',
        'sub_c',
        'sub_leaf',
        'sub_a1',
      ]);
      expect(res.data.pinned_count).toBe(1);

      const cached = await readFolderTreeSnapshotFromStore(env.core);
      expect(cached).toEqual(res.data);

      // Background client routing works cleanly too.
      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/folders') {
          return jsonResponse({
            items: [{ id: 'fld_root', name: 'Notes', path: '/Notes' }],
            note_counts: [],
            pinned_count: 0,
          });
        }
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      });
      await fetches.fetchFolderTree({ client: 'background' });
      expect(bgRequests).toHaveLength(2);
    });

    it('enforces the 2,000 folder tree limit and stops expanding deeper levels once reached', async () => {
      const { fetches, fgRequests, setHandler } = await setup();

      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/folders') {
          return jsonResponse({
            items: [{ id: 'root', name: 'Notes', path: '/Notes' }],
            note_counts: [],
            pinned_count: 0,
          });
        }
        if (url.pathname === '/api/v1/drive/items') {
          const parentId = url.searchParams.get('parent_id');
          if (parentId === 'root') {
            const batch = Array.from({ length: NOTE_FOLDER_TREE_LIMIT + 50 }, (_, idx) => ({
              id: `f_${idx}`,
              kind: 'folder',
              name: `Folder ${idx}`,
              path: `/Notes/Folder ${idx}`,
              has_subfolders: true,
            }));
            return jsonResponse({ items: batch, has_more: false, next_cursor: null });
          }
          throw new Error(`Should not expand child ${parentId} after hitting tree limit`);
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const res = await fetches.fetchFolderTree();
      expect(res.data.items).toHaveLength(NOTE_FOLDER_TREE_LIMIT);
      // 1 request for /notes/folders + 1 request for root's children -> stopped immediately.
      expect(fgRequests).toHaveLength(2);
    });

    it('protects notes.folders_snapshot with metadata write-order epoch, rebuild generation, and disk-full containment', async () => {
      const { env, fetches, setHandler } = await setup();

      const slowGate = createDeferred<Response>();
      let foldersCalls = 0;

      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/folders') {
          foldersCalls += 1;
          if (foldersCalls === 1) {
            return slowGate.promise;
          }
          return jsonResponse({
            items: [{ id: 'fld_new', name: 'New Notes', path: '/New Notes' }],
            note_counts: [{ folder_id: 'fld_new', count: 5 }],
            pinned_count: 2,
          });
        }
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      });

      // 1. Slow older fetch starts first (captures earlier metadata token).
      const slowPromise = fetches.fetchFolderTree();
      await flushMicrotasks();

      // 2. Newer fetch completes and commits first.
      const fastRes = await fetches.fetchFolderTree();
      expect(fastRes.cacheWrite.committed).toBe(true);
      expect((await readFolderTreeSnapshotFromStore(env.core))?.items?.[0]?.id).toBe('fld_new');

      // 3. Slow older fetch resolves -> metadata write-order guard rejects stale snapshot write!
      slowGate.resolve(
        jsonResponse({
          items: [{ id: 'fld_old', name: 'Old Notes', path: '/Old Notes' }],
          note_counts: [],
          pinned_count: 0,
        }),
      );
      const slowRes = await slowPromise;
      expect(slowRes.data.items?.[0]?.id).toBe('fld_old');
      expect(slowRes.cacheWrite.committed).toBe(false);
      expect(slowRes.cacheWrite.status).toBe('skipped');
      expect(slowRes.cacheWrite.staleDroppedCount).toBe(1);
      expect((await readFolderTreeSnapshotFromStore(env.core))?.items?.[0]?.id).toBe('fld_new');

      // 4. Rebuild generation overtake discards pre-rebuild write cleanly.
      const preRebuildGate = createDeferred<Response>();
      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/folders') {
          return preRebuildGate.promise;
        }
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      });
      const preRebuildPromise = fetches.fetchFolderTree();
      await flushMicrotasks();
      await env.cache.rebuild();

      preRebuildGate.resolve(
        jsonResponse({
          items: [{ id: 'fld_prerebuild', name: 'Stale', path: '/Stale' }],
          note_counts: [],
          pinned_count: 0,
        }),
      );
      const preRebuildRes = await preRebuildPromise;
      expect(preRebuildRes.cacheWrite.committed).toBe(false);
      expect(preRebuildRes.cacheWrite.skipReason).toBe('stale_generation');
      expect(await readFolderTreeSnapshotFromStore(env.core)).toBeNull();

      // 5. Disk-full error during snapshot write is contained and server data still returns.
      const guard = createDiskFullGuard();
      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/folders') {
          return jsonResponse({
            items: [{ id: 'fld_df', name: 'DiskFull', path: '/DiskFull' }],
            note_counts: [],
            pinned_count: 0,
          });
        }
        return jsonResponse({ items: [], has_more: false, next_cursor: null });
      });
      env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
      const dfRes = await fetches.fetchFolderTree({ diskFullGuard: guard });
      expect(dfRes.data.items?.[0]?.id).toBe('fld_df');
      expect(dfRes.cacheWrite.committed).toBe(false);
      expect(dfRes.cacheWrite.skipReason).toBe('disk_full');
      expect(guard.isDiskFull()).toBe(true);

      // Subsequent non-disk-full write without tripped guard recovers cleanly.
      const recoveredRes = await fetches.fetchFolderTree();
      expect(recoveredRes.cacheWrite.committed).toBe(true);
      expect((await readFolderTreeSnapshotFromStore(env.core))?.items?.[0]?.id).toBe('fld_df');

      // 6. Subfolder non-404 error propagates as NotesRequestError without overwriting snapshot.
      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/folders') {
          return jsonResponse({
            items: [{ id: 'fld_root_err', name: 'Notes', path: '/Notes' }],
            note_counts: [],
            pinned_count: 0,
          });
        }
        return jsonResponse({ detail: 'Drive subfolder failure' }, { status: 502 });
      });
      await expect(fetches.fetchFolderTree()).rejects.toMatchObject({
        name: 'NotesRequestError',
        status: 502,
        message: 'Drive subfolder failure',
      });
      expect((await readFolderTreeSnapshotFromStore(env.core))?.items?.[0]?.id).toBe('fld_df');

      // 7. Root /notes/folders non-404 server errors surface structured NotesRequestError.
      setHandler(() => jsonResponse({ detail: 'Folders unavailable' }, { status: 503 }));
      await expect(fetches.fetchFolderTree()).rejects.toMatchObject({
        name: 'NotesRequestError',
        status: 503,
        message: 'Folders unavailable',
      });
      await expect(fetches.fetchFolderTree()).rejects.toBeInstanceOf(NotesRequestError);
    });
  });

  describe('fetchNotesPage & fetchTags', () => {
    it('builds canonical list params across scopes, respects notes_recent_view capability with graceful sort=modified fallback, strips local cache:* cursors, and parses latestSeq', async () => {
      const { fetches, fgRequests, bgRequests, setCapabilities, setHandler } = await setup({
        capabilities: [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW],
      });

      setHandler((url) => {
        if (url.pathname === '/api/v1/notes') {
          return jsonResponse(
            {
              items: [
                {
                  id: 'nte_1',
                  title: 'Welcome',
                  name: 'Welcome.md',
                  path: '/Notes/Welcome.md',
                  rel_path: 'Welcome.md',
                  parent_id: 'fld_root',
                  note_folder_id: 'fld_root',
                  pinned: false,
                  modified_at: '2026-04-12T10:00:00.000Z',
                  preview_markdown: 'Hello world',
                  size_bytes: 11,
                },
              ],
              has_more: true,
              next_cursor: 'cur_2',
            },
            { headers: { 'X-Outpost-Latest-Seq': '701' } },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Recent scope WITH `notes_recent_view` capability -> sends `view=recent`, omits `sort` and `tag`.
      const recentModern = await fetches.fetchNotesPage({
        request: { scopeId: RECENT_NOTES_SCOPE, tags: ['ignored'], sort: 'name' },
        cursor: 'cache:25', // local cursor must be stripped
      });
      expect(recentModern.latestSeq).toBe('701');
      expect(recentModern.data.items).toHaveLength(1);
      expect(recentModern.cacheWrite.status).toBe('none');
      expect(recentModern.cacheWrite.committed).toBe(false);
      expect(fgRequests[0]?.url.searchParams.get('view')).toBe('recent');
      expect(fgRequests[0]?.url.searchParams.has('sort')).toBe(false);
      expect(fgRequests[0]?.url.searchParams.get('preview')).toBe('true');
      expect(fgRequests[0]?.url.searchParams.get('limit')).toBe(String(NOTES_PAGE_LIMIT));
      expect(fgRequests[0]?.url.searchParams.has('cursor')).toBe(false);
      expect(fgRequests[0]?.url.searchParams.getAll('tag')).toEqual([]);

      // 2. Recent scope on older Instance WITHOUT `notes_recent_view` -> falls back gracefully to `sort=modified`.
      setCapabilities(['mobile_oauth']);
      await fetches.fetchNotesPage({
        request: { scopeId: RECENT_NOTES_SCOPE, tags: [], sort: 'name' },
        cursor: 'srv_cur_2',
      });
      expect(fgRequests[1]?.url.searchParams.has('view')).toBe(false);
      expect(fgRequests[1]?.url.searchParams.get('sort')).toBe('modified');
      expect(fgRequests[1]?.url.searchParams.get('cursor')).toBe('srv_cur_2');

      // 3. Explicit per-call `capabilities` override enables `view=recent` even when deps lacked it.
      await fetches.fetchNotesPage({
        request: { scopeId: RECENT_NOTES_SCOPE, tags: [], sort: 'modified' },
        capabilities: new Set([MOBILE_CAPABILITIES.NOTES_RECENT_VIEW]),
      });
      expect(fgRequests[2]?.url.searchParams.get('view')).toBe('recent');

      // 4. Explicit `request.serverRecent: false` forces `sort=modified` even when capability is present.
      setCapabilities([MOBILE_CAPABILITIES.NOTES_RECENT_VIEW]);
      await fetches.fetchNotesPage({
        request: {
          scopeId: RECENT_NOTES_SCOPE,
          tags: [],
          sort: 'modified',
          serverRecent: false,
        },
      });
      expect(fgRequests[3]?.url.searchParams.has('view')).toBe(false);
      expect(fgRequests[3]?.url.searchParams.get('sort')).toBe('modified');

      // 5. Folder scope with tags, sort, explicit limit, and background client.
      await fetches.fetchNotesPage({
        request: { scopeId: 'fld_projects', tags: ['work', 'q2'], sort: 'name' },
        limit: 40,
        client: 'background',
      });
      expect(bgRequests).toHaveLength(1);
      expect(bgRequests[0]?.url.searchParams.get('parent_id')).toBe('fld_projects');
      expect(bgRequests[0]?.url.searchParams.get('direct')).toBe('true');
      expect(bgRequests[0]?.url.searchParams.get('sort')).toBe('name');
      expect(bgRequests[0]?.url.searchParams.get('limit')).toBe('40');
      expect(bgRequests[0]?.url.searchParams.getAll('tag')).toEqual(['work', 'q2']);

      // 6. Pinned scope & All Notes scope.
      await fetches.fetchNotesPage({
        request: { scopeId: PINNED_NOTES_SCOPE, tags: [], sort: 'created' },
      });
      expect(fgRequests[4]?.url.searchParams.get('pinned')).toBe('true');
      expect(fgRequests[4]?.url.searchParams.get('sort')).toBe('created');

      await fetches.fetchNotesPage({
        request: { scopeId: ALL_NOTES_SCOPE, tags: [], sort: 'modified' },
      });
      expect(fgRequests[5]?.url.searchParams.has('pinned')).toBe(false);
      expect(fgRequests[5]?.url.searchParams.has('parent_id')).toBe(false);

      // 7. Error propagates as NotesRequestError.
      setHandler(() => jsonResponse({ detail: 'Invalid cursor' }, { status: 422 }));
      await expect(
        fetches.fetchNotesPage({
          request: { scopeId: ALL_NOTES_SCOPE, tags: [], sort: 'modified' },
        }),
      ).rejects.toMatchObject({
        name: 'NotesRequestError',
        status: 422,
        message: 'Invalid cursor',
      });
    });

    it('fetchTags requests sort=count&limit=200, maps path->tag, supports bg client, and surfaces NotesRequestError', async () => {
      const { fetches, fgRequests, bgRequests, setHandler } = await setup();

      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/tags') {
          return jsonResponse(
            {
              items: [
                { path: 'work', count: 8 },
                { path: 'work/q2', count: 3 },
              ],
            },
            { headers: { 'X-Outpost-Latest-Seq': '712' } },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const res = await fetches.fetchTags();
      expect(res.data).toEqual([
        { tag: 'work', count: 8 },
        { tag: 'work/q2', count: 3 },
      ]);
      expect(res.latestSeq).toBe('712');
      expect(res.cacheWrite.status).toBe('none');
      expect(fgRequests[0]?.url.searchParams.get('sort')).toBe('count');
      expect(fgRequests[0]?.url.searchParams.get('limit')).toBe('200');

      await fetches.fetchTags({ client: 'background', limit: 50 });
      expect(bgRequests).toHaveLength(1);
      expect(bgRequests[0]?.url.searchParams.get('limit')).toBe('50');

      setHandler(() => jsonResponse({ title: 'Tags failed' }, { status: 500 }));
      await expect(fetches.fetchTags()).rejects.toMatchObject({
        name: 'NotesRequestError',
        status: 500,
        message: 'Tags failed',
      });
    });
  });

  describe('fetchNote & confirmed 404 atomic eviction + fencing', () => {
    it('writes through into notes_offline_text preserving pinned, MAX(last_opened_ms, openedAtMs), headings, extracting tags via extractNoteTagsFromMarkdown, and supporting writeThrough: false & backgroundCacheWrite', async () => {
      const { env, fetches, setHandler } = await setup();

      // Seed existing pinned Note with higher lastOpenedMs and headings.
      await runNotesFtsTransaction(env.core, async (tx) => {
        await upsertNotesOfflineTextTx(tx, [
          makeOfflineNoteInput({
            noteId: 'nte_pinned',
            pinned: true,
            lastOpenedMs: 5_000,
            headings: [{ level: 1, text: 'Overview' }],
            content: 'Old body',
            etag: 'etag-old',
          }),
        ]);
      });

      const updatedDoc = makeNoteDoc({
        id: 'nte_pinned',
        title: 'Pinned Roadmap',
        content: '---\ntags:\n  - project/q2\n---\n\n# Overview\n\nShip #mobile and `#not-a-tag`',
        etag: 'etag-v2',
        modified_at: '2026-04-13T10:00:00.000Z',
      });
      const skipCacheDoc = makeNoteDoc({
        id: 'nte_no_cache',
        content: 'Server only #ephemeral',
      });
      const bgWriteDoc = makeNoteDoc({
        id: 'nte_bg_write',
        content: 'Background cached #async',
      });

      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/nte_pinned') {
          return jsonResponse(updatedDoc, { headers: { 'X-Outpost-Latest-Seq': '801' } });
        }
        if (url.pathname === '/api/v1/notes/nte_no_cache') {
          return jsonResponse(skipCacheDoc);
        }
        if (url.pathname === '/api/v1/notes/nte_bg_write') {
          return jsonResponse(bgWriteDoc);
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Write-through with smaller openedAtMs preserves existing pinned=true & lastOpenedMs=5000.
      const res1 = await fetches.fetchNote({ noteId: 'nte_pinned', openedAtMs: 2_000 });
      expect(res1.data).toEqual(updatedDoc);
      expect(res1.latestSeq).toBe('801');
      expect(res1.cacheWrite.committed).toBe(true);
      expect(res1.cacheWrite.writtenCount).toBe(1);

      const stored1 = await readNoteFromStore(env.core, 'nte_pinned');
      expect(stored1).toMatchObject({
        noteId: 'nte_pinned',
        title: 'Pinned Roadmap',
        pinned: true,
        lastOpenedMs: 5_000,
        etag: 'etag-v2',
        headings: [{ level: 1, text: 'Overview' }],
        tags: ['project/q2', 'mobile'],
      });

      // 2. Subsequent fetch with larger openedAtMs advances last_opened_ms monotonically.
      await fetches.fetchNote({ noteId: 'nte_pinned', openedAtMs: 9_500 });
      expect((await readNoteFromStore(env.core, 'nte_pinned'))?.lastOpenedMs).toBe(9_500);

      // 3. writeThrough: false returns NoteDocument without writing to notes_offline_text.
      const noCacheRes = await fetches.fetchNote({
        noteId: 'nte_no_cache',
        writeThrough: false,
      });
      expect(noCacheRes.data).toEqual(skipCacheDoc);
      expect(noCacheRes.cacheWrite.status).toBe('none');
      expect(noCacheRes.cacheWrite.committed).toBe(false);
      expect(await readNoteFromStore(env.core, 'nte_no_cache')).toBeNull();

      // 4. backgroundCacheWrite: true schedules asynchronously and lands after queue.drain().
      const bgRes = await fetches.fetchNote({
        noteId: 'nte_bg_write',
        openedAtMs: 4_000,
        backgroundCacheWrite: true,
      });
      expect(bgRes.data).toEqual(bgWriteDoc);
      expect(bgRes.cacheWrite.status).toBe('scheduled');
      await env.core.queue.drain();
      expect(await readNoteFromStore(env.core, 'nte_bg_write')).toMatchObject({
        noteId: 'nte_bg_write',
        tags: ['async'],
        lastOpenedMs: 4_000,
      });

      // 5. Moving a Note out of a Note Folder (`in_note_folder: false`) clears stale folder fields.
      setHandler(() =>
        jsonResponse(
          makeNoteDoc({
            id: 'nte_pinned',
            path: '/Loose.md',
            in_note_folder: false,
            rel_path: undefined,
            parent_id: undefined,
            note_folder_id: undefined,
            content: 'Moved outside Notes folder #standalone',
          }),
        ),
      );
      await fetches.fetchNote({ noteId: 'nte_pinned' });
      expect(await readNoteFromStore(env.core, 'nte_pinned')).toMatchObject({
        noteId: 'nte_pinned',
        inNoteFolder: false,
        relPath: '',
        parentId: null,
        noteFolderId: null,
        pinned: true,
        tags: ['standalone'],
      });

      // Verify FTS5 trigger indexed the updated content atomically.
      const ftsRow = await env.cache.withDatabase((db) =>
        db.getFirst<{ readonly cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM notes_search_fts WHERE notes_search_fts MATCH 'standalone'",
        ),
      );
      expect(ftsRow?.cnt).toBe(1);

      // 6. Empty noteId throws NotesRequestError(400).
      await expect(fetches.fetchNote({ noteId: '   ' })).rejects.toMatchObject({
        name: 'NotesRequestError',
        status: 400,
      });
    });

    it('enforces maxBytes LRU eviction on write-through (never-opened oldest first) and NEVER fences LRU-evicted Notes', async () => {
      const { env, fetches, writeOrder, setHandler } = await setup({ maxBytes: 40 });

      await runNotesFtsTransaction(env.core, async (tx) => {
        await upsertNotesOfflineTextTx(tx, [
          makeOfflineNoteInput({
            noteId: 'nte_never_opened',
            content: '12345678901234567890', // 20 bytes
            modifiedAt: '2026-04-01T00:00:00.000Z',
            lastOpenedMs: 0,
          }),
          makeOfflineNoteInput({
            noteId: 'nte_recent_open',
            content: 'abcdefghijabcdefghij', // 20 bytes
            modifiedAt: '2026-04-01T00:00:00.000Z',
            lastOpenedMs: 5_000,
          }),
        ]);
      });

      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/nte_incoming') {
          return jsonResponse(
            makeNoteDoc({
              id: 'nte_incoming',
              content: 'zzzzzzzzzzzzzzzzzzzz', // 20 bytes -> total 60 > 40 cap
            }),
          );
        }
        if (url.pathname === '/api/v1/notes/nte_never_opened') {
          return jsonResponse(
            makeNoteDoc({
              id: 'nte_never_opened',
              content: 'short', // 5 bytes
            }),
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const preToken = env.core.fences.captureFetchToken();
      const res = await fetches.fetchNote({ noteId: 'nte_incoming', openedAtMs: 8_000 });
      expect(res.cacheWrite.committed).toBe(true);
      expect(res.cacheWrite.evictedIds).toEqual(['nte_never_opened']);

      expect(await readNoteFromStore(env.core, 'nte_never_opened')).toBeNull();
      expect(await readNoteFromStore(env.core, 'nte_recent_open')).not.toBeNull();
      expect(await readNoteFromStore(env.core, 'nte_incoming')).not.toBeNull();

      // LRU eviction MUST NOT fence evicted IDs: even a pre-existing token is unfenced and re-opening works!
      expect(env.core.fences.isIdFenced('notes', 'nte_never_opened', preToken)).toBe(false);
      const reopened = await fetches.fetchNote({
        noteId: 'nte_never_opened',
        fenceToken: preToken,
        maxBytes: 100,
      });
      expect(reopened.cacheWrite.committed).toBe(true);
      expect(await readNoteFromStore(env.core, 'nte_never_opened')).not.toBeNull();

      // If the fetched Note itself is immediately evicted by maxBytes (e.g. never-opened body exceeds cap),
      // report writtenCount: 0 alongside evictedIds, do not fence it, leave any prior `'notes'` fence
      // intact, and do not bump writeOrder.
      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/nte_oversized') {
          return jsonResponse(
            makeNoteDoc({
              id: 'nte_oversized',
              content: 'x'.repeat(80),
            }),
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });
      const preDeleteOversizedToken = env.core.fences.captureFetchToken();
      env.core.fences.fenceId('notes', 'nte_oversized');
      const postDeleteOversizedToken = env.core.fences.captureFetchToken();
      const oversizedRes = await fetches.fetchNote({
        noteId: 'nte_oversized',
        maxBytes: 40,
        fenceToken: postDeleteOversizedToken,
      });
      expect(oversizedRes.cacheWrite.committed).toBe(true);
      expect(oversizedRes.cacheWrite.writtenCount).toBe(0);
      expect(oversizedRes.cacheWrite.evictedIds).toContain('nte_oversized');
      expect(await readNoteFromStore(env.core, 'nte_oversized')).toBeNull();
      // Immediately LRU-evicted fetch must NOT supersede the prior delete fence or bump writeOrder.
      expect(env.core.fences.isIdFenced('notes', 'nte_oversized', preDeleteOversizedToken)).toBe(
        true,
      );
      expect(env.core.fences.isIdFenced('notes', 'nte_oversized', postDeleteOversizedToken)).toBe(
        false,
      );
      expect(writeOrder.getCommittedToken('nte_oversized')).toBeUndefined();
    });

    it('on confirmed single-Note HTTP 404: synchronously fences notes before eviction finishes, atomically evicts recent_opened_items + notes_offline_text, and throws NotesRequestError(404)', async () => {
      const { env, fetches, setHandler } = await setup();

      await runNotesFtsTransaction(env.core, async (tx) => {
        await upsertNotesOfflineTextTx(tx, [
          makeOfflineNoteInput({ noteId: 'nte_gone', content: 'Doomed note' }),
          makeOfflineNoteInput({ noteId: 'nte_keep', content: 'Surviving note' }),
        ]);
        await tx.run(
          `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, subtitle, route, metadata_json, opened_at)
           VALUES ('notes:nte_gone', 'notes', 'nte_gone', 'Doomed', '/Notes/nte_gone.md', '/notes/nte_gone', NULL, '2026-04-10T12:00:00.000Z'),
                  ('notes:nte_keep', 'notes', 'nte_keep', 'Keep', '/Notes/nte_keep.md', '/notes/nte_keep', NULL, '2026-04-10T12:00:00.000Z'),
                  ('drive:nte_gone', 'drive', 'nte_gone', 'Drive mirror', '/Notes/nte_gone.md', '/drive/nte_gone', NULL, '2026-04-10T12:00:00.000Z')`,
        );
      });

      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/nte_gone') {
          return jsonResponse({ detail: 'Note not found' }, { status: 404 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const pre404Token = env.core.fences.captureFetchToken();

      // Hold the FTS lane so we can observe synchronous fencing BEFORE SQLite eviction finishes!
      const ftsEntered = createDeferred<void>();
      const ftsRelease = createDeferred<void>();
      const holdLane = serializeCacheFtsWrite(env.cache, async () => {
        ftsEntered.resolve();
        await ftsRelease.promise;
      });
      await ftsEntered.promise;

      const fetch404Promise = fetches.fetchNote({ noteId: 'nte_gone', writeThrough: false });
      await flushMicrotasks(20);

      // Fence MUST already be active synchronously while SQLite eviction awaits the FTS lane.
      expect(env.core.fences.isIdFenced('notes', 'nte_gone', pre404Token)).toBe(true);
      expect(env.core.fences.isIdFenced('notes', 'nte_keep', pre404Token)).toBe(false);

      // Release FTS lane so atomic eviction commits.
      ftsRelease.resolve();
      await holdLane;

      await expect(fetch404Promise).rejects.toMatchObject({
        name: 'NotesRequestError',
        status: 404,
        message: 'Note not found',
      });

      // Verify notes_offline_text, notes_search_fts, and notes recent_opened_items were atomically evicted.
      expect(await readNoteFromStore(env.core, 'nte_gone')).toBeNull();
      expect(await readNoteFromStore(env.core, 'nte_keep')).not.toBeNull();
      const ftsGone = await env.cache.withDatabase((db) =>
        db.getFirst<{ readonly cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM notes_search_fts WHERE notes_search_fts MATCH 'Doomed'",
        ),
      );
      expect(ftsGone?.cnt).toBe(0);
      const recents = await env.cache.withDatabase((db) =>
        db.getAll<{ readonly item_key: string }>(
          'SELECT item_key FROM recent_opened_items ORDER BY item_key ASC',
        ),
      );
      expect(recents.map((r) => r.item_key)).toEqual(['drive:nte_gone', 'notes:nte_keep']);

      // 404 with transient disk-full during eviction: still fences synchronously, notifies onDiskFull, and throws 404.
      env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/nte_keep') {
          return jsonResponse({ detail: 'Deleted on server' }, { status: 404 });
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });
      await expect(fetches.fetchNote({ noteId: 'nte_keep' })).rejects.toMatchObject({
        name: 'NotesRequestError',
        status: 404,
        message: 'Deleted on server',
      });
      expect(env.core.fences.isIdFenced('notes', 'nte_keep', pre404Token)).toBe(true);
      expect(env.diskFullErrors).toHaveLength(1);

      // Non-404 errors (e.g. 403 / 500) must NOT evict or fence cached Notes!
      await runNotesFtsTransaction(env.core, async (tx) => {
        await upsertNotesOfflineTextTx(tx, [
          makeOfflineNoteInput({ noteId: 'nte_forbid', content: 'Forbidden note' }),
        ]);
      });
      const pre403Token = env.core.fences.captureFetchToken();
      setHandler(() => jsonResponse({ detail: 'Forbidden' }, { status: 403 }));
      await expect(fetches.fetchNote({ noteId: 'nte_forbid' })).rejects.toMatchObject({
        name: 'NotesRequestError',
        status: 403,
        message: 'Forbidden',
      });
      expect(await readNoteFromStore(env.core, 'nte_forbid')).not.toBeNull();
      expect(env.core.fences.isIdFenced('notes', 'nte_forbid', pre403Token)).toBe(false);
    });

    it('guards fetchNote writes and delayed 404s with fences, per-ID write-order epochs, rebuild generation, and disk-full/error containment', async () => {
      const { env, fetches, backgroundErrors, setHandler } = await setup();

      // 1. Stale in-flight fetchNote must not resurrect a fenced Note; post-fence fetch supersedes fence ONLY after commit.
      const staleGate = createDeferred<Response>();
      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/nte_race') {
          return staleGate.promise;
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      const staleFetch = fetches.fetchNote({ noteId: 'nte_race' });
      await flushMicrotasks();
      env.core.fences.fenceId('notes', 'nte_race');

      staleGate.resolve(jsonResponse(makeNoteDoc({ id: 'nte_race', content: 'Stale body' })));
      const staleRes = await staleFetch;
      expect(staleRes.cacheWrite.committed).toBe(false);
      expect(staleRes.cacheWrite.fencedDroppedCount).toBe(1);
      expect(staleRes.cacheWrite.droppedByFence).toBe(true);
      expect(await readNoteFromStore(env.core, 'nte_race')).toBeNull();
      expect(env.core.fences.sizeForApp('notes')).toBe(1);

      // Post-fence fetch whose tx fails on disk-full does NOT supersede fence.
      setHandler(() =>
        jsonResponse(makeNoteDoc({ id: 'nte_race', content: 'Restored v2', etag: 'etag-r2' })),
      );
      env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
      const dfRes = await fetches.fetchNote({ noteId: 'nte_race' });
      expect(dfRes.data.content).toBe('Restored v2');
      expect(dfRes.cacheWrite.committed).toBe(false);
      expect(dfRes.cacheWrite.skipReason).toBe('disk_full');
      expect(env.core.fences.sizeForApp('notes')).toBe(1);

      // Post-fence fetch that commits cleanly supersedes the fence.
      const restoredRes = await fetches.fetchNote({ noteId: 'nte_race' });
      expect(restoredRes.cacheWrite.committed).toBe(true);
      expect((await readNoteFromStore(env.core, 'nte_race'))?.content).toBe('Restored v2');
      expect(env.core.fences.sizeForApp('notes')).toBe(0);

      // 2. Older in-flight fetchNote (200 OR 404) never overwrites or evicts a newer committed write.
      const older200Gate = createDeferred<Response>();
      const older404Gate = createDeferred<Response>();
      let calls = 0;
      setHandler(() => {
        calls += 1;
        if (calls === 1) return older200Gate.promise;
        if (calls === 2) return older404Gate.promise;
        return jsonResponse(makeNoteDoc({ id: 'nte_race', content: 'Newest v3', etag: 'etag-r3' }));
      });

      const older200Promise = fetches.fetchNote({ noteId: 'nte_race' });
      const older404Promise = fetches.fetchNote({ noteId: 'nte_race' });
      await flushMicrotasks();

      const newestRes = await fetches.fetchNote({ noteId: 'nte_race' });
      expect(newestRes.cacheWrite.committed).toBe(true);

      older200Gate.resolve(
        jsonResponse(makeNoteDoc({ id: 'nte_race', content: 'Old v1', etag: 'etag-r1' })),
      );
      const older200Res = await older200Promise;
      expect(older200Res.cacheWrite.committed).toBe(false);
      expect(older200Res.cacheWrite.staleDroppedCount).toBe(1);
      expect((await readNoteFromStore(env.core, 'nte_race'))?.content).toBe('Newest v3');

      const postNewestToken = env.core.fences.captureFetchToken();
      older404Gate.resolve(jsonResponse({ detail: 'Stale 404' }, { status: 404 }));
      await expect(older404Promise).rejects.toMatchObject({ status: 404 });
      expect((await readNoteFromStore(env.core, 'nte_race'))?.content).toBe('Newest v3');
      expect(env.core.fences.isIdFenced('notes', 'nte_race', postNewestToken)).toBe(false);

      // 3. Rebuild generation overtake discards pre-rebuild write cleanly, while a post-rebuild 404
      // still fences 'notes' in memory without running a stale-generation SQLite eviction.
      const rebuildGate = createDeferred<Response>();
      const rebuild404Gate = createDeferred<Response>();
      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/nte_rebuild') {
          return rebuildGate.promise;
        }
        if (url.pathname === '/api/v1/notes/nte_rebuild_404') {
          return rebuild404Gate.promise;
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });
      const preRebuildPromise = fetches.fetchNote({ noteId: 'nte_rebuild' });
      const preRebuild404Promise = fetches.fetchNote({ noteId: 'nte_rebuild_404' });
      await flushMicrotasks();
      await env.cache.rebuild();

      // Capture a post-rebuild token simulating an in-flight post-rebuild hydration before 404 lands.
      const postRebuildHydrationToken = env.core.fences.captureFetchToken();
      await runNotesFtsTransaction(env.core, async (tx) => {
        await upsertNotesOfflineTextTx(tx, [
          makeOfflineNoteInput({ noteId: 'nte_rebuild_404', content: 'Post-rebuild row' }),
        ]);
      });

      rebuildGate.resolve(jsonResponse(makeNoteDoc({ id: 'nte_rebuild', content: 'Pre-rebuild' })));
      const preRebuildRes = await preRebuildPromise;
      expect(preRebuildRes.cacheWrite.committed).toBe(false);
      expect(preRebuildRes.cacheWrite.skipReason).toBe('stale_generation');
      expect(await readNoteFromStore(env.core, 'nte_rebuild')).toBeNull();

      rebuild404Gate.resolve(jsonResponse({ detail: 'Deleted' }, { status: 404 }));
      await expect(preRebuild404Promise).rejects.toMatchObject({ status: 404 });
      // Memory fence IS active to block older post-rebuild hydration, while stale-generation SQLite eviction skipped.
      expect(
        env.core.fences.isIdFenced('notes', 'nte_rebuild_404', postRebuildHydrationToken),
      ).toBe(true);
      expect(await readNoteFromStore(env.core, 'nte_rebuild_404')).not.toBeNull();

      // 4. Non-disk-full SQLite failure during write-through is contained and forwarded to onBackgroundError.
      setHandler(() => jsonResponse(makeNoteDoc({ id: 'nte_err', content: 'Valid server copy' })));
      env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));
      const errRes = await fetches.fetchNote({ noteId: 'nte_err' });
      expect(errRes.data.content).toBe('Valid server copy');
      expect(errRes.cacheWrite.status).toBe('failed');
      expect(errRes.cacheWrite.committed).toBe(false);
      expect(backgroundErrors).toHaveLength(1);
    });
  });

  describe('fetchScratchpad', () => {
    it('fetches GET /api/v1/notes/scratchpad, persists notes.scratchpad.document, prevents slow GET from overwriting a newer committed save, and handles rebuild/disk-full/errors', async () => {
      const { env, fetches, writeOrder, bgRequests, backgroundErrors, setHandler } = await setup();

      const slowGetGate = createDeferred<Response>();
      let calls = 0;

      setHandler((url) => {
        if (url.pathname === '/api/v1/notes/scratchpad') {
          calls += 1;
          if (calls === 1) {
            return jsonResponse(
              {
                content: 'Initial server scratchpad',
                etag: '"sp-1"',
                updated_at: '2026-04-12T08:00:00.000Z',
              } satisfies ScratchpadDocument,
              { headers: { 'X-Outpost-Latest-Seq': '901' } },
            );
          }
          if (calls === 2) {
            return slowGetGate.promise;
          }
          return jsonResponse(
            {
              content: 'Fresh server scratchpad v3',
              etag: '"sp-3"',
              updated_at: '2026-04-12T12:00:00.000Z',
            } satisfies ScratchpadDocument,
            { headers: { 'X-Outpost-Latest-Seq': '903' } },
          );
        }
        throw new Error(`Unexpected URL: ${url.toString()}`);
      });

      // 1. Initial foreground fetch persists envelope cleanly.
      const res1 = await fetches.fetchScratchpad();
      expect(res1.data).toEqual({
        content: 'Initial server scratchpad',
        etag: '"sp-1"',
        updated_at: '2026-04-12T08:00:00.000Z',
      });
      expect(res1.latestSeq).toBe('901');
      expect(res1.cacheWrite.committed).toBe(true);
      expect(res1.cacheWrite.writtenCount).toBe(1);
      expect(await readScratchpadFromStore(env.core)).toEqual(res1.data);

      // 2. Start slow background GET (captures pre-request token BEFORE save).
      const slowGetPromise = fetches.fetchScratchpad({ client: 'background' });
      await flushMicrotasks();
      expect(bgRequests).toHaveLength(1);

      // 3. Newer Scratchpad save commits through writeScratchpadInStore while GET is in flight.
      const newerSaveDoc: ScratchpadDocument = {
        content: 'Newer committed save v2',
        etag: '"sp-2"',
        updated_at: '2026-04-12T09:00:00.000Z',
      };
      const saveOutcome = await writeScratchpadInStore(
        { core: env.core, writeOrder },
        newerSaveDoc,
      );
      expect(saveOutcome.ok).toBe(true);
      expect(saveOutcome.written).toBe(true);
      expect(await readScratchpadFromStore(env.core)).toEqual(newerSaveDoc);

      // 4. Slow GET resolves with older content -> metadata write-order guard rejects overwrite!
      slowGetGate.resolve(
        jsonResponse({
          content: 'Stale GET response v1',
          etag: '"sp-1"',
          updated_at: '2026-04-12T08:00:00.000Z',
        } satisfies ScratchpadDocument),
      );
      const slowRes = await slowGetPromise;
      expect(slowRes.data.content).toBe('Stale GET response v1');
      expect(slowRes.cacheWrite.committed).toBe(false);
      expect(slowRes.cacheWrite.status).toBe('skipped');
      expect(slowRes.cacheWrite.staleDroppedCount).toBe(1);
      expect(await readScratchpadFromStore(env.core)).toEqual(newerSaveDoc);

      // 5. Newer GET started after the save commits cleanly.
      const res3 = await fetches.fetchScratchpad();
      expect(res3.cacheWrite.committed).toBe(true);
      expect(res3.latestSeq).toBe('903');
      expect(await readScratchpadFromStore(env.core)).toEqual({
        content: 'Fresh server scratchpad v3',
        etag: '"sp-3"',
        updated_at: '2026-04-12T12:00:00.000Z',
      });

      // 6. Rebuild generation discard prevents pre-rebuild GET from landing in rebuilt DB.
      const rebuildGate = createDeferred<Response>();
      setHandler(() => rebuildGate.promise);
      const preRebuildPromise = fetches.fetchScratchpad();
      await flushMicrotasks();
      await env.cache.rebuild();
      rebuildGate.resolve(
        jsonResponse({
          content: 'Pre-rebuild scratchpad',
          etag: '"sp-old"',
        } satisfies ScratchpadDocument),
      );
      const preRebuildRes = await preRebuildPromise;
      expect(preRebuildRes.cacheWrite.committed).toBe(false);
      expect(preRebuildRes.cacheWrite.skipReason).toBe('stale_generation');
      expect(await readScratchpadFromStore(env.core)).toBeNull();

      // 7. Disk-full containment returns server doc without crashing and trips guard.
      const guard = createDiskFullGuard();
      setHandler(() =>
        jsonResponse({
          content: 'Disk-full safe scratchpad',
          etag: '"sp-df"',
        } satisfies ScratchpadDocument),
      );
      env.sqlite.failNextTransaction(new Error('SQLITE_FULL: database or disk is full'));
      const dfRes = await fetches.fetchScratchpad({ diskFullGuard: guard });
      expect(dfRes.data.content).toBe('Disk-full safe scratchpad');
      expect(dfRes.cacheWrite.committed).toBe(false);
      expect(dfRes.cacheWrite.skipReason).toBe('disk_full');
      expect(guard.isDiskFull()).toBe(true);

      // 8. backgroundCacheWrite: true schedules asynchronously and persists on drain.
      const bgSpRes = await fetches.fetchScratchpad({ backgroundCacheWrite: true });
      expect(bgSpRes.cacheWrite.status).toBe('scheduled');
      await env.core.queue.drain();
      expect((await readScratchpadFromStore(env.core))?.content).toBe('Disk-full safe scratchpad');

      // 9. Non-disk-full SQLite error is contained and reported to onBackgroundError.
      env.sqlite.failNextTransaction(new Error('SQLITE_BUSY: database is locked'));
      const errRes = await fetches.fetchScratchpad();
      expect(errRes.data.content).toBe('Disk-full safe scratchpad');
      expect(errRes.cacheWrite.status).toBe('failed');
      expect(backgroundErrors).toHaveLength(1);

      // 10. HTTP failure throws NotesRequestError.
      setHandler(() => jsonResponse({ detail: 'Scratchpad unavailable' }, { status: 503 }));
      await expect(fetches.fetchScratchpad()).rejects.toMatchObject({
        name: 'NotesRequestError',
        status: 503,
        message: 'Scratchpad unavailable',
      });
    });
  });
});
