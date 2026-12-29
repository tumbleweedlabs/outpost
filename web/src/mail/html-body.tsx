import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ImageOff } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import {
  captureScrollUpgradeAnchor,
  clampPanX,
  computePinchTransform,
  computePreservedScrollTop,
  computeStageHeight,
  hasPendingFrameImages,
  measureHTMLFrame,
  MIN_HTML_FRAME_HEIGHT,
  prepareFullMessageHTML,
  readStageTopInScroll,
  stripRemoteImagesForSafePreview,
  ZOOM_RESET_THRESHOLD,
  type HTMLFrameLayout,
  type ScrollUpgradeAnchor,
} from './html-body-layout';
import {
  fetchMailMessageHTML,
  getSafePlaceholderMailHTML,
  mailMessageHTMLQueryKey,
  supportsMailHTMLInlineCid,
} from './html-body-loader';
import { mailSenderPhotosPrefix } from './sender-avatar';
import './html-body.css';

export type MailMessageHTML = components['schemas']['MailMessageHTMLResource'];

export const mailMessageHTMLKey = mailMessageHTMLQueryKey;

/** Every message's HTML for one User, to refetch after the allowed senders change. */
export const mailMessageHTMLPrefix = (userID: string) => ['mail', userID, 'message-html'] as const;

export const mailRemoteImageSendersKey = (userID: string) =>
  ['mail', userID, 'remote-image-senders'] as const;

export function useMailMessageHTML(
  userID: string,
  messageID: string | null,
  enabled = true,
  loadRemote = false,
) {
  const queryClient = useQueryClient();
  return useQuery<MailMessageHTML>({
    queryKey: mailMessageHTMLKey(userID, messageID ?? '', loadRemote),
    enabled: enabled && Boolean(messageID),
    // Paint prewarmed `load_remote=false` safe HTML immediately on frame 1
    // while `load_remote=true` resolves, instead of flashing "Loading message…".
    placeholderData: (previous) =>
      loadRemote
        ? getSafePlaceholderMailHTML(queryClient, userID, messageID, previous)
        : previous?.id === messageID && !previous.remote_images_loaded
          ? previous
          : undefined,
    queryFn: ({ signal }) =>
      fetchMailMessageHTML(
        messageID as string,
        loadRemote,
        supportsMailHTMLInlineCid(queryClient, userID),
        signal,
      ),
  });
}

interface RemoteImagesNoticeProps {
  userID: string;
  doc: MailMessageHTML;
  loading: boolean;
  onLoad: () => void;
}

/**
 * Compact one-line bar noting that remote images are blocked, with inline
 * actions to load them once or always for this sender. Wraps cleanly on narrow
 * panes and phones without dropping actions.
 */
function RemoteImagesNotice({ userID, doc, loading, onLoad }: RemoteImagesNoticeProps) {
  const client = useQueryClient();
  const [allowing, setAllowing] = useState(false);
  const [error, setError] = useState('');
  const canLoad = doc.remote_image_count > 0 && !doc.remote_images_loaded;
  const busy = loading || allowing;

  async function allowSender() {
    setAllowing(true);
    setError('');
    try {
      requireData(
        await apiClient.POST('/api/v1/mail/remote-image-senders', {
          body: { address: doc.sender_address },
        }),
      );
      if (doc.sender_address) {
        client.setQueriesData<MailMessageHTML>({ queryKey: mailMessageHTMLPrefix(userID) }, (old) =>
          old && old.sender_address === doc.sender_address
            ? { ...old, sender_always_loads: true }
            : old,
        );
      }
      await Promise.all([
        client.invalidateQueries({ queryKey: mailMessageHTMLPrefix(userID) }),
        client.invalidateQueries({ queryKey: mailRemoteImageSendersKey(userID) }),
        client.invalidateQueries({ queryKey: mailSenderPhotosPrefix(userID) }),
      ]);
    } catch {
      setError('Could not save this sender. Try again.');
    } finally {
      setAllowing(false);
    }
  }

  return (
    <div className="mail-remote-notice" data-testid="mail-remote-notice">
      <p role="status" data-testid="mail-remote-blocked">
        <ImageOff size={14} aria-hidden="true" />
        <span>
          {loading ? 'Loading remote images…' : 'Remote images blocked to protect your privacy.'}
        </span>
      </p>
      {canLoad && (
        <div className="mail-remote-actions">
          <button
            type="button"
            className="secondary-button mail-remote-load-btn"
            disabled={busy}
            onClick={onLoad}
            data-testid="mail-load-images"
          >
            Load images
          </button>
          {doc.sender_address && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void allowSender()}
              title={`Always load images from ${doc.sender_address}`}
              data-testid="mail-always-load-images"
            >
              Always load from this sender
            </button>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="inline-error">
          {error}
        </p>
      )}
    </div>
  );
}

export interface FocusableElementLike {
  focus: (options?: FocusOptions) => void;
}

export interface HTMLFrameLike {
  blur: () => void;
  closest: (selector: string) => FocusableElementLike | null;
}

export interface FocusReclaimDocumentLike {
  readonly activeElement: unknown;
  readonly visibilityState: DocumentVisibilityState;
  querySelector: (selector: string) => FocusableElementLike | null;
  addEventListener: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void;
}

export interface FocusReclaimWindowLike {
  addEventListener: (type: 'focus', listener: () => void) => void;
  removeEventListener: (type: 'focus', listener: () => void) => void;
}

const READING_PANE_FOCUS_SELECTOR = '.mail-reading-pane[tabindex], .mail-split-reader[tabindex]';
const SELECTED_ROW_FOCUS_SELECTOR = '.mail-row-item[data-selected="true"] .mail-message-row';

/**
 * When focus is still trapped inside a sandboxed HTML email iframe after the
 * User returns from a link opened in another tab/window, blurs the iframe and
 * moves focus (without scrolling) to a non-text container in the reading pane
 * (or the selected message row) so single-key shortcuts work immediately.
 */
export function reclaimHTMLFrameFocus(
  frame: HTMLFrameLike | null,
  doc: Pick<FocusReclaimDocumentLike, 'activeElement' | 'querySelector'> = document,
): boolean {
  if (!frame || doc.activeElement !== frame) return false;
  frame.blur();
  const target =
    frame.closest(READING_PANE_FOCUS_SELECTOR) ?? doc.querySelector(SELECTED_ROW_FOCUS_SELECTOR);
  target?.focus({ preventScroll: true });
  return true;
}

/**
 * Listens to `document` `visibilitychange` (returning to `visible`) and
 * `window` `focus` to reclaim trapped iframe focus on return to Outpost.
 * Leaves plain clicks inside the iframe untouched while the tab stays visible,
 * so selecting and copying text inside the email body keeps working.
 */
export function attachHTMLFrameFocusReclaim(
  getFrame: () => HTMLFrameLike | null,
  doc: FocusReclaimDocumentLike = document,
  win: FocusReclaimWindowLike = window,
): () => void {
  const reclaim = () => {
    reclaimHTMLFrameFocus(getFrame(), doc);
  };
  const onVisibilityChange = () => {
    if (doc.visibilityState === 'visible') reclaim();
  };
  doc.addEventListener('visibilitychange', onVisibilityChange);
  win.addEventListener('focus', reclaim);
  return () => {
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    win.removeEventListener('focus', reclaim);
  };
}

function touchCoords(touch: Touch): { x: number; y: number } {
  // Real touch devices always populate screenX/screenY (which are invariant to
  // CSS transforms on the iframe). Fall back to clientX/clientY for synthetic
  // tests that omit screen coordinates.
  if (touch.screenX !== 0 || touch.screenY !== 0) {
    return { x: touch.screenX, y: touch.screenY };
  }
  return { x: touch.clientX, y: touch.clientY };
}

interface MailHTMLBodyProps {
  userID: string;
  messageID: string;
  subject: string;
  /** Plain-text alternative, shown when the HTML can't be loaded. */
  textBody?: string;
}

/**
 * Shows a message's sanitized HTML in a sandboxed `srcdoc` frame (`allow-same-origin`
 * with `allow-scripts` strictly OFF and `script-src 'none'`, per ADR-0034).
 * Continuously auto-sizes client-side to full content height with zero nested
 * scrollbars, scales wide tables down to fit pane width, supports custom
 * in-pane pinch-to-zoom on touch devices, and shows a bottom fallback bar only
 * if measurement fails or detects clipping.
 */
export function MailHTMLBody({ userID, messageID, subject, textBody }: MailHTMLBodyProps) {
  const queryClient = useQueryClient();
  // Loading images is a choice for one message at a time: opening another
  // message starts with its images blocked again.
  const [loadRemoteFor, setLoadRemoteFor] = useState<string | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const layoutRef = useRef<HTMLFrameLayout | null>(null);
  const zoomRef = useRef<{ userZoom: number; panX: number }>({ userZoom: 1, panX: 0 });
  const attachedDocRef = useRef<Document | null>(null);
  const frameCleanupRef = useRef<(() => void) | null>(null);
  const measureRafRef = useRef<number | null>(null);
  const measuringRef = useRef(false);
  const prevFrameRef = useRef<{ messageID: string; frameKey: string } | null>(null);
  const lastScrollAnchorRef = useRef<ScrollUpgradeAnchor | null>(null);
  const upgradeFloorRef = useRef<number>(0);

  const [measurementFailed, setMeasurementFailed] = useState(false);
  const [isZoomed, setIsZoomed] = useState(false);

  const loadRemote = loadRemoteFor === messageID;
  const query = useMailMessageHTML(userID, messageID, true, loadRemote);
  const rawDoc = query.data;
  const remoteVerified = query.isSuccess && query.isFetchedAfterMount && !query.isPlaceholderData;
  const needsSafePreview = Boolean(rawDoc && rawDoc.remote_images_loaded && !remoteVerified);

  // A cached document that loads remote images was built under the image
  // settings of its day. Until a fresh post-mount fetch succeeds, never load
  // remote URLs from it; paint prewarmed safe HTML (or a stripped `img-src data:`
  // preview) on frame 1 instead of a loading flash, and keep visible safe HTML
  // if a remote upgrade request fails.
  const doc = useMemo(() => {
    if (!rawDoc) {
      return loadRemote && query.isError
        ? getSafePlaceholderMailHTML(queryClient, userID, messageID)
        : undefined;
    }
    if (!needsSafePreview) return rawDoc;
    return (
      getSafePlaceholderMailHTML(queryClient, userID, messageID) ??
      stripRemoteImagesForSafePreview(rawDoc) ??
      undefined
    );
  }, [loadRemote, messageID, needsSafePreview, query.isError, queryClient, rawDoc, userID]);

  const frameKey = doc ? `${messageID}\n${doc.content_security_policy}` : '';
  const docHTML = doc?.html ?? '';

  useEffect(() => attachHTMLFrameFocusReclaim(() => frameRef.current), []);

  const captureAnchor = (measuredStageHeight?: number) => {
    const stage = stageRef.current;
    if (!stage) return;
    const scrollEl = stage.closest<HTMLElement>('.mail-reader-body');
    const h =
      measuredStageHeight ??
      (Math.max(stage.clientHeight, layoutRef.current?.stageHeight ?? 0) || undefined);
    lastScrollAnchorRef.current = captureScrollUpgradeAnchor(scrollEl, stage, h);
  };

  const applyFrameTransform = useCallback(() => {
    const stage = stageRef.current;
    const frame = frameRef.current;
    const layout = layoutRef.current;
    if (!stage || !frame || !layout) return;

    const stageWidth = Math.max(1, stage.clientWidth);
    const { userZoom } = zoomRef.current;
    const effectiveScale = layout.baseScale * userZoom;
    const panX =
      userZoom > 1
        ? clampPanX(zoomRef.current.panX, stageWidth, layout.unscaledWidth, effectiveScale)
        : 0;
    zoomRef.current.panX = panX;

    const stageHeight = Math.max(
      computeStageHeight(layout.unscaledHeight, effectiveScale),
      upgradeFloorRef.current,
    );
    stage.style.height = `${stageHeight}px`;
    stage.dataset.scale = effectiveScale.toFixed(4);
    stage.dataset.zoom = userZoom.toFixed(4);
    stage.dataset.measured = 'true';

    frame.style.width = `${layout.unscaledWidth}px`;
    frame.style.height = `${layout.unscaledHeight}px`;
    if (userZoom > 1 || layout.baseScale < 0.999) {
      frame.style.transform =
        panX !== 0
          ? `translate3d(${panX}px, 0, 0) scale(${effectiveScale})`
          : `scale(${effectiveScale})`;
    } else {
      frame.style.transform = 'none';
    }
    captureAnchor(stageHeight);
  }, []);

  const resetZoom = useCallback(() => {
    zoomRef.current = { userZoom: 1, panX: 0 };
    setIsZoomed(false);
    applyFrameTransform();
  }, [applyFrameTransform]);

  const measureNow = useCallback(() => {
    const stage = stageRef.current;
    const frame = frameRef.current;
    if (!stage || !frame || measuringRef.current) return;

    const containerWidth = stage.clientWidth;
    if (containerWidth <= 0) return;

    measuringRef.current = true;
    try {
      const result = measureHTMLFrame(frame, containerWidth);
      if (result.status === 'skipped') return;

      if (result.status === 'failed') {
        upgradeFloorRef.current = 0;
        if (result.layout) {
          layoutRef.current = result.layout;
          applyFrameTransform();
        } else {
          stage.style.height = `${Math.max(MIN_HTML_FRAME_HEIGHT, stage.clientHeight || MIN_HTML_FRAME_HEIGHT)}px`;
        }
        stage.dataset.cutoff = 'true';
        setMeasurementFailed(true);
        return;
      }

      if (
        upgradeFloorRef.current > 0 &&
        frame.contentDocument?.readyState === 'complete' &&
        !hasPendingFrameImages(frame.contentDocument)
      ) {
        upgradeFloorRef.current = 0;
      }
      layoutRef.current = result.layout;
      delete stage.dataset.cutoff;
      setMeasurementFailed(false);
      applyFrameTransform();
    } finally {
      measuringRef.current = false;
    }
  }, [applyFrameTransform]);

  const scheduleMeasure = useCallback(() => {
    if (measureRafRef.current !== null) return;
    measureRafRef.current = window.requestAnimationFrame(() => {
      measureRafRef.current = null;
      measureNow();
    });
  }, [measureNow]);

  const attachFrameListeners = useCallback(() => {
    const frame = frameRef.current;
    const stage = stageRef.current;
    if (!frame || !stage) return;

    let frameDoc: Document | null = null;
    try {
      frameDoc = frame.contentDocument;
    } catch {
      setMeasurementFailed(true);
      return;
    }
    if (!frameDoc || !frameDoc.documentElement || !frameDoc.body) {
      setMeasurementFailed(true);
      return;
    }
    if (attachedDocRef.current === frameDoc) {
      return;
    }

    frameCleanupRef.current?.();
    frameCleanupRef.current = null;
    attachedDocRef.current = frameDoc;

    const cleanups: Array<() => void> = [];

    // Re-measure whenever the email document or body changes size (images
    // decoding, details expanding, font swaps, dynamic layout reflows).
    if (typeof ResizeObserver !== 'undefined') {
      const docObserver = new ResizeObserver(() => {
        if (!measuringRef.current) scheduleMeasure();
      });
      docObserver.observe(frameDoc.documentElement);
      docObserver.observe(frameDoc.body);
      cleanups.push(() => docObserver.disconnect());
    }

    // Capture-phase load/error listeners catch every <img> load/error inside
    // the frame, including slow and lazy-loaded images.
    const onResourceEvent = () => scheduleMeasure();
    frameDoc.addEventListener('load', onResourceEvent, true);
    frameDoc.addEventListener('error', onResourceEvent, true);
    cleanups.push(() => {
      frameDoc.removeEventListener('load', onResourceEvent, true);
      frameDoc.removeEventListener('error', onResourceEvent, true);
    });

    // Re-measure when web/system fonts settle inside the frame.
    const fonts = frameDoc.fonts;
    if (fonts) {
      let active = true;
      void fonts.ready.then(() => {
        if (active) scheduleMeasure();
      });
      const onFontDone = () => scheduleMeasure();
      fonts.addEventListener?.('loadingdone', onFontDone);
      cleanups.push(() => {
        active = false;
        fonts.removeEventListener?.('loadingdone', onFontDone);
      });
    }

    // Custom in-pane pinch-to-zoom and zoomed horizontal pan for touch devices
    // so only the email zooms while the phone back row and bottom bar stay 1x.
    let pinch: {
      startDist: number;
      startZoom: number;
      startPanX: number;
      startMidScreenX: number;
      startMidScreenY: number;
      startMidStageX: number;
      startMidStageY: number;
      startScrollTop: number;
      scrollEl: HTMLElement | null;
    } | null = null;

    let pan: {
      startScreenX: number;
      startPanX: number;
    } | null = null;

    const toStageCoords = (touch: Touch, fromFrame: boolean) => {
      if (fromFrame) {
        const layout = layoutRef.current;
        const scale = (layout?.baseScale ?? 1) * zoomRef.current.userZoom;
        return {
          x: zoomRef.current.panX + touch.clientX * scale,
          y: touch.clientY * scale,
        };
      }
      const rect = stage.getBoundingClientRect();
      return {
        x: touch.clientX - rect.left,
        y: touch.clientY - rect.top,
      };
    };

    const startPinchFrom = (touches: TouchList, fromFrame: boolean) => {
      const layout = layoutRef.current;
      const t0 = touches.item(0);
      const t1 = touches.item(1);
      if (!layout || !t0 || !t1) return;
      const p0 = touchCoords(t0);
      const p1 = touchCoords(t1);
      const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      if (!Number.isFinite(dist) || dist < 1) return;

      const s0 = toStageCoords(t0, fromFrame);
      const s1 = toStageCoords(t1, fromFrame);
      const scrollEl = stage.closest<HTMLElement>('.mail-reader-body');
      pinch = {
        startDist: dist,
        startZoom: zoomRef.current.userZoom,
        startPanX: zoomRef.current.panX,
        startMidScreenX: (p0.x + p1.x) / 2,
        startMidScreenY: (p0.y + p1.y) / 2,
        startMidStageX: (s0.x + s1.x) / 2,
        startMidStageY: (s0.y + s1.y) / 2,
        startScrollTop: scrollEl?.scrollTop ?? 0,
        scrollEl,
      };
      pan = null;
    };

    const attachTouchTarget = (target: Document | HTMLElement, fromFrame: boolean) => {
      const onTouchStart = (event: TouchEvent) => {
        if (event.touches.length === 2) {
          startPinchFrom(event.touches, fromFrame);
        } else if (event.touches.length === 1 && zoomRef.current.userZoom > 1) {
          const t0 = event.touches.item(0);
          if (!t0) return;
          const p = touchCoords(t0);
          pan = { startScreenX: p.x, startPanX: zoomRef.current.panX };
          pinch = null;
        }
      };

      const onTouchMove = (event: TouchEvent) => {
        const layout = layoutRef.current;
        if (!layout) return;

        if (event.touches.length === 2) {
          if (!pinch) startPinchFrom(event.touches, fromFrame);
          const t0 = event.touches.item(0);
          const t1 = event.touches.item(1);
          if (!pinch || !t0 || !t1) return;
          event.preventDefault();

          const p0 = touchCoords(t0);
          const p1 = touchCoords(t1);
          const currentDist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
          const currentMidScreenX = (p0.x + p1.x) / 2;
          const currentMidScreenY = (p0.y + p1.y) / 2;
          const currentMidStageX =
            pinch.startMidStageX + (currentMidScreenX - pinch.startMidScreenX);

          const next = computePinchTransform({
            startZoom: pinch.startZoom,
            startDist: pinch.startDist,
            currentDist,
            baseScale: layout.baseScale,
            stageWidth: Math.max(1, stage.clientWidth),
            unscaledWidth: layout.unscaledWidth,
            startPanX: pinch.startPanX,
            startMidX: pinch.startMidStageX,
            currentMidX: currentMidStageX,
          });

          const startScale = layout.baseScale * pinch.startZoom;
          const midContentY = startScale > 0 ? pinch.startMidStageY / startScale : 0;
          const nextMidStageY = midContentY * next.effectiveScale;

          zoomRef.current = { userZoom: next.userZoom, panX: next.panX };
          applyFrameTransform();

          if (pinch.scrollEl) {
            const targetScrollTop =
              pinch.startScrollTop +
              (nextMidStageY - pinch.startMidStageY) -
              (currentMidScreenY - pinch.startMidScreenY);
            pinch.scrollEl.scrollTop = Math.max(0, targetScrollTop);
          }
          setIsZoomed(next.userZoom > ZOOM_RESET_THRESHOLD);
          return;
        }

        if (event.touches.length === 1 && pan && zoomRef.current.userZoom > 1) {
          const t0 = event.touches.item(0);
          if (!t0) return;
          const p = touchCoords(t0);
          const dx = p.x - pan.startScreenX;
          const effectiveScale = layout.baseScale * zoomRef.current.userZoom;
          zoomRef.current.panX = clampPanX(
            pan.startPanX + dx,
            Math.max(1, stage.clientWidth),
            layout.unscaledWidth,
            effectiveScale,
          );
          applyFrameTransform();
        }
      };

      const onTouchEnd = (event: TouchEvent) => {
        if (event.touches.length < 2) {
          pinch = null;
        }
        if (event.touches.length === 1 && zoomRef.current.userZoom > 1) {
          const t0 = event.touches.item(0);
          if (t0) {
            const p = touchCoords(t0);
            pan = { startScreenX: p.x, startPanX: zoomRef.current.panX };
          }
        } else if (event.touches.length === 0) {
          pan = null;
          setIsZoomed(zoomRef.current.userZoom > ZOOM_RESET_THRESHOLD);
        }
      };

      target.addEventListener('touchstart', onTouchStart as EventListener, { passive: true });
      target.addEventListener('touchmove', onTouchMove as EventListener, { passive: false });
      target.addEventListener('touchend', onTouchEnd as EventListener, { passive: true });
      target.addEventListener('touchcancel', onTouchEnd as EventListener, { passive: true });
      cleanups.push(() => {
        target.removeEventListener('touchstart', onTouchStart as EventListener);
        target.removeEventListener('touchmove', onTouchMove as EventListener);
        target.removeEventListener('touchend', onTouchEnd as EventListener);
        target.removeEventListener('touchcancel', onTouchEnd as EventListener);
      });
    };

    attachTouchTarget(frameDoc, true);
    attachTouchTarget(stage, false);

    frameCleanupRef.current = () => {
      attachedDocRef.current = null;
      for (const cleanup of cleanups) cleanup();
    };
  }, [applyFrameTransform, scheduleMeasure]);

  const handleFrameLoad = useCallback(() => {
    upgradeFloorRef.current = 0;
    attachFrameListeners();
    measureNow();
    scheduleMeasure();
  }, [attachFrameListeners, measureNow, scheduleMeasure]);

  // Hold stage height and preserve reader scroll position synchronously before
  // paint when upgrading the same message in-place from safe HTML to remote HTML.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const prev = prevFrameRef.current;
    prevFrameRef.current = frameKey ? { messageID, frameKey } : null;

    if (!stage || !frameKey) {
      upgradeFloorRef.current = 0;
      lastScrollAnchorRef.current = null;
      return;
    }

    const scrollEl = stage.closest<HTMLElement>('.mail-reader-body');
    if (
      prev?.messageID === messageID &&
      prev.frameKey !== frameKey &&
      lastScrollAnchorRef.current
    ) {
      const anchor = lastScrollAnchorRef.current;
      upgradeFloorRef.current = anchor.minStageHeight;
      stage.style.height = `${anchor.minStageHeight}px`;
      if (scrollEl) {
        const targetScrollTop = computePreservedScrollTop(
          anchor,
          readStageTopInScroll(stage, scrollEl),
        );
        if (Math.abs(scrollEl.scrollTop - targetScrollTop) >= 1) {
          scrollEl.scrollTop = targetScrollTop;
        }
      }
    } else if (prev && prev.messageID !== messageID) {
      upgradeFloorRef.current = 0;
      lastScrollAnchorRef.current = null;
      stage.style.height = '';
    }
    captureAnchor();

    if (!scrollEl) return;
    const onScroll = () => captureAnchor();
    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scrollEl.removeEventListener('scroll', onScroll);
    };
  }, [frameKey, messageID]);

  // Observe reading-pane width changes and clean up on frame replacement/unmount.
  useEffect(() => {
    layoutRef.current = null;
    zoomRef.current = { userZoom: 1, panX: 0 };
    attachedDocRef.current = null;
    setMeasurementFailed(false);
    setIsZoomed(false);

    const stage = stageRef.current;
    if (!stage || !frameKey) return;

    let stageObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      let lastStageWidth = Math.floor(stage.clientWidth);
      stageObserver = new ResizeObserver(() => {
        const nextWidth = Math.floor(stage.clientWidth);
        if (nextWidth > 0 && nextWidth !== lastStageWidth) {
          lastStageWidth = nextWidth;
          scheduleMeasure();
        }
      });
      stageObserver.observe(stage);
    }

    // Attach early once srcDoc parses (before slow remote images finish so
    // the email sizes immediately and expands again as each image arrives).
    let earlyProbeRaf: number | null = null;
    let earlyProbeTimer: number | null = null;
    let earlyProbeCount = 0;
    const probeEarlyDoc = () => {
      const frame = frameRef.current;
      if (!frame) return;
      try {
        const docNow = frame.contentDocument;
        if (docNow?.body && docNow.body.childNodes.length > 0) {
          attachFrameListeners();
          measureNow();
          return;
        }
      } catch {
        setMeasurementFailed(true);
        return;
      }
      if (++earlyProbeCount < 25) {
        earlyProbeTimer = window.setTimeout(() => {
          earlyProbeRaf = window.requestAnimationFrame(probeEarlyDoc);
        }, 32);
      }
    };
    earlyProbeRaf = window.requestAnimationFrame(probeEarlyDoc);

    return () => {
      if (earlyProbeRaf !== null) window.cancelAnimationFrame(earlyProbeRaf);
      if (earlyProbeTimer !== null) window.clearTimeout(earlyProbeTimer);
      stageObserver?.disconnect();
      frameCleanupRef.current?.();
      frameCleanupRef.current = null;
      if (measureRafRef.current !== null) {
        window.cancelAnimationFrame(measureRafRef.current);
        measureRafRef.current = null;
      }
    };
  }, [attachFrameListeners, docHTML, frameKey, measureNow, scheduleMeasure]);

  const openFullMessageTab = useCallback(() => {
    if (!doc) return;
    const standaloneHTML = prepareFullMessageHTML(doc.html, window.location.origin, subject);
    const blob = new Blob([standaloneHTML], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener,noreferrer');
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }, [doc, subject]);

  if (!doc) {
    if (query.isError) {
      return textBody ? (
        <div className="mail-message-prose" data-testid="mail-message-body">
          {textBody}
        </div>
      ) : (
        <div className="mail-html-status" role="alert" data-testid="mail-message-body">
          <p className="inline-error">Could not show this message.</p>
        </div>
      );
    }
    return (
      <div className="mail-html-status" role="status" data-testid="mail-message-body">
        <p className="muted">Loading message…</p>
      </div>
    );
  }
  // `csp` is CSP Embedded Enforcement: the browser holds the frame to this
  // policy as well as the one in the document's own meta tag.
  const frameCSP = { csp: doc.content_security_policy } as Record<string, string>;
  return (
    <div className="mail-html-body" data-testid="mail-message-body">
      {doc.remote_content_blocked && !doc.remote_images_loaded && !doc.sender_always_loads && (
        <RemoteImagesNotice
          userID={userID}
          doc={doc}
          loading={query.isPlaceholderData || needsSafePreview || (loadRemote && query.isFetching)}
          onLoad={() => {
            captureAnchor();
            if (loadRemote) void query.refetch();
            else setLoadRemoteFor(messageID);
          }}
        />
      )}
      <div className="mail-html-frame-shell" data-testid="mail-html-frame-shell">
        <div ref={stageRef} className="mail-html-stage" data-testid="mail-html-stage">
          {/* The browser fixes a frame's embedded policy when it starts loading,
              so a new policy (images loaded, or the Admin's proxy switch) needs a
              new frame rather than a changed attribute. allow-scripts is strictly
              omitted and script-src is 'none' (ADR-0034). */}
          <iframe
            ref={frameRef}
            key={frameKey}
            className="mail-html-frame"
            title={subject ? `Message: ${subject}` : 'Message content'}
            data-testid="mail-html-frame"
            sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
            scrolling="no"
            allow=""
            srcDoc={doc.html}
            onLoad={handleFrameLoad}
            {...frameCSP}
          />
          {isZoomed && (
            <button
              type="button"
              className="secondary-button mail-html-zoom-reset"
              data-testid="mail-html-zoom-reset"
              onClick={resetZoom}
            >
              Reset zoom
            </button>
          )}
        </div>
        {measurementFailed && (
          <div
            className="mail-html-cutoff-notice"
            role="status"
            data-testid="mail-html-cutoff-notice"
          >
            <span>This message may be cut off.</span>{' '}
            <button
              type="button"
              className="text-button"
              data-testid="mail-html-view-full"
              onClick={openFullMessageTab}
            >
              View full message.
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
