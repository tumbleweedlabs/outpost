/*
 * Semantic Shell chrome markers and helpers.
 *
 * Workspace Header, Navigation Rail, and their popovers/menus tag their DOM
 * roots with `data-shell-navigation`, and the + New triggers tag themselves
 * with `data-shell-create-trigger`. Pillars query these helpers instead of
 * hard-coding Shell CSS classes or `data-testid` selectors.
 */

export const SHELL_NAVIGATION_ATTR = 'data-shell-navigation';
export const SHELL_NAVIGATION_SELECTOR = `[${SHELL_NAVIGATION_ATTR}]`;
export const shellNavigationProps = { [SHELL_NAVIGATION_ATTR]: '' } as const;

export const SHELL_CREATE_TRIGGER_ATTR = 'data-shell-create-trigger';

interface ClosestCapable {
  closest: (selector: string) => unknown;
}

function isClosestCapable(target: unknown): target is ClosestCapable {
  return (
    typeof target === 'object' &&
    target !== null &&
    'closest' in target &&
    typeof (target as { closest?: unknown }).closest === 'function'
  );
}

/** True when `target` is inside Workspace Shell chrome or one of its popovers/menus. */
export function isShellNavigationTarget(target: EventTarget | null | undefined): boolean {
  if (!isClosestCapable(target)) return false;
  return target.closest(SHELL_NAVIGATION_SELECTOR) !== null;
}

/**
 * True when a Base UI dismissal event (`outside-press` or `focus-out`) moved
 * interaction into Workspace Shell chrome or one of its popovers/menus.
 */
export function isShellNavigationEvent(
  reason: string | undefined,
  event: Event | undefined,
): boolean {
  if (reason === 'outside-press') {
    return isShellNavigationTarget(event?.target);
  }
  if (reason === 'focus-out') {
    const relatedTarget =
      event && 'relatedTarget' in event
        ? (event as { relatedTarget?: EventTarget | null }).relatedTarget
        : undefined;
    return isShellNavigationTarget(
      relatedTarget ?? (typeof document !== 'undefined' ? document.activeElement : null),
    );
  }
  return false;
}

/** Finds the Shell's primary create button (e.g. focus fallback after closing a Pillar dialog). */
export function findShellPrimaryCreateTrigger(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector<HTMLElement>(`[${SHELL_CREATE_TRIGGER_ATTR}="primary"]`);
}

/** Finds the Shell's create menu trigger (falling back to the primary button) for popover anchoring. */
export function findShellCreateMenuAnchor(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector<HTMLElement>(
    `[${SHELL_CREATE_TRIGGER_ATTR}="menu"], [${SHELL_CREATE_TRIGGER_ATTR}="primary"]`,
  );
}
