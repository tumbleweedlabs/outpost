import { useNavigate } from '@tanstack/react-router';
import { Archive, CalendarClock, Columns3, List, MoreHorizontal, Plus, Sun, Trash2 } from 'lucide-react';
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Dialog } from '../components/ui/dialog';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { showToast } from '../components/ui/toast';
import { registerCreateHandlers, useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import { pillars } from '../shell/pillars';
import { PillarLayout } from '../shell/pillar-frame';
import { ShellShortcuts } from '../shell/shortcut-actions';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import {
  todayDateString,
  useCreateTask,
  useCreateTaskColumn,
  useDeleteTaskColumn,
  useTaskColumns,
  useTaskCounts,
  useTasksList,
  useTasksTimezone,
  useToggleTaskDone,
  useUpdateTaskColumn,
  type Task,
  type TaskCardSlots,
  type TaskColumn,
  type TaskDialogSectionSlot,
  type TaskMenuItemSlot,
  type TasksView,
} from './api';
import { Card, DueChip, TaskCheck } from './card';
import './tasks.css';

export interface TasksSearch {
  view?: TasksView;
}

const validViews: readonly TasksView[] = ['board', 'list', 'today', 'upcoming', 'archive', 'trash'];

export function validateTasksSearch(search: Record<string, unknown>): TasksSearch {
  return {
    view: validViews.includes(search.view as TasksView) ? (search.view as TasksView) : undefined,
  };
}

export interface TasksPageExtensionSlots {
  cardSlots?: TaskCardSlots;
  toolbarSlot?: ReactNode;
  sidebarTagsSlot?: ReactNode;
  columnMenuExtra?: (column: TaskColumn) => ReactNode;
  dialogSections?: readonly TaskDialogSectionSlot[];
  menuItems?: readonly TaskMenuItemSlot[];
}

function columnSlug(column: TaskColumn): string {
  return column.role || column.name.toLowerCase().replace(/\s+/g, '-');
}

const tasksPillar = () => pillars.find((p) => p.path === '/tasks')!;

export function TasksPage({
  userID,
  search,
  extensions,
}: {
  userID: string;
  search: TasksSearch;
  extensions?: TasksPageExtensionSlots;
}) {
  const navigate = useNavigate();
  const view: TasksView = search.view ?? 'board';
  const timezone = useTasksTimezone(userID);
  const today = todayDateString(timezone);

  const { data: columns = [], isLoading: columnsLoading } = useTaskColumns(userID);
  const { data: tasks = [], isLoading: tasksLoading } = useTasksList(userID, view);
  const { data: counts } = useTaskCounts(userID);
  const createTask = useCreateTask(userID);
  const toggleDone = useToggleTaskDone(userID);
  const createColumn = useCreateTaskColumn(userID);
  const updateColumn = useUpdateTaskColumn(userID);
  const deleteColumn = useDeleteTaskColumn(userID);

  const [selectedID, setSelectedID] = useState<string | null>(null);
  const [addingColumnID, setAddingColumnID] = useState<string | null>(null);
  const [quickAddSeed, setQuickAddSeed] = useState('');
  const [deletingColumn, setDeletingColumn] = useState<{ column: TaskColumn; cardCount: number } | null>(null);
  const quickAddInputRef = useRef<HTMLInputElement>(null);

  const inboxColumn = useMemo(
    () => columns.find((c) => c.role === 'inbox') ?? columns[0],
    [columns],
  );

  const go = useCallback(
    (patch: TasksSearch) => {
      void navigate({ to: '/tasks', search: { view, ...patch }, replace: true });
    },
    [navigate, view],
  );

  const focusInboxQuickAdd = useCallback(
    (seed?: CreateActionSeed) => {
      if (view !== 'board') {
        void navigate({ to: '/tasks', search: { view: 'board' }, replace: true });
      }
      const targetID = inboxColumn?.id ?? 'inbox';
      setAddingColumnID(targetID);
      if (seed?.title) {
        setQuickAddSeed(seed.title);
      }
      requestAnimationFrame(() => {
        quickAddInputRef.current?.focus();
      });
    },
    [inboxColumn?.id, navigate, view],
  );

  // Story 7: `+ New` and global `c` inside Tasks focus quick-add at the top of Inbox.
  useEffect(() => registerCreateHandlers({ 'tasks.newTask': focusInboxQuickAdd }), [focusInboxQuickAdd]);

  // Consume cross-Pillar pending create requests (`+ New -> New task` or `create:task ...`).
  const pendingCreate = useCreateRegistry((s) => s.pendingRequest);
  const clearPendingCreate = useCreateRegistry((s) => s.clearPendingCreate);
  useEffect(() => {
    if (pendingCreate?.action !== 'tasks.newTask') return;
    if (!inboxColumn) return;
    const req = pendingCreate;
    clearPendingCreate(req.id);
    focusInboxQuickAdd(req.seed);
  }, [clearPendingCreate, focusInboxQuickAdd, inboxColumn, pendingCreate]);

  // Story 7: `n` inside Tasks focuses quick-add at the top of Inbox.
  const allShortcuts = useContext(ShellShortcuts);
  const taskShortcuts = useMemo(
    () => allShortcuts.filter((s) => s.scope === 'Tasks'),
    [allShortcuts],
  );
  useShortcuts(
    useCallback(
      (action) => {
        if (action === 'tasks.new') focusInboxQuickAdd();
      },
      [focusInboxQuickAdd],
    ),
    false,
    taskShortcuts,
    'Tasks',
  );

  const handleToggleDone = useCallback(
    (task: Task, nextDone: boolean) => {
      toggleDone.mutate(
        { task, done: nextDone },
        {
          onSuccess: (result) => {
            if (!nextDone) return;
            const cascaded = result.cascaded_subtask_ids ?? [];
            showToast({
              id: 'tasks-check-off',
              message: `Checked off ${task.ref}`,
              detail:
                cascaded.length > 0
                  ? `Also checked off ${cascaded.length} ${cascaded.length === 1 ? 'subtask' : 'subtasks'}`
                  : undefined,
              action: {
                label: 'Undo',
                run: () => {
                  toggleDone.mutate(
                    {
                      task: result,
                      done: false,
                      restoreSubtaskIDs: cascaded.length > 0 ? cascaded : undefined,
                      skipIfMatch: true,
                    },
                    {
                      onError: (err) => {
                        showToast({
                          message: 'Could not undo check-off',
                          detail: err instanceof Error ? err.message : undefined,
                          tone: 'error',
                        });
                      },
                    },
                  );
                },
              },
            });
          },
          onError: (err) => {
            showToast({
              message: nextDone ? 'Could not check off task' : 'Could not uncheck task',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [toggleDone],
  );

  const handleCreateColumn = useCallback(
    async (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return false;
      try {
        await createColumn.mutateAsync({ name: trimmed });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not add column',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [createColumn],
  );

  const handleRenameColumn = useCallback(
    async (column: TaskColumn, nextName: string) => {
      const trimmed = nextName.trim();
      if (!trimmed || trimmed === column.name) return true;
      try {
        await updateColumn.mutateAsync({ column, name: trimmed });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not rename column',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [updateColumn],
  );

  const handleReorderColumn = useCallback(
    (column: TaskColumn, direction: 'left' | 'right') => {
      const idx = columns.findIndex((c) => c.id === column.id);
      if (idx < 0) return;
      const target = direction === 'left' ? columns[idx - 1] : columns[idx + 1];
      if (!target) return;
      updateColumn.mutate(
        direction === 'left'
          ? { column, before_id: target.id }
          : { column, after_id: target.id },
        {
          onError: (err) => {
            showToast({
              message: 'Could not reorder column',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [columns, updateColumn],
  );

  const handleDeleteColumn = useCallback(
    async (column: TaskColumn, transferToColumnID: string) => {
      await deleteColumn.mutateAsync({ column, transferToColumnID });
      setDeletingColumn(null);
      if (addingColumnID === column.id) {
        setAddingColumnID(null);
      }
    },
    [addingColumnID, deleteColumn],
  );

  const handleQuickAdd = useCallback(
    async (columnID: string, title: string) => {
      const trimmed = title.trim();
      if (!trimmed) return false;
      try {
        const created = await createTask.mutateAsync({ title: trimmed, column_id: columnID });
        setSelectedID(created.id);
        return true;
      } catch (err) {
        showToast({
          message: 'Could not add task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [createTask],
  );

  const sidebar = (
    <nav className="tasks-sidebar" aria-label="Task views" data-testid="tasks-sidebar">
      <SideLink
        icon={Columns3}
        label="Board"
        active={view === 'board' || view === 'list'}
        onClick={() => go({ view: 'board' })}
      />
      <SideLink
        icon={Sun}
        label="Today"
        count={counts?.today_count}
        active={view === 'today'}
        onClick={() => go({ view: 'today' })}
      />
      <SideLink
        icon={CalendarClock}
        label="Upcoming"
        active={view === 'upcoming'}
        onClick={() => go({ view: 'upcoming' })}
      />
      <SideLink
        icon={Archive}
        label="Archive"
        active={view === 'archive'}
        onClick={() => go({ view: 'archive' })}
      />
      <SideLink
        icon={Trash2}
        label="Trash"
        active={view === 'trash'}
        onClick={() => go({ view: 'trash' })}
      />
      <h2 className="tasks-sidebar-heading">Tags</h2>
      {extensions?.sidebarTagsSlot ?? <p className="tasks-sidebar-empty">No tags yet</p>}
    </nav>
  );

  const settingsFooter = (
    <SidebarSettingsLink to="/settings/tasks" label="Tasks settings" testID="tasks-settings-link" />
  );

  const bar = (
    <div className="tasks-bar">
      {extensions?.toolbarSlot}
      {(view === 'board' || view === 'list') && (
        <div className="tasks-switch" role="radiogroup" aria-label="Layout">
          <button
            type="button"
            role="radio"
            aria-checked={view === 'board'}
            onClick={() => go({ view: 'board' })}
          >
            <Columns3 size={14} aria-hidden="true" /> Columns
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={view === 'list'}
            onClick={() => go({ view: 'list' })}
          >
            <List size={14} aria-hidden="true" /> List
          </button>
        </div>
      )}
    </div>
  );

  const effectiveAddingColumnID =
    addingColumnID === 'inbox' ? (inboxColumn?.id ?? null) : addingColumnID;

  return (
    <PillarLayout pillar={tasksPillar()} sidebar={sidebar} sidebarFooter={settingsFooter} bar={bar}>
      <div className="work-surface tasks-surface" data-testid="tasks-surface">
        {columnsLoading && columns.length === 0 ? (
          <p className="tasks-empty" role="status">Loading tasks…</p>
        ) : view === 'board' ? (
          <Board
            columns={columns}
            tasks={tasks}
            today={today}
            selectedID={selectedID}
            addingColumnID={effectiveAddingColumnID}
            quickAddSeed={quickAddSeed}
            quickAddInputRef={quickAddInputRef}
            pendingToggle={toggleDone.isPending}
            onSelect={setSelectedID}
            onToggleAdd={(colID) => {
              setQuickAddSeed('');
              setAddingColumnID((cur) => (cur === colID ? null : colID));
            }}
            onCloseAdd={() => {
              setQuickAddSeed('');
              setAddingColumnID(null);
            }}
            onSubmitAdd={handleQuickAdd}
            onToggleDone={handleToggleDone}
            onCreateColumn={handleCreateColumn}
            onRenameColumn={handleRenameColumn}
            onReorderColumn={handleReorderColumn}
            onRequestDeleteColumn={(column, cardCount) => setDeletingColumn({ column, cardCount })}
            cardSlots={extensions?.cardSlots}
            columnMenuExtra={extensions?.columnMenuExtra}
          />
        ) : view === 'list' ? (
          <ListView
            columns={columns}
            tasks={tasks}
            today={today}
            selectedID={selectedID}
            pendingToggle={toggleDone.isPending}
            onSelect={setSelectedID}
            onToggleDone={handleToggleDone}
          />
        ) : view === 'today' ? (
          <TodayView
            tasks={tasks}
            today={today}
            loading={tasksLoading}
            selectedID={selectedID}
            pendingToggle={toggleDone.isPending}
            onSelect={setSelectedID}
            onToggleDone={handleToggleDone}
          />
        ) : (
          <p className="tasks-empty">
            {view === 'upcoming'
              ? 'No upcoming tasks scheduled yet.'
              : view === 'archive'
                ? 'No archived tasks yet.'
                : 'Trash is empty.'}
          </p>
        )}
      </div>
      {deletingColumn && (
        <DeleteColumnDialog
          column={deletingColumn.column}
          cardCount={deletingColumn.cardCount}
          columns={columns}
          defaultTargetID={inboxColumn?.id ?? ''}
          pending={deleteColumn.isPending}
          onConfirm={(targetID) => handleDeleteColumn(deletingColumn.column, targetID)}
          close={() => setDeletingColumn(null)}
        />
      )}
    </PillarLayout>
  );
}

function SideLink({
  icon: Icon,
  label,
  count,
  active,
  onClick,
}: {
  icon: typeof Sun;
  label: string;
  count?: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="tasks-side-link"
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
    >
      <Icon size={15} aria-hidden="true" />
      <span>{label}</span>
      {count !== undefined && count > 0 && <span className="tasks-side-count">{count}</span>}
    </button>
  );
}

function Board({
  columns,
  tasks,
  today,
  selectedID,
  addingColumnID,
  quickAddSeed,
  quickAddInputRef,
  pendingToggle,
  onSelect,
  onToggleAdd,
  onCloseAdd,
  onSubmitAdd,
  onToggleDone,
  onCreateColumn,
  onRenameColumn,
  onReorderColumn,
  onRequestDeleteColumn,
  cardSlots,
  columnMenuExtra,
}: {
  columns: readonly TaskColumn[];
  tasks: readonly Task[];
  today: string;
  selectedID: string | null;
  addingColumnID: string | null;
  quickAddSeed: string;
  quickAddInputRef: React.RefObject<HTMLInputElement | null>;
  pendingToggle: boolean;
  onSelect: (id: string) => void;
  onToggleAdd: (columnID: string) => void;
  onCloseAdd: () => void;
  onSubmitAdd: (columnID: string, title: string) => Promise<boolean>;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onCreateColumn: (name: string) => Promise<boolean>;
  onRenameColumn: (column: TaskColumn, name: string) => Promise<boolean>;
  onReorderColumn: (column: TaskColumn, direction: 'left' | 'right') => void;
  onRequestDeleteColumn: (column: TaskColumn, cardCount: number) => void;
  cardSlots?: TaskCardSlots;
  columnMenuExtra?: (column: TaskColumn) => ReactNode;
}) {
  const [renamingColumnID, setRenamingColumnID] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const renameSettledRef = useRef(false);
  const renamingColumnRef = useRef<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const [addingColumn, setAddingColumn] = useState(false);
  const [newColumnName, setNewColumnName] = useState('');
  const [creatingColumn, setCreatingColumn] = useState(false);

  const tasksByColumn = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const col of columns) map.set(col.id, []);
    for (const task of tasks) {
      if (task.parent_id) continue;
      const bucket = map.get(task.column_id);
      if (bucket) bucket.push(task);
    }
    return map;
  }, [columns, tasks]);

  const firstID = useMemo(() => {
    for (const col of columns) {
      const first = tasksByColumn.get(col.id)?.[0];
      if (first) return first.id;
    }
    return null;
  }, [columns, tasksByColumn]);

  const anySelected = selectedID !== null && tasks.some((t) => t.id === selectedID);

  const startRename = (column: TaskColumn) => {
    renameSettledRef.current = false;
    renamingColumnRef.current = column.id;
    setRenamingColumnID(column.id);
    setRenameValue(column.name);
  };

  const cancelRename = () => {
    renameSettledRef.current = true;
    renamingColumnRef.current = null;
    setRenamingColumnID(null);
    setRenameValue('');
  };

  const commitRename = async (column: TaskColumn) => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    renamingColumnRef.current = null;
    const next = renameValue.trim();
    setRenamingColumnID(null);
    setRenameValue('');
    if (!next || next === column.name) return;
    await onRenameColumn(column, next);
  };

  return (
    <div className="tasks-board" data-testid="tasks-board">
      {columns.map((column, index) => {
        const cards = tasksByColumn.get(column.id) ?? [];
        const slug = columnSlug(column);
        const renaming = renamingColumnID === column.id;
        return (
          <section
            key={column.id}
            className="tasks-column"
            aria-label={column.name}
            data-column-id={column.id}
            data-column-role={column.role || undefined}
            data-testid={`tasks-column-${slug}`}
          >
            <header className="tasks-column-header">
              {renaming ? (
                <input
                  ref={renameInputRef}
                  type="text"
                  className="tasks-column-rename"
                  data-testid="tasks-column-rename-input"
                  aria-label={`Rename ${column.name}`}
                  maxLength={120}
                  autoFocus
                  value={renameValue}
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => setRenameValue(event.target.value)}
                  onBlur={() => {
                    void commitRename(column);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void commitRename(column);
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelRename();
                    }
                  }}
                />
              ) : (
                <h2
                  title="Double-click to rename"
                  onDoubleClick={() => startRename(column)}
                >
                  {column.name}
                </h2>
              )}
              <span className="tasks-column-count" data-testid="tasks-column-count">
                {cards.length}
              </span>
              <button
                type="button"
                className="tasks-column-add"
                aria-label={`Add a task to ${column.name}`}
                onClick={() => onToggleAdd(column.id)}
              >
                <Plus size={14} aria-hidden="true" />
              </button>
              <Menu
                side="bottom"
                align="end"
                sideOffset={4}
                label={`Actions for ${column.name}`}
                finalFocus={() =>
                  renamingColumnRef.current === column.id
                    ? (renameInputRef.current ?? false)
                    : true
                }
                trigger={
                  <MenuTrigger
                    className="tasks-column-menu-trigger"
                    aria-label={`Column actions for ${column.name}`}
                    data-testid={`tasks-column-menu-${slug}`}
                  >
                    <MoreHorizontal size={14} aria-hidden="true" />
                  </MenuTrigger>
                }
              >
                <MenuItem className="menu-item" onClick={() => startRename(column)}>
                  Rename
                </MenuItem>
                <MenuItem
                  className="menu-item"
                  disabled={index === 0}
                  onClick={() => onReorderColumn(column, 'left')}
                >
                  Move left
                </MenuItem>
                <MenuItem
                  className="menu-item"
                  disabled={index === columns.length - 1}
                  onClick={() => onReorderColumn(column, 'right')}
                >
                  Move right
                </MenuItem>
                {columnMenuExtra?.(column)}
                {!column.role && (
                  <>
                    <MenuSeparator className="menu-separator" />
                    <MenuItem
                      className="menu-item tasks-menu-danger"
                      onClick={() => onRequestDeleteColumn(column, cards.length)}
                    >
                      Delete column…
                    </MenuItem>
                  </>
                )}
              </Menu>
            </header>
            {addingColumnID === column.id && (
              <QuickAdd
                columnID={column.id}
                columnName={column.name}
                initialValue={quickAddSeed}
                inputRef={quickAddInputRef}
                onClose={onCloseAdd}
                onSubmit={onSubmitAdd}
              />
            )}
            <div className="tasks-column-cards">
              {cards.map((task) => (
                <Card
                  key={task.id}
                  task={task}
                  today={today}
                  selected={selectedID === task.id}
                  tabbable={anySelected ? selectedID === task.id : task.id === firstID}
                  pending={pendingToggle}
                  onSelect={onSelect}
                  onToggleDone={onToggleDone}
                  slots={cardSlots}
                />
              ))}
            </div>
          </section>
        );
      })}
      {addingColumn ? (
        <form
          className="tasks-new-column"
          data-testid="tasks-add-column-form"
          onSubmit={async (event) => {
            event.preventDefault();
            if (creatingColumn || !newColumnName.trim()) return;
            setCreatingColumn(true);
            try {
              const ok = await onCreateColumn(newColumnName);
              if (ok) {
                setNewColumnName('');
                setAddingColumn(false);
              }
            } finally {
              setCreatingColumn(false);
            }
          }}
        >
          <input
            type="text"
            autoFocus
            maxLength={120}
            disabled={creatingColumn}
            placeholder="Column name…"
            aria-label="New column name"
            data-testid="tasks-add-column-input"
            value={newColumnName}
            onChange={(event) => setNewColumnName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setNewColumnName('');
                setAddingColumn(false);
              }
            }}
          />
          <div className="tasks-new-column-actions">
            <button
              type="submit"
              className="primary-button"
              disabled={creatingColumn || !newColumnName.trim()}
            >
              Add
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={creatingColumn}
              onClick={() => {
                setNewColumnName('');
                setAddingColumn(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          className="tasks-add-column"
          data-testid="tasks-add-column"
          onClick={() => setAddingColumn(true)}
        >
          <Plus size={14} aria-hidden="true" /> Column
        </button>
      )}
    </div>
  );
}

function DeleteColumnDialog({
  column,
  cardCount,
  columns,
  defaultTargetID,
  pending,
  onConfirm,
  close,
}: {
  column: TaskColumn;
  cardCount: number;
  columns: readonly TaskColumn[];
  defaultTargetID: string;
  pending: boolean;
  onConfirm: (transferToColumnID: string) => Promise<void>;
  close: () => void;
}) {
  const destinations = useMemo(
    () => columns.filter((c) => c.id !== column.id),
    [column.id, columns],
  );
  const [transferToID, setTransferToID] = useState(
    destinations.find((c) => c.id === defaultTargetID)?.id ?? destinations[0]?.id ?? '',
  );
  const [error, setError] = useState<string>();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const selectID = useId();

  return (
    <Dialog
      title={`Delete “${column.name}”?`}
      testID="tasks-delete-column-dialog"
      close={() => {
        if (!pending) close();
      }}
      initialFocus={cancelRef}
    >
      <form
        className="tasks-delete-column-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending || !transferToID) return;
          setError(undefined);
          try {
            await onConfirm(transferToID);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not delete column.');
          }
        }}
      >
        <p className="tasks-delete-column-copy">
          {cardCount > 0
            ? `Move ${cardCount} ${cardCount === 1 ? 'card' : 'cards'} from “${column.name}” to:`
            : `Choose where any cards belonging to “${column.name}” should move:`}
        </p>
        <div className="tasks-delete-column-field">
          <label htmlFor={selectID}>Destination column</label>
          <select
            id={selectID}
            data-testid="tasks-delete-column-transfer"
            value={transferToID}
            disabled={pending}
            onChange={(event) => setTransferToID(event.target.value)}
          >
            {destinations.map((dest) => (
              <option key={dest.id} value={dest.id}>
                {dest.name}
              </option>
            ))}
          </select>
        </div>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        <div className="confirm-dialog-actions">
          <button
            ref={cancelRef}
            type="button"
            className="secondary-button"
            disabled={pending}
            onClick={close}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="primary-button"
            data-tone="danger"
            disabled={pending || !transferToID}
            aria-busy={pending || undefined}
          >
            Delete column
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function QuickAdd({
  columnID,
  columnName,
  initialValue,
  inputRef,
  onClose,
  onSubmit,
}: {
  columnID: string;
  columnName: string;
  initialValue: string;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onClose: () => void;
  onSubmit: (columnID: string, title: string) => Promise<boolean>;
}) {
  const [value, setValue] = useState(initialValue);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setValue(initialValue);
  }, [initialValue]);

  return (
    <form
      className="tasks-quick-add"
      onSubmit={async (event) => {
        event.preventDefault();
        if (submitting || !value.trim()) return;
        setSubmitting(true);
        try {
          const ok = await onSubmit(columnID, value);
          if (ok) {
            setValue('');
            requestAnimationFrame(() => inputRef.current?.focus());
          }
        } finally {
          setSubmitting(false);
        }
      }}
    >
      <input
        ref={inputRef}
        autoFocus
        value={value}
        disabled={submitting}
        placeholder={`Add a task to ${columnName}…`}
        aria-label={`New task in ${columnName}`}
        data-testid="tasks-quick-add-input"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          }
        }}
      />
    </form>
  );
}

function ListView({
  columns,
  tasks,
  today,
  selectedID,
  pendingToggle,
  onSelect,
  onToggleDone,
}: {
  columns: readonly TaskColumn[];
  tasks: readonly Task[];
  today: string;
  selectedID: string | null;
  pendingToggle: boolean;
  onSelect: (id: string) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
}) {
  const [doneOpen, setDoneOpen] = useState(false);
  const tasksByColumn = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const col of columns) map.set(col.id, []);
    for (const task of tasks) {
      if (task.parent_id) continue;
      map.get(task.column_id)?.push(task);
    }
    return map;
  }, [columns, tasks]);

  return (
    <div className="tasks-list" data-testid="tasks-list">
      {columns.map((column) => {
        const all = tasksByColumn.get(column.id) ?? [];
        const visible = column.role === 'done' && !doneOpen ? [] : all;
        return (
          <section key={column.id} aria-label={column.name}>
            <h2 className="tasks-group-heading">
              {column.role === 'done' ? (
                <button
                  type="button"
                  aria-expanded={doneOpen}
                  onClick={() => setDoneOpen((open) => !open)}
                >
                  {column.name} · {all.length}
                </button>
              ) : (
                <>
                  {column.name} · {all.length}
                </>
              )}
            </h2>
            <ul>
              {visible.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  today={today}
                  selected={selectedID === task.id}
                  pending={pendingToggle}
                  onSelect={onSelect}
                  onToggleDone={onToggleDone}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function TodayView({
  tasks,
  today,
  loading,
  selectedID,
  pendingToggle,
  onSelect,
  onToggleDone,
}: {
  tasks: readonly Task[];
  today: string;
  loading: boolean;
  selectedID: string | null;
  pendingToggle: boolean;
  onSelect: (id: string) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
}) {
  if (loading) return <p className="tasks-empty" role="status">Loading Today…</p>;
  const overdue = tasks.filter((t) => !t.completed_at && t.due_date && t.due_date < today);
  const dueToday = tasks.filter((t) => t.completed_at || t.due_date === today);
  if (overdue.length === 0 && dueToday.length === 0) {
    return <p className="tasks-empty">Nothing due today.</p>;
  }
  return (
    <div className="tasks-list" data-testid="tasks-today">
      {overdue.length > 0 && (
        <section>
          <h2 className="tasks-group-heading" data-tone="overdue">
            Overdue · {overdue.length}
          </h2>
          <ul>
            {overdue.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                today={today}
                selected={selectedID === task.id}
                pending={pendingToggle}
                onSelect={onSelect}
                onToggleDone={onToggleDone}
              />
            ))}
          </ul>
        </section>
      )}
      <section>
        <h2 className="tasks-group-heading">Today · {dueToday.length}</h2>
        <ul>
          {dueToday.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              today={today}
              selected={selectedID === task.id}
              pending={pendingToggle}
              onSelect={onSelect}
              onToggleDone={onToggleDone}
            />
          ))}
        </ul>
      </section>
    </div>
  );
}

function TaskRow({
  task,
  today,
  selected,
  pending,
  onSelect,
  onToggleDone,
}: {
  task: Task;
  today: string;
  selected: boolean;
  pending: boolean;
  onSelect: (id: string) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
}) {
  const done = Boolean(task.completed_at);
  return (
    <li
      className="tasks-row"
      data-task-id={task.id}
      data-done={done || undefined}
      data-selected={selected || undefined}
      onClick={() => onSelect(task.id)}
    >
      <TaskCheck task={task} disabled={pending} onToggle={onToggleDone} />
      <span className="tasks-row-title">
        {task.title}
        {task.parent_title && <span className="tasks-row-parent"> · {task.parent_title}</span>}
      </span>
      <DueChip task={task} today={today} />
      <span className="task-number">{task.ref}</span>
    </li>
  );
}
