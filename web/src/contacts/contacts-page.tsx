import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { newIdempotencyKey } from '../notes/api';
import { PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import { ContactGroupChips, ContactGroupSidebar, GroupAssignment, groupSelectionLimit, refreshContactGroups } from './contact-groups';
import { ContactAvatar, ContactPhotoEditor } from './contact-photo';
import { BulkContactDialog, selectionLabel, type AddressBook, type BulkAction } from './contact-bulk-dialog';
import { ContactImport, ExportSelectedContacts } from './contact-transfer';
import { ContactSearch } from './search';
import { ContactMergeDialog, type MergeChoice } from './contact-merge-dialog';
import './contacts.css';

type Card = components['schemas']['ContactOutputBody'];
type Summary = components['schemas']['ContactSummary'];
type Detail = components['schemas']['Detail'];
type DetailChoice = Detail['kind'] | 'X-ABDATE';
type Edit = components['schemas']['Edit'];
type Address = components['schemas']['Address'];
type SelectedContact = components['schemas']['BulkContactSelection'] & { name: string };

const pillar = pillars.find(({ path }) => path === '/contacts')!;
const identityFields = [
  ['name_prefix', 'Name prefix', 'honorific-prefix'],
  ['first_name', 'First name', 'given-name'],
  ['middle_name', 'Middle name', 'additional-name'],
  ['last_name', 'Last name', 'family-name'],
  ['name_suffix', 'Name suffix', 'honorific-suffix'],
  ['organization', 'Organization', 'organization'],
  ['department', 'Department', 'off'],
] as const;
const detailNames: Record<DetailChoice, string> = {
  EMAIL: 'Email', TEL: 'Phone', ADR: 'Address', URL: 'Website', BDAY: 'Birthday',
  ANNIVERSARY: 'Anniversary', 'X-ABDATE': 'Other important date', IMPP: 'Instant messaging', 'X-SOCIALPROFILE': 'Social profile',
  NOTE: 'Note', TITLE: 'Job title', NICKNAME: 'Nickname',
};

function detailName(detail: Detail) {
  return detailNames[detail.other_date ? 'X-ABDATE' : detail.kind];
}

const addressFields = [
  ['street', 'Street address'],
  ['extended', 'Apartment or suite'],
  ['po_box', 'PO box'],
  ['locality', 'City'],
  ['region', 'State or region'],
  ['postal_code', 'Postal code'],
  ['country', 'Country'],
] as const;

function isStale(error: Error | null) {
  return error instanceof APIError && error.status === 412;
}

function displayName(contact: Summary) {
  return contact.display_name ||
    [contact.name_prefix, contact.first_name, contact.middle_name, contact.last_name, contact.name_suffix].filter(Boolean).join(' ') ||
    contact.organization;
}

function ContactEmail({ value }: { value: string }) {
  const address = value.trim();
  if (!address.includes('@') || /[\u0000-\u001f\u007f]/.test(address)) return value;
  const recipient = encodeURIComponent(address).replaceAll('%40', '@');
  return <a className="contact-email" href={`mailto:${recipient}`}>{value}</a>;
}

export function ContactsPage({ userID, contactID, onSelectContact, query, onQueryChange }: {
  userID: string; contactID: string; onSelectContact: (contact: string) => void;
  query: string; onQueryChange: (query: string) => void;
}) {
  const cache = useQueryClient();
  const root = ['contacts', userID];
  const [bookID, setBookID] = useState('');
  const [groupID, setGroupID] = useState('');
  const [selection, setSelection] = useState<SelectedContact[]>([]);
  const [bulkAction, setBulkAction] = useState<BulkAction>();
  const [mergeOpen, setMergeOpen] = useState(false);
  const [assignmentGroupID, setAssignmentGroupID] = useState('');
  const [sort, setSort] = useState<'first' | 'last'>('first');
  const [deleteETag, setDeleteETag] = useState('');
  const [formRevision, setFormRevision] = useState(0);
  const [mode, setMode] = useState<'new' | 'edit' | 'delete'>();
  const bookKey = useRef<string>(undefined);
  const books = useInfiniteQuery({
    queryKey: [...root, 'books'],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/address-books', {
      params: { query: { cursor: pageParam } }, signal,
    })),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const addressBooks = books.data?.pages.flatMap(({ items }) => items ?? []) ?? [];
  const detail = useQuery({
    queryKey: [...root, 'card', contactID],
    enabled: !!contactID,
    queryFn: async ({ signal }) => {
      const result = await apiClient.GET('/api/v1/contacts/{id}', { params: { path: { id: contactID } }, signal });
      return { card: requireData(result), etag: result.response.headers.get('ETag') ?? '' };
    },
  });
  const card = detail.isSuccess ? detail.data.card : undefined;
  const activeBook = card?.address_book_id || bookID ||
    (contactID && detail.isPending ? '' : addressBooks[0]?.id || '');
  const groupScope = { userID, bookID: activeBook };
  const writableSource = addressBooks.find(({ id }) => id === activeBook)?.writable;
  // A read-only Address Book's Contacts can only be copied out.
  const readOnlySource = writableSource === false;
  // Changes to a synced Address Book also reach its provider.
  const syncedSource = !!addressBooks.find(({ id }) => id === activeBook)?.sync_connection_id;
  const readOnlyCard = addressBooks.find(({ id }) => id === card?.address_book_id)?.writable === false;
  const syncedCard = !!addressBooks.find(({ id }) => id === card?.address_book_id)?.sync_connection_id;
  const destinations = addressBooks.filter(({ id, writable }) => writable && id !== activeBook);
  // Google Contacts takes Contact edits from Outpost, but not yet group or photo changes.
  const groupsWritable = (bookID?: string) => !!addressBooks.find(({ id }) => id === bookID)?.groups_writable;
  const photosWritable = (bookID?: string) => !!addressBooks.find(({ id }) => id === bookID)?.photos_writable;
  const selectedIDs = selection.map(({ id }) => id);
  const list = useInfiniteQuery({
    queryKey: [...root, 'list', activeBook, sort, groupID],
    enabled: !!activeBook,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/address-books/{id}/contacts', {
      params: { path: { id: activeBook }, query: { cursor: pageParam, sort, group_id: groupID || undefined } }, signal,
    })),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });

  function select(id: string, book = activeBook) {
    save.reset();
    remove.reset();
    setBookID(book);
    onSelectContact(id);
    setMode(undefined);
  }
  function selectGroup(id: string, book = activeBook) {
    bulk.reset();
    merge.reset();
    setGroupID(id);
    setSelection([]);
    setAssignmentGroupID('');
    select('', book);
  }
  function selectSearchHit(id: string, book: string) {
    if (book !== activeBook) {
      bulk.reset();
      setGroupID('');
      setSelection([]);
      setAssignmentGroupID('');
    }
    select(id, book);
  }
  async function refreshAfterConflict(error: Error) {
    if (isStale(error)) {
      await detail.refetch();
      void cache.invalidateQueries({ queryKey: [...root, 'list', activeBook] });
    }
  }
  const createBook = useMutation({
    mutationFn: async (name: string) => requireData(await apiClient.POST('/api/v1/address-books', {
      body: { name }, headers: { 'Idempotency-Key': bookKey.current ??= newIdempotencyKey() },
    })),
    onSuccess: (book) => {
      bookKey.current = undefined;
      selectGroup('', book.id);
      void cache.invalidateQueries({ queryKey: [...root, 'books'] });
    },
  });
  // Connected Address Books start hidden from native CardDAV apps. The
  // switch shows the requested state until the list refreshes.
  const [exposing, setExposing] = useState<{ id: string; exposed: boolean }>();
  const exposure = useMutation({
    mutationFn: async ({ id, exposed }: { id: string; exposed: boolean }) => requireData(await apiClient.POST('/api/v1/address-books/{id}/dav-exposure', {
      params: { path: { id } }, body: { dav_exposed: exposed },
    })),
    onSuccess: () => Promise.all([
      cache.invalidateQueries({ queryKey: [...root, 'books'] }),
      cache.invalidateQueries({ queryKey: ['calendar', userID, 'sync-connections'] }),
    ]),
    onSettled: () => setExposing(undefined),
  });
  const save = useMutation({
    mutationFn: async ({ body, key, ifMatch }: { body: Edit; key: string; ifMatch: string }) => {
      const result = mode === 'new'
        ? await apiClient.POST('/api/v1/address-books/{id}/contacts', {
          params: { path: { id: activeBook } }, headers: { 'Idempotency-Key': key }, body,
        })
        : await apiClient.PATCH('/api/v1/contacts/{id}', {
          params: { path: { id: contactID } }, headers: { 'If-Match': ifMatch }, body,
        });
      return { card: requireData(result), etag: result.response.headers.get('ETag') ?? '' };
    },
    onError: refreshAfterConflict,
    onSuccess: (result) => {
      cache.setQueryData([...root, 'card', result.card.id], result);
      setSelection((current) => current.map((item) => item.id === result.card.id
        ? { ...item, if_match: result.etag, name: displayName(result.card) }
        : item));
      select(result.card.id);
      void cache.invalidateQueries({ queryKey: [...root, 'list', result.card.address_book_id] });
      void cache.invalidateQueries({ queryKey: [...root, 'search'] });
    },
  });
  const remove = useMutation({
    mutationFn: async (etag: string) => checkResponse(await apiClient.DELETE('/api/v1/contacts/{id}', {
      params: { path: { id: contactID } }, headers: { 'If-Match': etag },
    })),
    onError: refreshAfterConflict,
    onSuccess: () => {
      select('');
      cache.removeQueries({ queryKey: [...root, 'card', contactID] });
      setSelection((current) => current.filter(({ id }) => id !== contactID));
      void refreshContactGroups(cache, groupScope);
    },
  });
  const bulk = useMutation({
    mutationFn: async ({ action, destination }: { action: BulkAction; destination?: AddressBook }) =>
      requireData(await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
        params: { path: { id: activeBook } },
        body: { action, destination_book_id: destination?.id, contacts: selection.map(({ id, if_match }) => ({ id, if_match })) },
      })),
    onSuccess: async (_, { action, destination }) => {
      if (action !== 'copy' && selectedIDs.includes(contactID)) select('');
      for (const id of action === 'copy' ? [] : selectedIDs) {
        cache.removeQueries({ queryKey: [...root, 'card', id] });
        cache.removeQueries({ queryKey: [...root, 'vcard', id] });
      }
      setSelection([]);
      setAssignmentGroupID('');
      await Promise.all([
        refreshContactGroups(cache, groupScope),
        destination && refreshContactGroups(cache, { userID, bookID: destination.id }),
      ]);
    },
    onError: async (_, { destination }) => {
      await Promise.all([
        refreshContactGroups(cache, groupScope),
        destination && refreshContactGroups(cache, { userID, bookID: destination.id }),
        cache.invalidateQueries({ queryKey: [...root, 'books'] }),
      ]);
    },
  });
  const merge = useMutation({
    mutationFn: async (survivorID: string) => {
      const result = await apiClient.POST('/api/v1/address-books/{id}/contacts/merge', {
        params: { path: { id: activeBook } },
        body: { survivor_id: survivorID, confirmed: true, contacts: selection.map(({ id, if_match }) => ({ id, if_match })) },
      });
      return { card: requireData(result), etag: result.response.headers.get('ETag') ?? '' };
    },
    onSuccess: async (result) => {
      for (const id of selectedIDs) {
        if (id !== result.card.id) cache.removeQueries({ queryKey: [...root, 'card', id] });
        cache.removeQueries({ queryKey: [...root, 'vcard', id] });
        cache.removeQueries({ queryKey: [...root, 'merge-preview', id] });
      }
      cache.setQueryData([...root, 'card', result.card.id], result);
      select(result.card.id);
      setSelection([]);
      setAssignmentGroupID('');
      await refreshContactGroups(cache, groupScope);
    },
    onError: async (failure) => {
      if (isStale(failure) || (failure instanceof APIError && failure.status === 404)) {
        setSelection([]);
      }
      await refreshContactGroups(cache, groupScope);
      if (contactID) await detail.refetch();
    },
  });
  const busy = save.isPending || remove.isPending || bulk.isPending || merge.isPending || createBook.isPending;
  const rows = list.data?.pages.flatMap(({ items }) => items ?? []) ?? [];
  const changed = isStale(save.error) || isStale(remove.error);
  const error = createBook.error || books.error || list.error || detail.error || (changed ? null : save.error || remove.error);
  const bulkError = bulk.error;
  const failedContact = bulkError instanceof APIError
    ? selection.find(({ id }) => id === bulkError.contactID)
    : undefined;
  const bulkFailure = bulkError instanceof APIError && bulkError.status < 500
    ? `No Contacts were ${{ move: 'moved', copy: 'copied', delete: 'deleted' }[bulk.variables?.action ?? 'delete']}. ${failedContact?.name ? `${failedContact.name}: ` : ''}${bulkError.message}${
      isStale(bulkError) || bulkError.status === 404 ? ' Clear the selection and choose the current Contacts before trying again.' : ''
    }`
    : 'Could not confirm the result. Check the Address Book before trying again.';

  async function reloadContact() {
    const latest = detail.isSuccess ? detail : await detail.refetch();
    if (!latest.isSuccess) return;
    setDeleteETag(latest.data.etag);
    setFormRevision((revision) => revision + 1);
    save.reset();
    remove.reset();
  }
  return (
    <PillarLayout pillar={pillar} sidebar={
      <div className="contacts-books">
        <h2 id="address-books-heading">Address Books</h2>
        <nav aria-labelledby="address-books-heading">
          {addressBooks.map((book) => (
            <div key={book.id}>
              <button type="button" className="section-link"
                aria-current={book.id === activeBook ? 'true' : undefined}
                aria-expanded={book.id === activeBook} disabled={busy}
                onClick={() => selectGroup('', book.id)}>{book.name}{!book.writable && <small> · Read only</small>}</button>
              {book.id === activeBook && <label className="contacts-book-dav">
                <input type="checkbox" role="switch" disabled={busy || exposure.isPending}
                  checked={exposing?.id === book.id ? exposing.exposed : book.dav_exposed}
                  onChange={(event) => {
                    const next = { id: book.id, exposed: event.currentTarget.checked };
                    setExposing(next);
                    exposure.mutate(next);
                  }} />
                {' '}Show {book.name} to DAV clients
              </label>}
              {book.id === activeBook && exposure.error && <p role="alert">{exposure.error.message}</p>}
              {book.id === activeBook && <ContactGroupSidebar scope={groupScope} groupID={groupID} disabled={busy} readOnly={!book.groups_writable}
                synced={!!book.sync_connection_id} select={selectGroup} addMembers={(id) => { selectGroup(''); setAssignmentGroupID(id); }} />}
            </div>
          ))}
        </nav>
        {books.hasNextPage && <button onClick={() => void books.fetchNextPage()} disabled={books.isFetchingNextPage}>More Address Books</button>}
        <form aria-labelledby="create-book" onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const name = String(new FormData(form).get('name') ?? '').trim();
          if (name) createBook.mutate(name, { onSuccess: () => form.reset() });
        }}>
          <label htmlFor="address-book-name">Address Book name</label>
          <input id="address-book-name" name="name" required maxLength={128}
            onChange={() => { bookKey.current = undefined; }} disabled={createBook.isPending} />
          <button id="create-book" type="submit" disabled={createBook.isPending || busy}>Create Address Book</button>
        </form>
      </div>
    }>
      <div className="work-surface contacts-surface">
        {error && <p role="alert">{error.message}</p>}
        {bulk.error && <p className="contact-bulk-feedback" role="alert">{bulkFailure}</p>}
        <p className="contact-bulk-feedback" role="status">
          {bulk.data && (bulk.variables?.destination
            ? `${bulk.variables.action === 'copy' ? 'Copied' : 'Moved'} ${selectionLabel(bulk.data.count)} to ${bulk.variables.destination.name}.`
            : `Deleted ${selectionLabel(bulk.data.count)}.`)}
        </p>
        {merge.error && <p role="alert">{isStale(merge.error)
          ? 'A selected Contact changed. Select the current Contacts and try again.'
          : merge.error.message}</p>}
        {merge.data && <p role="status">Merged into {displayName(merge.data.card)}.</p>}
        {mergeOpen && <ContactMergeDialog choices={selection} userID={userID} synced={syncedSource}
          close={(selectionChanged) => {
            setMergeOpen(false);
            if (selectionChanged) {
              setSelection([]);
              void list.refetch();
            }
          }}
          confirm={(id) => merge.mutate(id)} />}
        <div className="contacts-panes" data-detail={!!(contactID || mode)}>
          <section className="contacts-list" aria-label="Contact list">
            <ContactImport userID={userID} books={addressBooks.filter(({ writable }) => writable)} activeBook={activeBook} disabled={busy}
              loadBooks={books.hasNextPage ? () => void books.fetchNextPage() : undefined}
              imported={(id) => selectGroup('', id)} />
            <ContactSearch userID={userID} draft={query} books={addressBooks} setDraft={onQueryChange}
              moreBooks={books.hasNextPage && !books.isFetchingNextPage ? () => void books.fetchNextPage() : undefined}
              selected={contactID} disabled={busy} onSelect={selectSearchHit} />
            {!query.trim() && activeBook && <>
              {readOnlySource && <p>This Address Book is read only. {syncedSource
                ? 'Its provider does not allow changes, or they are turned off in Settings.'
                : ''} To change a Contact, select it and copy it to another Address Book.</p>}
              <div className="contacts-list-actions">
                {!readOnlySource && <button type="button" disabled={busy} onClick={() => { select(''); setMode('new'); }}>New Contact</button>}
                {groupID
                  ? <a className="contact-transfer-link" href={`/api/v1/contact-groups/${groupID}/export`}>Export Group</a>
                  : <a className="contact-transfer-link" href={`/api/v1/address-books/${activeBook}/export`}>Export Address Book</a>}
                <label htmlFor="contact-sort">Sort by</label>
                <select id="contact-sort" value={sort} disabled={busy} onChange={(e) => setSort(e.target.value === 'last' ? 'last' : 'first')}>
                  <option value="first">First name</option><option value="last">Last name</option>
                </select>
              </div>
              {(selection.length > 0 || assignmentGroupID) && (
                <div className="contact-bulk-assignment">
                  <p role="status">{selection.length ? `${selection.length} selected` : 'Select Contacts to add to the Group.'}</p>
                  {groupsWritable(activeBook) && <GroupAssignment key={assignmentGroupID} scope={groupScope} contactIDs={selectedIDs} bulk disabled={busy}
                    initialGroupID={assignmentGroupID} complete={(assigned) => {
                      setSelection((current) => current.filter(({ id }) => !assigned.includes(id)));
                      setAssignmentGroupID('');
                    }} />}
                  <div className="contact-bulk-actions">
                    {selection.length > 0 && <button type="button" disabled={busy || (!destinations.length && !books.hasNextPage)}
                      onClick={() => { bulk.reset(); setBulkAction('copy'); }}>Copy selected Contacts</button>}
                    {selection.length > 0 && writableSource && <>
                      <button type="button" disabled={busy || (!destinations.length && !books.hasNextPage)}
                        onClick={() => { bulk.reset(); setBulkAction('move'); }}>Move selected Contacts</button>
                      <button type="button" disabled={busy}
                        onClick={() => { bulk.reset(); setBulkAction('delete'); }}>Delete selected Contacts</button>
                    </>}
                    {selection.length >= 2 && writableSource && (
                      <button type="button" disabled={busy || !!mode}
                        onClick={() => { bulk.reset(); merge.reset(); setMergeOpen(true); }}>Merge selected Contacts</button>
                    )}
                    {selectedIDs.length > 0 && <ExportSelectedContacts ids={selectedIDs} disabled={busy} />}
                    <button type="button" disabled={busy} onClick={() => {
                      bulk.reset();
                      merge.reset();
                      setSelection([]);
                      setAssignmentGroupID('');
                    }}>Clear selection</button>
                  </div>
                  {selection.length > 0 && !destinations.length && !books.hasNextPage &&
                    <p>Create another Address Book to {writableSource ? 'move or copy' : 'copy'} Contacts.</p>}
                </div>
              )}
              {list.isSuccess && rows.length === 0 && <p>{groupID ? 'No Contacts in this Group' : 'No contacts in this Address Book'}</p>}
              <ContactList key={activeBook + sort + groupID} rows={rows} selected={contactID} disabled={busy || list.isRefetching}
                selection={selectedIDs} onToggle={(row) => {
                  bulk.reset();
                  merge.reset();
                  setSelection((current) => current.some(({ id }) => id === row.id)
                    ? current.filter(({ id }) => id !== row.id)
                    : current.length < groupSelectionLimit
                      ? [...current, { id: row.id, if_match: row.etag, name: displayName(row) }]
                      : current);
                }} onSelect={select} />
              {list.hasNextPage && <button type="button" disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}>Load more Contacts</button>}
            </>}
            {!query.trim() && books.isSuccess && !activeBook && !contactID && <p>Create an Address Book to add Contacts.</p>}
          </section>
          <section className="contacts-detail" aria-label="Contact details">
            {(contactID || mode) && <button className="contacts-back" type="button" disabled={busy} onClick={() => select('')}>Back to Contacts</button>}
            {changed && <>
              <p role="alert">
                This Contact changed. Reload it to see the latest version.
                {mode === 'edit' && ' Reloading discards your unsaved edits.'}
              </p>
              <button type="button" disabled={detail.isFetching} onClick={() => void reloadContact()}>Reload Contact</button>
            </>}
            {mode === 'new' || (mode === 'edit' && card) ? (
              <ContactForm key={mode + contactID + ':' + formRevision} card={mode === 'new' ? undefined : card}
                etag={detail.data?.etag ?? ''} pending={busy} changed={changed}
                photos={photosWritable(mode === 'new' ? activeBook : card?.address_book_id)}
                cancel={() => { save.reset(); setMode(undefined); }}
                save={(body, key, ifMatch) => save.mutate({ body, key, ifMatch })} />
            ) : card && (
              <>
                <div className="contact-detail-heading">
                  <ContactAvatar src={card.photo_url} size={72} label="Contact photo" />
                  <h2>{displayName(card)}</h2>
                </div>
                {card.organization && card.organization !== displayName(card) && <p>{card.organization}</p>}
                {card.department && <p>{card.department}</p>}
                {mode !== 'delete' && <ContactGroupChips key={card.id} scope={{ userID, bookID: card.address_book_id }} contactID={card.id}
                  readOnly={!groupsWritable(card.address_book_id)} />}
                <dl>{card.details?.map((d) => (
                  <div key={d.line}><dt>{detailName(d)} {d.label && '· ' + d.label}</dt>
                    <dd>{d.address
                      ? addressFields.map(([field]) => d.address?.[field]).filter(Boolean).join('\n')
                      : d.kind === 'EMAIL' ? <ContactEmail value={d.value} /> : d.value}</dd></div>
                ))}</dl>
                {mode === 'delete' ? (
                  <>
                    <p>Delete {displayName(card)} from this Address Book?
                      {syncedCard && ' It will also be deleted from the provider account this Address Book syncs with.'}</p>
                    <button type="button" disabled={busy || changed} onClick={() => remove.mutate(deleteETag)}>Confirm deletion</button>
                    <button type="button" disabled={busy} onClick={() => { remove.reset(); setMode(undefined); }}>Cancel</button>
                  </>
                ) : <>
                  {!readOnlyCard && <button type="button" disabled={busy} onClick={() => { save.reset(); setMode('edit'); }}>Edit Contact</button>}
                  <RawVCard key={card.id} userID={userID} contactID={card.id} />
                  <a className="contact-transfer-link" href={`/api/v1/contacts/${card.id}/export`}>Export Contact</a>
                  {!readOnlyCard && <button type="button" disabled={busy}
                    onClick={() => { remove.reset(); setDeleteETag(detail.data!.etag); setMode('delete'); }}>Delete Contact</button>}
                </>}
              </>
            )}
          </section>
        </div>
        {bulkAction && <BulkContactDialog action={bulkAction} count={selection.length} synced={syncedSource} destinations={destinations}
          moreBooks={books.hasNextPage ? {
            pending: books.isFetchingNextPage, load: () => void books.fetchNextPage(),
          } : undefined}
          close={() => setBulkAction(undefined)} confirm={(destination) => bulk.mutate({ action: bulkAction, destination })} />}
      </div>
    </PillarLayout>
  );
}

function RawVCard({ userID, contactID }: { userID: string; contactID: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => { dialog.current?.showModal(); setOpen(true); }}>View raw vCard</button>
      <dialog ref={dialog} className="contact-vcard-dialog" aria-labelledby="contact-vcard-title" onClose={() => setOpen(false)}>
        <div className="contact-vcard-heading">
          <h1 id="contact-vcard-title">Raw vCard</h1>
          <form method="dialog"><button type="submit">Close</button></form>
        </div>
        {open && <RawVCardSource userID={userID} contactID={contactID} />}
      </dialog>
    </>
  );
}

function RawVCardSource({ userID, contactID }: { userID: string; contactID: string }) {
  const source = useQuery({
    queryKey: ['contacts', userID, 'vcard', contactID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/contacts/{id}/vcard', {
      params: { path: { id: contactID } }, signal,
    })),
    gcTime: 0,
  });
  if (source.isPending) return <p role="status">Loading vCard…</p>;
  if (source.isError) return <p role="alert">{source.error.message}</p>;
  return <pre role="region" aria-label="vCard source" tabIndex={0}><code>{source.data.vcard}</code></pre>;
}

const rowHeight = 44;
const overscan = 6;

function ContactList({ rows, selected, disabled, selection, onToggle, onSelect }: {
  rows: Summary[];
  selected: string;
  disabled: boolean;
  selection: string[];
  onToggle: (row: Summary) => void;
  onSelect: (id: string) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ offset: 0, height: 480 });
  const [focused, setFocused] = useState(-1);
  const focusNext = useRef<number | null>(null);
  useLayoutEffect(() => {
    const index = focusNext.current;
    if (index === null) return;
    const row = viewport.current?.querySelector<HTMLButtonElement>('[data-contact-index="' + index + '"]');
    if (row) {
      focusNext.current = null;
      row.focus();
    }
  });
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      setBounds({ offset: node.scrollTop, height: node.clientHeight });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const start = Math.max(0, Math.min(rows.length, Math.floor(bounds.offset / rowHeight) - overscan));
  const end = Math.min(rows.length, Math.ceil((bounds.offset + bounds.height) / rowHeight) + overscan);
  const visible = rows.slice(start, end).map((row, index) => ({ row, index: start + index }));
  if (rows[focused] && focused < start) visible.unshift({ row: rows[focused], index: focused });
  if (rows[focused] && focused >= end) visible.push({ row: rows[focused], index: focused });
  return (
    <div className="contacts-list-scroll" ref={viewport} onScroll={(e) => {
      setBounds({ offset: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight });
    }}>
      <ul style={{ height: rows.length * rowHeight }}>
        {visible.map(({ row, index }) => (
          <li key={row.id} aria-posinset={index + 1} aria-setsize={rows.length} style={{ top: index * rowHeight, height: rowHeight }}
            onFocus={() => setFocused(index)} onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setFocused(-1);
            }}>
            <label className="contact-checkbox">
              <input type="checkbox" aria-label={'Select ' + displayName(row)} checked={selection.includes(row.id)}
                disabled={disabled || (selection.length >= groupSelectionLimit && !selection.includes(row.id))}
                onChange={() => onToggle(row)} />
            </label>
            <button data-contact-index={index} type="button" disabled={disabled} aria-current={selected === row.id ? 'true' : undefined}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                event.preventDefault();
                const target = index + (event.key === 'ArrowDown' ? 1 : -1);
                const node = viewport.current;
                if (target < 0 || target >= rows.length || !node) return;
                focusNext.current = target;
                const top = target * rowHeight;
                if (top < node.scrollTop) node.scrollTop = top;
                if (top + rowHeight > node.scrollTop + node.clientHeight) {
                  node.scrollTop = top + rowHeight - node.clientHeight;
                }
                setBounds({ offset: node.scrollTop, height: node.clientHeight });
              }}
              onClick={() => onSelect(row.id)}>
              <ContactAvatar src={row.photo_url} size={28} />
              <span className="contact-list-name">{displayName(row)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ContactForm({ card, etag, pending, changed, photos, save, cancel }: {
  card?: Card; etag: string; pending: boolean; changed: boolean; photos: boolean;
  save: (body: Edit, key: string, ifMatch: string) => void; cancel: () => void;
}) {
  const [ifMatch] = useState(etag);
  const [originalCard] = useState(card);
  const [details, setDetails] = useState(() => (card?.details ?? []).map((detail, key) => ({ ...detail, key, removed: false })));
  const nextDetail = useRef(details.length);
  const lastAttempt = useRef<{ signature: string; key: string }>(undefined);
  const [kind, setKind] = useState<DetailChoice>('EMAIL');
  const [photo, setPhoto] = useState<string>();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (changed) return;
    const form = new FormData(event.currentTarget);
    const original = originalCard?.details ?? [];
    const body: Edit = {};
    if (photo !== undefined) body.photo = photo;
    for (const [field] of identityFields) {
      const value = String(form.get(field) ?? '').trim();
      if (originalCard ? value !== (originalCard[field] ?? '') : !!value) body[field] = value;
    }
    body.details = details.flatMap(({ key: _key, removed, ...detail }) => {
      if (removed) return [{ ...detail, value: '', address: undefined }];
      const old = original.find((item) => item.line === detail.line);
      const addressChanged = addressFields.some(([field]) =>
        (detail.address?.[field] ?? '') !== (old?.address?.[field] ?? ''));
      const dirty = old
        ? detail.value !== old.value || detail.label !== old.label || addressChanged
        : !!detail.value || addressChanged;
      return dirty ? [detail] : [];
    });
    const signature = JSON.stringify(body);
    if (lastAttempt.current?.signature !== signature) lastAttempt.current = { signature, key: newIdempotencyKey() };
    save(body, lastAttempt.current.key, ifMatch);
  }
  function update(key: number, patch: Partial<Detail & { removed: boolean }>) {
    setDetails((all) => all.map((d) => d.key === key ? { ...d, ...patch } : d));
  }
  return (
    <form className="contact-edit" aria-labelledby="edit-contact-heading" onSubmit={submit}>
      <h2 id="edit-contact-heading">{card ? 'Edit Contact' : 'New Contact'}</h2>
      <fieldset disabled={pending}>
        {photos && <ContactPhotoEditor src={photo ?? originalCard?.photo_url}
          hasPhoto={photo === undefined ? !!originalCard?.has_photo : !!photo} onChange={setPhoto} />}
        {identityFields.map(([field, label, autocomplete]) => (
          <div className="contact-identity-field" key={field}>
            <label htmlFor={'contact-' + field}>{label}</label>
            <input id={'contact-' + field} name={field} autoComplete={autocomplete} defaultValue={card?.[field]} maxLength={512} />
          </div>
        ))}
        {details.map((d) => d.removed ? null : (
          <fieldset key={d.key}>
            <legend>{detailName(d)}</legend>
            <label htmlFor={'contact-label-' + d.key}>Label</label>
            <input id={'contact-label-' + d.key} value={d.label} maxLength={128}
              onChange={(e) => update(d.key, { label: e.target.value })} />
            {d.kind === 'ADR' ? addressFields.map(([field, label]) => (
              <div className="contact-identity-field" key={field}>
                <label htmlFor={`contact-${d.key}-${field}`}>{label}</label>
                <textarea id={`contact-${d.key}-${field}`} value={d.address?.[field] ?? ''}
                  rows={field === 'street' ? 2 : 1} maxLength={4000}
                  onChange={(e) => {
                    const address: Address = { ...d.address, [field]: e.target.value };
                    update(d.key, { address });
                  }} />
              </div>
            )) : (
              <>
                <label htmlFor={'contact-value-' + d.key}>{detailName(d)}</label>
                <textarea id={'contact-value-' + d.key} value={d.value} maxLength={4000} rows={d.kind === 'NOTE' ? 3 : 1}
                  onChange={(e) => update(d.key, { value: e.target.value })} />
              </>
            )}
            <button type="button" onClick={() => {
              if (d.line < 0) setDetails((all) => all.filter((item) => item.key !== d.key));
              else update(d.key, { removed: true });
            }}>
              Remove {detailName(d).toLowerCase()}
            </button>
          </fieldset>
        ))}
        <label htmlFor="contact-detail-kind">Detail type</label>
        <select id="contact-detail-kind" value={kind} onChange={(e) => setKind(e.target.value as DetailChoice)}>
          {(Object.keys(detailNames) as DetailChoice[]).map((type) => <option key={type} value={type}>{detailNames[type]}</option>)}
        </select>
        <button type="button" onClick={() => {
          const key = nextDetail.current++;
          const detail: Detail = { kind: kind === 'X-ABDATE' ? 'ANNIVERSARY' : kind, line: -1, label: '', value: '' };
          if (kind === 'X-ABDATE') detail.other_date = true;
          setDetails((all) => [...all, { ...detail, key, removed: false }]);
        }}>Add detail</button>
        <button type="submit" disabled={changed}>Save Contact</button>
        <button type="button" onClick={cancel}>Cancel</button>
      </fieldset>
    </form>
  );
}
