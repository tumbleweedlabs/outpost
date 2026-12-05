export type ThreadBarGroup = 'move' | 'mark' | 'secondary';

export interface ThreadBarMeasureItem {
  id: string;
  group: ThreadBarGroup;
  compactWidth: number;
  labelledWidth?: number;
}

export interface ThreadBarLayoutMetrics {
  /** Available inline width inside the toolbar in CSS pixels. */
  availableWidth: number;
  /** Width of the trailing ⋯ ("More actions") trigger button. */
  overflowButtonWidth: number;
  /** Flex gap between adjacent items and around separators. */
  gap: number;
  /** Full horizontal footprint of a vertical separator, including inline margins. */
  separatorWidth: number;
}

export interface ThreadBarLayoutResult {
  /** Number of leading priority items rendered inline (0..items.length). */
  inlineCount: number;
  /** True when primary actions show visible text labels alongside their icons. */
  showLabels: boolean;
  /** True when a vertical separator divides the last inline group from the overflow button. */
  separatorBeforeOverflow: boolean;
}

/**
 * Computes the exact inline width needed for the first `inlineCount` items
 * (plus the trailing `⋯` trigger when `hasOverflow` is true).
 */
export function measureThreadBarWidth(
  items: readonly ThreadBarMeasureItem[],
  inlineCount: number,
  showLabels: boolean,
  hasOverflow: boolean,
  metrics: Pick<ThreadBarLayoutMetrics, 'overflowButtonWidth' | 'gap' | 'separatorWidth'>,
): number {
  const count = Math.max(0, Math.min(inlineCount, items.length));
  if (count === 0) {
    return hasOverflow ? metrics.overflowButtonWidth : 0;
  }

  let width = 0;
  for (let i = 0; i < count; i += 1) {
    const item = items[i]!;
    width += showLabels && item.labelledWidth !== undefined ? item.labelledWidth : item.compactWidth;
    if (i > 0) {
      const prev = items[i - 1]!;
      width += prev.group === item.group ? metrics.gap : metrics.gap + metrics.separatorWidth + metrics.gap;
    }
  }

  if (hasOverflow) {
    const lastInline = items[count - 1]!;
    const firstOverflow = items[count];
    const separated = firstOverflow !== undefined && lastInline.group !== firstOverflow.group;
    width += separated
      ? metrics.gap + metrics.separatorWidth + metrics.gap + metrics.overflowButtonWidth
      : metrics.gap + metrics.overflowButtonWidth;
  }

  return width;
}

/**
 * Computes a strictly monotonic priority-overflow layout for the desktop Email
 * message toolbar:
 * 1. When all actions fit with primary text labels, keep all inline + labelled.
 * 2. When all actions fit compact (icon-only), keep all inline with no `⋯`.
 * 3. Otherwise fold lower-priority items from the end into `⋯` until the
 *    remaining inline items plus `⋯` fit cleanly within `availableWidth`.
 */
export function computeThreadBarLayout(
  items: readonly ThreadBarMeasureItem[],
  metrics: ThreadBarLayoutMetrics,
): ThreadBarLayoutResult {
  const total = items.length;
  if (total === 0) {
    return { inlineCount: 0, showLabels: false, separatorBeforeOverflow: false };
  }
  if (metrics.availableWidth <= 0) {
    return { inlineCount: 0, showLabels: false, separatorBeforeOverflow: false };
  }

  const hasLabelled = items.some((item) => item.labelledWidth !== undefined);
  if (hasLabelled && measureThreadBarWidth(items, total, true, false, metrics) <= metrics.availableWidth) {
    return { inlineCount: total, showLabels: true, separatorBeforeOverflow: false };
  }

  if (measureThreadBarWidth(items, total, false, false, metrics) <= metrics.availableWidth) {
    return { inlineCount: total, showLabels: false, separatorBeforeOverflow: false };
  }

  for (let count = total - 1; count >= 1; count -= 1) {
    if (measureThreadBarWidth(items, count, false, true, metrics) <= metrics.availableWidth) {
      return {
        inlineCount: count,
        showLabels: false,
        separatorBeforeOverflow: items[count - 1]!.group !== items[count]!.group,
      };
    }
  }

  return { inlineCount: 0, showLabels: false, separatorBeforeOverflow: false };
}
