import { describe, expect, it } from 'vitest';
import { isDriveSearchActive } from './search-query';

describe('Drive search helpers', () => {
  it('detects active search state from query and scope filters', () => {
    expect(isDriveSearchActive({})).toBe(false);
    expect(isDriveSearchActive({ q: '   ' })).toBe(false);
    expect(isDriveSearchActive({ scope: 'folder' })).toBe(true);
    expect(isDriveSearchActive({ q: 'budget' })).toBe(true);
    expect(isDriveSearchActive({ type: 'pdf' })).toBe(true);
    expect(isDriveSearchActive({ scope: 'trash' })).toBe(true);
    expect(isDriveSearchActive({ hidden: true })).toBe(true);
  });
});
