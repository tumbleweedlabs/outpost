import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { recordRecentItem } from '../shell/recent-items';
import { useBookGroups } from './contact-groups';
import { displayName, type ContactSort } from './contact-list';
import { contactsQueryRoot } from './contacts-types';
import { useHeldCount, useHeldDeletes } from './held-deletes';
import { useContactsWindow } from './use-contacts-window';
import { isOptimisticContactID } from './optimistic';

export interface UseContactsDataOptions {
  userID: string;
  contactID: string;
  bookID: string;
  groupID: string;
  sort: ContactSort;
  trashedBookIDs?: ReadonlySet<string>;
  onSelectContact: (contact: string) => void;
}

const maxAutoBookPages = 20;

export function useContactsData({
  userID,
  contactID,
  bookID,
  groupID,
  sort,
  trashedBookIDs,
  onSelectContact,
}: UseContactsDataOptions) {
  const root = contactsQueryRoot(userID);

  const books = useInfiniteQuery({
    queryKey: [...root, 'books'],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      requireData(
        await apiClient.GET('/api/v1/address-books', {
          params: { query: { cursor: pageParam } },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const booksPageCount = books.data?.pages.length ?? 0;
  const {
    hasNextPage: hasMoreBooks,
    isFetching: booksFetching,
    isError: booksIsError,
    fetchNextPage: fetchNextBooksPage,
  } = books;
  useEffect(() => {
    if (hasMoreBooks && !booksFetching && !booksIsError && booksPageCount < maxAutoBookPages) {
      void fetchNextBooksPage({ cancelRefetch: false });
    }
  }, [hasMoreBooks, booksFetching, booksIsError, booksPageCount, fetchNextBooksPage]);
  const rawAddressBooks = books.data?.pages.flatMap(({ items }) => items ?? []) ?? [];
  const addressBooks = trashedBookIDs?.size
    ? rawAddressBooks.filter(({ id }) => !trashedBookIDs.has(id))
    : rawAddressBooks;

  const detail = useQuery({
    queryKey: [...root, 'card', contactID],
    enabled: !!contactID && !isOptimisticContactID(contactID),
    queryFn: async ({ signal }) => {
      const result = await apiClient.GET('/api/v1/contacts/{id}', {
        params: { path: { id: contactID } },
        signal,
      });
      return { card: requireData(result), etag: result.response.headers.get('ETag') ?? '' };
    },
  });
  const card = detail.isSuccess || isOptimisticContactID(contactID) ? detail.data?.card : undefined;

  useEffect(() => {
    if (!card) return;
    const primaryEmail = card.details
      ?.find((d) => d.kind === 'EMAIL')
      ?.value.replace(/^mailto:/i, '');
    recordRecentItem(userID, {
      kind: 'contact',
      id: card.id,
      title: displayName(card) || primaryEmail || 'Unnamed contact',
      subtitle: primaryEmail || card.organization || undefined,
    });
  }, [card, userID]);

  // A book deleted elsewhere drops out of the list; stop pointing at it.
  const knownBook =
    bookID &&
    !trashedBookIDs?.has(bookID) &&
    (!books.isSuccess || books.hasNextPage || addressBooks.some(({ id }) => id === bookID))
      ? bookID
      : '';
  const cardBookID =
    card?.address_book_id && !trashedBookIDs?.has(card.address_book_id) ? card.address_book_id : '';
  const activeBook =
    cardBookID || knownBook || (contactID && detail.isPending ? '' : addressBooks[0]?.id || '');
  const groupScope = { userID, bookID: activeBook };
  const sourceBook = addressBooks.find(({ id }) => id === activeBook);
  const cardBook = card && addressBooks.find(({ id }) => id === card.address_book_id);
  const writableSource = sourceBook?.writable;
  // A read-only Address Book's Contacts can only be copied out.
  const readOnlySource = writableSource === false;
  // Changes to a synced Address Book also reach its provider.
  const syncedSource = !!sourceBook?.sync_connection_id;
  const readOnlyCard = cardBook?.writable === false;
  const destinations = addressBooks.filter(({ id, writable }) => writable && id !== activeBook);
  const noDestination = !destinations.length && !books.hasNextPage;
  const retryMoreBooks = books.isFetchNextPageError
    ? () => void books.fetchNextPage({ cancelRefetch: false })
    : undefined;

  const heldDeletes = useHeldDeletes();
  // A link or the browser's back button can point at a Contact being deleted.
  useEffect(() => {
    if (contactID && heldDeletes.has(contactID)) onSelectContact('');
  }, [contactID, heldDeletes, onSelectContact]);

  const list = useContactsWindow({
    userID,
    bookID: activeBook,
    groupID,
    sort,
    heldDeletes,
  });
  const { rows, rowsByID } = list;

  const { groups } = useBookGroups(groupScope);
  const shownGroup = groupID ? groups.find(({ id }) => id === groupID) : undefined;
  const heldCount = useHeldCount();
  const rawCount =
    list.totalCount ?? (groupID ? shownGroup?.member_count : sourceBook?.contact_count);
  const shownCount =
    rawCount === undefined
      ? undefined
      : Math.max(0, rawCount - heldCount(groupID ? 'group:' + groupID : 'book:' + activeBook));
  const listName = shownGroup?.name ?? sourceBook?.name;

  return {
    books,
    addressBooks,
    detail,
    card,
    activeBook,
    sourceBook,
    cardBook,
    writableSource,
    readOnlySource,
    syncedSource,
    readOnlyCard,
    destinations,
    noDestination,
    retryMoreBooks,
    heldDeletes,
    list,
    rows,
    rowsByID,
    shownCount,
    listName,
  };
}

export type ContactsData = ReturnType<typeof useContactsData>;
