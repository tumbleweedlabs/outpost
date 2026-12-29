import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import {
  createLongPressController,
  LONG_PRESS_MS,
  LONG_PRESS_SLOP_PX,
  swallowNextWindowClick,
  type LongPressController,
} from './long-press';
import { resolveRowClickAction, resolveRowDoubleClickAction } from './selection-events';
import {
  clearSelectionState,
  createSelectionState,
  deselectItem,
  enterTouchSelection,
  isBulkSelectionActive,
  resolveSelectedItems,
  selectAllItems,
  selectRange,
  selectReplace,
  selectToggle,
  syncResetKey,
  type SelectionMode,
  type SelectionState,
} from './selection-state';
import './selection.css';

const DEFAULT_CONTROL_SELECTOR = 'button, input, label, select, textarea, [data-selection-ignore]';

export interface UseSelectionOptions<T, TMeta = undefined> {
  items: readonly T[];
  getKey: (item: T) => string;
  /** Optional per-item metadata snapshotted at selection time (e.g. Contacts version tokens). */
  getMeta?: (item: T) => TMeta;
  /**
   * Identifies the current list scope (folder, view, filter, search). Changing
   * `resetKey` clears the selection immediately; loading more items into the
   * same `resetKey` keeps the selection intact.
   */
  resetKey: string;
  /** Disable selection interactions when the current view cannot select items. */
  enabled?: boolean;
  /** Called when a plain desktop click selects a single item. */
  onPlainSelect?: (item: T) => void;
  /** Called when a row is double-clicked on desktop or tapped on touch outside touch mode. */
  onOpen?: (item: T) => void;
  /** CSS selector for links inside a row that follow normally on plain click, but select on mod/Shift/touchMode. */
  openLinkSelector?: string;
  /** CSS selector for the element inside the row to focus after a desktop click selects it. */
  focusSelector?: string;
  /** Additional CSS selector for embedded controls whose clicks should not select the row. */
  ignoreSelector?: string;
  /** Enable built-in touch long-press handling. Disable when a Pillar delegates long-press from its own gesture handler. */
  longPress?: boolean;
  longPressDelayMs?: number;
  longPressSlopPx?: number;
}

export interface SelectionItemProps {
  'data-selection-item': '';
  'data-selected'?: 'true';
  onMouseDown: (event: MouseEvent<HTMLElement>) => void;
  onClickCapture: (event: MouseEvent<HTMLElement>) => void;
  onDoubleClick: (event: MouseEvent<HTMLElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove?: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp?: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel?: (event: PointerEvent<HTMLElement>) => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
}

export interface SelectionController<T, TMeta = undefined> {
  selectedIds: ReadonlySet<string>;
  selectedItems: T[];
  selectedMeta: ReadonlyMap<string, TMeta>;
  count: number;
  anchor: string | undefined;
  touchMode: boolean;
  /** True when 2+ items are selected, or when in touch multi-select mode with 1+ item. */
  bulkActive: boolean;
  /** True when at least 1 item is selected. */
  hasSelection: boolean;
  isSelected: (key: string) => boolean;
  select: (key: string, mode: SelectionMode) => void;
  /** Programmatically select one item without triggering `onPlainSelect` or touch mode. */
  setSingle: (key: string) => void;
  deselect: (key: string) => void;
  selectAll: (all?: boolean, options?: { touchMode?: boolean }) => void;
  clear: () => void;
  enterTouchMode: (key?: string) => void;
  exitTouchMode: () => void;
  getItemProps: (item: T) => SelectionItemProps;
}

function isIgnoredTarget(
  event: { currentTarget: HTMLElement; target: EventTarget | null },
  extraSelector?: string,
): boolean {
  const target = event.target;
  if (!(target instanceof Node) || !event.currentTarget.contains(target)) return true;
  if (!(target instanceof Element)) return false;
  const control = target.closest(DEFAULT_CONTROL_SELECTOR);
  if (control && control !== event.currentTarget && !control.hasAttribute('data-selection-row')) {
    return true;
  }
  if (extraSelector && target.closest(extraSelector)) return true;
  return false;
}

export function useSelectionController<T, TMeta = undefined>(
  options: UseSelectionOptions<T, TMeta>,
): SelectionController<T, TMeta> {
  const {
    items,
    getKey,
    getMeta,
    resetKey,
    enabled = true,
    onPlainSelect,
    onOpen,
    openLinkSelector,
    focusSelector,
    ignoreSelector,
    longPress = true,
    longPressDelayMs = LONG_PRESS_MS,
    longPressSlopPx = LONG_PRESS_SLOP_PX,
  } = options;

  const [rawState, setRawState] = useState<SelectionState<TMeta>>(() =>
    createSelectionState<TMeta>(resetKey),
  );
  const state = syncResetKey(rawState, resetKey);

  // Keep latest values in refs so timer callbacks and event handlers never see stale closures.
  const latestRef = useRef({
    items,
    getKey,
    getMeta,
    resetKey,
    enabled,
    onPlainSelect,
    onOpen,
  });
  latestRef.current = {
    items,
    getKey,
    getMeta,
    resetKey,
    enabled,
    onPlainSelect,
    onOpen,
  };

  const enterTouchMode = useCallback((key?: string) => {
    const latest = latestRef.current;
    if (!latest.enabled) return;
    setRawState((prev) =>
      enterTouchSelection(syncResetKey(prev, latest.resetKey), key, latest.items, {
        getKey: latest.getKey,
        getMeta: latest.getMeta,
      }),
    );
  }, []);

  const longPressRef = useRef<LongPressController | null>(null);
  if (!longPressRef.current) {
    longPressRef.current = createLongPressController({
      delayMs: longPressDelayMs,
      slopPx: longPressSlopPx,
      onLongPress: (id) => enterTouchMode(id),
      onSwallowWindowClick: swallowNextWindowClick,
    });
  }

  useEffect(() => {
    longPressRef.current?.cancel();
    setRawState((prev) =>
      prev.resetKey === resetKey ? prev : createSelectionState<TMeta>(resetKey),
    );
  }, [resetKey]);

  useEffect(() => {
    const controller = longPressRef.current;
    return () => controller?.cancel();
  }, []);

  const select = useCallback((key: string, mode: SelectionMode) => {
    const latest = latestRef.current;
    if (!latest.enabled) return;
    const config = { getKey: latest.getKey, getMeta: latest.getMeta };
    setRawState((prev) => {
      const current = syncResetKey(prev, latest.resetKey);
      if (mode === 'range') return selectRange(current, key, latest.items, config);
      if (mode === 'toggle') return selectToggle(current, key, latest.items, config);
      return selectReplace(current, key, latest.items, config);
    });
    if (mode === 'replace' && latest.onPlainSelect) {
      const item = latest.items.find((entry) => latest.getKey(entry) === key);
      if (item !== undefined) latest.onPlainSelect(item);
    }
  }, []);

  const setSingle = useCallback((key: string) => {
    const latest = latestRef.current;
    if (!latest.enabled) return;
    setRawState((prev) =>
      selectReplace(syncResetKey(prev, latest.resetKey), key, latest.items, {
        getKey: latest.getKey,
        getMeta: latest.getMeta,
      }),
    );
  }, []);

  const deselect = useCallback((key: string) => {
    const latest = latestRef.current;
    setRawState((prev) => deselectItem(syncResetKey(prev, latest.resetKey), key));
  }, []);

  const selectAll = useCallback((all = true, opts?: { touchMode?: boolean }) => {
    const latest = latestRef.current;
    if (!latest.enabled) return;
    setRawState((prev) => {
      const current = syncResetKey(prev, latest.resetKey);
      if (!all) return clearSelectionState<TMeta>(latest.resetKey);
      return selectAllItems(
        current,
        latest.items,
        { getKey: latest.getKey, getMeta: latest.getMeta },
        opts,
      );
    });
  }, []);

  const clear = useCallback(() => {
    longPressRef.current?.cancel();
    setRawState(clearSelectionState<TMeta>(latestRef.current.resetKey));
  }, []);

  const selectedItems = useMemo(
    () => resolveSelectedItems(state, items, getKey),
    [state, items, getKey],
  );
  const count = selectedItems.length;
  const bulkActive = isBulkSelectionActive(state, count);
  const hasSelection = count > 0;

  const isSelected = useCallback((key: string) => state.ids.has(key), [state.ids]);

  const getItemProps = useCallback(
    (item: T): SelectionItemProps => {
      const key = getKey(item);
      const selected = state.ids.has(key);
      const lp = longPressRef.current!;

      const props: SelectionItemProps = {
        'data-selection-item': '',
        'data-selected': selected ? 'true' : undefined,
        onMouseDown(event) {
          if (!enabled) return;
          // Prevent browser text selection while Shift-clicking ranges across rows.
          if (event.shiftKey && !isIgnoredTarget(event, ignoreSelector)) {
            event.preventDefault();
          }
        },
        onClickCapture(event) {
          if (!enabled) return;
          if (lp.consumeSwallowClick()) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          const targetElement = event.target instanceof Element ? event.target : null;
          // Let an open SwipeableRow intercept clicks on its own foreground to close its tray
          // instead of selecting or opening the row.
          if (targetElement?.closest('[data-swipe-open]')) return;
          const isControl = isIgnoredTarget(event, ignoreSelector);
          const isOpenLink = Boolean(openLinkSelector && targetElement?.closest(openLinkSelector));
          const pointerType = (event.nativeEvent as PointerEvent['nativeEvent'] | undefined)
            ?.pointerType;
          const action = resolveRowClickAction({
            detail: event.detail,
            shiftKey: event.shiftKey,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            pointerType,
            touchMode: state.touchMode,
            isControl,
            isOpenLink,
          });
          if (action === 'ignore' || action === 'follow-link') return;
          event.preventDefault();
          event.stopPropagation();
          if (action === 'open') {
            onOpen?.(item);
            return;
          }
          if (focusSelector && !state.touchMode) {
            event.currentTarget.querySelector<HTMLElement>(focusSelector)?.focus();
          }
          select(key, action);
        },
        onDoubleClick(event) {
          if (!enabled) return;
          const isControl = isIgnoredTarget(event, ignoreSelector);
          const targetElement = event.target instanceof Element ? event.target : null;
          const isOpenLink = Boolean(openLinkSelector && targetElement?.closest(openLinkSelector));
          const action = resolveRowDoubleClickAction({
            shiftKey: event.shiftKey,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            touchMode: state.touchMode,
            isControl,
            isOpenLink,
          });
          if (action === 'open') onOpen?.(item);
        },
      };

      if (longPress && enabled) {
        props.onPointerDown = (event) => {
          if (isIgnoredTarget(event, ignoreSelector)) return;
          lp.pointerDown(key, {
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            isPrimary: event.isPrimary,
            clientX: event.clientX,
            clientY: event.clientY,
          });
        };
        props.onPointerMove = (event) => {
          lp.pointerMove({
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            isPrimary: event.isPrimary,
            clientX: event.clientX,
            clientY: event.clientY,
          });
        };
        props.onPointerUp = (event) => {
          lp.pointerUp(event.pointerId);
        };
        props.onPointerCancel = (event) => {
          lp.pointerCancel(event.pointerId);
        };
        props.onContextMenu = (event) => {
          if (lp.isHeld()) {
            event.preventDefault();
          }
        };
      }

      return props;
    },
    [
      enabled,
      focusSelector,
      getKey,
      ignoreSelector,
      longPress,
      onOpen,
      openLinkSelector,
      select,
      state.ids,
      state.touchMode,
    ],
  );

  return {
    selectedIds: state.ids,
    selectedItems,
    selectedMeta: state.meta,
    count,
    anchor: state.anchor,
    touchMode: state.touchMode,
    bulkActive,
    hasSelection,
    isSelected,
    select,
    setSingle,
    deselect,
    selectAll,
    clear,
    enterTouchMode,
    exitTouchMode: clear,
    getItemProps,
  };
}
