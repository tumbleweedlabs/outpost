import { useLocation } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { keyboardLayout, refreshKeyboardLayout } from './keyboard-layout';
import {
  createShortcutMatcher,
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
    dispatch(strokes: string | readonly string[], now: number, editing: boolean, beforeAction?: () => void): boolean {
      if (editing) matcher.reset();
      const match = matcher.press(strokes, now);
      if (!match) return false;
      if (editing && (!('action' in match) || match.action !== 'palette.open')) {
        matcher.reset();
        return false;
      }
      beforeAction?.();
      if ('action' in match) handlers.get(match.action)?.(match.action);
      return true;
    },
  };
}

const globalCoordinator = createShortcutCoordinator<ShortcutActionId>();
let nextOrder = 0;

function onGlobalKeyDown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.getModifierState('AltGraph')) return;
  if (event.key === 'Alt') refreshKeyboardLayout();
  if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return;
  if (document.querySelector('.dialog[data-open], dialog[open]')) {
    globalCoordinator.reset();
    return;
  }
  const strokes = keyboardStrokes(event, keyboardLayout());
  const editing = isEditingTarget(event.composedPath()[0]);
  if (editing && !event.ctrlKey && !event.metaKey) {
    globalCoordinator.reset();
    return;
  }
  globalCoordinator.dispatch(strokes, performance.now(), editing, () => event.preventDefault());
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
