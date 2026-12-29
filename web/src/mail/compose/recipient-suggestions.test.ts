import { describe, expect, it } from 'vitest';
import {
  filterCarriedSuggestions,
  suggestionMatchesQuery,
  type RecipientSuggestion,
} from './recipient-suggestions';

const sample: RecipientSuggestion[] = [
  {
    name: 'Daniel Contact',
    address: 'daniel@corp.example',
    source: 'contact',
    address_book: 'Friends',
  },
  { name: 'Dana Reed', address: 'dana@corp.example', source: 'contact', address_book: 'Friends' },
  {
    name: 'Jane Doe',
    address: 'jane@example.test',
    source: 'contact',
    address_book: 'Work',
    organization: 'Acme Corp',
    aliases: ['Janie', 'JD'],
  },
  {
    name: 'Élodie Laurent',
    address: 'elodie@accent.example',
    source: 'contact',
    address_book: 'Work',
    organization: 'Café Atlas',
    aliases: ['Lólo'],
  },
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

  it('keeps Contacts matched by organization or alias across keystrokes and drops non-matches', () => {
    expect(filterCarriedSuggestions(sample, 'acm', new Set()).map((s) => s.address)).toEqual([
      'jane@example.test',
    ]);
    expect(filterCarriedSuggestions(sample, 'acme', new Set()).map((s) => s.address)).toEqual([
      'jane@example.test',
    ]);
    expect(filterCarriedSuggestions(sample, 'acmez', new Set())).toEqual([]);

    expect(filterCarriedSuggestions(sample, 'jan', new Set()).map((s) => s.address)).toEqual([
      'jane@example.test',
    ]);
    expect(filterCarriedSuggestions(sample, 'janie', new Set()).map((s) => s.address)).toEqual([
      'jane@example.test',
    ]);
    expect(filterCarriedSuggestions(sample, 'jd', new Set()).map((s) => s.address)).toEqual([
      'jane@example.test',
    ]);
    expect(filterCarriedSuggestions(sample, 'janix', new Set())).toEqual([]);

    // Multi-word queries can span name, organization, and aliases.
    expect(filterCarriedSuggestions(sample, 'jane acme', new Set()).map((s) => s.address)).toEqual([
      'jane@example.test',
    ]);
    expect(filterCarriedSuggestions(sample, 'janie corp', new Set()).map((s) => s.address)).toEqual(
      ['jane@example.test'],
    );

    // Diacritics are folded in organization and aliases as well.
    expect(filterCarriedSuggestions(sample, 'cafe lolo', new Set()).map((s) => s.address)).toEqual([
      'elodie@accent.example',
    ]);
  });

  it('handles correspondents without organization or aliases cleanly', () => {
    const correspondent = sample[4]!;
    expect(suggestionMatchesQuery(correspondent, 'jose')).toBe(true);
    expect(suggestionMatchesQuery(correspondent, 'acme')).toBe(false);
    expect(suggestionMatchesQuery(correspondent, '   ')).toBe(false);
  });
});
