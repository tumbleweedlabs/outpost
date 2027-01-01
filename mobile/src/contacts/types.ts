import type { components } from '@outpost/api-client';

export type AddressBook = components['schemas']['AddressBook'];
export type ContactSummary = components['schemas']['ContactSummary'];
export type ContactDetail = components['schemas']['ContactOutputBody'];
export type ContactDetailField = components['schemas']['Detail'];
export type ContactAddress = components['schemas']['Address'];
export type ContactEditPayload = components['schemas']['Edit'];
export type ContactMemberships = components['schemas']['ContactMembershipsOutputBody'];
export type ContactsIndex = components['schemas']['ContactsIndex'];
export type ContactIndexSection = components['schemas']['ContactIndexSection'];
export type GroupSummary = components['schemas']['GroupSummary'];

export type ContactSort = 'first' | 'last';

export type ContactsScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'book'; readonly bookId: string }
  | { readonly kind: 'group'; readonly bookId: string; readonly groupId: string }
  | { readonly kind: 'trash' };

export interface ContactPageResult {
  readonly items: readonly ContactSummary[];
  readonly next_cursor: string | null;
  readonly has_more: boolean;
}

export interface ContactDetailResult {
  readonly card: ContactDetail;
  readonly etag: string;
}

export const CONTACTS_PAGE_SIZE = 100;

export const ALPHABET_LETTERS = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'J',
  'K',
  'L',
  'M',
  'N',
  'O',
  'P',
  'Q',
  'R',
  'S',
  'T',
  'U',
  'V',
  'W',
  'X',
  'Y',
  'Z',
  '#',
] as const;

/**
 * Resolves the default directory scope once Address Books are loaded:
 * - 2+ books AND server advertises `unified_contacts`: unified `"All Contacts"`
 * - Otherwise (1 book, or server lacks `unified_contacts`): first Address Book
 * - 0 books: `null`
 */
export function resolveDefaultContactsScope(
  books: readonly AddressBook[],
  hasUnifiedContacts: boolean,
): ContactsScope | null {
  if (books.length === 0) {
    return null;
  }
  if (books.length >= 2 && hasUnifiedContacts) {
    return { kind: 'all' };
  }
  return { kind: 'book', bookId: books[0]!.id };
}

export function formatContactDisplayName(
  contact: Pick<
    ContactSummary,
    'display_name' | 'first_name' | 'last_name' | 'organization' | 'email' | 'phone'
  >,
  sort: ContactSort,
): string {
  const first = contact.first_name?.trim() ?? '';
  const last = contact.last_name?.trim() ?? '';
  if (sort === 'last') {
    if (last && first) {
      return `${last}, ${first}`;
    }
    if (last) {
      return last;
    }
    if (first) {
      return first;
    }
  } else {
    if (first && last) {
      return `${first} ${last}`;
    }
    const display = contact.display_name?.trim() ?? '';
    if (display) {
      return display;
    }
    if (first) {
      return first;
    }
    if (last) {
      return last;
    }
  }
  const fallback =
    contact.display_name?.trim() ||
    contact.organization?.trim() ||
    contact.email?.trim() ||
    contact.phone?.trim() ||
    '';
  return fallback || 'Unnamed contact';
}

export function getContactBucketLetter(
  contact: Pick<
    ContactSummary,
    'display_name' | 'first_name' | 'last_name' | 'organization' | 'email' | 'phone'
  >,
  sort: ContactSort,
): string {
  const primary =
    sort === 'last'
      ? contact.last_name?.trim() ||
        contact.first_name?.trim() ||
        contact.display_name?.trim() ||
        contact.organization?.trim() ||
        contact.email?.trim() ||
        ''
      : contact.first_name?.trim() ||
        contact.last_name?.trim() ||
        contact.display_name?.trim() ||
        contact.organization?.trim() ||
        contact.email?.trim() ||
        '';

  const normalized = primary.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const firstChar = normalized.charAt(0).toUpperCase();
  if (firstChar >= 'A' && firstChar <= 'Z') {
    return firstChar;
  }
  return '#';
}
