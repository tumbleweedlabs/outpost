import type { OutpostApiClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import type {
  AddressBook,
  ContactDetail,
  ContactDetailResult,
  ContactPageResult,
  ContactsIndex,
  GroupSummary,
} from '../../contacts';
import type { StoreCoreBundle } from '../core/index';
import type { StoreSyncReconcileDelegate } from '../core/reconcile-coordinator';
import type { FenceToken } from '../core/tombstone-fence';
import {
  prefetchContactsBackgroundInStore,
  type ContactsBackgroundPrefetchOptions,
  type ContactsBackgroundPrefetchResult,
} from './contacts-prefetch';
import {
  createContactsSyncReconcileDelegate,
  evictAddressBookInStore,
  evictContactsInStore,
  projectContactMoveInStore,
  projectGroupMembershipInStore,
  reconcileObservedContactsInStore,
  removeGroupInStore,
  setGroupMembersInStore,
  upsertContactFromDetailInStore,
  type ContactGroupMembershipAction,
  type EvictAddressBookOptions,
  type EvictAddressBookResult,
  type EvictContactsOptions,
  type EvictContactsResult,
  type ProjectContactMoveOptions,
  type ProjectContactMoveResult,
  type ProjectGroupMembershipOptions,
  type ProjectGroupMembershipResult,
  type ReconcileObservedContactsOptions,
  type ReconcileObservedContactsResult,
  type RemoveContactGroupOptions,
  type RemoveContactGroupResult,
  type SetGroupMembersOptions,
  type SetGroupMembersResult,
  type UpsertContactFromDetailOptions,
  type UpsertContactFromDetailResult,
} from './contacts-projections-reconcile';
import {
  createContactsIndexInvalidationTracker,
  createContactsSyncStateTracker,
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
  /** Optional server-capability reader used to default `hasUnifiedContacts` in `prefetchBackground`. */
  readonly getCapabilities?: () => CapabilitySource;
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

  // Local projections & eviction
  readonly upsertFromDetail: (
    card: ContactDetail,
    etag: string,
    options?: UpsertContactFromDetailOptions,
  ) => Promise<UpsertContactFromDetailResult>;
  readonly evictContacts: (
    contactIds: readonly string[],
    options?: EvictContactsOptions,
  ) => Promise<EvictContactsResult>;
  readonly evictAddressBook: (
    bookId: string,
    options?: EvictAddressBookOptions,
  ) => Promise<EvictAddressBookResult>;
  readonly removeGroup: (
    groupId: string,
    options?: RemoveContactGroupOptions,
  ) => Promise<RemoveContactGroupResult>;
  readonly projectContactMove: (
    contactIds: readonly string[],
    destinationBookId: string,
    options?: ProjectContactMoveOptions,
  ) => Promise<ProjectContactMoveResult>;
  readonly projectGroupMembership: (
    groupId: string,
    contactIds: readonly string[],
    action: ContactGroupMembershipAction,
    options?: ProjectGroupMembershipOptions,
  ) => Promise<ProjectGroupMembershipResult>;
  readonly setGroupMembers: (
    groupId: string,
    memberContactIds: readonly string[],
    options?: SetGroupMembersOptions,
  ) => Promise<SetGroupMembersResult>;
  readonly reconcileObservedContacts: (
    observedIds: readonly string[],
    options?: ReconcileObservedContactsOptions,
  ) => Promise<ReconcileObservedContactsResult>;

  // Delta-sync reconciliation delegate (runs inside SyncReconcileCoordinator's tx)
  readonly reconcileSyncChanges: StoreSyncReconcileDelegate;

  // Background prefetch (periodic short/full, quiet delta detail refresh, and sign-in warm-up)
  readonly prefetchBackground: (
    options?: ContactsBackgroundPrefetchOptions,
  ) => Promise<ContactsBackgroundPrefetchResult>;
}

/**
 * Creates a frozen, session-scoped `ContactsReadThroughStore` bound to the
 * Workspace's `StoreCoreBundle` and foreground/background API clients.
 */
export function createContactsReadThroughStore(
  deps: ContactsReadThroughStoreDeps,
): ContactsReadThroughStore {
  const indexInvalidation = createContactsIndexInvalidationTracker();
  const syncState = createContactsSyncStateTracker();
  const readFetchDeps = {
    core: deps.core,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    indexInvalidation,
    syncState,
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };
  const projectionsDeps = {
    core: deps.core,
    indexInvalidation,
    syncState,
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };
  const prefetchDeps = {
    ...readFetchDeps,
    ...(deps.getCapabilities ? { getCapabilities: deps.getCapabilities } : {}),
  };
  const reconcileSyncChanges = createContactsSyncReconcileDelegate(projectionsDeps);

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

    upsertFromDetail: (
      card: ContactDetail,
      etag: string,
      options?: UpsertContactFromDetailOptions,
    ) => upsertContactFromDetailInStore(projectionsDeps, card, etag, options),
    evictContacts: (contactIds: readonly string[], options?: EvictContactsOptions) =>
      evictContactsInStore(projectionsDeps, contactIds, options),
    evictAddressBook: (bookId: string, options?: EvictAddressBookOptions) =>
      evictAddressBookInStore(projectionsDeps, bookId, options),
    removeGroup: (groupId: string, options?: RemoveContactGroupOptions) =>
      removeGroupInStore(projectionsDeps, groupId, options),
    projectContactMove: (
      contactIds: readonly string[],
      destinationBookId: string,
      options?: ProjectContactMoveOptions,
    ) => projectContactMoveInStore(projectionsDeps, contactIds, destinationBookId, options),
    projectGroupMembership: (
      groupId: string,
      contactIds: readonly string[],
      action: ContactGroupMembershipAction,
      options?: ProjectGroupMembershipOptions,
    ) => projectGroupMembershipInStore(projectionsDeps, groupId, contactIds, action, options),
    setGroupMembers: (
      groupId: string,
      memberContactIds: readonly string[],
      options?: SetGroupMembersOptions,
    ) => setGroupMembersInStore(projectionsDeps, groupId, memberContactIds, options),
    reconcileObservedContacts: (
      observedIds: readonly string[],
      options?: ReconcileObservedContactsOptions,
    ) => reconcileObservedContactsInStore(projectionsDeps, observedIds, options),

    reconcileSyncChanges,

    prefetchBackground: (options?: ContactsBackgroundPrefetchOptions) =>
      prefetchContactsBackgroundInStore(prefetchDeps, options),
  });
}
