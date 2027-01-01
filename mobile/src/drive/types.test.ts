/** @jest-environment node */
import {
  driveItemExtension as screenDriveItemExtension,
  searchHitToDriveItem as screenSearchHitToDriveItem,
  sortDriveItems as screenSortDriveItems,
} from '../screens/drive/drive-logic';

import {
  DRIVE_PREFERENCES_QUERY_KEY,
  DriveRequestError,
  driveItemExtension,
  driveQueryKeys,
  driveSearchSortFor,
  searchHitToDriveItem,
  sortDriveItems,
  type DriveItem,
  type DriveSearchHit,
} from './index';

function makeItem(overrides: Partial<DriveItem> & Pick<DriveItem, 'id' | 'name'>): DriveItem {
  return {
    kind: 'file',
    path: overrides.name,
    hidden: false,
    starred: false,
    size_bytes: 0,
    ...overrides,
  };
}

describe('neutral mobile/src/drive domain helpers (#1736)', () => {
  it('re-exports pure helpers with identical references from screens/drive/drive-logic', () => {
    expect(screenDriveItemExtension).toBe(driveItemExtension);
    expect(screenSearchHitToDriveItem).toBe(searchHitToDriveItem);
    expect(screenSortDriveItems).toBe(sortDriveItems);
  });

  describe('driveItemExtension', () => {
    it('returns lowercase file extensions without the leading dot and empty string for folders or extensionless names', () => {
      expect(driveItemExtension({ kind: 'file', name: 'Report.PDF' })).toBe('pdf');
      expect(driveItemExtension({ kind: 'file', name: 'archive.tar.GZ' })).toBe('gz');
      expect(driveItemExtension({ kind: 'folder', name: 'photos.v2' })).toBe('');
      expect(driveItemExtension({ kind: 'file', name: '.gitignore' })).toBe('');
      expect(driveItemExtension({ kind: 'file', name: 'README' })).toBe('');
      expect(driveItemExtension({ kind: 'file', name: 'trailing.' })).toBe('');
    });
  });

  describe('searchHitToDriveItem', () => {
    it('maps search hits to DriveItem, preserving optional fields when present and omitting them when absent', () => {
      const fullHit: DriveSearchHit = {
        id: 'fil_1',
        kind: 'file',
        name: 'notes.md',
        path: 'Work/notes.md',
        parent_id: 'fld_work',
        hidden: false,
        in_trash: false,
        media_category: 'document',
        name_highlight: { text: 'notes.md', spans: null },
        path_highlight: { text: 'Work/notes.md', spans: null },
        starred: true,
        size_bytes: 512,
        modified_at: '2026-04-01T12:00:00Z',
        tags: ['work', 'work/q2'],
      };
      expect(searchHitToDriveItem(fullHit)).toEqual({
        id: 'fil_1',
        kind: 'file',
        name: 'notes.md',
        path: 'Work/notes.md',
        parent_id: 'fld_work',
        hidden: false,
        starred: true,
        size_bytes: 512,
        modified_at: '2026-04-01T12:00:00Z',
        tags: ['work', 'work/q2'],
      });

      const minimalHit: DriveSearchHit = {
        id: 'fld_root_child',
        kind: 'folder',
        name: 'Inbox',
        path: 'Inbox',
        hidden: true,
        in_trash: false,
        media_category: 'folder',
        name_highlight: { text: 'Inbox', spans: null },
        path_highlight: { text: 'Inbox', spans: null },
        starred: false,
        size_bytes: 0,
      };
      const converted = searchHitToDriveItem(minimalHit);
      expect(converted).toEqual({
        id: 'fld_root_child',
        kind: 'folder',
        name: 'Inbox',
        path: 'Inbox',
        hidden: true,
        starred: false,
        size_bytes: 0,
        tags: [],
      });
      expect('parent_id' in converted).toBe(false);
      expect('modified_at' in converted).toBe(false);
    });
  });

  describe('driveSearchSortFor', () => {
    it('maps Drive sort and order to server search sort tokens', () => {
      expect(driveSearchSortFor('modified', 'desc')).toBe('newest');
      expect(driveSearchSortFor('modified', 'asc')).toBe('oldest');
      expect(driveSearchSortFor('size', 'desc')).toBe('size');
      expect(driveSearchSortFor('size', 'asc')).toBe('size');
      expect(driveSearchSortFor('name', 'asc')).toBe('name');
      expect(driveSearchSortFor('name', 'desc')).toBe('name');
      expect(driveSearchSortFor('type', 'asc')).toBe('name');
      expect(driveSearchSortFor('type', 'desc')).toBe('name');
    });
  });

  describe('sortDriveItems', () => {
    it('keeps folders ahead of files across all sort modes and directions without mutating input', () => {
      const input: readonly DriveItem[] = [
        makeItem({
          id: 'file_b',
          name: 'beta.txt',
          size_bytes: 200,
          modified_at: '2026-02-01T00:00:00Z',
        }),
        makeItem({
          id: 'dir_z',
          name: 'Zeta',
          kind: 'folder',
          modified_at: '2026-01-01T00:00:00Z',
        }),
        makeItem({
          id: 'file_a',
          name: 'alpha.md',
          size_bytes: 50,
          modified_at: '2026-03-01T00:00:00Z',
        }),
        makeItem({
          id: 'dir_a',
          name: 'alpha',
          kind: 'folder',
          modified_at: '2026-04-01T00:00:00Z',
        }),
      ];
      const snapshot = input.map((row) => row.id);

      expect(sortDriveItems(input, 'name', 'asc').map((row) => row.id)).toEqual([
        'dir_a',
        'dir_z',
        'file_a',
        'file_b',
      ]);
      expect(sortDriveItems(input, 'name', 'desc').map((row) => row.id)).toEqual([
        'dir_z',
        'dir_a',
        'file_b',
        'file_a',
      ]);
      expect(sortDriveItems(input, 'modified', 'desc').map((row) => row.id)).toEqual([
        'dir_a',
        'dir_z',
        'file_a',
        'file_b',
      ]);
      expect(sortDriveItems(input, 'modified', 'asc').map((row) => row.id)).toEqual([
        'dir_z',
        'dir_a',
        'file_b',
        'file_a',
      ]);
      expect(sortDriveItems(input, 'size', 'desc').map((row) => row.id)).toEqual([
        'dir_z',
        'dir_a',
        'file_b',
        'file_a',
      ]);
      expect(sortDriveItems(input, 'type', 'asc').map((row) => row.id)).toEqual([
        'dir_a',
        'dir_z',
        'file_a',
        'file_b',
      ]);
      expect(sortDriveItems(input, 'type', 'desc').map((row) => row.id)).toEqual([
        'dir_z',
        'dir_a',
        'file_b',
        'file_a',
      ]);
      expect(input.map((row) => row.id)).toEqual(snapshot);
    });

    it('breaks ties by case-insensitive name and handles missing/invalid modified timestamps', () => {
      const input: readonly DriveItem[] = [
        makeItem({ id: 'c', name: 'charlie.pdf', size_bytes: 100 }),
        makeItem({ id: 'a', name: 'Alpha.pdf', size_bytes: 100, modified_at: 'not-a-date' }),
        makeItem({
          id: 'b',
          name: 'bravo.pdf',
          size_bytes: 100,
          modified_at: '2026-05-01T00:00:00Z',
        }),
      ];

      expect(sortDriveItems(input, 'type', 'asc').map((row) => row.id)).toEqual(['a', 'b', 'c']);
      expect(sortDriveItems(input, 'size', 'asc').map((row) => row.id)).toEqual(['a', 'b', 'c']);
      expect(sortDriveItems(input, 'modified', 'desc').map((row) => row.id)).toEqual([
        'b',
        'c',
        'a',
      ]);
    });
  });

  describe('DriveRequestError', () => {
    it('preserves Error prototype, name, HTTP status, message, and optional code', () => {
      const defaultCode = new DriveRequestError(404, 'Item not found');
      expect(defaultCode).toBeInstanceOf(Error);
      expect(defaultCode).toBeInstanceOf(DriveRequestError);
      expect(defaultCode.name).toBe('DriveRequestError');
      expect(defaultCode.status).toBe(404);
      expect(defaultCode.message).toBe('Item not found');
      expect(defaultCode.code).toBeNull();

      const withCode = new DriveRequestError(409, 'Already exists', 'conflict');
      expect(withCode.status).toBe(409);
      expect(withCode.code).toBe('conflict');
    });
  });

  describe('driveQueryKeys', () => {
    it('builds stable query keys rooted under ["drive"] and exposes DRIVE_PREFERENCES_QUERY_KEY', () => {
      expect(driveQueryKeys.all).toEqual(['drive']);
      expect(driveQueryKeys.listing('folder', null, 'name', 'asc', false)).toEqual([
        'drive',
        'listing',
        'folder',
        'root',
        'name',
        'asc',
        false,
      ]);
      expect(driveQueryKeys.listing('folder', 'fld_1', 'modified', 'desc', true)).toEqual([
        'drive',
        'listing',
        'folder',
        'fld_1',
        'modified',
        'desc',
        true,
      ]);
      expect(driveQueryKeys.listing('recent', null, 'modified', 'desc', false)).toEqual([
        'drive',
        'listing',
        'recent',
        'root',
        'modified',
        'desc',
        false,
      ]);
      expect(driveQueryKeys.listing('starred', null, 'size', 'desc', true)).toEqual([
        'drive',
        'listing',
        'starred',
        'root',
        'size',
        'desc',
        true,
      ]);
      expect(driveQueryKeys.folders(null, false)).toEqual(['drive', 'folders', 'root', false]);
      expect(driveQueryKeys.folders('fld_2', true)).toEqual(['drive', 'folders', 'fld_2', true]);
      expect(driveQueryKeys.tagged('work/q2', false, 'newest')).toEqual([
        'drive',
        'tagged',
        'work/q2',
        false,
        'newest',
      ]);
      expect(driveQueryKeys.tags).toEqual(['drive', 'tags']);
      expect(driveQueryKeys.trash).toEqual(['drive', 'trash']);
      expect(driveQueryKeys.item('fil_9')).toEqual(['drive', 'item', 'fil_9']);
      expect(driveQueryKeys.jobs).toEqual(['drive', 'jobs']);
      expect(DRIVE_PREFERENCES_QUERY_KEY).toEqual(['me', 'preferences']);
    });
  });
});
