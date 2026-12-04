import { useInfiniteQuery, skipToken } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { HighlightedTextView, splitHighlightedSegments } from '../drive/search';
import { IconButton } from '../components/ui/icon-button';
import { useBookGroups } from './contact-groups';
import { avatarLook } from './contact-list';
import { ContactAvatar } from './contact-photo';
import { useHeldDeletes } from './held-deletes';

type SearchQuery = NonNullable<operations['searchContacts']['parameters']['query']>;

export async function searchContactsRequest(query: SearchQuery, signal: AbortSignal) {
  return requireData(await apiClient.GET('/api/v1/contacts/search', { params: { query }, signal }));
}

type Highlighted = components['schemas']['HighlightedText'];

// splitWords cuts a highlighted snippet at its spaces, keeping each word's highlights.
function splitWords(value: Highlighted): Highlighted[] {
  const chars = Array.from(value.text);
  const words: Highlighted[] = [];
  let start = 0;
  for (let i = 0; i <= chars.length; i++) {
    if (i < chars.length && !/\s/.test(chars[i]!)) continue;
    if (i > start) {
      words.push({
        text: chars.slice(start, i).join(''),
        spans: (value.spans ?? []).filter((span) => span.start >= start && span.end <= i)
          .map((span) => ({ start: span.start - start, end: span.end - start })),
      });
    }
    start = i + 1;
  }
  return words;
}

// hitLine is a hit's second line. It starts as the Contact list's does, with
// the company, else the first email, and adds the matched field when that is
// something else. Several matching addresses each get their own place, the
// matching ones first, instead of running together.
export function hitLine(snippet: Highlighted | undefined, emails: string[], organization = '', name = ''): Highlighted[] {
  const usual = organization && organization !== name ? organization : emails[0] ?? '';
  const plain = (text: string): Highlighted => ({ text, spans: [] });
  if (!snippet || !splitHighlightedSegments(snippet).some(({ highlighted }) => highlighted)) {
    return usual ? [plain(usual)] : [];
  }
  const words = splitWords(snippet);
  const bare = (word: Highlighted) => word.text.replace(/^…|…$/g, '');
  let matched = [snippet];
  if (words.length > 1 && words.every((word) => bare(word) === '' || bare(word).includes('@'))) {
    const hits = words.filter((word) => word.spans?.length);
    if (hits.length) matched = hits;
  }
  // The match already shows the usual line, as a matching company or email does.
  if (!usual || matched.some((part) => bare(part).includes(usual))) return matched;
  return [plain(usual), ...matched];
}

export function validateContactSearch({ contact, q, books }: Record<string, unknown>): { contact?: string; q?: string; books?: 'all' } {
  const query = typeof q === 'number' && Number.isSafeInteger(q) ? String(q) : q;
  return {
    contact: typeof contact === 'string' && /^cnt_[0-9a-f-]{36}$/.test(contact) ? contact : undefined,
    q: typeof query === 'string' && query ? query.slice(0, 1024) : undefined,
    // Ctrl+K's "See all in Contacts" searches every Address Book, as Ctrl+K did.
    books: books === 'all' ? 'all' : undefined,
  };
}

/**
 * Search filters the Contact list where it stands. The list underneath stays
 * until the first results arrive, and later results replace earlier ones
 * without blanking, so typing never empties the pane. `onShowing` says when
 * results have taken the list's place.
 */
export function ContactSearch({ userID, activeBook, draft, setDraft, books, moreBooks, allBooks = false, onAllBooksTaken, selected, disabled, onSelect, onShowing, leading, trailing, placeholder = 'Name, company, email or phone' }: {
  userID: string;
  /** The open Address Book, where a search starts. */
  activeBook: string;
  draft: string;
  setDraft: (draft: string) => void;
  books: { id: string; name: string }[];
  moreBooks?: () => void;
  /** Widens the scope to every Address Book, as a link from Ctrl+K asks. */
  allBooks?: boolean;
  /** Called once the widened scope is taken, so the link's ask can be dropped. */
  onAllBooksTaken?: () => void;
  selected: string;
  disabled: boolean;
  onSelect: (id: string, book: string) => void;
  onShowing: (showing: boolean) => void;
  /** Buttons beside the box, as the phone header's Lists and +. */
  leading?: ReactNode;
  trailing?: ReactNode;
  placeholder?: string;
}) {
  const held = useHeldDeletes();
  // The scope starts at the open Address Book; "All Address Books" widens it.
  const [bookChoice, setBookChoice] = useState<string | undefined>(allBooks ? '' : undefined);
  const takeAllBooks = useRef(onAllBooksTaken);
  takeAllBooks.current = onAllBooksTaken;
  useEffect(() => {
    if (!allBooks) return;
    setBookChoice('');
    setGroupID('');
    takeAllBooks.current?.();
  }, [allBooks]);
  const bookID = bookChoice ?? activeBook;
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

  // Only when there is more than one Address Book to choose between.
  const manyBooks = books.length > 1 || !!moreBooks;
  // A hit names its Address Book only when the search spans them all.
  const showBook = manyBooks && bookID === '';
  // The last results that arrived stay up while the next ones load.
  const [shown, setShown] = useState<typeof results.data>();
  const fresh = ready ? results.data : undefined;
  useEffect(() => {
    if (!q) setShown(undefined);
    else if (fresh) setShown(fresh);
  }, [q, fresh]);
  const data = q ? fresh ?? shown : undefined;
  const page = data?.pages[0];
  const showing = !!page;
  useEffect(() => onShowing(showing), [showing, onShowing]);

  function clear() {
    setDraft('');
    setShown(undefined);
    setBookChoice(undefined);
    setGroupID('');
  }

  const hits = (data?.pages ?? []).flatMap(({ items }) => items ?? []).filter(({ id }) => !held.has(id));
  return (
    <search aria-label="Search Contacts" className="contacts-search" aria-busy={(q !== '' && (!ready || results.isFetching)) || undefined}>
      <form onSubmit={(event) => { event.preventDefault(); setSettled(q); }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || !draft) return;
          // A menu beside the box renders elsewhere in the page; its Escape is its own.
          if (!event.currentTarget.contains(event.target as Node)) return;
          event.preventDefault();
          clear();
        }}>
        <label htmlFor="pillar-filter" className="contacts-search-label">Search Contacts</label>
        <div className="contacts-search-row">
          {leading}
          <div className="contacts-search-input">
            <input type="search" id="pillar-filter" name="q" value={draft} maxLength={1024}
              placeholder={placeholder}
              autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
              onChange={(event) => setDraft(event.currentTarget.value)} />
            {draft && <IconButton icon={X} label="Clear search" size={15} className="contacts-search-clear" onClick={() => {
              clear();
              document.getElementById('pillar-filter')?.focus();
            }} />}
          </div>
          {trailing}
        </div>
        {q && manyBooks && <div className="contacts-search-filters">
          <select aria-label="Address Book" value={bookID} onChange={(event) => {
            setBookChoice(event.currentTarget.value);
            setGroupID('');
          }}>
            <option value="">All Address Books</option>
            {books.map((book) => <option key={book.id} value={book.id}>{book.name}</option>)}
          </select>
          {moreBooks && <button type="button" onClick={moreBooks}>Load more Address Books</button>}
          {bookID && <>
            <select aria-label="Contact Group" value={selectedGroup}
              onChange={(event) => setGroupID(event.currentTarget.value)}>
              <option value="">All groups</option>
              {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
            </select>
            {groupQuery.hasNextPage && <button type="button" disabled={groupQuery.isFetchingNextPage}
              onClick={() => void groupQuery.fetchNextPage()}>Load more Contact Groups</button>}
            {groupQuery.isError && <p role="alert">Could not load Contact Groups.</p>}
          </>}
        </div>}
      </form>
      {q && <>
        <p role="status" className="contacts-search-status">{page
          ? page.total_count === 0 ? '' : `${page.total_count} matching contact${page.total_count === 1 ? '' : 's'}`
          : ''}</p>
        {ready && results.isError && <p role="alert">Could not search Contacts.</p>}
        {page && page.total_count === 0 && <div className="contacts-search-none">
          <p>No contacts match</p>
          <button type="button" onClick={clear}>Clear search</button>
        </div>}
        {page && page.total_count > 0 && <ul className="contacts-hits">
          {hits.map((hit) => {
            const name = splitHighlightedSegments(hit.name_highlight).map(({ text }) => text).join('');
            const line = hitLine(hit.snippet, hit.emails ?? [], hit.organization, name);
            return (
              <li key={hit.id}>
                <button type="button" disabled={disabled} aria-current={selected === hit.id || undefined}
                  onClick={() => onSelect(hit.id, hit.address_book_id)}>
                  <ContactAvatar size={36} {...avatarLook(hit.id, name)} />
                  <span className="contact-list-text">
                    <bdi className="contact-list-name"><HighlightedTextView value={hit.name_highlight} /></bdi>
                    {line.length > 0 && <bdi className="contact-list-detail contacts-hit-line">
                      {line.map((part, index) => <Fragment key={index}>
                        {index > 0 && <span className="contacts-hit-separator" aria-hidden="true"> · </span>}
                        <span className="contacts-hit-part" data-match={part.spans?.length ? true : undefined}>
                          <HighlightedTextView value={part} />
                        </span>
                      </Fragment>)}
                    </bdi>}
                    {showBook && <bdi className="contact-list-detail contacts-hit-book">{hit.address_book}</bdi>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>}
        {ready && results.hasNextPage && <button type="button" disabled={results.isFetchingNextPage}
          onClick={() => void results.fetchNextPage()}>Load more matches</button>}
      </>}
    </search>
  );
}
