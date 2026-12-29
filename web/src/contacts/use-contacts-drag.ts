import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type MutableRefObject,
} from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import type { SelectionController } from '../components/selection';
import { showToast } from '../components/ui/toast';
import type { AddressBook } from './contact-bulk-dialog';
import {
  bookDropKey,
  evaluateBookDrop,
  evaluateGroupDrop,
  groupDropKey,
  isContactDrag,
  readContactDragPayload,
  resolveDraggedContacts,
  writeContactDragPayload,
  type ContactDragEvent,
  type ContactDragPayload,
  type ContactDropController,
  type DraggedContact,
  type DropTargetState,
} from './contact-drag';
import { displayName } from './contact-list';
import type {
  ContactMeta,
  ContactSummary,
  PendingDropTransfer,
  SelectedContact,
} from './contacts-types';

type ContactGroup = components['schemas']['GroupSummary'];

export interface UseContactsDragOptions {
  phone: boolean;
  busy: boolean;
  activeBook: string;
  groupID: string;
  contactID: string;
  assignmentGroupID: string;
  selectionResetKey: string;
  addressBooks: AddressBook[];
  rowsByID: Map<string, ContactSummary>;
  selection: SelectionController<ContactSummary, ContactMeta>;
  selectionRef: MutableRefObject<SelectionController<ContactSummary, ContactMeta> | null>;
  selectedContacts: SelectedContact[];
  resolveSingleContact: (row: ContactSummary) => SelectedContact;
  formDirtyRef: MutableRefObject<boolean>;
  guard: (action: () => void) => void;
  onResetBulk: () => void;
  onBulkTransfer: (params: {
    action: 'move' | 'copy';
    sourceBookID: string;
    destination: AddressBook;
    contacts: SelectedContact[];
  }) => void;
  onAddContactsToGroup: (
    params: { group: ContactGroup; contactIDs: string[] },
    options: { onSuccess: () => void },
  ) => void;
}

export function useContactsDrag({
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
  formDirtyRef,
  guard,
  onResetBulk,
  onBulkTransfer,
  onAddContactsToGroup,
}: UseContactsDragOptions) {
  const [dropTransfer, setDropTransfer] = useState<PendingDropTransfer>();
  const [draggingIDs, setDraggingIDs] = useState<ReadonlySet<string>>(() => new Set());
  const [dropHighlight, setDropHighlight] = useState<{ key: string; state: DropTargetState }>();
  const dragPayloadRef = useRef<ContactDragPayload | null>(null);
  const dropFetchAbortRef = useRef<AbortController | null>(null);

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

  function startListDrag(event: ContactDragEvent, row: ContactSummary) {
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

  function startSearchDrag(
    event: ContactDragEvent,
    hit: { id: string; addressBookID: string; name: string },
  ) {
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

  function openDropTransfer(
    sourceBookID: string,
    destination: AddressBook,
    contacts: DraggedContact[],
  ) {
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
        setDropTransfer((current) =>
          current ? { ...current, contacts: resolved, loading: false } : current,
        );
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        const message =
          failure instanceof Error ? failure.message : 'Could not load contact version.';
        setDropTransfer((current) =>
          current ? { ...current, loading: false, error: message } : current,
        );
      },
    );
  }

  function closeDropTransfer() {
    dropFetchAbortRef.current?.abort();
    setDropTransfer(undefined);
  }

  function chooseDropTransfer(action: 'move' | 'copy') {
    if (!dropTransfer) return;
    const transfer = dropTransfer;
    dropFetchAbortRef.current?.abort();
    setDropTransfer(undefined);
    const readyContacts: SelectedContact[] = transfer.contacts.filter(
      (contact): contact is SelectedContact =>
        typeof contact.if_match === 'string' && contact.if_match.length > 0,
    );
    if (readyContacts.length !== transfer.contacts.length) return;
    const run = () => {
      onResetBulk();
      onBulkTransfer({
        action,
        sourceBookID: transfer.sourceBookID,
        destination: transfer.destination,
        contacts: readyContacts,
      });
    };
    if (
      action === 'move' &&
      readyContacts.some(({ id }) => id === contactID) &&
      formDirtyRef.current
    ) {
      guard(run);
    } else {
      run();
    }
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
        event.dataTransfer.dropEffect =
          verdict.status === 'valid' ? (source?.writable === true ? 'move' : 'copy') : 'move';
        const nextState: DropTargetState = verdict.status === 'valid' ? 'true' : 'invalid';
        setDropHighlight((cur) =>
          cur?.key === key && cur.state === nextState ? cur : { key, state: nextState },
        );
      };
      return {
        onDragEnter: updateOver,
        onDragOver: updateOver,
        onDragLeave: (event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          )
            return;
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
          onResetBulk();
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
        setDropHighlight((cur) =>
          cur?.key === key && cur.state === nextState ? cur : { key, state: nextState },
        );
      };
      return {
        onDragEnter: updateOver,
        onDragOver: updateOver,
        onDragLeave: (event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          )
            return;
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
          onAddContactsToGroup(
            { group, contactIDs },
            {
              onSuccess: () => {
                for (const id of contactIDs) selectionRef.current?.deselect(id);
              },
            },
          );
        },
      };
    },
  };

  return {
    dropTransfer,
    draggingIDs,
    clearDrag,
    startListDrag,
    startSearchDrag,
    closeDropTransfer,
    chooseDropTransfer,
    dropController,
  };
}

export type ContactsDrag = ReturnType<typeof useContactsDrag>;
