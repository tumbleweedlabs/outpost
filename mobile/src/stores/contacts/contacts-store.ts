import type { OutpostApiClient } from '@outpost/api-client';

import type {
  AddressBook,
  ContactDetailResult,
  ContactPageResult,
  ContactsIndex,
  GroupSummary,
} from '../../contacts';
import type { StoreCoreBundle } from '../core/index';
import type { FenceToken } from '../core/tombstone-fence';
import {
  fetchAddressBooksInStore,
  fetchContactDetailInStore,
  fetchContactsIndexInStore,
  fetchContactsPageInStore,
  fetchGroupsInStore,
  readAddressBooksFromStore,
  readContactFromStore,
  readContactsIndexFromStore,
  readContactsPageFromStore,
  readGroupsFromStore,
  readGroupsIfPresentFromStore,
  type CachedContactRecord,
  type ContactsStoreFetchResult,
  type FetchAddressBooksOptions,
  type FetchContactDetailOptions,
  type FetchContactGroupsData,
  type FetchContactGroupsOptions,
  type FetchContactsIndexOptions,
  type FetchContactsPageOptions,
  type ReadContactsIndexOptions,
  type ReadContactsPageOptions,
} from './contacts-read-fetch';

export interface ContactsReadThroughStoreDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
}

/**
 * Framework-free Contacts read-through store (`stores.contacts`) owning instant
 * frame-1 local SQLite reads, Instance fetch-and-cache operations, atomic bulk
 * + FTS5 hydration, and HTTP `404` tombstone fences.
 */
export interface ContactsReadThroughStore {
  // Tombstone fence & rebuild-generation capture helpers
  readonly captureFenceToken: () => FenceToken;
  readonly captureGeneration: () => number;

  // Instant frame-1 local reads
  readonly readAddressBooks: () => Promise<AddressBook[]>;
  readonly readGroups: (books?: readonly AddressBook[]) => Promise<Record<string, GroupSummary[]>>;
  readonly readGroupsIfPresent: (
    books?: readonly AddressBook[],
  ) => Promise<Record<string, GroupSummary[]> | null>;
  readonly readIndex: (options: ReadContactsIndexOptions) => Promise<ContactsIndex>;
  readonly readPage: (options: ReadContactsPageOptions) => Promise<ContactPageResult>;
  readonly readContact: (contactId: string) => Promise<CachedContactRecord | null>;

  // Instance fetch-and-cache operations
  readonly fetchAddressBooks: (
    options?: FetchAddressBooksOptions,
  ) => Promise<ContactsStoreFetchResult<AddressBook[]>>;
  readonly fetchGroups: (
    books: readonly AddressBook[],
    options?: FetchContactGroupsOptions,
  ) => Promise<ContactsStoreFetchResult<FetchContactGroupsData>>;
  readonly fetchIndex: (
    options: FetchContactsIndexOptions,
  ) => Promise<ContactsStoreFetchResult<ContactsIndex>>;
  readonly fetchPage: (
    options: FetchContactsPageOptions,
  ) => Promise<ContactsStoreFetchResult<ContactPageResult>>;
  readonly fetchContactDetail: (
    options: FetchContactDetailOptions,
  ) => Promise<ContactsStoreFetchResult<ContactDetailResult>>;
}

/**
 * Creates a frozen, session-scoped `ContactsReadThroughStore` bound to the
 * Workspace's `StoreCoreBundle` and foreground/background API clients.
 */
export function createContactsReadThroughStore(
  deps: ContactsReadThroughStoreDeps,
): ContactsReadThroughStore {
  const readFetchDeps = {
    core: deps.core,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };

  return Object.freeze({
    captureFenceToken: () => deps.core.fences.captureFetchToken(),
    captureGeneration: () => deps.core.queue.captureGeneration(),

    readAddressBooks: () => readAddressBooksFromStore(readFetchDeps),
    readGroups: (books?: readonly AddressBook[]) => readGroupsFromStore(readFetchDeps, books),
    readGroupsIfPresent: (books?: readonly AddressBook[]) =>
      readGroupsIfPresentFromStore(readFetchDeps, books),
    readIndex: (options: ReadContactsIndexOptions) =>
      readContactsIndexFromStore(readFetchDeps, options),
    readPage: (options: ReadContactsPageOptions) =>
      readContactsPageFromStore(readFetchDeps, options),
    readContact: (contactId: string) => readContactFromStore(readFetchDeps, contactId),

    fetchAddressBooks: (options?: FetchAddressBooksOptions) =>
      fetchAddressBooksInStore(readFetchDeps, options),
    fetchGroups: (books: readonly AddressBook[], options?: FetchContactGroupsOptions) =>
      fetchGroupsInStore(readFetchDeps, books, options),
    fetchIndex: (options: FetchContactsIndexOptions) =>
      fetchContactsIndexInStore(readFetchDeps, options),
    fetchPage: (options: FetchContactsPageOptions) =>
      fetchContactsPageInStore(readFetchDeps, options),
    fetchContactDetail: (options: FetchContactDetailOptions) =>
      fetchContactDetailInStore(readFetchDeps, options),
  });
}
