import { describe, expect, it } from 'vitest';
import { validateNext } from './next';

describe('post-login destination', () => {
  it('preserves a relative deep link including search and fragment', () => {
    expect(validateNext('/notes?folder=work%20notes#today')).toBe(
      '/notes?folder=work%20notes#today',
    );
  });

  it.each([
    undefined,
    '',
    17,
    'https://other.example/',
    '//other.example',
    '/\\other.example',
    '/%2fother.example',
    '/%5cother.example',
    '/bad%',
    '/bad\npath',
    ' /mail',
    '/mail ',
    '/.//other.example',
    '/foo/..//other.example',
    '/%0d%0apath',
  ])('defaults safely for %j', (input) => {
    expect(validateNext(input)).toBe('/');
  });
});
