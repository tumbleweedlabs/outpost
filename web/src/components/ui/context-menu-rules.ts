import type { SelectionController } from '../selection';

/**
 * Selectors where the browser's native right-click menu must stay intact:
 * editable text fields, CodeMirror editors, message bodies, note bodies, and
 * any element explicitly opting into the native menu via `data-context-menu-native`.
 */
export const NATIVE_CONTEXT_MENU_SELECTOR = [
  'input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="reset"])',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '.cm-editor',
  '[data-testid="mail-message-body"]',
  '.mail-message-prose',
  '.mail-html-body',
  '[data-testid="markdown-editor"]',
  '.notes-editor-host',
  '[data-context-menu-native]',
].join(', ');

/** Minimal selection controller slice needed for selection-aware context menus. */
export type ContextMenuSelection = Pick<SelectionController<unknown>, 'selectedIds' | 'setSingle'>;

export interface ContextMenuElementLike {
  closest: (selector: string) => unknown;
  isContentEditable?: boolean;
}

export interface ContextMenuNodeLike {
  parentElement?: ContextMenuElementLike | null;
}

export interface ContextMenuEventLike {
  shiftKey?: boolean;
  target?: EventTarget | ContextMenuElementLike | ContextMenuNodeLike | null;
}

function isElementLike(value: unknown): value is ContextMenuElementLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ContextMenuElementLike).closest === 'function'
  );
}

/** Resolves an EventTarget (including Text nodes) to its nearest Element. */
export function resolveEventElement(
  target: EventTarget | ContextMenuElementLike | ContextMenuNodeLike | null | undefined,
): ContextMenuElementLike | null {
  if (!target || typeof target !== 'object') return null;
  if (isElementLike(target)) return target;
  if ('parentElement' in target && isElementLike(target.parentElement)) {
    return target.parentElement;
  }
  return null;
}

/**
 * Returns true when `target` is inside an editable text field, CodeMirror
 * editor, message/note body, or explicit native-menu region.
 */
export function isNativeContextMenuTarget(
  target: EventTarget | ContextMenuElementLike | ContextMenuNodeLike | null | undefined,
  extraNativeSelector?: string,
): boolean {
  const element = resolveEventElement(target);
  if (!element) return false;
  if (element.isContentEditable) return true;
  if (element.closest(NATIVE_CONTEXT_MENU_SELECTOR)) return true;
  if (extraNativeSelector && element.closest(extraNativeSelector)) return true;
  return false;
}

/**
 * Escape hatch: returns true when the browser's own context menu should be
 * allowed through instead of opening Outpost's menu.
 *
 * Triggers on `Shift`+right-click anywhere, or on right-clicking editable text
 * fields, editors, message/note bodies, or `[data-context-menu-native]`.
 */
export function shouldAllowNativeContextMenu(
  event: ContextMenuEventLike,
  options?: { extraNativeSelector?: string },
): boolean {
  if (event.shiftKey) return true;
  return isNativeContextMenuTarget(event.target, options?.extraNativeSelector);
}

/** Returns true for touch-initiated context menu events (long-press). */
export function isTouchContextEvent(event: Event | undefined | null): boolean {
  if (!event) return false;
  if (event.type.startsWith('touch')) return true;
  if ('pointerType' in event && (event as PointerEvent).pointerType === 'touch') return true;
  return false;
}

export interface ContextSelectionDecision {
  action: 'keep' | 'select-single';
  effectiveCount: number;
}

/**
 * Decides how right-clicking item `id` interacts with the current selection:
 * - If `id` is already selected, keep the whole selection intact.
 * - If `id` is not selected, select `id` alone before opening the menu.
 */
export function resolveContextSelection(
  id: string,
  selectedIds: ReadonlySet<string>,
): ContextSelectionDecision {
  if (selectedIds.has(id)) {
    return { action: 'keep', effectiveCount: selectedIds.size };
  }
  return { action: 'select-single', effectiveCount: 1 };
}

/**
 * Cardinality for a Pillar's context-menu action table:
 * - `single`: requires exactly one item (e.g. Reply, Rename, Duplicate, Show in Drive).
 * - `batch`: works on one or more items (e.g. Pin, Move, Delete).
 * - `any`: works regardless of selection count (e.g. empty Calendar slot, sidebar folder).
 */
export type ContextMenuScope = 'single' | 'batch' | 'any';

export interface ContextMenuActionContext<TTarget = unknown> {
  /** Resolved target payload for the right-clicked item or region. */
  target: TTarget;
  /** Number of items the menu acts on (selection size, or 1 for a single right-clicked item). */
  count: number;
}

export interface ContextMenuActionEntry<TTarget = unknown> {
  kind?: 'item';
  id: string;
  label: string | ((ctx: ContextMenuActionContext<TTarget>) => string);
  /** Defaults to `'any'`. */
  scope?: ContextMenuScope;
  /**
   * How a `scope: 'single'` item behaves when `count !== 1`.
   * Defaults to `'hide'`; set `'disable'` to keep the item visible and disabled.
   */
  whenNotSingle?: 'hide' | 'disable';
  /** Omit the item when false (e.g. read-only workspace or unavailable capability). */
  visible?: boolean | ((ctx: ContextMenuActionContext<TTarget>) => boolean);
  /** Disable the item when true (e.g. protected folder, busy, recurring guard). */
  disabled?: boolean | ((ctx: ContextMenuActionContext<TTarget>) => boolean);
  tone?: 'default' | 'danger';
  /** Insert a separator before this item when it is visible and follows another visible item. */
  separatorBefore?: boolean;
  /** Runs when selected; should call the same action function as the toolbar or bulk bar. */
  onSelect: (ctx: ContextMenuActionContext<TTarget>) => void;
}

export interface ContextMenuSeparatorEntry {
  kind: 'separator';
  id: string;
}

export type ContextMenuEntry<TTarget = unknown> =
  | ContextMenuActionEntry<TTarget>
  | ContextMenuSeparatorEntry;

export interface ResolvedContextMenuAction<TTarget = unknown> {
  kind: 'item';
  id: string;
  label: string;
  disabled: boolean;
  tone: 'default' | 'danger';
  onSelect: (ctx: ContextMenuActionContext<TTarget>) => void;
}

export interface ResolvedContextMenuSeparator {
  kind: 'separator';
  id: string;
}

export type ResolvedContextMenuEntry<TTarget = unknown> =
  | ResolvedContextMenuAction<TTarget>
  | ResolvedContextMenuSeparator;

/**
 * Evaluates a Pillar's declarative action table for the current target and
 * selection count, applying visibility, single-vs-batch cardinality, disabled
 * guards, and separator collapsing (never emitting leading, trailing, or
 * duplicate separators).
 */
export function resolveContextMenuEntries<TTarget>(
  entries: readonly ContextMenuEntry<TTarget>[],
  ctx: ContextMenuActionContext<TTarget>,
): ResolvedContextMenuEntry<TTarget>[] {
  const out: ResolvedContextMenuEntry<TTarget>[] = [];
  let pendingSeparatorId: string | undefined;

  for (const entry of entries) {
    if (entry.kind === 'separator') {
      if (out.length > 0) pendingSeparatorId = entry.id;
      continue;
    }

    const visible =
      typeof entry.visible === 'function' ? entry.visible(ctx) : (entry.visible ?? true);
    if (!visible) continue;

    const scope = entry.scope ?? 'any';
    const singleMismatch = scope === 'single' && ctx.count !== 1;
    const batchMismatch = scope === 'batch' && ctx.count < 1;
    if (batchMismatch) continue;
    if (singleMismatch && (entry.whenNotSingle ?? 'hide') === 'hide') continue;

    const baseDisabled =
      typeof entry.disabled === 'function' ? entry.disabled(ctx) : Boolean(entry.disabled);
    const disabled = baseDisabled || (singleMismatch && entry.whenNotSingle === 'disable');
    const label = typeof entry.label === 'function' ? entry.label(ctx) : entry.label;

    if (out.length > 0 && (pendingSeparatorId || entry.separatorBefore)) {
      out.push({ kind: 'separator', id: pendingSeparatorId ?? `sep-before-${entry.id}` });
    }
    pendingSeparatorId = undefined;

    out.push({
      kind: 'item',
      id: entry.id,
      label,
      disabled,
      tone: entry.tone ?? 'default',
      onSelect: entry.onSelect,
    });
  }

  return out;
}

/** Type-preserving helper for declaring a Pillar's context-menu action table. */
export function defineContextMenuActions<TTarget>(
  entries: readonly ContextMenuEntry<TTarget>[],
): readonly ContextMenuEntry<TTarget>[] {
  return entries;
}
