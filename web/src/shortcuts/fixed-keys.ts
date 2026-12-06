/*
 * Contract for passing a Pillar list's fixed keys (such as Ctrl/⌘+A select-all,
 * arrows, Space, Enter, F2, and x) through the non-modal `?` shortcuts card
 * while the card holds focus.
 *
 * Each Pillar registers its fixed-key handler with `useFixedKeys(scope, handler)`.
 * While the `?` card is open, any key not claimed by Escape, the destructive-key
 * guard, or a global/Pillar registered shortcut is forwarded to the active
 * Pillar's handler. Destructive keys (`Delete`, `Backspace`) are blocked before
 * reaching this layer by `useShortcutCardGuard`.
 */
import { useEffect, useRef } from 'react';
import type { PillarShortcutScope } from './registry';

export interface FixedKeysContext {
  /** The element that held focus when the `?` card opened, if still connected. */
  opener: HTMLElement | null;
}

/**
 * - `false`: key was not handled by this list.
 * - `'restore-focus'`: key was handled (e.g. `Ctrl/⌘+A` or `x`); close the card
 *   and return focus to where it was before the card opened.
 * - `'keep-focus'`: key was handled and the action itself placed focus (e.g.
 *   moved to another row, started inline rename, or opened a preview/item);
 *   close the card without overriding focus.
 */
export type FixedKeyResult = false | 'restore-focus' | 'keep-focus';

export type FixedKeysHandler = (event: KeyboardEvent, context: FixedKeysContext) => FixedKeyResult;

interface Registration {
  scope: PillarShortcutScope;
  handler: FixedKeysHandler;
}

const registrations: Registration[] = [];

export function dispatchFixedKeys(
  scope: PillarShortcutScope | null,
  event: KeyboardEvent,
  context: FixedKeysContext,
): FixedKeyResult {
  if (!scope) return false;
  for (let i = registrations.length - 1; i >= 0; i--) {
    const entry = registrations[i]!;
    if (entry.scope !== scope) continue;
    const result = entry.handler(event, context);
    if (result) return result;
  }
  return false;
}

export function useFixedKeys(
  scope: PillarShortcutScope,
  handler: FixedKeysHandler,
  enabled = true,
) {
  const handlerRef = useRef(handler);
  useEffect(() => {
    handlerRef.current = handler;
  }, [handler]);

  useEffect(() => {
    if (!enabled) return;
    const entry: Registration = {
      scope,
      handler: (event, context) => handlerRef.current(event, context),
    };
    registrations.push(entry);
    return () => {
      const index = registrations.indexOf(entry);
      if (index >= 0) registrations.splice(index, 1);
    };
  }, [scope, enabled]);
}
