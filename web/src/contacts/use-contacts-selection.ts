import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useSelectionController, type SelectionController } from '../components/selection';
import { groupSelectionLimit } from './contact-groups';
import { displayName } from './contact-list';
import type { ContactMeta, ContactOutput, ContactSummary, LocalMetaOverride, SelectedContact } from './contacts-types';

export interface ContactsListPageState {
  hasNextPage: boolean;
  data?: { pages: ReadonlyArray<{ items?: ContactSummary[] | null }> };
  fetchNextPage: () => Promise<ContactsListPageState & { isError: boolean }>;
}

export interface ContactsListPaginator extends ContactsListPageState {
  isRefetching: boolean;
}

export interface UseContactsSelectionOptions {
  rows: ContactSummary[];
  selectionResetKey: string;
  activeBook: string;
  contactID: string;
  searchShowing: boolean;
  assignmentGroupID: string;
  busy: boolean;
  list: ContactsListPaginator;
  selectionRef: MutableRefObject<SelectionController<ContactSummary, ContactMeta> | null>;
  selectedContactsRef: MutableRefObject<SelectedContact[]>;
  onResetMutations: () => void;
  onSelectContactRow: (id: string) => void;
}

export function useContactsSelection({
  rows,
  selectionResetKey,
  activeBook,
  contactID,
  searchShowing,
  assignmentGroupID,
  busy,
  list,
  selectionRef,
  selectedContactsRef,
  onResetMutations,
  onSelectContactRow,
}: UseContactsSelectionOptions) {
  // Track local edits made in Outpost so saving a selected contact refreshes its
  // captured ETag without refreshing ETags for contacts modified elsewhere.
  const [localMetaOverrides, setLocalMetaOverrides] = useState<Map<string, LocalMetaOverride>>(() => new Map());

  const getContactKey = useCallback((row: ContactSummary) => row.id, []);
  const getContactMeta = useCallback(
    (row: ContactSummary): ContactMeta => ({ if_match: row.etag, name: displayName(row) }),
    [],
  );

  const selection = useSelectionController<ContactSummary, ContactMeta>({
    items: rows,
    getKey: getContactKey,
    getMeta: getContactMeta,
    resetKey: selectionResetKey,
    enabled: !busy && !list.isRefetching && !searchShowing && Boolean(activeBook),
    focusSelector: '[data-selection-row]',
    longPress: true,
    onPlainSelect: (row) => {
      if (assignmentGroupID) return;
      onResetMutations();
      onSelectContactRow(row.id);
    },
    onOpen: (row) => {
      if (assignmentGroupID) {
        selectionRef.current?.select(row.id, 'toggle');
        return;
      }
      onSelectContactRow(row.id);
    },
  });
  selectionRef.current = selection;

  // Clear local save overrides whenever the list scope resets or selection empties.
  useEffect(() => {
    if (!selection.hasSelection) {
      setLocalMetaOverrides((prev) => (prev.size === 0 ? prev : new Map()));
    }
  }, [selection.hasSelection, selectionResetKey]);

  const recordLocalSave = useCallback((savedCard: ContactOutput, etag: string) => {
    const captured = selectionRef.current?.selectedMeta.get(savedCard.id);
    if (!captured) return;
    setLocalMetaOverrides((prev) => {
      const next = new Map(prev);
      next.set(savedCard.id, {
        capturedEtag: captured.if_match,
        if_match: etag,
        name: displayName(savedCard),
      });
      return next;
    });
  }, [selectionRef]);

  const resolveSingleContact = useCallback(
    (row: ContactSummary): SelectedContact => {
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
    onResetMutations();
    selection.selectAll(true);
    if (!list.hasNextPage || rows.length >= groupSelectionLimit) return;
    const startKey = selectionResetKey;
    let result: ContactsListPageState = list;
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
    onResetMutations();
    selection.clear();
  }

  return {
    selection,
    recordLocalSave,
    resolveSingleContact,
    selectedContacts,
    selectedIDs,
    allSelected,
    selectAll,
    endSelection,
  };
}

export type ContactsSelection = ReturnType<typeof useContactsSelection>;
