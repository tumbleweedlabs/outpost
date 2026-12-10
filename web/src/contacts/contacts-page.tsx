import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SelectionController } from '../components/selection';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { SplitPane } from '../components/ui/split-pane';
import { registerCreateHandlers, useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import { PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import { splitName } from './add-contact-sheet';
import { AddressBookSidebar } from './address-book-sidebar';
import type { ContactDraftSession } from './contact-draft-store';
import { usePhone } from './contact-form';
import type { ContactListHandle, ContactSort } from './contact-list';
import { useExportSelectedContacts, type ContactImportHandle } from './contact-transfer';
import { ContactsDetailPane } from './contacts-detail-pane';
import { ContactsDialogs } from './contacts-dialogs';
import { ContactsListPane } from './contacts-list-pane';
import type {
  BulkDialogState,
  ContactMeta,
  ContactOutput,
  ContactSummary,
  SelectedContact,
} from './contacts-types';
import { readInitialContactDraft, useContactDraftGuard } from './use-contact-draft-guard';
import { useContactsData } from './use-contacts-data';
import { useContactsDrag } from './use-contacts-drag';
import { useContactsMutations } from './use-contacts-mutations';
import { useContactsSelection } from './use-contacts-selection';
import { useContactsShortcuts } from './use-contacts-shortcuts';
import './contacts.css';

const pillar = pillars.find(({ path }) => path === '/contacts')!;

export function ContactsPage({ userID, contactID, onSelectContact, query, onQueryChange, allBooks, onAllBooksTaken }: {
  userID: string; contactID: string; onSelectContact: (contact: string) => void;
  query: string; onQueryChange: (query: string) => void;
  /** A link asks the search to cover every Address Book. */
  allBooks?: boolean; onAllBooksTaken?: () => void;
}) {
  const [initialDraft] = useState<ContactDraftSession | undefined>(() => readInitialContactDraft(userID, contactID));
  const [bookID, setBookID] = useState(() => initialDraft?.bookID ?? '');
  const [groupID, setGroupID] = useState('');
  const [bulkDialog, setBulkDialog] = useState<BulkDialogState>();
  const [groupDialogContacts, setGroupDialogContacts] = useState<SelectedContact[]>();
  const [mergeContacts, setMergeContacts] = useState<SelectedContact[]>();
  const [assignmentGroupID, setAssignmentGroupID] = useState('');
  const [sort, setSort] = useState<ContactSort>('first');
  const [searchShowing, setSearchShowing] = useState(false);
  const [newBookOpen, setNewBookOpen] = useState(false);
  const [newBookSeed, setNewBookSeed] = useState('');
  // A phone shows the list or the card full screen, and the Address Books in a sheet.
  const phone = usePhone();
  const [listsOpen, setListsOpen] = useState(false);

  const importerRef = useRef<ContactImportHandle>(null);
  const detailPaneRef = useRef<HTMLDivElement>(null);
  const listHandleRef = useRef<ContactListHandle>(null);
  const moreForSelectionRef = useRef<HTMLButtonElement>(null);
  const selectionRef = useRef<SelectionController<ContactSummary, ContactMeta> | null>(null);
  const selectedContactsRef = useRef<SelectedContact[]>([]);
  const selectRef = useRef<(id: string, book?: string) => void>(() => {});
  const recordLocalSaveRef = useRef<(savedCard: ContactOutput, etag: string) => void>(() => {});

  const data = useContactsData({ userID, contactID, bookID, groupID, sort, onSelectContact });
  const {
    books,
    addressBooks,
    detail,
    card,
    activeBook,
    readOnlySource,
    readOnlyCard,
    retryMoreBooks,
    list,
    rows,
    rowsByID,
  } = data;

  const draft = useContactDraftGuard({
    userID,
    contactID,
    activeBook,
    card,
    etag: detail.data?.etag ?? '',
    initialDraft,
    onSelectContact,
    setBookID,
  });

  const mutations = useContactsMutations({
    userID,
    activeBook,
    groupID,
    contactID,
    mode: draft.mode,
    restoredDraft: draft.restoredDraft,
    detailRefetch: detail.refetch,
    detailPaneRef,
    selectionRef,
    selectedContactsRef,
    selectRef,
    recordLocalSaveRef,
    guard: draft.guard,
    clearDraft: draft.clearDraft,
    setAssignmentGroupID,
  });
  const { save, bulk, merge, groupDrop, busy } = mutations;

  function select(id: string, book = activeBook) {
    if (draft.formDirtyRef.current) {
      draft.guard(() => select(id, book));
      return;
    }
    save.reset();
    setBookID(book);
    onSelectContact(id);
    draft.setRestoredDraft(undefined);
    draft.setSeedInitial(undefined);
    draft.setMode(undefined);
  }
  selectRef.current = select;

  function selectGroup(id: string, book = activeBook) {
    if (draft.formDirtyRef.current) {
      draft.guard(() => selectGroup(id, book));
      return;
    }
    bulk.reset();
    merge.reset();
    setGroupID(id);
    selectionRef.current?.clear();
    setAssignmentGroupID('');
    select('', book);
  }

  function selectSearchHit(id: string, book: string) {
    if (draft.formDirtyRef.current) {
      draft.guard(() => selectSearchHit(id, book));
      return;
    }
    if (book !== activeBook) {
      bulk.reset();
      setGroupID('');
      selectionRef.current?.clear();
      setAssignmentGroupID('');
    }
    select(id, book);
  }

  const selectionResetKey = `${userID}|${activeBook}|${groupID}|${sort}|${searchShowing || Boolean(query.trim()) ? 'search' : 'list'}`;
  const resetBulkAndMerge = () => { bulk.reset(); merge.reset(); };

  const selectionState = useContactsSelection({
    rows,
    heldDeletes: data.heldDeletes,
    selectionResetKey,
    activeBook,
    contactID,
    searchShowing,
    assignmentGroupID,
    busy,
    list,
    selectionRef,
    selectedContactsRef,
    onResetMutations: resetBulkAndMerge,
    onSelectContactRow: select,
  });
  recordLocalSaveRef.current = selectionState.recordLocalSave;
  const { selection, resolveSingleContact, selectedContacts, selectedIDs, selectAll, endSelection } = selectionState;

  const detailShown = !!(contactID || draft.mode);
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
    if (!detailShown && returnTo.current) listHandleRef.current?.focus(returnTo.current);
    returnTo.current = '';
  }, [phone, detailShown]);

  function back() {
    returnTo.current = contactID;
    select('');
  }

  async function reloadContact() {
    const latest = detail.isSuccess ? detail : await detail.refetch();
    if (!latest.isSuccess) return;
    draft.clearDraft();
    draft.bumpFormRevision();
    save.reset();
  }

  const exportSelected = useExportSelectedContacts(selectedIDs);
  // Merge and Copy open from the bar's menu; their dialogs hand focus back to it.
  const refocusMore = () => { requestAnimationFrame(() => moreForSelectionRef.current?.focus()); };

  const startNewContact = (seed?: CreateActionSeed) => {
    const seededName = seed?.title?.trim();
    draft.guard(() => {
      draft.clearDraft();
      save.reset();
      onSelectContact('');
      if (seededName) {
        const { first, last } = splitName(seededName);
        draft.setSeedInitial({ first_name: first, last_name: last });
        draft.bumpFormRevision();
      }
      draft.setMode('new');
    });
  };
  const newContact = () => startNewContact();

  const contactsCreateRef = useRef({
    newContact: (_seed?: CreateActionSeed) => {},
    newAddressBook: (_seed?: CreateActionSeed) => {},
  });
  contactsCreateRef.current = {
    newContact: (seed?: CreateActionSeed) => {
      if (readOnlySource || !activeBook || busy) return;
      if (draft.mode === 'new' && !seed?.title?.trim()) return;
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

  const drag = useContactsDrag({
    phone,
    busy,
    activeBook,
    groupID,
    contactID,
    assignmentGroupID,
    selectionResetKey,
    addressBooks,
    rowsByID,
    selection,
    selectionRef,
    selectedContacts,
    resolveSingleContact,
    formDirtyRef: draft.formDirtyRef,
    guard: draft.guard,
    onResetBulk: bulk.reset,
    onBulkTransfer: (params) => bulk.mutate(params),
    onAddContactsToGroup: (params, options) => groupDrop.mutate(params, options),
  });

  const dialogPaused = Boolean(
    mergeContacts || bulkDialog || groupDialogContacts || draft.leaving || newBookOpen || drag.dropTransfer,
  );
  const { editContactShortcut } = useContactsShortcuts({
    userID,
    activeBook,
    contactID,
    mode: draft.mode,
    searchShowing,
    busy,
    dialogPaused,
    readOnlySource,
    readOnlyCard,
    hasCard: Boolean(card),
    assignmentGroupID,
    rows,
    selection,
    listHandleRef,
    onNewContact: newContact,
    onEditCard: () => { draft.clearDraft(); save.reset(); draft.setMode('edit'); },
    onSelectAll: selectAll,
    onEndSelection: endSelection,
    onResetMutations: resetBulkAndMerge,
  });

  const settingsLink = (
    <SidebarSettingsLink to="/settings/calendar-contacts" label="Contacts settings" testID="contacts-settings-link" />
  );
  const sidebar = (
    <AddressBookSidebar userID={userID} books={addressBooks} activeBook={activeBook} groupID={groupID} busy={busy}
      suppressContextTouch={phone}
      drop={phone ? undefined : drag.dropController}
      retryMoreBooks={retryMoreBooks}
      select={(id, book) => { setListsOpen(false); selectGroup(id, book); }}
      addMembers={(id) => { setListsOpen(false); selectGroup(''); setAssignmentGroupID(id); }}
      created={(id) => { setListsOpen(false); selectGroup('', id); }}
      deleted={(id) => {
        if (id !== activeBook) return;
        selection.clear();
        setGroupID('');
        select('', '');
      }} />
  );

  const selectionBarActive = selection.bulkActive && !assignmentGroupID && (!phone || !detailShown);
  const openBulkDialog = (dialog: BulkDialogState) => { bulk.reset(); setBulkDialog(dialog); };
  const openMergeDialog = (contacts: SelectedContact[]) => { resetBulkAndMerge(); setMergeContacts(contacts); };

  return (
    <PillarLayout
      pillar={pillar}
      barLayout="panes"
      sidebar={phone ? undefined : sidebar}
      sidebarFooter={phone ? undefined : settingsLink}
    >
      <div className="work-surface contacts-surface">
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
            <ContactsListPane
              userID={userID}
              contactID={contactID}
              groupID={groupID}
              query={query}
              allBooks={allBooks}
              searchShowing={searchShowing}
              sort={sort}
              mode={draft.mode}
              phone={phone}
              selectionBarActive={selectionBarActive}
              assignmentGroupID={assignmentGroupID}
              data={data}
              mutations={mutations}
              selectionState={selectionState}
              drag={drag}
              exportPending={exportSelected.isPending}
              importerRef={importerRef}
              listHandleRef={listHandleRef}
              moreForSelectionRef={moreForSelectionRef}
              onQueryChange={onQueryChange}
              onAllBooksTaken={onAllBooksTaken}
              onSearchShowingChange={setSearchShowing}
              onSortChange={setSort}
              onOpenLists={() => setListsOpen(true)}
              onImported={(id) => selectGroup('', id)}
              onSelectSearchHit={selectSearchHit}
              onExportSelected={(ids) => exportSelected.mutate(ids)}
              onOpenBulkDialog={openBulkDialog}
              onOpenMergeDialog={openMergeDialog}
              onOpenGroupDialog={setGroupDialogContacts}
              onClearAssignmentGroup={() => setAssignmentGroupID('')}
              onNewContact={newContact}
              onEditRow={(id) => draft.guard(() => {
                draft.clearDraft();
                save.reset();
                setBookID(activeBook);
                onSelectContact(id);
                draft.setMode('edit');
              })}
            />
          }
          secondary={
            <ContactsDetailPane
              userID={userID}
              contactID={contactID}
              phone={phone}
              data={data}
              draft={draft}
              mutations={mutations}
              editContactShortcut={editContactShortcut}
              detailPaneRef={detailPaneRef}
              onReloadContact={() => void reloadContact()}
              onBack={back}
              onMoveCard={(contact) => openBulkDialog({ action: 'move', contacts: [contact] })}
              onNewContact={newContact}
              onImport={() => importerRef.current?.open()}
            />
          }
        />
        <ContactsDialogs
          userID={userID}
          phone={phone}
          data={data}
          draft={draft}
          mutations={mutations}
          drag={drag}
          mergeContacts={mergeContacts}
          bulkDialog={bulkDialog}
          groupDialogContacts={groupDialogContacts}
          newBookOpen={newBookOpen}
          newBookSeed={newBookSeed}
          listsOpen={listsOpen}
          sidebar={sidebar}
          settingsLink={settingsLink}
          onCloseMerge={(selectionChanged) => {
            setMergeContacts(undefined);
            refocusMore();
            if (selectionChanged) {
              selection.clear();
              void list.refetch();
            }
          }}
          onCloseBulkDialog={(fromMoreMenu) => {
            if (fromMoreMenu) refocusMore();
            setBulkDialog(undefined);
          }}
          onCloseGroupDialog={() => setGroupDialogContacts(undefined)}
          onCompleteGroupDialog={(assigned) => {
            for (const id of assigned) selection.deselect(id);
            setGroupDialogContacts(undefined);
          }}
          onCloseNewBook={() => { setNewBookOpen(false); setNewBookSeed(''); }}
          onSavedNewBook={(id) => {
            setNewBookOpen(false);
            setNewBookSeed('');
            setListsOpen(false);
            selectGroup('', id);
          }}
          onCloseLists={() => setListsOpen(false)}
        />
      </div>
    </PillarLayout>
  );
}
