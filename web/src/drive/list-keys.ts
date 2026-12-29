/*
 * Arrow keys in the Drive list move to the row or card that sits next to the
 * focused one on screen, so the same rule works for the table (up and down)
 * and the grid (all four directions, wrapping or not).
 */

export type Direction = 'up' | 'down' | 'left' | 'right';
type Box = Pick<DOMRectReadOnly, 'top' | 'bottom' | 'left' | 'right'>;

export const arrowDirections: Record<string, Direction> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
};

// Sub-pixel rounding can leave neighbours overlapping by a fraction of a pixel.
const tolerance = 1;

/**
 * The index of the box nearest to `from` in `direction`, or -1 when nothing
 * lies that way (the caller then leaves the key to the browser, which
 * scrolls). A box counts only when its near edge is at or past `from`'s far
 * edge. Boxes that line up with `from` on the other axis win; among them the
 * smallest gap wins, then the closest centre.
 */
export function nearestInDirection(from: Box, boxes: readonly Box[], direction: Direction): number {
  const vertical = direction === 'up' || direction === 'down';
  const gap = (box: Box) => {
    switch (direction) {
      case 'down':
        return box.top - from.bottom;
      case 'up':
        return from.top - box.bottom;
      case 'right':
        return box.left - from.right;
      case 'left':
        return from.left - box.right;
    }
  };
  const centre = (box: Box) => (vertical ? (box.left + box.right) / 2 : (box.top + box.bottom) / 2);
  const overlaps = (box: Box) =>
    vertical
      ? box.left < from.right && box.right > from.left
      : box.top < from.bottom && box.bottom > from.top;
  const fromCentre = centre(from);

  let best = -1;
  let bestAligned = false;
  let bestScore = Infinity;
  boxes.forEach((box, index) => {
    const distance = gap(box);
    if (distance < -tolerance) return;
    const offset = Math.abs(centre(box) - fromCentre);
    const aligned = overlaps(box);
    // Aligned boxes compare by gap then offset; the rest by a weighted sum.
    const score = aligned ? distance * 1e6 + offset : distance + 2 * offset;
    if ((aligned && !bestAligned) || (aligned === bestAligned && score < bestScore)) {
      best = index;
      bestAligned = aligned;
      bestScore = score;
    }
  });
  return best;
}
