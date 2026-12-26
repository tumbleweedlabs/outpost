import { describe, expect, it } from 'vitest';
import {
  PREVIEW_HORIZONTAL_BOUNDARY_MAX_PX,
  PREVIEW_SWIPE_EDGE_BEZEL_PX,
  computePreviewDismissDrag,
  computePreviewHorizontalDragOffset,
  evaluatePreviewSwipeStart,
  isPreviewTouchInViewportEdgeBezel,
  resolvePreviewSwipeAxis,
  resolvePreviewSwipeRelease,
} from './preview-swipe';

describe('preview-swipe', () => {
  it('excludes symmetric 24px left and right viewport edges', () => {
    expect(PREVIEW_SWIPE_EDGE_BEZEL_PX).toBe(24);
    expect(isPreviewTouchInViewportEdgeBezel(0, 390)).toBe(true);
    expect(isPreviewTouchInViewportEdgeBezel(24, 390)).toBe(true);
    expect(isPreviewTouchInViewportEdgeBezel(25, 390)).toBe(false);
    expect(isPreviewTouchInViewportEdgeBezel(365, 390)).toBe(false);
    expect(isPreviewTouchInViewportEdgeBezel(366, 390)).toBe(true);
    expect(isPreviewTouchInViewportEdgeBezel(1000, 1024)).toBe(true);
    expect(isPreviewTouchInViewportEdgeBezel(999, 1024)).toBe(false);
    expect(isPreviewTouchInViewportEdgeBezel(10, 0)).toBe(false);
  });

  it('evaluates start eligibility across pointer types, zoom, modal/embedded modes, scrollers, and edge bezels', () => {
    const base = {
      pointerType: 'touch',
      isPrimary: true,
      clientX: 200,
      viewportWidth: 390,
      isZoomed: false,
      isModal: true,
      canNavigate: true,
      isInteractiveTarget: false,
      isHorizontalScroller: false,
      verticalScrollTop: 0,
    };

    // Unzoomed modal touch in safe zone allows both horizontal nav and vertical dismiss
    expect(evaluatePreviewSwipeStart(base)).toEqual({ allowHorizontal: true, allowDismiss: true });

    // Pen pointer is also allowed (pointerType !== 'mouse')
    expect(evaluatePreviewSwipeStart({ ...base, pointerType: 'pen' })).toEqual({
      allowHorizontal: true,
      allowDismiss: true,
    });

    // Mouse pointer and secondary multi-touch pointers are always disabled
    expect(evaluatePreviewSwipeStart({ ...base, pointerType: 'mouse' })).toEqual({
      allowHorizontal: false,
      allowDismiss: false,
    });
    expect(evaluatePreviewSwipeStart({ ...base, isPrimary: false })).toEqual({
      allowHorizontal: false,
      allowDismiss: false,
    });

    // Zoomed-in previews disable both horizontal nav and swipe-down dismiss
    expect(evaluatePreviewSwipeStart({ ...base, isZoomed: true })).toEqual({
      allowHorizontal: false,
      allowDismiss: false,
    });

    // Interactive targets (buttons, inputs, media controls) disable both
    expect(evaluatePreviewSwipeStart({ ...base, isInteractiveTarget: true })).toEqual({
      allowHorizontal: false,
      allowDismiss: false,
    });

    // Embedded mode (public Share Links) NEVER allows swipe-down dismiss, while still allowing multi-item horizontal nav
    expect(evaluatePreviewSwipeStart({ ...base, isModal: false })).toEqual({
      allowHorizontal: true,
      allowDismiss: false,
    });

    // Single-item modal allows dismiss but not horizontal nav
    expect(evaluatePreviewSwipeStart({ ...base, canNavigate: false })).toEqual({
      allowHorizontal: false,
      allowDismiss: true,
    });

    // 24px left/right edge bezel disables horizontal nav
    expect(evaluatePreviewSwipeStart({ ...base, clientX: 20 })).toEqual({
      allowHorizontal: false,
      allowDismiss: true,
    });
    expect(evaluatePreviewSwipeStart({ ...base, clientX: 370 })).toEqual({
      allowHorizontal: false,
      allowDismiss: true,
    });

    // Horizontally scrollable preview (wide table/code/PDF) disables horizontal nav while keeping top-of-doc dismiss
    expect(evaluatePreviewSwipeStart({ ...base, isHorizontalScroller: true })).toEqual({
      allowHorizontal: false,
      allowDismiss: true,
    });

    // Vertically scrolled document (scrollTop > 1) disables swipe-down dismiss; scrollTop <= 1 keeps it enabled
    expect(evaluatePreviewSwipeStart({ ...base, verticalScrollTop: 1 })).toEqual({
      allowHorizontal: true,
      allowDismiss: true,
    });
    expect(evaluatePreviewSwipeStart({ ...base, verticalScrollTop: 1.5 })).toEqual({
      allowHorizontal: true,
      allowDismiss: false,
    });
  });

  it('locks horizontal or downward-dismiss axes cleanly and cancels on upward scroll or disallowed directions', () => {
    const both = { allowHorizontal: true, allowDismiss: true };
    expect(resolvePreviewSwipeAxis(4, 3, both)).toBeNull();
    expect(resolvePreviewSwipeAxis(-18, 4, both)).toBe('horizontal');
    expect(resolvePreviewSwipeAxis(18, -3, both)).toBe('horizontal');
    expect(resolvePreviewSwipeAxis(3, 18, both)).toBe('dismiss');
    // Swiping up cancels so vertical scrolling runs naturally
    expect(resolvePreviewSwipeAxis(3, -18, both)).toBe('cancel');

    // Disallowed axis cancels immediately once threshold passes
    expect(resolvePreviewSwipeAxis(-18, 2, { allowHorizontal: false, allowDismiss: true })).toBe('cancel');
    expect(resolvePreviewSwipeAxis(2, 18, { allowHorizontal: true, allowDismiss: false })).toBe('cancel');
    expect(resolvePreviewSwipeAxis(0, 0, { allowHorizontal: false, allowDismiss: false })).toBe('cancel');

    // Ambiguous 45-degree drag cancels rather than locking unexpectedly
    expect(resolvePreviewSwipeAxis(25, 25, both)).toBe('cancel');
  });

  it('tracks 1:1 toward available neighbors and applies bounded rubber-band at first/last item edges', () => {
    expect(computePreviewHorizontalDragOffset({ dx: -120, hasPrev: true, hasNext: true, stageWidth: 390 })).toBe(-120);
    expect(computePreviewHorizontalDragOffset({ dx: 120, hasPrev: true, hasNext: true, stageWidth: 390 })).toBe(120);

    // At first item (no prev), dragging right is bounded and monotonic
    const smallEdge = computePreviewHorizontalDragOffset({ dx: 40, hasPrev: false, hasNext: true, stageWidth: 390 });
    const hugeEdge = computePreviewHorizontalDragOffset({ dx: 500, hasPrev: false, hasNext: true, stageWidth: 390 });
    expect(smallEdge).toBeGreaterThan(0);
    expect(smallEdge).toBeLessThan(40);
    expect(hugeEdge).toBeGreaterThan(smallEdge);
    expect(hugeEdge).toBeLessThanOrEqual(PREVIEW_HORIZONTAL_BOUNDARY_MAX_PX);

    // At last item (no next), dragging left is symmetric negative bounded rubber-band
    const lastSmall = computePreviewHorizontalDragOffset({ dx: -40, hasPrev: true, hasNext: false, stageWidth: 390 });
    const lastHuge = computePreviewHorizontalDragOffset({ dx: -500, hasPrev: true, hasNext: false, stageWidth: 390 });
    expect(lastSmall).toBe(-smallEdge);
    expect(lastHuge).toBe(-hugeEdge);
  });

  it('computes downward dismiss translation and subtle backdrop fade', () => {
    expect(computePreviewDismissDrag({ dy: -20 })).toEqual({ translateY: 0, backdropOpacity: 1 });
    const mid = computePreviewDismissDrag({ dy: 140 });
    expect(mid.translateY).toBe(140);
    expect(mid.backdropOpacity).toBeLessThan(1);
    expect(mid.backdropOpacity).toBeGreaterThan(0.2);
    const far = computePreviewDismissDrag({ dy: 800 });
    expect(far.translateY).toBe(800);
    expect(far.backdropOpacity).toBeGreaterThanOrEqual(0.15);
  });

  it('resolves horizontal prev/next and vertical dismiss releases with distance, velocity, boundary, and reverse-flick guards', () => {
    // Horizontal next/prev by distance
    expect(resolvePreviewSwipeRelease({
      axis: 'horizontal', dx: -100, dy: 0, velocityX: -100, velocityY: 0, stageWidth: 390, stageHeight: 700, hasPrev: true, hasNext: true,
    })).toBe('next');
    expect(resolvePreviewSwipeRelease({
      axis: 'horizontal', dx: 100, dy: 0, velocityX: 100, velocityY: 0, stageWidth: 390, stageHeight: 700, hasPrev: true, hasNext: true,
    })).toBe('prev');

    // Horizontal quick flick past minimum distance commits
    expect(resolvePreviewSwipeRelease({
      axis: 'horizontal', dx: -36, dy: 0, velocityX: -600, velocityY: 0, stageWidth: 390, stageHeight: 700, hasPrev: true, hasNext: true,
    })).toBe('next');

    // Reverse flick back cancels commit even past distance
    expect(resolvePreviewSwipeRelease({
      axis: 'horizontal', dx: -100, dy: 0, velocityX: 250, velocityY: 0, stageWidth: 390, stageHeight: 700, hasPrev: true, hasNext: true,
    })).toBe('snap-back');

    // At first/last item, dragging past threshold snaps back instead of stepping out of bounds
    expect(resolvePreviewSwipeRelease({
      axis: 'horizontal', dx: 150, dy: 0, velocityX: 400, velocityY: 0, stageWidth: 390, stageHeight: 700, hasPrev: false, hasNext: true,
    })).toBe('snap-back');
    expect(resolvePreviewSwipeRelease({
      axis: 'horizontal', dx: -150, dy: 0, velocityX: -400, velocityY: 0, stageWidth: 390, stageHeight: 700, hasPrev: true, hasNext: false,
    })).toBe('snap-back');

    // Short horizontal drag snaps back
    expect(resolvePreviewSwipeRelease({
      axis: 'horizontal', dx: -30, dy: 0, velocityX: -50, velocityY: 0, stageWidth: 390, stageHeight: 700, hasPrev: true, hasNext: true,
    })).toBe('snap-back');

    // Vertical dismiss by distance or velocity, blocked by short drag or upward flick
    expect(resolvePreviewSwipeRelease({
      axis: 'dismiss', dx: 0, dy: 140, velocityX: 0, velocityY: 80, stageWidth: 390, stageHeight: 700, hasPrev: false, hasNext: false,
    })).toBe('dismiss');
    expect(resolvePreviewSwipeRelease({
      axis: 'dismiss', dx: 0, dy: 45, velocityX: 0, velocityY: 650, stageWidth: 390, stageHeight: 700, hasPrev: false, hasNext: false,
    })).toBe('dismiss');
    expect(resolvePreviewSwipeRelease({
      axis: 'dismiss', dx: 0, dy: 50, velocityX: 0, velocityY: 40, stageWidth: 390, stageHeight: 700, hasPrev: false, hasNext: false,
    })).toBe('snap-back');
    expect(resolvePreviewSwipeRelease({
      axis: 'dismiss', dx: 0, dy: 140, velocityX: 0, velocityY: -220, stageWidth: 390, stageHeight: 700, hasPrev: false, hasNext: false,
    })).toBe('snap-back');
  });
});
