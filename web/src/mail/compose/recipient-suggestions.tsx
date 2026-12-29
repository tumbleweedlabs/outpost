import { skipToken, useQuery } from '@tanstack/react-query';
import { BookUser, Clock } from 'lucide-react';
import { useState } from 'react';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import type { components } from '../../api/schema';

const suggestionLimit = 8;
// Recipients already in the field are dropped after the fetch, so ask for a
// few more than are shown.
const fetchLimit = 20;

export type RecipientSuggestion = components['schemas']['RecipientSuggestion'];

export type RecipientSuggestionsState = {
  items: RecipientSuggestion[];
  // True when items came from a completed query for the current input text.
  // False while a newer query is in flight and items are carried over from the
  // previous keystroke so the dropdown does not flash empty.
  isFresh: boolean;
};

type LastSuggestions = {
  userID: string;
  items: RecipientSuggestion[];
};

function normalizeForMatch(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

// suggestionMatchesQuery checks whether a carried-over suggestion still matches
// every typed word in name, address, organization, or aliases, so non-matching
// items drop out immediately while a newer search is in flight.
export function suggestionMatchesQuery(item: RecipientSuggestion, query: string): boolean {
  const words = normalizeForMatch(query)
    .trim()
    .split(/[^\p{L}\p{N}@]+/u)
    .filter(Boolean);
  if (words.length === 0) return false;
  const haystack = normalizeForMatch(
    [item.name, item.address, item.organization ?? '', ...(item.aliases ?? [])].join(' '),
  );
  return words.every((word) => haystack.includes(word));
}

// filterCarriedSuggestions narrows the previous keystroke's suggestions to
// items that are not already chosen and still match the current query.
export function filterCarriedSuggestions(
  items: readonly RecipientSuggestion[],
  query: string,
  taken: ReadonlySet<string>,
  limit = suggestionLimit,
): RecipientSuggestion[] {
  return items
    .filter((item) => !taken.has(item.address.toLowerCase()) && suggestionMatchesQuery(item, query))
    .slice(0, limit);
}

// formatRecipient makes the chip text for a picked suggestion. A name with
// characters that mean something in an address header is quoted, so
// "Doe, Jane" <jane@example.com> stays one recipient.
export function formatRecipient({ name, address }: { name: string; address: string }): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.toLowerCase() === address.toLowerCase()) return address;
  const safe = /^[\p{L}\p{N} !#$%&'*+\-/=?^_`{|}~]+$/u.test(trimmed);
  return safe ? `${trimmed} <${address}>` : `"${trimmed.replace(/["\\]/g, '\\$&')}" <${address}>`;
}

// useRecipientSuggestions asks for Contacts and recent correspondents that
// match what the user is typing right away (superseded requests cancel via
// AbortSignal), keeping matching suggestions from the previous keystroke
// visible while dropping non-matches until fresh results arrive. Addresses in
// `taken` (lowercased) are left out.
export function useRecipientSuggestions(
  userID: string,
  text: string,
  taken: Set<string>,
): RecipientSuggestionsState {
  const q = text.trim();
  const [last, setLast] = useState<LastSuggestions | null>(null);
  const results = useQuery({
    queryKey: ['mail', userID, 'recipient-suggestions', q],
    queryFn:
      q !== ''
        ? async ({ signal }) => {
            const page = requireData(
              await apiClient.GET('/api/v1/mail/recipient-suggestions', {
                params: { query: { q, limit: fetchLimit } },
                signal,
              }),
            );
            return page.items;
          }
        : skipToken,
    staleTime: 30_000,
  });

  if (q === '' || results.isError) {
    if (last !== null) setLast(null);
    return { items: [], isFresh: q === '' };
  }

  const freshData = results.data;
  if (freshData !== undefined) {
    if (last === null || last.userID !== userID || last.items !== freshData) {
      setLast({ userID, items: freshData });
    }
    return {
      items: freshData
        .filter(({ address }) => !taken.has(address.toLowerCase()))
        .slice(0, suggestionLimit),
      isFresh: true,
    };
  }

  if (last !== null && last.userID !== userID) {
    setLast(null);
    return { items: [], isFresh: false };
  }
  if (last === null) {
    return { items: [], isFresh: false };
  }
  return {
    items: filterCarriedSuggestions(last.items, q, taken),
    isFresh: false,
  };
}

export function suggestionOptionID(listID: string, index: number) {
  return `${listID}-option-${index}`;
}

// RecipientSuggestions is the listbox half of the recipient combobox. The
// input keeps focus and moves the highlight; this list only shows the options
// and takes pointer picks.
export function RecipientSuggestions({
  listID,
  label,
  items,
  active,
  onHover,
  onPick,
}: {
  listID: string;
  label: string;
  items: RecipientSuggestion[];
  active: number;
  onHover: (index: number) => void;
  onPick: (item: RecipientSuggestion) => void;
}) {
  return (
    <div
      id={listID}
      role="listbox"
      aria-label={`${label} suggestions`}
      className="compose-suggestions"
      hidden={items.length === 0}
    >
      {items.map((item, index) => {
        const Icon = item.source === 'contact' ? BookUser : Clock;
        return (
          // The input keeps focus, so the option only needs pointer handling;
          // keyboard users move through the list from the input.
          <div
            key={item.address}
            id={suggestionOptionID(listID, index)}
            role="option"
            tabIndex={-1}
            aria-selected={index === active}
            className="compose-suggestion"
            data-source={item.source}
            onPointerMove={() => onHover(index)}
            // Keep focus in the input, so picking does not first commit the
            // typed text through the input's blur.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(item)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onPick(item);
              }
            }}
          >
            <Icon size={14} aria-hidden="true" className="compose-suggestion-icon" />
            <span className="compose-suggestion-text">
              {item.name && <span className="compose-suggestion-name">{item.name}</span>}
              <span className="compose-suggestion-address">{item.address}</span>
            </span>
            <span className="compose-suggestion-source">
              {item.source === 'contact' ? item.address_book || 'Contact' : 'Recent'}
            </span>
          </div>
        );
      })}
    </div>
  );
}
