import { skipToken, useQuery } from '@tanstack/react-query';
import { BookUser, Clock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import type { components } from '../../api/schema';

const suggestionLimit = 8;
// Recipients already in the field are dropped after the fetch, so ask for a
// few more than are shown.
const fetchLimit = 20;

export type RecipientSuggestion = components['schemas']['RecipientSuggestion'];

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
// match what the user is typing, once typing pauses. Addresses in `taken`
// (lowercased) are left out.
export function useRecipientSuggestions(userID: string, text: string, taken: Set<string>): RecipientSuggestion[] {
  const q = text.trim();
  const [settled, setSettled] = useState(q);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), 150);
    return () => window.clearTimeout(timer);
  }, [q]);
  const ready = q !== '' && q === settled;
  const results = useQuery({
    queryKey: ['mail', userID, 'recipient-suggestions', settled],
    queryFn: ready ? async ({ signal }) => {
      const page = requireData(await apiClient.GET('/api/v1/mail/recipient-suggestions', {
        params: { query: { q: settled, limit: fetchLimit } }, signal,
      }));
      return page.items;
    } : skipToken,
    staleTime: 30_000,
  });
  if (!ready) return [];
  return (results.data ?? []).filter(({ address }) => !taken.has(address.toLowerCase())).slice(0, suggestionLimit);
}

export function suggestionOptionID(listID: string, index: number) {
  return `${listID}-option-${index}`;
}

// RecipientSuggestions is the listbox half of the recipient combobox. The
// input keeps focus and moves the highlight; this list only shows the options
// and takes pointer picks.
export function RecipientSuggestions({ listID, label, items, active, onHover, onPick }: {
  listID: string;
  label: string;
  items: RecipientSuggestion[];
  active: number;
  onHover: (index: number) => void;
  onPick: (item: RecipientSuggestion) => void;
}) {
  return (
    <ul id={listID} role="listbox" aria-label={`${label} suggestions`} className="compose-suggestions"
      hidden={items.length === 0}>
      {items.map((item, index) => {
        const Icon = item.source === 'contact' ? BookUser : Clock;
        return (
          // The input keeps focus, so the option only needs pointer handling;
          // keyboard users move through the list from the input.
          <li key={item.address} id={suggestionOptionID(listID, index)} role="option"
            aria-selected={index === active} className="compose-suggestion"
            data-source={item.source}
            onPointerMove={() => onHover(index)}
            // Keep focus in the input, so picking does not first commit the
            // typed text through the input's blur.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(item)}>
            <Icon size={14} aria-hidden="true" className="compose-suggestion-icon" />
            <span className="compose-suggestion-text">
              {item.name && <span className="compose-suggestion-name">{item.name}</span>}
              <span className="compose-suggestion-address">{item.address}</span>
            </span>
            <span className="compose-suggestion-source">
              {item.source === 'contact' ? item.address_book || 'Contact' : 'Recent'}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
