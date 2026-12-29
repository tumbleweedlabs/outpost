import type { DragEvent } from 'react';
import type { components } from '../api/schema';
import type { AddressBook } from './contact-bulk-dialog';

export type ContactDragEvent = DragEvent | globalThis.DragEvent;

type Summary = components['schemas']['ContactSummary'];
type GroupSummary = components['schemas']['GroupSummary'];

export const CONTACTS_DRAG_TYPE = 'application/x-outpost-contacts';
export const contactDragLimit = 200;

export interface DraggedContact {
  id: string;
  /** Strong ETag captured when selected (or from the list row); fetched on demand for search hits. */
  if_match?: string;
  name: string;
}

export interface ContactDragPayload {
  sourceBookID: string;
  sourceGroupID: string;
  fromSearch: boolean;
  contacts: DraggedContact[];
}

export type DropTargetState = 'true' | 'invalid';

export type DropVerdict =
  | { status: 'valid' }
  | { status: 'noop' }
  | {
      status: 'invalid';
      reason: 'read-only' | 'other-book' | 'too-many';
      title: string;
      detail: string;
    };

export interface DropTargetHandlers {
  onDragEnter: (event: DragEvent) => void;
  onDragOver: (event: DragEvent) => void;
  onDragLeave: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
}

export interface ContactDropController {
  getDropState: (key: string) => DropTargetState | undefined;
  bookProps: (book: AddressBook) => DropTargetHandlers;
  groupProps: (group: GroupSummary, book: AddressBook | undefined) => DropTargetHandlers;
}

export function bookDropKey(bookID: string) {
  return 'book:' + bookID;
}

export function groupDropKey(groupID: string) {
  return 'group:' + groupID;
}

/**
 * Matches Drive and Notes drag selection rules: dragging a contact that is
 * already part of the current selection drags the whole selection (preserving
 * captured ETags); dragging an unselected contact drags only that row.
 */
export function resolveDraggedContacts<T extends DraggedContact>(
  row: Summary,
  isRowSelected: boolean,
  selectedContacts: readonly T[],
  fallback: T,
): T[] {
  if (
    isRowSelected &&
    selectedContacts.length > 0 &&
    selectedContacts.some((entry) => entry.id === row.id)
  ) {
    return [...selectedContacts];
  }
  return [fallback];
}

export function evaluateGroupDrop(
  payload: ContactDragPayload,
  target: {
    group: Pick<GroupSummary, 'id' | 'address_book_id' | 'name'>;
    book?: Pick<AddressBook, 'id' | 'name' | 'writable'>;
  },
): DropVerdict {
  if (payload.contacts.length === 0) return { status: 'noop' };
  if (target.book?.writable === false) {
    return {
      status: 'invalid',
      reason: 'read-only',
      title: `${target.book.name} is read only`,
      detail: "You can't change groups in a read-only address book.",
    };
  }
  if (payload.sourceBookID !== target.group.address_book_id) {
    return {
      status: 'invalid',
      reason: 'other-book',
      title: `Can't add to ${target.group.name}`,
      detail: target.book?.name
        ? `Groups only hold contacts from ${target.book.name}.`
        : 'Groups only hold contacts from their own address book.',
    };
  }
  if (!payload.fromSearch && payload.sourceGroupID === target.group.id) {
    return { status: 'noop' };
  }
  if (payload.contacts.length > contactDragLimit) {
    return {
      status: 'invalid',
      reason: 'too-many',
      title: 'Too many contacts selected',
      detail: `You can add at most ${contactDragLimit} contacts to a group at once.`,
    };
  }
  return { status: 'valid' };
}

export function evaluateBookDrop(
  payload: ContactDragPayload,
  targetBook: Pick<AddressBook, 'id' | 'name' | 'writable'>,
): DropVerdict {
  if (payload.contacts.length === 0) return { status: 'noop' };
  if (payload.sourceBookID === targetBook.id) return { status: 'noop' };
  if (!targetBook.writable) {
    return {
      status: 'invalid',
      reason: 'read-only',
      title: `${targetBook.name} is read only`,
      detail: "Contacts can't be copied or moved into a read-only address book.",
    };
  }
  if (payload.contacts.length > contactDragLimit) {
    return {
      status: 'invalid',
      reason: 'too-many',
      title: 'Too many contacts selected',
      detail: `You can copy or move at most ${contactDragLimit} contacts at once.`,
    };
  }
  return { status: 'valid' };
}

export function isContactDrag(event: DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes(CONTACTS_DRAG_TYPE);
}

export function attachContactDragBadge(
  event: ContactDragEvent,
  contacts: readonly DraggedContact[],
) {
  const transfer = event.dataTransfer;
  if (
    typeof document === 'undefined' ||
    !transfer ||
    typeof transfer.setDragImage !== 'function' ||
    contacts.length === 0
  ) {
    return;
  }
  const badge = document.createElement('div');
  badge.className = 'contact-drag-badge';
  badge.setAttribute('aria-hidden', 'true');
  if (contacts.length === 1) {
    badge.textContent = contacts[0]!.name || '1 contact';
  } else {
    const count = document.createElement('span');
    count.className = 'contact-drag-badge-count';
    count.textContent = String(contacts.length);
    const label = document.createElement('span');
    label.textContent = 'contacts';
    badge.append(count, label);
  }
  document.body.appendChild(badge);
  event.dataTransfer.setDragImage(badge, 16, 16);
  requestAnimationFrame(() => badge.remove());
}

export function writeContactDragPayload(event: ContactDragEvent, payload: ContactDragPayload) {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'copyMove';
  event.dataTransfer.setData(CONTACTS_DRAG_TYPE, JSON.stringify(payload));
  event.dataTransfer.setData(
    'text/plain',
    payload.contacts.length === 1
      ? payload.contacts[0]!.name || '1 contact'
      : `${payload.contacts.length} contacts`,
  );
  attachContactDragBadge(event, payload.contacts);
}

export function readContactDragPayload(event: ContactDragEvent): ContactDragPayload | null {
  const raw = event.dataTransfer?.getData(CONTACTS_DRAG_TYPE);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ContactDragPayload>;
    if (
      typeof parsed.sourceBookID !== 'string' ||
      typeof parsed.sourceGroupID !== 'string' ||
      typeof parsed.fromSearch !== 'boolean' ||
      !Array.isArray(parsed.contacts)
    ) {
      return null;
    }
    const contacts: DraggedContact[] = [];
    for (const item of parsed.contacts) {
      if (!item || typeof item.id !== 'string' || typeof item.name !== 'string') return null;
      if (item.if_match !== undefined && typeof item.if_match !== 'string') return null;
      contacts.push({ id: item.id, name: item.name, if_match: item.if_match });
    }
    return {
      sourceBookID: parsed.sourceBookID,
      sourceGroupID: parsed.sourceGroupID,
      fromSearch: parsed.fromSearch,
      contacts,
    };
  } catch {
    return null;
  }
}
