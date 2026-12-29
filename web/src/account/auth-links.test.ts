import { describe, expect, it } from 'vitest';
import { accountLinkToken, oidcLoginURL } from './auth-links';

describe('standalone authentication links', () => {
  it('reads redemption tokens from a fragment and rejects missing or ambiguous tokens', () => {
    expect(accountLinkToken('#token=abc_123-def')).toBe('abc_123-def');
    expect(accountLinkToken('token=abc_123-def')).toBe('abc_123-def');
    expect(accountLinkToken('#token=abc&token=def')).toBeNull();
    expect(accountLinkToken('#token=')).toBeNull();
    expect(accountLinkToken('#token=%0d%0a')).toBeNull();
  });

  it('preserves only a validated destination in the advertised OIDC start URL', () => {
    const start = '/api/v1/auth/oidc/start';
    const origin = 'https://outpost.example';
    expect(oidcLoginURL(start, '/notes?folder=work%20notes#today', origin)).toBe(
      start + '?next=%2Fnotes%3Ffolder%3Dwork%2520notes%23today',
    );
    expect(oidcLoginURL(start, '//elsewhere.example', origin)).toBe(start + '?next=%2F');
    expect(oidcLoginURL(origin + start, '/notes', origin)).toBe(start + '?next=%2Fnotes');
    expect(oidcLoginURL(origin + start, '/notes', 'http://127.0.0.1:5173')).toBe(
      origin + start + '?next=%2Fnotes',
    );
    expect(oidcLoginURL(start, '/notes', origin, true)).toBe(
      start + '?next=%2Fnotes&shared_device=1',
    );
    expect(oidcLoginURL(start, '/notes', origin, false)).toBe(start + '?next=%2Fnotes');
    expect(oidcLoginURL('https://elsewhere.example/start', '/notes', origin)).toBeNull();
  });
});
