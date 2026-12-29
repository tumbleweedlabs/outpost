import { expect, it } from 'vitest';
import { hitLine } from './search';

const plain = (text: string) => ({ text, spans: [] });

it('starts a hit with its company, else its first email', () => {
  expect(hitLine(undefined, ['ada@example.test'], 'Analytical Engines', 'Ada Lovelace')).toEqual([
    plain('Analytical Engines'),
  ]);
  expect(hitLine(undefined, ['ada@example.test'], '', 'Ada Lovelace')).toEqual([
    plain('ada@example.test'),
  ]);
  expect(hitLine(undefined, [], 'Ada Lovelace', 'Ada Lovelace')).toEqual([]);
});

it('adds the matched field after the usual line', () => {
  const phone = { text: '+1 415 555 0100', spans: [{ start: 3, end: 6 }] };
  expect(hitLine(phone, ['ada@example.test'], 'Analytical Engines', 'Ada Lovelace')).toEqual([
    plain('Analytical Engines'),
    phone,
  ]);
});

it('shows a matching company or email once', () => {
  const company = { text: 'Analytical Engines', spans: [{ start: 0, end: 4 }] };
  expect(hitLine(company, [], 'Analytical Engines', 'Ada Lovelace')).toEqual([company]);
  const emails = {
    text: 'ada@example.test lovelace@example.test',
    spans: [{ start: 17, end: 25 }],
  };
  expect(
    hitLine(emails, ['ada@example.test', 'lovelace@example.test'], '', 'Ada Lovelace'),
  ).toEqual([
    plain('ada@example.test'),
    { text: 'lovelace@example.test', spans: [{ start: 0, end: 8 }] },
  ]);
});
