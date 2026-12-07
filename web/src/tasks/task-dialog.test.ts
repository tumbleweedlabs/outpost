import { describe, expect, it } from 'vitest';
import type { Task, TaskColumn } from './api/types';
import {
  dialogSiblings,
  orderedBoardTasks,
  resolveTitleForSave,
  shouldDropNewTaskDraft,
} from './task-dialog';

function col(id: string, name: string, role?: 'inbox' | 'done'): TaskColumn {
  return {
    id,
    name,
    role,
    position: id,
    task_count: 0,
    etag: `"${id}"`,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  };
}

function task(overrides: Partial<Task> & Pick<Task, 'id' | 'ref' | 'title' | 'column_id'>): Task {
  return {
    description: '',
    etag: `"${overrides.id}:1"`,
    has_recurrence: false,
    position: overrides.id,
    priority: 'none',
    task_number: Number(overrides.ref.replace(/\D/g, '')),
    version: 1,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('orderedBoardTasks and dialogSiblings', () => {
  const cols = [col('c1', 'Inbox', 'inbox'), col('c2', 'To Do'), col('c3', 'Done', 'done')];
  const s1 = task({ id: 's1', ref: 'T-04', title: 'Sub one', column_id: 'c1', parent_id: 't1', parent_title: 'First' });
  const s2 = task({ id: 's2', ref: 'T-05', title: 'Sub two', column_id: 'c1', parent_id: 't1', parent_title: 'First' });
  const sDeleted = task({ id: 's3', ref: 'T-06', title: 'Sub gone', column_id: 'c1', parent_id: 't1', deleted_at: '2026-12-02T00:00:00Z' });
  const t1 = task({ id: 't1', ref: 'T-01', title: 'First', column_id: 'c1', subtasks: [s1, s2, sDeleted] });
  const t2 = task({ id: 't2', ref: 'T-02', title: 'Second', column_id: 'c2' });
  const t3 = task({ id: 't3', ref: 'T-03', title: 'Third', column_id: 'c1' });
  const tDone = task({ id: 't4', ref: 'T-07', title: 'Finished', column_id: 'c3', completed_at: '2026-12-02T00:00:00Z' });

  it('orders top-level board tasks column-by-column across the board', () => {
    const ordered = orderedBoardTasks([t2, tDone, t1, t3], cols);
    expect(ordered.map((t) => t.ref)).toEqual(['T-01', 'T-03', 'T-02', 'T-07']);
  });

  it('steps top-level tasks in board order and subtasks within their parent', () => {
    const topSiblings = dialogSiblings(t1, [t2, t1, t3, tDone], cols, 'board', '2026-12-06');
    expect(topSiblings.map((t) => t.ref)).toEqual(['T-01', 'T-03', 'T-02', 'T-07']);

    const subSiblings = dialogSiblings(s1, [t2, t1, t3], cols, 'board', '2026-12-06', t1);
    expect(subSiblings.map((t) => t.ref)).toEqual(['T-04', 'T-05']);
  });

  it('steps Today view tasks in Overdue-then-Today order and skips collapsed Done in List view', () => {
    const overdue = task({ id: 'o1', ref: 'T-10', title: 'Late', column_id: 'c1', due_date: '2026-12-05' });
    const dueToday = task({ id: 'd1', ref: 'T-11', title: 'Now', column_id: 'c1', due_date: '2026-12-06' });
    const siblings = dialogSiblings(dueToday, [dueToday, overdue], cols, 'today', '2026-12-06');
    expect(siblings.map((t) => t.ref)).toEqual(['T-10', 'T-11']);

    const listCollapsed = dialogSiblings(t1, [t2, t1, t3, tDone], cols, 'list', '2026-12-06', null, false);
    expect(listCollapsed.map((t) => t.ref)).toEqual(['T-01', 'T-03', 'T-02']);

    const listExpanded = dialogSiblings(t1, [t2, t1, t3, tDone], cols, 'list', '2026-12-06', null, true);
    expect(listExpanded.map((t) => t.ref)).toEqual(['T-01', 'T-03', 'T-02', 'T-07']);
  });
});

describe('autosave title restoration and empty new-task dropping', () => {
  it('restores the previous title when the user clears it', () => {
    expect(resolveTitleForSave('   ', 'Original title')).toEqual({
      action: 'restore',
      title: 'Original title',
    });
    expect(resolveTitleForSave('Original title', 'Original title')).toEqual({
      action: 'noop',
      title: 'Original title',
    });
    expect(resolveTitleForSave('  Updated title  ', 'Original title')).toEqual({
      action: 'save',
      title: 'Updated title',
    });
  });

  it('drops a brand-new task only when both title and description have no text', () => {
    expect(shouldDropNewTaskDraft('', '')).toBe(true);
    expect(shouldDropNewTaskDraft('   ', '\n  ')).toBe(true);
    expect(shouldDropNewTaskDraft('Buy milk', '')).toBe(false);
    expect(shouldDropNewTaskDraft('', 'Some notes')).toBe(false);
  });
});
