import { expect, it } from 'vitest';
import { addAttendees, attendeeOptions, splitAddresses } from './attendees';

const hit = (id: string, name: string, emails: string[]) => ({
  id, address_book_id: 'book', address_book: 'Personal', organization: '', emails,
  name_highlight: { text: name, spans: [] },
});

it('splits pasted address lists on commas, semicolons and line breaks', () => {
  expect(splitAddresses(' ada@example.test,\nlin@example.test ; ;grace@example.test ')).toEqual([
    'ada@example.test', 'lin@example.test', 'grace@example.test',
  ]);
});

it('adds new addresses once, treating the domain as case-insensitive', () => {
  expect(addAttendees(['ada@example.test'], ['ada@EXAMPLE.test', 'Ada@example.test', 'lin@example.test', 'lin@example.test']))
    .toEqual(['ada@example.test', 'Ada@example.test', 'lin@example.test']);
});

it('offers the typed address first, then each unchosen Contact address', () => {
  const options = attendeeOptions('ada@home.test', ['lin@work.test'], [
    hit('c1', 'Ada Lovelace', ['ada@work.test', 'ada@HOME.test']),
    hit('c2', 'Lin Park', ['lin@work.test']),
  ]);
  expect(options.map(({ key, email, name }) => ({ key, email, name }))).toEqual([
    { key: 'typed:ada@home.test', email: 'ada@home.test', name: undefined },
    { key: 'c1:ada@work.test', email: 'ada@work.test', name: 'Ada Lovelace' },
  ]);
});

it('offers only Contact addresses when the text is not an address', () => {
  const options = attendeeOptions('ada', [], [hit('c1', 'Ada Lovelace', ['ada@work.test'])]);
  expect(options.map(({ email }) => email)).toEqual(['ada@work.test']);
  expect(attendeeOptions('  ', [], [hit('c1', 'Ada', ['ada@work.test'])])).toEqual([]);
});

it('does not offer a typed address already chosen', () => {
  expect(attendeeOptions('ada@WORK.test', ['ada@work.test'], [])).toEqual([]);
});
