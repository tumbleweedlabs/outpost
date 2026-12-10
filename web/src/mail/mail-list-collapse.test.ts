import { describe, expect, it } from 'vitest';
import {
  createSelectionState,
  deselectItem,
  selectAllItems,
  selectReplace,
  selectToggle,
} from '../components/selection';
import {
  collapsedRowIDsFromSections,
  groupMailListRows,
  shouldGroupMailList,
  visibleRowsFromSections,
} from './mail-list-groups';
import {
  collapseDateSectionKeys,
  expandDateSectionKeys,
  summarizeDateSections,
} from './use-mail-view-data';

interface StubRow {
  id: string;
  isPinned: boolean;
  sortAt: string;
  receivedAt: string;
}

function row(id: string, receivedAt: string, opts: { isPinned?: boolean } = {}): StubRow {
  return {
    id,
    isPinned: opts.isPinned ?? false,
    receivedAt,
    sortAt: receivedAt,
  };
}

describe('mail list date section collapse/expand all', () => {
  const now = new Date('2026-12-24T18:00:00Z');
  const rows: StubRow[] = [
    row('pin_1', '2026-10-05T10:00:00Z', { isPinned: true }),
    row('today_1', '2026-12-24T12:00:00Z'),
    row('today_2', '2026-12-24T09:00:00Z'),
    row('yesterday_1', '2026-12-23T15:00:00Z'),
    row('oct_1', '2026-10-12T10:00:00Z'),
  ];
  const sections = groupMailListRows(rows, { pinnedFirst: true, zone: 'UTC', weekStart: 'sunday', now });

  it('counts only chronological date sections and ignores pinned or ungrouped views', () => {
    expect(summarizeDateSections(sections, new Set())).toEqual({
      dateSectionCount: 3,
      allDateSectionsCollapsed: false,
    });

    // One pinned section + one date section still has dateSectionCount === 1 (< 2).
    const singleDateSections = groupMailListRows(
      [row('pin_1', '2026-10-05T10:00:00Z', { isPinned: true }), row('today_1', '2026-12-24T12:00:00Z')],
      { pinnedFirst: true, zone: 'UTC', weekStart: 'sunday', now },
    );
    expect(summarizeDateSections(singleDateSections, new Set())).toEqual({
      dateSectionCount: 1,
      allDateSectionsCollapsed: false,
    });

    // Empty / ungrouped views (Search, Drafts, Scheduled, Outbox) have dateSectionCount === 0.
    expect(summarizeDateSections([], new Set())).toEqual({
      dateSectionCount: 0,
      allDateSectionsCollapsed: false,
    });
    expect(shouldGroupMailList({ searchActive: true, outboxOpen: false, selection: { kind: 'unified', id: 'all_inboxes' } })).toBe(false);
    expect(shouldGroupMailList({ searchActive: false, outboxOpen: true, selection: { kind: 'unified', id: 'all_inboxes' } })).toBe(false);
    expect(shouldGroupMailList({ searchActive: false, outboxOpen: false, selection: { kind: 'scheduled' } })).toBe(false);
    expect(shouldGroupMailList({ searchActive: false, outboxOpen: false, selection: { kind: 'unified', id: 'drafts' } })).toBe(false);
  });

  it('collapses all date sections while keeping Pinned open and returns only date row IDs', () => {
    const collapsed = collapseDateSectionKeys(sections, new Set());
    expect([...collapsed.keys].sort()).toEqual(['month:2026-10', 'today', 'yesterday']);
    expect(collapsed.keys.has('pinned')).toBe(false);
    expect(collapsed.rowIDs).toEqual(['today_1', 'today_2', 'yesterday_1', 'oct_1']);

    // Partial collapse keeps allDateSectionsCollapsed false; collapsing all flips it true.
    expect(summarizeDateSections(sections, new Set(['today']))).toEqual({
      dateSectionCount: 3,
      allDateSectionsCollapsed: false,
    });
    expect(summarizeDateSections(sections, collapsed.keys)).toEqual({
      dateSectionCount: 3,
      allDateSectionsCollapsed: true,
    });

    // Visible rows after collapse-all contain only the open Pinned section.
    expect(visibleRowsFromSections(sections, collapsed.keys).map((r) => r.id)).toEqual(['pin_1']);
    expect([...collapsedRowIDsFromSections(sections, collapsed.keys)]).toEqual([
      'today_1',
      'today_2',
      'yesterday_1',
      'oct_1',
    ]);
  });

  it('expands all date sections while leaving a manually collapsed Pinned section untouched', () => {
    const afterCollapseAll = collapseDateSectionKeys(sections, new Set(['pinned']));
    expect(afterCollapseAll.keys.has('pinned')).toBe(true);
    expect(summarizeDateSections(sections, afterCollapseAll.keys).allDateSectionsCollapsed).toBe(true);

    // Include a stale date key to verify expand-all also clears stale non-pinned keys.
    const withStale = new Set([...afterCollapseAll.keys, 'month:2025-11']);
    const expanded = expandDateSectionKeys(sections, withStale);
    expect([...expanded]).toEqual(['pinned']);
    expect(summarizeDateSections(sections, expanded)).toEqual({
      dateSectionCount: 3,
      allDateSectionsCollapsed: false,
    });
  });

  it('deselects rows inside collapsed date sections so bulk selection never targets hidden rows', () => {
    const itemConfig = { getKey: (r: StubRow) => r.id };
    let selection = createSelectionState('inbox');
    selection = selectReplace(selection, 'pin_1', rows, itemConfig);
    selection = selectToggle(selection, 'today_1', rows, itemConfig);
    selection = selectToggle(selection, 'yesterday_1', rows, itemConfig);
    expect([...selection.ids].sort()).toEqual(['pin_1', 'today_1', 'yesterday_1']);

    const { keys, rowIDs } = collapseDateSectionKeys(sections, new Set());
    for (const id of rowIDs) {
      selection = deselectItem(selection, id);
    }
    expect([...selection.ids]).toEqual(['pin_1']);

    // Ctrl/Cmd+A on the visible list selects only visible rows (never hidden date rows).
    const visible = visibleRowsFromSections(sections, keys);
    const allVisible = selectAllItems(createSelectionState('inbox'), visible, itemConfig);
    expect([...allVisible.ids]).toEqual(['pin_1']);
  });
});
