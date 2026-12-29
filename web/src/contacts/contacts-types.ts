import { APIError } from '../api/result';
import type { components } from '../api/schema';
import type { AddressBook, BulkAction } from './contact-bulk-dialog';
import type { DraggedContact } from './contact-drag';

export type ContactSummary = components['schemas']['ContactSummary'];
export type ContactOutput = components['schemas']['ContactOutputBody'];
export type ContactEdit = components['schemas']['Edit'];
export type SelectedContact = components['schemas']['BulkContactSelection'] & { name: string };
export type ContactMeta = { if_match: string; name: string };

export interface ContactDetailData {
  card: ContactOutput;
  etag: string;
}

export interface BulkDialogState {
  action: BulkAction;
  contacts: SelectedContact[];
  fromMoreMenu?: boolean;
}

export interface PendingDropTransfer {
  sourceBookID: string;
  destination: AddressBook;
  contacts: DraggedContact[];
  loading: boolean;
  error?: string;
}

export interface FollowingDeleteChoice {
  contact: SelectedContact;
  bookID: string;
  followingTaskCount: number;
}

export interface LocalMetaOverride {
  capturedEtag: string;
  if_match: string;
  name: string;
}

export function contactsQueryRoot(userID: string): readonly ['contacts', string] {
  return ['contacts', userID] as const;
}

export function addressBookScopedQueryKeys(userID: string, bookID: string) {
  return [
    ['contacts', userID, 'list', bookID] as const,
    ['contacts', userID, 'groups', bookID] as const,
    ['contacts', userID, 'memberships', bookID] as const,
  ] as const;
}

export function isStale(error: Error | null): boolean {
  return error instanceof APIError && error.status === 412;
}
