import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ellipsis, FolderInput, Library, ListChecks, Trash2, Upload, UserPlus, UserRound } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useBlocker } from '@tanstack/react-router';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { Sheet } from '../components/ui/sheet';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuLinkItem, MenuTrigger } from '../components/ui/menu';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { SplitPane } from '../components/ui/split-pane';
import { preferencesQuery } from '../api/queries';
import { registerCreateHandlers, useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import { PillarBar, PillarBarLead, PillarLayout, PillarSelectionBar } from '../shell/pillar-frame';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { configuredShortcuts, shortcutBinding, type ShortcutActionId } from '../shortcuts/registry';
import { pillars } from '../shell/pillars';
import { splitName } from './add-contact-sheet';
import { AddressBookSidebar, BookNameDialog, contactCount } from './address-book-sidebar';
import { AddToGroupMenu, GroupAssignment, groupSelectionLimit, refreshContactGroups, useBookGroups } from './contact-groups';
import { ContactCard } from './contact-card';
import {
  createContactDraftSession,
  hasContactDraftForUser,
  useContactDraft,
  type ContactDraftFields,
  type ContactDraftInitial,
  type ContactDraftSession,
} from './contact-draft-store';
import { ContactForm, usePhone } from './contact-form';
import { BulkContactDialog, selectionLabel, type AddressBook, type BulkAction } from './contact-bulk-dialog';
import { ContactImport, useExportSelectedContacts, type ContactImportHandle } from './contact-transfer';
import { ContactList, displayName, type ContactListHandle, type ContactSort } from './contact-list';
import { ContactSearch } from './search';
import { ContactMergeDialog, type MergeChoice } from './contact-merge-dialog';
import { holdDelete, useHeldCount, useHeldDeletes } from './held-deletes';
import { showToast } from '../components/ui/toast';
import './contacts.css';

type Card = components['schemas']['ContactOutputBody'];
type Summary = components['schemas']['ContactSummary'];
type Detail = components['schemas']['Detail'];
type Edit = components['schemas']['Edit'];
type SelectedContact = components['schemas']['BulkContactSelection'] & { name: string };

const pillar = pillars.find(({ path }) => path === '/contacts')!;
function isStale(error: Error | null) {
  return error instanceof APIError && error.status === 412;
}

export function ContactsPage({ userID, contactID, onSelectContact, query, onQueryChange, allBooks, onAllBooksTaken }: {
  userID: string; contactID: string; onSelectContact: (contact: string) => void;
  query: string; onQueryChange: (query: string) => void;
  /** A link asks the search to cover every Address Book. */
  allBooks?: boolean; onAllBooksTaken?: () => void;
}) {
  const cache = useQueryClient();
  const root = ['contacts', userID];
  const [initialDraft] = useState<ContactDraftSession | undefined>(() => {
    const saved = useContactDraft.getState().session;
    if (!hasContactDraftForUser(saved, userID)) return undefined;
    if (contactID && saved!.contactID !== contactID) return undefined;
    return saved!;
  });
  const [bookID, setBookID] = useState(() => initialDraft?.bookID ?? '');
  const [groupID, setGroupID] = useState('');
  const [selection, setSelection] = useState<SelectedContact[]>([]);
  const [bulkAction, setBulkAction] = useState<BulkAction>();
  const [moving, setMoving] = useState<SelectedContact>();
  const [mergeOpen, setMergeOpen] = useState(false);
  const [assignmentGroupID, setAssignmentGroupID] = useState('');
  const [sort, setSort] = useState<ContactSort>('first');
  const [selecting, setSelecting] = useState(false);
  const [formRevision, setFormRevision] = useState(0);
  const [mode, setMode] = useState<'new' | 'edit' | undefined>(() => initialDraft?.mode);
  const [restoredDraft, setRestoredDraft] = useState<ContactDraftSession | undefined>(() => initialDraft);
  const [seedInitial, setSeedInitial] = useState<ContactDraftInitial | undefined>(undefined);
  // A phone shows the list or the card full screen, and the Address Books in a sheet.
  const phone = usePhone();
  const [listsOpen, setListsOpen] = useState(false);
  const importer = useRef<ContactImportHandle>(null);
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
  // A book deleted elsewhere drops out of the list; stop pointing at it.
  const knownBook = bookID && (!books.isSuccess || books.hasNextPage || addressBooks.some(({ id }) => id === bookID)) ? bookID : '';
  const activeBook = card?.address_book_id || knownBook ||
    (contactID && detail.isPending ? '' : addressBooks[0]?.id || '');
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
  // Google Contacts takes Contact and group changes from Outpost, but not yet photo changes.
  const photosWritable = !!(mode === 'new' ? sourceBook : cardBook)?.photos_writable;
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

  // Leaving a form for another Contact or cancelling asks first; switching to
  // another Pillar preserves the draft in `useContactDraft` without blocking.
  const formDirty = useRef(Boolean(initialDraft?.dirty));
  const [leaving, setLeaving] = useState<() => void>();
  const trackDirty = useCallback((dirty: boolean) => { formDirty.current = dirty; }, []);
  const clearDraft = useCallback(() => {
    formDirty.current = false;
    setRestoredDraft(undefined);
    setSeedInitial(undefined);
    useContactDraft.getState().clear(userID);
  }, [userID]);
  useEffect(() => () => {
    useContactDraft.getState().clearIfClean(userID);
  }, [userID]);
  useEffect(() => {
    if (restoredDraft?.mode === 'edit' && restoredDraft.contactID && !contactID) {
      onSelectContact(restoredDraft.contactID);
    }
  }, [restoredDraft, contactID, onSelectContact]);
  useEffect(() => {
    if (contactID || mode) return;
    const saved = useContactDraft.getState().session;
    if (!hasContactDraftForUser(saved, userID)) return;
    setRestoredDraft(saved!);
    if (saved!.bookID) setBookID(saved!.bookID);
    setMode(saved!.mode);
    formDirty.current = saved!.dirty;
  }, [contactID, mode, userID]);
  function guard(action: () => void) {
    const saved = useContactDraft.getState().session;
    if (formDirty.current || hasContactDraftForUser(saved, userID)) setLeaving(() => action);
    else action();
  }
  const navBlocker = useBlocker({
    // Switching Pillars preserves the draft without blocking; switching to
    // another Contact inside Contacts still asks before discarding edits.
    shouldBlockFn: ({ current, next }) => {
      if (!formDirty.current || current.pathname !== next.pathname) return false;
      const currentContact = (current.search as { contact?: string }).contact ?? '';
      const nextContact = (next.search as { contact?: string }).contact ?? '';
      if (currentContact === nextContact) return false;
      const draftContact = useContactDraft.getState().session?.contactID ?? '';
      if (draftContact && nextContact === draftContact) return false;
      return true;
    },
    // Tab refresh/close warning runs at the workspace shell level so it stays
    // active even after switching to another Pillar.
    enableBeforeUnload: false,
    withResolver: true,
  });
  const detailPane = useRef<HTMLDivElement>(null);
  function select(id: string, book = activeBook) {
    if (formDirty.current) {
      guard(() => select(id, book));
      return;
    }
    save.reset();
    setBookID(book);
    onSelectContact(id);
    setRestoredDraft(undefined);
    setSeedInitial(undefined);
    setMode(undefined);
  }
  function selectGroup(id: string, book = activeBook) {
    if (formDirty.current) {
      guard(() => selectGroup(id, book));
      return;
    }
    bulk.reset();
    merge.reset();
    setGroupID(id);
    setSelection([]);
    setAssignmentGroupID('');
    select('', book);
  }
  function selectSearchHit(id: string, book: string) {
    if (formDirty.current) {
      guard(() => selectSearchHit(id, book));
      return;
    }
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
  // Contact counts in the sidebar change with every add, move and delete.
  const refreshCounts = () => cache.invalidateQueries({ queryKey: [...root, 'books'] });
  const save = useMutation({
    mutationFn: async ({ body, key, ifMatch }: { body: Edit; key: string; ifMatch: string }) => {
      const targetBook = activeBook || restoredDraft?.bookID || '';
      const targetContactID = contactID || restoredDraft?.contactID || '';
      const result = mode === 'new'
        ? await apiClient.POST('/api/v1/address-books/{id}/contacts', {
          params: { path: { id: targetBook } }, headers: { 'Idempotency-Key': key }, body,
        })
        : await apiClient.PATCH('/api/v1/contacts/{id}', {
          params: { path: { id: targetContactID } }, headers: { 'If-Match': ifMatch }, body,
        });
      return { card: requireData(result), etag: result.response.headers.get('ETag') ?? '' };
    },
    onError: refreshAfterConflict,
    onSuccess: (result) => {
      clearDraft();
      detailPane.current?.scrollTo({ top: 0 });
      cache.setQueryData([...root, 'card', result.card.id], result);
      setSelection((current) => current.map((item) => item.id === result.card.id
        ? { ...item, if_match: result.etag, name: displayName(result.card) }
        : item));
      select(result.card.id);
      void refreshCounts();
      void cache.invalidateQueries({ queryKey: [...root, 'list', result.card.address_book_id] });
      void cache.invalidateQueries({ queryKey: [...root, 'search'] });
    },
  });
  const heldDeletes = useHeldDeletes();
  const [searchShowing, setSearchShowing] = useState(false);
  // A link or the browser's back button can point at a Contact being deleted.
  useEffect(() => {
    if (contactID && heldDeletes.has(contactID)) onSelectContact('');
  }, [contactID, heldDeletes, onSelectContact]);
  // A delete happens at once on screen and is sent when its Undo toast
  // closes. The card is closed first, so nothing asks for a Contact that is gone.
  function deleteContacts(contacts: SelectedContact[], bookID = activeBook) {
    const ids = contacts.map(({ id }) => id);
    // Unsaved edits to the open Contact ask first; "Keep editing" deletes nothing.
    if (ids.includes(contactID)) guard(() => {
      select('');
      holdContacts(contacts, bookID);
    });
    else holdContacts(contacts, bookID);
  }
  function holdContacts(contacts: SelectedContact[], bookID: string) {
    const ids = contacts.map(({ id }) => id);
    setSelection((current) => current.filter(({ id }) => !ids.includes(id)));
    const only = contacts.length === 1 ? contacts[0] : undefined;
    const scope = { userID, bookID };
    holdDelete({
      ids,
      // A delete from a Group's list also shrinks that Group.
      lists: ['book:' + bookID, ...(groupID && bookID === activeBook ? ['group:' + groupID] : [])],
      message: only ? `Deleted ${only.name}` : `Deleted ${selectionLabel(contacts.length)}`,
      send: async () => only
        ? checkResponse(await apiClient.DELETE('/api/v1/contacts/{id}', {
          params: { path: { id: only.id } }, headers: { 'If-Match': only.if_match }, keepalive: true,
        }))
        : requireData(await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
          // At most 200 Contacts, well inside keepalive's 64 KB.
          params: { path: { id: bookID } }, keepalive: true,
          body: { action: 'delete', contacts: contacts.map(({ id, if_match }) => ({ id, if_match })) },
        })),
      sent: async () => {
        for (const id of ids) {
          cache.removeQueries({ queryKey: [...root, 'card', id] });
          cache.removeQueries({ queryKey: [...root, 'vcard', id] });
        }
        void cache.invalidateQueries({ queryKey: [...root, 'list', bookID] });
        void cache.invalidateQueries({ queryKey: [...root, 'search'] });
        await Promise.all([refreshCounts(), refreshContactGroups(cache, scope)]);
      },
      failed: (failure) => {
        // The selection is not restored: the user may be elsewhere by now, and
        // its versions are stale. The list reloads to select again from.
        showToast({
          tone: 'error',
          message: only ? `${only.name} was not deleted` : 'No contacts were deleted',
          detail: (failure instanceof APIError && failure.status === 412) || (failure instanceof APIError && failure.status === 404)
            ? 'It changed somewhere else. Check it and try again.'
            : failure instanceof Error ? failure.message : undefined,
        });
        void cache.invalidateQueries({ queryKey: [...root, 'list', bookID] });
        for (const id of ids) void cache.invalidateQueries({ queryKey: [...root, 'card', id] });
      },
      undone: () => undefined,
    });
  }
  const bulk = useMutation({
    // contacts names the Contacts when the card's menu moves one; otherwise
    // the action applies to the selection.
    mutationFn: async ({ action, destination, contacts = selection }: { action: BulkAction; destination?: AddressBook; contacts?: SelectedContact[] }) =>
      requireData(await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
        params: { path: { id: activeBook } },
        body: { action, destination_book_id: destination?.id, contacts: contacts.map(({ id, if_match }) => ({ id, if_match })) },
      })),
    onSuccess: async (_, { action, destination, contacts = selection }) => {
      const ids = contacts.map(({ id }) => id);
      if (action !== 'copy' && ids.includes(contactID)) select('');
      for (const id of action === 'copy' ? [] : ids) {
        cache.removeQueries({ queryKey: [...root, 'card', id] });
        cache.removeQueries({ queryKey: [...root, 'vcard', id] });
      }
      setSelection((current) => current.filter(({ id }) => !ids.includes(id)));
      setAssignmentGroupID('');
      await Promise.all([
        refreshCounts(),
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
      await Promise.all([refreshCounts(), refreshContactGroups(cache, groupScope)]);
    },
    onError: async (failure) => {
      if (isStale(failure) || (failure instanceof APIError && failure.status === 404)) {
        setSelection([]);
      }
      await refreshContactGroups(cache, groupScope);
      if (contactID) await detail.refetch();
    },
  });
  const busy = save.isPending || bulk.isPending || merge.isPending;
  const rows = (list.data?.pages.flatMap(({ items }) => items ?? []) ?? []).filter(({ id }) => !heldDeletes.has(id));
  const changed = isStale(save.error);
  const error = books.error || list.error || detail.error || (changed ? null : save.error);
  const bulkError = bulk.error;
  const failedContact = bulkError instanceof APIError
    ? selection.find(({ id }) => id === bulkError.contactID)
    : undefined;
  const bulkFailure = bulkError instanceof APIError && bulkError.status < 500
    ? `No Contacts were ${{ move: 'moved', copy: 'copied', delete: 'deleted' }[bulk.variables?.action ?? 'delete']}. ${failedContact?.name ? `${failedContact.name}: ` : ''}${bulkError.message}${
      isStale(bulkError) || bulkError.status === 404 ? ' Clear the selection and choose the current Contacts before trying again.' : ''
    }`
    : 'Could not confirm the result. Check the Address Book before trying again.';

  const { groups } = useBookGroups(groupScope);
  const shownGroup = groupID ? groups.find(({ id }) => id === groupID) : undefined;
  const heldCount = useHeldCount();
  const rawCount = groupID ? shownGroup?.member_count : sourceBook?.contact_count;
  const shownCount = rawCount === undefined ? undefined
    : Math.max(0, rawCount - heldCount(groupID ? 'group:' + groupID : 'book:' + activeBook));
  const detailShown = !!(contactID || mode);
  // Back on a phone returns to where the list was. The page scrolls, so its
  // position is noted while the list shows and put back when the card closes.
  const listScroll = useRef(0);
  useEffect(() => {
    if (!phone || detailShown) return;
    const note = () => { listScroll.current = window.scrollY; };
    window.addEventListener('scroll', note, { passive: true });
    return () => window.removeEventListener('scroll', note);
  }, [phone, detailShown]);
  const shownBefore = useRef(detailShown);
  const returnTo = useRef('');
  useLayoutEffect(() => {
    if (shownBefore.current === detailShown) return;
    shownBefore.current = detailShown;
    if (phone) window.scrollTo({ top: detailShown ? 0 : listScroll.current });
    // Back puts focus on the row that was open, without scrolling past it.
    if (!detailShown && returnTo.current) {
      listHandle.current?.focus(returnTo.current);
    }
    returnTo.current = '';
  }, [phone, detailShown]);
  function back() {
    returnTo.current = contactID;
    select('');
  }

  async function reloadContact() {
    const latest = detail.isSuccess ? detail : await detail.refetch();
    if (!latest.isSuccess) return;
    clearDraft();
    setFormRevision((revision) => revision + 1);
    save.reset();
  }
  const listHandle = useRef<ContactListHandle>(null);
  // Select mode, or rows checked from their own boxes, swaps the count row for the selection bar.
  const inSelection = selecting || selection.length > 0;
  const noDestination = !destinations.length && !books.hasNextPage;
  const exportSelected = useExportSelectedContacts(selectedIDs);
  // Select all loads the rest of the list first, up to the most one action can change.
  const allSelected = !list.hasNextPage && rows.slice(0, groupSelectionLimit)
    .every(({ id }) => selection.some((chosen) => chosen.id === id));
  async function selectAll() {
    bulk.reset();
    merge.reset();
    let result = list;
    while (result.hasNextPage && (result.data?.pages.flatMap(({ items }) => items ?? []).length ?? 0) < groupSelectionLimit) {
      const next = await result.fetchNextPage();
      if (next.isError) return;
      result = next;
    }
    const all = (result.data?.pages.flatMap(({ items }) => items ?? []) ?? []).filter(({ id }) => !heldDeletes.has(id));
    setSelection(all.slice(0, groupSelectionLimit).map((row) => ({ id: row.id, if_match: row.etag, name: displayName(row) })));
  }
  function endSelection() {
    bulk.reset();
    merge.reset();
    setSelection([]);
    setSelecting(false);
  }
  // Merge and Copy open from the bar's menu; their dialogs hand focus back to it.
  const moreForSelection = useRef<HTMLButtonElement>(null);
  function refocusMore() {
    requestAnimationFrame(() => moreForSelection.current?.focus());
  }
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const contactShortcuts = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ scope }) => scope === 'Contacts'), [prefs?.shortcuts]);
  useShortcuts((action: ShortcutActionId) => {
    if (busy) return;
    switch (action) {
      case 'contacts.next': if (!mode && !searchShowing) listHandle.current?.step(1); break;
      case 'contacts.previous': if (!mode && !searchShowing) listHandle.current?.step(-1); break;
      case 'contacts.new': if (!readOnlySource && activeBook && mode !== 'new') newContact(); break;
      case 'contacts.edit': if (card && !readOnlyCard && !mode) { clearDraft(); save.reset(); setMode('edit'); } break;
    }
  }, mergeOpen || !!bulkAction || !!moving || !!leaving, contactShortcuts);

  const settingsLink = (
    <SidebarSettingsLink to="/settings/calendar-contacts" label="Contacts settings" testID="contacts-settings-link" />
  );
  const sidebar = (
    <AddressBookSidebar userID={userID} books={addressBooks} activeBook={activeBook} groupID={groupID} busy={busy}
      moreBooks={books.hasNextPage ? { pending: books.isFetchingNextPage, load: () => void books.fetchNextPage() } : undefined}
      select={(id, book) => { setListsOpen(false); selectGroup(id, book); }}
      addMembers={(id) => { setListsOpen(false); selectGroup(''); setAssignmentGroupID(id); }}
      created={(id) => { setListsOpen(false); selectGroup('', id); }}
      deleted={(id) => {
        if (id !== activeBook) return;
        setSelection([]);
        setGroupID('');
        select('', '');
      }} />
  );
  const startNewContact = (seed?: CreateActionSeed) => {
    const seededName = seed?.title?.trim();
    guard(() => {
      clearDraft();
      save.reset();
      onSelectContact('');
      if (seededName) {
        const { first, last } = splitName(seededName);
        setSeedInitial({ first_name: first, last_name: last });
        setFormRevision((revision) => revision + 1);
      }
      setMode('new');
    });
  };
  const newContact = () => startNewContact();
  const [newBookOpen, setNewBookOpen] = useState(false);
  const [newBookSeed, setNewBookSeed] = useState('');

  const contactsCreateRef = useRef({
    newContact: (_seed?: CreateActionSeed) => {},
    newAddressBook: (_seed?: CreateActionSeed) => {},
  });
  contactsCreateRef.current = {
    newContact: (seed?: CreateActionSeed) => {
      if (readOnlySource || !activeBook || busy) return;
      if (mode === 'new' && !seed?.title?.trim()) return;
      startNewContact(seed);
    },
    newAddressBook: (seed?: CreateActionSeed) => {
      if (!busy) {
        setNewBookSeed(seed?.title?.trim() ?? '');
        setNewBookOpen(true);
      }
    },
  };
  useEffect(() => registerCreateHandlers({
    'contacts.newContact': (seed) => contactsCreateRef.current.newContact(seed),
    'contacts.newAddressBook': (seed) => contactsCreateRef.current.newAddressBook(seed),
  }), []);

  useEffect(() => {
    useCreateRegistry.getState().setPillarAvailability('contacts', {
      'contacts.newContact': { disabled: readOnlySource || !activeBook || busy },
      'contacts.newAddressBook': { disabled: busy },
    });
  }, [readOnlySource, activeBook, busy]);
  useEffect(() => () => useCreateRegistry.getState().clearPillarAvailability('contacts'), []);

  const pendingCreate = useCreateRegistry((s) => s.pendingRequest);
  useEffect(() => {
    if (!pendingCreate || !books.isSuccess) return;
    if (pendingCreate.action === 'contacts.newContact') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      contactsCreateRef.current.newContact(pendingCreate.seed);
    } else if (pendingCreate.action === 'contacts.newAddressBook') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      contactsCreateRef.current.newAddressBook(pendingCreate.seed);
    }
  }, [pendingCreate, books.isSuccess]);

  const handleDraftChange = useCallback((fields: ContactDraftFields) => {
    const targetMode = mode ?? restoredDraft?.mode;
    if (!targetMode) return;
    const targetOriginal = targetMode === 'edit' ? (restoredDraft?.original ?? card) : undefined;
    const targetContactID = targetMode === 'edit' ? (restoredDraft?.contactID || contactID) : '';
    const targetEtag = targetMode === 'edit' ? (restoredDraft?.ifMatch || detail.data?.etag || '') : '';
    const targetBookID = restoredDraft?.bookID || activeBook;
    const current = useContactDraft.getState().session;
    if (
      current &&
      current.userID === userID &&
      current.mode === targetMode &&
      current.contactID === targetContactID
    ) {
      useContactDraft.getState().updateFields(userID, fields);
    } else {
      useContactDraft.getState().setSession(createContactDraftSession({
        userID,
        mode: targetMode,
        bookID: targetBookID,
        contactID: targetContactID,
        ifMatch: targetEtag,
        original: targetOriginal,
        fields,
      }));
    }
  }, [activeBook, card, contactID, detail.data?.etag, mode, restoredDraft, userID]);

  const editContactShortcut = shortcutBinding('contacts.edit', contactShortcuts);
  const moreMenu = (
    <Menu side="bottom" align="end" trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More contact actions" disabled={busy} />} />}>
      <MenuItem className="menu-item" disabled={busy} onClick={() => importer.current?.open()}>
        {importer.current?.running ? 'View vCard import…' : 'Import vCard…'}
      </MenuItem>
      {activeBook && <MenuLinkItem className="menu-item" download
        href={groupID ? `/api/v1/contact-groups/${groupID}/export` : `/api/v1/address-books/${activeBook}/export`}>
        {groupID ? 'Export this group' : 'Export address book'}
      </MenuLinkItem>}
    </Menu>
  );
  const listName = shownGroup?.name ?? sourceBook?.name;
  const selectionBarActive = inSelection && !assignmentGroupID && (!phone || !detailShown);
  const staleNotice = changed ? (
    <div className="contact-stale-notice">
      <p role="alert">
        This Contact changed. Reload it to see the latest version.
        {mode === 'edit' && ' Reloading discards your unsaved edits.'}
      </p>
      <button type="button" className="secondary-button" disabled={detail.isFetching} onClick={() => void reloadContact()}>Reload Contact</button>
    </div>
  ) : undefined;

  return (
    <PillarLayout
      pillar={pillar}
      barLayout="panes"
      sidebar={phone ? undefined : sidebar}
      sidebarFooter={phone ? undefined : settingsLink}
    >
      <div className="work-surface contacts-surface">
        {mergeOpen && <ContactMergeDialog choices={selection} userID={userID} synced={syncedSource}
          close={(selectionChanged) => {
            setMergeOpen(false);
            refocusMore();
            if (selectionChanged) {
              setSelection([]);
              void list.refetch();
            }
          }}
          confirm={(id) => merge.mutate(id)} />}
        <SplitPane
          className="contacts-panes"
          testID="contacts-split"
          orientation="vertical"
          storageKey="outpost.contacts.split"
          minPrimaryRem={14}
          minSecondaryRem={20}
          defaultSize="22rem"
          separatorLabel="Resize contact list"
          dataAttributes={{ 'data-detail': detailShown }}
          primary={
            <section className="contacts-list" aria-label="Contact list">
            {selectionBarActive && (
              <PillarSelectionBar
                overlay
                count={selection.length}
                countLabel={selection.length ? `${selection.length} selected` : 'Select contacts'}
                leading={<PillarBarLead hideOnPhone />}
                onClear={endSelection}
                testID="contacts-bulk-bar"
                className="contact-bulk-bar"
              >
                <div className="contact-bulk-toolbar" role="toolbar" aria-label="Selected contacts">
                  {writableSource && <AddToGroupMenu scope={groupScope} contactIDs={selectedIDs} disabled={busy}
                    complete={() => setSelection([])} />}
                  {writableSource && <IconButton icon={FolderInput} aria-label="Move to address book"
                    label={noDestination ? 'Create another Address Book to move or copy Contacts.' : 'Move to address book'}
                    disabled={busy || !selection.length} aria-disabled={noDestination || undefined}
                    onClick={() => {
                      if (noDestination) return;
                      bulk.reset();
                      setBulkAction('move');
                    }} />}
                  {writableSource && <IconButton icon={Trash2} label="Delete" tone="danger" disabled={busy || !selection.length}
                    onClick={() => { bulk.reset(); setBulkAction('delete'); }} />}
                  <Menu side="bottom" align="end" trigger={<MenuTrigger render={<IconButton ref={moreForSelection} icon={Ellipsis}
                    label="More for selected contacts" disabled={busy} />} />}>
                    <MenuItem className="menu-item" disabled={allSelected || list.isFetchingNextPage} onClick={() => void selectAll()}>Select all</MenuItem>
                    <MenuItem className="menu-item" disabled={!selection.length || exportSelected.isPending} onClick={() => exportSelected.mutate()}>
                      Export vCard
                    </MenuItem>
                    <MenuItem className="menu-item" disabled={!selection.length || noDestination}
                      onClick={() => { bulk.reset(); setBulkAction('copy'); }}>
                      {noDestination ? 'Copy to address book (create another first)' : 'Copy to address book'}
                    </MenuItem>
                    {writableSource && selection.length >= 2 && <MenuItem className="menu-item" disabled={!!mode}
                      onClick={() => { bulk.reset(); merge.reset(); setMergeOpen(true); }}>Merge</MenuItem>}
                  </Menu>
                </div>
              </PillarSelectionBar>
            )}
            <PillarBar className="contacts-list-bar" replaced={selectionBarActive}>
              <PillarBarLead hideOnPhone />
              {phone && (
                <Tip side="bottom" label="Address books and groups">
                  <button type="button" className="contacts-lists-button" disabled={busy}
                    aria-haspopup="dialog" onClick={() => setListsOpen(true)}>
                    <Library size={16} strokeWidth={1.5} aria-hidden="true" /><span>Lists</span>
                  </button>
                </Tip>
              )}
              {listName && <span className="contacts-bar-title">{listName}</span>}
              <div className="pillar-bar-actions">
                {moreMenu}
              </div>
            </PillarBar>
            <div className="contacts-list-body">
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
              <ContactImport handle={importer} userID={userID} books={addressBooks.filter(({ writable }) => writable)} activeBook={activeBook}
                loadBooks={books.hasNextPage ? () => void books.fetchNextPage() : undefined}
                imported={(id) => selectGroup('', id)} />
              <ContactSearch userID={userID} activeBook={activeBook} draft={query} books={addressBooks} setDraft={onQueryChange}
                allBooks={allBooks} onAllBooksTaken={onAllBooksTaken}
                moreBooks={books.hasNextPage && !books.isFetchingNextPage ? () => void books.fetchNextPage() : undefined}
                selected={contactID} disabled={busy} onSelect={selectSearchHit} onShowing={setSearchShowing} />
              {!searchShowing && activeBook && <>
                {readOnlySource && <p>This Address Book is read only. {syncedSource
                  ? 'Its provider does not allow changes, or they are turned off in Settings.'
                  : ''} To change a Contact, select it and copy it to another Address Book.</p>}
                <div className="contacts-list-meta">
                  <span role="status">{shownCount !== undefined && contactCount(shownCount)}</span>
                  {!inSelection && !assignmentGroupID && (
                    <Tip side="bottom" label="Select contacts">
                      <button type="button" className="contacts-select-toggle" disabled={busy || rows.length === 0}
                        onClick={() => setSelecting(true)}>
                        <ListChecks size={16} strokeWidth={1.5} aria-hidden="true" /><span>Select</span>
                      </button>
                    </Tip>
                  )}
                  {!inSelection && !assignmentGroupID && (
                    <select aria-label="Sort contacts" value={sort} disabled={busy}
                      onChange={(e) => setSort(e.target.value === 'last' ? 'last' : 'first')}>
                      <option value="first">By first name</option><option value="last">By last name</option>
                    </select>
                  )}
                </div>
                {assignmentGroupID && (
                  <div className="contact-bulk-assignment">
                    <p role="status">{selection.length ? `${selection.length} selected` : 'Select Contacts to add to the Group.'}</p>
                    {writableSource && <GroupAssignment key={assignmentGroupID} scope={groupScope} contactIDs={selectedIDs} bulk disabled={busy}
                      initialGroupID={assignmentGroupID} complete={(assigned) => {
                        setSelection((current) => current.filter(({ id }) => !assigned.includes(id)));
                        setAssignmentGroupID('');
                      }} />}
                    <button type="button" className="secondary-button" disabled={busy} onClick={() => {
                      setSelection([]);
                      setAssignmentGroupID('');
                    }}>Cancel</button>
                  </div>
                )}
                {list.isSuccess && rows.length === 0 && (groupID
                  ? <p>No Contacts in this Group</p>
                  : <EmptyContacts title="No contacts in this Address Book" create={readOnlySource ? undefined : newContact}
                    importing={() => importer.current?.open()} disabled={busy} />)}
                <ContactList key={activeBook + sort + groupID} rows={rows} sort={sort} selected={contactID} disabled={busy || list.isRefetching}
                  selection={selectedIDs} selecting={selecting} handle={listHandle} pageScroll={phone} onToggle={(row) => {
                    bulk.reset();
                    merge.reset();
                    setSelection((current) => current.some(({ id }) => id === row.id)
                      ? current.filter(({ id }) => id !== row.id)
                      : current.length < groupSelectionLimit
                        ? [...current, { id: row.id, if_match: row.etag, name: displayName(row) }]
                        : current);
                  }} onSelect={select} />
                {list.hasNextPage && <button type="button" className="secondary-button" disabled={list.isFetchingNextPage}
                  onClick={() => void list.fetchNextPage()}>Load more Contacts</button>}
              </>}
              {!searchShowing && books.isSuccess && !activeBook && !contactID && <p>Create an Address Book to add Contacts.</p>}
            </div>
            </section>
          }
          secondary={
            <section className="contacts-detail" aria-label="Contact details">
            {mode === 'new' || (mode === 'edit' && (card ?? (restoredDraft?.mode === 'edit' ? restoredDraft.original : undefined))) ? (
              <ContactForm key={mode + (contactID || restoredDraft?.contactID || '') + ':' + formRevision}
                card={mode === 'new' ? undefined : (card ?? restoredDraft?.original)}
                etag={restoredDraft?.mode === 'edit' ? restoredDraft.ifMatch : (detail.data?.etag ?? '')}
                pending={busy} changed={changed}
                photos={photosWritable} onDirty={trackDirty}
                restoredDraft={restoredDraft?.mode === mode ? restoredDraft : undefined}
                initial={mode === 'new' ? seedInitial : undefined}
                onDraftChange={handleDraftChange}
                detailRef={detailPane} staleNotice={staleNotice}
                cancel={() => guard(() => { clearDraft(); save.reset(); setMode(undefined); })}
                save={(body, key, ifMatch) => save.mutate({ body, key, ifMatch })} />
            ) : card ? (
              <ContactCard userID={userID} card={card} readOnly={readOnlyCard} busy={busy}
                back={phone ? back : undefined} editShortcut={editContactShortcut}
                detailRef={detailPane} staleNotice={staleNotice}
                edit={() => guard(() => { clearDraft(); save.reset(); setMode('edit'); })}
                remove={() => deleteContacts([{ id: card.id, if_match: detail.data!.etag, name: displayName(card) }], card.address_book_id)}
                move={readOnlyCard || (!destinations.length && !books.hasNextPage) ? undefined : () => {
                  bulk.reset();
                  setMoving({ id: card.id, if_match: detail.data!.etag, name: displayName(card) });
                }} />
            ) : (
              <>
                <PillarBar className="contacts-detail-bar" aria-hidden="true" />
                <div className="contacts-detail-body" ref={detailPane}>
                  {staleNotice}
                  {!contactID && !mode && activeBook && <EmptyContacts title="Select a contact"
                    create={readOnlySource ? undefined : newContact}
                    importing={() => importer.current?.open()} disabled={busy} />}
                </div>
              </>
            )}
            </section>
          }
        />
        {leaving && <ConfirmDialog title="Discard your changes?" message="The changes to this contact are not saved."
          confirmLabel="Discard changes" cancelLabel="Keep editing" destructive testID="discard-contact"
          onConfirm={() => { clearDraft(); setLeaving(undefined); leaving(); }} close={() => {
            setLeaving(undefined);
            if (!mode) {
              const saved = useContactDraft.getState().session;
              if (hasContactDraftForUser(saved, userID)) {
                setRestoredDraft(saved!);
                if (saved!.bookID) setBookID(saved!.bookID);
                if (saved!.mode === 'edit' && saved!.contactID) onSelectContact(saved!.contactID);
                else if (saved!.mode === 'new') onSelectContact('');
                setMode(saved!.mode);
                formDirty.current = saved!.dirty;
              }
            }
          }} />}
        {navBlocker.status === 'blocked' && <ConfirmDialog title="Discard your changes?" message="The changes to this contact are not saved."
          confirmLabel="Discard changes" cancelLabel="Keep editing" destructive testID="discard-contact"
          onConfirm={() => { clearDraft(); navBlocker.proceed(); }} close={() => navBlocker.reset()} />}
        {moving && <BulkContactDialog action="move" count={1} synced={syncedSource} destinations={destinations}
          moreBooks={books.hasNextPage ? {
            pending: books.isFetchingNextPage, load: () => void books.fetchNextPage(),
          } : undefined}
          close={() => setMoving(undefined)} confirm={(destination) => bulk.mutate({ action: 'move', destination, contacts: [moving] })} />}
        {bulkAction && <BulkContactDialog action={bulkAction} count={selection.length} synced={syncedSource} destinations={destinations}
          moreBooks={books.hasNextPage ? {
            pending: books.isFetchingNextPage, load: () => void books.fetchNextPage(),
          } : undefined}
          bookName={sourceBook?.name}
          close={() => {
            // Copy opens from a menu item that is gone by now.
            if (bulkAction === 'copy') refocusMore();
            setBulkAction(undefined);
          }} confirm={(destination) => {
            if (bulkAction === 'delete') deleteContacts(selection);
            else bulk.mutate({ action: bulkAction, destination });
          }} />}
        {newBookOpen && (
          <BookNameDialog
            userID={userID}
            initialName={newBookSeed}
            close={() => {
              setNewBookOpen(false);
              setNewBookSeed('');
            }}
            saved={(book) => {
              setNewBookOpen(false);
              setNewBookSeed('');
              setListsOpen(false);
              selectGroup('', book.id);
            }}
          />
        )}
        {phone && listsOpen && <Sheet title="Lists" testID="contacts-lists" close={() => setListsOpen(false)}>
          {sidebar}
          <div className="sidebar-settings-footer">{settingsLink}</div>
        </Sheet>}
      </div>
    </PillarLayout>
  );
}

// EmptyContacts fills an empty pane with the two ways to get contacts in.
function EmptyContacts({ title, create, importing, disabled }: {
  title: string; create?: () => void; importing: () => void; disabled: boolean;
}) {
  return (
    <div className="contacts-empty">
      <UserRound size={32} strokeWidth={1.5} aria-hidden="true" />
      <p>{title}</p>
      <div>
        {create && <button type="button" className="primary-button" disabled={disabled} onClick={create}>
          <UserPlus size={16} strokeWidth={1.5} aria-hidden="true" />New contact
        </button>}
        <button type="button" className="secondary-button" disabled={disabled} onClick={importing}>
          <Upload size={16} strokeWidth={1.5} aria-hidden="true" />Import vCard…
        </button>
      </div>
    </div>
  );
}
