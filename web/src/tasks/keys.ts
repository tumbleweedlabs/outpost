import { useEffect, useRef } from 'react';
import type { Task } from './api';

const BLOCKED_TARGET_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="combobox"]',
  '.cm-editor',
  'dialog',
  '.task-float',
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
  | { type: 'open' }
  | { type: 'clear-selection' };

export function isTaskKeyBlockedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.isContentEditable || target.closest(BLOCKED_TARGET_SELECTOR));
}

export function isTaskKeyOverlayOpen(): boolean {
  return Boolean(document.querySelector('.menu-popup, [role="menu"], .popover, .dialog[data-open], dialog[open]'));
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
  const nextIndex = direction === 'next'
    ? Math.min(index + 1, flat.length - 1)
    : Math.max(index - 1, 0);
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

/** Focuses a task Card or row inside `.tasks-surface` and scrolls it cleanly into view. */
export function focusTaskElement(id: string): void {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(`.tasks-surface [data-task-id="${CSS.escape(id)}"]`);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
}

export interface UseTaskKeysOptions {
  groups: readonly (readonly Task[])[];
  activeID: string | null;
  activeTask: Task | undefined;
  enableHorizontal: boolean;
  canClearSelection: boolean;
  paused: boolean;
  onSelect: (id: string) => void;
  onOpen: (task: Task) => void;
  onClearSelection: () => void;
}

/**
 * Page-load keyboard navigation for Tasks (Board, List, Today): arrow keys walk
 * Cards immediately without clicking first, `Enter` opens the selected Card,
 * and `Escape` clears multi-selection.
 */
export function useTaskKeys(options: UseTaskKeysOptions): void {
  const latestRef = useRef(options);
  latestRef.current = options;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const latest = latestRef.current;
      if (latest.paused || isTaskKeyOverlayOpen()) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const command = resolveTaskKeyCommand(
        {
          key: event.key,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          defaultPrevented: event.defaultPrevented,
          isBlockedTarget: isTaskKeyBlockedTarget(target),
          isInteractiveTarget: Boolean(target?.closest('button, a')),
        },
        {
          enableHorizontal: latest.enableHorizontal,
          hasActiveTask: Boolean(latest.activeTask),
          canClearSelection: latest.canClearSelection,
        },
      );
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
      const next = command.type === 'step-vertical'
        ? stepVertical(latest.groups, latest.activeID, command.direction)
        : stepHorizontal(latest.groups, latest.activeID, command.direction);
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
