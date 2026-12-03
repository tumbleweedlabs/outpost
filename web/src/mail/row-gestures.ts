import { useRef, type MouseEvent, type PointerEvent } from 'react';

/** How far a row travels, as a share of its width, before letting go archives it. */
const SWIPE_FRACTION = 0.35;
/** How long a finger rests on a row before it starts selecting. */
const LONG_PRESS_MS = 500;
/** How far a finger may drift before a press becomes a swipe or a scroll. */
const SLOP_PX = 10;

interface Gesture {
  id: string;
  pointerID: number;
  element: HTMLElement;
  x: number;
  y: number;
  dx: number;
  mode: 'pending' | 'swipe' | 'scroll' | 'held';
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Drops the click that ends a hold or a swipe, wherever it lands: holding
 * starts selecting, which slides the selection bar in under the finger. The
 * next press clears it when no click came.
 */
function swallowNextClick() {
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    done();
  };
  const done = () => {
    window.removeEventListener('click', swallow, true);
    window.removeEventListener('pointerdown', done, true);
  };
  window.addEventListener('click', swallow, true);
  window.addEventListener('pointerdown', done, true);
}

/**
 * Touch gestures on the message list: swipe a row left to archive it, and
 * press and hold to start selecting. A mouse gets neither; it has the row's
 * checkbox and buttons. The row being swiped follows the finger through
 * `--mail-swipe`, and `data-swipe="armed"` says letting go archives it.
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

  function reset(element: HTMLElement) {
    element.style.removeProperty('--mail-swipe');
    delete element.dataset.swipe;
  }

  function end(event: PointerEvent<HTMLElement>, commit: boolean) {
    const current = gesture.current;
    if (!current || current.pointerID !== event.pointerId) return;
    clearTimeout(current.timer);
    gesture.current = null;
    if (current.mode === 'held' || current.mode === 'swipe') swallowNextClick();
    if (current.mode === 'swipe') {
      const armed = -current.dx > current.element.offsetWidth * SWIPE_FRACTION;
      reset(current.element);
      if (commit && armed) onSwipe(current.id);
    }
  }

  return (id: string, canSwipe: boolean) => {
    if (!enabled) return {};
    return {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (event.pointerType === 'mouse' || !event.isPrimary) return;
        const element = event.currentTarget;
        const timer = setTimeout(() => {
          if (gesture.current?.mode !== 'pending') return;
          gesture.current.mode = 'held';
          onLongPress(id);
        }, LONG_PRESS_MS);
        gesture.current = { id, pointerID: event.pointerId, element, x: event.clientX, y: event.clientY, dx: 0, mode: 'pending', timer };
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const current = gesture.current;
        if (!current || current.pointerID !== event.pointerId) return;
        const dx = event.clientX - current.x;
        const dy = event.clientY - current.y;
        if (current.mode === 'pending' && Math.hypot(dx, dy) > SLOP_PX) {
          clearTimeout(current.timer);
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
        // A long press on a phone would open the browser's menu too.
        if (gesture.current?.mode === 'held' || gesture.current?.mode === 'swipe') event.preventDefault();
      },
    };
  };
}
