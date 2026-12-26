import { describe, expect, it } from 'vitest';
import {
  SWIPE_DEFAULT_ACTION_WIDTH,
  SWIPE_NARROW_ROW_WIDTH,
  SWIPE_REMOVE_OFFSCREEN_MARGIN,
  SWIPE_WEB_EDGE_BEZEL_EXCLUSION,
  applySwipeResistance,
  computeCommitThreshold,
  computeSwipeDragStep,
  isTouchInViewportEdgeBezel,
  resolveMaxSecondarySwipeActions,
  resolveSwipeRelease,
} from '@outpost/swipe-math';

describe('@outpost/swipe-math', () => {
  it('excludes symmetric 24px left and right viewport edge bezels for mobile web browser gestures', () => {
    expect(SWIPE_WEB_EDGE_BEZEL_EXCLUSION).toBe(24);
    expect(isTouchInViewportEdgeBezel(0, 390)).toBe(true);
    expect(isTouchInViewportEdgeBezel(24, 390)).toBe(true);
    expect(isTouchInViewportEdgeBezel(24.5, 390)).toBe(false);
    expect(isTouchInViewportEdgeBezel(195, 390)).toBe(false);
    expect(isTouchInViewportEdgeBezel(365.5, 390)).toBe(false);
    expect(isTouchInViewportEdgeBezel(366, 390)).toBe(true);
    expect(isTouchInViewportEdgeBezel(390, 390)).toBe(true);

    // Inner tablet split-pane divider at x=320 inside a 1024px viewport is NOT excluded.
    expect(isTouchInViewportEdgeBezel(320, 1024)).toBe(false);
    expect(isTouchInViewportEdgeBezel(1000, 1024)).toBe(true);

    // Zero/invalid bezel or viewport width returns false safely.
    expect(isTouchInViewportEdgeBezel(10, 390, 0)).toBe(false);
    expect(isTouchInViewportEdgeBezel(10, 0)).toBe(false);
  });

  it('caps secondary swipe actions to 1 when row width is narrower than 380px', () => {
    expect(SWIPE_NARROW_ROW_WIDTH).toBe(380);
    expect(resolveMaxSecondarySwipeActions(379)).toBe(1);
    expect(resolveMaxSecondarySwipeActions(320)).toBe(1);
    expect(resolveMaxSecondarySwipeActions(380)).toBe(2);
    expect(resolveMaxSecondarySwipeActions(390)).toBe(2);
    expect(resolveMaxSecondarySwipeActions(520)).toBe(2);
    // Unmeasured (0) falls back to defaultMax so SSR/first paint doesn't unexpectedly drop actions.
    expect(resolveMaxSecondarySwipeActions(0)).toBe(2);
    // Respects smaller explicit defaultMax.
    expect(resolveMaxSecondarySwipeActions(320, 0)).toBe(0);
    expect(resolveMaxSecondarySwipeActions(450, 1)).toBe(1);
  });

  it('enforces proportional commit thresholds, progressive resistance, and closing-direction safety', () => {
    const trayWidth = 3 * SWIPE_DEFAULT_ACTION_WIDTH;
    const threshold = computeCommitThreshold(trayWidth, 390);
    expect(threshold).toBe(276);

    // 1:1 tracking inside tray width, progressive damping beyond.
    expect(applySwipeResistance(-120, trayWidth, threshold, 390, true)).toBe(-120);
    const damped = Math.abs(applySwipeResistance(-260, trayWidth, threshold, 390, true));
    expect(damped).toBeGreaterThan(trayWidth);
    expect(damped).toBeLessThan(260);

    // Full swipe past threshold with opening velocity commits removing action off-screen.
    const commit = resolveSwipeRelease({
      startOffset: 0,
      translationX: -280,
      velocityX: -600,
      leftTrayWidth: trayWidth,
      rightTrayWidth: 68,
      rowWidth: 390,
      canFullSwipeLeft: true,
      canFullSwipeRight: true,
      leftPrimaryKind: 'removing',
    });
    expect(commit.outcome).toBe('commit');
    expect(commit.commitSide).toBe('left');
    expect(commit.commitKind).toBe('removing');
    expect(commit.targetOffset).toBe(-(390 + SWIPE_REMOVE_OFFSCREEN_MARGIN));

    // Reversing toward 0 never arms or commits.
    const reversedStep = computeSwipeDragStep({
      startOffset: -trayWidth,
      translationX: 40,
      velocityX: 120,
      leftTrayWidth: trayWidth,
      rightTrayWidth: 68,
      rowWidth: 390,
      canFullSwipeLeft: true,
      canFullSwipeRight: true,
    });
    expect(reversedStep.armedSide).toBeNull();

    const reversedRelease = resolveSwipeRelease({
      startOffset: 0,
      translationX: -285,
      velocityX: 250,
      leftTrayWidth: trayWidth,
      rightTrayWidth: 68,
      rowWidth: 390,
      canFullSwipeLeft: true,
      canFullSwipeRight: true,
      leftPrimaryKind: 'removing',
    });
    expect(reversedRelease.outcome).toBe('close');
    expect(reversedRelease.commitSide).toBeNull();
  });
});
