export {
  createContactsReadThroughStore,
  type ContactsReadThroughStore,
  type ContactsReadThroughStoreDeps,
} from './contacts-store';

export {
  CONTACTS_CACHED_ADDRESS_BOOKS_KEY,
  CONTACTS_CACHED_GROUPS_KEY,
  CONTACTS_CACHED_INDEX_KEY_PREFIX,
  contactsCachedIndexKey,
  escapeSqlLikePattern,
  type CachedContactRecord,
  type ContactsActiveScope,
  type ContactsStoreApiClientMode,
  type ContactsStoreCacheWriteOutcome,
  type ContactsStoreFetchOptions,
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
