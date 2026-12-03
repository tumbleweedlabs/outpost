import { describe, expect, it } from 'vitest';
import { searchTerms } from './search-highlight';

describe('searchTerms', () => {
  it('keeps the words and drops property filters, punctuation and repeats', () => {
    expect(searchTerms('Needle  "leaf," status = draft needle')).toEqual(['needle', 'leaf']);
    expect(searchTerms('reviewstatus=draft')).toEqual([]);
    expect(searchTerms('a café')).toEqual(['café']);
    expect(searchTerms(undefined)).toEqual([]);
  });
});
