import { describe, expect, it } from 'vitest';
import {
  ALPHABET,
  COMPACT_RAIL_HEIGHT_PX,
  isCompactedSlot,
  nextPopulatedSlot,
  resolveNearestPopulated,
  resolveSlotIndex,
  shouldCompactLabels,
  type RailSection,
} from './letter-rail';

function sectionMap(letters: string[]): Map<string, RailSection> {
  const map = new Map<string, RailSection>();
  letters.forEach((letter, i) => {
    map.set(letter, { letter, top: i * 100, sectionOffset: i * 10, startCursor: `cur:${letter}` });
  });
  return map;
}

describe('letter-rail geometry and keyboard navigation', () => {
  it('renders 27 stable slots from A through Z plus #', () => {
    expect(ALPHABET).toHaveLength(27);
    expect(ALPHABET[0]).toBe('A');
    expect(ALPHABET[13]).toBe('N');
    expect(ALPHABET[25]).toBe('Z');
    expect(ALPHABET[26]).toBe('#');
  });

  it('maps pointer Y coordinates cleanly across all 27 slots and clamps out-of-bounds drags', () => {
    const top = 100;
    const height = 270; // 10px per slot
    expect(resolveSlotIndex(50, top, height)).toBe(0);
    expect(resolveSlotIndex(100, top, height)).toBe(0);
    expect(resolveSlotIndex(105, top, height)).toBe(0);
    expect(resolveSlotIndex(235, top, height)).toBe(13); // N
    expect(resolveSlotIndex(365, top, height)).toBe(26); // #
    expect(resolveSlotIndex(500, top, height)).toBe(26);
  });

  it('snaps empty letters cleanly to the nearest populated letter', () => {
    const populated = sectionMap(['A', 'M', 'N', 'Z']);
    expect(resolveNearestPopulated(0, populated)?.letter).toBe('A');
    expect(resolveNearestPopulated(13, populated)?.letter).toBe('N');
    // J (9) is distance 3 from M (12) vs 9 from A (0) -> snaps to M.
    expect(resolveNearestPopulated(9, populated)?.letter).toBe('M');
    // C (2) is distance 2 from A (0) vs 10 from M (12) -> snaps to A.
    expect(resolveNearestPopulated(2, populated)?.letter).toBe('A');
    // # (26) snaps to Z (25).
    expect(resolveNearestPopulated(26, populated)?.letter).toBe('Z');
    // Empty map returns undefined.
    expect(resolveNearestPopulated(13, new Map())).toBeUndefined();
  });

  it('steps roving keyboard focus across populated letters only', () => {
    const populated = sectionMap(['B', 'N', 'Z']);
    const bIdx = ALPHABET.indexOf('B');
    const nIdx = ALPHABET.indexOf('N');
    const zIdx = ALPHABET.indexOf('Z');

    expect(nextPopulatedSlot(-1, 'start', populated)).toBe(bIdx);
    expect(nextPopulatedSlot(bIdx, 1, populated)).toBe(nIdx);
    expect(nextPopulatedSlot(nIdx, 1, populated)).toBe(zIdx);
    expect(nextPopulatedSlot(zIdx, 1, populated)).toBe(zIdx);
    expect(nextPopulatedSlot(zIdx, -1, populated)).toBe(nIdx);
    expect(nextPopulatedSlot(nIdx, -1, populated)).toBe(bIdx);
    expect(nextPopulatedSlot(bIdx, -1, populated)).toBe(bIdx);
    expect(nextPopulatedSlot(bIdx, 'end', populated)).toBe(zIdx);
  });

  it('compacts odd intermediate labels on short rails while keeping endpoints visible', () => {
    expect(shouldCompactLabels(COMPACT_RAIL_HEIGHT_PX - 1)).toBe(true);
    expect(shouldCompactLabels(COMPACT_RAIL_HEIGHT_PX)).toBe(false);
    expect(shouldCompactLabels(0)).toBe(false);

    expect(isCompactedSlot(0, true)).toBe(false); // A
    expect(isCompactedSlot(1, true)).toBe(true);  // B -> •
    expect(isCompactedSlot(2, true)).toBe(false); // C
    expect(isCompactedSlot(25, true)).toBe(true); // Z -> •
    expect(isCompactedSlot(26, true)).toBe(false); // #
    expect(isCompactedSlot(1, false)).toBe(false);
  });
});
