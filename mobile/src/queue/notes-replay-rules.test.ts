import { createOutpostClient } from '@outpost/api-client';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import { openCacheDatabase } from '../storage/cache-db';
import { createDiskFullGuard } from '../storage/disk-full';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { createStoreCoreBundle, type StoreCoreBundle } from '../stores/core';
import { createNotesReadThroughStore, type NotesReadThroughStore } from '../stores/notes';
import {
  createNotesQueueHarness,
  json,
  problem,
  type FetchHandler,
  type NotesQueueHarness,
} from './notes-queue-test-harness';
import {
  NOTE_PENDING_ACTIONS,
  NOTE_QUEUE_ERROR_CODES,
  SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS,
  confirmExpiredScratchpadAppend,
  enqueueNoteCreate,
  enqueueNoteDelete,
  enqueueNotePin,
  enqueueNoteRetitle,
  enqueueNoteSave,
  enqueueScratchpadAppend,
  enqueueScratchpadSave,
  isHeldScratchpadAppend24hItem,
  resolveNoteConflictOverwrite,
} from './notes-replay-rules';

interface StoreBackedNotesQueueHarness {
  readonly harness: NotesQueueHarness;
  readonly notesStore: NotesReadThroughStore;
  readonly core: StoreCoreBundle;
  readonly storeRequests: { readonly url: string; readonly method: string }[];
  readonly setFetchHandler: (handler: FetchHandler) => void;
  readonly cleanup: () => Promise<void>;
}

async function createStoreBackedNotesQueueHarness(options?: {
  readonly capabilities?: readonly string[];
  readonly wrapNotesStore?: (store: NotesReadThroughStore) => NotesReadThroughStore;
}): Promise<StoreBackedNotesQueueHarness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-replay-store-'));
  const { store: cacheStore } = await openCacheDatabase({
    dbPath: path.join(dir, 'cache.db'),
    driver: createNodeSqliteDriver(),
  });
  const core = createStoreCoreBundle({
    storage: { cache: cacheStore },
    createDiskFullGuard,
    registerSessionTeardown: () => () => undefined,
  });

  let fetchHandler: FetchHandler = () => problem(500, 'unexpected_request');
  const storeRequests: { readonly url: string; readonly method: string }[] = [];
  const storeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    storeRequests.push({ url, method });
    return fetchHandler(new URL(url).pathname, method);
  }) as typeof fetch;

  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    fetch: storeFetch,
  });
  const baseNotesStore = createNotesReadThroughStore({
    core,
    apiClient,
    backgroundApiClient: apiClient,
    ...(options?.capabilities !== undefined
      ? { getCapabilities: () => options.capabilities }
      : {}),
  });
  const notesStore = options?.wrapNotesStore
    ? options.wrapNotesStore(baseNotesStore)
    : baseNotesStore;

  const harness = await createNotesQueueHarness({
    notesStore,
    ...(options?.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
  });
  harness.setFetchHandler((pathname, method) => fetchHandler(pathname, method));

  return {
    harness,
    notesStore,
    core,
    storeRequests,
    setFetchHandler: (next) => {
      fetchHandler = next;
    },
    cleanup: async () => {
      await harness.cleanup();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('Notes replay rules', () => {
  it('replays two chained offline Scratchpad edits without a false conflict against its own first edit', async () => {
    const harness = await createNotesQueueHarness();
    try {
      let serverContent = 'Loaded text';
      let serverEtag = '"s1"';
      harness.setFetchHandler((pathname, method) => {
        if (pathname !== '/api/v1/notes/scratchpad') {
          return problem(500, 'unexpected_request');
        }
        if (method === 'GET') {
          return json({ content: serverContent, etag: serverEtag }, 200, {
            ETag: serverEtag,
          });
        }
        const sent = harness.requests.at(-1)!;
        if (sent.ifMatch !== serverEtag) {
          return problem(412, 'precondition_failed');
        }
        serverContent = (sent.body as { content: string }).content;
        serverEtag = `"s${Number(serverEtag.slice(2, -1)) + 1}"`;
        return json({ content: serverContent, etag: serverEtag }, 200, {
          ETag: serverEtag,
        });
      });
      // The editor only knows the ETag it loaded; both edits queue while offline.
      await enqueueScratchpadSave(harness.engine, {
        ifMatch: '"s1"',
        content: 'First edit',
      });
      await enqueueScratchpadSave(harness.engine, {
        ifMatch: '"s1"',
        content: 'Second edit',
      });

      const snapshot = await harness.engine.flush();
      expect(snapshot.counts.total).toBe(0);
      expect(serverContent).toBe('Second edit');
    } finally {
      await harness.cleanup();
    }
  });

  it('keeps a loaded ETag for a Note edit queued behind a Pin, which never changes the ETag', async () => {
    const harness = await createNotesQueueHarness();
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_1/pin' && method === 'PUT') {
          return new Response(null, { status: 204 });
        }
        if (pathname === '/api/v1/notes/nte_1' && method === 'PUT') {
          return json({ id: 'nte_1', etag: '"e2"', content: 'Edited' }, 200, {
            ETag: '"e2"',
          });
        }
        return problem(500, 'unexpected_request');
      });
      await enqueueNotePin(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
        pinned: true,
      });
      const save = await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
        ifMatch: '"e1"',
        content: 'Edited',
      });
      expect(save.ifMatch).toBe('"e1"');

      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(
        harness.requests.find((req) => req.method === 'PUT' && req.url.endsWith('/nte_1'))?.ifMatch,
      ).toBe('"e1"');
    } finally {
      await harness.cleanup();
    }
  });

  it('parks a rename whose 412 it cannot explain instead of overwriting a rename made elsewhere', async () => {
    const harness = await createNotesQueueHarness();
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_1' && method === 'PATCH') {
          return problem(412, 'precondition_failed');
        }
        if (pathname === '/api/v1/notes/nte_1' && method === 'GET') {
          return json(
            {
              id: 'nte_1',
              etag: '"e9"',
              title: 'Renamed on laptop',
              content: 'x',
            },
            200,
            {
              ETag: '"e9"',
            },
          );
        }
        return problem(500, 'unexpected_request');
      });
      // No baseTitle: the device can't prove the title is still the one it started from.
      const rename = await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
        ifMatch: '"e1"',
        title: 'Renamed on phone',
      });

      await harness.engine.flush();
      const item = harness.engine.getSnapshot().items.find((row) => row.id === rename.id);
      expect(item?.status).toBe('conflict');
      expect(item?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.RETITLE_CONFLICT);
      expect(harness.requests.filter((req) => req.method === 'PATCH')).toHaveLength(1);
    } finally {
      await harness.cleanup();
    }
  });

  it('treats a rename the server already shows (ignoring the .md suffix) as done', async () => {
    const harness = await createNotesQueueHarness();
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_1' && method === 'PATCH') {
          return problem(412, 'precondition_failed');
        }
        if (pathname === '/api/v1/notes/nte_1' && method === 'GET') {
          return json({ id: 'nte_1', etag: '"e9"', title: 'Trip', content: 'x' }, 200, {
            ETag: '"e9"',
          });
        }
        return problem(500, 'unexpected_request');
      });
      await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
        ifMatch: '"e1"',
        title: 'Trip.md',
        baseTitle: 'Old',
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('starts the delete over when the S3 Trash job record is gone (404)', async () => {
    const harness = await createNotesQueueHarness();
    try {
      let trashPosts = 0;
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/drive/trash/impact') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (pathname === '/api/v1/drive/trash' && method === 'POST') {
          trashPosts += 1;
          // First attempt queues a job; once restarted, the Note is already in Trash.
          return trashPosts === 1
            ? json({ job_id: 'job_pruned' }, 202, {
                Location: '/api/v1/jobs/job_pruned',
              })
            : problem(404, 'not_found');
        }
        if (pathname === '/api/v1/jobs/job_pruned') {
          return problem(404, 'not_found');
        }
        return problem(500, 'unexpected_request');
      });
      await enqueueNoteDelete(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(trashPosts).toBe(2);
      expect(
        harness.requests.filter((req) => req.url.endsWith('/api/v1/jobs/job_pruned')),
      ).toHaveLength(1);
    } finally {
      await harness.cleanup();
    }
  });

  it('keeps polling the stored S3 job after a token refresh instead of sending a second Trash request', async () => {
    const harness = await createNotesQueueHarness();
    try {
      let trashPosts = 0;
      let jobPolls = 0;
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/drive/trash/impact') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (pathname === '/api/v1/drive/trash' && method === 'POST') {
          trashPosts += 1;
          return json({ job_id: 'job_1' }, 202, {
            Location: '/api/v1/jobs/job_1',
          });
        }
        if (pathname === '/api/v1/jobs/job_1') {
          jobPolls += 1;
          return jobPolls === 1
            ? problem(401, 'unauthorized')
            : json({ id: 'job_1', status: 'succeeded' });
        }
        return problem(500, 'unexpected_request');
      });
      await enqueueNoteDelete(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(trashPosts).toBe(1);
      expect(jobPolls).toBe(2);
    } finally {
      await harness.cleanup();
    }
  });

  it('replays a queued Scratchpad append within 24 hours with its persisted Idempotency-Key (#1241)', async () => {
    const harness = await createNotesQueueHarness({
      capabilities: [MOBILE_CAPABILITIES.SCRATCHPAD_APPEND],
    });
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/scratchpad/append' && method === 'POST') {
          return json({ content: 'Existing\nShared link', etag: '"sp2"' }, 200, { ETag: '"sp2"' });
        }
        return problem(500, 'unexpected_request');
      });

      const key = '550e8400-e29b-41d4-a716-446655440000';
      await enqueueScratchpadAppend(harness.engine, {
        text: 'Shared link',
        idempotencyKey: key,
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(harness.requests).toHaveLength(1);
      expect(harness.requests[0]).toEqual(
        expect.objectContaining({
          method: 'POST',
          idempotencyKey: key,
          body: { text: 'Shared link' },
        }),
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('enforces the 24-hour confirmation rule on queued Scratchpad appends and replays only after explicit user confirmation (#1241)', async () => {
    const harness = await createNotesQueueHarness({
      capabilities: [MOBILE_CAPABILITIES.SCRATCHPAD_APPEND],
    });
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/scratchpad/append' && method === 'POST') {
          return json({ content: 'Existing\nOld shared note', etag: '"sp3"' }, 200, {
            ETag: '"sp3"',
          });
        }
        return problem(500, 'unexpected_request');
      });

      // Case 1: Queued and then sits offline for >= 24 hours before flushing.
      const agedInQueue = await enqueueScratchpadAppend(harness.engine, {
        text: 'Old shared note',
        idempotencyKey: '550e8400-e29b-41d4-a716-446655440001',
      });
      harness.advanceMs(SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS);

      const heldSnap = await harness.engine.flush();
      expect(harness.requests).toHaveLength(0);
      const heldRecord = heldSnap.items.find((row) => row.id === agedInQueue.id);
      expect(heldRecord?.status).toBe('waiting_user');
      expect(heldRecord?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_APPEND_EXPIRED_24H);
      expect(heldRecord ? isHeldScratchpadAppend24hItem(heldRecord) : false).toBe(true);

      // Explicit user confirmation allows replay immediately.
      await confirmExpiredScratchpadAppend(harness.engine, agedInQueue.id, harness.nowIso());
      const flushedSnap = await harness.engine.flush();
      expect(flushedSnap.counts.total).toBe(0);
      expect(harness.requests).toHaveLength(1);
      expect(harness.requests[0]?.body).toEqual({ text: 'Old shared note' });

      // Case 2: Captured in Share Extension >= 24h earlier before foreground ingestion.
      const staleCapturedAt = new Date(
        Date.parse(harness.nowIso()) - SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS - 60_000,
      ).toISOString();
      const staleCapture = await enqueueScratchpadAppend(harness.engine, {
        text: 'Stale share capture',
        capturedAt: staleCapturedAt,
        idempotencyKey: '550e8400-e29b-41d4-a716-446655440002',
      });
      const heldStaleSnap = await harness.engine.flush();
      expect(harness.requests).toHaveLength(1);
      const staleRow = heldStaleSnap.items.find((row) => row.id === staleCapture.id);
      expect(staleRow?.status).toBe('waiting_user');
      expect(staleRow?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_APPEND_EXPIRED_24H);
    } finally {
      await harness.cleanup();
    }
  });

  it('holds Scratchpad append as capability_required when the server lacks scratchpad_append (#1241)', async () => {
    const harness = await createNotesQueueHarness({
      capabilities: [],
    });
    try {
      const queued = await enqueueScratchpadAppend(harness.engine, {
        text: 'Needs 1.0.5',
      });
      const snap = await harness.engine.flush();
      expect(harness.requests).toHaveLength(0);
      const item = snap.items.find((row) => row.id === queued.id);
      expect(item?.status).toBe('waiting_user');
      expect(item?.lastErrorCode).toBe(
        NOTE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_SCRATCHPAD_APPEND,
      );
      expect(item?.lastError).toMatch(/1\.0\.5/);
    } finally {
      await harness.cleanup();
    }
  });

  it('silently 3-way merges non-overlapping offline Note edits on 412, writes through to notesStore, and chains trailing saves without clobbering remote lines (#1331)', async () => {
    const ctx = await createStoreBackedNotesQueueHarness();
    const { harness, notesStore } = ctx;
    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_merge',
          title: 'Plan',
          name: 'Plan.md',
          path: 'Notes/Plan.md',
          relPath: 'Plan.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          pinned: true,
          tags: ['project'],
          content: 'Line 1\nLine 2\nLine 3\nLine 4',
          etag: '"e1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
      ]);

      // Another device edited Line 2 while phone was offline.
      let serverContent = 'Line 1\nLine 2 (web)\nLine 3\nLine 4';
      let serverEtag = '"e2"';
      ctx.setFetchHandler((pathname, method) => {
        if (pathname !== '/api/v1/notes/nte_merge') {
          return problem(500, 'unexpected_request');
        }
        if (method === 'GET') {
          return json(
            {
              id: 'nte_merge',
              title: 'Plan',
              name: 'Plan.md',
              path: 'Notes/Plan.md',
              rel_path: 'Plan.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              content: serverContent,
              etag: serverEtag,
              modified_at: '2026-12-20T09:05:00Z',
              size_bytes: serverContent.length,
            },
            200,
            { ETag: serverEtag },
          );
        }
        const sent = harness.requests.at(-1)!;
        if (sent.ifMatch !== serverEtag) {
          return problem(412, 'version_conflict');
        }
        serverContent = (sent.body as { content: string }).content;
        serverEtag = `"e${Number(serverEtag.slice(2, -1)) + 1}"`;
        return json(
          {
            id: 'nte_merge',
            title: 'Plan',
            name: 'Plan.md',
            path: 'Notes/Plan.md',
            rel_path: 'Plan.md',
            parent_id: 'itm_root',
            note_folder_id: 'itm_root',
            in_note_folder: true,
            etag: serverEtag,
            modified_at: '2026-12-20T09:06:00Z',
            size_bytes: serverContent.length,
          },
          200,
          { ETag: serverEtag },
        );
      });

      // Two chained offline saves on the phone editing Line 1, then Line 4.
      await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_merge',
        ifMatch: '"e1"',
        baseContent: 'Line 1\nLine 2\nLine 3\nLine 4',
        content: 'Line 1 (phone)\nLine 2\nLine 3\nLine 4',
        title: 'Plan',
      });
      await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_merge',
        ifMatch: '"e1"',
        baseContent: 'Line 1 (phone)\nLine 2\nLine 3\nLine 4',
        content: 'Line 1 (phone)\nLine 2\nLine 3\nLine 4 (phone)',
        title: 'Plan',
      });

      const snap = await harness.engine.flush();
      expect(snap.counts.total).toBe(0);
      expect(serverContent).toBe('Line 1 (phone)\nLine 2 (web)\nLine 3\nLine 4 (phone)');
      expect(await harness.notesStagingStore.listConflicts()).toEqual([]);

      // Write-through updated notesStore with the merged content & fresh ETag while preserving pinned.
      const cached = await notesStore.readNote('nte_merge');
      expect(cached?.content).toBe('Line 1 (phone)\nLine 2 (web)\nLine 3\nLine 4 (phone)');
      expect(cached?.etag).toBe(serverEtag);
      expect(cached?.pinned).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it('parks a Note conflict only when both sides modified the same line, and does not silently merge an explicit Overwrite against a third edit (#1331)', async () => {
    const harness = await createNotesQueueHarness();
    try {
      let serverContent = 'Line 1 (web)\nLine 2';
      let serverEtag = '"e2"';
      harness.setFetchHandler((pathname, method) => {
        if (pathname !== '/api/v1/notes/nte_conflict') {
          return problem(500, 'unexpected_request');
        }
        if (method === 'GET') {
          return json(
            { id: 'nte_conflict', title: 'Plan', content: serverContent, etag: serverEtag },
            200,
            { ETag: serverEtag },
          );
        }
        const sent = harness.requests.at(-1)!;
        if (sent.ifMatch !== serverEtag) {
          return problem(412, 'version_conflict');
        }
        serverContent = (sent.body as { content: string }).content;
        serverEtag = `"e${Number(serverEtag.slice(2, -1)) + 1}"`;
        return json({ id: 'nte_conflict', title: 'Plan', etag: serverEtag }, 200, {
          ETag: serverEtag,
        });
      });

      const saved = await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_conflict',
        ifMatch: '"e1"',
        baseContent: 'Line 1\nLine 2',
        content: 'Line 1 (phone)\nLine 2',
        title: 'Plan',
      });

      await harness.engine.flush();
      const conflicted = harness.engine.getSnapshot().items.find((row) => row.id === saved.id);
      expect(conflicted?.status).toBe('conflict');
      expect(conflicted?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.CONTENT_CONFLICT);

      // User clicks Overwrite, but a third device edits Line 2 before the overwrite reaches the server:
      // explicit Overwrite must NOT silently merge — it must park a fresh conflict.
      await resolveNoteConflictOverwrite(harness.engine, harness.notesStagingStore, saved.id);
      serverContent = 'Line 1 (web)\nLine 2 (ipad)';
      serverEtag = '"e3"';

      await harness.engine.flush();
      const reconflicted = harness.engine.getSnapshot().items.find((row) => row.id === saved.id);
      expect(reconflicted?.status).toBe('conflict');
      const stored = await harness.notesStagingStore.getConflictByPendingChangeId(saved.id);
      expect(stored?.serverContent).toBe('Line 1 (web)\nLine 2 (ipad)');
    } finally {
      await harness.cleanup();
    }
  });

  it('silently 3-way merges non-overlapping offline Scratchpad edits on 412 and writes through to notesStore, while parking overlapping edits (#1331)', async () => {
    const ctx = await createStoreBackedNotesQueueHarness();
    const { harness, notesStore } = ctx;
    try {
      let serverContent = 'Top\nMiddle\nBottom (laptop)';
      let serverEtag = '"s2"';
      ctx.setFetchHandler((pathname, method) => {
        if (pathname !== '/api/v1/notes/scratchpad') {
          return problem(500, 'unexpected_request');
        }
        if (method === 'GET') {
          return json({ content: serverContent, etag: serverEtag }, 200, { ETag: serverEtag });
        }
        const sent = harness.requests.at(-1)!;
        if (sent.ifMatch !== serverEtag) {
          return problem(412, 'precondition_failed');
        }
        serverContent = (sent.body as { content: string }).content;
        serverEtag = `"s${Number(serverEtag.slice(2, -1)) + 1}"`;
        return json(
          { content: serverContent, etag: serverEtag, updated_at: '2026-12-20T09:10:00Z' },
          200,
          {
            ETag: serverEtag,
          },
        );
      });

      await enqueueScratchpadSave(harness.engine, {
        ifMatch: '"s1"',
        baseContent: 'Top\nMiddle\nBottom',
        content: 'Top (phone)\nMiddle\nBottom',
      });

      const mergedSnap = await harness.engine.flush();
      expect(mergedSnap.counts.total).toBe(0);
      expect(serverContent).toBe('Top (phone)\nMiddle\nBottom (laptop)');
      const cachedDoc = await notesStore.readScratchpad();
      expect(cachedDoc).toMatchObject({
        content: 'Top (phone)\nMiddle\nBottom (laptop)',
        etag: '"s3"',
        updated_at: '2026-12-20T09:10:00Z',
      });

      // Now both sides edit the same line -> parks scratchpad_content_conflict.
      serverContent = 'Top (laptop-2)\nMiddle\nBottom (laptop)';
      serverEtag = '"s4"';
      const conflicting = await enqueueScratchpadSave(harness.engine, {
        ifMatch: '"s3"',
        baseContent: 'Top (phone)\nMiddle\nBottom (laptop)',
        content: 'Top (phone-2)\nMiddle\nBottom (laptop)',
      });
      await harness.engine.flush();
      const item = harness.engine.getSnapshot().items.find((row) => row.id === conflicting.id);
      expect(item?.status).toBe('conflict');
      expect(item?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_CONFLICT);
    } finally {
      await ctx.cleanup();
    }
  });

  it('offline rename after 412 with a remote body edit updates notesStore with the fetched server body instead of pairing old text with the new ETag (M1)', async () => {
    const ctx = await createStoreBackedNotesQueueHarness();
    const { harness, notesStore } = ctx;
    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_rename',
          title: 'Old Name',
          name: 'Old Name.md',
          path: 'Notes/Old Name.md',
          relPath: 'Old Name.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Stale cached body',
          etag: '"e1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
      ]);

      let serverEtag = '"e2"';
      const serverBody = 'Updated body on laptop #fresh';
      ctx.setFetchHandler((pathname, method) => {
        if (pathname !== '/api/v1/notes/nte_rename') return problem(500, 'unexpected_request');
        if (method === 'GET') {
          return json(
            {
              id: 'nte_rename',
              title: 'Old Name',
              name: 'Old Name.md',
              path: 'Notes/Old Name.md',
              rel_path: 'Old Name.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              content: serverBody,
              etag: serverEtag,
              modified_at: '2026-12-20T09:00:00Z',
            },
            200,
            { ETag: serverEtag },
          );
        }
        const sent = harness.requests.at(-1)!;
        if (sent.ifMatch !== serverEtag) {
          return problem(412, 'version_conflict');
        }
        serverEtag = '"e3"';
        // PATCH without link rewrites omits `content` (matching internal/drive/notes.go).
        return json(
          {
            id: 'nte_rename',
            title: 'New Name',
            name: 'New Name.md',
            path: 'Notes/New Name.md',
            rel_path: 'New Name.md',
            parent_id: 'itm_root',
            note_folder_id: 'itm_root',
            in_note_folder: true,
            etag: serverEtag,
            modified_at: '2026-12-20T09:05:00Z',
          },
          200,
          { ETag: serverEtag },
        );
      });

      await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_rename',
        ifMatch: '"e1"',
        baseTitle: 'Old Name',
        title: 'New Name',
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      const cached = await notesStore.readNote('nte_rename');
      expect(cached?.title).toBe('New Name');
      expect(cached?.content).toBe(serverBody);
      expect(cached?.etag).toBe('"e3"');
      expect(cached?.tags).toContain('fresh');
    } finally {
      await ctx.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // Spec #1758 normalized Notes Pending Changes replay projections
  // ---------------------------------------------------------------------------

  it('NOTE_CREATE first dispatch projects directly through notesStore and respects pre-dispatch tombstone fence & cache rebuild', async () => {
    const ctx = await createStoreBackedNotesQueueHarness();
    const { harness, notesStore, core } = ctx;
    try {
      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes' && method === 'POST') {
          return json(
            {
              id: 'nte_created_1',
              title: 'Fresh Note',
              name: 'Fresh Note.md',
              path: 'Notes/Fresh Note.md',
              rel_path: 'Fresh Note.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              content: 'Hello #first',
              etag: '"c1"',
              modified_at: '2026-12-20T09:01:00Z',
            },
            201,
            { ETag: '"c1"' },
          );
        }
        return problem(500, 'unexpected_request');
      });

      await enqueueNoteCreate(harness.engine, harness.notesStagingStore, {
        title: 'Fresh Note',
        content: 'Hello #first',
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(ctx.storeRequests).toEqual([]);
      const cached = await notesStore.readNote('nte_created_1');
      expect(cached).toMatchObject({
        noteId: 'nte_created_1',
        title: 'Fresh Note',
        content: 'Hello #first',
        etag: '"c1"',
        tags: ['first'],
      });

      // Mid-flight tombstone fence captured AFTER pre-dispatch token blocks stale projection.
      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes' && method === 'POST') {
          core.fences.fenceId('notes', 'nte_created_fenced');
          return json(
            {
              id: 'nte_created_fenced',
              title: 'Fenced',
              name: 'Fenced.md',
              path: 'Notes/Fenced.md',
              rel_path: 'Fenced.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              content: 'Should be dropped',
              etag: '"cf1"',
              modified_at: '2026-12-20T09:02:00Z',
            },
            201,
            { ETag: '"cf1"' },
          );
        }
        return problem(500, 'unexpected_request');
      });
      await enqueueNoteCreate(harness.engine, harness.notesStagingStore, {
        title: 'Fenced',
        content: 'Should be dropped',
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(await notesStore.readNote('nte_created_fenced')).toBeNull();

      // Mid-flight cache rebuild invalidates pre-dispatch generation so stale projection skips.
      ctx.setFetchHandler(async (pathname, method) => {
        if (pathname === '/api/v1/notes' && method === 'POST') {
          await core.cache.rebuild();
          return json(
            {
              id: 'nte_created_rebuilt',
              title: 'Rebuilt',
              name: 'Rebuilt.md',
              path: 'Notes/Rebuilt.md',
              rel_path: 'Rebuilt.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              content: 'Stale generation',
              etag: '"cr1"',
              modified_at: '2026-12-20T09:03:00Z',
            },
            201,
            { ETag: '"cr1"' },
          );
        }
        return problem(500, 'unexpected_request');
      });
      await enqueueNoteCreate(harness.engine, harness.notesStagingStore, {
        title: 'Rebuilt',
        content: 'Stale generation',
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(await notesStore.readNote('nte_created_rebuilt')).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('NOTE_CREATE already-mapped early return calls fetchNote(writeThrough: true) instead of projecting stale link state', async () => {
    const ctx = await createStoreBackedNotesQueueHarness();
    const { harness, notesStore } = ctx;
    try {
      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_mapped_1' && method === 'GET') {
          return json(
            {
              id: 'nte_mapped_1',
              title: 'Mapped Note',
              name: 'Mapped Note.md',
              path: 'Notes/Mapped Note.md',
              rel_path: 'Mapped Note.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              content: 'Live edited on web #live',
              etag: '"e2"',
              modified_at: '2026-12-20T09:10:00Z',
              size_bytes: 24,
            },
            200,
            { ETag: '"e2"' },
          );
        }
        return problem(500, 'unexpected_request');
      });

      const { localNoteId } = await enqueueNoteCreate(harness.engine, harness.notesStagingStore, {
        title: 'Initial draft',
        content: 'Original draft before crash',
      });
      // Simulate crash after serverId was recorded in durable staging before queue row removal.
      await harness.notesStagingStore.upsertLink({
        localId: localNoteId,
        serverId: 'nte_mapped_1',
        etag: '"e1"',
        etagTrusted: false,
        createDispatched: true,
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      // Zero POST requests — early return called fetchNote instead.
      expect(harness.requests).toEqual([]);
      expect(ctx.storeRequests).toEqual([
        { url: 'https://outpost.example.test/api/v1/notes/nte_mapped_1', method: 'GET' },
      ]);
      const cached = await notesStore.readNote('nte_mapped_1');
      expect(cached).toMatchObject({
        noteId: 'nte_mapped_1',
        title: 'Mapped Note',
        content: 'Live edited on web #live',
        etag: '"e2"',
        tags: ['live'],
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('NOTE_CREATE retried dispatch (dispatchedBefore === true) calls fetchNote(writeThrough: true) so a stale idempotent POST response never rolls back newer remote edits', async () => {
    const ctx = await createStoreBackedNotesQueueHarness();
    const { harness, notesStore } = ctx;
    try {
      let postCalls = 0;
      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes' && method === 'POST') {
          postCalls += 1;
          if (postCalls === 1) {
            // Simulate server created the Note, then response dropped (503/network drop).
            return problem(503, 'service_unavailable');
          }
          // Retry with same Idempotency-Key returns the stale cached initial creation response.
          return json(
            {
              id: 'nte_retry_1',
              title: 'Initial',
              name: 'Initial.md',
              path: 'Notes/Initial.md',
              rel_path: 'Initial.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              content: 'Stale idempotent create body',
              etag: '"e1"',
              modified_at: '2026-12-20T09:00:00Z',
            },
            201,
            { ETag: '"e1"' },
          );
        }
        if (pathname === '/api/v1/notes/nte_retry_1' && method === 'GET') {
          // Another device edited the Note before the retry completed.
          return json(
            {
              id: 'nte_retry_1',
              title: 'Initial',
              name: 'Initial.md',
              path: 'Notes/Initial.md',
              rel_path: 'Initial.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              content: 'Newer remote body #remote',
              etag: '"e2"',
              modified_at: '2026-12-20T09:05:00Z',
              size_bytes: 25,
            },
            200,
            { ETag: '"e2"' },
          );
        }
        return problem(500, 'unexpected_request');
      });

      await enqueueNoteCreate(harness.engine, harness.notesStagingStore, {
        title: 'Initial',
        content: 'Stale idempotent create body',
      });

      // Attempt 1 fails with 503 after marking createDispatched: true.
      const afterFirst = await harness.engine.flush();
      expect(afterFirst.counts.total).toBe(1);
      expect(postCalls).toBe(1);

      // Attempt 2 retries with dispatchedBefore === true -> must fetchNote, never write stale POST body.
      const afterRetry = await harness.engine.flush({ ignoreBackoff: true });
      expect(afterRetry.counts.total).toBe(0);
      expect(postCalls).toBe(2);
      expect(ctx.storeRequests).toEqual([
        { url: 'https://outpost.example.test/api/v1/notes/nte_retry_1', method: 'GET' },
      ]);
      const cached = await notesStore.readNote('nte_retry_1');
      expect(cached).toMatchObject({
        noteId: 'nte_retry_1',
        content: 'Newer remote body #remote',
        etag: '"e2"',
        tags: ['remote'],
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('NOTE_RETITLE projects "already has this title" GET response and preserves updateVersionFromResponse ETag safety on body-omitting PATCH', async () => {
    const ctx = await createStoreBackedNotesQueueHarness();
    const { harness, notesStore } = ctx;
    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_already_renamed',
          title: 'Old Title',
          name: 'Old Title.md',
          path: 'Notes/Old Title.md',
          relPath: 'Old Title.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          pinned: true,
          content: 'Old cached body',
          etag: '"e1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
        {
          noteId: 'nte_retitle_mismatch',
          title: 'Before',
          name: 'Before.md',
          path: 'Notes/Before.md',
          relPath: 'Before.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Stale v1 body',
          etag: '"e1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
        {
          noteId: 'nte_retitle_match',
          title: 'Match Before',
          name: 'Match Before.md',
          path: 'Notes/Match Before.md',
          relPath: 'Match Before.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Current v1 body',
          etag: '"e1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
      ]);

      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_already_renamed') {
          if (method === 'PATCH') {
            return problem(412, 'version_conflict');
          }
          if (method === 'GET') {
            return json(
              {
                id: 'nte_already_renamed',
                title: 'Trip',
                name: 'Trip.md',
                path: 'Notes/Trip.md',
                rel_path: 'Trip.md',
                parent_id: 'itm_root',
                note_folder_id: 'itm_root',
                in_note_folder: true,
                content: 'Fresh server body #synced',
                etag: '"e9"',
                modified_at: '2026-12-20T09:30:00Z',
              },
              200,
              { ETag: '"e9"' },
            );
          }
        }
        if (pathname === '/api/v1/notes/nte_retitle_mismatch' && method === 'PATCH') {
          // Body omitted; PATCH used If-Match "e2" while cache holds older "e1" body.
          return json(
            {
              id: 'nte_retitle_mismatch',
              title: 'After',
              name: 'After.md',
              path: 'Notes/After.md',
              rel_path: 'After.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              etag: '"e3"',
              modified_at: '2026-12-20T09:35:00Z',
            },
            200,
            { ETag: '"e3"' },
          );
        }
        if (pathname === '/api/v1/notes/nte_retitle_match' && method === 'PATCH') {
          // Body omitted; PATCH used If-Match "e1" which matches cached "e1" body.
          return json(
            {
              id: 'nte_retitle_match',
              title: 'Match After',
              name: 'Match After.md',
              path: 'Notes/Match After.md',
              rel_path: 'Match After.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              etag: '"e2"',
              modified_at: '2026-12-20T09:40:00Z',
            },
            200,
            { ETag: '"e2"' },
          );
        }
        return problem(500, 'unexpected_request');
      });

      await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_already_renamed',
        ifMatch: '"e1"',
        baseTitle: 'Old Title',
        title: 'Trip',
      });
      await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_retitle_mismatch',
        ifMatch: '"e2"',
        baseTitle: 'Before',
        title: 'After',
      });
      await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_retitle_match',
        ifMatch: '"e1"',
        baseTitle: 'Match Before',
        title: 'Match After',
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);

      // 1. Already-renamed path projected latest.note into notesStore while preserving pinned.
      const alreadyRenamed = await notesStore.readNote('nte_already_renamed');
      expect(alreadyRenamed).toMatchObject({
        title: 'Trip',
        name: 'Trip.md',
        content: 'Fresh server body #synced',
        etag: '"e9"',
        pinned: true,
        tags: ['synced'],
      });

      // 2. Mismatched If-Match updated title/name/path but preserved cached ETag & modifiedAt.
      const mismatched = await notesStore.readNote('nte_retitle_mismatch');
      expect(mismatched).toMatchObject({
        title: 'After',
        name: 'After.md',
        content: 'Stale v1 body',
        etag: '"e1"',
        modifiedAt: '2026-12-20T08:00:00Z',
      });

      // 3. Matching If-Match updated title AND stamped the new ETag & modifiedAt.
      const matched = await notesStore.readNote('nte_retitle_match');
      expect(matched).toMatchObject({
        title: 'Match After',
        name: 'Match After.md',
        content: 'Current v1 body',
        etag: '"e2"',
        modifiedAt: '2026-12-20T09:40:00Z',
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('NOTE_PIN updates pinned state on 200/204 and evicts + fences on 404/410', async () => {
    const ctx = await createStoreBackedNotesQueueHarness();
    const { harness, notesStore, core } = ctx;
    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_pin_ok',
          title: 'Pin Me',
          name: 'Pin Me.md',
          path: 'Notes/Pin Me.md',
          relPath: 'Pin Me.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          pinned: false,
          content: 'Body',
          etag: '"p1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
        {
          noteId: 'nte_pin_gone',
          title: 'Gone Note',
          name: 'Gone Note.md',
          path: 'Notes/Gone Note.md',
          relPath: 'Gone Note.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          pinned: false,
          content: 'Deleted elsewhere',
          etag: '"g1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
      ]);

      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_pin_ok/pin' && method === 'PUT') {
          return new Response(null, { status: 204 });
        }
        if (pathname === '/api/v1/notes/nte_pin_gone/pin' && method === 'PUT') {
          return problem(404, 'not_found');
        }
        return problem(500, 'unexpected_request');
      });

      const prePinToken = notesStore.captureFenceToken();
      await enqueueNotePin(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_pin_ok',
        pinned: true,
      });
      await enqueueNotePin(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_pin_gone',
        pinned: true,
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);

      // 204 updated pinned=true in notesStore.
      expect((await notesStore.readNote('nte_pin_ok'))?.pinned).toBe(true);

      // Unpin updates pinned=false.
      await enqueueNotePin(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_pin_ok',
        pinned: false,
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect((await notesStore.readNote('nte_pin_ok'))?.pinned).toBe(false);

      // 404 evicted AND tombstone-fenced nte_pin_gone so older pre-404 writes cannot resurrect it.
      expect(await notesStore.readNote('nte_pin_gone')).toBeNull();
      expect(core.fences.isIdFenced('notes', 'nte_pin_gone', prePinToken)).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it('NOTE_SAVE direct 200 and NOTE_PIN 204 respect pre-dispatch tombstone fences placed mid-flight', async () => {
    const ctx = await createStoreBackedNotesQueueHarness();
    const { harness, notesStore, core } = ctx;
    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_save_direct',
          title: 'Direct Save',
          name: 'Direct Save.md',
          path: 'Notes/Direct Save.md',
          relPath: 'Direct Save.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          pinned: true,
          content: 'Before',
          etag: '"e1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
        {
          noteId: 'nte_save_fenced',
          title: 'Save Fenced',
          name: 'Save Fenced.md',
          path: 'Notes/Save Fenced.md',
          relPath: 'Save Fenced.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          pinned: false,
          content: 'Initial',
          etag: '"e1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
        {
          noteId: 'nte_pin_fenced',
          title: 'Pin Fenced',
          name: 'Pin Fenced.md',
          path: 'Notes/Pin Fenced.md',
          relPath: 'Pin Fenced.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          pinned: false,
          content: 'Initial',
          etag: '"e1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
      ]);

      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_save_direct' && method === 'PUT') {
          return json(
            {
              id: 'nte_save_direct',
              title: 'Direct Save',
              name: 'Direct Save.md',
              path: 'Notes/Direct Save.md',
              rel_path: 'Direct Save.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              etag: '"e2"',
              modified_at: '2026-12-20T09:10:00Z',
            },
            200,
            { ETag: '"e2"' },
          );
        }
        if (pathname === '/api/v1/notes/nte_save_fenced' && method === 'PUT') {
          core.fences.fenceId('notes', 'nte_save_fenced');
          return json(
            {
              id: 'nte_save_fenced',
              title: 'Save Fenced',
              name: 'Save Fenced.md',
              path: 'Notes/Save Fenced.md',
              rel_path: 'Save Fenced.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              etag: '"e2"',
              modified_at: '2026-12-20T09:10:00Z',
            },
            200,
            { ETag: '"e2"' },
          );
        }
        if (pathname === '/api/v1/notes/nte_pin_fenced/pin' && method === 'PUT') {
          core.fences.fenceId('notes', 'nte_pin_fenced');
          return new Response(null, { status: 204 });
        }
        return problem(500, 'unexpected_request');
      });

      await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_save_direct',
        ifMatch: '"e1"',
        content: 'Updated direct #saved',
        title: 'Direct Save',
      });
      await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_save_fenced',
        ifMatch: '"e1"',
        content: 'Should be dropped by fence',
        title: 'Save Fenced',
      });
      await enqueueNotePin(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_pin_fenced',
        pinned: true,
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);

      expect(await notesStore.readNote('nte_save_direct')).toMatchObject({
        content: 'Updated direct #saved',
        etag: '"e2"',
        pinned: true,
        tags: ['saved'],
      });
      // Mid-flight tombstone fences blocked both stale NOTE_SAVE and NOTE_PIN projections.
      expect((await notesStore.readNote('nte_save_fenced'))?.content).toBe('Initial');
      expect((await notesStore.readNote('nte_pin_fenced'))?.pinned).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  });

  it('NOTE_DELETE runs evictNotes(dedupe([linkKey, serverId]), { fence: true }) strictly before cleanup() deletes durable links across direct 204, 202 S3 job, 404 alreadyGone, and never-created local Note', async () => {
    const events: string[] = [];
    const ctx = await createStoreBackedNotesQueueHarness({
      wrapNotesStore: (store) => ({
        ...store,
        evictNotes: async (noteIds, options) => {
          const ids = Array.isArray(noteIds) ? noteIds : [noteIds];
          events.push(`evict:${ids.join(',')}:fence=${String(options?.fence)}`);
          return store.evictNotes(noteIds, options);
        },
      }),
    });
    const { harness, notesStore, core } = ctx;
    // Wrap durable staging deleteLink to prove strict ordering: evictNotes BEFORE deleteLink.
    const origDeleteLink = harness.notesStagingStore.deleteLink.bind(harness.notesStagingStore);
    (harness.notesStagingStore as { deleteLink: typeof origDeleteLink }).deleteLink = async (
      localId: string,
    ) => {
      events.push(`deleteLink:${localId}`);
      return origDeleteLink(localId);
    };

    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_del_204',
          title: 'Direct 204',
          name: 'Direct 204.md',
          path: 'Notes/Direct 204.md',
          relPath: 'Direct 204.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Delete me 204',
          etag: '"d1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
        {
          noteId: 'nte_del_202',
          title: 'S3 202',
          name: 'S3 202.md',
          path: 'Notes/S3 202.md',
          relPath: 'S3 202.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Delete me 202',
          etag: '"d2"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
        {
          noteId: 'nte_del_404',
          title: 'Gone 404',
          name: 'Gone 404.md',
          path: 'Notes/Gone 404.md',
          relPath: 'Gone 404.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Already gone',
          etag: '"d3"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
        {
          noteId: 'local_note_never_synced',
          title: 'Local only',
          name: 'Local only.md',
          path: 'Notes/Local only.md',
          relPath: 'Local only.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Never created',
          etag: '',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
      ]);

      // Seed durable links so cleanup() has a link to delete in every case.
      await harness.notesStagingStore.upsertLink({
        localId: 'local_note_204',
        serverId: 'nte_del_204',
        etag: '"d1"',
        etagTrusted: true,
      });
      await harness.notesStagingStore.upsertLink({
        localId: 'local_note_202',
        serverId: 'nte_del_202',
        etag: '"d2"',
        etagTrusted: true,
      });
      await harness.notesStagingStore.upsertLink({
        localId: 'local_note_404',
        serverId: 'nte_del_404',
        etag: '"d3"',
        etagTrusted: true,
      });
      await harness.notesStagingStore.upsertLink({
        localId: 'local_note_never_synced',
        createDispatched: true,
      });

      const preDeleteToken = notesStore.captureFenceToken();

      // 1. Direct 204
      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/drive/trash/impact' && method === 'POST') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (pathname === '/api/v1/drive/trash' && method === 'POST') {
          return new Response(null, { status: 204 });
        }
        return problem(500, 'unexpected_request');
      });
      events.length = 0;
      await enqueueNoteDelete(harness.engine, harness.notesStagingStore, {
        localNoteId: 'local_note_204',
        serverNoteId: 'nte_del_204',
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(events).toEqual([
        'evict:local_note_204,nte_del_204:fence=true',
        'deleteLink:local_note_204',
      ]);
      expect(await notesStore.readNote('nte_del_204')).toBeNull();
      expect(core.fences.isIdFenced('notes', 'nte_del_204', preDeleteToken)).toBe(true);
      expect(core.fences.isIdFenced('notes', 'local_note_204', preDeleteToken)).toBe(true);

      // 2. 202 S3 job: stays cached while running, then evicts strictly before deleteLink on succeeded.
      let jobPolls = 0;
      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/drive/trash/impact' && method === 'POST') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (pathname === '/api/v1/drive/trash' && method === 'POST') {
          return json({ job_id: 'job_del_202' }, 202);
        }
        if (pathname === '/api/v1/jobs/job_del_202' && method === 'GET') {
          jobPolls += 1;
          return jobPolls === 1
            ? json({ id: 'job_del_202', status: 'running' })
            : json({ id: 'job_del_202', status: 'succeeded' });
        }
        return problem(500, 'unexpected_request');
      });
      events.length = 0;
      await enqueueNoteDelete(harness.engine, harness.notesStagingStore, {
        localNoteId: 'local_note_202',
        serverNoteId: 'nte_del_202',
      });
      // First flush polls 'running' -> must NOT evict yet.
      expect((await harness.engine.flush()).counts.total).toBe(1);
      expect(events).toEqual([]);
      expect(await notesStore.readNote('nte_del_202')).not.toBeNull();

      // Second flush polls 'succeeded' -> evicts strictly before deleteLink.
      expect((await harness.engine.flush({ ignoreBackoff: true })).counts.total).toBe(0);
      expect(events).toEqual([
        'evict:local_note_202,nte_del_202:fence=true',
        'deleteLink:local_note_202',
      ]);
      expect(await notesStore.readNote('nte_del_202')).toBeNull();
      expect(core.fences.isIdFenced('notes', 'nte_del_202', preDeleteToken)).toBe(true);

      // 3. 404 alreadyGone
      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/drive/trash/impact' && method === 'POST') {
          return problem(404, 'not_found');
        }
        return problem(500, 'unexpected_request');
      });
      events.length = 0;
      await enqueueNoteDelete(harness.engine, harness.notesStagingStore, {
        localNoteId: 'local_note_404',
        serverNoteId: 'nte_del_404',
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(events).toEqual([
        'evict:local_note_404,nte_del_404:fence=true',
        'deleteLink:local_note_404',
      ]);
      expect(await notesStore.readNote('nte_del_404')).toBeNull();
      expect(core.fences.isIdFenced('notes', 'nte_del_404', preDeleteToken)).toBe(true);

      // 4. Never-created local Note (enqueued directly with localNoteId, no serverId)
      events.length = 0;
      await harness.engine.enqueue({
        itemKey: 'note:local_note_never_synced',
        entityType: 'note',
        entityId: 'local_note_never_synced',
        action: NOTE_PENDING_ACTIONS.NOTE_DELETE,
        payload: {
          localNoteId: 'local_note_never_synced',
          confirmedActiveShareCount: 0,
        },
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(events).toEqual([
        'evict:local_note_never_synced:fence=true',
        'deleteLink:local_note_never_synced',
      ]);
      expect(await notesStore.readNote('local_note_never_synced')).toBeNull();
      expect(core.fences.isIdFenced('notes', 'local_note_never_synced', preDeleteToken)).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it('SCRATCHPAD_APPEND writes directly on first attempt (attemptCount === 0) and calls fetchScratchpad() on retried attempts (attemptCount > 0)', async () => {
    const ctx = await createStoreBackedNotesQueueHarness({
      capabilities: [MOBILE_CAPABILITIES.SCRATCHPAD_APPEND],
    });
    const { harness, notesStore } = ctx;
    try {
      // Case 1: First attempt (attemptCount === 0) -> writeScratchpad directly, zero GET /scratchpad.
      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/scratchpad/append' && method === 'POST') {
          return json(
            {
              content: 'Initial\nFirst share',
              etag: '"sp2"',
              updated_at: '2026-12-20T09:15:00Z',
            },
            200,
            { ETag: '"sp2"' },
          );
        }
        return problem(500, 'unexpected_request');
      });

      await enqueueScratchpadAppend(harness.engine, {
        text: 'First share',
        idempotencyKey: '550e8400-e29b-41d4-a716-446655440010',
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(ctx.storeRequests).toEqual([]);
      expect(await notesStore.readScratchpad()).toMatchObject({
        content: 'Initial\nFirst share',
        etag: '"sp2"',
        updated_at: '2026-12-20T09:15:00Z',
      });

      // Case 2: Retried attempt (attemptCount > 0) -> fetchScratchpad() instead of writing stale idempotent POST response.
      let appendCalls = 0;
      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/scratchpad/append' && method === 'POST') {
          appendCalls += 1;
          if (appendCalls === 1) {
            return problem(503, 'service_unavailable');
          }
          // Server returns the stale idempotent-cached response from attempt 1.
          return json(
            {
              content: 'Initial\nFirst share\nRetried share',
              etag: '"sp3"',
              updated_at: '2026-12-20T09:20:00Z',
            },
            200,
            { ETag: '"sp3"' },
          );
        }
        if (pathname === '/api/v1/notes/scratchpad' && method === 'GET') {
          // Another device edited Scratchpad after attempt 1 landed on the server.
          return json(
            {
              content: 'Initial\nFirst share\nRetried share\nNewer web edit',
              etag: '"sp4"',
              updated_at: '2026-12-20T09:25:00Z',
            },
            200,
            { ETag: '"sp4"' },
          );
        }
        return problem(500, 'unexpected_request');
      });

      await enqueueScratchpadAppend(harness.engine, {
        text: 'Retried share',
        idempotencyKey: '550e8400-e29b-41d4-a716-446655440011',
      });
      // Attempt 1 fails with 503 (increments attemptCount to 1).
      expect((await harness.engine.flush()).counts.total).toBe(1);
      expect(appendCalls).toBe(1);

      // Attempt 2 retries (attemptCount === 1 > 0) -> must call fetchScratchpad() and never roll back to sp3.
      expect((await harness.engine.flush({ ignoreBackoff: true })).counts.total).toBe(0);
      expect(appendCalls).toBe(2);
      expect(ctx.storeRequests).toEqual([
        { url: 'https://outpost.example.test/api/v1/notes/scratchpad', method: 'GET' },
      ]);
      expect(await notesStore.readScratchpad()).toMatchObject({
        content: 'Initial\nFirst share\nRetried share\nNewer web edit',
        etag: '"sp4"',
        updated_at: '2026-12-20T09:25:00Z',
      });

      // Case 3: Crash/stop recovery where the POST was dispatched (durable `dispatched: true`)
      // and the row reset to `pending` with `attemptCount === 0`: must still call fetchScratchpad()
      // and never roll back newer remote Scratchpad text with a stale idempotent POST response.
      const recovered = await enqueueScratchpadAppend(harness.engine, {
        text: 'Crash-recovered share',
        idempotencyKey: '550e8400-e29b-41d4-a716-446655440012',
      });
      await harness.durableStore.updatePendingChange(recovered.id, {
        status: 'in_flight',
        attemptCount: 0,
        payload: {
          text: 'Crash-recovered share',
          dispatched: true,
        },
      });
      await harness.engine.stop();
      await harness.engine.start();

      const recoveredRow = await harness.durableStore.getPendingChangeById(recovered.id);
      expect(recoveredRow?.status).toBe('pending');
      expect(recoveredRow?.attemptCount).toBe(0);

      ctx.storeRequests.length = 0;
      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/scratchpad/append' && method === 'POST') {
          return json(
            {
              content: 'Stale idempotent crash response',
              etag: '"sp5"',
              updated_at: '2026-12-20T09:30:00Z',
            },
            200,
            { ETag: '"sp5"' },
          );
        }
        if (pathname === '/api/v1/notes/scratchpad' && method === 'GET') {
          return json(
            {
              content: 'Newer edit written after crash',
              etag: '"sp6"',
              updated_at: '2026-12-20T09:35:00Z',
            },
            200,
            { ETag: '"sp6"' },
          );
        }
        return problem(500, 'unexpected_request');
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(ctx.storeRequests).toEqual([
        { url: 'https://outpost.example.test/api/v1/notes/scratchpad', method: 'GET' },
      ]);
      expect(await notesStore.readScratchpad()).toMatchObject({
        content: 'Newer edit written after crash',
        etag: '"sp6"',
        updated_at: '2026-12-20T09:35:00Z',
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('replay GET-only short-circuits (NOTE_RETITLE already renamed, NOTE_SAVE already saved, SCRATCHPAD_SAVE already saved) pass pre-GET writeToken so newer v2 writes committed mid-GET are never rolled back', async () => {
    const ctx = await createStoreBackedNotesQueueHarness();
    const { harness, notesStore } = ctx;
    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_retitle_stale_get',
          title: 'Old',
          name: 'Old.md',
          path: 'Notes/Old.md',
          relPath: 'Old.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Body v0',
          etag: '"e0"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
        {
          noteId: 'nte_save_stale_get',
          title: 'Saved',
          name: 'Saved.md',
          path: 'Notes/Saved.md',
          relPath: 'Saved.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Body v0',
          etag: '"e0"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
      ]);

      ctx.setFetchHandler(async (pathname, method) => {
        if (pathname === '/api/v1/notes/nte_retitle_stale_get') {
          if (method === 'PATCH') {
            return problem(412, 'version_conflict');
          }
          if (method === 'GET') {
            // While this replay GET is in flight, a newer write commits v2 into notesStore.
            await notesStore.upsertOfflineNotes([
              {
                noteId: 'nte_retitle_stale_get',
                title: 'Newer v2 Title',
                name: 'Newer v2 Title.md',
                path: 'Notes/Newer v2 Title.md',
                relPath: 'Newer v2 Title.md',
                parentId: 'itm_root',
                noteFolderId: 'itm_root',
                inNoteFolder: true,
                content: 'Newer v2 body',
                etag: '"e2"',
                modifiedAt: '2026-12-20T09:50:00Z',
              },
            ]);
            return json(
              {
                id: 'nte_retitle_stale_get',
                title: 'Target Title',
                name: 'Target Title.md',
                path: 'Notes/Target Title.md',
                rel_path: 'Target Title.md',
                parent_id: 'itm_root',
                note_folder_id: 'itm_root',
                in_note_folder: true,
                content: 'Older v1 body from GET',
                etag: '"e1"',
                modified_at: '2026-12-20T09:40:00Z',
              },
              200,
              { ETag: '"e1"' },
            );
          }
        }
        if (pathname === '/api/v1/notes/nte_save_stale_get') {
          if (method === 'PUT') {
            return problem(412, 'version_conflict');
          }
          if (method === 'GET') {
            // While this replay GET is in flight, a newer write commits v2 into notesStore.
            await notesStore.upsertOfflineNotes([
              {
                noteId: 'nte_save_stale_get',
                title: 'Saved',
                name: 'Saved.md',
                path: 'Notes/Saved.md',
                relPath: 'Saved.md',
                parentId: 'itm_root',
                noteFolderId: 'itm_root',
                inNoteFolder: true,
                content: 'Newer v2 saved body',
                etag: '"e2"',
                modifiedAt: '2026-12-20T09:50:00Z',
              },
            ]);
            return json(
              {
                id: 'nte_save_stale_get',
                title: 'Saved',
                name: 'Saved.md',
                path: 'Notes/Saved.md',
                rel_path: 'Saved.md',
                parent_id: 'itm_root',
                note_folder_id: 'itm_root',
                in_note_folder: true,
                content: 'Already saved v1',
                etag: '"e1"',
                modified_at: '2026-12-20T09:40:00Z',
              },
              200,
              { ETag: '"e1"' },
            );
          }
        }
        if (pathname === '/api/v1/notes/scratchpad') {
          if (method === 'PUT') {
            return problem(412, 'precondition_failed');
          }
          if (method === 'GET') {
            // While this replay GET is in flight, a newer write commits Scratchpad v2.
            await notesStore.writeScratchpad({
              content: 'Newer Scratchpad v2',
              etag: '"s2"',
              updated_at: '2026-12-20T09:50:00Z',
            });
            return json(
              {
                content: 'Already saved Scratchpad v1',
                etag: '"s1"',
                updated_at: '2026-12-20T09:40:00Z',
              },
              200,
              { ETag: '"s1"' },
            );
          }
        }
        return problem(500, 'unexpected_request');
      });

      await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_retitle_stale_get',
        ifMatch: '"e0"',
        baseTitle: 'Old',
        title: 'Target Title',
      });
      await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_save_stale_get',
        ifMatch: '"e0"',
        baseContent: 'Body v0',
        content: 'Already saved v1',
        title: 'Saved',
      });
      await enqueueScratchpadSave(harness.engine, {
        ifMatch: '"s0"',
        baseContent: 'Initial',
        content: 'Already saved Scratchpad v1',
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);

      // All three newer v2 commits must survive untouched — older GET results were dropped as stale.
      expect(await notesStore.readNote('nte_retitle_stale_get')).toMatchObject({
        title: 'Newer v2 Title',
        content: 'Newer v2 body',
        etag: '"e2"',
      });
      expect(await notesStore.readNote('nte_save_stale_get')).toMatchObject({
        content: 'Newer v2 saved body',
        etag: '"e2"',
      });
      expect(await notesStore.readScratchpad()).toMatchObject({
        content: 'Newer Scratchpad v2',
        etag: '"s2"',
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('aborts in-flight retry refresh GETs promptly when engine.stop() runs during teardown', async () => {
    let refreshSignal: AbortSignal | undefined;
    let releaseRefreshStarted: (() => void) | undefined;
    const refreshStarted = new Promise<void>((resolve) => {
      releaseRefreshStarted = resolve;
    });
    const ctx = await createStoreBackedNotesQueueHarness({
      capabilities: [MOBILE_CAPABILITIES.SCRATCHPAD_APPEND],
      wrapNotesStore: (store) => ({
        ...store,
        fetchScratchpad: async (options) => {
          refreshSignal = options?.signal;
          releaseRefreshStarted?.();
          await new Promise<void>((resolve) => {
            if (!options?.signal || options.signal.aborted) {
              resolve();
              return;
            }
            options.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('aborted');
        },
      }),
    });
    const { harness } = ctx;
    try {
      const queued = await enqueueScratchpadAppend(harness.engine, {
        text: 'Stop mid refresh',
        idempotencyKey: '550e8400-e29b-41d4-a716-446655440013',
      });
      await harness.durableStore.updatePendingChange(queued.id, {
        payload: { text: 'Stop mid refresh', dispatched: true },
      });

      ctx.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/scratchpad/append' && method === 'POST') {
          return json({ content: 'Updated', etag: '"sp9"' }, 200, { ETag: '"sp9"' });
        }
        return problem(500, 'unexpected_request');
      });

      const flushPromise = harness.engine.flush();
      await refreshStarted;
      expect(refreshSignal).toBeDefined();
      expect(refreshSignal?.aborted).toBe(false);

      await harness.engine.stop();
      await flushPromise;
      expect(refreshSignal?.aborted).toBe(true);
      // Because the server already accepted the POST before stop, the item still settled as succeeded.
      expect(await harness.durableStore.getPendingChangeById(queued.id)).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });
});
