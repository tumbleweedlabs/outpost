/*
 * The keyboard layout the browser reports, kept for the shortcut matcher.
 *
 * `keyboardStrokes(event, keyboardLayout())` uses it to name the physical key
 * of a press whose character Alt changed (see registry.ts). Chromium answers
 * `navigator.keyboard.getLayoutMap()` with a promise and has no event for a
 * layout change, so the layout is read again each time Alt goes down: by the
 * time the letter follows, a layout switched a moment ago is known. Where the
 * browser has no layout map, `keyboardLayout()` stays undefined and the matcher
 * reads the key as a US keyboard would.
 */
import type { KeyboardLayout } from './registry';

let layout: KeyboardLayout | undefined;

export function keyboardLayout(): KeyboardLayout | undefined {
  return layout;
}

export function refreshKeyboardLayout(): void {
  const keyboard = (
    navigator as Navigator & { keyboard?: { getLayoutMap?: () => Promise<KeyboardLayout> } }
  ).keyboard;
  keyboard?.getLayoutMap?.().then(
    (map) => {
      layout = map;
    },
    () => undefined,
  );
}
