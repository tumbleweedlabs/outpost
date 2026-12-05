import { useLocation } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { keyboardLayout, refreshKeyboardLayout } from './keyboard-layout';
import {
  createShortcutMatcher,
  destructiveShortcutActions,
  isScopeActive,
  keyboardStrokes,
  pillarScopeForPath,
  type PillarShortcutScope,
  type ShortcutActionId,
  type ShortcutDefinition,
} from './registry';

export function isEditingTarget(target: EventTarget | undefined): boolean {
  const element = target instanceof HTMLElement
    ? target
    : target instanceof Node
      ? target.parentElement
      : null;
  if (!element) return false;
  return (
    element.isContentEditable ||
    !!element.closest(
      'input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="reset"]), ' +
      'textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], .cm-editor',
    )
  );
}

export interface ShortcutRegistration<Id extends string = ShortcutActionId> {
  order: number;
  definitions: readonly ShortcutDefinition<Id>[];
  activePillar: PillarShortcutScope | null;
  onAction: (action: Id) => void;
}

/**
 * Actions allowed to run even while focus is inside an editable field.
 * `palette.open` (Ctrl/⌘+K) and `shell.newMenu` (Ctrl+Alt+N / ⌘⌥N) work from anywhere.
 */
const editingAllowedActions: ReadonlySet<string> = new Set(['palette.open', 'shell.newMenu']);

/**
 * Returns true when a global keydown event must be ignored by the shortcut
 * coordinator, including whenever `AltGraph` is active so European/Polish
 * keyboards (such as AltGr+N -> ń) keep typing accented letters unobstructed.
 */
export function shouldIgnoreShortcutKeyEvent(
  event: Pick<KeyboardEvent, 'defaultPrevented' | 'isComposing' | 'repeat'> & {
    getModifierState?: (key: string) => boolean;
  },
): boolean {
  return Boolean(event.defaultPrevented || event.isComposing || event.repeat || event.getModifierState?.('AltGraph'));
}

export function createShortcutCoordinator<Id extends string = ShortcutActionId>() {
  const registrations = new Set<ShortcutRegistration<Id>>();
  let handlers = new Map<Id, (action: Id) => void>();
  let matcher = createShortcutMatcher<Id>([], null);

  function rebuild() {
    const sorted = [...registrations].sort((a, b) => a.order - b.order);
    const activeDefinitions = new Map<Id, ShortcutDefinition<Id>>();
    const nextHandlers = new Map<Id, (action: Id) => void>();
    let activePillar: PillarShortcutScope | null = null;
    for (const registration of sorted) {
      if (registration.activePillar !== null) activePillar = registration.activePillar;
      for (const definition of registration.definitions) {
        if (!isScopeActive(definition.scope, registration.activePillar)) continue;
        activeDefinitions.set(definition.id, definition);
        nextHandlers.set(definition.id, registration.onAction);
      }
    }
    handlers = nextHandlers;
    matcher = createShortcutMatcher([...activeDefinitions.values()], activePillar);
  }

  return {
    get size() {
      return registrations.size;
    },
    register(registration: ShortcutRegistration<Id>) {
      registrations.add(registration);
      rebuild();
      return () => {
        registrations.delete(registration);
        rebuild();
      };
    },
    reset() {
      matcher.reset();
    },
    /** `strokes` is one key press: a stroke, or what `keyboardStrokes()` returned for it. */
    dispatch(
      strokes: string | readonly string[],
      now: number,
      editing: boolean,
      beforeAction?: () => void,
      options?: {
        blockedActions?: ReadonlySet<Id>;
        onActionDispatched?: (action: Id) => void;
      },
    ): boolean {
      if (editing) matcher.reset();
      const match = matcher.press(strokes, now);
      if (!match) return false;
      if (editing && (!('action' in match) || !editingAllowedActions.has(match.action))) {
        matcher.reset();
        return false;
      }
      if ('action' in match && options?.blockedActions?.has(match.action)) {
        beforeAction?.();
        return false;
      }
      beforeAction?.();
      if ('action' in match) {
        handlers.get(match.action)?.(match.action);
        options?.onActionDispatched?.(match.action);
      }
      return true;
    },
  };
}

interface ShortcutGuard {
  blockedActions: ReadonlySet<ShortcutActionId>;
  onAction: (action: ShortcutActionId) => void;
}

const globalCoordinator = createShortcutCoordinator<ShortcutActionId>();
let activeShortcutGuard: ShortcutGuard | null = null;
let nextOrder = 0;

function onGlobalKeyDown(event: KeyboardEvent) {
  if (shouldIgnoreShortcutKeyEvent(event)) return;
  if (event.key === 'Alt') refreshKeyboardLayout();
  if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return;
  if (document.querySelector('.dialog[data-open], dialog[open]:not([data-draft-editor])')) {
    globalCoordinator.reset();
    return;
  }
  const strokes = keyboardStrokes(event, keyboardLayout());
  const editing = isEditingTarget(event.composedPath()[0]);
  if (editing && !event.ctrlKey && !event.metaKey) {
    globalCoordinator.reset();
    return;
  }
  const guard = activeShortcutGuard;
  globalCoordinator.dispatch(
    strokes,
    performance.now(),
    editing,
    () => event.preventDefault(),
    guard ? { blockedActions: guard.blockedActions, onActionDispatched: guard.onAction } : undefined,
  );
}

/**
 * Guards live shortcuts while the non-modal `?` shortcut card is open:
 * blocks destructive single-key mutations (including direct Delete/Backspace
 * list handlers in Drive, Notes and Calendar) and notifies `onSafeAction`
 * whenever a safe shortcut executes so the card can close immediately.
 */
export function useShortcutCardGuard(active: boolean, onSafeAction: (action: ShortcutActionId) => void) {
  const onSafeActionRef = useRef(onSafeAction);
  useEffect(() => {
    onSafeActionRef.current = onSafeAction;
  }, [onSafeAction]);

  useEffect(() => {
    if (!active) return;
    const guard: ShortcutGuard = {
      blockedActions: destructiveShortcutActions,
      onAction: (action) => onSafeActionRef.current(action),
    };
    activeShortcutGuard = guard;
    const blockDirectDelete = (event: KeyboardEvent) => {
      if (event.isComposing || isEditingTarget(event.composedPath()[0])) return;
      if (document.querySelector('.dialog[data-open], dialog[open]')) return;
      const isDelete = event.key === 'Delete' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      const isBackspace = event.key === 'Backspace' && !event.ctrlKey && !event.altKey && !event.shiftKey;
      if (!isDelete && !isBackspace) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('keydown', blockDirectDelete, true);
    return () => {
      window.removeEventListener('keydown', blockDirectDelete, true);
      if (activeShortcutGuard === guard) activeShortcutGuard = null;
    };
  }, [active]);
}

function resetGlobalCoordinator() {
  globalCoordinator.reset();
}

function attachGlobalListeners() {
  refreshKeyboardLayout();
  window.addEventListener('keydown', onGlobalKeyDown);
  window.addEventListener('blur', resetGlobalCoordinator);
  document.addEventListener('focusin', resetGlobalCoordinator);
}

function detachGlobalListeners() {
  window.removeEventListener('keydown', onGlobalKeyDown);
  window.removeEventListener('blur', resetGlobalCoordinator);
  document.removeEventListener('focusin', resetGlobalCoordinator);
}

export function useShortcuts(
  onAction: (action: ShortcutActionId) => void,
  paused: boolean,
  definitions: readonly ShortcutDefinition[],
  activePillar?: PillarShortcutScope | null,
  options?: { priority?: boolean },
) {
  // A priority registration wins its bindings over every ordinary one, even
  // one that mounts later (the toast host's Undo key, for example).
  const [order] = useState(() => ++nextOrder + (options?.priority ? 1e9 : 0));
  const onActionRef = useRef(onAction);
  useEffect(() => {
    onActionRef.current = onAction;
  }, [onAction]);
  const pathname = useLocation({ select: (location) => location.pathname });
  const pillar = activePillar === undefined ? pillarScopeForPath(pathname) : activePillar;

  useEffect(() => {
    if (paused) return;
    const wasEmpty = globalCoordinator.size === 0;
    const unregister = globalCoordinator.register({
      order,
      definitions,
      activePillar: pillar,
      onAction: (action) => onActionRef.current(action),
    });
    if (wasEmpty) attachGlobalListeners();
    return () => {
      unregister();
      if (globalCoordinator.size === 0) detachGlobalListeners();
    };
  }, [order, paused, definitions, pillar]);
}
