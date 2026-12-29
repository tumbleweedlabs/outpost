import { validateNext } from '../routing/next';

export function accountLinkToken(hash: string) {
  const tokens = new URLSearchParams(hash.replace(/^#/u, '')).getAll('token');
  const [token] = tokens;
  return tokens.length === 1 && token && /^[A-Za-z0-9_-]{1,128}$/u.test(token) ? token : null;
}

export function oidcLoginURL(endpoint: string, next: string, origin: string, sharedDevice = false) {
  try {
    const url = new URL(endpoint, origin);
    const path = url.pathname + url.search;
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username ||
      url.password ||
      !url.pathname.endsWith('/api/v1/auth/oidc/start') ||
      validateNext(path) !== path
    )
      return null;
    url.searchParams.set('next', validateNext(next));
    if (sharedDevice) url.searchParams.set('shared_device', '1');
    // The advertised endpoint uses the Instance's canonical origin so its
    // callback receives the state cookie even when sign-in starts on an alias.
    return url.origin === origin
      ? url.pathname + url.search
      : url.origin + url.pathname + url.search;
  } catch {
    return null;
  }
}
