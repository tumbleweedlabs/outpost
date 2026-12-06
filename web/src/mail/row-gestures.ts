import { useEffect, useRef, type MouseEvent, type PointerEvent } from 'react';
import { LONG_PRESS_MS, LONG_PRESS_SLOP_PX, swallowNextWindowClick } from '../components/selection';

/** How far a row travels, as a share of its width, before letting go archives it. */
const SWIPE_FRACTION = 0.35;

interface Gesture {
  id: string;
  pointerID: number;
  element: HTMLElement;
  x: number;
  y: number;
  dx: number;
  mode: 'pending' | 'swipe' | 'scroll' | 'held';
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Touch gestures on the message list: swipe a row left to archive it, and
 * press and hold to enter touch multi-select mode. A mouse gets neither.
 * Movement beyond the slop threshold immediately cancels a pending long-press
 * so vertical scrolling and horizontal swipes work unimpeded. The row being
 * swiped follows the finger through `--mail-swipe`, and `data-swipe="armed"`
 * says letting go archives it.
 */
export function useRowGestures({
  enabled,
  onSwipe,
  onLongPress,
}: {
  enabled: boolean;
  /** Letting go past the threshold. */
  onSwipe: (id: string) => void;
  onLongPress: (id: string) => void;
}) {
  const gesture = useRef<Gesture | null>(null);
  const callbacksRef = useRef({ onSwipe, onLongPress });
  callbacksRef.current = { onSwipe, onLongPress };

  function clearTimer(current: Gesture | null) {
    if (current?.timer !== undefined) {
      clearTimeout(current.timer);
      current.timer = undefined;
    }
  }

  function reset(element: HTMLElement) {
    element.style.removeProperty('--mail-swipe');
    delete element.dataset.swipe;
  }

  useEffect(() => () => {
    const current = gesture.current;
    if (!current) return;
    clearTimer(current);
    reset(current.element);
    gesture.current = null;
  }, []);

  function end(event: PointerEvent<HTMLElement>, commit: boolean) {
    const current = gesture.current;
    if (!current || current.pointerID !== event.pointerId) return;
    clearTimer(current);
    gesture.current = null;
    if (current.mode === 'held' || current.mode === 'swipe') swallowNextWindowClick();
    if (current.mode === 'swipe') {
      const armed = -current.dx > current.element.offsetWidth * SWIPE_FRACTION;
      reset(current.element);
      if (commit && armed) callbacksRef.current.onSwipe(current.id);
    }
  }

  return (id: string, canSwipe: boolean) => {
    if (!enabled) return {};
    return {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (event.pointerType === 'mouse') return;
        if (!event.isPrimary) {
          // A second finger (e.g. pinch-zoom) cancels any pending long-press.
          const current = gesture.current;
          if (current && current.mode === 'pending') {
            clearTimer(current);
            current.mode = 'scroll';
          }
          return;
        }
        clearTimer(gesture.current);
        const element = event.currentTarget;
        const next: Gesture = {
          id,
          pointerID: event.pointerId,
          element,
          x: event.clientX,
          y: event.clientY,
          dx: 0,
          mode: 'pending',
          timer: undefined,
        };
        next.timer = setTimeout(() => {
          if (gesture.current !== next || next.mode !== 'pending') return;
          next.timer = undefined;
          next.mode = 'held';
          callbacksRef.current.onLongPress(id);
        }, LONG_PRESS_MS);
        gesture.current = next;
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const current = gesture.current;
        if (!current || current.pointerID !== event.pointerId) return;
        const dx = event.clientX - current.x;
        const dy = event.clientY - current.y;
        if (current.mode === 'pending' && Math.hypot(dx, dy) > LONG_PRESS_SLOP_PX) {
          clearTimer(current);
          if (canSwipe && dx < 0 && Math.abs(dx) > Math.abs(dy)) {
            current.mode = 'swipe';
            current.element.setPointerCapture(event.pointerId);
          } else {
            current.mode = 'scroll';
          }
        }
        if (current.mode !== 'swipe') return;
        current.dx = Math.min(0, dx);
        current.element.style.setProperty('--mail-swipe', `${current.dx}px`);
        current.element.dataset.swipe = -current.dx > current.element.offsetWidth * SWIPE_FRACTION ? 'armed' : 'moving';
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
        end(event, true);
      },
      onPointerCancel(event: PointerEvent<HTMLElement>) {
        end(event, false);
      },
      onContextMenu(event: MouseEvent<HTMLElement>) {
        // A long press or swipe on a touch screen would open the browser's menu too.
        if (gesture.current?.mode === 'held' || gesture.current?.mode === 'swipe') event.preventDefault();
      },
    };
  };
}
