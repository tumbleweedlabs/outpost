import { describe, expect, it } from 'vitest';
import { leadingHeading } from './frontmatter';

describe('leadingHeading', () => {
  it('reads a level-1 heading on the first line of the body', () => {
    expect(leadingHeading('# Same name\n\nBody')).toBe('Same name');
    expect(leadingHeading('\uFEFF# Closed #\r\nBody')).toBe('Closed');
    expect(leadingHeading('---\ntags: [a]\n---\n\n# After props\n')).toBe('After props');
  });

  it('ignores bodies that do not start with one', () => {
    expect(leadingHeading('')).toBeNull();
    expect(leadingHeading('Intro\n# Later')).toBeNull();
    expect(leadingHeading('## Second level')).toBeNull();
    expect(leadingHeading('#NoSpace')).toBeNull();
    expect(leadingHeading('# ')).toBeNull();
  });
});
