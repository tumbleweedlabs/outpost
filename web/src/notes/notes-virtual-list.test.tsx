import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { SelectionController } from '../components/selection';
import { TooltipProvider } from '../components/ui/icon-button';
import type { ListedNote } from './api';
import { NoteRows } from './navigation';
import {
  buildNotesVirtualItems,
  estimateNoteListItemHeight,
  resolveNeighborNoteID,
  resolveNextNoteID,
} from './notes-virtual-items';

vi.mock('../components/ui/relative-time', () => ({
  RelativeTime: ({ value, className }: { value: string; className?: string }) => (
    <time dateTime={value} className={className}>
      {value}
    </time>
  ),
}));

vi.mock('../components/ui/menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/ui/menu')>();
  return {
    ...actual,
    Menu: ({ trigger }: { trigger: ReactNode }) => <div>{trigger}</div>,
    MenuTrigger: ({ render }: { render: ReactNode }) => <>{render}</>,
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    className,
    params,
    activeProps: _activeProps,
    ...rest
  }: {
    children?: ReactNode;
    className?: string;
    params?: { noteId?: string };
    activeProps?: Record<string, unknown>;
  }) => (
    <a href={`/notes/${params?.noteId ?? ''}`} className={className} {...rest}>
      {children}
    </a>
  ),
}));

function makeNote(index: number, overrides: Partial<ListedNote> = {}): ListedNote {
  const id = `note_${index}`;
  return {
    id,
    name: `Note ${index}.md`,
    title: `Note ${index}`,
    path: `Notes/Note ${index}.md`,
    parent_id: 'fld_root',
    pinned: false,
    modified_at: '2026-12-24T12:00:00Z',
    size_bytes: 120,
    preview_markdown: `Preview body for note ${index}`,
    ...overrides,
  };
}

function makeSelectionController(touchMode = false): SelectionController<ListedNote> {
  return {
    selectedIds: new Set(),
    selectedItems: [],
    selectedMeta: new Map(),
    count: 0,
    anchor: undefined,
    touchMode,
    bulkActive: false,
    hasSelection: false,
    isSelected: () => false,
    select: vi.fn(),
    setSingle: vi.fn(),
    deselect: vi.fn(),
    selectAll: vi.fn(),
    clear: vi.fn(),
    enterTouchMode: vi.fn(),
    exitTouchMode: vi.fn(),
    getItemProps: () => ({
      'data-selection-item': '',
      onMouseDown: vi.fn(),
      onClickCapture: vi.fn(),
      onDoubleClick: vi.fn(),
    }),
  };
}

function countElements(html: string): number {
  return (html.match(/<[a-zA-Z][^/>]*>/g) ?? []).length;
}

describe('Notes virtual list model, data-driven keyboard nav, and DOM ceiling', () => {
  it('builds grouped Pinned + Notes virtual items with contiguous rowIndex and prevNoteID metadata', () => {
    const pinned = [makeNote(0, { pinned: true }), makeNote(1, { pinned: true })];
    const others = [makeNote(2), makeNote(3)];
    const notes = [...pinned, ...others];

    const grouped = buildNotesVirtualItems({ viewKind: 'all', notes, pinned, others });
    expect(grouped.grouped).toBe(true);
    expect(grouped.items.map((item) => item.key)).toEqual([
      'header:pinned',
      'note_0',
      'note_1',
      'header:others',
      'note_2',
      'note_3',
    ]);
    expect(grouped.indexByNoteID.get('note_0')).toBe(1);
    expect(grouped.indexByNoteID.get('note_2')).toBe(4);
    expect(grouped.items[1]?.kind === 'note' && grouped.items[1].isFirstInGroup).toBe(true);
    expect(grouped.items[2]?.kind === 'note' && grouped.items[2].prevNoteID).toBe('note_0');
    expect(grouped.items[4]?.kind === 'note' && grouped.items[4].isFirstInGroup).toBe(true);
    expect(grouped.items[4]?.kind === 'note' && grouped.items[4].rowIndex).toBe(2);

    // Recent and Pinned views always flatten with no section headers.
    const recent = buildNotesVirtualItems({ viewKind: 'recent', notes, pinned, others });
    expect(recent.grouped).toBe(false);
    expect(recent.items).toHaveLength(4);
  });

  it('resolves Arrow/Home/End navigation and neighbour focus purely from data without DOM queries', () => {
    const notes = Array.from({ length: 500 }, (_, i) => makeNote(i));
    expect(resolveNextNoteID(notes, undefined, 1)).toBe('note_0');
    expect(resolveNextNoteID(notes, 'note_0', 1)).toBe('note_1');
    expect(resolveNextNoteID(notes, 'note_0', -1)).toBe('note_0');
    expect(resolveNextNoteID(notes, 'note_10', Infinity)).toBe('note_499');
    expect(resolveNextNoteID(notes, 'note_499', -Infinity)).toBe('note_0');
    expect(resolveNextNoteID([], 'note_0', 1)).toBeUndefined();

    // Neighbour after deleting off-screen rows (single and batch).
    expect(resolveNeighborNoteID(notes, new Set(['note_250']))).toBe('note_251');
    expect(resolveNeighborNoteID(notes, new Set(['note_499']))).toBe('note_498');
    expect(resolveNeighborNoteID(notes, new Set(['note_497', 'note_498', 'note_499']))).toBe(
      'note_496',
    );
    expect(resolveNeighborNoteID([makeNote(0)], new Set(['note_0']))).toBeUndefined();
  });

  it('virtualizes 500 notes with Pinned and Notes regions under 1,500 DOM elements with aria-rowcount and aria-posinset', () => {
    const pinned = Array.from({ length: 3 }, (_, i) => makeNote(i, { pinned: true }));
    const others = Array.from({ length: 497 }, (_, i) => makeNote(i + 3));
    const notes = [...pinned, ...others];
    const qc = new QueryClient();

    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <NoteRows
            notes={notes}
            pinned={pinned}
            others={others}
            isPending={false}
            isError={false}
            error={null}
            hasData
            list={{
              hasNextPage: false,
              isFetching: false,
              isFetchingNextPage: false,
              isFetchNextPageError: false,
              fetchNextPage: vi.fn(),
            }}
            pageCount={1}
            refetch={vi.fn()}
            selection={makeSelectionController()}
            view={{ kind: 'all' }}
            comfortable
            canDrag
            linkIn="all"
            pin={vi.fn()}
            pinPending={false}
            startDrag={vi.fn()}
            endDrag={vi.fn()}
            actions={() => ({ pinned: false, pin: vi.fn() })}
            batchActions={() => ({ pinned: false, pin: vi.fn() })}
            onFocused={vi.fn()}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const renderedRowCount = (html.match(/class="notes-list-row"/g) ?? []).length;
    expect(renderedRowCount).toBeGreaterThan(0);
    expect(renderedRowCount).toBeLessThan(30);
    expect(html).toContain('aria-rowcount="500"');
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain('aria-setsize="500"');
    expect(html).toContain('aria-labelledby="notes-group-pinned"');
    expect(html).toContain('aria-labelledby="notes-group-others"');
    expect(countElements(html)).toBeLessThan(1500);

    // Comfortable height estimate exceeds compact estimate.
    const sampleItem = buildNotesVirtualItems({
      viewKind: 'all',
      notes: others.slice(0, 1),
      pinned: [],
      others: others.slice(0, 1),
    }).items[0];
    expect(
      estimateNoteListItemHeight(sampleItem, { comfortable: true, showFolder: true, phone: false }),
    ).toBeGreaterThan(
      estimateNoteListItemHeight(sampleItem, {
        comfortable: false,
        showFolder: false,
        phone: false,
      }),
    );
  });

  it('wires SwipeableRow on Notes rows, disables HTML5 draggable on Phone look, and gates swipes on canDelete and touchMode (#1467)', () => {
    const notes = [
      makeNote(0, { id: 'note_alpha', title: 'Alpha', pinned: true }),
      makeNote(1, { id: 'note_beta', title: 'Beta' }),
    ];
    const renderNotes = (opts: {
      phone?: boolean;
      canDrag?: boolean;
      canDelete?: boolean;
      touchMode?: boolean;
    }) => {
      const qc = new QueryClient();
      return renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <TooltipProvider>
            <NoteRows
              notes={notes}
              pinned={[notes[0]!]}
              others={[notes[1]!]}
              isPending={false}
              isError={false}
              error={null}
              hasData
              list={{
                hasNextPage: false,
                isFetching: false,
                isFetchingNextPage: false,
                isFetchNextPageError: false,
                fetchNextPage: vi.fn(),
              }}
              pageCount={1}
              refetch={vi.fn()}
              selection={makeSelectionController(opts.touchMode)}
              view={{ kind: 'all' }}
              comfortable={false}
              phone={opts.phone}
              canDrag={opts.canDrag ?? true}
              canDelete={opts.canDelete ?? true}
              linkIn="all"
              pin={vi.fn()}
              onTrash={vi.fn()}
              pinPending={false}
              startDrag={vi.fn()}
              endDrag={vi.fn()}
              actions={() => ({ pinned: false, pin: vi.fn() })}
              batchActions={() => ({ pinned: false, pin: vi.fn() })}
              onFocused={vi.fn()}
            />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    };

    const phoneHtml = renderNotes({ phone: true, canDrag: true, canDelete: true });
    expect(phoneHtml).toContain('data-swipe-row-id="note_alpha"');
    expect(phoneHtml).toContain('data-swipe-enabled="true"');
    expect(phoneHtml).not.toContain('draggable="true"');
    expect(phoneHtml).toContain('draggable="false"');

    const desktopHtml = renderNotes({ phone: false, canDrag: true, canDelete: true });
    expect(desktopHtml).toContain('draggable="true"');
    expect(desktopHtml).toContain('data-swipe-enabled="true"');

    const readOnlyHtml = renderNotes({ phone: true, canDelete: false });
    expect(readOnlyHtml).toContain('data-swipe-enabled="false"');

    const selectingHtml = renderNotes({ phone: true, canDelete: true, touchMode: true });
    expect(selectingHtml).toContain('data-swipe-enabled="false"');
  });
});
