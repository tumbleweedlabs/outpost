import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import type { components } from '../api/schema';
import './reading-split.css';

export type MailLayout = components['schemas']['Preferences']['mail_layout'];

/** Below this viewport width the list and the reader stack, whatever the layout. */
export const STACKED_QUERY = '(width < 768px)';

const KEY_STEP_PX = 16;
const KEY_BIG_STEP_PX = 64;

// Pane limits in rem, matching the clamp() in reading-split.css.
const limits = {
  right_split: { listMin: 16, readerMin: 22 },
  bottom_split: { listMin: 8, readerMin: 10 },
} as const;

type SplitLayout = keyof typeof limits;

function isSplit(layout: MailLayout): layout is SplitLayout {
  return layout === 'right_split' || layout === 'bottom_split';
}

function storageKey(layout: SplitLayout) {
  return `outpost.mail.split.${layout}`;
}

function readStoredSize(layout: SplitLayout): number | null {
  try {
    const value = Number(localStorage.getItem(storageKey(layout)));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function storeSize(layout: SplitLayout, size: number | null) {
  try {
    if (size === null) localStorage.removeItem(storageKey(layout));
    else localStorage.setItem(storageKey(layout), String(Math.round(size)));
  } catch {
    // Browser storage is a convenience; the split still works without it.
  }
}

function remPx() {
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

export function isStackedViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(STACKED_QUERY).matches;
}

function subscribeStacked(onChange: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const media = window.matchMedia(STACKED_QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

/** True below 768 px, where Mail shows one screen at a time. */
export function useStackedViewport(): boolean {
  return useSyncExternalStore(subscribeStacked, isStackedViewport, () => false);
}

/**
 * The Email work surface: a message list and a reader.
 *
 * - `right_split` and `bottom_split` show both panes with a separator the User
 *   can drag, or focus and move with the arrow keys. Sizes are remembered per
 *   layout in this browser.
 * - `list` shows one pane at a time: the list, then the reader once `reading`
 *   is true. Below 768 px every layout behaves this way.
 *
 * Mount anything that belongs beside the list (a conversation view, a docked
 * reply composer) inside `reader`; it fills the pane and gets the pane's height
 * as a size container named `mail-reader`.
 */
export function MailReadingSplit({
  layout,
  reading,
  list,
  reader,
}: {
  layout: MailLayout;
  /** True when the reader has something to show. Drives the stacked flow. */
  reading: boolean;
  list: ReactNode;
  reader: ReactNode;
}) {
  const listID = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const readerRef = useRef<HTMLDivElement>(null);
  const dragOffsetRef = useRef(0);

  const splitLayout = isSplit(layout) ? layout : null;
  const [sizes, setSizes] = useState<Record<SplitLayout, number | null>>(() => ({
    right_split: readStoredSize('right_split'),
    bottom_split: readStoredSize('bottom_split'),
  }));
  const size = splitLayout ? sizes[splitLayout] : null;
  const [metrics, setMetrics] = useState({ extent: 0, list: 0 });
  const [dragging, setDragging] = useState(false);

  const vertical = splitLayout === 'right_split';

  // Track the container and list size so the separator can report its value.
  useEffect(() => {
    const container = containerRef.current;
    const listPane = listRef.current;
    if (!container || !listPane || !splitLayout) return;
    const measure = () => {
      const box = container.getBoundingClientRect();
      const listBox = listPane.getBoundingClientRect();
      setMetrics({
        extent: vertical ? box.width : box.height,
        list: vertical ? listBox.width : listBox.height,
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(listPane);
    return () => observer.disconnect();
  }, [splitLayout, vertical]);

  const clamp = useCallback(
    (value: number) => {
      if (!splitLayout) return value;
      const rem = remPx();
      const min = limits[splitLayout].listMin * rem;
      const max = Math.max(min, metrics.extent - limits[splitLayout].readerMin * rem - 1);
      return Math.min(Math.max(value, min), max);
    },
    [metrics.extent, splitLayout],
  );

  const setSize = useCallback(
    (next: number | null, persist: boolean) => {
      if (!splitLayout) return;
      const value = next === null ? null : clamp(next);
      setSizes((prev) => ({ ...prev, [splitLayout]: value }));
      if (persist) storeSize(splitLayout, value);
    },
    [clamp, splitLayout],
  );

  // In the one-pane flow, move focus with the view: into the reader when a
  // message opens, and back to where the User was in the list when it closes.
  const lastListFocusRef = useRef<HTMLElement | null>(null);
  const wasReadingRef = useRef(reading);
  useLayoutEffect(() => {
    const wasReading = wasReadingRef.current;
    wasReadingRef.current = reading;
    if (wasReading === reading) return;
    if (layout !== 'list' && !isStackedViewport()) return;
    const active = document.activeElement as HTMLElement | null;
    if (reading) {
      if (active && listRef.current?.contains(active)) {
        lastListFocusRef.current = active;
        readerRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    // The reader's content (and the Back button with it) may already be gone,
    // which leaves focus on the body.
    if (!active || active === document.body || readerRef.current?.contains(active)) {
      const previous = lastListFocusRef.current;
      if (previous?.isConnected && listRef.current?.contains(previous)) previous.focus();
      else listRef.current?.focus({ preventScroll: true });
    }
  }, [layout, reading]);

  function pointerPosition(event: PointerEvent<HTMLDivElement>) {
    const box = containerRef.current!.getBoundingClientRect();
    if (!vertical) return event.clientY - box.top;
    const rtl = getComputedStyle(containerRef.current!).direction === 'rtl';
    return rtl ? box.right - event.clientX : event.clientX - box.left;
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !containerRef.current) return;
    event.preventDefault();
    dragOffsetRef.current = pointerPosition(event) - metrics.list;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    setDragging(true);
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    setSize(pointerPosition(event) - dragOffsetRef.current, false);
  }

  function handleLostCapture() {
    setDragging(false);
    if (splitLayout) storeSize(splitLayout, sizes[splitLayout]);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!splitLayout) return;
    const rtl = vertical && containerRef.current && getComputedStyle(containerRef.current).direction === 'rtl';
    const step = event.shiftKey ? KEY_BIG_STEP_PX : KEY_STEP_PX;
    const grow = vertical ? (rtl ? 'ArrowLeft' : 'ArrowRight') : 'ArrowDown';
    const shrink = vertical ? (rtl ? 'ArrowRight' : 'ArrowLeft') : 'ArrowUp';
    // Step from the size just set, even before the resize observer reports it.
    const current = size === null ? metrics.list : clamp(size);
    let next: number | null;
    switch (event.key) {
      case grow: next = current + step; break;
      case shrink: next = current - step; break;
      case 'Home': next = 0; break;
      case 'End': next = Number.MAX_SAFE_INTEGER; break;
      case 'Enter': next = null; break;
      default: return;
    }
    event.preventDefault();
    setSize(next, true);
  }

  const percent = (value: number) => (metrics.extent > 0 ? Math.round((value / metrics.extent) * 100) : 0);
  const rem = typeof document === 'undefined' ? 16 : remPx();
  const style = size === null ? undefined : ({ '--mail-split-size': `${size}px` } as CSSProperties);

  return (
    <div
      ref={containerRef}
      className="mail-split"
      data-testid="mail-split"
      data-layout={layout}
      data-reading={reading ? 'true' : 'false'}
      data-dragging={dragging ? 'true' : undefined}
      style={style}
    >
      <div ref={listRef} id={listID} className="mail-split-pane mail-split-list" tabIndex={-1}>
        {list}
      </div>
      {splitLayout && (
        // A focusable separator is interactive: the WAI-ARIA window splitter pattern.
        <div
          className="mail-split-separator"
          role="separator"
          tabIndex={0}
          aria-label="Resize message list"
          aria-controls={listID}
          aria-orientation={vertical ? 'vertical' : 'horizontal'}
          aria-valuemin={percent(limits[splitLayout].listMin * rem)}
          aria-valuemax={percent(Math.max(0, metrics.extent - limits[splitLayout].readerMin * rem))}
          aria-valuenow={percent(metrics.list)}
          title="Drag to resize. Double-click to reset."
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onLostPointerCapture={handleLostCapture}
          onDoubleClick={() => setSize(null, true)}
          onKeyDown={handleKeyDown}
        />
      )}
      <div ref={readerRef} className="mail-split-pane mail-split-reader" tabIndex={-1}>
        {reader}
      </div>
    </div>
  );
}
