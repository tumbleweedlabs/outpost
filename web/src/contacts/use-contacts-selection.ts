import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useSelectionController, type SelectionController } from '../components/selection';
import { groupSelectionLimit } from './contact-groups';
import { displayName } from './contact-list';
import type {
  ContactMeta,
  ContactOutput,
  ContactSummary,
  LocalMetaOverride,
  SelectedContact,
} from './contacts-types';

export interface ContactsListPaginator {
  hasNextPage: boolean;
  windowStartOffset: number;
  totalCount?: number;
  isRefetching: boolean;
  isLoadingTop: boolean;
  ensureTopLoaded: (limit: number) => Promise<boolean>;
}

export interface PendingRevealSelection {
  contactID: string;
  bookID: string;
  groupID: string;
}

export interface UseContactsSelectionOptions {
  rows: ContactSummary[];
  heldDeletes: ReadonlySet<string>;
  selectionResetKey: string;
  activeBook: string;
  groupID: string;
  contactID: string;
  searchShowing: boolean;
  assignmentGroupID: string;
  busy: boolean;
  list: ContactsListPaginator;
  pendingRevealSelection?: PendingRevealSelection;
  onRevealSelected?: () => void;
  selectionRef: MutableRefObject<SelectionController<ContactSummary, ContactMeta> | null>;
  selectedContactsRef: MutableRefObject<SelectedContact[]>;
  onResetMutations: () => void;
  onSelectContactRow: (id: string) => void;
}

export function useContactsSelection({
  rows,
  heldDeletes,
  selectionResetKey,
  activeBook,
  groupID,
  contactID,
  searchShowing,
  assignmentGroupID,
  busy,
  list,
  pendingRevealSelection,
  onRevealSelected,
  selectionRef,
  selectedContactsRef,
  onResetMutations,
  onSelectContactRow,
}: UseContactsSelectionOptions) {
  // Track local edits made in Outpost so saving a selected contact refreshes its
  // captured ETag without refreshing ETags for contacts modified elsewhere.
  const [localMetaOverrides, setLocalMetaOverrides] = useState<Map<string, LocalMetaOverride>>(
    () => new Map(),
  );

  const getContactKey = useCallback((row: ContactSummary) => row.id, []);
  const getContactMeta = useCallback(
    (row: ContactSummary): ContactMeta => ({ if_match: row.etag, name: displayName(row) }),
    [],
  );

  const selectionEnabled = !busy && !list.isRefetching && !searchShowing && Boolean(activeBook);

  // Pass only the contiguous loaded window to useSelectionController so Shift-click
  // range selection never bridges across unloaded gaps.
  const baseSelection = useSelectionController<ContactSummary, ContactMeta>({
    items: rows,
    getKey: getContactKey,
    getMeta: getContactMeta,
    resetKey: selectionResetKey,
    enabled: selectionEnabled,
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

  // Retain ContactSummary entries for currently-selected IDs when a letter/search jump
  // replaces the loaded window, so active multi-selections survive jumps cleanly.
  const retainedRowsRef = useRef<{ resetKey: string; rows: Map<string, ContactSummary> }>({
    resetKey: selectionResetKey,
    rows: new Map(),
  });
  if (retainedRowsRef.current.resetKey !== selectionResetKey) {
    retainedRowsRef.current = { resetKey: selectionResetKey, rows: new Map() };
  }
  const selectedItems = useMemo(() => {
    const cache = retainedRowsRef.current.rows;
    const loadedIds = new Set<string>();
    for (const row of rows) {
      loadedIds.add(row.id);
      cache.set(row.id, row);
    }
    const offWindowSelected: ContactSummary[] = [];
    if (baseSelection.selectedIds.size > 0) {
      for (const id of baseSelection.selectedIds) {
        if (loadedIds.has(id) || heldDeletes.has(id)) continue;
        const remembered = cache.get(id);
        if (remembered) offWindowSelected.push(remembered);
      }
    }
    // Prune non-selected, off-window entries so the map stays bounded.
    for (const id of cache.keys()) {
      if (!loadedIds.has(id) && !baseSelection.selectedIds.has(id)) {
        cache.delete(id);
      }
    }
    return offWindowSelected.length > 0
      ? [...offWindowSelected, ...baseSelection.selectedItems]
      : baseSelection.selectedItems;
  }, [rows, heldDeletes, baseSelection.selectedIds, baseSelection.selectedItems]);

  const selection = useMemo<SelectionController<ContactSummary, ContactMeta>>(() => {
    const count = selectedItems.length;
    const bulkActive = count >= 2 || (baseSelection.touchMode && count > 0);
    return {
      ...baseSelection,
      selectedItems,
      count,
      bulkActive,
      hasSelection: count > 0,
    };
  }, [baseSelection, selectedItems]);
  selectionRef.current = selection;

  // Clear local save overrides whenever the list scope resets or selection empties.
  useEffect(() => {
    if (!selection.hasSelection) {
      setLocalMetaOverrides((prev) => (prev.size === 0 ? prev : new Map()));
    }
  }, [selection.hasSelection, selectionResetKey]);

  const recordLocalSave = useCallback(
    (savedCard: ContactOutput, etag: string) => {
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
    },
    [selectionRef],
  );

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

  // Track which (resetKey, contactID) pair has been synced to single selection.
  const syncedContactKeyRef = useRef('');

  // Sequence single selection for a universal-search / deep-link reveal AFTER
  // selectionResetKey settles, selection is enabled, and the target row loads.
  useEffect(() => {
    if (!pendingRevealSelection || !selectionEnabled || assignmentGroupID) return;
    if (activeBook !== pendingRevealSelection.bookID || groupID !== pendingRevealSelection.groupID)
      return;
    if (!rows.some((row) => row.id === pendingRevealSelection.contactID)) return;
    syncedContactKeyRef.current = `${selectionResetKey}|${pendingRevealSelection.contactID}`;
    selection.setSingle(pendingRevealSelection.contactID);
    onRevealSelected?.();
  }, [
    pendingRevealSelection,
    selectionEnabled,
    assignmentGroupID,
    activeBook,
    groupID,
    rows,
    selectionResetKey,
    selection,
    onRevealSelected,
  ]);

  // Keep the open contact as the initial single selection / Shift-click anchor
  // when arriving by URL, reload, creation, or merge.
  useEffect(() => {
    if (!contactID || !selectionEnabled || assignmentGroupID) {
      if (!contactID || searchShowing || assignmentGroupID) syncedContactKeyRef.current = '';
      return;
    }
    if (pendingRevealSelection) return;
    const key = `${selectionResetKey}|${contactID}`;
    if (syncedContactKeyRef.current === key) return;
    if (!rows.some((row) => row.id === contactID)) return;
    syncedContactKeyRef.current = key;
    if (!selection.hasSelection) selection.setSingle(contactID);
  }, [
    contactID,
    selectionEnabled,
    searchShowing,
    assignmentGroupID,
    pendingRevealSelection,
    selectionResetKey,
    rows,
    selection,
  ]);

  // Select all loads forward from the top of the list up to the most one action can change.
  const allSelected =
    list.windowStartOffset === 0 &&
    (!list.hasNextPage || rows.length >= groupSelectionLimit) &&
    rows.length > 0 &&
    rows.slice(0, groupSelectionLimit).every(({ id }) => selection.isSelected(id));
  const [selectAllTarget, setSelectAllTarget] = useState<string | null>(null);
  const resetKeyRef = useRef(selectionResetKey);
  resetKeyRef.current = selectionResetKey;

  useEffect(() => {
    if (!selectAllTarget) return;
    if (selectAllTarget !== selectionResetKey) {
      setSelectAllTarget(null);
      return;
    }
    if (list.windowStartOffset !== 0) return;
    selection.selectAll(true);
    setSelectAllTarget(null);
  }, [selectAllTarget, selectionResetKey, list.windowStartOffset, rows, selection]);

  async function selectAll() {
    if (rows.length === 0 && (list.totalCount ?? 0) === 0) return;
    onResetMutations();
    if (list.windowStartOffset === 0 && rows.length > 0) {
      selection.selectAll(true);
      if (!list.hasNextPage || rows.length >= groupSelectionLimit) return;
    }
    const startKey = selectionResetKey;
    const ok = await list.ensureTopLoaded(groupSelectionLimit);
    if (ok && resetKeyRef.current === startKey) {
      retainedRowsRef.current.rows.clear();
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
