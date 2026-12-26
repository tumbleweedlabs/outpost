export const PREVIEW_SWIPE_EDGE_BEZEL_PX = 24;
export const PREVIEW_SWIPE_LOCK_DISTANCE_PX = 10;
export const PREVIEW_SWIPE_AXIS_RATIO = 1.4;
export const PREVIEW_HORIZONTAL_BOUNDARY_MAX_PX = 56;
export const PREVIEW_HORIZONTAL_BOUNDARY_RESISTANCE = 0.28;
export const PREVIEW_HORIZONTAL_COMMIT_VELOCITY_PX_S = 450;
export const PREVIEW_DISMISS_COMMIT_VELOCITY_PX_S = 520;
export const PREVIEW_DISMISS_BACKDROP_FADE_DISTANCE_PX = 280;
export const PREVIEW_REVERSE_FLICK_CANCEL_VELOCITY_PX_S = 120;

export type PreviewSwipeAxis = 'horizontal' | 'dismiss';

export interface PreviewSwipeEligibility {
  allowHorizontal: boolean;
  allowDismiss: boolean;
}

export interface PreviewSwipeStartInput {
  pointerType: string;
  isPrimary: boolean;
  clientX: number;
  viewportWidth: number;
  isZoomed: boolean;
  isModal: boolean;
  canNavigate: boolean;
  isInteractiveTarget: boolean;
  isHorizontalScroller: boolean;
  verticalScrollTop: number;
}

export interface PreviewSwipeReleaseInput {
  axis: PreviewSwipeAxis;
  dx: number;
  dy: number;
  velocityX: number;
  velocityY: number;
  stageWidth: number;
  stageHeight: number;
  hasPrev: boolean;
  hasNext: boolean;
}

/**
 * Returns true when a touch begins inside the symmetric browser edge-navigation
 * bezel (default 24px from either the left or right viewport edge).
 */
export function isPreviewTouchInViewportEdgeBezel(
  clientX: number,
  viewportWidth: number,
  edgeBezelPx = PREVIEW_SWIPE_EDGE_BEZEL_PX,
): boolean {
  if (viewportWidth <= 0) return false;
  return clientX <= edgeBezelPx || clientX >= viewportWidth - edgeBezelPx;
}

/**
 * Determines which touch swipe axes may activate on a FilePreviewer pointerdown.
 */
export function evaluatePreviewSwipeStart(input: PreviewSwipeStartInput): PreviewSwipeEligibility {
  if (
    input.pointerType === 'mouse' ||
    !input.isPrimary ||
    input.isZoomed ||
    input.isInteractiveTarget
  ) {
    return { allowHorizontal: false, allowDismiss: false };
  }
  const inEdgeBezel = isPreviewTouchInViewportEdgeBezel(input.clientX, input.viewportWidth);
  return {
    allowHorizontal: input.canNavigate && !inEdgeBezel && !input.isHorizontalScroller,
    allowDismiss: input.isModal && input.verticalScrollTop <= 1,
  };
}

/**
 * Resolves the locked gesture axis once movement clears the dead-zone slop.
 * Returns `null` while undecided, `'horizontal'` / `'dismiss'` when locked,
 * or `'cancel'` when native scrolling or a disallowed axis should take over.
 */
export function resolvePreviewSwipeAxis(
  dx: number,
  dy: number,
  eligibility: PreviewSwipeEligibility,
): PreviewSwipeAxis | 'cancel' | null {
  if (!eligibility.allowHorizontal && !eligibility.allowDismiss) return 'cancel';
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < PREVIEW_SWIPE_LOCK_DISTANCE_PX && absY < PREVIEW_SWIPE_LOCK_DISTANCE_PX) {
    return null;
  }
  if (absX >= PREVIEW_SWIPE_LOCK_DISTANCE_PX && absX > absY * PREVIEW_SWIPE_AXIS_RATIO) {
    return eligibility.allowHorizontal ? 'horizontal' : 'cancel';
  }
  if (absY >= PREVIEW_SWIPE_LOCK_DISTANCE_PX && absY > absX * PREVIEW_SWIPE_AXIS_RATIO) {
    if (dy > 0 && eligibility.allowDismiss) return 'dismiss';
    return 'cancel';
  }
  if (Math.hypot(dx, dy) >= PREVIEW_SWIPE_LOCK_DISTANCE_PX * 2.5) {
    return 'cancel';
  }
  return null;
}

/**
 * Computes the horizontal stage translation in pixels, tracking 1:1 when a
 * neighbor exists and applying bounded elastic rubber-band resistance at edges.
 */
export function computePreviewHorizontalDragOffset({
  dx,
  hasPrev,
  hasNext,
  stageWidth,
}: {
  dx: number;
  hasPrev: boolean;
  hasNext: boolean;
  stageWidth: number;
}): number {
  const limit = stageWidth > 0 ? stageWidth : 390;
  if (dx < 0) {
    if (hasNext) return Math.max(-limit, dx);
    return (
      -PREVIEW_HORIZONTAL_BOUNDARY_MAX_PX *
      (1 - Math.exp((-Math.abs(dx) * PREVIEW_HORIZONTAL_BOUNDARY_RESISTANCE) / PREVIEW_HORIZONTAL_BOUNDARY_MAX_PX))
    );
  }
  if (dx > 0) {
    if (hasPrev) return Math.min(limit, dx);
    return (
      PREVIEW_HORIZONTAL_BOUNDARY_MAX_PX *
      (1 - Math.exp((-Math.abs(dx) * PREVIEW_HORIZONTAL_BOUNDARY_RESISTANCE) / PREVIEW_HORIZONTAL_BOUNDARY_MAX_PX))
    );
  }
  return 0;
}

/**
 * Computes the downward stage translation and subtle backdrop opacity fade
 * during a modal swipe-down dismiss gesture.
 */
export function computePreviewDismissDrag({
  dy,
}: {
  dy: number;
}): { translateY: number; backdropOpacity: number } {
  const translateY = Math.max(0, dy);
  const progress = Math.min(1, translateY / PREVIEW_DISMISS_BACKDROP_FADE_DISTANCE_PX);
  const backdropOpacity = Math.max(0.15, 1 - progress * 0.75);
  return { translateY, backdropOpacity };
}

/**
 * Decides the final action on pointer release after an axis has locked.
 */
export function resolvePreviewSwipeRelease(
  input: PreviewSwipeReleaseInput,
): 'prev' | 'next' | 'dismiss' | 'snap-back' {
  if (input.axis === 'horizontal') {
    const width = input.stageWidth > 0 ? input.stageWidth : 390;
    const threshold = Math.min(96, Math.max(56, width * 0.18));
    if (input.dx < 0 && input.hasNext) {
      if (input.velocityX >= PREVIEW_REVERSE_FLICK_CANCEL_VELOCITY_PX_S) return 'snap-back';
      if (
        -input.dx >= threshold ||
        (-input.dx >= 28 && -input.velocityX >= PREVIEW_HORIZONTAL_COMMIT_VELOCITY_PX_S)
      ) {
        return 'next';
      }
    } else if (input.dx > 0 && input.hasPrev) {
      if (input.velocityX <= -PREVIEW_REVERSE_FLICK_CANCEL_VELOCITY_PX_S) return 'snap-back';
      if (
        input.dx >= threshold ||
        (input.dx >= 28 && input.velocityX >= PREVIEW_HORIZONTAL_COMMIT_VELOCITY_PX_S)
      ) {
        return 'prev';
      }
    }
    return 'snap-back';
  }

  const height = input.stageHeight > 0 ? input.stageHeight : 640;
  const dismissThreshold = Math.min(130, Math.max(88, height * 0.18));
  if (input.velocityY <= -PREVIEW_REVERSE_FLICK_CANCEL_VELOCITY_PX_S) return 'snap-back';
  if (
    input.dy >= dismissThreshold ||
    (input.dy >= 36 && input.velocityY >= PREVIEW_DISMISS_COMMIT_VELOCITY_PX_S)
  ) {
    return 'dismiss';
  }
  return 'snap-back';
}
