/** @jest-environment node */
import { PREFERENCES_QUERY_KEY } from '../calendar-primitives/calendars';
import * as notesBarrel from './index';
import {
  ALL_NOTES_SCOPE,
  DEFAULT_NOTES_BATCH_SIZE,
  DEFAULT_NOTES_FALLBACK_CONCURRENCY,
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  NEEDS_CONNECTION_LABEL,
  NOTE_FOLDER_LISTING_CONCURRENCY,
  NOTE_FOLDER_TREE_LIMIT,
  NOTES_FOLDERS_SNAPSHOT_KEY,
  NOTES_LAST_NOTE_KEY,
  NOTES_LAST_SCOPE_KEY,
  NOTES_PAGE_LIMIT,
  NOTES_QUERY_KEYS,
  NotesRequestError,
  OFFLINE_NOTE_PREVIEW_CHARS,
  PINNED_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  RECENTLY_DELETED_SCOPE,
  SCRATCHPAD_OFFLINE_CACHE_KEY,
  SCRATCHPAD_SCOPE,
  aggregateNoteTags,
  applyInlineNoteTags,
  buildNotesFolderTree,
  buildNotesListQueryParams,
  compareNotesByRecent,
  countNoteItems,
  countNotesFromFolderList,
  deriveNoteFoldersFromItems,
  deriveNotePreview,
  extractNoteTagsFromMarkdown,
  filterNoteItemsForScope,
  isFolderScope,
  isLikelyNotesNetworkError,
  isNoteTrashEntry,
  noteFolderLabel,
  noteItemFromListed,
  noteItemFromOffline,
  noteListPreview,
  noteMatchesAnyTag,
  noteRecoveryDraftKey,
  notesProblemMessage,
  orderNotesForScope,
  resolveInitialNotesScope,
  sortNoteItems,
  trashEntryFolder,
  trashEntryName,
  type CachedNoteLinkRecord,
  type HydrateNotesResult,
  type ListedNote,
  type NoteFolder,
  type NoteListItem,
  type NoteOfflineRecord,
  type NoteOfflineSummary,
  type NoteTrashItem,
  type OfflineNotesUsage,
  type ScratchpadDocument,
} from './index';

function makeNoteItem(overrides: Partial<NoteListItem> & { readonly id: string }): NoteListItem {
  return {
    title: overrides.id,
    name: `${overrides.id}.md`,
    path: `Notes/${overrides.id}.md`,
    relPath: `${overrides.id}.md`,
    parentId: 'fld_root',
    noteFolderId: 'fld_root',
    pinned: false,
    modifiedAt: '2026-12-01T00:00:00Z',
    preview: '',
    tags: [],
    sizeBytes: 12,
    ...overrides,
  };
}

describe('neutral mobile/src/notes domain modules (#1759)', () => {
  it('never re-exports scratchpad-session symbols from the pure barrel', () => {
    const exportedKeys = new Set(Object.keys(notesBarrel));
    for (const forbidden of [
      'createScratchpadSession',
      'useScratchpadSession',
      'getSharedScratchpadSession',
      'createApiScratchpadTransport',
      'createCacheScratchpadOfflineCache',
      'deriveScratchpadNoteTitle',
    ]) {
      expect(exportedKeys.has(forbidden)).toBe(false);
    }
  });

  describe('scopes', () => {
    const folders: NoteFolder[] = [
      { id: 'fld_root', name: 'Notes', path: 'Notes' },
      { id: 'fld_work', name: 'Work', path: 'Notes/Work' },
      { id: 'fld_q4', name: 'Q4', path: 'Notes/Work/Q4' },
    ];

    it('distinguishes virtual scopes from folder scopes', () => {
      expect(isFolderScope(ALL_NOTES_SCOPE)).toBe(false);
      expect(isFolderScope(RECENT_NOTES_SCOPE)).toBe(false);
      expect(isFolderScope(PINNED_NOTES_SCOPE)).toBe(false);
      expect(isFolderScope(SCRATCHPAD_SCOPE)).toBe(false);
      expect(isFolderScope(RECENTLY_DELETED_SCOPE)).toBe(false);
      expect(isFolderScope('fld_work')).toBe(true);
    });

    it('resolves initial scope cleanly across missing, unloaded, and removed folders', () => {
      expect(resolveInitialNotesScope(null, folders)).toBe(ALL_NOTES_SCOPE);
      expect(resolveInitialNotesScope('   ', folders)).toBe(ALL_NOTES_SCOPE);
      expect(resolveInitialNotesScope(RECENT_NOTES_SCOPE, folders)).toBe(RECENT_NOTES_SCOPE);
      expect(resolveInitialNotesScope('fld_work', null)).toBe('fld_work');
      expect(resolveInitialNotesScope('fld_work', folders)).toBe('fld_work');
      // Root Notes folder (`folders[0]`) is represented by All notes, not a subfolder scope.
      expect(resolveInitialNotesScope('fld_root', folders)).toBe(ALL_NOTES_SCOPE);
      expect(resolveInitialNotesScope('fld_removed', folders)).toBe(ALL_NOTES_SCOPE);
    });
  });

  describe('errors & network problem helpers', () => {
    it('classifies likely network errors without misclassifying NotesRequestError', () => {
      expect(NEEDS_CONNECTION_LABEL).toBe('Needs connection');
      const reqErr = new NotesRequestError(404, 'Note not found');
      expect(reqErr).toBeInstanceOf(Error);
      expect(reqErr.name).toBe('NotesRequestError');
      expect(reqErr.status).toBe(404);
      expect(isLikelyNotesNetworkError(reqErr)).toBe(false);

      expect(isLikelyNotesNetworkError(new TypeError('Failed to fetch'))).toBe(true);
      expect(isLikelyNotesNetworkError(new Error('Network request failed'))).toBe(true);
      expect(isLikelyNotesNetworkError(new Error('Connection timed out'))).toBe(true);
      expect(isLikelyNotesNetworkError(new Error('Server refused save'))).toBe(false);
      expect(isLikelyNotesNetworkError('offline')).toBe(false);
    });

    it('extracts RFC 7807 detail/title with clean fallback', () => {
      expect(notesProblemMessage({ detail: '  Too large  ', title: 'Bad' }, 'Fallback')).toBe(
        'Too large',
      );
      expect(notesProblemMessage({ detail: '   ', title: '  Conflict  ' }, 'Fallback')).toBe(
        'Conflict',
      );
      expect(notesProblemMessage(undefined, 'Fallback')).toBe('Fallback');
    });
  });

  describe('query keys & cache constants', () => {
    it('keeps query keys, cache keys, and hydration limits aligned', () => {
      expect(NOTES_QUERY_KEYS.preferences).toEqual(PREFERENCES_QUERY_KEY);
      expect(NOTES_QUERY_KEYS.root).toEqual(['notes']);
      expect(NOTES_QUERY_KEYS.folders).toEqual(['notes', 'folders']);
      expect(NOTES_QUERY_KEYS.tags).toEqual(['notes', 'tags']);
      expect(NOTES_QUERY_KEYS.offline).toEqual(['notes', 'offline-summaries']);
      expect(NOTES_QUERY_KEYS.trash('Notes')).toEqual(['notes', 'deleted', 'Notes']);

      expect(
        NOTES_QUERY_KEYS.list({
          scopeId: ALL_NOTES_SCOPE,
          tags: ['zeta', 'alpha'],
          sort: 'name',
          serverRecent: true,
        }),
      ).toEqual(['notes', 'list', 'all', 'name', ['alpha', 'zeta'], false]);

      expect(
        NOTES_QUERY_KEYS.list({
          scopeId: RECENT_NOTES_SCOPE,
          tags: ['ignored'],
          sort: 'name',
          serverRecent: true,
        }),
      ).toEqual(['notes', 'list', 'recent', 'modified', [], true]);

      expect(NOTES_FOLDERS_SNAPSHOT_KEY).toBe('notes.folders_snapshot');
      expect(NOTES_LAST_SCOPE_KEY).toBe('notes.last_scope');
      expect(NOTES_LAST_NOTE_KEY).toBe('notes.last_note');
      expect(SCRATCHPAD_OFFLINE_CACHE_KEY).toBe('notes.scratchpad.document');
      expect(noteRecoveryDraftKey('nte_42')).toBe('notes.draft.nte_42');

      expect(DEFAULT_OFFLINE_NOTES_MAX_BYTES).toBe(500 * 1024 * 1024);
      expect(DEFAULT_NOTES_BATCH_SIZE).toBe(100);
      expect(DEFAULT_NOTES_FALLBACK_CONCURRENCY).toBe(4);
      expect(OFFLINE_NOTE_PREVIEW_CHARS).toBe(600);
      expect(NOTE_FOLDER_TREE_LIMIT).toBe(2000);
      expect(NOTE_FOLDER_LISTING_CONCURRENCY).toBe(2);
      expect(NOTES_PAGE_LIMIT).toBe(100);
    });
  });

  describe('preview derivation', () => {
    it('strips top-level H1, Markdown punctuation, and truncates past 160 chars', () => {
      expect(deriveNotePreview('# Heading\n\n## Sub\n**Bold** `code` > quote')).toBe(
        'Sub Bold code quote',
      );
      expect(deriveNotePreview('   \n# Only Title\n')).toBe('Empty note — tap to start writing.');
      const longBody = 'a'.repeat(200);
      const truncated = deriveNotePreview(longBody);
      expect(truncated).toHaveLength(160);
      expect(truncated.endsWith('...')).toBe(true);
    });

    it('strips YAML frontmatter for list previews and hides the empty placeholder', () => {
      expect(noteListPreview('---\ntags: [work]\n---\n# Title\nBody **text**')).toBe('Body text');
      expect(noteListPreview('---\ntags: [work]\n---')).toBe('');
      expect(noteListPreview('   ')).toBe('');
      expect(noteListPreview(null)).toBe('');
    });
  });

  describe('tags', () => {
    it('matches #tags with OR semantics and nested descendant paths', () => {
      expect(noteMatchesAnyTag(['Work/Q4'], ['work'])).toBe(true);
      expect(noteMatchesAnyTag(['home'], ['#HOME'])).toBe(true);
      expect(noteMatchesAnyTag(['workshop'], ['work'])).toBe(false);
      expect(noteMatchesAnyTag([], ['work'])).toBe(false);
      expect(noteMatchesAnyTag([], [])).toBe(true);
    });

    it('extracts frontmatter and inline tags while skipping code spans, fences, and numeric tags', () => {
      const md = [
        '---',
        'tags: [Work/Q4, "home"]',
        '---',
        'Hello #Alpha `#code-tag` ``#double-code`` #123 -#neg https://example.com/#frag',
        '```',
        '#fenced',
        '```',
        'Second #alpha #Beta',
      ].join('\n');
      expect(extractNoteTagsFromMarkdown(md)).toEqual(['Work/Q4', 'home', 'Alpha', 'Beta']);
    });

    it('adds and removes inline and frontmatter tags without touching code spans', () => {
      const source = [
        '---',
        'title: Plan',
        'tags:',
        '  - launch',
        '  - keep',
        '---',
        'Ship #launch and keep `#launch` intact.',
      ].join('\n');
      const updated = applyInlineNoteTags(source, ['review'], ['launch']);
      expect(updated).toContain('  - keep');
      expect(updated).not.toContain('  - launch');
      expect(updated).toContain('Ship and keep `#launch` intact.');
      expect(updated.endsWith('\n\n#review\n')).toBe(true);
    });
  });

  describe('projections, folders, trash & query params', () => {
    it('projects ListedNote and NoteOfflineSummary rows cleanly', () => {
      const listed: ListedNote = {
        id: 'nte_1',
        title: 'Sprint',
        name: 'Sprint.md',
        path: 'Notes/Work/Sprint.md',
        rel_path: 'Work/Sprint.md',
        parent_id: 'fld_work',
        note_folder_id: 'fld_root',
        pinned: true,
        modified_at: '2026-12-02T10:00:00Z',
        preview_markdown: '# Sprint\nShip **store**',
        size_bytes: 42,
      };
      const fromListed = noteItemFromListed(listed, new Map([['nte_1', ['work']]]));
      expect(fromListed).toEqual({
        id: 'nte_1',
        title: 'Sprint',
        name: 'Sprint.md',
        path: 'Notes/Work/Sprint.md',
        relPath: 'Work/Sprint.md',
        parentId: 'fld_work',
        noteFolderId: 'fld_root',
        pinned: true,
        modifiedAt: '2026-12-02T10:00:00Z',
        preview: 'Ship store',
        tags: ['work'],
        sizeBytes: 42,
      });

      const summary: NoteOfflineSummary = {
        noteId: 'nte_2',
        title: 'Offline',
        name: 'Offline.md',
        path: 'Notes/Offline.md',
        relPath: 'Offline.md',
        parentId: 'fld_root',
        noteFolderId: 'fld_root',
        pinned: false,
        tags: ['personal'],
        contentPrefix: '---\ntags: [personal]\n---\nCached line',
        contentBytes: 35,
        etag: '"e2"',
        modifiedAt: '2026-12-01T08:00:00Z',
        lastOpenedMs: 1234,
      };
      expect(noteItemFromOffline(summary)).toEqual({
        id: 'nte_2',
        title: 'Offline',
        name: 'Offline.md',
        path: 'Notes/Offline.md',
        relPath: 'Offline.md',
        parentId: 'fld_root',
        noteFolderId: 'fld_root',
        pinned: false,
        modifiedAt: '2026-12-01T08:00:00Z',
        preview: 'Cached line',
        tags: ['personal'],
        sizeBytes: 35,
      });
    });

    it('sorts, filters, counts, aggregates tags, and builds folder trees', () => {
      const items = [
        makeNoteItem({
          id: 'a',
          title: 'Item 10',
          parentId: 'fld_work',
          path: 'Notes/Work/Item 10.md',
          relPath: 'Work/Item 10.md',
          modifiedAt: '2026-12-01T11:30:00+02:00',
          tags: ['work/q4'],
        }),
        makeNoteItem({
          id: 'b',
          title: 'Item 2',
          parentId: 'fld_work',
          path: 'Notes/Work/Item 2.md',
          relPath: 'Work/Item 2.md',
          pinned: true,
          modifiedAt: '2026-12-01T10:00:00Z',
          tags: ['work', 'home'],
        }),
      ];

      expect(sortNoteItems(items, 'name').map((n) => n.id)).toEqual(['b', 'a']);
      expect(sortNoteItems(items, 'modified').map((n) => n.id)).toEqual(['b', 'a']);
      expect([...items].sort(compareNotesByRecent).map((n) => n.id)).toEqual(['b', 'a']);
      expect(orderNotesForScope(items, RECENT_NOTES_SCOPE, false).map((n) => n.id)).toEqual([
        'b',
        'a',
      ]);
      expect(orderNotesForScope(items, ALL_NOTES_SCOPE, false).map((n) => n.id)).toEqual([
        'b',
        'a',
      ]);
      expect(filterNoteItemsForScope(items, PINNED_NOTES_SCOPE, []).map((n) => n.id)).toEqual([
        'b',
      ]);
      expect(filterNoteItemsForScope(items, 'fld_work', ['work']).map((n) => n.id)).toEqual([
        'a',
        'b',
      ]);

      expect(countNoteItems(items)).toEqual({
        total: 2,
        pinned: 1,
        byFolder: { fld_work: 2 },
      });
      expect(
        countNotesFromFolderList({
          items: [],
          note_counts: [
            { folder_id: 'fld_root', count: 1 },
            { folder_id: 'fld_work', count: 2 },
          ],
          pinned_count: 1,
        }),
      ).toEqual({
        total: 3,
        pinned: 1,
        byFolder: { fld_root: 1, fld_work: 2 },
      });
      expect(aggregateNoteTags(items)).toEqual([
        { tag: 'work', count: 2 },
        { tag: 'home', count: 1 },
        { tag: 'work/q4', count: 1 },
      ]);

      const derivedFolders = deriveNoteFoldersFromItems(items);
      expect(derivedFolders).toEqual([
        { id: 'fld_root', name: 'Notes', path: 'Notes' },
        { id: 'fld_work', name: 'Work', path: 'Notes/Work' },
      ]);
      expect(buildNotesFolderTree(derivedFolders)).toEqual([
        {
          folder: { id: 'fld_work', name: 'Work', path: 'Notes/Work' },
          depth: 0,
          children: [],
        },
      ]);
      expect(noteFolderLabel(items[0]!, new Map(derivedFolders.map((f) => [f.id, f])))).toBe(
        'Work',
      );
    });

    it('classifies trash entries and builds Notes list query params', () => {
      const mdTrash: NoteTrashItem = {
        id: 'tr_1',
        kind: 'file',
        original_path: 'Notes/Work/Idea.md',
        size_bytes: 10,
        expires_at: '2026-12-31T00:00:00Z',
      };
      const imgTrash: NoteTrashItem = {
        ...mdTrash,
        id: 'tr_2',
        original_path: 'Notes/Work/photo.png',
      };
      const folderTrash: NoteTrashItem = {
        ...mdTrash,
        id: 'tr_3',
        kind: 'folder',
        original_path: 'Notes/Archive',
      };

      expect(isNoteTrashEntry(mdTrash)).toBe(true);
      expect(isNoteTrashEntry(imgTrash)).toBe(false);
      expect(isNoteTrashEntry(folderTrash)).toBe(true);
      expect(trashEntryName(mdTrash)).toBe('Idea');
      expect(trashEntryName(folderTrash)).toBe('Archive');
      expect(trashEntryFolder(mdTrash)).toBe('Work');

      expect(
        buildNotesListQueryParams(
          { scopeId: RECENT_NOTES_SCOPE, tags: ['ignored'], sort: 'name', serverRecent: true },
          'cur_1',
        ),
      ).toEqual({ view: 'recent', preview: true, limit: 100, cursor: 'cur_1' });
      expect(
        buildNotesListQueryParams(
          { scopeId: RECENT_NOTES_SCOPE, tags: [], sort: 'name', serverRecent: false },
          undefined,
        ),
      ).toEqual({ sort: 'modified', preview: true, limit: 100 });
      expect(
        buildNotesListQueryParams({ scopeId: 'fld_work', tags: ['work'], sort: 'name' }, undefined),
      ).toEqual({
        sort: 'name',
        preview: true,
        limit: 100,
        parent_id: 'fld_work',
        direct: true,
        tag: ['work'],
      });
    });

    it('exports domain record shapes cleanly for downstream Notes store consumers', () => {
      const linkRecord: CachedNoteLinkRecord = {
        noteId: 'nte_1',
        title: 'Home',
        name: 'Home.md',
        path: 'Notes/Home.md',
        relPath: 'Home.md',
        parentId: 'fld_root',
        inNoteFolder: true,
      };
      const offlineRecord: NoteOfflineRecord = {
        noteId: 'nte_1',
        title: 'Home',
        name: 'Home.md',
        path: 'Notes/Home.md',
        relPath: 'Home.md',
        parentId: 'fld_root',
        noteFolderId: 'fld_root',
        inNoteFolder: true,
        pinned: false,
        tags: [],
        headings: [{ level: 1, text: 'Home' }],
        content: '# Home',
        contentBytes: 6,
        etag: '"e1"',
        modifiedAt: '2026-12-01T00:00:00Z',
        lastOpenedMs: 100,
      };
      const usage: OfflineNotesUsage = { totalBytes: 6, noteCount: 1, maxBytes: 1000 };
      const hydration: HydrateNotesResult = {
        mode: 'batch',
        hydratedIds: ['nte_1'],
        missingIds: [],
        evictedIds: [],
        totalBytes: 6,
        noteCount: 1,
      };
      const scratchpad: ScratchpadDocument = {
        content: 'Draft',
        etag: '"s1"',
        updated_at: '2026-12-01T00:00:00Z',
      };

      expect(linkRecord.inNoteFolder).toBe(true);
      expect(offlineRecord.headings).toHaveLength(1);
      expect(usage.noteCount).toBe(1);
      expect(hydration.mode).toBe('batch');
      expect(scratchpad.content).toBe('Draft');
    });
  });
});
