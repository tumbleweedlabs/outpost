import { describe, expect, it } from 'vitest';
import { leadingHeading, leadingHeadingRange } from './frontmatter';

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

describe('leadingHeadingRange', () => {
  it('places the heading text, without its # marks, in the source', () => {
    for (const source of [
      '# Alpha\nBody',
      '  # Alpha #\nBody',
      '---\ntags: [a]\n---\n\n#\tAlpha  ##  \n',
      '﻿\n\n# Alpha\r\n',
    ]) {
      const range = leadingHeadingRange(source)!;
      expect(source.slice(range.from, range.to)).toBe('Alpha');
      expect(range.text).toBe('Alpha');
    }
    expect(leadingHeadingRange('Body\n# Later')).toBeNull();
    expect(leadingHeadingRange('#\n')).toBeNull();
  });
});
