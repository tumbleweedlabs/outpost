import { useEffect, useRef } from 'react';
import { hasVisibleElement } from '../lib/overlay-selectors';
import type { Task } from './api/types';

const BLOCKED_TARGET_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="combobox"]',
  '.cm-editor',
  'dialog',
  '[data-workbench]',
  '[role="menu"]',
  '.menu-popup',
].join(', ');

export interface TaskKeyEventLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
  isBlockedTarget: boolean;
  isInteractiveTarget: boolean;
}

export type TaskKeyCommand =
  | { type: 'step-vertical'; direction: 'next' | 'previous' }
  | { type: 'step-horizontal'; direction: 'left' | 'right' }
  | { type: 'step-edge'; edge: 'first' | 'last' }
  | { type: 'open' }
  | { type: 'clear-selection' };

export type TaskReorderCommand =
  | { type: 'reorder-vertical'; direction: 'up' | 'down' }
  | { type: 'move-column'; direction: 'left' | 'right' };

export type QueuedTaskMove = {
  readonly taskID: string;
  readonly command: TaskReorderCommand;
  readonly epoch: number;
};

export type KeyboardMoveGuardAction =
  | { type: 'run' }
  | { type: 'queue'; queued: QueuedTaskMove }
  | { type: 'drop' };

/**
 * Decides whether a `Shift+Arrow` keyboard move should run immediately, queue
 * behind an in-flight Undo round-trip (coalescing to the latest shortcut), or
 * be suppressed because a regular move is already in flight.
 */
export function decideKeyboardMoveAction(params: {
  moveInFlight: boolean;
  movePending: boolean;
  undoInFlight: boolean;
  undoPending: boolean;
  moveEpoch: number;
  activeTask: Pick<Task, 'id' | 'parent_id'> | undefined;
  command: TaskReorderCommand;
}): KeyboardMoveGuardAction {
  const { moveInFlight, movePending, undoInFlight, undoPending, moveEpoch, activeTask, command } =
    params;
  if (!activeTask || activeTask.parent_id) return { type: 'drop' };
  // Preserve duplicate/overlap suppression while a regular keyboard move is in flight.
  if (moveInFlight) return { type: 'drop' };
  // Queue the latest shortcut pressed while an Undo round-trip is still settling.
  if (undoInFlight || undoPending) {
    return { type: 'queue', queued: { taskID: activeTask.id, command, epoch: moveEpoch } };
  }
  if (movePending) return { type: 'drop' };
  return { type: 'run' };
}

/**
 * Evaluates whether a queued post-undo keyboard move should execute now, keep
 * waiting for the undo/move mutation to settle, or be discarded because context
 * changed or the undo failed.
 */
export function resolveQueuedKeyboardMove(params: {
  queued: QueuedTaskMove | null;
  moveInFlight: boolean;
  movePending: boolean;
  undoInFlight: boolean;
  undoPending: boolean;
  lastUndoSucceeded: boolean;
  moveEpoch: number;
  blocked: boolean;
  activeID: string | null;
  activeTask: Pick<Task, 'id' | 'parent_id'> | undefined;
  canReorderVertical: boolean;
  canMoveColumn: boolean;
}): 'idle' | 'wait' | 'discard' | 'execute' {
  const {
    queued,
    moveInFlight,
    movePending,
    undoInFlight,
    undoPending,
    lastUndoSucceeded,
    moveEpoch,
    blocked,
    activeID,
    activeTask,
    canReorderVertical,
    canMoveColumn,
  } = params;
  if (!queued) return 'idle';
  if (blocked || activeID !== queued.taskID || moveEpoch !== queued.epoch) return 'discard';
  if (undoInFlight || undoPending || moveInFlight || movePending) return 'wait';
  if (!lastUndoSucceeded) return 'discard';
  if (!activeTask || activeTask.id !== queued.taskID || activeTask.parent_id) return 'discard';
  if (queued.command.type === 'reorder-vertical' && !canReorderVertical) return 'discard';
  if (queued.command.type === 'move-column' && !canMoveColumn) return 'discard';
  return 'execute';
}

export function isTaskKeyBlockedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.isContentEditable || target.closest(BLOCKED_TARGET_SELECTOR));
}

export function isTaskKeyOverlayOpen(): boolean {
  return hasVisibleElement(
    '.menu-popup, [role="menu"], .popover, .dialog[data-open], dialog[open]',
  );
}

/**
 * Walks vertically through every task in Board or List order, carrying across
 * Column boundaries. First press with nothing selected picks the first Card.
 */
export function stepVertical(
  groups: readonly (readonly Task[])[],
  currentID: string | null,
  direction: 'next' | 'previous',
): Task | undefined {
  const flat = groups.flat();
  if (flat.length === 0) return undefined;
  const index = currentID ? flat.findIndex((t) => t.id === currentID) : -1;
  if (index < 0) return flat[0];
  const nextIndex =
    direction === 'next' ? Math.min(index + 1, flat.length - 1) : Math.max(index - 1, 0);
  return flat[nextIndex];
}

/**
 * Jumps horizontally to the same row position in the next non-empty Column on
 * the Board (skipping empty Columns and clamping row index). First press with
 * nothing selected picks the first Card.
 */
export function stepHorizontal(
  groups: readonly (readonly Task[])[],
  currentID: string | null,
  direction: 'left' | 'right',
): Task | undefined {
  if (groups.length < 2) return undefined;
  const flat = groups.flat();
  if (flat.length === 0) return undefined;
  if (!currentID) return flat[0];

  const colIndex = groups.findIndex((group) => group.some((t) => t.id === currentID));
  if (colIndex < 0) return flat[0];
  const rowIndex = groups[colIndex]!.findIndex((t) => t.id === currentID);
  const delta = direction === 'right' ? 1 : -1;

  for (let c = colIndex + delta; c >= 0 && c < groups.length; c += delta) {
    const bucket = groups[c]!;
    if (bucket.length > 0) {
      return bucket[Math.min(rowIndex, bucket.length - 1)];
    }
  }
  return undefined;
}

/**
 * Jumps to the first or last task in the active Column (Board) or full visible
 * list (List/Today) for `Home` / `End` keyboard navigation.
 */
export function stepEdge(
  groups: readonly (readonly Task[])[],
  currentID: string | null,
  edge: 'first' | 'last',
): Task | undefined {
  if (currentID) {
    const bucket = groups.find((group) => group.some((t) => t.id === currentID));
    if (bucket && bucket.length > 0) {
      return edge === 'first' ? bucket[0] : bucket[bucket.length - 1];
    }
  }
  const flat = groups.flat();
  if (flat.length === 0) return undefined;
  return edge === 'first' ? flat[0] : flat[flat.length - 1];
}

/**
 * Maps a raw keyboard event on the Tasks surface to a navigation/open/clear
 * command. Letter shortcuts (`j`/`k`/`x`/`n`/`e`/`#`/`b`/`w`) are dispatched
 * through the customizable `useShortcuts` coordinator so User Settings overrides
 * apply automatically; arrow keys, `Enter`, and `Escape` stay here.
 */
export function resolveTaskKeyCommand(
  event: TaskKeyEventLike,
  options: {
    enableHorizontal: boolean;
    hasActiveTask: boolean;
    canClearSelection: boolean;
  },
): TaskKeyCommand | null {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
    return null;
  }
  if (event.isBlockedTarget) return null;

  switch (event.key) {
    case 'ArrowDown':
      return { type: 'step-vertical', direction: 'next' };
    case 'ArrowUp':
      return { type: 'step-vertical', direction: 'previous' };
    case 'ArrowLeft':
      return options.enableHorizontal ? { type: 'step-horizontal', direction: 'left' } : null;
    case 'ArrowRight':
      return options.enableHorizontal ? { type: 'step-horizontal', direction: 'right' } : null;
    case 'Home':
      return { type: 'step-edge', edge: 'first' };
    case 'End':
      return { type: 'step-edge', edge: 'last' };
    case 'Enter':
      if (!options.hasActiveTask || event.isInteractiveTarget) return null;
      return { type: 'open' };
    case 'Escape':
      if (!options.canClearSelection) return null;
      return { type: 'clear-selection' };
    default:
      return null;
  }
}

/**
 * Maps `Shift+Arrow` keyboard shortcuts on the Tasks surface to Card/row
 * reordering within a Column (`Shift+↑/↓`) or moving across Columns
 * (`Shift+←/→`) per Story 27.
 */
export function resolveTaskReorderCommand(
  event: TaskKeyEventLike,
  options: {
    canReorderVertical: boolean;
    canMoveColumn: boolean;
    hasActiveTask: boolean;
  },
): TaskReorderCommand | null {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || !event.shiftKey) {
    return null;
  }
  if (event.isBlockedTarget || !options.hasActiveTask) return null;

  switch (event.key) {
    case 'ArrowUp':
      return options.canReorderVertical ? { type: 'reorder-vertical', direction: 'up' } : null;
    case 'ArrowDown':
      return options.canReorderVertical ? { type: 'reorder-vertical', direction: 'down' } : null;
    case 'ArrowLeft':
      return options.canMoveColumn ? { type: 'move-column', direction: 'left' } : null;
    case 'ArrowRight':
      return options.canMoveColumn ? { type: 'move-column', direction: 'right' } : null;
    default:
      return null;
  }
}

export type TaskFocusScroller = (
  id: string,
  options?: { focus?: boolean; align?: 'auto' | 'center' | 'start' | 'end' },
) => boolean;

const activeTaskScrollers = new Set<TaskFocusScroller>();

/** Registers an active virtualized Tasks view scroller so `focusTaskElement` can mount off-screen rows. */
export function registerTaskFocusScroller(scroller: TaskFocusScroller): () => void {
  activeTaskScrollers.add(scroller);
  return () => {
    activeTaskScrollers.delete(scroller);
  };
}

/** Focuses a task Card or row inside `.tasks-surface` and scrolls it cleanly into view. */
export function focusTaskElement(id: string): void {
  for (const scroller of activeTaskScrollers) {
    if (scroller(id, { focus: true, align: 'auto' })) return;
  }
  requestAnimationFrame(() => {
    if (isTaskKeyBlockedTarget(document.activeElement) || isTaskKeyOverlayOpen()) return;
    const visible = document.querySelector<HTMLElement>(
      `[data-activity-state="visible"] .tasks-surface [data-task-id="${CSS.escape(id)}"]`,
    );
    const el =
      visible ??
      document.querySelector<HTMLElement>(`.tasks-surface [data-task-id="${CSS.escape(id)}"]`);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
}

export interface QuickAddFocusElementLike {
  readonly isConnected: boolean;
  readonly tagName?: string;
  hasAttribute?(name: string): boolean;
  closest?(selector: string): unknown;
  focus(options?: FocusOptions): void;
}

export interface QuickAddReturnTarget<TElement extends QuickAddFocusElementLike = HTMLElement> {
  readonly element: TElement | null;
  readonly columnID: string;
}

export interface QuickAddSurfaceLike<TElement extends QuickAddFocusElementLike = HTMLElement> {
  querySelector<T extends TElement = TElement>(selector: string): T | null;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isUsableQuickAddReturnElement<TElement extends QuickAddFocusElementLike>(
  el: TElement | null | undefined,
): el is TElement {
  if (!el || !el.isConnected) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'BODY' || tag === 'HTML') return false;
  if (el.hasAttribute?.('disabled') || el.hasAttribute?.('hidden')) return false;
  if (el.closest?.('[hidden], [inert], .tasks-quick-add')) return false;
  return true;
}

/**
 * Records the active element (focused Task Card or Column `+` button) before
 * opening Board quick-add, falling back to an explicit trigger button and
 * ignoring `document.body`, `document.documentElement`, or elements inside
 * `.tasks-quick-add`.
 */
export function captureQuickAddReturnTarget<
  TElement extends QuickAddFocusElementLike = HTMLElement,
>(activeElement: TElement | null | undefined, fallbackTrigger?: TElement | null): TElement | null {
  if (isUsableQuickAddReturnElement(activeElement)) return activeElement;
  if (isUsableQuickAddReturnElement(fallbackTrigger)) return fallbackTrigger;
  return null;
}

/**
 * Resolves the element to focus when Board quick-add is dismissed via `Escape`:
 * restores the previously focused Task Card or Column `+` button if still
 * connected, otherwise falls back to the target Column's `+` button (or the
 * first Column `+` button on the Board if that Column was removed).
 */
export function resolveQuickAddReturnTarget<
  TElement extends QuickAddFocusElementLike = HTMLElement,
>(
  target: QuickAddReturnTarget<TElement> | null | undefined,
  surface: QuickAddSurfaceLike<TElement> | null | undefined,
): TElement | null {
  if (!target) return null;
  if (isUsableQuickAddReturnElement(target.element)) {
    return target.element;
  }
  if (!surface) return null;

  const columnSelector =
    target.columnID === 'inbox'
      ? '[data-column-role="inbox"] .tasks-column-add'
      : `[data-column-id="${escapeAttrValue(target.columnID)}"] .tasks-column-add`;
  const columnAdd = surface.querySelector<TElement>(columnSelector);
  if (isUsableQuickAddReturnElement(columnAdd)) return columnAdd;

  const firstAdd = surface.querySelector<TElement>('.tasks-column-add');
  return isUsableQuickAddReturnElement(firstAdd) ? firstAdd : null;
}

export interface UseTaskKeysOptions {
  groups: readonly (readonly Task[])[];
  activeID: string | null;
  activeTask: Task | undefined;
  enableHorizontal: boolean;
  canClearSelection: boolean;
  canReorderVertical?: boolean;
  canMoveColumn?: boolean;
  paused: boolean;
  onSelect: (id: string) => void;
  onOpen: (task: Task) => void;
  onClearSelection: () => void;
  onReorderVertical?: (direction: 'up' | 'down') => void;
  onMoveColumn?: (direction: 'left' | 'right') => void;
}

/**
 * Page-load keyboard navigation for Tasks (Board, List, Today): arrow keys walk
 * Cards immediately without clicking first, `Enter` opens the selected Card,
 * `Escape` clears multi-selection, and `Shift+Arrow` reorders or moves across
 * Columns.
 */
export function useTaskKeys(options: UseTaskKeysOptions): void {
  const latestRef = useRef(options);
  latestRef.current = options;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const latest = latestRef.current;
      if (latest.paused || isTaskKeyOverlayOpen()) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const keyLike: TaskKeyEventLike = {
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        defaultPrevented: event.defaultPrevented,
        isBlockedTarget: isTaskKeyBlockedTarget(target),
        isInteractiveTarget: Boolean(target?.closest('button, a')),
      };

      if (event.shiftKey) {
        const reorder = resolveTaskReorderCommand(keyLike, {
          canReorderVertical: Boolean(latest.canReorderVertical && latest.onReorderVertical),
          canMoveColumn: Boolean(latest.canMoveColumn && latest.onMoveColumn),
          hasActiveTask: Boolean(latest.activeTask),
        });
        if (!reorder) return;
        event.preventDefault();
        if (reorder.type === 'reorder-vertical') {
          latest.onReorderVertical?.(reorder.direction);
        } else {
          latest.onMoveColumn?.(reorder.direction);
        }
        return;
      }

      const command = resolveTaskKeyCommand(keyLike, {
        enableHorizontal: latest.enableHorizontal,
        hasActiveTask: Boolean(latest.activeTask),
        canClearSelection: latest.canClearSelection,
      });
      if (!command) return;

      if (command.type === 'open') {
        if (!latest.activeTask) return;
        event.preventDefault();
        latest.onOpen(latest.activeTask);
        return;
      }
      if (command.type === 'clear-selection') {
        event.preventDefault();
        latest.onClearSelection();
        return;
      }
      const next =
        command.type === 'step-vertical'
          ? stepVertical(latest.groups, latest.activeID, command.direction)
          : command.type === 'step-horizontal'
            ? stepHorizontal(latest.groups, latest.activeID, command.direction)
            : stepEdge(latest.groups, latest.activeID, command.edge);
      event.preventDefault();
      if (next) {
        latest.onSelect(next.id);
        focusTaskElement(next.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
