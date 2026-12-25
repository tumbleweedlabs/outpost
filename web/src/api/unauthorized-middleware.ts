import type { Middleware } from 'openapi-fetch';

export interface UnauthorizedEvent {
  readonly path: string;
  readonly status: 401;
}

export type UnauthorizedHandler = (event: UnauthorizedEvent) => void;

const EXCLUDED_AUTH_PATH_RE =
  /^\/api\/v1\/(?:auth\/(?:login(?:\/totp)?|setup|register|logout|oidc(?:\/|$)|password-reset(?:\/|$)|reset(?:\/|$)|mobile-pairing(?:\/|$))|public(?:\/|$)|meta(?:\/|$))/;

const NON_TERMINAL_401_CODES = new Set([
  'invalid_credentials',
  'invalid_mfa_code',
  'invalid_mfa_challenge',
  'invalid_pairing_code',
  'oidc_invalid_identity',
  'share_locked',
]);

const globalHandlers = new Set<UnauthorizedHandler>();

export function registerUnauthorizedHandler(handler: UnauthorizedHandler): () => void {
  globalHandlers.add(handler);
  return () => {
    globalHandlers.delete(handler);
  };
}

export function extractRequestPath(rawUrl: string): string {
  if (rawUrl.startsWith('/')) return rawUrl.split(/[?#]/, 1)[0]!;
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return rawUrl.split(/[?#]/, 1)[0]!;
  }
}

export function isExcludedUnauthorizedPath(path: string): boolean {
  return !path.startsWith('/api/v1/') || EXCLUDED_AUTH_PATH_RE.test(path);
}

async function isNonTerminalCredential401(response: Response): Promise<boolean> {
  const ct = response.headers.get('Content-Type')?.toLowerCase() ?? '';
  if (!ct.includes('json')) return false;
  try {
    const body = (await response.clone().json()) as { code?: unknown } | null;
    return typeof body?.code === 'string' && NON_TERMINAL_401_CODES.has(body.code);
  } catch {
    return false;
  }
}

export interface UnauthorizedMiddlewareOptions {
  readonly onUnauthorized?: UnauthorizedHandler;
}

/**
 * Global HTTP 401 response hook for the Web API client. Ignores unauthenticated
 * sign-in/public-share paths and credential-verification 401s (such as a mistyped
 * Step-Up or Change-Password prompt), triggering session termination and atomic
 * cross-tab cache wipe on any real session-expired 401.
 */
export function createUnauthorizedMiddleware(
  options?: UnauthorizedMiddlewareOptions,
): Middleware {
  return {
    async onResponse({ request, response }) {
      if (response.status !== 401) return undefined;
      const path = extractRequestPath(request.url);
      if (isExcludedUnauthorizedPath(path)) return undefined;

      const hasLocal = Boolean(options?.onUnauthorized);
      if (!hasLocal && globalHandlers.size === 0) return undefined;
      if (await isNonTerminalCredential401(response)) return undefined;

      const event: UnauthorizedEvent = { path, status: 401 };
      options?.onUnauthorized?.(event);
      for (const handler of [...globalHandlers]) {
        if (globalHandlers.has(handler)) handler(event);
      }
      return undefined;
    },
  };
}
