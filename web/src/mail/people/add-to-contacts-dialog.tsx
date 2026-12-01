import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import { Dialog } from '../../components/ui/dialog';
import { newIdempotencyKey } from '../../notes/api';

// splitName guesses first and last name from a display name: the last word is
// the last name. The user can correct both before saving.
export function splitName(name: string): { first: string; last: string } {
  const words = name.trim().replace(/^"|"$/g, '').split(/\s+/).filter(Boolean);
  if (words.length < 2) return { first: words[0] ?? '', last: '' };
  return { first: words.slice(0, -1).join(' '), last: words[words.length - 1] ?? '' };
}

function useWritableBooks(userID: string) {
  const books = useInfiniteQuery({
    queryKey: ['contacts', userID, 'books'],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/address-books', {
      params: { query: { cursor: pageParam } }, signal,
    })),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  // Read every page: the writable books may all sit past the first one.
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = books;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  const all = books.data?.pages.flatMap(({ items }) => items ?? []) ?? [];
  return { books: all.filter(({ writable }) => writable), query: books };
}

// AddToContactsDialog saves a mail sender or recipient as a new Contact in a
// writable Address Book the user picks.
export function AddToContactsDialog({ userID, name, address, close }: {
  userID: string;
  name: string;
  address: string;
  close: () => void;
}) {
  const cache = useQueryClient();
  const formID = useId();
  const firstField = useRef<HTMLInputElement>(null);
  const lastAttempt = useRef<{ signature: string; key: string } | null>(null);
  const initial = splitName(name);
  const [firstName, setFirstName] = useState(initial.first);
  const [lastName, setLastName] = useState(initial.last);
  const hasName = firstName.trim() !== '' || lastName.trim() !== '';
  const { books, query } = useWritableBooks(userID);
  const [bookID, setBookID] = useState('');
  const chosenBook = books.find(({ id }) => id === bookID) ?? books[0];
  const save = useMutation({
    mutationFn: async ({ book, first, last }: { book: string; first: string; last: string }) => {
      const signature = JSON.stringify([book, first, last]);
      if (lastAttempt.current?.signature !== signature) {
        lastAttempt.current = { signature, key: newIdempotencyKey() };
      }
      return requireData(
        await apiClient.POST('/api/v1/address-books/{id}/contacts', {
          params: { path: { id: book } },
          headers: { 'Idempotency-Key': lastAttempt.current.key },
          body: { first_name: first, last_name: last, details: [{ line: -1, kind: 'EMAIL', label: '', value: address }] },
        }),
      );
    },
    onSuccess: () => Promise.all([
      cache.invalidateQueries({ queryKey: ['contacts', userID] }),
      cache.invalidateQueries({ queryKey: ['mail', userID, 'recipient-suggestions'] }),
    ]),
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!chosenBook || !hasName) return;
    save.mutate({
      book: chosenBook.id,
      first: firstName.trim(),
      last: lastName.trim(),
    });
  }

  const noBooks = !query.isPending && !query.hasNextPage && books.length === 0;
  return (
    <Dialog title="Add to Contacts" testID="add-to-contacts-dialog" variant="account" initialFocus={firstField}
      close={() => { if (!save.isPending) close(); }}>
      {save.isSuccess ? (
        <div className="account-form">
          <p role="status">{address} is in {chosenBook?.name ?? 'Contacts'} now.</p>
          <div className="account-actions">
            <Link className="secondary-button" to="/contacts" search={{ contact: save.data.id }} onClick={close}>
              Open in Contacts
            </Link>
            <button type="button" className="primary-button" onClick={close}>Done</button>
          </div>
        </div>
      ) : (
        <form className="account-form" onSubmit={submit}>
          <div className="account-field">
            <label htmlFor={`${formID}-email`}>Email</label>
            <input id={`${formID}-email`} value={address} readOnly />
          </div>
          <div className="account-field">
            <label htmlFor={`${formID}-first`}>First name</label>
            <input id={`${formID}-first`} name="first_name" ref={firstField} maxLength={512} autoComplete="off"
              value={firstName} onChange={(event) => setFirstName(event.target.value)} disabled={save.isPending} />
          </div>
          <div className="account-field">
            <label htmlFor={`${formID}-last`}>Last name</label>
            <input id={`${formID}-last`} name="last_name" maxLength={512} autoComplete="off"
              value={lastName} onChange={(event) => setLastName(event.target.value)} disabled={save.isPending} />
          </div>
          {!hasName && <p className="account-hint">Enter a first or last name to save this Contact.</p>}
          <div className="account-field">
            <label htmlFor={`${formID}-book`}>Address Book</label>
            <select id={`${formID}-book`} value={chosenBook?.id ?? ''} disabled={save.isPending || books.length < 2}
              onChange={(event) => setBookID(event.target.value)}>
              {books.map((book) => <option key={book.id} value={book.id}>{book.name}</option>)}
            </select>
          </div>
          {noBooks && <p role="alert">No Address Book can take new Contacts. Create one in Contacts first.</p>}
          {query.isError && <p role="alert">Could not load your Address Books.</p>}
          {save.error && <p role="alert">{save.error.message}</p>}
          <div className="account-actions">
            <button type="button" className="secondary-button" disabled={save.isPending} onClick={close}>Cancel</button>
            <button type="submit" className="primary-button" disabled={save.isPending || !chosenBook || !hasName}>
              {save.isPending ? 'Adding…' : 'Add to Contacts'}
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
