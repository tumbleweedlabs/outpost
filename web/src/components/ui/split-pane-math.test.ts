import { describe, expect, it } from 'vitest';
import {
  clampSplitSize,
  parseStoredSplitSize,
  readStoredSplitSize,
  SPLIT_KEY_BIG_STEP_PX,
  SPLIT_KEY_STEP_PX,
  splitBounds,
  splitKeyAction,
  splitPercent,
  writeStoredSplitSize,
} from './split-pane-math';

describe('splitBounds and clampSplitSize', () => {
  const mailRight = { minPrimaryRem: 16, minSecondaryRem: 22 };

  it('computes min and max bounds in pixels from rem limits and container extent', () => {
    expect(splitBounds(1000, mailRight, 16)).toEqual({
      min: 256,
      max: 1000 - 352 - 1,
    });
  });

  it('clamps sizes below min primary and above max leaving room for secondary min + 1px divider', () => {
    expect(clampSplitSize(100, 1000, mailRight, 16)).toBe(256);
    expect(clampSplitSize(900, 1000, mailRight, 16)).toBe(647);
    expect(clampSplitSize(400, 1000, mailRight, 16)).toBe(400);
  });

  it('never drops max below min on tight containers', () => {
    expect(splitBounds(400, mailRight, 16)).toEqual({ min: 256, max: 256 });
    expect(clampSplitSize(500, 400, mailRight, 16)).toBe(256);
    expect(clampSplitSize(100, 400, mailRight, 16)).toBe(256);
  });

  it('scales limits with custom root font size', () => {
    expect(splitBounds(1200, { minPrimaryRem: 15, minSecondaryRem: 20 }, 20)).toEqual({
      min: 300,
      max: 1200 - 400 - 1,
    });
  });
});

describe('splitPercent', () => {
  it('returns rounded percentage or 0 when extent is non-positive', () => {
    expect(splitPercent(320, 1000)).toBe(32);
    expect(splitPercent(333, 1000)).toBe(33);
    expect(splitPercent(320, 0)).toBe(0);
    expect(splitPercent(320, -10)).toBe(0);
  });
});

describe('splitKeyAction', () => {
  it('steps vertical split with ArrowRight/ArrowLeft and Shift modifier in LTR', () => {
    expect(splitKeyAction('ArrowRight', { orientation: 'vertical', current: 320 })).toEqual({
      handled: true,
      next: 320 + SPLIT_KEY_STEP_PX,
    });
    expect(splitKeyAction('ArrowLeft', { orientation: 'vertical', current: 320 })).toEqual({
      handled: true,
      next: 320 - SPLIT_KEY_STEP_PX,
    });
    expect(
      splitKeyAction('ArrowRight', { orientation: 'vertical', shiftKey: true, current: 320 }),
    ).toEqual({
      handled: true,
      next: 320 + SPLIT_KEY_BIG_STEP_PX,
    });
    expect(splitKeyAction('ArrowDown', { orientation: 'vertical', current: 320 })).toEqual({
      handled: false,
    });
  });

  it('flips ArrowLeft/ArrowRight in RTL vertical splits', () => {
    expect(
      splitKeyAction('ArrowLeft', { orientation: 'vertical', rtl: true, current: 320 }),
    ).toEqual({
      handled: true,
      next: 320 + SPLIT_KEY_STEP_PX,
    });
    expect(
      splitKeyAction('ArrowRight', { orientation: 'vertical', rtl: true, current: 320 }),
    ).toEqual({
      handled: true,
      next: 320 - SPLIT_KEY_STEP_PX,
    });
  });

  it('steps horizontal split with ArrowDown/ArrowUp', () => {
    expect(splitKeyAction('ArrowDown', { orientation: 'horizontal', current: 300 })).toEqual({
      handled: true,
      next: 300 + SPLIT_KEY_STEP_PX,
    });
    expect(
      splitKeyAction('ArrowUp', { orientation: 'horizontal', shiftKey: true, current: 300 }),
    ).toEqual({
      handled: true,
      next: 300 - SPLIT_KEY_BIG_STEP_PX,
    });
    expect(splitKeyAction('ArrowRight', { orientation: 'horizontal', current: 300 })).toEqual({
      handled: false,
    });
  });

  it('handles Home, End, and Enter reset in both orientations', () => {
    expect(splitKeyAction('Home', { orientation: 'vertical', current: 320 })).toEqual({
      handled: true,
      next: 0,
    });
    expect(splitKeyAction('End', { orientation: 'vertical', current: 320 })).toEqual({
      handled: true,
      next: Number.MAX_SAFE_INTEGER,
    });
    expect(splitKeyAction('Enter', { orientation: 'horizontal', current: 320 })).toEqual({
      handled: true,
      next: null,
    });
    expect(splitKeyAction('Escape', { orientation: 'vertical', current: 320 })).toEqual({
      handled: false,
    });
  });
});

describe('stored split size persistence helpers', () => {
  it('parses only positive finite numbers', () => {
    expect(parseStoredSplitSize('384')).toBe(384);
    expect(parseStoredSplitSize('384.5')).toBe(384.5);
    expect(parseStoredSplitSize(null)).toBeNull();
    expect(parseStoredSplitSize('')).toBeNull();
    expect(parseStoredSplitSize('0')).toBeNull();
    expect(parseStoredSplitSize('-20')).toBeNull();
    expect(parseStoredSplitSize('NaN')).toBeNull();
    expect(parseStoredSplitSize('Infinity')).toBeNull();
  });

  it('reads, writes, and clears independent keys safely', () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
    };

    writeStoredSplitSize('outpost.notes.split', 412.6, storage);
    writeStoredSplitSize('outpost.contacts.split', 290.2, storage);

    expect(readStoredSplitSize('outpost.notes.split', storage)).toBe(413);
    expect(readStoredSplitSize('outpost.contacts.split', storage)).toBe(290);
    expect(readStoredSplitSize('outpost.mail.split.right_split', storage)).toBeNull();

    writeStoredSplitSize('outpost.notes.split', null, storage);
    expect(readStoredSplitSize('outpost.notes.split', storage)).toBeNull();
    expect(readStoredSplitSize('outpost.contacts.split', storage)).toBe(290);
  });

  it('swallows storage errors gracefully', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readStoredSplitSize('outpost.notes.split', broken)).toBeNull();
    expect(() => writeStoredSplitSize('outpost.notes.split', 320, broken)).not.toThrow();
    expect(() => writeStoredSplitSize('outpost.notes.split', null, broken)).not.toThrow();
  });
});
