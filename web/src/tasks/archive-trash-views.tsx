import { ArchiveRestore, RotateCcw, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { todayDateString } from './api/counts';
import { formatDueDate } from './api/format';
import type { Task } from './api/types';
import './list.css';
import './tasks.css';

export interface ArchiveMonthGroup {
  key: string;
  label: string;
  tasks: Task[];
}

/**
 * Returns the YYYY-MM bucket key for an archived task in the user's timezone,
 * preferring the month the task was finished and falling back to archive month.
 */
export function archiveMonthKey(task: Task, timeZone: string): string {
  const raw = task.completed_at ?? task.archived_at ?? task.updated_at;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return 'unknown';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
    }).formatToParts(date);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    if (year && month) return `${year}-${month}`;
  } catch {
    // Fall back to UTC below.
  }
  return date.toISOString().slice(0, 7);
}

/** Formats a YYYY-MM archive bucket key as a readable month and year heading. */
export function formatArchiveMonthLabel(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return monthKey;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!year || month < 1 || month > 12) return monthKey;
  return new Intl.DateTimeFormat(undefined, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, 15)));
}

/**
 * Groups archived tasks by month finished (falling back to archive month),
 * ordered newest month first while preserving server ordering within each month.
 */
export function groupArchivedTasksByMonth(
  tasks: readonly Task[],
  timeZone: string,
): ArchiveMonthGroup[] {
  const buckets = new Map<string, Task[]>();
  for (const task of tasks) {
    const key = archiveMonthKey(task, timeZone);
    const existing = buckets.get(key);
    if (existing) {
      existing.push(task);
    } else {
      buckets.set(key, [task]);
    }
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([key, grouped]) => ({
      key,
      label: formatArchiveMonthLabel(key),
      tasks: grouped,
    }));
}

/**
 * Splits undo targets so top-level parents are restored/unarchived before
 * standalone subtasks, avoiding orphan-promotion races when both a parent and
 * its subtask were selected together.
 */
export function partitionUndoTargets(
  tasks: readonly Pick<Task, 'id' | 'parent_id'>[],
): { parents: string[]; subtasks: string[] } {
  const parentSet = new Set<string>();
  for (const task of tasks) {
    if (!task.parent_id) parentSet.add(task.id);
  }
  const subtaskSet = new Set<string>();
  for (const task of tasks) {
    if (task.parent_id && !parentSet.has(task.parent_id)) {
      subtaskSet.add(task.id);
    }
  }
  return {
    parents: [...parentSet],
    subtasks: [...subtaskSet],
  };
}

/**
 * Runs an async undo callback across IDs with bounded concurrency, settling
 * every item so partial failures are counted instead of short-circuiting.
 */
export async function runBatchedRequests(
  ids: readonly string[],
  run: (id: string) => Promise<unknown>,
  concurrency = 5,
): Promise<{ succeeded: number; failed: number; firstError?: unknown }> {
  const limit = Math.max(1, Math.floor(concurrency));
  let succeeded = 0;
  let failed = 0;
  let firstError: unknown;
  for (let i = 0; i < ids.length; i += limit) {
    const chunk = ids.slice(i, i + limit);
    const settled = await Promise.allSettled(chunk.map((id) => run(id)));
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        succeeded += 1;
      } else {
        failed += 1;
        if (firstError === undefined) firstError = outcome.reason;
      }
    }
  }
  return { succeeded, failed, firstError };
}

function formatTimestampDate(isoTimestamp: string | undefined, today: string, timeZone: string): string | null {
  if (!isoTimestamp) return null;
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return null;
  const day = todayDateString(timeZone, date);
  return formatDueDate(day, today);
}

export interface ArchiveViewProps {
  tasks: readonly Task[];
  today: string;
  timezone: string;
  loading: boolean;
  error: Error | null;
  hasNextPage: boolean;
  fetchingNextPage: boolean;
  pendingUnarchive: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
  onOpen: (task: Task) => void;
  onUnarchive: (task: Task) => void;
}

export function ArchiveView({
  tasks,
  today,
  timezone,
  loading,
  error,
  hasNextPage,
  fetchingNextPage,
  pendingUnarchive,
  onRetry,
  onLoadMore,
  onOpen,
  onUnarchive,
}: ArchiveViewProps) {
  const groups = useMemo(
    () => groupArchivedTasksByMonth(tasks, timezone),
    [tasks, timezone],
  );

  if (loading) return <p className="tasks-empty" role="status">Loading Archive…</p>;
  if (error) {
    return (
      <div className="tasks-empty" role="alert">
        <p>Could not load Archive.</p>
        <button type="button" className="secondary-button" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }
  if (groups.length === 0) {
    return <p className="tasks-empty" data-testid="tasks-archive-empty">No archived tasks yet.</p>;
  }

  return (
    <div className="tasks-list" data-testid="tasks-archive">
      {groups.map((group) => (
        <section
          key={group.key}
          aria-label={group.label}
          data-testid={`tasks-archive-group-${group.key}`}
        >
          <h2 className="tasks-group-heading">
            {group.label} · {group.tasks.length}
          </h2>
          <ul>
            {group.tasks.map((task) => {
              const finishedLabel = formatTimestampDate(task.completed_at, today, timezone);
              const archivedLabel = formatTimestampDate(task.archived_at, today, timezone);
              const subCount = task.subtasks?.length ?? 0;
              return (
                <li
                  key={task.id}
                  className="tasks-row tasks-archive-row"
                  data-task-id={task.id}
                  data-task-ref={task.ref}
                  data-testid={`tasks-archive-row-${task.ref}`}
                >
                  <button
                    type="button"
                    className="tasks-archive-row-main"
                    data-testid={`tasks-archive-open-${task.ref}`}
                    onClick={() => onOpen(task)}
                  >
                    <span className="tasks-row-title">{task.title}</span>
                    {subCount > 0 && (
                      <span className="tasks-row-meta">
                        {subCount} {subCount === 1 ? 'subtask' : 'subtasks'}
                      </span>
                    )}
                    {finishedLabel ? (
                      <span className="tasks-row-meta">Done {finishedLabel}</span>
                    ) : archivedLabel ? (
                      <span className="tasks-row-meta">Archived {archivedLabel}</span>
                    ) : null}
                    <span className="task-number">{task.ref}</span>
                  </button>
                  <button
                    type="button"
                    className="secondary-button tasks-row-action"
                    aria-label={`Unarchive ${task.title}`}
                    data-testid={`tasks-unarchive-${task.ref}`}
                    disabled={pendingUnarchive}
                    onClick={() => onUnarchive(task)}
                  >
                    <ArchiveRestore size={13} aria-hidden="true" />
                    <span>Unarchive</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {hasNextPage && (
        <div className="tasks-load-more-wrap">
          <button
            type="button"
            className="secondary-button tasks-load-more"
            data-testid="tasks-archive-load-more"
            disabled={fetchingNextPage}
            onClick={onLoadMore}
          >
            {fetchingNextPage ? 'Loading…' : 'Load more'}
          </button>
        </div>
      )}
    </div>
  );
}

export interface TrashViewProps {
  tasks: readonly Task[];
  today: string;
  timezone: string;
  loading: boolean;
  error: Error | null;
  hasNextPage: boolean;
  fetchingNextPage: boolean;
  pendingRestore: boolean;
  pendingPermanentDelete: boolean;
  pendingEmptyTrash: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
  onRestore: (task: Task) => void;
  onPermanentDelete: (task: Task) => Promise<void>;
  onEmptyTrash: () => Promise<void>;
}

type TrashConfirmAction = { kind: 'item'; task: Task } | { kind: 'all' };

export function TrashView({
  tasks,
  today,
  timezone,
  loading,
  error,
  hasNextPage,
  fetchingNextPage,
  pendingRestore,
  pendingPermanentDelete,
  pendingEmptyTrash,
  onRetry,
  onLoadMore,
  onRestore,
  onPermanentDelete,
  onEmptyTrash,
}: TrashViewProps) {
  const [confirmAction, setConfirmAction] = useState<TrashConfirmAction | null>(null);
  const busy = pendingRestore || pendingPermanentDelete || pendingEmptyTrash;

  if (loading) return <p className="tasks-empty" role="status">Loading Trash…</p>;
  if (error) {
    return (
      <div className="tasks-empty" role="alert">
        <p>Could not load Trash.</p>
        <button type="button" className="secondary-button" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }
  if (tasks.length === 0) {
    return <p className="tasks-empty" data-testid="tasks-trash-empty">Trash is empty.</p>;
  }

  return (
    <div className="tasks-list" data-testid="tasks-trash">
      <div className="tasks-trash-header">
        <p className="tasks-trash-note">
          Items in Trash are permanently deleted after 30 days.
        </p>
        <button
          type="button"
          className="secondary-button tasks-empty-trash-btn"
          data-tone="danger"
          data-testid="tasks-empty-trash"
          disabled={busy}
          onClick={() => setConfirmAction({ kind: 'all' })}
        >
          <Trash2 size={14} aria-hidden="true" />
          <span>Empty Trash</span>
        </button>
      </div>

      <ul className="tasks-trash-list" data-testid="tasks-trash-list">
        {tasks.map((task) => {
          const deletedLabel = formatTimestampDate(task.deleted_at, today, timezone);
          const subCount = task.subtasks?.length ?? 0;
          return (
            <li
              key={task.id}
              className="tasks-row tasks-trash-row"
              data-task-id={task.id}
              data-task-ref={task.ref}
              data-testid={`tasks-trash-row-${task.ref}`}
            >
              <div className="tasks-trash-row-main">
                <span className="tasks-row-title">
                  {task.title}
                  {task.parent_id && (
                    <span
                      className="tasks-row-parent"
                      data-testid={`tasks-trash-parent-${task.ref}`}
                    >
                      {' · '}
                      {task.parent_title ? `Subtask of ${task.parent_title}` : 'Subtask'}
                    </span>
                  )}
                </span>
                {subCount > 0 && (
                  <span
                    className="tasks-row-meta"
                    data-testid={`tasks-trash-subtasks-${task.ref}`}
                  >
                    {subCount} {subCount === 1 ? 'subtask' : 'subtasks'}
                  </span>
                )}
                {deletedLabel && (
                  <span className="tasks-row-meta">Deleted {deletedLabel}</span>
                )}
                <span className="task-number">{task.ref}</span>
              </div>
              <div className="tasks-trash-actions">
                <button
                  type="button"
                  className="secondary-button tasks-row-action"
                  aria-label={`Restore ${task.title}`}
                  data-testid={`tasks-restore-${task.ref}`}
                  disabled={busy}
                  onClick={() => onRestore(task)}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>Restore</span>
                </button>
                <button
                  type="button"
                  className="secondary-button tasks-row-action"
                  data-tone="danger"
                  aria-label={`Delete ${task.title} forever`}
                  data-testid={`tasks-delete-forever-${task.ref}`}
                  disabled={busy}
                  onClick={() => setConfirmAction({ kind: 'item', task })}
                >
                  <span>Delete forever</span>
                </button>
              </div>
            </li>
          );
        })}
      </ul>

      {hasNextPage && (
        <div className="tasks-load-more-wrap">
          <button
            type="button"
            className="secondary-button tasks-load-more"
            data-testid="tasks-trash-load-more"
            disabled={fetchingNextPage}
            onClick={onLoadMore}
          >
            {fetchingNextPage ? 'Loading…' : 'Load more'}
          </button>
        </div>
      )}

      {confirmAction?.kind === 'item' && (
        <ConfirmDialog
          title="Delete forever?"
          confirmLabel="Delete forever"
          destructive
          testID="tasks-delete-forever-dialog"
          message={
            confirmAction.task.subtasks && confirmAction.task.subtasks.length > 0
              ? `Permanently delete “${confirmAction.task.title}” and its ${confirmAction.task.subtasks.length} ${confirmAction.task.subtasks.length === 1 ? 'subtask' : 'subtasks'}? This cannot be undone.`
              : `Permanently delete “${confirmAction.task.title}”? This cannot be undone.`
          }
          onConfirm={() => onPermanentDelete(confirmAction.task)}
          close={() => setConfirmAction(null)}
        />
      )}

      {confirmAction?.kind === 'all' && (
        <ConfirmDialog
          title="Empty Trash?"
          confirmLabel="Empty Trash"
          destructive
          testID="tasks-empty-trash-dialog"
          message="Permanently delete everything in Trash? This cannot be undone."
          onConfirm={onEmptyTrash}
          close={() => setConfirmAction(null)}
        />
      )}
    </div>
  );
}
