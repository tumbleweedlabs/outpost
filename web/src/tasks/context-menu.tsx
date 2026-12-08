import { Menu as BaseMenu } from '@base-ui/react/menu';
import { Check, ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { ContextMenu, type ContextMenuSelection } from '../components/ui/context-menu';
import { showToast } from '../components/ui/toast';
import type { Task, TaskActionExtensions, TaskColumn, TaskMenuItemSlot } from './api/types';
import './tasks.css';

export const TASK_PRIORITY_OPTIONS: readonly { value: Task['priority']; label: string }[] = [
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
  { value: 'none', label: 'None' },
];

function addDaysISO(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function nextMondayISO(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const daysUntilMonday = dayOfWeek === 0 ? 1 : 8 - dayOfWeek;
  return addDaysISO(isoDate, daysUntilMonday);
}

export function copyTaskText(text: string, successMessage: string): void {
  if (!navigator.clipboard?.writeText) {
    showToast({ message: 'Could not copy to clipboard', tone: 'error' });
    return;
  }
  void navigator.clipboard.writeText(text).then(
    () => showToast({ message: successMessage }),
    () => showToast({ message: 'Could not copy to clipboard', tone: 'error' }),
  );
}

export interface TaskActionMenuContentProps {
  /** Primary task (right-clicked Card/row or open dialog task). */
  task: Task;
  /** All tasks targeted by the menu (length 1 for single item, 2+ for multi-selection). */
  targets: readonly Task[];
  columns: readonly TaskColumn[];
  /** Local YYYY-MM-DD today date, used for Due date quick presets. */
  today?: string;
  /** True when rendered inside the Task dialog's `⋯` menu (omits "Open"). */
  inDialog?: boolean;
  /** Optional portal container (pass the `<dialog>` element so submenus render in its top layer). */
  portalContainer?: HTMLElement | null;
  onOpen?: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onMoveToColumn: (targets: readonly Task[], column: TaskColumn) => void;
  onSetPriority: (targets: readonly Task[], priority: Task['priority']) => void;
  onSetDueDate?: (targets: readonly Task[], dueDate: string) => void;
  onMakeTask?: (task: Task) => void;
  onDelete?: (task: Task) => void;
  menuItems?: readonly TaskMenuItemSlot[];
  extensions?: TaskActionExtensions;
}

/**
 * Shared action menu body used by both the Board/List right-click `<ContextMenu>`
 * and the Task dialog's `⋯` `<Menu>` so both surfaces never diverge.
 */
export function TaskActionMenuContent({
  task,
  targets,
  columns,
  today,
  inDialog = false,
  portalContainer,
  onOpen,
  onToggleDone,
  onMoveToColumn,
  onSetPriority,
  onSetDueDate,
  onMakeTask,
  onDelete,
  menuItems,
  extensions,
}: TaskActionMenuContentProps) {
  const effectiveTargets = targets.length > 0 ? targets : [task];
  const isMulti = effectiveTargets.length > 1;
  const overBulkLimit = effectiveTargets.length > 100;
  const done = Boolean(task.completed_at);
  const isArchived = !isMulti && Boolean(task.archived_at);
  const isTrashed = !isMulti && Boolean(task.deleted_at);
  const isActive = !isArchived && !isTrashed;
  const canMove = isActive && effectiveTargets.every((t) => !t.parent_id) && columns.length > 0;
  const hasWaitingOn = !isMulti && isActive && Boolean(extensions?.onWaitingOn);
  const hasSnooze = !isMulti && isActive && Boolean(extensions?.renderSnoozeSubmenu || extensions?.onSnooze);
  const hasAddTag = isActive && Boolean(extensions?.onAddTag);
  const hasMakeSubtaskOf = !isMulti && isActive && !task.parent_id && !task.has_recurrence && Boolean(extensions?.onMakeSubtaskOf);
  const hasArchive = isActive && Boolean(extensions?.onArchive);
  const hasUnarchive = isArchived && !isTrashed && Boolean(extensions?.onUnarchive);
  const canDelete = !isTrashed && (isMulti ? Boolean(extensions?.onDelete) : Boolean(extensions?.onDelete || onDelete));
  const portalTarget = portalContainer ?? undefined;

  return (
    <>
      {isMulti && (
        <>
          <div className="tasks-menu-header" data-testid="tasks-context-menu-count">
            {effectiveTargets.length} selected
          </div>
          <BaseMenu.Separator className="menu-separator" />
        </>
      )}

      {!inDialog && !isMulti && onOpen && (
        <BaseMenu.Item className="menu-item" onClick={() => onOpen(task)}>
          Open
        </BaseMenu.Item>
      )}

      {!isMulti && isActive && (
        <BaseMenu.Item className="menu-item" onClick={() => onToggleDone(task, !done)}>
          {done ? 'Mark not done' : 'Check off'}
        </BaseMenu.Item>
      )}

      {!isMulti && isActive && task.parent_id && onMakeTask && (
        <BaseMenu.Item className="menu-item" onClick={() => onMakeTask(task)}>
          Make task
        </BaseMenu.Item>
      )}

      {canMove && (
        <BaseMenu.SubmenuRoot>
          <BaseMenu.SubmenuTrigger className="menu-item tasks-submenu-trigger" disabled={overBulkLimit}>
            <span>Move to</span>
            <ChevronRight size={14} aria-hidden="true" />
          </BaseMenu.SubmenuTrigger>
          <BaseMenu.Portal container={portalTarget}>
            <BaseMenu.Positioner side="right" align="start" sideOffset={4} className="menu-positioner">
              <BaseMenu.Popup className="menu-popup" aria-label="Move to column">
                {columns.map((col) => {
                  const isCurrent = !isMulti && col.id === task.column_id;
                  return (
                    <BaseMenu.Item
                      key={col.id}
                      className="menu-item"
                      disabled={isCurrent}
                      onClick={() => onMoveToColumn(effectiveTargets, col)}
                    >
                      <span className="menu-check" aria-hidden="true">
                        {isCurrent && <Check size={13} />}
                      </span>
                      <span>{col.name}</span>
                    </BaseMenu.Item>
                  );
                })}
              </BaseMenu.Popup>
            </BaseMenu.Positioner>
          </BaseMenu.Portal>
        </BaseMenu.SubmenuRoot>
      )}

      {hasWaitingOn && (
        <BaseMenu.Item className="menu-item" onClick={() => extensions!.onWaitingOn!(task)}>
          Waiting on…
        </BaseMenu.Item>
      )}

      {hasSnooze && (
        extensions?.renderSnoozeSubmenu ? (
          extensions.renderSnoozeSubmenu({ task, portalContainer })
        ) : (
          <BaseMenu.Item className="menu-item" onClick={() => extensions!.onSnooze!(task)}>
            Snooze…
          </BaseMenu.Item>
        )
      )}

      {isActive && onSetDueDate && today && (
        <BaseMenu.SubmenuRoot>
          <BaseMenu.SubmenuTrigger className="menu-item tasks-submenu-trigger" disabled={overBulkLimit}>
            <span>Due date</span>
            <ChevronRight size={14} aria-hidden="true" />
          </BaseMenu.SubmenuTrigger>
          <BaseMenu.Portal container={portalTarget}>
            <BaseMenu.Positioner side="right" align="start" sideOffset={4} className="menu-positioner">
              <BaseMenu.Popup className="menu-popup" aria-label="Set due date">
                {[
                  { label: 'Today', value: today },
                  { label: 'Tomorrow', value: addDaysISO(today, 1) },
                  { label: 'Next week', value: nextMondayISO(today) },
                ].map((opt) => {
                  const isCurrent = !isMulti && task.due_date === opt.value;
                  return (
                    <BaseMenu.Item
                      key={opt.label}
                      className="menu-item"
                      onClick={() => onSetDueDate(effectiveTargets, opt.value)}
                    >
                      <span className="menu-check" aria-hidden="true">
                        {isCurrent && <Check size={13} />}
                      </span>
                      <span>{opt.label}</span>
                    </BaseMenu.Item>
                  );
                })}
                {(isMulti || Boolean(task.due_date)) && (
                  <>
                    <BaseMenu.Separator className="menu-separator" />
                    <BaseMenu.Item
                      className="menu-item"
                      onClick={() => onSetDueDate(effectiveTargets, '')}
                    >
                      <span className="menu-check" aria-hidden="true" />
                      <span>Clear due date</span>
                    </BaseMenu.Item>
                  </>
                )}
              </BaseMenu.Popup>
            </BaseMenu.Positioner>
          </BaseMenu.Portal>
        </BaseMenu.SubmenuRoot>
      )}

      {isActive && (
        <BaseMenu.SubmenuRoot>
          <BaseMenu.SubmenuTrigger className="menu-item tasks-submenu-trigger" disabled={overBulkLimit}>
            <span>Priority</span>
            <ChevronRight size={14} aria-hidden="true" />
          </BaseMenu.SubmenuTrigger>
          <BaseMenu.Portal container={portalTarget}>
            <BaseMenu.Positioner side="right" align="start" sideOffset={4} className="menu-positioner">
              <BaseMenu.Popup className="menu-popup" aria-label="Set priority">
                {TASK_PRIORITY_OPTIONS.map((opt) => {
                  const isCurrent = !isMulti && task.priority === opt.value;
                  return (
                    <BaseMenu.Item
                      key={opt.value}
                      className="menu-item"
                      onClick={() => onSetPriority(effectiveTargets, opt.value)}
                    >
                      <span className="menu-check" aria-hidden="true">
                        {isCurrent && <Check size={13} />}
                      </span>
                      <span>{opt.label}</span>
                    </BaseMenu.Item>
                  );
                })}
              </BaseMenu.Popup>
            </BaseMenu.Positioner>
          </BaseMenu.Portal>
        </BaseMenu.SubmenuRoot>
      )}

      {hasAddTag && (
        <BaseMenu.Item className="menu-item" disabled={overBulkLimit} onClick={() => extensions!.onAddTag!(effectiveTargets)}>
          Add tag…
        </BaseMenu.Item>
      )}

      {hasMakeSubtaskOf && (
        <BaseMenu.Item className="menu-item" onClick={() => extensions!.onMakeSubtaskOf!(task)}>
          Make subtask of…
        </BaseMenu.Item>
      )}

      {!isMulti && (
        <>
          <BaseMenu.Separator className="menu-separator" />
          <BaseMenu.Item
            className="menu-item"
            onClick={() => copyTaskText(`${window.location.origin}/tasks/${task.ref}`, `Copied link to ${task.ref}`)}
          >
            Copy link
          </BaseMenu.Item>
          <BaseMenu.Item
            className="menu-item"
            onClick={() => copyTaskText(task.ref, `Copied ${task.ref}`)}
          >
            Copy {task.ref}
          </BaseMenu.Item>
        </>
      )}

      {!isMulti && menuItems && menuItems.length > 0 && (
        <>
          <BaseMenu.Separator className="menu-separator" />
          {menuItems.map((item) => (
            <BaseMenu.Item
              key={item.id}
              className="menu-item"
              data-tone={item.danger ? 'danger' : undefined}
              onClick={() => item.onSelect(task)}
            >
              {item.label}
            </BaseMenu.Item>
          ))}
        </>
      )}

      {(hasArchive || hasUnarchive || canDelete) && <BaseMenu.Separator className="menu-separator" />}

      {hasArchive && (
        <BaseMenu.Item
          className="menu-item"
          disabled={overBulkLimit}
          onClick={() => extensions!.onArchive!(effectiveTargets)}
        >
          Archive
        </BaseMenu.Item>
      )}

      {hasUnarchive && (
        <BaseMenu.Item
          className="menu-item"
          onClick={() => extensions!.onUnarchive!(task)}
        >
          Unarchive
        </BaseMenu.Item>
      )}

      {canDelete && (
        <BaseMenu.Item
          className="menu-item"
          data-tone="danger"
          disabled={overBulkLimit}
          onClick={() => {
            if (extensions?.onDelete) {
              extensions.onDelete(effectiveTargets);
            } else {
              onDelete?.(task);
            }
          }}
        >
          Delete
        </BaseMenu.Item>
      )}
    </>
  );
}

export interface TasksContextMenuProps {
  tasks: readonly Task[];
  columns: readonly TaskColumn[];
  today: string;
  selectedTasks: readonly Task[];
  selection: ContextMenuSelection;
  disabled?: boolean;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onMoveToColumn: (targets: readonly Task[], column: TaskColumn) => void;
  onSetPriority: (targets: readonly Task[], priority: Task['priority']) => void;
  onSetDueDate: (targets: readonly Task[], dueDate: string) => void;
  onMakeTask: (task: Task) => void;
  onDelete: (task: Task) => void;
  menuItems?: readonly TaskMenuItemSlot[];
  extensions?: TaskActionExtensions;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

/**
 * Selection-aware right-click context menu for Tasks Board Cards, Subtasks,
 * and List/Today rows, built on Outpost's shared `<ContextMenu>` wrapper.
 */
export function TasksContextMenu({
  tasks,
  columns,
  today,
  selectedTasks,
  selection,
  disabled = false,
  onOpen,
  onToggleDone,
  onMoveToColumn,
  onSetPriority,
  onSetDueDate,
  onMakeTask,
  onDelete,
  menuItems,
  extensions,
  onOpenChange,
  children,
}: TasksContextMenuProps) {
  const findTaskByID = (id: string): Task | undefined => {
    for (const t of tasks) {
      if (t.id === id) return t;
      for (const sub of t.subtasks ?? []) {
        if (sub.id === id) return sub;
      }
    }
    return undefined;
  };

  // Subtasks are not in top-level selection items, so right-clicking an inline
  // Subtask keeps its parent Card selected instead of stranding selection on an
  // untracked ID.
  const menuSelection: ContextMenuSelection = {
    selectedIds: selection.selectedIds,
    setSingle: (id) => {
      const target = findTaskByID(id);
      selection.setSingle(target?.parent_id ?? id);
    },
  };

  return (
    <ContextMenu<Task>
      disabled={disabled}
      selection={menuSelection}
      markTarget
      popupClassName="tasks-context-menu"
      label={(state) =>
        state
          ? state.count > 1
            ? `Actions for ${state.count} selected tasks`
            : `Actions for ${state.target.ref}`
          : 'Task actions'
      }
      resolveTarget={(event) => {
        const node = event.target;
        const el = node instanceof HTMLElement ? node : node instanceof Node ? node.parentElement : null;
        if (!el) return null;
        // Prefer an inline Subtask row if right-clicked directly so "Make task" works from the Board.
        const subEl = el.closest<HTMLElement>('[data-subtask-id]');
        if (subEl?.dataset.subtaskId) {
          const subTask = findTaskByID(subEl.dataset.subtaskId);
          if (subTask) return { id: subTask.id, element: subEl, target: subTask };
        }
        const taskEl = el.closest<HTMLElement>('[data-task-id]');
        if (!taskEl?.dataset.taskId) return null;
        const task = findTaskByID(taskEl.dataset.taskId);
        if (!task) return null;
        return { id: task.id, element: taskEl, target: task };
      }}
      onOpenChange={(open) => onOpenChange?.(open)}
      renderMenu={(state) => {
        const targets =
          state.count > 1 && selection.selectedIds.has(state.id)
            ? selectedTasks
            : [state.target];
        return (
          <TaskActionMenuContent
            task={state.target}
            targets={targets}
            columns={columns}
            today={today}
            onOpen={onOpen}
            onToggleDone={onToggleDone}
            onMoveToColumn={onMoveToColumn}
            onSetPriority={onSetPriority}
            onSetDueDate={onSetDueDate}
            onMakeTask={onMakeTask}
            onDelete={onDelete}
            menuItems={menuItems}
            extensions={extensions}
          />
        );
      }}
    >
      {children}
    </ContextMenu>
  );
}
