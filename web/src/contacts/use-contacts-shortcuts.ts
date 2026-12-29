import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, type RefObject } from 'react';
import { preferencesQuery } from '../api/queries';
import type { SelectionController } from '../components/selection';
import { hasVisibleElement } from '../lib/overlay-selectors';
import { useFixedKeys, type FixedKeyResult } from '../shortcuts/fixed-keys';
import { configuredShortcuts, shortcutBinding, type ShortcutActionId } from '../shortcuts/registry';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import type { ContactListHandle } from './contact-list';
import type { ContactMeta, ContactSummary } from './contacts-types';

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
  '[data-workbench]',
  '.compose-sheet',
  '.mail-composer-mount',
  '.contacts-detail',
].join(', ');

function isContactsListKeyContext(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return true;
  return !target.closest(CONTACTS_KEY_BLOCK_SELECTOR);
}

function hasOpenOverlay(): boolean {
  return hasVisibleElement(
    '[popover]:popover-open, dialog[open], .dialog[data-open], [role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]',
  );
}

export interface UseContactsShortcutsOptions {
  userID: string;
  activeBook: string;
  contactID: string;
  mode: 'new' | 'edit' | undefined;
  searchShowing: boolean;
  busy: boolean;
  dialogPaused: boolean;
  readOnlySource: boolean;
  readOnlyCard: boolean;
  hasCard: boolean;
  assignmentGroupID: string;
  rows: ContactSummary[];
  selection: SelectionController<ContactSummary, ContactMeta>;
  listHandleRef: RefObject<ContactListHandle | null>;
  onNewContact: () => void;
  onEditCard: () => void;
  onSelectAll: () => Promise<void>;
  onEndSelection: () => void;
  onResetMutations: () => void;
}

export function useContactsShortcuts({
  userID,
  activeBook,
  contactID,
  mode,
  searchShowing,
  busy,
  dialogPaused,
  readOnlySource,
  readOnlyCard,
  hasCard,
  assignmentGroupID,
  rows,
  selection,
  listHandleRef,
  onNewContact,
  onEditCard,
  onSelectAll,
  onEndSelection,
  onResetMutations,
}: UseContactsShortcutsOptions) {
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const contactShortcuts = useMemo(
    () => configuredShortcuts(prefs?.shortcuts).filter(({ scope }) => scope === 'Contacts'),
    [prefs?.shortcuts],
  );

  useShortcuts(
    (action: ShortcutActionId) => {
      if (busy) return;
      if (
        document.activeElement instanceof Element &&
        document.activeElement.closest('[data-workbench]')
      )
        return;
      switch (action) {
        case 'contacts.next':
          if (!mode && !searchShowing) listHandleRef.current?.step(1);
          break;
        case 'contacts.previous':
          if (!mode && !searchShowing) listHandleRef.current?.step(-1);
          break;
        case 'contacts.new':
          if (!readOnlySource && activeBook && mode !== 'new') onNewContact();
          break;
        case 'contacts.edit':
          if (hasCard && !readOnlyCard && !mode) onEditCard();
          break;
      }
    },
    dialogPaused,
    contactShortcuts,
  );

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
      listHandleRef.current?.focusedID();

    if (
      event.key.toLowerCase() === 'a' &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      void onSelectAll();
      return 'restore-focus';
    }

    if (
      (event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Home' ||
        event.key === 'End') &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        listHandleRef.current?.step(event.key === 'ArrowDown' ? 1 : -1, {
          extend: event.shiftKey,
          fromID: focusedID,
        });
      } else {
        listHandleRef.current?.jump(event.key === 'Home' ? 'start' : 'end', {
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
      onResetMutations();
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
      listHandleRef.current?.focus(activeID);
      return 'keep-focus';
    }

    return false;
  }

  useFixedKeys(
    'Contacts',
    (event, { opener }) => handleContactsListKey(event, opener, true),
    listKeyActive,
  );

  const listKeyHandlerRef = useRef({
    handleContactsListKey,
    clearSelection: onEndSelection,
    hasSelection: selection.hasSelection,
  });
  listKeyHandlerRef.current = {
    handleContactsListKey,
    clearSelection: onEndSelection,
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

  const editContactShortcut = shortcutBinding('contacts.edit', contactShortcuts);
  return { editContactShortcut };
}
