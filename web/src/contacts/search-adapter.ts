import { ContactRound } from 'lucide-react';
import type { PillarSearchAdapter } from '../shell/search-adapter';
import { getHeldDeletes, subscribeHeldDeletes } from './held-deletes';
import { searchContactsRequest, validateContactSearch } from './search-query';

export type ContactSearchParams = ReturnType<typeof validateContactSearch>;
export type ContactSearchHit = NonNullable<
  Awaited<ReturnType<typeof searchContactsRequest>>['items']
>[number];

export interface ContactsSearchAdapterDeps {
  search?: typeof searchContactsRequest;
  getHeldDeletes?: () => ReadonlySet<string>;
  subscribeHeldDeletes?: (listener: () => void) => () => void;
}

export function createContactsSearchAdapter(
  deps: ContactsSearchAdapterDeps = {},
): PillarSearchAdapter<ContactSearchHit, ContactSearchParams, unknown, ReadonlySet<string>> {
  const searchFn = deps.search ?? searchContactsRequest;
  const getHeldFn = deps.getHeldDeletes ?? getHeldDeletes;
  const subscribeHeldFn = deps.subscribeHeldDeletes ?? subscribeHeldDeletes;

  return {
    pillar: 'contacts',
    label: 'Contacts',
    isEnabled: (capabilities) => Boolean(capabilities?.features.contacts),
    validateSearch: validateContactSearch,
    extractQuery: (searchParams) => validateContactSearch(searchParams).q ?? '',
    isResultsOpen: (searchParams) => Boolean(validateContactSearch(searchParams).q?.trim()),
    buildResultsNavigation: ({ rawQuery, samePillar, replace }) => {
      const trimmed = rawQuery.trim();
      const nextQ = trimmed ? rawQuery : undefined;
      return {
        inputValue: rawQuery,
        expectedUrlQuery: nextQ ?? '',
        keepPhoneOpen: Boolean(trimmed),
        navigation: {
          to: '/contacts',
          search: (previous) => {
            const base = samePillar ? validateContactSearch(previous) : {};
            const { reveal: _reveal, ...rest } = base;
            return !replace || !samePillar
              ? { ...rest, q: nextQ, books: 'all' as const }
              : { ...rest, q: nextQ };
          },
          replace,
          resetScroll: false,
        },
      };
    },
    buildClearNavigation: () => ({
      to: '/contacts',
      search: (previous) => ({ contact: validateContactSearch(previous).contact }),
      replace: true,
      resetScroll: false,
    }),
    search: ({ query, limit }, signal) => searchFn({ q: query, limit }, signal),
    formatError: () => 'Could not search Contacts.',
    subscribe: subscribeHeldFn,
    getExternalState: getHeldFn,
    mapHits: (hits, { externalState, navigate }) => {
      const heldContacts = externalState ?? getHeldFn();
      return hits
        .filter(({ id }) => !heldContacts.has(id))
        .map((hit) => ({
          id: 'contact-' + hit.id,
          label: hit.name_highlight.text,
          kind: 'result',
          pillar: 'contacts',
          icon: ContactRound,
          path: hit.address_book,
          highlight: hit.name_highlight,
          snippet: hit.snippet,
          run: () => navigate({ to: '/contacts', search: { contact: hit.id, reveal: '1' } }),
        }));
    },
  };
}

export const contactsSearchAdapter = createContactsSearchAdapter();
