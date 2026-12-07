import { describe, expect, it } from 'vitest';
import type { Task } from './api/types';
import {
  archiveMonthKey,
  formatArchiveMonthLabel,
  groupArchivedTasksByMonth,
  partitionUndoTargets,
  runBatchedRequests,
} from './archive-trash-views';

function makeTask(overrides: Partial<Task> & Pick<Task, 'id' | 'ref' | 'title'>): Task {
  return {
    column_id: 'col_done',
    created_at: '2026-10-01T12:00:00Z',
    description: '',
    etag: '"1"',
    has_recurrence: false,
    position: 'a',
    priority: 'none',
    task_number: 1,
    updated_at: '2026-10-01T12:00:00Z',
    version: 1,
    ...overrides,
  };
}

describe('archiveMonthKey & groupArchivedTasksByMonth', () => {
  it('groups archived tasks by month finished in the user timezone and falls back to archive month', () => {
    const tasks: Task[] = [
      // Completed Dec 1 02:00 UTC -> Nov 30 18:00 in America/Los_Angeles -> 2026-11.
      makeTask({
        id: 'tsk_1',
        ref: 'T-01',
        title: 'Late November finish',
        completed_at: '2026-12-01T02:00:00Z',
        archived_at: '2026-12-05T15:00:00Z',
      }),
      // Never checked off (archived directly from Inbox) -> falls back to archived_at (2026-12).
      makeTask({
        id: 'tsk_2',
        ref: 'T-02',
        title: 'Archived straight from Inbox',
        archived_at: '2026-12-06T18:00:00Z',
      }),
      // Completed in October, archived in December -> groups under October (month finished).
      makeTask({
        id: 'tsk_3',
        ref: 'T-03',
        title: 'October finish',
        completed_at: '2026-10-15T12:00:00Z',
        archived_at: '2026-12-06T18:00:00Z',
      }),
      // Another December finish so we check ordering within the month is preserved.
      makeTask({
        id: 'tsk_4',
        ref: 'T-04',
        title: 'December finish',
        completed_at: '2026-12-04T20:00:00Z',
        archived_at: '2026-12-04T21:00:00Z',
      }),
    ];

    expect(archiveMonthKey(tasks[0]!, 'America/Los_Angeles')).toBe('2026-11');
    expect(archiveMonthKey(tasks[0]!, 'UTC')).toBe('2026-12');
    expect(archiveMonthKey(tasks[1]!, 'America/Los_Angeles')).toBe('2026-12');
    expect(archiveMonthKey(tasks[2]!, 'America/Los_Angeles')).toBe('2026-10');

    const groups = groupArchivedTasksByMonth(tasks, 'America/Los_Angeles');
    expect(groups.map((g) => g.key)).toEqual(['2026-12', '2026-11', '2026-10']);
    expect(groups.map((g) => g.label)).toEqual(['December 2026', 'November 2026', 'October 2026']);
    expect(groups[0]!.tasks.map((t) => t.id)).toEqual(['tsk_2', 'tsk_4']);
    expect(groups[1]!.tasks.map((t) => t.id)).toEqual(['tsk_1']);
    expect(groups[2]!.tasks.map((t) => t.id)).toEqual(['tsk_3']);
  });

  it('formats archive month keys and falls back gracefully on malformed input', () => {
    expect(formatArchiveMonthLabel('2026-01')).toBe('January 2026');
    expect(formatArchiveMonthLabel('2026-12')).toBe('December 2026');
    expect(formatArchiveMonthLabel('invalid')).toBe('invalid');
  });
});

describe('partitionUndoTargets', () => {
  it('separates top-level parents from standalone subtasks and skips subtasks whose parent is also restored', () => {
    const result = partitionUndoTargets([
      { id: 'tsk_sub_with_parent', parent_id: 'tsk_parent' },
      { id: 'tsk_parent' },
      { id: 'tsk_solo_sub', parent_id: 'tsk_other_live_parent' },
      { id: 'tsk_parent' },
      { id: 'tsk_solo_sub', parent_id: 'tsk_other_live_parent' },
    ]);

    expect(result).toEqual({
      parents: ['tsk_parent'],
      subtasks: ['tsk_solo_sub'],
    });
  });
});

describe('runBatchedRequests', () => {
  it('caps in-flight concurrency and reports partial failures without short-circuiting', async () => {
    let active = 0;
    let peak = 0;
    const seen: string[] = [];

    const outcome = await runBatchedRequests(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      async (id) => {
        active += 1;
        peak = Math.max(peak, active);
        seen.push(id);
        await Promise.resolve();
        active -= 1;
        if (id === 'c' || id === 'f') {
          throw new Error(`failed ${id}`);
        }
      },
      3,
    );

    expect(peak).toBeLessThanOrEqual(3);
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(outcome.succeeded).toBe(5);
    expect(outcome.failed).toBe(2);
    expect(outcome.firstError).toBeInstanceOf(Error);
    expect((outcome.firstError as Error).message).toBe('failed c');
  });
});
