export type ThreadBarGroup = 'move' | 'mark' | 'secondary';

export type ThreadBarTier = 'inline' | 'menu-only';

export interface ThreadBarMeasureItem {
  id: string;
  group: ThreadBarGroup;
  compactWidth: number;
  labelledWidth?: number;
  /**
   * Placement tier: `'inline'` (default) renders in the bar while space permits
   * and folds into `⋯` when narrow; `'menu-only'` always lives inside `⋯` and
   * permanently reserves the `⋯` trigger button in width calculations.
   */
  tier?: ThreadBarTier;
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
  /** Number of leading inline-eligible items rendered inline (0..inlineCandidates.length). */
  inlineCount: number;
  /** True when primary actions show visible text labels alongside their icons. */
  showLabels: boolean;
  /** True when a vertical separator divides the last inline group from the overflow button. */
  separatorBeforeOverflow: boolean;
  /** True when the trailing `⋯` trigger renders (from folded items or menu-only items). */
  hasOverflow: boolean;
}

function partitionItems(items: readonly ThreadBarMeasureItem[]): {
  ordered: ThreadBarMeasureItem[];
  maxInline: number;
  hasMenuOnly: boolean;
} {
  const inline: ThreadBarMeasureItem[] = [];
  const menuOnly: ThreadBarMeasureItem[] = [];
  for (const item of items) {
    if (item.tier === 'menu-only') menuOnly.push(item);
    else inline.push(item);
  }
  return {
    ordered: menuOnly.length > 0 ? [...inline, ...menuOnly] : inline,
    maxInline: inline.length,
    hasMenuOnly: menuOnly.length > 0,
  };
}

/**
 * Computes the exact inline width needed for the first `inlineCount` inline-eligible
 * items (plus the trailing `⋯` trigger when `hasOverflow` is true or any item has
 * `tier: 'menu-only'`).
 */
export function measureThreadBarWidth(
  items: readonly ThreadBarMeasureItem[],
  inlineCount: number,
  showLabels: boolean,
  hasOverflow: boolean,
  metrics: Pick<ThreadBarLayoutMetrics, 'overflowButtonWidth' | 'gap' | 'separatorWidth'>,
): number {
  const { ordered, maxInline, hasMenuOnly } = partitionItems(items);
  const count = Math.max(0, Math.min(inlineCount, maxInline));
  const showOverflow = hasOverflow || hasMenuOnly;
  if (count === 0) {
    return showOverflow ? metrics.overflowButtonWidth : 0;
  }

  let width = 0;
  for (let i = 0; i < count; i += 1) {
    const item = ordered[i]!;
    width +=
      showLabels && item.labelledWidth !== undefined ? item.labelledWidth : item.compactWidth;
    if (i > 0) {
      const prev = ordered[i - 1]!;
      width +=
        prev.group === item.group
          ? metrics.gap
          : metrics.gap + metrics.separatorWidth + metrics.gap;
    }
  }

  if (showOverflow) {
    const lastInline = ordered[count - 1]!;
    const firstOverflow = ordered[count];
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
 * 1. When any item has `tier: 'menu-only'`, the trailing `⋯` trigger is always
 *    reserved in width calculations and rendered even when all inline items fit.
 * 2. When all inline-eligible actions fit with primary text labels (plus `⋯` if
 *    reserved), keep all inline + labelled.
 * 3. When all inline-eligible actions fit compact (icon-only, plus `⋯` if
 *    reserved), keep all inline.
 * 4. Otherwise fold lower-priority inline items from the end into `⋯` until the
 *    remaining inline items plus `⋯` fit cleanly within `availableWidth`.
 */
export function computeThreadBarLayout(
  items: readonly ThreadBarMeasureItem[],
  metrics: ThreadBarLayoutMetrics,
): ThreadBarLayoutResult {
  const { ordered, maxInline, hasMenuOnly } = partitionItems(items);
  if (ordered.length === 0) {
    return {
      inlineCount: 0,
      showLabels: false,
      separatorBeforeOverflow: false,
      hasOverflow: false,
    };
  }
  if (maxInline === 0) {
    return { inlineCount: 0, showLabels: false, separatorBeforeOverflow: false, hasOverflow: true };
  }
  if (metrics.availableWidth <= 0) {
    return { inlineCount: 0, showLabels: false, separatorBeforeOverflow: false, hasOverflow: true };
  }

  const sepAtAllInline = hasMenuOnly && ordered[maxInline - 1]!.group !== ordered[maxInline]!.group;
  const hasLabelled = ordered.slice(0, maxInline).some((item) => item.labelledWidth !== undefined);
  if (
    hasLabelled &&
    measureThreadBarWidth(ordered, maxInline, true, hasMenuOnly, metrics) <= metrics.availableWidth
  ) {
    return {
      inlineCount: maxInline,
      showLabels: true,
      separatorBeforeOverflow: sepAtAllInline,
      hasOverflow: hasMenuOnly,
    };
  }

  if (
    measureThreadBarWidth(ordered, maxInline, false, hasMenuOnly, metrics) <= metrics.availableWidth
  ) {
    return {
      inlineCount: maxInline,
      showLabels: false,
      separatorBeforeOverflow: sepAtAllInline,
      hasOverflow: hasMenuOnly,
    };
  }

  for (let count = maxInline - 1; count >= 1; count -= 1) {
    if (measureThreadBarWidth(ordered, count, false, true, metrics) <= metrics.availableWidth) {
      return {
        inlineCount: count,
        showLabels: false,
        separatorBeforeOverflow: ordered[count - 1]!.group !== ordered[count]!.group,
        hasOverflow: true,
      };
    }
  }

  return { inlineCount: 0, showLabels: false, separatorBeforeOverflow: false, hasOverflow: true };
}
