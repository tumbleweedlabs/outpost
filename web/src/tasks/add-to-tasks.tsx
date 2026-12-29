import { ListPlus, ListTodo, Plus } from 'lucide-react';
import { useCallback, useRef } from 'react';
import { create } from 'zustand';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { requestWorkbenchQuickAdd, useWorkbenchStore } from '../workbench/workbench-store';
import type { Task, TaskLinkKind } from './api/types';
import type { TaskQuickAddPrefill } from './quick-add';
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

export interface TaskSurfaceNotice {
  message: string;
  detail?: string;
  undo?: () => void;
}

export interface AddToTasksControllerOptions {
  /** Extension slot for #602's "Shows" lead-time chip & follow payload on Calendar events/birthdays. */
  extraQuickAdd?: AddToTasksQuickAddExtra | (() => AddToTasksQuickAddExtra | undefined);
  /** Runs before focusing Workbench quick-add (e.g. closing an open lightbox or popover). */
  onBeforeNewTask?: () => void;
  /** Runs before opening the "Add to a task…" picker (e.g. closing a phone Sheet or Popover). */
  onBeforeExistingPicker?: () => void;
  /** Runs after a link is appended to an existing task. */
  onLinked?: (task: Task) => void;
  /**
   * Optional surface-local notice handler (used inside modal `<dialog>` top-layer
   * surfaces such as DriveLightbox where `ToastHost` sits behind the backdrop).
   */
  onNotice?: (notice: TaskSurfaceNotice) => void;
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

export function defaultAddToTaskTargetTitle(kind: CrossPillarLinkKind): string {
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

export function buildAddToTasksPrefill(
  target: AddToTasksTarget,
  extra?: AddToTasksQuickAddExtra,
): TaskQuickAddPrefill {
  const cleanTitle = target.title.trim() || defaultAddToTaskTargetTitle(target.kind);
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

interface AddToTaskPickerStoreState {
  target: AddToTasksTarget | null;
  onLinked?: (task: Task) => void;
  onNotice?: (notice: TaskSurfaceNotice) => void;
  returnFocusTo?: HTMLElement | null;
  open: (
    target: AddToTasksTarget,
    options?: {
      onLinked?: (task: Task) => void;
      onNotice?: (notice: TaskSurfaceNotice) => void;
      returnFocusTo?: HTMLElement | null;
    },
  ) => void;
  close: () => void;
}

export const useAddToTaskPickerStore = create<AddToTaskPickerStoreState>((set) => ({
  target: null,
  onLinked: undefined,
  onNotice: undefined,
  returnFocusTo: null,
  open: (target, options) => {
    useWorkbenchStore.getState().setAddToTaskPickerOpen(true);
    set({
      target,
      onLinked: options?.onLinked,
      onNotice: options?.onNotice,
      returnFocusTo: options?.returnFocusTo ?? null,
    });
  },
  close: () => {
    useWorkbenchStore.getState().setAddToTaskPickerOpen(false);
    set({
      target: null,
      onLinked: undefined,
      onNotice: undefined,
      returnFocusTo: null,
    });
  },
}));

// Keep picker state cleared when WorkbenchStub dismisses it on route change
// before WorkbenchDrawer finishes lazy-loading.
useWorkbenchStore.subscribe((state, prev) => {
  if (
    !state.addToTaskPickerOpen &&
    prev.addToTaskPickerOpen &&
    useAddToTaskPickerStore.getState().target !== null
  ) {
    useAddToTaskPickerStore.getState().close();
  }
});

export function openAddToExistingTaskPicker(
  target: AddToTasksTarget,
  options?: {
    onLinked?: (task: Task) => void;
    onNotice?: (notice: TaskSurfaceNotice) => void;
    returnFocusTo?: HTMLElement | null;
  },
): void {
  useAddToTaskPickerStore.getState().open(target, options);
}

export function closeAddToExistingTaskPicker(): void {
  useAddToTaskPickerStore.getState().close();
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
  const { extraQuickAdd, onBeforeNewTask, onBeforeExistingPicker, onLinked, onNotice } = options;

  const startNewTask = useCallback(
    (overrideTarget?: AddToTasksTarget) => {
      const effective = overrideTarget ?? target;
      if (!effective) return;
      onBeforeNewTask?.();
      const extra = typeof extraQuickAdd === 'function' ? extraQuickAdd() : extraQuickAdd;
      requestWorkbenchQuickAdd(buildAddToTasksPrefill(effective, extra));
    },
    [extraQuickAdd, onBeforeNewTask, target],
  );

  const openExistingPicker = useCallback(
    (overrideTarget?: AddToTasksTarget, returnFocusTo?: HTMLElement | null) => {
      const effective = overrideTarget ?? target;
      if (!effective) return;
      onBeforeExistingPicker?.();
      openAddToExistingTaskPicker(effective, {
        onLinked,
        onNotice,
        returnFocusTo,
      });
    },
    [onBeforeExistingPicker, onLinked, onNotice, target],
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
  portalContainer: _portalContainer,
  extraQuickAdd,
  onBeforeNewTask,
  onBeforeExistingPicker,
  onLinked,
  onNotice,
}: AddToTasksMenuProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { startNewTask, openExistingPicker, pickerDialog } = useAddToTasksController(
    userID,
    target,
    {
      extraQuickAdd,
      onBeforeNewTask,
      onBeforeExistingPicker,
      onLinked,
      onNotice,
    },
  );

  const triggerElement =
    variant === 'icon' ? (
      <IconButton
        ref={triggerRef}
        icon={ListTodo}
        label={label}
        disabled={disabled}
        className={className}
        data-testid={testID}
      />
    ) : variant === 'compact' ? (
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={
          className ? `add-to-tasks-trigger-compact ${className}` : 'add-to-tasks-trigger-compact'
        }
        data-testid={testID}
      >
        <ListTodo size={13} strokeWidth={1.75} aria-hidden="true" />
        <span>{label}</span>
      </button>
    ) : variant === 'contact-action' ? (
      <button
        ref={triggerRef}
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
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={
          className
            ? `secondary-button add-to-tasks-trigger-button ${className}`
            : 'secondary-button add-to-tasks-trigger-button'
        }
        data-testid={testID}
      >
        <ListTodo size={15} strokeWidth={1.6} aria-hidden="true" />
        <span>{label}</span>
      </button>
    );

  return (
    <>
      <Menu
        side={side}
        sideOffset={8}
        align={align}
        label={label}
        popupProps={{ 'data-testid': 'add-to-tasks-menu' }}
        trigger={<MenuTrigger render={triggerElement} />}
      >
        <MenuItem
          className="menu-item"
          data-testid="add-to-tasks-new"
          onClick={() => startNewTask()}
        >
          <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
          New task
        </MenuItem>
        <MenuItem
          className="menu-item"
          data-testid="add-to-tasks-existing"
          onClick={() => openExistingPicker(undefined, triggerRef.current)}
        >
          <ListPlus size={15} strokeWidth={1.75} aria-hidden="true" />
          Add to a task…
        </MenuItem>
      </Menu>
      {pickerDialog}
    </>
  );
}
