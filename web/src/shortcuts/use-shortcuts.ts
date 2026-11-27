import { useEffect } from 'react';
import { createShortcutMatcher, keyboardStroke, type ShortcutActionId, type ShortcutDefinition } from './registry';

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

export function useShortcuts(onAction: (action: ShortcutActionId) => void, paused: boolean, definitions: readonly ShortcutDefinition[]) {
  useEffect(() => {
    if (paused) return;
    const matcher = createShortcutMatcher(definitions);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.getModifierState('AltGraph')) return;
      if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return;
      if (document.querySelector('.dialog[data-open], dialog[open]')) {
        matcher.reset();
        return;
      }
      const stroke = keyboardStroke(event);
      const editing = isEditingTarget(event.composedPath()[0]);
      if (editing) {
        matcher.reset();
        if (!event.ctrlKey && !event.metaKey) return;
      }

      const match = matcher.press(stroke, performance.now());
      if (!match) return;
      if (editing && (!('action' in match) || match.action !== 'palette.open')) {
        matcher.reset();
        return;
      }
      event.preventDefault();
      if ('action' in match) onAction(match.action);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', matcher.reset);
    document.addEventListener('focusin', matcher.reset);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', matcher.reset);
      document.removeEventListener('focusin', matcher.reset);
    };
  }, [onAction, paused, definitions]);
}
