import { buildBoxedOutpostSVG, type BoxedMarkPalette } from '../shell/outpost-mark';

const FAVICON_LINK_SELECTOR = 'link[rel="icon"]';

let lastAppliedKey = '';

function isConcreteColor(value: string): boolean {
  const trimmed = value.trim();
  return Boolean(trimmed) && !trimmed.includes('var(') && !trimmed.includes('light-dark(');
}

/**
 * Resolves the active theme's concrete colors for the boxed favicon by letting
 * the browser evaluate `light-dark(...)` custom properties on an offscreen
 * probe element. Returns null when CSS custom properties are not resolved
 * (for example, in unit test environments without stylesheets).
 */
export function resolveFaviconPalette(
  root: HTMLElement = document.documentElement,
): BoxedMarkPalette | null {
  if (typeof document === 'undefined' || !document.body) return null;
  const probe = document.createElement('span');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = [
    'position:fixed',
    'inline-size:0',
    'block-size:0',
    'overflow:hidden',
    'pointer-events:none',
    'visibility:hidden',
    'background-color:var(--bg-chrome)',
    'border:1px solid var(--border-strong)',
    'color:var(--text-primary)',
    'outline:1px solid var(--accent)',
  ].join(';');
  root.appendChild(probe);
  try {
    const computed = getComputedStyle(probe);
    const bg = computed.backgroundColor;
    const border = computed.borderTopColor;
    const ink = computed.color;
    const accent = computed.outlineColor;
    if (
      !isConcreteColor(bg) ||
      !isConcreteColor(border) ||
      !isConcreteColor(ink) ||
      !isConcreteColor(accent)
    ) {
      return null;
    }
    return { bg, border, ink, accent };
  } finally {
    probe.remove();
  }
}

/**
 * Updates `<link rel="icon">` to match the currently applied theme palette and
 * light/dark mode. Safe to call repeatedly; skips DOM updates when the resolved
 * colors have not changed.
 */
export function syncDocumentFavicon(root: HTMLElement = document.documentElement): boolean {
  if (typeof document === 'undefined' || !document.head) return false;
  const palette = resolveFaviconPalette(root);
  if (!palette) return false;

  const key = `${palette.bg}|${palette.border}|${palette.ink}|${palette.accent}`;
  if (key === lastAppliedKey) return false;
  lastAppliedKey = key;

  const svg = buildBoxedOutpostSVG(palette);
  const href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  let link = document.head.querySelector<HTMLLinkElement>(FAVICON_LINK_SELECTOR);
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    link.type = 'image/svg+xml';
    document.head.appendChild(link);
  }
  link.type = 'image/svg+xml';
  link.href = href;
  return true;
}

/** Resets memoized favicon state between unit tests. */
export function resetFaviconCacheForTests(): void {
  lastAppliedKey = '';
}
