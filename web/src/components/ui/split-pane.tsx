import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  clampSplitSize,
  readStoredSplitSize,
  splitKeyAction,
  splitPercent,
  writeStoredSplitSize,
  type SplitOrientation,
} from './split-pane-math';
import './split-pane.css';

export type { SplitLimits, SplitOrientation } from './split-pane-math';

function remPx(): number {
  if (typeof document === 'undefined') return 16;
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

function joinClasses(...parts: (string | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

export interface SplitPaneProps {
  /** Axis of the divider: 'vertical' puts panes side by side, 'horizontal' stacks them top/bottom. */
  orientation?: SplitOrientation;
  /** Whether the split divider is active. When false, renders single-pane with no separator. */
  resizable?: boolean;
  /** localStorage key used to persist the chosen primary pane size per Pillar/layout. */
  storageKey?: string;
  /** Minimum primary pane size in rem. */
  minPrimaryRem: number;
  /** Minimum secondary pane size in rem. */
  minSecondaryRem: number;
  /** Default CSS size used before the user resizes (e.g. '20rem', '40%', '22rem'). */
  defaultSize: string;
  /** Accessible name for the focusable separator (role="separator"). */
  separatorLabel: string;
  /** Content rendered in the primary (list) pane. */
  primary: ReactNode;
  /** Content rendered in the secondary (detail / editor / reader) pane. */
  secondary: ReactNode;
  className?: string;
  primaryClassName?: string;
  secondaryClassName?: string;
  separatorClassName?: string;
  primaryRef?: RefObject<HTMLDivElement | null>;
  secondaryRef?: RefObject<HTMLDivElement | null>;
  paneTabIndex?: number;
  testID?: string;
  dataAttributes?: Record<`data-${string}`, string | boolean | undefined>;
}

/**
 * Accessible drag-and-keyboard resizable split pane shared across multi-pane
 * Pillars (Email, Notes, Contacts).
 *
 * Supports pointer drag with capture, arrow keys (16 px; Shift for 64 px),
 * Home/End min/max clamping, Enter or double-click reset, and per-key
 * localStorage persistence. Below 768 px the divider hides and the grid
 * collapses to a single column so each Pillar can stack its screens.
 */
export function SplitPane({
  orientation = 'vertical',
  resizable = true,
  storageKey,
  minPrimaryRem,
  minSecondaryRem,
  defaultSize,
  separatorLabel,
  primary,
  secondary,
  className,
  primaryClassName,
  secondaryClassName,
  separatorClassName,
  primaryRef,
  secondaryRef,
  paneTabIndex,
  testID,
  dataAttributes,
}: SplitPaneProps) {
  const primaryID = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const internalPrimaryRef = useRef<HTMLDivElement>(null);
  const dragOffsetRef = useRef(0);
  const dragMovedRef = useRef(false);
  const latestSizeRef = useRef<number | null>(null);

  const [sizesByKey, setSizesByKey] = useState<Record<string, number | null>>(() =>
    storageKey ? { [storageKey]: readStoredSplitSize(storageKey) } : {},
  );
  const [unkeyedSize, setUnkeyedSize] = useState<number | null>(null);

  const size: number | null = !resizable
    ? null
    : storageKey
      ? storageKey in sizesByKey
        ? (sizesByKey[storageKey] ?? null)
        : readStoredSplitSize(storageKey)
      : unkeyedSize;

  const [metrics, setMetrics] = useState({ extent: 0, primary: 0 });
  const [dragging, setDragging] = useState(false);

  const vertical = orientation === 'vertical';

  const setPrimaryNode = useCallback(
    (node: HTMLDivElement | null) => {
      internalPrimaryRef.current = node;
      if (primaryRef) primaryRef.current = node;
    },
    [primaryRef],
  );

  const setSecondaryNode = useCallback(
    (node: HTMLDivElement | null) => {
      if (secondaryRef) secondaryRef.current = node;
    },
    [secondaryRef],
  );

  const measureLive = useCallback(() => {
    const container = containerRef.current;
    const primaryPane = internalPrimaryRef.current;
    if (!container || !primaryPane) return null;
    const box = container.getBoundingClientRect();
    if (box.width <= 0 && box.height <= 0) return null;
    const primaryBox = primaryPane.getBoundingClientRect();
    return {
      extent: vertical ? box.width : box.height,
      primary: vertical ? primaryBox.width : primaryBox.height,
    };
  }, [vertical]);

  // Track container and primary pane dimensions so the separator reports live ARIA values.
  useEffect(() => {
    const container = containerRef.current;
    const primaryPane = internalPrimaryRef.current;
    if (!container || !primaryPane || !resizable) return;
    const measure = () => {
      const next = measureLive();
      if (next) setMetrics(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(primaryPane);
    return () => observer.disconnect();
  }, [measureLive, resizable]);

  const clamp = useCallback(
    (value: number) => {
      const liveExtent = measureLive()?.extent || metrics.extent;
      return clampSplitSize(value, liveExtent, { minPrimaryRem, minSecondaryRem }, remPx());
    },
    [measureLive, metrics.extent, minPrimaryRem, minSecondaryRem],
  );

  const setSize = useCallback(
    (next: number | null, persist: boolean) => {
      if (!resizable) return;
      const value = next === null ? null : clamp(next);
      latestSizeRef.current = value;
      if (storageKey) {
        setSizesByKey((prev) => ({ ...prev, [storageKey]: value }));
        if (persist) writeStoredSplitSize(storageKey, value);
      } else {
        setUnkeyedSize(value);
      }
    },
    [clamp, resizable, storageKey],
  );

  function pointerPosition(event: PointerEvent<HTMLDivElement>) {
    const box = containerRef.current!.getBoundingClientRect();
    if (!vertical) return event.clientY - box.top;
    const rtl = getComputedStyle(containerRef.current!).direction === 'rtl';
    return rtl ? box.right - event.clientX : event.clientX - box.left;
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !containerRef.current || !resizable) return;
    event.preventDefault();
    const currentPrimary = measureLive()?.primary || metrics.primary;
    dragOffsetRef.current = pointerPosition(event) - currentPrimary;
    dragMovedRef.current = false;
    latestSizeRef.current = size;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    setDragging(true);
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    dragMovedRef.current = true;
    setSize(pointerPosition(event) - dragOffsetRef.current, false);
  }

  function handleLostCapture() {
    setDragging(false);
    if (dragMovedRef.current && resizable && storageKey) {
      dragMovedRef.current = false;
      writeStoredSplitSize(storageKey, latestSizeRef.current);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!resizable) return;
    const rtl =
      vertical &&
      containerRef.current !== null &&
      getComputedStyle(containerRef.current).direction === 'rtl';
    // Step from the size just set, even before ResizeObserver reports it.
    const current = size === null ? measureLive()?.primary || metrics.primary : clamp(size);
    const result = splitKeyAction(event.key, {
      orientation,
      rtl,
      shiftKey: event.shiftKey,
      current,
    });
    if (!result.handled) return;
    event.preventDefault();
    setSize(result.next, true);
  }

  const rem = remPx();
  const style: CSSProperties = {
    '--split-min-primary': `${minPrimaryRem}rem`,
    '--split-min-secondary': `${minSecondaryRem}rem`,
    '--split-default-size': defaultSize,
    ...(size === null ? {} : { '--split-size': `${size}px` }),
  } as CSSProperties;

  return (
    <div
      ref={containerRef}
      className={joinClasses('split-pane', className)}
      data-testid={testID}
      data-orientation={orientation}
      data-resizable={resizable ? 'true' : 'false'}
      data-dragging={dragging ? 'true' : undefined}
      style={style}
      {...dataAttributes}
    >
      <div
        ref={setPrimaryNode}
        id={primaryID}
        className={joinClasses('split-pane-panel split-pane-primary', primaryClassName)}
        tabIndex={paneTabIndex}
      >
        {primary}
      </div>
      {resizable && (
        // A focusable separator is interactive: the WAI-ARIA window splitter pattern.
        <div
          className={joinClasses('split-pane-separator', separatorClassName)}
          role="separator"
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- WAI-ARIA 1.2 focusable separator (window splitter) is an interactive widget
          tabIndex={0}
          aria-label={separatorLabel}
          aria-controls={primaryID}
          aria-orientation={orientation}
          aria-valuemin={splitPercent(minPrimaryRem * rem, metrics.extent)}
          aria-valuemax={splitPercent(
            Math.max(0, metrics.extent - minSecondaryRem * rem),
            metrics.extent,
          )}
          aria-valuenow={splitPercent(metrics.primary, metrics.extent)}
          title="Drag to resize. Double-click to reset."
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onLostPointerCapture={handleLostCapture}
          onDoubleClick={() => setSize(null, true)}
          onKeyDown={handleKeyDown}
        />
      )}
      <div
        ref={setSecondaryNode}
        className={joinClasses('split-pane-panel split-pane-secondary', secondaryClassName)}
        tabIndex={paneTabIndex}
      >
        {secondary}
      </div>
    </div>
  );
}
