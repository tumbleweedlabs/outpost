import type { MailListSection, MailListSectionKind } from './mail-list-groups';
import type { ListRow } from './mail-list-rows';
import type { MailDensity } from './sender-avatar';

export type MailVirtualItem =
  | {
      kind: 'header';
      key: string;
      sectionKey: string;
      sectionKind: MailListSectionKind;
      label: string;
      collapsed: boolean;
      afterPinned: boolean;
    }
  | {
      kind: 'row';
      key: string;
      row: ListRow;
      sectionKind?: MailListSectionKind;
      /** 0-based index in `visibleRows` (used for `aria-posinset = rowIndex + 1`). */
      rowIndex: number;
    };

export interface MailVirtualModel {
  items: MailVirtualItem[];
  stickyIndices: number[];
  indexByRowID: Map<string, number>;
}

/** Imperative navigation handle exposed by `MailListPane` and `MailSearchResults`. */
export interface MailListHandle {
  scrollToRow: (
    id: string,
    options?: {
      focus?: boolean;
      align?: 'auto' | 'center' | 'start' | 'end';
    },
  ) => void;
}

/**
 * Flattens grouped (Pinned + collapsible date sections) or ungrouped mail rows
 * into a single virtualizer sequence with precomputed sticky header indices and
 * O(1) row-ID lookup for keyboard scrolling.
 */
export function buildMailVirtualItems(options: {
  grouped: boolean;
  sections: readonly MailListSection<ListRow>[];
  collapsedSectionKeys: ReadonlySet<string>;
  visibleRows: readonly ListRow[];
}): MailVirtualModel {
  const { grouped, sections, collapsedSectionKeys, visibleRows } = options;
  const items: MailVirtualItem[] = [];
  const stickyIndices: number[] = [];
  const indexByRowID = new Map<string, number>();

  if (!grouped) {
    for (let i = 0; i < visibleRows.length; i += 1) {
      const row = visibleRows[i]!;
      indexByRowID.set(row.id, items.length);
      items.push({
        kind: 'row',
        key: row.id,
        row,
        rowIndex: i,
      });
    }
    return { items, stickyIndices, indexByRowID };
  }

  let rowIndex = 0;
  let sawPinnedSection = false;
  let markedAfterPinned = false;

  for (const section of sections) {
    const collapsed = collapsedSectionKeys.has(section.key);
    const afterPinned = sawPinnedSection && !markedAfterPinned && section.kind === 'date';
    if (section.kind === 'pinned') sawPinnedSection = true;
    if (afterPinned) markedAfterPinned = true;

    stickyIndices.push(items.length);
    items.push({
      kind: 'header',
      key: `header:${section.key}`,
      sectionKey: section.key,
      sectionKind: section.kind,
      label: section.label,
      collapsed,
      afterPinned,
    });

    if (collapsed) continue;
    for (const row of section.rows) {
      indexByRowID.set(row.id, items.length);
      items.push({
        kind: 'row',
        key: row.id,
        row,
        sectionKind: section.kind,
        rowIndex,
      });
      rowIndex += 1;
    }
  }

  return { items, stickyIndices, indexByRowID };
}

/** Initial height estimate for Mail list items before ResizeObserver measurement settles. */
export function estimateMailItemHeight(
  item: MailVirtualItem | undefined,
  density: MailDensity,
  phone: boolean,
): number {
  if (!item) return density === 'comfortable' ? 96 : 82;
  if (item.kind === 'header') {
    return phone ? 44 : 33;
  }
  const hasSnippet = Boolean((item.row.hasDraft && item.row.draftSnippet) || item.row.snippet);
  if (density === 'comfortable') {
    return hasSnippet ? (phone ? 104 : 98) : (phone ? 82 : 76);
  }
  return hasSnippet ? (phone ? 92 : 84) : (phone ? 70 : 64);
}

/** Initial height estimate for Mail search hit rows before ResizeObserver measurement settles. */
export function estimateMailSearchHitHeight(options: {
  hasSnippet: boolean;
  hasFolder: boolean;
  density: MailDensity;
  phone: boolean;
}): number {
  const { hasSnippet, hasFolder, density, phone } = options;
  let base = density === 'comfortable' ? (phone ? 86 : 80) : (phone ? 74 : 66);
  if (hasSnippet) base += 18;
  if (hasFolder) base += 18;
  return base;
}
