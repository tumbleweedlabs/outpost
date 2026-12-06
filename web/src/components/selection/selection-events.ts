export type RowClickAction =
  | 'ignore'
  | 'follow-link'
  | 'open'
  | 'replace'
  | 'toggle'
  | 'range';

export interface RowClickInput {
  detail: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  pointerType?: string;
  touchMode: boolean;
  isControl: boolean;
  isOpenLink: boolean;
}

export interface RowDoubleClickInput {
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  touchMode: boolean;
  isControl: boolean;
  isOpenLink: boolean;
}

export function isModKey(event: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return event.metaKey || event.ctrlKey;
}

/**
 * Decides what a click on a selectable row or card should do:
 * - Ignores synthetic keyboard clicks (`detail === 0`) and clicks on embedded controls.
 * - In touch multi-select mode (without desktop modifiers), any tap toggles selection.
 * - With `Shift`, selects a range from the anchor without opening.
 * - With `Ctrl`/`Cmd`, toggles the item without opening.
 * - Plain clicks on designated open links follow the link naturally.
 * - Plain touch taps outside multi-select mode open the item.
 * - Plain desktop clicks elsewhere on the row select that single item (`replace`).
 */
export function resolveRowClickAction(input: RowClickInput): RowClickAction {
  if (input.detail === 0 || input.isControl) return 'ignore';
  const modified = input.shiftKey || isModKey(input);
  if (input.touchMode && !modified) return 'toggle';
  if (!modified && input.isOpenLink) return 'follow-link';
  if (!modified && input.pointerType === 'touch') return 'open';
  if (input.shiftKey) return 'range';
  if (isModKey(input)) return 'toggle';
  return 'replace';
}

/** Double-clicking a row on desktop opens the item unless modified, on a control/link, or in touch mode. */
export function resolveRowDoubleClickAction(input: RowDoubleClickInput): 'ignore' | 'open' {
  if (input.touchMode || input.isControl || input.isOpenLink || input.shiftKey || isModKey(input)) {
    return 'ignore';
  }
  return 'open';
}
