import { useNavigate } from '@tanstack/react-router';
import { Archive, CalendarClock, Columns3, List, Plus, Sun, Trash2 } from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
  useTaskColumns,
  useTaskCounts,
  useTasksList,
  useTasksTimezone,
  useToggleTaskDone,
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
  dialogSections?: readonly TaskDialogSectionSlot[];
  menuItems?: readonly TaskMenuItemSlot[];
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

  const [selectedID, setSelectedID] = useState<string | null>(null);
  const [addingColumnID, setAddingColumnID] = useState<string | null>(null);
  const [quickAddSeed, setQuickAddSeed] = useState('');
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
            cardSlots={extensions?.cardSlots}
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
  cardSlots,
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
  cardSlots?: TaskCardSlots;
}) {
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

  return (
    <div className="tasks-board" data-testid="tasks-board">
      {columns.map((column) => {
        const cards = tasksByColumn.get(column.id) ?? [];
        return (
          <section
            key={column.id}
            className="tasks-column"
            aria-label={column.name}
            data-column-id={column.id}
            data-column-role={column.role || undefined}
            data-testid={`tasks-column-${column.role || column.name.toLowerCase().replace(/\s+/g, '-')}`}
          >
            <header className="tasks-column-header">
              <h2>{column.name}</h2>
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
    </div>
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
      <span className="tasks-row-title">{task.title}</span>
      <DueChip task={task} today={today} />
      <span className="task-number">{task.ref}</span>
    </li>
  );
}
