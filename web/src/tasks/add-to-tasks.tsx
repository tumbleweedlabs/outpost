import { Menu as BaseMenu } from '@base-ui/react/menu';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ListPlus, ListTodo, Plus, Search, X } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { IconButton } from '../components/ui/icon-button';
import { showToast } from '../components/ui/toast';
import { useRecentItems, type RecentItem } from '../shell/recent-items';
import {
  formatDueDate,
  formatTaskTime,
  getTaskRequest,
  isTaskEffectivelyDone,
  patchTaskRequest,
  searchTasksRequest,
  toTaskLinkInputs,
  useLinkedTasks,
  useLocalToday,
  useTasksCalendarPrefs,
  useTasksList,
  type Task,
  type TaskLinkInput,
  type TaskLinkKind,
  type TaskSearchHit,
} from './api';
import { TaskLinkIcon } from './link-picker';
import type { TaskQuickAddPrefill } from './quick-add';
import { requestTaskFloatQuickAdd } from './task-float';
import './add-to-tasks.css';

export type CrossPillarLinkKind = Exclude<TaskLinkKind, 'task'>;

export interface AddToTasksTarget {
  kind: CrossPillarLinkKind;
  id: string;
  title: string;
  /**
   * True when triggered from a Calendar Birthday entry (ADR-0030): links to the
   * Contact and prefills the birthday title rather than "Waiting on @Name".
   */
  isBirthday?: boolean;
}

/**
 * Extension slot for #602 (event/birthday-following tasks): allows Calendar
 * events and birthdays to supply dueDate, a "Shows" lead-time chip, and follow
 * payload fields without rewriting AddToTasksMenu.
 */
export type AddToTasksQuickAddExtra = Pick<
  TaskQuickAddPrefill,
  'dueDate' | 'dueTime' | 'extraChips' | 'createExtras'
>;

export interface AddToTasksControllerOptions {
  /** Extension slot for #602's "Shows" lead-time chip & follow payload on Calendar events/birthdays. */
  extraQuickAdd?: AddToTasksQuickAddExtra | (() => AddToTasksQuickAddExtra | undefined);
  /** Runs before focusing the floating Task List (e.g. closing an open lightbox or popover). */
  onBeforeNewTask?: () => void;
  /** Runs after a link is appended to an existing task. */
  onLinked?: (task: Task) => void;
}

export interface AddToTasksMenuProps extends AddToTasksControllerOptions {
  userID: string;
  target: AddToTasksTarget;
  /**
   * Visual trigger style matched to each Pillar's chrome:
   * - `icon`: IconButton (Mail toolbar, Calendar popover actions, Notes toolbar)
   * - `button`: secondary-button with icon + label (Drive Lightbox, Calendar birthday popover)
   * - `compact`: compact subtle pill button beside section headings
   * - `contact-action`: matches ContactCard's `.contact-quick-action` buttons
   */
  variant?: 'icon' | 'button' | 'compact' | 'contact-action';
  label?: string;
  side?: 'right' | 'bottom' | 'top';
  align?: 'start' | 'center' | 'end';
  disabled?: boolean;
  className?: string;
  testID?: string;
  /** Optional portal container when mounted inside a modal `<dialog>` (e.g. Drive Lightbox). */
  portalContainer?: HTMLElement | null;
}

export interface TaskPickerCandidate {
  id: string;
  ref: string;
  title: string;
  parentTitle?: string;
  columnName?: string;
  dueDate?: string;
  dueTime?: string;
  done: boolean;
  alreadyLinked: boolean;
}

export interface TaskPickerEmptyState {
  today: TaskPickerCandidate[];
  recent: TaskPickerCandidate[];
  fallback: TaskPickerCandidate[];
}

export function buildAddToTasksPrefill(
  target: AddToTasksTarget,
  extra?: AddToTasksQuickAddExtra,
): TaskQuickAddPrefill {
  const cleanTitle = target.title.trim() || defaultTargetTitle(target.kind);
  const base: TaskQuickAddPrefill =
    target.kind === 'contact' && !target.isBirthday
      ? {
          title: `Waiting on @${cleanTitle}`,
          waitingOn: [{ kind: 'contact', targetID: target.id, label: cleanTitle }],
        }
      : {
          title: cleanTitle,
          links: [{ kind: target.kind, targetID: target.id, title: cleanTitle }],
        };

  if (!extra) return base;
  return {
    ...base,
    ...(extra.dueDate ? { dueDate: extra.dueDate } : {}),
    ...(extra.dueTime ? { dueTime: extra.dueTime } : {}),
    ...(extra.extraChips?.length ? { extraChips: extra.extraChips } : {}),
    ...(extra.createExtras ? { createExtras: extra.createExtras } : {}),
  };
}

function defaultTargetTitle(kind: CrossPillarLinkKind): string {
  switch (kind) {
    case 'email':
      return '(No subject)';
    case 'event':
      return 'Untitled event';
    case 'note':
      return 'Untitled note';
    case 'file':
      return 'Untitled file';
    case 'contact':
      return 'Unnamed contact';
  }
}

export function appendTaskLink(
  existing: readonly Pick<TaskLinkInput, 'kind' | 'target_id'>[],
  addition: TaskLinkInput,
): { links: TaskLinkInput[]; alreadyPresent: boolean } {
  const normalized = toTaskLinkInputs(existing);
  const targetID = addition.target_id.trim();
  const alreadyPresent = normalized.some(
    (entry) => entry.kind === addition.kind && entry.target_id === targetID,
  );
  if (alreadyPresent || !targetID) {
    return { links: normalized, alreadyPresent };
  }
  return {
    links: toTaskLinkInputs([...normalized, { kind: addition.kind, target_id: targetID }]),
    alreadyPresent: false,
  };
}

export function removeTaskLink(
  existing: readonly Pick<TaskLinkInput, 'kind' | 'target_id'>[],
  target: TaskLinkInput,
): TaskLinkInput[] {
  const targetID = target.target_id.trim();
  return toTaskLinkInputs(
    existing.filter((entry) => !(entry.kind === target.kind && entry.target_id === targetID)),
  );
}

function taskToCandidate(
  task: Task,
  today: string,
  linkedTaskIDs: ReadonlySet<string>,
  columnNameByID?: ReadonlyMap<string, string>,
): TaskPickerCandidate {
  return {
    id: task.id,
    ref: task.ref,
    title: task.title,
    parentTitle: task.parent_title,
    columnName: columnNameByID?.get(task.column_id),
    dueDate: task.due_date,
    dueTime: task.due_time,
    done: isTaskEffectivelyDone(task, today),
    alreadyLinked: linkedTaskIDs.has(task.id),
  };
}

function hitToCandidate(
  hit: TaskSearchHit,
  linkedTaskIDs: ReadonlySet<string>,
): TaskPickerCandidate {
  return {
    id: hit.id,
    ref: hit.ref,
    title: hit.title,
    parentTitle: hit.parent_title,
    columnName: hit.column_name,
    dueDate: hit.due_date,
    dueTime: hit.due_time,
    done: hit.is_done,
    alreadyLinked: linkedTaskIDs.has(hit.id),
  };
}

function isActiveNonArchived(task: Pick<Task, 'archived_at' | 'deleted_at'>): boolean {
  return !task.archived_at && !task.deleted_at;
}

export function buildTaskPickerEmptyState(params: {
  todayTasks: readonly Task[];
  boardTasks: readonly Task[];
  recentItems: readonly RecentItem[];
  linkedTaskIDs: ReadonlySet<string>;
  today?: string;
  columnNameByID?: ReadonlyMap<string, string>;
}): TaskPickerEmptyState {
  const todayStr = params.today ?? '';
  const activeBoardByID = new Map<string, Task>();
  for (const task of params.boardTasks) {
    if (!isActiveNonArchived(task)) continue;
    activeBoardByID.set(task.id, task);
    for (const sub of task.subtasks ?? []) {
      if (isActiveNonArchived(sub)) {
        activeBoardByID.set(sub.id, sub);
      }
    }
  }

  const seen = new Set<string>();
  const todayList: TaskPickerCandidate[] = [];
  for (const task of params.todayTasks) {
    if (!isActiveNonArchived(task) || seen.has(task.id)) continue;
    seen.add(task.id);
    todayList.push(taskToCandidate(task, todayStr, params.linkedTaskIDs, params.columnNameByID));
  }

  const recentList: TaskPickerCandidate[] = [];
  for (const item of params.recentItems) {
    if (item.kind !== 'task' || seen.has(item.id)) continue;
    const live = activeBoardByID.get(item.id);
    if (!live) continue;
    seen.add(live.id);
    recentList.push(taskToCandidate(live, todayStr, params.linkedTaskIDs, params.columnNameByID));
    if (recentList.length >= 8) break;
  }

  const fallback: TaskPickerCandidate[] = [];
  if (todayList.length === 0 && recentList.length === 0) {
    for (const task of params.boardTasks) {
      if (!isActiveNonArchived(task) || seen.has(task.id)) continue;
      seen.add(task.id);
      fallback.push(taskToCandidate(task, todayStr, params.linkedTaskIDs, params.columnNameByID));
      if (fallback.length >= 8) break;
    }
  }

  return { today: todayList, recent: recentList, fallback };
}

export interface AddToExistingTaskDialogProps {
  userID: string;
  target: AddToTasksTarget;
  open: boolean;
  onClose: () => void;
  onLinked?: (task: Task) => void;
}

export function AddToExistingTaskDialog({
  userID,
  target,
  open,
  onClose,
  onLinked,
}: AddToExistingTaskDialogProps) {
  const queryClient = useQueryClient();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pressedOutsideRef = useRef(false);
  const headingID = useId();
  const listboxID = useId();

  const { timezone, timeFormat } = useTasksCalendarPrefs(userID);
  const today = useLocalToday(userID, timezone);
  const recentItems = useRecentItems(userID);

  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [linkingID, setLinkingID] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setDebouncedQuery('');
      setActiveIndex(0);
      setLinkingID(null);
    }
  }, [open]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 120);
    return () => window.clearTimeout(timer);
  }, [query]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const linkedQuery = useLinkedTasks(userID, target.kind, target.id, { enabled: open });
  const todayQuery = useTasksList(userID, 'today', { enabled: open });
  const boardQuery = useTasksList(userID, 'board', { enabled: open });

  const searchQuery = useQuery({
    queryKey: ['tasks', userID, 'add-to-task-search', debouncedQuery, timezone],
    enabled: open && debouncedQuery.length > 0,
    staleTime: 5_000,
    queryFn: ({ signal }) => searchTasksRequest({ q: debouncedQuery, timezone, limit: 20 }, signal),
  });

  const linkedTaskIDs = useMemo(() => {
    const set = new Set<string>();
    for (const task of linkedQuery.data ?? []) {
      const hasDirectLink = (task.links ?? []).some(
        (l) => l.kind === target.kind && l.target_id === target.id,
      );
      if (hasDirectLink || target.kind !== 'contact') {
        set.add(task.id);
      }
    }
    return set;
  }, [linkedQuery.data, target.id, target.kind]);

  const emptyState = useMemo(
    () =>
      buildTaskPickerEmptyState({
        todayTasks: todayQuery.data ?? [],
        boardTasks: boardQuery.data ?? [],
        recentItems,
        linkedTaskIDs,
        today,
      }),
    [boardQuery.data, linkedTaskIDs, recentItems, today, todayQuery.data],
  );

  const searchCandidates = useMemo<TaskPickerCandidate[]>(() => {
    if (!debouncedQuery) return [];
    const hits = searchQuery.data?.items ?? [];
    return hits
      .filter((hit) => !hit.archived_at && !hit.deleted_at)
      .map((hit) => hitToCandidate(hit, linkedTaskIDs));
  }, [debouncedQuery, linkedTaskIDs, searchQuery.data?.items]);

  const sections = useMemo(() => {
    if (debouncedQuery) {
      return searchCandidates.length > 0
        ? [{ id: 'results', label: 'Matching tasks', items: searchCandidates }]
        : [];
    }
    const groups: { id: string; label: string; items: TaskPickerCandidate[] }[] = [];
    if (emptyState.today.length > 0) {
      groups.push({ id: 'today', label: 'Today', items: emptyState.today });
    }
    if (emptyState.recent.length > 0) {
      groups.push({ id: 'recent', label: 'Recently opened', items: emptyState.recent });
    }
    if (emptyState.fallback.length > 0) {
      groups.push({ id: 'active', label: 'Active tasks', items: emptyState.fallback });
    }
    return groups;
  }, [debouncedQuery, emptyState, searchCandidates]);

  const flatOptions = useMemo(
    () => sections.flatMap((section) => section.items),
    [sections],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [debouncedQuery, flatOptions.length]);

  const handleSelect = useCallback(
    async (candidate: TaskPickerCandidate) => {
      if (linkingID || candidate.alreadyLinked) return;
      setLinkingID(candidate.id);
      try {
        const fresh = await getTaskRequest(candidate.id, timezone);
        const { links: nextLinks, alreadyPresent } = appendTaskLink(fresh.links ?? [], {
          kind: target.kind,
          target_id: target.id,
        });
        if (alreadyPresent) {
          onClose();
          showToast({
            id: 'tasks-add-link',
            message: `Already linked to ${fresh.ref}`,
            detail: fresh.title,
          });
          return;
        }
        const updated = await patchTaskRequest(fresh.id, fresh.etag, { links: nextLinks }, timezone);
        void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
        onLinked?.(updated);
        onClose();
        const addedLink =
          (updated.links ?? []).find((l) => l.kind === target.kind && l.target_id === target.id) ??
          { kind: target.kind, target_id: target.id };
        showToast({
          id: 'tasks-add-link',
          message: `Linked to ${updated.ref}`,
          detail: updated.title,
          action: {
            label: 'Undo',
            run: () => {
              void (async () => {
                try {
                  const latest = await getTaskRequest(updated.id, timezone);
                  const revertedLinks = removeTaskLink(latest.links ?? [], {
                    kind: addedLink.kind,
                    target_id: addedLink.target_id,
                  });
                  await patchTaskRequest(latest.id, latest.etag, { links: revertedLinks }, timezone);
                  void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
                } catch (err) {
                  showToast({
                    message: 'Could not undo link',
                    detail: err instanceof Error ? err.message : undefined,
                    tone: 'error',
                  });
                }
              })();
            },
          },
        });
      } catch (err) {
        showToast({
          message: 'Could not link to task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      } finally {
        setLinkingID(null);
      }
    },
    [linkingID, onClose, onLinked, queryClient, target.id, target.kind, timezone, userID],
  );

  const activeCandidate = flatOptions[Math.min(activeIndex, Math.max(0, flatOptions.length - 1))];
  const isLoading = debouncedQuery ? searchQuery.isPending : todayQuery.isPending && boardQuery.isPending;

  const isOutside = (event: React.PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
    const r = dialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };

  let optionCursor = 0;

  return (
    <dialog
      ref={dialogRef}
      className="add-to-task-dialog"
      data-testid="add-to-task-dialog"
      aria-labelledby={headingID}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        pressedOutsideRef.current = event.target === event.currentTarget && isOutside(event, event.currentTarget);
      }}
      onPointerUp={(event) => {
        if (pressedOutsideRef.current && event.target === event.currentTarget && isOutside(event, event.currentTarget)) {
          onClose();
        }
        pressedOutsideRef.current = false;
      }}
    >
      {open && (
        <>
          <header className="add-to-task-dialog-head">
            <div className="add-to-task-dialog-title-wrap">
              <h2 id={headingID}>Add to a task</h2>
              <div className="add-to-task-dialog-target">
                <TaskLinkIcon kind={target.kind} size={12} />
                <span title={target.title}>{target.title || defaultTargetTitle(target.kind)}</span>
              </div>
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label="Close"
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </header>

          <div className="add-to-task-dialog-body">
            <div className="add-to-task-search-wrap">
              <Search size={14} aria-hidden="true" />
              <input
                ref={inputRef}
                type="search"
                className="add-to-task-search-input"
                data-testid="add-to-task-search-input"
                placeholder="Search tasks by title or T- number…"
                aria-label="Search tasks"
                role="combobox"
                aria-expanded={flatOptions.length > 0}
                aria-controls={listboxID}
                aria-activedescendant={activeCandidate ? `${listboxID}-${activeCandidate.id}` : undefined}
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown' && flatOptions.length > 0) {
                    event.preventDefault();
                    setActiveIndex((idx) => (idx + 1) % flatOptions.length);
                  } else if (event.key === 'ArrowUp' && flatOptions.length > 0) {
                    event.preventDefault();
                    setActiveIndex((idx) => (idx - 1 + flatOptions.length) % flatOptions.length);
                  } else if (event.key === 'Enter' && activeCandidate) {
                    event.preventDefault();
                    void handleSelect(activeCandidate);
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    onClose();
                  }
                }}
              />
            </div>

            <div
              id={listboxID}
              role="listbox"
              aria-label="Tasks"
              className="add-to-task-results"
              data-testid="add-to-task-results"
            >
              {isLoading ? (
                <p className="add-to-task-empty" role="status">
                  Loading tasks…
                </p>
              ) : sections.length === 0 ? (
                <p className="add-to-task-empty" role="status">
                  {debouncedQuery
                    ? 'No matching active tasks.'
                    : 'No active tasks yet.'}
                </p>
              ) : (
                sections.map((section) => (
                  <div key={section.id} data-testid={`add-to-task-group-${section.id}`}>
                    <div className="add-to-task-group-title">{section.label}</div>
                    <ul className="add-to-task-list">
                      {section.items.map((candidate) => {
                        const idx = optionCursor++;
                        const isActive = idx === Math.min(activeIndex, flatOptions.length - 1);
                        const isBusy = linkingID === candidate.id;
                        const subParts = [
                          candidate.parentTitle ? `Subtask of ${candidate.parentTitle}` : undefined,
                          candidate.columnName,
                          candidate.dueDate
                            ? `${formatDueDate(candidate.dueDate, today)}${candidate.dueTime ? ` ${formatTaskTime(candidate.dueTime, timeFormat)}` : ''}`
                            : undefined,
                        ].filter(Boolean);

                        return (
                          <li key={candidate.id}>
                            <button
                              type="button"
                              id={`${listboxID}-${candidate.id}`}
                              role="option"
                              aria-selected={isActive}
                              aria-disabled={candidate.alreadyLinked || Boolean(linkingID) || undefined}
                              className="add-to-task-option"
                              data-active={isActive ? 'true' : undefined}
                              data-done={candidate.done ? 'true' : undefined}
                              data-testid={`add-to-task-option-${candidate.ref}`}
                              onMouseEnter={() => setActiveIndex(idx)}
                              onClick={() => void handleSelect(candidate)}
                            >
                              <span className="add-to-task-option-ref">{candidate.ref}</span>
                              <span className="add-to-task-option-main">
                                <span className="add-to-task-option-title">{candidate.title}</span>
                                {subParts.length > 0 && (
                                  <span className="add-to-task-option-sub">{subParts.join(' · ')}</span>
                                )}
                              </span>
                              {candidate.alreadyLinked ? (
                                <span className="add-to-task-option-badge">Linked</span>
                              ) : isBusy ? (
                                <span className="add-to-task-option-badge">Linking…</span>
                              ) : null}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))
              )}
            </div>
          </div>
        </>
      )}
    </dialog>
  );
}

interface AddToTaskPickerStoreState {
  target: AddToTasksTarget | null;
  onLinked?: (task: Task) => void;
  open: (target: AddToTasksTarget, onLinked?: (task: Task) => void) => void;
  close: () => void;
}

const useAddToTaskPickerStore = create<AddToTaskPickerStoreState>((set) => ({
  target: null,
  onLinked: undefined,
  open: (target, onLinked) => set({ target, onLinked }),
  close: () => set({ target: null, onLinked: undefined }),
}));

export function openAddToExistingTaskPicker(
  target: AddToTasksTarget,
  onLinked?: (task: Task) => void,
): void {
  useAddToTaskPickerStore.getState().open(target, onLinked);
}

export function closeAddToExistingTaskPicker(): void {
  useAddToTaskPickerStore.getState().close();
}

/**
 * Shell-level host for the "Add to a task…" modal picker so it stays mounted in
 * the top layer even when triggered from inside a Popover or context menu that
 * dismisses on outside clicks.
 */
export function AddToTaskPickerHost({ userID }: { userID: string }) {
  const target = useAddToTaskPickerStore((s) => s.target);
  const onLinked = useAddToTaskPickerStore((s) => s.onLinked);
  const close = useAddToTaskPickerStore((s) => s.close);

  if (!target) return null;
  return (
    <AddToExistingTaskDialog
      userID={userID}
      target={target}
      open
      onClose={close}
      onLinked={onLinked}
    />
  );
}

/**
 * Imperative controller for Pillars that trigger "Add to Tasks" from an existing
 * context/overflow menu (such as Drive's row menu or Mail's phone More menu).
 */
export function useAddToTasksController(
  _userID: string,
  target: AddToTasksTarget | null,
  options: AddToTasksControllerOptions = {},
) {
  const { extraQuickAdd, onBeforeNewTask, onLinked } = options;

  const startNewTask = useCallback(
    (overrideTarget?: AddToTasksTarget) => {
      const effective = overrideTarget ?? target;
      if (!effective) return;
      onBeforeNewTask?.();
      const extra = typeof extraQuickAdd === 'function' ? extraQuickAdd() : extraQuickAdd;
      requestTaskFloatQuickAdd(buildAddToTasksPrefill(effective, extra));
    },
    [extraQuickAdd, onBeforeNewTask, target],
  );

  const openExistingPicker = useCallback(
    (overrideTarget?: AddToTasksTarget) => {
      const effective = overrideTarget ?? target;
      if (!effective) return;
      openAddToExistingTaskPicker(effective, onLinked);
    },
    [onLinked, target],
  );

  return {
    startNewTask,
    openExistingPicker,
    pickerDialog: null,
  };
}

export function AddToTasksMenu({
  userID,
  target,
  variant = 'icon',
  label = 'Add to Tasks',
  side = 'bottom',
  align = 'end',
  disabled = false,
  className,
  testID = 'add-to-tasks-trigger',
  portalContainer,
  extraQuickAdd,
  onBeforeNewTask,
  onLinked,
}: AddToTasksMenuProps) {
  const { startNewTask, openExistingPicker, pickerDialog } = useAddToTasksController(userID, target, {
    extraQuickAdd,
    onBeforeNewTask,
    onLinked,
  });

  const triggerElement =
    variant === 'icon' ? (
      <IconButton
        icon={ListTodo}
        label={label}
        disabled={disabled}
        className={className}
        data-testid={testID}
      />
    ) : variant === 'compact' ? (
      <button
        type="button"
        disabled={disabled}
        className={className ? `add-to-tasks-trigger-compact ${className}` : 'add-to-tasks-trigger-compact'}
        data-testid={testID}
      >
        <ListTodo size={13} strokeWidth={1.75} aria-hidden="true" />
        <span>{label}</span>
      </button>
    ) : variant === 'contact-action' ? (
      <button
        type="button"
        disabled={disabled}
        className={className ? `contact-quick-action ${className}` : 'contact-quick-action'}
        data-testid={testID}
      >
        <ListTodo size={16} strokeWidth={1.5} aria-hidden="true" />
        <span>{label}</span>
      </button>
    ) : (
      <button
        type="button"
        disabled={disabled}
        className={className ? `secondary-button add-to-tasks-trigger-button ${className}` : 'secondary-button add-to-tasks-trigger-button'}
        data-testid={testID}
      >
        <ListTodo size={15} strokeWidth={1.6} aria-hidden="true" />
        <span>{label}</span>
      </button>
    );

  return (
    <>
      <BaseMenu.Root>
        <BaseMenu.Trigger render={triggerElement} />
        <BaseMenu.Portal container={portalContainer ?? undefined}>
          <BaseMenu.Positioner side={side} sideOffset={8} align={align} className="menu-positioner">
            <BaseMenu.Popup className="menu-popup" aria-label={label} data-testid="add-to-tasks-menu">
              <BaseMenu.Item
                className="menu-item"
                data-testid="add-to-tasks-new"
                onClick={() => startNewTask()}
              >
                <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
                New task
              </BaseMenu.Item>
              <BaseMenu.Item
                className="menu-item"
                data-testid="add-to-tasks-existing"
                onClick={() => openExistingPicker()}
              >
                <ListPlus size={15} strokeWidth={1.75} aria-hidden="true" />
                Add to a task…
              </BaseMenu.Item>
            </BaseMenu.Popup>
          </BaseMenu.Positioner>
        </BaseMenu.Portal>
      </BaseMenu.Root>
      {pickerDialog}
    </>
  );
}
