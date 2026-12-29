import {
  SWIPE_ACTIVE_OFFSET_X,
  SWIPE_DEFAULT_ACTION_WIDTH,
  SWIPE_DEFAULT_ROW_WIDTH,
  SWIPE_FAIL_OFFSET_Y,
  SWIPE_WEB_EDGE_BEZEL_EXCLUSION,
  computeRemovingExitTarget,
  computeSwipeDragStep,
  isTouchInViewportEdgeBezel,
  resolveSwipeActionKind,
  resolveSwipeRelease,
  type SwipeActionKind,
  type SwipeReleaseResult,
  type SwipeSide,
} from '@outpost/swipe-math';
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { swallowNextWindowClick } from '../selection';
import './swipeable-row.css';

export type { SwipeActionKind, SwipeSide };

export type SwipeActionTone = 'danger' | 'warn' | 'accent' | 'neutral';

export type SwipeFullTarget = 'first' | 'outer-edge';

export interface SwipeableRowAction {
  readonly key: string;
  readonly label: string;
  /** Shorter label shown inside multi-button reveal trays. Defaults to `label`. */
  readonly shortLabel?: string;
  readonly tone?: SwipeActionTone;
  /**
   * Lifecycle behavior when executed (defaults to `'in-place'`):
   * - `'removing'`: slides the row off-screen (180ms transition, 220ms fallback timer;
   *   skipped under `prefers-reduced-motion`) before invoking `onPress`. If `onPress`
   *   returns `false` or a Promise resolving to `false` or rejecting, the row restores
   *   cleanly to `0`.
   * - `'in-place'`: returns the row calmly to `0` and invokes `onPress`.
   */
  readonly kind?: SwipeActionKind;
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
  /** Descriptive accessible label for WCAG 2.5.1 (should include item context). Defaults to `label`. */
  readonly ariaLabel?: string;
  readonly testID?: string;
  readonly onPress: () => void | boolean | Promise<void | boolean>;
}

export interface SwipeableRowHandle {
  /** Smoothly closes an open swipe action tray back to resting position `0`. */
  readonly close: () => void;
  /** Smoothly restores a removing/slid-off row back to resting position `0`. */
  readonly restore: () => void;
}

export interface SwipeableListContextValue {
  readonly openRowId: string | null;
  readonly openSide: SwipeSide | null;
  readonly setOpenRow: (rowId: string, side: SwipeSide | null) => void;
  readonly closeAll: () => void;
}

const SwipeableListContext = createContext<SwipeableListContextValue | null>(null);

/**
 * Coordinates single-open-row behavior across a swipeable list and closes any
 * open row automatically on scroll or outside pointer tap.
 */
export function SwipeableListProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ rowId: string | null; side: SwipeSide | null }>({
    rowId: null,
    side: null,
  });

  const setOpenRow = useCallback((rowId: string, side: SwipeSide | null) => {
    setState((prev) => {
      if (side === null) {
        return prev.rowId === rowId ? { rowId: null, side: null } : prev;
      }
      if (prev.rowId === rowId && prev.side === side) return prev;
      return { rowId, side };
    });
  }, []);

  const closeAll = useCallback(() => {
    setState((prev) => (prev.rowId === null ? prev : { rowId: null, side: null }));
  }, []);

  useLayoutEffect(() => {
    if (state.rowId === null || typeof window === 'undefined') return;
    const openId = state.rowId;

    const handleScroll = () => {
      setState((prev) => (prev.rowId === openId ? { rowId: null, side: null } : prev));
    };

    const handlePointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const rowEl = target?.closest<HTMLElement>('[data-swipe-row-id]');
      if (rowEl?.dataset.swipeRowId === openId) return;
      swallowNextWindowClick();
      setState((prev) => (prev.rowId === openId ? { rowId: null, side: null } : prev));
    };

    window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    document.addEventListener('pointerdown', handlePointerDown, { capture: true });
    return () => {
      window.removeEventListener('scroll', handleScroll, { capture: true });
      document.removeEventListener('pointerdown', handlePointerDown, { capture: true });
    };
  }, [state.rowId]);

  const value = useMemo<SwipeableListContextValue>(
    () => ({
      openRowId: state.rowId,
      openSide: state.side,
      setOpenRow,
      closeAll,
    }),
    [closeAll, setOpenRow, state.rowId, state.side],
  );

  return <SwipeableListContext.Provider value={value}>{children}</SwipeableListContext.Provider>;
}

/** Reads the nearest `SwipeableListProvider` coordinator, or `null` when used standalone. */
export function useSwipeableList(): SwipeableListContextValue | null {
  return useContext(SwipeableListContext);
}

/** Measures an element's inline width cleanly with a `ResizeObserver`. */
export function useElementWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      setWidth((prev) => (prev === next ? prev : next));
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);

  return width;
}

/**
 * Resolves the index of the full-swipe primary action for `side`:
 * - Left actions are listed inner-to-outer; `'first'` picks index `0` and
 *   `'outer-edge'` picks `count - 1` (the outermost right-edge button).
 * - Right actions are listed outer-to-inner; index `0` is already on the outer left edge.
 */
export function resolvePrimaryActionIndex(
  side: SwipeSide,
  count: number,
  target: SwipeFullTarget = 'first',
): number {
  if (count <= 0) return -1;
  if (side === 'left' && target === 'outer-edge') {
    return count - 1;
  }
  return 0;
}

export interface SwipePointerSample {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;
  readonly clientX: number;
  readonly clientY: number;
  readonly timeStamp: number;
}

export interface SwipeTrackerConfig {
  readonly enabled: boolean;
  readonly startOffset: number;
  readonly leftTrayWidth: number;
  readonly rightTrayWidth: number;
  readonly rowWidth: number;
  readonly viewportWidth: number;
  readonly edgeBezelWidth?: number;
  readonly canFullSwipeLeft: boolean;
  readonly canFullSwipeRight: boolean;
  readonly leftPrimaryKind?: SwipeActionKind;
  readonly rightPrimaryKind?: SwipeActionKind;
}

export interface SwipeTrackerMoveResult {
  readonly lockedJustNow: boolean;
  /** True when an active swipe was interrupted mid-drag (e.g. second finger or disabled). */
  readonly cancelled?: boolean;
  readonly visualOffset: number;
  readonly activeSide: SwipeSide | null;
  readonly armedSide: SwipeSide | null;
}

export interface SwipePointerTracker {
  pointerDown: (sample: SwipePointerSample, config: SwipeTrackerConfig) => boolean;
  pointerMove: (
    sample: SwipePointerSample,
    config: SwipeTrackerConfig,
  ) => SwipeTrackerMoveResult | null;
  pointerUp: (sample: SwipePointerSample, config: SwipeTrackerConfig) => SwipeReleaseResult | null;
  pointerCancel: (pointerId: number) => boolean;
  /** Aborts any active gesture regardless of pointerId; returns true if a swipe was in progress. */
  abort: () => boolean;
  isSwiping: () => boolean;
  reset: () => void;
}

interface ActivePointerState {
  pointerId: number;
  startX: number;
  startY: number;
  startOffset: number;
  lastX: number;
  lastTime: number;
  velocityX: number;
  mode: 'pending' | 'swiping' | 'cancelled';
}

const VELOCITY_STALE_MS = 100;
const HORIZONTAL_DOMINANCE_RATIO = 1.15;

/**
 * Pure Pointer Events gesture tracker for web `SwipeableRow`.
 * Strictly ignores mouse pointers, enforces symmetric 24px viewport-edge bezel
 * exclusion, cancels cleanly for vertical scrolls or multi-touch, and delegates
 * resistance/arm/release math to `@outpost/swipe-math`.
 */
export function createSwipePointerTracker(): SwipePointerTracker {
  let active: ActivePointerState | null = null;

  return {
    pointerDown(sample, config) {
      if (!config.enabled) return false;
      if (sample.pointerType === 'mouse') return false;
      if (!sample.isPrimary) {
        if (active) active.mode = 'cancelled';
        return false;
      }
      if (config.leftTrayWidth <= 0 && config.rightTrayWidth <= 0) {
        return false;
      }
      const bezel = config.edgeBezelWidth ?? SWIPE_WEB_EDGE_BEZEL_EXCLUSION;
      if (isTouchInViewportEdgeBezel(sample.clientX, config.viewportWidth, bezel)) {
        return false;
      }
      active = {
        pointerId: sample.pointerId,
        startX: sample.clientX,
        startY: sample.clientY,
        startOffset: config.startOffset,
        lastX: sample.clientX,
        lastTime: sample.timeStamp,
        velocityX: 0,
        mode: 'pending',
      };
      return true;
    },

    pointerMove(sample, config) {
      if (!active || active.pointerId !== sample.pointerId) return null;
      if (!config.enabled || !sample.isPrimary) {
        const wasSwiping = active.mode === 'swiping';
        active = null;
        return wasSwiping
          ? {
              lockedJustNow: false,
              cancelled: true,
              visualOffset: 0,
              activeSide: null,
              armedSide: null,
            }
          : null;
      }
      if (active.mode === 'cancelled') return null;

      const dx = sample.clientX - active.startX;
      const dy = sample.clientY - active.startY;
      const dt = sample.timeStamp - active.lastTime;
      if (dt >= 4) {
        const instantVelocity = ((sample.clientX - active.lastX) / dt) * 1000;
        active.velocityX =
          active.velocityX === 0 ? instantVelocity : active.velocityX * 0.4 + instantVelocity * 0.6;
        active.lastX = sample.clientX;
        active.lastTime = sample.timeStamp;
      }

      let lockedJustNow = false;
      if (active.mode === 'pending') {
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);
        if (absDy >= SWIPE_FAIL_OFFSET_Y && absDy >= absDx) {
          active.mode = 'cancelled';
          return null;
        }
        // Strictly > SWIPE_ACTIVE_OFFSET_X (10px) aligns with LONG_PRESS_SLOP_PX (10px)
        // so touch long-press cancels on the same frame swipe locks.
        if (absDx > SWIPE_ACTIVE_OFFSET_X && absDx > absDy * HORIZONTAL_DOMINANCE_RATIO) {
          if (active.startOffset === 0) {
            if (dx < 0 && config.leftTrayWidth <= 0) {
              active.mode = 'cancelled';
              return null;
            }
            if (dx > 0 && config.rightTrayWidth <= 0) {
              active.mode = 'cancelled';
              return null;
            }
          }
          active.mode = 'swiping';
          lockedJustNow = true;
        } else {
          return null;
        }
      }

      const step = computeSwipeDragStep({
        startOffset: active.startOffset,
        translationX: dx,
        velocityX: active.velocityX,
        leftTrayWidth: config.leftTrayWidth,
        rightTrayWidth: config.rightTrayWidth,
        rowWidth: config.rowWidth,
        canFullSwipeLeft: config.canFullSwipeLeft,
        canFullSwipeRight: config.canFullSwipeRight,
      });

      return {
        lockedJustNow,
        visualOffset: step.visualOffset,
        activeSide: step.activeSide,
        armedSide: step.armedSide,
      };
    },

    pointerUp(sample, config) {
      if (!active || active.pointerId !== sample.pointerId) return null;
      const current = active;
      active = null;
      if (!config.enabled || current.mode !== 'swiping') return null;

      const dx = sample.clientX - current.startX;
      const stale = sample.timeStamp - current.lastTime > VELOCITY_STALE_MS;
      const velocityX = stale ? 0 : current.velocityX;

      return resolveSwipeRelease({
        startOffset: current.startOffset,
        translationX: dx,
        velocityX,
        leftTrayWidth: config.leftTrayWidth,
        rightTrayWidth: config.rightTrayWidth,
        rowWidth: config.rowWidth,
        canFullSwipeLeft: config.canFullSwipeLeft,
        canFullSwipeRight: config.canFullSwipeRight,
        leftPrimaryKind: config.leftPrimaryKind,
        rightPrimaryKind: config.rightPrimaryKind,
      });
    },

    pointerCancel(pointerId) {
      if (!active || active.pointerId !== pointerId) return false;
      const wasSwiping = active.mode === 'swiping';
      active = null;
      return wasSwiping;
    },

    abort() {
      const wasSwiping = active?.mode === 'swiping';
      active = null;
      return Boolean(wasSwiping);
    },

    isSwiping() {
      return active?.mode === 'swiping';
    },

    reset() {
      active = null;
    },
  };
}

export interface SwipeRemovalRunner {
  readonly isActive: () => boolean;
  readonly activeToken: () => number;
  readonly start: (options: {
    readonly action: Pick<SwipeableRowAction, 'onPress'>;
    readonly reducedMotion: boolean;
    readonly delayMs?: number;
    readonly onRestore: () => void;
  }) => number;
  /** Flushes any pending timer-delayed `onPress` immediately (e.g. unmount or `resetKey` change). */
  readonly flushPending: (options?: { readonly allowRestore?: boolean }) => void;
  /** Cancels any active/pending removal without invoking a timer-delayed `onPress`. */
  readonly cancel: () => void;
}

/**
 * Pure lifecycle runner for `'removing'` swipe actions:
 * - Monotonically increasing tokens so a stale async failure can never restore a newer removal.
 * - Restores cleanly when `onPress` returns `false`, throws, or returns a Promise resolving to `false` / rejecting.
 * - Flushes any pending timer-delayed `onPress` on unmount or `resetKey` change so committed actions are never dropped.
 */
export function createSwipeRemovalRunner(): SwipeRemovalRunner {
  let seq = 0;
  let activeToken = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: {
    readonly token: number;
    readonly action: Pick<SwipeableRowAction, 'onPress'>;
    readonly onRestore: () => void;
  } | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const runPending = (allowRestore: boolean) => {
    clearTimer();
    const current = pending;
    pending = null;
    if (!current) return;

    const triggerRestoreIfCurrent = () => {
      if (!allowRestore || activeToken !== current.token) return;
      activeToken = 0;
      current.onRestore();
    };

    try {
      const result = current.action.onPress();
      if (result === false) {
        triggerRestoreIfCurrent();
        return;
      }
      if (
        result !== null &&
        result !== undefined &&
        typeof result === 'object' &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        void Promise.resolve(result).then(
          (resolved) => {
            if (resolved === false) {
              triggerRestoreIfCurrent();
            }
          },
          () => {
            triggerRestoreIfCurrent();
          },
        );
      }
    } catch {
      triggerRestoreIfCurrent();
    }
  };

  return {
    isActive: () => activeToken !== 0,
    activeToken: () => activeToken,

    start({ action, reducedMotion, delayMs = REMOVING_FALLBACK_MS, onRestore }) {
      clearTimer();
      const token = ++seq;
      activeToken = token;
      pending = { token, action, onRestore };
      if (reducedMotion) {
        runPending(true);
      } else {
        timer = setTimeout(() => runPending(true), delayMs);
      }
      return token;
    },

    flushPending(options) {
      const allowRestore = options?.allowRestore ?? false;
      if (!allowRestore) {
        activeToken = 0;
      }
      if (pending !== null) {
        runPending(allowRestore);
      } else {
        clearTimer();
      }
    },

    cancel() {
      clearTimer();
      pending = null;
      activeToken = 0;
    },
  };
}

const SWIPE_IGNORE_SELECTOR =
  '.swipeable-row-tray, [data-swipe-ignore], input, textarea, select, [contenteditable="true"]';

const REMOVING_FALLBACK_MS = 220;
const SETTLING_FALLBACK_MS = 260;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as { current: T | null }).current = value;
  }
}

export interface SwipeableRowProps extends Omit<HTMLAttributes<HTMLElement>, 'children'> {
  readonly children: ReactNode;
  /** Semantic root element. Use `'tr'` for virtualized table rows so `<tr role="row">` + `<td role="cell">` stays intact. */
  readonly as?: 'div' | 'li' | 'tr';
  /** Optional ref to the underlying DOM element (useful for `@tanstack/react-virtual`'s `measureElement`). */
  readonly containerRef?: Ref<HTMLElement>;
  /** Stable identifier for single-open-row coordination inside `SwipeableListProvider`. Defaults to a generated ID. */
  readonly rowId?: string;
  /** Actions revealed when swiping left (anchored on the right edge), listed inner to outer. */
  readonly leftActions?: readonly SwipeableRowAction[];
  /** Actions revealed when swiping right (anchored on the left edge), listed outer to inner. */
  readonly rightActions?: readonly SwipeableRowAction[];
  /** Width in CSS pixels of each tray button (default 68px). */
  readonly actionWidth?: number;
  /** Allow full-swipe commit on the left side (default true). */
  readonly enableFullSwipeLeft?: boolean;
  /** Allow full-swipe commit on the right side (default true). */
  readonly enableFullSwipeRight?: boolean;
  /** Which left action full-swipe commits: `'first'` (`leftActions[0]`) or `'outer-edge'` (last action, stretching past tray). */
  readonly fullSwipeLeftTarget?: SwipeFullTarget;
  /** Which right action full-swipe commits: `'first'` or `'outer-edge'`. */
  readonly fullSwipeRightTarget?: SwipeFullTarget;
  /** Controlled resting open side (`'left' | 'right' | null`). Omit to use `SwipeableListProvider` or internal state. */
  readonly openSide?: SwipeSide | null;
  /** Called whenever the resting open side changes. */
  readonly onOpenSideChange?: (side: SwipeSide | null) => void;
  /** Enable/disable touch swipe gestures (e.g. `enabled={!selection.touchMode}`). Defaults to true. */
  readonly enabled?: boolean;
  /** Optional Reduced Motion override; defaults to system `prefers-reduced-motion`. */
  readonly reduceMotion?: boolean;
  /** Identity/version key: changing it resets any in-flight removing/open state cleanly (e.g. Undo or virtual row reuse). */
  readonly resetKey?: string | number;
  /** Symmetric viewport-edge bezel exclusion width in CSS pixels (default 24px). */
  readonly edgeBezelWidth?: number;
  /** Optional extra class applied to the sliding foreground wrapper (non-`tr` modes). */
  readonly foregroundClassName?: string;
  /** Optional test ID applied to the root element. */
  readonly testID?: string;
  /** Optional test ID applied to the action tray backdrop. */
  readonly trayTestID?: string;
}

export const SwipeableRow = forwardRef<SwipeableRowHandle, SwipeableRowProps>(function SwipeableRow(
  {
    children,
    as = 'div',
    containerRef,
    rowId,
    leftActions = [],
    rightActions = [],
    actionWidth = SWIPE_DEFAULT_ACTION_WIDTH,
    enableFullSwipeLeft = true,
    enableFullSwipeRight = true,
    fullSwipeLeftTarget = 'first',
    fullSwipeRightTarget = 'first',
    openSide,
    onOpenSideChange,
    enabled = true,
    reduceMotion,
    resetKey,
    edgeBezelWidth = SWIPE_WEB_EDGE_BEZEL_EXCLUSION,
    foregroundClassName,
    testID,
    trayTestID,
    className,
    style,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onClickCapture,
    onContextMenu,
    ...restProps
  },
  ref,
) {
  const generatedId = useId();
  const effectiveRowId = rowId ?? generatedId;
  const listContext = useSwipeableList();

  const isControlled = openSide !== undefined;
  const [internalOpenSide, setInternalOpenSide] = useState<SwipeSide | null>(null);
  const effectiveOpenSide: SwipeSide | null = isControlled
    ? openSide
    : listContext
      ? listContext.openRowId === effectiveRowId
        ? listContext.openSide
        : null
      : internalOpenSide;

  const leftTrayWidth = leftActions.length * actionWidth;
  const rightTrayWidth = rightActions.length * actionWidth;
  const hasAnyActions = leftActions.length > 0 || rightActions.length > 0;
  const swipeEnabled = enabled && hasAnyActions;

  const leftPrimaryIndex = resolvePrimaryActionIndex(
    'left',
    leftActions.length,
    fullSwipeLeftTarget,
  );
  const rightPrimaryIndex = resolvePrimaryActionIndex(
    'right',
    rightActions.length,
    fullSwipeRightTarget,
  );
  const leftPrimary = leftPrimaryIndex >= 0 ? (leftActions[leftPrimaryIndex] ?? null) : null;
  const rightPrimary = rightPrimaryIndex >= 0 ? (rightActions[rightPrimaryIndex] ?? null) : null;
  const canFullSwipeLeft = enableFullSwipeLeft && leftPrimary !== null && !leftPrimary.disabled;
  const canFullSwipeRight = enableFullSwipeRight && rightPrimary !== null && !rightPrimary.disabled;
  const leftPrimaryKind = resolveSwipeActionKind(leftPrimary?.kind);
  const rightPrimaryKind = resolveSwipeActionKind(rightPrimary?.kind);

  const restingOffset =
    effectiveOpenSide === 'left'
      ? -leftTrayWidth
      : effectiveOpenSide === 'right'
        ? rightTrayWidth
        : 0;

  const [dragState, setDragState] = useState<'idle' | 'dragging' | 'settling' | 'removing'>('idle');
  const [activeSide, setActiveSide] = useState<SwipeSide | null>(effectiveOpenSide);
  const [armedSide, setArmedSide] = useState<SwipeSide | null>(null);
  const [removingDisplay, setRemovingDisplay] = useState<{
    readonly side: SwipeSide;
    readonly action: SwipeableRowAction;
  } | null>(null);

  const rootElRef = useRef<HTMLElement | null>(null);
  const trackerRef = useRef<SwipePointerTracker | null>(null);
  if (!trackerRef.current) {
    trackerRef.current = createSwipePointerTracker();
  }
  const removalRunnerRef = useRef<SwipeRemovalRunner | null>(null);
  if (!removalRunnerRef.current) {
    removalRunnerRef.current = createSwipeRemovalRunner();
  }
  const currentOffsetRef = useRef<number>(restingOffset);
  const settlingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapCloseRef = useRef<{
    readonly pointerId: number;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const mountedRef = useRef(true);

  const latestRef = useRef({
    swipeEnabled,
    effectiveOpenSide,
    restingOffset,
    leftTrayWidth,
    rightTrayWidth,
    canFullSwipeLeft,
    canFullSwipeRight,
    leftPrimary,
    rightPrimary,
    leftPrimaryKind,
    rightPrimaryKind,
    edgeBezelWidth,
    reduceMotion,
    isControlled,
    effectiveRowId,
    listContext,
    onOpenSideChange,
  });
  latestRef.current = {
    swipeEnabled,
    effectiveOpenSide,
    restingOffset,
    leftTrayWidth,
    rightTrayWidth,
    canFullSwipeLeft,
    canFullSwipeRight,
    leftPrimary,
    rightPrimary,
    leftPrimaryKind,
    rightPrimaryKind,
    edgeBezelWidth,
    reduceMotion,
    isControlled,
    effectiveRowId,
    listContext,
    onOpenSideChange,
  };

  const setRootNode = useCallback(
    (node: HTMLElement | null) => {
      rootElRef.current = node;
      assignRef(containerRef, node);
    },
    [containerRef],
  );

  const clearTimers = useCallback(() => {
    if (settlingTimerRef.current !== null) {
      clearTimeout(settlingTimerRef.current);
      settlingTimerRef.current = null;
    }
  }, []);

  const applyVisualOffset = useCallback((offset: number) => {
    currentOffsetRef.current = offset;
    const el = rootElRef.current;
    if (!el) return;
    el.style.setProperty('--swipe-x', `${offset}px`);
    el.style.setProperty('--swipe-reveal-width', `${Math.abs(offset)}px`);
  }, []);

  const updateOpenSide = useCallback((nextSide: SwipeSide | null) => {
    const latest = latestRef.current;
    if (!latest.isControlled) {
      if (latest.listContext) {
        latest.listContext.setOpenRow(latest.effectiveRowId, nextSide);
      } else {
        setInternalOpenSide(nextSide);
      }
    }
    latest.onOpenSideChange?.(nextSide);
  }, []);

  const settleToOffset = useCallback(
    (targetOffset: number, nextSide: SwipeSide | null) => {
      clearTimers();
      const reduced = latestRef.current.reduceMotion ?? prefersReducedMotion();
      if (reduced || Math.abs(currentOffsetRef.current - targetOffset) < 0.5) {
        if (rootElRef.current) rootElRef.current.dataset.swipeState = 'idle';
        applyVisualOffset(targetOffset);
        setDragState('idle');
        setActiveSide(nextSide);
        return;
      }
      if (rootElRef.current) rootElRef.current.dataset.swipeState = 'settling';
      setDragState('settling');
      applyVisualOffset(targetOffset);
      settlingTimerRef.current = setTimeout(() => {
        settlingTimerRef.current = null;
        if (!mountedRef.current || trackerRef.current?.isSwiping()) return;
        setDragState('idle');
        if (targetOffset === 0) {
          setActiveSide(null);
        }
      }, SETTLING_FALLBACK_MS);
    },
    [applyVisualOffset, clearTimers],
  );

  const closeRow = useCallback(() => {
    if (removalRunnerRef.current?.isActive()) return;
    trackerRef.current?.reset();
    setArmedSide(null);
    updateOpenSide(null);
    settleToOffset(0, null);
  }, [settleToOffset, updateOpenSide]);

  const restoreRow = useCallback(() => {
    clearTimers();
    removalRunnerRef.current?.cancel();
    trackerRef.current?.reset();
    setRemovingDisplay(null);
    setArmedSide(null);
    updateOpenSide(null);
    settleToOffset(0, null);
  }, [clearTimers, settleToOffset, updateOpenSide]);

  const cancelActiveDrag = useCallback(() => {
    swallowNextWindowClick();
    setArmedSide(null);
    const fallbackOffset = latestRef.current.restingOffset;
    settleToOffset(fallbackOffset, latestRef.current.effectiveOpenSide);
  }, [settleToOffset]);

  useImperativeHandle(
    ref,
    () => ({
      close: closeRow,
      restore: restoreRow,
    }),
    [closeRow, restoreRow],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimers();
      // Flush any timer-pending removing onPress immediately so committed actions are never lost on unmount.
      removalRunnerRef.current?.flushPending({ allowRestore: false });
    };
  }, [clearTimers]);

  // If swipe becomes disabled (e.g. touch multi-select activates while a finger is down or tray is open),
  // abort any active gesture and close any open tray immediately.
  useEffect(() => {
    if (swipeEnabled || removalRunnerRef.current?.isActive()) return;
    const wasSwiping = trackerRef.current?.abort() ?? false;
    if (wasSwiping || effectiveOpenSide !== null || Math.abs(currentOffsetRef.current) > 0.5) {
      setArmedSide(null);
      updateOpenSide(null);
      settleToOffset(0, null);
    }
  }, [effectiveOpenSide, settleToOffset, swipeEnabled, updateOpenSide]);

  // Reset cleanly whenever `resetKey` changes (e.g. Undo restore or recycled virtual row).
  const prevResetKeyRef = useRef(resetKey);
  useLayoutEffect(() => {
    if (Object.is(prevResetKeyRef.current, resetKey)) return;
    prevResetKeyRef.current = resetKey;
    clearTimers();
    removalRunnerRef.current?.flushPending({ allowRestore: false });
    trackerRef.current?.reset();
    applyVisualOffset(0);
    setDragState('idle');
    setRemovingDisplay(null);
    setArmedSide(null);
    setActiveSide(null);
    if (!latestRef.current.isControlled) {
      if (latestRef.current.listContext) {
        latestRef.current.listContext.setOpenRow(latestRef.current.effectiveRowId, null);
      } else {
        setInternalOpenSide(null);
      }
    }
  }, [applyVisualOffset, clearTimers, resetKey]);

  // Sync visual offset when controlled/context openSide changes externally (e.g. sibling opened, scroll close).
  useLayoutEffect(() => {
    if (trackerRef.current?.isSwiping() || removalRunnerRef.current?.isActive()) return;
    if (Math.abs(currentOffsetRef.current - restingOffset) < 0.5) {
      if (effectiveOpenSide === null && dragState === 'idle') {
        setActiveSide(null);
      } else if (effectiveOpenSide !== null) {
        setActiveSide(effectiveOpenSide);
      }
      return;
    }
    if (effectiveOpenSide !== null) {
      setActiveSide(effectiveOpenSide);
    }
    settleToOffset(restingOffset, effectiveOpenSide);
  }, [dragState, effectiveOpenSide, restingOffset, settleToOffset]);

  // When used standalone (without SwipeableListProvider), still close on scroll or outside tap while open.
  useEffect(() => {
    if (listContext || effectiveOpenSide === null || typeof window === 'undefined') return;

    const handleScroll = () => closeRow();
    const handlePointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && rootElRef.current?.contains(target)) return;
      swallowNextWindowClick();
      closeRow();
    };

    window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    document.addEventListener('pointerdown', handlePointerDown, { capture: true });
    return () => {
      window.removeEventListener('scroll', handleScroll, { capture: true });
      document.removeEventListener('pointerdown', handlePointerDown, { capture: true });
    };
  }, [closeRow, effectiveOpenSide, listContext]);

  const invokeAction = useCallback(
    (action: SwipeableRowAction, side: SwipeSide, explicitExitTarget?: number) => {
      const runner = removalRunnerRef.current;
      if (action.disabled || !runner || runner.isActive()) return;
      const kind = resolveSwipeActionKind(action.kind);

      if (kind !== 'removing') {
        setArmedSide(null);
        updateOpenSide(null);
        settleToOffset(0, null);
        void action.onPress();
        return;
      }

      clearTimers();
      setArmedSide(null);
      setActiveSide(side);
      setRemovingDisplay({ side, action });
      updateOpenSide(null);

      const reduced = latestRef.current.reduceMotion ?? prefersReducedMotion();
      const measuredWidth =
        rootElRef.current?.getBoundingClientRect().width ?? SWIPE_DEFAULT_ROW_WIDTH;
      const exitTarget = explicitExitTarget ?? computeRemovingExitTarget(side, measuredWidth);

      if (rootElRef.current) rootElRef.current.dataset.swipeState = 'removing';
      setDragState('removing');
      applyVisualOffset(exitTarget);

      runner.start({
        action,
        reducedMotion: reduced,
        delayMs: REMOVING_FALLBACK_MS,
        onRestore: () => {
          if (mountedRef.current) restoreRow();
        },
      });
    },
    [applyVisualOffset, clearTimers, restoreRow, settleToOffset, updateOpenSide],
  );

  const buildTrackerConfig = useCallback((): SwipeTrackerConfig => {
    const latest = latestRef.current;
    const measuredWidth =
      rootElRef.current?.getBoundingClientRect().width ?? SWIPE_DEFAULT_ROW_WIDTH;
    const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : measuredWidth;
    return {
      enabled: latest.swipeEnabled && !removalRunnerRef.current?.isActive(),
      startOffset: currentOffsetRef.current,
      leftTrayWidth: latest.leftTrayWidth,
      rightTrayWidth: latest.rightTrayWidth,
      rowWidth: measuredWidth > 0 ? measuredWidth : SWIPE_DEFAULT_ROW_WIDTH,
      viewportWidth,
      edgeBezelWidth: latest.edgeBezelWidth,
      canFullSwipeLeft: latest.canFullSwipeLeft,
      canFullSwipeRight: latest.canFullSwipeRight,
      leftPrimaryKind: latest.leftPrimaryKind,
      rightPrimaryKind: latest.rightPrimaryKind,
    };
  }, []);

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      onPointerDown?.(event);
      if (event.defaultPrevented || removalRunnerRef.current?.isActive()) return;
      if (!event.isPrimary) {
        tapCloseRef.current = null;
        if (trackerRef.current?.abort()) {
          cancelActiveDrag();
        }
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (latestRef.current.effectiveOpenSide !== null && !target?.closest('.swipeable-row-tray')) {
        tapCloseRef.current = {
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
        };
      } else {
        tapCloseRef.current = null;
      }
      if (target?.closest(SWIPE_IGNORE_SELECTOR)) return;

      trackerRef.current?.pointerDown(
        {
          pointerId: event.pointerId,
          pointerType: event.pointerType,
          isPrimary: event.isPrimary,
          clientX: event.clientX,
          clientY: event.clientY,
          timeStamp: event.timeStamp,
        },
        buildTrackerConfig(),
      );
    },
    [buildTrackerConfig, cancelActiveDrag, onPointerDown],
  );

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      onPointerMove?.(event);
      if (
        tapCloseRef.current &&
        tapCloseRef.current.pointerId === event.pointerId &&
        Math.hypot(event.clientX - tapCloseRef.current.x, event.clientY - tapCloseRef.current.y) >
          SWIPE_ACTIVE_OFFSET_X
      ) {
        tapCloseRef.current = null;
      }
      const step = trackerRef.current?.pointerMove(
        {
          pointerId: event.pointerId,
          pointerType: event.pointerType,
          isPrimary: event.isPrimary,
          clientX: event.clientX,
          clientY: event.clientY,
          timeStamp: event.timeStamp,
        },
        buildTrackerConfig(),
      );
      if (!step) return;

      if (step.cancelled) {
        cancelActiveDrag();
        return;
      }

      if (step.lockedJustNow) {
        clearTimers();
        setDragState('dragging');
        const list = latestRef.current.listContext;
        if (
          list &&
          list.openRowId !== null &&
          list.openRowId !== latestRef.current.effectiveRowId
        ) {
          list.closeAll();
        }
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic/detached pointers may not support capture.
        }
      }

      applyVisualOffset(step.visualOffset);
      setActiveSide((prev) => (prev === step.activeSide ? prev : step.activeSide));
      setArmedSide((prev) => (prev === step.armedSide ? prev : step.armedSide));
    },
    [applyVisualOffset, buildTrackerConfig, cancelActiveDrag, clearTimers, onPointerMove],
  );

  const handlePointerUp = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      onPointerUp?.(event);
      const pendingTapClose =
        tapCloseRef.current?.pointerId === event.pointerId ? tapCloseRef.current : null;
      if (pendingTapClose) {
        tapCloseRef.current = null;
      }
      const release = trackerRef.current?.pointerUp(
        {
          pointerId: event.pointerId,
          pointerType: event.pointerType,
          isPrimary: event.isPrimary,
          clientX: event.clientX,
          clientY: event.clientY,
          timeStamp: event.timeStamp,
        },
        buildTrackerConfig(),
      );
      if (!release) {
        if (dragState === 'dragging') {
          cancelActiveDrag();
          return;
        }
        if (
          pendingTapClose &&
          Math.hypot(event.clientX - pendingTapClose.x, event.clientY - pendingTapClose.y) <=
            SWIPE_ACTIVE_OFFSET_X &&
          latestRef.current.effectiveOpenSide !== null &&
          !removalRunnerRef.current?.isActive()
        ) {
          swallowNextWindowClick();
          closeRow();
        }
        return;
      }

      swallowNextWindowClick();
      setArmedSide(null);

      if (release.outcome === 'commit' && release.commitSide !== null) {
        const primary =
          release.commitSide === 'left'
            ? latestRef.current.leftPrimary
            : latestRef.current.rightPrimary;
        if (primary && !primary.disabled) {
          invokeAction(primary, release.commitSide, release.targetOffset);
          return;
        }
        updateOpenSide(null);
        settleToOffset(0, null);
        return;
      }

      if (release.outcome === 'open' && release.nextOpenSide !== null) {
        setActiveSide(release.nextOpenSide);
        updateOpenSide(release.nextOpenSide);
        settleToOffset(release.targetOffset, release.nextOpenSide);
        return;
      }

      updateOpenSide(null);
      settleToOffset(0, null);
    },
    [
      buildTrackerConfig,
      cancelActiveDrag,
      closeRow,
      dragState,
      invokeAction,
      onPointerUp,
      settleToOffset,
      updateOpenSide,
    ],
  );

  const handlePointerCancel = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      onPointerCancel?.(event);
      if (tapCloseRef.current?.pointerId === event.pointerId) {
        tapCloseRef.current = null;
      }
      const wasSwiping = trackerRef.current?.pointerCancel(event.pointerId) ?? false;
      if (!wasSwiping) return;
      cancelActiveDrag();
    },
    [cancelActiveDrag, onPointerCancel],
  );

  const handleClickCapture = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('.swipeable-row-tray')) {
        return;
      }
      if (latestRef.current.effectiveOpenSide !== null && !removalRunnerRef.current?.isActive()) {
        event.preventDefault();
        event.stopPropagation();
        closeRow();
        return;
      }
      onClickCapture?.(event);
    },
    [closeRow, onClickCapture],
  );

  const handleContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (trackerRef.current?.isSwiping()) {
        event.preventDefault();
        return;
      }
      onContextMenu?.(event);
    },
    [onContextMenu],
  );

  const displayedSide = removingDisplay?.side ?? activeSide ?? effectiveOpenSide;
  const visibleActions =
    displayedSide === 'left'
      ? leftActions
      : displayedSide === 'right'
        ? rightActions
        : leftActions.length > 0
          ? leftActions
          : rightActions;
  const displayedTraySide: SwipeSide = displayedSide ?? (leftActions.length > 0 ? 'left' : 'right');
  const isTrayOpen = effectiveOpenSide !== null && removingDisplay === null && armedSide === null;
  const isTrayVisible =
    displayedSide !== null && (visibleActions.length > 0 || removingDisplay !== null);

  const fullBleedFill: { readonly side: SwipeSide; readonly action: SwipeableRowAction } | null =
    removingDisplay ??
    (armedSide !== null
      ? (() => {
          const primary = armedSide === 'left' ? leftPrimary : rightPrimary;
          return primary ? { side: armedSide, action: primary } : null;
        })()
      : null);

  const useOuterEdgeLayout =
    fullBleedFill === null &&
    ((displayedTraySide === 'left' &&
      fullSwipeLeftTarget === 'outer-edge' &&
      leftActions.length > 1) ||
      (displayedTraySide === 'right' &&
        fullSwipeRightTarget === 'outer-edge' &&
        rightActions.length > 1));

  const primaryIndexForDisplayedSide =
    displayedTraySide === 'left' ? leftPrimaryIndex : rightPrimaryIndex;

  const backdropAction =
    fullBleedFill?.action ??
    (displayedTraySide === 'left'
      ? useOuterEdgeLayout
        ? leftPrimary
        : leftActions[0]
      : rightActions[rightActions.length - 1]);
  const backdropTone: SwipeActionTone = backdropAction?.tone ?? 'neutral';

  const liveOffset =
    dragState === 'idle' &&
    !trackerRef.current?.isSwiping() &&
    !removalRunnerRef.current?.isActive()
      ? restingOffset
      : currentOffsetRef.current;

  const trayWidthPx = displayedTraySide === 'left' ? leftTrayWidth : rightTrayWidth;
  const rootStyle: CSSProperties = {
    ...style,
    '--swipe-x': `${liveOffset}px`,
    '--swipe-reveal-width': `${Math.abs(liveOffset)}px`,
    '--swipe-action-width': `${actionWidth}px`,
    '--swipe-tray-width': `${trayWidthPx}px`,
  } as CSSProperties;

  const trayElement = isTrayVisible ? (
    <div
      className="swipeable-row-tray"
      data-testid={trayTestID}
      data-tray-side={displayedTraySide}
      data-tray-visible="true"
      data-tray-interactive={isTrayOpen ? 'true' : 'false'}
      data-outer-edge={useOuterEdgeLayout ? 'true' : undefined}
      data-backdrop-tone={backdropTone}
      aria-hidden={!isTrayOpen}
    >
      {fullBleedFill !== null ? (
        <div
          className="swipeable-row-commit-fill"
          data-commit-side={fullBleedFill.side}
          data-tone={fullBleedFill.action.tone ?? 'neutral'}
          data-testid={
            fullBleedFill.action.testID ? `${fullBleedFill.action.testID}-commit` : undefined
          }
        >
          {fullBleedFill.action.icon && (
            <span className="swipeable-row-action-icon" aria-hidden="true">
              {fullBleedFill.action.icon}
            </span>
          )}
          <span className="swipeable-row-action-label">{fullBleedFill.action.label}</span>
        </div>
      ) : (
        visibleActions.map((action, index) => {
          const isOuterPrimary = useOuterEdgeLayout && index === primaryIndexForDisplayedSide;
          const isOuterSecondary = useOuterEdgeLayout && index !== primaryIndexForDisplayedSide;
          return (
            <button
              key={action.key}
              type="button"
              className="swipeable-row-action"
              data-swipe-action={action.key}
              data-tone={action.tone ?? 'neutral'}
              data-outer-primary={isOuterPrimary ? 'true' : undefined}
              data-outer-secondary={isOuterSecondary ? 'true' : undefined}
              data-testid={action.testID}
              disabled={action.disabled}
              tabIndex={isTrayOpen ? 0 : -1}
              aria-label={action.ariaLabel ?? action.label}
              onClick={(event) => {
                event.stopPropagation();
                invokeAction(action, displayedTraySide);
              }}
            >
              {action.icon && (
                <span className="swipeable-row-action-icon" aria-hidden="true">
                  {action.icon}
                </span>
              )}
              <span className="swipeable-row-action-label">
                {action.shortLabel ?? action.label}
              </span>
            </button>
          );
        })
      )}
    </div>
  ) : null;

  const rootClassName = ['swipeable-row', as === 'tr' ? 'swipeable-row--tr' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  const sharedRootProps = {
    ...restProps,
    ref: setRootNode as Ref<never>,
    className: rootClassName,
    style: rootStyle,
    'data-testid': testID,
    'data-swipe-row-id': effectiveRowId,
    'data-swipe-enabled': swipeEnabled ? 'true' : 'false',
    'data-swipe-state': dragState,
    'data-swipe-side': displayedSide ?? undefined,
    'data-swipe-open': effectiveOpenSide ?? undefined,
    'data-swipe-armed': armedSide ?? undefined,
    'data-swipe-reduce-motion': reduceMotion ? 'true' : undefined,
    onPointerDown: handlePointerDown,
    onPointerMove: handlePointerMove,
    onPointerUp: handlePointerUp,
    onPointerCancel: handlePointerCancel,
    onClickCapture: handleClickCapture,
    onContextMenu: handleContextMenu,
  };

  if (as === 'tr') {
    return (
      <tr {...(sharedRootProps as HTMLAttributes<HTMLTableRowElement>)}>
        <td className="swipeable-row-tray-cell" aria-hidden={!isTrayOpen}>
          {trayElement}
        </td>
        {children}
      </tr>
    );
  }

  const foregroundClass = ['swipeable-row-foreground', foregroundClassName ?? '']
    .filter(Boolean)
    .join(' ');

  if (as === 'li') {
    return (
      <li {...(sharedRootProps as HTMLAttributes<HTMLLIElement>)}>
        {trayElement}
        <div className={foregroundClass}>{children}</div>
      </li>
    );
  }

  return (
    <div {...(sharedRootProps as HTMLAttributes<HTMLDivElement>)}>
      {trayElement}
      <div className={foregroundClass}>{children}</div>
    </div>
  );
});
