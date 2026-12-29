import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { SelectionController } from '../components/selection';
import type { Task, TaskColumn } from './api/types';
import { Board } from './board-view';
import { resolveTaskKeyCommand, stepEdge, stepHorizontal, stepVertical } from './keys';
import { buildListGroups, ListView } from './list-view';
import {
  buildTasksListVirtualModel,
  collectBoardPinnedIndices,
  collectTasksListPinnedIndices,
  estimateTaskCardHeight,
  estimateTasksListItemHeight,
  resolveTasksEdgeTask,
} from './tasks-virtual-items';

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

function makeColumns(): TaskColumn[] {
  const meta = {
    created_at: '2026-12-24T12:00:00Z',
    updated_at: '2026-12-24T12:00:00Z',
    task_count: 0,
  };
  return [
    {
      id: 'col_inbox',
      name: 'Inbox',
      role: 'inbox',
      position: 'a0',
      etag: '"col_inbox:1"',
      ...meta,
    },
    { id: 'col_todo', name: 'To Do', position: 'a1', etag: '"col_todo:1"', ...meta },
    { id: 'col_inprog', name: 'In Progress', position: 'a2', etag: '"col_inprog:1"', ...meta },
    { id: 'col_done', name: 'Done', role: 'done', position: 'a3', etag: '"col_done:1"', ...meta },
  ];
}

function makeTask(index: number, columnID: string, overrides: Partial<Task> = {}): Task {
  const ref = `T-${String(index + 1).padStart(2, '0')}`;
  return {
    id: `tsk_${index}`,
    task_number: index + 1,
    ref,
    column_id: columnID,
    position: `a${String(index).padStart(4, '0')}`,
    title: `Task ${index + 1}`,
    description: '',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    etag: `"tsk_${index}:1"`,
    created_at: '2026-12-24T12:00:00Z',
    updated_at: '2026-12-24T12:00:00Z',
    ...overrides,
  };
}

function makeSelection(selectedIDs: readonly string[] = []): SelectionController<Task> {
  const set = new Set(selectedIDs);
  return {
    selectedIds: set,
    selectedItems: [],
    selectedMeta: new Map(),
    count: set.size,
    anchor: selectedIDs[0],
    touchMode: false,
    bulkActive: set.size > 1,
    hasSelection: set.size > 0,
    isSelected: (id) => set.has(id),
    select: vi.fn(),
    setSingle: vi.fn(),
    deselect: vi.fn(),
    selectAll: vi.fn(),
    clear: vi.fn(),
    enterTouchMode: vi.fn(),
    exitTouchMode: vi.fn(),
    getItemProps: (task) => ({
      'data-selection-item': '',
      'data-selected': set.has(task.id) ? 'true' : undefined,
      onMouseDown: vi.fn(),
      onClickCapture: vi.fn(),
      onDoubleClick: vi.fn(),
    }),
  };
}

function countElements(html: string): number {
  return (html.match(/<[a-zA-Z][^/>]*>/g) ?? []).length;
}

describe('Tasks Board & List virtualization, ARIA, DOM ceiling, and keyboard/multi-select (#1401)', () => {
  it('virtualizes Board columns with 600 tasks under 1,500 DOM nodes, preserving .tasks-column, ARIA row attributes, and multi-select', () => {
    const columns = makeColumns();
    const tasks: Task[] = [];
    for (let i = 0; i < 150; i += 1) {
      tasks.push(makeTask(i, 'col_inbox'));
      tasks.push(makeTask(150 + i, 'col_todo'));
      tasks.push(makeTask(300 + i, 'col_inprog'));
      tasks.push(makeTask(450 + i, 'col_done', { completed_at: '2026-12-24T12:00:00Z' }));
    }

    const selection = makeSelection(['tsk_0', 'tsk_1']);
    const html = renderToStaticMarkup(
      <Board
        userID="usr_1"
        columns={columns}
        tasks={tasks}
        today="2026-12-24"
        timeFormat="12h"
        activeID="tsk_0"
        selection={selection}
        addingColumnID={null}
        quickAddSeed=""
        quickAddInputRef={{ current: null }}
        pendingToggle={false}
        onOpen={vi.fn()}
        onToggleAdd={vi.fn()}
        onCloseAdd={vi.fn()}
        onSubmitAdd={vi.fn(async () => true)}
        onToggleDone={vi.fn()}
        onDropMoveTask={vi.fn()}
        onMakeSubtask={vi.fn()}
        onPromoteSubtask={vi.fn()}
        onCreateColumn={vi.fn(async () => true)}
        onRenameColumn={vi.fn(async () => true)}
        onReorderColumn={vi.fn()}
        onDragReorderColumn={vi.fn()}
        onRequestDeleteColumn={vi.fn()}
      />,
    );

    // Preserves .tasks-column for surface-manifest checks.
    expect((html.match(/class="tasks-column"/g) ?? []).length).toBe(4);
    expect(html).toContain('data-row-count="150"');
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain('aria-setsize="150"');
    expect(html).toContain('data-selected="true"');

    // Only a window of cards per column is mounted, staying well below 600 cards and 1,500 DOM nodes.
    const renderedCards = (html.match(/class="task-card"/g) ?? []).length;
    expect(renderedCards).toBeGreaterThan(0);
    expect(renderedCards).toBeLessThan(80);
    expect(countElements(html)).toBeLessThanOrEqual(1500);
  });

  it('virtualizes grouped List view with 400 tasks under 1,500 DOM nodes with ARIA row attributes, collapsible Done, and multi-select', () => {
    const columns = makeColumns();
    const tasks: Task[] = [];
    for (let i = 0; i < 200; i += 1) {
      tasks.push(makeTask(i, 'col_inbox'));
    }
    for (let i = 0; i < 150; i += 1) {
      tasks.push(makeTask(200 + i, 'col_todo'));
    }
    for (let i = 0; i < 50; i += 1) {
      tasks.push(makeTask(350 + i, 'col_done', { completed_at: '2026-12-24T12:00:00Z' }));
    }

    const groups = buildListGroups(tasks, columns, {
      groupBy: 'column',
      sortBy: 'manual',
      today: '2026-12-24',
    });

    const collapsedModel = buildTasksListVirtualModel(groups, false);
    expect(collapsedModel.totalVisibleTasks).toBe(350);
    expect(collapsedModel.indexByTaskID.has('tsk_0')).toBe(true);
    expect(collapsedModel.indexByTaskID.has('tsk_350')).toBe(false);
    // Per-group row index resets to 0 for each group's own <ul>.
    const firstTodoIdx = collapsedModel.indexByTaskID.get('tsk_200')!;
    const firstTodoItem = collapsedModel.items[firstTodoIdx];
    expect(firstTodoItem?.kind).toBe('task');
    if (firstTodoItem?.kind === 'task') {
      expect(firstTodoItem.groupRowIndex).toBe(0);
    }

    const expandedModel = buildTasksListVirtualModel(groups, true);
    expect(expandedModel.totalVisibleTasks).toBe(400);
    expect(expandedModel.indexByTaskID.has('tsk_350')).toBe(true);

    const selection = makeSelection(['tsk_0', 'tsk_2']);
    const html = renderToStaticMarkup(
      <ListView
        columns={columns}
        groups={groups}
        prefs={{ groupBy: 'column', sortBy: 'manual' }}
        onChangePrefs={vi.fn()}
        today="2026-12-24"
        timeFormat="12h"
        isPhone={false}
        doneOpen={false}
        onToggleDoneOpen={vi.fn()}
        activeID="tsk_0"
        selection={selection}
        pendingToggle={false}
        onOpen={vi.fn()}
        onToggleDone={vi.fn()}
        onDropMove={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="tasks-list-group-inbox"');
    expect(html).toContain('data-testid="tasks-list-group-done"');
    expect(html).toContain('aria-rowcount="350"');
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain('aria-setsize="200"');
    expect(html).toContain('data-selected="true"');

    const renderedRows = (html.match(/class="(?:[^"]*\s)?tasks-row(?:\s[^"]*)?"/g) ?? []).length;
    expect(renderedRows).toBeGreaterThan(0);
    expect(renderedRows).toBeLessThan(40);
    expect(countElements(html)).toBeLessThanOrEqual(1500);
  });

  it('scales variable height estimates and keeps focused/dragged cards and rows pinned', () => {
    const plain = makeTask(0, 'col_inbox');
    const rich = makeTask(1, 'col_inbox', {
      title:
        'A very long multi-line task title that wraps across several lines inside a board column',
      tags: ['alpha', 'beta'],
      subtasks: [
        makeTask(10, 'col_inbox', { parent_id: 'tsk_1' }),
        makeTask(11, 'col_inbox', { parent_id: 'tsk_1' }),
        makeTask(12, 'col_inbox', { parent_id: 'tsk_1', completed_at: '2026-12-24T12:00:00Z' }),
      ],
      follow_event_deleted: true,
    });
    expect(estimateTaskCardHeight(rich)).toBeGreaterThan(estimateTaskCardHeight(plain) + 100);

    const sampleListItems = buildTasksListVirtualModel(
      [{ key: 'col_inbox', label: 'Inbox', tasks: [plain] }],
      false,
    ).items;
    expect(estimateTasksListItemHeight(sampleListItems[1], true)).toBeGreaterThan(
      estimateTasksListItemHeight(sampleListItems[1], false),
    );

    const cards = Array.from({ length: 100 }, (_, i) => makeTask(i, 'col_inbox'));
    expect(
      collectBoardPinnedIndices({
        cards,
        activeID: 'tsk_75',
        anySelected: true,
        firstID: 'tsk_0',
        draggingCardID: 'tsk_2',
        draggingSubtaskParentID: 'tsk_50',
      }),
    ).toEqual([2, 50, 75]);

    const groups = buildListGroups(cards, makeColumns(), {
      groupBy: 'column',
      sortBy: 'manual',
      today: '2026-12-24',
    });
    const listModel = buildTasksListVirtualModel(groups, false);
    expect(
      collectTasksListPinnedIndices({
        indexByTaskID: listModel.indexByTaskID,
        activeID: 'tsk_80',
        anySelected: true,
        firstID: 'tsk_0',
        draggingID: 'tsk_5',
      }),
    ).toEqual([listModel.indexByTaskID.get('tsk_5'), listModel.indexByTaskID.get('tsk_80')]);
  });

  it('supports Home/End and vertical/horizontal keyboard navigation across off-screen virtualized tasks', () => {
    const col1 = Array.from({ length: 120 }, (_, i) => makeTask(i, 'col_inbox'));
    const col2 = Array.from({ length: 120 }, (_, i) => makeTask(120 + i, 'col_todo'));
    const groups = [col1, col2];

    expect(stepEdge(groups, 'tsk_0', 'last')?.id).toBe('tsk_119');
    expect(stepEdge(groups, 'tsk_119', 'first')?.id).toBe('tsk_0');
    expect(stepEdge([col1.concat(col2)], 'tsk_0', 'last')?.id).toBe('tsk_239');
    expect(resolveTasksEdgeTask(groups, null, 'last')?.id).toBe('tsk_239');

    expect(stepVertical(groups, 'tsk_119', 'next')?.id).toBe('tsk_120');
    expect(stepHorizontal(groups, 'tsk_99', 'right')?.id).toBe('tsk_219');

    expect(
      resolveTaskKeyCommand(
        {
          key: 'End',
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          defaultPrevented: false,
          isBlockedTarget: false,
          isInteractiveTarget: false,
        },
        { enableHorizontal: true, hasActiveTask: true, canClearSelection: false },
      ),
    ).toEqual({ type: 'step-edge', edge: 'last' });

    expect(
      resolveTaskKeyCommand(
        {
          key: 'Home',
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          defaultPrevented: false,
          isBlockedTarget: false,
          isInteractiveTarget: false,
        },
        { enableHorizontal: false, hasActiveTask: true, canClearSelection: false },
      ),
    ).toEqual({ type: 'step-edge', edge: 'first' });
  });
});
