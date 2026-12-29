import { describe, expect, it } from 'vitest';
import { nearestInDirection } from './list-keys';

const box = (left: number, top: number, width = 100, height = 40) => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
});

describe('nearestInDirection', () => {
  it('moves between table rows and leaves sideways keys to the browser', () => {
    const rows = [box(0, 0, 800), box(0, 40, 800), box(0, 80, 800)];
    expect(nearestInDirection(rows[1]!, rows, 'down')).toBe(2);
    expect(nearestInDirection(rows[1]!, rows, 'up')).toBe(0);
    expect(nearestInDirection(rows[2]!, rows, 'down')).toBe(-1);
    expect(nearestInDirection(rows[1]!, rows, 'left')).toBe(-1);
    expect(nearestInDirection(rows[1]!, rows, 'right')).toBe(-1);
  });

  it('moves through a grid by what lines up on screen', () => {
    // Two rows of three cards; the second row is one card short.
    const cards = [box(0, 0), box(110, 0), box(220, 0), box(0, 50), box(110, 50)];
    expect(nearestInDirection(cards[1]!, cards, 'right')).toBe(2);
    expect(nearestInDirection(cards[1]!, cards, 'left')).toBe(0);
    expect(nearestInDirection(cards[1]!, cards, 'down')).toBe(4);
    expect(nearestInDirection(cards[4]!, cards, 'up')).toBe(1);
    // Nothing sits under the last card of the first row, so the nearest card below wins.
    expect(nearestInDirection(cards[2]!, cards, 'down')).toBe(4);
    expect(nearestInDirection(cards[2]!, cards, 'right')).toBe(-1);
  });
});
