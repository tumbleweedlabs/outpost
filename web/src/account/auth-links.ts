import { validateNext } from '../routing/next';

export function accountLinkToken(hash: string) {
  const tokens = new URLSearchParams(hash.replace(/^#/u, '')).getAll('token');
  const [token] = tokens;
  return tokens.length === 1 && token && /^[A-Za-z0-9_-]{1,128}$/u.test(token) ? token : null;
}

export function oidcLoginURL(endpoint: string, next: string, origin: string) {
  try {
    const url = new URL(endpoint, origin);
    const path = url.pathname + url.search;
    if (url.origin !== origin || url.username || url.password || path === '/' || validateNext(path) !== path) return null;
    url.searchParams.set('next', validateNext(next));
    return url.pathname + url.search;
  } catch {
    return null;
  }
}
