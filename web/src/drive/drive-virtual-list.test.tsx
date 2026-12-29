import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../components/ui/icon-button';
import {
  buildDriveGridVirtualModel,
  buildDriveTableVirtualModel,
  computeDriveGridColumns,
  estimateDriveGridRowHeight,
  estimateDriveTableRowHeight,
  resolveDriveKeyboardStep,
} from './drive-virtual-items';
import { DriveEntries, type DriveEntrySelection } from './entries';
import type { Item } from './listing';

vi.mock('../components/ui/relative-time', () => ({
  RelativeTime: ({ value }: { value: string }) => <time dateTime={value}>{value}</time>,
}));

vi.mock('../components/ui/menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/ui/menu')>();
  return {
    ...actual,
    Menu: ({ trigger }: { trigger: ReactNode }) => <div>{trigger}</div>,
    MenuTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) => (
      <>{render ?? children}</>
    ),
  };
});

function makeItem(index: number, overrides: Partial<Item> = {}): Item {
  return {
    id: `drv_${index}`,
    name: `Document ${String(index + 1).padStart(3, '0')}.txt`,
    kind: 'file',
    path: `Files/Document ${String(index + 1).padStart(3, '0')}.txt`,
    size_bytes: 1024 * (index + 1),
    modified_at: '2026-12-24T12:00:00Z',
    starred: false,
    hidden: false,
    ...overrides,
  };
}

function makeSelection(
  selectedIDs: readonly string[] = [],
  touchMode = false,
): DriveEntrySelection {
  const set = new Set(selectedIDs);
  return {
    selectedIds: set,
    setSingle: vi.fn(),
    touchMode,
    getItemProps: (item) => ({
      'data-selection-item': '',
      'data-selected': set.has(item.id) ? 'true' : undefined,
      onMouseDown: vi.fn(),
      onClickCapture: vi.fn(),
      onDoubleClick: vi.fn(),
    }),
  };
}

function countElements(html: string): number {
  return (html.match(/<[a-zA-Z][^/>]*>/g) ?? []).length;
}

function renderDriveEntries(options: {
  items: Item[];
  layout: 'list' | 'grid';
  compact?: boolean;
  selectedIDs?: readonly string[];
  touchMode?: boolean;
  readOnly?: boolean;
  canDelete?: boolean;
  editingID?: string;
  draft?: ReactNode;
}): string {
  const {
    items,
    layout,
    compact = false,
    selectedIDs = [],
    touchMode = false,
    readOnly = false,
    canDelete = true,
    editingID,
    draft,
  } = options;
  return renderToStaticMarkup(
    <TooltipProvider>
      <DriveEntries
        items={items}
        label="Reports"
        layout={layout}
        sort="name"
        order="asc"
        selection={makeSelection(selectedIDs, touchMode)}
        contextActions={null}
        toggleStar={vi.fn()}
        onTrash={vi.fn()}
        canDelete={canDelete}
        readOnly={readOnly}
        editingID={editingID}
        startDrag={vi.fn()}
        endDrag={vi.fn()}
        dropTarget={() => ({ onDragOver: vi.fn(), onDragLeave: vi.fn(), onDrop: vi.fn() })}
        ancestors={[]}
        renderName={(item) => (
          <a href={`/drive?preview=${item.id}`} className="drive-item-name">
            {item.name}
          </a>
        )}
        setSort={vi.fn()}
        compact={compact}
        draft={draft}
      />
    </TooltipProvider>,
  );
}

describe('Drive Table & Grid virtualization, ARIA, DOM ceiling, and keyboard/multi-select (#1401)', () => {
  it('virtualizes Desktop Table with 500 items under 1,500 DOM nodes, preserving .drive-table-scroll, ARIA row attributes, draft, and multi-select', () => {
    const items = Array.from({ length: 500 }, (_, i) => makeItem(i));
    const html = renderDriveEntries({
      items,
      layout: 'list',
      compact: false,
      selectedIDs: ['drv_0', 'drv_2'],
      draft: <span>New folder</span>,
    });

    expect(html).toContain('class="drive-table-scroll"');
    expect(html).toContain('<table');
    expect(html).toContain('aria-label="Reports list"');
    expect(html).toContain('aria-rowcount="502"');
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain('aria-setsize="500"');
    expect(html).toContain('aria-rowindex="2"');
    expect(html).toContain('aria-rowindex="3"');
    expect(html).toContain('class="drive-draft"');
    expect(html).toContain('data-selected="true"');

    const renderedRows = (html.match(/data-drive-item="/g) ?? []).length;
    expect(renderedRows).toBeGreaterThan(0);
    expect(renderedRows).toBeLessThan(40);
    expect(countElements(html)).toBeLessThanOrEqual(1500);
  });

  it('virtualizes Compact (Phone) Table with 500 items under 1,500 DOM nodes and scales variable row height estimates for tagged rows', () => {
    const items = Array.from({ length: 500 }, (_, i) =>
      makeItem(i, i % 3 === 0 ? { tags: ['finance', 'q4'] } : {}),
    );
    const html = renderDriveEntries({
      items,
      layout: 'list',
      compact: true,
      selectedIDs: ['drv_0'],
    });

    expect(html).toContain('class="drive-table-scroll"');
    expect(html).toContain('data-compact=""');
    expect(html).toContain('class="drive-compact-cell"');
    expect(html).toContain('aria-rowcount="501"');
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain('aria-setsize="500"');

    const renderedRows = (html.match(/data-drive-item="/g) ?? []).length;
    expect(renderedRows).toBeGreaterThan(0);
    expect(renderedRows).toBeLessThan(35);
    expect(countElements(html)).toBeLessThanOrEqual(1500);

    const model = buildDriveTableVirtualModel(items.slice(0, 2), false);
    expect(estimateDriveTableRowHeight(model.items[0], true)).toBeGreaterThan(
      estimateDriveTableRowHeight(model.items[1], true),
    );
  });

  it('virtualizes responsive Grid with 500 items under 1,500 DOM nodes with ARIA list/listitem posinset and multi-select', () => {
    const items = Array.from({ length: 500 }, (_, i) =>
      makeItem(i, i === 0 ? { tags: ['design'] } : {}),
    );
    const html = renderDriveEntries({
      items,
      layout: 'grid',
      compact: false,
      selectedIDs: ['drv_0', 'drv_1'],
    });

    expect(html).toContain('role="list"');
    expect(html).toContain('aria-label="Reports grid"');
    expect(html).toContain('data-row-count="500"');
    expect(html).toContain('role="listitem"');
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain('aria-setsize="500"');
    expect(html).toContain('data-selected="true"');

    const renderedCards = (html.match(/data-drive-item="/g) ?? []).length;
    expect(renderedCards).toBeGreaterThan(0);
    expect(renderedCards).toBeLessThan(60);
    expect(countElements(html)).toBeLessThanOrEqual(1500);

    // Responsive column count matches desktop/tablet/phone rules and ignores 0px collapses.
    expect(computeDriveGridColumns(980, { compact: false })).toBe(5);
    expect(computeDriveGridColumns(358, { compact: true })).toBe(2);
    expect(computeDriveGridColumns(0, { compact: false })).toBe(4);
    expect(computeDriveGridColumns(0, { compact: true })).toBe(2);

    const gridModel = buildDriveGridVirtualModel(items.slice(0, 10), false, 4);
    expect(gridModel.rows).toHaveLength(3);
    expect(gridModel.rowIndexByItemID.get('drv_9')).toBe(2);
    expect(estimateDriveGridRowHeight(gridModel.rows[0], false)).toBeGreaterThan(
      estimateDriveGridRowHeight(gridModel.rows[1], false),
    );
  });

  it('resolves data-driven keyboard navigation across off-screen Table and Grid items', () => {
    const items = Array.from({ length: 500 }, (_, i) => makeItem(i));

    // Table view: linear up/down, Home/End jump across 500 items, left/right leave scrolling to browser.
    expect(
      resolveDriveKeyboardStep({
        items,
        activeID: undefined,
        direction: 'down',
        layout: 'list',
        columnCount: 1,
      }),
    ).toBe('drv_0');
    expect(
      resolveDriveKeyboardStep({
        items,
        activeID: 'drv_0',
        direction: 'down',
        layout: 'list',
        columnCount: 1,
      }),
    ).toBe('drv_1');
    expect(
      resolveDriveKeyboardStep({
        items,
        activeID: 'drv_0',
        direction: 'up',
        layout: 'list',
        columnCount: 1,
      }),
    ).toBeUndefined();
    expect(
      resolveDriveKeyboardStep({
        items,
        activeID: 'drv_10',
        direction: 'left',
        layout: 'list',
        columnCount: 1,
      }),
    ).toBeUndefined();
    expect(
      resolveDriveKeyboardStep({
        items,
        activeID: 'drv_10',
        direction: 'right',
        layout: 'list',
        columnCount: 1,
      }),
    ).toBeUndefined();
    expect(
      resolveDriveKeyboardStep({
        items,
        activeID: 'drv_10',
        direction: 'end',
        layout: 'list',
        columnCount: 1,
      }),
    ).toBe('drv_499');
    expect(
      resolveDriveKeyboardStep({
        items,
        activeID: 'drv_499',
        direction: 'home',
        layout: 'list',
        columnCount: 1,
      }),
    ).toBe('drv_0');

    // Grid view: 3 columns, 5 items -> row 0 = [0,1,2], row 1 = [3,4].
    const five = items.slice(0, 5);
    expect(
      resolveDriveKeyboardStep({
        items: five,
        activeID: 'drv_1',
        direction: 'right',
        layout: 'grid',
        columnCount: 3,
      }),
    ).toBe('drv_2');
    expect(
      resolveDriveKeyboardStep({
        items: five,
        activeID: 'drv_1',
        direction: 'left',
        layout: 'grid',
        columnCount: 3,
      }),
    ).toBe('drv_0');
    expect(
      resolveDriveKeyboardStep({
        items: five,
        activeID: 'drv_1',
        direction: 'down',
        layout: 'grid',
        columnCount: 3,
      }),
    ).toBe('drv_4');
    expect(
      resolveDriveKeyboardStep({
        items: five,
        activeID: 'drv_4',
        direction: 'up',
        layout: 'grid',
        columnCount: 3,
      }),
    ).toBe('drv_1');
    // Short last row clamping: column 2 down -> clamps to last item (drv_4).
    expect(
      resolveDriveKeyboardStep({
        items: five,
        activeID: 'drv_2',
        direction: 'down',
        layout: 'grid',
        columnCount: 3,
      }),
    ).toBe('drv_4');
    // Right edge of row does not wrap.
    expect(
      resolveDriveKeyboardStep({
        items: five,
        activeID: 'drv_2',
        direction: 'right',
        layout: 'grid',
        columnCount: 3,
      }),
    ).toBeUndefined();
    // Large grid Home/End jump.
    expect(
      resolveDriveKeyboardStep({
        items,
        activeID: 'drv_0',
        direction: 'end',
        layout: 'grid',
        columnCount: 5,
      }),
    ).toBe('drv_499');
    expect(
      resolveDriveKeyboardStep({
        items,
        activeID: 'drv_499',
        direction: 'home',
        layout: 'grid',
        columnCount: 5,
      }),
    ).toBe('drv_0');
  });

  it('wires table-safe SwipeableRow on Drive List, disables HTML5 draggable on Phone look, and keeps Grid and protected rows swipe-free (#1467)', () => {
    const normal = makeItem(0, { id: 'drv_normal', name: 'Report.pdf' });
    const hidden = makeItem(1, { id: 'drv_hidden', name: '.secret', hidden: true });
    const notesRoot = makeItem(2, {
      id: 'drv_notes',
      kind: 'folder',
      name: 'Notes',
      path: 'Notes',
    });
    const editing = makeItem(3, { id: 'drv_edit', name: 'Renaming.txt' });

    const phoneHtml = renderDriveEntries({
      items: [normal, hidden, notesRoot, editing],
      layout: 'list',
      compact: true,
      editingID: editing.id,
      draft: <span>Draft folder</span>,
    });
    expect(phoneHtml).toContain('swipeable-row--tr');
    expect(phoneHtml).toContain('data-swipe-row-id="drv_normal"');
    expect(phoneHtml).toContain('data-swipe-enabled="true"');
    expect(phoneHtml).toContain('data-swipe-row-id="drv_hidden" data-swipe-enabled="false"');
    expect(phoneHtml).toContain('data-swipe-row-id="drv_notes" data-swipe-enabled="false"');
    expect(phoneHtml).toContain('data-swipe-row-id="drv_edit" data-swipe-enabled="false"');
    // Phone look turns off HTML5 draggable on all Drive rows.
    expect(phoneHtml).not.toContain('draggable="true"');
    expect(phoneHtml).toContain('draggable="false"');
    // Draft row stays plain non-swipeable <tr>.
    expect(phoneHtml).toContain('class="drive-draft"');

    // Desktop keeps HTML5 draggable on writable non-hidden rows.
    const desktopHtml = renderDriveEntries({
      items: [normal],
      layout: 'list',
      compact: false,
    });
    expect(desktopHtml).toContain('draggable="true"');
    expect(desktopHtml).toContain('<table');
    expect(desktopHtml).toContain('<tbody');
    expect(desktopHtml).toContain('<tr ');
    expect(desktopHtml).toContain('<td');

    // Read-only and touch multi-select disable row swipes.
    const readOnlyHtml = renderDriveEntries({
      items: [normal],
      layout: 'list',
      compact: true,
      readOnly: true,
    });
    expect(readOnlyHtml).toContain('data-swipe-enabled="false"');
    const selectingHtml = renderDriveEntries({
      items: [normal],
      layout: 'list',
      compact: true,
      touchMode: true,
    });
    expect(selectingHtml).toContain('data-swipe-enabled="false"');

    // Drive Grid tiles stay completely swipe-free.
    const gridHtml = renderDriveEntries({ items: [normal], layout: 'grid', compact: true });
    expect(gridHtml).not.toContain('swipeable-row');
    expect(gridHtml).not.toContain('draggable="true"');
  });
});
