import { describe, expect, it } from 'vitest';
import { mergeLinkedTaskLists } from './api/links';
import type { Task } from './api/types';
import { partitionLinkedTasks } from './linked-tasks';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'tsk_1',
    ref: 'T-01',
    task_number: 1,
    column_id: 'col_inbox',
    position: 'a',
    title: 'Sample task',
    description: '',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    etag: 'etag-1',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('LinkedTasksList partitioning & deduplication', () => {
  it('separates Waiting On tasks from Linked tasks on a Contact without duplicates', () => {
    const waitingOnly = makeTask({
      id: 'tsk_wait',
      ref: 'T-01',
      title: 'Waiting on Dana',
      is_blocked: true,
      waiting_on: [{ kind: 'contact', target_id: 'cnt_dana', label: 'Dana', status: 'live' }],
    });
    const linkedOnly = makeTask({
      id: 'tsk_link',
      ref: 'T-02',
      title: 'Send onboarding pack',
      links: [{ kind: 'contact', target_id: 'cnt_dana', title: 'Dana', status: 'live' }],
    });
    const both = makeTask({
      id: 'tsk_both',
      ref: 'T-03',
      title: 'Contract signature',
      is_blocked: true,
      links: [{ kind: 'contact', target_id: 'cnt_dana', title: 'Dana', status: 'live' }],
      waiting_on: [{ kind: 'contact', target_id: 'cnt_dana', label: 'Dana', status: 'live' }],
    });
    const waitingOnOtherContact = makeTask({
      id: 'tsk_other_wait',
      ref: 'T-04',
      title: 'Review draft',
      is_blocked: true,
      links: [{ kind: 'contact', target_id: 'cnt_dana', title: 'Dana', status: 'live' }],
      waiting_on: [{ kind: 'contact', target_id: 'cnt_alice', label: 'Alice', status: 'live' }],
    });

    const result = partitionLinkedTasks(
      [waitingOnly, linkedOnly, both, waitingOnOtherContact],
      'contact',
      'cnt_dana',
    );
    expect(result.waitingTasks.map((t) => t.id)).toEqual(['tsk_wait', 'tsk_both']);
    expect(result.linkedTasks.map((t) => t.id)).toEqual(['tsk_link', 'tsk_other_wait']);
  });

  it('keeps all tasks in linkedTasks for non-contact Pillars', () => {
    const t1 = makeTask({ id: 'tsk_1', ref: 'T-01' });
    const t2 = makeTask({ id: 'tsk_2', ref: 'T-02' });
    const result = partitionLinkedTasks([t1, t2], 'email', 'msg_1');
    expect(result.waitingTasks).toEqual([]);
    expect(result.linkedTasks.map((t) => t.id)).toEqual(['tsk_1', 'tsk_2']);
  });

  it('deduplicates tasks across multiple Mail conversation messages preserving order', () => {
    const t1 = makeTask({ id: 'tsk_1', ref: 'T-01' });
    const t2 = makeTask({ id: 'tsk_2', ref: 'T-02' });
    const t3 = makeTask({ id: 'tsk_3', ref: 'T-03' });
    expect(mergeLinkedTaskLists([[t1, t2], undefined, [t2, t3]]).map((t) => t.id)).toEqual([
      'tsk_1',
      'tsk_2',
      'tsk_3',
    ]);
  });
});
