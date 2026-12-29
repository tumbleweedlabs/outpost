export type SelectionMode = 'replace' | 'toggle' | 'range';

export interface SelectionState<TMeta = undefined> {
  readonly resetKey: string;
  readonly ids: ReadonlySet<string>;
  readonly anchor: string | undefined;
  readonly touchMode: boolean;
  readonly meta: ReadonlyMap<string, TMeta>;
}

export interface SelectionItemConfig<T, TMeta = undefined> {
  getKey: (item: T) => string;
  getMeta?: (item: T) => TMeta;
}

export function createSelectionState<TMeta = undefined>(resetKey = ''): SelectionState<TMeta> {
  return {
    resetKey,
    ids: new Set(),
    anchor: undefined,
    touchMode: false,
    meta: new Map(),
  };
}

/**
 * Returns `state` unchanged while `resetKey` matches, or a fresh empty state
 * when the folder, filter, view, or search changes.
 */
export function syncResetKey<TMeta>(
  state: SelectionState<TMeta>,
  resetKey: string,
): SelectionState<TMeta> {
  return state.resetKey === resetKey ? state : createSelectionState<TMeta>(resetKey);
}

function findByKey<T>(
  items: readonly T[],
  key: string,
  getKey: (item: T) => string,
): T | undefined {
  return items.find((item) => getKey(item) === key);
}

function indexOfKey<T>(
  items: readonly T[],
  key: string | undefined,
  getKey: (item: T) => string,
): number {
  if (key === undefined) return -1;
  return items.findIndex((item) => getKey(item) === key);
}

/** Plain desktop click: select only `key` and make it the new range anchor. */
export function selectReplace<T, TMeta = undefined>(
  state: SelectionState<TMeta>,
  key: string,
  items: readonly T[],
  config: SelectionItemConfig<T, TMeta>,
): SelectionState<TMeta> {
  const ids = new Set<string>([key]);
  const meta = new Map<string, TMeta>();
  if (config.getMeta) {
    const item = findByKey(items, key, config.getKey);
    if (item !== undefined) meta.set(key, config.getMeta(item));
    else if (state.meta.has(key)) meta.set(key, state.meta.get(key)!);
  }
  return {
    resetKey: state.resetKey,
    ids,
    anchor: key,
    touchMode: false,
    meta,
  };
}

/**
 * `Ctrl`/`Cmd`+click, keyboard `x`, or touch tap while in touch multi-select mode:
 * add or remove `key` without clearing the rest of the selection.
 * Preserves snapshotted metadata for already-selected items.
 */
export function selectToggle<T, TMeta = undefined>(
  state: SelectionState<TMeta>,
  key: string,
  items: readonly T[],
  config: SelectionItemConfig<T, TMeta>,
): SelectionState<TMeta> {
  const ids = new Set(state.ids);
  const meta = new Map(state.meta);
  if (ids.has(key)) {
    ids.delete(key);
    meta.delete(key);
  } else {
    ids.add(key);
    if (config.getMeta && !meta.has(key)) {
      const item = findByKey(items, key, config.getKey);
      if (item !== undefined) meta.set(key, config.getMeta(item));
    }
  }
  return {
    resetKey: state.resetKey,
    ids,
    anchor: key,
    touchMode: ids.size > 0 ? state.touchMode : false,
    meta,
  };
}

/**
 * `Shift`+click or `Shift`+Arrow: select the contiguous range from `state.anchor`
 * to `key`, preserving `state.anchor` so subsequent Shift-clicks adjust from the
 * same starting point. Falls back to selecting `[key]` when no anchor exists in
 * the current list. Preserves snapshotted metadata for items already in `state.meta`.
 */
export function selectRange<T, TMeta = undefined>(
  state: SelectionState<TMeta>,
  key: string,
  items: readonly T[],
  config: SelectionItemConfig<T, TMeta>,
): SelectionState<TMeta> {
  const targetIndex = indexOfKey(items, key, config.getKey);
  if (targetIndex < 0) return state;

  const anchorIndex = indexOfKey(items, state.anchor, config.getKey);
  if (anchorIndex < 0) {
    const ids = new Set<string>([key]);
    const meta = new Map<string, TMeta>();
    if (config.getMeta) {
      if (state.meta.has(key)) meta.set(key, state.meta.get(key)!);
      else meta.set(key, config.getMeta(items[targetIndex]!));
    }
    return {
      resetKey: state.resetKey,
      ids,
      anchor: key,
      touchMode: state.touchMode,
      meta,
    };
  }

  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  const ids = new Set<string>();
  const meta = new Map<string, TMeta>();
  for (let index = start; index <= end; index += 1) {
    const item = items[index]!;
    const itemKey = config.getKey(item);
    ids.add(itemKey);
    if (config.getMeta) {
      if (state.meta.has(itemKey)) meta.set(itemKey, state.meta.get(itemKey)!);
      else meta.set(itemKey, config.getMeta(item));
    }
  }
  return {
    resetKey: state.resetKey,
    ids,
    anchor: state.anchor,
    touchMode: state.touchMode,
    meta,
  };
}

/**
 * Selects every item currently in `items`, preserving snapshotted metadata
 * for any item that was already selected.
 */
export function selectAllItems<T, TMeta = undefined>(
  state: SelectionState<TMeta>,
  items: readonly T[],
  config: SelectionItemConfig<T, TMeta>,
  options?: { touchMode?: boolean },
): SelectionState<TMeta> {
  if (items.length === 0) return createSelectionState<TMeta>(state.resetKey);
  const ids = new Set<string>();
  const meta = new Map<string, TMeta>();
  let anchorPresent = false;
  for (const item of items) {
    const itemKey = config.getKey(item);
    ids.add(itemKey);
    if (itemKey === state.anchor) anchorPresent = true;
    if (config.getMeta) {
      if (state.meta.has(itemKey)) meta.set(itemKey, state.meta.get(itemKey)!);
      else meta.set(itemKey, config.getMeta(item));
    }
  }
  return {
    resetKey: state.resetKey,
    ids,
    anchor: anchorPresent ? state.anchor : config.getKey(items[0]!),
    touchMode: options?.touchMode ?? state.touchMode,
    meta,
  };
}

/**
 * Enters touch multi-select mode (e.g. from long-press or a mobile row menu's
 * Select action). Idempotently adds `key` so duplicate long-press signals never
 * untoggle the row.
 */
export function enterTouchSelection<T, TMeta = undefined>(
  state: SelectionState<TMeta>,
  key: string | undefined,
  items: readonly T[],
  config: SelectionItemConfig<T, TMeta>,
): SelectionState<TMeta> {
  const ids = new Set(state.ids);
  const meta = new Map(state.meta);
  let anchor = state.anchor;
  if (key !== undefined) {
    ids.add(key);
    anchor = key;
    if (config.getMeta && !meta.has(key)) {
      const item = findByKey(items, key, config.getKey);
      if (item !== undefined) meta.set(key, config.getMeta(item));
    }
  }
  return {
    resetKey: state.resetKey,
    ids,
    anchor,
    touchMode: true,
    meta,
  };
}

/** Removes a single key from the selection (e.g. releasing a temporary row-menu selection). */
export function deselectItem<TMeta>(
  state: SelectionState<TMeta>,
  key: string,
): SelectionState<TMeta> {
  if (!state.ids.has(key)) return state;
  const ids = new Set(state.ids);
  ids.delete(key);
  const meta = new Map(state.meta);
  meta.delete(key);
  return {
    resetKey: state.resetKey,
    ids,
    anchor: ids.size === 0 ? undefined : state.anchor === key ? undefined : state.anchor,
    touchMode: ids.size > 0 ? state.touchMode : false,
    meta,
  };
}

export function clearSelectionState<TMeta = undefined>(resetKey = ''): SelectionState<TMeta> {
  return createSelectionState<TMeta>(resetKey);
}

/** Returns the items currently in `items` that belong to `state.ids`, in list order. */
export function resolveSelectedItems<T, TMeta = undefined>(
  state: SelectionState<TMeta>,
  items: readonly T[],
  getKey: (item: T) => string,
): T[] {
  if (state.ids.size === 0) return [];
  return items.filter((item) => state.ids.has(getKey(item)));
}

/**
 * Bulk action bar threshold for two-pane Pillars (Mail, Notes, Contacts):
 * active as soon as 2 or more items are selected, or while in touch multi-select
 * mode with at least 1 selected item.
 */
export function isBulkSelectionActive<TMeta = undefined>(
  state: SelectionState<TMeta>,
  visibleCount?: number,
): boolean {
  const count = visibleCount ?? state.ids.size;
  return count >= 2 || (state.touchMode && count > 0);
}
