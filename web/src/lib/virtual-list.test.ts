import { describe, expect, it, vi } from 'vitest';
import type { Range, Virtualizer } from '@tanstack/react-virtual';
import {
  buildStickyRangeExtractor,
  computeStickyPush,
  findActiveStickyIndex,
  findActiveStickyIndexAtOffset,
  readStickyTopInset,
  safeMeasureElement,
} from './virtual-list';

describe('virtual-list helpers', () => {
  it('finds the active sticky header index at or above startIndex', () => {
    expect(findActiveStickyIndex([], 0)).toBe(-1);
    expect(findActiveStickyIndex([0, 5, 12], 0)).toBe(0);
    expect(findActiveStickyIndex([0, 5, 12], 4)).toBe(0);
    expect(findActiveStickyIndex([0, 5, 12], 5)).toBe(5);
    expect(findActiveStickyIndex([0, 5, 12], 11)).toBe(5);
    expect(findActiveStickyIndex([0, 5, 12], 25)).toBe(12);
    expect(findActiveStickyIndex([3, 10], 1)).toBe(-1);
  });

  it('computes negative push offset only when the next sticky header collides with the active header', () => {
    const starts = new Map<number, number>([
      [0, 0],
      [10, 800],
      [25, 2000],
    ]);
    const getStart = (idx: number) => starts.get(idx);

    expect(
      computeStickyPush({
        activeStickyIndex: 0,
        stickyIndices: [0, 10, 25],
        getStart,
        scrollOffset: 200,
        activeHeaderSize: 33,
      }),
    ).toBe(0);

    expect(
      computeStickyPush({
        activeStickyIndex: 0,
        stickyIndices: [0, 10, 25],
        getStart,
        scrollOffset: 780,
        activeHeaderSize: 33,
      }),
    ).toBe(-13);

    // Last sticky section has no successor, so push stays 0.
    expect(
      computeStickyPush({
        activeStickyIndex: 25,
        stickyIndices: [0, 10, 25],
        getStart,
        scrollOffset: 2400,
        activeHeaderSize: 33,
      }),
    ).toBe(0);
  });

  it('transitions active sticky header and push cleanly across a section boundary with a sticky top inset', () => {
    const starts = new Map<number, number>([
      [0, 100],
      [10, 900],
      [25, 2100],
    ]);
    const getStart = (idx: number) => starts.get(idx);
    const stickyInset = 44;
    const activeHeaderSize = 44;

    // Before the second header reaches the bottom of the stuck header (scrollOffset + inset = 820 < 900 - 44).
    const beforeBoundary = 776;
    const activeBefore = findActiveStickyIndexAtOffset({
      stickyIndices: [0, 10, 25],
      getStart,
      offset: beforeBoundary + stickyInset,
      fallbackStartIndex: 8,
    });
    expect(activeBefore).toBe(0);
    expect(
      computeStickyPush({
        activeStickyIndex: activeBefore,
        stickyIndices: [0, 10, 25],
        getStart,
        scrollOffset: beforeBoundary + stickyInset,
        activeHeaderSize,
      }),
    ).toBe(0);

    // Mid-push: next header is 20px into the 44px sticky header below the 44px phone bar.
    const midPush = 832; // effective offset 876 => 900 - 876 - 44 = -20
    const activeMid = findActiveStickyIndexAtOffset({
      stickyIndices: [0, 10, 25],
      getStart,
      offset: midPush + stickyInset,
      fallbackStartIndex: 9,
    });
    expect(activeMid).toBe(0);
    expect(
      computeStickyPush({
        activeStickyIndex: activeMid,
        stickyIndices: [0, 10, 25],
        getStart,
        scrollOffset: midPush + stickyInset,
        activeHeaderSize,
      }),
    ).toBe(-20);

    // Once scrollOffset + inset reaches the next header's start (856 + 44 = 900),
    // the active sticky section switches immediately even if fallbackStartIndex is still 9.
    const atBoundary = 856;
    const activeAt = findActiveStickyIndexAtOffset({
      stickyIndices: [0, 10, 25],
      getStart,
      offset: atBoundary + stickyInset,
      fallbackStartIndex: 9,
    });
    expect(activeAt).toBe(10);
    expect(
      computeStickyPush({
        activeStickyIndex: activeAt,
        stickyIndices: [0, 10, 25],
        getStart,
        scrollOffset: atBoundary + stickyInset,
        activeHeaderSize,
      }),
    ).toBe(0);
  });

  it('keeps the active sticky header and pinned focused rows mounted in rangeExtractor', () => {
    const extract = buildStickyRangeExtractor({
      stickyIndices: [0, 20, 45],
      pinnedIndices: [3, 99],
      count: 100,
    });
    const range: Range = {
      startIndex: 24,
      endIndex: 30,
      overscan: 2,
      count: 100,
    };
    const indices = extract(range);
    // Active sticky header (20) and pinned focused rows (3, 99) are preserved alongside 22..32.
    expect(indices).toContain(20);
    expect(indices).toContain(3);
    expect(indices).toContain(99);
    expect(indices).toContain(24);
    expect(indices).toContain(30);
    // Strictly ascending with zero duplicates.
    for (let i = 1; i < indices.length; i += 1) {
      expect(indices[i]!).toBeGreaterThan(indices[i - 1]!);
    }
  });

  it('measures real heights and avoids 0px collapse when hidden under Activity or in jsdom', () => {
    const cache = new Map<string | number | bigint, number>([['row-1', 88]]);
    const instance = {
      options: {
        horizontal: false,
        getItemKey: (idx: number) => `row-${idx}`,
        estimateSize: () => 72,
      },
      indexFromElement: () => 1,
      itemSizeCache: cache,
    } as unknown as Virtualizer<Element, Element>;

    const visibleEl = {
      getBoundingClientRect: () => ({ width: 300, height: 94.4 }),
    } as unknown as Element;
    expect(safeMeasureElement(visibleEl, undefined, instance)).toBe(94);

    // ResizeObserver borderBoxSize wins when non-zero.
    const entry = {
      borderBoxSize: [{ blockSize: 102.6, inlineSize: 300 }],
    } as unknown as ResizeObserverEntry;
    expect(safeMeasureElement(visibleEl, entry, instance)).toBe(103);

    // Hidden / 0px collapse falls back to cached size instead of 0.
    const hiddenEl = {
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
    } as unknown as Element;
    expect(safeMeasureElement(hiddenEl, undefined, instance)).toBe(88);

    // Uncached hidden element falls back to estimateSize.
    const uncachedInstance = {
      ...instance,
      indexFromElement: vi.fn(() => 2),
    } as unknown as Virtualizer<Element, Element>;
    expect(safeMeasureElement(hiddenEl, undefined, uncachedInstance)).toBe(72);
  });

  it('resolves rem custom properties and pillar bar height in readStickyTopInset without turning rem into raw px', () => {
    const barEl = {
      getBoundingClientRect: () => ({
        height: 44.2,
        width: 800,
        top: 56,
        left: 0,
        bottom: 100.2,
        right: 800,
      }),
    } as unknown as HTMLElement;
    const scopeEl = {
      querySelector: (sel: string) => (sel === '.pillar-bar' ? barEl : null),
    } as unknown as HTMLElement;
    const listEl = {
      querySelector: () => null,
      closest: () => scopeEl,
    } as unknown as HTMLElement;

    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    try {
      (globalThis as Record<string, unknown>).document = {
        documentElement: {},
        querySelector: () => null,
      };
      (globalThis as Record<string, unknown>).window = {
        getComputedStyle: () => ({
          fontSize: '16px',
          getPropertyValue: (name: string) => {
            if (name === '--workspace-sticky-top') return '3.5rem';
            if (name === '--pillar-bar-size') return '2.75rem';
            return '';
          },
        }),
      };
      // 3.5rem * 16px = 56px + 44px bar = 100px (never 3.5 + 44 = 48px!).
      expect(readStickyTopInset(listEl, 0)).toBe(100);
    } finally {
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).document = origDocument;
    }
  });
});
