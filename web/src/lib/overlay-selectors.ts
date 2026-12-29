/**
 * Selector for overlays hosted inside (or portaled from) the Workbench drawer.
 *
 * Kept in a standalone module under `lib/` so CodeMirror editors in Notes and
 * Drive can guard `Escape` against open Workbench overlays without importing
 * the lazy-loaded `workbench-drawer.tsx` chunk.
 */
export const INNER_OVERLAY_SELECTOR = [
  '[data-workbench].popover',
  '[data-workbench] .popover',
  '[data-workbench].menu-popup',
  '[data-workbench] .menu-popup',
  '[data-workbench][role="menu"]',
  '[data-workbench] [role="menu"]',
  '[data-workbench][role="listbox"]',
  '[data-workbench] [role="listbox"]',
  '[data-workbench] dialog[open]',
  '[data-workbench] [popover]:popover-open',
].join(', ');

/**
 * Selector for any open overlay (Workbench-scoped or page-level menus,
 * popovers, listboxes, and modal dialogs) that must receive `Escape` before
 * CodeMirror blurs itself.
 */
export const EDITOR_OVERLAY_SELECTOR = [
  INNER_OVERLAY_SELECTOR,
  '.popover',
  '.menu-popup',
  '[role="menu"]',
  '[role="listbox"]',
  '.dialog[data-open]',
  'dialog[open]:not([data-draft-editor])',
  '[popover]:popover-open',
].join(', ');

/**
 * True when at least one element matching `selector` is outside any hidden
 * `<Activity mode="hidden">` slot, not inside a closed native `[popover]`, and
 * visible (not `display: none` from a hidden portaled `<Activity>` subtree).
 */
export function hasVisibleElement(selector: string, root: ParentNode = document): boolean {
  for (const el of root.querySelectorAll(selector)) {
    if (el.closest('[data-activity-state="hidden"]')) continue;
    const popover = el.closest('[popover]');
    if (popover && !popover.matches(':popover-open')) continue;
    if (
      typeof (el as HTMLElement).checkVisibility === 'function' &&
      !(el as HTMLElement).checkVisibility()
    ) {
      continue;
    }
    return true;
  }
  return false;
}
