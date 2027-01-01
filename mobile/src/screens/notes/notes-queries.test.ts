import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, type InfiniteData } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import { WorkspaceRuntimeProvider, createStaticWorkspaceRuntime } from '@/core';
import { createTestMobileAppStores } from '@/core/runtime/test-harness';
import type { NoteList, NotesReadThroughStore, NotesStoreFetchResult } from '@/stores';

import { applyInlineNoteTags, extractNoteTagsFromMarkdown } from './note-tags';
import {
  ALL_NOTES_SCOPE,
  NOTES_PAGE_LIMIT,
  NOTES_QUERY_KEYS,
  NotesRequestError,
  PINNED_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  RECENTLY_DELETED_SCOPE,
  aggregateNoteTags,
  buildNotesFolderTree,
  buildNotesListQueryParams,
  compareNotesByRecent,
  deriveNoteFoldersFromItems,
  countNoteItems,
  countNotesFromFolderList,
  filterNoteItemsForScope,
  isFolderScope,
  isNoteTrashEntry,
  noteListPreview,
  noteMatchesAnyTag,
  orderNotesForScope,
  resolveInitialNotesScope,
  sortNoteItems,
  trashEntryFolder,
  trashEntryName,
  useNotesLibrary,
  type NoteFolder,
  type NoteFolderList,
  type NoteListItem,
  type NotesLibrary,
  type NotesTagCount,
  type UseNotesLibraryOptions,
} from './notes-queries';

function note(overrides: Partial<NoteListItem> & { id: string }): NoteListItem {
  return {
    title: overrides.id,
    name: `${overrides.id}.md`,
    path: `Notes/${overrides.id}.md`,
    relPath: `${overrides.id}.md`,
    parentId: 'itm_root',
    noteFolderId: 'itm_root',
    pinned: false,
    modifiedAt: '2026-12-01T00:00:00Z',
    preview: '',
    tags: [],
    sizeBytes: 10,
    ...overrides,
  };
}

const folders: NoteFolder[] = [
  { id: 'itm_root', name: 'Notes', path: 'Notes' },
  { id: 'itm_work', name: 'Work', path: 'Notes/Work' },
  { id: 'itm_q4', name: 'Q4', path: 'Notes/Work/Q4' },
  { id: 'itm_archive', name: 'Archive', path: 'Notes/Archive' },
];

describe('Notes list helpers', () => {
  it('floats pinned notes first, then honors modified / name / created sort', () => {
    const items = [
      note({ id: 'b', title: 'beta', modifiedAt: '2026-12-03T00:00:00Z' }),
      note({ id: 'a', title: 'Alpha 10', modifiedAt: '2026-12-01T00:00:00Z' }),
      note({ id: 'c', title: 'Alpha 9', modifiedAt: '2026-12-02T00:00:00Z' }),
      note({ id: 'p', title: 'zeta', pinned: true, modifiedAt: '2026-11-01T00:00:00Z' }),
    ];
    expect(sortNoteItems(items, 'modified').map((n) => n.id)).toEqual(['p', 'b', 'c', 'a']);
    // Natural, case-insensitive name order ("Alpha 9" before "Alpha 10").
    expect(sortNoteItems(items, 'name').map((n) => n.id)).toEqual(['p', 'c', 'a', 'b']);
    // Offline has no creation time: created falls back to most recently modified.
    expect(sortNoteItems(items, 'created').map((n) => n.id)).toEqual(['p', 'b', 'c', 'a']);
  });

  it('orders modified times by instant, not by text, across offsets and fractions', () => {
    const items = [
      // 09:30Z: earlier than 10:00Z, though its text sorts after it.
      note({ id: 'offset', modifiedAt: '2026-12-01T11:30:00+02:00' }),
      note({ id: 'utc', modifiedAt: '2026-12-01T10:00:00Z' }),
      note({ id: 'fraction', modifiedAt: '2026-12-01T10:00:00.5Z' }),
    ];
    expect(sortNoteItems(items, 'modified').map((n) => n.id)).toEqual([
      'fraction',
      'utc',
      'offset',
    ]);
  });

  it('matches #tags with OR semantics, nested descendants, and no case sensitivity', () => {
    expect(noteMatchesAnyTag(['Work/Q4'], ['work'])).toBe(true);
    expect(noteMatchesAnyTag(['home'], ['work', '#Home'])).toBe(true);
    expect(noteMatchesAnyTag(['workshop'], ['work'])).toBe(false);
    expect(noteMatchesAnyTag([], ['work'])).toBe(false);
    expect(noteMatchesAnyTag([], [])).toBe(true);
  });

  it('filters offline rows by scope (direct folder children only) and tags', () => {
    const items = [
      note({ id: 'root', parentId: 'itm_root', tags: ['home'] }),
      note({ id: 'work', parentId: 'itm_work', pinned: true, tags: ['work'] }),
      note({ id: 'q4', parentId: 'itm_q4', tags: ['work/q4'] }),
    ];
    expect(filterNoteItemsForScope(items, ALL_NOTES_SCOPE, []).map((n) => n.id)).toEqual([
      'root',
      'work',
      'q4',
    ]);
    expect(filterNoteItemsForScope(items, PINNED_NOTES_SCOPE, []).map((n) => n.id)).toEqual([
      'work',
    ]);
    expect(filterNoteItemsForScope(items, 'itm_work', []).map((n) => n.id)).toEqual(['work']);
    expect(filterNoteItemsForScope(items, ALL_NOTES_SCOPE, ['work']).map((n) => n.id)).toEqual([
      'work',
      'q4',
    ]);
    expect(
      filterNoteItemsForScope(items, ALL_NOTES_SCOPE, ['home', 'work/q4']).map((n) => n.id),
    ).toEqual(['root', 'q4']);
  });

  it('counts notes from the server folder list and from offline rows', () => {
    expect(
      countNotesFromFolderList({
        items: folders,
        note_counts: [
          { folder_id: 'itm_root', count: 2 },
          { folder_id: 'itm_work', count: 3 },
        ],
        pinned_count: 4,
      }),
    ).toEqual({ total: 5, pinned: 4, byFolder: { itm_root: 2, itm_work: 3 } });
    expect(
      countNoteItems([
        note({ id: 'a', parentId: 'itm_work', pinned: true }),
        note({ id: 'b', parentId: 'itm_work' }),
        note({ id: 'c', parentId: 'itm_root' }),
      ]),
    ).toEqual({ total: 3, pinned: 1, byFolder: { itm_work: 2, itm_root: 1 } });
  });

  it('aggregates offline tags with parent paths counted once per note', () => {
    expect(
      aggregateNoteTags([
        note({ id: 'a', tags: ['work/q4', 'work'] }),
        note({ id: 'b', tags: ['work/q1'] }),
        note({ id: 'c', tags: ['home'] }),
      ]),
    ).toEqual([
      { tag: 'work', count: 2 },
      { tag: 'home', count: 1 },
      { tag: 'work/q1', count: 1 },
      { tag: 'work/q4', count: 1 },
    ]);
  });

  it('builds the drawer folder tree from folders inside the Notes folder', () => {
    const tree = buildNotesFolderTree(folders);
    expect(tree.map((node) => node.folder.name)).toEqual(['Archive', 'Work']);
    expect(tree[1]!.children.map((node) => [node.folder.name, node.depth])).toEqual([['Q4', 1]]);
    expect(buildNotesFolderTree([])).toEqual([]);
  });

  it('rebuilds the Notes folder and note-holding folders from offline paths', () => {
    expect(
      deriveNoteFoldersFromItems([
        note({ id: 'a', path: 'Notes/a.md', relPath: 'a.md', parentId: 'itm_root' }),
        note({ id: 'b', path: 'Notes/Work/Q4/b.md', relPath: 'Work/Q4/b.md', parentId: 'itm_q4' }),
        note({ id: 'c', path: 'Notes/Work/Q4/c.md', relPath: 'Work/Q4/c.md', parentId: 'itm_q4' }),
      ]),
    ).toEqual([
      { id: 'itm_root', name: 'Notes', path: 'Notes' },
      { id: 'itm_q4', name: 'Q4', path: 'Notes/Work/Q4' },
    ]);
    expect(deriveNoteFoldersFromItems([])).toEqual([]);
  });

  it('opens on the remembered list, or All notes when it is unknown or its folder is gone', () => {
    expect(resolveInitialNotesScope(null, folders)).toBe(ALL_NOTES_SCOPE);
    expect(resolveInitialNotesScope(PINNED_NOTES_SCOPE, null)).toBe(PINNED_NOTES_SCOPE);
    expect(resolveInitialNotesScope(RECENTLY_DELETED_SCOPE, folders)).toBe(RECENTLY_DELETED_SCOPE);
    expect(resolveInitialNotesScope('itm_work', folders)).toBe('itm_work');
    expect(resolveInitialNotesScope('itm_gone', folders)).toBe(ALL_NOTES_SCOPE);
    // The Notes folder itself is not a list of its own; All notes covers it.
    expect(resolveInitialNotesScope('itm_root', folders)).toBe(ALL_NOTES_SCOPE);
    // Folders not loaded yet: keep the remembered folder.
    expect(resolveInitialNotesScope('itm_gone', null)).toBe('itm_gone');
  });

  it('builds a calm preview line without frontmatter or Markdown marks', () => {
    expect(noteListPreview('---\ntags: [a]\n---\n# Title\nSome **bold** text')).toBe(
      'Some bold text',
    );
    expect(noteListPreview('')).toBe('');
    expect(noteListPreview(undefined)).toBe('');
  });
});

describe('applyInlineNoteTags', () => {
  it('appends new tags on one trailing line and skips tags the note already has', () => {
    expect(applyInlineNoteTags('Body text', ['work', '#home'], [])).toBe(
      'Body text\n\n#work #home\n',
    );
    expect(applyInlineNoteTags('Body #work', ['Work', 'home'], [], ['work'])).toBe(
      'Body #work\n\n#home\n',
    );
    expect(applyInlineNoteTags('', ['a'], [])).toBe('#a\n');
    // Stale or missing device tags: a tag already written inline is not added twice,
    // but one only inside a code fence still is.
    expect(applyInlineNoteTags('Body #work', ['work'], [], [])).toBe('Body #work');
    expect(applyInlineNoteTags('```\n#work\n```', ['work'], [], [])).toBe(
      '```\n#work\n```\n\n#work\n',
    );
  });

  it('removes whole inline tags and YAML frontmatter tags while preserving inline/fenced code and other keys', () => {
    const source = [
      '---',
      'title: Plan',
      'tags: [work, keep]',
      '---',
      'Plan #work, (#work), [#work], `#work`, and #workshop.',
      '```',
      '#work stays in code',
      '```',
      '',
      '#work',
    ].join('\n');
    expect(applyInlineNoteTags(source, [], ['work'])).toBe(
      [
        '---',
        'title: Plan',
        'tags: [keep]',
        '---',
        'Plan , , , `#work`, and #workshop.',
        '```',
        '#work stays in code',
        '```',
        '',
      ].join('\n'),
    );

    const blockFm = ['---', 'title: Block', 'tags:', '  - launch', '---', 'Body text'].join('\n');
    expect(applyInlineNoteTags(blockFm, [], ['launch'])).toBe(
      ['---', 'title: Block', '---', 'Body text'].join('\n'),
    );
  });

  it('returns the content unchanged when there is nothing to add or remove', () => {
    expect(applyInlineNoteTags('Same #a', [], [])).toBe('Same #a');
    expect(applyInlineNoteTags('Same #a', ['a'], [], ['a'])).toBe('Same #a');
  });
});

describe('Trash entries', () => {
  it('keeps notes and folders, drops attachments, and names them like web', () => {
    const md = {
      id: 't1',
      kind: 'file' as const,
      original_path: 'Notes/Work/Plan.md',
      expires_at: '',
      size_bytes: 1,
    };
    const img = { ...md, id: 't2', original_path: 'Notes/Work/photo.png' };
    const dir = { ...md, id: 't3', kind: 'folder' as const, original_path: 'Notes/Old' };
    expect([md, img, dir].filter(isNoteTrashEntry).map((item) => item.id)).toEqual(['t1', 't3']);
    expect(trashEntryName(md)).toBe('Plan');
    expect(trashEntryFolder(md)).toBe('Work');
    expect(trashEntryName(dir)).toBe('Old');
  });
});

describe('Recent notes scope & ADR-0037 capability fallback', () => {
  it('treats recent as a virtual scope remembered across launches', () => {
    expect(RECENT_NOTES_SCOPE).toBe('recent');
    expect(isFolderScope(RECENT_NOTES_SCOPE)).toBe(false);
    expect(resolveInitialNotesScope(RECENT_NOTES_SCOPE, folders)).toBe(RECENT_NOTES_SCOPE);
  });

  it('builds view=recent query without folder, direct, pinned, tag, or sort when server supports it', () => {
    const queryWithCap = buildNotesListQueryParams(
      { scopeId: RECENT_NOTES_SCOPE, tags: ['work'], sort: 'name', serverRecent: true },
      'cur_2',
    );
    expect(queryWithCap).toEqual({
      view: 'recent',
      preview: true,
      limit: 100,
      cursor: 'cur_2',
    });

    const queryFirstPage = buildNotesListQueryParams(
      { scopeId: RECENT_NOTES_SCOPE, tags: [], sort: 'name', serverRecent: true },
      undefined,
    );
    expect(queryFirstPage).toEqual({
      view: 'recent',
      preview: true,
      limit: 100,
    });
  });

  it('omits view=recent and falls back to sort=modified on older servers lacking notes_recent_view', () => {
    const fallbackQuery = buildNotesListQueryParams(
      { scopeId: RECENT_NOTES_SCOPE, tags: [], sort: 'name', serverRecent: false },
      'cur_old',
    );
    expect(fallbackQuery).toEqual({
      sort: 'modified',
      preview: true,
      limit: 100,
      cursor: 'cur_old',
    });
    expect(fallbackQuery).not.toHaveProperty('view');
  });

  it('sorts Recent strictly by modified_at DESC without pinned-first boost (matching server tie-breakers)', () => {
    const items = [
      note({
        id: 'pinned_old',
        title: 'Pinned Old',
        pinned: true,
        modifiedAt: '2026-12-01T10:00:00Z',
      }),
      note({
        id: 'unpinned_new',
        title: 'Newest',
        pinned: false,
        modifiedAt: '2026-12-20T10:00:00Z',
      }),
      note({ id: 'tie_b', title: 'Bravo', pinned: false, modifiedAt: '2026-12-15T10:00:00Z' }),
      note({ id: 'tie_a', title: 'alpha', pinned: false, modifiedAt: '2026-12-15T10:00:00Z' }),
    ];
    expect([...items].sort(compareNotesByRecent).map((n) => n.id)).toEqual([
      'unpinned_new',
      'tie_a',
      'tie_b',
      'pinned_old',
    ]);
    // Older-server fallback re-sorts client-side without pin boost.
    expect(orderNotesForScope(items, RECENT_NOTES_SCOPE, false).map((n) => n.id)).toEqual([
      'unpinned_new',
      'tie_a',
      'tie_b',
      'pinned_old',
    ]);
    // Capable server order is preserved verbatim (no pinned-first boost applied!).
    const serverOrdered = [items[1]!, items[3]!, items[2]!, items[0]!];
    expect(orderNotesForScope(serverOrdered, RECENT_NOTES_SCOPE, true).map((n) => n.id)).toEqual([
      'unpinned_new',
      'tie_a',
      'tie_b',
      'pinned_old',
    ]);
    // All notes still floats pinned notes first.
    expect(orderNotesForScope(serverOrdered, ALL_NOTES_SCOPE, false).map((n) => n.id)).toEqual([
      'pinned_old',
      'unpinned_new',
      'tie_a',
      'tie_b',
    ]);
  });

  it('extracts canonical Unicode inline and frontmatter tags while rejecting #123, -#tag, inline code, URLs, and wikilinks', () => {
    const md = [
      '---',
      'tags:',
      '  - project/alpha',
      '  - "#Planning"',
      '  - "123"',
      '---',
      'Body with #work, #café, (#work/q4), -#not-a-tag, #123, `#inline-code`, ``#multi-code``.',
      'See https://example.com/#url-anchor and [[Other#heading-anchor]].',
      '```',
      '#ignored-in-code',
      '```',
      'Inline #home, and duplicate #WORK.',
    ].join('\n');
    expect(extractNoteTagsFromMarkdown(md)).toEqual([
      'project/alpha',
      'Planning',
      'work',
      'café',
      'work/q4',
      'home',
    ]);
  });
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fetchOk<T>(data: T): NotesStoreFetchResult<T> {
  return {
    data,
    latestSeq: null,
    cacheWrite: {
      status: 'scheduled',
      committed: false,
      writtenCount: 0,
      fencedDroppedCount: 0,
      staleDroppedCount: 0,
      droppedByFence: false,
    },
  };
}

describe('useNotesLibrary on stores.notes + useSeedQueryFromCache (#1771)', () => {
  const cachedFolderList: NoteFolderList = {
    items: [
      { id: 'itm_root', name: 'Notes', path: 'Notes' },
      { id: 'itm_work', name: 'Work', path: 'Notes/Work' },
      { id: 'itm_ideas', name: 'Ideas', path: 'Notes/Ideas' },
    ],
    note_counts: [
      { folder_id: 'itm_root', count: 1 },
      { folder_id: 'itm_work', count: 1 },
    ],
    pinned_count: 1,
  };

  const cachedSummaries = [
    {
      noteId: 'nte_cached_1',
      title: 'Cached Roadmap',
      name: 'Cached Roadmap.md',
      path: 'Notes/Work/Cached Roadmap.md',
      relPath: 'Work/Cached Roadmap.md',
      parentId: 'itm_work',
      noteFolderId: 'itm_root',
      pinned: true,
      tags: ['work/q4'],
      contentPrefix: '# Cached Roadmap\n\nShip **cached** list',
      contentBytes: 42,
      etag: '"c1"',
      modifiedAt: '2026-12-20T10:00:00Z',
      lastOpenedMs: 1000,
    },
    {
      noteId: 'nte_cached_2',
      title: 'Cached Home',
      name: 'Cached Home.md',
      path: 'Notes/Cached Home.md',
      relPath: 'Cached Home.md',
      parentId: 'itm_root',
      noteFolderId: 'itm_root',
      pinned: false,
      tags: ['home'],
      contentPrefix: 'Milk and eggs',
      contentBytes: 20,
      etag: '"c2"',
      modifiedAt: '2026-12-19T10:00:00Z',
      lastOpenedMs: 500,
    },
  ];

  function createPrefsApiClient(): OutpostApiClient & { readonly GET: jest.Mock } {
    return {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/me/preferences') {
          return {
            response: new Response(null, { status: 200 }),
            data: { notes_sort: 'modified', notes_layout: 'comfortable' },
          };
        }
        throw new Error(`Unexpected direct apiClient.GET(${route})`);
      }),
    } as unknown as OutpostApiClient & { readonly GET: jest.Mock };
  }

  function newTestQueryClient() {
    return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  }

  function makeProbe(onValue: (lib: NotesLibrary) => void) {
    return function Probe(props: UseNotesLibraryOptions) {
      const library = useNotesLibrary(props);
      onValue(library);
      return null;
    };
  }

  it('seeds folders, list page, and tags from WorkspaceRuntimeProvider stores.notes via useSeedQueryFromCache while live fetches are pending, then reconciles quietly', async () => {
    const qc = newTestQueryClient();
    const foldersDef = createDeferred<NotesStoreFetchResult<NoteFolderList>>();
    const listDef = createDeferred<NotesStoreFetchResult<NoteList>>();
    const tagsDef = createDeferred<NotesStoreFetchResult<NotesTagCount[]>>();

    const notesStore: NotesReadThroughStore = createTestMobileAppStores({
      notes: {
        readFolderTreeSnapshot: jest.fn(async () => cachedFolderList),
        readOfflineSummaries: jest.fn(async () => cachedSummaries),
        fetchFolderTree: jest.fn(() => foldersDef.promise),
        fetchNotesPage: jest.fn(() => listDef.promise),
        fetchTags: jest.fn(() => tagsDef.promise),
      },
    }).notes;

    const apiClient = createPrefsApiClient();
    const runtime = createStaticWorkspaceRuntime({
      queryClient: qc,
      signedInSession: { apiClient },
      activeWorkspace: { stores: createTestMobileAppStores({ notes: notesStore }) },
    });

    let latest: NotesLibrary | undefined;
    const Probe = makeProbe((lib) => {
      latest = lib;
    });

    const RuntimeProvider = (p: React.PropsWithChildren<{ readonly runtime: typeof runtime }>) =>
      WorkspaceRuntimeProvider({ runtime: p.runtime, children: p.children });
    const view = await render(
      React.createElement(
        RuntimeProvider,
        { runtime },
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(Probe, {
            apiClient,
            isOffline: false,
            scopeId: ALL_NOTES_SCOPE,
            tags: [],
            capabilities: [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW],
          }),
        ),
      ),
    );

    try {
      await waitFor(() => {
        expect(latest?.isLoading).toBe(false);
        expect(latest?.notes.map((n) => n.id)).toEqual(['nte_cached_1', 'nte_cached_2']);
        expect(latest?.folders?.map((f) => f.id)).toEqual(['itm_root', 'itm_work', 'itm_ideas']);
        expect(latest?.tags.map((t) => `${t.tag}:${t.count}`)).toEqual([
          'home:1',
          'work:1',
          'work/q4:1',
        ]);
      });

      const listKey = NOTES_QUERY_KEYS.list({
        scopeId: ALL_NOTES_SCOPE,
        tags: [],
        sort: 'modified',
        serverRecent: false,
      });
      const seeded = qc.getQueryData<InfiniteData<NoteList, string | undefined>>(listKey);
      expect(seeded?.pages[0]?.has_more).toBe(false);
      expect(seeded?.pages[0]?.next_cursor).toBeNull();
      expect(latest?.hasNextPage).toBe(false);
      expect(notesStore.fetchFolderTree).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundCacheWrite: true }),
      );
      expect(notesStore.fetchNotesPage).toHaveBeenCalledWith(
        expect.objectContaining({
          request: {
            scopeId: ALL_NOTES_SCOPE,
            tags: [],
            sort: 'modified',
            serverRecent: false,
          },
          capabilities: [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW],
        }),
      );
      expect(notesStore.readOfflineSummaries).toHaveBeenCalledTimes(1);
      expect(notesStore.fetchTags).toHaveBeenCalledTimes(1);
      // Direct apiClient.GET is only used for /api/v1/me/preferences, never for notes folders/list/tags.
      const directRoutes = apiClient.GET.mock.calls.map((call) => call[0]);
      expect(directRoutes).not.toContain('/api/v1/notes/folders');
      expect(directRoutes).not.toContain('/api/v1/notes');
      expect(directRoutes).not.toContain('/api/v1/notes/tags');

      await act(async () => {
        foldersDef.resolve(
          fetchOk({
            items: [
              { id: 'itm_root', name: 'Notes', path: 'Notes' },
              { id: 'itm_live', name: 'Live', path: 'Notes/Live' },
            ],
            note_counts: [{ folder_id: 'itm_live', count: 1 }],
            pinned_count: 0,
          }),
        );
        listDef.resolve(
          fetchOk({
            items: [
              {
                id: 'nte_live_1',
                title: 'Live Note',
                name: 'Live Note.md',
                path: 'Notes/Live/Live Note.md',
                rel_path: 'Live/Live Note.md',
                parent_id: 'itm_live',
                note_folder_id: 'itm_root',
                pinned: false,
                size_bytes: 12,
                modified_at: '2026-12-21T10:00:00Z',
                preview_markdown: 'Live body',
              },
            ],
            has_more: true,
            next_cursor: 'cur_2',
          }),
        );
        tagsDef.resolve(fetchOk([{ tag: 'live', count: 5 }]));
      });

      await waitFor(() => {
        expect(latest?.notes.map((n) => n.id)).toEqual(['nte_live_1']);
        expect(latest?.folders?.map((f) => f.id)).toEqual(['itm_root', 'itm_live']);
        expect(latest?.tags).toEqual([{ tag: 'live', count: 5 }]);
        expect(latest?.hasNextPage).toBe(true);
      });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('keeps an undownloaded folder in loading state (no false empty seed) until fetchNotesPage resolves', async () => {
    const qc = newTestQueryClient();
    const listDef = createDeferred<NotesStoreFetchResult<NoteList>>();
    const notesStore: NotesReadThroughStore = createTestMobileAppStores({
      notes: {
        readFolderTreeSnapshot: jest.fn(async () => cachedFolderList),
        readOfflineSummaries: jest.fn(async () => cachedSummaries),
        fetchFolderTree: jest.fn(async () => fetchOk(cachedFolderList)),
        fetchNotesPage: jest.fn(() => listDef.promise),
        fetchTags: jest.fn(async () => fetchOk([])),
      },
    }).notes;

    const apiClient = createPrefsApiClient();
    let latest: NotesLibrary | undefined;
    const Probe = makeProbe((lib) => {
      latest = lib;
    });

    const view = await render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(Probe, {
          apiClient,
          notesStore,
          isOffline: false,
          scopeId: 'itm_ideas',
          tags: [],
          capabilities: [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW],
        }),
      ),
    );

    try {
      await waitFor(() => expect(notesStore.fetchNotesPage).toHaveBeenCalledTimes(1));
      expect(latest?.isLoading).toBe(true);
      expect(latest?.notes).toEqual([]);

      await act(async () => {
        listDef.resolve(
          fetchOk({
            items: [
              {
                id: 'nte_idea_1',
                title: 'Idea',
                name: 'Idea.md',
                path: 'Notes/Ideas/Idea.md',
                rel_path: 'Ideas/Idea.md',
                parent_id: 'itm_ideas',
                note_folder_id: 'itm_root',
                pinned: false,
                size_bytes: 10,
                modified_at: '2026-12-21T10:00:00Z',
                preview_markdown: 'Fresh idea',
              },
            ],
            has_more: false,
            next_cursor: null,
          }),
        );
      });

      await waitFor(() => {
        expect(latest?.isLoading).toBe(false);
        expect(latest?.notes.map((n) => n.id)).toEqual(['nte_idea_1']);
      });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('serves offline summaries, derived folders, and tags from stores.notes when offline or on live network error', async () => {
    const qc = newTestQueryClient();
    const notesStore: NotesReadThroughStore = createTestMobileAppStores({
      notes: {
        readFolderTreeSnapshot: jest.fn(async () => null),
        readOfflineSummaries: jest.fn(async () => cachedSummaries),
        fetchFolderTree: jest.fn(async () => {
          throw new TypeError('Network request failed');
        }),
        fetchNotesPage: jest.fn(async () => {
          throw new TypeError('Network request failed');
        }),
        fetchTags: jest.fn(async () => {
          throw new TypeError('Network request failed');
        }),
      },
    }).notes;

    const apiClient = createPrefsApiClient();
    let latest: NotesLibrary | undefined;
    const Probe = makeProbe((lib) => {
      latest = lib;
    });

    const view = await render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(Probe, {
          apiClient,
          notesStore,
          isOffline: true,
          scopeId: ALL_NOTES_SCOPE,
          tags: [],
          capabilities: [],
        }),
      ),
    );

    try {
      await waitFor(() => {
        expect(latest?.source).toBe('offline');
        expect(latest?.isLoading).toBe(false);
        expect(latest?.notes.map((n) => n.id)).toEqual(['nte_cached_1', 'nte_cached_2']);
        expect(latest?.folders?.map((f) => f.id)).toEqual(['itm_root', 'itm_work']);
        expect(latest?.counts).toEqual({
          total: 2,
          pinned: 1,
          byFolder: { itm_work: 1, itm_root: 1 },
        });
      });
      expect(notesStore.fetchFolderTree).not.toHaveBeenCalled();
      expect(notesStore.fetchNotesPage).not.toHaveBeenCalled();
      expect(notesStore.fetchTags).not.toHaveBeenCalled();

      // Online with a network failure falls back to offline rows + source === 'offline'.
      await view.rerender(
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(Probe, {
            apiClient,
            notesStore,
            isOffline: false,
            scopeId: ALL_NOTES_SCOPE,
            tags: [],
            capabilities: [],
          }),
        ),
      );

      await waitFor(() => {
        expect(notesStore.fetchNotesPage).toHaveBeenCalledTimes(1);
        expect(latest?.source).toBe('offline');
        expect(latest?.error).toBeNull();
        expect(latest?.notes.map((n) => n.id)).toEqual(['nte_cached_1', 'nte_cached_2']);
      });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('re-triggers useSeedQueryFromCache when notesStore transitions null -> ready while live requests stay pending', async () => {
    const qc = newTestQueryClient();
    const pendingList = createDeferred<NotesStoreFetchResult<NoteList>>();
    const pendingFolders = createDeferred<NotesStoreFetchResult<NoteFolderList>>();
    const pendingTags = createDeferred<NotesStoreFetchResult<NotesTagCount[]>>();
    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/me/preferences') {
          return {
            response: new Response(null, { status: 200 }),
            data: { notes_sort: 'modified', notes_layout: 'comfortable' },
          };
        }
        return await new Promise<never>(() => undefined);
      }),
    } as unknown as OutpostApiClient;

    const notesStore: NotesReadThroughStore = createTestMobileAppStores({
      notes: {
        readFolderTreeSnapshot: jest.fn(async () => cachedFolderList),
        readOfflineSummaries: jest.fn(async () => cachedSummaries),
        fetchFolderTree: jest.fn(() => pendingFolders.promise),
        fetchNotesPage: jest.fn(() => pendingList.promise),
        fetchTags: jest.fn(() => pendingTags.promise),
      },
    }).notes;

    let latest: NotesLibrary | undefined;
    const Probe = makeProbe((lib) => {
      latest = lib;
    });

    const view = await render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(Probe, {
          apiClient,
          notesStore: null,
          isOffline: false,
          scopeId: ALL_NOTES_SCOPE,
          tags: [],
          capabilities: [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW],
        }),
      ),
    );

    try {
      expect(latest?.isLoading).toBe(true);
      expect(latest?.notes).toEqual([]);

      await view.rerender(
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(Probe, {
            apiClient,
            notesStore,
            isOffline: false,
            scopeId: ALL_NOTES_SCOPE,
            tags: [],
            capabilities: [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW],
          }),
        ),
      );

      await waitFor(() => {
        expect(latest?.isLoading).toBe(false);
        expect(latest?.notes.map((n) => n.id)).toEqual(['nte_cached_1', 'nte_cached_2']);
        expect(latest?.folders?.map((f) => f.id)).toEqual(['itm_root', 'itm_work', 'itm_ideas']);
      });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('caps seeded list page at NOTES_PAGE_LIMIT, surfaces server 500 errors instead of masquerading seeded rows as live, and keeps tags reactive when fetchTags fails', async () => {
    const qc = newTestQueryClient();
    const listDef = createDeferred<NotesStoreFetchResult<NoteList>>();
    const manySummaries = Array.from({ length: NOTES_PAGE_LIMIT + 5 }, (_, idx) => ({
      noteId: `nte_bulk_${idx}`,
      title: `Bulk ${idx}`,
      name: `Bulk ${idx}.md`,
      path: `Notes/Bulk ${idx}.md`,
      relPath: `Bulk ${idx}.md`,
      parentId: 'itm_root',
      noteFolderId: 'itm_root',
      pinned: false,
      tags: idx === 0 ? ['local-tag'] : [],
      contentPrefix: `Preview ${idx}`,
      contentBytes: 16,
      etag: `"e${idx}"`,
      modifiedAt: '2026-12-20T10:00:00Z',
      lastOpenedMs: 0,
    }));
    let summariesState = manySummaries;

    const notesStore: NotesReadThroughStore = createTestMobileAppStores({
      notes: {
        readFolderTreeSnapshot: jest.fn(async () => cachedFolderList),
        readOfflineSummaries: jest.fn(async () => summariesState),
        fetchFolderTree: jest.fn(async () => fetchOk(cachedFolderList)),
        fetchNotesPage: jest.fn(() => listDef.promise),
        fetchTags: jest.fn(async () => {
          throw new NotesRequestError(500, 'Tags failed');
        }),
      },
    }).notes;

    const apiClient = createPrefsApiClient();
    let latest: NotesLibrary | undefined;
    const Probe = makeProbe((lib) => {
      latest = lib;
    });

    const view = await render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(Probe, {
          apiClient,
          notesStore,
          isOffline: false,
          scopeId: ALL_NOTES_SCOPE,
          tags: [],
          capabilities: [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW],
        }),
      ),
    );

    try {
      const listKey = NOTES_QUERY_KEYS.list({
        scopeId: ALL_NOTES_SCOPE,
        tags: [],
        sort: 'modified',
        serverRecent: false,
      });

      await waitFor(() => {
        expect(latest?.isLoading).toBe(false);
        expect(latest?.notes).toHaveLength(NOTES_PAGE_LIMIT + 5);
        const seeded = qc.getQueryData<InfiniteData<NoteList, string | undefined>>(listKey);
        expect(seeded?.pages[0]?.items).toHaveLength(NOTES_PAGE_LIMIT);
      });

      // Server 500 on live list must clear the cached preview so the error UI surfaces.
      await act(async () => {
        listDef.reject(new NotesRequestError(500, 'Server unavailable'));
      });

      await waitFor(() => {
        expect(latest?.error).toBe('Server unavailable');
        expect(latest?.source).toBe('live');
        expect(latest?.notes).toEqual([]);
      });

      // Because fetchTags failed, tags still track local offline summary updates.
      summariesState = [
        ...manySummaries,
        {
          ...manySummaries[0]!,
          noteId: 'nte_extra_tag',
          title: 'Extra',
          name: 'Extra.md',
          path: 'Notes/Extra.md',
          relPath: 'Extra.md',
          tags: ['added-locally'],
        },
      ];
      await act(async () => {
        await qc.invalidateQueries({ queryKey: NOTES_QUERY_KEYS.offline });
      });

      await waitFor(() => {
        expect(latest?.tags.some((t) => t.tag === 'added-locally')).toBe(true);
      });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('loads folders, notes, tags, and refetch online when notesStore === null (storage_error / signed_in_hydrating)', async () => {
    const qc = newTestQueryClient();
    let listCallCount = 0;
    const apiClient = {
      GET: jest.fn(
        async (route: string, init?: { params?: { query?: Record<string, unknown> } }) => {
          if (route === '/api/v1/me/preferences') {
            return {
              response: new Response(null, { status: 200 }),
              data: { notes_sort: 'modified', notes_layout: 'comfortable' },
            };
          }
          if (route === '/api/v1/notes/folders') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [{ id: 'itm_root', name: 'Notes', path: 'Notes' }],
                note_counts: [{ folder_id: 'itm_work', count: 1 }],
                pinned_count: 0,
              },
            };
          }
          if (route === '/api/v1/drive/items') {
            const parentId = init?.params?.query?.parent_id;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items:
                  parentId === 'itm_root'
                    ? [
                        {
                          id: 'itm_work',
                          kind: 'folder',
                          name: 'Work',
                          path: 'Notes/Work',
                          has_subfolders: false,
                        },
                      ]
                    : [],
                next_cursor: null,
              },
            };
          }
          if (route === '/api/v1/notes') {
            listCallCount += 1;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: listCallCount === 1 ? 'nte_online_1' : 'nte_online_2',
                    title: listCallCount === 1 ? 'Online Recovery Note' : 'Refreshed Recovery Note',
                    name: 'Online Recovery Note.md',
                    path: 'Notes/Work/Online Recovery Note.md',
                    rel_path: 'Work/Online Recovery Note.md',
                    parent_id: 'itm_work',
                    note_folder_id: 'itm_root',
                    pinned: false,
                    size_bytes: 24,
                    modified_at: '2026-12-22T10:00:00Z',
                    preview_markdown: 'Still works when cache.db fails',
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (route === '/api/v1/notes/tags') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [{ path: 'recovery', count: 1 }] },
            };
          }
          throw new Error(`Unexpected GET ${route}`);
        },
      ),
    } as unknown as OutpostApiClient;

    let latest: NotesLibrary | undefined;
    const Probe = makeProbe((lib) => {
      latest = lib;
    });

    const view = await render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(Probe, {
          apiClient,
          notesStore: null,
          isOffline: false,
          scopeId: ALL_NOTES_SCOPE,
          tags: [],
          capabilities: [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW],
        }),
      ),
    );

    try {
      await waitFor(() => {
        expect(latest?.isLoading).toBe(false);
        expect(latest?.source).toBe('live');
        expect(latest?.notes.map((n) => n.id)).toEqual(['nte_online_1']);
        expect(latest?.folders?.map((f) => f.id)).toEqual(['itm_root', 'itm_work']);
        expect(latest?.tags).toEqual([{ tag: 'recovery', count: 1 }]);
      });

      await act(async () => {
        await latest?.refetch();
      });

      await waitFor(() => {
        expect(latest?.notes.map((n) => n.id)).toEqual(['nte_online_2']);
      });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });
});
