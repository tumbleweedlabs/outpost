import { describe, expect, it } from 'vitest';
import { newIdempotencyKey } from './idempotency';

const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('newIdempotencyKey', () => {
  it('returns distinct RFC 4122 version 4 UUID strings', () => {
    const first = newIdempotencyKey();
    const second = newIdempotencyKey();
    expect(first).toMatch(uuidV4Pattern);
    expect(second).toMatch(uuidV4Pattern);
    expect(first).not.toBe(second);
  });
});
