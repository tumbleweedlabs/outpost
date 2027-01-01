/** @jest-environment node */
import {
  ALPHABET_LETTERS,
  CONTACTS_PAGE_SIZE,
  contactsQueryKeys,
  formatContactDisplayName,
  getContactBucketLetter,
  resolveDefaultContactsScope,
  type AddressBook,
} from './index';

function makeBook(overrides: Partial<AddressBook> & { readonly id: string }): AddressBook {
  return {
    name: overrides.id,
    slug: overrides.id,
    color: '#3b82f6',
    contact_count: 0,
    dav_exposed: true,
    photos_writable: true,
    writable: true,
    ...overrides,
  };
}

describe('neutral mobile/src/contacts domain module (#1725)', () => {
  it('exports stable query keys and pagination/alphabet constants', () => {
    expect(CONTACTS_PAGE_SIZE).toBe(100);
    expect(ALPHABET_LETTERS).toHaveLength(27);
    expect(ALPHABET_LETTERS[0]).toBe('A');
    expect(ALPHABET_LETTERS[26]).toBe('#');

    expect(contactsQueryKeys.all).toEqual(['contacts']);
    expect(contactsQueryKeys.addressBooks()).toEqual(['contacts', 'address-books']);
    expect(contactsQueryKeys.list('all', 'first', null, null)).toEqual([
      'contacts',
      'list',
      'all',
      'first',
      '',
      '',
    ]);
    expect(contactsQueryKeys.list('ab_1', 'last', 'grp_1', 'cur_1')).toEqual([
      'contacts',
      'list',
      'ab_1',
      'last',
      'grp_1',
      'cur_1',
    ]);
    expect(contactsQueryKeys.index('ab_1', 'first', 'grp_1')).toEqual([
      'contacts',
      'index',
      'ab_1',
      'first',
      'grp_1',
    ]);
    expect(contactsQueryKeys.groups('ab_1,ab_2')).toEqual(['contacts', 'groups', 'ab_1,ab_2']);
    expect(contactsQueryKeys.detail('cnt_1')).toEqual(['contacts', 'detail', 'cnt_1']);
  });

  it('resolves default scope, formatted display name, and diacritic-folded bucket letters', () => {
    const books = [makeBook({ id: 'ab_1' }), makeBook({ id: 'ab_2' })];
    expect(resolveDefaultContactsScope([], true)).toBeNull();
    expect(resolveDefaultContactsScope([books[0]!], true)).toEqual({
      kind: 'book',
      bookId: 'ab_1',
    });
    expect(resolveDefaultContactsScope(books, false)).toEqual({ kind: 'book', bookId: 'ab_1' });
    expect(resolveDefaultContactsScope(books, true)).toEqual({ kind: 'all' });

    const contact = {
      display_name: 'Élodie Martin',
      first_name: 'Élodie',
      last_name: 'Martin',
      organization: 'Outpost',
      email: 'elodie@example.com',
      phone: '+1-555-0100',
    };
    expect(formatContactDisplayName(contact, 'first')).toBe('Élodie Martin');
    expect(formatContactDisplayName(contact, 'last')).toBe('Martin, Élodie');
    expect(getContactBucketLetter(contact, 'first')).toBe('E');
    expect(getContactBucketLetter(contact, 'last')).toBe('M');
    expect(
      getContactBucketLetter(
        {
          display_name: '42 Corp',
          first_name: '',
          last_name: '',
          organization: '42 Corp',
        },
        'first',
      ),
    ).toBe('#');
  });
});
