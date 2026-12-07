import { describe, expect, it } from 'vitest';
import {
  computeThreadBarLayout,
  measureThreadBarWidth,
  type ThreadBarLayoutMetrics,
  type ThreadBarMeasureItem,
} from './thread-bar-overflow';

const desktopInboxItems: ThreadBarMeasureItem[] = [
  { id: 'primary', group: 'move', compactWidth: 32, labelledWidth: 86 },
  { id: 'trash', group: 'move', compactWidth: 32, labelledWidth: 74 },
  { id: 'move', group: 'move', compactWidth: 32, labelledWidth: 74 },
  { id: 'snooze', group: 'mark', compactWidth: 32 },
  { id: 'flag', group: 'mark', compactWidth: 32 },
  { id: 'toggle_read', group: 'mark', compactWidth: 32 },
  { id: 'spam', group: 'secondary', compactWidth: 32 },
  { id: 'print', group: 'secondary', compactWidth: 32 },
  { id: 'view_source', group: 'secondary', compactWidth: 32 },
];

function metrics(availableWidth: number, overrides: Partial<ThreadBarLayoutMetrics> = {}): ThreadBarLayoutMetrics {
  return {
    availableWidth,
    overflowButtonWidth: 32,
    gap: 4,
    separatorWidth: 9,
    ...overrides,
  };
}

describe('computeThreadBarLayout', () => {
  it('returns empty layout when there are no items', () => {
    expect(computeThreadBarLayout([], metrics(600))).toEqual({
      inlineCount: 0,
      showLabels: false,
      separatorBeforeOverflow: false,
    });
  });

  it('shows all items with labels when the bar has enough room', () => {
    // 86+74+74 + 2*4 = 242 (move) + 17 (sep) + 104 (mark) + 17 (sep) + 104 (secondary) = 484
    expect(computeThreadBarLayout(desktopInboxItems, metrics(600))).toEqual({
      inlineCount: 9,
      showLabels: true,
      separatorBeforeOverflow: false,
    });
    expect(computeThreadBarLayout(desktopInboxItems, metrics(484))).toEqual({
      inlineCount: 9,
      showLabels: true,
      separatorBeforeOverflow: false,
    });
  });

  it('drops primary labels before moving any action into overflow', () => {
    // Compact all-9 width: 104 + 17 + 104 + 17 + 104 = 346
    expect(computeThreadBarLayout(desktopInboxItems, metrics(483))).toEqual({
      inlineCount: 9,
      showLabels: false,
      separatorBeforeOverflow: false,
    });
    expect(computeThreadBarLayout(desktopInboxItems, metrics(346))).toEqual({
      inlineCount: 9,
      showLabels: false,
      separatorBeforeOverflow: false,
    });
  });

  it('folds lower-priority actions into overflow as width shrinks', () => {
    // 320px (minimum right_split reader toolbar): Spam stays inline; Print & View source overflow.
    // Width for 7 + overflow (same group): 104 + 17 + 104 + 17 + 32 + 4 + 32 = 310
    expect(computeThreadBarLayout(desktopInboxItems, metrics(320))).toEqual({
      inlineCount: 7,
      showLabels: false,
      separatorBeforeOverflow: false,
    });

    // 280px: Spam, Print & View source overflow; separator divides Mark from overflow.
    // Width for 6 + sep + overflow: 104 + 17 + 104 + 17 + 32 = 274
    expect(computeThreadBarLayout(desktopInboxItems, metrics(280))).toEqual({
      inlineCount: 6,
      showLabels: false,
      separatorBeforeOverflow: true,
    });

    // 230px: Mark read overflows too; Flag stays inline beside overflow with no extra separator.
    // Width for 5 + overflow: 104 + 17 + 68 + 4 + 32 = 225
    expect(computeThreadBarLayout(desktopInboxItems, metrics(230))).toEqual({
      inlineCount: 5,
      showLabels: false,
      separatorBeforeOverflow: false,
    });

    // 160px: Move group stays inline, Mark + Secondary overflow after a separator.
    // Width for 3 + sep + overflow: 104 + 17 + 32 = 153
    expect(computeThreadBarLayout(desktopInboxItems, metrics(160))).toEqual({
      inlineCount: 3,
      showLabels: false,
      separatorBeforeOverflow: true,
    });

    // 70px: Only Archive stays inline beside overflow.
    // Width for 1 + overflow: 32 + 4 + 32 = 68
    expect(computeThreadBarLayout(desktopInboxItems, metrics(70))).toEqual({
      inlineCount: 1,
      showLabels: false,
      separatorBeforeOverflow: false,
    });

    // 40px: Only the overflow trigger fits.
    expect(computeThreadBarLayout(desktopInboxItems, metrics(40))).toEqual({
      inlineCount: 0,
      showLabels: false,
      separatorBeforeOverflow: false,
    });
  });

  it('is strictly monotonic across every width and never overflows the available width', () => {
    let prevInline = -1;
    let prevLabels = false;

    for (let width = 0; width <= 700; width += 1) {
      const m = metrics(width);
      const result = computeThreadBarLayout(desktopInboxItems, m);

      expect(result.inlineCount).toBeGreaterThanOrEqual(prevInline);
      if (prevLabels) {
        expect(result.showLabels).toBe(true);
      }
      if (result.showLabels) {
        expect(result.inlineCount).toBe(desktopInboxItems.length);
      }

      if (width >= m.overflowButtonWidth) {
        const rendered = measureThreadBarWidth(
          desktopInboxItems,
          result.inlineCount,
          result.showLabels,
          result.inlineCount < desktopInboxItems.length,
          m,
        );
        expect(rendered).toBeLessThanOrEqual(width);
      }

      prevInline = result.inlineCount;
      prevLabels = result.showLabels;
    }
  });

  it('adapts to coarse-pointer 44px touch controls without clipping', () => {
    const coarseItems = desktopInboxItems.map((item) => ({
      ...item,
      compactWidth: 44,
      labelledWidth: item.labelledWidth ? item.labelledWidth + 12 : undefined,
    }));
    const coarseMetrics = metrics(360, { overflowButtonWidth: 44 });
    const result = computeThreadBarLayout(coarseItems, coarseMetrics);

    // 9 * 44 = 396 > 360, so coarse controls must fold items into overflow.
    expect(result.inlineCount).toBeLessThan(coarseItems.length);
    expect(result.showLabels).toBe(false);
    const rendered = measureThreadBarWidth(coarseItems, result.inlineCount, false, true, coarseMetrics);
    expect(rendered).toBeLessThanOrEqual(360);
  });

  it('does not set showLabels when no item defines a labelled width', () => {
    const unlabelled = desktopInboxItems.map(({ labelledWidth: _, ...rest }) => rest);
    expect(computeThreadBarLayout(unlabelled, metrics(800))).toEqual({
      inlineCount: 9,
      showLabels: false,
      separatorBeforeOverflow: false,
    });
  });

  it('keeps the full inbox toolbar with add_to_tasks, add_to_calendar, and pin monotonic without overflow', () => {
    const fullInboxItems: ThreadBarMeasureItem[] = [
      { id: 'primary', group: 'move', compactWidth: 32, labelledWidth: 86 },
      { id: 'trash', group: 'move', compactWidth: 32, labelledWidth: 74 },
      { id: 'move', group: 'move', compactWidth: 32, labelledWidth: 74 },
      { id: 'snooze', group: 'mark', compactWidth: 32 },
      { id: 'add_to_tasks', group: 'mark', compactWidth: 32 },
      { id: 'add_to_calendar', group: 'mark', compactWidth: 32 },
      { id: 'pin', group: 'mark', compactWidth: 32 },
      { id: 'flag', group: 'mark', compactWidth: 32 },
      { id: 'toggle_read', group: 'mark', compactWidth: 32 },
      { id: 'spam', group: 'secondary', compactWidth: 32 },
      { id: 'print', group: 'secondary', compactWidth: 32 },
      { id: 'view_source', group: 'secondary', compactWidth: 32 },
    ];

    // All 12 labelled: 242 (move) + 17 (sep) + 212 (6 mark: 6*32 + 5*4) + 17 (sep) + 104 (secondary) = 592
    expect(computeThreadBarLayout(fullInboxItems, metrics(592))).toEqual({
      inlineCount: 12,
      showLabels: true,
      separatorBeforeOverflow: false,
    });
    expect(computeThreadBarLayout(fullInboxItems, metrics(591))).toEqual({
      inlineCount: 12,
      showLabels: false,
      separatorBeforeOverflow: false,
    });

    // At 220px, add_to_calendar folds into overflow while remaining inline actions + overflow button fit.
    // Width for 5 inline (move[3] + sep + snooze + add_to_tasks) + gap + overflow: 104 + 17 + 68 + 4 + 32 = 225 > 220
    // Width for 4 inline (move[3] + sep + snooze) + gap + overflow: 104 + 17 + 32 + 4 + 32 = 189 <= 220
    expect(computeThreadBarLayout(fullInboxItems, metrics(220))).toEqual({
      inlineCount: 4,
      showLabels: false,
      separatorBeforeOverflow: false,
    });

    let prevInline = -1;
    let prevLabels = false;
    for (let width = 0; width <= 700; width += 1) {
      const m = metrics(width);
      const result = computeThreadBarLayout(fullInboxItems, m);
      expect(result.inlineCount).toBeGreaterThanOrEqual(prevInline);
      if (prevLabels) expect(result.showLabels).toBe(true);
      if (width >= m.overflowButtonWidth) {
        const rendered = measureThreadBarWidth(
          fullInboxItems,
          result.inlineCount,
          result.showLabels,
          result.inlineCount < fullInboxItems.length,
          m,
        );
        expect(rendered).toBeLessThanOrEqual(width);
      }
      prevInline = result.inlineCount;
      prevLabels = result.showLabels;
    }
  });
});
