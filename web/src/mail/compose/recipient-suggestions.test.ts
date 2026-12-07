import { describe, expect, it } from 'vitest';
import { filterCarriedSuggestions, type RecipientSuggestion } from './recipient-suggestions';

const sample: RecipientSuggestion[] = [
  { name: 'Daniel Contact', address: 'daniel@corp.example', source: 'contact', address_book: 'Friends' },
  { name: 'Dana Reed', address: 'dana@corp.example', source: 'contact', address_book: 'Friends' },
  { name: 'José Álvarez', address: 'jose@studio.example', source: 'correspondent' },
];

describe('filterCarriedSuggestions', () => {
  it('keeps matching suggestions across keystrokes and drops non-matches immediately', () => {
    expect(filterCarriedSuggestions(sample, 'dan', new Set()).map((s) => s.address)).toEqual([
      'daniel@corp.example',
      'dana@corp.example',
    ]);
    expect(filterCarriedSuggestions(sample, 'dana', new Set()).map((s) => s.address)).toEqual([
      'dana@corp.example',
    ]);
    expect(filterCarriedSuggestions(sample, 'daz', new Set())).toEqual([]);
  });

  it('matches diacritics folded, punctuated terms, and excludes already-taken addresses', () => {
    expect(filterCarriedSuggestions(sample, 'jose alv', new Set()).map((s) => s.address)).toEqual([
      'jose@studio.example',
    ]);
    expect(filterCarriedSuggestions(sample, 'dana.reed', new Set()).map((s) => s.address)).toEqual([
      'dana@corp.example',
    ]);
    expect(
      filterCarriedSuggestions(sample, 'dan', new Set(['dana@corp.example'])).map((s) => s.address),
    ).toEqual(['daniel@corp.example']);
  });
});
