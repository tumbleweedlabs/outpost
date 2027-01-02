/**
 * Canonical ADR-0034 safe-HTML guard shared by `html-pipeline`, `stores.mail`,
 * and offline Mail cache boundaries.
 *
 * Strictly pure (zero React, React Native, Expo, TanStack Query, or `storage/`
 * dependencies).
 */

/**
 * Minimal structural shape of a prepared safe offline Mail HTML document
 * (`PreparedMailHtml` with `load_remote=false` / `securityPolicy.mode === 'blocked'`).
 */
export interface CachedSafeMailHtmlDocument {
  readonly messageId: string;
  readonly html: string;
  readonly remoteImagesLoaded: false;
  readonly securityPolicy: {
    readonly mode: 'blocked';
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export const REMOTE_IMAGE_PROXY_URL_RE =
  /\/api\/v1\/mail\/(?:remote-image|image-proxy)(?:\?|["'\s)&>]|$)/i;

/**
 * Returns `true` when HTML contains any Outpost signed remote-image proxy URL
 * (`/api/v1/mail/remote-image?...` or legacy `/api/v1/mail/image-proxy?...`),
 * which must NEVER be persisted into `cache.db` (ADR-0034).
 */
export function containsRemoteImageProxyUrl(html: string): boolean {
  return REMOTE_IMAGE_PROXY_URL_RE.test(html);
}

/**
 * Enforces ADR-0034: only strictly blocked (`load_remote=false`) sanitized HTML
 * documents without any signed remote-image proxy URLs may ever be persisted
 * into `cache.db`, preventing signed 24-hour remote-image proxy URLs from being
 * stored on disk.
 */
export function isSafeBlockedMailHtmlDocument(doc: unknown): doc is CachedSafeMailHtmlDocument {
  if (!doc || typeof doc !== 'object') {
    return false;
  }
  const candidate = doc as Record<string, unknown>;
  if (candidate.remoteImagesLoaded !== false) {
    return false;
  }
  if (typeof candidate.html !== 'string' || typeof candidate.messageId !== 'string') {
    return false;
  }
  if (containsRemoteImageProxyUrl(candidate.html)) {
    return false;
  }
  const policy = candidate.securityPolicy;
  if (!policy || typeof policy !== 'object') {
    return false;
  }
  return (policy as Record<string, unknown>).mode === 'blocked';
}
