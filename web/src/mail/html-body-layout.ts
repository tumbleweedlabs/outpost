export const MIN_HTML_FRAME_HEIGHT = 64;
export const MAX_HTML_FRAME_HEIGHT = 65536;
export const OVERFLOW_TOLERANCE_PX = 4;
export const ZOOM_RESET_THRESHOLD = 1.02;

export interface HTMLFrameLayout {
  unscaledWidth: number;
  unscaledHeight: number;
  baseScale: number;
  stageHeight: number;
}

export type HTMLFrameMeasurement =
  | {
      status: 'skipped';
    }
  | {
      status: 'ok';
      layout: HTMLFrameLayout;
    }
  | {
      status: 'failed';
      reason: 'access-error' | 'no-document' | 'invalid-height' | 'clipped';
      layout?: HTMLFrameLayout;
    };

export interface PinchTransformInput {
  startZoom: number;
  startDist: number;
  currentDist: number;
  baseScale: number;
  stageWidth: number;
  unscaledWidth: number;
  startPanX: number;
  startMidX: number;
  currentMidX: number;
}

export interface PinchTransformResult {
  userZoom: number;
  panX: number;
  effectiveScale: number;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function clampPanX(
  panX: number,
  stageWidth: number,
  unscaledWidth: number,
  effectiveScale: number,
): number {
  const scaledWidth = unscaledWidth * effectiveScale;
  if (scaledWidth <= stageWidth + 0.5) return 0;
  const minPanX = stageWidth - scaledWidth;
  return clamp(panX, minPanX, 0);
}

export function maxUserZoomFor(baseScale: number): number {
  return Math.max(4, Math.ceil(2 / Math.max(0.1, baseScale)));
}

export function computePinchTransform(input: PinchTransformInput): PinchTransformResult {
  const {
    startZoom,
    startDist,
    currentDist,
    baseScale,
    stageWidth,
    unscaledWidth,
    startPanX,
    startMidX,
    currentMidX,
  } = input;

  if (
    !Number.isFinite(startDist) ||
    startDist <= 0 ||
    !Number.isFinite(currentDist) ||
    currentDist <= 0
  ) {
    const effectiveScale = baseScale * startZoom;
    return {
      userZoom: startZoom,
      panX: clampPanX(startPanX, stageWidth, unscaledWidth, effectiveScale),
      effectiveScale,
    };
  }

  const maxZoom = maxUserZoomFor(baseScale);
  const rawZoom = startZoom * (currentDist / startDist);
  const userZoom = rawZoom <= ZOOM_RESET_THRESHOLD ? 1 : clamp(rawZoom, 1, maxZoom);
  const effectiveScale = baseScale * userZoom;

  if (userZoom <= 1) {
    return { userZoom: 1, panX: 0, effectiveScale: baseScale };
  }

  const startScale = baseScale * startZoom;
  const contentPointX = startScale > 0 ? (startMidX - startPanX) / startScale : 0;
  const rawPanX = currentMidX - contentPointX * effectiveScale;
  const panX = clampPanX(rawPanX, stageWidth, unscaledWidth, effectiveScale);

  return { userZoom, panX, effectiveScale };
}

export function computeStageHeight(unscaledHeight: number, effectiveScale: number): number {
  return Math.max(MIN_HTML_FRAME_HEIGHT, Math.ceil(unscaledHeight * effectiveScale));
}

export interface ScrollUpgradeAnchor {
  readonly scrollTop: number;
  readonly stageTopInScroll: number;
  readonly minStageHeight: number;
}

export function readStageTopInScroll(
  stage: Pick<HTMLElement, 'getBoundingClientRect'>,
  scrollEl: Pick<HTMLElement, 'scrollTop' | 'getBoundingClientRect'>,
): number {
  return (
    stage.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop
  );
}

/**
 * Captures the reader's scroll position and stage geometry so an in-place
 * safe-HTML -> remote-HTML upgrade of the same message preserves height and
 * never jumps the reader's scroll position.
 */
export function captureScrollUpgradeAnchor(
  scrollEl: Pick<HTMLElement, 'scrollTop' | 'getBoundingClientRect'> | null,
  stage: Pick<HTMLElement, 'clientHeight' | 'getBoundingClientRect'>,
  measuredStageHeight?: number,
): ScrollUpgradeAnchor {
  const minStageHeight = Math.max(
    MIN_HTML_FRAME_HEIGHT,
    Math.ceil(measuredStageHeight ?? stage.clientHeight ?? 0),
  );
  return scrollEl
    ? {
        scrollTop: scrollEl.scrollTop,
        stageTopInScroll: readStageTopInScroll(stage, scrollEl),
        minStageHeight,
      }
    : { scrollTop: 0, stageTopInScroll: 0, minStageHeight };
}

/**
 * Computes the compensated `scrollTop` after an in-place HTML upgrade so the
 * email content stays pinned to the same visual position when a notice banner
 * above the stage disappears or the browser clamps scroll during iframe swap.
 */
export function computePreservedScrollTop(
  anchor: ScrollUpgradeAnchor,
  currentStageTopInScroll: number,
): number {
  if (anchor.scrollTop <= 0) return 0;
  return anchor.stageTopInScroll <= anchor.scrollTop
    ? Math.max(0, Math.round(anchor.scrollTop + currentStageTopInScroll - anchor.stageTopInScroll))
    : anchor.scrollTop;
}

export function hasPendingFrameImages(doc: Document): boolean {
  for (const img of doc.querySelectorAll('img[src]')) {
    if (!(img as HTMLImageElement).complete) return true;
  }
  return false;
}

export const MAIL_HTML_INLINE_CID_CAPABILITY = 'mail_html_inline_cid';

const DATA_IMG_RE = /^data:image\//i;
const stripRemoteCSS = (css: string) =>
  css.replace(/url\(\s*(["']?)(.*?)\1\s*\)/gi, (m, _q, u: string) =>
    DATA_IMG_RE.test(u.trim()) ? m : 'none',
  );

/**
 * Strips remote image references from an already server-sanitized cached HTML
 * document and locks its CSP to `img-src data:` so frame-1 rendering of a
 * cached remote-image document never fires network requests or CSP violations
 * before a fresh post-mount fetch confirms current Admin proxy settings.
 */
export function stripRemoteImagesForSafePreview<
  T extends {
    readonly html: string;
    readonly content_security_policy: string;
    readonly remote_images_loaded: boolean;
  },
>(doc: T): T | null {
  if (!doc.remote_images_loaded) return doc;
  if (typeof DOMParser === 'undefined' || !/\bimg-src\b/i.test(doc.content_security_policy))
    return null;
  const safeCSP = doc.content_security_policy.replace(/\bimg-src\s+[^;]*/gi, 'img-src data:');
  const parsed = new DOMParser().parseFromString(doc.html, 'text/html');
  for (const el of parsed.querySelectorAll(
    'img[src],[background],[srcset],[style],style,meta[http-equiv]',
  )) {
    for (const attr of ['src', 'background']) {
      const value = el.getAttribute(attr);
      if (value !== null && !DATA_IMG_RE.test(value.trim())) el.removeAttribute(attr);
    }
    el.removeAttribute('srcset');
    const style = el.getAttribute('style');
    if (style) el.setAttribute('style', stripRemoteCSS(style));
    if (el.tagName === 'STYLE' && el.textContent) el.textContent = stripRemoteCSS(el.textContent);
    if (el.getAttribute('http-equiv')?.toLowerCase() === 'content-security-policy') {
      el.setAttribute('content', safeCSP);
    }
  }
  return {
    ...doc,
    html: `<!DOCTYPE html>${parsed.documentElement.outerHTML}`,
    content_security_policy: safeCSP,
    remote_images_loaded: false,
  };
}

export function hasVisibleEmailContent(doc: Document): boolean {
  const body = doc.body;
  if (!body) return false;
  if ((body.textContent ?? '').trim().length > 0) return true;
  return (
    body.querySelector('img, table, hr, svg, pre, blockquote, iframe, canvas, video, audio') !==
    null
  );
}

function readContentWidth(docEl: HTMLElement, body: HTMLElement): number {
  const docScroll = docEl.scrollWidth;
  const bodyScroll = body.scrollWidth;
  const bodyRect = body.getBoundingClientRect();
  return Math.ceil(Math.max(docScroll, bodyScroll, bodyRect.right));
}

function readContentHeight(docEl: HTMLElement, body: HTMLElement): number {
  const docScroll = docEl.scrollHeight;
  const bodyScroll = body.scrollHeight;
  const docRect = docEl.getBoundingClientRect();
  const bodyRect = body.getBoundingClientRect();
  const marginBottom =
    Number.parseFloat(
      docEl.ownerDocument?.defaultView?.getComputedStyle(body).marginBottom || '0',
    ) || 0;
  return Math.ceil(Math.max(docScroll, bodyScroll, docRect.bottom, bodyRect.bottom + marginBottom));
}

/**
 * Measures the natural unscaled width and height of a same-origin sandboxed
 * email iframe without triggering nested scrollbars or mutating outer scroll
 * position (callers keep the iframe `position: absolute` inside a sized stage).
 */
export function measureHTMLFrame(
  iframe: HTMLIFrameElement,
  containerWidth: number,
): HTMLFrameMeasurement {
  const safeContainerWidth = Math.floor(containerWidth);
  if (!Number.isFinite(safeContainerWidth) || safeContainerWidth <= 0) {
    return { status: 'skipped' };
  }

  let doc: Document | null;
  try {
    doc = iframe.contentDocument;
  } catch {
    return { status: 'failed', reason: 'access-error' };
  }

  const docEl = doc?.documentElement;
  const body = doc?.body;
  if (!doc || !docEl || !body) {
    return { status: 'failed', reason: 'no-document' };
  }

  // Never show internal scrollbars; defeat boilerplate `height: 100%` email
  // resets so content height can both grow and shrink accurately.
  docEl.style.setProperty('overflow', 'hidden', 'important');
  docEl.style.setProperty('height', 'auto', 'important');
  docEl.style.setProperty('min-height', '0', 'important');
  docEl.style.setProperty('touch-action', 'pan-y');
  body.style.setProperty('height', 'auto', 'important');
  body.style.setProperty('min-height', '0', 'important');
  try {
    doc.defaultView?.scrollTo(0, 0);
  } catch {
    // Ignore detached-view scroll errors.
  }

  // Probe natural width at the pane width first so fluid emails wrap normally,
  // while fixed-width tables report their true overflow width.
  iframe.style.transform = 'none';
  iframe.style.width = `${safeContainerWidth}px`;
  iframe.style.height = '1px';

  const initialWidth = readContentWidth(docEl, body);
  let targetWidth = initialWidth > safeContainerWidth + 1 ? initialWidth : safeContainerWidth;

  if (targetWidth > safeContainerWidth) {
    iframe.style.width = `${targetWidth}px`;
    const widenedWidth = readContentWidth(docEl, body);
    if (widenedWidth > targetWidth) {
      targetWidth = widenedWidth;
      iframe.style.width = `${targetWidth}px`;
    }
  }

  const rawHeight = readContentHeight(docEl, body);
  const nonEmpty = hasVisibleEmailContent(doc);
  if (!Number.isFinite(rawHeight) || (rawHeight <= 1 && nonEmpty)) {
    return { status: 'failed', reason: 'invalid-height' };
  }

  let appliedHeight = Math.min(MAX_HTML_FRAME_HEIGHT, Math.max(MIN_HTML_FRAME_HEIGHT, rawHeight));
  iframe.style.height = `${appliedHeight}px`;

  // Post-set stabilization catches layouts whose height expands once the
  // iframe is taller than 1px (e.g. percentage/viewport-relative elements) and
  // caps iterations so `100vh` feedback loops terminate cleanly.
  let hitMaxHeight = rawHeight > MAX_HTML_FRAME_HEIGHT;
  for (let pass = 0; pass < 2; pass++) {
    const postHeight = Math.ceil(Math.max(docEl.scrollHeight, body.scrollHeight));
    if (postHeight <= appliedHeight + 2) {
      break;
    }
    if (postHeight > MAX_HTML_FRAME_HEIGHT) {
      appliedHeight = MAX_HTML_FRAME_HEIGHT;
      iframe.style.height = `${appliedHeight}px`;
      hitMaxHeight = true;
      break;
    }
    appliedHeight = postHeight;
    iframe.style.height = `${appliedHeight}px`;
  }

  const finalOverflow = Math.max(docEl.scrollHeight, body.scrollHeight) - appliedHeight;
  const baseScale = targetWidth > safeContainerWidth + 1 ? safeContainerWidth / targetWidth : 1;
  const stageHeight = computeStageHeight(appliedHeight, baseScale);
  const layout: HTMLFrameLayout = {
    unscaledWidth: targetWidth,
    unscaledHeight: appliedHeight,
    baseScale,
    stageHeight,
  };

  if (hitMaxHeight || finalOverflow > OVERFLOW_TOLERANCE_PX) {
    return { status: 'failed', reason: 'clipped', layout };
  }

  return { status: 'ok', layout };
}

function escapeHTML(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Prepares the server-sanitized HTML document for opening standalone in a new
 * browser tab via a `blob:` URL (preserving its CSP meta tag while resolving
 * root-relative image proxy URLs against the current Outpost origin).
 */
export function prepareFullMessageHTML(html: string, origin: string, subject?: string): string {
  let out = html;
  if (origin) {
    const cleanOrigin = origin.replace(/\/+$/, '');
    for (const quote of ['"', '&#34;']) {
      out = out.replaceAll(
        `${quote}/api/v1/mail/remote-image?`,
        `${quote}${cleanOrigin}/api/v1/mail/remote-image?`,
      );
    }
  }
  const cleanTitle = (subject ?? '').trim() || 'Message';
  if (!/<title[\s>]/i.test(out) && /<head>/i.test(out)) {
    out = out.replace(/<head>/i, `<head><title>${escapeHTML(cleanTitle)}</title>`);
  }
  return out;
}
