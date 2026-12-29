import type { InfiniteData } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { parseLatestSeq } from '../api/query-seq';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import type { CacheRecordInput } from './types';
import {
  hasFreshCachedQuery,
  throwIfAborted,
  type WarmupTask,
  type WarmupTaskContext,
} from './warmup-types';

type NoteFolderList = components['schemas']['NoteFolderList'];
type ListedNote = components['schemas']['ListedNote'];
type NoteList = components['schemas']['NoteList'];
type NoteTagList = components['schemas']['NoteTagList'];
type NoteBatchItem = components['schemas']['NoteBatchItem'];
type NoteDocument = components['schemas']['NoteDocument'];
type ScratchpadDocument = components['schemas']['ScratchpadDocument'];
type NotesSort = components['schemas']['Preferences']['notes_sort'];
type DriveListing = components['schemas']['Listing'];

export const NOTES_PREWARM_BODY_LIMIT = 500;
export const NOTES_BATCH_CHUNK_SIZE = 50;
export const NOTES_BATCH_CAPABILITY = 'notes_batch_content';
const MAX_LIST_PAGES = 25;

export interface NotesListWarmupParams {
  readonly view: 'all' | 'recent';
  readonly parentID: string | null;
  readonly sort: NotesSort;
  readonly direct: boolean;
  readonly preview: boolean;
  readonly pinned: boolean;
  readonly serverRecent: boolean;
}

export const notesFoldersQueryKey = (userID: string) => ['notes', userID, 'folders'] as const;
export const notesListWarmupQueryKey = (userID: string, params: NotesListWarmupParams) =>
  ['notes', userID, 'list', params] as const;
export const notesTagsCountQueryKey = (userID: string) =>
  ['notes', userID, 'tags', 'count', null] as const;
export const notesScratchpadQueryKey = (userID: string) => ['notes', userID, 'scratchpad'] as const;
export const notesDocumentQueryKey = (userID: string, noteID: string) =>
  ['notes', userID, 'note', noteID] as const;
export const notesSubfoldersQueryKey = (userID: string, folderID: string) =>
  ['drive', userID, folderID, true, undefined] as const;

function batchItemToNoteDocument(item: NoteBatchItem): NoteDocument {
  return {
    id: item.id,
    name: item.name,
    title: item.title,
    path: item.path,
    rel_path: item.rel_path,
    parent_id: item.parent_id,
    note_folder_id: item.note_folder_id,
    size_bytes: item.size_bytes,
    modified_at: item.modified_at,
    etag: item.etag,
    in_note_folder: item.in_note_folder,
    content: item.content,
  };
}

function compareByModifiedDesc(
  a: Pick<ListedNote, 'id' | 'modified_at'>,
  b: Pick<ListedNote, 'id' | 'modified_at'>,
): number {
  const aTime = Date.parse(a.modified_at);
  const bTime = Date.parse(b.modified_at);
  if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return bTime - aTime;
  if (a.modified_at !== b.modified_at) return a.modified_at < b.modified_at ? 1 : -1;
  return a.id.localeCompare(b.id);
}

export function createNotesWarmupTasks(): WarmupTask[] {
  return [
    {
      id: 'notes:folders',
      app: 'notes',
      kind: 'metadata',
      order: 0,
      async run(ctx: WarmupTaskContext) {
        const key = notesFoldersQueryKey(ctx.userID);
        let folderList = ctx.queryClient.getQueryData<NoteFolderList>(key);
        if (!hasFreshCachedQuery(ctx.queryClient, key) || !folderList) {
          const fetched = await ctx.runRequest(async (reqSignal) => {
            const res = await apiClient.GET('/api/v1/notes/folders', { signal: reqSignal });
            return { data: requireData(res), response: res.response };
          });
          throwIfAborted(ctx.signal);
          folderList = fetched.data;
          ctx.commitQueryData('notes', key, folderList, { response: fetched.response });
        }

        const folders = folderList.items ?? [];
        if (folders.length > 0) {
          const rootFolder = folders[0]!;
          const listProgress: {
            pages: NoteList[];
            pageParams: Array<string | undefined>;
            cursor: string | undefined;
            collected: number;
            started: boolean;
            maxSeq: bigint | undefined;
          } = {
            pages: [],
            pageParams: [],
            cursor: undefined,
            collected: 0,
            started: false,
            maxSeq: undefined,
          };

          ctx.enqueue({
            id: 'notes:list',
            app: 'notes',
            kind: 'metadata',
            order: 1,
            async run(listCtx) {
              await warmNotesListAndEnqueueBatches(listCtx, rootFolder.id, listProgress);
            },
          });
        }
        folders.forEach((folder, idx) => {
          const folderID = folder.id;
          ctx.enqueue({
            id: `notes:folder-tree:${folderID}`,
            app: 'notes',
            kind: 'metadata',
            order: 5 + idx,
            async run(treeCtx) {
              const subKey = notesSubfoldersQueryKey(treeCtx.userID, folderID);
              if (hasFreshCachedQuery(treeCtx.queryClient, subKey)) return;
              const fetched = await treeCtx.runRequest(async (reqSignal) => {
                const res = await apiClient.GET('/api/v1/drive/items', {
                  signal: reqSignal,
                  headers: { 'X-Outpost-Activity': 'background' },
                  params: { query: { parent_id: folderID, folders_only: true } },
                });
                return { page: requireData(res), response: res.response };
              });
              throwIfAborted(treeCtx.signal);
              treeCtx.commitQueryData<InfiniteData<DriveListing, string | undefined>>(
                'drive',
                subKey,
                { pages: [fetched.page], pageParams: [undefined] },
                { response: fetched.response },
              );
            },
          });
        });
      },
    },
    {
      id: 'notes:tags',
      app: 'notes',
      kind: 'metadata',
      order: 2,
      async run(ctx: WarmupTaskContext) {
        const key = notesTagsCountQueryKey(ctx.userID);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await ctx.runRequest(async (reqSignal) => {
          const res = await apiClient.GET('/api/v1/notes/tags', {
            signal: reqSignal,
            params: { query: { sort: 'count' } },
          });
          return { page: requireData(res), response: res.response };
        });
        throwIfAborted(ctx.signal);
        ctx.commitQueryData<InfiniteData<NoteTagList, string | undefined>>(
          'notes',
          key,
          { pages: [fetched.page], pageParams: [undefined] },
          { response: fetched.response },
        );
      },
    },
    {
      id: 'notes:scratchpad',
      app: 'notes',
      kind: 'metadata',
      order: 3,
      async run(ctx: WarmupTaskContext) {
        const key = notesScratchpadQueryKey(ctx.userID);
        if (hasFreshCachedQuery(ctx.queryClient, key)) return;

        const fetched = await ctx.runRequest(async (reqSignal) => {
          const res = await apiClient.GET('/api/v1/notes/scratchpad', { signal: reqSignal });
          return { doc: requireData(res), response: res.response };
        });
        throwIfAborted(ctx.signal);
        if (
          ctx.commitQueryData<ScratchpadDocument>('notes', key, fetched.doc, {
            response: fetched.response,
          })
        ) {
          const store = ctx.getStore();
          if (store && !store.isDisabled()) {
            await store
              .putRecord(
                {
                  app: 'notes',
                  entityType: 'scratchpad',
                  id: 'scratchpad',
                  tier: 'note_body',
                  data: fetched.doc,
                  searchText: fetched.doc.content,
                },
                store.getGeneration(),
              )
              .catch(() => undefined);
          }
        }
      },
    },
  ];
}

async function warmNotesListAndEnqueueBatches(
  ctx: WarmupTaskContext,
  rootFolderID: string,
  progress: {
    pages: NoteList[];
    pageParams: Array<string | undefined>;
    cursor: string | undefined;
    collected: number;
    started: boolean;
    maxSeq: bigint | undefined;
  },
): Promise<void> {
  const preferredSort: NotesSort = ctx.getPreferences()?.notes_sort ?? 'modified';

  // 1. Default landing view on /notes (first registered Note Folder, direct children).
  const rootParams: NotesListWarmupParams = {
    view: 'all',
    parentID: rootFolderID,
    sort: preferredSort,
    direct: true,
    preview: true,
    pinned: false,
    serverRecent: false,
  };
  const rootListKey = notesListWarmupQueryKey(ctx.userID, rootParams);
  if (!hasFreshCachedQuery(ctx.queryClient, rootListKey)) {
    const fetched = await ctx.runRequest(async (reqSignal) => {
      const res = await apiClient.GET('/api/v1/notes', {
        signal: reqSignal,
        headers: { 'X-Outpost-Activity': 'background' },
        params: {
          query: {
            parent_id: rootFolderID,
            sort: preferredSort,
            direct: true,
            preview: true,
          },
        },
      });
      return { page: requireData(res), response: res.response };
    });
    throwIfAborted(ctx.signal);
    ctx.commitQueryData<InfiniteData<NoteList, string | undefined>>(
      'notes',
      rootListKey,
      { pages: [fetched.page], pageParams: [undefined] },
      { response: fetched.response },
    );
  }

  // 2. All notes ordered by modification time (up to 500 IDs for batch body prewarm).
  const allParams: NotesListWarmupParams = {
    view: 'all',
    parentID: null,
    sort: 'modified',
    direct: false,
    preview: true,
    pinned: false,
    serverRecent: false,
  };
  const allListKey = notesListWarmupQueryKey(ctx.userID, allParams);
  let allData =
    ctx.queryClient.getQueryData<InfiniteData<NoteList, string | undefined>>(allListKey);
  const existingNotes = allData?.pages.flatMap((p) => p.items ?? []) ?? [];
  const needsMore =
    !hasFreshCachedQuery(ctx.queryClient, allListKey) ||
    !allData ||
    (existingNotes.length < NOTES_PREWARM_BODY_LIMIT && Boolean(allData.pages.at(-1)?.next_cursor));

  if (needsMore) {
    while (
      (!progress.started || progress.cursor) &&
      progress.collected < NOTES_PREWARM_BODY_LIMIT &&
      progress.pages.length < MAX_LIST_PAGES
    ) {
      throwIfAborted(ctx.signal);
      const pageParam = progress.cursor;
      const page = await ctx.runRequest(async (reqSignal) => {
        const res = await apiClient.GET('/api/v1/notes', {
          signal: reqSignal,
          headers: { 'X-Outpost-Activity': 'background' },
          params: {
            query: {
              sort: 'modified',
              direct: false,
              preview: true,
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        });
        const data = requireData(res);
        const seq = parseLatestSeq(res.response.headers.get('X-Outpost-Latest-Seq'));
        if (seq !== undefined && (progress.maxSeq === undefined || seq > progress.maxSeq)) {
          progress.maxSeq = seq;
        }
        return data;
      });
      progress.started = true;
      progress.pages.push(page);
      progress.pageParams.push(pageParam);
      progress.collected += page.items?.length ?? 0;
      progress.cursor = page.next_cursor ?? undefined;
    }

    throwIfAborted(ctx.signal);
    allData = { pages: [...progress.pages], pageParams: [...progress.pageParams] };
    ctx.commitQueryData('notes', allListKey, allData, { responseSeq: progress.maxSeq });
  }

  const listedNotes = allData?.pages.flatMap((p) => p.items ?? []) ?? [];
  const store = ctx.getStore();
  if (store && !store.isDisabled() && listedNotes.length > 0) {
    // Never downgrade an existing full `note_body` record back to preview-only
    // `core_metadata` (e.g. on saveData/2g or when bodies were already cached).
    const existingRecords = await store.listRecords('notes', 'note').catch(() => []);
    const bodyBackedIDs = new Set(
      existingRecords.filter((rec) => rec.tier === 'note_body').map((rec) => rec.id),
    );
    const records: CacheRecordInput[] = listedNotes
      .filter((note) => !bodyBackedIDs.has(note.id))
      .map((note) => ({
        app: 'notes',
        entityType: 'note',
        id: note.id,
        tier: 'core_metadata',
        data: note,
        searchText: [note.title, note.preview_markdown].filter(Boolean).join(' '),
      }));
    if (records.length > 0) {
      await store.putRecords(records, store.getGeneration()).catch(() => undefined);
    }
  }

  // Deduplicate & take the top 500 most-recently-modified note IDs for batch body prewarm.
  const uniqueByID = new Map<string, ListedNote>();
  for (const note of listedNotes) {
    if (!uniqueByID.has(note.id)) uniqueByID.set(note.id, note);
  }
  const topIDs = [...uniqueByID.values()]
    .sort(compareByModifiedDesc)
    .slice(0, NOTES_PREWARM_BODY_LIMIT)
    .map((n) => n.id);

  if (topIDs.length === 0) return;

  // Split into chunks for POST /api/v1/notes/batch (body phase; skipped on saveData/2g/slow-2g).
  let chunkIndex = 0;
  for (let i = 0; i < topIDs.length; i += NOTES_BATCH_CHUNK_SIZE) {
    const chunk = topIDs.slice(i, i + NOTES_BATCH_CHUNK_SIZE);
    const idx = chunkIndex++;
    ctx.enqueue({
      id: `notes:batch:${idx}`,
      app: 'notes',
      kind: 'body',
      order: idx,
      async run(batchCtx) {
        await runNotesBatchChunk(batchCtx, chunk, 0);
      },
    });
  }
}

async function runNotesBatchChunk(
  ctx: WarmupTaskContext,
  requestedIDs: readonly string[],
  retryDepth: number,
): Promise<void> {
  const caps = ctx.getCapabilities();
  if (caps && !ctx.hasCapability(NOTES_BATCH_CAPABILITY)) return;

  const missingOrStale = requestedIDs.filter(
    (id) => !hasFreshCachedQuery(ctx.queryClient, notesDocumentQueryKey(ctx.userID, id)),
  );
  if (missingOrStale.length === 0) return;

  const fetched = await ctx.runRequest(async (reqSignal) => {
    const res = await apiClient.POST('/api/v1/notes/batch', {
      signal: reqSignal,
      headers: { 'X-Outpost-Activity': 'background' },
      body: { item_ids: missingOrStale },
    });
    return { batch: requireData(res), response: res.response };
  });
  throwIfAborted(ctx.signal);

  const items = fetched.batch.items ?? [];
  const store = ctx.getStore();
  const records: CacheRecordInput[] = [];
  for (const item of items) {
    const noteDoc = batchItemToNoteDocument(item);
    const key = notesDocumentQueryKey(ctx.userID, item.id);
    if (!hasFreshCachedQuery(ctx.queryClient, key)) {
      if (ctx.commitQueryData('notes', key, noteDoc, { response: fetched.response })) {
        records.push({
          app: 'notes',
          entityType: 'note',
          id: item.id,
          tier: 'note_body',
          data: item,
          searchText: [item.title, item.content, ...(item.tags ?? [])].filter(Boolean).join('\n'),
        });
      }
    }
  }
  if (store && !store.isDisabled() && records.length > 0) {
    await store.putRecords(records, store.getGeneration()).catch(() => undefined);
  }

  // Re-enqueue notes left out by the server's 8 MiB batch response budget,
  // provided this call made forward progress.
  const truncated = fetched.batch.truncated_ids ?? [];
  if (truncated.length > 0 && items.length > 0 && retryDepth < 20) {
    const nextRetry = retryDepth + 1;
    ctx.enqueue({
      id: `notes:batch:trunc:${nextRetry}:${truncated[0]}`,
      app: 'notes',
      kind: 'body',
      order: 1000 + nextRetry,
      async run(subCtx) {
        await runNotesBatchChunk(subCtx, truncated, nextRetry);
      },
    });
  }
}
