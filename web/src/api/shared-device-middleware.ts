import type { Middleware } from 'openapi-fetch';
import { extractRequestPath } from './unauthorized-middleware';

const HEADER_ACTIVITY = 'X-Outpost-Activity';
const HEADER_TAB_ID = 'X-Outpost-Tab-ID';

export { HEADER_ACTIVITY, HEADER_TAB_ID };

export interface SharedDeviceRequestContext {
  readonly userID: string;
  readonly getTabID: () => string;
  readonly isRecentUserInteraction: () => boolean;
}

export interface SharedDeviceMiddlewareOptions {
  readonly getContext: () => SharedDeviceRequestContext | null;
}

/**
 * Attaches `X-Outpost-Tab-ID` and `X-Outpost-Activity` (`interactive` vs
 * `background`) on API requests during an active Shared Device Session.
 * Mounted lazily via `apiClient.use()` only when `session.shared_device` is true.
 * Explicit caller-supplied `X-Outpost-Activity` headers are preserved, and any
 * request outside a recent user interaction window (including background POSTs
 * such as push-subscription sync) is explicitly tagged `background` so it never
 * slides the Shared Device idle timer.
 */
export function createSharedDeviceActivityMiddleware(
  options: SharedDeviceMiddlewareOptions,
): Middleware {
  const { getContext } = options;

  return {
    onRequest({ request }) {
      const ctx = getContext();
      if (!ctx) return undefined;
      const path = extractRequestPath(request.url);
      if (!path.startsWith('/api/v1/')) return undefined;

      if (!request.headers.has(HEADER_TAB_ID)) {
        request.headers.set(HEADER_TAB_ID, ctx.getTabID());
      }

      if (!request.headers.has(HEADER_ACTIVITY)) {
        if (path === '/api/v1/auth/shared-session/activity') {
          request.headers.set(HEADER_ACTIVITY, 'interactive');
        } else if (
          path === '/api/v1/auth/shared-session/closing'
          || path === '/api/v1/auth/logout'
        ) {
          // Never tag close beacons or logout as interactive.
        } else if (ctx.isRecentUserInteraction()) {
          request.headers.set(HEADER_ACTIVITY, 'interactive');
        } else {
          request.headers.set(HEADER_ACTIVITY, 'background');
        }
      }

      return request;
    },
  };
}
