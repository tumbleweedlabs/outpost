import {
  isAPIError,
  LATEST_SEQ_HEADER,
  parseLatestSeq,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';

import {
  ALPHABET_LETTERS,
  CONTACTS_PAGE_SIZE,
  getContactBucketLetter,
  type AddressBook,
  type ContactDetail,
  type ContactDetailResult,
  type ContactIndexSection,
  type ContactPageResult,
  type ContactsIndex,
  type ContactSort,
  type ContactsScope,
  type ContactSummary,
  type GroupSummary,
} from '../../contacts';
import { isAbortError } from '../../core/http';
import type { CacheOperationPriority } from '../../storage/cache-db';
import type { SqliteBindValue, SqliteQueryExecutor, SqliteTransaction } from '../../storage/types';
import {
  readCacheValueEnvelope,
  readCacheValueEnvelopeTx,
  writeCacheValueEnvelopeTx,
  type ReadCacheValueEnvelopeOptions,
} from '../core/cache-values';
import type { StoreCoreBundle } from '../core/index';
import {
  decodeLocalCacheCursor,
  encodeLocalCacheCursor,
  isLocalCacheCursor,
} from '../core/local-cursor';
import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';
import type {
  StoreFetchWriteOptions,
  StoreWriteOutcome,
  StoreWriteSkipReason,
} from '../core/types';
import type { StoreWriteBaseOptions, StoreWriteLaneScope } from '../core/write-queue';

const MAX_PAGINATION_PAGES = 20;
const PAGINATION_LIMIT = 100;
const SQL_IN_CHUNK_LIMIT = 200;

export const CONTACTS_CACHED_ADDRESS_BOOKS_KEY = 'contacts:cached:address_books';
export const CONTACTS_CACHED_GROUPS_KEY = 'contacts:cached:groups';
export const CONTACTS_CACHED_INDEX_KEY_PREFIX = 'contacts:cached:index:';

export type ContactsActiveScope = Exclude<ContactsScope, { readonly kind: 'trash' }>;
export type ContactsStoreApiClientMode = 'foreground' | 'background';
export type ContactsStoreCacheWriteOutcome = 'committed' | 'scheduled' | 'skipped' | 'failed';

export interface ContactsStoreFetchResult<T> {
  readonly data: T;
  readonly latestSeq: string | null;
  /** `true` when the local SQLite cache write for this fetch committed cleanly. */
  readonly cacheCommitted: boolean;
  /** Detailed local SQLite write status for this fetch. */
  readonly cacheWriteOutcome: ContactsStoreCacheWriteOutcome;
}

export interface ContactsStoreFetchOptions extends StoreFetchWriteOptions {
  /** Selects interactive (`'foreground'`, default) or background (`'background'`) API client. */
  readonly client?: ContactsStoreApiClientMode;
  /** Optional SQLite queue priority override for cache writes. */
  readonly priority?: CacheOperationPriority;
}

export interface CachedContactRecord {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly displayName: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly groupIds: readonly string[];
  readonly summary: ContactSummary;
  readonly detail: ContactDetailResult | null;
  readonly etag: string | null;
  readonly cachedAt: string;
}

export interface ReadContactsIndexOptions {
  readonly scope: ContactsActiveScope;
  readonly sort: ContactSort;
}

export interface ReadContactsPageOptions {
  readonly scope: ContactsActiveScope;
  readonly sort: ContactSort;
  readonly cursor?: string | null;
  readonly loadedItemCount?: number;
  readonly limit?: number;
  /**
   * When `true` and a non-`cache:` server cursor is supplied that does not match any
   * cached A-Z section, return empty instead of falling back to offset 0 (prevents
   * flashing top-of-list contacts under a jumped letter while online).
   */
  readonly requireExactAnchorMatch?: boolean;
}

export type FetchAddressBooksOptions = ContactsStoreFetchOptions;
export type FetchContactGroupsOptions = ContactsStoreFetchOptions;

export interface FetchContactGroupsData {
  readonly groupsByBook: Record<string, GroupSummary[]>;
  readonly failedBookIds: readonly string[];
}

export interface FetchContactsIndexOptions extends ContactsStoreFetchOptions {
  readonly scope: ContactsActiveScope;
  readonly sort: ContactSort;
}

export interface FetchContactsPageOptions extends ContactsStoreFetchOptions {
  readonly scope: ContactsActiveScope;
  readonly sort: ContactSort;
  readonly cursor?: string | null;
  readonly direction?: 'after' | 'before';
  readonly limit?: number;
}

export interface FetchContactDetailOptions extends ContactsStoreFetchOptions {
  readonly contactId: string;
}

export interface ContactsIndexInvalidationTracker {
  readonly getVersion: () => number;
  readonly bump: () => number;
}

export function createContactsIndexInvalidationTracker(): ContactsIndexInvalidationTracker {
  let version = 0;
  return {
    getVersion: () => version,
    bump: () => {
      version += 1;
      return version;
    },
  };
}

const MAX_SYNC_STATE_ENTRIES = 2_048;

export interface RecordedSyncUpsert {
  readonly epoch: FenceToken;
  readonly addressBookId: string | null;
  readonly etag: string | null;
}

export interface RecordSyncUpsertMeta {
  readonly addressBookId?: string | null;
  readonly etag?: string | null;
}

export interface ContactsSyncStateTracker {
  readonly recordSyncUpsert: (
    contactId: string,
    epoch: FenceToken,
    meta?: RecordSyncUpsertMeta,
  ) => void;
  readonly getSyncUpsert: (contactId: string) => RecordedSyncUpsert | null;
  readonly hasNewerSyncUpsert: (contactId: string, fetchToken: FenceToken) => boolean;
  readonly matchesLatestSyncUpsert: (
    contactId: string,
    addressBookId: string,
    etag: string | null,
  ) => boolean;
  readonly recordMoved: (contactId: string, movedAtIso: string) => void;
  readonly getMovedAt: (contactId: string) => string | null;
  readonly recordGroupMembershipMutation: (groupId: string, epoch: FenceToken) => void;
  readonly hasNewerGroupMembershipMutation: (groupId: string, fetchToken: FenceToken) => boolean;
}

/**
 * Bounded session-scoped tracker recording:
 * 1. Monotonic `FenceToken` epochs + latest `(addressBookId, etag)` of sync
 *    `contact` `upsert`s so late in-flight interactive edits/detail fetches
 *    captured before the sync upsert cannot overwrite newer synced state or
 *    mark stale details fresh, while echo-first creates/Undo restores whose
 *    `(address_book_id, etag)` match the recorded echo commit cleanly.
 * 2. Latest move ISO timestamps (`projectContactMove` and sync `contact` moves)
 *    so full-budget `reconcileObservedContacts` sweeps never delete a live
 *    Contact that moved between Address Books mid-run.
 * 3. Monotonic `FenceToken` epochs of local interactive group-membership
 *    projections (`projectGroupMembership`) so concurrent background group
 *    hydration cannot undo a user's in-flight add/remove change.
 */
export function createContactsSyncStateTracker(): ContactsSyncStateTracker {
  const syncUpserts = new Map<string, RecordedSyncUpsert>();
  let syncUpsertEvictedFloorEpoch = 0;
  const movedAtByContactId = new Map<string, string>();
  const groupMutationEpochs = new Map<string, FenceToken>();
  let groupMutationEvictedFloorEpoch = 0;

  const recordSyncUpsert = (
    contactId: string,
    epoch: FenceToken,
    meta?: RecordSyncUpsertMeta,
  ): void => {
    const cleanId = contactId.trim();
    if (!cleanId || !Number.isFinite(epoch) || epoch <= 0) {
      return;
    }
    const incomingBookId = nullableText(meta?.addressBookId);
    const incomingEtag = nullableText(meta?.etag);
    const existing = syncUpserts.get(cleanId);
    let next: RecordedSyncUpsert;
    if (existing !== undefined && existing.epoch > epoch) {
      next = existing;
    } else if (existing !== undefined && existing.epoch === epoch) {
      next = {
        epoch,
        addressBookId: incomingBookId ?? existing.addressBookId,
        etag: incomingEtag ?? existing.etag,
      };
    } else {
      next = {
        epoch,
        addressBookId: incomingBookId ?? existing?.addressBookId ?? null,
        etag: incomingEtag,
      };
    }
    syncUpserts.delete(cleanId);
    syncUpserts.set(cleanId, next);
    while (syncUpserts.size > MAX_SYNC_STATE_ENTRIES) {
      const oldest = syncUpserts.entries().next();
      if (oldest.done) {
        break;
      }
      const [oldestKey, oldestEntry] = oldest.value;
      syncUpserts.delete(oldestKey);
      if (oldestEntry.epoch > syncUpsertEvictedFloorEpoch) {
        syncUpsertEvictedFloorEpoch = oldestEntry.epoch;
      }
    }
  };

  const getSyncUpsert = (contactId: string): RecordedSyncUpsert | null => {
    const cleanId = contactId.trim();
    if (!cleanId) {
      return null;
    }
    return syncUpserts.get(cleanId) ?? null;
  };

  const hasNewerSyncUpsert = (contactId: string, fetchToken: FenceToken): boolean => {
    const cleanId = contactId.trim();
    if (!cleanId) {
      return false;
    }
    const recorded = syncUpserts.get(cleanId);
    if (recorded !== undefined && fetchToken <= recorded.epoch) {
      return true;
    }
    if (syncUpsertEvictedFloorEpoch > 0 && fetchToken <= syncUpsertEvictedFloorEpoch) {
      return true;
    }
    return false;
  };

  const matchesLatestSyncUpsert = (
    contactId: string,
    addressBookId: string,
    etag: string | null,
  ): boolean => {
    const cleanId = contactId.trim();
    const cleanBookId = addressBookId.trim();
    const cleanEtag = nullableText(etag);
    if (!cleanId || !cleanBookId || cleanEtag === null) {
      return false;
    }
    const recorded = syncUpserts.get(cleanId);
    if (!recorded) {
      return false;
    }
    return recorded.addressBookId === cleanBookId && recorded.etag === cleanEtag;
  };

  const recordMoved = (contactId: string, movedAtIso: string): void => {
    const cleanId = contactId.trim();
    const cleanIso = movedAtIso.trim();
    if (!cleanId || !cleanIso) {
      return;
    }
    const existing = movedAtByContactId.get(cleanId);
    const effective = existing !== undefined && existing > cleanIso ? existing : cleanIso;
    movedAtByContactId.delete(cleanId);
    movedAtByContactId.set(cleanId, effective);
    while (movedAtByContactId.size > MAX_SYNC_STATE_ENTRIES) {
      const oldestKey = movedAtByContactId.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      movedAtByContactId.delete(oldestKey);
    }
  };

  const getMovedAt = (contactId: string): string | null => {
    const cleanId = contactId.trim();
    if (!cleanId) {
      return null;
    }
    return movedAtByContactId.get(cleanId) ?? null;
  };

  const recordGroupMembershipMutation = (groupId: string, epoch: FenceToken): void => {
    const cleanId = groupId.trim();
    if (!cleanId || !Number.isFinite(epoch) || epoch <= 0) {
      return;
    }
    const existing = groupMutationEpochs.get(cleanId);
    const effective = existing !== undefined && existing > epoch ? existing : epoch;
    groupMutationEpochs.delete(cleanId);
    groupMutationEpochs.set(cleanId, effective);
    while (groupMutationEpochs.size > MAX_SYNC_STATE_ENTRIES) {
      const oldest = groupMutationEpochs.entries().next();
      if (oldest.done) {
        break;
      }
      const [oldestKey, oldestEpoch] = oldest.value;
      groupMutationEpochs.delete(oldestKey);
      if (oldestEpoch > groupMutationEvictedFloorEpoch) {
        groupMutationEvictedFloorEpoch = oldestEpoch;
      }
    }
  };

  const hasNewerGroupMembershipMutation = (groupId: string, fetchToken: FenceToken): boolean => {
    const cleanId = groupId.trim();
    if (!cleanId) {
      return false;
    }
    const recorded = groupMutationEpochs.get(cleanId);
    if (recorded !== undefined && fetchToken <= recorded) {
      return true;
    }
    if (groupMutationEvictedFloorEpoch > 0 && fetchToken <= groupMutationEvictedFloorEpoch) {
      return true;
    }
    return false;
  };

  return {
    recordSyncUpsert,
    getSyncUpsert,
    hasNewerSyncUpsert,
    matchesLatestSyncUpsert,
    recordMoved,
    getMovedAt,
    recordGroupMembershipMutation,
    hasNewerGroupMembershipMutation,
  };
}

export interface ContactsReadFetchDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly onBackgroundError?: (error: unknown) => void;
  readonly indexInvalidation?: ContactsIndexInvalidationTracker;
  readonly syncState?: ContactsSyncStateTracker;
}

export interface DeleteAffectedIndexKeysOptions {
  readonly addressBookIds?: readonly string[];
  readonly groupIds?: readonly string[];
  readonly includeAll?: boolean;
  readonly dropAllIndexes?: boolean;
  readonly onIndexInvalidated?: () => void;
}

export interface EvictContactsInTxOptions {
  readonly contactIds: readonly string[];
  readonly fences: TombstoneFenceRegistry;
  readonly fenceEpoch?: FenceToken;
  readonly shouldFenceId?: (contactId: string) => boolean;
  readonly onIndexInvalidated?: () => void;
}

export interface EvictContactsInTxResult {
  readonly deletedIds: readonly string[];
  readonly bulkDeleted: number;
  readonly ftsDeleted: number;
  readonly recentItemsRemoved: number;
  readonly indexKeysDeleted: number;
}

interface RawContactCachedRow {
  readonly contact_id: string;
  readonly address_book_id: string;
  readonly display_name: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly group_ids_json: string;
  readonly summary_json: string;
  readonly detail_json: string | null;
  readonly etag: string | null;
  readonly cached_at: string;
  readonly [key: string]: unknown;
}

interface RawExistingBulkRow {
  readonly address_book_id: string;
  readonly group_ids_json: string;
  readonly detail_json: string | null;
  readonly etag: string | null;
  readonly [key: string]: unknown;
}

interface RawExistingSearchRow {
  readonly address_book_id: string;
  readonly group_ids_json: string;
  readonly emails_json: string;
  readonly phones_json: string;
  readonly etag: string | null;
  readonly [key: string]: unknown;
}

/* -------------------------------------------------------------------------- */
/* Pure Helpers & SQLite Encoding                                             */
/* -------------------------------------------------------------------------- */

export function contactsCachedIndexKey(
  scopeKey: string,
  sort: ContactSort,
  groupId: string | null,
): string {
  return `${CONTACTS_CACHED_INDEX_KEY_PREFIX}${scopeKey}:${sort}:${groupId ?? ''}`;
}

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function parseJsonStringArray(raw: string | null | undefined): string[] {
  const parsed = safeJsonParse<unknown>(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}

export function nullableText(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed ? trimmed : null;
}

export function dedupeIds(
  values: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function dedupeCaseInsensitive(
  values: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Escapes `\`, `%`, and `_` for SQLite `LIKE ? ESCAPE '\'` patterns so
 * underscore-bearing IDs (e.g. `ab_1` vs `abX1`) never act as wildcards.
 */
export function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export function buildContactSortKeys(
  displayName: string,
  firstName: string,
  lastName: string,
): { readonly sortFirst: string; readonly sortLast: string } {
  const firstPrimary = (firstName || displayName || lastName).toLowerCase();
  const firstSecondary = (lastName || displayName).toLowerCase();
  const lastPrimary = (lastName || displayName || firstName).toLowerCase();
  const lastSecondary = (firstName || displayName).toLowerCase();
  return {
    sortFirst: `${firstPrimary}\u0000${firstSecondary}`,
    sortLast: `${lastPrimary}\u0000${lastSecondary}`,
  };
}

export function resolveContactDisplayName(
  displayName: string | null | undefined,
  firstName: string | null | undefined,
  lastName: string | null | undefined,
): string {
  const explicit = (displayName ?? '').trim();
  if (explicit) {
    return explicit;
  }
  return [firstName ?? '', lastName ?? '']
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' ');
}

export function buildPhonesSearchText(phones: readonly string[]): string {
  if (phones.length === 0) {
    return '';
  }
  const parts: string[] = [];
  for (const phone of phones) {
    parts.push(phone);
    const allDigits = phone.replace(/\D+/g, '');
    if (allDigits && allDigits !== phone) {
      parts.push(allDigits);
    }
    // Also index local digits without a leading international calling code (e.g. "+1 (415) 555-0192" -> "4155550192").
    const strippedCountry = phone.replace(/^\+\d{1,3}[\s().-]+/, '');
    if (strippedCountry !== phone) {
      const localDigits = strippedCountry.replace(/\D+/g, '');
      if (localDigits && localDigits !== allDigits) {
        parts.push(localDigits);
      }
    }
  }
  return parts.join('\n');
}

export function toContactSummaryFromDetail(
  card: ContactDetail,
  etagOverride?: string | null,
): ContactSummary {
  const effectiveEtag = (etagOverride ?? '').trim() || card.etag || '';
  return {
    id: card.id,
    address_book_id: card.address_book_id,
    first_name: card.first_name,
    last_name: card.last_name,
    organization: card.organization,
    etag: effectiveEtag,
    ...(card.display_name !== undefined ? { display_name: card.display_name } : {}),
    ...(card.department !== undefined ? { department: card.department } : {}),
    ...(card.email !== undefined ? { email: card.email } : {}),
    ...(card.middle_name !== undefined ? { middle_name: card.middle_name } : {}),
    ...(card.name_prefix !== undefined ? { name_prefix: card.name_prefix } : {}),
    ...(card.name_suffix !== undefined ? { name_suffix: card.name_suffix } : {}),
    ...(card.phone !== undefined ? { phone: card.phone } : {}),
    ...(card.photo_url !== undefined ? { photo_url: card.photo_url } : {}),
  };
}

function isAddressBookArray(value: unknown): value is AddressBook[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => isPlainRecord(entry) && typeof entry.id === 'string')
  );
}

function isGroupsByBookRecord(value: unknown): value is Record<string, GroupSummary[]> {
  if (!isPlainRecord(value)) {
    return false;
  }
  for (const list of Object.values(value)) {
    if (!Array.isArray(list)) {
      return false;
    }
  }
  return true;
}

function isContactsIndexValue(value: unknown): value is ContactsIndex {
  return (
    isPlainRecord(value) && typeof value.total_count === 'number' && Array.isArray(value.sections)
  );
}

export const ADDRESS_BOOKS_ENVELOPE_OPTIONS: ReadCacheValueEnvelopeOptions<AddressBook[]> = {
  validate: isAddressBookArray,
  fromLegacy: (raw) => {
    if (isPlainRecord(raw) && 'books' in raw && isAddressBookArray(raw.books)) {
      return {
        value: raw.books,
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    return undefined;
  },
};

export const CONTACT_GROUPS_ENVELOPE_OPTIONS: ReadCacheValueEnvelopeOptions<
  Record<string, GroupSummary[]>
> = {
  validate: isGroupsByBookRecord,
  fromLegacy: (raw) => {
    if (isPlainRecord(raw) && 'groupsByBook' in raw && isGroupsByBookRecord(raw.groupsByBook)) {
      return {
        value: raw.groupsByBook,
        cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
      };
    }
    return undefined;
  },
};

export const CONTACTS_INDEX_ENVELOPE_OPTIONS: ReadCacheValueEnvelopeOptions<ContactsIndex> = {
  validate: isContactsIndexValue,
};

function mapContactCachedRow(row: RawContactCachedRow): CachedContactRecord | null {
  const summary = safeJsonParse<ContactSummary>(row.summary_json);
  if (!summary || !isPlainRecord(summary) || typeof summary.id !== 'string') {
    return null;
  }
  const rawDetail = safeJsonParse<unknown>(row.detail_json);
  const detail: ContactDetailResult | null =
    isPlainRecord(rawDetail) && isPlainRecord(rawDetail.card) && typeof rawDetail.etag === 'string'
      ? (rawDetail as unknown as ContactDetailResult)
      : null;

  return {
    contactId: row.contact_id,
    addressBookId: row.address_book_id,
    displayName: row.display_name,
    firstName: row.first_name,
    lastName: row.last_name,
    groupIds: parseJsonStringArray(row.group_ids_json),
    summary,
    detail,
    etag: row.etag ?? null,
    cachedAt: row.cached_at,
  };
}

function createAbortError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function extractLatestSeq(response: Response | undefined): bigint | undefined {
  return parseLatestSeq(response?.headers?.get(LATEST_SEQ_HEADER));
}

export function mergePageLatestSeq(
  currentMin: bigint | undefined,
  nextSeq: bigint | undefined,
): bigint | undefined {
  if (nextSeq === undefined) {
    return currentMin;
  }
  if (currentMin === undefined) {
    return nextSeq;
  }
  return nextSeq < currentMin ? nextSeq : currentMin;
}

export function formatLatestSeq(seq: bigint | undefined): string | null {
  return seq !== undefined ? seq.toString() : null;
}

function selectApiClient(
  deps: ContactsReadFetchDeps,
  clientMode: ContactsStoreApiClientMode | undefined,
): OutpostApiClient {
  return clientMode === 'background' ? deps.backgroundApiClient : deps.apiClient;
}

function resolveWritePriority(
  options: ContactsStoreFetchOptions | undefined,
  defaultForegroundPriority: CacheOperationPriority = 'background',
): CacheOperationPriority {
  if (options?.priority) {
    return options.priority;
  }
  return options?.client === 'background' ? 'background' : defaultForegroundPriority;
}

function normalizeGroupsMapForBooks(
  rawMap: Readonly<Record<string, readonly GroupSummary[]>>,
  books?: readonly AddressBook[],
): Record<string, GroupSummary[]> {
  const out: Record<string, GroupSummary[]> = {};
  if (books && books.length > 0) {
    for (const book of books) {
      const list = rawMap[book.id];
      out[book.id] = Array.isArray(list) ? [...list] : [];
    }
    return out;
  }
  for (const [bookId, list] of Object.entries(rawMap)) {
    if (Array.isArray(list)) {
      out[bookId] = [...list];
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Shared Transaction Helpers (reused by #1727 projections & sync delegate)   */
/* -------------------------------------------------------------------------- */

export async function readCachedAddressBooksEnvelopeTx(
  db: SqliteQueryExecutor,
): Promise<AddressBook[] | null> {
  const envelope = await readCacheValueEnvelopeTx<AddressBook[]>(
    db,
    CONTACTS_CACHED_ADDRESS_BOOKS_KEY,
    ADDRESS_BOOKS_ENVELOPE_OPTIONS,
  );
  return envelope ? [...envelope.value] : null;
}

export async function readCachedGroupsEnvelopeTx(
  db: SqliteQueryExecutor,
): Promise<Record<string, GroupSummary[]> | null> {
  const envelope = await readCacheValueEnvelopeTx<Record<string, GroupSummary[]>>(
    db,
    CONTACTS_CACHED_GROUPS_KEY,
    CONTACT_GROUPS_ENVELOPE_OPTIONS,
  );
  return envelope ? normalizeGroupsMapForBooks(envelope.value) : null;
}

/**
 * Deletes stale `contacts:cached:index:*` entries from `cache_values` inside an
 * open transaction using escaped SQL `LIKE` (`\` escapes `\`, `%`, `_`).
 */
export async function deleteAffectedCachedIndexKeysTx(
  tx: SqliteTransaction,
  options: DeleteAffectedIndexKeysOptions,
): Promise<number> {
  options.onIndexInvalidated?.();
  let deleted = 0;

  if (options.dropAllIndexes) {
    const res = await tx.run("DELETE FROM cache_values WHERE key LIKE ? ESCAPE '\\'", [
      `${escapeSqlLikePattern(CONTACTS_CACHED_INDEX_KEY_PREFIX)}%`,
    ]);
    return res.changes;
  }

  if (options.includeAll) {
    const res = await tx.run("DELETE FROM cache_values WHERE key LIKE ? ESCAPE '\\'", [
      `${escapeSqlLikePattern(`${CONTACTS_CACHED_INDEX_KEY_PREFIX}all:`)}%`,
    ]);
    deleted += res.changes;
  }

  const bookIds = dedupeIds(options.addressBookIds);
  for (const bookId of bookIds) {
    const res = await tx.run("DELETE FROM cache_values WHERE key LIKE ? ESCAPE '\\'", [
      `${escapeSqlLikePattern(`${CONTACTS_CACHED_INDEX_KEY_PREFIX}${bookId}:`)}%`,
    ]);
    deleted += res.changes;
  }

  const groupIds = dedupeIds(options.groupIds);
  const escapedPrefix = escapeSqlLikePattern(CONTACTS_CACHED_INDEX_KEY_PREFIX);
  for (const groupId of groupIds) {
    const escapedGroup = escapeSqlLikePattern(groupId);
    const resFirst = await tx.run("DELETE FROM cache_values WHERE key LIKE ? ESCAPE '\\'", [
      `${escapedPrefix}%:first:${escapedGroup}`,
    ]);
    const resLast = await tx.run("DELETE FROM cache_values WHERE key LIKE ? ESCAPE '\\'", [
      `${escapedPrefix}%:last:${escapedGroup}`,
    ]);
    deleted += resFirst.changes + resLast.changes;
  }

  return deleted;
}

/**
 * Checks inside an open SQLite transaction whether an incoming Contact payload
 * captured at `fetchToken` is stale because a newer delta-sync `contact`
 * `upsert` landed afterward with a different `(address_book_id, etag)`.
 *
 * Allows same-version commits (e.g., echo-first creates, Undo restores, or
 * fetches that already observed the synced version) while blocking pre-move
 * or older-ETag snapshots from regressing synced rows or wiping `detail_json`.
 */
export async function isStaleAfterSyncUpsertTx(
  tx: SqliteTransaction,
  syncState: ContactsSyncStateTracker | undefined,
  contactId: string,
  addressBookId: string,
  incomingEtag: string | null | undefined,
  fetchToken: FenceToken,
): Promise<boolean> {
  if (!syncState?.hasNewerSyncUpsert(contactId, fetchToken)) {
    return false;
  }
  const cleanContactId = contactId.trim();
  const cleanBookId = addressBookId.trim();
  const cleanIncomingEtag = nullableText(incomingEtag);
  if (!cleanContactId || !cleanBookId || cleanIncomingEtag === null) {
    return true;
  }
  const existingBulk = await tx.getFirst<{
    readonly address_book_id: string;
    readonly etag: string | null;
  }>('SELECT address_book_id, etag FROM contacts_cached_items WHERE contact_id = ?', [
    cleanContactId,
  ]);
  const matchesSyncedVersion =
    existingBulk !== null
      ? existingBulk.address_book_id === cleanBookId && existingBulk.etag === cleanIncomingEtag
      : syncState.matchesLatestSyncUpsert(cleanContactId, cleanBookId, cleanIncomingEtag);
  return !matchesSyncedVersion;
}

async function upsertContactBulkRowTx(
  tx: SqliteTransaction,
  item: {
    readonly contactId: string;
    readonly addressBookId: string;
    readonly displayName: string;
    readonly firstName: string;
    readonly lastName: string;
    readonly sortFirst: string;
    readonly sortLast: string;
    readonly groupIds: readonly string[];
    readonly summary: ContactSummary;
    readonly detailJson: string | null;
    readonly etag: string | null;
    readonly cachedAt: string;
  },
): Promise<void> {
  await tx.run(
    `INSERT INTO contacts_cached_items (
      contact_id,
      address_book_id,
      display_name,
      first_name,
      last_name,
      sort_first,
      sort_last,
      group_ids_json,
      summary_json,
      detail_json,
      etag,
      cached_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(contact_id) DO UPDATE SET
      address_book_id = excluded.address_book_id,
      display_name = excluded.display_name,
      first_name = excluded.first_name,
      last_name = excluded.last_name,
      sort_first = excluded.sort_first,
      sort_last = excluded.sort_last,
      group_ids_json = excluded.group_ids_json,
      summary_json = excluded.summary_json,
      detail_json = excluded.detail_json,
      etag = excluded.etag,
      cached_at = excluded.cached_at`,
    [
      item.contactId,
      item.addressBookId,
      item.displayName,
      item.firstName,
      item.lastName,
      item.sortFirst,
      item.sortLast,
      JSON.stringify(item.groupIds),
      JSON.stringify(item.summary),
      item.detailJson,
      item.etag,
      item.cachedAt,
    ],
  );
}

async function upsertContactSearchRowTx(
  tx: SqliteTransaction,
  item: {
    readonly contactId: string;
    readonly addressBookId: string;
    readonly groupIds: readonly string[];
    readonly displayName: string;
    readonly firstName: string;
    readonly lastName: string;
    readonly organization: string;
    readonly emails: readonly string[];
    readonly phones: readonly string[];
    readonly etag: string | null;
    readonly indexedAt: string;
  },
): Promise<void> {
  const emailsText = item.emails.join('\n');
  const phonesText = buildPhonesSearchText(item.phones);

  await tx.run(
    `INSERT INTO contacts_search_items (
      contact_id,
      address_book_id,
      group_ids_json,
      display_name,
      first_name,
      last_name,
      organization,
      emails_json,
      emails_text,
      phones_json,
      phones_text,
      etag,
      indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(contact_id) DO UPDATE SET
      address_book_id = excluded.address_book_id,
      group_ids_json = excluded.group_ids_json,
      display_name = excluded.display_name,
      first_name = excluded.first_name,
      last_name = excluded.last_name,
      organization = excluded.organization,
      emails_json = excluded.emails_json,
      emails_text = excluded.emails_text,
      phones_json = excluded.phones_json,
      phones_text = excluded.phones_text,
      etag = excluded.etag,
      indexed_at = excluded.indexed_at`,
    [
      item.contactId,
      item.addressBookId,
      JSON.stringify(item.groupIds),
      item.displayName,
      item.firstName,
      item.lastName,
      item.organization,
      JSON.stringify(item.emails),
      emailsText,
      JSON.stringify(item.phones),
      phonesText,
      item.etag,
      item.indexedAt,
    ],
  );
}

/**
 * Atomically upserts Contact summaries into both `contacts_cached_items` and
 * `contacts_search_items` inside one transaction:
 * - Preserves existing `detail_json` and richer secondary emails/phones when
 *   `(address_book_id, etag)` matches (with non-null `etag`).
 * - Invalidates `detail_json` and replaces search fields on ETag change or
 *   `address_book_id` change.
 * - Resets `group_ids_json` whenever `address_book_id` changes.
 * - Merges `contextGroupId` into `group_ids_json` on same-book group fetches
 *   without clobbering other group memberships.
 */
export async function upsertContactSummariesInTx(
  tx: SqliteTransaction,
  items: readonly ContactSummary[],
  options: { readonly now: string; readonly contextGroupId?: string | null },
): Promise<readonly string[]> {
  const contextGroupId = nullableText(options.contextGroupId);
  const writtenIds: string[] = [];

  for (const item of items) {
    const contactId = item.id.trim();
    const addressBookId = item.address_book_id.trim();
    if (!contactId || !addressBookId) {
      continue;
    }

    const incomingEtag = nullableText(item.etag);
    const existingBulk = await tx.getFirst<RawExistingBulkRow>(
      `SELECT address_book_id, group_ids_json, detail_json, etag
       FROM contacts_cached_items
       WHERE contact_id = ?`,
      [contactId],
    );
    const existingSearch = await tx.getFirst<RawExistingSearchRow>(
      `SELECT address_book_id, group_ids_json, emails_json, phones_json, etag
       FROM contacts_search_items
       WHERE contact_id = ?`,
      [contactId],
    );

    const sameBulkBook = existingBulk !== null && existingBulk.address_book_id === addressBookId;
    const sameBulkVersion =
      sameBulkBook &&
      incomingEtag !== null &&
      existingBulk.etag !== null &&
      existingBulk.etag === incomingEtag;

    const sameSearchBook =
      existingSearch !== null && existingSearch.address_book_id === addressBookId;
    const sameSearchVersion =
      sameSearchBook &&
      incomingEtag !== null &&
      existingSearch.etag !== null &&
      existingSearch.etag === incomingEtag;

    const baseGroups = dedupeIds([
      ...(sameBulkBook ? parseJsonStringArray(existingBulk.group_ids_json) : []),
      ...(sameSearchBook ? parseJsonStringArray(existingSearch.group_ids_json) : []),
    ]);
    const groupIds = contextGroupId ? dedupeIds([...baseGroups, contextGroupId]) : baseGroups;

    const detailJson = sameBulkVersion ? existingBulk.detail_json : null;

    const summaryEmails = dedupeCaseInsensitive([item.email]);
    const summaryPhones = dedupeCaseInsensitive([item.phone]);
    const emails = sameSearchVersion
      ? dedupeCaseInsensitive([
          ...summaryEmails,
          ...parseJsonStringArray(existingSearch.emails_json),
        ])
      : summaryEmails;
    const phones = sameSearchVersion
      ? dedupeCaseInsensitive([
          ...summaryPhones,
          ...parseJsonStringArray(existingSearch.phones_json),
        ])
      : summaryPhones;

    const displayNameBulk = (item.display_name ?? '').trim();
    const firstName = (item.first_name ?? '').trim();
    const lastName = (item.last_name ?? '').trim();
    const { sortFirst, sortLast } = buildContactSortKeys(displayNameBulk, firstName, lastName);
    const displayNameSearch = resolveContactDisplayName(item.display_name, firstName, lastName);
    const organization = (item.organization ?? '').trim();

    await upsertContactBulkRowTx(tx, {
      contactId,
      addressBookId,
      displayName: displayNameBulk,
      firstName,
      lastName,
      sortFirst,
      sortLast,
      groupIds,
      summary: item,
      detailJson,
      etag: incomingEtag,
      cachedAt: options.now,
    });

    await upsertContactSearchRowTx(tx, {
      contactId,
      addressBookId,
      groupIds,
      displayName: displayNameSearch,
      firstName,
      lastName,
      organization,
      emails,
      phones,
      etag: incomingEtag,
      indexedAt: options.now,
    });

    writtenIds.push(contactId);
  }

  return writtenIds;
}

/**
 * Atomically upserts full Contact detail (including secondary emails/phones)
 * across both `contacts_cached_items` and `contacts_search_items`, preserving
 * `group_ids_json` on same-book writes and resetting it whenever
 * `address_book_id` changes.
 */
export async function upsertContactDetailInTx(
  tx: SqliteTransaction,
  card: ContactDetail,
  etag: string,
  options: { readonly now: string; readonly groupIds?: readonly string[] },
): Promise<{ readonly previousAddressBookId: string | null }> {
  const contactId = card.id.trim();
  const addressBookId = card.address_book_id.trim();
  if (!contactId || !addressBookId) {
    return { previousAddressBookId: null };
  }

  const existingBulk = await tx.getFirst<{
    readonly address_book_id: string;
    readonly group_ids_json: string;
  }>('SELECT address_book_id, group_ids_json FROM contacts_cached_items WHERE contact_id = ?', [
    contactId,
  ]);
  const existingSearch = await tx.getFirst<{
    readonly address_book_id: string;
    readonly group_ids_json: string;
  }>('SELECT address_book_id, group_ids_json FROM contacts_search_items WHERE contact_id = ?', [
    contactId,
  ]);

  let groupIds: string[];
  if (options.groupIds !== undefined) {
    groupIds = dedupeIds(options.groupIds);
  } else {
    const sameBulkBook = existingBulk !== null && existingBulk.address_book_id === addressBookId;
    const sameSearchBook =
      existingSearch !== null && existingSearch.address_book_id === addressBookId;
    groupIds = dedupeIds([
      ...(sameBulkBook ? parseJsonStringArray(existingBulk.group_ids_json) : []),
      ...(sameSearchBook ? parseJsonStringArray(existingSearch.group_ids_json) : []),
    ]);
  }

  const detailEmails: string[] = [];
  const detailPhones: string[] = [];
  for (const field of card.details ?? []) {
    const kind = field.kind.trim().toUpperCase();
    if (kind === 'EMAIL') {
      detailEmails.push(field.value);
    } else if (kind === 'TEL') {
      detailPhones.push(field.value);
    }
  }
  const emails = dedupeCaseInsensitive([...detailEmails, card.email]);
  const phones = dedupeCaseInsensitive([...detailPhones, card.phone]);

  const effectiveEtag = nullableText(etag) ?? nullableText(card.etag);
  const summary = toContactSummaryFromDetail(card, etag);
  const detailPayload: ContactDetailResult = { card, etag };

  const displayNameBulk = (card.display_name ?? '').trim();
  const firstName = (card.first_name ?? '').trim();
  const lastName = (card.last_name ?? '').trim();
  const { sortFirst, sortLast } = buildContactSortKeys(displayNameBulk, firstName, lastName);
  const displayNameSearch = resolveContactDisplayName(card.display_name, firstName, lastName);
  const organization = (card.organization ?? '').trim();

  await upsertContactBulkRowTx(tx, {
    contactId,
    addressBookId,
    displayName: displayNameBulk,
    firstName,
    lastName,
    sortFirst,
    sortLast,
    groupIds,
    summary,
    detailJson: JSON.stringify(detailPayload),
    etag: effectiveEtag,
    cachedAt: options.now,
  });

  await upsertContactSearchRowTx(tx, {
    contactId,
    addressBookId,
    groupIds,
    displayName: displayNameSearch,
    firstName,
    lastName,
    organization,
    emails,
    phones,
    etag: effectiveEtag,
    indexedAt: options.now,
  });

  const previousAddressBookId =
    existingBulk?.address_book_id ?? existingSearch?.address_book_id ?? null;
  return { previousAddressBookId };
}

/**
 * Atomically evicts Contacts inside one transaction:
 * 1. Discovers affected `address_book_id`s across bulk UNION FTS5.
 * 2. Fences discovered/target IDs at `fenceEpoch` (when provided).
 * 3. Deletes `recent_opened_items` STRICTLY BEFORE deleting bulk + FTS5 rows.
 * 4. Deletes rows from `contacts_cached_items` and `contacts_search_items`.
 * 5. Drops affected `contacts:cached:index:*` keys via escaped `LIKE`.
 */
export async function evictContactsInTx(
  tx: SqliteTransaction,
  options: EvictContactsInTxOptions,
): Promise<EvictContactsInTxResult> {
  const cleanIds = dedupeIds(options.contactIds);
  if (cleanIds.length === 0) {
    return {
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }

  const foundIds = new Set<string>();
  const affectedBookIds = new Set<string>();
  for (let i = 0; i < cleanIds.length; i += SQL_IN_CHUNK_LIMIT) {
    const slice = cleanIds.slice(i, i + SQL_IN_CHUNK_LIMIT);
    const placeholders = slice.map(() => '?').join(', ');

    const rows = await tx.getAll<{
      readonly contact_id: string;
      readonly address_book_id: string;
    }>(
      `SELECT contact_id, address_book_id FROM contacts_cached_items WHERE contact_id IN (${placeholders})
       UNION
       SELECT contact_id, address_book_id FROM contacts_search_items WHERE contact_id IN (${placeholders})`,
      [...slice, ...slice],
    );
    for (const row of rows) {
      if (row.contact_id.trim()) {
        foundIds.add(row.contact_id.trim());
      }
      if (row.address_book_id.trim()) {
        affectedBookIds.add(row.address_book_id.trim());
      }
    }
  }

  if (options.fenceEpoch !== undefined && options.fenceEpoch > 0) {
    const idsToFence = options.shouldFenceId
      ? cleanIds.filter((id) => options.shouldFenceId!(id))
      : cleanIds;
    if (idsToFence.length > 0) {
      options.fences.fenceIds('contacts', idsToFence, { atEpoch: options.fenceEpoch });
    }
  }

  let recentItemsRemoved = 0;
  let bulkDeleted = 0;
  let ftsDeleted = 0;

  for (let i = 0; i < cleanIds.length; i += SQL_IN_CHUNK_LIMIT) {
    const slice = cleanIds.slice(i, i + SQL_IN_CHUNK_LIMIT);
    const placeholders = slice.map(() => '?').join(', ');

    const rec = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'contacts' AND item_id IN (${placeholders})`,
      slice,
    );
    recentItemsRemoved += rec.changes;

    const delBulk = await tx.run(
      `DELETE FROM contacts_cached_items WHERE contact_id IN (${placeholders})`,
      slice,
    );
    bulkDeleted += delBulk.changes;

    const delFts = await tx.run(
      `DELETE FROM contacts_search_items WHERE contact_id IN (${placeholders})`,
      slice,
    );
    ftsDeleted += delFts.changes;
  }

  // Fall back to dropping all cached indexes whenever ANY requested ID had no
  // local row to reveal its Address Book (prevents leaving an uncached book's
  // index stale when evicting `[cachedId, uncachedId]`).
  const hasUnknownBook = foundIds.size < cleanIds.length || affectedBookIds.size === 0;
  const indexKeysDeleted = await deleteAffectedCachedIndexKeysTx(
    tx,
    hasUnknownBook
      ? {
          dropAllIndexes: true,
          onIndexInvalidated: options.onIndexInvalidated,
        }
      : {
          includeAll: true,
          addressBookIds: [...affectedBookIds],
          onIndexInvalidated: options.onIndexInvalidated,
        },
  );

  return {
    deletedIds: cleanIds.filter((id) => foundIds.has(id)),
    bulkDeleted,
    ftsDeleted,
    recentItemsRemoved,
    indexKeysDeleted,
  };
}

/* -------------------------------------------------------------------------- */
/* Local Frame-1 SQLite Reads                                                 */
/* -------------------------------------------------------------------------- */

export async function readAddressBooksFromStore(
  deps: Pick<ContactsReadFetchDeps, 'core'>,
): Promise<AddressBook[]> {
  const envelope = await readCacheValueEnvelope<AddressBook[]>(
    deps.core.cache,
    CONTACTS_CACHED_ADDRESS_BOOKS_KEY,
    ADDRESS_BOOKS_ENVELOPE_OPTIONS,
  );
  return envelope ? [...envelope.value] : [];
}

export async function readGroupsIfPresentFromStore(
  deps: Pick<ContactsReadFetchDeps, 'core'>,
  books?: readonly AddressBook[],
): Promise<Record<string, GroupSummary[]> | null> {
  const envelope = await readCacheValueEnvelope<Record<string, GroupSummary[]>>(
    deps.core.cache,
    CONTACTS_CACHED_GROUPS_KEY,
    CONTACT_GROUPS_ENVELOPE_OPTIONS,
  );
  if (!envelope) {
    return null;
  }
  return normalizeGroupsMapForBooks(envelope.value, books);
}

export async function readGroupsFromStore(
  deps: Pick<ContactsReadFetchDeps, 'core'>,
  books?: readonly AddressBook[],
): Promise<Record<string, GroupSummary[]>> {
  const present = await readGroupsIfPresentFromStore(deps, books);
  if (present) {
    return present;
  }
  const out: Record<string, GroupSummary[]> = {};
  if (books && books.length > 0) {
    for (const book of books) {
      out[book.id] = [];
    }
  }
  return out;
}

async function queryRawCachedContactRowsInDb(
  db: SqliteQueryExecutor,
  options: {
    readonly scope: ContactsActiveScope;
    readonly sort: ContactSort;
    readonly limit?: number;
    readonly offset?: number;
  },
): Promise<RawContactCachedRow[]> {
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (options.scope.kind !== 'all') {
    whereClauses.push('address_book_id = ?');
    params.push(options.scope.bookId);
  }
  if (options.scope.kind === 'group') {
    whereClauses.push(
      'json_valid(group_ids_json) AND EXISTS (SELECT 1 FROM json_each(group_ids_json) WHERE json_each.value = ?)',
    );
    params.push(options.scope.groupId);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const sortCol = options.sort === 'last' ? 'sort_last' : 'sort_first';

  let limitSql = '';
  if (options.limit !== undefined && Number.isFinite(options.limit)) {
    const safeLimit = Math.max(0, Math.floor(options.limit));
    const safeOffset =
      options.offset !== undefined && Number.isFinite(options.offset) && options.offset > 0
        ? Math.floor(options.offset)
        : 0;
    limitSql = 'LIMIT ? OFFSET ?';
    params.push(safeLimit, safeOffset);
  }

  return db.getAll<RawContactCachedRow>(
    `SELECT contact_id, address_book_id, display_name, first_name, last_name,
            group_ids_json, summary_json, detail_json, etag, cached_at
     FROM contacts_cached_items
     ${whereSql}
     ORDER BY ${sortCol} ASC, contact_id ASC
     ${limitSql}`,
    params,
  );
}

export async function readContactsIndexFromStore(
  deps: Pick<ContactsReadFetchDeps, 'core'>,
  options: ReadContactsIndexOptions,
): Promise<ContactsIndex> {
  const scopeKey = options.scope.kind === 'all' ? 'all' : options.scope.bookId;
  const groupId = options.scope.kind === 'group' ? options.scope.groupId : null;
  const envelope = await readCacheValueEnvelope<ContactsIndex>(
    deps.core.cache,
    contactsCachedIndexKey(scopeKey, options.sort, groupId),
    CONTACTS_INDEX_ENVELOPE_OPTIONS,
  );
  if (envelope) {
    return envelope.value;
  }

  const rawRows = await deps.core.cache
    .withDatabase((db) =>
      queryRawCachedContactRowsInDb(db, {
        scope: options.scope,
        sort: options.sort,
      }),
    )
    .catch(() => [] as RawContactCachedRow[]);

  const counts = new Map<string, number>();
  const firstOffset = new Map<string, number>();
  let totalCount = 0;
  for (let i = 0; i < rawRows.length; i += 1) {
    const mapped = mapContactCachedRow(rawRows[i]!);
    if (!mapped) {
      continue;
    }
    const letter = getContactBucketLetter(mapped.summary, options.sort);
    counts.set(letter, (counts.get(letter) ?? 0) + 1);
    if (!firstOffset.has(letter)) {
      firstOffset.set(letter, i);
    }
    totalCount += 1;
  }

  const sections: ContactIndexSection[] = [];
  for (const letter of ALPHABET_LETTERS) {
    const count = counts.get(letter);
    const offset = firstOffset.get(letter);
    if (count && count > 0 && offset !== undefined) {
      sections.push({
        letter,
        count,
        offset,
        start_cursor: encodeLocalCacheCursor(offset),
      });
    }
  }

  return { total_count: totalCount, sections };
}

export async function readContactsPageFromStore(
  deps: Pick<ContactsReadFetchDeps, 'core'>,
  options: ReadContactsPageOptions,
): Promise<ContactPageResult> {
  const rawLimit = options.limit ?? CONTACTS_PAGE_SIZE;
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : CONTACTS_PAGE_SIZE;
  if (limit <= 0) {
    return { items: [], next_cursor: null, has_more: false };
  }

  const rawCursor = typeof options.cursor === 'string' ? options.cursor : null;
  let offset = 0;
  if (rawCursor && isLocalCacheCursor(rawCursor)) {
    offset = decodeLocalCacheCursor(rawCursor) ?? 0;
  } else if (rawCursor && rawCursor.trim().length > 0) {
    const index = await readContactsIndexFromStore(deps, {
      scope: options.scope,
      sort: options.sort,
    }).catch(() => null);
    const matchedSection = index?.sections.find((section) => section.start_cursor === rawCursor);
    if (matchedSection && Number.isFinite(matchedSection.offset) && matchedSection.offset >= 0) {
      offset = Math.floor(matchedSection.offset);
    } else if (
      options.loadedItemCount !== undefined &&
      Number.isFinite(options.loadedItemCount) &&
      options.loadedItemCount > 0
    ) {
      offset = Math.floor(options.loadedItemCount);
    } else if (options.requireExactAnchorMatch) {
      return { items: [], next_cursor: null, has_more: false };
    }
  }

  const rawRows = await deps.core.cache
    .withDatabase((db) =>
      queryRawCachedContactRowsInDb(db, {
        scope: options.scope,
        sort: options.sort,
        limit: limit + 1,
        offset,
      }),
    )
    .catch(() => [] as RawContactCachedRow[]);

  const hasMore = rawRows.length > limit;
  const pageRawRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const items: ContactSummary[] = [];
  for (const row of pageRawRows) {
    const mapped = mapContactCachedRow(row);
    if (mapped) {
      items.push(mapped.summary);
    }
  }
  return {
    items,
    has_more: hasMore,
    next_cursor: hasMore ? encodeLocalCacheCursor(offset + pageRawRows.length) : null,
  };
}

export async function readContactFromStore(
  deps: Pick<ContactsReadFetchDeps, 'core'>,
  contactId: string,
): Promise<CachedContactRecord | null> {
  const trimmed = contactId.trim();
  if (!trimmed) {
    return null;
  }
  return deps.core.cache
    .withDatabase(async (db) => {
      const row = await db.getFirst<RawContactCachedRow>(
        `SELECT contact_id, address_book_id, display_name, first_name, last_name,
                group_ids_json, summary_json, detail_json, etag, cached_at
         FROM contacts_cached_items
         WHERE contact_id = ?`,
        [trimmed],
      );
      return row ? mapContactCachedRow(row) : null;
    })
    .catch(() => null);
}

/* -------------------------------------------------------------------------- */
/* Instance Fetch-and-Cache Operations                                        */
/* -------------------------------------------------------------------------- */

export type PersistCacheWriteResult<T> =
  | { readonly kind: 'scheduled' }
  | { readonly kind: 'completed'; readonly outcome: StoreWriteOutcome<T> }
  | { readonly kind: 'error'; readonly error: unknown };

export interface ContactsCacheWriteStepStatus {
  readonly committed: boolean;
  readonly skipReason?: StoreWriteSkipReason;
}

/**
 * Schedules or awaits a local cache write while containing non-disk-full SQLite
 * errors so live server responses and caller projections are never rejected by
 * transient local cache write failures.
 */
export async function persistCacheWriteSafely<T = void>(
  deps: Pick<ContactsReadFetchDeps, 'core' | 'onBackgroundError'>,
  laneKey: string,
  background: boolean | undefined,
  task: (scope: StoreWriteLaneScope) => Promise<T>,
  opOptions: StoreWriteBaseOptions,
): Promise<PersistCacheWriteResult<T>> {
  const { queue } = deps.core;
  if (background) {
    queue.schedule(laneKey, task, opOptions);
    return { kind: 'scheduled' };
  }
  try {
    const outcome = await queue.enqueue(laneKey, task, opOptions);
    return { kind: 'completed', outcome };
  } catch (error) {
    deps.onBackgroundError?.(error);
    return { kind: 'error', error };
  }
}

export function resolvePersistedWriteStatus(
  persisted: PersistCacheWriteResult<ContactsCacheWriteStepStatus>,
): {
  readonly cacheCommitted: boolean;
  readonly cacheWriteOutcome: ContactsStoreCacheWriteOutcome;
} {
  if (persisted.kind === 'scheduled') {
    return { cacheCommitted: false, cacheWriteOutcome: 'scheduled' };
  }
  if (persisted.kind === 'error') {
    return { cacheCommitted: false, cacheWriteOutcome: 'failed' };
  }
  if (!persisted.outcome.ok) {
    return { cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }
  if (persisted.outcome.value.committed) {
    return { cacheCommitted: true, cacheWriteOutcome: 'committed' };
  }
  return { cacheCommitted: false, cacheWriteOutcome: 'skipped' };
}

export async function fetchAddressBooksInStore(
  deps: ContactsReadFetchDeps,
  options?: FetchAddressBooksOptions,
): Promise<ContactsStoreFetchResult<AddressBook[]>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const fetchToken = fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options?.client);

  const all: AddressBook[] = [];
  let cursor: string | undefined;
  let minSeq: bigint | undefined;

  for (let pageCount = 0; pageCount < MAX_PAGINATION_PAGES; pageCount += 1) {
    const res = await apiClient.GET('/api/v1/address-books', {
      signal: options?.signal,
      params: { query: { limit: PAGINATION_LIMIT, ...(cursor ? { cursor } : {}) } },
    });
    const data = requireData(res);
    minSeq = mergePageLatestSeq(minSeq, extractLatestSeq(res.response));
    if (data.items) {
      all.push(...data.items);
    }
    if (!data.has_more || !data.next_cursor) {
      break;
    }
    cursor = data.next_cursor;
  }

  const latestSeq = formatLatestSeq(minSeq);
  if (options?.signal?.aborted) {
    return { data: all, latestSeq, cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }

  const now = options?.now ?? new Date().toISOString();
  const persisted = await persistCacheWriteSafely<ContactsCacheWriteStepStatus>(
    deps,
    'contacts:address-books',
    options?.backgroundCacheWrite,
    async (scope) => {
      let committedBookIds: string[] = [];
      const outcome = await scope.runTransaction(async (tx) => {
        const unfencedBooks = all.filter(
          (book) => !fences.isIdFenced('contacts', book.id, fetchToken),
        );
        // If server returned books and every single one was dropped by fences,
        // skip committing so a fence-table floor overflow never wipes cached books.
        if (all.length > 0 && unfencedBooks.length === 0) {
          committedBookIds = [];
          return false;
        }
        await writeCacheValueEnvelopeTx(tx, CONTACTS_CACHED_ADDRESS_BOOKS_KEY, unfencedBooks, {
          now,
        });
        committedBookIds = unfencedBooks.map((book) => book.id);
        return true;
      });
      if (!outcome.ok) {
        return { committed: false, skipReason: outcome.reason };
      }
      if (!outcome.value) {
        return { committed: false };
      }
      for (const bookId of committedBookIds) {
        fences.supersedeId('contacts', bookId, fetchToken);
      }
      return { committed: true };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  return { data: all, latestSeq, ...resolvePersistedWriteStatus(persisted) };
}

async function fetchAddressBookGroupsPages(
  apiClient: OutpostApiClient,
  bookId: string,
  signal?: AbortSignal,
): Promise<{ readonly groups: GroupSummary[]; readonly minSeq: bigint | undefined }> {
  const all: GroupSummary[] = [];
  let cursor: string | undefined;
  let minSeq: bigint | undefined;

  for (let pageCount = 0; pageCount < MAX_PAGINATION_PAGES; pageCount += 1) {
    const res = await apiClient.GET('/api/v1/address-books/{id}/groups', {
      signal,
      params: {
        path: { id: bookId },
        query: { limit: PAGINATION_LIMIT, ...(cursor ? { cursor } : {}) },
      },
    });
    const data = requireData(res);
    minSeq = mergePageLatestSeq(minSeq, extractLatestSeq(res.response));
    if (data.items) {
      all.push(...data.items);
    }
    if (!data.has_more || !data.next_cursor) {
      break;
    }
    cursor = data.next_cursor;
  }

  return { groups: all, minSeq };
}

export async function fetchGroupsInStore(
  deps: ContactsReadFetchDeps,
  books: readonly AddressBook[],
  options?: FetchContactGroupsOptions,
): Promise<ContactsStoreFetchResult<FetchContactGroupsData>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const fetchToken = fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options?.client);

  if (options?.signal?.aborted) {
    throw createAbortError();
  }

  const existingCached =
    books.length > 0
      ? await readGroupsFromStore(deps, books).catch(() => ({}) as Record<string, GroupSummary[]>)
      : {};

  const failedBookIds: string[] = [];
  const succeededBookIds = new Set<string>();
  let abortedError: unknown = null;
  let minSeq: bigint | undefined;

  const entries = await Promise.all(
    books.map(async (book) => {
      try {
        const res = await fetchAddressBookGroupsPages(apiClient, book.id, options?.signal);
        succeededBookIds.add(book.id);
        minSeq = mergePageLatestSeq(minSeq, res.minSeq);
        return [book.id, res.groups] as const;
      } catch (error) {
        if (options?.signal?.aborted || isAbortError(error)) {
          abortedError = error;
          return [book.id, existingCached[book.id] ?? ([] as GroupSummary[])] as const;
        }
        failedBookIds.push(book.id);
        return [book.id, existingCached[book.id] ?? ([] as GroupSummary[])] as const;
      }
    }),
  );

  if (abortedError !== null || options?.signal?.aborted) {
    throw abortedError ?? createAbortError();
  }

  const groupsByBook: Record<string, GroupSummary[]> = {};
  for (const [bookId, groups] of entries) {
    groupsByBook[bookId] = groups;
  }

  const latestSeq = formatLatestSeq(minSeq);

  if (books.length > 0 && succeededBookIds.size === 0) {
    return {
      data: { groupsByBook, failedBookIds },
      latestSeq,
      cacheCommitted: false,
      cacheWriteOutcome: 'skipped',
    };
  }

  const now = options?.now ?? new Date().toISOString();
  const persisted = await persistCacheWriteSafely<ContactsCacheWriteStepStatus>(
    deps,
    'contacts:groups',
    options?.backgroundCacheWrite,
    async (scope) => {
      let succeededGroupIdsToSupersede: string[] = [];
      const outcome = await scope.runTransaction(async (tx) => {
        // Re-read cached groups INSIDE the write transaction for failed books so
        // concurrent/queued group removals that committed while the network call
        // was in flight are never overwritten with stale pre-fetch snapshots.
        const currentCached =
          failedBookIds.length > 0 ? ((await readCachedGroupsEnvelopeTx(tx)) ?? {}) : {};
        const filteredByBook: Record<string, GroupSummary[]> = {};
        const succeededGroupIds: string[] = [];
        for (const [bookId, fetchedGroups] of entries) {
          if (fences.isIdFenced('contacts', bookId, fetchToken)) {
            continue;
          }
          const isSucceeded = succeededBookIds.has(bookId);
          const sourceGroups = isSucceeded
            ? fetchedGroups
            : Array.isArray(currentCached[bookId])
              ? currentCached[bookId]!
              : [];
          const unfencedGroups = sourceGroups.filter(
            (group) => !fences.isIdFenced('contacts', group.id, fetchToken),
          );
          filteredByBook[bookId] = unfencedGroups;
          if (!isSucceeded) {
            // Never mutate `groupsByBook` asynchronously after returning it to
            // the caller when `backgroundCacheWrite` is enabled.
            if (!options?.backgroundCacheWrite) {
              groupsByBook[bookId] = [...sourceGroups];
            }
          } else {
            for (const group of unfencedGroups) {
              succeededGroupIds.push(group.id);
            }
          }
        }
        if (books.length > 0 && Object.keys(filteredByBook).length === 0) {
          succeededGroupIdsToSupersede = [];
          return false;
        }
        await writeCacheValueEnvelopeTx(tx, CONTACTS_CACHED_GROUPS_KEY, filteredByBook, { now });
        succeededGroupIdsToSupersede = succeededGroupIds;
        return true;
      });
      if (!outcome.ok) {
        return { committed: false, skipReason: outcome.reason };
      }
      if (!outcome.value) {
        return { committed: false };
      }
      // Only supersede fences for groups from books whose server fetch succeeded.
      for (const groupId of succeededGroupIdsToSupersede) {
        fences.supersedeId('contacts', groupId, fetchToken);
      }
      return { committed: true };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  return {
    data: { groupsByBook, failedBookIds },
    latestSeq,
    ...resolvePersistedWriteStatus(persisted),
  };
}

export async function fetchContactsIndexInStore(
  deps: ContactsReadFetchDeps,
  options: FetchContactsIndexOptions,
): Promise<ContactsStoreFetchResult<ContactsIndex>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const fetchToken = fences.captureFetchToken();
  const capturedIndexVersion = deps.indexInvalidation?.getVersion() ?? 0;
  const apiClient = selectApiClient(deps, options.client);

  let index: ContactsIndex;
  let latestSeq: string | null;

  if (options.scope.kind === 'all') {
    const res = await apiClient.GET('/api/v1/contacts/index', {
      signal: options.signal,
      params: { query: { sort: options.sort } },
    });
    index = requireData(res);
    latestSeq = formatLatestSeq(extractLatestSeq(res.response));
  } else {
    const bookId = options.scope.bookId;
    const groupId = options.scope.kind === 'group' ? options.scope.groupId : undefined;
    const res = await apiClient.GET('/api/v1/address-books/{id}/contacts/index', {
      signal: options.signal,
      params: {
        path: { id: bookId },
        query: {
          sort: options.sort,
          ...(groupId ? { group_id: groupId } : {}),
        },
      },
    });
    index = requireData(res);
    latestSeq = formatLatestSeq(extractLatestSeq(res.response));
  }

  const targetBookId = options.scope.kind !== 'all' ? options.scope.bookId : null;
  const targetGroupId = options.scope.kind === 'group' ? options.scope.groupId : null;

  const isTargetFenced = () =>
    (targetBookId !== null && fences.isIdFenced('contacts', targetBookId, fetchToken)) ||
    (targetGroupId !== null && fences.isIdFenced('contacts', targetGroupId, fetchToken));
  const isInvalidatedInFlight = () =>
    deps.indexInvalidation !== undefined &&
    deps.indexInvalidation.getVersion() !== capturedIndexVersion;

  if (options.signal?.aborted || isTargetFenced() || isInvalidatedInFlight()) {
    return { data: index, latestSeq, cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }

  const scopeKey = options.scope.kind === 'all' ? 'all' : options.scope.bookId;
  const indexKey = contactsCachedIndexKey(scopeKey, options.sort, targetGroupId);
  const now = options.now ?? new Date().toISOString();

  const persisted = await persistCacheWriteSafely<ContactsCacheWriteStepStatus>(
    deps,
    `contacts:index:${scopeKey}:${options.sort}:${targetGroupId ?? ''}`,
    options.backgroundCacheWrite,
    async (scope) => {
      const outcome = await scope.runTransaction(async (tx) => {
        if (isTargetFenced() || isInvalidatedInFlight()) {
          return false;
        }
        await writeCacheValueEnvelopeTx(tx, indexKey, index, { now });
        return true;
      });
      if (!outcome.ok) {
        return { committed: false, skipReason: outcome.reason };
      }
      return { committed: outcome.value };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
    },
  );

  return { data: index, latestSeq, ...resolvePersistedWriteStatus(persisted) };
}

export async function fetchContactsPageInStore(
  deps: ContactsReadFetchDeps,
  options: FetchContactsPageOptions,
): Promise<ContactsStoreFetchResult<ContactPageResult>> {
  const { queue, fences } = deps.core;
  const expectedGeneration = queue.captureGeneration();
  const fetchToken = fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  const limit = options.limit ?? CONTACTS_PAGE_SIZE;
  const serverCursor =
    options.cursor && !isLocalCacheCursor(options.cursor) ? options.cursor : undefined;
  let data: components['schemas']['PageContactSummary'];
  let latestSeq: string | null;

  if (options.scope.kind === 'all') {
    const res = await apiClient.GET('/api/v1/contacts', {
      signal: options.signal,
      params: {
        query: {
          limit,
          sort: options.sort,
          ...(serverCursor ? { cursor: serverCursor } : {}),
          ...(options.direction ? { direction: options.direction } : {}),
        },
      },
    });
    data = requireData(res);
    latestSeq = formatLatestSeq(extractLatestSeq(res.response));
  } else {
    const bookId = options.scope.bookId;
    const groupId = options.scope.kind === 'group' ? options.scope.groupId : undefined;
    const res = await apiClient.GET('/api/v1/address-books/{id}/contacts', {
      signal: options.signal,
      params: {
        path: { id: bookId },
        query: {
          limit,
          sort: options.sort,
          ...(groupId ? { group_id: groupId } : {}),
          ...(serverCursor ? { cursor: serverCursor } : {}),
          ...(options.direction ? { direction: options.direction } : {}),
        },
      },
    });
    data = requireData(res);
    latestSeq = formatLatestSeq(extractLatestSeq(res.response));
  }

  const rawItems = data.items ?? [];
  const pageResult: ContactPageResult = {
    items: rawItems,
    next_cursor: data.next_cursor ?? null,
    has_more: Boolean(data.has_more),
  };

  if (rawItems.length === 0) {
    return {
      data: pageResult,
      latestSeq,
      cacheCommitted: !options.signal?.aborted,
      cacheWriteOutcome: options.signal?.aborted ? 'skipped' : 'committed',
    };
  }

  const contextGroupId = options.scope.kind === 'group' ? options.scope.groupId : null;
  const isItemFenced = (item: ContactSummary): boolean =>
    fences.isIdFenced('contacts', item.id, fetchToken) ||
    fences.isIdFenced('contacts', item.address_book_id, fetchToken);

  if (
    options.signal?.aborted ||
    (contextGroupId !== null && fences.isIdFenced('contacts', contextGroupId, fetchToken))
  ) {
    return { data: pageResult, latestSeq, cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }

  const initiallyUnfenced = rawItems.filter((item) => !isItemFenced(item));
  if (initiallyUnfenced.length === 0) {
    return { data: pageResult, latestSeq, cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }

  const now = options.now ?? new Date().toISOString();
  const persisted = await persistCacheWriteSafely<ContactsCacheWriteStepStatus>(
    deps,
    'contacts:list',
    options.backgroundCacheWrite,
    async (scope) => {
      const committedIds: string[] = [];
      const chunkedOutcome = await scope.runChunked({
        items: initiallyUnfenced,
        writeChunk: async (tx, chunk) => {
          if (
            contextGroupId !== null &&
            fences.isIdFenced('contacts', contextGroupId, fetchToken)
          ) {
            return;
          }
          const writableChunk: ContactSummary[] = [];
          for (const item of chunk) {
            if (isItemFenced(item)) {
              continue;
            }
            if (
              await isStaleAfterSyncUpsertTx(
                tx,
                deps.syncState,
                item.id,
                item.address_book_id,
                item.etag,
                fetchToken,
              )
            ) {
              continue;
            }
            writableChunk.push(item);
          }
          if (writableChunk.length === 0) {
            return;
          }
          const written = await upsertContactSummariesInTx(tx, writableChunk, {
            now,
            contextGroupId,
          });
          committedIds.push(...written);
        },
      });
      if (!chunkedOutcome.ok) {
        return {
          committed: false,
          ...(chunkedOutcome.stoppedReason ? { skipReason: chunkedOutcome.stoppedReason } : {}),
        };
      }
      if (committedIds.length === 0) {
        return { committed: false };
      }
      for (const id of committedIds) {
        fences.supersedeId('contacts', id, fetchToken);
      }
      return { committed: true };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  return { data: pageResult, latestSeq, ...resolvePersistedWriteStatus(persisted) };
}

export async function fetchContactDetailInStore(
  deps: ContactsReadFetchDeps,
  options: FetchContactDetailOptions,
): Promise<ContactsStoreFetchResult<ContactDetailResult>> {
  const { queue, fences } = deps.core;
  const cleanContactId = options.contactId.trim();
  const expectedGeneration = queue.captureGeneration();
  const fetchToken = fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);

  let card: ContactDetail;
  let etag: string;
  let latestSeq: string | null;

  try {
    const res = await apiClient.GET('/api/v1/contacts/{id}', {
      signal: options.signal,
      params: { path: { id: cleanContactId } },
    });
    card = requireData(res);
    etag = res.response.headers.get('ETag') ?? card.etag ?? '';
    latestSeq = formatLatestSeq(extractLatestSeq(res.response));
  } catch (err) {
    if (isAPIError(err) && err.status === 404 && cleanContactId) {
      // Synchronously fence and bump index invalidation BEFORE enqueueing eviction
      // so any concurrent in-flight fetch or index request captured prior to this
      // 404 is blocked from resurrecting the Contact or caching stale counts.
      const fenceEpoch = fences.fenceId('contacts', cleanContactId);
      deps.indexInvalidation?.bump();
      await persistCacheWriteSafely(
        deps,
        'contacts:evict',
        options.backgroundCacheWrite,
        async (scope) => {
          await scope.runTransaction((tx) =>
            evictContactsInTx(tx, {
              contactIds: [cleanContactId],
              fences,
              fenceEpoch,
              onIndexInvalidated: deps.indexInvalidation?.bump,
            }),
          );
        },
        {
          expectedGeneration,
          priority: resolveWritePriority(options, 'normal'),
          diskFullGuard: options.diskFullGuard,
          useFtsLane: true,
        },
      );
    }
    throw err;
  }

  const resultData: ContactDetailResult = { card, etag };
  const isFenced = () =>
    fences.isIdFenced('contacts', card.id, fetchToken) ||
    fences.isIdFenced('contacts', cleanContactId, fetchToken) ||
    fences.isIdFenced('contacts', card.address_book_id, fetchToken);

  if (options.signal?.aborted || isFenced()) {
    return { data: resultData, latestSeq, cacheCommitted: false, cacheWriteOutcome: 'skipped' };
  }

  const now = options.now ?? new Date().toISOString();
  const persisted = await persistCacheWriteSafely<ContactsCacheWriteStepStatus>(
    deps,
    `contacts:detail:${card.id}`,
    options.backgroundCacheWrite,
    async (scope) => {
      const outcome = await scope.runTransaction(async (tx) => {
        if (isFenced()) {
          return false;
        }
        if (
          await isStaleAfterSyncUpsertTx(
            tx,
            deps.syncState,
            card.id,
            card.address_book_id,
            nullableText(etag) ?? nullableText(card.etag),
            fetchToken,
          )
        ) {
          return false;
        }
        await upsertContactDetailInTx(tx, card, etag, { now });
        return true;
      });
      if (!outcome.ok) {
        return { committed: false, skipReason: outcome.reason };
      }
      if (!outcome.value) {
        return { committed: false };
      }
      fences.supersedeId('contacts', card.id, fetchToken);
      return { committed: true };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'normal'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
      useFtsLane: true,
    },
  );

  return { data: resultData, latestSeq, ...resolvePersistedWriteStatus(persisted) };
}
