import { useInfiniteQuery, skipToken } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { operations } from '../api/schema';
import { HighlightedTextView } from '../drive/search';
import { useBookGroups } from './contact-groups';
import { useHeldDeletes } from './held-deletes';

type SearchQuery = NonNullable<operations['searchContacts']['parameters']['query']>;

export async function searchContactsRequest(query: SearchQuery, signal: AbortSignal) {
  return requireData(await apiClient.GET('/api/v1/contacts/search', { params: { query }, signal }));
}

export function validateContactSearch({ contact, q }: Record<string, unknown>): { contact?: string; q?: string } {
  const query = typeof q === 'number' && Number.isSafeInteger(q) ? String(q) : q;
  return {
    contact: typeof contact === 'string' && /^cnt_[0-9a-f-]{36}$/.test(contact) ? contact : undefined,
    q: typeof query === 'string' && query ? query.slice(0, 1024) : undefined,
  };
}

export function ContactSearch({ userID, draft, setDraft, books, moreBooks, selected, disabled, onSelect }: {
  userID: string;
  draft: string;
  setDraft: (draft: string) => void;
  books: { id: string; name: string }[];
  moreBooks?: () => void;
  selected: string;
  disabled: boolean;
  onSelect: (id: string, book: string) => void;
}) {
  const held = useHeldDeletes();
  const [bookID, setBookID] = useState('');
  const [groupID, setGroupID] = useState('');
  const q = draft.trim();
  const [settled, setSettled] = useState(q);
  const ready = q !== '' && q === settled;
  const { groups, query: groupQuery } = useBookGroups({ userID, bookID });
  const selectedGroup = groups.some(({ id }) => id === groupID) ? groupID : '';
  const results = useInfiniteQuery({
    queryKey: ['contacts', userID, 'search', q, bookID, selectedGroup],
    initialPageParam: undefined as string | undefined,
    queryFn: ready ? ({ pageParam, signal }) => searchContactsRequest({
      q, address_book_id: bookID || undefined, group_id: selectedGroup || undefined, cursor: pageParam,
    }, signal) : skipToken,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });

  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), 180);
    return () => window.clearTimeout(timer);
  }, [q]);

  function clear() {
    setDraft('');
    setBookID('');
    setGroupID('');
  }

  const page = ready ? results.data?.pages[0] : undefined;
  return (
    <search aria-label="Search Contacts" className="contacts-search">
      <form onSubmit={(event) => { event.preventDefault(); setSettled(q); }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || !draft) return;
          event.preventDefault();
          clear();
        }}>
        <label htmlFor="pillar-filter">Search Contacts</label>
        <div className="contacts-search-input">
          <input type="search" id="pillar-filter" name="q" value={draft} maxLength={1024}
            autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
            onChange={(event) => setDraft(event.currentTarget.value)} />
          {draft && <button type="button" onClick={clear}>Clear search</button>}
        </div>
        {q && <>
          <label htmlFor="contacts-search-book">Address Book</label>
          <select id="contacts-search-book" value={bookID} onChange={(event) => {
            setBookID(event.currentTarget.value);
            setGroupID('');
          }}>
            <option value="">All Address Books</option>
            {books.map((book) => <option key={book.id} value={book.id}>{book.name}</option>)}
          </select>
          {moreBooks && <button type="button" onClick={moreBooks}>Load more Address Books</button>}
          {bookID && <>
            <label htmlFor="contacts-search-group">Contact Group</label>
            <select id="contacts-search-group" value={selectedGroup}
              onChange={(event) => setGroupID(event.currentTarget.value)}>
              <option value="">All Contact Groups</option>
              {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
            </select>
            {groupQuery.hasNextPage && <button type="button" disabled={groupQuery.isFetchingNextPage}
              onClick={() => void groupQuery.fetchNextPage()}>Load more Contact Groups</button>}
            {groupQuery.isError && <p role="alert">Could not load Contact Groups.</p>}
          </>}
        </>}
      </form>
      {q && <>
        <p role="status">{page
          ? page.total_count === 0 ? 'No matching Contacts' : `${page.total_count} matching Contact${page.total_count === 1 ? '' : 's'}`
          : ready && results.isError ? '' : 'Searching Contacts…'}</p>
        {ready && results.isError && <p role="alert">Could not search Contacts.</p>}
        {page && page.total_count > 0 && <ul>
          {results.data?.pages.flatMap(({ items }) => items ?? []).filter(({ id }) => !held.has(id)).map((hit) => (
            <li key={hit.id}>
              <button type="button" disabled={disabled} aria-current={selected === hit.id || undefined}
                onClick={() => onSelect(hit.id, hit.address_book_id)}>
                <bdi><HighlightedTextView value={hit.name_highlight} /></bdi>
                <small><bdi>{hit.address_book}</bdi></small>
                {hit.snippet && <small><bdi><HighlightedTextView value={hit.snippet} /></bdi></small>}
              </button>
            </li>
          ))}
        </ul>}
        {ready && results.hasNextPage && <button type="button" disabled={results.isFetchingNextPage}
          onClick={() => void results.fetchNextPage()}>Load more matches</button>}
      </>}
    </search>
  );
}
