import {
  defaultRangeExtractor,
  observeElementRect,
  type Range,
  type Rect,
  type Virtualizer,
} from '@tanstack/react-virtual';
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useAppActivityContext } from '../shell/app-activity-context';

/** Default fallback viewport rect used before layout or in jsdom tests where layout rects are 0x0. */
export const DEFAULT_VIRTUAL_INITIAL_RECT: Rect = { width: 320, height: 640 };

/**
 * Wraps `@tanstack/react-virtual`'s `observeElementRect` so transient 0x0 rects
 * (when hidden under React 19 `<Activity mode="hidden">`, inside a hidden split pane,
 * or in jsdom unit tests) never overwrite the last known non-zero viewport size.
 */
export function safeObserveElementRect<
  TScrollElement extends Element,
  TItemElement extends Element,
>(
  instance: Virtualizer<TScrollElement, TItemElement>,
  cb: (rect: Rect) => void,
): void | (() => void) {
  return observeElementRect(instance, (rect) => {
    if (rect.height <= 0 && rect.width <= 0) return;
    cb(rect);
  });
}

/**
 * Measures a virtualized item's real rendered size while ignoring 0px collapses
 * when an ancestor is hidden with `display: none` (e.g. `<Activity mode="hidden">`)
 * or in jsdom tests, falling back to the cached or estimated size.
 */
export function safeMeasureElement<
  TScrollElement extends Element | Window,
  TItemElement extends Element,
>(
  element: TItemElement,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<TScrollElement, TItemElement>,
): number {
  const axis = instance.options.horizontal ? 'inlineSize' : 'blockSize';
  const boxSize = entry?.borderBoxSize?.[0]?.[axis];
  if (typeof boxSize === 'number' && boxSize > 0) {
    return Math.round(boxSize);
  }
  const rect = element.getBoundingClientRect();
  const measured = Math.round(instance.options.horizontal ? rect.width : rect.height);
  if (measured > 0) return measured;
  const index = instance.indexFromElement(element);
  const key = instance.options.getItemKey(index);
  return instance.itemSizeCache.get(key) ?? instance.options.estimateSize(index);
}

/**
 * Returns the index of the active sticky header at or above `startIndex`,
 * or `-1` when no sticky header precedes `startIndex`.
 */
export function findActiveStickyIndex(
  stickyIndices: readonly number[],
  startIndex: number,
): number {
  let active = -1;
  for (let i = 0; i < stickyIndices.length; i += 1) {
    const idx = stickyIndices[i]!;
    if (idx <= startIndex) active = idx;
    else break;
  }
  return active;
}

/**
 * Returns the index of the active sticky header whose measured start is at or
 * before `offset` (accounting for sticky top insets such as the phone bar),
 * falling back to `findActiveStickyIndex(stickyIndices, fallbackStartIndex)`
 * when measurements are not yet populated.
 */
export function findActiveStickyIndexAtOffset(options: {
  stickyIndices: readonly number[];
  getStart: (index: number) => number | undefined;
  offset: number;
  fallbackStartIndex: number;
}): number {
  const { stickyIndices, getStart, offset, fallbackStartIndex } = options;
  if (stickyIndices.length === 0) return -1;
  let active = -1;
  let sawMeasurement = false;
  for (let i = 0; i < stickyIndices.length; i += 1) {
    const idx = stickyIndices[i]!;
    const start = getStart(idx);
    if (start === undefined) continue;
    sawMeasurement = true;
    if (start <= offset) active = idx;
    else break;
  }
  if (!sawMeasurement) {
    return findActiveStickyIndex(stickyIndices, fallbackStartIndex);
  }
  return active;
}

/**
 * Computes the negative pixel offset to push the currently stuck header upward
 * when the next sticky header approaches the top of the scrollport.
 */
export function computeStickyPush(options: {
  activeStickyIndex: number;
  stickyIndices: readonly number[];
  getStart: (index: number) => number | undefined;
  scrollOffset: number;
  activeHeaderSize: number;
}): number {
  const { activeStickyIndex, stickyIndices, getStart, scrollOffset, activeHeaderSize } = options;
  if (activeStickyIndex < 0 || activeHeaderSize <= 0) return 0;
  const pos = stickyIndices.indexOf(activeStickyIndex);
  if (pos < 0 || pos + 1 >= stickyIndices.length) return 0;
  const nextIndex = stickyIndices[pos + 1]!;
  const nextStart = getStart(nextIndex);
  if (nextStart === undefined) return 0;
  return Math.min(0, nextStart - scrollOffset - activeHeaderSize);
}

/**
 * Builds a TanStack Virtual `rangeExtractor` that always keeps the active sticky
 * header and any pinned extra indices (such as the currently focused row) mounted.
 */
export function buildStickyRangeExtractor(options: {
  stickyIndices: readonly number[];
  pinnedIndices?: readonly number[];
  count: number;
}): (range: Range) => number[] {
  const { stickyIndices, pinnedIndices, count } = options;
  return (range: Range): number[] => {
    const base = defaultRangeExtractor(range);
    const extras: number[] = [];

    if (stickyIndices.length > 0 && count > 0) {
      const activeSticky = findActiveStickyIndex(stickyIndices, range.startIndex);
      if (activeSticky >= 0 && activeSticky < count) {
        extras.push(activeSticky);
      }
    }

    if (pinnedIndices) {
      for (const idx of pinnedIndices) {
        if (idx >= 0 && idx < count) extras.push(idx);
      }
    }

    if (extras.length === 0) return base;
    const merged = new Set<number>(base);
    for (const idx of extras) merged.add(idx);
    return [...merged].sort((a, b) => a - b);
  };
}

/**
 * Re-measures a virtualizer whenever its `<Activity>` slot returns from
 * `mode="hidden"` to `mode="visible"` (after `ActivityScrollRestorer` restores
 * scroll offsets in its earlier `useLayoutEffect`), or when layout-affecting
 * dependencies change.
 *
 * On `<Activity>` reveal, preserves previously measured row heights via
 * `measure({ keepMeasured: true })` so rows above the viewport keep their exact
 * offsets and restored `scrollTop` lands on the same row. On `measureKey`
 * changes (e.g., density or layout mode toggles), clears stale heights and
 * immediately re-measures currently mounted elements so unchanged rows do not
 * fall back to estimates.
 */
export function useActivityVirtualizerMeasure<
  TScrollElement extends Element | Window,
  TItemElement extends Element,
>(
  virtualizer: Virtualizer<TScrollElement, TItemElement>,
  measureKey?: string | number | boolean,
  onReveal?: () => void,
): void {
  const activity = useAppActivityContext();
  const active = activity ? activity.active : true;
  const wasActiveRef = useRef(active);
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;
  const onRevealRef = useRef(onReveal);
  onRevealRef.current = onReveal;

  useLayoutEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (!active) return;
    if (!wasActive) {
      onRevealRef.current?.();
      virtualizerRef.current.measure({ keepMeasured: true });
    }
  }, [active]);

  // Also re-measure when this effect mounts after React `<Activity>` re-attaches
  // layout effects on reveal (React tears down and re-runs layout effects on hide/reveal).
  const didMountOnceRef = useRef(false);
  useLayoutEffect(() => {
    if (didMountOnceRef.current) {
      onRevealRef.current?.();
      virtualizerRef.current.measure({ keepMeasured: true });
    } else {
      didMountOnceRef.current = true;
    }
  }, []);

  const prevMeasureKeyRef = useRef(measureKey);
  useLayoutEffect(() => {
    if (prevMeasureKeyRef.current === measureKey) return;
    prevMeasureKeyRef.current = measureKey;
    if (!active) return;
    const v = virtualizerRef.current;
    const mounted = [...v.elementsCache.values()];
    v.measure();
    for (const el of mounted) {
      if (el.isConnected) v.measureElement(el);
    }
  }, [active, measureKey]);
}

/**
 * Tracks a list element's offset inside an element scroll container
 * (`scrollMargin`) so content rendered above the `<ul>` (such as search
 * filters/status headers) is accounted for by `scrollToIndex`.
 */
export function useElementScrollMargin(
  scrollRef: RefObject<HTMLElement | null>,
  listRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): number {
  const [margin, setMargin] = useState(0);

  useLayoutEffect(() => {
    if (!enabled) {
      setMargin(0);
      return;
    }
    const read = () => {
      const scrollEl = scrollRef.current;
      const listEl = listRef.current;
      if (!scrollEl || !listEl) return;
      const scrollRect = scrollEl.getBoundingClientRect();
      const listRect = listEl.getBoundingClientRect();
      if (scrollRect.width === 0 && scrollRect.height === 0) return;
      const next = Math.max(0, Math.round(listRect.top - scrollRect.top + scrollEl.scrollTop));
      setMargin((prev) => (prev === next ? prev : next));
    };
    read();
    let observer: ResizeObserver | undefined;
    let mutationObserver: MutationObserver | undefined;
    const scrollEl = scrollRef.current;
    if (typeof ResizeObserver !== 'undefined' && scrollEl) {
      observer = new ResizeObserver(read);
      observer.observe(scrollEl);
      for (const child of scrollEl.children) {
        if (child !== listRef.current) observer.observe(child);
      }
    }
    if (typeof MutationObserver !== 'undefined' && scrollEl) {
      mutationObserver = new MutationObserver(() => {
        if (observer) {
          for (const child of scrollEl.children) {
            if (child !== listRef.current) observer.observe(child);
          }
        }
        read();
      });
      mutationObserver.observe(scrollEl, { childList: true });
    }
    return () => {
      observer?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [enabled, scrollRef, listRef]);

  return margin;
}

/**
 * Tracks a list container's document-top offset (`scrollMargin`) for
 * `useWindowVirtualizer` on layouts where the window scrolls the list.
 * Observes the parent plus enclosing pane/main ancestors so banners appearing
 * above the list keep `scrollMargin` accurate, and re-attaches automatically
 * when a list container mounts after an initial empty state.
 */
export function useWindowScrollMargin(
  listRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): number {
  const [margin, setMargin] = useState(0);
  const [observedNode, setObservedNode] = useState<HTMLElement | null>(null);

  // oxlint-disable-next-line react-hooks/exhaustive-deps -- intentionally checks listRef.current after each commit so ResizeObserver re-attaches when the list node mounts or unmounts; equality check prevents loops
  useLayoutEffect(() => {
    const nextNode = enabled ? listRef.current : null;
    if (nextNode !== observedNode) {
      setObservedNode(nextNode);
    }
  });

  useLayoutEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setMargin(0);
      return;
    }
    const read = () => {
      const node = listRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      // Ignore transient hidden geometry (e.g. phone reader open or Activity hidden).
      if (rect.width === 0 && rect.height === 0) return;
      const next = Math.max(0, Math.round(rect.top + window.scrollY));
      setMargin((prev) => (prev === next ? prev : next));
    };
    read();
    window.addEventListener('resize', read, { passive: true });
    let observer: ResizeObserver | undefined;
    const node = observedNode ?? listRef.current;
    if (typeof ResizeObserver !== 'undefined' && node) {
      observer = new ResizeObserver(read);
      const targets = new Set<Element>();
      if (node.parentElement) targets.add(node.parentElement);
      const pane = node.closest(
        '[data-testid="mail-list-pane"], [data-testid="notes-list-pane"], [data-testid="tasks-list"], section, aside',
      );
      if (pane) targets.add(pane);
      const main = node.closest('main');
      if (main) targets.add(main);
      for (const target of targets) observer.observe(target);
    }
    return () => {
      window.removeEventListener('resize', read);
      observer?.disconnect();
    };
  }, [enabled, listRef, observedNode]);

  return margin;
}

function parseCSSLengthPx(
  raw: string,
  rootStyle: CSSStyleDeclaration,
  rootFontSize: number,
  depth = 0,
): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('var(') && trimmed.endsWith(')') && depth < 4) {
    const inner = trimmed.slice(4, -1);
    const commaIdx = inner.indexOf(',');
    const propName = (commaIdx >= 0 ? inner.slice(0, commaIdx) : inner).trim();
    const fallback = commaIdx >= 0 ? inner.slice(commaIdx + 1).trim() : '';
    const resolved = rootStyle.getPropertyValue(propName);
    const fromProp = parseCSSLengthPx(resolved, rootStyle, rootFontSize, depth + 1);
    if (fromProp !== null) return fromProp;
    return fallback ? parseCSSLengthPx(fallback, rootStyle, rootFontSize, depth + 1) : null;
  }
  const match = /^(-?\d+(?:\.\d+)?|\.\d+)(px|rem|em)?$/i.exec(trimmed);
  if (!match) return null;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value)) return null;
  const unit = (match[2] ?? 'px').toLowerCase();
  if (unit === 'rem' || unit === 'em') return value * rootFontSize;
  return value;
}

/**
 * Reads the resolved pixel top inset for a sticky section header or persistent
 * top chrome above `listEl` (e.g. `--workspace-sticky-top` + `.pillar-bar`).
 */
export function readStickyTopInset(listEl: HTMLElement | null, fallback = 0): number {
  if (typeof window === 'undefined' || !listEl) return fallback;
  const stickyEl = listEl.querySelector<HTMLElement>('[data-sticky="true"]');
  if (stickyEl) {
    const top = Number.parseFloat(window.getComputedStyle(stickyEl).top);
    if (Number.isFinite(top) && top >= 0) return Math.round(top);
  }
  const rootStyle = window.getComputedStyle(document.documentElement);
  const rootFontSize = Number.parseFloat(rootStyle.fontSize) || 16;

  let workspaceTop = parseCSSLengthPx(
    rootStyle.getPropertyValue('--workspace-sticky-top'),
    rootStyle,
    rootFontSize,
  );
  if (workspaceTop === null) {
    const headerEl = document.querySelector<HTMLElement>('.workspace-header');
    const headerRectHeight = headerEl ? Math.round(headerEl.getBoundingClientRect().height) : 0;
    workspaceTop = headerRectHeight;
  }

  const scope =
    listEl.closest(
      '[data-testid="mail-list-pane"], [data-activity-state="visible"], .work-surface, main',
    ) ?? document.documentElement;
  const barEl = scope.querySelector<HTMLElement>('.pillar-bar');
  let barHeight = 0;
  if (barEl) {
    const rectHeight = Math.round(barEl.getBoundingClientRect().height);
    if (rectHeight > 0) {
      barHeight = rectHeight;
    } else {
      barHeight = Math.round(
        parseCSSLengthPx(
          rootStyle.getPropertyValue('--pillar-bar-size'),
          rootStyle,
          rootFontSize,
        ) ?? 0,
      );
    }
  }

  const computed = Math.round(Math.max(0, workspaceTop) + Math.max(0, barHeight));
  return computed > 0 ? computed : fallback;
}

/**
 * Tracks the resolved sticky top inset (in pixels) for window-virtualized
 * lists so `scrollPaddingStart` and sticky section transitions account for
 * persistent top chrome without querying layout on scroll events.
 */
export function useStickyTopInset(
  listRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  fallback = 0,
): number {
  const [inset, setInset] = useState(enabled ? fallback : 0);
  const [observedNode, setObservedNode] = useState<HTMLElement | null>(null);

  // oxlint-disable-next-line react-hooks/exhaustive-deps -- intentionally checks listRef.current after each commit so ResizeObserver re-attaches when the list node mounts or unmounts; equality check prevents loops
  useLayoutEffect(() => {
    const nextNode = enabled ? listRef.current : null;
    if (nextNode !== observedNode) {
      setObservedNode(nextNode);
    }
  });

  useLayoutEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setInset(0);
      return;
    }
    const read = () => {
      const next = readStickyTopInset(listRef.current, fallback);
      setInset((prev) => (prev === next ? prev : next));
    };
    read();
    window.addEventListener('resize', read, { passive: true });
    let resizeObserver: ResizeObserver | undefined;
    const node = observedNode ?? listRef.current;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(read);
      const targets = new Set<Element>([document.documentElement]);
      const headerEl = document.querySelector<HTMLElement>('.workspace-header');
      if (headerEl) targets.add(headerEl);
      if (node) {
        targets.add(node);
        const scope = node.closest(
          '[data-testid="mail-list-pane"], [data-activity-state="visible"], .work-surface, main',
        );
        const barEl = scope?.querySelector<HTMLElement>('.pillar-bar');
        if (barEl) targets.add(barEl);
      }
      for (const target of targets) resizeObserver.observe(target);
    }
    let mutationObserver: MutationObserver | undefined;
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(read);
      mutationObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['style', 'data-surface', 'data-header-hidden'],
      });
    }
    return () => {
      window.removeEventListener('resize', read);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [enabled, fallback, listRef, observedNode]);

  return inset;
}
