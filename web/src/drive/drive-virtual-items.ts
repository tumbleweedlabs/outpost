import type { Direction } from './list-keys';
import type { Item } from './listing';
import type { Layout } from './view-state';

/** Imperative navigation handle exposed by virtualized `DriveEntries` (Table and Grid). */
export interface DriveEntriesHandle {
  scrollToItem: (
    id: string,
    options?: {
      focus?: boolean;
      align?: 'auto' | 'center' | 'start' | 'end';
    },
  ) => void;
  getColumnCount: () => number;
}

export type DriveTableVirtualItem =
  | {
      kind: 'draft';
      key: 'drive-draft';
    }
  | {
      kind: 'item';
      key: string;
      item: Item;
      /** 0-based index in `items` (used for `aria-posinset = itemIndex + 1`). */
      itemIndex: number;
    };

export interface DriveTableVirtualModel {
  items: DriveTableVirtualItem[];
  indexByItemID: Map<string, number>;
}

export type DriveGridCell =
  | {
      kind: 'draft';
      key: 'drive-draft';
    }
  | {
      kind: 'item';
      key: string;
      item: Item;
      /** 0-based index in `items` (used for `aria-posinset = itemIndex + 1`). */
      itemIndex: number;
    };

export interface DriveGridVirtualRow {
  rowIndex: number;
  key: string;
  cells: DriveGridCell[];
}

export interface DriveGridVirtualModel {
  rows: DriveGridVirtualRow[];
  rowIndexByItemID: Map<string, number>;
  columnCount: number;
}

/**
 * Computes the responsive Drive Grid column count matching the CSS rule
 * `repeat(auto-fill, minmax(min(100%, 10rem), 1fr))` on desktop/tablet
 * and `9.5rem` on phone, with `0.75rem` gap.
 */
export function computeDriveGridColumns(
  innerWidthPx: number,
  options: { compact: boolean; rootFontSize?: number },
): number {
  const rootFontSize = options.rootFontSize && options.rootFontSize > 0 ? options.rootFontSize : 16;
  if (!Number.isFinite(innerWidthPx) || innerWidthPx <= 0) {
    return options.compact ? 2 : 4;
  }
  const minTilePx = (options.compact ? 9.5 : 10) * rootFontSize;
  const gapPx = 0.75 * rootFontSize;
  return Math.max(1, Math.floor((innerWidthPx + gapPx) / (minTilePx + gapPx)));
}

/** Builds the flat virtualizer model for Drive Desktop and Compact tables. */
export function buildDriveTableVirtualModel(
  items: readonly Item[],
  hasDraft: boolean,
): DriveTableVirtualModel {
  const virtualItems: DriveTableVirtualItem[] = [];
  const indexByItemID = new Map<string, number>();

  if (hasDraft) {
    virtualItems.push({ kind: 'draft', key: 'drive-draft' });
  }
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    indexByItemID.set(item.id, virtualItems.length);
    virtualItems.push({
      kind: 'item',
      key: item.id,
      item,
      itemIndex: i,
    });
  }
  return { items: virtualItems, indexByItemID };
}

/** Builds row-chunked virtualizer data for Drive responsive Grid view. */
export function buildDriveGridVirtualModel(
  items: readonly Item[],
  hasDraft: boolean,
  rawColumnCount: number,
): DriveGridVirtualModel {
  const columnCount = Math.max(1, Math.floor(rawColumnCount));
  const cells: DriveGridCell[] = [];
  if (hasDraft) {
    cells.push({ kind: 'draft', key: 'drive-draft' });
  }
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    cells.push({ kind: 'item', key: item.id, item, itemIndex: i });
  }

  const rows: DriveGridVirtualRow[] = [];
  const rowIndexByItemID = new Map<string, number>();

  for (let start = 0; start < cells.length; start += columnCount) {
    const rowCells = cells.slice(start, start + columnCount);
    const rowIndex = rows.length;
    for (const cell of rowCells) {
      if (cell.kind === 'item') {
        rowIndexByItemID.set(cell.item.id, rowIndex);
      }
    }
    rows.push({
      rowIndex,
      key: `grid-row:${rowCells.map((c) => c.key).join('|')}`,
      cells: rowCells,
    });
  }

  return { rows, rowIndexByItemID, columnCount };
}

/** Initial height estimate for Drive Table rows before ResizeObserver settles. */
export function estimateDriveTableRowHeight(
  entry: DriveTableVirtualItem | undefined,
  compact: boolean,
): number {
  if (!entry) return compact ? 58 : 45;
  if (entry.kind === 'draft') return compact ? 64 : 49;
  if (!compact) return 45;
  const hasTags = Boolean(entry.item.tags && entry.item.tags.length > 0);
  return hasTags ? 84 : 58;
}

/** Initial height estimate for Drive Grid rows before ResizeObserver settles. */
export function estimateDriveGridRowHeight(
  row: DriveGridVirtualRow | undefined,
  compact: boolean,
): number {
  const base = compact ? 204 : 216;
  if (!row) return base;
  const hasTags = row.cells.some(
    (cell) => cell.kind === 'item' && Boolean(cell.item.tags && cell.item.tags.length > 0),
  );
  return hasTags ? base + 28 : base;
}

/**
 * Pure data-driven keyboard navigation across Drive Table and Grid items
 * (including off-screen virtualized rows/cards).
 *
 * - Table (`layout === 'list'`): `up`/`down` step linearly, `left`/`right` return
 *   `undefined` so horizontal scroll/browser navigation stays intact.
 * - Grid (`layout === 'grid'`): 2D row/column math matching `nearestInDirection`,
 *   including clamping `down` into a shorter final row and refusing to wrap past
 *   row edges on `left`/`right`.
 * - `home`/`end`: jump directly to first/last item even when off-screen.
 */
export function resolveDriveKeyboardStep(options: {
  items: readonly Pick<Item, 'id'>[];
  activeID: string | undefined;
  direction: Direction | 'home' | 'end';
  layout: Layout;
  columnCount: number;
  hasDraft?: boolean;
  selectedIDs?: ReadonlySet<string>;
}): string | undefined {
  const { items, activeID, direction, layout, hasDraft = false, selectedIDs } = options;
  if (items.length === 0) return undefined;

  if (direction === 'home') return items[0]?.id;
  if (direction === 'end') return items[items.length - 1]?.id;

  const currentIdx = activeID ? items.findIndex((item) => item.id === activeID) : -1;
  if (currentIdx < 0) {
    if (direction === 'down' || direction === 'right') {
      if (selectedIDs && selectedIDs.size > 0) {
        const firstSelected = items.find((item) => selectedIDs.has(item.id));
        if (firstSelected) return firstSelected.id;
      }
      return items[0]?.id;
    }
    return undefined;
  }

  if (layout === 'list') {
    if (direction === 'left' || direction === 'right') return undefined;
    if (direction === 'down') {
      return currentIdx + 1 < items.length ? items[currentIdx + 1]!.id : undefined;
    }
    return currentIdx > 0 ? items[currentIdx - 1]!.id : undefined;
  }

  const cols = Math.max(1, Math.floor(options.columnCount));
  const draftOffset = hasDraft ? 1 : 0;
  const totalSlots = items.length + draftOffset;
  const totalRows = Math.ceil(totalSlots / cols);
  const slot = currentIdx + draftOffset;
  const row = Math.floor(slot / cols);
  const col = slot % cols;

  if (direction === 'right') {
    if (col + 1 >= cols || currentIdx + 1 >= items.length) return undefined;
    return items[currentIdx + 1]!.id;
  }
  if (direction === 'left') {
    if (col <= 0 || currentIdx - 1 < 0) return undefined;
    return items[currentIdx - 1]!.id;
  }
  if (direction === 'down') {
    if (row + 1 >= totalRows) return undefined;
    const nextSlot = slot + cols;
    const targetIdx = nextSlot < totalSlots ? nextSlot - draftOffset : items.length - 1;
    return targetIdx !== currentIdx && targetIdx >= 0 && targetIdx < items.length
      ? items[targetIdx]!.id
      : undefined;
  }
  // direction === 'up'
  if (row <= 0) return undefined;
  const prevSlot = slot - cols;
  if (prevSlot < draftOffset) return undefined;
  return items[prevSlot - draftOffset]?.id;
}
