import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ellipsis, FolderInput, Library, Trash2, Upload, UserPlus, UserRound, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { useBlocker } from '@tanstack/react-router';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { SelectionCount, useSelectionController, type SelectionController } from '../components/selection';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { ContextMenu, ContextMenuActionList, defineContextMenuActions } from '../components/ui/context-menu';
import { Dialog } from '../components/ui/dialog';
import { Sheet } from '../components/ui/sheet';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuLinkItem, MenuTrigger } from '../components/ui/menu';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { SplitPane } from '../components/ui/split-pane';
import { preferencesQuery } from '../api/queries';
import { formatRecipient } from '../mail/compose/recipient-suggestions';
import { openCompose } from '../mail/compose/store';
import { registerCreateHandlers, useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import { PillarBar, PillarBarLead, PillarLayout } from '../shell/pillar-frame';
import { recordRecentItem } from '../shell/recent-items';
import { useFixedKeys, type FixedKeyResult } from '../shortcuts/fixed-keys';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { configuredShortcuts, shortcutBinding, type ShortcutActionId } from '../shortcuts/registry';
import { pillars } from '../shell/pillars';
import { deleteContactWithFollowingTasksLabel } from '../tasks/follow';
import { splitName } from './add-contact-sheet';
import { AddressBookSidebar, BookNameDialog, contactCount } from './address-book-sidebar';
import { AddToGroupMenu, GroupAssignment, groupSelectionLimit, refreshContactGroups, useAddContactsToGroup, useBookGroups } from './contact-groups';
import { ContactCard } from './contact-card';
import {
  bookDropKey,
  evaluateBookDrop,
  evaluateGroupDrop,
  groupDropKey,
  isContactDrag,
  readContactDragPayload,
  resolveDraggedContacts,
  writeContactDragPayload,
  type ContactDragPayload,
  type ContactDropController,
  type DraggedContact,
  type DropTargetState,
} from './contact-drag';
import {
  createContactDraftSession,
  hasContactDraftForUser,
  useContactDraft,
  type ContactDraftFields,
  type ContactDraftInitial,
  type ContactDraftSession,
} from './contact-draft-store';
import { ContactForm, usePhone } from './contact-form';
import { BulkContactDialog, DropTransferDialog, selectionLabel, type AddressBook, type BulkAction } from './contact-bulk-dialog';
import { ContactImport, useExportSelectedContacts, type ContactImportHandle } from './contact-transfer';
import { ContactList, displayName, type ContactListHandle, type ContactSort } from './contact-list';
import { ContactSearch } from './search';
import { ContactMergeDialog } from './contact-merge-dialog';
import { holdDelete, useHeldCount, useHeldDeletes } from './held-deletes';
import { showToast } from '../components/ui/toast';
import './contacts.css';

type Summary = components['schemas']['ContactSummary'];
type Edit = components['schemas']['Edit'];
type SelectedContact = components['schemas']['BulkContactSelection'] & { name: string };
type ContactMeta = { if_match: string; name: string };

interface PendingDropTransfer {
  sourceBookID: string;
  destination: AddressBook;
  contacts: DraggedContact[];
  loading: boolean;
  error?: string;
}

interface ContactContextTarget {
  row: Summary;
  writable: boolean;
  busy: boolean;
  noDestination: boolean;
  exportPending: boolean;
  inEditMode: boolean;
  onEdit: () => void;
  onEmail: () => void;
  onAddToGroup: () => void;
  onMove: () => void;
  onCopy: () => void;
  onExport: () => void;
  onMerge: () => void;
  onDelete: () => void;
}

const contactContextActions = defineContextMenuActions<ContactContextTarget>([
  {
    id: 'edit',
    label: 'Edit',
    scope: 'single',
    visible: ({ target }) => target.writable,
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onEdit(),
  },
  {
    id: 'email',
    label: 'Email',
    scope: 'single',
    visible: ({ target }) => Boolean(target.row.email?.includes('@')),
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onEmail(),
  },
  {
    id: 'add-to-group',
    label: 'Add to group…',
    scope: 'batch',
    separatorBefore: true,
    visible: ({ target }) => target.writable,
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onAddToGroup(),
  },
  {
    id: 'move',
    label: 'Move to address book…',
    scope: 'batch',
    visible: ({ target }) => target.writable,
    disabled: ({ target }) => target.busy || target.noDestination,
    onSelect: ({ target }) => target.onMove(),
  },
  {
    id: 'copy',
    label: 'Copy to address book…',
    scope: 'batch',
    disabled: ({ target }) => target.busy || target.noDestination,
    onSelect: ({ target }) => target.onCopy(),
  },
  {
    id: 'export',
    label: 'Export vCard',
    scope: 'batch',
    disabled: ({ target }) => target.busy || target.exportPending,
    onSelect: ({ target }) => target.onExport(),
  },
  {
    id: 'merge',
    label: 'Merge…',
    scope: 'batch',
    visible: ({ target, count }) => target.writable && count >= 2,
    disabled: ({ target }) => target.busy || target.inEditMode,
    onSelect: ({ target }) => target.onMerge(),
  },
  {
    id: 'delete',
    label: 'Delete',
    scope: 'batch',
    tone: 'danger',
    separatorBefore: true,
    visible: ({ target }) => target.writable,
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onDelete(),
  },
]);

const CONTACTS_KEY_BLOCK_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="separator"]',
  'dialog[open]',
  '[popover]:popover-open',
  '.compose-sheet',
  '.mail-composer-mount',
  '.contacts-detail',
].join(', ');

function isContactsListKeyContext(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return true;
  return !target.closest(CONTACTS_KEY_BLOCK_SELECTOR);
}

function hasOpenOverlay(): boolean {
  if (document.querySelector('[popover]:popover-open, dialog[open], .dialog[data-open]')) return true;
  for (const el of document.querySelectorAll<HTMLElement>('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]')) {
    if (el.checkVisibility()) return true;
  }
  return false;
}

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
  const [bulkDialog, setBulkDialog] = useState<{ action: BulkAction; contacts: SelectedContact[]; fromMoreMenu?: boolean }>();
  const [dropTransfer, setDropTransfer] = useState<PendingDropTransfer>();
  const [groupDialogContacts, setGroupDialogContacts] = useState<SelectedContact[]>();
  const [mergeContacts, setMergeContacts] = useState<SelectedContact[]>();
  const [assignmentGroupID, setAssignmentGroupID] = useState('');
  const [draggingIDs, setDraggingIDs] = useState<ReadonlySet<string>>(() => new Set());
  const [dropHighlight, setDropHighlight] = useState<{ key: string; state: DropTargetState }>();
  const dragPayloadRef = useRef<ContactDragPayload | null>(null);
  const dropFetchAbortRef = useRef<AbortController | null>(null);
  const [sort, setSort] = useState<ContactSort>('first');
  const [formRevision, setFormRevision] = useState(0);
  const [mode, setMode] = useState<'new' | 'edit' | undefined>(() => initialDraft?.mode);
  const [restoredDraft, setRestoredDraft] = useState<ContactDraftSession | undefined>(() => initialDraft);
  const [seedInitial, setSeedInitial] = useState<ContactDraftInitial | undefined>(undefined);
  // Track local edits made in Outpost so saving a selected contact refreshes its
  // captured ETag without refreshing ETags for contacts modified elsewhere.
  const [localMetaOverrides, setLocalMetaOverrides] = useState<
    Map<string, { capturedEtag: string; if_match: string; name: string }>
  >(() => new Map());
  // A phone shows the list or the card full screen, and the Address Books in a sheet.
  const phone = usePhone();
  const [listsOpen, setListsOpen] = useState(false);
  const importer = useRef<ContactImportHandle>(null);
  const selectionRef = useRef<SelectionController<Summary, ContactMeta> | null>(null);
  const selectedContactsRef = useRef<SelectedContact[]>([]);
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
    selectionRef.current?.clear();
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
      selectionRef.current?.clear();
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
      const captured = selectionRef.current?.selectedMeta.get(result.card.id);
      if (captured) {
        setLocalMetaOverrides((prev) => {
          const next = new Map(prev);
          next.set(result.card.id, {
            capturedEtag: captured.if_match,
            if_match: result.etag,
            name: displayName(result.card),
          });
          return next;
        });
      }
      select(result.card.id);
      void refreshCounts();
      void cache.invalidateQueries({ queryKey: [...root, 'list', result.card.address_book_id] });
      void cache.invalidateQueries({ queryKey: [...root, 'search'] });
    },
  });
  const heldDeletes = useHeldDeletes();
  const [searchShowing, setSearchShowing] = useState(false);
  const [followingDeleteChoice, setFollowingDeleteChoice] = useState<{
    contact: SelectedContact;
    bookID: string;
    followingTaskCount: number;
  }>();
  // A link or the browser's back button can point at a Contact being deleted.
  useEffect(() => {
    if (contactID && heldDeletes.has(contactID)) onSelectContact('');
  }, [contactID, heldDeletes, onSelectContact]);
  // A delete happens at once on screen and is sent when its Undo toast
  // closes. The card is closed first, so nothing asks for a Contact that is gone.
  function finishDeleteContacts(
    contacts: SelectedContact[],
    bookID: string,
    followingTasksAction?: 'keep' | 'delete',
  ) {
    const ids = contacts.map(({ id }) => id);
    // Unsaved edits to the open Contact ask first; "Keep editing" deletes nothing.
    if (ids.includes(contactID)) guard(() => {
      select('');
      holdContacts(contacts, bookID, followingTasksAction);
    });
    else holdContacts(contacts, bookID, followingTasksAction);
  }
  function deleteContacts(
    contacts: SelectedContact[],
    bookID = activeBook,
    knownFollowingTaskCount?: number,
  ) {
    if (contacts.length === 1) {
      const only = contacts[0]!;
      const cached = cache.getQueryData<{ card: components['schemas']['ContactOutputBody']; etag: string }>([
        ...root,
        'card',
        only.id,
      ]);
      const count = knownFollowingTaskCount ?? cached?.card.following_task_count;
      if (count !== undefined) {
        if (count > 0) {
          setFollowingDeleteChoice({ contact: only, bookID, followingTaskCount: count });
          return;
        }
        finishDeleteContacts(contacts, bookID);
        return;
      }
      void apiClient
        .GET('/api/v1/contacts/{id}', { params: { path: { id: only.id } } })
        .then((res) => {
          const fetchedCount = res.data?.following_task_count ?? 0;
          if (fetchedCount > 0) {
            setFollowingDeleteChoice({ contact: only, bookID, followingTaskCount: fetchedCount });
          } else {
            finishDeleteContacts(contacts, bookID);
          }
        })
        .catch(() => {
          finishDeleteContacts(contacts, bookID);
        });
      return;
    }
    finishDeleteContacts(contacts, bookID);
  }
  function holdContacts(
    contacts: SelectedContact[],
    bookID: string,
    followingTasksAction?: 'keep' | 'delete',
  ) {
    const ids = contacts.map(({ id }) => id);
    for (const id of ids) selectionRef.current?.deselect(id);
    const only = contacts.length === 1 ? contacts[0] : undefined;
    const scope = { userID, bookID };
    holdDelete({
      ids,
      // A delete from a Group's list also shrinks that Group.
      lists: ['book:' + bookID, ...(groupID && bookID === activeBook ? ['group:' + groupID] : [])],
      message: only ? `Deleted ${only.name}` : `Deleted ${selectionLabel(contacts.length)}`,
      send: async () => only
        ? checkResponse(await apiClient.DELETE('/api/v1/contacts/{id}', {
          params: {
            path: { id: only.id },
            ...(followingTasksAction ? { query: { following_tasks_action: followingTasksAction } } : {}),
          },
          headers: { 'If-Match': only.if_match },
          keepalive: true,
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
        void cache.invalidateQueries({ queryKey: ['tasks', userID] });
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
    // contacts names the Contacts when the card, context menu or drag-drop acts on a
    // specific target; otherwise the action applies to the current selection.
    mutationFn: async ({
      action,
      destination,
      contacts = selectedContactsRef.current,
      sourceBookID = activeBook,
    }: {
      action: BulkAction;
      destination?: AddressBook;
      contacts?: SelectedContact[];
      sourceBookID?: string;
    }) =>
      requireData(await apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
        params: { path: { id: sourceBookID } },
        body: { action, destination_book_id: destination?.id, contacts: contacts.map(({ id, if_match }) => ({ id, if_match })) },
      })),
    onSuccess: async (_, { action, destination, contacts = selectedContactsRef.current, sourceBookID = activeBook }) => {
      const ids = contacts.map(({ id }) => id);
      if (action !== 'copy' && ids.includes(contactID)) select('');
      for (const id of action === 'copy' ? [] : ids) {
        cache.removeQueries({ queryKey: [...root, 'card', id] });
        cache.removeQueries({ queryKey: [...root, 'vcard', id] });
      }
      for (const id of ids) selectionRef.current?.deselect(id);
      setAssignmentGroupID('');
      await Promise.all([
        refreshCounts(),
        refreshContactGroups(cache, { userID, bookID: sourceBookID }),
        destination && refreshContactGroups(cache, { userID, bookID: destination.id }),
      ]);
    },
    onError: async (_, { destination, sourceBookID = activeBook }) => {
      await Promise.all([
        refreshContactGroups(cache, { userID, bookID: sourceBookID }),
        destination && refreshContactGroups(cache, { userID, bookID: destination.id }),
        cache.invalidateQueries({ queryKey: [...root, 'books'] }),
      ]);
    },
  });
  const groupDrop = useAddContactsToGroup(userID);
  const merge = useMutation({
    mutationFn: async ({ survivorID, contacts }: { survivorID: string; contacts: SelectedContact[] }) => {
      const result = await apiClient.POST('/api/v1/address-books/{id}/contacts/merge', {
        params: { path: { id: activeBook } },
        body: { survivor_id: survivorID, confirmed: true, contacts: contacts.map(({ id, if_match }) => ({ id, if_match })) },
      });
      return { card: requireData(result), etag: result.response.headers.get('ETag') ?? '' };
    },
    onSuccess: async (result, { contacts }) => {
      for (const { id } of contacts) {
        if (id !== result.card.id) cache.removeQueries({ queryKey: [...root, 'card', id] });
        cache.removeQueries({ queryKey: [...root, 'vcard', id] });
        cache.removeQueries({ queryKey: [...root, 'merge-preview', id] });
      }
      cache.setQueryData([...root, 'card', result.card.id], result);
      select(result.card.id);
      selectionRef.current?.clear();
      setAssignmentGroupID('');
      await Promise.all([refreshCounts(), refreshContactGroups(cache, groupScope)]);
    },
    onError: async (failure) => {
      if (isStale(failure) || (failure instanceof APIError && failure.status === 404)) {
        selectionRef.current?.clear();
      }
      await refreshContactGroups(cache, groupScope);
      if (contactID) await detail.refetch();
    },
  });
  const busy = save.isPending || bulk.isPending || merge.isPending || groupDrop.isPending;
  const rows = useMemo(
    () => (list.data?.pages.flatMap(({ items }) => items ?? []) ?? []).filter(({ id }) => !heldDeletes.has(id)),
    [list.data, heldDeletes],
  );
  const rowsByID = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);

  const selectionResetKey = `${userID}|${activeBook}|${groupID}|${sort}|${searchShowing || Boolean(query.trim()) ? 'search' : 'list'}`;
  const getContactKey = useCallback((row: Summary) => row.id, []);
  const getContactMeta = useCallback(
    (row: Summary): ContactMeta => ({ if_match: row.etag, name: displayName(row) }),
    [],
  );
  const selection = useSelectionController<Summary, ContactMeta>({
    items: rows,
    getKey: getContactKey,
    getMeta: getContactMeta,
    resetKey: selectionResetKey,
    enabled: !busy && !list.isRefetching && !searchShowing && Boolean(activeBook),
    focusSelector: '[data-selection-row]',
    longPress: true,
    onPlainSelect: (row) => {
      if (assignmentGroupID) return;
      bulk.reset();
      merge.reset();
      select(row.id);
    },
    onOpen: (row) => {
      if (assignmentGroupID) {
        selectionRef.current?.select(row.id, 'toggle');
        return;
      }
      select(row.id);
    },
  });
  selectionRef.current = selection;

  // Clear local save overrides whenever the list scope resets or selection empties.
  useEffect(() => {
    if (!selection.hasSelection) {
      setLocalMetaOverrides((prev) => (prev.size === 0 ? prev : new Map()));
    }
  }, [selection.hasSelection, selectionResetKey]);

  const resolveSingleContact = useCallback(
    (row: Summary): SelectedContact => {
      const captured = selection.selectedMeta.get(row.id);
      const baseEtag = captured?.if_match ?? row.etag;
      const baseName = captured?.name ?? displayName(row);
      const override = localMetaOverrides.get(row.id);
      if (override && override.capturedEtag === baseEtag) {
        return { id: row.id, if_match: override.if_match, name: override.name };
      }
      return { id: row.id, if_match: baseEtag, name: baseName };
    },
    [selection.selectedMeta, localMetaOverrides],
  );

  const selectedContacts = useMemo<SelectedContact[]>(
    () => selection.selectedItems.map(resolveSingleContact),
    [selection.selectedItems, resolveSingleContact],
  );
  selectedContactsRef.current = selectedContacts;
  const selectedIDs = useMemo(() => selectedContacts.map(({ id }) => id), [selectedContacts]);

  // Keep the open contact as the initial single selection / Shift-click anchor
  // when arriving by URL, reload, creation, or merge.
  const syncedContactKeyRef = useRef('');
  useEffect(() => {
    if (!contactID || searchShowing || assignmentGroupID) {
      syncedContactKeyRef.current = '';
      return;
    }
    const key = `${selectionResetKey}|${contactID}`;
    if (syncedContactKeyRef.current === key) return;
    if (!rows.some((row) => row.id === contactID)) return;
    syncedContactKeyRef.current = key;
    if (!selection.hasSelection) selection.setSingle(contactID);
  }, [contactID, searchShowing, assignmentGroupID, selectionResetKey, rows, selection]);

  const changed = isStale(save.error);
  const error = books.error || list.error || detail.error || (changed ? null : save.error);
  const bulkError = bulk.error;
  const failedContact = bulkError instanceof APIError
    ? (bulk.variables?.contacts ?? selectedContacts).find(({ id }) => id === bulkError.contactID)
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
  const noDestination = !destinations.length && !books.hasNextPage;
  const exportSelected = useExportSelectedContacts(selectedIDs);
  // Select all loads the rest of the list first, up to the most one action can change.
  const allSelected = !list.hasNextPage && rows.slice(0, groupSelectionLimit)
    .every(({ id }) => selection.isSelected(id));
  const [selectAllTarget, setSelectAllTarget] = useState<string | null>(null);
  const resetKeyRef = useRef(selectionResetKey);
  resetKeyRef.current = selectionResetKey;
  useEffect(() => {
    if (!selectAllTarget) return;
    if (selectAllTarget !== selectionResetKey) {
      setSelectAllTarget(null);
      return;
    }
    selection.selectAll(true);
    setSelectAllTarget(null);
  }, [selectAllTarget, selectionResetKey, rows, selection]);
  async function selectAll() {
    if (rows.length === 0) return;
    bulk.reset();
    merge.reset();
    selection.selectAll(true);
    if (!list.hasNextPage || rows.length >= groupSelectionLimit) return;
    const startKey = selectionResetKey;
    let result = list;
    while (result.hasNextPage && (result.data?.pages.flatMap(({ items }) => items ?? []).length ?? 0) < groupSelectionLimit) {
      const next = await result.fetchNextPage();
      if (next.isError || resetKeyRef.current !== startKey) return;
      result = next;
    }
    if (resetKeyRef.current === startKey) {
      setSelectAllTarget(startKey);
    }
  }
  function endSelection() {
    bulk.reset();
    merge.reset();
    selection.clear();
  }
  // Merge and Copy open from the bar's menu; their dialogs hand focus back to it.
  const moreForSelection = useRef<HTMLButtonElement>(null);
  function refocusMore() {
    requestAnimationFrame(() => moreForSelection.current?.focus());
  }
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const contactShortcuts = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ scope }) => scope === 'Contacts'), [prefs?.shortcuts]);
  const [newBookOpen, setNewBookOpen] = useState(false);
  const [newBookSeed, setNewBookSeed] = useState('');
  const dialogPaused = Boolean(mergeContacts || bulkDialog || groupDialogContacts || leaving || newBookOpen || dropTransfer);
  useShortcuts((action: ShortcutActionId) => {
    if (busy) return;
    switch (action) {
      case 'contacts.next': if (!mode && !searchShowing) listHandle.current?.step(1); break;
      case 'contacts.previous': if (!mode && !searchShowing) listHandle.current?.step(-1); break;
      case 'contacts.new': if (!readOnlySource && activeBook && mode !== 'new') newContact(); break;
      case 'contacts.edit': if (card && !readOnlyCard && !mode) { clearDraft(); save.reset(); setMode('edit'); } break;
    }
  }, dialogPaused, contactShortcuts);

  const listKeyActive = !busy && !mode && !searchShowing && !dialogPaused && rows.length > 0;
  function handleContactsListKey(
    event: KeyboardEvent,
    targetEl: HTMLElement | null,
    fromShortcutCard = false,
  ): FixedKeyResult {
    if (!listKeyActive) return false;
    if (!isContactsListKeyContext(targetEl)) return false;

    const focusedID =
      targetEl?.closest<HTMLElement>('[data-contact-id]')?.dataset.contactId ??
      listHandle.current?.focusedID();

    if (
      event.key.toLowerCase() === 'a' &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      void selectAll();
      return 'restore-focus';
    }

    if (
      (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        listHandle.current?.step(event.key === 'ArrowDown' ? 1 : -1, {
          extend: event.shiftKey,
          fromID: focusedID,
        });
      } else {
        listHandle.current?.jump(event.key === 'Home' ? 'start' : 'end', {
          extend: event.shiftKey,
          fromID: focusedID,
        });
      }
      return 'keep-focus';
    }

    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;

    const activeID =
      focusedID ??
      contactID ??
      (selection.count === 1 ? selection.selectedItems[0]?.id : undefined) ??
      selection.anchor ??
      rows[0]?.id;

    if (event.key.toLowerCase() === 'x' && activeID) {
      event.preventDefault();
      bulk.reset();
      merge.reset();
      selection.select(activeID, 'toggle');
      return 'restore-focus';
    }

    if (fromShortcutCard && event.key === 'Enter' && activeID) {
      event.preventDefault();
      if (assignmentGroupID || selection.touchMode) {
        selection.select(activeID, 'toggle');
        return 'restore-focus';
      }
      selection.select(activeID, 'replace');
      listHandle.current?.focus(activeID);
      return 'keep-focus';
    }

    return false;
  }

  useFixedKeys('Contacts', (event, { opener }) => handleContactsListKey(event, opener, true), listKeyActive);

  const listKeyHandlerRef = useRef({
    handleContactsListKey,
    clearSelection: endSelection,
    hasSelection: selection.hasSelection,
  });
  listKeyHandlerRef.current = {
    handleContactsListKey,
    clearSelection: endSelection,
    hasSelection: selection.hasSelection,
  };

  useEffect(() => {
    if (!listKeyActive) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      const targetEl = event.target instanceof HTMLElement ? event.target : null;
      if (
        event.key === 'Escape' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        listKeyHandlerRef.current.hasSelection &&
        isContactsListKeyContext(targetEl) &&
        !hasOpenOverlay()
      ) {
        event.preventDefault();
        listKeyHandlerRef.current.clearSelection();
        return;
      }
      listKeyHandlerRef.current.handleContactsListKey(event, targetEl, false);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [listKeyActive]);

  const clearDrag = useCallback(() => {
    dragPayloadRef.current = null;
    setDraggingIDs((prev) => (prev.size === 0 ? prev : new Set()));
    setDropHighlight(undefined);
  }, []);

  // Clear drag visual state on any captured drop/dragend or when the list scope
  // changes (e.g. if a dragged row unmounts from the virtualized list mid-drag).
  useEffect(() => {
    if (draggingIDs.size === 0) return;
    window.addEventListener('dragend', clearDrag, true);
    window.addEventListener('drop', clearDrag, true);
    return () => {
      window.removeEventListener('dragend', clearDrag, true);
      window.removeEventListener('drop', clearDrag, true);
    };
  }, [draggingIDs.size, clearDrag]);

  useEffect(() => {
    clearDrag();
  }, [selectionResetKey, clearDrag]);

  useEffect(() => {
    const payload = dragPayloadRef.current;
    if (!payload || payload.fromSearch || draggingIDs.size === 0) return;
    if (payload.contacts.every(({ id }) => !rowsByID.has(id))) {
      clearDrag();
    }
  }, [rowsByID, draggingIDs.size, clearDrag]);

  useEffect(() => () => dropFetchAbortRef.current?.abort(), []);

  function startListDrag(event: DragEvent, row: Summary) {
    if (phone || busy || assignmentGroupID || !activeBook) {
      event.preventDefault();
      return;
    }
    const contacts = resolveDraggedContacts(
      row,
      selection.isSelected(row.id),
      selectedContacts,
      resolveSingleContact(row),
    );
    const payload: ContactDragPayload = {
      sourceBookID: activeBook,
      sourceGroupID: groupID,
      fromSearch: false,
      contacts,
    };
    dragPayloadRef.current = payload;
    setDraggingIDs(new Set(contacts.map(({ id }) => id)));
    writeContactDragPayload(event, payload);
  }

  function startSearchDrag(event: DragEvent, hit: { id: string; addressBookID: string; name: string }) {
    if (phone || busy) {
      event.preventDefault();
      return;
    }
    const payload: ContactDragPayload = {
      sourceBookID: hit.addressBookID,
      sourceGroupID: '',
      fromSearch: true,
      contacts: [{ id: hit.id, name: hit.name }],
    };
    dragPayloadRef.current = payload;
    setDraggingIDs(new Set([hit.id]));
    writeContactDragPayload(event, payload);
  }

  function openDropTransfer(sourceBookID: string, destination: AddressBook, contacts: DraggedContact[]) {
    dropFetchAbortRef.current?.abort();
    const needsEtag = contacts.some((contact) => !contact.if_match);
    if (!needsEtag) {
      setDropTransfer({ sourceBookID, destination, contacts, loading: false });
      return;
    }
    const controller = new AbortController();
    dropFetchAbortRef.current = controller;
    setDropTransfer({ sourceBookID, destination, contacts, loading: true });
    void Promise.all(
      contacts.map(async (contact) => {
        if (contact.if_match) return contact;
        const result = await apiClient.GET('/api/v1/contacts/{id}', {
          params: { path: { id: contact.id } },
          signal: controller.signal,
        });
        const fetched = requireData(result);
        if (fetched.address_book_id !== sourceBookID) {
          throw new Error(`${contact.name} is no longer in this Address Book.`);
        }
        const etag = result.response.headers.get('ETag') ?? '';
        if (!etag) throw new Error(`Could not read version for ${contact.name}.`);
        return { id: contact.id, name: displayName(fetched) || contact.name, if_match: etag };
      }),
    ).then(
      (resolved) => {
        if (controller.signal.aborted) return;
        setDropTransfer((current) => (current ? { ...current, contacts: resolved, loading: false } : current));
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        const message = failure instanceof Error ? failure.message : 'Could not load contact version.';
        setDropTransfer((current) => (current ? { ...current, loading: false, error: message } : current));
      },
    );
  }

  function resolveDropPayload(event: DragEvent): ContactDragPayload | null {
    return dragPayloadRef.current ?? readContactDragPayload(event);
  }

  const dropController: ContactDropController = {
    getDropState: (key) => (dropHighlight?.key === key ? dropHighlight.state : undefined),
    bookProps: (book) => {
      const key = bookDropKey(book.id);
      const updateOver = (event: DragEvent) => {
        if (busy || !isContactDrag(event)) return;
        const payload = resolveDropPayload(event);
        if (!payload) return;
        const verdict = evaluateBookDrop(payload, book);
        if (verdict.status === 'noop') {
          setDropHighlight((cur) => (cur?.key === key ? undefined : cur));
          event.dataTransfer.dropEffect = 'none';
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        const source = addressBooks.find(({ id }) => id === payload.sourceBookID);
        // Keep dropEffect non-'none' on invalid targets so Chromium still fires
        // onDrop to display the refusal explanation toast; use 'move' on invalid
        // targets to avoid showing a '+' copy badge over the red refusal cue.
        event.dataTransfer.dropEffect = verdict.status === 'valid'
          ? (source?.writable === true ? 'move' : 'copy')
          : 'move';
        const nextState: DropTargetState = verdict.status === 'valid' ? 'true' : 'invalid';
        setDropHighlight((cur) => (cur?.key === key && cur.state === nextState ? cur : { key, state: nextState }));
      };
      return {
        onDragEnter: updateOver,
        onDragOver: updateOver,
        onDragLeave: (event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          setDropHighlight((cur) => (cur?.key === key ? undefined : cur));
        },
        onDrop: (event) => {
          if (!isContactDrag(event)) return;
          const payload = resolveDropPayload(event);
          clearDrag();
          if (busy || !payload) return;
          const verdict = evaluateBookDrop(payload, book);
          if (verdict.status === 'noop') return;
          event.preventDefault();
          event.stopPropagation();
          if (verdict.status === 'invalid') {
            showToast({ tone: 'error', message: verdict.title, detail: verdict.detail });
            return;
          }
          bulk.reset();
          openDropTransfer(payload.sourceBookID, book, payload.contacts);
        },
      };
    },
    groupProps: (group, book) => {
      const key = groupDropKey(group.id);
      const targetBook = book ?? addressBooks.find(({ id }) => id === group.address_book_id);
      const updateOver = (event: DragEvent) => {
        if (busy || !isContactDrag(event)) return;
        const payload = resolveDropPayload(event);
        if (!payload) return;
        const verdict = evaluateGroupDrop(payload, { group, book: targetBook });
        if (verdict.status === 'noop') {
          setDropHighlight((cur) => (cur?.key === key ? undefined : cur));
          event.dataTransfer.dropEffect = 'none';
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        // Keep dropEffect non-'none' on invalid targets so onDrop still fires to
        // show the refusal explanation toast; use 'move' to avoid a '+' badge.
        event.dataTransfer.dropEffect = verdict.status === 'valid' ? 'copy' : 'move';
        const nextState: DropTargetState = verdict.status === 'valid' ? 'true' : 'invalid';
        setDropHighlight((cur) => (cur?.key === key && cur.state === nextState ? cur : { key, state: nextState }));
      };
      return {
        onDragEnter: updateOver,
        onDragOver: updateOver,
        onDragLeave: (event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          setDropHighlight((cur) => (cur?.key === key ? undefined : cur));
        },
        onDrop: (event) => {
          if (!isContactDrag(event)) return;
          const payload = resolveDropPayload(event);
          clearDrag();
          if (busy || !payload) return;
          const verdict = evaluateGroupDrop(payload, { group, book: targetBook });
          if (verdict.status === 'noop') return;
          event.preventDefault();
          event.stopPropagation();
          if (verdict.status === 'invalid') {
            showToast({ tone: 'error', message: verdict.title, detail: verdict.detail });
            return;
          }
          const contactIDs = payload.contacts.map(({ id }) => id);
          groupDrop.mutate({ group, contactIDs }, {
            onSuccess: () => {
              for (const id of contactIDs) selectionRef.current?.deselect(id);
            },
          });
        },
      };
    },
  };

  const settingsLink = (
    <SidebarSettingsLink to="/settings/calendar-contacts" label="Contacts settings" testID="contacts-settings-link" />
  );
  const sidebar = (
    <AddressBookSidebar userID={userID} books={addressBooks} activeBook={activeBook} groupID={groupID} busy={busy}
      suppressContextTouch={phone}
      drop={phone ? undefined : dropController}
      moreBooks={books.hasNextPage ? { pending: books.isFetchingNextPage, load: () => void books.fetchNextPage() } : undefined}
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
  const selectionBarActive = selection.bulkActive && !assignmentGroupID && (!phone || !detailShown);
  const skipContextFinalFocusRef = useRef(false);

  function resolveContextContacts(row: Summary, count: number): SelectedContact[] {
    if (count > 1 || (selection.isSelected(row.id) && selectedContacts.length > 0)) {
      return selectedContacts;
    }
    return [resolveSingleContact(row)];
  }

  function buildContactContextTarget(row: Summary, count: number): ContactContextTarget {
    const targets = resolveContextContacts(row, count);
    const name = displayName(row);
    return {
      row,
      writable: Boolean(writableSource),
      busy,
      noDestination,
      exportPending: exportSelected.isPending,
      inEditMode: Boolean(mode),
      onEdit: () => {
        skipContextFinalFocusRef.current = true;
        guard(() => {
          clearDraft();
          save.reset();
          setBookID(activeBook);
          onSelectContact(row.id);
          setMode('edit');
        });
      },
      onEmail: () => {
        if (!row.email) return;
        skipContextFinalFocusRef.current = true;
        openCompose({ to: [formatRecipient({ name, address: row.email })] });
      },
      onAddToGroup: () => {
        skipContextFinalFocusRef.current = true;
        setGroupDialogContacts(targets);
      },
      onMove: () => {
        skipContextFinalFocusRef.current = true;
        bulk.reset();
        setBulkDialog({ action: 'move', contacts: targets });
      },
      onCopy: () => {
        skipContextFinalFocusRef.current = true;
        bulk.reset();
        setBulkDialog({ action: 'copy', contacts: targets });
      },
      onExport: () => {
        exportSelected.mutate(targets.map(({ id }) => id));
      },
      onMerge: () => {
        skipContextFinalFocusRef.current = true;
        bulk.reset();
        merge.reset();
        setMergeContacts(targets);
      },
      onDelete: () => {
        if (targets.length === 1) {
          deleteContacts(targets);
          return;
        }
        skipContextFinalFocusRef.current = true;
        bulk.reset();
        setBulkDialog({ action: 'delete', contacts: targets });
      },
    };
  }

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
        {mergeContacts && <ContactMergeDialog choices={mergeContacts} userID={userID} synced={syncedSource}
          close={(selectionChanged) => {
            setMergeContacts(undefined);
            refocusMore();
            if (selectionChanged) {
              selection.clear();
              void list.refetch();
            }
          }}
          confirm={(survivorID) => merge.mutate({ survivorID, contacts: mergeContacts })} />}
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
              <PillarBar selecting overlay className="contact-bulk-bar" data-testid="contacts-bulk-bar">
                <PillarBarLead hideOnPhone />
                <SelectionCount count={selection.count} touchMode={selection.touchMode} onDone={endSelection} />
                <div className="contact-bulk-toolbar" role="toolbar" aria-label="Selected contacts">
                  {writableSource && <AddToGroupMenu scope={groupScope} contactIDs={selectedIDs} disabled={busy}
                    complete={() => selection.clear()} />}
                  {writableSource && <IconButton icon={FolderInput} aria-label="Move to address book"
                    label={noDestination ? 'Create another Address Book to move or copy Contacts.' : 'Move to address book'}
                    disabled={busy || !selectedContacts.length} aria-disabled={noDestination || undefined}
                    onClick={() => {
                      if (noDestination) return;
                      bulk.reset();
                      setBulkDialog({ action: 'move', contacts: selectedContacts });
                    }} />}
                  {writableSource && <IconButton icon={Trash2} label="Delete" tone="danger" disabled={busy || !selectedContacts.length}
                    onClick={() => { bulk.reset(); setBulkDialog({ action: 'delete', contacts: selectedContacts }); }} />}
                  <Menu side="bottom" align="end" trigger={<MenuTrigger render={<IconButton ref={moreForSelection} icon={Ellipsis}
                    label="More for selected contacts" disabled={busy} />} />}>
                    <MenuItem className="menu-item" disabled={allSelected || list.isFetchingNextPage} onClick={() => void selectAll()}>Select all</MenuItem>
                    <MenuItem className="menu-item" disabled={!selectedContacts.length || exportSelected.isPending} onClick={() => exportSelected.mutate(selectedIDs)}>
                      Export vCard
                    </MenuItem>
                    <MenuItem className="menu-item" disabled={!selectedContacts.length || noDestination}
                      onClick={() => { bulk.reset(); setBulkDialog({ action: 'copy', contacts: selectedContacts, fromMoreMenu: true }); }}>
                      {noDestination ? 'Copy to address book (create another first)' : 'Copy to address book'}
                    </MenuItem>
                    {writableSource && selectedContacts.length >= 2 && <MenuItem className="menu-item" disabled={!!mode}
                      onClick={() => { bulk.reset(); merge.reset(); setMergeContacts(selectedContacts); }}>Merge</MenuItem>}
                  </Menu>
                </div>
                {!selection.touchMode && (
                  <IconButton
                    icon={X}
                    label="Clear selection"
                    className="pillar-bar-selection-clear"
                    onClick={endSelection}
                  />
                )}
              </PillarBar>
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
                selected={contactID} disabled={busy}
                canDrag={!phone} draggingIDs={draggingIDs} onDragStart={startSearchDrag} onDragEnd={clearDrag}
                onSelect={selectSearchHit} onShowing={setSearchShowing} />
              {!searchShowing && activeBook && <>
                {readOnlySource && <p>This Address Book is read only. {syncedSource
                  ? 'Its provider does not allow changes, or they are turned off in Settings.'
                  : ''} To change a Contact, select it and copy it to another Address Book.</p>}
                <div className="contacts-list-meta">
                  <span role="status">{shownCount !== undefined && contactCount(shownCount)}</span>
                  {!selectionBarActive && !assignmentGroupID && (
                    <select aria-label="Sort contacts" value={sort} disabled={busy}
                      onChange={(e) => setSort(e.target.value === 'last' ? 'last' : 'first')}>
                      <option value="first">By first name</option><option value="last">By last name</option>
                    </select>
                  )}
                </div>
                {assignmentGroupID && (
                  <div className="contact-bulk-assignment">
                    <p role="status">{selectedContacts.length ? `${selectedContacts.length} selected` : 'Select Contacts to add to the Group.'}</p>
                    {writableSource && <GroupAssignment key={assignmentGroupID} scope={groupScope} contactIDs={selectedIDs} bulk disabled={busy}
                      initialGroupID={assignmentGroupID} complete={(assigned) => {
                        for (const id of assigned) selection.deselect(id);
                        setAssignmentGroupID('');
                      }} />}
                    <button type="button" className="secondary-button" disabled={busy} onClick={() => {
                      selection.clear();
                      setAssignmentGroupID('');
                    }}>Cancel</button>
                  </div>
                )}
                {list.isSuccess && rows.length === 0 && (groupID
                  ? <p>No Contacts in this Group</p>
                  : <EmptyContacts title="No contacts in this Address Book" create={readOnlySource ? undefined : newContact}
                    importing={() => importer.current?.open()} disabled={busy} />)}
                <ContactList
                  key={activeBook + sort + groupID}
                  rows={rows}
                  sort={sort}
                  selected={contactID}
                  disabled={busy || list.isRefetching}
                  selection={selection}
                  assignmentMode={Boolean(assignmentGroupID)}
                  canDrag={!phone}
                  draggingIDs={draggingIDs}
                  onDragStart={startListDrag}
                  onDragEnd={clearDrag}
                  handle={listHandle}
                  pageScroll={phone}
                  wrapList={(listNode) => (
                    <ContextMenu<Summary>
                      selection={{ selectedIds: selection.selectedIds, setSingle: selection.setSingle }}
                      triggerClassName="contacts-list-context"
                      markTarget
                      suppressTouch={phone}
                      label={(state) => {
                        if (!state) return 'Contact actions';
                        return state.count > 1
                          ? `Actions for ${state.count} selected contacts`
                          : `Actions for ${displayName(state.target)}`;
                      }}
                      resolveTarget={(event) => {
                        const target = event.target;
                        const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
                        const rowEl = el?.closest<HTMLElement>('li[data-contact-id]') ?? null;
                        const id = rowEl?.dataset.contactId;
                        if (!rowEl || !id) return null;
                        const row = rowsByID.get(id);
                        return row ? { id, element: rowEl, target: row } : null;
                      }}
                      finalFocus={(state) => {
                        if (skipContextFinalFocusRef.current) {
                          skipContextFinalFocusRef.current = false;
                          return false;
                        }
                        const button = state?.element.querySelector<HTMLElement>('[data-selection-row]');
                        return button?.isConnected ? button : true;
                      }}
                      renderMenu={(state) => (
                        <ContextMenuActionList
                          entries={contactContextActions}
                          context={{ target: buildContactContextTarget(state.target, state.count), count: state.count }}
                        />
                      )}
                    >
                      {listNode}
                    </ContextMenu>
                  )}
                />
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
                remove={() => deleteContacts(
                  [{ id: card.id, if_match: detail.data!.etag, name: displayName(card) }],
                  card.address_book_id,
                  card.following_task_count ?? 0,
                )}
                move={readOnlyCard || (!destinations.length && !books.hasNextPage) ? undefined : () => {
                  bulk.reset();
                  setBulkDialog({ action: 'move', contacts: [{ id: card.id, if_match: detail.data!.etag, name: displayName(card) }] });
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
        {followingDeleteChoice && (
          <Dialog
            title={`Delete ${followingDeleteChoice.contact.name}?`}
            testID="contact-delete-following-dialog"
            close={() => setFollowingDeleteChoice(undefined)}
          >
            <div className="confirm-dialog-body">
              <p className="confirm-dialog-message">
                {followingDeleteChoice.followingTaskCount === 1
                  ? '1 task follows this contact’s birthday. Deleted tasks move to Trash.'
                  : `${followingDeleteChoice.followingTaskCount} tasks follow this contact’s birthday. Deleted tasks move to Trash.`}
              </p>
              <div className="confirm-dialog-actions">
                <button
                  type="button"
                  className="secondary-button"
                  autoFocus
                  onClick={() => setFollowingDeleteChoice(undefined)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  data-testid="contact-delete-only"
                  onClick={() => {
                    const choice = followingDeleteChoice;
                    setFollowingDeleteChoice(undefined);
                    finishDeleteContacts([choice.contact], choice.bookID, 'keep');
                  }}
                >
                  Delete contact only
                </button>
                <button
                  type="button"
                  className="primary-button"
                  data-tone="danger"
                  data-testid="contact-delete-with-tasks"
                  onClick={() => {
                    const choice = followingDeleteChoice;
                    setFollowingDeleteChoice(undefined);
                    finishDeleteContacts([choice.contact], choice.bookID, 'delete');
                  }}
                >
                  {deleteContactWithFollowingTasksLabel(followingDeleteChoice.followingTaskCount)}
                </button>
              </div>
            </div>
          </Dialog>
        )}
        {bulkDialog && <BulkContactDialog action={bulkDialog.action} count={bulkDialog.contacts.length} synced={syncedSource} destinations={destinations}
          moreBooks={books.hasNextPage ? {
            pending: books.isFetchingNextPage, load: () => void books.fetchNextPage(),
          } : undefined}
          bookName={sourceBook?.name}
          close={() => {
            if (bulkDialog.fromMoreMenu) refocusMore();
            setBulkDialog(undefined);
          }} confirm={(destination) => {
            if (bulkDialog.action === 'delete') deleteContacts(bulkDialog.contacts);
            else bulk.mutate({ action: bulkDialog.action, destination, contacts: bulkDialog.contacts });
          }} />}
        {dropTransfer && (
          <DropTransferDialog
            count={dropTransfer.contacts.length}
            singleName={dropTransfer.contacts.length === 1 ? dropTransfer.contacts[0]!.name : undefined}
            sourceBook={addressBooks.find(({ id }) => id === dropTransfer.sourceBookID)}
            destination={dropTransfer.destination}
            loading={dropTransfer.loading}
            error={dropTransfer.error}
            close={() => {
              dropFetchAbortRef.current?.abort();
              setDropTransfer(undefined);
            }}
            choose={(action) => {
              const transfer = dropTransfer;
              dropFetchAbortRef.current?.abort();
              setDropTransfer(undefined);
              const readyContacts: SelectedContact[] = transfer.contacts.filter(
                (contact): contact is SelectedContact => typeof contact.if_match === 'string' && contact.if_match.length > 0,
              );
              if (readyContacts.length !== transfer.contacts.length) return;
              const run = () => {
                bulk.reset();
                bulk.mutate({
                  action,
                  sourceBookID: transfer.sourceBookID,
                  destination: transfer.destination,
                  contacts: readyContacts,
                });
              };
              if (action === 'move' && readyContacts.some(({ id }) => id === contactID) && formDirty.current) {
                guard(run);
              } else {
                run();
              }
            }}
          />
        )}
        {groupDialogContacts && writableSource && (
          <Dialog
            title="Add to group"
            testID="contact-group-dialog"
            variant="account"
            close={() => setGroupDialogContacts(undefined)}
          >
            <GroupAssignment
              scope={groupScope}
              contactIDs={groupDialogContacts.map(({ id }) => id)}
              bulk={groupDialogContacts.length > 1}
              disabled={busy}
              complete={(assigned) => {
                for (const id of assigned) selection.deselect(id);
                setGroupDialogContacts(undefined);
              }}
            />
          </Dialog>
        )}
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
