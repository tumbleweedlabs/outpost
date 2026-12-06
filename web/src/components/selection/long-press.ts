/** How long a touch pointer must rest before entering multi-select mode. */
export const LONG_PRESS_MS = 500;

/** How far a finger may drift (in CSS pixels) before a press becomes a scroll or swipe. */
export const LONG_PRESS_SLOP_PX = 10;

export interface LongPressPointerInput {
  pointerId: number;
  pointerType: string;
  isPrimary: boolean;
  clientX: number;
  clientY: number;
}

export interface LongPressOptions {
  delayMs?: number;
  slopPx?: number;
  onLongPress: (id: string) => void;
  /** Called in browser environments when a hold ends so the trailing click is dropped. */
  onSwallowWindowClick?: () => void;
}

export interface LongPressController {
  pointerDown: (id: string, event: LongPressPointerInput) => void;
  /** Returns `true` when pointer drift crossed `slopPx` and cancelled a pending press. */
  pointerMove: (event: LongPressPointerInput) => boolean;
  /** Returns `true` when the ended pointer had already triggered a long-press. */
  pointerUp: (pointerId: number) => boolean;
  pointerCancel: (pointerId: number) => void;
  /** True while the active gesture has already fired its long-press callback. */
  isHeld: () => boolean;
  /** Returns `true` once for the trailing click after a long-press, then clears it. */
  consumeSwallowClick: () => boolean;
  cancel: () => void;
}

interface PendingPress {
  id: string;
  pointerId: number;
  x: number;
  y: number;
  mode: 'pending' | 'cancelled' | 'held';
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Drops the synthetic click that follows a touch long-press, even if the
 * selection bar shifts the layout under the finger. Clears on the next
 * pointerdown or after a brief safety window so an unclicked lift never eats a
 * later tap.
 */
export function swallowNextWindowClick(): void {
  if (typeof window === 'undefined') return;
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    done();
  };
  const done = () => {
    window.removeEventListener('click', swallow, true);
    window.removeEventListener('pointerdown', done, true);
    clearTimeout(safetyTimer);
  };
  const safetyTimer = setTimeout(done, 1000);
  window.addEventListener('click', swallow, true);
  window.addEventListener('pointerdown', done, true);
}

/**
 * Pure touch long-press state machine. Ignores mouse pointers and secondary
 * touch points, cancels immediately when movement exceeds `slopPx` (so scrolls
 * and Mail horizontal swipes work unimpeded), and marks held gestures so the
 * trailing click and contextmenu are suppressed.
 */
export function createLongPressController(options: LongPressOptions): LongPressController {
  const delayMs = options.delayMs ?? LONG_PRESS_MS;
  const slopPx = options.slopPx ?? LONG_PRESS_SLOP_PX;
  let active: PendingPress | null = null;
  let swallowPending = false;

  function clearTimer(press: PendingPress | null) {
    if (press?.timer !== undefined) {
      clearTimeout(press.timer);
      press.timer = undefined;
    }
  }

  function cancel() {
    clearTimer(active);
    active = null;
    swallowPending = false;
  }

  return {
    pointerDown(id, event) {
      // Only primary non-mouse pointers trigger long-press.
      if (event.pointerType === 'mouse') return;
      if (!event.isPrimary) {
        // A second finger (e.g. pinch-zoom) cancels any pending long-press.
        if (active && active.mode === 'pending') {
          clearTimer(active);
          active.mode = 'cancelled';
        }
        return;
      }
      clearTimer(active);
      swallowPending = false;
      const press: PendingPress = {
        id,
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        mode: 'pending',
        timer: undefined,
      };
      press.timer = setTimeout(() => {
        if (active !== press || press.mode !== 'pending') return;
        press.timer = undefined;
        press.mode = 'held';
        swallowPending = true;
        options.onLongPress(press.id);
      }, delayMs);
      active = press;
    },

    pointerMove(event) {
      if (!active || active.pointerId !== event.pointerId) return false;
      if (active.mode !== 'pending') return false;
      const dx = event.clientX - active.x;
      const dy = event.clientY - active.y;
      if (Math.hypot(dx, dy) > slopPx) {
        clearTimer(active);
        active.mode = 'cancelled';
        return true;
      }
      return false;
    },

    pointerUp(pointerId) {
      if (!active || active.pointerId !== pointerId) return false;
      const wasHeld = active.mode === 'held';
      clearTimer(active);
      active = null;
      if (wasHeld) {
        if (options.onSwallowWindowClick) {
          swallowPending = false;
          options.onSwallowWindowClick();
        } else {
          swallowPending = true;
        }
      }
      return wasHeld;
    },

    pointerCancel(pointerId) {
      if (!active || active.pointerId !== pointerId) return;
      clearTimer(active);
      active = null;
    },

    isHeld() {
      return active?.mode === 'held';
    },

    consumeSwallowClick() {
      if (!swallowPending) return false;
      swallowPending = false;
      return true;
    },

    cancel,
  };
}
